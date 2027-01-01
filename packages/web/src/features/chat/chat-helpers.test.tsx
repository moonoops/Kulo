import { createRef } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import type { ButtonProps } from "@heroui/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DIAGRAM_DEFAULT_DARK_VARS, messagePartFallback, wrapInlineDiagramDocument, type ChatAttachment, type ChatDisplayItem,
  type ChatReplyReference, type MessagePart, type UiCardSnapshot, type WebSource, type VoiceCallSummaryView,
} from "@kulo/protocol";
import { deferred } from "../../../test/helpers/react-harness";
import { kuloRest } from "../../kulo-api";
import { composerPlaceholder, KuloComposer, topicComposerPlaceholder, type DraftAttachment } from "../../kulo-composer";
import { setLanguage } from "../../kulo-i18n";
import { KULO_ICONS } from "../../kulo-icons";
import { KuloMarkdown } from "../../kulo-markdown";
import { GeneratedCard } from "../genui/generated-card";
import { voiceApi } from "../voice/voice-api";
import { mergeChatSubmissions } from "./reliable-outbox";
import { composerEnterAction as enterAct, insertComposerNewline as insNl,
  resolveComposerAction as act,
  resolveComposerActions as acts } from "../../kulo-composer";
import { ConnectedMessageContent } from "./connected-message-content";
import { SearchExcerpt } from "./conversation-library";
import { ConversationHistoryPanel } from "./conversation-history-panel";
import { ConversationMessageList, ConversationMessageRow, localizeSystemNoteText as locNote } from "./conversation-message-row";
import { mergeLocatedMessages, searchExcerptParts as parts, visibleMessageId } from "./conversation-files-button";
import { ConversationOutline } from "./conversation-scene";
import { activeConversationTurn as activeTurn, buildConversationTurns as turnsOf,
  conversationTurnId as turnId } from "./conversation-scene";
import { ConversationScene, RecommendedTasks, shouldCenterConversation as center } from "./conversation-scene";
import { DeviceInvitationCopies, type IssuedInvitation } from "./use-chat-submission";
import { materializeStandaloneDiagramSvg as toSvg, resolveCssColorToSrgb as toSrgb } from "./inline-diagram";
import { registerMedia } from "./media-message";
import { MessageActions, messageQuote } from "./message-actions";
import { MessageContent } from "./connected-message-content";
import { MessageMotion, StreamingMessage, messageMotionKey as mKey, responseMotionScopes as scopes } from "./message-motion";
import { MessageReply } from "./message-actions";
import { MessageSources, safeSourceUrl, searchSuggestionsDocument as sugDoc } from "./message-sources";
import { formatMessageTime as fmtTime } from "./message-actions";
import { outboxSubmissions } from "./reliable-outbox";
import type { ReliableOutboxRecord } from "./reliable-outbox";
import { consumeReplyDraft as consume, messageReply, replyPreview, restoreReplyDraft as restore } from "./message-actions";
import { mergeResponseMessages } from "./conversation-message-row";
import { KuloThinkingIndicator } from "./thinking-indicator";
import { computeChatScrollState as scrollState } from "./use-chat-autoscroll";
import {
  consolidateVoiceCallSummaries, formatVoiceCallSummaryDuration as fmtDur,
  formatVoiceCallSummaryHeadline as fmtHead,
  VOICE_CALL_MERGE_GAP_MS, VoiceCallSummaryCard,
} from "./voice-call-summary";
import { VoiceMessage, voiceBubbleWidth as vWidth, voiceDuration as vDur } from "./voice-message";
import type { VoiceRecording } from "./voice-recorder";
import { transcribeVoiceRecording as transcribe } from "./voice-recorder";

const voice = vi.hoisted(() => ({
  phase: "idle" as "idle" | "requesting" | "recording" | "transcribing" | "error",
  duration: 0, progress: undefined as number | undefined, levels: [] as number[],
  error: undefined as string | undefined, canRetry: false,
  start: vi.fn(), stop: vi.fn(), discard: vi.fn(), retry: vi.fn(),
}));
const presses = vi.hoisted(() => [] as Array<NonNullable<ButtonProps["onPress"]>>);
vi.mock("./voice-recorder", async (orig) => ({ ...await orig<typeof import("./voice-recorder")>(), useVoiceRecorder: () => voice }));
vi.mock("@heroui/react", async (orig) => {
  const actual = await orig<typeof import("@heroui/react")>();
  const Button = (props: ButtonProps) => {
    if (props.onPress && String(props.className).includes("kulo-message-reply-trigger")) {
      presses.push(props.onPress);
    }
    return <actual.Button {...props} />;
  };
  return { ...actual, Button };
});
const noop = () => undefined;
const trNoop = async () => "";
const DIS = /\sdisabled(?:=|\s|>)/;
const STOP_RE = /<button\b[^>]*aria-label="停止生成"[^>]*>([\s\S]*?)<\/button>/;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const al = (s: string) => `aria-label="${s}"`;
const btn = (h: string, l: string) => h.match(new RegExp(`<button\\b[^>]*${al(l)}[^>]*>`))?.[0] ?? "";
const bDis = (h: string, l: string) => btn(h, l).includes("disabled");
const ok = (h: string, y: string[], n: string[] = []) => {
  y.forEach((s) => expect(h).toContain(s));
  n.forEach((s) => expect(h).not.toContain(s));
};
const WEBM = "audio/webm";
const PNG = "image/png";
const VW = "voice.webm";
const u = (id: number, text: string, p?: Partial<ChatDisplayItem>): ChatDisplayItem => ({ id, role: "user", text, ...p });
const as = (id: number, text: string, p?: Partial<ChatDisplayItem>): ChatDisplayItem => ({ id, role: "assistant", text, ...p });
const att = (p: Partial<ChatAttachment> = {}): ChatAttachment =>
  ({ id: "a", name: VW, kind: "audio", size: 4096, mimeType: WEBM, url: "/u/a", ...p });
const mc = (item: ChatDisplayItem, onNavigateReply?: (id: number) => void) =>
  render(<MessageContent item={item} onNavigateReply={onNavigateReply} />);
const comp = (p: Partial<Parameters<typeof KuloComposer>[0]> = {}) => render(
  <KuloComposer draftText="草稿" onDraftTextChange={noop} attachments={[]} onEnqueueFiles={noop} onRemoveAttachment={noop} onRetryAttachment={noop} onCancelAttachment={noop} onSubmit={noop} connected placeholder="输入" {...p} />,
);
const draft = (p: Partial<DraftAttachment> = {}): DraftAttachment =>
  ({ localId: "d1", name: VW, kind: "audio", size: 4096, mimeType: WEBM, status: "uploading", progress: 0, ...p });
const rels: Array<() => void> = [];
const resetVoice = () =>
  Object.assign(voice, { phase: "idle", duration: 0, progress: undefined, levels: [], error: undefined, canRetry: false });
beforeEach(resetVoice);
afterEach(() => {
  presses.length = 0;
  rels.splice(0).forEach((r) => r());
  setLanguage("zh-CN");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("composer voice, stop pill, media, keyboard & actions", () => {
  const SEND = "发送";
  const MIC = "语音输入";
  const ACT = 'data-voice-active="true"';
  const ADIS = 'aria-disabled="true"';
  const disBtn = (h: string, l: string) => DIS.test(btn(h, l));
  const vc = (v: Partial<typeof voice> = {}) => {
    Object.assign(voice, v);
    return comp({ onAbort: noop, onTranscribeVoice: trNoop });
  };
  const idle = vc();
  eq([disBtn(idle, MIC), disBtn(idle, SEND)], [false, false]);
  ok(idle, ["草稿</textarea>"], ["kulo-composer-waveform"]);
  const rec = vc({ phase: "recording", duration: 13.6, levels: [0.1, 0.7, 0.3] });
  ok(rec, [ACT, 'class="kulo-composer-waveform"', 'role="timer" aria-live="off">00:13'], ["<textarea"]);
  eq([bDis(rec, "停止录音并转写"), bDis(rec, "取消录音"), btn(rec, SEND)], [false, false, ""]);
  const req = vc({ phase: "requesting" });
  ok(req, ["连接中"]);
  eq([btn(req, "正在连接麦克风").includes(ADIS), bDis(req, "取消录音")], [true, false]);
  const up = vc({ phase: "transcribing", progress: 47 });
  eq([up.includes("上传中 47%"), btn(up, "正在转写").includes(ADIS), bDis(up, "取消转写"), btn(up, SEND)], [true, true, false, ""]);
  ok(vc({ phase: "transcribing", progress: 100 }), [">转写中</span>"], ["已发送", "正在发送语音"]);
  const err = vc({ phase: "error", error: "转写暂不可用", canRetry: true });
  ok(err, ['role="alert">转写暂不可用', "重试转写", "草稿</textarea>"], [ACT]);
  eq([bDis(err, "丢弃录音"), disBtn(err, MIC)], [false, true]);
  resetVoice();
  const eb = comp({ draftText: "", busy: true, onAbort: noop, onTranscribeVoice: trNoop });
  ok(btn(eb, "停止生成"), ["button--primary"], ["button--danger"]);
  eq(disBtn(eb, MIC), false);
  [{ draftText: "", isSendDisabled: false }, { draftText: "草稿", isSendDisabled: true }].forEach((p) => {
    const h = comp({ ...p, busy: true, onAbort: noop });
    ok(h.match(STOP_RE)?.[1] ?? "", [`d="${KULO_ICONS.stop}"`, 'fill="currentColor"', 'stroke="none"'], [`d="${KULO_ICONS.pause}"`]);
    ok(h, [], [al(SEND)]);
  });
  const inter = comp({ draftText: "插话", busy: true, onAbort: noop, onTranscribeVoice: trNoop });
  const sm = inter.match(STOP_RE);
  ok(sm?.[0] ?? "", ["kulo-composer-control"], ["disabled"]);
  ok(sm?.[1] ?? "", [`d="${KULO_ICONS.stop}"`]);
  ok(btn(inter, SEND), ["button--primary"], ["disabled"]);
  eq(disBtn(inter, MIC), false);
  const off = (canQueueMessages: boolean, attachments: DraftAttachment[] = []) =>
    bDis(comp({ draftText: "离线", connected: false, canQueueMessages, attachments }), SEND);
  eq([off(true), off(false), off(true, [draft({ status: "error", error: "失败" })])], [false, true, true]);
  ok(comp(), [al("添加附件"), al(MIC), 'class="textarea']);
  ok(comp({ allowAttachments: false }), [], [al("添加附件"), 'type="file"']);
  const proc = comp({ attachments: [draft({ progress: 100 })] });
  ok(proc, ["正在处理…", al(`取消上传 ${VW}`), 'data-file-type="audio"']);
  eq(bDis(proc, SEND), true);
  const fail = comp({ attachments: [draft({ status: "error", error: "上传已取消" })] });
  ok(fail, ["上传已取消", "草稿</textarea>", al(`重试上传 ${VW}`), al(`移除 ${VW}`)]);
  eq(bDis(fail, SEND), true);
  const rdy = comp({ draftText: "", attachments: [draft({ status: "ready", progress: 100, attachment: att() })] });
  eq([bDis(rdy, SEND), rdy.includes("就绪")], [false, false]);
  const img = comp({
    attachments: [draft({
      kind: "image", name: "s.png", mimeType: PNG, status: "ready", previewUrl: "blob:https://kulo.test/p",
      attachment: att({ kind: "image", name: "s.png", mimeType: PNG }),
    })],
  });
  ok(img, ['data-kind="image"', al("预览 s.png"), al("移除 s.png"), "aria-keyshortcuts="], ["就绪", 'data-file-type="image"']);
  const ke = (p = {}) => ({ key: "Enter", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...p });
  const [MAC, NL, SD] = ["MacIntel", "newline", "send"];
  [MAC, "MacIntel Apple Silicon", "iPad"].forEach((p) => eq(enterAct(ke({ altKey: true }), p), NL));
  ["Win32", "Windows", "Linux x86_64", "Linux"].forEach((p) => eq(enterAct(ke({ ctrlKey: true }), p), NL));
  [MAC, "Win32", "Linux x86_64"].forEach((p) => eq([enterAct(ke(), p), enterAct(ke({ shiftKey: true }), p)], [SD, NL]));
  ([[{ metaKey: true }, MAC], [{ ctrlKey: true }, MAC], [{ altKey: true }, "Win32"], [{ key: "a" }, "Linux"]] as const)
    .forEach(([m, p]) => eq(enterAct(ke(m), p), undefined));
  eq([insNl("甲乙", 1, 1), insNl("甲替乙", 1, 2), insNl("", 0, 0)],
    [{ text: "甲\n乙", caret: 2 }, { text: "甲\n乙", caret: 2 }, { text: "\n", caret: 1 }]);
  const st = (p = {}) =>
    ({ busy: false, canStop: true, needsConfiguration: false, hasPayload: false, hasAttachments: false, canCall: true, ...p });
  const pa = (primary: string, showStop: boolean) => ({ primary, showStop });
  [{}, { needsConfiguration: true }, { hasPayload: true, allowBusySend: false }, { hasAttachments: true, allowBusySend: false }]
    .forEach((p) => eq(acts(st({ ...p, busy: true })), pa("stop", false)));
  eq([acts(st({ busy: true, hasPayload: true })), acts(st({ busy: true, hasAttachments: true })),
    acts(st({ busy: true, hasPayload: true, canStop: false }))],
    [pa(SD, true), pa(SD, true), pa(SD, false)]);
  eq([{}, { hasPayload: true }, { hasAttachments: true }, { canCall: false },
    { busy: true, canStop: false },
    { needsConfiguration: true }]
    .map((p) => act(st(p))), ["call", SD, SD, SD, SD, "configure"]);
});

class TestMedia extends EventTarget {
  currentTime = 0;
  duration = 20;
  readyState = 1;
  paused = true;
  ended = false;
  pause = vi.fn();
  seek(t: number) {
    this.currentTime = t;
    this.dispatchEvent(new Event("timeupdate"));
  }
  finish() {
    this.ended = true;
    this.currentTime = this.duration;
    this.dispatchEvent(new Event("ended"));
  }
}

it("voice bubbles, playback, summary & transcription", async () => {
  const VM = "kulo-voice-message";
  const CA = "kulo-chat-audio";
  const va = att({ id: "v", name: "语音.m4a", presentation: "voice", url: "/u/v", mimeType: "audio/mp4", recordedDuration: 7.2 });
  ok(mc(u(1, "", { attachments: [va] })), [VM], [CA, "kulo-chat-media-title", "播放速度", "音量"]);
  ok(mc(u(2, "", { attachments: [{ ...va, presentation: undefined }] })), [CA, 'data-file-type="audio"'], [VM]);
  ok(mc(as(3, "", { attachments: [va] })), [VM], [CA, "autoplay"]);
  ok(mc(as(4, "", { attachments: [{ ...va, presentation: undefined }] })), [CA], [VM]);
  const dur = (seconds: number, approximate: boolean) => ({ seconds, approximate });
  eq([vDur(va), vDur({ ...va, duration: 6.8 }), vDur({ ...va, duration: 6.8 }, 6.7),
    vDur({ duration: NaN, recordedDuration: 4 }, Infinity), vDur({ duration: -1, recordedDuration: NaN })],
    [dur(7.2, true), dur(6.8, false), dur(6.7, false), dur(4, true), dur(0, false)]);
  const est = render(<VoiceMessage asset={va} />);
  ok(est, ["约 8″", al("播放语音，约8秒"), "kulo-voice-bubble", '<audio src="/u/v"', 'hidden=""', 'aria-pressed="false"']);
  expect(est).not.toMatch(/autoPlay|autoplay/);
  ok(render(<VoiceMessage asset={{ ...va, duration: 6.5 }} />), ["7″"], ["约"]);
  eq([vWidth(0), vWidth(1000), vWidth(Infinity), vWidth(10) > vWidth(2)], [120, 260, 120, true]);
  const reg = (m: TestMedia, k: string) => rels[rels.push(registerMedia(m as unknown as HTMLMediaElement, k)) - 1]!;
  const mk = (k: string) => {
    const m = new TestMedia();
    return { m, off: reg(m, k) };
  };
  const a = mk("vp:t1");
  a.m.seek(4.5);
  a.off();
  const [b, c, d] = [mk("vp:t1"), mk("vp:t2"), mk("vp:n1")];
  d.m.seek(3);
  d.off();
  reg(d.m, "vp:n2");
  const r = mk("vp:rel");
  r.m.seek(6);
  r.m.readyState = 0;
  r.m.seek(0);
  r.m.readyState = 1;
  r.m.dispatchEvent(new Event("loadedmetadata"));
  const fin = mk("vp:done");
  fin.m.seek(5);
  fin.m.finish();
  fin.off();
  eq([b.m.currentTime, b.m.paused, c.m.currentTime, d.m.currentTime, r.m.currentTime, mk("vp:done").m.currentTime],
    [4.5, true, 0, 0, 6, 0]);
  const sum: VoiceCallSummaryView = {
    callId: "call_demo_001", durationMs: 192_000, turnCount: 6, delegatedTicketIds: [],
    startedAt: new Date(2026, 11, 20, 14, 2, 0).getTime(),
    endedAt: new Date(2026, 11, 20, 14, 5, 12).getTime(),
    turns: [{ id: "u-1", role: "user", text: "看进度" },
      { id: "a-1", role: "assistant", text: "已完成。" },
      { id: "u-2", role: "user", text: "另外", incomplete: true }],
  };
  eq([fmtDur(0), fmtDur(45_000), fmtDur(120_000), fmtDur(192_000)], ["0秒", "45秒", "2分", "3分12秒"]);
  const HL = "语音通话 · 3分12秒";
  eq([fmtHead(sum), fmtHead({ ...sum, delegatedTicketIds: ["T-1", "T-2"] }), fmtHead({ ...sum, turnCount: 0 })],
    [HL, HL, HL]);
  const hidden = [
    "aria-expanded", "data-expanded", "disclosure__indicator", "<button", "tabindex", 'role="button"',
    "Live 预估", "已续接", "句交流", "已合并", "看进度", "已完成。", "另外", "t-a1", "蓝钥匙",
  ];
  ok(render(<VoiceCallSummaryCard summary={sum} />),
    ['data-voice-call-id="call_demo_001"', HL, "kulo-voice-summary-note", "<time", "14:05"], hidden);
  const continued: VoiceCallSummaryView = {
    ...sum, video: true, resumed: true, segmentCount: 3, callIds: ["call_demo_001", "call_demo_002", "call_demo_003"],
    brief: "用户提到 看进度\nKulo 回复 已完成。", usage: { seconds: 192, estimatedUsd: 0.31415 },
    turnCount: 3, delegatedTicketIds: ["t-a1", "t-b2"],
  };
  ok(render(<VoiceCallSummaryCard summary={continued} />), ["视频通话 · 3分12秒", "14:05"], hidden);
  ok(render(<VoiceCallSummaryCard summary={{ callId: "call_zero", durationMs: 4000, turnCount: 0, delegatedTicketIds: [] }} />),
    ['data-voice-call-id="call_zero"', "kulo-voice-summary-note", "语音通话 · 4秒"], hidden);
  ok(render(<VoiceCallSummaryCard summary={{ callId: "call_fact", durationMs: 8000, turnCount: 0, delegatedTicketIds: [], brief: "已确认 蓝钥匙在左手抽屉" }} createdAt={sum.endedAt} />),
    ['data-voice-call-id="call_fact"', "语音通话 · 8秒", "14:05"], hidden);
  const rowHtml = render(
    <ConversationMessageRow
      item={{ id: 42, role: "system_note", text: "看进度", voiceCallId: sum.callId, voiceSummary: sum,
        parts: [{ partId: "legacy", type: "markdown", text: "通话原文" }] }}
      activeTopicId="root" agentName="Kulo" connected showProcess={false} outboxReady
      motionKey="42" animateEntry={false} editing={false} isLastPaused={false} resumingPaused={false}
      liveBusy={false} isLiveTurn={false}
      onPreviewImage={noop} onReply={noop} onSideQuestion={noop} onNavigateReply={noop}
      onRetrySubmission={noop} onEditSubmission={noop} onResumePaused={noop} onAdjustCard={noop}
    />,
  );
  ok(rowHtml, ['data-message-id="42"', 'tabindex="-1"', "kulo-message-target", HL], ["看进度", "通话原文", "aria-expanded", "<button"]);
  setLanguage("en");
  eq(fmtHead(sum), "Voice call · 3m 12s");
  ok(render(<VoiceCallSummaryCard summary={continued} />),
    ["Video call · 3m 12s", "14:05"], [...hidden, "turns", "segments", "Live est."]);
  setLanguage("zh-CN");
  const rec: VoiceRecording = { id: "rec-1", file: new File(["a"], "语音.webm", { type: WEBM }), duration: 5 };
  const asset = att({ id: "a-1", name: rec.file.name, size: 1, url: "/u/a-1" });
  const tgt = { topicId: "t-a", clientId: "c-1" };
  const TXT = "转写";
  const opts = (signal = new AbortController().signal) => ({ signal, onProgress: vi.fn() });
  const run = (s?: AbortSignal) => transcribe(rec, tgt, opts(s));
  const up = vi.spyOn(kuloRest, "uploadFile").mockResolvedValue(asset);
  const tr = vi.spyOn(voiceApi, "transcribe").mockResolvedValue({ transcript: { text: TXT, status: "ready" } });
  const [o1, o2] = [opts(), opts()];
  eq([await transcribe(rec, tgt, o1), await transcribe(rec, { clientId: tgt.clientId }, o2)], [TXT, TXT]);
  expect(up).toHaveBeenCalledWith(rec.file, rec.file.name, { signal: o1.signal, onProgress: o1.onProgress, idempotencyKey: rec.id });
  expect(tr).toHaveBeenCalledWith({ assetId: asset.id, ...tgt }, o1.signal);
  expect(tr).toHaveBeenCalledWith({ assetId: asset.id, clientId: tgt.clientId }, o2.signal);
  up.mockClear();
  const E1 = "暂不可用";
  tr.mockRejectedValueOnce(new Error(E1));
  const rej = (msg: string) => expect(run()).rejects.toThrow(msg);
  await rej(E1);
  eq(await run(), TXT);
  eq(up.mock.calls.map((x) => x[2]?.idempotencyKey), [rec.id, rec.id]);
  const abortRun = async (setup: (ctrl: AbortController) => void) => {
    const ctrl = new AbortController();
    setup(ctrl);
    await expect(run(ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
  };
  const abortOnce = <T,>(spy: { mockImplementationOnce: (fn: () => Promise<T>) => unknown },
    val: T) =>
    abortRun((c) => spy.mockImplementationOnce(async () => {
      c.abort();
      return val;
    }));
  up.mockClear();
  await abortRun((c) => c.abort());
  eq(up.mock.calls.length, 0);
  tr.mockClear();
  await abortOnce(up, asset);
  eq(tr.mock.calls.length, 0);
  await abortOnce(tr, { transcript: { text: "略", status: "ready" } });
  for (const empty of ["", "   \n "]) {
    tr.mockResolvedValueOnce({ transcript: { text: empty, status: "ready" } });
    await rej("没有识别到文字");
  }
  const E2 = "模型未就绪";
  tr.mockResolvedValueOnce({ transcript: { text: "半", status: "failed", error: E2 } });
  await rej(E2);
});

it("keeps a voice delegation out of chat while preserving pending messages and ordinary replies", () => {
  const busy = { busy: true, activeTools: [], queuedCount: 1, responseId: 2 };
  const props = {
    activeTopicId: "root", agentName: "Kulo", connected: true, showProcess: true, outboxReady: true,
    pendingMessages: [u(3, "等待处理的消息", { delivery: "queued" })], pendingSubmissions: [],
    viewingHistory: false, deliveryStatusNow: 0, animateMessageEntry: () => false, animateLiveEntry: false,
    isEditingSubmission: () => false, onPreviewImage: noop, onReply: noop, onSideQuestion: noop, onNavigateReply: noop,
    onRetrySubmission: noop, onEditSubmission: noop, onResumePaused: noop, onAdjustCard: noop,
  };
  const hidden = { ...busy, voiceDelegation: true as const };
  const empty = render(<ConversationMessageList {...props} responseMessages={[]} live={hidden} />);
  ok(empty, ["等待处理的消息"], ["kulo-thinking-indicator", 'data-role="assistant"', "kulo-chat-cat-avatar", "<article"]);
  const messages = [as(1, "此前的回复", { responseId: 2 })];
  const inline = render(<ConversationMessageList {...props} responseMessages={messages} live={{ ...hidden, streamingText: "后台分析" }} />);
  ok(inline, ["此前的回复", "等待处理的消息"], ["后台分析", "kulo-thinking-indicator"]);
  expect(render(<ConversationMessageList {...props} responseMessages={[]} live={busy} />)).toContain("kulo-thinking-indicator");
  expect(render(<ConversationMessageList {...props} responseMessages={messages} live={{ ...busy, streamingText: "新回复" }} />)).toContain("新回复");
});

it("reply refs, sources, CSP, diagram, time & thinking", () => {
  const REF = al("回复引用");
  const ref: ChatReplyReference = { messageId: 12, role: "assistant", text: "确认。" };
  const item = u(21, "续", { replyTo: ref, attachments: [att({ id: "i", name: "a.png", kind: "image", mimeType: PNG, size: 42 })] });
  eq([messageReply(item, messageQuote(item).text),
    messageReply({ ...item, role: "system_note" }, "s"),
    messageReply(item, "  "), messageReply(item, "长".repeat(9000))?.text.length],
    [{ messageId: 21, role: "user", text: "a.png\n\n续" }, undefined, undefined, 8000]);
  const longRef = { ...ref, text: "原文\n".repeat(100) };
  const body = "回复";
  ok(comp({ draftText: body, replyTo: longRef, onCancelReply: noop }), [REF, al("取消回复"), `${body}</textarea>`], [longRef.text]);
  eq(replyPreview(longRef).length, 181);
  const sent = mc(u(22, body, { replyTo: longRef }));
  ok(sent, ['data-source-message-id="12"'], [longRef.text]);
  eq(sent.indexOf(REF) < sent.indexOf(body), true);
  const other = { ...ref, messageId: 13 };
  const cur = { "t:r": other };
  eq(consume({ "t:r": ref, "t:o": other }, "t:r", ref), { "t:o": other });
  eq([consume(cur, "t:r", ref), consume(cur, "t:r", undefined)], [cur, cur]);
  eq([restore({}, "k:1", ref), restore(cur, "t:r", ref), restore(cur, "t:r", undefined)], [{ "k:1": ref }, cur, cur]);
  const rec: ReliableOutboxRecord = {
    id: "r1", scope: "hub", sequence: 1, createdAt: 100, state: "queued", attempt: 0, nextAttemptAt: 0,
    envelope: { type: "chat.send", topicId: "root", requestId: "r1", content: body, replyTo: ref },
  };
  const rest = outboxSubmissions(JSON.parse(JSON.stringify([rec])));
  const view = mergeChatSubmissions([], rest, "root");
  eq([view[0], view[0]?.attachments, mergeChatSubmissions([], rest, "other")],
    [expect.objectContaining({ text: body, replyTo: ref }), undefined, []]);
  const navItem = u(22, "核", { replyTo: ref });
  const pressKb = () => presses[0]!({ pointerType: "keyboard" } as Parameters<typeof presses[number]>[0]);
  ok(render(<MessageReply reply={ref} />), [REF, 'data-source-message-id="12"', ref.text], ["<button"]);
  eq(presses.length, 0);
  const nav1 = vi.fn();
  const h1 = mc(navItem, nav1);
  const lbl = al(`查看原消息：Kulo，${ref.text}`);
  expect(h1).toMatch(/<button\b[^>]*type="button"[^>]*tabindex="0"/);
  ok(h1, [lbl], ['tabindex="-1"']);
  pressKb();
  eq([nav1.mock.calls, navItem.replyTo], [[[12]], ref]);
  presses.length = 0;
  const nav2 = vi.fn();
  ok(render(<ConnectedMessageContent item={navItem} onNavigateReply={nav2} contentOnly />), [lbl], ["kulo-message-footer"]);
  pressKb();
  eq(nav2.mock.calls, [[12]]);
  const DOC = "https://docs.example.com/guide";
  const src: WebSource = { id: "s1", title: "文档", url: DOC };
  const ms = (sources: WebSource[], searchSuggestions?: string[]) =>
    render(<MessageSources sources={sources} searchSuggestions={searchSuggestions} />);
  const IDX = "kulo-message-source-index";
  const RS = "引用来源";
  const h = mc(as(1, "旧", { parts: [{ partId: "t", type: "markdown", text: `看[文](${DOC})` }], sources: [src, { ...src, id: "dup" }] }));
  ok(h, [al(RS), 'aria-expanded="false"', "kulo-message-sources-trigger", "来源 · 1", IDX,
    'target="_blank" rel="noopener noreferrer"', "docs.example.com"], ["旧"]);
  eq([h.match(/kulo-message-source-title/g)?.length, h.indexOf(al(RS)) > h.indexOf("kulo-chat-markdown")], [1, true]);
  const urls = ["https://cj.sina.com.cn/1", "https://www.sohu.com/a/1", "https://www.sohu.com/a/2",
    "https://feng.ifeng.com/c/1"];
  const sites = ms(urls.map((url, i) => ({ id: String(i + 1), title: `t${i}`, url })));
  ok(sites, ["来源 · 4", "新浪财经 · 搜狐 · 凤凰网"]);
  eq(sites.match(new RegExp(IDX, "g"))?.length, 4);
  "javascript:alert(1) data:text/html,hi //evil.example.com/ https://user:secret@example.com http://localhost/ http://127.1/ http://[::1]/ http://169.254.169.254/"
    .split(" ").concat("https://example.com/\npath")
    .forEach((url) => eq([safeSourceUrl(url), ms([{ ...src, url }])], [undefined, ""]));
  ok(ms([{ ...src, title: '<img src=x onerror="alert(1)">' }]), ["&lt;img"], ["<img"]);
  ok(mc(u(2, "原", { sources: [src] })), [], [RS]);
  const sug = '<style>.s{color:#333}</style><a class="s" href="https://google.com/search?q=kulo">Kulo</a>';
  const sg = mc(as(3, "答", { sources: [src], searchSuggestions: [sug, sug] }));
  ok(sg, ['sandbox="allow-popups"', 'referrerPolicy="no-referrer"', "default-src &#x27;none&#x27;"], ["<script", '<a class="s"']);
  eq([sg.match(/<iframe /g)?.length, sugDoc("x".repeat(30_000)).length < 25_000, ms([], [sug])], [1, true, ""]);
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(
    sugDoc('<img src="https://169.254.169.254/m"><style>body{background-image:url(https://p.example.com/i)}</style>'),
  )?.[1] ?? "";
  ok(csp, ["img-src data:;", "default-src 'none';", "connect-src 'none';"]);
  expect(csp).not.toMatch(/img-src[^;]*https?:/);
  const DG = "状态图";
  const dAtt = att({ id: "d1",
    name: `${DG}.html`, kind: "file", mimeType: "text/html", size: 2048, presentation: "diagram", diagramMotion: "none", width: 640, height: 260 });
  const part: MessagePart = { partId: "p1", type: "file", assetId: "d1", asset: dAtt, fallbackText: "A -> B", caption: "状态机" };
  ok(mc(as(10, "图", { parts: [part] })), ['data-presentation="diagram"', al(`放大查看：${DG}`), "状态机"],
    [`${DG}.html`, "2.0 KB", "默认应用打开", "查看源码", "展开阅读"]);
  eq(messagePartFallback(part), "A -> B");
  const svg = '<svg viewBox="-20 -10 640 260" role="img"><rect width="120" height="56" fill="var(--d-paper-2)" stroke="var(--d-accent)"/></svg>';
  const out = toSvg(wrapInlineDiagramDocument({ title: "构", svg }), DIAGRAM_DEFAULT_DARK_VARS, { pixelScale: 2 });
  eq([out.width, out.height], [1280, 520]);
  ok(out.svg, ['xmlns="http://www.w3.org/2000/svg"', 'width="1280" height="520"',
    '<rect x="-20" y="-10" width="640" height="260" fill="#18181b"/>', 'fill="#27272a"', 'stroke="#60a5fa"'], ["var(--d-"]);
  eq([toSrgb("#18181b", "#000000"), toSrgb("rgba(24, 24, 27, 0.14)", "#000000")], ["#18181b", "rgba(24, 24, 27, 0.14)"]);
  const dt = (y: number, m: number, d: number, hr: number, mn: number, s = 0) => new Date(y, m, d, hr, mn, s);
  const now = dt(2026, 10, 17, 12, 0);
  const d0 = dt(2026, 10, 17, 9, 5, 30);
  const f0 = fmtTime(d0.getTime(), now);
  eq([f0?.label, f0?.dateTime, /^2026-11-17 09:05:30 UTC[+-]\d{2}:\d{2}$/.test(f0?.title ?? "")], ["09:05", d0.toISOString(), true]);
  ([[dt(2026, 10, 17, 0, 3), "00:03"], [dt(2026, 10, 16, 23, 8), "11-16 23:08"],
    [dt(2026, 0, 1, 10, 20), "01-01 10:20"],
    [dt(2025, 11, 31, 23, 59), "2025-12-31 23:59"]] as const)
    .forEach(([x, l]) => eq(fmtTime(x.getTime(), now)?.label, l));
  [undefined, NaN, Infinity, -Infinity, Number.MAX_VALUE].forEach((v) => eq(fmtTime(v, now), undefined));
  eq(fmtTime(0, now)?.dateTime, "1970-01-01T00:00:00.000Z");
  const ti = (p?: Parameters<typeof KuloThinkingIndicator>[0]) => render(<KuloThinkingIndicator {...p} />);
  const PL = /class="kulo-thinking-plane" aria-hidden="true"/g;
  const def = ti();
  ok(def, [`role="status" ${al("思考中")}`], ['data-slot="spinner"']);
  ok(ti({ "aria-label": "设置助手思考中", className: "shrink-0" }), [al("设置助手思考中"), 'class="kulo-thinking-indicator shrink-0"']);
  const dec = ti({ size: "compact", decorative: true });
  ok(dec, ['class="kulo-thinking-indicator kulo-thinking-indicator--compact" aria-hidden="true"'], ['role="status"', "aria-label="]);
  eq([def.match(PL)?.length, dec.match(PL)?.length], [3, 3]);
  setLanguage("en");
  ok(ti(), [al("Thinking")]);
});

it("outline, autoscroll, nav, scene, language, motion & invites", async () => {
  eq(turnsOf([
    as(1, "开"), u(2, "# 标题\n正文"), u(3, "[KULO_WORKER_RELAY] x"), { id: 4, role: "relay", text: "x" },
    as(5, "", { thinking: "思" }), as(6, "看 **导航**，[跳](https://a.test)。"), { id: 7, role: "system_note", text: "存" },
    u(8, "动画"), u(9, "[KULO_WORKER_WATCHDOG] x"), u(10, "[KULO_MEDIA_RELAY] x"),
    u(11, "[KULO_HOST_ACTION_REQUEST]\n问", { requestId: "r1" }),
  ]), [{ id: 2, label: "标题 正文", preview: "看 导航，跳。" }, { id: 8, label: "动画", preview: "" },
    { id: 11, label: "[KULO_HOST_ACTION_REQUEST] 问", preview: "" }]);
  eq(turnsOf([
    u(10, "", { attachments: [att({ id: "i", name: "a.png", kind: "image", mimeType: PNG, size: 1 })] }),
    as(11, "旧", { parts: [{ partId: "a", type: "markdown", text: "已析" }] }),
    u(12, "", { parts: [{ partId: "v", type: "audio", assetId: "v" }] }),
  ]), [{ id: 10, label: "a.png", preview: "已析" }, { id: 12, label: "语音", preview: "" }]);
  const lat = [u(100, "问".repeat(100)), as(101, "答".repeat(300))];
  const o = turnsOf(lat)[0]!;
  const p = turnsOf([u(1, "更早"), ...lat]);
  eq([p[1], o.label.length, o.preview.length, turnId("t/a", o.id) === turnId("t/a", p[1]!.id),
    turnId("t/a", o.id) !== turnId("t/b", o.id)], [o, 65, 181, true, true]);
  const anc = [{ id: 2, top: 20 }, { id: 8, top: 500 }, { id: 12, top: 1300 }];
  eq([0, 450, 476, 898.5].map((y) => activeTurn(anc, y, 600, 1500)).concat(activeTurn([], 0, 600, 600)), [2, 2, 8, 12, undefined]);
  const ts = turnsOf([u(2, "第一问"), u(8, "第二问")]);
  const out = (items = ts) => render(<ConversationOutline turns={items} topicId="topic/a" scrollRef={createRef()} onNavigate={noop} />);
  const oh = out();
  ok(oh, [al("对话分段"), al("第 1 段：第一问"), 'aria-controls="kulo-chat-turn-topic%2Fa-2"', 'aria-hidden="true"', 'inert=""'], ['tabindex="0"']);
  eq([oh.match(/aria-current="location"/g)?.length, oh.match(/<button\b/g)?.length, out([]), out(ts.slice(0, 1))], [1, 2, "", ""]);
  const sc = (scrollTop: number, scrollHeight: number, clientHeight: number,
    x: { scrollingToLatest?: boolean; navigating?: boolean } = {}) =>
    scrollState({ metrics: { scrollTop, scrollHeight, clientHeight }, nearThreshold: 120, showButtonThreshold: 180, ...x });
  const ss = (distance: number, nearBottom: boolean, showToBottom: boolean,
    scrollingToLatest = false) =>
    ({ distance, nearBottom, showToBottom, scrollingToLatest });
  eq([sc(920, 1500, 500), sc(700, 1500, 500), sc(400, 2000, 600, { scrollingToLatest: true }),
    sc(1350, 2000, 600, { scrollingToLatest: true })],
    [ss(80, true, false), ss(300, false, true), ss(1000, true, false, true), ss(50, true, false)]);
  expect(sc(950, 1500, 500, { navigating: true })).toMatchObject({ nearBottom: false, showToBottom: false });
  ok(render(<ConversationHistoryPanel topicId="t1" topics={[]} onClose={noop} onNavigate={noop} />),
    [al("搜索聊天记录"), ">文件<", ">图片与视频<", ">链接<", al("成员"), al("日期")], [al("本次文件")]);
  const src: ChatDisplayItem[] = [
    u(1, "问"), { id: 2, role: "dispatch", text: "任务", responseId: 7, dispatch: { actionLabel: "派发", ticketId: "T-7", title: "任务" } },
    as(3, "结", { responseId: 7 }), as(4, "文", { responseId: 7 }),
    { id: 5, role: "dispatch", text: "推进", responseId: 8,
      dispatch: { actionLabel: "推进", ticketId: "T-8", title: "推进" } },
  ];
  const disp = mergeResponseMessages(src);
  const hits = (s: string, q: string) => parts(s, q).filter((x) => x.match).length;
  eq([4, 2, 5, 1, 999].map((id) => visibleMessageId(src, disp, id)),
    [3, 3, undefined, 1, undefined]);
  const callNote = (id: number, summary: VoiceCallSummaryView): ChatDisplayItem => ({
    id, role: "system_note", text: fmtHead(summary), createdAt: summary.endedAt ?? summary.startedAt,
    voiceCallId: summary.callId, voiceSummary: summary,
  });
  const t0 = 1_700_000_000_000;
  const memberNote = (id: number, targetAgentId?: string, empty = false) => callNote(id, {
    callId: `call-${id}`, callGroupId: "same", durationMs: 4000, turnCount: empty ? 0 : 1, delegatedTicketIds: [],
    targetAgentId, targetAgentName: targetAgentId?.toUpperCase(), startedAt: t0 + id * 5000,
  });
  const attributed = consolidateVoiceCallSummaries([
    memberNote(1), memberNote(2, "a"), memberNote(3, "a"), memberNote(4, "b", true), memberNote(5, "b"), memberNote(6),
  ]);
  expect(attributed.map(item => item.voiceSummary?.targetAgentId)).toEqual([undefined, "a", "b", undefined]);
  expect(attributed[1]?.voiceSummary).toMatchObject({ targetAgentName: "A", callIds: ["call-2", "call-3"] });
  expect(fmtHead(attributed[1]!.voiceSummary!)).toContain("A · 语音通话");
  expect(attributed[2]?.mergedMessageIds).toEqual([4, 5]);
  expect(visibleMessageId([memberNote(7, "b")], [memberNote(1, "a")], 7)).toBeUndefined();
  const fragmented: ChatDisplayItem[] = [
    callNote(1, { callId: "c1", durationMs: 4000, turnCount: 0, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 4000, usage: { seconds: 4, estimatedUsd: 0.0125 } }),
    callNote(2, { callId: "c2", durationMs: 4000, turnCount: 0, delegatedTicketIds: [], startedAt: t0 + 5000, endedAt: t0 + 9000, usage: { seconds: 4, estimatedUsd: 0.0125 } }),
    callNote(3, { callId: "c3", durationMs: 10_000, turnCount: 2, delegatedTicketIds: ["T-1"], startedAt: t0 + 10_000, endedAt: t0 + 20_000, brief: "用户提到 你好", usage: { seconds: 10, estimatedUsd: 0.0125 } }),
    callNote(4, { callId: "c4", durationMs: 4000, turnCount: 0, delegatedTicketIds: [], startedAt: t0 + 25_000, endedAt: t0 + 29_000, usage: { seconds: 4, estimatedUsd: 0.0125 } }),
    callNote(5, { callId: "c5", durationMs: 4000, turnCount: 0, delegatedTicketIds: [], video: true, startedAt: t0 + 30_000, endedAt: t0 + 34_000, usage: { seconds: 4, estimatedUsd: 0.0128 } }),
    callNote(6, { callId: "c6", durationMs: 3000, turnCount: 0, delegatedTicketIds: [], startedAt: t0 + 35_000, endedAt: t0 + 38_000, usage: { seconds: 3, estimatedUsd: 0.0125 } }),
    callNote(7, { callId: "c7", durationMs: 2000, turnCount: 0, delegatedTicketIds: [], startedAt: t0 + 39_000, endedAt: t0 + 41_000, usage: { seconds: 2, estimatedUsd: 0.0125 } }),
    callNote(8, { callId: "c8", durationMs: 3000, turnCount: 0, delegatedTicketIds: [], startedAt: t0 + 42_000, endedAt: t0 + 45_000, usage: { seconds: 3, estimatedUsd: 0.0125 } }),
    callNote(9, { callId: "c9", durationMs: 14_000, turnCount: 1, delegatedTicketIds: [], video: true, startedAt: t0 + 50_000, endedAt: t0 + 64_000, brief: "用户提到 试麦", usage: { seconds: 14, estimatedUsd: 0.016 } }),
    callNote(10, { callId: "c10", durationMs: 62_000, turnCount: 10, delegatedTicketIds: ["T-1", "T-2"], video: true, startedAt: t0 + 70_000, endedAt: t0 + 132_000, brief: "用户提到 查下进展\nKulo 回复 好了", usage: { seconds: 62, estimatedUsd: 0.0642 } }),
  ];
  const mergedCalls = consolidateVoiceCallSummaries(fragmented);
  expect(mergedCalls).toHaveLength(1);
  expect(mergedCalls[0]!.voiceSummary?.brief).toBeUndefined();
  expect(mergedCalls[0]!.voiceSummary?.turns).toBeUndefined();
  const saved = callNote(11, { callId: "saved", durationMs: 3000, turnCount: 0, delegatedTicketIds: [], hasActivity: true, startedAt: t0 });
  const legacy = callNote(12, { callId: "legacy", durationMs: 5000, turnCount: 0, delegatedTicketIds: [], brief: "已确认 蓝钥匙", startedAt: t0 + 5000 });
  const savedCalls = consolidateVoiceCallSummaries([saved, legacy]);
  expect(savedCalls[0]?.voiceSummary).toMatchObject({ durationMs: 8000, hasActivity: true });
  expect(savedCalls[0]?.voiceSummary?.brief).toBeUndefined();
  expect(consolidateVoiceCallSummaries(savedCalls)).toEqual(savedCalls);
  expect(mergedCalls[0]).toMatchObject({
    id: 3,
    voiceCallId: "c3",
    mergedMessageIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    voiceSummary: {
      callId: "c3",
      callIds: ["c3", "c9", "c10"],
      callGroupId: "c3",
      segmentCount: 3,
      durationMs: 86_000,
      turnCount: 13,
      video: true,
      delegatedTicketIds: ["T-1", "T-2"],
      startedAt: t0 + 10_000,
      endedAt: t0 + 132_000,
      usage: { seconds: 86, estimatedUsd: 0.0927 },
    },
  });
  eq([1, 3, 5, 9, 10].map((id) => visibleMessageId(fragmented, mergedCalls, id)), [3, 3, 3, 3, 3]);
  // Idempotent on single consolidated item & splits on intervening chat or >15min gap or distinct callGroupId
  const single = callNote(20, { callId: "c20", durationMs: 15_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 15_000 });
  expect(consolidateVoiceCallSummaries([single])[0]).toBe(single);
  expect(consolidateVoiceCallSummaries([
    callNote(21, { callId: "c21", durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000 }),
    u(22, "中间发了一句文字"),
    callNote(23, { callId: "c23", durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0 + 20_000, endedAt: t0 + 30_000 }),
  ])).toHaveLength(3);
  expect(consolidateVoiceCallSummaries([
    callNote(24, { callId: "c24", durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000 }),
    callNote(25, { callId: "c25", durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0 + 10_000 + VOICE_CALL_MERGE_GAP_MS + 1000, endedAt: t0 + 20_000 + VOICE_CALL_MERGE_GAP_MS + 1000 }),
  ])).toHaveLength(2);
  expect(consolidateVoiceCallSummaries([
    callNote(26, { callId: "c26", callGroupId: "grp-a", durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000 }),
    callNote(27, { callId: "c27", callGroupId: "grp-b", durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0 + 15_000, endedAt: t0 + 25_000 }),
  ])).toHaveLength(2);
  // Overlapping pagination seam does not double-count shared callIds
  const seamOverlap = consolidateVoiceCallSummaries([
    callNote(30, { callId: "c30", callGroupId: "grp-seam", callIds: ["c30", "c31"], segmentCount: 2, durationMs: 25_000, turnCount: 4, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 25_000, usage: { seconds: 25, estimatedUsd: 0.02 } }),
    callNote(31, { callId: "c31", callGroupId: "grp-seam", callIds: ["c31"], segmentCount: 1, durationMs: 15_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0 + 10_000, endedAt: t0 + 25_000, usage: { seconds: 15, estimatedUsd: 0.01 } }),
  ]);
  expect(seamOverlap).toHaveLength(1);
  expect(seamOverlap[0]!.voiceSummary).toMatchObject({ callId: "c30", durationMs: 25_000, turnCount: 4, segmentCount: 2, usage: { seconds: 25, estimatedUsd: 0.02 } });
  // Partial overlap ([c32, c33] + [c33, c34]) never double-counts shared segments/duration/turns/cost
  const partialOverlap = consolidateVoiceCallSummaries([
    callNote(32, { callId: "c32", callGroupId: "grp-part", callIds: ["c32", "c33"], segmentCount: 2, durationMs: 30_000, turnCount: 5, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 30_000, usage: { seconds: 30, estimatedUsd: 0.03 } }),
    callNote(33, { callId: "c33", callGroupId: "grp-part", callIds: ["c33", "c34"], segmentCount: 2, durationMs: 40_000, turnCount: 6, delegatedTicketIds: [], startedAt: t0 + 10_000, endedAt: t0 + 50_000, usage: { seconds: 40, estimatedUsd: 0.04 } }),
  ]);
  expect(partialOverlap).toHaveLength(1);
  expect(partialOverlap[0]!.voiceSummary).toMatchObject({ callId: "c32", callIds: ["c32", "c33", "c34"], segmentCount: 3, durationMs: 40_000, turnCount: 6, usage: { seconds: 40, estimatedUsd: 0.04 } });
  // Superset overlap rejects negative usage
  const supersetBadUsage = consolidateVoiceCallSummaries([
    callNote(34, { callId: "c34", callGroupId: "grp-sup", durationMs: 10_000, turnCount: 2, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000, usage: { seconds: 10, estimatedUsd: 0.01 } }),
    callNote(35, { callId: "c34", callGroupId: "grp-sup", callIds: ["c34", "c35"], segmentCount: 2, durationMs: 20_000, turnCount: 4, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 20_000, usage: { seconds: -5, estimatedUsd: -0.02 } }),
  ]);
  expect(supersetBadUsage).toHaveLength(1);
  expect(supersetBadUsage[0]!.voiceSummary?.usage).toBeUndefined();
  // Epoch <= 0 treated as missing (no false merge); backward clock skew beyond -60s rejected; small skew <= 60s allowed; endedAt clamped >= startedAt
  expect(consolidateVoiceCallSummaries([
    callNote(40, { callId: "c40", durationMs: 5000, turnCount: 1, delegatedTicketIds: [], startedAt: 0, endedAt: 0 }),
    callNote(41, { callId: "c41", durationMs: 5000, turnCount: 1, delegatedTicketIds: [], startedAt: 0, endedAt: 0 }),
  ])).toHaveLength(2);
  expect(consolidateVoiceCallSummaries([
    callNote(42, { callId: "c42", durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000 }),
    callNote(43, { callId: "c43", durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 - 3 * 3600_000, endedAt: t0 - 3 * 3600_000 + 10_000 }),
  ])).toHaveLength(2);
  expect(consolidateVoiceCallSummaries([
    callNote(44, { callId: "c44", durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0, endedAt: t0 + 10_000 }),
    callNote(45, { callId: "c45", durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 - 30_000, endedAt: t0 - 20_000 }),
  ])).toHaveLength(1);
  const clamped = consolidateVoiceCallSummaries([
    callNote(46, { callId: "c46", durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 + 50_000, endedAt: t0 + 10_000 }),
    callNote(47, { callId: "c47", durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: t0 + 60_000, endedAt: t0 + 70_000 }),
  ]);
  expect(clamped).toHaveLength(1);
  expect(clamped[0]!.voiceSummary).toMatchObject({ startedAt: t0 + 50_000, endedAt: t0 + 70_000 });
  expect(consolidateVoiceCallSummaries([fragmented[0]!, fragmented[1]!])).toEqual([]);
  eq(mergeLocatedMessages([u(3, "prev"), as(5, "old")], [as(5, "cur")]),
    [u(3, "prev"), as(5, "cur")]);
  eq([hits("灯光，灯光", "灯光"), hits("A+B a+b", "a+b"), parts("t", "  ")],
    [2, 2, [{ text: "t", match: false }]]);
  ok(render(<SearchExcerpt text="<script>Light</script>" query="LIGHT" />),
    ['class="kulo-conversation-search-match">Light</mark>'], ["<script>"]);
  ([[true, false, false, true, false], [true, true, false, false, true],
    [false, true, true, true, false],
    [true, false, true, true, true], [true, false, false, true, false]] as const)
    .forEach(([empty, ready, sameConversation, wasCentered, exp]) =>
      eq(center({ empty, ready, sameConversation, wasCentered }), exp));
  const sn = (empty: boolean, ready: boolean, welcomeTitle?: string) => render(
    <ConversationScene conversationKey="t1" empty={empty} ready={ready} welcomeTitle={welcomeTitle} transcript={<div>消息</div>}
      composer={<textarea aria-label="输入" defaultValue="草稿" />} onChooseRecommendation={noop} />,
  );
  const mark = "kulo-conversation-wordmark";
  const sEmpty = sn(true, true);
  ok(sEmpty, [mark, 'alt="KULO.DEV"', 'draggable="false"', "kulo-wordmark.svg"],
    ["今天想一起做点什么？", "kulo-chat-cat-avatar", "推荐任务", "查看当前在线节点"]);
  ok(sn(true, true, "想和 Pixel 聊点什么？"), ["想和 Pixel 聊点什么？"], [mark]);
  eq([sEmpty.match(/<textarea\b/g)?.length, sn(true, false).includes(mark),
    sn(false, true).includes(mark),
    render(<RecommendedTasks onChoose={noop} />)], [1, false, false, ""]);
  ok(render(<RecommendedTasks tasks={[{ id: "1", title: "整理需求",
    prompt: "转待办" }]} onChoose={noop} />),
    ["整理需求"], ["转待办"]);
  eq(composerPlaceholder(), "发消息…");
  eq(composerPlaceholder("Astra"), "给 Astra 发消息…");
  eq([
    topicComposerPlaceholder({ master: true, title: "Kulo" }, "Kulo"),
    topicComposerPlaceholder({ title: "Astra", collaboration: { kind: "direct" } }, "Kulo"),
    topicComposerPlaceholder({ title: "哈喽" }, "Kulo"),
    topicComposerPlaceholder({ title: "第一届鹅鹅大赛", collaboration: { kind: "topic" } }, "Kulo"),
    topicComposerPlaceholder({ title: "子事项", collaboration: { kind: "item" } }, "Kulo"),
  ], ["给 Kulo 发消息…", "给 Astra 发消息…", "给 Kulo 发消息…", "发消息…", "发消息…"]);
  setLanguage("en");
  eq([
    composerPlaceholder(),
    composerPlaceholder("Astra"),
    topicComposerPlaceholder({ title: "Astra", collaboration: { kind: "direct" } }, "Kulo"),
    topicComposerPlaceholder({ title: "Team", collaboration: { kind: "topic" } }, "Kulo"),
  ], ["Message…", "Message Astra…", "Message Astra…", "Message…"]);
  setLanguage("zh-CN");
  const en = (_z: string, e: string) => e;
  const zh = (z: string) => z;
  const [STOP, CMP, SR, ECC] = ["已停止回复", "已压缩早期上下文", "Stopped replying",
    "Earlier context compacted"];
  eq([locNote(CMP, zh), locNote(CMP, en), locNote(STOP, zh), locNote(STOP, en),
    locNote(`${STOP} · Mac`, zh), locNote(`${STOP} · Mac`, en), locNote("Custom", en)],
    [CMP, ECC, STOP, SR, `${STOP} · Mac`, `${SR} · Mac`, "Custom"]);
  const rp = {
    activeTopicId: "root", agentName: "Kulo", connected: true, showProcess: false, motionKey: "42", animateEntry: false,
    outboxReady: true, editing: false, isLastPaused: false, resumingPaused: false, liveBusy: false, isLiveTurn: false,
    onPreviewImage: noop, onReply: noop, onSideQuestion: noop, onNavigateReply: noop,
    onRetrySubmission: noop, onEditSubmission: noop, onResumePaused: noop, onAdjustCard: noop,
  };
  const row = (text: string) =>
    render(<ConversationMessageRow item={{ id: 42, role: "system_note", text }} {...rp} />);
  ok(row(`${STOP} · Watch`), [`${STOP} · Watch`, "max-w-full", "rounded-2xl", "text-center"], ["rounded-full"]);
  setLanguage("en");
  ok(row(`${STOP} · Watch`), [`${SR} · Watch`], [STOP]);
  ok(row(CMP), [ECC], [CMP]);
  const item = u(1, "原文");
  const CP = al("复制消息");
  const actH = () =>
    render(<MessageActions item={item} onReply={noop}><KuloMarkdown text={item.text} /></MessageActions>);
  setLanguage("zh-CN");
  ok(actH(), [CP]);
  setLanguage("en");
  ok(actH(), [al("Copy message"), al("Reply to message"), item.text]);
  eq(messageQuote(item).text, item.text);
  const card: UiCardSnapshot = {
    cardId: "c1", schemaVersion: 1, catalogVersion: 1, revision: 1, title: "照明", status: "ready",
    originConversationId: 1, committedState: {}, actions: [{ id: "s", kind: "submit", label: "采用",
      fields: [] }],
    spec: { root: "c",
      elements: { c: { type: "Choice", props: { field: "p", options: [{ value: "w", label: "暖光" }] } } } },
  };
  ok(render(<GeneratedCard card={card} isConnected={false} onAction={async () => {
    throw new Error("no submit");
  }} />), ["Offline · Input kept", al("Choose an option"), card.title, "暖光", "采用"]);
  setLanguage("zh-CN");
  ok(actH(), [CP]);
  const loc = { id: -1, role: "user" as const, requestId: "same" };
  eq(mKey(loc), mKey({ ...loc, id: 101 }));
  expect(mKey({ id: 1, role: "assistant", responseId: 4 })).not.toBe(mKey({ id: 3,
    role: "assistant",
    responseId: 4 }));
  const u1 = u(1, "hi", { requestId: "s1" });
  const sc2 = (m: ChatDisplayItem[], r?: number) => scopes(m, [], r ? { responseId: r } : {});
  const lv = sc2([u1], 9);
  eq([sc2([u1, as(3, "hi", { responseId: 9 })]).messages.get(3),
    scopes([], [{ ...u1, id: -1 }], { responseId: 9 }).live],
    [lv.live, lv.live]);
  const sp = sc2([as(2, "a", { responseId: 9 }), { id: 3, role: "system_note", text: "b" },
    as(4, "c", { responseId: 9 })]);
  expect(sp.messages.get(2)).not.toBe(sp.messages.get(4));
  const u2 = u(1, "p", { requestId: "sd" });
  const dp = { id: 2, role: "dispatch" as const, responseId: 10, text: "t",
    dispatch: { actionLabel: "派发", ticketId: "T-1", title: "t" } };
  eq(sc2([u2, dp, as(3, "ok", { responseId: 10 })]).messages.get(3), sc2([u2], 10).live);
  ok(render(<MessageMotion as="article" animateEntry={false}><StreamingMessage text={"第一段\n\n**完整内容**已到"} /></MessageMotion>),
    ["<article", "第一段", "<strong>完整内容</strong>已到"], ['aria-hidden="true"']);
  const inv = (instruction: string, ms = 60_000): IssuedInvitation =>
    ({ instruction, expiresAt: Date.now() + ms });
  const mkCopy = (wr: (v: Promise<string>) => Promise<void>, s = "h/l") => {
    const c = new DeviceInvitationCopies(wr);
    c.setScope(s);
    return c;
  };
  const mkClip = () => {
    const log: string[] = [];
    const wr = vi.fn(async (v: Promise<string>) => {
      log.push(await v);
    });
    return { log, wr };
  };
  const cl1 = mkClip();
  const c1 = mkCopy(cl1.wr, "h0/l");
  const un = c1.subscribe(noop);
  const p1 = deferred<IssuedInvitation>();
  const is1 = vi.fn(() => p1.promise);
  const d1 = c1.copy("h0/l", "c", is1);
  expect(cl1.wr).toHaveBeenCalledOnce();
  un();
  c1.setScope("h0/l");
  await c1.copy("h0/l", "c", is1);
  expect(is1).toHaveBeenCalledOnce();
  p1.resolve(inv("conn"));
  await d1;
  const re = c1.subscribe(noop);
  eq([c1.get("h0/l", "c"), cl1.log], [{ status: "copied" }, ["conn"]]);
  re();
  c1.setScope("h1/l");
  const cl2 = mkClip();
  const c2 = mkCopy(cl2.wr);
  const p2 = deferred<IssuedInvitation>();
  let sig!: AbortSignal;
  const d2 = c2.copy("h/l", "c", (s) => {
    sig = s;
    return p2.promise;
  });
  c2.setScope("h/p");
  p2.resolve(inv("old"));
  await d2;
  const stale = vi.fn();
  await c2.copy("h/l", "c", stale);
  const IDLE = { status: "idle" };
  eq([sig.aborted, cl2.log, c2.get("h/p", "c"), stale.mock.calls.length], [true, [], IDLE, 0]);
  vi.useFakeTimers();
  const c3 = mkCopy(async () => {
    throw new Error("blocked");
  });
  const i3 = () => Promise.resolve(inv("manual", 1000));
  await c3.copy("h/l", "c", i3);
  eq([c3.get("h/l", "c"), c3.get("h/p", "c")],
    [expect.objectContaining({ status: "manual",
      invitation: expect.objectContaining({ instruction: "manual" }) }),
      IDLE]);
  vi.advanceTimersByTime(1000);
  eq(c3.get("h/l", "c"), IDLE);
  await c3.copy("h/l", "c", i3);
  c3.setScope("h2/l");
  eq(c3.get("h/l", "c"), IDLE);
});
