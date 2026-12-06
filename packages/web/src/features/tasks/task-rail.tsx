import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Button, Card, Spinner } from "@heroui/react";
import type * as P from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { translate, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { ContentPresence, useReducedContentMotion } from "../chat/use-content-motion";
import * as Pv from "../computer-preview/computer-preview-card";
import * as Asst from "./assistant-rail-section";
import { TaskQuotaActions, type ResumeModelScope, type TicketResumeOverrideAction } from "./quota-resume-popover";
import { TaskFailureActions, TipIconButton, type TicketAction as Act } from "./task-failure-actions";
import * as M from "./task-model";
import { useTaskClock } from "./use-task-clock";
import "./task-rail.css";

type Tk = P.TicketCardView;
const TONE_ICONS = { fail: "error", ask: "help", done: "check", wait: "schedule" } as const;
const EMPTY: P.AssistantItemView[] = [];
const norm = M.normalizeTaskTopicId;
const tid = (n: HTMLElement) => n.dataset.ticketId!;
const rect = (n: Element) => n.getBoundingClientRect();
const idKey = (xs: readonly { id: string }[]) => xs.map((x) => x.id).join("|");
const sameRow = (a: M.TaskRow, b?: M.TaskRow) => b && a.ticket === b.ticket && a.present === b.present && a.enter === b.enter && a.instantExit === b.instantExit;

function pinOrder(prev: readonly M.TaskRow[], want: readonly Tk[], pinned: M.IdSet) {
  const out = [...want];
  prev.forEach(({ ticket: { id } }, i) => {
    const cur = pinned.has(id) ? out.findIndex((tk) => tk.id === id) : -1;
    if (cur >= 0) out.splice(Math.min(i, out.length - 1), 0, out.splice(cur, 1)[0]!);
  });
  return out;
}

function Foot({ tk, src, dev, dur, pv }: { tk: Tk; src?: string; dev?: string; dur?: string; pv?: boolean }) {
  const lbl = M.isWaitingUser(tk) ? translate("待确认", "Needs confirmation") : M.taskStatusLabel(tk);
  const tone = M.taskRailTone(tk);
  const subs = tk.subagentSummary?.running ?? 0;
  const Tag = pv ? "div" : "span";
  const sep = (txt?: string, noTip?: boolean) => txt && <><span className="kulo-task-device-sep" aria-hidden="true">·</span><span className="kulo-task-device-name" title={noTip ? undefined : txt}>{txt}</span></>;
  return (
    <Tag className={`kulo-task-card-foot${pv ? " kulo-task-card-preview-foot" : ""}`}>
      <span className="kulo-task-card-status-group">
        <span className="kulo-task-status" data-tone={tone} title={lbl}>
          {tone === "run" ? <span className="kulo-task-run-dot" aria-hidden="true" /> : <KuloIcon name={TONE_ICONS[tone]} size={13} />}
          <span className="kulo-task-status-label">{lbl}</span>
        </span>
        {sep(src)}{sep(subs > 0 ? translate(`${subs} 队友运行中`, `${subs} teammates active`) : undefined, true)}{sep(dev)}
      </span>
      {dur && <span className="kulo-task-time">{dur}</span>}
    </Tag>
  );
}

type RailProps = ResumeModelScope & {
  tickets: Tk[]; activeTopicId?: string; topicTitles?: ReadonlyMap<string, string>;
  assistantItems?: P.AssistantItemView[]; onAssistantItemAction?: Asst.AssistantItemActionHandler;
  onAssistantDismissAll?: Asst.AssistantDismissAllHandler; projectedTicketId?: string;
  onProject: (id: string, title?: string) => void;
  onRetry?: Act; onIgnore?: Act; onArchive?: Act; onStop?: Act;
  onResumeOverride?: TicketResumeOverrideAction; clearingAll?: boolean; clearAllError?: string | null;
  onClearAllError?: () => void; scrollContainerRef?: RefObject<HTMLDivElement | null>;
  completedTaskDisplayHours?: 1 | 3 | 6 | null; connected?: boolean; canQueueActions?: boolean;
  loaded?: boolean; snapshotVersion?: number; computerPreview?: Pv.ComputerPreviewBinding;
};

export function KuloTaskRail(p: RailProps) {
  const { connected: conn = true, canQueueActions: canQ = conn, loaded = true, clearingAll: clr = false, completedTaskDisplayHours: hrs = 3, snapshotVersion: ver = 0, tickets, computerPreview: pv } = p;
  const { t } = useI18n();
  const railId = useId();
  const now = useTaskClock();
  const asst = Asst.useAssistantRailState(p.assistantItems ?? EMPTY, now);
  const [hov, setHov] = useState<string>();
  const [foc, setFoc] = useState<string>();
  const [dlg, setDlg] = useState<{ kind: "discard" | "archiveActive"; ticket: Tk } | null>(null);
  const [rmMap, setRm] = useState<Record<string, "archive" | "discard">>({});
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const topic = p.activeTopicId === undefined ? undefined : norm(p.activeTopicId);
  const vis = useMemo(() => M.visibleTaskCards(tickets, now, hrs, M.idSet([hov, foc, p.projectedTicketId])), [tickets, now, hrs, hov, foc, p.projectedTicketId]);
  const grp = topic === undefined ? undefined : M.groupVisibleTaskCards(vis, topic);
  const [rows, setRows] = useState<M.TaskRow[]>(() => (grp ? [...grp.current, ...grp.other] : vis).map((ticket) => ({ ticket, present: true, enter: false })));
  const isCur = (r: M.TaskRow) => norm(r.ticket.originTopicId) === topic;
  const [curRows, othRows] = topic === undefined ? [rows, []] : [rows.filter(isCur), rows.filter((r) => !isCur(r))];
  const multi = topic !== undefined && othRows.length > 0;
  const view = multi ? [...curRows, ...othRows] : rows;

  const ownSc = useRef<HTMLDivElement>(null);
  const scRef = p.scrollContainerRef ?? ownSc;
  const listRef = useRef<HTMLDivElement>(null);
  const flip = useRef({
    rows: view, pos: new Map<string, number>(), anims: new Map<string, Animation>(), known: new Set(tickets.map((tk) => tk.id)),
    base: ver, topic, snap: null as string | null, status: new Map(tickets.map((tk) => [tk.id, tk.status])),
    timers: new Map<string, number>(), anchor: null as { id: string; top: number } | null,
  });
  flip.current.rows = view;
  const reduced = useReducedContentMotion();

  const els = () => [...(listRef.current?.querySelectorAll<HTMLElement>(".kulo-task-row[data-ticket-id]") ?? [])];
  const snapPos = (ns = els()) => (flip.current.pos = new Map(ns.map((n) => [tid(n), n.offsetTop])));
  const scTop = () => (scRef.current && scRef.current.scrollTop >= 4 ? rect(scRef.current).top : null);
  const mark = (ns = els()) => {
    const top = scTop();
    const first = top !== null ? ns.find((n) => rect(n).bottom > top) : undefined;
    flip.current.anchor = first ? { id: tid(first), top: rect(first).top - top! } : null;
  };

  useLayoutEffect(() => {
    const st = flip.current;
    const ch = st.topic !== topic;
    st.topic = topic;
    const reset = st.base !== ver || ch || !loaded || !conn || document.hidden;
    st.base = ver;
    if (ch) st.anchor = null;
    const fresh = new Set<string>();
    const bs = new Map<string, P.TicketStatus>();
    for (const { id, status } of tickets) {
      if (!reset && !st.known.has(id)) fresh.add(id);
      st.known.add(id);
      bs.set(id, status);
      const prev = st.status.get(id);
      if (!reset && !reduced && status === "ready" && prev && prev !== "ready" && !st.timers.has(id)) {
        st.timers.set(id, window.setTimeout(() => {
          st.timers.delete(id);
          setTick((n) => n + 1);
        }, 450));
      }
    }
    for (const [id, tm] of st.timers) if (reset || reduced || bs.get(id) !== "ready") {
      clearTimeout(tm);
      st.timers.delete(id);
    }
    st.status = bs;
    const pin = M.idSet([hov, foc, ...st.timers.keys()]);
    const ordered = grp
      ? (ch ? [...grp.current, ...grp.other] : [grp.current, grp.other].flatMap((g, k) => pinOrder(st.rows.filter((r) => isCur(r) === !k), g, pin)))
      : pinOrder(st.rows, vis, pin);
    if (reset || st.snap !== null) st.snap = idKey(ordered);
    const vTop = scTop();
    const off = new Set(vTop === null ? [] : els().filter((n) => rect(n).bottom <= vTop).map(tid));
    setRows((prev) => {
      const next = M.reconcileTaskRows(ch ? prev.filter((r) => r.present) : prev, ordered, fresh)
        .map((r) => ({ ...r, instantExit: !r.present && (reset || off.has(r.ticket.id)) }));
      return next.length === prev.length && next.every((r, i) => sameRow(r, prev[i])) ? prev : next;
    });
  }, [tickets, vis, topic, loaded, conn, ver, reduced, hov, foc, tick]);

  const lKey = (multi ? `${curRows.length}|${othRows.length}|` : "") + view.map((r) => `${r.ticket.id}:${r.present}`).join("|");
  useLayoutEffect(() => {
    const st = flip.current;
    const sc = scRef.current;
    if (!listRef.current || !sc) return;
    const ns = els();
    if (sc.scrollTop > 4 && st.anchor) {
      const el = ns.find((n) => tid(n) === st.anchor!.id);
      if (el) sc.scrollTop += rect(el).top - rect(sc).top - st.anchor.top;
    }
    const canMove = st.snap === null && !reduced && !document.hidden && conn && loaded && sc.scrollTop < 4;
    for (const n of ns) {
      const id = tid(n);
      const pTop = canMove ? st.pos.get(id) : undefined;
      const tf = pTop !== undefined ? getComputedStyle(n).transform : "none";
      st.anims.get(id)?.cancel();
      st.anims.delete(id);
      if (pTop === undefined || !n.animate) continue;
      const dy = pTop + (tf === "none" ? 0 : new DOMMatrixReadOnly(tf).m42) - n.offsetTop;
      if (Math.abs(dy) <= 0.5) continue;
      const a = n.animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }], { duration: 260, easing: "cubic-bezier(.25,.46,.45,.94)" });
      st.anims.set(id, a);
      a.finished.then(() => st.anims.get(id) === a && st.anims.delete(id), () => {});
    }
    snapPos(ns);
    mark(ns);
    if (view.every((r) => r.present) && idKey(view.map((r) => r.ticket)) === st.snap) st.snap = null;
  }, [lKey, topic, reduced, loaded, conn, ver]);

  const cTk = dlg ? vis.find((tk) => tk.id === dlg.ticket.id) ?? null : null;
  const onErr = (m: string | null) => {
    setErr(m);
    if (m === null) p.onClearAllError?.();
  };
  useEffect(() => () => {
    flip.current.timers.forEach(clearTimeout);
    flip.current.anims.forEach((a) => a.cancel());
  }, []);
  useEffect(() => { if (dlg && !cTk) setDlg(null); }, [dlg, cTk]);
  useEffect(() => { if (!vis.length && !clr) onErr(null); }, [vis.length, clr, p.onClearAllError]);

  const run = async (id: string, fn: Act, isRem: boolean) => {
    const idx = Math.max(0, flip.current.rows.findIndex((r) => r.ticket.id === id));
    await fn(id);
    M.focusLater(() => {
      const ns = els();
      const alive = ns.filter((r) => !r.querySelector("[inert]"));
      const row = isRem ? alive[Math.min(idx, alive.length - 1)] : ns.find((r) => tid(r) === id);
      return row?.querySelector(".kulo-task-card-button") ?? scRef.current;
    });
  };
  const act = (fn?: Act, rem = false) => fn && ((id: string) => run(id, fn, rem));
  const discBusy = Object.values(rmMap).includes("discard");
  const rm = (id: string, fn: Act, kind: "archive" | "discard") => {
    if (!canQ || clr || (kind === "archive" ? Boolean(rmMap[id]) : discBusy)) return;
    setRm((m) => ({ ...m, [id]: kind }));
    const fb = kind === "archive" ? t("归档任务失败，请重试。", "Failed to archive task. Try again.") : t("关闭任务失败，请重试。", "Failed to close task. Try again.");
    void M.runGuarded(() => run(id, fn, true), onErr, fb, () => setRm(({ [id]: _, ...rest }) => rest));
  };
  const onArch = (tk: Tk) => {
    if (!p.onArchive || !canQ || clr || rmMap[tk.id]) return;
    if (M.isPendingMerge(tk)) setDlg({ kind: "discard", ticket: tk });
    else if (M.isTaskUnfinished(tk)) setDlg({ kind: "archiveActive", ticket: tk });
    else rm(tk.id, p.onArchive, "archive");
  };

  const pvMap = new Map<string, P.ComputerPreviewSessionView[]>();
  for (const s of pv?.state.sessions ?? []) (pvMap.get(s.ticketId) ?? pvMap.set(s.ticketId, []).get(s.ticketId)!).push(s);
  const orph = [...pvMap.entries()].filter(([id]) => !view.some((r) => r.ticket.id === id));
  const disc = dlg?.kind === "discard";
  const remKey = disc ? "discard" : "archive";
  const cPend = Boolean(cTk && rmMap[cTk.id] === remKey);
  const discLbl = t("丢弃并关闭", "Discard & close");
  const cCopy = cTk && (disc
    ? [t("丢弃未合入改动并关闭？", "Discard unmerged changes and close?"), t(`关闭「${cTk.title}」将丢弃隔离副本中尚未合入的改动并释放项目写锁。`, `Closing “${cTk.title}” will discard unmerged staged changes and release the project write lock.`), discLbl]
    : [t("停止并归档此任务？", "Stop and archive this task?"), t(`「${cTk.title}」仍在进行中，归档将先停止任务并删除该卡片。`, `“${cTk.title}” is still active. Archiving will stop it and delete this card.`), t("停止并归档", "Stop & archive")]);
  const pvCtx = pv ? { state: pv.state, client: pv.client, connected: conn, onStop: pv.onStop } : null;

  const renderRow = (row: M.TaskRow, isOther: boolean) => {
    const { ticket: tk } = row;
    const { id, title } = tk;
    const done = M.taskCompletedAt(tk);
    const src = isOther ? p.topicTitles?.get(norm(tk.originTopicId))?.trim() || undefined : undefined;
    const age = tk.status === "ready" && !tk.pendingWorkspaceApply && done !== undefined && hrs !== null ? Math.min(1, Math.max(0, (now - done) / (hrs * 3_600_000))) : 0;
    const rem = rmMap[id];
    const ok = canQ && !clr && !rem;
    const sel = p.projectedTicketId === id;
    const pvs = pvCtx ? pvMap.get(id) : undefined;
    const pvb = pvCtx && pvs ? { ...pvCtx, ticketId: id, ticketTitle: title, bodyId: `${railId}-preview-${id}` } : null;
    const spv = pvs && Pv.resolveCardPreviewSession(pvCtx!.state, id, pvs);
    const foot = <Foot tk={tk} src={src} dur={M.taskDurationLabel(tk, now)} pv={Boolean(pvb)} dev={spv?.deviceName} />;
    const btn = (extra?: ReactNode) => (
      <Button variant="ghost" className="kulo-task-card-button" aria-current={sel || undefined} aria-label={title + t("，查看任务详情", ", view task details")} onPress={() => p.onProject(id, title)}>
        <strong className="kulo-task-title" title={title}>{title}</strong>{extra}
      </Button>
    );
    const head = pvb ? (
      <>
        <div className="kulo-task-card-head">{btn()}<Pv.TaskCardPreviewControls {...pvb} /></div>
        <Pv.TaskCardComputerPreview {...pvb} sessions={pvs!} />
        {foot}
      </>
    ) : (
      <div className="kulo-task-card-main">
        {btn(foot)}
        {p.onArchive && <TipIconButton cls="kulo-task-archive-button" icon="archive" tip={t("归档", "Archive")} label={M.labelFor("归档任务：", "Archive task: ", title)} dis={!ok} pend={rem === "archive"} onPress={() => onArch(tk)} />}
      </div>
    );
    return (
      <div className="kulo-task-row" data-ticket-id={id} key={id} {...M.hoverFocusProps(id, setHov, setFoc)}>
        <ContentPresence present={row.present} animateEntry={row.enter && loaded && conn} animateExit={!row.instantExit} onExited={() => {
          snapPos();
          setRows((cur) => cur.filter((x) => x.ticket.id !== id || x.present));
        }}>
          <div className="kulo-task-space">
            <Card
              variant="secondary" className={`kulo-task-card${row.enter ? " kulo-task-enter" : ""}`} data-state={M.taskIsRecovering(tk) ? "recovering" : tk.status}
              data-attention={M.taskNeedsAttention(tk) || undefined} data-selected={sel || undefined} data-has-preview={Boolean(pvb) || undefined} style={{ "--task-age": age } as CSSProperties}
            >
              <Card.Content className="kulo-task-card-content">
                {head}
                {tk.status === "failed" && p.onRetry && p.onIgnore && <TaskFailureActions ticket={tk} canQueueActions={ok} onRetry={act(p.onRetry)!} onIgnore={act(p.onIgnore, true)!} className="px-4 pb-3" />}
                {p.onResumeOverride && <TaskQuotaActions {...p} onResumeOverride={p.onResumeOverride} ticket={tk} canQueueActions={ok} onStop={act(p.onStop)} className="px-4 pb-3" />}
                {M.isPendingMerge(tk) && p.onIgnore && (
                  <div className="px-4 pb-3"><Button size="sm" variant="tertiary" isDisabled={!ok} isPending={rem === "discard"} aria-label={M.labelFor("丢弃并关闭任务：", "Discard and close task: ", title)} onPress={() => setDlg({ kind: "discard", ticket: tk })}>{discLbl}</Button></div>
                )}
              </Card.Content>
            </Card>
          </div>
        </ContentPresence>
      </div>
    );
  };

  const errText = err ?? p.clearAllError;
  const isEmpty = !view.length && !orph.length && !asst.visibleItems.length;
  const grpHdr = (g: "current" | "other", zh: string, en: string) => <div key={`group:${g}`} className="kulo-task-group-header" data-group={g} role="heading" aria-level={3}>{t(zh, en)}</div>;
  return (
    <div className="kulo-task-rail" data-reduced={reduced || undefined}>
      {errText && <p className="kulo-task-rail-error" role="alert">{errText}</p>}
      {pvCtx && orph.length > 0 && <div className="kulo-task-preview-orphans">{orph.map(([id, sessions]) => <Pv.OrphanComputerPreviewCard key={id} ticketId={id} sessions={sessions} {...pvCtx} />)}</div>}
      <div className="kulo-task-rail-scroll" ref={scRef} tabIndex={-1} onScroll={() => mark()}>
        <Asst.AssistantRailSection {...p} state={asst} now={now} hasTasks={view.length > 0} connected={conn} scrollRef={scRef} listRef={listRef} onActionError={onErr} />
        <div className="kulo-task-list" ref={listRef}>
          {multi && curRows.length > 0 && grpHdr("current", "当前话题", "Current topic")}
          {curRows.map((r) => renderRow(r, false))}
          {multi && grpHdr("other", "其他话题", "Other topics")}
          {multi && othRows.map((r) => renderRow(r, true))}
        </div>
        {isEmpty && <div className="flex flex-col items-center justify-center gap-2 py-12 text-sm text-muted" role={!loaded ? "status" : undefined}>
          {loaded ? <><KuloIcon name="check" size={20} /><span>{t("暂无后台任务", "No background tasks")}</span></> : <Spinner size="sm" aria-label={t("加载任务", "Loading tasks")} />}
        </div>}
      </div>
      <ConfirmDialog open={Boolean(cCopy)} title={cCopy?.[0] ?? ""} description={cCopy?.[1]} confirmLabel={cCopy?.[2] ?? ""} status="danger"
        isPending={cPend} isConfirmDisabled={!canQ || clr || (disc ? discBusy : cPend)} onCancel={() => setDlg(null)} onConfirm={() => {
          const fn = cTk && (disc ? (p.onArchive ?? p.onIgnore) : p.onArchive);
          setDlg(null);
          if (fn) rm(cTk.id, fn, remKey);
        }} />
    </div>
  );
}
