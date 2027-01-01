import type { Context } from "@earendil-works/chord/context";
import { ToolResultEntry, type EntryRecord, type TaskRuntime } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { assertExactWorkerAccess } from "./agent-routing.js";
import { requireConfirmedWorkerModel, WorkerModelError } from "./worker-model.js";
import { assertWorkerStagedCwd } from "./worker-model-runtime.js";
import { submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch } from "./chat-control.js";
import { compact } from "./core/validation.js";
import { shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { nativeMemoryScope, nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { buildExternalAgentRunRequest, reconcileConsumedResumeState } from "./prompts/external-agent.js";
import { formatExternalPermissionMessage } from "./prompts/events-and-jobs.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { isWorkerRelayOriginCurrent, matchesWorkerRelayRun } from "./scheduler-relay.js";
import { hasNonResumableWorker } from "./ticket-handoff.js";
import { isWorkerProjectGrantCurrent, matchesWorkerProjectGrant, matchesWorkerReceiptEpoch, workerSessionScope } from "./worker-project-scope.js";
import { spillOversizedReport } from "./report-overflow.js";
import type { WorkerTicketTaskDependencies, WorkerTicketTaskInput, WorkerTicketTaskState } from "./scheduler.js";
import { nativeSearchEvidence, sanitizeSearchSources } from "./search-sources.js";
import { KuloSettingsDoc } from "./settings.js";
import { type KuloDurableState, KuloStateDoc, WorkerRelayEntry } from "./state.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { appendTicketOutwardAction } from "./task-recovery.js";
import { applyQuotaPauseInTx, isTicketClosed } from "./ticket-card-view.js";
import { assertExternalRunMatch, evaluateInScopeWorkerPermission, isLegacyCodexQuestion } from "./ticket-dispatch.js";
import { currentReviewSource } from "./ticket-review-source.js";
import { classifyQuotaPauseFromExternalFailure } from "./ticket-quota-pause.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import type { KuloUploadStore } from "./uploads.js";
import { adaptExternalCandidateReport } from "./work-verification.js";
import { currentAssignments } from "./execution-wait-guard.js";

export interface ExternalTicketTelemetry {
  ticketId: string; envId: string; runEpoch: number; sessionId?: string;
  contextUsage?: P.ExternalAgentContextUsage; activeSessionMode?: string;
}

type WorkerRuntime = TaskRuntime<WorkerTicketTaskInput, WorkerTicketTaskState, null, object>;
type TxArg = Parameters<Parameters<WorkerRuntime["commit"]>[0]>[0];
type PhaseRet = ReturnType<Parameters<WorkerRuntime["commit"]>[0]>;
const TERMINAL_EXT = new Set(["completed", "failed", "cancelled", "uncertain"]);
const isRemoteT = (deps: WorkerTicketTaskDependencies, t: Readonly<P.TicketRecord>) => Boolean(deps.remoteAgents?.isRemoteTicket(t));
const reqExt = (deps: WorkerTicketTaskDependencies, t: Readonly<P.TicketRecord>, req: P.ExternalAgentRequest, ctx?: Context) =>
  isRemoteT(deps, t) ? deps.remoteAgents!.request(req, ctx) : deps.envManager.requestExternalAgent(t.envId, req);
const PHASE_LABELS: Partial<Record<P.WorkerExecutionPhase, string>> = {
  investigating: "正在排查分析…", editing: "正在编辑修改…", verifying: "正在运行验证…",
  responding: "正在整理回复…", waiting_permission: "等待客户端授权…",
};
export const ABORTED = { status: "terminal", outcome: { status: "aborted" } } as const;
export const COMPLETED = { status: "terminal", outcome: { status: "completed", result: null } } as const;
export const runPhase = (checkpoint: WorkerTicketTaskState) => ({ status: "running" as const, checkpoint });
export const sleepPhase = (until: number, checkpoint: WorkerTicketTaskState) => ({ status: "sleeping" as const, until, checkpoint });
const eqJ = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const stripExp = (exp: NonNullable<NonNullable<P.TicketRecord["externalExecution"]>["explicitReadyReport"]>) => {
  const { runEpoch: _re, version: _ver, ...rest } = exp;
  return rest;
};
function blockedWorker(cur: P.TicketRecord, now: number, summary = "执行设备或目录访问权限已变更，请确认授权后重新派单。") {
  cur.latestReport = { state: "blocked", summary, question: summary, at: now };
  cur.waiting = { reason: "user", since: now, detail: summary };
  return runPhase({ phase: "deliver_report" });
}
type Ticket = Readonly<P.TicketRecord>;
const memoryChanged = "记忆权限已变更，请重新派单。";
const reviewChanged = "评审材料无法获取或授权已变更，请检查原任务后重新派单。";
const hasExpiredContext = async (rt: WorkerRuntime, ctx: Context, t: Ticket) =>
  t.externalExecution?.sessionScope && t.externalExecution.memoryScope !== await nativeMemoryScope(rt, ctx);
const sameRun = (live: Ticket | undefined, t: Ticket): live is Ticket =>
  Boolean(live && !isTicketClosed(live) && matchesWorkerRelayRun(live, t)
    && (live.workspaceEpoch ?? 0) === (t.workspaceEpoch ?? 0)
    && eqJ(live.externalExecution?.modelRequirement, t.externalExecution?.modelRequirement)
    && live.externalExecution?.clientId === t.externalExecution?.clientId);
async function grantValid(rt: WorkerRuntime, ctx: Context, t: Ticket, state?: Readonly<KuloDurableState>) {
  if (t.memberExecution) {
    const current = state ?? await rt.snapshot(KuloStateDoc, ctx);
    if (!current || !memberTicketInScope(current, t)) return false;
  }
  return t.externalExecution?.binding.envId === t.envId && (t.projectId === undefined || matchesWorkerProjectGrant(await rt.snapshot(KuloProjectsDoc, ctx), t));
}
function sameWorkerResponse(t: Ticket, res: P.ExternalAgentResponse): res is Extract<P.ExternalAgentResponse, { type: "run" }> {
  const ext = t.externalExecution;
  return res.type === "run" && !!ext && res.run.id === ext.runId && res.run.taskId === t.id
    && res.run.runEpoch === t.runEpoch && res.run.kind === ext.binding.kind && matchesWorkerReceiptEpoch(t, res.run);
}
async function checkExecutionModel(rt: WorkerRuntime, ctx: Context, deps: WorkerTicketTaskDependencies, t: Ticket) {
  if (!t.delegation && t.externalExecution?.modelRequirement === undefined) return;
  assertExactWorkerAccess(t, await rt.snapshot(KuloSettingsDoc, ctx), deps.envManager.getEnvDescriptor(t.envId));
}
async function readActiveRun(rt: WorkerRuntime, ctx: Context, deps: WorkerTicketTaskDependencies, t: Ticket) {
  const state = await rt.snapshot(KuloStateDoc, ctx), live = state?.tickets[t.id];
  if (!sameRun(live, t) || !await grantValid(rt, ctx, live, state) || await hasExpiredContext(rt, ctx, live)) throw new Error("外部任务的执行资格已改变。");
  await checkExecutionModel(rt, ctx, deps, live);
  return live;
}
const commitLive = (rt: WorkerRuntime, ctx: Context, t: Ticket, fn: (live: P.TicketRecord, tx: TxArg) => PhaseRet,
  phase: "starting" | "unsent" | "active" = "active") =>
  rt.commit(async (tx) => {
    const state = await tx.doc(KuloStateDoc), live = state.tickets[t.id];
    if (!sameRun(live, t)) return ABORTED;
    // Only a launch known not to have left the Hub can release this reservation.
    // Otherwise settlement must still cancel the exact run on its device.
    if (phase === "unsent") {
      delete live.externalExecution?.runId;
      delete live.delegation?.admission;
    }
    if (live.memberExecution && state.workspaceAgents?.[live.memberExecution.memberId]?.enabled === false) {
      return blockedWorker(live, rt.now(), "执行成员已停用，请启用后重试。");
    }
    if (live.externalExecution?.binding.envId !== live.envId || !await isWorkerProjectGrantCurrent(tx, live)) {
      const project = live.projectId ? (await tx.doc(KuloProjectsDoc)).projects[live.projectId] : undefined;
      if (project && (project.workspaceEpoch ?? 0) !== (live.workspaceEpoch ?? 0)) return ABORTED;
      return blockedWorker(live, rt.now());
    }
    if (phase !== "starting" && live.externalExecution.sessionScope && live.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx)) {
      return blockedWorker(live, rt.now(), memoryChanged);
    }
    return fn(live, tx);
  }, ctx);

async function stopForModel(rt: WorkerRuntime, ctx: Context, deps: WorkerTicketTaskDependencies, t: Ticket, err: unknown) {
  if (!(err instanceof WorkerModelError)) throw err;
  return blockIncompatibleRun(rt, ctx, deps, t, err.message);
}

async function blockIncompatibleRun(rt: WorkerRuntime, ctx: Context, deps: WorkerTicketTaskDependencies, t: Ticket, reason: string) {
  const runId = t.externalExecution?.runId;
  // Normal settlement cancels and closes the execution through prepareTicketRelease.
  if (!deps.prepareTicketRelease && runId && (isRemoteT(deps, t) || deps.envManager.getEnvDescriptor(t.envId)?.online)) {
    await reqExt(deps, t, { operation: "cancel", runId }, ctx).catch(() => {
      console.warn("[KuloHub] Cannot confirm cancellation of unverified worker");
    });
  }
  return commitLive(rt, ctx, t, async (cur) => {
    const e = cur.externalExecution!;
    delete e.confirmedModelId;
    delete e.explicitReadyReport;
    delete e.pendingPermissions;
    delete e.pendingClarifications;
    delete e.sessionId;
    return blockedWorker(cur, rt.now(), reason);
  });
}

export function sanitizeExternalSessionMode(rawMode: string | undefined, redact?: (v: string) => string): string | undefined {
  if (typeof rawMode !== "string") return undefined;
  return P.redactSensitiveText(redact ? redact(rawMode) : rawMode).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 128) || undefined;
}

export class ExternalTelemetryCache {
  readonly #entries = new Map<string, ExternalTicketTelemetry>();

  update(inc: ExternalTicketTelemetry, redact?: (v: string) => string) {
    const usage = inc.contextUsage ? P.normalizeExternalContextUsage(inc.contextUsage) : undefined;
    const mode = sanitizeExternalSessionMode(inc.activeSessionMode, redact);
    const prev = this.#entries.get(inc.ticketId);
    if (!usage && !mode) return { changed: false, current: prev };
    const stale = prev && (inc.runEpoch < prev.runEpoch || (inc.runEpoch === prev.runEpoch && (inc.envId !== prev.envId || (prev.sessionId && inc.sessionId && inc.sessionId !== prev.sessionId))));
    if (stale) return { changed: false, current: prev };
    const sameEp = Boolean(prev && prev.runEpoch === inc.runEpoch);
    const prevU = sameEp ? prev?.contextUsage : undefined;
    const next = compact({
      ticketId: inc.ticketId, envId: inc.envId, runEpoch: inc.runEpoch,
      sessionId: inc.sessionId ?? (sameEp ? prev?.sessionId : undefined),
      contextUsage: usage && (!prevU || usage.updatedAt >= prevU.updatedAt) ? usage : prevU,
      activeSessionMode: mode ?? (sameEp ? prev?.activeSessionMode : undefined),
    });
    const changed = !prev || !eqJ(prev, next);
    if (changed) this.#entries.set(inc.ticketId, next);
    return { changed, current: changed ? next : prev };
  }

  get(ticketId: string, exp: { envId: string; runEpoch: number; sessionId?: string }) {
    const e = this.#entries.get(ticketId);
    if (!e || e.envId !== exp.envId || e.runEpoch !== exp.runEpoch || (!e.contextUsage && !e.activeSessionMode)) {
      return undefined;
    }
    if (exp.sessionId && e.sessionId && e.sessionId !== exp.sessionId) return undefined;
    return compact({ contextUsage: e.contextUsage ? { ...e.contextUsage } : undefined, activeSessionMode: e.activeSessionMode });
  }

  clear(ticketId: string) { this.#entries.delete(ticketId); }
}

const isHeartbeat = (ev: P.ExternalAgentRuntimeEvent) =>
  ev.type === "state" && /^(?:Thinking|Reasoning|Executing|Working|Running tool)\.\.\.$/.test(ev.text);

export function collectSearchEvidence(entries: readonly EntryRecord[]) {
  const evidence = entries.flatMap((entry) => {
    const msg = entry.model?.[0], native = nativeSearchEvidence(msg);
    if (native.sources.length) {
      return [{ sources: native.sources, searchSuggestions: native.searchSuggestions.join("\n") }];
    }
    if (!ToolResultEntry.is(entry) || msg?.role !== "toolResult" || msg.isError || (msg.toolName !== "web_search" && msg.toolName !== "web_fetch")) {
      return [];
    }
    return [msg.details as { sources?: unknown; searchSuggestions?: unknown } | undefined];
  });
  return { evidence, availableSources: sanitizeSearchSources(evidence.flatMap((d) => sanitizeSearchSources(d?.sources))) };
}

export function resolveRelayEventTools(
  stagedDiff: P.StagedWorkspaceDiffSummary | undefined, boardId: string | undefined, r: Readonly<P.WorkerReportRecord>,
): string[] {
  return [
    ...(stagedDiff ? ["kulo_inspect_staged_diff", "kulo_apply_staged_changes"] : []),
    ...(boardId ? ["kulo_task_board"] : []),
    ...(r.attachments?.length ? ["kulo_inspect_asset", "kulo_publish_asset"] : r.overflowAsset ? ["kulo_inspect_asset"] : []),
    ...(r.state === "failed" || r.state === "blocked" ? ["kulo_inspect"] : []),
    ...(r.state === "blocked" ? ["kulo_ticket_ask_user"] : []),
  ];
}

function collectRunFieldUpdates(ext: NonNullable<P.TicketRecord["externalExecution"]>, run: Readonly<P.ExternalAgentRun>) {
  const nextSeq = Math.max(0, run.nextSequence - 1);
  const updates: Array<[keyof typeof ext, unknown]> = [];
  const check = <K extends keyof typeof ext>(k: K, v: (typeof ext)[K], cond: boolean) => {
    if (cond) updates.push([k, v]);
  };
  check("confirmedModelId", run.confirmedModelId, Boolean(run.confirmedModelId && ext.confirmedModelId !== run.confirmedModelId));
  check("sessionId", run.sessionId, ext.sessionId !== run.sessionId);
  check("lastSequence", nextSeq, ext.lastSequence === undefined || nextSeq > ext.lastSequence);
  check("pendingClarifications", run.clarifications ?? [], !eqJ(ext.pendingClarifications ?? [], run.clarifications ?? []));
  check("pendingPermissions", run.permissions, !eqJ(ext.pendingPermissions ?? [], run.permissions));
  check("stagedCwd", run.stagedCwd, Boolean(run.stagedCwd && ext.stagedCwd !== run.stagedCwd));
  check("stagedDiff", run.stagedDiff, Boolean(run.stagedDiff && !eqJ(ext.stagedDiff, run.stagedDiff)));
  check("phase", run.phase, Boolean(run.phase && ext.phase !== run.phase));
  check("touchedFiles", run.touchedFiles ? [...run.touchedFiles] : undefined, Boolean(run.touchedFiles?.length && !eqJ(ext.touchedFiles ?? [], run.touchedFiles)));
  check("uncertainReason", run.uncertainReason, Boolean(run.uncertainReason && ext.uncertainReason !== run.uncertainReason));
  check("readOnlyViolation", run.readOnlyViolation, Boolean(run.readOnlyViolation && !eqJ(ext.readOnlyViolation, run.readOnlyViolation)));
  return updates;
}

const isRunUnchanged = (ext: NonNullable<P.TicketRecord["externalExecution"]>, run: Readonly<P.ExternalAgentRun>, remoteWaiting = false) =>
  !TERMINAL_EXT.has(run.state) && !remoteWaiting && !run.events.length && !run.permissions.length && !run.clarifications?.length && !collectRunFieldUpdates(ext, run).length;

function emitTelemetry(deps: WorkerTicketTaskDependencies, t: Readonly<P.TicketRecord>, runEpoch: number, run: Readonly<P.ExternalAgentRun>) {
  if (!run.contextUsage && !run.activeSessionMode) return;
  deps.onExternalTelemetry?.(compact({
    ticketId: t.id, envId: t.envId, runEpoch, sessionId: run.sessionId ?? t.externalExecution?.sessionId,
    contextUsage: run.contextUsage, activeSessionMode: run.activeSessionMode,
  }));
}

function prepareCompletedReports(
  t: Readonly<P.TicketRecord>, runEpoch: number, run: Readonly<P.ExternalAgentRun>,
  uploads: KuloUploadStore, redact: (v: string) => string, now: number,
) {
  if (run.state !== "completed") return {};
  const exp = t.externalExecution?.explicitReadyReport?.runEpoch === runEpoch ? t.externalExecution.explicitReadyReport : undefined;
  const spill = (version: number, report: P.WorkerReportRecord) => spillOversizedReport({
    uploads, ticketId: t.id, runEpoch, version, ownerConversationId: t.workerConversationId, originConversationId: t.originConversationId, report,
  });
  const adapted = !exp && !t.waiting ? adaptExternalCandidateReport(run, redact, now) : undefined;
  return {
    adaptedCandidate: adapted ? { ...adapted, report: spill(0, adapted.report) } : undefined,
    backfilledExplicitReady: exp && !exp.deliverable && !exp.overflowAsset && run.text.trim().length > 0
      ? spill(exp.version, compact({ state: exp.state, summary: exp.summary, deliverable: redact(run.text), attachments: exp.attachments, at: exp.at }))
      : undefined,
  };
}

export function applyExternalRunSnapshotToTicket(
  live: P.TicketRecord, run: Readonly<P.ExternalAgentRun>, runEpoch: number, redact: (v: string) => string,
): void {
  const ext = live.externalExecution!;
  if (run.taskId !== live.id || run.runEpoch !== live.runEpoch || run.runEpoch !== runEpoch || !matchesWorkerReceiptEpoch(live, run)) {
    return;
  }
  if (ext.sessionId && run.sessionId && run.sessionId !== ext.sessionId) return;
  requireConfirmedWorkerModel(live, run);
  assertWorkerStagedCwd(live, run.stagedCwd);
  const updates = collectRunFieldUpdates(ext, run);
  for (const [k, v] of updates) (ext as unknown as Record<string, unknown>)[k] = v;
  if (ext.userPromptedPermissions?.length) {
    const activePermIds = new Set(run.permissions.map((p) => p.id));
    const pruned = ext.userPromptedPermissions.filter((id) => activePermIds.has(id));
    if (pruned.length !== ext.userPromptedPermissions.length) {
      ext.userPromptedPermissions = pruned.length ? pruned : undefined;
    }
  }
  let wrote = TERMINAL_EXT.has(run.state) || updates.length > 0;
  if (run.events.length) {
    wrote = true;
    ext.lastActivityAt = Math.max(ext.lastActivityAt ?? 0, ...run.events.map((e) => e.at));
    const nonMsg = run.events.filter((ev) => ev.type !== "message").sort((a, b) => a.sequence - b.sequence);
    if (nonMsg.length) {
      const merged = [...(ext.recentEvents ?? [])];
      const seen = new Set(merged.map((ev) => ev.sequence));
      for (const ev of nonMsg) {
        if (seen.has(ev.sequence)) continue;
        if (ev.type === "tool") {
          for (const label of P.detectOutwardShellCommandsFromToolText(ev.text)) appendTicketOutwardAction(live, { runEpoch, kind: "external_bash", label, at: ev.at });
        }
        const entry = { sequence: ev.sequence, at: ev.at, type: ev.type, text: redact(ev.text).slice(0, 500) };
        const last = merged.at(-1);
        if (last && isHeartbeat(ev) && isHeartbeat(last) && last.text === ev.text) merged[merged.length - 1] = entry;
        else merged.push(entry);
        seen.add(ev.sequence);
      }
      ext.recentEvents = merged.slice(-30);
    }
  }
  if (wrote) {
    if (run.contextUsage) {
      const norm = P.normalizeExternalContextUsage(run.contextUsage);
      if (norm && (!ext.contextUsage || norm.updatedAt >= ext.contextUsage.updatedAt)) {
        ext.contextUsage = norm;
      }
    }
    const mode = sanitizeExternalSessionMode(run.activeSessionMode, redact);
    if (mode) ext.activeSessionMode = mode;
  }
}

function updateProgressReport(live: P.TicketRecord, run: Readonly<P.ExternalAgentRun>, runEpoch: number, redact: (v: string) => string, now: number) {
  const ext = live.externalExecution!;
  const exp = ext.explicitReadyReport?.runEpoch === runEpoch ? ext.explicitReadyReport : undefined;
  if (!(run.events.length || run.permissions.length) || exp || (live.latestReport && live.latestReport.state !== "progress")) {
    return;
  }
  const latestTool = [...(ext.recentEvents ?? [])].reverse().find((ev) => ev.type === "tool");
  const phase = run.phase ?? ext.phase;
  const raw = run.permissions[0]?.title ?? (run.text.trim() ? run.text.slice(-1200) : latestTool?.text ?? (phase && PHASE_LABELS[phase]) ?? "客户端正在执行。");
  live.updatedAt = now;
  live.latestReport = { state: "progress", at: now, summary: redact(raw) };
}

function settleTerminalRun(
  live: P.TicketRecord, run: Readonly<P.ExternalAgentRun>, runEpoch: number,
  adaptedCandidate: ReturnType<typeof prepareCompletedReports>["adaptedCandidate"],
  backfilledReady: P.WorkerReportRecord | undefined,
  redact: (v: string) => string, now: number, isRemote = false,
): boolean {
  if (isRemote && run.state === "waiting" && run.error) {
    const detail = redact(run.error);
    live.latestReport = { state: "blocked", summary: detail, question: detail, at: now };
    live.waiting = { reason: "user", since: now, detail };
    return true;
  }
  if (!TERMINAL_EXT.has(run.state)) return false;
  const ext = live.externalExecution!;
  if (ext.interruptPending && live.wakePending && live.resumePrompt) {
    live.latestReport = { state: "progress", summary: "已中断上一轮执行，正在继续新指令。", at: now };
    return true;
  }
  const exp = ext.explicitReadyReport?.runEpoch === runEpoch ? ext.explicitReadyReport : undefined;
  const roVio = run.readOnlyViolation ?? ext.readOnlyViolation;
  const withVio = (base: P.WorkerReportRecord): P.WorkerReportRecord => (roVio ? { ...base, readOnlyViolation: roVio } : base);
  const quotaPause = run.state === "failed" ? classifyQuotaPauseFromExternalFailure({ ticket: live, error: run.error, redact, now }) : undefined;

  if (quotaPause) {
    applyQuotaPauseInTx(live, quotaPause, now);
    live.latestReport = withVio(live.latestReport!);
  } else if (run.state === "completed") {
    if (live.waiting || (live.latestReport && (live.latestReport.state === "blocked" || live.latestReport.state === "failed"))) {
      if (live.latestReport) live.latestReport = withVio(live.latestReport);
    } else if (exp) {
      const preserved = stripExp(exp);
      live.latestReport = withVio(
        !preserved.deliverable && !preserved.overflowAsset && backfilledReady
          ? compact({ ...preserved, deliverable: backfilledReady.deliverable, overflowAsset: backfilledReady.overflowAsset }) : preserved,
      );
    } else if (live.executionRoute?.kind === "own" && live.executionRoute.waitForMembers &&
        !run.text.trim() && !run.error && !run.uncertainReason && !roVio) {
      // A normal end_turn after kulo_work(wait) yields to the scheduler. An
      // empty response here is expected and needs no user confirmation.
      live.latestReport = { state: "progress", summary: "等待成员完成分工。", at: now };
    } else {
      const cand = adaptedCandidate ?? adaptExternalCandidateReport(run, redact, now);
      live.latestReport = withVio(cand.report);
      if (cand.kind === "unverified_blocked") {
        live.waiting = { reason: "user", since: now, detail: cand.waitingDetail };
      }
    }
  } else if (run.state === "uncertain" && run.sessionId && hasNonResumableWorker(live)) {
    const detail = "客户端不支持恢复原会话。请先核查已有结果，再决定是否另行派单。";
    live.latestReport = withVio({ state: "blocked", at: now, summary: redact(run.error || "执行结果尚未核实。"), question: detail });
    live.waiting = { reason: "user", since: now, detail };
  } else if (run.state === "uncertain" && run.uncertainReason === "timeout" && Boolean(run.sessionId)) {
    const sec = Math.max(1, Math.round((now - (live.startedRunningAt ?? live.createdAt)) / 1000));
    const diff = run.stagedDiff ?? ext.stagedDiff;
    const cnt = diff?.hasChanges ? `+${diff.added.length} 新增 / ~${diff.modified.length} 修改 / -${diff.deleted.length} 删除` : undefined;
    live.latestReport = withVio({
      state: "blocked", at: now,
      summary: `外部智能体运行约 ${sec} 秒后超时，执行进度尚未核实。${cnt ? `已记录的暂存区改动（${cnt}）。` : ""}`,
      question: "任务超时，尚未确认能否恢复原会话。要先核查已有结果、尝试继续，还是停止？",
    });
    live.waiting = { reason: "user", since: now, detail: live.latestReport.question };
  } else if (run.state === "failed" && live.agentAssignment?.source === "orchestrator") {
    live.latestReport = withVio({ state: "failed", summary: redact(run.error || "外部智能体执行失败。"), at: now });
  } else {
    const q = run.state === "failed"
      ? `具体原因：${redact(run.error || "客户端未返回失败原因")}\n请按错误原因恢复指定客户端后，再决定是否重试；不会自动改派其他智能体。`
      : "请检查原会话后决定是否继续；未自动重发任务。";
    live.latestReport = withVio({ state: "blocked", summary: redact(run.error || `客户端状态：${run.state}`), question: q, at: now });
    live.waiting = { reason: "user", since: now, detail: q };
  }
  return true;
}

const DETERMINISTIC_PRELAUNCH_RE =
  /Previous execution cleanup is pending|Another task owns write access|Workspace requires a current project directory grant|Workspace overlaps protected data|Workspace changed|Project directory unauthorized|Directory grant changed|Grant is stale|Execution scope changed|Requires explicit project authorization|Binding belongs to another device|Unsupported external agent|External agent is read-only|Staged workspace requires a project|Directory identity changed/i;

function mergeRunSnapshotEvents(prev: Readonly<P.ExternalAgentRun>, next: Readonly<P.ExternalAgentRun>): P.ExternalAgentRun {
  const evBySeq = new Map<number, P.ExternalAgentRuntimeEvent>();
  for (const ev of prev.events) evBySeq.set(ev.sequence, ev);
  for (const ev of next.events) evBySeq.set(ev.sequence, ev);
  return { ...next, events: [...evBySeq.values()].sort((a, b) => a.sequence - b.sequence) };
}

export async function startExternalWorkerRun(
  deps: WorkerTicketTaskDependencies, t: Readonly<P.TicketRecord>, input: Readonly<WorkerTicketTaskInput>, rt: WorkerRuntime, ctx: Context,
) {
  const ext = t.externalExecution!;
  const runId = `kulo:external:${t.id}:${input.runEpoch}`;
  const scope = workerSessionScope(t);
  if (t.delegation?.admission?.runEpoch === input.runEpoch && t.runEpoch === input.runEpoch && !isTicketClosed(t)) {
    return commitLive(rt, ctx, t, async (live) => live.externalExecution?.runId === runId && live.delegation?.admission?.runId === runId
      ? runPhase({ phase: "external_wait" }) : blockedWorker(live, rt.now(), "上一次执行的接单记录不完整，请先核实状态。"));
  }
  if (input.runEpoch !== t.runEpoch || isTicketClosed(t)) return rt.commit(async () => ABORTED, ctx);
  if (!await grantValid(rt, ctx, t)) return commitLive(rt, ctx, t, async (cur) => blockedWorker(cur, rt.now()));
  try { await checkExecutionModel(rt, ctx, deps, t); }
  catch (err) { return stopForModel(rt, ctx, deps, t, err); }
  const memoryScope = await nativeMemoryScope(rt, ctx);
  const consumedPrompt = input.promptOverride == null ? t.resumePrompt : undefined;
  const consumedAtts = [...(t.resumeAttachmentIds ?? [])];
  const followUp = input.promptOverride ?? t.resumePrompt;
  const isResuming = Boolean(input.runEpoch > 1 && deps.connectionScopeCurrent?.(t) !== false && ext.memoryScope === memoryScope && ext.sessionScope === scope && ext.sessionId
    && (ext.workspaceEpoch ?? 0) === (t.workspaceEpoch ?? 0)
    && ext.binding.capabilities?.resume !== false && P.isSupportedExternalAgentKind(ext.binding.kind) && followUp?.trim());
  if (!isResuming && input.runEpoch > 1 && t.executionRoute) {
    const st = await rt.snapshot(KuloStateDoc, ctx);
    const revising = t.executionRoute.kind === "assignment" && t.executionRoute.history?.at(-1)?.outcome === "revise";
    if (revising || st && currentAssignments(st, t).length) {
      return commitLive(rt, ctx, t, async cur => blockedWorker(cur, rt.now(), "无法恢复原执行会话，请核对已有工作和连接后继续。"));
    }
  }
  const attIds = [...new Set([...(input.attachmentIds ?? []), ...(!isResuming ? (t.inputAttachmentIds ?? []) : []), ...consumedAtts])];
  let materialized: import("./prompts/external-agent.js").MaterializedExternalAttachment[];
  try {
    const selected = t.executionRoute?.kind === "assignment" ? t.executionRoute.inputs : undefined;
    if (selected?.length && isRemoteT(deps, t)) throw new WorkerModelError(409, "execution_input_unavailable", "无法隔离上游成果。");
    if (attIds.length && isRemoteT(deps, t)) {
      materialized = attIds.flatMap((id) => {
        const loaded = deps.uploads.getUpload(id);
        if (!loaded || loaded.record.internalOnly) return [];
        return [compact({
          id: loaded.record.id, name: loaded.record.name, mimeType: loaded.record.mimeType,
          path: loaded.filePath, size: loaded.record.size, sha256: loaded.record.sha256,
        })];
      });
    } else {
      materialized = (attIds.length || selected?.length) && deps.materializeExternalAttachments ? await deps.materializeExternalAttachments(t, attIds, ctx) : [];
      if (selected?.some(i => !materialized.some(f => f.id === i.ref && f.source?.task_id === i.taskId))) {
        throw new WorkerModelError(409, "execution_input_unavailable", "上游成果无法完整读取，需要复核。");
      }
    }
  } catch (err) {
    if (!(err instanceof WorkerModelError)) throw err;
    return stopForModel(rt, ctx, deps, t, err);
  }
  const projMeta = t.projectId && deps.getProjectMeta ? await deps.getProjectMeta(t.projectId, ctx).catch(() => undefined) : undefined;
  // A member's authorized habits are already part of the assignment.
  // Sharing a project does not authorize private history or a topic digest.
  const projectMemory = !t.memberExecution && t.projectId;
  const recalled = !isResuming && projectMemory && deps.recallExternalMemory ? await deps.recallExternalMemory(t, ctx).catch(() => undefined) : undefined;
  const collab = !isResuming && deps.prepareWorkerCollaborationContext ? await deps.prepareWorkerCollaborationContext(t, ctx).catch((err) => {
    console.warn("[KuloHub] Worker context unavailable", err instanceof ProjectError ? err.code : "worker_context_error");
    return undefined;
  }) : undefined;
  if (t.reviewTicketId && !isResuming && !collab?.reviewContext) {
    return commitLive(rt, ctx, t, async (cur) => blockedWorker(cur, rt.now(), reviewChanged));
  }
  if (collab?.reviewMaterialized?.length) {
    materialized = [...materialized, ...collab.reviewMaterialized];
  }
  const [livingSummary, skillBundlePaths, selectedTools, capFlags] = await Promise.all([
    projectMemory ? deps.getLivingSummary?.({ topicId: t.originTopicId, projectId: projectMemory }, ctx).catch(() => undefined) : undefined,
    deps.getSkillBundlePaths?.(t, ctx).catch(() => undefined),
    deps.resolveEnabledMcpTools?.(t, ctx).catch(() => undefined),
    deps.getCapabilityFlags?.(t, ctx).catch(() => undefined),
  ]);
  // A missing operation grant must never turn a fetch-only tool into a full one.
  const enabledMcpTools = deps.getCapabilityFlags && !capFlags ? selectedTools?.filter(name => name !== "kulo_web") : selectedTools;
  const envDesc = deps.envManager.getEnvDescriptor(t.envId);
  const runReq = buildExternalAgentRunRequest(compact({
    ticket: t, runEpoch: input.runEpoch, runId, isResumingNativeSession: isResuming, followUpText: followUp,
    projectName: projMeta?.name, recalledMemory: recalled, boardContext: collab?.boardContext, reviewContext: collab?.reviewContext,
    materialized, localEnvId: deps.envManager.localEnvId, hasConnections: Boolean(deps.hasTicketConnections?.(t)),
    memoryEnabled: Boolean(projectMemory && deps.isExternalMemoryEnabled?.()),
    memoryMode: t.memberExecution ? "none" : deps.getExternalMemoryMode ? (t.projectId ? deps.getExternalMemoryMode() : "none") : undefined,
    envCapabilities: envDesc?.capabilities,
    livingSummary, skillBundlePaths, enabledMcpTools, kuloWebFetchOnly: capFlags?.kuloWebFetchOnly,
    browserPoolEnabled: capFlags?.browserPoolEnabled,
    desktopEnabled: capFlags?.desktopEnabled,
    androidAvailable: capFlags?.androidAvailable,
    fallbackCwd: envDesc?.rootDir || "/",
  }));
  if (t.projectId && envDesc?.capabilities?.includes(P.WORKSPACE_CHECKPOINT_CAPABILITY)) {
    runReq.workspaceEpoch = t.workspaceEpoch ?? 0;
    if (t.checkpointParentRequestId) runReq.checkpointParentRequestId = t.checkpointParentRequestId;
  }
  if (!isResuming && t.projectId && t.workspaceEpoch) {
    const event = (await rt.snapshot(KuloProjectsDoc, ctx))?.projects[t.projectId]?.workspaceRestored;
    if (event?.workspaceEpoch === t.workspaceEpoch) {
      runReq.prompt = `${JSON.stringify(event)}\nRe-read the affected files and verify earlier conclusions again.\n${runReq.prompt}`;
    }
  }
  let granted = false;
  await commitLive(rt, ctx, t, async (cur, tx) => {
    if (cur.status !== "running") return ABORTED;
    if (memoryScope !== await nativeMemoryScopeInTx(tx)) return blockedWorker(cur, rt.now(), memoryChanged);
    if (cur.reviewTicketId || t.reviewTicketId) {
      try { await currentReviewSource(tx, t); }
      catch (err) {
        if (!(err instanceof ProjectError)) throw err;
        return blockedWorker(cur, rt.now(), reviewChanged);
      }
    }
    const ce = cur.externalExecution!;
    if (ce.modelRequirement || cur.delegation) {
      try { assertExactWorkerAccess(cur, await tx.doc(KuloSettingsDoc), deps.envManager.getEnvDescriptor(cur.envId)); }
      catch (err) {
        if (!(err instanceof WorkerModelError)) throw err;
        return blockedWorker(cur, rt.now(), err.message);
      }
    }
    delete ce.confirmedModelId;
    if (!isResuming) delete ce.sessionId;
    if (memoryScope) ce.memoryScope = memoryScope;
    else delete ce.memoryScope;
    ce.sessionScope = scope;
    if (runReq.workspaceEpoch !== undefined) ce.workspaceEpoch = runReq.workspaceEpoch;
    else delete ce.workspaceEpoch;
    ce.runId = runId;
    if (cur.delegation) cur.delegation.admission = { runEpoch: cur.runEpoch, runId, sentAt: rt.now() };
    granted = true;
    ce.notifiedPermissions = [];
    delete ce.userPromptedPermissions;
    delete ce.lastSequence;
    delete ce.phase;
    delete ce.pendingPermissions;
    delete ce.pendingClarifications;
    delete ce.uncertainReason;
    delete ce.readOnlyViolation;
    ce.lastActivityAt = rt.now();
    return runPhase({ phase: "external_wait" });
  }, "starting");
  if (!granted) return;
  const launched = { ...t, externalExecution: { ...ext, runId, workspaceEpoch: runReq.workspaceEpoch } };
  let sent = false;
  try {
    if (!recalled && enabledMcpTools?.includes("kulo_tool_output_read")) await deps.outputBoundary?.(launched, "begin");
    // Preparing the output scope can yield while the owner disables this member.
    if ((await readActiveRun(rt, ctx, deps, launched)).status !== "running") {
      await deps.outputBoundary?.(launched, "discard");
      return;
    }
    if (isResuming && deps.connectionScopeCurrent?.(launched) === false) {
      await deps.outputBoundary?.(launched, "discard");
      return commitLive(rt, ctx, launched, async cur => {
        delete cur.externalExecution!.sessionId;
        cur.latestReport = { state: "failed", summary: "连接授权已更改，未恢复原执行会话。", at: rt.now() };
        return runPhase({ phase: "deliver_report" });
      }, "unsent");
    }
    sent = true;
    const res = await reqExt(deps, launched, runReq, ctx);
    if (res.type === "run" && !matchesWorkerReceiptEpoch(launched, res.run)) return;
    const run = assertExternalRunMatch(res, runId, launched, input.runEpoch, "客户端未返回匹配的任务执行标识。", true);
    await checkExecutionModel(rt, ctx, deps, launched);
    const starting = ext.modelRequirement && !run.confirmedModelId;
    assertWorkerStagedCwd(launched, run.stagedCwd);
    if (!starting) emitTelemetry(deps, t, input.runEpoch, run);
    await commitLive(rt, ctx, launched, async (live) => {
      if (live.status === "running") {
        const le = live.externalExecution!;
        le.runId = run.id;
        if (run.confirmedModelId) le.confirmedModelId = run.confirmedModelId;
        if (!starting) le.sessionId = run.sessionId;
        assertWorkerStagedCwd(live, run.stagedCwd);
        if (run.stagedCwd) le.stagedCwd = run.stagedCwd;
        le.lastActivityAt = rt.now();
        if (live.delegation?.admission?.runId === run.id) live.delegation.admission.acceptedAt ??= rt.now();
        reconcileConsumedResumeState(live, consumedPrompt, consumedAtts);
      }
      return runPhase({ phase: "external_wait" });
    });
  } catch (err) {
    await deps.outputBoundary?.(launched, "discard");
    if (!sent) return commitLive(rt, ctx, launched, async live => blockedWorker(live, rt.now(),
      err instanceof WorkerModelError ? err.message : "外部任务未发送，请核对执行成员和授权后重试。"), "unsent");
    if (err instanceof WorkerModelError) return stopForModel(rt, ctx, deps, launched, err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = deps.redact?.(rawMsg) ?? "客户端接收状态待核对。";
    const deterministicReject = DETERMINISTIC_PRELAUNCH_RE.test(rawMsg);
    await commitLive(rt, ctx, launched, async (live) => {
      if (live.status === "running") {
        if (deterministicReject) {
          delete live.externalExecution?.runId;
          if (live.agentAssignment?.source === "orchestrator") {
            live.latestReport = { state: "failed", summary: msg, at: rt.now() };
          } else {
            const q = `具体原因：${msg}\n请按错误原因处理后再决定是否重试；不会自动改派其他智能体。`;
            live.latestReport = { state: "blocked", summary: msg, question: q, at: rt.now() };
            live.waiting = { reason: "user", since: rt.now(), detail: q };
          }
          return runPhase({ phase: "deliver_report" });
        }
        live.latestReport = { state: "progress", summary: msg, at: rt.now() };
      }
      return sleepPhase(rt.now() + 1000, { phase: "external_wait" });
    });
  }
}

export async function pollExternalWorkerRun(
  deps: WorkerTicketTaskDependencies, input: Readonly<WorkerTicketTaskInput>, failuresSoFar: number, rt: WorkerRuntime, ctx: Context,
) {
  if (ctx.abortSignal?.aborted) {
    await rt.commit(async () => ABORTED, ctx);
    return;
  }
  const redact = (v: string) => deps.redact?.(v) ?? v;
  const state = await rt.snapshot(KuloStateDoc, ctx), t = state?.tickets[input.ticketId];
  if (!t || t.runEpoch !== input.runEpoch || isTicketClosed(t)) {
    await rt.commit(async () => ABORTED, ctx);
    return;
  }
  const ext = t.externalExecution;
  if (!ext?.runId) throw new Error("外部任务缺少已持久化的执行标识。");
  if (!await grantValid(rt, ctx, t, state)) return commitLive(rt, ctx, t, async (cur) => blockedWorker(cur, rt.now()));
  if (await hasExpiredContext(rt, ctx, t)) return commitLive(rt, ctx, t, async (cur) => blockedWorker(cur, rt.now(), memoryChanged));
  if (!isRemoteT(deps, t) && (!deps.envManager.getEnvDescriptor(t.envId)?.online || deps.envManager.getConnectionState?.(t.envId) === "reconnecting")) {
    await rt.commit(async () => sleepPhase(rt.now() + 750, { phase: "external_wait" }), ctx);
    return;
  }
  try { await checkExecutionModel(rt, ctx, deps, t); }
  catch (err) { return stopForModel(rt, ctx, deps, t, err); }
  const remote = isRemoteT(deps, t);
  let sawDelta = false;
  let notifyWaiter: (() => void) | undefined;
  let lastDeltaSeq = 0;
  const matchesDelta = (delta: P.ExternalAgentStreamDelta) => {
    if (delta.envId !== t.envId || delta.runId !== ext.runId || delta.taskId !== t.id || delta.runEpoch !== input.runEpoch) return false;
    if (delta.sequence <= lastDeltaSeq || !matchesWorkerReceiptEpoch(t, delta)) return false;
    lastDeltaSeq = delta.sequence;
    return true;
  };
  const onDelta = (delta: P.ExternalAgentStreamDelta) => {
    if (!matchesDelta(delta)) return;
    if (!ext.modelRequirement) deps.onExternalStreamDelta?.(delta);
    if (delta.event && !delta.state && ext.lastSequence !== undefined && delta.event.sequence <= ext.lastSequence) return;
    sawDelta = true;
    notifyWaiter?.();
  };
  const subscribeDelta = remote ? deps.remoteAgents?.onStreamDelta : deps.envManager.onExternalAgentStreamDelta?.bind(deps.envManager);
  const offInspectDelta = typeof subscribeDelta === "function" ? subscribeDelta(onDelta) : undefined;
  try {
    const res = await reqExt(deps, t, { operation: "inspect", runId: ext.runId, afterSequence: ext.lastSequence }, ctx);
    if (res.type !== "run") throw new Error("外部任务状态无效。");
    if (!matchesWorkerReceiptEpoch(t, res.run)) {
      offInspectDelta?.();
      return commitLive(rt, ctx, t, async live => failuresSoFar < 5
        ? sleepPhase(rt.now() + 750, { phase: "external_wait", failures: failuresSoFar + 1 })
        : blockedWorker(live, rt.now(), "执行设备未返回当前工作区的回执，请核对后重试。"));
    }
    let activeT = await readActiveRun(rt, ctx, deps, t);
    let run = assertExternalRunMatch(res, ext.runId, activeT, input.runEpoch, "外部任务执行归属不匹配。", true);
    assertWorkerStagedCwd(activeT, run.stagedCwd);
    if (ext.modelRequirement && !run.confirmedModelId) {
      offInspectDelta?.();
      return rt.commit(async () => sleepPhase(rt.now() + 750, { phase: "external_wait" }), ctx);
    }
    if (run.pendingReports?.length && deps.consumeExternalPendingReports) {
      const ackIds = await deps.consumeExternalPendingReports(activeT, run.pendingReports, ctx);
      if (ackIds.length) {
        await readActiveRun(rt, ctx, deps, t);
        const ref = await reqExt(deps, activeT, {
          operation: "inspect", runId: ext.runId, afterSequence: Math.max(ext.lastSequence ?? 0, run.nextSequence - 1), ackReportIds: ackIds,
        }, ctx);
        if (sameWorkerResponse(activeT, ref)) {
          requireConfirmedWorkerModel(activeT, ref.run);
          const evBySeq = new Map<number, P.ExternalAgentRuntimeEvent>();
          for (const ev of run.events) evBySeq.set(ev.sequence, ev);
          for (const ev of ref.run.events) evBySeq.set(ev.sequence, ev);
          run = { ...ref.run, events: [...evBySeq.values()].sort((a, b) => a.sequence - b.sequence) };
        }
        activeT = await readActiveRun(rt, ctx, deps, t);
      }
    }
    if (run.latestQuota) deps.onExternalAgentQuota?.(ext.binding, run.latestQuota);
    emitTelemetry(deps, t, input.runEpoch, run);
    const admission = activeT.delegation?.admission;
    const remoteWaiting = remote && run.state === "waiting" && Boolean(run.error);
    if ((!admission || admission.acceptedAt) && isRunUnchanged(activeT.externalExecution!, run, remoteWaiting)) {
      if (sawDelta) {
        offInspectDelta?.();
        return rt.commit(async () => sleepPhase(rt.now(), { phase: "external_wait" }), ctx);
      }
      if (typeof subscribeDelta !== "function") {
        return rt.sleepUntil(rt.now() + 750, { phase: "external_wait" }, ctx);
      }
      const aborted = await new Promise<boolean>((res) => {
        if (ctx.abortSignal?.aborted) return res(true);
        let done = false;
        let offTimer: (() => void) | undefined;
        const finish = (ab: boolean) => {
          if (done) return;
          done = true;
          notifyWaiter = undefined;
          offTimer?.();
          ctx.abortSignal?.removeEventListener("abort", onAbort);
          res(ab);
        };
        notifyWaiter = () => finish(false);
        const onAbort = () => finish(true);
        ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
        if (sawDelta) return finish(false);
        offTimer = rt.setTimer(() => finish(false), 750);
      });
      offInspectDelta?.();
      return rt.commit(async () => (aborted ? ABORTED : sleepPhase(rt.now(), { phase: "external_wait" })), ctx);
    }
    offInspectDelta?.();
    if (run.permissions.length) {
      const caps = deps.envManager.getEnvDescriptor(activeT.envId)?.capabilities;
      if (run.permissions.some((p) => isLegacyCodexQuestion(run.kind, caps, p))) {
        return blockIncompatibleRun(rt, ctx, deps, activeT, "执行设备不支持回答 Codex 提问。请升级该设备的 Kulo 后再继续任务。");
      }
      const cfgSnap = await rt.snapshot(KuloSettingsDoc, ctx);
      const effTrust = P.resolveEffectiveExecutionMode({
        hubTrustMode: cfgSnap?.executor?.executionTrustMode ?? "sandboxed",
        descriptor: deps.envManager.getEnvDescriptor(activeT.envId),
        isLocal: activeT.envId === deps.envManager.localEnvId,
      });
      for (const p of [...run.permissions]) {
        const autoChoice = evaluateInScopeWorkerPermission(activeT, p, effTrust);
        if (!autoChoice) continue;
        const current = await readActiveRun(rt, ctx, deps, t);
        // A user decision (including an unresolved delivery) takes precedence over a later poll.
        if (current.externalExecution?.userPromptedPermissions?.includes(p.id)) continue;
        try {
          const resp = await deps.envManager.requestExternalAgent(activeT.envId, {
            operation: "respond", runId: ext.runId, permissionId: p.id, choiceId: autoChoice,
            ...(p.operationHash && { operationHash: p.operationHash }),
          });
          if (sameWorkerResponse(activeT, resp)) {
            requireConfirmedWorkerModel(activeT, resp.run);
            run = mergeRunSnapshotEvents(run, resp.run);
          }
        } catch (err) { if (err instanceof WorkerModelError) throw err; /* otherwise ask the Main Brain */ }
      }
    }
    const origin = (run.permissions.length || run.clarifications?.length) && activeT.originConversationId
      ? await rt.conversation(activeT.originConversationId as never, ctx) : undefined;
    if (run.state === "completed") activeT = await readActiveRun(rt, ctx, deps, t);
    const { adaptedCandidate, backfilledExplicitReady } = prepareCompletedReports(activeT, input.runEpoch, run, deps.uploads, redact, rt.now());
    const acpPermRelays: Array<{ ticketId: string; runEpoch: number; permissionId: string; conversationId: number; relay?: AcpMainBrainRelayDispatch }> = [];
    let escalatedInlineForPerm = false;
    await commitLive(rt, ctx, t, async (live, tx) => {
      if (ext.modelRequirement || live.delegation) assertExactWorkerAccess(live, await tx.doc(KuloSettingsDoc), deps.envManager.getEnvDescriptor(live.envId));
      if (live.delegation?.admission?.runId === run.id) live.delegation.admission.acceptedAt ??= rt.now();
      applyExternalRunSnapshotToTicket(live, run, input.runEpoch, redact);
      if (origin && await isWorkerRelayOriginCurrent(tx, t)) {
        if (run.clarifications?.length && live.deliveryClaim === "inline_waiting") {
          live.deliveryClaim = "escalated";
          escalatedInlineForPerm = true;
        }
        const [stDoc, cfgDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc)]);
        const isAcpOrigin = shouldSubmitAsContextOnlyWrite(P.isMainBrainProviderId(cfgDoc.model?.mainBrain?.provider), Number(origin.id), stDoc, live.relayAssistant);
        for (const p of run.permissions) {
          const notified = live.externalExecution!.notifiedPermissions ?? [];
          if (notified.includes(p.id)) continue;
          if (live.deliveryClaim === "inline_waiting") {
            live.deliveryClaim = "escalated";
            escalatedInlineForPerm = true;
          }
          if (!isAcpOrigin) await injectEventToolsInTx(tx, origin.id, ["kulo_inspect", "kulo_external_permission"]);
          const requestId = `kulo:external-permission:${t.id}:${input.runEpoch}:${p.id}`;
          const submitted = await submitAutomaticChatInputWithMeta(tx, origin, {
            type: "input", whenBusy: "followUp", requestId,
            content: formatExternalPermissionMessage({
              ticketId: t.id, title: t.title, permissionId: p.id, runEpoch: input.runEpoch,
              permissionTitle: redact(p.title), choicesJson: JSON.stringify(p.choices), acpMainBrain: isAcpOrigin,
            }),
            entry: {
              kind: WorkerRelayEntry.kind,
              data: { requestId, ticketId: t.id, title: t.title, role: t.role, state: "blocked", summary: redact(p.title), question: "本地客户端正在等待授权决定。", deliverable: null },
            },
          }, rt.now());
          if (submitted.isAcp) {
            acpPermRelays.push(compact({
              ticketId: t.id, runEpoch: input.runEpoch, permissionId: p.id, conversationId: Number(origin.id), relay: submitted.acpRelay,
            }));
          }
          live.externalExecution!.notifiedPermissions = [...notified, p.id];
        }
      }
      updateProgressReport(live, run, input.runEpoch, redact, rt.now());
      return settleTerminalRun(live, run, input.runEpoch, adaptedCandidate, backfilledExplicitReady, redact, rt.now(), remote)
        ? runPhase({ phase: "deliver_report" }) : sleepPhase(rt.now() + 750, { phase: "external_wait" });
    });
    if (TERMINAL_EXT.has(run.state)) await deps.outputBoundary?.(activeT,
      run.state === "completed" && !ctx.abortSignal?.aborted ? "complete" : "discard");
    if (run.clarifications?.length || ext.pendingClarifications?.length) {
      await deps.syncWorkerInputs?.(activeT, run).catch(() => console.warn("[Kulo] 无法在原话题显示待回答问题。"));
    }
    if (escalatedInlineForPerm) deps.onInlineCandidateSettled?.(t.id);
    deps.onTicketsChanged?.();
    for (const item of acpPermRelays) {
      if (item.relay && deps.onOriginConversationRelayed) {
        await deps.onOriginConversationRelayed(item.relay.conversationId, ctx).catch(() => {});
      }
      if (deps.onAcpExternalPermission) {
        await Promise.resolve(deps.onAcpExternalPermission(item, ctx)).catch(() => {});
      } else if (item.relay && deps.onAcpMainBrainRelay) {
        await Promise.resolve(deps.onAcpMainBrainRelay(item.relay, ctx)).catch(() => {});
      }
    }
  } catch (err) {
    offInspectDelta?.();
    if (ctx.abortSignal?.aborted) {
      await rt.commit(async () => ABORTED, ctx);
      return;
    }
    if (err instanceof WorkerModelError) return stopForModel(rt, ctx, deps, t, err);
    const msg = deps.redact?.(err instanceof Error ? err.message : String(err)) ?? "外部执行状态待核对。";
    const failures = failuresSoFar + 1;
    await commitLive(rt, ctx, t, async (live) => {
      const exp = live.externalExecution?.explicitReadyReport?.runEpoch === input.runEpoch ? live.externalExecution.explicitReadyReport : undefined;
      if (failures < 6 && !/not found|归属不匹配|状态无效/i.test(msg)) {
        if (!exp && (!live.latestReport || live.latestReport.state === "progress")) {
          live.latestReport = { state: "progress", summary: msg, at: rt.now() };
        }
        return sleepPhase(rt.now() + 1500, { phase: "external_wait", failures });
      }
      if (exp && !ext.modelRequirement && !live.delegation) live.latestReport = stripExp(exp);
      else {
        const prevErr = /not found/i.test(msg) && live.latestReport?.state === "progress" && live.latestReport.summary && !/客户端正在执行|客户端接收状态待核对/.test(live.latestReport.summary)
          ? live.latestReport.summary : msg;
        const q = "原执行接收状态不明确，请核对客户端后继续；未自动重发。";
        live.latestReport = { state: "blocked", summary: prevErr, question: q, at: rt.now() };
        live.waiting = { reason: "user", since: rt.now(), detail: q };
      }
      return runPhase({ phase: "deliver_report" });
    });
  }
}
