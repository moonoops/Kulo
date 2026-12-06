import { createElement, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { ChatDisplayItem, LiveStreamState } from "@kulo/protocol";
import { KuloMarkdown } from "../../kulo-markdown";
import type { PreviewableImage } from "./asset-preview";
import type { ChatViewItem } from "./chat-submissions";
import { getReducedContentMotion, useReducedContentMotion } from "./use-content-motion";
import "./message-motion.css";

export const messageMotionKey = (item: Pick<ChatDisplayItem, "id" | "requestId" | "role" | "responseId">): string =>
  item.role === "user" && item.requestId ? `request:${item.requestId}` : `message:${item.id}`;

export function responseMotionScopes(items: readonly ChatDisplayItem[], pending: readonly ChatDisplayItem[], live: Pick<LiveStreamState, "responseId">) {
  const messages = new Map<number, string>();
  let boundary = "start";
  const keyOf = (rid: number | undefined, fb: string) => (rid === undefined ? fb : `${boundary}:response:${rid}`);
  for (const item of items) {
    if (item.role === "assistant") messages.set(item.id, keyOf(item.responseId, messageMotionKey(item)));
    else if (item.role !== "dispatch") boundary = messageMotionKey(item);
  }
  if (pending.length && (live.responseId === undefined || items.at(-1)?.responseId !== live.responseId)) boundary = messageMotionKey(pending[0]!);
  return { messages, live: keyOf(live.responseId, `${boundary}:live`) };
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

export function MessageMotion({ animateEntry = false, scopeKey, className = "", as = "div", children }: {
  animateEntry?: boolean; scopeKey?: string | number; className?: string; as?: "div" | "article"; children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const reduced = useReducedContentMotion();
  const entered = useRef<{ key: string | number | undefined; done: boolean }>({ key: scopeKey, done: false });
  useLayoutEffect(() => {
    if (entered.current.key !== scopeKey) entered.current = { key: scopeKey, done: false };
    if (entered.current.done) return;
    entered.current.done = true;
    const node = ref.current;
    if (!animateEntry || !node || reduced || getReducedContentMotion() || typeof node.animate !== "function") return;
    const anim = node.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 180, easing: "ease-out" });
    return () => anim.cancel();
  }, [scopeKey, animateEntry, reduced]);
  return createElement(as, { ref, className: `kulo-message-motion${className ? ` ${className}` : ""}` }, children);
}

const STREAM_CONTAINERS = new Set(["UL", "OL", "BLOCKQUOTE"]);

export function StreamingMessage({ text, onPreviewImage }: { text: string; onPreviewImage?: (image: PreviewableImage) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const rt = useRef({ seen: new WeakSet<Element>(), running: new Set<Animation>(), count: 0, last: null as Element | null });
  const reduced = useReducedContentMotion();

  useLayoutEffect(() => {
    const md = !reduced && !getReducedContentMotion() ? ref.current?.firstElementChild : null;
    if (!md) return;
    const r = rt.current;
    const last = md.lastElementChild;
    if (md.childElementCount === r.count && last === r.last && !STREAM_CONTAINERS.has(last?.tagName ?? "")) return;
    r.count = md.childElementCount;
    r.last = last;
    const animate = (node: Element) => {
      if (r.seen.has(node)) return;
      r.seen.add(node);
      if (typeof node.animate !== "function") return;
      const anim = node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
      r.running.add(anim);
      void anim.finished.then(() => r.running.delete(anim), () => r.running.delete(anim));
    };
    for (let i = md.children.length - 1; i >= 0; i--) {
      const child = md.children[i]!;
      const isBox = STREAM_CONTAINERS.has(child.tagName);
      const already = r.seen.has(child);
      if (already && (i < md.children.length - 1 || !isBox)) break;
      if (!already) animate(child);
      if (isBox) child.querySelectorAll("li").forEach(animate);
    }
  }, [text, reduced]);

  useEffect(() => () => rt.current.running.forEach((a) => a.cancel()), []);
  return <div ref={ref} className="kulo-streaming-message"><KuloMarkdown text={text} streaming onPreviewImage={onPreviewImage} /></div>;
}
