import { useEffect, useLayoutEffect, useRef, type DependencyList, type MutableRefObject, type RefObject } from "react";
import { listenAll } from "./use-content-motion";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
export interface ChatScrollMetrics { scrollTop: number; scrollHeight: number; clientHeight: number }
export interface ChatScrollStateInput { metrics: ChatScrollMetrics; nearThreshold: number; showButtonThreshold?: number; navigating?: boolean; scrollingToLatest?: boolean }
export interface ChatScrollStateResult { distance: number; nearBottom: boolean; showToBottom: boolean; scrollingToLatest: boolean }

export function computeChatScrollState({ metrics, nearThreshold, showButtonThreshold = nearThreshold, navigating = false, scrollingToLatest = false }: ChatScrollStateInput): ChatScrollStateResult {
  const distance = Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
  const isNear = distance < nearThreshold;
  if (scrollingToLatest) return { distance, nearBottom: isNear ? !navigating : true, showToBottom: false, scrollingToLatest: !isNear };
  return { distance, nearBottom: isNear && !navigating, showToBottom: distance > showButtonThreshold, scrollingToLatest: false };
}

export interface UseChatAutoScrollOptions {
  scrollRef: RefObject<HTMLElement | null>; nearBottomRef: MutableRefObject<boolean>; enabled?: boolean;
  skipRef?: MutableRefObject<boolean>; scrollingToLatestRef?: MutableRefObject<boolean>; onDetach?: () => void;
}

export function useChatAutoScroll({ scrollRef, nearBottomRef, enabled = true, skipRef, scrollingToLatestRef, onDetach }: UseChatAutoScrollOptions, deps: DependencyList): void {
  const rt = useRef({ enabled, onDetach });
  rt.current = { enabled, onDetach };

  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    if (skipRef?.current) return void (skipRef.current = false);
    const el = scrollRef.current;
    if (el && nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [enabled, ...deps]);

  useEffect(() => {
    const el = enabled ? scrollRef.current : null;
    if (!el) return;
    let touchY: number | null = null;
    let prevH = el.clientHeight;
    const detach = () => {
      nearBottomRef.current = false;
      if (scrollingToLatestRef) scrollingToLatestRef.current = false;
      rt.current.onDetach?.();
    };
    const clearTouch = () => { touchY = null; };
    const unbind = listenAll([
      [el, "wheel", ((e: WheelEvent) => { if (e.deltaY < 0) detach(); }) as EventListener, { passive: true }],
      [el, "touchstart", ((e: TouchEvent) => {
        touchY = e.touches[0]?.clientY ?? null;
        if (scrollingToLatestRef) scrollingToLatestRef.current = false;
      }) as EventListener, { passive: true }],
      [el, "touchmove", ((e: TouchEvent) => {
        const y = e.touches[0]?.clientY;
        if (touchY !== null && y !== undefined && y - touchY > 4) detach();
      }) as EventListener, { passive: true }],
      [el, "touchend", clearTouch, { passive: true }], [el, "touchcancel", clearTouch, { passive: true }],
    ]);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
      if (el.clientHeight === prevH) return;
      prevH = el.clientHeight;
      if (rt.current.enabled && nearBottomRef.current && !skipRef?.current) el.scrollTop = el.scrollHeight;
    }) : undefined;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      unbind();
    };
  }, [enabled, scrollRef, nearBottomRef, skipRef, scrollingToLatestRef]);
}
