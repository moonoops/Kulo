import { isValidElement, type ComponentProps as CP, type ReactNode } from "react";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { Button, TextArea, TextField } from "@heroui/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientToHubMessage as C2H } from "@kulo/protocol";
import * as rh from "../../../test/helpers/react-harness";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import * as mfc from "./modal-footer-composer";
import { useChatSubmission, type UseChatSubmissionParams } from "./use-chat-submission";

void isValidElement;
vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

type P = mfc.ModalFooterComposerProps;
type T = mfc.ModalFooterComposerTarget;
type KE = KeyboardEvent;
const { renderWithHooks: renderH, resetReactHarness: resetH, findElements: els } = rh;
const [F, CPK, TP] = ["file", "chat_preview", "ticket_preview"] as const;
const [eq, mo, afn] = [(a: unknown, b: unknown) => expect(a).toEqual(b), (a: unknown, b: object) => expect(a).toMatchObject(b), () => vi.fn(async () => {})];
const tgt = (targetKind: T["targetKind"], c?: number, x: Partial<T> = {}): T => ({ targetKind, topicId: "a", ...(c ? { conversationId: c } : {}), ...x });
const top = (id: string, conversationId: number, x = {}) => makeTopic({ id, conversationId, ...x });
const fileT = tgt(F, 10, { fileLabel: "r.html" });
const ren = (p: P) => renderH(() => mfc.ModalFooterComposer(p));
const btn = (t: ReactNode, l: string) => rh.requireButtonByLabel(t, new RegExp(l), Button) as ReturnType<typeof els<CP<typeof Button>>>[number];
const press = (p: P, l: string) => btn(ren(p), l).props.onPress?.({} as never);
const fld = (t: ReactNode) => els<CP<typeof TextField>>(t, TextField)[0]!;
const area = (t: ReactNode) => els<CP<typeof TextArea>>(t, TextArea)[0];
const open = (p: P, v?: string) => {
  press(p, "发指令…");
  if (v !== undefined) fld(ren(p)).props.onChange?.(v);
};
const kev = (x: Record<string, unknown> = {}) => ({
  key: "Enter", keyCode: 13, nativeEvent: { isComposing: false }, preventDefault: vi.fn(),
  stopPropagation: vi.fn(), currentTarget: { value: "中文", selectionStart: 2, selectionEnd: 2 }, ...x,
});
const nc = (...fs: Array<{ mock: { calls: unknown[] } }>) => fs.map((f) => f.mock.calls.length);
function fakeDoc() {
  const fns = new Set<(e: KE) => void>();
  return {
    addEventListener: (t: string, f: (e: KE) => void, c?: boolean) => t === "keydown" && c && fns.add(f),
    removeEventListener: (t: string, f: (e: KE) => void, c?: boolean) => t === "keydown" && c && fns.delete(f),
    esc(isComposing = false, keyCode = 27) {
      const ev = { key: "Escape", isComposing, keyCode, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      for (const f of [...fns]) f(ev as unknown as KE);
      return ev;
    },
  };
}
beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  resetH();
});
afterEach(() => {
  resetH();
  vi.unstubAllGlobals();
});

it("routes targets and checks availability", () => {
  const [R, M, S] = ["resolve_handoff", "message", "send_to_topic"] as const;
  const routes: Array<[T, typeof M | typeof R, string]> = [
    [tgt(F, 10), M, S], [tgt(CPK, 1, { topicId: "root", ticketId: "chat:1" }), M, S],
    [tgt(TP, 0, { topicId: "root", ticketId: "chat:42" }), M, S], [tgt(TP, 0, { ticketId: "T-1" }), M, "steer_ticket"],
    [tgt(TP, 0, { ticketId: "T-1" }), R, R], [tgt(CPK, 0, { topicId: "root", ticketId: "chat:root:browser:local" }), R, R],
  ];
  for (const [t, i, w] of routes) expect(mfc.resolveModalComposerRoute(t, i)).toBe(w);
  const [a, ar, dl] = [top("a", 10), top("ar", 20, { archived: true }), top("dl", 30, { deletedAt: 99 })];
  const u = mfc.getFrozenTargetUnavailableReason;
  const ok = (x: Omit<Parameters<typeof u>[1], "connected"> = {}) => ({ connected: true, ...x });
  const checks: Array<[T, Parameters<typeof u>[1], string?]> = [
    [fileT, { connected: false }, "断开"], [fileT, ok({ topics: [a] })],
    [tgt(F, 20, { topicId: "ar" }), ok({ topics: [a, ar] }), "归档"],
    [tgt(F, 30, { topicId: "dl" }), ok({ topics: [a, dl] }), "删除"],
    [tgt(F, 9), ok({ topics: [a] }), "归档"],
    [tgt(TP, 0, { ticketId: "Ts" }), ok({ tickets: [makeTicket({ id: "Ts", status: "stopped" })] }), "结束"],
    [tgt(TP, 0, { ticketId: "Tl" }), ok({ previewClosed: true }), "结束"],
  ];
  for (const [t, o, w] of checks) expect(u(t, o)).toEqual(w ? expect.stringContaining(w) : undefined);
});

it("expands with HeroUI classes and dispatches", async () => {
  const html = ssr(<mfc.ModalFooterComposer target={{ ...fileT, fileLabel: "报告.pdf" }} onSendToTopic={vi.fn()} />);
  for (const s of ['data-expanded="false"', "button--secondary", "button--sm", "发指令…"]) expect(html).toContain(s);
  expect(html).not.toContain("<textarea");
  resetH();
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
  const sh = kev({ shiftKey: true });
  a.props.onKeyDown?.(sh as never);
  eq([...nc(sh.preventDefault, send), fld(ren(p)).props.value], [1, 0, "中文\n"]);
  const esc = doc.esc();
  eq([...nc(esc.preventDefault, esc.stopPropagation, or), area(ren(p)), oe.mock.calls.at(-1)], [1, 1, 1, undefined, [false]]);
});

it.each([
  ["offline", false, undefined, "离线草稿", "断开", 0],
  ["rejected", true, new Error("原话题已归档"), "保留草稿", "已归档", 1],
])("preserves draft when %s", async (_n, connected, err, draft, al, calls) => {
  const send = vi.fn(async () => { if (err) throw err; });
  const p: P = { target: fileT, connected, onSendToTopic: send };
  open(p, draft);
  await press(p, "发送");
  const t = ren(p);
  eq([send.mock.calls.length, fld(t).props.value], [calls, draft]);
  expect(rh.visibleText(rh.findElementsWhere(t, (el) => el.props.role === "alert")[0]!)).toContain(al);
});

it("routes frozen targets, rejects archived, discards failed acks", async () => {
  const tB = top("b", 202);
  const harness = (opts: { topics?: ReturnType<typeof top>[]; ack?: () => Promise<unknown> } = {}) => {
    resetH();
    const [enq, disc]: [C2H[], string[]] = [[], []];
    const params = {
      connected: true, outboxReady: true, deliveryScope: "h1", activeTopicId: "b",
      topics: opts.topics ?? [top("a", 101), tB], ticketById: new Map(), topicDrafts: { isLocal: () => false },
      waitForQueuedAck: opts.ack ?? (async () => ({})), discardFailedWs: async (id: string) => { disc.push(id); },
      enqueueWs: async (envelope: C2H) => {
        enq.push(envelope);
        return { id: `r${enq.length}`, scope: "h1", sequence: enq.length, createdAt: 1, envelope, state: "queued", attempt: 0, nextAttemptAt: 0 };
      },
    } as unknown as UseChatSubmissionParams;
    return { api: renderH(() => useChatSubmission(params)), enq, disc };
  };
  const h = harness();
  const base = { type: "chat.send", topicId: "a", expectedConversationId: 101 };
  await h.api.sendToFrozenTopic(tgt(F, 101, { fileLabel: "架构图.pdf" }), "总结");
  mo(h.enq[0], { ...base, whenBusy: "steer" });
  const c = (h.enq[0] as Extract<C2H, { type: "chat.send" }>).content;
  eq([c.includes("架构图.pdf"), c.includes("总结")], [true, true]);
  await h.api.steerFrozenTicket(tgt(TP, 101, { ticketId: "chat:101" }), "下一页");
  mo(h.enq[1], { ...base, content: "下一页" });
  const t = tgt(F, 101, { fileLabel: "旧.docx" });
  const arch = harness({ topics: [top("a", 101, { archived: true }), tB] });
  await expect(arch.api.sendToFrozenTopic(t, "继续")).rejects.toThrow("归档");
  expect(arch.enq).toHaveLength(0);
  const rej = harness({ ack: async () => { throw new Error("root_conversation_rotated"); } });
  await expect(rej.api.sendToFrozenTopic(t, "继续")).rejects.toThrow("root_conversation_rotated");
  eq(rej.disc, ["r1"]);
});
