import { Fragment, useMemo, useRef, useState } from "react";
import { Button, Dropdown, Label, SearchField } from "@heroui/react";
import type {
  ConversationSearchFile, ConversationSearchInput, ConversationSearchMatch, ConversationSearchPage, TopicSummary,
} from "@kulo/protocol";
import { UserAvatar } from "../../components/user-avatar";
import { useUserProfilePreferences } from "../../components/user-profile-preferences";
import { kuloRest } from "../../kulo-api";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { WorkspaceAvatar } from "../settings/workspace-avatar";
import { formatAssetSize } from "./asset-preview";
import { conversationDay, historyRange, type HistoryDays } from "./conversation-day";
import { LibraryStatusFooter, usePaginatedFetch, type ConversationDestination } from "./conversation-files-button";
import { SearchExcerpt } from "./conversation-library";
import { formatMessageTime } from "./message-actions";
import "./conversation-history-panel.css";

interface HistoryProps {
  topicId: string;
  topics: readonly TopicSummary[];
  scopeKey?: string;
  revision?: string;
  isLocal?: boolean;
  onNavigate: (target: ConversationDestination) => void;
  onClose: () => void;
}

type View = NonNullable<ConversationSearchInput["view"]>;
type Option<T extends string = string> = readonly [T, string];
type Result = { key: string; match: ConversationSearchMatch; file?: ConversationSearchFile };
const EMPTY: ConversationSearchPage = { items: [] };

// A page ends on a message boundary. Keep all files from the last message
// together and reveal the newest occurrence if an attachment was reused.
export function historyResults(items: ConversationSearchMatch[], filesOnly: boolean): Result[] {
  const results: Result[] = [];
  const seen = new Set<string>();
  for (const match of items) {
    const key = `${match.topicId}:${match.messageId}`;
    if (!filesOnly) results.push({ key, match });
    else for (const file of match.files ?? []) {
      const fileKey = `${match.topicId}:${file.id}`;
      if (!seen.has(fileKey)) results.push({ key: fileKey, match, file });
      seen.add(fileKey);
    }
  }
  return results;
}

function Choices<T extends string>({ label, options, selected, onSelect, showSelection }: {
  label: string; options: readonly Option<T>[]; selected: T; onSelect: (option: Option<T>) => void; showSelection?: boolean;
}) {
  return (
    <Dropdown>
      <Button size="sm" variant="ghost" className="kulo-history-choice" aria-label={label}>
        {showSelection ? options.find(([key]) => key === selected)?.[1] : label}
        <KuloIcon name="chevron-down" size={12} />
      </Button>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu aria-label={label} selectionMode="single" selectedKeys={new Set([selected])}
          onAction={(id) => {
            const option = options.find(([key]) => key === id);
            if (option) onSelect(option);
          }}>
          {options.map(([key, name]) => (
            <Dropdown.Item id={key} key={key} textValue={name}>
              <Dropdown.ItemIndicator /><Label className="kulo-navigation-menu-label">{name}</Label>
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

function HistoryResult({ result: { match, file }, needle, selected, family, onPress }: {
  result: Result; needle: string; selected: boolean; family: boolean; onPress: () => void;
}) {
  const { t } = useI18n();
  const user = useUserProfilePreferences();
  const own = match.role === "user";
  const name = own ? user.userName || t("我", "Me") : match.author?.name || "Kulo";
  const time = formatMessageTime(match.createdAt);
  const source = family ? match.topicTitle : "";
  const clock = time && <time title={time.title} dateTime={time.dateTime}>{time.label.slice(-5)}</time>;
  const extension = file && /\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1]?.toUpperCase();
  return (
    <Button variant={selected ? "secondary" : "ghost"} className="kulo-history-result" onPress={onPress}
      aria-current={selected ? "location" : undefined}
      aria-label={file ? t(`定位文件 ${file.name}`, `Locate file ${file.name}`) : undefined}>
      {file ? (
        <>
          <span className="kulo-history-file-icon" aria-hidden="true">
            {file.kind === "image" || file.kind === "video" ? <KuloIcon name={file.kind} size={20} />
              : extension || <KuloIcon name="document" size={20} />}
          </span>
          <span className="kulo-history-body">
            <span className="kulo-history-byline">
              <strong className="truncate" title={file.name}><SearchExcerpt text={file.name} query={needle} /></strong>
              {clock}
            </span>
            <span className="kulo-history-meta"><span className="truncate">{[source, name].filter(Boolean).join(" · ")}</span> · {formatAssetSize(file.size)}</span>
          </span>
        </>
      ) : (
        <>
          {own ? <UserAvatar avatar={user.userAvatar} size={30} /> :
            <WorkspaceAvatar agentId={match.author?.id ?? "kulo"} avatar={match.author?.avatar} name={name} size={30} />}
          <span className="kulo-history-body">
            <span className="kulo-history-byline">
              <strong className="truncate">{name}</strong>
              <span className="kulo-history-meta">
                {source && <span className="truncate">{source}</span>}
                {clock}
              </span>
            </span>
            {match.excerpt && <span className="kulo-history-excerpt"><SearchExcerpt text={match.excerpt} query={needle} /></span>}
            {!!match.files?.length && <span className="kulo-history-meta">
              <KuloIcon name="attach" size={13} />
              <span className="truncate"><SearchExcerpt text={match.files.map((f) => f.name).join(" · ")} query={needle} /></span>
            </span>}
          </span>
        </>
      )}
    </Button>
  );
}

export function ConversationHistoryPanel(props: HistoryProps) {
  const current = props.topics.find((t) => t.id === props.topicId);
  const parentId = current?.collaboration?.parentId ?? props.topicId;
  const parent = props.topics.find((t) => t.id === parentId);
  const include = !current?.archived && !parent?.archived && parent?.collaboration?.kind === "topic"
    && props.topics.some((t) => !t.archived && t.collaboration?.parentId === parentId);
  return <History key={`${props.scopeKey ?? ""}:${parentId}`} {...props} current={current} familyId={include ? parentId : undefined} />;
}

function History({ topicId, topics, current, familyId, revision, isLocal, onNavigate, onClose }: HistoryProps & {
  current?: TopicSummary; familyId?: string;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [query, setQuery] = useState("");
  const [wide, setWide] = useState(false);
  const [view, setView] = useState<View>("messages");
  const [sender, setSender] = useState<Option>();
  const [days, setDays] = useState<HistoryDays>("all");
  const [selection, setSelection] = useState<{ filter: string; key: string }>();
  const family = Boolean(familyId && wide);
  const anchor = family && familyId ? familyId : topicId;
  const needle = query.trim();
  const filter = JSON.stringify([anchor, family, view, sender?.[0], days, needle]);
  const picked = selection?.filter === filter ? selection.key : undefined;
  const filesOnly = view === "files" || view === "media";
  const scopeRevision = family ? JSON.stringify(topics.filter((entry) =>
    entry.id === anchor || (entry.collaboration?.parentId === anchor && !entry.archived),
  ).map((entry) => [entry.id, entry.lastMessageAt, entry.collaboration?.revision]).sort()) : revision;
  const range = historyRange(days);
  const state = usePaginatedFetch({
    enabled: true, immediateEmpty: Boolean(isLocal), emptyPage: EMPTY,
    fetchDeps: [anchor, family, scopeRevision, view, needle, sender?.[0], range.after, range.before],
    delayMs: needle ? 180 : 0, fallbackError: t("无法载入聊天记录", "Could not load chat history"),
    load: (cursor, signal) => kuloRest.searchConversations({
      topicId: anchor, query: needle, view, scope: family ? "family" : undefined,
      sender: sender?.[0], ...range, cursor, limit: 40,
    }, signal),
  });
  const results = useMemo(() => historyResults(state.page.items, filesOnly), [state.page.items, filesOnly]);
  const kinds: Option<View>[] = [["files", t("文件", "Files")], ["media", t("图片与视频", "Photos & videos")], ["links", t("链接", "Links")]];
  const dates: Option<HistoryDays>[] = [["all", t("全部日期", "All dates")], ["today", t("今天", "Today")],
    ["yesterday", t("昨天", "Yesterday")], ["7", t("近 7 天", "Past 7 days")], ["30", t("近 30 天", "Past 30 days")]];
  const people: Option[] = [["all", t("全部成员", "All members")]];
  for (const s of state.page.senders ?? []) people.push([s.id, s.id === "user" ? t("我", "Me") : s.name || "Kulo"]);
  const focus = () => requestAnimationFrame(() => input.current?.focus());
  const chips: { label: string; clear: () => void }[] = [];
  if (view !== "messages") chips.push({ label: kinds.find(([id]) => id === view)![1], clear: () => setView("messages") });
  if (sender) chips.push({ label: sender[1], clear: () => setSender(undefined) });
  if (days !== "all") chips.push({ label: dates.find(([id]) => id === days)![1], clear: () => setDays("all") });
  const canClear = !!(query || chips.length);
  const reset = () => {
    setQuery("");
    for (const chip of chips) chip.clear();
    setSelection(undefined);
    focus();
  };
  const jump = ({ match, file, key }: Result) => {
    setSelection({ filter, key });
    onNavigate({ topicId: match.topicId, messageId: match.messageId, ...(file ? { assetId: file.id } : {}) });
  };
  const step = (direction: 1 | -1) => {
    if (!results.length || state.loading) return;
    const i = results.findIndex((item) => item.key === picked);
    const next = i < 0 ? direction > 0 ? 0 : results.length - 1 : (i + direction + results.length) % results.length;
    list.current?.querySelectorAll<HTMLElement>(".kulo-history-result")[next]?.scrollIntoView({ block: "nearest" });
    jump(results[next]!);
  };
  const title = t("聊天记录", "Chat history");
  const search = t("搜索聊天记录", "Search chat history");
  const resultCount = `${results.length}${state.page.nextCursor ? "+" : ""}`;
  return (
    <section className="kulo-history" aria-label={title} onKeyDownCapture={(e) => {
      if (e.key !== "Escape" || e.nativeEvent.isComposing || composing.current || e.keyCode === 229 || e.target !== input.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (canClear) reset();
      else onClose();
    }}>
      <div className="kulo-history-head">
        <div className="kulo-history-bar">
          <h2 className="kulo-section-title">{title}</h2>
          {familyId && <Choices label={t("范围", "Scope")} options={[
            ["current", current?.collaboration?.kind === "item" ? t("本事项", "This item") : t("本话题", "This topic")],
            ["family", t("含全部事项", "Include all items")],
          ]} selected={family ? "family" : "current"} showSelection onSelect={([value]) => {
            setWide(value === "family"); setSender(undefined); setSelection(undefined);
          }} />}
          <Button variant="ghost" isIconOnly size="sm" className="kulo-history-close" aria-label={t("关闭聊天记录", "Close chat history")} onPress={onClose}>
            <KuloIcon name="close" size={16} />
          </Button>
        </div>
        <SearchField variant="secondary" className="kulo-context-field" aria-label={search} fullWidth value={query} onChange={setQuery}>
          <SearchField.Group className="kulo-history-search">
            {!chips.length && <SearchField.SearchIcon />}
            {chips.map(({ label, clear }, i) => (
              <Button key={i} slot={null} size="sm" variant="secondary" className="kulo-history-chip"
                aria-label={t(`移除筛选 ${label}`, `Remove filter ${label}`)} onPress={() => { clear(); focus(); }}>
                <span className="truncate">{label}</span><KuloIcon name="close" size={12} />
              </Button>
            ))}
            <SearchField.Input ref={input} autoFocus maxLength={256} placeholder={chips.length ? t("搜索", "Search") : search}
              onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || composing.current || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) return;
                if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
                else if (e.key === "Backspace" && !query) chips.at(-1)?.clear();
                else if (e.key === "ArrowDown" && results.length) {
                  e.preventDefault();
                  list.current?.querySelector<HTMLElement>(".kulo-history-result")?.focus();
                }
              }} />
            {query && <SearchField.ClearButton aria-label={t("清空搜索", "Clear search")} />}
          </SearchField.Group>
        </SearchField>
        <div className="kulo-history-options">
          {kinds.map(([key, label]) => (
            <Button key={key} size="sm" variant={view === key ? "secondary" : "ghost"} className="kulo-history-choice"
              aria-pressed={view === key} onPress={() => { setView(view === key ? "messages" : key); focus(); }}>
              {label}
            </Button>
          ))}
          <Choices label={t("日期", "Date")} options={dates} selected={days} onSelect={([day]) => { setDays(day); focus(); }} />
          <Choices label={t("成员", "Member")} options={people} selected={sender?.[0] ?? "all"}
            onSelect={(option) => { setSender(option[0] === "all" ? undefined : option); focus(); }} />
        </div>
        {canClear && (
          <div className="kulo-history-bar">
            <span className="kulo-item-description" role="status">
              {!state.loading && !state.error && (filesOnly ? t(`${resultCount} 个文件`, `${resultCount} files`) : t(`${resultCount} 条结果`, `${resultCount} results`))}
            </span>
            <Button variant="ghost" size="sm" onPress={reset}>{t("清除筛选", "Clear filters")}</Button>
          </div>
        )}
      </div>
      <div ref={list} className="kulo-history-results scrollbar" key={filter}>
        {results.map((item, i) => {
          const day = conversationDay(item.match.createdAt);
          return (
            <Fragment key={item.key}>
              {day && day !== conversationDay(results[i - 1]?.match.createdAt) && <div className="kulo-history-day">{day}</div>}
              <HistoryResult result={item} needle={needle} selected={picked === item.key} family={family} onPress={() => jump(item)} />
            </Fragment>
          );
        })}
        <LibraryStatusFooter loading={state.loading} loadingText={t("加载中…", "Loading…")}
          empty={state.loaded && !results.length} emptyText={canClear ? t("没有匹配结果", "No matches") : t("暂无聊天记录", "No chat history")}
          error={state.error} onRetry={state.retry} hasMore={Boolean(state.page.nextCursor)}
          moreText={t("更多结果", "More results")} onLoadMore={state.loadMore} />
        {state.page.partialFileText && <p className="kulo-item-description p-2" role="status">
          {t("部分附件仅搜索了文件名。", "Some attachments were searched by name only.")}
        </p>}
      </div>
    </section>
  );
}
