import type { Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, ToolResultEntry, type EntryRecord, type TaskRuntime } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch } from "./chat-control.js";
import { compact } from "./core/validation.js";
import { shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { buildExternalAgentRunRequest, reconcileConsumedResumeState } from "./prompts/external-agent.js";
import { formatExternalPermissionMessage } from "./prompts/events-and-jobs.js";
import { spillOversizedReport } from "./report-overflow.js";
import type { WorkerTicketTaskDependencies, WorkerTicketTaskInput, WorkerTicketTaskState } from "./scheduler.js";
import { nativeSearchEvidence, sanitizeSearchSources } from "./search-sources.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc, WorkerRelayEntry } from "./state.js";
import { extractAssistantText } from "./ticket-subagent-compat.js";
import { appendTicketOutwardAction } from "./task-recovery.js";
import { applyQuotaPauseInTx, isTicketClosed } from "./ticket-card-view.js";
import { assertExternalRunMatch, evaluateInScopeWorkerPermission } from "./ticket-dispatch.js";
import { classifyQuotaPauseFromExternalFailure } from "./ticket-quota-pause.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import type { KuloUploadStore } from "./uploads.js";

export interface ExternalTicketTelemetry {
  ticketId: string; envId: string; runEpoch: number; sessionId?: string;
  contextUsage?: P.ExternalAgentContextUsage; activeSessionMode?: string;
}

type WorkerRuntime = TaskRuntime<WorkerTicketTaskInput, WorkerTicketTaskState, null, object>;
type TxArg = Parameters<Parameters<WorkerRuntime["commit"]>[0]>[0];
type PhaseRet = ReturnType<Parameters<WorkerRuntime["commit"]>[0]>;
const TERMINAL_EXT = new Set(["completed", "failed", "cancelled", "uncertain"]);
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
const naturalReadyReport = (run: Readonly<P.ExternalAgentRun>, redact: (v: string) => string, now: number): P.WorkerReportRecord => compact({
  state: "ready" as const, summary: redact(run.text.slice(0, 1200) || "客户端已结束执行，等待主 Agent 验收。"),
  deliverable: run.text ? redact(run.text) : undefined, at: now,
});
const commitLive = (rt: WorkerRuntime, ctx: Context, id: string, epoch: number, fn: (live: P.TicketRecord, tx: TxArg) => PhaseRet) =>
  rt.commit(async (tx) => {
    const live = (await tx.doc(KuloStateDoc)).tickets[id];
    return !live || live.runEpoch !== epoch ? ABORTED : fn(live, tx);
  }, ctx);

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

export const extractFallbackAssistantText = (entries: readonly EntryRecord[]): string | undefined =>
  extractAssistantText(entries, { reverse: true }) || undefined;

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
  check("sessionId", run.sessionId, ext.sessionId !== run.sessionId);
  check("lastSequence", nextSeq, ext.lastSequence === undefined || nextSeq > ext.lastSequence);
  check("pendingPermissions", run.permissions, !eqJ(ext.pendingPermissions ?? [], run.permissions));
  check("stagedCwd", run.stagedCwd, Boolean(run.stagedCwd && ext.stagedCwd !== run.stagedCwd));
  check("stagedDiff", run.stagedDiff, Boolean(run.stagedDiff && !eqJ(ext.stagedDiff, run.stagedDiff)));
  check("phase", run.phase, Boolean(run.phase && ext.phase !== run.phase));
  check("touchedFiles", run.touchedFiles ? [...run.touchedFiles] : undefined, Boolean(run.touchedFiles?.length && !eqJ(ext.touchedFiles ?? [], run.touchedFiles)));
  check("uncertainReason", run.uncertainReason, Boolean(run.uncertainReason && ext.uncertainReason !== run.uncertainReason));
  check("readOnlyViolation", run.readOnlyViolation, Boolean(run.readOnlyViolation && !eqJ(ext.readOnlyViolation, run.readOnlyViolation)));
  return updates;
}

const isRunUnchanged = (ext: NonNullable<P.TicketRecord["externalExecution"]>, run: Readonly<P.ExternalAgentRun>) =>
  !TERMINAL_EXT.has(run.state) && !run.events.length && !run.permissions.length && !collectRunFieldUpdates(ext, run).length;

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
  return {
    fallbackNaturalReport: !exp ? spill(0, naturalReadyReport(run, redact, now)) : undefined,
    backfilledExplicitReady: exp && !exp.deliverable && !exp.overflowAsset && run.text.trim().length > 0
      ? spill(exp.version, compact({ state: exp.state, summary: exp.summary, deliverable: redact(run.text), attachments: exp.attachments, at: exp.at }))
      : undefined,
  };
}

export function applyExternalRunSnapshotToTicket(
  live: P.TicketRecord, run: Readonly<P.ExternalAgentRun>, runEpoch: number, redact: (v: string) => string,
): void {
  const ext = live.externalExecution!;
  if (run.taskId !== live.id || run.runEpoch !== live.runEpoch || run.runEpoch !== runEpoch) {
    return;
  }
  if (ext.sessionId && run.sessionId && run.sessionId !== ext.sessionId) return;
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
  fallbackNatural: P.WorkerReportRecord | undefined, backfilledReady: P.WorkerReportRecord | undefined,
  redact: (v: string) => string, now: number,
): boolean {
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
    if (live.latestReport && (live.latestReport.state === "blocked" || live.latestReport.state === "failed")) {
      live.latestReport = withVio(live.latestReport);
    } else if (exp) {
      const preserved = stripExp(exp);
      live.latestReport = withVio(
        !preserved.deliverable && !preserved.overflowAsset && backfilledReady
          ? compact({ ...preserved, deliverable: backfilledReady.deliverable, overflowAsset: backfilledReady.overflowAsset }) : preserved,
      );
    } else {
      live.latestReport = withVio(fallbackNatural ?? naturalReadyReport(run, redact, now));
    }
  } else if (run.state === "uncertain" && run.uncertainReason === "timeout" && Boolean(run.sessionId)) {
    const sec = Math.max(1, Math.round((now - (live.startedRunningAt ?? live.createdAt)) / 1000));
    const diff = run.stagedDiff ?? ext.stagedDiff;
    const cnt = diff?.hasChanges ? `+${diff.added.length} 新增 / ~${diff.modified.length} 修改 / -${diff.deleted.length} 删除` : undefined;
    live.latestReport = withVio({
      state: "blocked", at: now,
      summary: `外部智能体已运行约 ${sec} 秒并触发单次超时上限，原会话存档点（sessionId）已完整保留${cnt ? `（暂存区已有部分改动：${cnt}）` : ""}。`,
      question: `该任务已运行约 ${sec} 秒达到单次超时上限，但原生会话进度${cnt ? `与暂存区部分改动（${cnt}）` : ""}均已保留。是否基于原会话继续加时执行，或先审阅当前进度？`,
    });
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
  const consumedPrompt = input.promptOverride == null ? t.resumePrompt : undefined;
  const consumedAtts = [...(t.resumeAttachmentIds ?? [])];
  const followUp = input.promptOverride ?? t.resumePrompt;
  const isResuming = Boolean(input.runEpoch > 1 && ext.sessionId && ext.binding.capabilities?.resume !== false && P.isSupportedExternalAgentKind(ext.binding.kind) && followUp?.trim());
  const attIds = [...new Set([...(input.attachmentIds ?? []), ...(!isResuming ? (t.inputAttachmentIds ?? []) : []), ...consumedAtts])];
  let materialized = attIds.length && deps.materializeExternalAttachments ? await deps.materializeExternalAttachments(t, attIds, ctx) : [];
  const projMeta = t.projectId && deps.getProjectMeta ? await deps.getProjectMeta(t.projectId, ctx).catch(() => undefined) : undefined;
  const recalled = !isResuming && t.projectId && deps.recallExternalMemory ? await deps.recallExternalMemory(t, ctx).catch(() => undefined) : undefined;
  const collab = !isResuming && deps.prepareWorkerCollaborationContext ? await deps.prepareWorkerCollaborationContext(t, ctx).catch(() => undefined) : undefined;
  if (collab?.reviewMaterialized?.length) {
    materialized = [...materialized, ...collab.reviewMaterialized];
  }
  const [livingSummary, skillBundlePaths, enabledMcpTools, capFlags] = await Promise.all([
    deps.getLivingSummary?.({ topicId: t.originTopicId, projectId: t.projectId }, ctx).catch(() => undefined),
    deps.getSkillBundlePaths?.(t, ctx).catch(() => undefined),
    deps.resolveEnabledMcpTools?.(t, ctx).catch(() => undefined),
    deps.getCapabilityFlags?.(t, ctx).catch(() => undefined),
  ]);
  const envDesc = deps.envManager.getEnvDescriptor(t.envId);
  const runReq = buildExternalAgentRunRequest(compact({
    ticket: t, runEpoch: input.runEpoch, runId, isResumingNativeSession: isResuming, followUpText: followUp,
    projectName: projMeta?.name, recalledMemory: recalled, boardContext: collab?.boardContext, reviewContext: collab?.reviewContext,
    materialized, localEnvId: deps.envManager.localEnvId, hasConnections: Boolean(deps.hasTicketConnections?.(t)),
    memoryEnabled: Boolean(t.projectId && deps.isExternalMemoryEnabled?.()),
    memoryMode: deps.getExternalMemoryMode ? (t.projectId ? deps.getExternalMemoryMode() : "none") : undefined,
    envCapabilities: envDesc?.capabilities,
    livingSummary, skillBundlePaths, enabledMcpTools,
    browserPoolEnabled: capFlags?.browserPoolEnabled,
    desktopEnabled: capFlags?.desktopEnabled,
    androidAvailable: capFlags?.androidAvailable,
    fallbackCwd: envDesc?.rootDir || "/",
  }));
  await commitLive(rt, ctx, t.id, input.runEpoch, async (cur) => {
    if (isTicketClosed(cur)) return ABORTED;
    const ce = cur.externalExecution!;
    ce.runId = runId;
    ce.notifiedPermissions = [];
    delete ce.userPromptedPermissions;
    delete ce.lastSequence;
    delete ce.phase;
    delete ce.pendingPermissions;
    delete ce.uncertainReason;
    delete ce.readOnlyViolation;
    ce.lastActivityAt = rt.now();
    return runPhase({ phase: "external_wait" });
  });
  const snap = (await rt.snapshot(KuloStateDoc, ctx))?.tickets[t.id];
  if (!snap || snap.runEpoch !== input.runEpoch || snap.status !== "running") return;
  try {
    const res = await deps.envManager.requestExternalAgent(t.envId, runReq);
    const run = assertExternalRunMatch(res, runId, t, input.runEpoch, "客户端未返回匹配的任务执行标识。");
    emitTelemetry(deps, t, input.runEpoch, run);
    await rt.commit(async (tx) => {
      const live = (await tx.doc(KuloStateDoc)).tickets[t.id];
      if (live?.runEpoch === input.runEpoch) {
        const le = live.externalExecution!;
        le.runId = run.id;
        le.sessionId = run.sessionId;
        if (run.stagedCwd) le.stagedCwd = run.stagedCwd;
        le.lastActivityAt = rt.now();
        reconcileConsumedResumeState(live, consumedPrompt, consumedAtts);
      }
      return runPhase({ phase: "external_wait" });
    }, ctx);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = deps.redact?.(rawMsg) ?? "客户端接收状态待核对。";
    const deterministicReject = DETERMINISTIC_PRELAUNCH_RE.test(rawMsg);
    await rt.commit(async (tx) => {
      const live = (await tx.doc(KuloStateDoc)).tickets[t.id];
      if (live?.runEpoch === input.runEpoch) {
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
    }, ctx);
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
  const t = (await rt.snapshot(KuloStateDoc, ctx))?.tickets[input.ticketId];
  if (!t || t.runEpoch !== input.runEpoch || isTicketClosed(t)) {
    await rt.commit(async () => ABORTED, ctx);
    return;
  }
  const ext = t.externalExecution;
  if (!ext?.runId) throw new Error("外部任务缺少已持久化的执行标识。");
  if (!deps.envManager.getEnvDescriptor(t.envId)?.online || deps.envManager.getConnectionState?.(t.envId) === "reconnecting") {
    await rt.commit(async () => sleepPhase(rt.now() + 750, { phase: "external_wait" }), ctx);
    return;
  }
  let sawDelta = false;
  let notifyWaiter: (() => void) | undefined;
  let lastDeltaSeq = 0;
  const matchesDelta = (delta: P.ExternalAgentStreamDelta) => {
    if (delta.envId !== t.envId || delta.runId !== ext.runId || delta.taskId !== t.id || delta.runEpoch !== input.runEpoch) return false;
    if (delta.sequence <= lastDeltaSeq) return false;
    lastDeltaSeq = delta.sequence;
    return true;
  };
  const offInspectDelta = typeof deps.envManager.onExternalAgentStreamDelta === "function"
    ? deps.envManager.onExternalAgentStreamDelta((delta) => {
      if (!matchesDelta(delta)) return;
      deps.onExternalStreamDelta?.(delta);
      if (delta.event && !delta.state && ext.lastSequence !== undefined && delta.event.sequence <= ext.lastSequence) return;
      sawDelta = true;
      notifyWaiter?.();
    })
    : undefined;
  try {
    const res = await deps.envManager.requestExternalAgent(t.envId, { operation: "inspect", runId: ext.runId, afterSequence: ext.lastSequence });
    if (res.type !== "run") throw new Error("外部任务状态无效。");
    let activeT = t;
    let run = assertExternalRunMatch(res, ext.runId, t, input.runEpoch, "外部任务执行归属不匹配。");
    if (run.pendingReports?.length && deps.consumeExternalPendingReports) {
      const ackIds = await deps.consumeExternalPendingReports(activeT, run.pendingReports, ctx);
      if (ackIds.length) {
        const ref = await deps.envManager.requestExternalAgent(activeT.envId, {
          operation: "inspect", runId: ext.runId, afterSequence: Math.max(ext.lastSequence ?? 0, run.nextSequence - 1), ackReportIds: ackIds,
        });
        if (ref.type === "run" && ref.run.id === ext.runId && ref.run.taskId === activeT.id && ref.run.runEpoch === input.runEpoch && ref.run.kind === ext.binding.kind) {
          const evBySeq = new Map<number, P.ExternalAgentRuntimeEvent>();
          for (const ev of run.events) evBySeq.set(ev.sequence, ev);
          for (const ev of ref.run.events) evBySeq.set(ev.sequence, ev);
          run = { ...ref.run, events: [...evBySeq.values()].sort((a, b) => a.sequence - b.sequence) };
        }
        activeT = (await rt.snapshot(KuloStateDoc, ctx))?.tickets[input.ticketId] ?? activeT;
      }
    }
    if (run.latestQuota) deps.onExternalAgentQuota?.(ext.binding, run.latestQuota);
    emitTelemetry(deps, t, input.runEpoch, run);
    if (isRunUnchanged(activeT.externalExecution!, run)) {
      if (sawDelta) {
        offInspectDelta?.();
        return rt.commit(async () => sleepPhase(rt.now(), { phase: "external_wait" }), ctx);
      }
      if (typeof deps.envManager.onExternalAgentStreamDelta !== "function") {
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
      const cfgSnap = await rt.snapshot(KuloSettingsDoc, ctx);
      const effTrust = P.resolveEffectiveExecutionMode({
        hubTrustMode: cfgSnap?.executor?.executionTrustMode ?? "sandboxed",
        descriptor: deps.envManager.getEnvDescriptor(activeT.envId),
        isLocal: activeT.envId === deps.envManager.localEnvId,
      });
      for (const p of [...run.permissions]) {
        const autoChoice = evaluateInScopeWorkerPermission(activeT, p, effTrust);
        if (!autoChoice) continue;
        try {
          const resp = await deps.envManager.requestExternalAgent(activeT.envId, {
            operation: "respond", runId: ext.runId, permissionId: p.id, choiceId: autoChoice,
          });
          if (resp.type === "run" && resp.run.id === ext.runId && resp.run.taskId === activeT.id && resp.run.runEpoch === input.runEpoch && resp.run.kind === ext.binding.kind) {
            run = mergeRunSnapshotEvents(run, resp.run);
          }
        } catch { /* fall back to normal Main Brain escalation */ }
      }
    }
    const origin = run.permissions.length ? await rt.conversation((activeT.originConversationId ?? ROOT_CONVERSATION_ID) as never, ctx) : undefined;
    const { fallbackNaturalReport, backfilledExplicitReady } = prepareCompletedReports(activeT, input.runEpoch, run, deps.uploads, redact, rt.now());
    const acpPermRelays: Array<{ ticketId: string; runEpoch: number; permissionId: string; conversationId: number; relay?: AcpMainBrainRelayDispatch }> = [];
    let escalatedInlineForPerm = false;
    await commitLive(rt, ctx, t.id, input.runEpoch, async (live, tx) => {
      applyExternalRunSnapshotToTicket(live, run, input.runEpoch, redact);
      if (origin) {
        const [stDoc, cfgDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc)]);
        const isAcpOrigin = shouldSubmitAsContextOnlyWrite(P.isMainBrainProviderId(cfgDoc.model?.mainBrain?.provider), Number(origin.id), stDoc);
        for (const p of run.permissions) {
          const notified = live.externalExecution!.notifiedPermissions ?? [];
          if (notified.includes(p.id)) continue;
          if (live.deliveryClaim === "inline_waiting") {
            live.deliveryClaim = "escalated";
            escalatedInlineForPerm = true;
          }
          if (!isAcpOrigin) await injectEventToolsInTx(tx, origin.id, ["kulo_inspect", "kulo_external_permission"]);
          const submitted = await submitAutomaticChatInputWithMeta(tx, origin, {
            type: "input", whenBusy: "followUp", requestId: `kulo:external-permission:${t.id}:${input.runEpoch}:${p.id}`,
            content: formatExternalPermissionMessage({
              ticketId: t.id, title: t.title, permissionId: p.id, runEpoch: input.runEpoch,
              permissionTitle: redact(p.title), choicesJson: JSON.stringify(p.choices), acpMainBrain: isAcpOrigin,
            }),
            entry: {
              kind: WorkerRelayEntry.kind,
              data: { ticketId: t.id, title: t.title, role: t.role, state: "blocked", summary: redact(p.title), question: "本地客户端正在等待授权决定。", deliverable: null },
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
      return settleTerminalRun(live, run, input.runEpoch, fallbackNaturalReport, backfilledExplicitReady, redact, rt.now())
        ? runPhase({ phase: "deliver_report" }) : sleepPhase(rt.now() + 750, { phase: "external_wait" });
    });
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
    const msg = deps.redact?.(err instanceof Error ? err.message : String(err)) ?? "外部执行状态待核对。";
    const failures = failuresSoFar + 1;
    await commitLive(rt, ctx, t.id, input.runEpoch, async (live) => {
      const exp = live.externalExecution?.explicitReadyReport?.runEpoch === input.runEpoch ? live.externalExecution.explicitReadyReport : undefined;
      if (failures < 6 && !/not found|归属不匹配|状态无效/i.test(msg)) {
        if (!exp && (!live.latestReport || live.latestReport.state === "progress")) {
          live.latestReport = { state: "progress", summary: msg, at: rt.now() };
        }
        return sleepPhase(rt.now() + 1500, { phase: "external_wait", failures });
      }
      if (exp) live.latestReport = stripExp(exp);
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
