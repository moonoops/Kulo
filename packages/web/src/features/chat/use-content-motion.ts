import { createElement, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";

const reducedMotionListeners = new Set<() => void>();
let reducedMotionQuery: MediaQueryList | null = null;
let reducedMotionObserver: MutationObserver | null = null;
let reducedMotionSnapshot = false;

function readReducedMotion(): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  const queryMatches = reducedMotionQuery
    ? reducedMotionQuery.matches
    : typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return document.documentElement.dataset.reduceMotion === "true" || queryMatches;
}

function notifyReducedMotion(): void {
  const next = readReducedMotion();
  if (next === reducedMotionSnapshot) return;
  reducedMotionSnapshot = next;
  for (const listener of reducedMotionListeners) listener();
}

function subscribeReducedMotion(listener: () => void): () => void {
  reducedMotionListeners.add(listener);
  if (reducedMotionListeners.size === 1 && typeof document !== "undefined" && typeof window !== "undefined") {
    reducedMotionQuery = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
    reducedMotionSnapshot = readReducedMotion();
    reducedMotionQuery?.addEventListener("change", notifyReducedMotion);
    if (typeof MutationObserver !== "undefined") {
      reducedMotionObserver = new MutationObserver(notifyReducedMotion);
      reducedMotionObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-reduce-motion"],
      });
    }
  }
  return () => {
    reducedMotionListeners.delete(listener);
    if (reducedMotionListeners.size === 0) {
      reducedMotionQuery?.removeEventListener("change", notifyReducedMotion);
      reducedMotionQuery = null;
      reducedMotionObserver?.disconnect();
      reducedMotionObserver = null;
    }
  };
}

function getReducedMotionSnapshot(): boolean {
  return reducedMotionListeners.size > 0 ? reducedMotionSnapshot : readReducedMotion();
}

function getReducedMotionServerSnapshot(): boolean {
  return false;
}

export function getReducedContentMotion(): boolean {
  return readReducedMotion();
}

export function useReducedContentMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );
}

/** The wrapper owns completion, so a child's animation cannot remove its card. */
export function useContentMotion(ref: RefObject<HTMLElement | null>, { present, animateEntry = false, animateExit = true, onExited }: {
  present: boolean;
  animateEntry?: boolean;
  animateExit?: boolean;
  onExited?: () => void;
}): void {
  const reduced = useReducedContentMotion();
  const first = useRef(true);
  const exited = useRef(onExited); exited.current = onExited;
  const animations = useRef<Animation[]>([]);
  const interruptedFrame = useRef<{ height: number; opacity: string } | null>(null);
  const desired = useRef(present); desired.current = present;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const initial = first.current; first.current = false;
    if (!present) for (const media of node.querySelectorAll("audio, video")) (media as HTMLMediaElement).pause();
    const wasAnimating = animations.current.length > 0;
    const interrupted = interruptedFrame.current;
    interruptedFrame.current = null;
    const shouldReduce = reduced || readReducedMotion() || typeof node.animate !== "function";
    const willAnimateEnter = present && !shouldReduce && ((initial && animateEntry) || wasAnimating);
    const willAnimateExit = !present && !shouldReduce && animateExit;
    const needsPriorFrame = willAnimateExit || (willAnimateEnter && wasAnimating);
    const previousHeight = needsPriorFrame ? (interrupted?.height ?? node.getBoundingClientRect().height) : 0;
    const previousOpacity = needsPriorFrame ? (interrupted?.opacity ?? getComputedStyle(node).opacity) : "1";
    for (const animation of animations.current) animation.cancel();
    animations.current = [];
    if (shouldReduce || (!present && !animateExit)) {
      if (!present) exited.current?.();
      return;
    }
    if (willAnimateEnter) {
      const opacity = node.animate([{ opacity: wasAnimating ? previousOpacity : 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
      const next = [opacity];
      if (wasAnimating) next.push(node.animate([{ height: `${previousHeight}px` }, { height: `${node.scrollHeight}px` }], { duration: 200, easing: "cubic-bezier(.25,.46,.45,.94)" }));
      animations.current = next;
      Promise.all(next.map((animation) => animation.finished)).then(() => { if (desired.current) animations.current = []; }, () => {});
    } else if (willAnimateExit) {
      const opacity = node.animate([{ opacity: previousOpacity }, { opacity: 0 }], { duration: 100, easing: "ease-out", fill: "forwards" });
      const height = node.animate([{ height: `${previousHeight}px`, marginBlock: getComputedStyle(node).marginBlock }, { height: "0px", marginBlock: "0px" }], { duration: 200, easing: "cubic-bezier(.25,.46,.45,.94)", fill: "forwards" });
      animations.current = [opacity, height];
      Promise.all([opacity.finished, height.finished]).then(() => { if (!desired.current) exited.current?.(); }, () => {});
    }
    return () => {
      if (animations.current.length) interruptedFrame.current = { height: node.getBoundingClientRect().height, opacity: getComputedStyle(node).opacity };
      for (const animation of animations.current) animation.cancel();
    };
  }, [present, animateEntry, animateExit, reduced, ref]);
}

export function ContentPresence({ present = true, animateEntry = false, animateExit = true, onExited, children }: {
  present?: boolean;
  animateEntry?: boolean;
  animateExit?: boolean;
  onExited?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useContentMotion(ref, { present, animateEntry, animateExit, onExited });
  return createElement("div", { ref, className: "kulo-chat-content-presence", "data-exiting": !present || undefined, "aria-hidden": !present || undefined, inert: !present || undefined }, children);
}

export function useContentResize(ref: RefObject<HTMLElement | null>, changeKey: string | boolean): () => void {
  const previous = useRef<number | undefined>(undefined);
  const running = useRef<Animation | null>(null);
  const reduced = useReducedContentMotion();
  useLayoutEffect(() => {
    const node = ref.current;
    running.current?.cancel(); running.current = null;
    if (!node || previous.current === undefined) return;
    const from = previous.current; previous.current = undefined;
    if (reduced || readReducedMotion() || typeof node.animate !== "function") return;
    const to = node.getBoundingClientRect().height;
    if (from === to) return;
    const animation = node.animate([{ height: `${from}px`, maxHeight: `${from}px` }, { height: `${to}px`, maxHeight: `${to}px` }], { duration: 200, easing: "cubic-bezier(.25,.46,.45,.94)" });
    running.current = animation;
    return () => { animation.cancel(); };
  }, [changeKey, reduced, ref]);
  return () => { previous.current = ref.current?.getBoundingClientRect().height; };
}
