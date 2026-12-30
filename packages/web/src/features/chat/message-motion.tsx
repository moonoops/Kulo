import { createElement, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { threadSendKey, type ChatDisplayItem, type LiveStreamState } from "@kulo/protocol";
import { translate as tr } from "../../kulo-i18n";
import { KuloMarkdown } from "../../kulo-markdown";
import type { PreviewableImage } from "./asset-preview";
import { BubbleTime } from "./bubble-meta";
import { sameResponseAuthor, splitBubbleMarkdownSegments } from "./chat-bubble-layout";
import { revealReply, type ReplyReveal } from "./reply-motion";
import type { ChatViewItem } from "./reliable-outbox";
import "./chat-bubbles.css";
import "./chat-ui.css";

export type EventBind = [EventTarget, string, EventListener, (boolean | AddEventListenerOptions)?];
export function listenAll(binds: readonly EventBind[]): () => void {
  for (const [t, ev, fn, opts] of binds) t.addEventListener(ev, fn, opts);
  return () => {
    for (const [t, ev, fn, opts] of binds) t.removeEventListener(ev, fn, opts);
  };
}

export function useClipboardCopy(onFail: (msg: string) => void, ms = 1800) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), ms);
    return () => clearTimeout(timer);
  }, [copied, ms]);
  const copy = (text: string) => {
    const fail = () => {
      setCopied(false);
      onFail(tr("复制失败，请选择文字复制", "Copy failed. Select the text to copy it."));
    };
    try {
      if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") return fail();
      void navigator.clipboard.writeText(text).then(() => setCopied(true), fail);
    } catch { fail(); }
  };
  return { copied, copy };
}

const listeners = new Set<() => void>();
let mql: MediaQueryList | null = null;
let obs: MutationObserver | null = null;
let snap = false;
export function getReducedContentMotion(): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  const matches = mql ? mql.matches : typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return document.documentElement.dataset.reduceMotion === "true" || matches;
}
function notify() {
  const next = getReducedContentMotion();
  if (next === snap) return;
  snap = next;
  listeners.forEach((fn) => fn());
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof document !== "undefined" && typeof window !== "undefined") {
    mql = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    snap = getReducedContentMotion();
    mql?.addEventListener("change", notify);
    if (typeof MutationObserver !== "undefined") (obs = new MutationObserver(notify)).observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-motion"] });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    mql?.removeEventListener("change", notify);
    obs?.disconnect();
    mql = obs = null;
  };
}
export const useReducedContentMotion = (): boolean => useSyncExternalStore(subscribe, () => (listeners.size ? snap : getReducedContentMotion()), () => false);
const EASE = "cubic-bezier(.25,.46,.45,.94)";

export function useContentMotion(ref: RefObject<HTMLElement | null>, { present, animateEntry = false, animateExit = true, onExited }: {
  present: boolean; animateEntry?: boolean; animateExit?: boolean; onExited?: () => void;
}): void {
  const reduced = useReducedContentMotion();
  const rt = useRef({ first: true, exited: onExited, anims: [] as Animation[], prev: null as { h: number; op: string } | null, desired: present });
  Object.assign(rt.current, { exited: onExited, desired: present });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const r = rt.current;
    const initial = r.first;
    r.first = false;
    if (!present) node.querySelectorAll("audio, video").forEach((m) => (m as HTMLMediaElement).pause());
    const wasAnim = r.anims.length > 0;
    const prev = r.prev;
    r.prev = null;
    const noMotion = reduced || getReducedContentMotion() || typeof node.animate !== "function";
    const enter = present && !noMotion && ((initial && animateEntry) || wasAnim);
    const exit = !present && !noMotion && animateExit;
    const prevH = exit || (enter && wasAnim) ? (prev?.h ?? node.getBoundingClientRect().height) : 0;
    const prevOp = exit || (enter && wasAnim) ? (prev?.op ?? getComputedStyle(node).opacity) : "1";
    r.anims.forEach((a) => a.cancel());
    r.anims = [];
    if (noMotion || (!present && !animateExit)) {
      if (!present) r.exited?.();
      return;
    }
    if (enter) {
      r.anims = [node.animate([{ opacity: wasAnim ? prevOp : 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" })];
      if (wasAnim) r.anims.push(node.animate([{ height: `${prevH}px` }, { height: `${node.scrollHeight}px` }], { duration: 200, easing: EASE }));
      void Promise.all(r.anims.map((a) => a.finished)).then(() => void (r.desired && (r.anims = [])), () => {});
    } else if (exit) {
      r.anims = [
        node.animate([{ opacity: prevOp }, { opacity: 0 }], { duration: 100, easing: "ease-out", fill: "forwards" }),
        node.animate([{ height: `${prevH}px`, marginBlock: getComputedStyle(node).marginBlock }, { height: "0px", marginBlock: "0px" }], { duration: 200, easing: EASE, fill: "forwards" }),
      ];
      void Promise.all(r.anims.map((a) => a.finished)).then(() => void (!r.desired && r.exited?.()), () => {});
    }
    return () => {
      if (r.anims.length) r.prev = { h: node.getBoundingClientRect().height, op: getComputedStyle(node).opacity };
      r.anims.forEach((a) => a.cancel());
    };
  }, [present, animateEntry, animateExit, reduced, ref]);
}

export function ContentPresence({ present = true, animateEntry = false, animateExit = true, onExited, children, mergedReplyIds }: {
  present?: boolean; animateEntry?: boolean; animateExit?: boolean; onExited?: () => void; children: ReactNode;
  mergedReplyIds?: readonly number[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  useContentMotion(ref, { present, animateEntry, animateExit, onExited });
  return createElement("div", { ref, className: "kulo-chat-content-presence", "data-merged-reply-ids": present ? mergedReplyIds?.join(" ") : undefined,
    "data-exiting": !present || undefined, "aria-hidden": !present || undefined, inert: !present || undefined }, children);
}

export function useContentResize(ref: RefObject<HTMLElement | null>, changeKey: string | boolean): () => void {
  const prevRef = useRef<number | undefined>(undefined);
  const animRef = useRef<Animation | null>(null);
  const reduced = useReducedContentMotion();
  useLayoutEffect(() => {
    const node = ref.current;
    const from = prevRef.current;
    animRef.current?.cancel();
    animRef.current = null;
    prevRef.current = undefined;
    if (!node || from === undefined || reduced || getReducedContentMotion() || typeof node.animate !== "function") return;
    const to = node.getBoundingClientRect().height;
    if (from === to) return;
    animRef.current = node.animate([{ height: `${from}px`, maxHeight: `${from}px` }, { height: `${to}px`, maxHeight: `${to}px` }], { duration: 200, easing: EASE });
    return () => animRef.current?.cancel();
  }, [changeKey, reduced, ref]);
  return () => void (prevRef.current = ref.current?.getBoundingClientRect().height);
}

export const messageMotionKey = (item: Pick<ChatDisplayItem, "id" | "requestId" | "submissionId" | "role" | "responseId">): string =>
  item.role === "user" ? threadSendKey({ ...item, entryId: item.id }) ?? `entry:${item.id}` : `message:${item.id}`;

export function responseMotionScopes(items: readonly ChatDisplayItem[], pending: readonly ChatDisplayItem[], live: Pick<LiveStreamState, "responseId" | "author" | "speech" | "workspaceTurnId">) {
  const messages = new Map<number, string>();
  let boundary = "start";
  let previous: ChatDisplayItem | undefined;
  const keyOf = ({ responseId, author, speech, workspaceTurnId }: typeof live, fb: string) => {
    if (responseId === undefined) return fb;
    const key = `${boundary}:response:${responseId}${author?.id ? ":" + author.id : ""}${workspaceTurnId ? ":turn:" + workspaceTurnId : ""}`;
    return speech ? `${key}:speech:${speech.kind}:${speech.groupId}:${speech.index}` : key;
  };
  for (const item of items) {
    if (item.role === "assistant") {
      if (previous && (!sameResponseAuthor(previous.author, item.author)
        || previous.workspaceSourceMessageId !== item.workspaceSourceMessageId)) boundary = messageMotionKey(previous);
      messages.set(item.id, keyOf(item, messageMotionKey(item)));
      previous = item;
    } else if (item.role !== "dispatch") {
      boundary = messageMotionKey(item);
      previous = undefined;
    }
  }
  if (previous && !sameResponseAuthor(previous.author, live.author)) boundary = messageMotionKey(previous);
  if (pending.length && (live.responseId === undefined || items.at(-1)?.responseId !== live.responseId)) boundary = messageMotionKey(pending[0]!);
  return { messages, live: keyOf(live, `${boundary}:live`) };
}

export function useLiveResponseEntryMotion(conversationKey: string, live: Pick<LiveStreamState, "busy" | "responseId">, ready: boolean): boolean {
  const prev = useRef({ key: conversationKey, initialized: ready, busy: live.busy, responseId: live.responseId, fresh: false });
  const c = prev.current;
  const fresh = c.key === conversationKey && c.initialized && live.busy && (c.fresh || !c.busy || (c.responseId !== undefined && c.responseId !== live.responseId));
  prev.current = { key: conversationKey, initialized: c.key === conversationKey ? (c.initialized || ready) : ready, busy: live.busy, responseId: live.responseId, fresh };
  return fresh;
}

export function useMessageEntryMotion(conversationKey: string, messages: readonly ChatViewItem[], newMessageIds: ReadonlySet<number>, ready: boolean) {
  const tracked = useRef({ key: conversationKey, initialized: ready, seen: new Set(messages.map(messageMotionKey)), fresh: new Set<string>() });
  const t = tracked.current;
  if (t.key !== conversationKey || !t.initialized) {
    tracked.current = { key: conversationKey, initialized: ready, seen: new Set(messages.map(messageMotionKey)), fresh: new Set() };
  } else {
    const current = new Set<string>();
    for (const item of messages) {
      const k = messageMotionKey(item);
      current.add(k);
      if (!t.seen.has(k) && item.clientSubmission) t.fresh.add(k);
      t.seen.add(k);
    }
    for (const k of t.fresh) if (!current.has(k)) t.fresh.delete(k);
  }
  return (item: ChatViewItem): boolean => tracked.current.fresh.has(messageMotionKey(item)) || newMessageIds.has(item.id);
}

export function MessageMotion({ animateEntry = false, scopeKey, reveal, className = "", as = "div", children }: {
  animateEntry?: boolean; scopeKey?: string | number; reveal?: ReplyReveal; className?: string; as?: "div" | "article"; children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || typeof node.animate !== "function") return;
    const reduced = getReducedContentMotion();
    if (reveal) return revealReply(node, reveal, reduced);
    if (!animateEntry) return;
    const frames = reduced ? [{ opacity: .25 }, { opacity: 1 }]
      : [{ opacity: .15, transform: "translateY(5px)" }, { opacity: 1, transform: "translateY(0)" }];
    const anim = node.animate(frames, { duration: reduced ? 140 : 200, easing: "ease-out" });
    return () => anim.cancel();
    // Entry belongs to this message/phase, never to a changed token or unread flag.
  }, [scopeKey]);
  return createElement(as, { ref, className: `kulo-message-motion${className ? ` ${className}` : ""}` }, children);
}

const STREAM_CONTAINERS = new Set(["UL", "OL", "BLOCKQUOTE"]);
const MAX_BLOCK_FADES = 4;

export function StreamingMessage({ text, onPreviewImage, bubbleMode = false, bubbleSender }: { bubbleSender?: ReactNode; text: string; onPreviewImage?: (image: PreviewableImage) => void; bubbleMode?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<{ text: string; block: Element; item: Element | null } | null>(null);
  const running = useRef(new Set<Animation>());
  const reduced = useReducedContentMotion();

  useLayoutEffect(() => {
    const root = ref.current;
    const md = bubbleMode ? root?.lastElementChild?.querySelector(".kulo-chat-markdown") : root?.lastElementChild;
    const block = md?.lastElementChild;
    const prev = previous.current;
    if (!block || reduced || getReducedContentMotion()) {
      previous.current = null;
      return;
    }
    const item = STREAM_CONTAINERS.has(block.tagName) ? block.lastElementChild : null;
    previous.current = { text, block, item };
    // The outer message owns the first paint. A snapshot may also replace
    // Markdown in place, which should never replay a previous paragraph.
    if (!prev || (block === prev.block && item === prev.item) || !text.startsWith(prev.text)) return;
    const sameBlock = block === prev.block;
    const before = sameBlock ? prev.item : prev.block;
    let node = sameBlock ? item : block;
    if (!node || !before || !root?.contains(before)) return;
    const active = running.current;
    // Animate a new list as a unit, or just the appended items of an existing
    // list. Bound both the walk and the animation count on a large catch-up.
    for (let i = 0; node && node !== before && i < MAX_BLOCK_FADES; i++, node = node.previousElementSibling) {
      if (typeof node.animate !== "function") break;
      if (active.size >= MAX_BLOCK_FADES) {
        const oldest = active.values().next().value!;
        oldest.cancel();
        active.delete(oldest);
      }
      const anim = node.animate([{ opacity: .24 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
      active.add(anim);
      void anim.finished.then(() => active.delete(anim), () => active.delete(anim));
    }
  }, [text, reduced, bubbleMode]);

  useLayoutEffect(() => {
    const active = running.current;
    return () => {
      active.forEach(a => a.cancel());
      active.clear();
    };
  }, [reduced]);
  if (bubbleMode) {
    const segments = splitBubbleMarkdownSegments(text);
    return (
      <div ref={ref} className="kulo-streaming-message kulo-chat-bubble-stack">
        {segments.map((seg, idx) => (
          <div key={idx} className={seg.kind === "prose" ? "kulo-assistant-bubble" : "kulo-chat-breakout"}>
            {idx === 0 && bubbleSender}
            <KuloMarkdown text={seg.text} streaming animateStream={!reduced} onPreviewImage={onPreviewImage} />
            {idx === segments.length - 1 && seg.kind === "prose" && <BubbleTime />}
          </div>
        ))}
      </div>
    );
  }
  return <div ref={ref} className="kulo-streaming-message"><KuloMarkdown text={text} streaming animateStream={!reduced} onPreviewImage={onPreviewImage} /></div>;
}
