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
import { FileIcon } from "./file-icon";
import { formatMessageTime } from "./message-actions";
import "./conversation-history-panel.css";

interface HistoryProps {
  topicId: string;
  topics: readonly TopicSummary[];
  scopeKey?: string;
  revision?: string;
  isLocal?: boolean;
  initialFilter?: "file";
  onFilesChange?: (isFile: boolean) => void;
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

function Choices<T extends string>({ label, options, selected, onSelect, icon }: {
  label: string; options: readonly Option<T>[]; selected: T; onSelect: (option: Option<T>) => void; icon?: "calendar" | "team";
}) {
  const name = options.find(([key]) => key === selected)?.[1];
  return (
    <Dropdown>
      <Button size="sm" variant="ghost" className="kulo-history-choice" aria-label={label}
        data-filtered={icon && selected !== "all" ? true : undefined}>
        {icon && <span className="kulo-history-compact-icon" title={label}><KuloIcon name={icon} /></span>}
        <span className="truncate">{icon ? label : name}</span>
        <KuloIcon name="chevron-down" size={12} className="kulo-history-chevron" />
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
  return (
    <Button variant={selected ? "secondary" : "ghost"} className="kulo-history-result" onPress={onPress}
      aria-current={selected ? "location" : undefined}
      aria-label={file ? t(`定位文件 ${file.name}`, `Locate file ${file.name}`) : undefined}>
      {file ? (
        <>
          <FileIcon file={file} size={38} />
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
            {!!match.files?.length && <span className="kulo-history-attachments truncate">
              {match.files.map((attachment) => (
                <span key={attachment.id}><FileIcon file={attachment} size={16} /><span><SearchExcerpt text={attachment.name} query={needle} /></span></span>
              ))}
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
  return <History key={`${props.scopeKey ?? ""}:${parentId}:${props.initialFilter ?? "messages"}`} {...props}
    current={current} familyId={include ? parentId : undefined} />;
}

function History({ topicId, topics, current, familyId, revision, isLocal, initialFilter, onFilesChange, onNavigate, onClose }: HistoryProps & {
  current?: TopicSummary; familyId?: string;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [query, setQuery] = useState("");
  const [wide, setWide] = useState(false);
  const [view, setView] = useState<View>(initialFilter === "file" ? "files" : "messages");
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
  const kinds = [
    ["files", "document", t("文件", "Files")],
    ["media", "image", t("图片与视频", "Media")],
    ["links", "link", t("链接", "Links")],
  ] as const;
  const dates: Option<HistoryDays>[] = [["all", t("全部日期", "All dates")], ["today", t("今天", "Today")],
    ["yesterday", t("昨天", "Yesterday")], ["7", t("近 7 天", "Past 7 days")], ["30", t("近 30 天", "Past 30 days")]];
  const people: Option[] = [["all", t("全部成员", "All members")]];
  for (const s of state.page.senders ?? []) people.push([s.id, s.id === "user" ? t("我", "Me") : s.name || "Kulo"]);
  const focus = () => requestAnimationFrame(() => input.current?.focus());
  const changeView = (nextView: View) => {
    setView(nextView);
    if ((view === "files") !== (nextView === "files")) onFilesChange?.(nextView === "files");
  };
  const chips: { label: string; clear: () => void }[] = [];
  if (sender) chips.push({ label: sender[1], clear: () => setSender(undefined) });
  if (days !== "all") chips.push({ label: dates.find(([id]) => id === days)![1], clear: () => setDays("all") });
  const filterCount = Number(!!query) + Number(view !== "messages") + chips.length;
  const emptyText = needle || chips.length ? t("没有匹配结果", "No matches") : {
    messages: t("暂无聊天记录", "No chat history"),
    files: t("暂无文件", "No files"),
    media: t("暂无图片与视频", "No photos or videos"),
    links: t("暂无链接", "No links"),
  }[view];
  const reset = () => {
    setQuery("");
    changeView("messages");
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
  const placeholder = {
    messages: t("搜索消息", "Search messages"),
    files: t("搜索文件名或内容", "Search file names or contents"),
    media: t("搜索图片与视频", "Search photos and videos"),
    links: t("搜索链接", "Search links"),
  }[view];
  const resultCount = `${results.length}${state.page.nextCursor ? "+" : ""}`;
  const countText = filesOnly
    ? t(`${resultCount} 个文件`, resultCount === "1" ? "1 file" : `${resultCount} files`)
    : t(`${resultCount} 条结果`, resultCount === "1" ? "1 result" : `${resultCount} results`);
  return (
    <section className="kulo-history" aria-label={title} onKeyDownCapture={(e) => {
      if (e.key !== "Escape" || e.nativeEvent.isComposing || composing.current || e.keyCode === 229 || e.target !== input.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (filterCount) reset();
      else onClose();
    }}>
      <div className="kulo-history-head">
        <div className="kulo-history-bar">
          <div className="kulo-history-title">
            <h2 className="kulo-section-title">{title}</h2>
            {filterCount > 0 && results.length > 0 && !state.error && (
              <span className="kulo-item-description" role="status">{countText}</span>
            )}
          </div>
          {familyId && <Choices label={t("范围", "Scope")} options={[
            ["current", current?.collaboration?.kind === "item" ? t("本事项", "This item") : t("本话题", "This topic")],
            ["family", t("含全部事项", "All items")],
          ]} selected={family ? "family" : "current"} onSelect={([value]) => {
            setWide(value === "family"); setSender(undefined); setSelection(undefined);
          }} />}
          {filterCount > 1 && <Button variant="ghost" size="sm" className="kulo-history-reset" onPress={reset}
            aria-label={t("清除筛选", "Clear filters")}>{t("清除筛选", "Clear")}</Button>}
          <Button variant="ghost" isIconOnly size="sm" className="kulo-history-close" aria-label={t("关闭聊天记录", "Close chat history")} onPress={onClose}>
            <KuloIcon name="close" size={16} />
          </Button>
        </div>
        <SearchField variant="secondary" className="kulo-context-field" aria-label={search} fullWidth value={query} onChange={setQuery}>
          <SearchField.Group>
            <SearchField.SearchIcon />
            <SearchField.Input ref={input} autoFocus maxLength={256} placeholder={placeholder}
              onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || composing.current || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) return;
                if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
                else if (e.key === "Backspace" && !query) {
                  const last = chips.at(-1);
                  if (last) last.clear();
                  else if (view !== "messages") changeView("messages");
                }
                else if (e.key === "ArrowDown" && results.length) {
                  e.preventDefault();
                  list.current?.querySelector<HTMLElement>(".kulo-history-result")?.focus();
                }
              }} />
            {query && <SearchField.ClearButton aria-label={t("清空搜索", "Clear search")} />}
          </SearchField.Group>
        </SearchField>
        <div className="kulo-history-options">
          <div className="kulo-history-kinds" role="group" aria-label={t("内容类型", "Content type")}>
            {kinds.map(([key, icon, label]) => (
              <Button key={key} size="sm" variant="ghost" className="kulo-history-choice"
                aria-pressed={view === key} onPress={() => { changeView(view === key ? "messages" : key); focus(); }}>
                <KuloIcon name={icon} />{label}
              </Button>
            ))}
          </div>
          <div className="kulo-history-menus">
            <Choices label={t("日期", "Date")} icon="calendar" options={dates} selected={days} onSelect={([day]) => { setDays(day); focus(); }} />
            <Choices label={t("成员", "Member")} icon="team" options={people} selected={sender?.[0] ?? "all"}
              onSelect={(option) => { setSender(option[0] === "all" ? undefined : option); focus(); }} />
          </div>
        </div>
        {chips.length > 0 && <div className="kulo-history-chips">
          {chips.map(({ label, clear }, i) => (
            <Button key={i} size="sm" variant="ghost" className="kulo-history-chip"
              aria-label={t(`移除筛选 ${label}`, `Remove filter ${label}`)} onPress={() => { clear(); focus(); }}>
              <span className="truncate" title={label}>{label}</span><KuloIcon name="close" size={12} />
            </Button>
          ))}
        </div>}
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
          empty={state.loaded && !results.length} emptyText={emptyText}
          error={state.error} onRetry={state.retry} hasMore={Boolean(state.page.nextCursor)}
          moreText={t("更多结果", "More results")} onLoadMore={state.loadMore} />
        {state.page.partialFileText && <p className="kulo-item-description p-2" role="status">
          {t("部分附件仅搜索了文件名。", "Some attachments were searched by name only.")}
        </p>}
      </div>
    </section>
  );
}
