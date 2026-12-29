import { useEffect, useLayoutEffect, useRef, type DependencyList, type MutableRefObject, type RefObject } from "react";
import { listenAll } from "./message-motion";

const useIsoLayout = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function computeChatScrollState(input: {
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number };
  nearThreshold: number;
  showButtonThreshold?: number;
  navigating?: boolean;
  scrollingToLatest?: boolean;
}) {
  const { metrics, nearThreshold, showButtonThreshold = nearThreshold, navigating = false, scrollingToLatest = false } = input;
  const distance = Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
  const isNear = distance < nearThreshold;
  if (scrollingToLatest) return { distance, nearBottom: isNear ? !navigating : true, showToBottom: false, scrollingToLatest: !isNear };
  return { distance, nearBottom: isNear && !navigating, showToBottom: distance > showButtonThreshold, scrollingToLatest: false };
}

export function useChatAutoScroll(
  opts: {
    scrollRef: RefObject<HTMLElement | null>;
    streamKey?: string;
    nearBottomRef: MutableRefObject<boolean>;
    enabled?: boolean;
    skipRef?: MutableRefObject<boolean>;
    scrollingToLatestRef?: MutableRefObject<boolean>;
    onDetach?: () => void;
  },
  deps: DependencyList,
): void {
  const { scrollRef, streamKey, nearBottomRef, enabled = true, skipRef, scrollingToLatestRef, onDetach } = opts;
  const rt = useRef({ enabled, onDetach });
  rt.current = { enabled, onDetach };

  useIsoLayout(() => {
    if (!enabled) return;
    if (skipRef?.current) return void (skipRef.current = false);
    const el = scrollRef.current;
    if (el && nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [enabled, ...deps]);

  useEffect(() => {
    const el = enabled ? scrollRef.current : null;
    if (!el) return;
    let touchY: number | null = null;
    // Delivery labels and other late content can grow without a new message or viewport resize.
    const stream = streamKey === undefined ? null : el.firstElementChild;
    let prevH = el.clientHeight, prevContentH = el.scrollHeight;
    const detach = () => {
      nearBottomRef.current = false;
      if (scrollingToLatestRef) scrollingToLatestRef.current = false;
      rt.current.onDetach?.();
    };
    const clearTouch = () => void (touchY = null);
    const opt = { passive: true };
    const unbind = listenAll([
      [el, "wheel", ((e: WheelEvent) => void (e.deltaY < 0 && detach())) as EventListener, opt],
      [el, "touchstart", ((e: TouchEvent) => {
        touchY = e.touches[0]?.clientY ?? null;
        if (scrollingToLatestRef) scrollingToLatestRef.current = false;
      }) as EventListener, opt],
      [el, "touchmove", ((e: TouchEvent) => {
        const y = e.touches[0]?.clientY;
        if (touchY !== null && y !== undefined && y - touchY > 4) detach();
      }) as EventListener, opt],
      [el, "touchend", clearTouch, opt],
      [el, "touchcancel", clearTouch, opt],
    ]);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
      const height = el.clientHeight, contentHeight = el.scrollHeight;
      if (height === prevH && contentHeight === prevContentH) return;
      prevH = height;
      prevContentH = contentHeight;
      if (rt.current.enabled && nearBottomRef.current && !skipRef?.current) el.scrollTop = contentHeight;
    }) : undefined;
    observer?.observe(el);
    if (stream) observer?.observe(stream);
    return () => {
      observer?.disconnect();
      unbind();
    };
  }, [enabled, scrollRef, streamKey, nearBottomRef, skipRef, scrollingToLatestRef]);
}
