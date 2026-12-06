import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Button, Card, Spinner, Tooltip } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { ContentPresence, useReducedContentMotion } from "../chat/use-content-motion";
import {
  OrphanComputerPreviewCard, TaskCardComputerPreview, TaskCardPreviewControls, resolveCardPreviewSession,
  type ComputerPreviewBinding,
} from "../computer-preview/computer-preview-card";
import { AssistantRailSection, useAssistantRailState, type AssistantDismissAllHandler } from "./assistant-rail-section";
import {
  groupVisibleTaskCards, hoverFocusProps, isTaskUnfinished, isTicketQuotaPaused, isTicketRunHealthStuck,
  normalizeTaskTopicId, reconcileTaskRows, taskCompletedAt, taskDurationLabel, taskIsRecovering,
  taskNeedsAttention, taskStatusLabel, updateIdSet, visibleTaskCards, type TaskRow,
} from "./task-model";
import { TaskFailureActions, type TicketAction } from "./task-failure-actions";
import { TaskQuotaActions, type TicketResumeOverrideAction } from "./quota-resume-popover";
import { useTaskClock } from "./use-task-clock";
import "./task-rail.css";

const TONE_ICONS = { fail: "error", ask: "help", done: "check", wait: "schedule" } as const;

function pinWithinOrder(prevIds: readonly string[], desired: readonly P.TicketCardView[], pinned: ReadonlySet<string>) {
  const ordered = [...desired];
  for (let i = 0; i < prevIds.length; i++) {
    const id = prevIds[i]!;
    if (!pinned.has(id)) continue;
    const cur = ordered.findIndex((tk) => tk.id === id);
    if (cur < 0) continue;
    const [ticket] = ordered.splice(cur, 1);
    ordered.splice(Math.min(i, ordered.length), 0, ticket!);
  }
  return ordered;
}

function RailStatus({ ticket }: { ticket: P.TicketCardView }) {
  const { t } = useI18n();
  const label = ticket.status === "blocked" || (ticket.status === "waiting" && ticket.waiting?.reason === "user")
    ? t("待确认", "Needs confirmation") : taskStatusLabel(ticket);
  const tone = ticket.cleanupPending || ticket.pendingWorkspaceApply ? "ask"
    : taskIsRecovering(ticket) ? "run" : ticket.status === "failed" ? "fail"
    : taskNeedsAttention(ticket) ? "ask" : ticket.status === "ready" ? "done"
    : ticket.status === "running" || ticket.status === "pausing" ? "run" : "wait";
  return (
    <span className="kulo-task-status" data-tone={tone} title={label}>
      {tone === "run" ? <span className="kulo-task-run-dot" aria-hidden="true" /> : <KuloIcon name={TONE_ICONS[tone]} size={13} />}
      <span className="kulo-task-status-label">{label}</span>
    </span>
  );
}

function TaskCardFoot(p: { ticket: P.TicketCardView; sourceTopic?: string; deviceName?: string; duration?: string; preview?: boolean }) {
  const { t } = useI18n();
  const subs = p.ticket.subagentSummary?.running ?? 0;
  const meta = (
    [
      p.sourceTopic && ["kulo-task-topic-name", p.sourceTopic, p.sourceTopic],
      subs > 0 && ["kulo-task-device-name", t(`${subs} 队友运行中`, `${subs} teammates active`), undefined],
      p.deviceName && ["kulo-task-device-name", p.deviceName, p.deviceName],
    ] as Array<readonly [string, string, string | undefined] | false | "" | undefined>
  ).filter((x): x is readonly [string, string, string | undefined] => Boolean(x));

  const body = (
    <>
      <span className="kulo-task-card-status-group">
        <RailStatus ticket={p.ticket} />
        {meta.map(([cls, text, title], idx) => (
          <span key={idx} className="contents">
            <span className="kulo-task-device-sep" aria-hidden="true">·</span>
            <span className={cls} title={title}>{text}</span>
          </span>
        ))}
      </span>
      {p.duration && <span className="kulo-task-time">{p.duration}</span>}
    </>
  );
  return p.preview ? <div className="kulo-task-card-foot kulo-task-card-preview-foot">{body}</div> : <span className="kulo-task-card-foot">{body}</span>;
}

export interface KuloTaskRailProps {
  tickets: P.TicketCardView[]; activeTopicId?: string; topicTitles?: ReadonlyMap<string, string>;
  assistantItems?: P.AssistantItemView[];
  onAssistantItemAction?: (item: P.AssistantItemView, action: P.AssistantItemAction) => Promise<void> | void;
  onAssistantDismissAll?: AssistantDismissAllHandler;
  projectedTicketId?: string; onProject: (ticketId: string, title?: string) => void;
  onRetry?: TicketAction; onIgnore?: TicketAction; onArchive?: TicketAction; onStop?: TicketAction;
  onResumeOverride?: TicketResumeOverrideAction;
  providers?: readonly P.ProviderCatalogItem[]; externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
  defaultProvider?: string; defaultModel?: string; clearingAll?: boolean; clearAllError?: string | null;
  onClearAllError?: () => void; scrollContainerRef?: RefObject<HTMLDivElement | null>;
  completedTaskDisplayHours?: 1 | 3 | 6 | null; connected?: boolean; canQueueActions?: boolean;
  loaded?: boolean; snapshotVersion?: number; computerPreview?: ComputerPreviewBinding;
}

export function KuloTaskRail(p: KuloTaskRailProps) {
  const { t } = useI18n();
  const connected = p.connected ?? true;
  const canQueue = p.canQueueActions ?? connected;
  const loaded = p.loaded ?? true;
  const clearingAll = p.clearingAll ?? false;
  const displayHours = p.completedTaskDisplayHours === undefined ? 3 : p.completedTaskDisplayHours;
  const snapVer = p.snapshotVersion ?? 0;
  const railId = useId();
  const now = useTaskClock();
  const assistantRail = useAssistantRailState(p.assistantItems ?? [], now);
  const [hoveredId, setHoveredId] = useState<string>();
  const [focusedId, setFocusedId] = useState<string>();
  const [confirm, setConfirm] = useState<{ kind: "discard" | "archiveActive"; ticket: P.TicketCardView } | null>(null);
  const [discardingId, setDiscardingId] = useState<string | null>(null);
  const [archivingIds, setArchivingIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [settling, setSettling] = useState<ReadonlySet<string>>(new Set());

  const activeTopic = p.activeTopicId === undefined ? undefined : normalizeTaskTopicId(p.activeTopicId);
  const protectedIds = useMemo(() => new Set([hoveredId, focusedId, p.projectedTicketId].filter((id): id is string => Boolean(id))), [hoveredId, focusedId, p.projectedTicketId]);
  const desired = useMemo(() => visibleTaskCards(p.tickets, now, displayHours, protectedIds), [p.tickets, now, displayHours, protectedIds]);
  const grouped = useMemo(() => (activeTopic === undefined ? undefined : groupVisibleTaskCards(desired, activeTopic)), [desired, activeTopic]);
  const [rows, setRows] = useState<TaskRow[]>(() => (grouped ? [...grouped.current, ...grouped.other] : desired).map((ticket) => ({ ticket, present: true, enter: false })));
  const currentRows = useMemo(() => (activeTopic === undefined ? rows : rows.filter((r) => normalizeTaskTopicId(r.ticket.originTopicId) === activeTopic)), [rows, activeTopic]);
  const otherRows = useMemo(() => (activeTopic === undefined ? [] : rows.filter((r) => normalizeTaskTopicId(r.ticket.originTopicId) !== activeTopic)), [rows, activeTopic]);
  const showGroups = activeTopic !== undefined && otherRows.length > 0;
  const rendered = useMemo(() => (showGroups ? [...currentRows, ...otherRows] : rows), [showGroups, currentRows, otherRows, rows]);

  const ownScrollRef = useRef<HTMLDivElement>(null);
  const scrollRef = p.scrollContainerRef ?? ownScrollRef;
  const listRef = useRef<HTMLDivElement>(null);
  const flip = useRef({
    rows: rendered, prevPos: new Map<string, number>(), anims: new Map<string, Animation>(),
    knownIds: new Set(p.tickets.map((tk) => tk.id)), baseline: snapVer, prevTopic: activeTopic,
    pendingSnap: undefined as string | undefined, prevTickets: new Map(p.tickets.map((tk) => [tk.id, tk])),
    timers: new Map<string, ReturnType<typeof setTimeout>>(), anchor: undefined as { id: string; top: number } | undefined,
  });
  flip.current.rows = rendered;
  const reduced = useReducedContentMotion();

  const rowEls = () => Array.from(listRef.current?.querySelectorAll<HTMLElement>(".kulo-task-row[data-ticket-id]") ?? []);
  const capturePos = () => { flip.current.prevPos = new Map(rowEls().map((el) => [el.dataset.ticketId!, el.offsetTop])); };
  const captureAnchor = () => {
    const sc = scrollRef.current;
    if (!sc || sc.scrollTop < 4) {
      flip.current.anchor = undefined;
      return;
    }
    const top = sc.getBoundingClientRect().top;
    const first = rowEls().find((n) => n.getBoundingClientRect().bottom > top);
    flip.current.anchor = first ? { id: first.dataset.ticketId!, top: first.getBoundingClientRect().top - top } : undefined;
  };

  useLayoutEffect(() => {
    const st = flip.current;
    const topicChanged = st.prevTopic !== activeTopic;
    st.prevTopic = activeTopic;
    const reset = st.baseline !== snapVer || topicChanged || !loaded || !connected || document.hidden;
    st.baseline = snapVer;
    if (topicChanged) st.anchor = undefined;
    const fresh = reset ? new Set<string>() : new Set(p.tickets.filter((tk) => !st.knownIds.has(tk.id)).map((tk) => tk.id));
    for (const tk of p.tickets) st.knownIds.add(tk.id);
    const held = new Set<string>();
    if (!reset && !reduced) {
      for (const tk of p.tickets) {
        const prev = st.prevTickets.get(tk.id);
        if (tk.status === "ready" && prev && prev.status !== "ready" && !st.timers.has(tk.id)) {
          held.add(tk.id);
          st.timers.set(tk.id, setTimeout(() => {
            st.timers.delete(tk.id);
            updateIdSet(setSettling, tk.id, false);
          }, 450));
        }
      }
    }
    for (const [id, tm] of st.timers) {
      if (reset || reduced || p.tickets.find((tk) => tk.id === id)?.status !== "ready") {
        clearTimeout(tm);
        st.timers.delete(id);
      } else held.add(id);
    }
    st.prevTickets = new Map(p.tickets.map((tk) => [tk.id, tk]));
    if (held.size !== settling.size || [...held].some((id) => !settling.has(id))) setSettling(held);
    const pinned = new Set([hoveredId, focusedId, ...held].filter((id): id is string => Boolean(id)));
    const idsFor = (m: boolean) => st.rows.filter((r) => (normalizeTaskTopicId(r.ticket.originTopicId) === activeTopic) === m).map((r) => r.ticket.id);
    const ordered = grouped
      ? topicChanged ? [...grouped.current, ...grouped.other] : [...pinWithinOrder(idsFor(true), grouped.current, pinned), ...pinWithinOrder(idsFor(false), grouped.other, pinned)]
      : pinWithinOrder(st.rows.map((r) => r.ticket.id), desired, pinned);
    if (reset || st.pendingSnap !== undefined) st.pendingSnap = ordered.map((tk) => tk.id).join("|");
    const sc = scrollRef.current;
    const vTop = sc?.getBoundingClientRect().top ?? 0;
    const offscreen = new Set(rowEls().filter((n) => sc && sc.scrollTop > 4 && n.getBoundingClientRect().bottom <= vTop).map((n) => n.dataset.ticketId));
    setRows((prev) => {
      const next = reconcileTaskRows(topicChanged ? prev.filter((r) => r.present) : prev, ordered, fresh)
        .map((r) => ({ ...r, instantExit: !r.present && (reset || offscreen.has(r.ticket.id)) }));
      return next.length === prev.length && next.every((r, i) => r.ticket === prev[i]?.ticket && r.present === prev[i]?.present && r.enter === prev[i]?.enter && r.instantExit === prev[i]?.instantExit) ? prev : next;
    });
  }, [p.tickets, desired, grouped, activeTopic, loaded, connected, snapVer, reduced, hoveredId, focusedId, settling]);

  const layoutKey = (showGroups ? `${currentRows.length}|${otherRows.length}|` : "") + rendered.map((r) => `${r.ticket.id}:${r.present}`).join("|");
  useLayoutEffect(() => {
    const st = flip.current;
    const sc = scrollRef.current;
    if (!listRef.current || !sc) return;
    const els = rowEls();
    if (sc.scrollTop > 4 && st.anchor) {
      const el = els.find((n) => n.dataset.ticketId === st.anchor!.id);
      if (el) sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - st.anchor.top;
    }
    const canMove = st.pendingSnap === undefined && !reduced && !document.hidden && connected && loaded && sc.scrollTop < 4;
    for (const node of els) {
      const id = node.dataset.ticketId!;
      const pTop = st.prevPos.get(id);
      const tf = getComputedStyle(node).transform;
      const ty = tf === "none" ? 0 : new DOMMatrixReadOnly(tf).m42;
      st.anims.get(id)?.cancel();
      st.anims.delete(id);
      if (canMove && pTop !== undefined && typeof node.animate === "function") {
        const delta = pTop + ty - node.offsetTop;
        if (Math.abs(delta) > 0.5) {
          const a = node.animate([{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }], { duration: 260, easing: "cubic-bezier(.25,.46,.45,.94)" });
          st.anims.set(id, a);
          a.finished.then(() => { if (st.anims.get(id) === a) st.anims.delete(id); }, () => {});
        }
      }
    }
    capturePos();
    captureAnchor();
    if (rendered.every((r) => r.present) && rendered.map((r) => r.ticket.id).join("|") === st.pendingSnap) st.pendingSnap = undefined;
  }, [layoutKey, activeTopic, reduced, loaded, connected, snapVer]);

  useEffect(() => () => {
    for (const tm of flip.current.timers.values()) clearTimeout(tm);
    for (const a of flip.current.anims.values()) a.cancel();
  }, []);
  useEffect(() => { if (confirm && !desired.some((tk) => tk.id === confirm.ticket.id)) setConfirm(null); }, [confirm, desired]);
  useEffect(() => {
    if (desired.length === 0 && !clearingAll) {
      setActionError(null);
      p.onClearAllError?.();
    }
  }, [desired.length, clearingAll, p.onClearAllError]);

  const runAction = async (ticketId: string, action: TicketAction, removing: boolean) => {
    const idx = flip.current.rows.findIndex((r) => r.ticket.id === ticketId);
    await action(ticketId);
    requestAnimationFrame(() => {
      const nodes = rowEls();
      const alive = nodes.filter((r) => !r.querySelector("[inert]"));
      const row = removing ? alive[Math.min(Math.max(0, idx), alive.length - 1)] : nodes.find((r) => r.dataset.ticketId === ticketId);
      (row?.querySelector<HTMLButtonElement>(".kulo-task-card-button") ?? scrollRef.current)?.focus({ preventScroll: true });
    });
  };

  const runRemoval = async (ticketId: string, handler: TicketAction, kind: "archive" | "discard") => {
    if (!canQueue || clearingAll) return;
    if (kind === "archive" ? archivingIds.has(ticketId) : Boolean(discardingId)) return;
    setActionError(null);
    p.onClearAllError?.();
    if (kind === "archive") updateIdSet(setArchivingIds, ticketId, true);
    else setDiscardingId(ticketId);
    try {
      await runAction(ticketId, handler, true);
    } catch (err) {
      const fallback = kind === "archive" ? t("归档任务失败，请重试。", "Failed to archive task. Try again.") : t("关闭任务失败，请重试。", "Failed to close task. Try again.");
      setActionError(err instanceof Error ? err.message : fallback);
    } finally {
      if (kind === "archive") updateIdSet(setArchivingIds, ticketId, false);
      else setDiscardingId((cur) => (cur === ticketId ? null : cur));
    }
  };

  const handleArchivePress = (tk: P.TicketCardView) => {
    if (!p.onArchive || !canQueue || clearingAll || archivingIds.has(tk.id) || discardingId === tk.id) return;
    if (tk.status === "ready" && tk.pendingWorkspaceApply) setConfirm({ kind: "discard", ticket: tk });
    else if (isTaskUnfinished(tk)) setConfirm({ kind: "archiveActive", ticket: tk });
    else void runRemoval(tk.id, p.onArchive, "archive");
  };

  const previewsByTicket = useMemo(() => {
    const map = new Map<string, P.ComputerPreviewSessionView[]>();
    for (const s of p.computerPreview?.state.sessions ?? []) {
      const list = map.get(s.ticketId);
      if (list) list.push(s);
      else map.set(s.ticketId, [s]);
    }
    return map;
  }, [p.computerPreview?.state.sessions]);
  const rowIds = useMemo(() => new Set(rendered.map((r) => r.ticket.id)), [rendered]);
  const orphans = useMemo(() => [...previewsByTicket.entries()].filter(([id]) => !rowIds.has(id)), [previewsByTicket, rowIds]);

  const confirmTk = confirm ? desired.find((tk) => tk.id === confirm.ticket.id) ?? null : null;
  const isDiscard = confirm?.kind === "discard";
  const handleConfirm = () => {
    if (!confirmTk) return;
    setConfirm(null);
    const handler = isDiscard ? (p.onArchive ?? p.onIgnore) : p.onArchive;
    if (handler) void runRemoval(confirmTk.id, handler, isDiscard ? "discard" : "archive");
  };

  const onRowExited = (id: string) => {
    capturePos();
    setRows((cur) => cur.filter((x) => x.ticket.id !== id || x.present));
  };

  const renderRow = (row: TaskRow, isOther: boolean) => {
    const tk = row.ticket;
    const doneAt = taskCompletedAt(tk);
    const dur = taskDurationLabel(tk, now);
    const srcTopic = isOther ? p.topicTitles?.get(normalizeTaskTopicId(tk.originTopicId))?.trim() || undefined : undefined;
    const age = tk.status === "ready" && !tk.pendingWorkspaceApply && doneAt !== undefined && displayHours !== null
      ? Math.min(1, Math.max(0, (now - doneAt) / (displayHours * 3_600_000))) : 0;
    const busy = clearingAll || archivingIds.has(tk.id) || discardingId === tk.id;
    const pvSessions = p.computerPreview ? previewsByTicket.get(tk.id) : undefined;
    const hasPv = Boolean(p.computerPreview && pvSessions?.length);
    const selPv = hasPv && p.computerPreview ? resolveCardPreviewSession(p.computerPreview.state, tk.id, pvSessions!) : undefined;
    const pvBase = p.computerPreview ? { ticketId: tk.id, ticketTitle: tk.title, bodyId: `${railId}-preview-${tk.id}`, state: p.computerPreview.state, client: p.computerPreview.client, connected, onStop: p.computerPreview.onStop } : null;
    const selected = p.projectedTicketId === tk.id;
    const cardBtn = (extra?: ReactNode) => (
      <Button type="button" variant="ghost" className="kulo-task-card-button" aria-label={tk.title + t("，查看任务详情", ", view task details")} aria-current={selected ? "true" : undefined} onPress={() => p.onProject(tk.id, tk.title)}>
        <strong className="kulo-task-title" title={tk.title}>{tk.title}</strong>
        {extra}
      </Button>
    );

    return (
      <div className="kulo-task-row" data-ticket-id={tk.id} key={tk.id} {...hoverFocusProps(tk.id, setHoveredId, setFocusedId)}>
        <ContentPresence present={row.present} animateEntry={row.enter && loaded && connected} animateExit={!row.instantExit} onExited={() => onRowExited(tk.id)}>
          <div className="kulo-task-space">
            <Card variant="secondary" className={`kulo-task-card${row.enter ? " kulo-task-enter" : ""}`} data-state={taskIsRecovering(tk) ? "recovering" : tk.status} data-attention={taskNeedsAttention(tk) || undefined} data-selected={selected || undefined} data-has-preview={hasPv || undefined} style={{ "--task-age": age } as CSSProperties}>
              <Card.Content className="kulo-task-card-content">
                {hasPv && pvBase && pvSessions ? (
                  <>
                    <div className="kulo-task-card-head">
                      {cardBtn()}
                      <TaskCardPreviewControls {...pvBase} />
                    </div>
                    <TaskCardComputerPreview {...pvBase} sessions={pvSessions} />
                    <TaskCardFoot preview ticket={tk} sourceTopic={srcTopic} deviceName={selPv?.deviceName} duration={dur} />
                  </>
                ) : (
                  <div className="kulo-task-card-main">
                    {cardBtn(<TaskCardFoot ticket={tk} sourceTopic={srcTopic} duration={dur} />)}
                    {p.onArchive && (
                      <Tooltip delay={350}>
                        <Button type="button" isIconOnly size="sm" variant="ghost" className="kulo-task-archive-button" aria-label={t(`归档任务：${tk.title}`, `Archive task: ${tk.title}`)} isDisabled={!canQueue || busy} isPending={archivingIds.has(tk.id)} onPress={() => handleArchivePress(tk)}>
                          {archivingIds.has(tk.id) ? <Spinner size="sm" color="current" /> : <KuloIcon name="archive" size={16} />}
                        </Button>
                        <Tooltip.Content placement="top">{t("归档", "Archive")}</Tooltip.Content>
                      </Tooltip>
                    )}
                  </div>
                )}
                {tk.status === "failed" && p.onRetry && p.onIgnore && (
                  <div className="kulo-task-card-actions">
                    <TaskFailureActions ticket={tk} connected={connected} canQueueActions={canQueue && !busy} onRetry={(id) => runAction(id, p.onRetry!, false)} onIgnore={(id) => runAction(id, p.onIgnore!, true)} />
                  </div>
                )}
                {(isTicketQuotaPaused(tk) || isTicketRunHealthStuck(tk)) && p.onResumeOverride && (
                  <div className="kulo-task-card-actions">
                    <TaskQuotaActions ticket={tk} providers={p.providers} externalClients={p.externalClients} defaultProvider={p.defaultProvider} defaultModel={p.defaultModel} canQueueActions={canQueue && !busy} onResumeOverride={p.onResumeOverride} onStop={p.onStop ? (id) => runAction(id, p.onStop!, false) : undefined} />
                  </div>
                )}
                {tk.status === "ready" && tk.pendingWorkspaceApply && p.onIgnore && (
                  <div className="kulo-task-card-actions">
                    <Button size="sm" variant="tertiary" isDisabled={!canQueue || busy} isPending={discardingId === tk.id} aria-label={t(`丢弃并关闭任务：${tk.title}`, `Discard and close task: ${tk.title}`)} onPress={() => setConfirm({ kind: "discard", ticket: tk })}>
                      {t("丢弃并关闭", "Discard & close")}
                    </Button>
                  </div>
                )}
              </Card.Content>
            </Card>
          </div>
        </ContentPresence>
      </div>
    );
  };

  const errMsg = actionError ?? p.clearAllError;
  const isEmpty = rendered.length === 0 && orphans.length === 0 && assistantRail.visibleItems.length === 0;
  const onAssistantError = (msg: string | null) => {
    setActionError(msg);
    if (msg === null) p.onClearAllError?.();
  };

  return (
    <div className="kulo-task-rail" data-reduced={reduced || undefined}>
      {errMsg && <p className="kulo-task-rail-error" role="alert">{errMsg}</p>}
      {p.computerPreview && orphans.length > 0 && (
        <div className="kulo-task-preview-orphans">
          {orphans.map(([id, sessions]) => (
            <OrphanComputerPreviewCard key={id} ticketId={id} sessions={sessions} state={p.computerPreview!.state} client={p.computerPreview!.client} connected={connected} onStop={p.computerPreview!.onStop} />
          ))}
        </div>
      )}
      <div className="kulo-task-rail-scroll" ref={scrollRef} tabIndex={-1} onScroll={captureAnchor}>
        <AssistantRailSection state={assistantRail} now={now} hasTasks={rendered.length > 0} connected={connected} onAssistantItemAction={p.onAssistantItemAction} onAssistantDismissAll={p.onAssistantDismissAll} onActionError={onAssistantError} scrollRef={scrollRef} listRef={listRef} />
        <div className="kulo-task-list" ref={listRef}>
          {showGroups ? (
            <>
              {currentRows.length > 0 && <div key="group:current" className="kulo-task-group-header" data-group="current" role="heading" aria-level={3}>{t("当前话题", "Current topic")}</div>}
              {currentRows.map((r) => renderRow(r, false))}
              <div key="group:other" className="kulo-task-group-header" data-group="other" role="heading" aria-level={3}>{t("其他话题", "Other topics")}</div>
              {otherRows.map((r) => renderRow(r, true))}
            </>
          ) : rendered.map((r) => renderRow(r, false))}
        </div>
        {!loaded && isEmpty && <div className="kulo-task-empty" role="status"><Spinner size="sm" aria-label={t("加载任务", "Loading tasks")} /></div>}
        {loaded && isEmpty && <div className="kulo-task-empty"><KuloIcon name="check" size={20} /><span>{t("暂无后台任务", "No background tasks")}</span></div>}
      </div>
      <ConfirmDialog
        open={Boolean(confirmTk)}
        title={isDiscard ? t("丢弃未合入改动并关闭？", "Discard unmerged changes and close?") : t("停止并归档此任务？", "Stop and archive this task?")}
        description={confirmTk
          ? isDiscard
            ? t(`关闭「${confirmTk.title}」将丢弃隔离副本中尚未合入的改动并释放项目写锁。`, `Closing “${confirmTk.title}” will discard unmerged staged changes and release the project write lock.`)
            : t(`「${confirmTk.title}」仍在进行中，归档将先停止任务并删除该卡片。`, `“${confirmTk.title}” is still active. Archiving will stop it and delete this card.`)
          : undefined}
        confirmLabel={isDiscard ? t("丢弃并关闭", "Discard & close") : t("停止并归档", "Stop & archive")}
        status="danger"
        isPending={Boolean(confirmTk && (isDiscard ? discardingId === confirmTk.id : archivingIds.has(confirmTk.id)))}
        isConfirmDisabled={!canQueue || clearingAll || Boolean(isDiscard ? discardingId : confirmTk && archivingIds.has(confirmTk.id))}
        onCancel={() => setConfirm(null)}
        onConfirm={handleConfirm}
      />
    </div>
  );
}
