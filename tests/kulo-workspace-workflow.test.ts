import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { InlineDispatchWaiters } from "../packages/hub/src/hub-kernel-ports.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { explicitMemberProject } from "../packages/hub/src/workspace-executor.js";
import { allToolResults, allToolResultsText, allUserText, createHubFixture, extractSystemText, reportTurn, toolResultText, toolTurn, type HubFixture, type ScriptedHandler } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const models = [{ id: "test-model" }, { id: "coder-api" }, { id: "designer-api" }];
const own = (key: string) => toolTurn("kulo_dispatch", {
  command_id: key, title: "设置", goal: "在授权范围内完成指定部分", scope: "设置页", inline_wait_ms: 0,
});
const delegate = (member_id: string, goal: string, context_summary?: string) => toolTurn("kulo_work", {
  action: "delegate", member_id, goal, ...(context_summary && {context_summary}),
});
const inspect = (task_id: string) => toolTurn("kulo_work", {action: "inspect", task_id});
const accept = (task_id: string) => toolTurn("kulo_work", {action: "accept", task_id, feedback: "已按要求核对结果。"});
const wait = () => toolTurn("kulo_work", {action: "wait"});
const jobs = async (fx: HubFixture) => Object.values((await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
const traces = (fx: HubFixture) => fx.scripted!.calls.map(c => [c.role, c.modelId, allToolResultsText(c.ctx).slice(-150)]);
const until = (fx: HubFixture, done: () => Promise<boolean>) => waitFor(done, { timeoutMs: 7000, diagnose: async () => ({
  calls: traces(fx), tasks: (await jobs(fx)).map(t => [t.status, t.memberExecution?.name, t.latestReport?.summary, t.finalRelay?.state]),
}) });
const messages = async (fx: HubFixture, tid = "root") => (await fx.hub.getTopicView(tid, BG)).messages;
async function scenario(orchestrator: ScriptedHandler, worker: ScriptedHandler) {
  const fx = await createHubFixture({
    config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
    scripted: { models }, enableLocalEnv: true, worker, orchestrator,
  });
  const save = (name: string) => fx.hub.collaboration.saveAgent({
    name, memory: "private-note-" + name, instructions: "duty-" + name,
    assistant: { defaultProvider: "openai", defaultModel: name.toLowerCase() + "-api", thinkingLevel: "off" },
  });
  const coder = await save("Coder"), designer = await save("Designer");
  return { fx, coder, designer };
}

describe("delegated work shared by one user message", () => {
  it("returns progress to a delayed inline waiter when a member has already resumed the same execution", async () => {
    const waiter = createGate(), reviewing = createGate();
    let target = "", taskId = "", step = 0;
    const { fx, coder } = await scenario([
      toolTurn("kulo_dispatch", {command_id: "fast", inline_wait_ms: 4000}), "正在验收。", "结果汇总完成",
    ], async (ctx, call) => {
      if (call.model.id !== "test-model") return reportTurn("private-review");
      switch (step++) {
        case 0: return delegate(target, "检查实现");
        case 1: taskId = JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1))).task_id; return wait();
        case 2: await reviewing.promise; return inspect(taskId);
        case 3: return accept(taskId);
        default: return reportTurn("已经核对实现。");
      }
    });
    target = coder.id;
    const pause = vi.spyOn(InlineDispatchWaiters.prototype, "wait").mockImplementationOnce(async () => waiter.promise);
    try {
      await fx.hub.sendUserMessage("你安排 Coder 检查实现。", {topicId: "root", requestId: "fast"}, BG);
      await until(fx, async () => step === 3);
      expect(pause).toHaveBeenCalledTimes(1);
      waiter.resolve();
      await until(fx, async () => (await messages(fx)).some(m => m.text.includes("正在验收。")));
      const response = fx.scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!;
      expect(allToolResultsText(response.ctx)).not.toMatch(/已失效|ticket_relay_expired|private-review/);
      expect(allToolResultsText(response.ctx)).toContain((await jobs(fx))[0]!.id);
      expect((await jobs(fx))[0]!.deliveryClaim).toBe("escalated");
    } finally {
      pause.mockRestore(); waiter.resolve(); reviewing.resolve();
    }
    await until(fx, async () => (await messages(fx)).some(m => m.text.includes("结果汇总完成")));
  });

  it("returns parallel receipts to one Kulo execution for review and delivers only its final result", async () => {
    const gate = createGate();
    let left = "", right = "", work = 0, code = "", layout = "";
    const { fx, coder, designer } = await scenario([
      own("joint"), "我来汇总。", "结果汇总完成",
    ], async (ctx, call) => {
      if (call.model.id === "test-model") {
        const result = () => JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
        switch (work++) {
          case 0: return delegate(left, "检查代码");
          case 1: code = result().task_id; return delegate(right, "检查布局");
          case 2: layout = result().task_id; return wait();
          case 3: return inspect(code);
          case 4: return accept(code);
          case 5: return inspect(layout);
          case 6: return accept(layout);
          default: return reportTurn("已核对代码和布局，全部检查完成。");
        }
      }
      if (call.model.id === "designer-api") await gate.promise;
      return reportTurn(call.model.id === "designer-api" ? "layout-receipt" : "code-receipt");
    });
    left = coder.id; right = designer.id;
    const send = () => fx.hub.sendUserMessage("你安排 Coder 检查代码，Designer 检查布局，最后一起交付。", { topicId: "root", requestId: "joint" }, BG);
    await send();
    try {
      await until(fx, async () => (await jobs(fx)).length === 3 && (await jobs(fx)).some(t => t.status === "ready"));
      expect((await messages(fx)).some(m => m.text.includes("结果汇总完成"))).toBe(false);
    } finally { gate.resolve(); }
    await until(fx, async () => (await messages(fx)).some(m => m.text.includes("结果汇总完成")));
    await send();
    await until(fx, async () => (await jobs(fx))[0]?.finalRelay?.state === "submitted");
    const reviews = fx.scripted!.calls.filter(c => c.role === "orchestrator" && allUserText(c.ctx).includes("[KULO_WORKER_RELAY]"));
    expect(reviews).toHaveLength(1);
    const execution = fx.scripted!.calls.filter(c => c.role === "worker" && c.modelId === "test-model").at(-1)!;
    for (const receipt of ["layout-receipt", "code-receipt"]) {
      expect(allToolResultsText(execution.ctx)).toContain(receipt);
      expect(allUserText(reviews[0]!.ctx)).not.toContain(receipt);
    }
    expect((await messages(fx)).filter(m => m.text.includes("结果汇总完成"))).toHaveLength(1);
    expect((await jobs(fx)).map(t => t.runEpoch)).toEqual([2, 1, 1]);
    for (const child of (await jobs(fx)).slice(1)) {
      expect(child.finalRelay).toBeUndefined();
      expect(child.executionRoute).toMatchObject({kind: "assignment", accepted: {runEpoch: 1}});
    }
  });

  it("rejects premature execution then passes the approved design alone on relay", async () => {
    const gate = createGate();
    let first = "", second = "", work = 0, design = "", code = "", approved = "";
    const { fx, coder, designer } = await scenario([
      own("design"), "等定稿。", own("unauthorized-review"), "实现完成",
    ], async (ctx, call) => {
      if (call.model.id === "test-model") {
        const result = () => JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1)));
        switch (work++) {
          case 0: return delegate(first, "定布局");
          case 1: design = result().task_id; return delegate(second, "过早实现");
          case 2: return wait();
          case 3: return inspect(design);
          case 4: approved = result().report.deliverable; return accept(design);
          case 5: return delegate(second, "按定稿实现", approved);
          case 6: code = result().task_id; return wait();
          case 7: return inspect(code);
          case 8: return accept(code);
          default: return reportTurn("已按定稿完成实现并核对成果。");
        }
      }
      if (call.model.id === "designer-api") {
        await gate.promise;
        return reportTurn("设计完成", { deliverable: "layout-final-42" });
      }
      return reportTurn("code-receipt");
    });
    first = designer.id; second = coder.id;
    await fx.hub.sendUserMessage("你安排 Designer 定布局，Coder 按定稿实现，最后给我一份结果。", { topicId: "root", requestId: "ordered" }, BG);
    try {
      await until(fx, async () => (await jobs(fx))[0]?.waiting?.reason === "members");
      expect(await jobs(fx)).toHaveLength(2);
      expect(JSON.stringify(traces(fx))).toContain("先验收");
    } finally { gate.resolve(); }
    await until(fx, async () => (await messages(fx)).some(m => m.text.includes("实现完成")));
    const tasks = await jobs(fx);
    expect(tasks.map(t => t.role)).toEqual(["kulo", first, second]);
    expect(tasks.map(t => t.runEpoch)).toEqual([3, 1, 1]);
    expect(JSON.stringify(traces(fx))).toMatch(/验收回合禁止模型自行新建派单|rework_same_ticket/);
    expect(tasks[2]!.memberExecution?.sourceEntryId).toBe(tasks[1]!.memberExecution?.sourceEntryId);
    expect(tasks[1]!.memberExecution?.sourceEntryId).toBe(tasks[0]!.memberExecution?.sourceEntryId);
    const ctx = fx.scripted!.calls.find(c => c.modelId === "coder-api" && c.role === "worker")!.ctx;
    expect(allUserText(ctx)).toContain("layout-final-42");
    expect(JSON.stringify(ctx)).not.toContain("private-note-Designer");
  });

  it("restores the original speaker after a different member has answered", async () => {
    const gate = createGate();
    const { fx, coder, designer } = await scenario([own("group"), "正在核对。", "我建议保留布局", "核对结束"], async () => {
      await gate.promise; return reportTurn("group-evidence");
    });
    const topic = await fx.hub.collaboration.saveTopic({ title: "工作", members: [coder.id, designer.id] });
    const send = (text: string, target: typeof coder, requestId: string) =>
      fx.hub.sendUserMessage(text, { topicId: topic.id, requestId, ...picked(text, target) }, BG);
    await (await send("@Coder 核对设置页", coder, "one")).wait(BG);
    try {
      await send("@Designer 说说布局", designer, "two");
      // A group delivery receipt can precede model completion. Release the
      // original worker only after the intervening public reply is visible.
      await until(fx, async () => (await messages(fx, topic.id)).some(m => m.author?.id === designer.id && m.text === "我建议保留布局"));
    } finally { gate.resolve(); }
    await until(fx, async () => (await messages(fx, topic.id)).some(m => m.text.includes("核对结束")));
    const msgs = (await messages(fx, topic.id)).filter(m => m.role === "assistant" && m.text.trim());
    expect(msgs.map(m => m.author?.id)).toEqual([coder.id, designer.id, coder.id]);
    const input = (await messages(fx, topic.id)).find(m => m.requestId === "one")!;
    expect(msgs.at(-1)?.workspaceSourceMessageId).toBe(input.id);
    const final = fx.scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!;
    expect(final.modelId).toBe("coder-api");
    expect(extractSystemText(final.ctx)).toContain("duty-Coder");
    expect(await messages(fx)).toHaveLength(0);
  });

  it("binds only an exact user-supplied project identifier or directory in private chat", () => {
    const project = { id: "p-1", workspaceDir: "/tmp/a", deviceId: "local" };
    const match = (s: string) => explicitMemberProject(s, [project], () => true);
    expect(match("请比较 (/tmp/a) 的流程")).toBe("p-1");
    expect(match("用「p-1」")).toBe("p-1");
    for (const s of ["用 p-12", "用 /tmp/ab", "用 /tmp/a/../b", "访问 /other/tmp/a"]) expect(match(s)).toBeUndefined();
  });
});
