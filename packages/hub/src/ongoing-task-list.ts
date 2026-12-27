import { AssistantEntry, LiveDoc, type ConversationId, type SubmissionId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { AssistantWatchRule, OngoingTask, OngoingTaskAction, TicketRecord, TopicSummary } from "@kulo/protocol";
import { AssistantDoc, type AssistantDurableState } from "./assistant-state.js";
import { checkBackSlot, checkinSlot, scheduleWarning, ticketSlot } from "./schedule-quiet.js";
import { compact } from "./core/validation.js";
import { extractDisplayMessages } from "./hub-display-projection.js";
import { approvedResumeAt, checkinResumeAt, KuloMainCheckinsDoc, type StoredCheckin } from "./recurring-calendar.js";
import { validPreferenceIds } from "./memory-preferences.js";
import { planProblem, planSources, planVersion, reasonText, watchSources, type PlanAuthority } from "./ongoing-plan.js";
import { KuloRecurringRunsDoc, selectedSteps } from "./recurring-plan.js";
import { KuloStateDoc, isTicketUnfinished } from "./state.js";
import { computeNextRepeatRunAt } from "./ticket-dispatch.js";
import { WorkContinuityDoc, type CheckBackRecord } from "./work-continuity.js";

const sourceNames: Record<string, string> = {
  lark: "飞书", spark: "Spark 邮件", "home-assistant": "智能家居", "macos-notifications": "设备通知", "apple-health": "健康",
};
const outcomes = {
  completed: "已提交检查", silent_ok: "已检查，无变化", skipped_missed: "错过执行时间",
  skipped_paused: "已暂停", skipped_quiet: "安静时段已跳过", failed: "未完成",
};
const fmt = (n: number) => String(n).padStart(2, "0");
function describe(s: StoredCheckin["schedule"]) {
  if (s.kind === "once") return "单次";
  if (s.kind === "interval") return `每 ${s.everySeconds / 60} 分钟`;
  if (s.kind === "cron") return s.expr;
  const days = s.kind === "weekly" ? s.daysOfWeek.map((d) => "周" + "日一二三四五六"[d]).join("、") : "每天";
  return `${days} ${fmt(s.hour)}:${fmt(s.minute)}`;
}
export type RunRef = { cid: ConversationId; requestId: string; submissionId: SubmissionId; taskId?: TaskId };
export interface TaskListHost {
  available?: PlanAuthority; redact(text: string): string; isRelayPending(cid: number, requestId: string): boolean;
}
export interface TaskRow {
  view: OngoingTask; run?: RunRef; checkin?: StoredCheckin; watch?: AssistantWatchRule; ticket?: TicketRecord; checkBack?: CheckBackRecord;
}

async function latest(tx: Tx, cid: ConversationId, requestId: string | undefined, host: TaskListHost, canRead: boolean) {
  if (!requestId) return {};
  const sub = await tx.submissionByRequest(cid, requestId);
  if (!sub) return {};
  if (sub.status === "unanswered") return { outcome: "本次未完成" };
  const run: RunRef = { cid, requestId, submissionId: sub.id };
  if (sub.status === "placed") {
    const live = (await tx.doc(LiveDoc, cid)).run;
    if (live?.inputs.length === 1 && live.inputs[0] === sub.id) run.taskId = live.taskId;
    return { run, outcome: "执行中" };
  }
  if (sub.status === "queued" || host.isRelayPending(cid, requestId)) return { run, outcome: "等待回复" };
  if (!canRead || sub.entry === undefined) return {};
  const answer = sub.type === "input" ? sub.answer : (await tx.submissionByRequest(cid, `acp:${cid}:${requestId}`))?.entry;
  if (!answer) return {};
  const [origin, entry] = await Promise.all([tx.entry(sub.entry), tx.entry(answer)]);
  if (!origin || !entry || !AssistantEntry.is(entry)) return {};
  const text = extractDisplayMessages([origin, entry]).at(-1)?.text;
  return { outcome: text ? "已交付" : "已检查", lastResult: text ? host.redact(text).slice(0, 8_000) : undefined };
}

const owner = (topic?: TopicSummary) => topic?.assistant?.mainBrain?.modelId || topic?.assistant?.defaultModel || "默认助理";
const actions = (view: Pick<OngoingTask, "enabled" | "status" | "archived" | "resumeAt" | "source">, canResume: boolean, canStop: boolean): OngoingTaskAction[] => {
  const out: OngoingTaskAction[] = [];
  if (canStop && view.status !== "stopping") out.push("stop");
  if (view.enabled) out.push("pause");
  else if (canResume && view.status === "paused" && (view.source === "watch" || view.resumeAt)) out.push("resume");
  if (view.status !== "cancelled" && view.status !== "completed" && view.status !== "expired") out.push("cancel");
  out.push(view.archived ? "restore" : "archive");
  return out;
};
const sources = (ids: readonly string[]) => ids.map((id) => sourceNames[id] ?? id);
const eligible = (topic: TopicSummary | undefined) => topic && topic.deletedAt === undefined && !topic.archivedFromRoot;
const hidden = (topic: TopicSummary | undefined, reason?: string) => !eligible(topic) || Boolean(reason && reason !== "owner_paused");
const enabledStatus = (enabled: boolean) => enabled ? "active" as const : "paused" as const;

async function checkinRow(tx: Tx, host: TaskListHost, r: StoredCheckin, topic: TopicSummary | undefined, doc: AssistantDurableState, now: number): Promise<TaskRow> {
  if (r.work) return approvedRow(tx, host, r, topic, doc, now);
  const health = r.domain === "health", auth = planSources(r);
  const invalid = !eligible(topic) || topic!.conversationId !== r.boundConversationId ? "topic_deleted" :
    topic!.archived && !r.independent ? "topic_archived" : await planProblem(tx, topic, r.plan, auth, doc, host.available, r.preferenceIds);
  const canResume = !invalid || invalid === "owner_unavailable" && eligible(topic) &&
    !await planProblem(tx, topic, undefined, auth, doc, host.available, r.preferenceIds);
  const noDetails = health || hidden(topic, invalid);
  const cur = await latest(tx, r.boundConversationId as ConversationId,
    r.lastDeliveredOccurrenceKey && `kulo:main-checkin:${r.lastDeliveredOccurrenceKey}`, host, !noDetails);
  const enabled = r.enabled && !invalid && !r.plan?.cancelledAt;
  const status = cur.run ? r.plan?.stopRequestedAt ? "stopping" : "running" : r.plan?.cancelledAt ? "cancelled" : enabledStatus(enabled);
  const common = { enabled, status, source: "checkin", archived: Boolean(r.plan?.archived),
    resumeAt: !enabled && canResume && !r.plan?.cancelledAt ? checkinResumeAt(r, now) : undefined } as const;
  const opts = actions(common, Boolean(canResume), Boolean(cur.run));
  if (enabled) opts.unshift("reschedule", "skip");
  const reason = invalid ?? r.pausedReason;
  const view: OngoingTask = compact({
    ...common, id: `checkin:${r.id}`, sourceId: r.id, title: health ? "健康检查" : hidden(topic) ? "原话题已删除" : r.title,
    version: planVersion([r.version, r.plan, r.nextRunAt, r.lastRunAt, status, invalid, topic?.assistantRevision, r.lastDeliveredOccurrenceKey]),
    topicId: r.topicId, independent: Boolean(r.independent), owner: owner(topic), actions: opts,
    nextRunAt: enabled ? r.nextRunAt : undefined, trigger: describe(r.schedule),
    timezone: "timezone" in r.schedule ? r.schedule.timezone : undefined,
    rescheduleTime: r.schedule.kind === "daily" || r.schedule.kind === "weekly",
    authorization: sources(auth), delivery: r.delivery === "always" ? "按时交付" : r.delivery === "lark_changes" ? "飞书有变化时提醒" : "按需提醒",
    lastRunAt: r.lastRunAt, lastOutcome: r.lastOutcome === "completed" ? cur.outcome ?? outcomes.completed : r.lastOutcome && outcomes[r.lastOutcome],
    lastResult: cur.lastResult, pauseReason: reason && reasonText[reason],
  });
  return { view, checkin: r, run: cur.run };
}

async function approvedRow(tx: Tx, host: TaskListHost, r: StoredCheckin, topic: TopicSummary | undefined,
  doc: AssistantDurableState, now: number): Promise<TaskRow> {
  const w = r.work!, request = w.request, schedule = r.schedule, plan = r.plan;
  const invalid = !eligible(topic) || topic?.conversationId !== r.boundConversationId ? "topic_deleted" :
    topic.archived ? "topic_archived" : await planProblem(tx, topic, plan, planSources(r), doc);
  const expired = request.expiresAt !== undefined && request.expiresAt <= now;
  const enabled = r.enabled && !invalid && !plan?.cancelledAt && !expired && !w.completed && !w.uncertain && !w.revoked;
  const status: OngoingTask["status"] = plan?.cancelledAt ? "cancelled" : w.completed ? "completed" :
    expired ? "expired" : w.running && enabled ? "running" : enabledStatus(enabled);
  const recurring = schedule.kind !== "once", next = approvedResumeAt(r, now);
  const canResume = status === "paused" && !invalid && !w.uncertain && !w.running && !w.revoked && !!next &&
    (request.expiresAt === undefined || request.expiresAt > next);
  const common = { enabled, status, source: "checkin", archived: Boolean(plan?.archived), resumeAt: canResume ? next : undefined } as const;
  const options = actions(common, canResume, status === "running");
  if (!w.running && !w.uncertain && !w.revoked && (enabled || !invalid && !recurring && !w.latest && status === "paused")) {
    options.unshift("reschedule");
    if (recurring && enabled) options.unshift("skip");
  }
  const latest = w.latest ? (await tx.doc(KuloRecurringRunsDoc)).runs[w.latest] : undefined;
  const lastOutcome = latest?.status === "completed" ? latest.write?.verifiedRevision ? "已核对写入结果" : "已完成" :
    latest?.status === "stopped" ? "本次已停止" : latest && "未完成";
  const st = await tx.doc(KuloStateDoc);
  const owner = selectedSteps(w, r.onceFor ?? r.nextRunAt ?? next ?? latest?.originalAt ?? w.firstAt)
    .map(s => st.workspaceAgents?.[s.memberId]?.name ?? s.memberId).join(" → ");
  const view: OngoingTask = compact({
    ...common, id: "checkin:" + r.id, sourceId: r.id, topicId: r.topicId, independent: false,
    version: planVersion([r.version, plan, r.nextRunAt, r.onceFor, w.running, w.latest, status, invalid]),
    title: invalid === "topic_deleted" ? "原话题已删除" : r.title, owner, actions: options,
    nextRunAt: enabled && !w.running ? r.nextRunAt : undefined,
    trigger: describe(schedule),
    timezone: "timezone" in schedule ? schedule.timezone : undefined,
    authorization: sources(planSources(r)), delivery: request.notify === "failure" ? "失败时提醒" : "按时交付",
    lastRunAt: r.lastRunAt, lastOutcome,
    lastResult: !invalid && latest?.error ? host.redact(latest.error) : undefined,
    pauseReason: invalid ? reasonText[invalid] : plan?.pauseReason,
  });
  return { view, checkin: r };
}

async function watchRow(tx: Tx, host: TaskListHost, r: AssistantWatchRule, topic: TopicSummary | undefined, doc: AssistantDurableState, now: number): Promise<TaskRow> {
  const auth = watchSources(r);
  const invalid = !eligible(topic) ? "topic_deleted" : await planProblem(tx, topic, r.plan, auth, doc, host.available);
  const canResume = !invalid || invalid === "owner_unavailable" && eligible(topic) &&
    !await planProblem(tx, topic, undefined, auth, doc, host.available, r.plan?.preferenceIds);
  const health = auth.includes("apple-health"), paused = r.plan?.pauseReason;
  const last = r.plan?.lastWake;
  const result = last && await latest(tx, last.conversationId as ConversationId, last.requestId, host, !health && !invalid);
  const summary = r.plan?.lastSituationId && doc.items.find((i) => i.situationId === r.plan!.lastSituationId)?.summary;
  const expired = r.status === "expired" || r.expiresAt !== undefined && r.expiresAt <= now;
  const enabled = !invalid && !expired && r.status === "active" && !paused && !r.plan?.cancelledAt;
  const status = result?.run ? r.plan?.stopRequestedAt ? "stopping" : "running" :
    r.plan?.cancelledAt ? "cancelled" : r.status === "triggered" ? "completed" : expired ? "expired" : enabledStatus(enabled);
  const common = { enabled, status, source: "watch", archived: Boolean(r.plan?.archived) } as const;
  const view: OngoingTask = compact({
    ...common, id: `watch:${r.id}`, sourceId: r.id, title: health ? "健康关注" : hidden(topic) ? "原话题已删除" : r.label,
    version: planVersion([r, invalid, status, topic?.assistantRevision]), topicId: r.targetTopicId ?? "root", independent: !health,
    owner: owner(topic), actions: actions(common, Boolean(canResume), Boolean(result?.run)), trigger: health ? "健康数据更新" :
      [r.apps?.join("、"), r.senders?.join("、"), r.keywords?.join("、"), r.condition].filter(Boolean).join(" · ") || "收到新消息",
    authorization: sources(auth), delivery: r.mode === "once" ? "匹配后提醒一次" : "持续关注",
    lastRunAt: r.lastTriggeredAt, lastOutcome: result?.outcome ?? (r.lastTriggeredAt ? "已提醒" : undefined),
    lastResult: health || invalid ? undefined : result?.lastResult ?? (summary && host.redact(summary)),
    pauseReason: invalid ? reasonText[invalid] : paused,
  });
  return { view, watch: r, run: result?.run };
}

async function ticketRow(tx: Tx, host: TaskListHost, t: TicketRecord, topic: TopicSummary | undefined, now: number): Promise<TaskRow> {
  const s = t.schedule!, p = s.plan, timed = t.status === "waiting" && t.waiting?.reason === "time";
  const running = !timed && isTicketUnfinished(t);
  const recurring = Boolean(s.repeatEverySeconds);
  const missing = t.originTopicId && !eligible(topic);
  const invalid = missing ? reasonText.topic_deleted : p?.preferenceIds?.length &&
    !await validPreferenceIds(tx, p.preferenceIds, t.originProjectId ?? undefined) ? reasonText.preference_changed : undefined;
  const cancelled = Boolean(p?.cancelledAt || s.deletedAt);
  const completed = t.status === "closed" || !p?.pauseReason && (t.status === "stopped" || !recurring && ["failed", "ready"].includes(t.status));
  const enabled = !invalid && !cancelled && !completed && !p?.pauseReason && (running || s.nextRunAt != null || t.status === "ready" && recurring);
  const status = t.cleanupPending ? "stopping" : cancelled ? "cancelled" : running ? "running" : completed ? "completed" : enabledStatus(enabled);
  const common = { enabled, status, source: "ticket", archived: Boolean(p?.archived),
    resumeAt: !enabled && !invalid && !cancelled && !completed ? recurring ? computeNextRepeatRunAt(s, now)
      : s.executeAt > now ? s.executeAt : undefined : undefined } as const;
  const opts = actions(common, !invalid && !t.cleanupPending, running);
  if (!invalid && !recurring && timed && status === "paused" && !common.resumeAt) opts.unshift("reschedule");
  if (enabled && timed) {
    opts.unshift("reschedule");
    if (recurring) opts.unshift("skip");
  }
  const view: OngoingTask = compact({
    ...common, id: `ticket:${t.id}`, sourceId: t.id, title: missing ? "原话题已删除" : t.title,
    version: planVersion([t.runEpoch, t.updatedAt, t.status, s, status]), topicId: t.originTopicId,
    independent: false, owner: t.modelOverride ?? t.role, actions: opts, nextRunAt: enabled ? s.nextRunAt ?? undefined : undefined,
    trigger: s.repeatEverySeconds ? `每 ${s.repeatEverySeconds} 秒` : "单次", delivery: "执行任务并回报",
    authorization: [...(t.projectId ? ["工作目录"] : []), ...(t.connectionIds?.length ? ["应用连接"] : [])],
    lastRunAt: t.latestReport?.at, lastOutcome: t.latestReport?.state === "failed" ? "执行失败" : t.latestReport?.state === "ready" ? "已完成" : undefined,
    lastResult: !invalid && t.latestReport?.summary ? host.redact(t.latestReport.summary) : undefined, pauseReason: invalid ?? p?.pauseReason,
  });
  return { view, ticket: t };
}

async function checkBackRow(tx: Tx, host: TaskListHost, cb: CheckBackRecord, topic: TopicSummary | undefined, doc: AssistantDurableState, now: number): Promise<TaskRow> {
  const invalid = !eligible(topic) || topic!.conversationId !== cb.conversationId ? "topic_deleted"
    : topic!.archived ? "topic_archived" : await planProblem(tx, topic, undefined, [], doc, host.available);
  const running = cb.status === "claimed", cancelled = cb.status === "cancelled", completed = cb.status === "completed";
  const enabled = !invalid && !cancelled && !completed && (cb.status === "pending" || running);
  const status: OngoingTask["status"] = cancelled ? "cancelled" : completed ? "completed" : running ? "running" : enabledStatus(enabled);
  const resumeAt = status === "paused" && !invalid && cb.dueAt > now ? cb.dueAt : undefined;
  const common = { enabled, status, source: "checkin", archived: Boolean(cb.archived), resumeAt } as const;
  const opts = actions(running ? { ...common, enabled: false } : common, Boolean(resumeAt), false);
  if (!running && !invalid && (status === "active" || status === "paused")) opts.unshift("reschedule");
  const view: OngoingTask = compact({
    ...common, id: `checkback:${cb.id}`, sourceId: cb.id, title: invalid === "topic_deleted" ? "原话题已删除" : host.redact(cb.title),
    version: planVersion([cb.revision, cb.generation, cb.dueAt, cb.status, cb.archived, cb.pauseReason, cb.pausedUntil, status, invalid, topic?.assistantRevision]),
    topicId: cb.topicId, independent: false, owner: owner(topic), actions: opts,
    nextRunAt: status === "active" ? cb.dueAt : undefined, trigger: "单次复查",
    authorization: [], delivery: "到期复查",
    lastRunAt: cb.claimedAt, lastOutcome: cb.lastOutcome ? host.redact(cb.lastOutcome) : (completed ? "已完成" : undefined),
    pauseReason: invalid ? reasonText[invalid] : cb.pauseReason,
  });
  return { view, checkBack: cb };
}

export async function taskRows(tx: Tx, host: TaskListHost, now: number, id?: string): Promise<TaskRow[]> {
  const [st, doc, checks, continuity] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(KuloMainCheckinsDoc), tx.doc(WorkContinuityDoc),
  ]);
  const rows: TaskRow[] = [];
  for (const r of Object.values(checks.checkins)) if (!id || id === `checkin:${r.id}`) {
    rows.push(await checkinRow(tx, host, r, st.topics?.[r.topicId], doc, now));
  }
  for (const cb of Object.values(continuity.checkBacks ?? {})) if (!id || id === `checkback:${cb.id}`) {
    rows.push(await checkBackRow(tx, host, cb, st.topics?.[cb.topicId], doc, now));
  }
  for (const r of doc.watchRules ?? []) if (!id || id === `watch:${r.id}`) {
    rows.push(await watchRow(tx, host, r, st.topics?.[r.targetTopicId ?? "root"], doc, now));
  }
  for (const t of Object.values(st.tickets)) if (t.schedule && (!t.schedule.deletedAt || t.schedule.plan?.cancelledAt) && (!id || id === `ticket:${t.id}`)) {
    rows.push(await ticketRow(tx, host, t, st.topics?.[t.originTopicId ?? "root"], now));
  }
  for (const row of rows) {
    const slot = row.checkin ? checkinSlot(row.checkin) : row.ticket ? ticketSlot(row.ticket.schedule)
      : row.checkBack ? checkBackSlot(row.checkBack, continuity.goals[row.checkBack.goalId]?.userWords) : undefined;
    const warning = row.view.enabled && scheduleWarning(doc.quietHours, slot);
    if (warning) row.view.quietWarning = warning;
    const until = (row.checkin?.plan ?? row.watch?.plan ?? row.ticket?.schedule?.plan ?? row.checkBack)?.pausedUntil;
    if (!until || row.view.status !== "paused") continue;
    row.view.pausedUntil = until;
    if (row.view.pauseReason === reasonText.owner_paused) row.view.pauseReason = "暂停至 " + new Date(until).toLocaleString("zh-CN");
  }
  return rows;
}
