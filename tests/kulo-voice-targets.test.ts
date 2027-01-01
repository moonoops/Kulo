import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { VoiceCallSession, VoiceCallTargets } from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { conversationAcceptsVoiceImage } from "../packages/hub/src/voice-delegation.js";
import type { VoiceLiveOpenInput } from "../packages/hub/src/voice-live-adapters.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { stubCleanHubEnv } from "./helpers/push-harness.js";
import { createDeferred } from "./helpers/temp-env.js";

beforeEach(stubCleanHubEnv);
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const sendNotification = vi.fn();
  const open = vi.fn(async (_input: VoiceLiveOpenInput) => {
    const closed = createDeferred();
    return {
      inputSampleRate: 16000, outputSampleRate: 24000, closed: closed.promise, close: () => closed.resolve(),
      sendNotification, sendTaskResult: vi.fn(), sendAudio: vi.fn(), setMuted: vi.fn(), sendContext: vi.fn(),
    };
  });
  const f = await createHubFixture({
    http: true, fallback: "已核查", hubInit: { voiceOpenLive: open },
    scripted: { models: [{ id: "test-model", input: ["text"] }, { id: "other-model", input: ["text", "image"] }] },
    config: { model: { subscriptionModels: { openai: [{ id: "test-model" }, { id: "other-model" }] } } },
  });
  const { hub } = f;
  vi.spyOn(hub.voice, "liveConfig").mockResolvedValue({ provider: "openai", modelId: "gpt-live-1.2", apiKey: "test", voice: "marin" });
  const add = (name: string, defaultModel: string) => hub.collaboration.saveAgent({
    name, avatar: "rabbit", instructions: name + "-profile", memory: name + "-private",
    assistant: { defaultProvider: "openai", defaultModel, thinkingLevel: "off" },
  });
  const a = await add("Alice", "test-model"), b = await add("Betty", "other-model");
  const t = await hub.collaboration.saveTopic({ title: "讨论", members: [a.id, b.id] });
  const selection = { targetAgentId: b.id, expectedWorkspaceRevision: t.collaboration!.revision };
  const input = { ...selection, topicId: t.id, clientId: "web", commandId: "first" };
  const targets = (id: string) => "/api/voice/targets?topicId=" + encodeURIComponent(id);
  const post = (body: object) => f.api!.post<VoiceCallSession>("/api/voice/calls", body);
  const attach = async (commandId: string, targetAgentId: string) => {
    const call = await hub.voiceCalls.create({ ...input, commandId, principalId: "local", targetAgentId });
    const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn() });
    await hub.voiceCalls.attach(call.id, "local", socket as unknown as WebSocket);
    return { call, live: open.mock.calls.at(-1)![0], socket };
  };
  return { hub, api: f.api!, open, sendNotification, post, targets, a, b, t, selection, input, attach,
    host: { harness: hub.harness, models: f.models, providerId: "openai", envs: () => hub.envManager.listEnvs() } };
}

describe("one explicitly selected participant per group call", () => {
  it("projects only public callable members, never auto-selects, validates direct and group scopes before opening media", async () => {
    const { api, hub, targets, input, a, b, t, open, post } = await fixture();
    const item = await hub.collaboration.saveTopic({ title: "事项", parentId: t.id, members: [a.id] });
    expect((await api.get(targets(t.id), { token: null })).status).toBe(401);
    const listed = await api.get<VoiceCallTargets>(targets(t.id));
    expect(listed.status).toBe(200);
    expect(listed.data).toEqual({ topicId: t.id, kind: "group", revision: t.collaboration!.revision,
      members: [a, b].map(({ id, name, avatar }) => ({ id, name, avatar })) });
    expect((await api.get<VoiceCallTargets>(targets(a.topicId))).data).toMatchObject({ kind: "direct", members: [{ id: a.id }] });
    expect((await api.get<VoiceCallTargets>(targets(item.id))).data.members.map(m => m.id)).toEqual([a.id]);
    for (const topicId of [t.id, item.id]) {
      const missing = await post({ topicId, clientId: "phone", commandId: "missing" });
      expect(missing.status).toBe(409);
      expect(missing.text).toContain("voice_target_required");
    }
    for (const change of [{ topicId: a.topicId }, { topicId: item.id }, { topicId: "root" }, { targetAgentId: "orchestrator" },
      { targetAgentId: "kulo" }, { expectedWorkspaceRevision: 0 }]) {
      expect((await post({ ...input, ...change })).text).toContain("voice_target_changed");
    }
    expect((await post({ ...input, expectedWorkspaceRevision: "1" })).status).toBe(400);
    const direct = await post({ topicId: a.topicId, clientId: "phone", commandId: "direct" });
    expect(direct.status).toBe(201);
    await api.del("/api/voice/calls/" + direct.data.id);
    await hub.collaboration.saveAgent({ ...b, enabled: false });
    expect((await api.get<VoiceCallTargets>(targets(t.id))).data.members.map(m => m.id)).toEqual([a.id]);
    expect((await post(input)).text).toContain("voice_target_changed");
    expect(open).not.toHaveBeenCalled();
  });

  it("binds command replay, WebRTC fallback, and pending calls to the selected member and device", async () => {
    const { api, hub, input, a, b, t, post } = await fixture();
    const created = await post({ ...input, webrtc: true, video: true });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({ topicId: t.id, targetAgentId: b.id, targetAgentName: b.name });
    expect((await post(input)).data.id).toBe(created.data.id);
    expect((await post({ ...input, targetAgentId: a.id })).text).toContain("voice_call_command_conflict");
    await api.del("/api/voice/calls/" + created.data.id);
    const fallback = { ...input, commandId: "fallback", resumeCallId: created.data.id, callGroupId: created.data.callGroupId };
    for (const change of [{ targetAgentId: a.id }, { clientId: "other" }, { resumeCallId: "other" }, { callGroupId: "other" }]) {
      expect((await post({ ...fallback, ...change })).text).toContain("voice_resume_invalid");
    }
    const resumed = await post(fallback);
    expect(resumed.status).toBe(201);
    expect(resumed.data).toMatchObject({ callGroupId: created.data.callGroupId, targetAgentId: b.id });
    await hub.collaboration.saveTopic({ id: t.id, revision: t.collaboration!.revision, members: [a.id] });
    expect(hub.voiceCalls.hasActiveOrPendingCallForTopic(t.id)).toBe(false);
    expect((await post({ ...input, commandId: "again" })).text).toContain("voice_target_changed");
  });

  it("uses the chosen profile and image model, delivers only that call's replies and keeps separate history", async () => {
    const { hub, sendNotification, t, a, b, attach, host, selection } = await fixture();
    const { live, call } = await attach("call-b", b.id);
    expect(live.instructions).toContain("Betty-profile");
    expect(live.instructions).not.toMatch(/Alice-profile|Betty-private|Alice-private/);
    expect(await conversationAcceptsVoiceImage(host, t.conversationId, selection)).toBe(true);
    expect(await conversationAcceptsVoiceImage(host, t.conversationId, { ...selection, targetAgentId: a.id })).toBe(false);
    live.onEvent({ type: "transcript", role: "assistant", final: true, id: "tx", text: "Betty 通话记录" });
    const sorter = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson");
    await live.onDelegate({ id: "d", text: "@Alice 看看数据。", delivery: "chat" });
    await vi.waitFor(async () => {
      const messages = (await hub.getTopicView(t.id, BG)).messages;
      expect(messages.find(m => m.role === "assistant")?.author?.id).toBe(b.id);
      expect(sendNotification).toHaveBeenCalledTimes(1);
    }, { timeout: 5000 });
    expect(sorter.mock.calls.some(([p]) => p.systemPrompt.startsWith("Route one group chat message"))).toBe(false);
    hub.voiceCalls.taskUpdated(t.id, "foreign-task", "其他工单", "completed");
    hub.voiceCalls.topicUpdated(t.id, [{ id: 9999, role: "assistant", text: "群内其他回答" }], { busy: false, activeTools: [], queuedCount: 0 });
    await hub.voiceCalls.end(call.id, "local");
    expect(sendNotification).toHaveBeenCalledTimes(1);
    const turns = await hub.getVoiceCallTranscript(t.id, call.id);
    expect(turns).toMatchObject([{ role: "assistant", targetAgentId: b.id, targetAgentName: b.name }]);
    const second = await attach("call-a", a.id);
    expect(second.call.callGroupId).not.toBe(call.callGroupId);
    expect(JSON.stringify(second.live.history)).not.toContain("Betty 通话记录");
    second.live.onEvent({ type: "transcript", role: "user", final: true, id: "tx2", text: "新的问题" });
    await hub.voiceCalls.end(second.call.id, "local");
    await vi.waitFor(async () => {
      const summaries = (await hub.getTopicView(t.id, BG)).messages.flatMap(m => m.voiceSummary ? [m.voiceSummary] : []);
      expect(summaries).toMatchObject([b, a].map(({ id, name }) => ({ targetAgentId: id, targetAgentName: name, delegatedTicketIds: [] })));
    });
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.workspaceReplies?.[String(t.conversationId)]?.author.id).toBe(b.id);
  });
});
