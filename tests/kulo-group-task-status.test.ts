import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager } from "@kulo/env";
import { expect, it, vi } from "vitest";
import { chatWorkForTicket } from "../packages/hub/src/chat-work.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { workspacePublicScope } from "../packages/hub/src/workspace-public-scope.js";
import { groupTaskStatus } from "../packages/hub/src/workspace-task-status.js";
import { allToolResults, createHubFixture, reportTurn, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { createGate, registerCleanup, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const secret = "private-draft-ASE37";

async function competition() {
  const hold = createGate();
  const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  registerCleanup(() => capture.mockRestore());
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {}, watchdogMinutes: 5 },
    hubInit: { watchdogCheckIntervalMs: 60_000 },
    orchestrator: [toolTurn("kulo_dispatch", { title: secret, goal: "画图", scope: "一幅 SVG", inline_wait_ms: 0 }), "开画！"],
    worker: [async (_ctx, call) => {
      const signal = call.options?.signal;
      signal?.addEventListener("abort", () => hold.resolve(), { once: true });
      if (!signal?.aborted) await hold.promise;
      return reportTurn(secret);
    }],
  });
  const handler = capture.mock.calls.find(([h]) => h)?.[0]!;
  capture.mockRestore();
  const astra = await hub.collaboration.saveAgent({ name: "Astra", instructions: secret, memory: "" });
  const client = mockChatClient("antigravity");
  await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, BG);
  await hub.refreshLiveSettings();
  const selected = { defaultModel: "", thinkingLevel: "high" as const, mainBrain: {
    provider: "acp:antigravity" as const, modelId: client.models[0]!.id, clientId: client.id, thinkingLevel: "high" as const,
  } };
  await hub.collaboration.saveAgent({ ...(await hub.collaboration.listAgents()).find(a => a.id === "kulo")!, assistant: selected });
  const helium = await hub.collaboration.saveAgent({ name: "Helium", instructions: "", memory: "", assistant: selected });
  const topic = await hub.collaboration.saveTopic({ title: "鹈鹕大赛", members: ["kulo", astra.id, helium.id] });
  const turns: MockExternalRunHelpers[] = [];
  installMockExternalWorker(hub, { kind: "antigravity", confirmSelectedModel: true, onRun: r => { turns.push(r); } });
  const initial = "@Astra 画一幅自行车骑鹈鹕 SVG";
  await hub.sendUserMessage(initial, { topicId: topic.id, requestId: "draw", ...picked(initial, astra) }, BG);
  await waitForTopicSettled(hub, topic.id, view => view.messages.some(m => m.text === "开画！"));
  const ticket = await waitFor(async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets).find(t => t.status === "running"),
    { timeoutMs: 3500, diagnose: () => scripted?.calls.map(c => c.role) });
  const ask = async (member = mainMember, topicId = topic.id, text = "astra在干活吗？？") => {
    const question = "@" + member.name + " " + text;
    await hub.sendUserMessage(question, { topicId, requestId: "query-" + turns.length, ...picked(question, member) }, BG);
  };
  const turn = async (index: number) => {
    const r = await waitFor(() => turns[index], 4000);
    const { taskId, requestId, mainBrain, runEpoch } = r.req;
    const { conversationId, turnToken } = mainBrain!;
    const call = (action: string, id?: string, extra?: Record<string, unknown>) => handler({
      name: "kulo_tasks", args: { action, ...(id && { task_id: id }), ...extra }, conversationId, turnToken, runId: requestId,
      taskId, runEpoch, envId: client.envId, cwd: ".", scopeKind: "main", allowSubagents: false,
    });
    return { call, r, async finish(text: string) {
      r.emitText(text); r.finish();
      await waitFor(() => !hub._rt.mainBrain.runner.isBusy(conversationId), 4000);
    } };
  };
  return { ask, turn, ticket, hold, topic, hub, helium, astra, turns };
}

it("grants Kulo SuperAgent group supervision (status, live inspect, steer, foreground stop) without exposing private drafts", async () => {
  const { ask, turn, ticket, hold, hub } = await competition();
  try {
    await ask(mainMember, undefined, "看看 Astra 进度，催她加紧并停掉");
    const q = await turn(0);
    const listed = await q.call("status");
    expect(listed).toMatchObject({ tickets: [{ task_id: ticket.id, status: "running", executor: "Astra", supervised: true, canControl: true }] });
    const details = await q.call("inspect", ticket.id);
    expect(details).toMatchObject({ task_id: ticket.id, status: "running", executor: "Astra", supervised: true, canControl: true, busy: true });
    expect(JSON.stringify({ listed, details })).not.toContain(secret);

    // Kulo can steer Astra's running group task during a foreground user turn.
    const steered = await q.call("steer", ticket.id, { text: "请加快完成并保持横版构图。" });
    expect(steered).toMatchObject({ ticket: { id: ticket.id, status: "running" } });
    const afterSteer = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticket.id]!;
    expect(afterSteer.wakePending).toBe(true);
    expect(afterSteer.resumePrompt).toContain("请加快完成并保持横版构图。");

    // Kulo can stop Astra's group task on an explicit foreground user turn.
    const stopped = await q.call("stop", ticket.id, { reason: "用户取消本轮绘制" });
    expect(stopped).toMatchObject({ ticket: { id: ticket.id, status: "stopped" } });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticket.id]!.status).toBe("stopped");
    await q.finish("已帮您停止 Astra 的本次绘制任务。");
  } finally { hold.resolve(); }
});

it("grants Kulo full watchdog supervision (live inspect + steer) while still blocking automatic stop and non-Kulo observers", async () => {
  const { ask, turn, ticket, hold, hub, helium, turns } = await competition();
  try {
    // When a non-Kulo member (Helium) owns the foreground, watchdog must NOT wake Helium for Astra's ticket.
    await ask(helium);
    await (await turn(0)).finish("我看不到 Astra 的后台状态。");
    await hub.harness.commit(async tx => {
      const t = (await tx.doc(KuloStateDoc)).tickets[ticket.id]!;
      t.startedRunningAt = Date.now() - 904_000;
      t.title = secret;
    }, BG);
    await hub._rt.watchdog.checkNow();
    expect(turns).toHaveLength(1);

    // When Kulo owns the foreground, watchdog wakes Kulo with live inspect + steer authority (still no secret leak, no auto-stop).
    await ask();
    await (await turn(1)).finish("Astra 正在画图");
    await hub._rt.watchdog.checkNow();
    const wake = await turn(2);
    expect(wake.r.req.prompt).toContain("[KULO_WORKER_WATCHDOG]");
    expect(wake.r.req.prompt).not.toContain(secret);
    expect(wake.r.req.prompt).toContain('action="steer"');
    expect(await wake.call("status")).toMatchObject({ tickets: [{ task_id: ticket.id, status: "running", executor: "Astra", canControl: true }] });
    const row = await wake.call("inspect", ticket.id);
    expect(row).toMatchObject({ supervised: true, canControl: true, status: "running", executor: "Astra", busy: true, runningDurationSec: expect.any(Number) });
    expect((row as { runningDurationSec: number }).runningDurationSec).toBeGreaterThanOrEqual(904);
    expect(JSON.stringify(row)).not.toContain(secret);

    // Watchdog wake allows Kulo to steer the stalled/long-running group task.
    await expect(wake.call("steer", ticket.id, { text: "请汇报当前绘制进展并尽快收尾。" })).resolves.toMatchObject({ ticket: { id: ticket.id } });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[ticket.id]!.resumePrompt).toContain("请汇报当前绘制进展并尽快收尾。");

    // Watchdog wake MUST still forbid automatic stop on the user's behalf.
    await expect(wake.call("stop", ticket.id, { reason: "巡检自动停止" })).rejects.toMatchObject({ code: "automatic_stop_denied" });
    await wake.finish("[WATCHDOG_OK]");
  } finally { hold.resolve(); }
});

it("distinguishes queued work from an acknowledgement, held-back delivery and a user stop", async () => {
  const { ask, turn, ticket, hold, hub, topic } = await competition();
  try {
    await ask();
    const q = await turn(0);
    const cid = q.r.req.mainBrain!.conversationId;
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), t = st.tickets[ticket.id]!;
      const scope = await workspacePublicScope(tx, st, topic.conversationId, "kulo");
      t.status = "queued";
      expect(await scope!.tickets()).toMatchObject([{ status: "queued" }]);
      expect(await groupTaskStatus(tx, cid)).toMatchObject([{ status: "queued", canControl: true }]);
      t.status = "ready";
      t.finalRelay = { state: "withheld", runEpoch: t.runEpoch, taskId: 123, key: secret };
      t.latestReport = { state: "ready", at: Date.now(), summary: secret, deliverable: secret };
      const rows = await groupTaskStatus(tx, cid);
      expect(rows).toMatchObject([{ status: "ready", resultDelivery: "withheld", canControl: false }]);
      expect(JSON.stringify(rows)).not.toContain(secret);
      t.status = "running";
      delete t.latestReport;
      delete t.finalRelay;
    }, BG);
    const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const work = chatWorkForTicket(state, state.tickets[ticket.id]!);
    await hub.stopTicket(ticket.id, undefined, BG, "stop-astra", { client: { chatWork: work! } });
    expect(await q.call("inspect", ticket.id)).toMatchObject({ status: "stopped", stoppedBy: "user", canControl: false });
    await expect(q.call("steer", ticket.id, { text: "重启一下" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
    await q.finish("已由用户停止。");
  } finally { hold.resolve(); }
});

it("denies a different group, another speaker on the same ACP connection, and a member's private DM task", async () => {
  const { ask, turn, ticket, hold, hub, astra, helium } = await competition();
  try {
    const other = await hub.collaboration.saveTopic({ title: "另一群", members: ["kulo", astra.id, helium.id] });
    // Also create a private DM task for Astra so we verify Kulo in a group cannot see/control private DM work.
    await hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const dmTopic = st.topics![astra.topicId]!;
      st.tickets["T-private-dm"] = {
        ...st.tickets[ticket.id]!,
        id: "T-private-dm", commandId: "cmd-private-dm", title: secret,
        originTopicId: dmTopic.id, originConversationId: dmTopic.conversationId,
        memberExecution: { ...st.tickets[ticket.id]!.memberExecution!, scope: "private" },
      };
    }, BG);

    const denyAll = async (q: Awaited<ReturnType<typeof turn>>, targetId: string) => {
      expect(await q.call("status", targetId)).toMatchObject({ tickets: [] });
      await expect(q.call("inspect", targetId)).rejects.toMatchObject({ code: "ticket_scope_denied" });
      await expect(q.call("steer", targetId, { text: "越权指令" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
      await expect(q.call("stop", targetId, { reason: "越权停止" })).rejects.toMatchObject({ code: "ticket_scope_denied" });
    };

    // 1. Kulo in a different group cannot access the original group's task or Astra's private DM task.
    await ask(mainMember, other.id);
    const otherGroupTurn = await turn(0);
    await denyAll(otherGroupTurn, ticket.id);
    await denyAll(otherGroupTurn, "T-private-dm");
    await otherGroupTurn.finish("无法确认。");

    // 2. Helium in the same group using the exact same ACP connection as Kulo cannot inspect, steer, or stop Astra.
    await ask(helium);
    const heliumTurn = await turn(1);
    await denyAll(heliumTurn, ticket.id);
    await denyAll(heliumTurn, "T-private-dm");
    await heliumTurn.finish("无法确认。");

    // 3. Even Kulo in the original group cannot see or control Astra's private DM task.
    await ask(mainMember);
    const kuloTurn = await turn(2);
    await denyAll(kuloTurn, "T-private-dm");
    await kuloTurn.finish("仅群内任务可见。");
  } finally { hold.resolve(); }
});

it("gives built-in Kulo full SuperAgent supervision (status, live inspect, steer, stop) for a parallel-lane group worker", async () => {
  const hold = createGate(), first = createGate(), release = createGate();
  let id = "", listed = "", inspected = "", steered = "", stopped = "";
  const { hub } = await createHubFixture({
    config: { roles: {}, externalClients: {} }, enableLocalEnv: true,
    orchestrator: [
      async () => { first.resolve(); await release.promise; return "收到"; },
      toolTurn("kulo_dispatch", { title: secret, scope: "一幅 SVG", goal: "画图", inline_wait_ms: 0 }),
      "开画！",
      toolTurn("kulo_status"),
      ctx => {
        listed = toolResultText(allToolResults(ctx, "kulo_status").at(-1));
        return toolTurn("kulo_inspect", { ticket_id: id });
      },
      ctx => {
        inspected = toolResultText(allToolResults(ctx, "kulo_inspect").at(-1));
        return toolTurn("kulo_steer", { command_id: "steer-parallel-1", ticket_id: id, text: "补一下背景配色" });
      },
      ctx => {
        steered = toolResultText(allToolResults(ctx, "kulo_steer").at(-1));
        return toolTurn("kulo_stop", { ticket_id: id, reason: "用户让先停一下" });
      },
      ctx => {
        stopped = toolResultText(allToolResults(ctx, "kulo_stop").at(-1));
        return "已检查并按要求停止 Astra。";
      },
    ],
    worker: [async (_ctx, call) => {
      const signal = call.options?.signal;
      signal?.addEventListener("abort", () => hold.resolve(), { once: true });
      if (!signal?.aborted) await hold.promise;
      return reportTurn(secret);
    }],
  });
  const astra = await hub.collaboration.saveAgent({ name: "Astra", instructions: secret, memory: "" });
  const carbon = await hub.collaboration.saveAgent({ name: "Carbon", instructions: "", memory: "" });
  const topic = await hub.collaboration.saveTopic({ title: "比赛", members: ["kulo", astra.id, carbon.id] });
  try {
    const ask = (text: string, member: typeof mainMember) => hub.sendUserMessage(text, {
      topicId: topic.id, requestId: "ask-" + member.id, ...picked(text, member),
    }, BG);
    await ask("@Carbon 你呢", carbon);
    await first.promise;
    await ask("@Astra 画一幅自行车骑鹈鹕 SVG", astra);
    // Wait until Astra's dispatch AND acknowledgement have both committed so the scripted orchestrator array stays aligned.
    await waitFor(async () => (await hub.getTopicView(topic.id, BG)).messages.some(m => m.text === "开画！"), 4500);
    const ticket = await waitFor(async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets).find(t => t.status === "running"));
    expect(ticket.originConversationId).not.toBe(topic.conversationId);
    id = ticket.id;
    await ask("@Kulo 帮我看看并停掉 Astra 的任务", mainMember);
    await waitFor(() => stopped.length > 0, 4500);
    const wanted = { executor: "Astra", supervised: true, canControl: true, status: "running", task_id: id };
    expect(JSON.parse(listed)).toMatchObject({ tickets: [wanted] });
    expect(JSON.parse(inspected)).toMatchObject({ ...wanted, busy: true });
    expect(JSON.parse(steered)).toMatchObject({ ticket: { id, status: "running" } });
    expect(JSON.parse(stopped)).toMatchObject({ ticket: { id, status: "stopped" } });
    expect(listed + inspected).not.toContain(secret);
  } finally { hold.resolve(); release.resolve(); }
});
