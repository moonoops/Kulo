import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { Button, Spinner } from "@heroui/react";
import { errMsg } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";

export const EARLIER_LOAD_TOP_THRESHOLD = 320;
export const MAX_EMPTY_HISTORY_AUTO_PAGES = 3;
export const MAX_BURST_HISTORY_AUTO_PAGES = 4;

const useIsoLayout = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface ScrollAnchorSnapshot {
  streamKey: string;
  prevScrollTop: number;
  prevScrollHeight: number;
  anchorMessageId?: number;
  anchorViewportTop?: number;
  followBottom: boolean;
}

export type AutoLoadReason = "fill" | "scroll" | null;

export interface AutoLoadDecisionInput {
  enabled: boolean;
  canLoadHistory: boolean;
  loading: boolean;
  suppressed: boolean;
  blockedByCursor: boolean;
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number };
  nearBottom: boolean;
  scrolledUp?: boolean;
  topThreshold?: number;
}

export function shouldAutoLoadEarlier(input: AutoLoadDecisionInput): AutoLoadReason {
  const {
    enabled, canLoadHistory, loading, suppressed, blockedByCursor,
    metrics, nearBottom, scrolledUp = false, topThreshold = EARLIER_LOAD_TOP_THRESHOLD,
  } = input;
  if (!enabled || !canLoadHistory || loading || suppressed || blockedByCursor) return null;
  const { scrollTop, scrollHeight, clientHeight } = metrics;
  if (clientHeight <= 0 || scrollHeight <= 0) return null;
  if (scrollHeight <= clientHeight + 2) return "fill";
  if (scrollTop <= topThreshold && (!nearBottom || scrolledUp)) return "scroll";
  return null;
}

export function captureScrollAnchor(node: HTMLElement, streamKey: string, followBottom: boolean): ScrollAnchorSnapshot {
  const containerRect = node.getBoundingClientRect();
  let anchorMessageId: number | undefined;
  let anchorViewportTop: number | undefined;
  for (const row of node.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.bottom > containerRect.top + 1) {
      const id = Number(row.dataset.messageId);
      if (Number.isFinite(id)) {
        anchorMessageId = id;
        anchorViewportTop = rect.top - containerRect.top;
        break;
      }
    }
  }
  return {
    streamKey,
    prevScrollTop: node.scrollTop,
    prevScrollHeight: node.scrollHeight,
    anchorMessageId,
    anchorViewportTop,
    followBottom,
  };
}

export function restoreScrollAnchor(node: HTMLElement, snap: ScrollAnchorSnapshot): boolean {
  if (snap.anchorMessageId !== undefined && snap.anchorViewportTop !== undefined) {
    const anchor = node.querySelector<HTMLElement>(`[data-message-id="${snap.anchorMessageId}"]`);
    if (anchor) {
      const anchorRect = anchor.getBoundingClientRect();
      const containerRect = node.getBoundingClientRect();
      if (anchorRect.height > 0) {
        const delta = (anchorRect.top - containerRect.top) - snap.anchorViewportTop;
        if (Math.abs(delta) > 0.5) node.scrollTop = Math.max(0, node.scrollTop + delta);
        return true;
      }
    }
  }
  const deltaH = node.scrollHeight - snap.prevScrollHeight;
  if (deltaH !== 0) {
    node.scrollTop = Math.max(0, snap.prevScrollTop + deltaH);
    return true;
  }
  return false;
}

interface CompletedLoad {
  gen: number;
  reason: "manual" | "scroll" | "fill";
  beforeCursor: string | undefined;
  beforeVisible: number;
  beforeFirstId: number | undefined;
}

export interface UseEarlierMessagesOptions {
  scrollRef: RefObject<HTMLDivElement | null>;
  streamKey: string;
  enabled: boolean;
  connected: boolean;
  canLoadHistory: boolean;
  loading: boolean;
  cursorKey: string | undefined;
  visibleCount: number;
  firstMessageId: number | undefined;
  suppressed: boolean;
  isSuppressed?: () => boolean;
  nearBottomRef: MutableRefObject<boolean>;
  fetchPage: (opts: { beforeCommit: () => void }) => Promise<void>;
  onManualError?: (err: unknown) => void;
}

export function useEarlierMessages(opts: UseEarlierMessagesOptions) {
  const {
    scrollRef, streamKey, enabled, connected, canLoadHistory, loading,
    cursorKey, visibleCount, firstMessageId, suppressed, nearBottomRef,
  } = opts;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoPaused, setAutoPaused] = useState(false);

  const genRef = useRef(0);
  const inFlightRef = useRef<CompletedLoad | null>(null);
  const completedRef = useRef<CompletedLoad | null>(null);
  const pendingAnchorRef = useRef<ScrollAnchorSnapshot | null>(null);
  const anchorArmedRef = useRef(false);
  const lastScrollTopRef = useRef<number | null>(null);
  const errorCursorRef = useRef<string | undefined>(undefined);
  const pausedCursorRef = useRef<string | undefined>(undefined);
  const pausedByBurstRef = useRef(false);
  const emptyStreakRef = useRef(0);
  const burstCountRef = useRef(0);

  const latestRef = useRef(opts);
  latestRef.current = opts;

  const isLoading = loading || busy;

  const cancelPendingAnchor = useCallback(() => {
    genRef.current++;
    inFlightRef.current = null;
    completedRef.current = null;
    pendingAnchorRef.current = null;
    anchorArmedRef.current = false;
  }, []);

  useEffect(() => {
    cancelPendingAnchor();
    lastScrollTopRef.current = null;
    errorCursorRef.current = undefined;
    pausedCursorRef.current = undefined;
    pausedByBurstRef.current = false;
    emptyStreakRef.current = 0;
    burstCountRef.current = 0;
    setBusy(false);
    setError(null);
    setAutoPaused(false);
  }, [streamKey, cancelPendingAnchor]);

  useEffect(() => {
    if (!connected) return;
    if (errorCursorRef.current !== undefined) {
      errorCursorRef.current = undefined;
      setError(null);
    }
  }, [connected]);

  useEffect(() => {
    if (!canLoadHistory) {
      errorCursorRef.current = undefined;
      pausedCursorRef.current = undefined;
      pausedByBurstRef.current = false;
      emptyStreakRef.current = 0;
      burstCountRef.current = 0;
      setError(null);
      setAutoPaused(false);
    }
  }, [canLoadHistory]);

  const loadEarlier = useCallback((reason: "manual" | "scroll" | "fill" = "manual") => {
    const cur = latestRef.current;
    if (!cur.canLoadHistory || cur.loading || inFlightRef.current) return;
    if (reason === "manual") {
      errorCursorRef.current = undefined;
      pausedCursorRef.current = undefined;
      pausedByBurstRef.current = false;
      emptyStreakRef.current = 0;
      burstCountRef.current = 0;
      setError(null);
      setAutoPaused(false);
    }
    const gen = genRef.current;
    const followBottom = reason === "fill" && cur.nearBottomRef.current;
    if (!followBottom) cur.nearBottomRef.current = false;

    const captureNow = (arm: boolean) => {
      if (gen !== genRef.current) return;
      const node = cur.scrollRef.current;
      if (!node) return;
      pendingAnchorRef.current = captureScrollAnchor(node, cur.streamKey, followBottom && cur.nearBottomRef.current);
      if (arm) anchorArmedRef.current = true;
    };
    captureNow(false);

    const meta: CompletedLoad = {
      gen, reason, beforeCursor: cur.cursorKey, beforeVisible: cur.visibleCount, beforeFirstId: cur.firstMessageId,
    };
    inFlightRef.current = meta;
    setBusy(true);

    void cur.fetchPage({ beforeCommit: () => captureNow(true) })
      .then(() => {
        if (gen !== genRef.current) return;
        errorCursorRef.current = undefined;
        setError(null);
        anchorArmedRef.current = true;
        completedRef.current = meta;
      })
      .catch((e: unknown) => {
        if (gen !== genRef.current) return;
        pendingAnchorRef.current = null;
        anchorArmedRef.current = false;
        errorCursorRef.current = meta.beforeCursor;
        setError(errMsg(e, "加载更早的消息失败", "Could not load earlier messages"));
        if (reason === "manual") latestRef.current.onManualError?.(e);
      })
      .finally(() => {
        if (inFlightRef.current === meta) inFlightRef.current = null;
        if (gen === genRef.current) setBusy(false);
      });
  }, []);

  const maybeAutoLoad = useCallback((scrolledUp = false) => {
    const cur = latestRef.current;
    const node = cur.scrollRef.current;
    if (!node) return;
    const blocked = (errorCursorRef.current !== undefined && errorCursorRef.current === cur.cursorKey) ||
      (pausedCursorRef.current !== undefined && pausedCursorRef.current === cur.cursorKey);
    const reason = shouldAutoLoadEarlier({
      enabled: cur.enabled,
      canLoadHistory: cur.canLoadHistory,
      loading: cur.loading || Boolean(inFlightRef.current),
      suppressed: cur.suppressed || Boolean(cur.isSuppressed?.()),
      blockedByCursor: blocked,
      metrics: { scrollTop: node.scrollTop, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight },
      nearBottom: cur.nearBottomRef.current,
      scrolledUp,
    });
    if (reason) loadEarlier(reason);
  }, [loadEarlier]);

  const onScrollCheck = useCallback((forceScrolledUp = false) => {
    const node = latestRef.current.scrollRef.current;
    if (!node) return;
    const prevTop = lastScrollTopRef.current;
    const curTop = node.scrollTop;
    lastScrollTopRef.current = curTop;
    const scrolledUp = forceScrolledUp || (prevTop !== null && curTop < prevTop);
    if (curTop > EARLIER_LOAD_TOP_THRESHOLD) {
      burstCountRef.current = 0;
      if (pausedByBurstRef.current) {
        pausedByBurstRef.current = false;
        pausedCursorRef.current = undefined;
        setAutoPaused(false);
      }
    }
    maybeAutoLoad(scrolledUp);
  }, [maybeAutoLoad]);

  useIsoLayout(() => {
    const snap = pendingAnchorRef.current;
    const node = scrollRef.current;
    if (!snap || !anchorArmedRef.current || !node || snap.streamKey !== streamKey) return;
    const refMeta = completedRef.current ?? inFlightRef.current;
    const domChanged = firstMessageId !== refMeta?.beforeFirstId || visibleCount !== refMeta?.beforeVisible || node.scrollHeight !== snap.prevScrollHeight;
    if (!domChanged && isLoading) return;
    pendingAnchorRef.current = null;
    anchorArmedRef.current = false;
    if (domChanged && !(snap.followBottom && nearBottomRef.current)) {
      nearBottomRef.current = false;
      restoreScrollAnchor(node, snap);
    }
    if (node.scrollTop > EARLIER_LOAD_TOP_THRESHOLD) burstCountRef.current = 0;
    lastScrollTopRef.current = node.scrollTop;
  }, [streamKey, firstMessageId, visibleCount, cursorKey, isLoading, scrollRef, nearBottomRef]);

  useEffect(() => {
    if (isLoading) return;
    const done = completedRef.current;
    if (done) {
      completedRef.current = null;
      if (done.gen === genRef.current && canLoadHistory) {
        const cursorChanged = cursorKey !== done.beforeCursor;
        const addedVisible = visibleCount > done.beforeVisible;
        if (addedVisible) {
          emptyStreakRef.current = 0;
          const top = scrollRef.current?.scrollTop ?? 0;
          if (done.reason !== "manual" && top <= EARLIER_LOAD_TOP_THRESHOLD) burstCountRef.current += 1;
        } else if (!cursorChanged) {
          pausedCursorRef.current = cursorKey;
          pausedByBurstRef.current = false;
          setAutoPaused(true);
        } else {
          emptyStreakRef.current += 1;
          if (emptyStreakRef.current >= MAX_EMPTY_HISTORY_AUTO_PAGES) {
            pausedCursorRef.current = cursorKey;
            pausedByBurstRef.current = false;
            setAutoPaused(true);
          } else if (enabled && !suppressed && !latestRef.current.isSuppressed?.()) {
            loadEarlier(done.reason === "fill" ? "fill" : "scroll");
            return;
          }
        }
        if (burstCountRef.current >= MAX_BURST_HISTORY_AUTO_PAGES) {
          pausedCursorRef.current = cursorKey;
          pausedByBurstRef.current = true;
          setAutoPaused(true);
        }
      }
    }
    maybeAutoLoad(false);
  }, [streamKey, enabled, connected, canLoadHistory, isLoading, suppressed, cursorKey, visibleCount, loadEarlier, maybeAutoLoad]);

  return {
    loading: isLoading,
    error,
    autoPaused,
    loadEarlier,
    onScrollCheck,
    cancelPendingAnchor,
  };
}

export function ConversationHistoryTop({ canLoadHistory, loading, error, autoPaused, connected, onLoadEarlier }: {
  canLoadHistory: boolean;
  loading: boolean;
  error: string | null;
  autoPaused: boolean;
  connected: boolean;
  onLoadEarlier: () => void;
}) {
  const { t } = useI18n();
  if (!canLoadHistory) return null;
  if (loading) {
    return (
      <div className="flex items-center justify-center py-2" role="status">
        <Spinner size="sm" aria-label={t("正在加载更早的消息", "Loading earlier messages")} />
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex items-center justify-center gap-2 py-1 text-xs text-muted" role="alert">
        <span>{error}</span>
        <Button variant="ghost" size="sm" isDisabled={!connected} onPress={onLoadEarlier}>
          {t("重试", "Retry")}
        </Button>
      </div>
    );
  }
  if (autoPaused || !connected) {
    return (
      <Button variant="ghost" size="sm" className="self-center" isDisabled={!connected} onPress={onLoadEarlier}>
        {t("更早的消息", "Earlier messages")}
      </Button>
    );
  }
  return null;
}
