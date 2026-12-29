import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, ToolResultEntry, type ConversationView, type EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { extractDisplayMessages, extractLiveState } from "../packages/hub/src/hub-display-projection.js";
import { buildContinuousFlushBatch, extractEntryTextAndRole, withMemoryInputBoundary } from "../packages/hub/src/memory-flush.js";
import { loadSearchEvidencePrefix, SearchEvidenceHistory } from "../packages/hub/src/search.js";
import { CoordinatorEventEntry, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { ContentPublicationEntry, KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { VoiceCallSummaryEntry } from "../packages/hub/src/voice-call-summary.js";
import { collectVoiceReplies, ticketVoiceRoute, type VoiceReplyRoute } from "../packages/hub/src/voice-delivery.js";
import { formatVoiceReply } from "../packages/hub/src/voice-reply-format.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import { textTurn, toolTurn } from "./helpers/hub-harness.js";

const entry = (id: number, kind: string, data: object, model: unknown[] = []) =>
  ({ id, conversationId: 5, kind, data, model } as unknown as EntryRecord);
const route = (delivery: VoiceReplyRoute["delivery"]): VoiceReplyRoute => ({ callId: "call", delegationId: "task", delivery });
const delegation = (delivery: VoiceReplyRoute["delivery"]) =>
  entry(1, "kulo.voice.delegation", { voiceReply: route(delivery), rawUserText: "后台请求" });
const result = (id: number, text: string, data: object = {}) => entry(id, AssistantEntry.kind, data, [textTurn(text)]);
const transcript = entry(5, VoiceTranscriptEntry.kind, { callId: "call", text: "用户原话", video: true, createdAt: 44, role: "user", memoryAuthorized: true });
const summary = entry(6, VoiceCallSummaryEntry.kind, {
  callId: "call", durationMs: 60000, startedAt: 1, endedAt: 60001, turnCount: 1, video: true, brief: "摘要", delegatedTicketIds: [],
});
const user = entry(10, KuloUserEntry.kind, { text: "后续问题", kuloContentVersion: 1, attachments: [] });
const identity = (s: string) => s;
const render = (es: EntryRecord[]) => extractDisplayMessages(es, { includeToolResults: true });

describe("call delivery boundaries", () => {
  it.each(["voice", "internal", "auto", "chat"] as const)("hides partial text, thinking, tool activity and dispatches for %s", delivery => {
    const request = delegation(delivery);
    const turn = toolTurn("kulo_dispatch", { title: "后台工单" }, "dispatch");
    turn.content.unshift({ type: "thinking", thinking: "后台思考" }, { type: "text", text: "后台草稿" });
    const intermediate = entry(2, AssistantEntry.kind, {}, [turn]);
    const tool = entry(3, ToolResultEntry.kind, {}, [{
      role: "toolResult", toolName: "kulo_dispatch", toolCallId: "dispatch",
      content: [{ type: "text", text: JSON.stringify({ ticket: { id: "t", title: "后台工单" } }) }],
    }]);
    const es = [request, intermediate, tool, transcript];
    const live = extractLiveState({ entries: es, docs: { "pi.live": {
      run: { first: 1 }, generation: { message: turn }, tools: [{ callId: "dispatch", name: "kulo_dispatch", output: "后台日志" }],
    } } } as unknown as ConversationView);
    expect(live.busy).toBe(true);
    expect(live.voiceDelegation).toBe(true);
    expect(live.activeTools).toEqual([]);
    expect(live.streamingThinking).toBeUndefined();
    expect(live.streamingText).toBeUndefined();
    expect(render(es)).toEqual([]);
    expect(collectVoiceReplies(es, identity)).toEqual([]);
    const final = textTurn("[KULO_CALL_TEXT]\n完整结果");
    final.content.unshift({ type: "thinking", thinking: "后台思考" });
    es.push(summary, entry(7, AssistantEntry.kind, {}, [final]), user, result(11, "正常回复"));
    const publicResult = delivery === "chat" || delivery === "auto";
    const messages = render(es);
    expect(messages.map(m => m.text)).toEqual(["视频通话 · 1分", ...(publicResult ? ["完整结果"] : []), "后续问题", "正常回复"]);
    expect(JSON.stringify(messages)).not.toMatch(/后台|用户原话|摘要|KULO_CALL/);
    expect(collectVoiceReplies(es, identity)).toEqual([{ ...route(publicResult ? "chat" : delivery), id: 7, text: "完整结果" }]);
    expect(extractEntryTextAndRole(transcript, identity)).toEqual({ role: "user", text: "[视频通话] 用户原话", timestamp: 44 });
    expect(extractEntryTextAndRole(request, identity)).toBeUndefined();
    const memory = buildContinuousFlushBatch(es, 1, 0, 10000, identity);
    expect(memory.items.map(item => item.text)).toEqual(["[视频通话] 用户原话", ...(publicResult ? ["完整结果"] : []), "后续问题", "正常回复"]);
  });

  it("keeps historical private answers out of cold and warm pages while retaining chosen written results", async () => {
    for (const delivery of ["internal", "chat", "voice"] as const) {
      const request = delegation(delivery), answer = result(8, "结果");
      const prior = [request, transcript, summary];
      const prefix = await loadSearchEvidencePrefix({ entries: vi.fn(async () => ({ items: [...prior].reverse() })) } as never, answer, BG);
      for (const history of [prior, prefix]) {
        const cache = new SearchEvidenceHistory();
        cache.remember(history);
        const hydrated = cache.projectionEntries([answer]);
        expect(extractDisplayMessages(hydrated).map(m => m.text)).toEqual(delivery === "chat" ? ["结果"] : []);
        expect(collectVoiceReplies(hydrated, identity)).toEqual([{ ...route(delivery), id: 8, text: "结果" }]);
      }
    }
  });

  it("recovers the delivery decision when the memory cursor starts after a call delegation", async () => {
    const publication = entry(7, ContentPublicationEntry.kind, { parts: [{ type: "markdown", text: "详情" }] });
    for (const delivery of ["internal", "voice", "chat"] as const) {
      const page = [transcript, summary, publication, result(8, "结果"), user, result(11, "后续回复")];
      const conversation = { entries: vi.fn(async () => ({ items: [delegation(delivery)] })) };
      const entries = await withMemoryInputBoundary(conversation as never, page, BG);
      const batch = buildContinuousFlushBatch(entries, 5, 0, 10000, identity);
      expect(batch.items.map(item => item.text)).toEqual(["[视频通话] 用户原话", ...(delivery === "chat" ? ["详情", "结果"] : []), "后续问题", "后续回复"]);
      expect(batch.nextLastFlushedEntryId).toBe(11);
      conversation.entries.mockClear();
      await withMemoryInputBoundary(conversation as never, [transcript, user, result(11, "后续回复")], BG);
      expect(conversation.entries).not.toHaveBeenCalled();
    }
  });

  it("keeps late ACP answers tied to their own input even with other turns queued", () => {
    const entries = [delegation("internal"), user, result(11, "后台核对", { voiceReply: route("internal") }),
      entry(12, "kulo.voice.delegation", { voiceReply: route("voice") }), result(13, "普通回复", { voiceReply: null })];
    expect(render(entries).map(m => m.text)).toEqual(["后续问题", "普通回复"]);
    expect(collectVoiceReplies(entries, identity).map(r => r.text)).toEqual(["后台核对"]);
    expect(render([entry(1, "kulo.voice.delegation", {}), result(2, "旧版自动回复")])).toEqual([]);
    expect(render([user, result(11, "[KULO_CALL_CONTEXT]\n普通文本")])[1]?.text).toBe("[KULO_CALL_CONTEXT]\n普通文本");
  });

  it("retains reviewed worker results on their original call and conversation", async () => {
    const tx = { entry: vi.fn(async () => delegation("voice")) };
    const ticket = { memberExecution: { sourceEntryId: 1 }, originConversationId: 5 };
    const voiceReply = await ticketVoiceRoute(tx, ticket as never);
    expect(voiceReply).toEqual(route("voice"));
    expect(await ticketVoiceRoute(tx, { ...ticket, originConversationId: 6 } as never)).toBeUndefined();
    for (const kind of [WorkerRelayEntry.kind, CoordinatorEventEntry.kind]) {
      const relay = entry(7, kind, { voiceReply, sourceEntryKind: WorkerRelayEntry.kind, state: "ready" });
      const es = [relay, result(8, "核对结果")];
      expect(render(es)).toEqual([]);
      expect(collectVoiceReplies(es, identity).map(r => r.text)).toEqual(["核对结果"]);
    }
  });

  it("never claims unpublished code or tables were sent to chat", () => {
    const pub = entry(2, ContentPublicationEntry.kind, { fallbackText: "私有附件", parts: [] });
    expect(render([delegation("internal"), pub])).toEqual([]);
    expect(render([delegation("chat"), pub])[0]?.text).toBe("私有附件");
    const text = "开头\n~~~js\n1\n~~~\n|x|y|\n|---|---|\n|1|2|\n" + "很长".repeat(200);
    expect(formatVoiceReply(text, 120, false)).not.toContain("聊天");
    expect(formatVoiceReply(text, 120)).toContain("完整内容见聊天");
  });
});
