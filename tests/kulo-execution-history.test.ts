import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { visibleAssistantTickets } from "../packages/hub/src/assistant-ticket-access.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { memberWorkStatus } from "../packages/hub/src/workspace-work-status.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { allToolResults, createHubFixture, sendAndWait, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const first = "窄屏车轮被遮挡，请调整画布", second = "夜景按钮没有响应，请补齐交互";
const internal = "仅执行会话可见的绘制记录";
async function exercise() {
  let target = "";
  const { hub, scripted } = await createHubFixture({ enableLocalEnv: true,
    config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } },
    orchestrator: [toolTurn("kulo_dispatch", {}), "开始做", "动画完成了"],
    worker: assignmentWorker(() => target, "制作动画", internal, [first, second]),
  });
  target = (await hub.collaboration.saveAgent({ name: "Neon", memory: "", instructions: "制作动画",
    assistant: { defaultModel: "test-model", defaultProvider: "openai", thinkingLevel: "off" } })).id;
  const cid = hub.rootConversation.id;
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  await sendAndWait(hub, "请交给 Neon 制作一份 HTML 动画。");
  const [own, child] = await waitFor(async () => {
    const tickets = await jobs();
    return tickets[0]?.finalRelay?.state === "submitted" && tickets;
  }, { timeoutMs: 6500, diagnose: async () => (await jobs()).map(t => [t.status, t.waiting, t.latestReport?.summary, t.executionRoute]) });
  expect(child?.executionRoute).toMatchObject({ kind: "assignment", accepted: { runEpoch: 3 },
    history: [{ outcome: "revise", feedback: first }, { outcome: "revise", feedback: second }, { outcome: "accept" }] });
  const query = async (text: string, args: { taskId?: string; requestId?: string } = {}) => {
    const input = await hub.harness.commit(tx => tx.appendEntry(KuloUserEntry, cid,
      { data: { text, kuloContentVersion: 1, attachments: [], projectScope: null, requestId: args.requestId ?? "user-check" },
        model: [{ role: "user", content: text, timestamp: 8 }] }), BG);
    return hub.harness.commit(tx => memberWorkStatus(tx, +cid, [+input.id], s => s, args.taskId), BG);
  };
  return { hub, scripted: scripted!, own: own!, child: child!, cid: +cid, query };
}

describe("read-only review of a private assignment", () => {
  it("returns only the requested round for a real user question and keeps ordinary status free of internal reports", async () => {
    const { hub, scripted, own, child, query } = await exercise();
    const calls = scripted.calls.length;
    const secondRound = await query("Neon 第二次改了哪里？");
    expect(secondRound).toMatchObject([{ member: "Neon", review: { reworks: 2, rounds: [{ round: 2, feedback: second }] } }]);
    expect(JSON.stringify(secondRound)).not.toContain(first);
    expect(JSON.stringify(secondRound)).not.toContain(internal);
    expect(await query("Neon 改了几次？", { taskId: own.id })).toMatchObject([{ review: { reworks: 2 } }]);
    expect(await query("Neon 为什么返工？")).toMatchObject([{ review: { rounds: [{ feedback: first }, { feedback: second }] } }]);
    expect(await query("Neon 做了多久了？")).toMatchObject([{ durationSeconds: expect.any(Number) }]);
    expect(await query("Neon 第四次改了什么？")).toMatchObject([{ review: { unavailable: true } }]);
    expect(await query("“Neon 第二次改了哪里？”这句话翻译为英文。")).toBeUndefined();
    expect(await query("让 Neon 再修改一次。")).toBeUndefined();
    expect(await query("Neon 为什么返工？", { requestId: "kulo:relay:future" })).toBeUndefined();
    expect(await query("Neon 为什么返工？", { taskId: child.id })).toEqual([]);
    const general = await query("现在有什么任务？");
    expect(JSON.stringify(general)).not.toMatch(/仅执行会话可见|窄屏车轮|夜景按钮/);
    expect(scripted.calls).toHaveLength(calls);
    await hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).workspaceAgents![child.role]!.enabled = false; }, BG);
    expect(await query("Neon 为什么返工？")).toEqual([]);
  });

  it("keeps explicit rework evidence in the requested Pi or native turn and leaves the worker asleep", async () => {
    const { hub, scripted, cid, query } = await exercise();
    const before = scripted.calls.filter(c => c.role === "worker").length;
    let actual = "", next = "", details: unknown;
    scripted.setHandlers({ orchestrator: [
      toolTurn("kulo_status", { action: "status" }),
      ctx => {
        const result = allToolResults(ctx, "kulo_status").at(-1);
        actual = toolResultText(result);
        details = result?.details;
        return "已核实第二次记录。";
      },
      ctx => { next = JSON.stringify(ctx.messages); return "收到"; },
    ] });
    await sendAndWait(hub, "Neon 第二次改了哪里？");
    expect(details).toMatchObject({ privateContext: true });
    expect(actual).toContain(second);
    expect(actual).not.toMatch(/仅执行会话可见|窄屏车轮/);
    await sendAndWait(hub, "我们聊聊别的。");
    expect(next).toContain("我们聊聊别的");
    expect(next).not.toMatch(/仅执行会话可见|窄屏车轮|夜景按钮/);

    const markPrivateHealth = vi.fn();
    const idle = async (): Promise<never> => { throw new Error("unexpected side effect"); };
    const run = createMainBrainMcpDispatcher({
      authorizeToolCall: () => ({ conversationId: cid, topicId: "root", envId: "fixture", inputEntryIds: [1], markPrivateHealth }),
      listTickets: async () => ({ tickets: [] }), getMemberWork: () => query("Neon 第二次改了哪里？"),
      dispatchTicketForModel: idle, stopTicket: idle, memoryRecall: idle, memoryRetain: idle, historySearch: idle, redact: s => s,
    });
    const result = await run({ scopeKind: "main", envId: "fixture", runId: "run", taskId: "task", runEpoch: 1,
      cwd: "/test", allowSubagents: false, conversationId: cid, turnToken: "fixture", name: "kulo_tasks", args: { action: "status" } });
    expect(result).toMatchObject({ member_work: [{ review: { rounds: [{ feedback: second }] } }] });
    expect(markPrivateHealth).toHaveBeenCalledTimes(1);
    expect(scripted.calls.filter(c => c.role === "worker")).toHaveLength(before);
  });

  it("omits the assignment and private work log from either foreground's status, voice and inspections", async () => {
    const { hub, scripted, own, child, cid } = await exercise();
    const visible = await hub.harness.commit(async tx => (await visibleAssistantTickets(tx, cid)).map(t => t.id), BG);
    expect(visible).toEqual([own.id]);
    expect((await hub.getBoardSnapshot(BG, cid)).tickets.map(t => t.id)).toEqual([own.id]);
    await expect(hub.inspectWorker(child.id, BG, cid)).rejects.toMatchObject({ code: "ticket_scope_denied" });
    const inspected = await hub.inspectWorker(own.id, BG, cid);
    expect(inspected.recentEntries).toEqual([]);
    expect(JSON.stringify([inspected, scripted.calls.filter(c => c.role === "orchestrator")]))
      .not.toMatch(/仅执行会话可见|窄屏车轮|夜景按钮/);
    // Signed interventions remain actionable while a normal blocked report
    // goes to the execution owner. Do not project the child report either way.
    await hub.harness.commit(async tx => {
      const t = (await tx.doc(KuloStateDoc)).tickets[child.id]!;
      t.status = "waiting";
      t.waiting = { since: Date.now(), reason: "user", detail: internal };
    }, BG);
    const visibleChild = () => hub.harness.commit(async tx => (await visibleAssistantTickets(tx, cid, child.id)).length, BG);
    expect(await visibleChild()).toBe(0);
    await hub.harness.commit(async tx => {
      const t = (await tx.doc(KuloStateDoc)).tickets[child.id]!;
      t.waiting!.cardId = "approval";
    }, BG);
    expect(await visibleChild()).toBe(1);
    const scoped = (await hub.getBoardSnapshot(BG, cid)).tickets.find(t => t.id === child.id);
    expect(scoped?.waiting?.reason).toBe("user");
    expect(JSON.stringify(scoped)).not.toContain(internal);
  });
});
