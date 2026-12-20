import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineTask, type TaskRuntime } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { AcpMainBrainRelayDispatch } from "./chat-control.js";
import type { HubServices } from "./core/hub-kernel.js";
import { compact } from "./core/validation.js";
import type { MaterializedExternalAttachment } from "./prompts/external-agent.js";
import * as ES from "./scheduler-external-settle.js";
import {
  isWorkerRelayCommitted, matchesWorkerRelayRun, resolveWorkerRelayOrigin, workerRelayKey,
} from "./scheduler-relay.js";
import { deliverWorkerRelay, type WorkerReportDelivery } from "./scheduler-report.js";
import * as S from "./state.js";
import { settlePendingSubagentsInTx } from "./ticket-subagent-compat.js";
import {
  beginTicketRecovery, epochOutwardActions, formatOutwardActionsSummary, resolveSupersededTickets,
  type createFailureRecoveryTask,
} from "./task-recovery.js";
import { applyQuotaPauseInTx, cloneDurable, discardStagedMetadataInTx, isTicketClosed, stagedInfoOf, type WorkerModelSelection } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import { classifyQuotaPauseFromUnanswered, isQuotaPauseCheckpoint } from "./ticket-quota-pause.js";
import type { KuloUploadStore } from "./uploads.js";

export type WorkerTicketTaskInput = { ticketId: string; runEpoch: number; promptOverride: string | null; attachmentIds?: string[] };
export type WorkerTicketTaskState =
  | { phase: "acquire_slot" } | { phase: "run_worker" } | { phase: "wait_until" }
  | { phase: "external_wait"; failures?: number }
  | { phase: "deliver_report"; fallbackSummary?: string; unansweredReason?: string; unansweredDetail?: string };

type RO = Readonly<P.TicketRecord>;
type TAsync<R> = (ticket: RO, context: Context) => Promise<R>;
type RT = TaskRuntime<WorkerTicketTaskInput, WorkerTicketTaskState, null, object>;
type TxFn = Parameters<RT["commit"]>[0];

export interface WorkerTicketTaskDependencies {
  recoveryTask?: ReturnType<typeof createFailureRecoveryTask>;
  envManager: EnvManager; uploads: KuloUploadStore; getMaxConcurrentWorkers: () => number;
  onTicketsChanged?: () => void; onInlineCandidateSettled?: (ticketId: string) => void;
  onTicketRunning?: (ticketId: string, workerConversationId: number, runEpoch: number) => void;
  onTicketSettled?: (ticketId: string) => void | Promise<void>;
  onTicketRelayCommitted?: (ticketId: string, key: string, context: Context) => Promise<void>;
  isTicketRunnable?: (ticket: RO, state: Readonly<S.KuloDurableState>) => boolean;
  onTicketWaiting?: (ticketId: string, reason: P.TicketWait["reason"]) => void;
  resumeWaitingTicket?: (ticketId: string, context: Context) => Promise<unknown>;
  scheduledWakeDeferUntil?: (ticket: RO, now: number) => number | null;
  prepareTicketRelease?: TAsync<{ cleanupPending: boolean }>;
  redact?: (text: string) => string; ticketAgentBlock?: (ticket: RO) => string | undefined;
  getProjectMeta?: (projectId: string, context: Context) => Promise<{ id: string; name: string; workspaceDir: string } | undefined>;
  materializeExternalAttachments?: (ticket: RO, attachmentIds: readonly string[], context: Context) => Promise<MaterializedExternalAttachment[]>;
  recallExternalMemory?: TAsync<string | undefined>;
  retainExternalMemory?: (ticket: RO, report: P.WorkerReportRecord, context: Context) => Promise<void>;
  consumeExternalPendingReports?: (ticket: RO, reports: readonly P.ExternalAgentPendingReport[], context: Context) => Promise<string[]>;
  hasTicketConnections?: (ticket: RO) => boolean; isExternalMemoryEnabled?: () => boolean;
  getExternalMemoryMode?: () => "builtin" | "none";
  syncWorkerConversation?: TAsync<void>;
  prepareBuiltInStagedWorkspace?: TAsync<{ stagedCwd: string; reused: boolean; warnings?: string[] }>;
  prepareWorkerCollaborationContext?: TAsync<{ boardContext?: string; reviewContext?: string; reviewMaterialized?: MaterializedExternalAttachment[] }>;
  inspectBuiltInStagedDiff?: TAsync<P.StagedWorkspaceDiffSummary | undefined>;
  discardBuiltInStagedWorkspace?: TAsync<void>;
  onOriginConversationRelayed?: (originConversationId: number, context: Context) => Promise<void>;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, context: Context) => Promise<unknown> | void;
  syncWorkerInputs?: (t: RO, run: Readonly<P.ExternalAgentRun>) => Promise<void>;
  onAcpExternalPermission?: (
    item: { ticketId: string; runEpoch: number; permissionId: string; conversationId: number; relay?: AcpMainBrainRelayDispatch },
    context: Context,
  ) => Promise<void> | void;
  onExternalAgentQuota?: (binding: P.ExternalAgentBinding, quota: P.ExternalAgentQuotaProbeResult) => void;
  onExternalTelemetry?: (telemetry: ES.ExternalTicketTelemetry) => void;
  getLivingSummary?: (opts: { topicId?: string; projectId?: string }, context: Context) => Promise<string | undefined>;
  getSkillBundlePaths?: (ticket: RO, context: Context) => Promise<string[]>;
  resolveEnabledMcpTools?: (ticket: RO, context: Context) => Promise<string[]>;
  getCapabilityFlags?: (ticket: RO, context: Context) => Promise<{ browserPoolEnabled?: boolean; desktopEnabled?: boolean; androidAvailable?: boolean }>;
  commitProposedFacts?: (ticket: RO, facts: NonNullable<P.WorkerReportRecord["proposedFacts"]>, context: Context) => Promise<void>;
  onExternalStreamDelta?: (delta: P.ExternalAgentStreamDelta) => void;
  remoteAgents?: {
    isRemoteTicket: (t: Readonly<P.TicketRecord>) => boolean;
    request: (req: P.ExternalAgentRequest, ctx?: Context) => Promise<P.ExternalAgentResponse>;
    onStreamDelta?: (listener: (delta: P.ExternalAgentStreamDelta) => void) => () => void;
  };
  workerTools?: unknown;
  getWorkerModelContext?: (ticket: RO) => {
    rolePreset?: Pick<P.RolePreset, "provider" | "modelId" | "thinkingLevel">; defaultModel?: WorkerModelSelection;
  };
}

type WorkerTicketTaskInit =
  | WorkerTicketTaskDependencies
  | (Omit<WorkerTicketTaskDependencies, "envManager" | "uploads" | "getMaxConcurrentWorkers"> & {
      services: Pick<HubServices, "envManager" | "uploads" | "settings" | "redact">; getMaxConcurrentWorkers?: () => number;
    });

const BG = BACKGROUND_CONTEXT, { ABORTED, COMPLETED, runPhase, sleepPhase } = ES;
const isStale = (t: P.TicketRecord | undefined, epoch: number) => !t || isTicketClosed(t) || t.runEpoch !== epoch;
const isBlockedWait = (w: P.TicketWait | undefined, r: P.WorkerReportRecord | undefined) =>
  Boolean(w && (w.reason === "user" || w.reason === "coordinator") && r?.state === "blocked");
const commitVal = (rt: RT, ctx: Context, val: Awaited<ReturnType<TxFn>>) => rt.commit(async () => val, ctx);
const commitT = (
  rt: RT, ctx: Context, id: string, fn: (t: P.TicketRecord | undefined, st: S.KuloDurableState, tx: Parameters<TxFn>[0]) => ReturnType<TxFn>,
) => rt.commit(async (tx) => {
  const st = await tx.doc(S.KuloStateDoc);
  return fn(st.tickets[id], st, tx);
}, ctx);
const validDeadline = (until: number | undefined): number => {
  if (until === undefined || !Number.isFinite(until) || until < 0) {
    throw new Error("Timed Worker wait requires a valid deadline");
  }
  return until;
};

function normalizeDeps(init: WorkerTicketTaskInit): WorkerTicketTaskDependencies {
  if (!("services" in init)) return init;
  const { services, ...rest } = init;
  return {
    ...rest, envManager: services.envManager, uploads: services.uploads, redact: rest.redact ?? services.redact,
    getMaxConcurrentWorkers: rest.getMaxConcurrentWorkers ?? (() => services.settings.get().executor.maxConcurrentWorkers),
  };
}

export function applyCapDefer(t: P.TicketRecord, capDefer: number, now = Date.now()) {
  t.schedule!.nextRunAt = capDefer;
  t.waiting = { reason: "time", since: now, until: capDefer, detail: "已达后台用量上限，推迟至额度重置后继续" };
  t.updatedAt = now;
}

function applyAgentBlock(t: P.TicketRecord, agentBlock: string, now: number) {
  const q = "请恢复指定 Agent 的可用状态，或明确选择其他 Agent。";
  t.latestReport = { state: "blocked", summary: agentBlock, question: q, at: now };
  t.waiting = { reason: "user", since: now, detail: q };
  return runPhase({ phase: "deliver_report" });
}

function attachBuiltInDiff(t: P.TicketRecord, diff: P.StagedWorkspaceDiffSummary | undefined) {
  const ws = t.workspaceStaging;
  if (diff && ws?.mode === "staged" && !ws.appliedAt && !ws.discardedAt) ws.stagedDiff = cloneDurable(diff);
}

function releasePendingRelay(t: P.TicketRecord | undefined, runEpoch: number, taskId: number) {
  if (!t?.finalRelayPending || t.finalRelay?.runEpoch !== runEpoch || t.finalRelay.taskId !== taskId) return;
  if (t.finalRelay.state === "pending") t.finalRelay.state = "withheld";
  delete t.finalRelayPending;
}

export function createWorkerTicketTask(init: WorkerTicketTaskInit) {
  const deps = normalizeDeps(init);
  const redact = (v: string) => deps.redact?.(v) ?? v;
  const online = (t: RO) => TD.isOnlineTicket(deps.envManager, t);
  const deferOf = (t: RO | undefined, now: number) => (t?.schedule && !t.wakePending ? deps.scheduledWakeDeferUntil?.(t, now) ?? null : null);
  const releaseAndAbort = async (rt: RT, ctx: Context, ticketId: string, runEpoch: number, taskId?: number) => {
    let released = false;
    await commitT(rt, ctx, ticketId, async (cur, st) => {
      if (taskId !== undefined) releasePendingRelay(cur, runEpoch, taskId);
      if (cur?.runEpoch === runEpoch && (taskId === undefined || cur.activeTaskId === undefined || cur.activeTaskId === taskId)) {
        S.releaseSlot(st, ticketId);
        if (taskId !== undefined && cur.activeTaskId === taskId) cur.activeTaskId = undefined;
        released = true;
      }
      return ABORTED;
    });
    if (released) {
      await deps.onTicketSettled?.(ticketId);
      deps.onTicketsChanged?.();
    }
  };

  return defineTask<WorkerTicketTaskInput, WorkerTicketTaskState, null>({
    name: "kulo.worker_ticket", version: 1, initial: () => ({ phase: "acquire_slot" }),
    phases: {
      acquire_slot: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input;
        for (;;) {
          let notified = false;
          let waitForSlot = false;
          let waitingReason: P.TicketWait["reason"] | undefined;
          let started: { ticketId: string; workerConvId: number; runEpoch: number } | undefined;
          await commitT(rt, ctx, ticketId, async (t, st) => {
            if (isStale(t, runEpoch)) {
              if (t?.runEpoch === runEpoch) S.releaseSlot(st, ticketId);
              return ABORTED;
            }
            const now = rt.now();
            const park = (reason: P.TicketWait["reason"], releaseWrite = true) => {
              S.transitionTicketStatus(t!, "waiting", now);
              t!.updatedAt = now;
              S.releaseSlot(st, t!.id, { releaseWrite });
              waitingReason = reason;
              notified = true;
              if (reason === "time") return runPhase({ phase: "wait_until" });
              t!.activeTaskId = undefined;
              return COMPLETED;
            };
            const pauseSubs = (touch = false) => {
              S.transitionTicketStatus(t!, "pausing", now);
              if (touch) t!.updatedAt = now;
              return sleepPhase(now + 300, { phase: "acquire_slot" });
            };
            if (t!.waiting && t!.waiting.reason !== "project") {
              if (S.hasActiveSubagents(st, t!.id)) return pauseSubs();
              return park(t!.waiting.reason, t!.waiting.reason === "quota" ? false : !S.hasPendingWorkspaceApply(t!));
            }
            const capDefer = deferOf(t, now);
            if (capDefer != null && capDefer > now) {
              applyCapDefer(t!, capDefer, now);
              return park("time");
            }
            const agentBlock = deps.ticketAgentBlock?.(t!);
            if (agentBlock) return applyAgentBlock(t!, agentBlock, now);
            if (!online(t!)) {
              t!.waiting = { reason: "env", since: now, detail: `执行设备 ${t!.envId} 离线` };
              return S.hasActiveSubagents(st, t!.id) ? pauseSubs(true) : park("env");
            }
            const runnable = (c: RO) => online(c) && deps.isTicketRunnable?.(c, st) !== false;
            if (!S.tryClaimSlot(st, t!.id, deps.getMaxConcurrentWorkers(), { isRunnable: runnable })) {
              waitForSlot = true;
              if (t!.status !== "queued") {
                S.transitionTicketStatus(t!, "queued", now);
                t!.updatedAt = now;
                notified = true;
              }
              return undefined;
            }
            S.transitionTicketStatus(t!, "running", now);
            t!.waiting = undefined;
            if (t!.schedule) t!.schedule.nextRunAt = null;
            t!.updatedAt = now;
            notified = true;
            started = { ticketId: t!.id, workerConvId: t!.workerConversationId, runEpoch: t!.runEpoch };
            return runPhase({ phase: "run_worker" });
          });
          if (started) deps.onTicketRunning?.(started.ticketId, started.workerConvId, started.runEpoch);
          if (waitingReason) {
            S.notifySlotWaiters();
            deps.onTicketWaiting?.(ticketId, waitingReason);
            await deps.onTicketSettled?.(ticketId);
          }
          if (notified) deps.onTicketsChanged?.();
          if (!waitForSlot) return;
          for (;;) {
            if (await S.waitForSlotWake(rt.setTimer.bind(rt), ctx.abortSignal, 2_000)) return;
            const snap = await rt.snapshot(S.KuloStateDoc, ctx);
            const cur = snap?.tickets[ticketId];
            const capDefer = deferOf(cur, rt.now());
            if (
              !cur || cur.status !== "queued" || cur.runEpoch !== runEpoch || cur.waiting || (capDefer != null && capDefer > rt.now())
              || deps.ticketAgentBlock?.(cur) || !online(cur) || snap.slots.holders.includes(cur.id) || snap.slots.holders.length < deps.getMaxConcurrentWorkers()
            ) break;
          }
        }
      },

      run_worker: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input;
        const snap = await rt.snapshot(S.KuloStateDoc, ctx);
        const t = snap?.tickets[ticketId];
        if (isStale(t, runEpoch)) return releaseAndAbort(rt, ctx, ticketId, runEpoch);
        const agentBlock = deps.ticketAgentBlock?.(t!);
        if (agentBlock) {
          await commitT(rt, ctx, t!.id, async (cur) => (!cur || cur.runEpoch !== runEpoch ? ABORTED : applyAgentBlock(cur, agentBlock, rt.now())));
          return;
        }
        try {
          TD.bindDispatchedAttachments(deps.uploads, t!);
        } catch (err) {
          await commitVal(rt, ctx, runPhase({ phase: "deliver_report", unansweredReason: "无法准备工单输入附件", unansweredDetail: redact(err instanceof Error ? err.message : String(err)) }));
          return;
        }
        if (t!.externalExecution) return ES.startExternalWorkerRun(deps, t!, task.input, rt, ctx);

        await commitT(rt, ctx, ticketId, async (cur) => {
          if (!cur || isStale(cur, runEpoch)) return ABORTED;
          cur.latestReport = {
            state: "failed",
            summary: "内置 Coding Worker 已在 Kulo 0.2.0 移除，请将任务重新派单给外部 Agent。",
            at: rt.now(),
          };
          return runPhase({ phase: "deliver_report" });
        });
      },

      external_wait: (task, rt, ctx) => ES.pollExternalWorkerRun(deps, task.input, task.state.checkpoint.failures ?? 0, rt, ctx),

      deliver_report: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input, cp = task.state.checkpoint;
        const taskId = Number(task.id);
        const snap = await rt.snapshot(S.KuloStateDoc, ctx);
        const pending = snap?.tickets[ticketId];
        if (!pending || pending.runEpoch !== runEpoch || (pending.activeTaskId !== undefined && pending.activeTaskId !== taskId)) {
          await commitT(rt, ctx, ticketId, async (t) => { releasePendingRelay(t, runEpoch, taskId); return ABORTED; });
          return;
        }
        const prior = pending.finalRelay?.runEpoch === runEpoch ? pending.finalRelay : undefined;
        if (prior && (prior.taskId !== taskId || (prior.state !== "pending" && !pending.finalRelayPending))) {
          await commitVal(rt, ctx, COMPLETED);
          return;
        }
        const quotaCp = isQuotaPauseCheckpoint(cp);
        if (S.hasActiveSubagents(snap!, pending.id)) {
          await commitT(rt, ctx, pending.id, async (cur) => {
            if (cur?.runEpoch === runEpoch && (cur.waiting || quotaCp)) {
              S.transitionTicketStatus(cur, "pausing", rt.now());
            }
            return sleepPhase(rt.now() + 300, cp);
          });
          return;
        }
        const relTarget = !pending.waiting && quotaCp ? { ...pending, waiting: { reason: "quota" as const, since: rt.now() } } : pending;
        const cleanup = prior ? undefined : await deps.prepareTicketRelease?.(relTarget, ctx);
        let builtInDiff: P.StagedWorkspaceDiffSummary | undefined;
        let builtInZeroDiscarded = false;
        let extZeroDiscarded = false;
        let parked = false;
        let interruptedContinue = false;
        let settledRun = false, finishingRelay = false;
        let waitingReason: P.TicketWait["reason"] | undefined;
        let relay: WorkerReportDelivery | undefined;
        const willReady = !pending.waiting && !cp.unansweredReason && (!pending.latestReport || pending.latestReport.state === "ready" || pending.latestReport.state === "progress");
        const stg = stagedInfoOf(pending);
        if (
          stg.kind === "builtin" && stg.active && !isTicketClosed(pending) && deps.inspectBuiltInStagedDiff
          && !(pending.waiting && pending.waiting.reason !== "quota" && !isBlockedWait(pending.waiting, pending.latestReport))
        ) {
          builtInDiff = await deps.inspectBuiltInStagedDiff(pending, ctx).catch(() => undefined);
          if (builtInDiff && !builtInDiff.hasChanges && willReady && !cleanup?.cleanupPending && deps.discardBuiltInStagedWorkspace) {
            await deps.discardBuiltInStagedWorkspace(pending, ctx).catch(() => {});
            builtInZeroDiscarded = true;
          }
        }
        if (stg.kind === "external" && stg.active && stg.diff?.hasChanges === false && pending.externalExecution?.runId && willReady && !cleanup?.cleanupPending && !isTicketClosed(pending) && !deps.remoteAgents?.isRemoteTicket(pending)) {
          await deps.envManager.requestExternalAgent(pending.envId, { operation: "close", runId: pending.externalExecution.runId, discardStaged: true }).catch(() => {});
          extZeroDiscarded = true;
        }
        const searchEvidence = ES.collectSearchEvidence(
          pending.workerConversationId ? (await rt.context(pending.workerConversationId as never, ctx)).entries : [],
        );

        await commitT(rt, ctx, ticketId, async (t, st, tx) => {
          if (!t || !matchesWorkerRelayRun(t, pending) || (t.activeTaskId !== undefined && t.activeTaskId !== taskId)) return COMPLETED;
          if (t.finalRelay?.runEpoch === runEpoch && (t.finalRelay.taskId !== taskId || t.finalRelay.state !== "pending")) {
            finishingRelay = t.finalRelay.taskId === taskId && Boolean(t.finalRelayPending);
            return finishingRelay ? undefined : COMPLETED;
          }
          if (cleanup) t.cleanupPending = cleanup.cleanupPending;
          settledRun = true;
          if (t.activeTaskId === (task.id as number)) t.activeTaskId = undefined;
          const now = rt.now();
          t.updatedAt = now;
          if (isTicketClosed(t)) {
            S.releaseSlot(st, t.id);
            parked = true;
            return COMPLETED;
          }
          if (t.externalExecution?.interruptPending && t.wakePending && t.resumePrompt) {
            delete t.externalExecution.interruptPending;
            S.transitionTicketStatus(t, "waiting", now);
            t.waiting = { reason: "time", since: now, until: now, detail: "中断后继续补充要求" };
            S.releaseSlot(st, t.id, { releaseWrite: !S.hasPendingWorkspaceApply(t) });
            parked = true;
            if (!t.cleanupPending) interruptedContinue = true;
            return COMPLETED;
          }
          const parkWait = (reason: P.TicketWait["reason"], releaseWrite: boolean) => {
            S.transitionTicketStatus(t, "waiting", now);
            S.releaseSlot(st, t.id, { releaseWrite });
            parked = true;
            waitingReason = reason;
          };
          if (t.waiting && !isBlockedWait(t.waiting, t.latestReport)) {
            if (t.waiting.reason === "quota") attachBuiltInDiff(t, builtInDiff);
            parkWait(t.waiting.reason, t.waiting.reason === "quota" ? false : !S.hasPendingWorkspaceApply(t));
            if (t.waiting.reason === "time") {
              const until = validDeadline(t.waiting.until);
              t.activeTaskId = task.id as number;
              return sleepPhase(Math.max(now, until), { phase: "wait_until" });
            }
            return COMPLETED;
          }

          const latest = t.latestReport;
          const hasSettled = Boolean(latest && (latest.state === "ready" || latest.state === "blocked" || latest.state === "failed"));
          const quotaPause = !hasSettled && cp.unansweredReason
            ? classifyQuotaPauseFromUnanswered({
                ticket: t, unansweredReason: cp.unansweredReason, unansweredDetail: cp.unansweredDetail,
                ...deps.getWorkerModelContext?.(t), redact: deps.redact, now,
              }) : undefined;
          if (quotaPause) {
            attachBuiltInDiff(t, builtInDiff);
            applyQuotaPauseInTx(t, quotaPause, now);
            delete t.finalRelayPending;
            parkWait("quota", false);
            return COMPLETED;
          }

          let finalReport: P.WorkerReportRecord;
          if (hasSettled) finalReport = latest!;
          else if (cp.unansweredReason) {
            const desc = P.describeKuloError({ reason: cp.unansweredReason, detail: cp.unansweredDetail });
            const opaque = desc.kind === "unknown" && desc.hint === "请求处理过程中遇到异常，请稍后重试。"
              ? (deps.redact?.(desc.rawDetail ?? cp.unansweredReason) ?? "").replace(/\s+/g, " ").trim().slice(0, 300) : "";
            finalReport = { state: "failed", summary: desc.isUserAbort ? "任务已手动停止。" : `${desc.title}：${opaque || desc.hint}`, at: now };
          } else {
            finalReport = { state: "ready", summary: cp.fallbackSummary?.slice(0, 1200) || "后台任务已执行完毕。", at: now };
          }
          const pendArts = [...new Map([...(st.workerArtifacts?.[t.id] ?? []), ...(finalReport.attachments ?? [])].map((a) => [a.id, a])).values()];
          if (pendArts.length) finalReport = { ...finalReport, attachments: pendArts };
          const delivFail = st.fileDeliveryFailures?.[t.id];
          if (finalReport.state === "ready" && delivFail?.runEpoch === t.runEpoch && Object.keys(delivFail.errors).length) {
            finalReport = {
              ...finalReport, state: "failed", summary: "产物未能全部提交给主 Agent 审核。",
              deliverable: [finalReport.deliverable, ...Object.values(delivFail.errors)].filter(Boolean).join("\n"),
            };
          }
          t.latestReport = finalReport;
          if (builtInZeroDiscarded && finalReport.state === "ready") discardStagedMetadataInTx(t, now, { includeExternal: false });
          else attachBuiltInDiff(t, builtInDiff);
          if (extZeroDiscarded && finalReport.state === "ready" && t.externalExecution?.workspaceMode === "staged" && !t.externalExecution.stagedAppliedAt) {
            delete t.externalExecution.stagedCwd;
          }
          S.transitionTicketStatus(t, finalReport.state === "blocked" ? "waiting" : finalReport.state === "progress" ? "ready" : finalReport.state, now);
          if (finalReport.state !== "blocked") settlePendingSubagentsInTx(st, t.id, now);
          if (finalReport.state === "blocked") {
            t.waiting = t.waiting?.reason === "user"
              ? { ...t.waiting, detail: t.waiting.detail ?? finalReport.question ?? finalReport.summary }
              : { reason: "coordinator", since: now, detail: finalReport.question ?? finalReport.summary };
            waitingReason = t.waiting.reason;
          } else {
            t.waiting = undefined;
          }
          S.releaseSlot(st, t.id, { releaseWrite: !S.hasPendingWorkspaceApply(t) });
          const ownerKey = await resolveWorkerRelayOrigin(tx, pending);
          if (ownerKey && t.originConversationId) {
            const mapped = st.conversationToTopic?.[String(t.originConversationId)];
            if (!t.originTopicId && mapped) t.originTopicId = mapped;
            if (!prior || !t.relayOwnerKey) t.relayOwnerKey = ownerKey;
          }
          let key = workerRelayKey(t);
          if (!ownerKey || !t.originConversationId || (prior && prior.key !== key)) {
            t.finalRelay = { runEpoch, taskId, key, state: "withheld" };
            delete t.finalRelayPending;
            if (t.deliveryClaim === "inline_waiting") t.deliveryClaim = "escalated";
            waitingReason = undefined;
            parked = true;
            return COMPLETED;
          }
          if (finalReport.state === "ready") resolveSupersededTickets(st, t, now);
          if (t.externalExecution && finalReport.state === "failed" && deps.recoveryTask) {
            if (t.autoRecoverySuppressed) {
              S.transitionTicketStatus(t, "closed", now);
              t.closure = { kind: "obsolete", reason: "已忽略此前问题的自动恢复", at: now };
              t.recovery = undefined;
              delete t.finalRelayPending;
              return undefined;
            }
            const outward = epochOutwardActions(t, runEpoch);
            if (outward.length) {
              const warning = formatOutwardActionsSummary(outward);
              if (!finalReport.summary.includes(warning)) {
                finalReport = { ...finalReport, summary: `${finalReport.summary}\n\n${warning}` };
                t.latestReport = finalReport;
                key = workerRelayKey(t);
              }
              t.recovery = undefined;
            } else {
              const existed = Boolean(t.recovery);
              const recovery = beginTicketRecovery(t, now);
              delete t.finalRelayPending;
              if (!existed && (recovery.rootTicketId ?? t.id) === t.id) {
                await tx.createTask(deps.recoveryTask, { ticketId: t.id, startedAt: recovery.startedAt }, { ownership: { kind: "conversation" }, background: true });
              }
              return undefined;
            }
          }
          t.finalRelayPending = true;
          t.finalRelay = { runEpoch, taskId, key, state: "pending" };
          const activeDiff = S.hasPendingWorkspaceApply(t) ? (t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff) : undefined;
          relay = compact({
            key, title: String(t.title), role: String(t.role), boardId: t.boardId, reviewTicketId: t.reviewTicketId,
            originConvId: t.originConversationId, stagedDiff: activeDiff ? cloneDurable(activeDiff) : undefined,
            uncertainReason: t.externalExecution?.uncertainReason, hasNativeSession: t.externalExecution?.sessionId ? true : undefined,
            report: cloneDurable(finalReport),
          });
          return undefined;
        });

        if (!settledRun && !finishingRelay) return;
        if (settledRun) {
          await deps.onTicketSettled?.(ticketId);
          if (waitingReason && !relay) deps.onTicketWaiting?.(ticketId, waitingReason);
          if (!relay) deps.onTicketsChanged?.();
        }
        if (parked) {
          deps.onInlineCandidateSettled?.(ticketId);
          if (interruptedContinue) await deps.resumeWaitingTicket?.(ticketId, ctx);
          return;
        }
        if (!relay && settledRun) deps.onInlineCandidateSettled?.(ticketId);
        if (relay) await deliverWorkerRelay(rt, ctx, deps, taskId, pending, relay, searchEvidence, waitingReason);

        let repeated = false, continueExternal = false;
        await commitT(rt, ctx, ticketId, async (t, st, tx) => {
          releasePendingRelay(t, runEpoch, taskId);
          if (!t || t.runEpoch !== runEpoch || t.finalRelay?.taskId !== taskId || t.finalRelay.runEpoch !== runEpoch) return COMPLETED;
          if (!await isWorkerRelayCommitted(tx, ticketId, t.finalRelay.key)) return COMPLETED;
          if (t.status === "ready" && t.externalExecution && t.wakePending && t.resumePrompt && !t.cleanupPending) {
            S.transitionTicketStatus(t, "waiting", rt.now());
            t.waiting = { reason: "time", since: rt.now(), until: rt.now(), detail: "继续已收到的补充要求" };
            continueExternal = true;
            return COMPLETED;
          }
          const rep = await TD.scheduleNextRepeatInTx(tx, st, t, rt.now(), { requireUnarchived: true, resetNextRun: true, taskId });
          repeated = rep.scheduled;
          return rep.waiting ? sleepPhase(rep.nextRunAt!, { phase: "wait_until" }) : COMPLETED;
        });
        if (repeated) deps.onTicketsChanged?.();
        if (continueExternal) await deps.resumeWaitingTicket?.(ticketId, ctx);
      },

      wait_until: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input;
        const t = (await rt.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
        if (!t || t.runEpoch !== runEpoch || t.status !== "waiting" || t.waiting?.reason !== "time" ||
          t.schedule?.plan?.pauseReason || t.schedule?.plan?.cancelledAt) {
          await commitVal(rt, ctx, ABORTED);
          return;
        }
        const until = validDeadline(t.waiting.until);
        if (until > rt.now()) return rt.sleepUntil(until, { phase: "wait_until" }, ctx);
        if (S.hasPendingWorkspaceApply(t)) {
          return rt.sleepUntil(rt.now() + 5_000, { phase: "wait_until" }, ctx);
        }
        const capDefer = deferOf(t, rt.now());
        if (capDefer != null && capDefer > rt.now()) {
          await commitT(rt, ctx, t.id, async (live) => {
            if (!live || live.runEpoch !== runEpoch || live.status !== "waiting" || !live.schedule) {
              return ABORTED;
            }
            applyCapDefer(live, capDefer, rt.now());
            return sleepPhase(capDefer, { phase: "wait_until" });
          });
          deps.onTicketsChanged?.();
          return;
        }
        if (!deps.resumeWaitingTicket) {
          throw new Error("Timed Worker waits require a host resumeWaitingTicket handler");
        }
        let shouldResume = false;
        await commitT(rt, ctx, t.id, async (live) => {
          if (!live || live.runEpoch !== runEpoch || live.status !== "waiting" || live.waiting?.reason !== "time" ||
            live.schedule?.plan?.pauseReason || live.schedule?.plan?.cancelledAt) {
            return ABORTED;
          }
          live.wakePending = true;
          if (live.activeTaskId === Number(task.id)) live.activeTaskId = undefined;
          shouldResume = true;
          return COMPLETED;
        });
        if (shouldResume) {
          void deps.resumeWaitingTicket(t.id, BG).catch((err) => console.error("[KuloScheduleWake]", err));
        }
      },
    },

    abort: (task, rt, ctx) => releaseAndAbort(rt, ctx, task.input.ticketId, task.input.runEpoch, task.id as number),
  });
}
