import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ChatDisplayItem, LiveStreamState, SpeechSegment } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { startMainBrainMcp, validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { McpOutputTurn } from "../packages/hub/src/external-agent-tools.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import { verifyRealPublicationOrReceiptInTx } from "../packages/hub/src/proactive-delivery.js";
import { extractPublicationPlainText, isPublicationAttributedToWake, verifyAttributedPublicationPayload } from "../packages/hub/src/proactive-delivery-verify.js";
import { createTopicNotificationBaseline, detectMainSessionNotification } from "../packages/hub/src/session-notifications.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { reportMainProgressInTx } from "../packages/hub/src/work-progress.js";
import { ProgressEvidence, progressArguments } from "../packages/hub/src/work-progress-evidence.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { allToolResults, collectContextTools, createHubFixture, reportTurn, sendAndWait, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { createGate, registerCleanup, useTempDir, waitFor, writeTree } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const fact = "周末的直达列车只剩下午两班。";
const args = { text: "我发现，" + fact, evidence: fact };
const result = {
  query: "出行", planId: "fixture", planName: "fixture", attempts: [],
  sources: [{ title: "时刻表", url: "https://example.com/trains", snippet: fact }],
};

it("publishes a verified checkpoint before the next built-in step, never spends the final answer on it", async () => {
  let mid = false, shown = "", duplicate = "";
  const { hub } = await createHubFixture({
    orchestrator: [
      toolTurn("web_search", { query: "出行" }),
      toolTurn("tool_search", { query: "kulo_report_progress", limit: 1 }),
      toolTurn("kulo_report_progress", args, "progress-a"),
      async t => {
        shown = toolResultText(allToolResults(t, "kulo_report_progress").at(-1));
        const view = await hub.getTopicView("root", BG);
        mid = view.live.busy && view.messages.some(m => m.speech?.kind === "progress" && m.text === args.text);
        return toolTurn("kulo_report_progress", { ...args, text: fact }, "progress-b");
      },
      t => {
        duplicate = toolResultText(allToolResults(t, "kulo_report_progress").at(-1));
        return "我把周末的去程和回程都列好了。";
      },
    ],
  });
  vi.spyOn(hub.search, "search").mockResolvedValue(result);
  hub._rt.webSearchAvailable = true;
  await hub._reconfigureOrchestratorConversations(BG);
  await sendAndWait(hub, "帮我搜索周末的直达列车，查完去程再核对回程。");
  await hub.rootConversation.waitForIdle(BG);
  expect(shown).toContain('"published":true');
  expect(mid).toBe(true);
  expect(duplicate).toContain("duplicate");
  const page = await hub.rootConversation.entries({}, 40, undefined, BG);
  const pubs = page.items.filter(ContentPublicationEntry.is);
  expect(pubs).toHaveLength(1);
  expect(pubs[0]?.data).toMatchObject({ fallbackText: args.text, speech: { kind: "progress", index: 0 } });
  const view = await hub.getTopicView("root", BG);
  expect(view.live.busy).toBe(false);
  expect(view.messages.filter(m => m.role === "assistant" && m.text).map(m => m.text)).toEqual([args.text, "我把周末的去程和回程都列好了。"]);
});

it("admits new findings at the user's pace, including after long runs, without repeating facts or retries", async () => {
  const { hub } = await createHubFixture({});
  const cid = hub.rootConversation.id, at = Date.now();
  const source = await hub.harness.commit(tx => tx.appendEntry(KuloUserEntry, cid, {
    data: { text: "有新发现就告诉我，不用等。", kuloContentVersion: 1, createdAt: at, attachments: [], projectScope: null },
    model: [{ role: "user", content: "有新发现就告诉我，不用等。", timestamp: at }],
  }), BG);
  const facts = [fact, "回程的末班车改到晚上九点。", "周六另有一趟临时加开的夜班车。", "原来的候车室只开放西门。", "地铁出站后可以直接换乘。"];
  const proof = new ProgressEvidence(text => text);
  proof.record("kulo_web", "trains", { content: facts.join("\n") });
  const report = (callId: string, evidence: string, text = evidence) => hub.harness.commit(tx => reportMainProgressInTx(tx, {
    conversationId: Number(cid), args: { evidence, text }, callId, origin: { kind: "external", proof, inputId: Number(source.id) },
  }, at), BG);
  await expect(report("a", fact)).resolves.toMatchObject({ published: true });
  await expect(report("a", facts[1]!)).resolves.toMatchObject({ published: false, reason: "duplicate" });
  await expect(report("b", facts[1]!)).resolves.toMatchObject({ published: true });
  await expect(report("c", facts[2]!)).resolves.toMatchObject({ published: true });
  await expect(report("d", facts[3]!)).resolves.toMatchObject({ published: true });
  await hub.harness.commit(async tx => {
    for (let i = 0; i < 100; i++) await tx.appendEntry(ContentPublicationEntry, cid, {
      data: { createdAt: at, parts: [{ type: "markdown", partId: String(i), text: "一条独立内容" }] },
    });
  }, BG);
  await expect(report("e", fact, "我发现，" + fact)).resolves.toMatchObject({ published: false, reason: "duplicate" });
  await expect(report("f", facts[4]!)).resolves.toMatchObject({ published: true });
  await expect(report("g", "所有线路改为全天运营。")).resolves.toMatchObject({ published: false, reason: "unverified" });
});

it("uses the live MCP result, forbids forged destinations and retires evidence on revocation", async () => {
  const { hub, stateDir, localEnvRoot } = await createHubFixture({});
  const cid = hub.rootConversation.id;
  const input = (text: string) => hub.harness.commit(tx => tx.appendEntry(KuloUserEntry, cid, {
    data: { text, kuloContentVersion: 1, createdAt: Date.now(), attachments: [], projectScope: null },
    model: [{ role: "user", content: text, timestamp: Date.now() }],
  }), BG);
  const start = await input("查周末车次");
  const report = { action: "report_progress", ...args };
  const search = vi.spyOn(hub.search, "search").mockResolvedValue(result);
  const current = { allowed: true };
  const output = new McpOutputTurn(stateDir, "run", {
    runEpoch: 1, clearEpoch: 0, conversationId: Number(cid), authorityStamp: "current",
  }, async () => current.allowed, s => s, Number(start.id));
  const turn = { conversationId: Number(cid), envId: "local", inputEntryIds: [Number(start.id)],
    topicId: "root", markPrivateHealth: () => {}, output };
  const dispatch = createMainBrainMcpDispatcher({
    authorizeToolCall: () => turn, capabilities: hub._rt.capAssembly!.mainBrainCapabilities, redact: x => x,
    dispatchTicketForModel: async () => { throw Error(); }, stopTicket: async () => { throw Error(); },
    listTickets: async () => [], memoryRetain: async () => ({}), memoryRecall: async () => ({}), historySearch: async () => ({}),
  });
  const mcp = await startMainBrainMcp({
    runId: "test-run", taskId: "test-main", runEpoch: 1, cwd: localEnvRoot,
    conversationId: Number(cid), turnToken: "x".repeat(32), handler: inv => dispatch({ ...inv, envId: "local" }),
  });
  registerCleanup(async () => { output.discard(); await mcp.close(); });
  let seq = 0;
  async function call(name: string, args: unknown) {
    const res = await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, {
      jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args },
    });
    const result = res.body.result as { isError?: boolean; content?: Array<{ text: string }> };
    const text = result?.content?.[0]?.text;
    expect(result?.isError, text).not.toBe(true);
    return JSON.parse(text || "null");
  }
  expect(validateMainBrainToolArguments("kulo_present", report)).toBe(true);
  for (const extra of [{ topic_id: "other" }, { priority: "urgent" }, { author: "kulo" }, { action: "report_progress", text: "a".repeat(241) },
    { evidence: " " }, { evidence: "a".repeat(481) }, { ticket_id: "T-1" }, { actions: [] }]) {
    expect(validateMainBrainToolArguments("kulo_present", { ...report, ...extra })).toBe(false);
    expect(progressArguments({ ...report, ...extra })).toBeUndefined();
  }
  await expect(call("kulo_present", report)).resolves.toMatchObject({ published: false, reason: "unverified" });
  await call("kulo_web", { action: "search", query: "车次" });
  expect(search).toHaveBeenCalledOnce();
  const progress = await call("kulo_present", report);
  expect(progress).toMatchObject({ published: true, entryId: expect.any(Number) });
  const pub = (await hub.rootConversation.entries({}, 50, undefined, BG)).items.find(e => Number(e.id) === progress.entryId)!;
  expect(extractPublicationPlainText(pub)?.role).toBe("Kulo（工作进展）");
  expect(await hub.harness.commit(tx => verifyRealPublicationOrReceiptInTx(tx, {
    conversationId: Number(cid), publicationRef: "pub:" + cid + ":" + pub.id,
    deliveryKey: "k", verifiedDeliveryKey: "k", skipHistoricalScan: true, claim: true,
  }), BG)).toBe(false);
  await expect(call("kulo_present", report)).resolves.toMatchObject({ published: false, reason: "duplicate" });
  await input("把范围改为上午");
  await expect(call("kulo_present", report)).resolves.toMatchObject({ published: false, reason: "finished" });
  current.allowed = false;
  await expect(call("kulo_present", report)).resolves.toMatchObject({ published: false, reason: "unverified" });
  expect(await output.progressEvidence()).toBeUndefined();
  const kernel = hub._rt.capAssembly!.capabilityKernel;
  for (const ctx of [
    { scope: "worker", topicId: "root", inputEntryId: 2 }, { scope: "main", topicId: "other", inputEntryId: 2 },
    { scope: "main", topicId: "root", ticketId: "T-1", inputEntryId: 2 }, { scope: "main", topicId: "root" },
  ] as const) await expect(kernel.present({ conversationId: 1, ...ctx }, report)).rejects.toMatchObject({ code: "capability_forbidden" });
});

it("rejects unverified claims, altered facts, private results, instructions and synthetic task output", () => {
  const proof = new ProgressEvidence(s => s.replace("内部车次", "[hidden]"));
  proof.record("terminal", "a", fact);
  proof.record("web_search", "b", { query: fact, sources: [], answer: fact });
  proof.record("web_fetch", "c", { content: fact, isError: true });
  expect(proof.verify(args)).toBeUndefined();
  proof.record("kulo_web", "d", result);
  expect(proof.verify(args)).toBeDefined();
  for (const text of ["先跟你说一声：「" + fact + "」我接着查。", "刚有个新发现：" + fact + "我继续往下看。"]) {
    expect(proof.verify({ text, evidence: fact })).toEqual(proof.verify(args));
  }
  const power = "The load dropped to 20 mW.";
  proof.record("web_fetch", "power", { content: power });
  expect(proof.verify({ text: "A quick update: " + power + " I’ll keep looking.", evidence: power })).toBeDefined();
  const changed = power.replace("mW", "MW");
  expect(proof.verify({ text: changed, evidence: changed })).toBeUndefined();
  for (const claim of ["我发现，周末的直达列车只剩下午三班。", "直达列车只剩下午两班。", "周末的直达列车没有下午两班。"]) {
    expect(proof.verify({ text: claim, evidence: fact })).toBeUndefined();
    expect(proof.verify({ text: claim, evidence: claim })).toBeUndefined();
  }
  for (const claim of ["任务已经完成。", "请你批准后续操作。", "内部车次停运一周。", "正在处理你的问题。", "请在屏幕上输入密码。"]) {
    proof.record("read", "e", claim);
    expect(proof.verify({ text: claim, evidence: claim })).toBeUndefined();
  }
  proof.close();
  expect(proof.verify(args)).toBeUndefined();
});

it("retains the final answer and failure alerts, silently advances past progress, followup and tails", () => {
  const live: LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
  const msg = (id: number, kind: SpeechSegment["kind"], index = 0): ChatDisplayItem => ({
    id, text: "第" + id + "条消息。", role: "assistant", createdAt: id * 100, speech: { index, groupId: "g", kind },
  });
  const first = [msg(1, "progress"), msg(2, "followup"), msg(3, "reply", 1)];
  const check = (messages: ChatDisplayItem[], previous = createTopicNotificationBaseline([], live), state = live) =>
    detectMainSessionNotification({ topicId: "root", previous, messages, live: state });
  const interim = check(first);
  expect(interim).toMatchObject({ next: { lastVisibleAssistantId: 3 }, event: null });
  const batch = [...first, msg(4, "reply"), msg(5, "reply", 1), msg(6, "reply", 2), msg(7, "progress")];
  const complete = check(batch, interim.next);
  expect(complete).toMatchObject({ next: { lastVisibleAssistantId: 7 }, replyEntryId: 4,
    event: { kind: "reply_completed", summary: "第4条消息。", messageAt: 400 } });
  expect(check(batch, complete.next).event).toBeNull();
  expect(check(first, undefined, { ...live, runFailure: { taskId: 1, reason: "model_error" } }).event?.kind).toBe("run_failed");
  expect(check([...first, msg(8, "result")], interim.next).event?.kind).toBe("reply_completed");
});

it("never allows an intermediate item to settle a task, even when tagged with a real wake", () => {
  const data = (kind: SpeechSegment["kind"]) => ({
    fallbackText: fact, parts: [], createdAt: 5, speech: { kind, groupId: "one", index: 0 }, deliveryKey: "key", wakeId: "wake",
  });
  const verify = (kind: SpeechSegment["kind"], track: "requested" | "unrequested", key = "key") => {
    const d = data(kind);
    const v = verifyAttributedPublicationPayload({ data: d, conversationId: 1, entryId: 1, expKey: key, expWake: "wake", floorAt: 1, track });
    const e = { kind: ContentPublicationEntry.kind, id: 1, conversationId: 1, data: d };
    const w = isPublicationAttributedToWake(e as never, { conversationId: 1, requestId: "request", key, track, wakeId: "wake" }, new Set());
    expect(v).toBe(w);
    return v;
  };
  for (const kind of ["progress", "reply", "followup"] as const) expect(verify(kind, "requested")).toBe(false);
  expect(verify("followup", "unrequested", "other")).toBe(false);
  expect(verify("followup", "unrequested")).toBe(true);
  expect(verify("result", "requested")).toBe(true);
});


it.each([
  { engine: "builtin", route: "legacy" }, { engine: "external", route: "legacy" },
  { engine: "builtin", route: "assignment" }, { engine: "external", route: "assignment" },
])("keeps $engine progress open and scoped to its recipient ($route)", async ({ engine, route }) => {
  const gate = createGate(), prepared = createGate(), internal = route === "assignment";
  const client = mockChatClient("opencode");
  client.capabilityHints = { imageInput: true, nativeWebSearch: false, nativeBrowser: false };
  const external = engine === "external";
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: { [client.id]: client } },
  });
  registerCleanup(() => { gate.resolve(); prepared.resolve(); });
  if (external) {
    await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, BG);
    await hub.refreshLiveSettings(BG);
  }
  const member = await hub.collaboration.saveAgent({ name: "Coder", instructions: "核实车次", memory: "", assistant: external
    ? { defaultModel: "", thinkingLevel: "medium", mainBrain: { provider: "acp:opencode", clientId: client.id,
      modelId: client.models[0]!.id, thinkingLevel: "medium" } }
    : { defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off" } });
  const workspaceDir = useTempDir();
  writeTree(workspaceDir, { "train.txt": fact });
  const project = external ? undefined : await hub.projects.create({ commandId: "trains", name: "时刻表", deviceId: "local", workspaceDir });
  let runtime: MockExternalRunHelpers | undefined;
  if (external) {
    vi.spyOn(hub.search, "search").mockResolvedValue(result);
    installMockExternalWorker(hub, { onRun: h => { runtime = h; } });
  }
  const goal = project ? "核对 train.txt 的时间" : "核对往返车次的时间", scope = "核实车次";
  const owner = assignmentWorker(() => member.id, goal, "已核实。");
  let step = 0;
  scripted!.setHandlers({
    worker: async (ctx, call) => {
      if (collectContextTools(ctx).has("kulo_work")) return owner(ctx, call);
      await prepared.promise;
      switch (step++) {
        case 0: return reportTurn("无依据的发现不能公开。", { state: "progress" });
        case 1: return toolTurn("read", { path: "train.txt" });
        case 2: return reportTurn(fact, { state: "progress", deliverable: fact });
        default: await gate.promise; return reportTurn("已经逐项核对往返车次。");
      }
    },
    orchestrator: [
      ...(internal ? [toolTurn("kulo_dispatch", { command_id: "train", title: "核实", goal, scope,
        ...(project ? { project_id: project.id, workspace_mode: "read_only" } : {}), inline_wait_ms: 0 })] : []),
      "正在核对车次。", "那句无关的问题我答过了。", "已确认去程与回程。",
  ] });
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  const rows = async () => (await hub.getTopicView("root", BG)).messages;
  const timeout = { timeoutMs: 5000, diagnose: async () => ({
    calls: scripted!.calls.map(c => [c.role, allToolResults(c.ctx).map(r => [r.toolName, toolResultText(r).slice(0, 145)])]),
    jobs: (await jobs()).map(t => [t.status, t.latestReport?.state, t.latestReport?.summary, t.memberExecution?.sourceEntryId, t.readOnly, t.memberUpdates]),
    messages: (await rows()).map(m => [m.role, m.text, m.speech?.kind]),
  }) };
  const text = project ? "让 Coder 核实目录（" + workspaceDir + "）里 train.txt 的往返车次，给我一份报告。" : "让 Coder 上网核实往返车次，给我一份报告。";
  await sendAndWait(hub, text);
  if (!internal) {
    // Recreate a stored pre-cutover delegation bound to the original user entry.
    // A new front conversation cannot create a member assignment directly.
    const source = (await hub.rootConversation.entries({}, 40, undefined, BG)).items.find(KuloUserEntry.is)!;
    const legacy = await hub.dispatchTicket({ commandId: "legacy", title: "核实", goal, scope, memberId: member.id,
      ...(project ? { projectId: project.id, workspaceMode: "read_only" as const } : {}), inlineWaitMs: 0 });
    await hub.harness.commit(async tx => {
      const t = (await tx.doc(KuloStateDoc)).tickets[legacy.id]!;
      t.memberExecution!.sourceEntryId = Number(source.id);
      t.agentAssignment!.sourceEntryId = Number(source.id);
      await captureDelegation(tx, t, t.delegation!.fingerprint);
    }, BG);
  }
  prepared.resolve();
  if (external) {
    const run = await waitFor(() => runtime, timeout);
    await run.callHubTool(hub, "kulo_task_report", { state: "progress", summary: "无依据的发现不能公开。" });
    await run.callHubTool(hub, "kulo_web", { action: "search", query: "车次" });
    await run.callHubTool(hub, "kulo_task_report", { state: "progress", summary: fact, deliverable: fact });
  }
  const memberJob = async () => (await jobs()).find(t => t.role === member.id);
  const ticket = await waitFor(async () => {
    const current = await memberJob();
    return current?.latestReport?.summary === fact && current;
  }, timeout);
  if (internal) {
    expect(ticket.executionRoute?.kind).toBe("assignment");
    expect((await rows()).some(m => m.speech?.kind === "progress")).toBe(false);
  } else {
    expect(ticket.executionRoute).toBeUndefined();
    const row = await waitFor(async () => (await rows()).find(m => m.speech?.kind === "progress"), timeout);
    expect(row.text).toBe(fact);
  }
  expect(ticket.latestReport?.state).toBe("progress");
  expect(ticket.status).toBe("running");
  expect(ticket.finalRelay).toBeUndefined();
  await sendAndWait(hub, "顺便问一下，一加一等于几？");
  expect((await memberJob())?.runEpoch).toBe(ticket.runEpoch);
  if (runtime) {
    await runtime.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "已经逐项核对往返车次。" });
    await expect(runtime.callHubTool(hub, "kulo_task_report", { state: "progress", summary: fact })).rejects.toBeDefined();
    runtime.emitText("已经逐项核对往返车次。");
    runtime.finish();
  }
  gate.resolve();
  await waitFor(async () => (await jobs())[0]?.finalRelay?.state === "submitted", timeout);
  expect((await rows()).filter(m => m.speech?.kind === "progress")).toHaveLength(internal ? 0 : 1);
  if (internal) {
    expect((await memberJob())?.executionRoute).toMatchObject({ kind: "assignment", accepted: { runEpoch: ticket.runEpoch } });
    expect((await memberJob())?.finalRelay).toBeUndefined();
    expect(JSON.stringify(scripted!.calls.filter(c => c.role === "orchestrator"))).not.toContain(fact);
  }
  expect((await jobs())[0]?.latestReport?.state).toBe("ready");
}, 20_000);

