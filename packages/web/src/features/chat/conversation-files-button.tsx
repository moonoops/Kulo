import { useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import type { ChatDisplayItem } from "@kulo/protocol";
import { useI18n } from "../../kulo-i18n";
import { sameResponseAuthor } from "./chat-bubble-layout";
import { sameSpeechSegment } from "./speech-segments";
import "./chat-ui.css";

export interface ConversationDestination { topicId: string; messageId?: number; assetId?: string }
export interface PaginatedPage<T> { items: T[]; nextCursor?: string }

export function visibleMessageId(
  source: readonly ChatDisplayItem[],
  rendered: readonly (ChatDisplayItem & { mergedMessageIds?: readonly number[] })[],
  messageId: number,
): number | undefined {
  if (rendered.some((item) => item.id === messageId)) return messageId;
  const merged = rendered.find((item) => item.mergedMessageIds?.includes(messageId));
  if (merged) return merged.id;
  const original = source.find((item) => item.id === messageId);
  if (original?.role === "system_note" && original.voiceSummary) {
    const cid = original.voiceSummary.callId;
    const gid = original.voiceSummary.callGroupId;
    const match = rendered.find((item) => item.role === "system_note" && item.voiceSummary && item.voiceSummary.targetAgentId === original.voiceSummary?.targetAgentId && (
      (cid && (item.voiceSummary.callId === cid || item.voiceSummary.callIds?.includes(cid)))
      || (gid && item.voiceSummary.callGroupId === gid)
    ));
    if (match) return match.id;
  }
  if ((original?.role !== "assistant" && original?.role !== "dispatch") || original.responseId === undefined) return undefined;
  return rendered.find((item) => item.role === "assistant" && item.responseId === original.responseId
    && sameSpeechSegment(original.speech, item.speech)
    && (original.role === "dispatch" || sameResponseAuthor(item.author, original.author)))?.id;
}

export const mergeLocatedMessages = (older: readonly ChatDisplayItem[], current: readonly ChatDisplayItem[]): ChatDisplayItem[] =>
  [...new Map([...older, ...current].map((item) => [item.id, item])).values()].sort((a, b) => a.id - b.id);

export function searchExcerptParts(text: string, query: string): Array<{ text: string; match: boolean }> {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [{ text, match: false }];
  const haystack = text.toLocaleLowerCase();
  const parts: Array<{ text: string; match: boolean }> = [];
  let from = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, from)) {
    if (at > from) parts.push({ text: text.slice(from, at), match: false });
    parts.push({ text: text.slice(at, at + needle.length), match: true });
    from = at + needle.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), match: false });
  return parts;
}

export function usePaginatedFetch<T, P extends PaginatedPage<T>>({ enabled, fetchDeps, emptyPage, delayMs = 0, immediateEmpty = false, fallbackError, load }: {
  enabled: boolean; fetchDeps: readonly unknown[]; emptyPage: P; delayMs?: number;
  immediateEmpty?: boolean; fallbackError: string; load: (cursor: string | undefined, signal: AbortSignal) => Promise<P>;
}) {
  const [st, setSt] = useState({ page: emptyPage, loaded: false, loading: false, error: "" });
  const [attempt, setAttempt] = useState(0);
  const reqRef = useRef<AbortController | null>(null);
  const latest = useRef({ load, emptyPage, fallbackError });
  latest.current = { load, emptyPage, fallbackError };

  const fetchPage = (cursor: string | undefined, ctrl: AbortController) => void latest.current.load(cursor, ctrl.signal).then(
    (res) => void (!ctrl.signal.aborted && setSt((c) => ({ loaded: true, loading: false, error: "", page: cursor ? { ...res, items: [...c.page.items, ...res.items] } : res }))),
    (err: unknown) => void (!ctrl.signal.aborted && setSt((c) => ({ ...c, loading: false, error: err instanceof Error ? err.message : latest.current.fallbackError }))),
  );

  useEffect(() => {
    reqRef.current?.abort();
    const ctrl = new AbortController();
    reqRef.current = ctrl;
    if (!enabled || immediateEmpty) {
      setSt({ page: latest.current.emptyPage, loaded: enabled && immediateEmpty, loading: false, error: "" });
      return () => ctrl.abort();
    }
    setSt({ page: latest.current.emptyPage, loaded: false, loading: true, error: "" });
    const run = () => fetchPage(undefined, ctrl);
    const timer = delayMs > 0 ? setTimeout(run, delayMs) : undefined;
    if (!delayMs) run();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      ctrl.abort();
    };
  }, [enabled, immediateEmpty, attempt, ...fetchDeps]);

  const loadMore = () => {
    const ctrl = reqRef.current;
    if (!st.page.nextCursor || st.loading || !ctrl || ctrl.signal.aborted) return;
    setSt((c) => ({ ...c, loading: true, error: "" }));
    fetchPage(st.page.nextCursor, ctrl);
  };
  return { ...st, retry: () => setAttempt((v) => v + 1), loadMore };
}

export function LibraryStatusFooter({ loading, loadingText, empty, emptyText, error, onRetry, hasMore, moreText, onLoadMore }: {
  loading: boolean; loadingText: string; empty: boolean; emptyText: string;
  error: string; onRetry: () => void; hasMore: boolean; moreText: string; onLoadMore: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {loading && <div role="status" className="kulo-conversation-library-status"><Spinner size="sm" />{loadingText}</div>}
      {!loading && !error && empty && <p role="status" className="kulo-conversation-library-status">{emptyText}</p>}
      {error && <div className="kulo-conversation-library-status" role="alert"><span>{error}</span><Button size="sm" variant="secondary" onPress={onRetry}>{t("重试", "Retry")}</Button></div>}
      {hasMore && !error && <Button size="sm" variant="ghost" isDisabled={loading} onPress={onLoadMore}>{moreText}</Button>}
    </>
  );
}
