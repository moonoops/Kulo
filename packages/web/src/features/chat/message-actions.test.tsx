import type { ReactNode } from "react";
import { renderToStaticMarkup as ssr } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatAttachment, ChatDisplayItem as It } from "@kulo/protocol";
import { CodeBlock as CB } from "./code-block";
import { ConnectedMessageContent as CMC } from "./connected-message-content";
import { extractValidMessageSelection as pickSel, MessageActions as MA, messageQuote as mq } from "./message-actions";
import { messageReply as mr } from "./message-actions";

const [U, A, ACT] = ["user", "assistant", "kulo-message-action"] as const;
const al = (s: string) => `aria-label="${s}"`;
const COPY = al("复制消息");
const asset: ChatAttachment = { id: "p", name: "图.png", mimeType: "image/png", size: 64, kind: "image", url: "/api/uploads/p" };
const voice = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("../voice/voice-context", async (orig) => ({ ...(await orig<typeof import("../voice/voice-context")>()), useVoiceWorkspace: () => voice.current }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  voice.current = null;
});
type N = Record<string, unknown>;
type R = ReturnType<typeof rc>;
const [noop, eq] = [() => {}, (a: unknown, b: unknown) => expect(a).toEqual(b)];
const rc = (l: number, t: number, w: number, h: number) => ({ left: l, top: t, right: l + w, bottom: t + h, width: w, height: h });
const Z = rc(0, 0, 0, 0);
const mi = (id: number, role: It["role"], text: string, x: Partial<It> = {}): It => ({ id, role, text, ...x });
const ma = (item: It, onReply?: () => void, ch: ReactNode = <p>{item.text}</p>) => ssr(<MA item={item} onReply={onReply}>{ch}</MA>);
const cmc = (item: It) => ssr(<CMC item={item} />);
const has = (h: string, ys: string[], ns: string[] = []) => [ys.forEach((s) => expect(h).toContain(s)), ns.forEach((s) => expect(h).not.toContain(s))];
const pos = (text: string, left: number, top: number, placement: "above" | "below") => ({ text, left, top, placement });
const ov = (v = "visible") => ({ overflow: v, overflowX: v, overflowY: v });
function node(cls: string[], parent: N | null = null, clip = Z, flow = "visible"): N {
  const self: N = {
    nodeType: 1, isConnected: true, parentElement: parent, __cls: new Set(cls), __ov: flow, getBoundingClientRect: () => clip,
    contains(t: unknown) {
      for (let c = t as N | null; c; c = (c.parentElement as N | null) ?? null) if (c === self) return true;
      return false;
    }, closest(s: string) {
      const ps = s.split(",").map((x) => x.trim().slice(1));
      for (let c: N | null = self; c; c = c.parentElement as N | null) if (ps.some((p) => (c!.__cls as Set<string>).has(p))) return c;
      return null;
    },
  };
  return self;
}
function stubSel(text: string, a: unknown, rs: R[], b = rs[0] ?? Z) {
  const r = { commonAncestorContainer: a, startContainer: a, endContainer: a,
    cloneContents: () => ({ querySelector: () => null }), getClientRects: () => rs, getBoundingClientRect: () => b,
  };
  vi.stubGlobal("Node", { ELEMENT_NODE: 1 });
  vi.stubGlobal("window", {
    innerWidth: 1280, innerHeight: 800, getComputedStyle: (el: { __ov?: string }) => ov(el.__ov),
    getSelection: () => ({ isCollapsed: false, rangeCount: 1, anchorNode: a, focusNode: a, getRangeAt: () => r, toString: () => text }),
  });
}
function ef(html: string, count: number) {
  const bs = (html.match(/<button\b[^>]*>/g) ?? []).filter((b) => /aria-label="(?:复制消息|回复消息|朗读消息|取消朗读|停止朗读)"/.test(b));
  expect(bs).toHaveLength(count);
  for (const b of bs) expect(b.match(/\bclass="([^"]*)"/)?.[1]?.split(/\s+/)).toContain(ACT);
}

it("footer actions and read-aloud phases", () => {
  for (const role of [U, A, "dispatch"] as const) {
    const h = ma(mi(10, role, "页脚", { createdAt: 1_794_873_600_000 }), noop);
    ef(h, 2);
    has(h, [], ['aria-haspopup="menu"']);
    expect(h).toMatch(/<svg\b[^>]*width="12"[^>]*height="12"/);
  }
  for (const phase of ["idle", "loading", "playing", "error"] as const) {
    voice.current = { connected: true, snapshot: { tts: { enabled: true } }, call: { active: false }, speech: phase === "idle" ? null : { key: "assistant:11:朗读", phase } };
    const h = ma(mi(11, A, "朗读"), noop);
    ef(h, 3);
    expect(h).toContain(`${ACT}-icon`);
  }
});

it("quotes, timestamps, code-block excerpt", () => {
  const ip = (partId: string) => ({ partId, type: "image" as const, assetId: "p", asset });
  const md = (text: string) => ({ partId: "t", type: "markdown" as const, text });
  const rich = mi(4, A, "old", { parts: [md("参考"), ip("i1"), { partId: "c", type: "code", code: "const n = 42;", language: "ts" }, ip("i2")] });
  eq(mq(rich), { text: "参考\n\n图.png\n\n```ts\nconst n = 42;\n```\n\n图.png", attachments: [asset] });
  const user = mi(1, U, "图", { attachments: [asset] });
  const uHtml = ma(user, noop);
  eq(mq(user).text, "图.png\n\n图");
  has(uHtml, [COPY, al("回复消息")]);
  for (const b of uHtml.match(/<button\b[\s\S]*?<\/button>/g) ?? []) expect(b.match(/<button\b/g)).toHaveLength(1);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 17, 12));
  const ts = (d: number) => new Date(2026, 10, d, 9, 5).getTime();
  for (const role of [U, A] as const) {
    const h = cmc(mi(5, role, "t", { createdAt: ts(17) }));
    expect(h.match(/<time\b/g)).toHaveLength(1);
    has(h, [">09:05</time>", `data-role="${role}"`, 'title="2026-11-17 09:05:00 UTC', COPY]);
  }
  const card = mi(6, A, "", { createdAt: ts(16), parts: [md("r"), ip("i"), { partId: "u", type: "ui", cardId: "x", fallbackText: "卡片" }] });
  const ch = cmc(card);
  has(ch, [">11-16 09:05</time>", "卡片"]);
  eq([ch.match(/<time\b/g)?.length, ch.match(/<img\b/g)?.length, mq(card).text.includes("09:05")], [1, 1, false]);
  for (const x of [mi(7, A, "a"), mi(8, U, "b", { createdAt: NaN }), mi(9, "system_note", "c", { createdAt: Date.now() })]) expect(cmc(x)).not.toContain("<time");
  const item = mi(15, A, "完整");
  const code = <CB code="const x = 1;" language="ts" />;
  const Q = al("引用此代码块");
  has(ma(item, noop, code), [Q]);
  has(ma(item, undefined, code), [], [Q]);
  const full = mr(item, "完整");
  eq([full, "excerpt" in full!], [{ messageId: 15, role: A, text: "完整" }, false]);
  eq(mr(item, "片段", { excerpt: true }), { messageId: 15, role: A, text: "片段", excerpt: true });
});

it("selection quote bar and chrome ignore", () => {
  const root = node(["kulo-message-with-actions"]);
  const pdf = "kulo-pdf-text-layer";
  const layer = node([pdf], root);
  const inS = node([pdf], node(["kulo-artifact-live-preview"], root, rc(40, 140, 500, 400), "auto"));
  const chk = (t: string, a: unknown, rs: R[], want: unknown, b?: R) => {
    stubSel(t, a, rs, b);
    eq(pickSel(root as unknown as HTMLElement), want);
  };
  chk("DA600", layer, [rc(100, 200, 160, 20), rc(100, 224, 420, 20)], pos("DA600", 180, 192, "above"), rc(100, 200, 420, 44));
  chk("首行", layer, [rc(120, 20, 100, 18)], pos("首行", 170, 46, "below"));
  chk("隐藏", inS, [rc(80, 90, 200, 20)], null);
  chk("可见", inS, [rc(440, 220, 200, 20)], pos("可见", 490, 212, "above"));
  for (const cls of ["artifact-header", "artifact-collapsed", "artifact-feedback", "artifact-error", "document-pager", "xlsx-bar", "chat-playback-row"]) {
    chk("第 1 页", node([`kulo-${cls}`], root), [rc(100, 100, 120, 20)], null);
  }
});
