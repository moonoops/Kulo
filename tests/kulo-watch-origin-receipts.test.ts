import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, type TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { clientDeliveryIntent } from "../packages/hub/src/delivery-receipts.js";
import type { VoiceLiveOpenInput } from "../packages/hub/src/voice-live-adapters.js";
import { voiceHistory } from "../packages/hub/src/voice-context.js";
import { VoiceCallSummaryEntry } from "../packages/hub/src/voice-call-projection.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import { historyEntryText } from "../packages/hub/src/conversation-history.js";
import { registerCleanup, waitFor } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";
import { sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";

const path = "/api/client/commands";

it("preserves Watch control identity only for a verified source and the exact same turn or task", () => {
  const source = { deviceId: "watch", kind: "watchos", name: "Watch" } as const;
  for (const control of [
    { type: "chat.abort", topicId: "room", expectedConversationId: 7, expectedWorkspaceTurnId: "first", requestId: "abort" },
    { type: "ticket.steer", ticketId: "ticket", text: "change", commandId: "steer" },
    { type: "ticket.stop", ticketId: "ticket", commandId: "stop",
      chatWork: { topicId: "room", conversationId: 7, memberId: "a", startedAt: 100, runEpoch: 1 } },
  ] as const) {
    const direct = clientDeliveryIntent(control, "watch")!;
    const relay = { ...control, originDeviceId: "watch" };
    expect(clientDeliveryIntent(relay, "phone", source)).toEqual(direct);
    expect(clientDeliveryIntent(relay, "phone")?.fingerprint).not.toBe(direct.fingerprint);
    expect(clientDeliveryIntent(relay, "phone", { ...source, deviceId: "another" })?.fingerprint).not.toBe(direct.fingerprint);
    const changed = relay.type === "chat.abort" ? { ...relay, expectedWorkspaceTurnId: "next" } : { ...relay, ticketId: "another" };
    expect(clientDeliveryIntent(changed, "phone", source)?.fingerprint).not.toBe(direct.fingerprint);
  }
});

describe.skipIf(!hasWatchTestConnector)("paired Watch delivery receipts", () => {
  it("carries a phone excerpt into a Watch call and returns only finished speech to text chat", async () => {
    let live: VoiceLiveOpenInput | undefined;
    const closed = Promise.withResolvers<void>();
    const setMuted = vi.fn();
    const f = await openWatchTestHub({ voiceOpenLive: async input => {
      live = input;
      return { inputSampleRate: 16000, outputSampleRate: 24000, closed: closed.promise,
        sendAudio: vi.fn(), setMuted, sendTaskResult: vi.fn(), sendContext: vi.fn(), sendNotification: vi.fn(),
        close: () => closed.resolve() };
    } });
    registerCleanup(f.close);
    const config = vi.spyOn(f.hub.voice, "liveConfig").mockResolvedValue({
      provider: "gemini", voice: "Kore", modelId: "test-voice", apiKey: "fixture",
    });
    registerCleanup(() => { config.mockRestore(); });
    const second = "乙案，青石台阶配木栏杆。";
    const choices = "甲案，砖墙配藤蔓。\n" + second;
    const requests: string[] = [];
    f.provider.setResponses([choices, "另外还有一张松树插画。", "按你引用的那一项来讨论。", "仍然只讨论。"]
      .map(text => (ctx: TranscriptContext) => {
        requests.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage([fauxText(text)]);
      }));
    await sendAndWait(f.hub, "比较两个庭院方案");
    await sendAndWait(f.hub, "顺便说说别的素材");
    const desktop = await waitForTopicSettled(f.hub, "root", v => v.messages.some(m => m.text.includes("松树插画")));
    const id = desktop.messages.find(m => m.text === choices)!.id;
    const turn = { type: "chat.send", topicId: "root", expectedConversationId: Number(f.hub.rootConversation.id) };
    const reply = { messageId: id, role: "assistant", text: second, excerpt: true };
    const phone = await f.request(path, "POST", { ...turn, requestId: "selected", replyTo: reply,
      content: "只谈这个，先别动工。" }, f.phone.clientToken);
    expect(phone.status).toBe(200);
    const quoted = await waitForTopicSettled(f.hub, "root", v => v.messages.some(m => m.text.includes("按你引用")));
    expect(quoted.messages.find(m => m.requestId === "selected")).toMatchObject({ replyTo: reply, sourceDeviceKind: "ios" });
    expect(requests[2]).toContain("> " + second);
    const start = await f.request("/api/voice/calls", "POST", { topicId: "root", clientId: "watch", commandId: "follow-up" });
    expect(start.status).toBe(201);
    const call = JSON.parse(start.data);
    const socket = await connectWsClient(f.origin + call.wsPath, {
      token: f.watch.clientToken, expectedSpkiSHA256: f.watch.spkiSHA256,
    });
    const voice = await waitFor(() => live, 4_000);
    const selected = voice.history?.find(m => m.role === "user" && m.text.includes("只谈这个"));
    expect(selected?.text).toContain("> " + second);
    expect(selected?.text).toContain("按当前权限核对原话和后续更正");
    expect(selected?.text).not.toContain("松树插画");
    expect(voice.webrtcOffer).toBeUndefined();
    expect(voice.autoAttachFrame).not.toBe(true);
    const spoken = "扶手再矮两厘米，只改草图。";
    const response = "可以先做一张侧视图。";
    const interrupted = "我同意现在就动工";
    const unheard = "已经完成下单";
    const interim = "临时识别文字";
    const emit = (role: "assistant" | "user", text: string, incomplete = false, id?: string) =>
      voice.onEvent({ type: "transcript", role, text, final: true, incomplete, id });
    emit("user", spoken);
    emit("assistant", response);
    // Only the first and third packets finish on the device. A replay is not extra audio.
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const after = socket.messages.length;
      voice.onEvent({ type: "audio", data: Buffer.alloc(480).toString("base64"), sampleRate: 24000 });
      const packet = await socket.waitForJson<{ playbackId: string }>(e => e.type === "audio", { after, timeoutMs: 4_000 });
      expect(packet.playbackId).toBeTypeOf("string");
      ids.push(packet.playbackId);
    }
    for (const playbackId of [ids[0], ids[0], ids[2]]) socket.send({ type: "audio.played", playbackId });
    socket.send({ type: "mute", muted: true });
    await vi.waitFor(() => expect(setMuted).toHaveBeenCalledWith(true));
    emit("user", interrupted, true, "user-cut");
    emit("assistant", unheard, true, "answer-cut");
    voice.onEvent({ type: "interrupted" });
    // Late duplicates with the same segment IDs cannot complete an interrupted agreement.
    emit("user", interrupted + "。", false, "user-cut");
    emit("assistant", unheard + "。", false, "answer-cut");
    voice.onEvent({ type: "transcript", role: "user", text: interim, final: false });
    await socket.waitForJson(e => e.type === "transcript" && e.text === interim, 4_000);
    expect((await f.request("/api/voice/calls/" + call.id, "DELETE")).status).toBe(200);
    await socket.close();
    const view = await f.hub.rootConversation.context(BG);
    const { entries } = view;
    const summary = entries.find(VoiceCallSummaryEntry.is);
    expect(summary?.data.playback).toEqual({ outputMs: 30, renderedMs: 20, rangesMs: [[0, 10], [20, 30]] });
    expect(JSON.stringify(summary)).not.toContain(ids[0]);
    const nextCall = voiceHistory(view, text => text);
    expect(nextCall.find(item => item.text.startsWith(response))?.text).toContain("0–10、20–30");
    expect(JSON.stringify(nextCall)).not.toContain(unheard);
    const turns = entries.filter(VoiceTranscriptEntry.is);
    expect(turns).toHaveLength(4);
    expect(turns.filter(e => e.data.incomplete).map(e => e.data.text).sort()).toEqual([interrupted, unheard].sort());
    expect(turns.flatMap(e => historyEntryText(e) ?? [])).toEqual([]);
    const follow = await f.request(path, "POST", { ...turn, requestId: "confirm-choice", content: "我们刚才讨论的是哪一个？" });
    expect(follow.status).toBe(200);
    const final = await waitForTopicSettled(f.hub, "root", v => v.messages.some(m => m.text === "仍然只讨论。"));
    expect(final.messages.find(m => m.requestId === "confirm-choice")?.sourceDeviceKind).toBe("watchos");
    expect(requests).toHaveLength(4);
    for (const part of [second, spoken, response, "设备回报", "0–10、20–30", "不代表用户听到或同意"]) expect(requests[3]).toContain(part);
    for (const part of [interrupted, unheard, interim, ids[0]!]) expect(requests[3]).not.toContain(part);
  }, 15_000);

  it("replays one message after a lost acknowledgement in either direction and denies changed identities or content", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const android = await f.pairAndroid();
    const coder = await f.hub.collaboration.saveAgent({ name: "Coder", instructions: "", memory: "", assistant: null });
    const room = await f.hub.collaboration.saveTopic({ title: "Test", members: ["kulo", coder.id] });
    vi.spyOn(f.hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(JSON.stringify({ ids: [coder.id] }));
    for (const viaPhone of [false, true]) {
      const requestId = viaPhone ? "relay-first" : "direct-first";
      const command = { type: "chat.send", topicId: room.id, requestId, content: "@Coder review", whenBusy: "followUp",
        expectedConversationId: room.conversationId, expectedWorkspaceRevision: room.collaboration!.revision };
      const relay = { ...command, originDeviceId: f.watch.deviceId };
      const submit = (phone: boolean) => phone ? f.request(path, "POST", relay, f.phone.clientToken) : f.request(path, "POST", command);
      const first = await submit(viaPhone);
      expect(first.status, JSON.parse(first.data).code).toBe(200);
      const again = await submit(!viaPhone);
      expect(again.status, JSON.parse(again.data).code).toBe(200);
      expect(JSON.parse(again.data).ack).toMatchObject({ ...JSON.parse(first.data).ack, deduplicated: true });
      for (const change of [{ content: "different" }, { expectedWorkspaceRevision: 777 }, { topicId: "root" }]) {
        const bad = await f.request(path, "POST", { ...relay, ...change }, f.phone.clientToken);
        expect(bad.status).toBe(409);
        expect(JSON.parse(bad.data).code).toBe("request_intent_conflict");
      }
      // Omitting the origin makes this the phone's own request, even though it has a paired Watch.
      expect((await f.request(path, "POST", command, f.phone.clientToken)).status).toBe(409);
      expect((await f.request(path, "POST", relay, android.clientToken)).status).toBe(403);
      await vi.waitFor(async () => {
        const view = await f.hub.getTopicView(room.id);
        const messages = view.messages.filter(m => m.requestId === requestId && m.role === "user");
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ sourceDeviceKind: "watchos" });
        expect(messages[0]?.workspaceMentions).toBeUndefined();
        expect(view.messages.filter(m => m.role === "assistant" && m.author?.id === coder.id)).toHaveLength(viaPhone ? 2 : 1);
      }, { timeout: 8_000 });
    }
    expect((await f.admin("/api/devices/" + f.watch.deviceId, "DELETE", { force: true })).status).toBe(200);
    expect((await f.request(path, "POST", {
      type: "chat.send", topicId: room.id, requestId: "direct-first", content: "@Coder review", whenBusy: "followUp",
      expectedConversationId: room.conversationId, expectedWorkspaceRevision: room.collaboration!.revision, originDeviceId: f.watch.deviceId,
    }, f.phone.clientToken)).status).toBe(403);
    const rejected = await f.request(path, "POST", { type: "chat.send", topicId: room.id, requestId: "revoked",
      originDeviceId: f.watch.deviceId, content: "should not be delivered" }, f.phone.clientToken);
    expect(rejected.status).toBe(403);
    expect((await f.hub.getTopicView(room.id)).messages.some(m => m.requestId === "revoked")).toBe(false);
  }, 25_000);
});
