import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager, type MainBrainToolHandler } from "@kulo/env";
import { expect, it, vi } from "vitest";
import { connectionSpeaker, privateConnectionChat } from "../packages/hub/src/connection-access.js";
import { mainBrainTopic, MainBrainScopeError } from "../packages/hub/src/main-brain-scope.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { shouldSubmitAsContextOnlyWrite } from "../packages/hub/src/main-brain-wake-gate.js";
import { WORKSPACE_WATCH_SILENT, workspaceWatchCursor, workspaceWatchRef } from "../packages/hub/src/workspace-watch.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

async function fixture() {
  const capture = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {} } });
  const invoke = capture.mock.calls.find(([handler]) => handler)?.[0] as MainBrainToolHandler;
  capture.mockRestore();
  const client = mockChatClient("pi");
  const modelId = "local-demo/test";
  client.models[0]!.id = modelId;
  await hub.harness.commit(async tx => {
    (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client };
  }, BG);
  await hub.refreshLiveSettings();
  const save = (name: string, thinkingLevel: "low" | "high") => hub.collaboration.saveAgent({
    name, memory: name + "-private", instructions: name + "-instructions",
    assistant: { defaultModel: "", thinkingLevel, mainBrain: { provider: "acp:pi", clientId: client.id, modelId, thinkingLevel } },
  });
  const a = await save("Amia", "low"), b = await save("Neon", "high");
  const topic = await hub.collaboration.saveTopic({ title: "行程", members: [a.id, b.id] });
  const runs: MockExternalRunHelpers[] = [];
  installMockExternalWorker(hub, { kind: "pi", confirmSelectedModel: true, onRun: h => { runs.push(h); } });
  const tool = (r: MockExternalRunHelpers, name: "kulo_messages" | "kulo_watch", args: Record<string, unknown>, cid?: number) => {
    const { requestId, taskId, runEpoch, mainBrain } = r.req;
    return invoke({ envId: "local", runId: requestId, taskId, runEpoch, cwd: ".", conversationId: cid ?? mainBrain!.conversationId,
      turnToken: mainBrain!.turnToken, scopeKind: "main", allowSubagents: false, name, args });
  };
  const watch = async (r: MockExternalRunHelpers) => {
    const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const ref = workspaceWatchRef(state.workspaceRuns![topic.conversationId]!.sourceEntryId, a.id);
    const after = workspaceWatchCursor(state, topic.conversationId, ref);
    await expect(tool(r, "kulo_watch", { action: "watch", ref, after })).resolves.toMatchObject({ status: "watching" });
    return ref;
  };
  const send = (text: string, target: typeof a, topicId = topic.id) =>
    hub.sendUserMessage(text, { topicId, ...picked(text, target) });
  return { hub, scripted, a, b, topic, runs, tool, watch, send };
}

it("runs two ACP members of one group independently and keeps their tool authority and authors separate", async () => {
  const { hub, a, b, topic, runs, tool, watch, send } = await fixture();
  const view = () => hub.getTopicView(topic.id, BG);
  try {
    await send("@Amia 确认车次", a);
    const first = await waitFor(() => runs[0]);
    await send("@Neon 准备清单", b);
    const second = await waitFor(() => runs[1]);
    const mainBrain = second.req.mainBrain!;
    const cid = mainBrain.conversationId;
    expect(first.req.mainBrain!.conversationId).toBe(topic.conversationId);
    expect(cid).not.toBe(topic.conversationId);
    expect(second.req.taskId).not.toBe(first.req.taskId);
    expect(second.req.sessionId).toBeUndefined();
    expect(runs.map(r => r.req.thinkingLevel)).toEqual(["low", "high"]);
    expect(mainBrain.staticPrompt).toContain("Neon-instructions");
    expect(mainBrain.enabledMcpTools).toContain("kulo_watch");
    expect(JSON.stringify(second.req)).not.toMatch(/Amia-instructions|Amia-private|Neon-private/);
    expect(second.req.prompt).toContain("确认车次");
    const state = (await hub.harness.snapshot(KuloStateDoc, BG))!;
    expect(connectionSpeaker(state, cid)).toBe(b.id);
    expect(privateConnectionChat(state, cid)).toBe(false);
    expect(() => mainBrainTopic(state, "root", cid)).toThrow(MainBrainScopeError);
    const invalid = structuredClone(state);
    invalid.workspaceReplies![cid]!.author = { id: a.id, name: a.name };
    expect(() => mainBrainTopic(invalid, topic.id, cid)).toThrow(MainBrainScopeError);
    expect(connectionSpeaker(invalid, cid)).toBeUndefined();
    delete invalid.workspaceLanes![cid];
    expect(() => mainBrainTopic(invalid, topic.id, cid)).toThrow(MainBrainScopeError);
    await expect(tool(second, "kulo_messages", {}, topic.conversationId))
      .rejects.toMatchObject({ code: "main_brain_scope_invalid" });
    await expect(tool(second, "kulo_messages", {})).rejects.toMatchObject({ code: "workspace_scope_denied" });
    const ref = await watch(second);
    await expect(tool(second, "kulo_watch", { action: "cancel", ref })).resolves.toMatchObject({ status: "cancelled" });
    second.emitText("清单准备好了");
    second.finish();
    await waitFor(async () => (await view()).messages.some(m => m.text === "清单准备好了"));
    expect((await view()).live.author?.id).toBe(a.id);
    first.emitText("已确认车次");
    first.finish();
    await waitFor(async () => (await view()).messages.length === 4);
    const messages = (await view()).messages;
    expect(messages.map(m => m.author?.id)).toEqual([undefined, undefined, b.id, a.id]);
  } finally {
    for (const run of runs) if (run.run.state === "running") run.finish("cancelled");
  }
});

it("routes an ACP member's automatic input independently of a concurrent API member", async () => {
  const { hub, scripted, b, runs, send } = await fixture();
  const api = await hub.collaboration.saveAgent({ name: "Ena", memory: "", instructions: "" });
  const group = await hub.collaboration.saveTopic({ title: "出行", members: [api.id, b.id] });
  const started = createGate(), release = createGate();
  scripted!.setHandlers({ orchestrator: [async () => { started.resolve(); await release.promise; return "人数已核实"; }] });
  try {
    await send("@Ena 核实人数", api, group.id);
    await started.promise;
    await send("@Neon 安排订票", b, group.id);
    const lane = await waitFor(() => runs[0]);
    const cid = lane.req.mainBrain!.conversationId;
    const state = await hub.harness.snapshot(KuloStateDoc, BG);
    expect(shouldSubmitAsContextOnlyWrite(false, cid, state)).toBe(true);
    expect(shouldSubmitAsContextOnlyWrite(true, group.conversationId, state)).toBe(false);
    expect(lane.req.prompt).toContain("核实人数");
    lane.emitText("已查看余票");
    lane.finish();
    await waitFor(async () => (await hub.getTopicView(group.id)).messages.some(m => m.author?.id === b.id && m.text === "已查看余票"));
  } finally { release.resolve(); }
  await waitFor(async () => (await hub.getTopicView(group.id)).messages.some(m => m.author?.id === api.id && m.text === "人数已核实"));
});

it("keeps an ACP watch silent and resumes the same member on the public answer", async () => {
  const { hub, a, b, topic, runs, watch, send } = await fixture();
  const view = () => hub.getTopicView(topic.id, BG);
  try {
    await send("@Amia 确认车次", a);
    const first = await waitFor(() => runs[0]);
    await send("@Neon 按车次安排接站", b);
    const second = await waitFor(() => runs[1]);
    const cid = second.req.mainBrain!.conversationId;
    await watch(second);
    second.run.streamingThinking = "正在关注";
    second.emitText(WORKSPACE_WATCH_SILENT.slice(0, 8));
    const overlay = () => hub._rt.mainBrain.runner.getLiveOverlay(cid);
    await waitFor(() => overlay()?.streamingThinking === second.run.streamingThinking);
    expect(overlay()?.streamingText).toBe("");
    second.emitText(WORKSPACE_WATCH_SILENT.slice(8));
    second.finish();
    await waitFor(async () => (await view()).live.workspaceTurns?.some(t => t.author.id === b.id && t.waitingFor));
    expect((await view()).messages).toHaveLength(2);
    first.emitText("确认车次 G123");
    first.finish();
    const resumed = await waitFor(() => runs[2]);
    expect(resumed.req.mainBrain!.conversationId).toBe(cid);
    expect(resumed.req.prompt).toContain("确认车次 G123");
    expect(resumed.req.prompt).toContain("按车次安排接站");
    resumed.emitText("接站安排完成");
    resumed.finish();
    await waitFor(async () => (await view()).messages.some(m => m.text === "接站安排完成"));
    expect((await view()).messages.map(m => m.author?.id)).toEqual([undefined, undefined, a.id, b.id]);
  } finally {
    for (const run of runs) if (run.run.state === "running") run.finish("cancelled");
  }
});

it("invalidates a running lane when the group's replay grant changes before ACP commits", async () => {
  const { hub, b, topic, runs } = await fixture();
  const { harness } = hub;
  const conv = await harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
  const cid = +conv.id;
  await harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    const revision = state.topics![topic.id]!.assistantRevision ?? 0;
    state.conversationToTopic![cid] = topic.id;
    state.workspaceLanes ??= {};
    state.workspaceLanes[cid] = { groupCid: topic.conversationId, memberId: b.id, topicId: topic.id,
      assistant: state.workspaceAgents![b.id]!.assistant!, revision };
    state.workspaceReplies ??= {};
    state.workspaceReplies[cid] = { author: { id: b.id, name: b.name }, remaining: [], sourceSubmissionId: 1, cursor: 0, revision };
  }, BG);
  const runner = hub._rt.mainBrain.runner;
  expect(mainBrainTopic(await harness.snapshot(KuloStateDoc, BG), topic.id, cid)?.assistant?.thinkingLevel).toBe("high");
  const pending = runner.enqueueTurn({ topicId: topic.id, conversationId: cid, promptText: "准备行程" });
  const late = await waitFor(() => runs[0], { diagnose: () => runner.getLiveOverlay(cid) });
  expect(late.req.thinkingLevel).toBe("high");
  await harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    state.workspaceMemory ??= { entries: [], receipts: {} };
    state.workspaceMemory.replayRevision ??= {};
    state.workspaceMemory.replayRevision[topic.conversationId] = 1;
  }, BG);
  late.emitText("revoked-response");
  late.finish();
  await pending.done;
  expect(JSON.stringify((await conv.entries({}, 10, undefined, BG)).items)).not.toContain("revoked-response");
  expect((await harness.snapshot(MainBrainStateDoc, BG))?.sessions[cid]).toBeUndefined();
});
