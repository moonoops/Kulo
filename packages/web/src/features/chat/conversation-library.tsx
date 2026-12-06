import { useEffect, useRef, useState } from "react";
import { Button, Description, Label, ListBox, Modal, SearchField } from "@heroui/react";
import type { ConversationSearchMatch, ConversationSearchPage } from "@kulo/protocol";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { formatMessageTime } from "./message-time";
import { searchExcerptParts } from "./conversation-navigation";
import { LibraryStatusFooter, usePaginatedFetch, type ConversationDestination } from "./conversation-files-button";
import "./conversation-library.css";

export { ConversationFilesButton, type ConversationDestination } from "./conversation-files-button";
const EMPTY_SEARCH: ConversationSearchPage = { items: [] };

export const SearchExcerpt = ({ text, query }: { text: string; query: string }) => (
  <>{searchExcerptParts(text, query).map((part, i) => (part.match ? <mark className="kulo-conversation-search-match" key={i}>{part.text}</mark> : part.text))}</>
);

export function ConversationSearchDialog({ isOpen, onOpenChange, topicId, scopeKey, initialScope = "all", scopeVersion = 0, onNavigate }: {
  isOpen: boolean; onOpenChange: (open: boolean) => void; topicId: string; scopeKey?: string;
  initialScope?: "all" | "current"; scopeVersion?: number; onNavigate: (destination: ConversationDestination) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [currentOnly, setCurrentOnly] = useState(initialScope === "current");
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const needle = query.trim();

  useEffect(() => { setQuery(""); }, [scopeKey]);
  useEffect(() => {
    if (!isOpen) return;
    setCurrentOnly(initialScope === "current");
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [isOpen, initialScope, scopeVersion]);

  const state = usePaginatedFetch({
    enabled: isOpen && Boolean(needle), fetchDeps: [needle, currentOnly, topicId, scopeKey],
    emptyPage: EMPTY_SEARCH, delayMs: 220, fallbackError: t("搜索失败，请重试", "Search failed. Please retry."),
    load: (cursor, signal) => kuloRest.searchConversations({ query: needle, ...(currentOnly ? { topicId } : {}), ...(cursor ? { cursor } : {}), limit: 30 }, signal),
  });
  const matchKey = (m: ConversationSearchMatch) => `${m.topicId}:${m.kind}:${m.messageId ?? "title"}`;
  const selectMatch = (match: ConversationSearchMatch) => {
    onOpenChange(false);
    onNavigate({ topicId: match.topicId, messageId: match.messageId });
  };

  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
      <Modal.Container size="lg" scroll="inside">
        <Modal.Dialog data-kulo-overlay="conversation-search">
          <Modal.Header>
            <Modal.Heading>{t("搜索对话", "Search conversations")}</Modal.Heading>
            <Modal.CloseTrigger aria-label={t("关闭对话搜索", "Close conversation search")} />
          </Modal.Header>
          <Modal.Body className="kulo-conversation-library-body">
            <SearchField variant="secondary" className="kulo-context-field" aria-label={t("搜索标题或正文", "Search titles or messages")} value={query} onChange={setQuery} fullWidth>
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input
                  ref={input} autoFocus maxLength={256} placeholder={t("搜索标题或正文…", "Search titles or messages…")}
                  onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={() => { composingRef.current = false; }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
                    if (e.key === "Enter" && !state.loading && state.page.items.length) {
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
              <Button size="sm" variant={!currentOnly ? "secondary" : "ghost"} aria-pressed={!currentOnly} onPress={() => setCurrentOnly(false)}>{t("全部对话", "All conversations")}</Button>
              <Button size="sm" variant={currentOnly ? "secondary" : "ghost"} aria-pressed={currentOnly} onPress={() => setCurrentOnly(true)}>{t("当前对话", "This conversation")}</Button>
            </div>
            {state.page.items.length > 0 && (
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
                      {match.role && <span className="kulo-item-description">{match.role === "user" ? t("你", "You") : "Kulo"}{match.createdAt ? ` · ${formatMessageTime(match.createdAt)?.label ?? ""}` : ""}</span>}
                    </div>
                  </ListBox.Item>
                ))}
              </ListBox>
            )}
            <LibraryStatusFooter loading={state.loading} loadingText={t("搜索中…", "Searching…")} empty={Boolean(needle) && !state.page.items.length} emptyText={t("未找到匹配的对话", "No matching conversations")} error={state.error} onRetry={state.retry} hasMore={Boolean(state.page.nextCursor)} moreText={t("更多结果", "More results")} onLoadMore={state.loadMore} />
          </Modal.Body>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
