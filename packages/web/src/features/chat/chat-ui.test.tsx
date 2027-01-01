import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Dropdown } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as proto from "@kulo/protocol";
import { makeDeviceView, makeTopic, noop } from "../../../test/helpers/fixtures";
import { buttonTag, expectContains, expectLacks, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import { KuloApiError } from "../../kulo-api";
import { KuloComposer, type DraftAttachment } from "../../kulo-composer";
import { setLanguage } from "../../kulo-i18n";
import { KULO_ICONS } from "../../kulo-icons";
import { KuloMarkdown, markdownUrlTransform } from "../../kulo-markdown";
import { deviceApi } from "../settings/device-api";
import { isSideQuestionAwaitingReply } from "../shell/use-conversation-state";
import type { ActiveVoiceCall } from "../voice/use-voice-call";
import * as voiceCtx from "../voice/voice-context";
import * as assetPreview from "./asset-preview";
import { CodeBlock } from "./code-block";
import { ConnectedMessageContent, MessageContent, groupMessageParts, stableUserParts} from "./connected-message-content";
import {
  ChatToolStepList,
  groupChatToolSteps,
  isFoldableReadStep,
  liveResponseMessageId,
  mergeResponseMessages,
  type ChatToolCallItem,
} from "./conversation-message-row";
import { resolveLiveWaitStatus, resolveToolActionLabel } from "./live-status";
import { MediaMessage, pauseOtherMedia, registerMedia } from "./media-message";
import { HistoryCitationContext } from "./memory-source";
import { MessageActions, messageQuote, messageReply, replyPreview } from "./message-actions";
import {
  ReliableOutbox,
  createMemoryOutboxStorage,
  legacyInvitationCode,
  mergeChatHistory,
  migrateOutboxInvitation,
  splitChatTimeline,
  type ReliableOutboxRecord,
} from "./reliable-outbox";
import { SideQuestionDrawer } from "./side-question-drawer";
import { ChatTargetDeviceMenu, normalizeTargetDeviceId, resolveTargetDeviceFallbackName, sortTargetDevices} from "./target-device-menu";
import * as dj from "./use-chat-submission";

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const has = (h: string, ys: string[], ns: string[] = []) => {
  expectContains(h, ...ys);
  expectLacks(h, ...ns);
};
const nc = (f: ReturnType<typeof vi.fn>) => f.mock.calls.length;
const ord = (s: string, a: string, b: string) => expect(s.indexOf(a)).toBeLessThan(s.indexOf(b));

afterEach(() => {
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("KuloComposer voice call and device join actions", () => {
  const [CALL, SEND, DIS, CTRL, PRI, RET, VC] = [
    "kulo-composer-call", 'aria-label="发送"', "disabled",
    "kulo-composer-control", "button--primary", "返回通话", "语音通话",
  ];
  const DEF = {
    act: false, cs: "listening" as ActiveVoiceCall["state"], mut: false, rec: false, con: true,
    ld: false, cfg: true, video: false, nm: false, wt: true, tx: "", av: true, bsy: false, att: [] as DraftAttachment[],
  };
  type O = Partial<typeof DEF>;

  function renComposer(over: O = {}) {
    const o = { ...DEF, ...over };
    vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue({
      recordingActive: o.rec,
      loading: o.ld,
      snapshot: { call: { enabled: o.cfg, hasCredential: o.cfg } },
      call: { active: o.act, canStartVideo: o.video, call: o.act ? { state: o.cs, muted: o.mut } : null },
    } as voiceCtx.VoiceWorkspace);
    return ssr(
      <KuloComposer
        draftText={o.tx}
        onDraftTextChange={noop}
        attachments={o.att}
        onEnqueueFiles={noop}
        onRemoveAttachment={noop}
        onSubmit={noop}
        onTranscribeVoice={async () => ""}
        connected={o.con}
        placeholder="输入"
        allowVoice={o.av}
        busy={o.bsy}
        onAbort={noop}
        voiceCallTarget={o.wt ? { topicId: "d", title: "t", projectId: "k" } : undefined}
        onOpenCall={noop}
        onConfigureVoice={noop}
        onConfigure={o.nm ? noop : undefined}
      />,
    );
  }

  it("switches composer and call actions", () => {
    const up: DraftAttachment = { localId: "u", status: "uploading", name: "a.pdf", size: 9, kind: "file", mimeType: "application/pdf"};
    type C = [O, string[], string[], Array<[string, string[], string[]]>];
    const A = { act: true };
    const cases: C[] = [
      [{}, ['data-composer-action="call"'], [SEND], [[VC, [CTRL], [DIS]], ["语音输入", [], [DIS]]]],
      [{ video: true }, [], [SEND], [["选择通话方式", [CTRL, 'aria-haspopup="true"'], [DIS]]]],
      [{ video: true, con: false }, [], [SEND], [["选择通话方式", [DIS], []]]],
      [{ video: true, ...A }, [], ["选择通话方式"], [[RET, [CTRL], [DIS]]]],
      [{ video: true, cfg: false }, [], ["选择通话方式", CALL, "设置语音通话"], [["发送", [DIS], []]]],
      [{ tx: "草稿" }, ["草稿</textarea>"], [CALL], [["发送", [], [DIS]]]],
      [{ bsy: true, ...A }, [], [SEND, CALL], [["停止生成", [PRI], [DIS]]]],
      [{ tx: "下条", bsy: true, ...A }, ["下条</textarea>"], [CALL], [["停止生成", [CTRL], [DIS]], ["发送", [PRI], [DIS]]]],
      [{ att: [up] }, [], [CALL], [["发送", [DIS], []]]],
      [{ av: false }, [], [CALL], [["发送", [DIS], []]]],
      [{ nm: true }, ["选择 AI", "kulo-composer-configure"], [CALL, SEND, "连接模型"], []],
      [{ wt: false }, [], [CALL], []],
      [{ cfg: false }, [], [CALL, "设置语音通话"], [["发送", [DIS], []]]],
      [{ ...A, con: false, ld: true }, [], [], [[RET, [], [DIS]], ["语音输入", [DIS], []]]],
      [{ ...A, mut: true }, ["badge--warning"], ['aria-label="挂断通话"'], [[`${RET}（已静音）`, [], [DIS]]]],
      ...(["listening", "speaking", "working"] as const).map(
        (cs): C => [{ ...A, cs }, [KULO_ICONS.phone, "badge--success"], [KULO_ICONS.waveform], [[RET, [], [DIS]]]],
      ),
      ...(["connecting", "reconnecting"] as const).map(
        (cs): C => [{ ...A, cs }, ["spinner"], [KULO_ICONS.waveform, "badge--success"], []],
      ),
      ...([{ con: false }, { ld: true }, { rec: true }]).map((s): C => [s, [], [], [[VC, [DIS], []]]]),
    ];
    for (const [o, ys, ns, bs] of cases) {
      const h = renComposer(o);
      has(h, ys, ns);
      for (const [l, by, bn] of bs) has(buttonTag(h, l), by, bn);
    }
    expect([renComposer().match(/kulo-composer-call/g)?.length, buttonTag(renComposer({ ...A, con: false, ld: true }), VC)])
      .toEqual([1, ""]);
  });

  it("handles device join previews, switches, errors, acks, and outbox redaction", async () => {
    type DV = proto.DeviceInterconnectionView;
    const [U, tok] = ["https://studio.example.test", "test-only-invitation-token-1234"];
    const [HU, HUB] = [{ hubUrls: [U] }, { role: "hub" as const }];
    const inv = { hubUrl: U, hubId: "studio", hubName: "工作室", inviteToken: tok };
    const input = proto.formatDeviceChatInvitation(inv);
    const legacy = proto.formatDeviceInstallerInstructions(inv).agentInstructions;
    const local = makeDeviceView([], {
      role: "joined", hubId: "home", hubName: "家里的 Kulo",
      hubUrls: ["https://home.example.test"], currentDeviceId: "laptop",
      canSwitchRole: true, currentDeviceKnown: true,
    });
    const vw = (x: Partial<DV> = {}) => ({ ...local, ...x });
    const pv = (l: Partial<DV> = {}, i: Partial<typeof inv> = {}) => dj.previewChatDeviceJoin({ ...inv, ...i }, vw(l));
    const sw = (l: Partial<DV> = {}, p?: DV) => dj.requiresNewSwitchPreview(inv, vw(l), p);
    const comp = (phase: dj.ComposerDeviceJoin["phase"]) =>
      ssr(
        <KuloComposer
          draftText={legacy} onDraftTextChange={noop} attachments={[]} connected={false}
          canQueueMessages={false} busy onAbort={noop} onConfigure={noop}
          allowAttachments={false} onEnqueueFiles={noop} onRemoveAttachment={noop} onSubmit={noop}
          deviceJoin={{
            preview: pv().text, phase, submit: noop, confirmStop: noop, cancel: noop,
            message: phase === "conflict" ? "未完成任务" : undefined,
          }}
        />,
      );

    const [s, same] = [pv({}, { hubId: local.hubId }), pv({ hubName: "已知工作室", ...HU }, { hubName: "不可信" })];
    eq([s.kind, same.kind], ["switch", "same"]);
    has(s.text, ["从 家里的 Kulo 切换到 工作室（studio.example.test）"]);
    has(same.text, ["已连接到 已知工作室"], ["不可信"]);
    eq(
      [pv(HUB).kind, pv({ ...HU, hubError: "offline" }).kind, pv({ ...HUB, ...HU }).kind, pv({ ...HUB, ...HU, currentDeviceKnown: false }).kind],
      ["join", "reconnect", "self", "join"],
    );
    eq([sw(HUB), sw(), sw({}, local), sw({}, vw({ hubId: "changed" })), sw(HU)], [false, true, false, true, false]);
    const [pHtml, cHtml] = [comp("preview"), comp("conflict")];
    has(pHtml, ["工作室（studio.example.test）", 'data-composer-action="join"'], [tok, "curl -fsSL", "选择 AI", "停止任务并接入"]);
    has(buttonTag(pHtml, "接入主 Kulo"), [], ["disabled"]);
    has(cHtml, ["停止任务并接入", ">取消<"]);
    has(buttonTag(cHtml, "接入主 Kulo"), ["disabled"]);
    has(comp("joining"), ['aria-label="正在接入"']);

    const errs: Array<[number, string | undefined, object, string?]> = [
      [403, "device_invitation_invalid", { phase: "blocked" }],
      [503, "device_host_unreachable", { phase: "retry", message: "主机拒绝连接" }, "主机拒绝连接"],
      [409, "device_tls_error", { phase: "blocked", message: "主机公钥指纹与邀请不符" }, "主机公钥指纹与邀请不符"],
      [409, "local_tasks_running", { phase: "conflict" }],
      [404, "role_transition_unconfirmed", { phase: "retry", unconfirmed: true }],
      [429, undefined, { phase: "retry", message: "配额已满" }, "配额已满"],
    ];
    for (const [st, c, w, m = "e"] of errs) mo(dj.deviceJoinFeedback(new KuloApiError(st, m, c)), w);
    has(dj.deviceJoinFeedback(new Error(`fail ${tok}`), tok).message ?? "", [], [tok]);

    const id = "op-1";
    const fSpy = vi.fn<typeof globalThis.fetch>() .mockRejectedValueOnce(new TypeError("r"))
      .mockResolvedValueOnce(Response.json({ id, targetRole: "joined", status: "ready" }));
    vi.stubGlobal("fetch", fSpy);
    await deviceApi.join(input, false, undefined, undefined, id);
    const c = fSpy.mock.calls;
    eq(
      [c.map(([p]) => p), c[0]?.[1]?.headers, c[0]?.[1]?.redirect, c[1]?.[1]?.body],
      [["/api/devices/join", `/api/devices/role-transition?id=${id}`], expect.objectContaining({ "X-Kulo-Transition-Id": id }), "error", undefined],
    );

    const hasTok = (v: unknown) => JSON.stringify(v).includes(tok);
    const raw = (rawUserText: string) => ({ rawUserText });
    const storage = createMemoryOutboxStorage();
    const outbox = new ReliableOutbox({ scope: "old", storage, transmit: async () => ({}), isTransient: () => false });
    const replyTo = { messageId: 1, role: "user" as const, text: `引用 ${tok}` };
    await outbox.enqueue({ type: "chat.send", topicId: "root", content: `解释 ${input}`, replyTo }, raw(tok));
    await outbox.enqueue({ type: "ticket.steer", ticketId: "w", text: tok, replyTo: { ...replyTo, text: input } }, raw(legacy));
    const [recs, empty] = [await storage.list("old"), await storage.list("new")];
    outbox.dispose();
    eq([recs.length, hasTok(recs), recs[0]?.metadata?.rawUserText, replyPreview({ ...replyTo, text: input }).includes(tok), empty], [2, false, "[已隐藏]", false, []]);
    const env = { type: "chat.send" as const, requestId: "old", topicId: "root", content: legacy };
    const rec: ReliableOutboxRecord = {
      id: "old", scope: "old", sequence: 5, createdAt: 1, state: "queued",
      attempt: 1, nextAttemptAt: 0, envelope: env, metadata: raw(legacy),
    };
    const [m, disc] = [migrateOutboxInvitation(rec), migrateOutboxInvitation({ ...rec, envelope: { ...env, content: `讨论 ${legacy}` } })];
    mo(m, { state: "failed", id: "old", sequence: 5, errorCode: legacyInvitationCode });
    eq([hasTok(m), migrateOutboxInvitation(m) === m, disc.state, hasTok(disc)], [false, true, "queued", false]);
    mo(migrateOutboxInvitation({ ...rec, state: "accepted", ack: { submissionId: 42 } }), { state: "accepted", ack: { submissionId: 42 } });
  });
});

describe("MessageContent, markdown, media, and response merging", () => {
  const U = "/api/uploads";
  const TH = "?variant=thumb";
  const BLOB = "blob:https://k.t/d";
  const K = "kulo-chat-";
  const img: proto.ChatAttachment = {
    id: "i", name: "图.png", kind: "image", mimeType: "image/png", size: 9, url: `${U}/i`, width: 800, height: 600,
  };
  const aud: proto.ChatAttachment = { id: "a", name: "音.wav", kind: "audio", mimeType: "audio/wav", size: 9, url: `${U}/a`, duration: 92};
  const mc = (item: proto.ChatDisplayItem) => ssr(<MessageContent item={item} />);
  const cmc = (item: proto.ChatDisplayItem, connected = true) =>
    ssr(<ConnectedMessageContent item={item} connected={connected} contentOnly />);
  const mm = (x: Partial<proto.ChatAttachment> = {}) => ssr(<MediaMessage asset={{ ...aud, ...x }} />);
  const imgP = (id: string): proto.MessagePart => ({ partId: id, type: "image", assetId: id, asset: { ...img, id } });

  it.each([false, true])("keeps malformed memory citations as text (streaming=%s)", streaming => {
    const ref = "a1".repeat(20);
    const link = (id: string) => `[**原文**](#kulo-source-${id})`;
    const text = [
      [ref.slice(1), ref + "0", ref.toUpperCase(), "z".repeat(40), ""].map(link).join(" "),
      `[查看原话](#kulo-source-${ref}) [章节](#part) [网页](https://example.org/#kulo-source-x)`,
    ].join("\n\n");
    const html = ssr(
      <HistoryCitationContext.Provider value={{ topicId: "root", navigate: noop, input: { current: null } }}>
        <KuloMarkdown text={text} streaming={streaming} />
      </HistoryCitationContext.Provider>,
    );
    expect(html.match(/<strong>原文<\/strong>/g)).toHaveLength(5);
    expect(html.match(/<button\b/g)).toHaveLength(1);
    has(html, ['href="#part"', 'href="https://example.org/#kulo-source-x"'], ['href="#kulo-source-']);
  });
  it("labels watchos, gates invitations, blocks XSS/URLs", () => {
    const dev = (role: "user" | "assistant", k?: "watchos" | "ios" | "computer" | "android") =>
      mc({ id: 1, role, text: "hi", sourceDeviceKind: k });
    has(dev("user", "watchos"), ["Apple Watch"]);
    for (const k of [undefined, "ios", "computer", "android"] as const) has(dev("user", k), [], ["Apple Watch"]);
    has(dev("assistant", "watchos"), [], ["Apple Watch"]);
    const inv = { id: 1, text: "", parts: [{ type: "device-invitation", partId: "i", hubId: "orig", hubName: "书房" } as proto.MessagePart] };
    has(cmc({ ...inv, role: "assistant" }), ["复制接入指令", "<button"], ["orig"]);
    has(cmc({ ...inv, role: "user" }), [], ["<button"]);
    has(cmc({ ...inv, role: "assistant" }, false), ["连接主脑后可复制接入指令"], ["<button"]);
    has(
      ssr(<KuloMarkdown text={'## H\n\n1. **b**\n2. ~~d~~\n\n- [x] ok\n\n| A |\n| - |\n| 1 |\n\n```tsx\n<span>x</span>'} />),
      ["<h2>H</h2>", "<ol>", "<strong>b</strong>", "<del>d</del>", 'aria-label="已完成"', `class="${K}table"`, `class="${K}code"`, "&lt;span&gt;x&lt;/span&gt;"],
    );
    has(
      ssr(<KuloMarkdown text={'<script>x</script>\n\n<img src=x onerror=x>\n\n[b](javascript:x)\n\n![x](data:image/svg+xml,a)\n\n[o](https://e.t)'} />),
      ["b", 'href="https://e.t"', 'rel="noopener noreferrer"'],
      ["<script", "onerror", 'href="javascript:', 'src="data:'],
    );
    for (const u of ["//e.t/a", "javascript:x", "data:image/svg+xml,s", "file:///a", "/\\e.t/a", "https://e.t/\nf"]) {
      eq([assetPreview.safeContentUrl(u), markdownUrlTransform(u, "src")], [undefined, ""]);
    }
    eq(
      [assetPreview.safeContentUrl(BLOB), assetPreview.safeContentUrl(BLOB, true), markdownUrlTransform("mailto:a@b.c", "href"), markdownUrlTransform(`${U}/i`, "src")],
      [undefined, BLOB, "mailto:a@b.c", `${U}/i`],
    );
  });

  it("handles collapse, gallery, thumb fallback, bubbles, media", () => {
    has(ssr(<CodeBlock code={[...Array(35)].map((_, i) => `l_${i}`).join("\n")} language="text" />), ['data-collapsed="true"', "展开 35 行", "l_0\nl_1", "l_34"]);
    const parts: proto.MessagePart[] = [imgP("1"), imgP("2"), { partId: "t", type: "markdown", text: "t" }, imgP("3")];
    eq([groupMessageParts(parts).map((g) => g.parts.map((p) => p.partId)), parts.length], [[["1", "2"], ["t"], ["3"]], 4]);
    const gal = ssr(<assetPreview.AssetImageGallery assets={[...Array(6)].map((_, i) => ({ ...img, id: `i${i}` }))} />);
    expect(gal.match(/<img /g)).toHaveLength(4);
    has(gal, [`src="${U}/i${TH}"`, "+2", 'width="800"', 'aria-label="预览图片：图.png"']);
    const [ext, src] = ["https://cdn.t/p.png", `${U}/a`];
    const th = assetPreview.resolveImageThumbUrl(src);
    expect(th).toBe(`${src}${TH}`);
    for (const u of [`${src}?d=1`, `${src}/p`, ext, BLOB]) expect(assetPreview.resolveImageThumbUrl(u)).toBe(u);
    expect(ssr(<assetPreview.AssetImage image={{ src: ext, name: "e.png" }} />)).toContain(`src="${ext}"`);
    const { initialAssetImageLoadState: init, resolveAssetImageDisplaySrc: disp, transitionAssetImageError: err } = assetPreview;
    const [e1, ex] = [err(init(src), src, th), err(init(ext), ext, ext)];
    const e2 = err(e1.next, src, th);
    const r = assetPreview.transitionAssetImageRetry(e2.next, src);
    const fb = (e: typeof e1) => [e.fellBackToOriginal, e.next.failed];
    eq([disp(src, th, init(src)), ...fb(e1), e1.next.useOriginal, disp(src, th, e1.next)], [th, true, false, true, src]);
    eq(
      [...fb(e2), r.failed, r.useOriginal, r.attempt, disp(src, th, r), disp(`${U}/b`, `${U}/b${TH}`, e2.next), ...fb(ex)],
      [false, true, false, false, 1, th, `${U}/b${TH}`, false, true],
    );
    const uHtml = mc({ id: 1, role: "user", text: "**原文**", attachments: [img] });
    has(uHtml, [`${K}user-text`, "**原文**"], ["<strong>"]);
    eq([uHtml.match(/<img /g)?.length, uHtml.indexOf("<img ") < uHtml.indexOf("**原文**")], [1, true]);
    const mk = (p: string): proto.MessagePart[] => [
      { partId: `${p}:asset:i`, type: "image", assetId: "i", asset: img },
      { partId: `${p}:text`, type: "markdown", text: "t" },
    ];
    const sp = mk("101");
    const st = (role: "user" | "assistant", ps: proto.MessagePart[]) => stableUserParts({ role, requestId: "w" }, ps);
    eq(st("user", mk("-9007199254740991")).map((p) => p.partId), st("user", sp).map((p) => p.partId));
    expect(st("assistant", sp)).toBe(sp);
    has(mc({ id: 2, role: "assistant", text: "old", parts: [{ partId: "u", type: "ui", cardId: "c", fallbackText: "cur" }] }), ["cur"], ["old"]);
    const aHtml = mm();
    const vHtml = mm({
      kind: "video", name: "v.mp4", mimeType: "video/mp4",
      captions: [{ url: `${U}/c`, label: "中文", language: "zh" }], transcript: { text: "t" },
    });
    has(aHtml, [`${K}audio`, `<audio src="${U}/a"`, 'controls=""']);
    has(vHtml, [`${K}video`, 'kind="captions"', 'label="中文"', "文字稿"]);
    eq([/autoPlay|autoplay/.test(aHtml + vHtml), mm({ kind: "video", width: 900, height: 1600 }).includes("--kulo-media-width:225px")], [false, true]);
    const [pa1, pa2] = [vi.fn(), vi.fn()];
    const [p1, p2] = [{ paused: false, pause: pa1 }, { paused: false, pause: pa2 }] as unknown as HTMLMediaElement[];
    const [r1, r2] = [registerMedia(p1), registerMedia(p2)];
    pauseOtherMedia(p1);
    eq([nc(pa1), nc(pa2)], [0, 1]);
    pauseOtherMedia();
    r1();
    pauseOtherMedia(p2);
    eq([nc(pa1), nc(pa2)], [2, 2]);
    r2();
  });

  it("merges assistant response parts/attachments with one timestamp, quote/reply, boundaries & live attachment", () => {
    const t0 = new Date(2026, 10, 17, 2, 24).getTime();
    const htmlAtt: proto.ChatAttachment = {
      id: "h", name: "a.html", mimeType: "text/html", kind: "file", size: 4096, url: "/api/uploads/h",
    };
    const asst = (id: number, p: Partial<proto.ChatDisplayItem> = {}): proto.ChatDisplayItem => ({
      id, responseId: 1, role: "assistant", text: "", ...p,
    });
    const file = (id = 2) => asst(id, {
      text: "HTML", createdAt: t0,
      parts: [{ partId: "hp", type: "file", assetId: "h", asset: htmlAtt, caption: "HTML" }],
    });
    const body = (id = 4) => asst(id, { text: "已发。", createdAt: t0 + 1200 });
    const live = (p: Partial<proto.LiveStreamState> = {}): proto.LiveStreamState => ({
      busy: true, responseId: 1, streamingText: "已发。", activeTools: [], queuedCount: 0, ...p,
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 17, 12));
    const pic = asst(3, {
      text: "预览", createdAt: t0 + 500,
      parts: [{ partId: "ip", type: "image", assetId: "i", asset: img, caption: "预览" }],
    });
    const src = { id: "s1", url: "https://example.com/p", title: "源" };
    const call = { id: "c1", name: "pub", argsSummary: "a.html" };
    const tool = asst(1, { thinking: "检", createdAt: t0 - 1000, toolCalls: [call], sources: [src], searchSuggestions: ["A"] });
    const end = {
      ...body(), thinking: "完", toolCalls: [{ ...call, result: { text: "ok", isError: false } }],
      sources: [{ ...src, title: "新源" }], searchSuggestions: ["A", "B"],
    };
    const merged = mergeResponseMessages([tool, file(), pic, end]);
    expect(merged).toHaveLength(1);
    mo(merged[0], { id: 2, createdAt: t0, thinking: "检\n\n完", sources: [{ ...src, title: "新源" }], searchSuggestions: ["A", "B"]});
    eq([Object.hasOwn(tool.toolCalls![0]!, "result"), proto.getMessageParts(merged[0]!).map((p) => p.partId)], [false, ["hp", "ip", "4:text"]]);
    const quote = messageQuote(merged[0]!);
    eq([quote.attachments, messageReply(merged[0]!, quote.text)], [[htmlAtt, img], { messageId: 2, role: "assistant", text: quote.text }]);
    const out = ssr(<ConnectedMessageContent item={merged[0]!} onReply={noop} />);
    eq([out.match(/<time\b/g)?.length, out.includes(">02:24</time>"), out.includes(">HTML</p>") && out.indexOf(">HTML</p>") < out.indexOf(">预览</p>")], [1, true, true]);

    for (const role of ["user", "relay", "system_note"] as const) {
      const sep: proto.ChatDisplayItem = { id: 3, role, responseId: 1, text: "界" };
      eq(mergeResponseMessages([file(), sep, body()]), [file(), sep, body()]);
    }
    const user: proto.ChatDisplayItem = { id: 1, role: "user", text: "发" };
    const dispatch: proto.ChatDisplayItem = {
      id: 3, role: "dispatch", responseId: 10, text: "派",
      dispatch: { ticketId: "t1", title: "派", actionLabel: "派" },
    };
    const ack = asst(4, { responseId: 10, text: "已派", createdAt: t0 });
    const tl = splitChatTimeline([user, dispatch, ack, { id: -1, role: "user", text: "下", delivery: "queued" }]);
    const dup = mergeResponseMessages([
      { ...file(), parts: [{ partId: "t", type: "markdown", text: "a" }] },
      { ...body(), parts: [{ partId: "t", type: "markdown", text: "b" }] },
    ]);
    eq(
      [
        mergeResponseMessages([file(), { ...body(), responseId: 5 }]).length,
        mergeResponseMessages([{ ...file(), responseId: undefined }, body()]).length,
        mergeResponseMessages(tl.transcript),
        mergeResponseMessages([user, dispatch]),
        mergeResponseMessages(mergeChatHistory([user, file()], [body()])).length,
        dup[0]!.parts?.map((p) => p.partId),
      ],
      [2, 2, [user, ack], [user], 2, ["t", "4:t"]],
    );

    const pub = mergeResponseMessages([file()]);
    const stream = ssr(<ConnectedMessageContent item={pub[0]!} onReply={noop} trailingContent={<p>已发。</p>} />);
    eq(
      [
        liveResponseMessageId(pub, live()),
        stream.match(/class="kulo-message-with-actions"/g)?.length,
        stream.includes("kulo-message-footer"),
        liveResponseMessageId(pub, live({ busy: false })),
        liveResponseMessageId(pub, live({ responseId: 5 })),
        liveResponseMessageId([asst(1, { thinking: "检" })], live()),
        liveResponseMessageId([file(), { id: 3, role: "user", text: "补" }], live()),
      ],
      [2, 1, false, undefined, undefined, undefined, undefined],
    );
  });
});

describe("SideQuestionDrawer, ChatTargetDeviceMenu, and ChatToolStepList", () => {
  it("/btw intercepts, blocks attachments, routes text", async () => {
    const runSub = async (currentDraft: string, over: Partial<dj.UseChatSubmissionParams> = {}) => {
      let drafts: Record<string, string> = { root: currentDraft };
      const enq = vi.fn(async (envelope) => ({
        id: "o1", sequence: 1, scope: "s1", envelope, state: "queued", createdAt: 1, attempt: 0, nextAttemptAt: 0,
      }));
      const [send, setErr, onSq] = [vi.fn(async () => ({ ok: true })), vi.fn(), vi.fn(async () => true)];
      const params = {
        connected: true, outboxReady: true, deliveryScope: "s1", activeTopicId: "root",
        topicDrafts: { isLocal: () => false, ensure: async () => makeTopic({ id: "root" }) },
        currentDraftKey: "root", currentDraft, currentAttachments: [],
        draftEditRevisionRef: { current: 1 }, editingSubmissionRef: { current: new Map() },
        selectedTargetDeviceId: "", persistedTargetDeviceId: "", topicTargetOverrides: {},
        viewingHistory: false, nearBottomRef: { current: true }, setShowToBottom: noop, setReplyDrafts: noop,
        consumeDraft: (key: string, text: string) => { if (drafts[key] === text) drafts[key] = ""; },
        removeAttachment: noop, setActionError: setErr, clearError: noop, enqueueWs: enq,
        waitForQueuedAck: async () => ({}), sendWsWithAck: send, onSideQuestionSubmit: onSq, ...over,
      } as unknown as dj.UseChatSubmissionParams;
      let api!: ReturnType<typeof dj.useChatSubmission>;
      const H = () => {
        api = dj.useChatSubmission(params);
        return null;
      };
      ssr(<H />);
      await api.submitMessage();
      return { drafts, enq, send, setErr, onSq };
    };

    const h = await runSub("/btw 错误码？");
    eq([h.onSq.mock.calls, nc(h.enq), nc(h.send), h.drafts.root], [[["错误码？"]], 0, 0, ""]);
    const att = { id: "a1", name: "a.txt", mimeType: "text/plain", size: 12, kind: "file" as const, url: "/api/uploads/a1" };
    const blk = await runSub("/btw 附件", { currentAttachments: [{ localId: "a1", status: "ready", ...att, attachment: att }]});
    eq([nc(blk.onSq), nc(blk.enq), blk.setErr.mock.calls.at(-1)?.[0]], [0, 0, expect.stringContaining("附件")]);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    for (const d of ["主对话", "/btwfoo 非指令"]) {
      const m = await runSub(d);
      eq([nc(m.onSq), nc(m.enq)], [0, 1]);
    }
  });

  it("draft format, awaiting state, Drawer invariants", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const read = (f: string) => fs.readFileSync(path.join(here, f), "utf8");
    const idle = { busy: false, activeTools: [], queuedCount: 0 };
    const view = (over: Partial<proto.SideQuestionView> = {}): proto.SideQuestionView => ({
      record: {
        id: "sq1", parentTopicId: "root", parentConversationId: 1, conversationId: 42, forkedAtEntryId: 10,
        title: "索引", quoteSnippet: "复合索引", status: "active", userTurnCount: 1,
        maxUserTurns: proto.SIDE_QUESTION_MAX_USER_TURNS, createdAt: 1, updatedAt: 2, expiresAt: 3,
      },
      messages: [{ id: 101, role: "user", text: "q" }, { id: 102, role: "assistant", text: "a" }],
      live: idle, remainingTurns: proto.SIDE_QUESTION_MAX_USER_TURNS - 1, limitReached: false, ...over,
    });

    eq(proto.formatSideQuestionInsertDraft("结论。", "想法"), "想法\n\n> 结论。\n\n");
    const uMsg = (text: string) => [{ id: 101, role: "user" as const, text }];
    const cases: Array<[proto.SideQuestionView | null, boolean]> = [
      [null, false], [view(), false], [view({ live: { ...idle, busy: true } }), true],
      [view({ messages: uMsg("w") }), true],
      [view({ messages: uMsg("f"), live: { ...idle, runFailure: { reason: "err" } } }), false],
    ];
    for (const [v, w] of cases) eq(isSideQuestionAwaitingReply(v), w);
    const drawer = ssr(
      <SideQuestionDrawer
        open sideQuestion={view()} loading={false} submitting={false} error={null} connected
        onSend={async () => true} onInsertToMainComposer={noop} onClose={noop}
      />,
    );
    expect(typeof drawer).toBe("string");
    const src = read("side-question-drawer.tsx");
    const cTag = src.match(/<Drawer\.Content\b[^>]*>/)?.[0] ?? "";
    eq([cTag.includes('placement="right"'), /\bmax-w-|\bw-\[/.test(cTag)], [true, false]);
    has(src.match(/<Drawer\.Dialog\b[^>]*>/)?.[0] ?? "", ["w-full", "max-w-[440px]"]);
    has(src, ["Drawer.Dialog", "支线 · 不写入主对话", "插入主框", "kulo-context-field", 'variant="secondary"', "scrollbar"], ["<Tabs", "promote"]);
    const item: proto.ChatDisplayItem = { id: 25, role: "assistant", text: "追问" };
    has(ssr(<MessageActions item={item} onReply={noop} onSideQuestion={noop}><p>追问</p></MessageActions>), ["追问", 'aria-label="复制消息"', 'aria-label="回复消息"']);
    expect(read("message-actions.tsx")).toContain("支线追问");
  });

  it("sorts target devices, renders Auto/badges/dots/local-tag/compaction, and filters iOS/Watch", () => {
    const [ON, OFF] = ['data-online="true"', 'data-online="false"'];
    const env = (over: Partial<proto.EnvNodeDescriptor> & { id: string; name: string }): proto.EnvNodeDescriptor => ({
      kind: "reverse-ws", online: true, platform: "darwin", arch: "arm64", rootDir: "/w",
      capabilities: ["fs", "bash", "worker-isolation"], connectedAt: 1, lastSeenAt: 1, ...over,
    });
    const menu = (envs: proto.EnvNodeDescriptor[], selectedDeviceId = "", currentDeviceId?: string) =>
      ssr(<ChatTargetDeviceMenu envs={envs} selectedDeviceId={selectedDeviceId} currentDeviceId={currentDeviceId} onSelect={vi.fn()} />);
    const btn0 = (h: string) => (h.match(/<button\b[^>]*>/g) ?? [])[0] ?? "";
    const pop = () => vi.spyOn(Dropdown, "Popover").mockImplementation(({ children }) => <>{children}</>);
    const [local, off, studio] = [
      env({ id: "local", name: "Macmini.local", kind: "local" }),
      env({ id: "dev-mb", name: "Laptop.local", online: false }),
      env({ id: "dev-st", name: "Alpha Studio" }),
    ];

    expect(menu([local])).toBe("");
    eq(sortTargetDevices([off, studio, local]).map((d) => d.id), ["local", "dev-st", "dev-mb"]);
    eq(sortTargetDevices([off, studio, local], "dev-st").map((d) => d.id), ["dev-st", "local", "dev-mb"]);
    has(menu([local, off]), ["自动", 'aria-label="执行设备"'], ["kulo-device-presence-dot"]);
    has(menu([local, off], "local"), [local.name, ON], ["离线"]);
    has(menu([local, off], "dev-mb"), [off.name, OFF, "离线"]);
    for (const [b, v] of [[btn0(menu([local, studio])), "ghost"], [btn0(menu([local, studio], "dev-st", "dev-st")), "secondary"]]) {
      has(b, ["kulo-window-control", `button--${v}`]);
    }
    pop();
    const html = menu([local, off, studio], "dev-st", "dev-st");
    const tag = '<span class="kulo-device-local-tag">本机</span>';
    const title = `title="本机 · ${studio.name} · 在线"`;
    has(html, [
      title, tag, ON, OFF, "kulo-target-device-trigger",
      `<span class="flex min-w-0 items-center gap-1.5" ${title}>`,
      'class="hidden min-w-0 items-center sm:flex"', 'class="mc-icon hidden shrink-0 text-muted sm:inline"',
    ]);
    ord(html, tag, `>${studio.name}</span>`);
    const m = html.slice(html.indexOf('role="menu"'));
    ord(m, studio.name, local.name);
    ord(m, local.name, off.name);
    ord(m, tag, `>${studio.name}</span>`);

    eq([normalizeTargetDeviceId("auto"), normalizeTargetDeviceId("dev-mb"), menu([local], "auto")], ["", "dev-mb", ""]);
    has(menu([local, studio], "auto"), ["自动"], [OFF]);
    const known = new Map([["missing", "MacBook Pro"]]);
    eq([resolveTargetDeviceFallbackName("missing", known), resolveTargetDeviceFallbackName("unk", known)], ["MacBook Pro", "unk"]);
    const ios = env({ id: "ios", name: "iPhone 16", platform: "ios", executionKind: "native-device", capabilities: [] });
    const droid = env({ id: "and", name: "Pixel 9", platform: "android", executionKind: "native-device", capabilities: ["android-device"] });
    expect(menu([local, ios])).toBe("");
    has(menu([local, droid, ios]), [local.name, droid.name], [ios.name]);
    const watch = env({ id: "watch", name: "QA Watch", platform: "watchos" });
    expect(menu([local, watch])).toBe("");
    has(menu([local, watch], watch.id), ["请重新选择设备", local.name], [watch.name, "device:watch"]);
  });

  it("folds tool step reads, renders bilingual steps, and keeps parallel/errored reads flicker-free", () => {
    type TM = proto.ToolActionMeta;
    type S = TM["status"];
    const [Z, E, LK, RG, WF, WS, BR, R, O] = [
      "zh-CN", "en", "kulo_lark_bridge", "read_group", "web_fetch", "web_search", "kulo_browser", "running", "ok",
    ] as const;
    const step = (id: string, name: string, actionMeta?: TM): ChatToolCallItem => ({
      id, name, argsSummary: "{}", ...(actionMeta ? { actionMeta } : {}),
    });
    const m = (id: string, name: string, category: TM["category"], labelKey = name, targetLabel?: string, x: Partial<TM> = {}) =>
      step(id, name, { category, labelKey, status: O, ...(targetLabel ? { targetLabel } : {}), ...x });
    const rd = (id: string, name: string, target?: string, status: S = O, errorBrief?: string) =>
      m(id, name, "read", name, target, { status, errorBrief });
    const list = (toolCalls: ChatToolCallItem[], language?: "zh-CN" | "en", exp?: string[]) =>
      ssr(<ChatToolStepList toolCalls={toolCalls} language={language} defaultExpandedGroupIds={exp} />);
    const ids = (segs: ReturnType<typeof groupChatToolSteps>) => segs.map((s) => [s.kind, s.id]);
    const [rg, st] = [(id: string) => [RG, `read-group:${id}`], (id: string) => ["step", id]];
    const confirm = (id: string) => m(id, LK, "confirm", "lark_propose_reply", undefined, { status: "awaiting_confirm" });

    const c = [rd("c1", WS, "Kulo"), rd("c2", WF, "docs.t"), rd("c3", "read", "README.md")];
    const segs = groupChatToolSteps(c);
    eq([segs.length, segs[0]?.kind, segs[0]?.id, segs[0]?.kind === RG ? segs[0].steps.map((s) => s.id) : []], [1, RG, "read-group:c1", ["c1", "c2", "c3"]]);
    has(list(c, Z), ["已查阅 3 项资料", 'aria-expanded="false"', 'data-call-id="c1"', 'data-call-id="c2"', 'data-call-id="c3"']);
    has(list(c, Z, ["read-group:c1"]), ['aria-expanded="true"', "搜索网页", "读取网页", "读取文件", "docs.t", "README.md"]);

    const mix = [
      rd("r1", "read", "a.ts"), rd("r2", WF, "e.t"),
      m("w1", "bash", "write"), m("w2", "edit", "write", "edit", "a.ts"), confirm("k1"),
      rd("e1", WF, "bad.t", "error", "HTTP 503"),
      m("r3", LK, "read", "lark_read_chat", "work"), m("r4", BR, "read", "browser_observe"),
      m("o1", "kulo_host_action", "other", "kulo_host_action_inspect"), step("u1", "legacy_tool"),
    ];
    for (const i of [2, 4, 5, 8, 9]) expect(isFoldableReadStep(mix[i]!)).toBe(false);
    eq(ids(groupChatToolSteps(mix)), [rg("r1"), st("w1"), st("w2"), st("k1"), st("e1"), rg("r3"), st("o1"), st("u1")]);
    has(list(mix, Z), ["已查阅 2 项资料", "执行命令", "编辑文件", "草拟飞书回复", "待确认", "失败", "HTTP 503", "诊断本机状态"]);

    const samples = [
      rd("1", WS, "Kulo"), m("2", LK, "read", "lark_read_chat", "work"),
      m("3", BR, "write", "browser_interact", "e.t"), m("4", "bash", "write", "bash", undefined, { status: "error", errorBrief: "Exit 1" }),
    ];
    for (const language of [Z, E] as const) {
      for (const { name, actionMeta } of samples) {
        const live = { busy: true, activeTools: [{ callId: "l", name, actionMeta: { ...actionMeta!, status: R } }], queuedCount: 0 };
        expect(resolveLiveWaitStatus(live, { showProcess: false, language }).label)
          .toBe(`${resolveToolActionLabel({ name, actionMeta, running: true, language })}…`);
      }
    }
    const bi = [rd("c1", "read", "a.ts"), m("c2", "kulo_memory_recall", "read", "memory_recall"), confirm("c3")];
    setLanguage(E);
    has(list(bi), ["Checked 2 sources", "Drafted Feishu reply", "Awaiting confirmation"]);
    setLanguage(Z);
    has(list(bi), ["已查阅 2 项资料", "草拟飞书回复", "待确认"]);

    const trio = (s1: S, s2: S, s3: S, err?: string) => [
      rd("c1", WS, undefined, s1), rd("c2", WF, undefined, s2, err), rd("c3", "read", undefined, s3),
    ];
    const grp = (cs: ChatToolCallItem[], a: string[] = []) => groupChatToolSteps(cs, { activeToolIds: new Set(a), liveBusy: true });
    const flat = ["c1", "c2", "c3"].map(st);
    const frames: Array<[S[], string[]]> = [[[R, R, R], ["c1", "c2", "c3"]], [[R, R, O], ["c1", "c2"]], [[R, O, O], ["c1"]]];
    for (const [[s1, s2, s3], a] of frames) eq(ids(grp(trio(s1, s2, s3), a)), flat);
    const settled = grp(trio(O, O, O));
    eq([ids(settled), settled[0]?.kind === RG ? settled[0].steps.map((s) => s.id) : []], [[rg("c1")], ["c1", "c2", "c3"]]);
    eq(ids(grp(trio(O, "error", O, "Timeout"))), flat);
  });
});
