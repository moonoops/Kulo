import { createElement, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { ChatDisplayItem, LiveStreamState } from "@kulo/protocol";
import { KuloMarkdown } from "../../kulo-markdown";
import type { PreviewableImage } from "./asset-preview";
import type { ChatViewItem } from "./chat-submissions";
import { getReducedContentMotion, useReducedContentMotion } from "./use-content-motion";
import "./message-motion.css";

export function messageMotionKey(item: Pick<ChatDisplayItem, "id" | "requestId" | "role" | "responseId">): string {
  if (item.role === "user" && item.requestId) return `request:${item.requestId}`;
  return `message:${item.id}`;
}

export function responseMotionScopes(items: readonly ChatDisplayItem[], pending: readonly ChatDisplayItem[], live: Pick<LiveStreamState, "responseId">) {
  const messages = new Map<number, string>();
  let boundary = "start";
  const responseKey = (responseId: number | undefined, fallback: string) => responseId === undefined ? fallback : `${boundary}:response:${responseId}`;
  for (const item of items) {
    if (item.role === "assistant") messages.set(item.id, responseKey(item.responseId, messageMotionKey(item)));
    else if (item.role !== "dispatch") boundary = messageMotionKey(item);
  }
  const last = items.at(-1);
  const lastResponse = last?.responseId;
  if (pending.length && (live.responseId === undefined || lastResponse !== live.responseId)) boundary = messageMotionKey(pending[0]!);
  return { messages, live: responseKey(live.responseId, `${boundary}:live`) };
}

export function useLiveResponseEntryMotion(conversationKey: string, live: Pick<LiveStreamState, "busy" | "responseId">, ready: boolean): boolean {
  const previous = useRef({ key: conversationKey, initialized: ready, busy: live.busy, responseId: live.responseId, fresh: false });
  const current = previous.current;
  if (current.key !== conversationKey) previous.current = { key: conversationKey, initialized: ready, busy: live.busy, responseId: live.responseId, fresh: false };
  else if (!current.initialized) previous.current = { ...current, initialized: ready, busy: live.busy, responseId: live.responseId, fresh: false };
  else if (!live.busy) previous.current = { ...current, busy: false, responseId: live.responseId, fresh: false };
  else previous.current = { ...current, busy: true, responseId: live.responseId, fresh: current.fresh || !current.busy || current.responseId !== undefined && current.responseId !== live.responseId };
  return previous.current.fresh;
}

export function useMessageEntryMotion(conversationKey: string, messages: readonly ChatViewItem[], newMessageIds: ReadonlySet<number>, ready: boolean) {
  const tracked = useRef<{ key: string; initialized: boolean; seen: Set<string>; fresh: Set<string> }>({ key: conversationKey, initialized: ready, seen: new Set(messages.map(messageMotionKey)), fresh: new Set() });
  if (tracked.current.key !== conversationKey) tracked.current = { key: conversationKey, initialized: ready, seen: new Set(messages.map(messageMotionKey)), fresh: new Set() };
  else if (!tracked.current.initialized) {
    tracked.current.seen = new Set(messages.map(messageMotionKey));
    tracked.current.initialized = ready;
  } else {
    const current = new Set<string>();
    for (const item of messages) {
      const key = messageMotionKey(item);
      current.add(key);
      if (!tracked.current.seen.has(key) && item.clientSubmission) tracked.current.fresh.add(key);
      tracked.current.seen.add(key);
    }
    for (const key of tracked.current.fresh) if (!current.has(key)) tracked.current.fresh.delete(key);
  }
  return (item: ChatViewItem): boolean => tracked.current.fresh.has(messageMotionKey(item)) || newMessageIds.has(item.id);
}

function motionReduced(reduced: boolean): boolean {
  return reduced || getReducedContentMotion();
}

export function MessageMotion({ animateEntry = false, scopeKey, className = "", as = "div", children }: {
  animateEntry?: boolean;
  scopeKey?: string | number;
  className?: string;
  as?: "div" | "article";
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const reduced = useReducedContentMotion();
  const entered = useRef<{ key: string | number | undefined; done: boolean }>({ key: scopeKey, done: false });
  useLayoutEffect(() => {
    if (entered.current.key !== scopeKey) entered.current = { key: scopeKey, done: false };
    if (entered.current.done) return;
    entered.current.done = true;
    const node = ref.current;
    if (!animateEntry || !node || motionReduced(reduced) || typeof node.animate !== "function") return;
    const animation = node.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 180, easing: "ease-out" });
    return () => animation.cancel();
  }, [scopeKey, animateEntry, reduced]);
  return createElement(as, { ref, className: `kulo-message-motion${className ? ` ${className}` : ""}` }, children);
}

export function StreamingMessage({ text, onPreviewImage }: { text: string; onPreviewImage?: (image: PreviewableImage) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useRef(new WeakSet<Element>());
  const running = useRef(new Set<Animation>());
  const lastSignature = useRef<{ count: number; last: Element | null }>({ count: 0, last: null });
  const reduced = useReducedContentMotion();
  useLayoutEffect(() => {
    if (motionReduced(reduced)) return;
    const markdown = ref.current?.firstElementChild;
    if (!markdown) return;
    const count = markdown.childElementCount;
    const last = markdown.lastElementChild;
    if (
      count === lastSignature.current.count
      && last === lastSignature.current.last
      && last?.tagName !== "UL"
      && last?.tagName !== "OL"
      && last?.tagName !== "BLOCKQUOTE"
    ) {
      return;
    }
    lastSignature.current = { count, last };
    const animateNode = (node: Element) => {
      if (seen.current.has(node)) return;
      seen.current.add(node);
      if (typeof node.animate === "function") {
        const animation = node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
        running.current.add(animation);
        void animation.finished.then(() => running.current.delete(animation), () => running.current.delete(animation));
      }
    };
    // Keep existing paragraphs and text nodes mounted as tokens arrive. Only new
    // Markdown blocks enter; updates never fade previously readable text again.
    const children = markdown.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      const isContainer = child.tagName === "UL" || child.tagName === "OL" || child.tagName === "BLOCKQUOTE";
      const alreadySeen = seen.current.has(child);
      if (alreadySeen && (i < children.length - 1 || !isContainer)) break;
      if (!alreadySeen) animateNode(child);
      if (isContainer) {
        for (const li of child.querySelectorAll("li")) animateNode(li);
      }
    }
  }, [text, reduced]);
  useEffect(() => () => { for (const animation of running.current) animation.cancel(); running.current.clear(); }, []);
  return <div ref={ref} className="kulo-streaming-message"><KuloMarkdown text={text} streaming onPreviewImage={onPreviewImage} /></div>;
}
