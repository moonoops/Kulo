import { useEffect, useRef, useState } from "react";
import { Button, Description, Label, ListBox, Spinner } from "@heroui/react";
import type { ChatDisplayItem, ConversationFilesPage } from "@kulo/protocol";
import { AppModal } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { KuloIcon } from "../../kulo-icon";
import { useI18n } from "../../kulo-i18n";
import { formatAssetSize } from "./asset-preview";
import "./chat-ui.css";

export interface ConversationDestination { topicId: string; messageId?: number; assetId?: string }
export interface PaginatedPage<T> { items: T[]; nextCursor?: string }

export function visibleMessageId(
  source: readonly ChatDisplayItem[],
  rendered: readonly (ChatDisplayItem & { mergedMessageIds?: readonly number[] })[],
  messageId: number,
): number | undefined {
  if (rendered.some((item) => item.id === messageId)) return messageId;
  const mergedVoice = rendered.find((item) => item.mergedMessageIds?.includes(messageId));
  if (mergedVoice) return mergedVoice.id;
  const original = source.find((item) => item.id === messageId);
  if (original?.role === "system_note" && original.voiceSummary) {
    const cid = original.voiceSummary.callId;
    const gid = original.voiceSummary.callGroupId;
    const match = rendered.find((item) => item.role === "system_note" && item.voiceSummary && (
      (cid && (item.voiceSummary.callId === cid || item.voiceSummary.callIds?.includes(cid)))
      || (gid && item.voiceSummary.callGroupId === gid)
    ));
    if (match) return match.id;
  }
  if ((original?.role !== "assistant" && original?.role !== "dispatch") || original.responseId === undefined) return undefined;
  return rendered.find((item) => item.role === "assistant" && item.responseId === original.responseId)?.id;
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

const EMPTY_FILES: ConversationFilesPage = { items: [], total: 0 };

export function ConversationFilesButton({ topicId, revision, scopeKey, isLocal, onNavigate }: {
  topicId: string; revision: string; scopeKey?: string; isLocal?: boolean; onNavigate: (destination: ConversationDestination) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [topicId, scopeKey]);
  const state = usePaginatedFetch({
    enabled: open, fetchDeps: [`${scopeKey ?? ""}:${topicId}:${revision}`, topicId, isLocal],
    emptyPage: EMPTY_FILES, immediateEmpty: Boolean(isLocal),
    fallbackError: t("文件加载失败，请重试", "Could not load files. Please retry."),
    load: (cursor, signal) => kuloRest.listTopicFiles(topicId, { ...(cursor ? { cursor } : {}), limit: 40 }, signal),
  });
  const title = t("本次文件", "Conversation files");
  return (
    <>
      <Button size="sm" isIconOnly variant="ghost" className="kulo-window-control" aria-haspopup="dialog" aria-label={title} onPress={() => setOpen(true)}><KuloIcon name="document" size={18} /></Button>
      <AppModal open={open} onClose={() => setOpen(false)} size="lg" title={state.loaded ? `${title} · ${state.page.total}` : title} closeLabel={t("关闭本次文件", "Close conversation files")} bodyClassName="kulo-conversation-library-body">
        {state.page.items.length > 0 && (
          <ListBox aria-label={t("本次文件列表", "Conversation file list")} selectionMode="none" onAction={(selected) => {
            const file = state.page.items.find((item) => item.asset.id === String(selected));
            if (!file) return;
            setOpen(false);
            onNavigate({ topicId, messageId: file.messageId, assetId: file.asset.id });
          }}>
            {state.page.items.map((file) => (
              <ListBox.Item key={file.asset.id} id={file.asset.id} textValue={file.asset.name} aria-label={t(`定位文件：${file.asset.name}`, `Locate file: ${file.asset.name}`)}>
                <KuloIcon name={file.asset.kind === "image" ? "image" : "document"} size={20} />
                <div className="kulo-conversation-library-item">
                  <Label className="kulo-conversation-file-name">{file.asset.name}</Label>
                  <Description>{file.asset.name.split(".").at(-1)?.toUpperCase()} · {formatAssetSize(file.asset.size)} · {file.role === "user" ? t("来自你", "From you") : t("来自 Kulo", "From Kulo")}</Description>
                </div>
                <KuloIcon name="chevron-right" size={16} />
              </ListBox.Item>
            ))}
          </ListBox>
        )}
        <LibraryStatusFooter loading={state.loading} loadingText={t("加载中…", "Loading…")} empty={state.loaded && !state.page.items.length} emptyText={t("本次对话暂无文件", "No files in this conversation")} error={state.error} onRetry={state.retry} hasMore={Boolean(state.page.nextCursor)} moreText={t("更多文件", "More files")} onLoadMore={state.loadMore} />
      </AppModal>
    </>
  );
}
