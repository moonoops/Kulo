import { expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { reserveExternal, beginExternal, endExternal, externalRecallInput, prepareExternalPublication, PendingExternalInputs } from "../packages/hub/src/conversation-links.js";
import { externalObservation } from "../packages/hub/src/runtime-observation.js";
import { createHubFixture, sendAndWait, toolTurn, waitForTopicSettled, type HubFixture } from "./helpers/hub-harness.js";
import { InputWindowDoc } from "../packages/hub/src/conversation-input-window.js";
import { readConversationFact } from "../packages/hub/src/conversation-facts.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { ContentPublicationEntry } from "../packages/hub/src/ui-cards.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";

const source = { kind: "computer" as const, deviceId: "local", name: "desktop" };
async function fixture() {
  const f = await createHubFixture({ orchestrator: () => "Test answer" });
  const { hub } = f, conv = hub.rootConversation;
  const send = (requestId: string, content = requestId) =>
    hub.deliverClientMessage({ type: "chat.send", requestId, content }, source.deviceId, ctx, source);
  const fact = (id: string) => hub.harness.commit(async tx => {
    const input = await tx.submissionByRequest(conv.id, id);
    return readConversationFact(tx, +conv.id, +input!.entry!);
  }, ctx);
  return { ...f, conv, send, fact, window: hub._rt.chat.inputWindow };
}

it("keeps a delivered quote distinguishable from a notice without persisting its reference in diagnostics", async () => {
  const { hub, fact, scripted } = await fixture();
  const source = await hub.createTopic("交接");
  const text = "书架最上层的获奖证书放在浅蓝信封。";
  await sendAndWait(hub, text, { topicId: source.id });
  await waitForTopicSettled(hub, source.id);
  await hub.memoryRuntime.builtinMemory.history.drain();
  await sendAndWait(hub, "我把获奖证书放在哪儿了？", { requestId: "present" });
  expect(JSON.stringify(scripted?.calls.at(-1)?.ctx.messages)).toContain(text);
  const record = await fact("present");
  expect(record).toMatchObject({ attempts: [
    { model: { recall: { history: "prepared" }, context: { historyQuote: true } } },
  ] });
  expect(JSON.stringify(record)).not.toMatch(/获奖证书|浅蓝信封|#kulo-source/);
});

it("does not count an empty-history notice as a quote or remove it from the model request", async () => {
  const { hub, fact, scripted } = await fixture();
  // Finish initial indexing before checking the result of an empty search.
  await hub.memoryRuntime.builtinMemory.history.drain();
  await sendAndWait(hub, "请查找关于苍鹭岛航道的原话", { requestId: "absent" });
  expect(await fact("absent")).toMatchObject({ attempts: [
    { model: { recall: { history: "notice" }, context: { historyQuote: false } } },
  ] });
  expect(JSON.stringify(scripted?.calls.findLast(c => c.role === "orchestrator")?.ctx.messages)).toContain("本轮授权检索未找到");
});

it("keeps a timed-out search distinct from a verified empty history result", async () => {
  const { hub, fact, scripted } = await fixture();
  const gate = createGate();
  const lookup = vi.spyOn(hub.memoryRuntime.builtinMemory.history, "evidence")
    .mockImplementationOnce(async () => { await gate.promise; return undefined; });
  try {
    await sendAndWait(hub, "请查找关于苍鹭岛航道的原话", { requestId: "delayed" });
    expect(lookup).toHaveBeenCalledTimes(1);
    const calls = scripted!.calls.filter(c => c.role === "orchestrator");
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]!.ctx.messages)).not.toContain("本轮授权检索未找到");
    expect(await fact("delayed")).toMatchObject({ status: "published", attempts: [
      { model: { recall: { history: "timeout" }, context: { historyQuote: false } } },
    ] });
  } finally {
    gate.resolve();
    lookup.mockRestore();
  }
});

it("records a history opt-out independently of whether a matching original exists", async () => {
  const { hub, fact } = await fixture();
  const history = hub.memoryRuntime.builtinMemory.history;
  await sendAndWait(hub, "My umbrella is in locker fourteen.");
  await history.drain();
  await history.setEnabled(false, (await history.options()).revision);
  for (const subject of ["umbrella", "sketchbook"]) {
    await sendAndWait(hub, "Where did I leave my " + subject + "?", { requestId: subject });
    const result = await fact(subject);
    expect(result).toMatchObject({ status: "published", attempts: [
      { model: { recall: { history: "withheld" }, context: { historyQuote: false } } },
    ] });
    expect(JSON.stringify(result)).not.toMatch(/umbrella|fourteen|sketchbook/);
  }
});

it("explains a rejected input window even after its batch was cleared", async () => {
  const { hub, conv, send, fact, window } = await fixture();
  await send("revised");
  await hub.harness.commit(async tx => {
    const t = (await tx.doc(KuloStateDoc)).topics!.root!;
    t.assistantRevision = (t.assistantRevision ?? 0) + 1;
  }, ctx);
  await window.flush(true);
  expect((await hub.harness.snapshot(InputWindowDoc, ctx))?.batch).toBeNull();
  expect((await hub.harness.commit(tx => tx.submissionByRequest(conv.id, "revised"), ctx))?.status).toBe("done");
  expect(await fact("revised")).toMatchObject({ status: "failed", attempts: [{ reason: "context_changed" }] });
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "system_note"));
  expect(v.messages.at(-1)?.meta).toMatchObject({ failureStage: "admission", sourceMessageId: v.messages[0]!.id, path: "builtin" });
});

it("does not replay a pending input on a changed target device or a different host", async () => {
  const { hub, send, fact, window, scripted } = await fixture();
  await send("another-target");
  await hub.harness.commit(async tx => {
    (await tx.doc(KuloStateDoc)).topics!.root!.targetDeviceId = "another-local-device";
  }, ctx);
  await window.flush(true);
  expect(await fact("another-target")).toMatchObject({ attempts: [{ reason: "context_changed" }] });
  await hub.harness.commit(async tx => { delete (await tx.doc(KuloStateDoc)).topics!.root!.targetDeviceId; }, ctx);
  await send("failover");
  await window.recover(true);
  expect(await fact("failover")).toMatchObject({ attempts: [{ reason: "context_changed" }] });
  expect(scripted?.calls).toHaveLength(0);
});

function factFor(hub: HubFixture["hub"], id: string, cid = +hub.rootConversation.id, before?: number) {
  return hub.harness.commit(async tx => {
    const sub = await tx.submissionByRequest(cid as D.ConversationId, id);
    return sub?.entry && readConversationFact(tx, cid, +sub.entry, before);
  }, ctx);
}

it("tracks a single answer for three joined inputs and an admitted steer, leaving a follow-up in its own turn", async () => {
  const inToolRound = createGate(), release = createGate();
  const { hub } = await createHubFixture({ orchestrator: [
    async () => { inToolRound.resolve(); await release.promise; return toolTurn("kulo_status", { action: "members" }); },
    "四条消息已经一起核对。", "最后一条单独核对。",
  ] });
  try {
    for (const id of ["A", "B", "C"]) {
      await hub.deliverClientMessage({ type: "chat.send", requestId: id, content: "input-" + id }, source.deviceId, ctx, source);
    }
    await hub._rt.chat.inputWindow.flush(true);
    await inToolRound.promise;
    await hub.sendUserMessage("only the latest", { requestId: "D", whenBusy: "steer" });
    await hub.sendUserMessage("separate step", { requestId: "E", whenBusy: "followUp" });
  } finally { release.resolve(); }
  await hub.rootConversation.waitForIdle(ctx);
  const [a, b, c, d, e] = await Promise.all(["A", "B", "C", "D", "E"].map(id => factFor(hub, id)));
  for (const f of [a, b, c, d, e]) expect(f?.status).toBe("published");
  for (const f of [b, c, d]) expect(f?.attempts[0]?.publications).toEqual(a?.attempts[0]?.publications);
  for (const f of [a, b, c]) expect(f?.attempts[0]?.toolCount).toBe(1);
  expect(e?.attempts[0]?.publications[0]?.entryId).toBeGreaterThan(a!.attempts[0]!.publications[0]!.entryId);
  expect(e?.attempts[0]?.toolCount).toBe(0);
});

it("separates a failed attempt and its tool receipt from the following continue", async () => {
  const { hub } = await createHubFixture({ orchestrator: [
    toolTurn("kulo_status", {action:"members"}), fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: unavailable" }),
    toolTurn("kulo_status", {action:"members"}), "Recovered.",
  ] });
  await sendAndWait(hub, "check where it stopped", { requestId: "question" });
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureStage === "continuation"));
  await hub.deliverClientMessage({ type: "chat.retry", requestId: "retry" });
  await hub.rootConversation.waitForIdle(ctx);
  expect(await factFor(hub, "question")).toMatchObject({ status: "published", attempts: [
    { status: "failed", stage: "continuation", toolCount: 1, publications: [] }, { status: "published", toolCount: 1 },
  ] });
});

it("requires a concrete receiving run before closing a collected batch", async () => {
  const gate = createGate();
  const { hub, scripted } = await createHubFixture({ orchestrator: async () => { await gate.promise; return "A + B"; } });
  const h = hub.harness, conv = hub.rootConversation;
  try {
    await hub.deliverClientMessage({ type: "chat.send", content: "A", requestId: "collected" }, source.deviceId, ctx, source);
    await h.commit(tx => conv.admit(tx, { type: "input", requestId: "receiving", content: "B", entry: {
      kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, requestId: "receiving", text: "B", attachments: [] },
    } }), ctx);
    await hub._rt.chat.inputWindow.flush(true);
    expect((await factFor(hub, "collected"))?.status).toBe("running");
  } finally { gate.resolve(); }
  await conv.waitForIdle(ctx);
  const a = await factFor(hub, "collected"), b = await factFor(hub, "receiving");
  expect(a?.status).toBe("published");
  expect(a?.attempts[0]?.publications).toEqual(b?.attempts[0]?.publications);
  expect(scripted?.calls).toHaveLength(1);
});

it("never treats an unlinked write and nearby answer sharing a response id as a publication", async () => {
  const { hub, conv } = await fixture();
  await hub.harness.commit(async tx => {
    await conv.admit(tx, { type: "write", requestId: "legacy", entry: { kind: KuloUserEntry.kind,
      data: { requestId: "legacy", responseId: 77, kuloContentVersion: 1, text: "A", attachments: [] },
      model: [{ role: "user", content: "A", timestamp: Date.now() }] } });
  }, ctx);
  await hub.harness.commit(async tx => {
    await conv.admit(tx, { type: "write", entry: { kind: D.AssistantEntry.kind,
      data: { responseId: 77 }, model: [fauxAssistantMessage("Some other answer")] } });
  }, ctx);
  expect(await factFor(hub, "legacy")).toEqual({ status: "unknown", attempts: [] });
});

it("only counts committed parts of one multi-part answer", async () => {
  const { hub } = await createHubFixture({ orchestrator: ["<messages/>\n今天去看晚霞。\n<message_break/>\n沿河走吧。"] });
  await sendAndWait(hub, "去哪儿散散心？", { requestId: "two-parts" });
  const rows = (await waitForTopicSettled(hub, "root", v => v.messages.filter(m => m.role === "assistant").length === 2, 4000))
    .messages.filter(m => m.role === "assistant");
  const first = await factFor(hub, "two-parts", undefined, rows[1]!.id);
  expect(first).toMatchObject({ status: "partial", attempts: [{ publications: [{ entryId: rows[0]!.id }] }] });
  expect(await factFor(hub, "two-parts")).toMatchObject({ status: "published", attempts: [{
    publications: rows.map(row => ({ entryId: row.id })),
  }] });
});

it("keeps the two results of a single group request, including the unsuccessful author", async () => {
  const gate = createGate();
  const { hub } = await createHubFixture({ respond: async t => {
    if (JSON.stringify(t.messages).includes("alpha-speaker")) { await gate.promise; return "36人"; }
    return fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: temporarily disabled" });
  } });
  const a = await hub.collaboration.saveAgent({ name: "Amia", instructions: "alpha-speaker", memory: "" });
  const b = await hub.collaboration.saveAgent({ name: "Neon", instructions: "beta-speaker", memory: "" });
  const topic = await hub.collaboration.saveTopic({ title: "签到", members: [a.id, b.id] });
  const fact = () => factFor(hub, "both", topic.conversationId);
  try {
    const content = "@Amia 核实人数，@Neon 写一句签到提示";
    await hub.deliverClientMessage({ type: "chat.send", content, topicId: topic.id, requestId: "both", ...picked(content, a, b) });
    await waitFor(async () => (await hub.getTopicView(topic.id)).live.workspaceTurns?.some(t => t.author.id === b.id && !!t.runFailure));
  } finally { gate.resolve(); }
  await waitFor(async () => (await hub.getTopicView(topic.id)).messages.some(m => m.text === "36人"));
  await waitFor(async () => Object.values((await hub.harness.snapshot(KuloStateDoc, ctx))?.workspaceRuns ?? {}).every(r => r.failed));
  const result = await fact();
  expect(result).toMatchObject({ status: "partial" });
  expect(result?.attempts).toHaveLength(2);
  expect(result?.attempts.find(t => t.authorId === a.id)).toMatchObject({ status: "published", publications: [{ kind: "text" }] });
  expect(result?.attempts.find(t => t.authorId === b.id)).toMatchObject({ status: "failed", publications: [] });
});

it("maps the serial inbox execution row to exactly the same public result as the receipt", async () => {
  const { hub } = await createHubFixture({ orchestrator: ["Received."] });
  const agent = await hub.collaboration.saveAgent({ name: "Neon", instructions: "help", memory: "" });
  const topic = await hub.collaboration.saveTopic({ title: "Discussion", members: ["kulo", agent.id] });
  vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(JSON.stringify({ id: agent.id }));
  await hub.deliverClientMessage({ type: "chat.send", topicId: topic.id, requestId: "routed", content: "朋友们好啊" });
  const cid = topic.conversationId;
  const fact = await waitFor(async () => {
    const f = await factFor(hub, "routed", cid);
    return f?.status === "published" && f;
  }, 4000);
  expect(fact.attempts).toMatchObject([{ path: "group", authorId: agent.id, publications: [{ kind: "text" }] }]);
  const inner = await hub.harness.commit(async tx => {
    const rows = await tx.scanEntries({ conversationId: cid as D.ConversationId, order: "ascending" }, 50);
    const row = rows.items.find(e => KuloUserEntry.is(e) && e.data.workspaceReceivedId);
    return row && readConversationFact(tx, cid, +row.id);
  }, ctx);
  expect(inner).toEqual(fact);
});

async function externalFixture() {
  const f = await createHubFixture();
  const { hub } = f, conv = hub.rootConversation, h = hub.harness;
  const hold = async (requestId: string) => h.commit(async tx => {
    const id = await conv.admit(tx, { type: "write", requestId, entry: { kind: KuloUserEntry.kind,
      data: { kuloContentVersion: 1, requestId, text: "source", attachments: [] },
      model: [{ role: "user", content: "source", timestamp: Date.now() }] } });
    return { conversationId: +conv.id, handoffs: await reserveExternal(tx, +conv.id, [+id]), cancelled: false };
  }, ctx);
  async function commit(owner: Awaited<ReturnType<typeof hold>>, dispatchOnly = false) {
    return h.commit(async tx => {
      const settle = await prepareExternalPublication(tx, owner);
      return settle(await conv.admit(tx, { type: "write", entry: { kind: D.AssistantEntry.kind,
        data: { dispatchOnly }, model: [fauxAssistantMessage("private output")] } }));
    }, ctx);
  }
  return { ...f, h, hold, commit };
}

it("keeps an in-flight preview tied to its original ACP input when a steer joins the publication", async () => {
  const { hub, h, hold, commit } = await externalFixture();
  const entry = async (requestId: string) => h.commit(async tx =>
    +(await tx.submissionByRequest(hub.rootConversation.id, requestId))!.entry!, ctx);
  const owner = { ...await hold("original"), inputEntryIds: [await entry("original")], topicId: "root",
    modelObservation: externalObservation("acp:pi", "catalog/model") };
  const preview = externalRecallInput(owner);
  const second = await hold("steered");
  owner.inputEntryIds.push(await entry("steered"));
  owner.handoffs.push(...second.handoffs);
  expect(preview.inputEntryIds).toHaveLength(1);
  expect(externalRecallInput(owner).observeRecall).toBeUndefined();
  preview.observeRecall!({ history: "timeout" });
  await beginExternal(h, owner);
  await commit(owner);
  expect(await factFor(hub, "original")).toMatchObject({ attempts: [{ model: { recall: { history: "timeout" } } }] });
  const steered = await factFor(hub, "steered");
  expect(steered?.attempts[0]?.model).toEqual(owner.modelObservation);
  expect(steered?.attempts[0]?.model).not.toHaveProperty("recall");
});

it("recovers exactly the unresolved handoffs before queueing, after remote start and after publication", async () => {
  const { h, hold, commit, stateDir, identityDir, localEnvRoot, close } = await externalFixture();
  await hold("before");
  const started = await hold("started");
  await beginExternal(h, started);
  const done = await hold("done");
  await beginExternal(h, done);
  await commit(done);
  const ack = await hold("dispatch");
  await beginExternal(h, ack);
  await commit(ack, true);
  await close();
  const reopened = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
  const { hub } = reopened;
  expect(await factFor(hub, "before")).toMatchObject({ attempts: [{ status: "failed", reason: "handoff_interrupted" }] });
  const unknown = await factFor(hub, "started"), published = await factFor(hub, "done");
  expect(unknown).toMatchObject({ attempts: [{ reason: "external_result_unknown", publications: [] }] });
  expect(unknown?.attempts[0]?.timing?.externalMs).toBeUndefined();
  expect(published).toMatchObject({ status: "published", attempts: [{ path: "acp", publications: [{ kind: "text" }] }] });
  expect(published?.attempts[0]?.timing).toEqual({ externalMs: expect.any(Number) });
  expect(await factFor(hub, "dispatch")).toMatchObject({ attempts: [{ publications: [] }] });
  const v = await hub.getTopicView("root");
  const notes = v.messages.filter(m => m.role === "system_note");
  expect(notes).toHaveLength(2);
  for (const [requestId, failureStage] of [["before", "admission"], ["started", "external"]] as const) {
    const source = await hub.harness.commit(tx => tx.submissionByRequest(hub.rootConversation.id, requestId), ctx);
    const note = notes.find(m => m.meta?.sourceMessageId === source!.entry)!;
    expect(note.meta).toMatchObject({ path: "acp", failureStage, hubVersion: expect.any(String) });
    expect(note.id).toBeGreaterThan(+source!.entry!);
    expect(note.meta?.failureTaskId).toBeUndefined();
    expect(note.meta?.retryable).toBeUndefined();
  }
  expect((await hub.harness.snapshot(PendingExternalInputs, ctx))?.items).toEqual({});
  expect(reopened.scripted?.calls).toHaveLength(0);
});

it("rejects a delayed old answer without consuming a replacement reservation for the same input", async () => {
  const { hub, h, hold, commit } = await externalFixture();
  const first = await hold("repeat");
  await beginExternal(h, first);
  await endExternal(h, first, "aborted");
  const retry = { ...first, handoffs: await h.commit(tx => reserveExternal(tx, first.conversationId, [first.handoffs[0]!.id]), ctx) };
  await beginExternal(h, retry);
  await expect(commit(first)).rejects.toThrow("无法再次发表");
  await endExternal(h, first, "aborted");
  expect((await factFor(hub, "repeat"))?.status).toBe("running");
  await commit(retry);
  await expect(commit(retry)).rejects.toThrow("无法再次发表");
  expect(await factFor(hub, "repeat")).toMatchObject({ status: "published", attempts: [{ status: "stopped" }, { status: "published" }] });
});

it("recognizes only the attachment receipt belonging to this attempt and keeps its failure visible", async () => {
  const { hub, h, hold, commit } = await externalFixture();
  const item = await hold("asset");
  await beginExternal(h, item);
  await h.commit(async tx => {
    const s = await tx.submission(item.handoffs[0]!.id as D.SubmissionId);
    const inputEntryId = +s!.entry!, cid = s!.conversationId;
    const asset = { id: "a", kind: "file" as const, name: "private-name", size: 1, mimeType: "text/plain", url: "local" };
    for (const id of [inputEntryId + 100, inputEntryId]) {
      await tx.appendEntry(ContentPublicationEntry, cid, { data: {
        parts: [{ type: "file", assetId: asset.id, asset }], fallbackText: asset.name,
        source: { conversationId: +cid, callId: "private-tool-call" },
        delivery: { inputEntryId: id, sourceEntryId: id, digest: "private-digest" },
      } });
    }
  }, ctx);
  await endExternal(h, item, "external_incomplete");
  const next = { ...item, handoffs: await h.commit(tx => reserveExternal(tx, item.conversationId, [item.handoffs[0]!.id]), ctx) };
  await beginExternal(h, next);
  await commit(next);
  const fact = await factFor(hub, "asset");
  expect(fact).toMatchObject({ status: "published", attempts: [
    { status: "partial", reason: "external_incomplete", publications: [{ kind: "attachment" }] },
    { status: "published", publications: [{ kind: "text" }] },
  ] });
  expect(JSON.stringify(fact)).not.toContain("private-");
});

async function nativeFixture(runtimeArtifact?: string) {
  const customization = runtimeArtifact ? { runtimeArtifact, appRoot: "/fixture/app", dataDir: "/fixture/data", nodePath: process.execPath } : undefined;
  const fixture = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {}, customization } });
  const { hub } = fixture;
  const client = mockChatClient("pi");
  client.models[0]!.id = "catalog/model";
  await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, ctx);
  await hub.refreshLiveSettings();
  const assistant = { defaultModel: "", thinkingLevel: "high" as const, mainBrain: {
    provider: "acp:pi" as const, clientId: client.id, modelId: "catalog/model", thinkingLevel: "high" as const,
  } };
  await hub.collaboration.saveAgent({ ...(await hub.collaboration.listAgents()).find(a => a.id === "kulo")!, assistant });
  const runs: MockExternalRunHelpers[] = [];
  installMockExternalWorker(hub, { kind: "pi", confirmSelectedModel: true, onRun: r => { runs.push(r); } });
  return { ...fixture, runs, client };
}

it("recovers a cleared native window after interruption before the volatile queue receives it", async () => {
  const { hub, runs, close, stateDir, identityDir, localEnvRoot } = await nativeFixture();
  const window = hub._rt.chat.inputWindow;
  const enqueue = vi.spyOn(window.host, "external").mockImplementation(() => {});
  for (const id of ["one", "two"]) {
    await hub.deliverClientMessage({ type: "chat.send", requestId: id, content: id }, source.deviceId, ctx, source);
  }
  await window.flush(true);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0]![0].handoffs).toHaveLength(2);
  expect((await hub.harness.snapshot(InputWindowDoc, ctx))?.batch).toBeNull();
  expect((await factFor(hub, "one"))?.status).toBe("pending");
  await close();
  const reopened = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
  for (const id of ["one", "two"]) {
    expect(await factFor(reopened.hub, id)).toMatchObject({ status: "failed", attempts: [{ reason: "handoff_interrupted" }] });
  }
  const view = await reopened.hub.getTopicView("root");
  expect(view.messages.filter(m => m.role === "system_note")).toMatchObject([
    { meta: { failureStage: "admission", sourceMessageId: view.messages[0]!.id, path: "acp" } },
  ]);
  expect(runs).toHaveLength(0);
});

it("settles both active and queued ACP inputs on stop, without treating streamed words as an answer", async () => {
  const { hub, runs } = await nativeFixture();
  await hub.sendUserMessage("Start", { requestId: "streaming" });
  const active = await waitFor(() => runs[0], 4000);
  active.emitText("Only a fragment");
  await hub.sendUserMessage("Next", { requestId: "waiting", whenBusy: "followUp" });
  expect((await factFor(hub, "waiting"))?.status).toBe("pending");
  await hub.deliverClientMessage({ type: "chat.abort", requestId: "stop" }, source.deviceId, ctx, source);
  for (const id of ["streaming", "waiting"]) {
    expect(await factFor(hub, id)).toMatchObject({ status: "stopped", attempts: [{ reason: "aborted", publications: [] }] });
  }
  expect((await hub.getTopicView("root")).messages.some(m => m.meta?.failureStage)).toBe(false);
  expect(runs).toHaveLength(1);
});

it("keeps an external run waiting for permission without reporting a failure or issuing another run", async () => {
  const { hub, runs } = await nativeFixture();
  const spy = vi.mocked(hub.envManager.requestExternalAgent);
  const execute = spy.getMockImplementation()!, blocked = createGate(), release = createGate();
  spy.mockImplementation(async (id, req) => {
    if (req.operation === "respond") { blocked.resolve(); await release.promise; }
    return execute(id, req);
  });
  await hub.sendUserMessage("Check permissions", { requestId: "permission" });
  const first = await waitFor(() => runs[0], 4000);
  first.requestPermission("permission", "Confirm the operation");
  try {
    await blocked.promise;
    expect(first.run.state).toBe("waiting");
    expect(await factFor(hub, "permission")).toMatchObject({ status: "running" });
    const view = await hub.getTopicView("root");
    expect(view.live.runFailure).toBeUndefined();
    expect(view.messages.some(m => m.meta?.failureStage)).toBe(false);
  } finally { release.resolve(); }
  await waitFor(() => first.run.permissions.length === 0, 4000);
  first.emitText("Permission decision received.");
  first.finish();
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "assistant"), 4000);
  expect(v.messages.some(m => m.meta?.failureStage)).toBe(false);
  expect(runs).toHaveLength(1);
});

it("reports the original ACP history error and the retry's own empty preview without storing details", async () => {
  const artifact = "18a79e89c0de6521";
  const { hub, runs } = await nativeFixture(artifact);
  const evidence = vi.spyOn(hub.memoryRuntime.builtinMemory.history, "evidence")
    .mockRejectedValueOnce(new Error("private-acp-reader-error")).mockResolvedValue(undefined);
  try {
    await hub.sendUserMessage("Where did I leave my umbrella?", { requestId: "lookup" });
    const first = await waitFor(() => runs[0], 4000);
    first.finish("failed", "fixture");
    await waitFor(async () => (await factFor(hub, "lookup"))?.status === "failed", 4000);
    await hub.deliverClientMessage({ type: "chat.retry", requestId: "retry-lookup" }, source.deviceId, ctx, source);
    const next = await waitFor(() => runs[1], 4000);
    next.emitText("Done.");
    next.finish();
    await waitFor(async () => (await factFor(hub, "lookup"))?.status === "published", 4000);
    const fact = await factFor(hub, "lookup");
    expect(fact).toMatchObject({ attempts: [
      { status: "failed", model: { artifact, recall: { history: "error" } } },
      { status: "published", model: { artifact, recall: { history: "no_context" } } },
    ] });
    expect(JSON.stringify(fact)).not.toMatch(/private-acp|umbrella/);
    expect(evidence).toHaveBeenCalledTimes(2);
  } finally {
    evidence.mockRestore();
  }
});

it("accepts a native retry once, even when the client repeats its retry receipt", async () => {
  const { hub, runs } = await nativeFixture();
  await hub.sendUserMessage("Check the result", { requestId: "external" });
  const first = await waitFor(() => runs[0], 4000);
  first.finish("failed", "fixture");
  await waitFor(async () => (await factFor(hub, "external"))?.status === "failed", 4000);
  const retry = { type: "chat.retry" as const, requestId: "retry-external" };
  await hub.deliverClientMessage(retry, source.deviceId, ctx, source);
  const second = await waitFor(() => runs[1], 4000);
  await hub.deliverClientMessage(retry, source.deviceId, ctx, source);
  second.emitText("All done.");
  second.finish();
  await waitFor(async () => (await factFor(hub, "external"))?.status === "published", 4000);
  await hub.deliverClientMessage({ ...retry, requestId: "published-already" }, source.deviceId, ctx, source);
  expect(await factFor(hub, "external")).toMatchObject({ attempts: [
    { path: "acp", status: "failed", publications: [] }, { path: "acp", status: "published", publications: [{ kind: "text" }] },
  ] });
  expect(runs).toHaveLength(2);
});

it("pairs the live ACP failure to exactly this attempt's notice after retrying the same input", async () => {
  const { hub, runs } = await nativeFixture();
  await hub.sendUserMessage("Question", { requestId: "retry-fails" });
  for (const index of [0, 1]) {
    if (index) await hub.deliverClientMessage({ type: "chat.retry", requestId: "once" }, source.deviceId, ctx, source);
    const run = await waitFor(() => runs[index], 4000);
    run.finish("failed", "mock failure");
    const v = await waitForTopicSettled(hub, "root", v =>
      v.messages.filter(m => m.role === "system_note").length === index + 1 && v.live.runFailure?.noticeId === v.messages.at(-1)?.id);
    expect(v.live.runFailure).toMatchObject({ sourceMessageId: v.messages[0]!.id, stage: "external", noticeId: v.messages.at(-1)!.id });
    expect(v.live.runFailure?.taskId).toBeUndefined();
  }
});

it("does not reissue an ACP operation after losing its result", async () => {
  const { hub, runs } = await nativeFixture();
  await hub.sendUserMessage("Check the pending operation", { requestId: "uncertain" });
  const first = await waitFor(() => runs[0], 4000);
  first.emitEvent("tool", "fixture operation");
  first.finish("uncertain");
  await waitFor(async () => (await factFor(hub, "uncertain"))?.attempts[0]?.reason === "external_result_unknown", 4000);
  await expect(hub.deliverClientMessage({ type: "chat.retry", requestId: "unsafe" }))
    .rejects.toMatchObject({ code: "retry_effects_uncertain" });
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "system_note"));
  expect(v.messages.at(-1)?.meta).toMatchObject({ failureStage: "external", path: "acp" });
  expect(JSON.stringify(v.messages.at(-1))).not.toContain("fixture operation");
  expect(runs).toHaveLength(1);
});

it("does not repeat a native request when its launch receipt never reaches the Hub", async () => {
  const { hub, runs } = await nativeFixture();
  const spy = vi.mocked(hub.envManager.requestExternalAgent);
  const execute = spy.getMockImplementation()!;
  spy.mockImplementation(async (id, req) => {
    const result = await execute(id, req);
    if (req.operation === "run") throw new Error("transport interrupted");
    return result;
  });
  await hub.sendUserMessage("Check the launch", { requestId: "lost-receipt" });
  await waitFor(() => runs[0], 4000);
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "system_note"));
  expect(v.messages.at(-1)?.meta?.failureStage).toBe("external");
  expect(await factFor(hub, "lost-receipt")).toMatchObject({ attempts: [{ reason: "external_result_unknown" }] });
  await expect(hub.deliverClientMessage({ type: "chat.retry", requestId: "unsafe-retry" }))
    .rejects.toMatchObject({ code: "retry_effects_uncertain" });
  expect(runs).toHaveLength(1);
});

it("keeps a failure notice when the diagnostic fails after an ACP preview", async () => {
  const { hub, runs } = await nativeFixture();
  const original = await hub.ambientModel.status();
  const status = vi.spyOn(hub.ambientModel, "status").mockResolvedValue({ ...original, mode: "local-managed", running: true });
  const diagnostic = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockRejectedValue(new Error("private diagnostic"));
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await hub.sendUserMessage("Check the answer", { requestId: "preview" });
    const first = await waitFor(() => runs[0], 4000);
    first.emitText("Only a preview");
    first.finish("failed", "private provider");
    const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "system_note"));
    expect(v.messages.map(m => m.role)).toEqual(["user", "system_note"]);
    expect(v.messages.at(-1)?.meta).toMatchObject({ failureStage: "external", path: "acp", sourceMessageId: v.messages[0]!.id });
    expect(await factFor(hub, "preview")).toMatchObject({ status: "failed", attempts: [{ publications: [] }] });
    expect(diagnostic.mock.calls.filter(([r]) => r.diagnosticPurpose === "main_brain_failure")).toHaveLength(1);
    expect(JSON.stringify([v.messages, v.live, log.mock.calls])).not.toMatch(/private diagnostic|private provider/);
    expect(runs).toHaveLength(1);
  } finally { status.mockRestore(); diagnostic.mockRestore(); log.mockRestore(); }
});

it("does not start an ACP batch after the model's account changes without an assistant revision", async () => {
  const { hub, client, runs } = await nativeFixture();
  await hub.deliverClientMessage({ type: "chat.send", requestId: "changed-account", content: "Hello" }, source.deviceId, ctx, source);
  await hub.harness.commit(async tx => {
    (await tx.doc(KuloSettingsDoc)).externalClients![client.id]!.accountRef = "b".repeat(64);
  }, ctx);
  await hub._rt.chat.inputWindow.flush(true);
  expect(await factFor(hub, "changed-account")).toMatchObject({ attempts: [{ status: "failed", reason: "context_changed" }] });
  expect(runs).toHaveLength(0);
});
