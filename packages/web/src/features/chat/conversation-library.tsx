import { useEffect, useRef, useState } from "react";
import { Button, Description, Label, ListBox, SearchField } from "@heroui/react";
import type { ConversationSearchMatch, ConversationSearchPage, TopicSummary } from "@kulo/protocol";
import { AppModal } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatMessageTime } from "./message-actions";
import { LibraryStatusFooter, searchExcerptParts, usePaginatedFetch, type ConversationDestination } from "./conversation-files-button";
import "./chat-ui.css";

export type { ConversationDestination } from "./conversation-files-button";
const EMPTY_SEARCH: ConversationSearchPage = { items: [] };

export const SearchExcerpt = ({ text, query }: { text: string; query: string }) => (
  <>{searchExcerptParts(text, query).map((part, i) => (part.match ? <mark className="kulo-conversation-search-match" key={i}>{part.text}</mark> : part.text))}</>
);

export function ConversationSearchDialog({ isOpen, onOpenChange, topicId, topics, scopeKey, initialScope = "all", scopeVersion = 0, onNavigate, onUnarchive }: {
  isOpen: boolean; onOpenChange: (open: boolean) => void; topicId: string; scopeKey?: string;
  topics?: readonly TopicSummary[]; onUnarchive?: (id: string) => Promise<unknown> | void;
  initialScope?: "all" | "current"; scopeVersion?: number; onNavigate: (destination: ConversationDestination) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | "current" | "archived">(initialScope);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const needle = query.trim();

  useEffect(() => setQuery(""), [scopeKey]);
  useEffect(() => {
    if (!isOpen) return;
    setScope(initialScope);
    setError("");
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [isOpen, initialScope, scopeVersion]);

  const state = usePaginatedFetch({
    enabled: isOpen && scope !== "archived" && Boolean(needle), fetchDeps: [needle, scope, topicId, scopeKey],
    emptyPage: EMPTY_SEARCH, delayMs: 220, fallbackError: t("搜索失败，请重试", "Search failed. Please retry."),
    load: (cursor, signal) => kuloRest.searchConversations({ query: needle, ...(scope === "current" ? { topicId } : {}), ...(cursor ? { cursor } : {}), limit: 30 }, signal),
  });
  const archived = scope === "archived" ? topics?.filter((topic) => topic.archived && !topic.deletedAt
    && topic.title.normalize("NFKC").toLocaleLowerCase().includes(needle.normalize("NFKC").toLocaleLowerCase())) ?? [] : [];
  const restore = async (id: string) => {
    if (!onUnarchive || busy) return;
    setBusy(id);
    setError("");
    try { await onUnarchive(id); }
    catch (err) { setError(err instanceof Error ? err.message : t("移出归档失败，请重试", "Could not unarchive. Please retry.")); }
    finally { setBusy(undefined); }
  };
  const searchLabel = scope === "archived" ? t("搜索已归档的标题", "Search archived titles") : t("搜索标题或正文", "Search titles or messages");
  const matchKey = (m: ConversationSearchMatch) => `${m.topicId}:${m.kind}:${m.messageId ?? "title"}`;
  const selectMatch = (match: ConversationSearchMatch) => {
    onOpenChange(false);
    onNavigate({ topicId: match.topicId, messageId: match.messageId });
  };

  return (
    <AppModal
      open={isOpen} onClose={() => onOpenChange(false)}
      title={t("搜索对话", "Search conversations")} closeLabel={t("关闭对话搜索", "Close conversation search")}
      size="lg" dialogOverlay="conversation-search" bodyClassName="kulo-conversation-library-body"
    >
      <SearchField variant="secondary" className="kulo-context-field" aria-label={searchLabel} value={query} onChange={setQuery} fullWidth>
        <SearchField.Group>
          <SearchField.SearchIcon />
          <SearchField.Input
            ref={input} autoFocus maxLength={256} placeholder={searchLabel + "…"}
            onCompositionStart={() => void (composingRef.current = true)} onCompositionEnd={() => void (composingRef.current = false)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
              if (scope === "archived") {
                if (e.key === "Enter" && archived.length) {
                  e.preventDefault();
                  onOpenChange(false);
                  onNavigate({ topicId: archived[0]!.id });
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  listRef.current?.querySelector<HTMLElement>("button")?.focus();
                }
              } else if (e.key === "Enter" && !state.loading && state.page.items.length) {
                e.preventDefault();
                selectMatch(state.page.items[0]!);
              } else if (e.key === "ArrowDown") {
                const first = listRef.current?.querySelector<HTMLElement>('[role="option"]');
                if (first) {
                  e.preventDefault();
                  first.focus();
                }
              }
            }}
          />
          <SearchField.ClearButton aria-label={t("清空对话搜索", "Clear conversation search")} />
        </SearchField.Group>
      </SearchField>
      <div className="kulo-conversation-library-scope">
        <Button size="sm" variant={scope === "all" ? "secondary" : "ghost"} aria-pressed={scope === "all"} onPress={() => setScope("all")}>{t("全部对话", "All conversations")}</Button>
        <Button size="sm" variant={scope === "current" ? "secondary" : "ghost"} aria-pressed={scope === "current"} onPress={() => setScope("current")}>{t("当前对话", "This conversation")}</Button>
        {topics && <Button size="sm" variant={scope === "archived" ? "secondary" : "ghost"} aria-pressed={scope === "archived"} onPress={() => setScope("archived")}>{t("已归档", "Archived")}</Button>}
      </div>
      {scope === "archived" && (
        <div ref={listRef} className="flex flex-col gap-1">
          {error && <div role="alert" className="text-danger">{error}</div>}
          {!archived.length && <p role="status" className="kulo-conversation-library-status">
            {needle ? t("未找到匹配的对话", "No matching conversations") : t("暂无已归档的对话", "No archived conversations")}
          </p>}
          {archived.map((topic) => (
            <div className="flex min-w-0 items-center gap-2" key={topic.id}>
              <Button variant="ghost" className="min-w-0 flex-1 justify-start" onPress={() => {
                onOpenChange(false);
                onNavigate({ topicId: topic.id });
              }}>
                <span className="truncate" title={topic.title}><SearchExcerpt text={topic.title || t("新对话", "New conversation")} query={needle} /></span>
              </Button>
              {onUnarchive && <Button size="sm" variant="secondary" isDisabled={Boolean(busy)} isPending={busy === topic.id}
                aria-label={t(`移出归档 ${topic.title}`, `Unarchive ${topic.title}`)} onPress={() => void restore(topic.id)}>{t("移出归档", "Unarchive")}</Button>}
            </div>
          ))}
        </div>
      )}
      {scope !== "archived" && state.page.items.length > 0 && (
        <ListBox ref={listRef} aria-label={t("对话搜索结果", "Conversation search results")} selectionMode="none" onAction={(selected) => {
          const match = state.page.items.find((item) => matchKey(item) === String(selected));
          if (match) selectMatch(match);
        }}>
          {state.page.items.map((match) => (
            <ListBox.Item key={matchKey(match)} id={matchKey(match)} textValue={`${match.topicTitle} ${match.excerpt}`}>
              <div className="kulo-conversation-library-item">
                <Label>
                  <SearchExcerpt text={match.topicTitle || t("新对话", "New conversation")} query={needle} />
                  {match.archived && <span className="kulo-item-description"> · {t("已归档", "Archived")}</span>}
                </Label>
                <Description className="kulo-conversation-search-excerpt"><SearchExcerpt text={match.excerpt} query={needle} /></Description>
                {match.role && <span className="kulo-item-description">{match.role === "user" ? t("你", "You") : match.author?.name || "Kulo"}{match.createdAt ? ` · ${formatMessageTime(match.createdAt)?.label ?? ""}` : ""}</span>}
              </div>
            </ListBox.Item>
          ))}
        </ListBox>
      )}
      {scope !== "archived" && <LibraryStatusFooter loading={state.loading} loadingText={t("搜索中…", "Searching…")} empty={Boolean(needle) && !state.page.items.length} emptyText={t("未找到匹配的对话", "No matching conversations")} error={state.error} onRetry={state.retry} hasMore={Boolean(state.page.nextCursor)} moreText={t("更多结果", "More results")} onLoadMore={state.loadMore} />}
    </AppModal>
  );
}
