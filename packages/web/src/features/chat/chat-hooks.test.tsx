import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { Button, Disclosure, ListBox, SearchField, TextArea, TextField, toast } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_AUTHORITY_CHANGED, type ClientToHubMessage, type ConversationSearchPage } from "@kulo/protocol";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import * as rh from "../../../test/helpers/react-harness";
import { kuloRest } from "../../kulo-api";
import { describeLocalizedKuloError, describeReplyFailure } from "../../kulo-error";
import { setLanguage } from "../../kulo-i18n";
import { ConversationSearchDialog } from "./conversation-library";
import { ChatToolStepList, type ChatToolCallItem } from "./conversation-message-row";
import { VoiceCallSummaryCard } from "./voice-call-summary";
import { KuloTurnErrorCard } from "./conversation-scene";
import * as mfc from "./modal-footer-composer";
import { useChatSubmission, type UseChatSubmissionParams } from "./use-chat-submission";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

const { findElements, renderWithHooks, requireButtonByLabel, resetReactHarness, visibleText } = rh;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const afn = () => vi.fn(async () => {});
const nc = (...fs: Array<{ mock: { calls: unknown[] } }>) => fs.map((f) => f.mock.calls.length);
const kev = (o: Record<string, unknown> = {}) => ({ key: "Enter", keyCode: 13, nativeEvent: { isComposing: false },
  preventDefault: vi.fn(), stopPropagation: vi.fn(), ...o,
});

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  resetReactHarness();
});

afterEach(() => {
  resetReactHarness();
  setLanguage("zh-CN");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ConversationSearchDialog keyboard navigation", () => {
  const page: ConversationSearchPage = { items: [
      { topicId: "a", topicTitle: "照明", kind: "message", messageId: 12, excerpt: "灯光" },
      { topicId: "b", topicTitle: "卧室", kind: "topic", excerpt: "灯光" },],
  };

  async function mountSearch(q = "灯光", pending = false, scope: "all" | "current" = "all") {
    resetReactHarness();
    const [oc, nav] = [vi.fn(), vi.fn()];
    vi.spyOn(kuloRest, "searchConversations")
      .mockImplementation(() => (pending ? new Promise(() => {}) : Promise.resolve(page)));
    const ren = () => renderWithHooks(() =>
        ConversationSearchDialog({ isOpen: true, onOpenChange: oc, topicId: "root", initialScope: scope, onNavigate: nav }),
      );
    let t = ren();
    if (q) {
      findElements<ComponentProps<typeof SearchField>>(t, SearchField)[0]!.props.onChange?.(q);
      ren();
      await vi.advanceTimersByTimeAsync(250);
      t = ren();
    }
    const bs = findElements<ComponentProps<typeof Button>>(t, Button);
    const scopes = ["全部对话", "当前对话"].map((l) => {
      const p = bs.find((x) => x.props.children === l)!.props;
      return [p["aria-pressed"], p.variant];
    });
    return { input: findElements<ComponentProps<typeof SearchField.Input>>(t, SearchField.Input)[0]!,
      list: findElements<ComponentProps<typeof ListBox>>(t, ListBox)[0], scopes, oc, nav,
    };
  }

  it("handles Enter, IME/loading/empty guards, ArrowDown, and scope buttons", async () => {
    vi.useFakeTimers();
    const r = await mountSearch();
    const kd = (ev: unknown) => r.input.props.onKeyDown?.(ev as never);
    for (const ev of [kev({ nativeEvent: { isComposing: true } }), kev({ keyCode: 229 })]) kd(ev);
    r.input.props.onCompositionStart?.({} as never);
    kd(kev());
    r.input.props.onCompositionEnd?.({} as never);
    expect(r.nav).not.toHaveBeenCalled();
    const enter = kev();
    kd(enter);
    eq([...nc(enter.preventDefault), r.oc.mock.calls, r.nav.mock.calls], [1, [[false]], [[{ topicId: "a", messageId: 12 }]]]);
    const opt = { focus: vi.fn() };
    const ref = (r.list?.props as unknown as { ref?: { current: unknown } })?.ref;
    if (ref) ref.current = { querySelector: (s: string) => (s === '[role="option"]' ? opt : null) };
    const down = kev({ key: "ArrowDown", keyCode: 40 });
    kd(down);
    eq([...nc(down.preventDefault, opt.focus), r.scopes], [1, 1, [[true, "secondary"], [false, "ghost"]]]);
    const ld = await mountSearch("灯光", true);
    ld.input.props.onKeyDown?.(kev() as never);
    const em = await mountSearch("", false, "current");
    em.input.props.onKeyDown?.(kev() as never);
    eq([...nc(ld.nav), em.list, ...nc(em.nav), em.scopes], [0, undefined, 0, [[false, "ghost"], [true, "secondary"]]]);
  });
});

describe("ModalFooterComposer and frozen target routing", () => {
  type P = mfc.ModalFooterComposerProps;
  type T = mfc.ModalFooterComposerTarget;
  const [F, CPK, TP] = ["file", "chat_preview", "ticket_preview"] as const;
  const tgt = (targetKind: T["targetKind"], c?: number, x: Partial<T> = {}): T => ({
    targetKind, topicId: "a", ...(c ? { conversationId: c } : {}), ...x, });
  const top = (id: string, conversationId: number, x = {}) => makeTopic({ id, conversationId, ...x });
  const fileT = tgt(F, 10, { fileLabel: "r.html" });
  const ren = (p: P) => renderWithHooks(() => mfc.ModalFooterComposer(p));
  const btn = (t: ReactNode, l: string) =>
    requireButtonByLabel(t, new RegExp(l), Button) as ReturnType<typeof findElements<ComponentProps<typeof Button>>>[number];
  const press = (p: P, l: string) => btn(ren(p), l).props.onPress?.({} as never);
  const fld = (t: ReactNode) => findElements<ComponentProps<typeof TextField>>(t, TextField)[0]!;
  const area = (t: ReactNode) => findElements<ComponentProps<typeof TextArea>>(t, TextArea)[0];
  const open = (p: P, v?: string) => {
    press(p, "发指令…");
    if (v !== undefined) fld(ren(p)).props.onChange?.(v);
  };

  function fakeDoc() {
    const fns = new Set<(e: KeyboardEvent) => void>();
    return { addEventListener: (t: string, f: (e: KeyboardEvent) => void, c?: boolean) => t === "keydown" && c && fns.add(f),
      removeEventListener: (t: string, f: (e: KeyboardEvent) => void, c?: boolean) => t === "keydown" && c && fns.delete(f),
      esc(isComposing = false, keyCode = 27) {
        const ev = { key: "Escape", isComposing, keyCode, preventDefault: vi.fn(), stopPropagation: vi.fn() };
        for (const f of [...fns]) f(ev as unknown as KeyboardEvent);
        return ev;
      },
    };
  }

  it("routes targets and checks availability", () => {
    const [R, M, S] = ["resolve_handoff", "message", "send_to_topic"] as const;
    const routes: Array<[T, typeof M | typeof R, string]> = [[tgt(F, 10), M, S],
      [tgt(CPK, 1, { topicId: "root", ticketId: "chat:1" }), M, S],
      [tgt(TP, 0, { topicId: "root", ticketId: "chat:42" }), M, S], [tgt(TP, 0, { ticketId: "T-1" }), M, "steer_ticket"],
      [tgt(TP, 0, { ticketId: "T-1" }), R, R],
      [tgt(CPK, 0, { topicId: "root", ticketId: "chat:root:browser:local" }), R, R],];
    for (const [t, i, w] of routes) expect(mfc.resolveModalComposerRoute(t, i)).toBe(w);
    const [a, ar, dl] = [top("a", 10), top("ar", 20, { archived: true }), top("dl", 30, { deletedAt: 99 })];
    const u = mfc.getFrozenTargetUnavailableReason;
    const ok = (x: Omit<Parameters<typeof u>[1], "connected"> = {}) => ({ connected: true, ...x });
    const checks: Array<[T, Parameters<typeof u>[1], string?]> = [[fileT, { connected: false }, "断开"],
      [fileT, ok({ topics: [a] })], [tgt(F, 20, { topicId: "ar" }), ok({ topics: [a, ar] }), "归档"],
      [tgt(F, 30, { topicId: "dl" }), ok({ topics: [a, dl] }), "删除"], [tgt(F, 9), ok({ topics: [a] }), "归档"],
      [tgt(TP, 0, { ticketId: "Ts" }), ok({ tickets: [makeTicket({ id: "Ts", status: "stopped" })] }), "结束"],
      [tgt(TP, 0, { ticketId: "Tl" }), ok({ previewClosed: true }), "结束"],];
    for (const [t, o, w] of checks) expect(u(t, o)).toEqual(w ? expect.stringContaining(w) : undefined);
  });

  it("expands with HeroUI classes and dispatches", async () => {
    const html = ssr(<mfc.ModalFooterComposer target={{ ...fileT, fileLabel: "报告.pdf" }} onSendToTopic={vi.fn()} />);
    for (const s of ['data-expanded="false"', "button--secondary", "button--sm", "发指令…"]) expect(html).toContain(s);
    expect(html).not.toContain("<textarea");
    resetReactHarness();
    const evs: string[] = [];
    const [send, steer, oe] = [afn(), afn(), vi.fn((n: boolean) => evs.push(`e:${n}`))];
    const target = tgt(CPK, 42, { ticketId: "chat:42", previewSessionId: "s1" });
    const p: P = { target, onBeforeExpand: () => evs.push("b"), onExpandChange: oe, onSendToTopic: send, onSteerTicket: steer };
    const trig = btn(ren(p), "发指令…");
    eq([trig.props.variant, trig.props.size], ["secondary", "sm"]);
    trig.props.onPress?.({} as never);
    eq(evs, ["b", "e:true"]);
    const exp = ren(p);
    expect(fld(exp).props.className).toContain("kulo-context-field");
    eq([area(exp)!.props.variant, String(area(exp)!.props.className).includes("scrollbar")], ["secondary", true]);
    fld(exp).props.onChange?.("查余额");
    await press(p, "发送");
    eq([send.mock.calls, steer.mock.calls.length, area(ren(p)), oe.mock.calls.at(-1)], [[[target, "查余额"]], 0, undefined, [false]]);
  });

  it("separates Handoff steer vs resolve", async () => {
    const [steer, res] = [afn(), afn()];
    const target = tgt(TP, 0, { ticketId: "t9", previewSessionId: "b9" });
    const p: P = { target, interactiveHandoff: true, onSteerTicket: steer, onResolveHandoff: res };
    open(p);
    const tree = ren(p);
    const [m, r] = [btn(tree, "发消息"), btn(tree, "完成接管")];
    eq([m.props.variant, m.props.isDisabled, r.props.variant, r.props.isDisabled], ["secondary", true, "primary", false]);
    fld(tree).props.onChange?.("别提交");
    await press(p, "发消息");
    eq([steer.mock.calls, res.mock.calls.length], [[[target, "别提交"]], 0]);
    open(p, "已填好");
    await press(p, "完成接管");
    eq([res.mock.calls, steer.mock.calls.length], [[[target, "已填好"]], 1]);
  });

  it("guards IME and collapses on Escape", () => {
    const doc = fakeDoc();
    vi.stubGlobal("document", doc);
    const [send, oe, or] = [afn(), vi.fn(), vi.fn()];
    const p: P = { target: fileT, onSendToTopic: send, onExpandChange: oe, onCollapseFocusReturn: or };
    open(p, "中文");
    const a = area(ren(p))!;
    a.props.onCompositionStart?.({} as never);
    a.props.onKeyDown?.(kev({ keyCode: 229, nativeEvent: { isComposing: true } }) as never);
    eq(nc(send, doc.esc(true, 229).preventDefault, or), [0, 0, 0]);
    a.props.onCompositionEnd?.({} as never);
    const sh = kev({ shiftKey: true, currentTarget: { value: "中文", selectionStart: 2, selectionEnd: 2 } });
    a.props.onKeyDown?.(sh as never);
    eq([...nc(sh.preventDefault, send), fld(ren(p)).props.value], [1, 0, "中文\n"]);
    const esc = doc.esc();
    eq([...nc(esc.preventDefault, esc.stopPropagation, or), area(ren(p)), oe.mock.calls.at(-1)], [1, 1, 1, undefined, [false]]);
  });

  it.each([["offline", false, undefined, "离线草稿", "断开", 0], ["rejected", true, new Error("原话题已归档"), "保留草稿", "已归档", 1]])("preserves draft when %s", async (_n, connected, err, draft, al, calls) => {
    const send = vi.fn(async () => {
      if (err) throw err;
    });
    const p: P = { target: fileT, connected, onSendToTopic: send };
    open(p, draft);
    await press(p, "发送");
    const t = ren(p);
    eq([send.mock.calls.length, fld(t).props.value], [calls, draft]);
    expect(visibleText(rh.findElementsWhere(t, (el) => el.props.role === "alert")[0]!)).toContain(al);
  });

  it("routes frozen targets, rejects archived, discards failed acks", async () => {
    const tB = top("b", 202);
    const harness = (opts: { topics?: ReturnType<typeof top>[]; ack?: () => Promise<unknown> } = {}) => {
      resetReactHarness();
      const [enq, disc]: [ClientToHubMessage[], string[]] = [[], []];
      const params = { connected: true, outboxReady: true, deliveryScope: "h1", activeTopicId: "b",
        topics: opts.topics ?? [top("a", 101), tB], ticketById: new Map(), topicDrafts: { isLocal: () => false },
        waitForQueuedAck: opts.ack ?? (async () => ({})), discardFailedWs: async (id: string) => {
          disc.push(id);
        }, enqueueWs: async (envelope: ClientToHubMessage) => {
          enq.push(envelope);
          return { id: `r${enq.length}`, scope: "h1", sequence: enq.length, createdAt: 1,
            envelope, state: "queued", attempt: 0, nextAttemptAt: 0,
          };
        }, } as unknown as UseChatSubmissionParams;
      return { api: renderWithHooks(() => useChatSubmission(params)), enq, disc };
    };
    const h = harness();
    const base = { type: "chat.send", topicId: "a", expectedConversationId: 101 };
    await h.api.sendToFrozenTopic(tgt(F, 101, { fileLabel: "架构图.pdf" }), "总结");
    mo(h.enq[0], { ...base, whenBusy: "steer" });
    const c = (h.enq[0] as Extract<ClientToHubMessage, { type: "chat.send" }>).content;
    eq([c.includes("架构图.pdf"), c.includes("总结")], [true, true]);
    await h.api.steerFrozenTicket(tgt(TP, 101, { ticketId: "chat:101" }), "下一页");
    mo(h.enq[1], { ...base, content: "下一页" });
    const t = tgt(F, 101, { fileLabel: "旧.docx" });
    const arch = harness({ topics: [top("a", 101, { archived: true }), tB] });
    await expect(arch.api.sendToFrozenTopic(t, "继续")).rejects.toThrow("归档");
    expect(arch.enq).toHaveLength(0);
    const rej = harness({ ack: async () => {
        throw new Error("root_conversation_rotated");
      },
    });
    await expect(rej.api.sendToFrozenTopic(t, "继续")).rejects.toThrow("root_conversation_rotated");
    eq(rej.disc, ["r1"]);
  });
});

describe("ChatToolStepList disclosure toggle", () => {
  it("toggles read group across writes", () => {
    const rd = (id: string, name: string, targetLabel: string): ChatToolCallItem => ({
      id, name, argsSummary: "{}", actionMeta: { category: "read", labelKey: name, targetLabel, status: "ok" }, });
    const reads = [rd("c1", "web_search", "Kulo"), rd("c2", "web_fetch", "example.com"), rd("c3", "read", "app.ts")];
    const disc = (toolCalls: readonly ChatToolCallItem[]) => findElements<ComponentProps<typeof Disclosure>>(
        renderWithHooks(() => ChatToolStepList({ toolCalls, language: "zh-CN" })), Disclosure,);
    const d1 = disc(reads);
    expect([d1.length, d1[0]!.props.isExpanded]).toEqual([1, false]);
    d1[0]!.props.onExpandedChange?.(true);
    expect(disc(reads)[0]!.props.isExpanded).toBe(true);
    const w: ChatToolCallItem = { id: "w1", name: "bash", argsSummary: "{}",
      actionMeta: { category: "write", labelKey: "bash", status: "running" }, };
    const d2 = disc([...reads, w]);
    expect([d2.length, d2[0]!.props.isExpanded]).toEqual([1, true]);
    d2[0]!.props.onExpandedChange?.(false);
    expect(disc(reads)[0]!.props.isExpanded).toBe(false);
  });
});

describe("KuloTurnErrorCard recovery and clipboard", () => {
  const base = () => ({ modelId: "gemini-4-neon", retrying: false, onRetry: vi.fn(), onOpenModelSettings: vi.fn(), onDismiss: vi.fn()});
  const legacyContextError = "本轮上下文授权已变更，已停止请求。请重新发送。";

  it("labels only known failure stages and keeps recovery gated on the refreshed conversation", () => {
    const err = { reason: "interrupted", stage: "model_stream" };
    const descriptor = describeReplyFailure(err);
    const props = { ...base(), descriptor, sourceMessageId: 17, onNavigateReply: vi.fn(), connected: false };
    const html = ssr(<KuloTurnErrorCard {...props} />);
    expect(html).toContain("接收模型回复");
    expect(html).toContain("查看原消息");
    const tree = renderWithHooks(() => KuloTurnErrorCard(props));
    expect(requireButtonByLabel(tree, /重试/, Button).props).toMatchObject({ isDisabled: true });
    expect(describeReplyFailure({ ...err, stage: "future" })).toEqual(describeLocalizedKuloError(err));
    setLanguage("en");
    expect(describeReplyFailure({ ...err, stage: "context" }).title).toContain("Preparing context");
  });

  it.each([
    ["zh-CN", "上下文校验未通过", "重新发送原消息", "关闭"],
    ["en", "verify the conversation context", "Send your original message again", "Close"],
  ] as const)("asks for a fresh message after a context check fails (%s)", (lang, title, action, dismiss) => {
    setLanguage(lang);
    for (const detail of [CONTEXT_AUTHORITY_CHANGED, legacyContextError]) {
      const descriptor = describeLocalizedKuloError({ reason: "model_error", detail });
      mo(descriptor, { kind: "context_invalidated", retryable: false, suggestModelSettings: false, isUserAbort: false });
      const html = ssr(<KuloTurnErrorCard {...base()} descriptor={descriptor} />);
      for (const text of [title, action, dismiss]) expect(html).toContain(text);
      expect(html).not.toMatch(/>重试<|>Retry<|模型设置|Open model settings|网关|gateway|授权已变更/i);
    }
  });

  it("does not confuse gateway errors quoting the context error with a local stop", () => {
    mo(describeLocalizedKuloError({ rawMessage: CONTEXT_AUTHORITY_CHANGED }), { kind: "context_invalidated" });
    for (const detail of [`502 ${legacyContextError}`, `502 ${JSON.stringify({ error: { message: CONTEXT_AUTHORITY_CHANGED } })}`]) {
      const descriptor = describeLocalizedKuloError({ reason: "model_error", detail });
      mo(descriptor, { kind: "gateway_unavailable", statusCode: 502, retryable: true, suggestModelSettings: true });
    }
  });

  it.each([["zh-CN" as const, "复制", "复制失败，请选择文字复制", { reason: "model_error", detail: "502" },
      { clipboard: { writeText: vi.fn(() => Promise.reject(new Error("denied"))) } },], [
      "en" as const, "Copy", "Copy failed. Select the text to copy it.",
      { reason: "main_brain_offline", detail: "Offline.", rawMessage: "ECONNREFUSED" }, {},],
  ])("shows danger toast on clipboard failure (%s)", async (lang, label, msg, err, nav) => {
    setLanguage(lang);
    const danger = vi.spyOn(toast, "danger").mockImplementation(() => "t");
    vi.stubGlobal("navigator", nav);
    const tree = renderWithHooks(() => KuloTurnErrorCard({ ...base(), descriptor: describeLocalizedKuloError(err) }));
    const copyBtn = requireButtonByLabel(tree, new RegExp(label), Button) as
      ReturnType<typeof findElements<ComponentProps<typeof Button>>>[number];
    copyBtn.props.onPress?.({} as never);
    await Promise.resolve();
    await Promise.resolve();
    expect(danger).toHaveBeenCalledWith(msg);
  });

  it.each([["main_brain_quota", "额度用完。", true], ["main_brain_isolation", "安全隔离未通过。", false]])("renders ACP recovery actions for %s", (reason, detail, hasRetry) => {
    const html = ssr(<KuloTurnErrorCard {...base()} descriptor={describeLocalizedKuloError({ reason, detail })} />);
    expect([html.includes(">重试<"), html.includes("前往模型设置"), html.includes("查看原始诊断信息")]) .toEqual([hasRetry, true, false]);
  });
});

describe("VoiceCallSummaryCard", () => {
  it("stays static and never fetches transcripts when more call segments arrive", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const initial = { callId: "c1", durationMs: 10_000, turnCount: 1, delegatedTicketIds: [], startedAt: 1000, endedAt: 11_000 };
    const first = renderWithHooks(() => VoiceCallSummaryCard({ summary: initial }));
    expect(visibleText(first)).toContain("语音通话 · 10秒");
    const updated = {
      ...initial, durationMs: 30_000, turnCount: 2, endedAt: 31_000, callIds: ["c1", "c2"], segmentCount: 2,
      video: true as const, delegatedTicketIds: ["T-9"], brief: "用户提到 通话内容",
    };
    const merged = renderWithHooks(() => VoiceCallSummaryCard({ summary: updated }));
    expect(visibleText(merged)).toContain("视频通话 · 30秒");
    expect(visibleText(merged)).not.toMatch(/T-9|通话内容/);
    for (const tree of [first, merged]) expect(findElements(tree, Disclosure)).toHaveLength(0);
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
  });
});
