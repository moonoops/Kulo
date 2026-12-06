import { createElement, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { translate as tr } from "../../kulo-i18n";

export type EventBind = [EventTarget, string, EventListener, (boolean | AddEventListenerOptions)?];
export function listenAll(binds: readonly EventBind[]): () => void {
  for (const [t, ev, fn, opts] of binds) t.addEventListener(ev, fn, opts);
  return () => { for (const [t, ev, fn, opts] of binds) t.removeEventListener(ev, fn, opts); };
}

export function useClipboardCopy(onFail: (msg: string) => void, ms = 1800) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), ms);
    return () => clearTimeout(timer);
  }, [copied, ms]);
  const copy = (text: string) => {
    const fail = () => onFail(tr("复制失败，请选择文字复制", "Copy failed. Select the text to copy it."));
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") return fail();
    void navigator.clipboard.writeText(text).then(() => setCopied(true), fail);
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
  rt.current.exited = onExited;
  rt.current.desired = present;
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
      void Promise.all(r.anims.map((a) => a.finished)).then(() => { if (r.desired) r.anims = []; }, () => {});
    } else if (exit) {
      r.anims = [
        node.animate([{ opacity: prevOp }, { opacity: 0 }], { duration: 100, easing: "ease-out", fill: "forwards" }),
        node.animate([{ height: `${prevH}px`, marginBlock: getComputedStyle(node).marginBlock }, { height: "0px", marginBlock: "0px" }], { duration: 200, easing: EASE, fill: "forwards" }),
      ];
      void Promise.all(r.anims.map((a) => a.finished)).then(() => { if (!r.desired) r.exited?.(); }, () => {});
    }
    return () => {
      if (r.anims.length) r.prev = { h: node.getBoundingClientRect().height, op: getComputedStyle(node).opacity };
      r.anims.forEach((a) => a.cancel());
    };
  }, [present, animateEntry, animateExit, reduced, ref]);
}

export function ContentPresence({ present = true, animateEntry = false, animateExit = true, onExited, children }: {
  present?: boolean; animateEntry?: boolean; animateExit?: boolean; onExited?: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useContentMotion(ref, { present, animateEntry, animateExit, onExited });
  return createElement("div", { ref, className: "kulo-chat-content-presence", "data-exiting": !present || undefined, "aria-hidden": !present || undefined, inert: !present || undefined }, children);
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
  return () => { prevRef.current = ref.current?.getBoundingClientRect().height; };
}
