import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineTask, ROOT_CONVERSATION_ID, type TaskRuntime } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { evaluateInlineClaim } from "./android-delivery.js";
import { submitAutomaticChatInput } from "./chat-control.js";
import type { HubServices } from "./core/hub-kernel.js";
import { compact } from "./core/validation.js";
import {
  escapeXmlContent, formatStagedDiffRelayLines, formatWorkerInitialPrompt, formatWorkerRelayMessage,
  reconcileConsumedResumeState, type MaterializedExternalAttachment,
} from "./prompts.js";
import * as ES from "./scheduler-external-settle.js";
import { selectCitedSources } from "./search-sources.js";
import { SettingsAssistantDoc } from "./settings-doc.js";
import * as S from "./state.js";
import { settlePendingSubagentsInTx } from "./subagent-runner.js";
import {
  beginTicketRecovery, epochOutwardActions, formatOutwardActionsSummary, resolveSupersededTickets,
  type createFailureRecoveryTask,
} from "./task-recovery.js";
import { cloneDurable, isTicketClosed, type WorkerModelSelection } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import { classifyQuotaPauseFromUnanswered, isQuotaPauseCheckpoint } from "./ticket-quota-pause.js";
import { injectEventToolsInTx } from "./tool-surface.js";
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
  getExternalMemoryMode?: () => "hindsight" | "builtin" | "none";
  syncWorkerConversation?: TAsync<void>;
  prepareBuiltInStagedWorkspace?: TAsync<{ stagedCwd: string; reused: boolean; warnings?: string[] }>;
  prepareWorkerCollaborationContext?: TAsync<{ boardContext?: string; reviewContext?: string; reviewMaterialized?: MaterializedExternalAttachment[] }>;
  inspectBuiltInStagedDiff?: TAsync<P.StagedWorkspaceDiffSummary | undefined>;
  discardBuiltInStagedWorkspace?: TAsync<void>;
  onOriginConversationRelayed?: (originConversationId: number, context: Context) => Promise<void>;
  onExternalAgentQuota?: (binding: P.ExternalAgentBinding, quota: P.ExternalAgentQuotaProbeResult) => void;
  onExternalTelemetry?: (telemetry: ES.ExternalTicketTelemetry) => void;
  getWorkerModelContext?: (ticket: RO) => {
    rolePreset?: Pick<P.RolePreset, "provider" | "modelId" | "thinkingLevel">; defaultModel?: WorkerModelSelection;
  };
}

export type WorkerTicketTaskInit =
  | WorkerTicketTaskDependencies
  | (Omit<WorkerTicketTaskDependencies, "envManager" | "uploads" | "getMaxConcurrentWorkers"> & {
      services: Pick<HubServices, "envManager" | "uploads" | "settings" | "redact">;
      getMaxConcurrentWorkers?: () => number;
    });

const BG = BACKGROUND_CONTEXT;
const ABORTED = { status: "terminal", outcome: { status: "aborted" } } as const;
const COMPLETED = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const runPhase = (checkpoint: WorkerTicketTaskState) => ({ status: "running" as const, checkpoint });
const sleepPhase = (until: number, checkpoint: WorkerTicketTaskState) => ({ status: "sleeping" as const, until, checkpoint });
const isStale = (t: P.TicketRecord | undefined, epoch: number) => !t || isTicketClosed(t) || t.runEpoch !== epoch;
const isBlockedWait = (w: P.TicketWait | undefined, r: P.WorkerReportRecord | undefined) =>
  Boolean(w && (w.reason === "user" || w.reason === "coordinator") && r?.state === "blocked");

const commitVal = (rt: RT, ctx: Context, val: Awaited<ReturnType<TxFn>>) => rt.commit(async () => val, ctx);

const commitT = (
  rt: RT, ctx: Context, id: string,
  fn: (t: P.TicketRecord | undefined, st: S.KuloDurableState, tx: Parameters<TxFn>[0]) => ReturnType<TxFn>,
) => rt.commit(async (tx) => {
  const st = await tx.doc(S.KuloStateDoc);
  return fn(st.tickets[id], st, tx);
}, ctx);

function normalizeDeps(init: WorkerTicketTaskInit): WorkerTicketTaskDependencies {
  if (!("services" in init)) return init;
  const { services, ...rest } = init;
  return {
    ...rest, envManager: services.envManager, uploads: services.uploads, redact: rest.redact ?? services.redact,
    getMaxConcurrentWorkers: rest.getMaxConcurrentWorkers ?? (() => services.settings.get().executor.maxConcurrentWorkers),
  };
}

function applyCapDefer(t: P.TicketRecord, capDefer: number, now: number) {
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

export function createWorkerTicketTask(init: WorkerTicketTaskInit) {
  const deps = normalizeDeps(init);
  const redact = (v: string) => deps.redact?.(v) ?? v;
  const online = (t: RO) => TD.areTicketDevicesOnline(t, (id) => deps.envManager.getEnvDescriptor(id));
  const deferOf = (t: RO | undefined, now: number) =>
    t?.schedule && !t.wakePending ? deps.scheduledWakeDeferUntil?.(t, now) ?? null : null;

  return defineTask<WorkerTicketTaskInput, WorkerTicketTaskState, null>({
    name: "kulo.worker_ticket", version: 1, initial: () => ({ phase: "acquire_slot" }),
    phases: {
      acquire_slot: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input;
        for (;;) {
          let notified = false, waitForSlot = false;
          let started: { ticketId: string; workerConvId: number; runEpoch: number } | undefined;
          let waitingReason: P.TicketWait["reason"] | undefined;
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
            if (t!.waiting && t!.waiting.reason !== "project") {
              if (S.hasActiveSubagents(st, t!.id)) {
                S.transitionTicketStatus(t!, "pausing", now);
                return sleepPhase(now + 300, { phase: "acquire_slot" });
              }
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
              if (S.hasActiveSubagents(st, t!.id)) {
                S.transitionTicketStatus(t!, "pausing", now);
                t!.updatedAt = now;
                return sleepPhase(now + 300, { phase: "acquire_slot" });
              }
              return park("env");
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
              !cur || cur.status !== "queued" || cur.runEpoch !== runEpoch || cur.waiting
              || (capDefer != null && capDefer > rt.now()) || deps.ticketAgentBlock?.(cur)
              || !online(cur) || snap.slots.holders.includes(cur.id)
              || snap.slots.holders.length < deps.getMaxConcurrentWorkers()
            ) break;
          }
        }
      },

      run_worker: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input;
        const snap = await rt.snapshot(S.KuloStateDoc, ctx);
        const t = snap?.tickets[ticketId];
        if (isStale(t, runEpoch)) {
          let curRun = false;
          await commitT(rt, ctx, ticketId, async (cur, st) => {
            if (cur?.runEpoch === runEpoch) {
              S.releaseSlot(st, ticketId);
              curRun = true;
            }
            return ABORTED;
          });
          if (curRun) {
            await deps.onTicketSettled?.(ticketId);
            deps.onTicketsChanged?.();
          }
          return;
        }
        const agentBlock = deps.ticketAgentBlock?.(t!);
        if (agentBlock) {
          await commitT(rt, ctx, t!.id, async (cur) => (!cur || cur.runEpoch !== runEpoch ? ABORTED : applyAgentBlock(cur, agentBlock, rt.now())));
          return;
        }
        try { TD.bindDispatchedAttachments(deps.uploads, t!); }
        catch (err) {
          const unansweredDetail = redact(err instanceof Error ? err.message : String(err));
          await commitVal(rt, ctx, runPhase({ phase: "deliver_report", unansweredReason: "无法准备工单输入附件", unansweredDetail }));
          return;
        }
        if (t!.externalExecution) {
          await ES.startExternalWorkerRun(deps, t!, task.input, rt, ctx);
          return;
        }

        try {
          if (t!.executionDomain !== "android") {
            let activeStaged = S.getActiveStagedCwd(t!);
            if (t!.workspaceStaging?.mode === "staged" && t!.projectId && deps.prepareBuiltInStagedWorkspace) {
              const prep = await deps.prepareBuiltInStagedWorkspace(t!, ctx);
              activeStaged = prep.stagedCwd;
              await commitT(rt, ctx, t!.id, async (cur) => {
                if (!cur || cur.runEpoch !== runEpoch || cur.status !== "running") return undefined;
                cur.workspaceStaging = compact({ mode: "staged" as const, stagedCwd: prep.stagedCwd, warnings: prep.warnings?.length ? prep.warnings : undefined });
                cur.updatedAt = rt.now();
                return undefined;
              });
            }
            const effDir = activeStaged ?? t!.workspaceDir;
            const modeRec = snap?.ticketExecutionModes?.[t!.id];
            const execEnv = deps.envManager.createWorkerExecutionEnv(t!.envId, effDir, compact({
              scratchDir: t!.scratchDir, projectId: t!.projectId, grantRevision: t!.grantRevision,
              readOnly: t!.readOnly, executionKey: t!.id, stagedTaskId: activeStaged ? t!.id : undefined,
              executionMode: modeRec?.runEpoch === t!.runEpoch ? modeRec.mode : undefined,
            }));
            for (const dir of [effDir, ...(t!.scratchDir ? [t!.scratchDir] : [])]) {
              const r = await execEnv.createDir(dir, { recursive: true }, ctx);
              if (!r.ok) throw new Error(r.error.message);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code) : undefined;
          if (code === "staged_workspace_oversized" || !deps.envManager.getEnvDescriptor(t!.envId)?.online) {
            await commitT(rt, ctx, ticketId, async (cur) => {
              if (cur && !isStale(cur, runEpoch)) {
                if (code === "staged_workspace_oversized") {
                  const q = `${msg}\n是否确认授权在原项目目录直接修改，或缩小任务范围？`;
                  cur.latestReport = { state: "blocked", summary: msg, question: q, at: rt.now() };
                  cur.waiting = { reason: "user", since: rt.now(), detail: q };
                } else {
                  cur.waiting = { reason: "env", since: rt.now(), detail: msg };
                  S.transitionTicketStatus(cur, "pausing", rt.now());
                }
              }
              return runPhase({ phase: "deliver_report" });
            });
            return;
          }
          await commitVal(rt, ctx, runPhase({ phase: "deliver_report", unansweredReason: `Environment '${t!.envId}' preparation failed: ${msg}` }));
          return;
        }

        const prepT = (await rt.snapshot(S.KuloStateDoc, ctx))?.tickets[t!.id];
        if (!prepT || prepT.runEpoch !== runEpoch || prepT.status !== "running") {
          await commitVal(rt, ctx, ABORTED);
          return;
        }
        const workerConv = await rt.conversation(t!.workerConversationId as never, ctx);
        if (!workerConv) {
          await commitVal(rt, ctx, runPhase({ phase: "deliver_report", unansweredReason: "Worker conversation record missing" }));
          return;
        }
        await deps.syncWorkerConversation?.(prepT, ctx);
        const pendPrompt = prepT.resumePrompt;
        const pendAtts = [...(prepT.resumeAttachmentIds ?? [])];
        const collab = !task.input.promptOverride && deps.prepareWorkerCollaborationContext
          ? await deps.prepareWorkerCollaborationContext(prepT, ctx).catch(() => undefined) : undefined;
        const rawPrompt = task.input.promptOverride
          ? pendPrompt && pendPrompt !== task.input.promptOverride
            ? `${task.input.promptOverride}\n\n<follow_up>\n${escapeXmlContent(pendPrompt.trim())}\n</follow_up>`
            : task.input.promptOverride
          : formatWorkerInitialPrompt(prepT, compact({ ...collab, followUp: pendPrompt?.trim() ? pendPrompt : undefined }));
        const promptContent = deps.uploads.buildMultimodalContent(rawPrompt, [...new Set([...(task.input.attachmentIds ?? []), ...pendAtts])]).content;
        const sub = await workerConv.submit({ type: "input", content: promptContent, requestId: `kulo:worker-run:${t!.id}:${runEpoch}` }, ctx);
        if (pendPrompt !== undefined || pendAtts.length) {
          await commitT(rt, ctx, t!.id, async (cur) => {
            if (cur?.runEpoch === runEpoch) reconcileConsumedResumeState(cur, pendPrompt, pendAtts);
            return undefined;
          });
        }
        const settled = await sub.wait(ctx);
        await workerConv.waitForIdle(ctx);
        let fallbackSummary: string | undefined, unansweredReason: string | undefined, unansweredDetail: string | undefined;
        if (settled.status === "done" && settled.type === "input") {
          fallbackSummary = ES.extractFallbackAssistantText((await rt.context(t!.workerConversationId as never, ctx)).entries);
        } else if (settled.status === "unanswered") {
          unansweredReason = settled.reason;
          if (settled.detail !== undefined) unansweredDetail = typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail);
        }
        await commitVal(rt, ctx, runPhase(compact({ phase: "deliver_report" as const, fallbackSummary, unansweredReason, unansweredDetail })));
      },

      external_wait: async (task, rt, ctx) => {
        await ES.pollExternalWorkerRun(deps, task.input, task.state.checkpoint.failures ?? 0, rt, ctx);
      },

      deliver_report: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input;
        const cp = task.state.checkpoint;
        const snap = await rt.snapshot(S.KuloStateDoc, ctx);
        const pending = snap?.tickets[ticketId];
        if (!pending || pending.runEpoch !== runEpoch) {
          await commitVal(rt, ctx, ABORTED);
          return;
        }
        const quotaCp = isQuotaPauseCheckpoint(cp);
        if (S.hasActiveSubagents(snap!, pending.id)) {
          await commitT(rt, ctx, pending.id, async (cur) => {
            if (cur?.runEpoch === runEpoch && (cur.waiting || quotaCp)) S.transitionTicketStatus(cur, "pausing", rt.now());
            return sleepPhase(rt.now() + 300, cp);
          });
          return;
        }
        const relTarget = !pending.waiting && quotaCp ? { ...pending, waiting: { reason: "quota" as const, since: rt.now() } } : pending;
        const cleanup = await deps.prepareTicketRelease?.(relTarget, ctx);
        let builtInDiff: P.StagedWorkspaceDiffSummary | undefined;
        let builtInZeroDiscarded = false, extZeroDiscarded = false;
        let parked = false, interruptedContinue = false, settledRun = false;
        let waitingReason: P.TicketWait["reason"] | undefined;
        let relay: {
          ticketId: string; title: string; role: string; boardId?: string; reviewTicketId?: string; originConvId?: number;
          report: P.WorkerReportRecord; stagedDiff?: P.StagedWorkspaceDiffSummary;
          uncertainReason?: P.ExternalAgentUncertainReason; hasNativeSession?: boolean;
        } | undefined;
        const willReady = !pending.waiting && !cp.unansweredReason
          && (!pending.latestReport || pending.latestReport.state === "ready" || pending.latestReport.state === "progress");
        const ws = pending.workspaceStaging, ext = pending.externalExecution;
        if (
          !ext && ws?.mode === "staged" && ws.stagedCwd && !ws.appliedAt && !ws.discardedAt && !isTicketClosed(pending)
          && !(pending.waiting && pending.waiting.reason !== "quota" && !isBlockedWait(pending.waiting, pending.latestReport))
          && deps.inspectBuiltInStagedDiff
        ) {
          builtInDiff = await deps.inspectBuiltInStagedDiff(pending, ctx).catch(() => undefined);
          if (builtInDiff && !builtInDiff.hasChanges && willReady && !cleanup?.cleanupPending && deps.discardBuiltInStagedWorkspace) {
            await deps.discardBuiltInStagedWorkspace(pending, ctx).catch(() => {});
            builtInZeroDiscarded = true;
          }
        }
        if (
          ext?.workspaceMode === "staged" && ext.stagedCwd && !ext.stagedAppliedAt && ext.stagedDiff?.hasChanges === false
          && ext.runId && willReady && !cleanup?.cleanupPending && !isTicketClosed(pending)
        ) {
          await deps.envManager.requestExternalAgent(pending.envId, { operation: "close", runId: ext.runId, discardStaged: true }).catch(() => {});
          extZeroDiscarded = true;
        }
        const { evidence, availableSources } = ES.collectSearchEvidence(
          pending.workerConversationId ? (await rt.context(pending.workerConversationId as never, ctx)).entries : [],
        );

        await commitT(rt, ctx, ticketId, async (t, st, tx) => {
          if (!t || t.runEpoch !== runEpoch) return COMPLETED;
          if (cleanup) t.cleanupPending = cleanup.cleanupPending;
          settledRun = true;
          if (t.activeTaskId === (task.id as number)) t.activeTaskId = undefined;
          const now = rt.now();
          t.updatedAt = now;
          if (isTicketClosed(t)) {
            S.releaseSlot(st, t.id);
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
              const until = t.waiting.until;
              if (until === undefined || !Number.isFinite(until) || until < 0) throw new Error("Timed Worker wait requires a valid deadline");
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
              })
            : undefined;
          if (quotaPause) {
            attachBuiltInDiff(t, builtInDiff);
            t.quotaPause = quotaPause;
            t.waiting = { reason: "quota", since: now, detail: quotaPause.errorMessage };
            t.latestReport = { state: "progress", summary: `额度已暂停：${quotaPause.errorMessage}`, at: now };
            t.recovery = undefined;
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
          if (t.workspaceStaging?.mode === "staged" && !t.workspaceStaging.appliedAt && !t.workspaceStaging.discardedAt) {
            if (builtInZeroDiscarded && finalReport.state === "ready") {
              t.workspaceStaging.discardedAt = now;
              delete t.workspaceStaging.stagedCwd;
              delete t.workspaceStaging.stagedDiff;
            } else attachBuiltInDiff(t, builtInDiff);
          }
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
          } else t.waiting = undefined;
          S.releaseSlot(st, t.id, { releaseWrite: !S.hasPendingWorkspaceApply(t) });
          if (finalReport.state === "ready") resolveSupersededTickets(st, t, now);
          if (finalReport.state === "failed" && deps.recoveryTask) {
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
          const activeDiff = S.hasPendingWorkspaceApply(t) ? (t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff) : undefined;
          relay = compact({
            ticketId: String(t.id), title: String(t.title), role: String(t.role),
            boardId: t.boardId, reviewTicketId: t.reviewTicketId, originConvId: t.originConversationId,
            stagedDiff: activeDiff ? cloneDurable(activeDiff) : undefined,
            uncertainReason: t.externalExecution?.uncertainReason, hasNativeSession: t.externalExecution?.sessionId ? true : undefined,
            report: cloneDurable(finalReport),
          });
          return undefined;
        });

        if (settledRun) {
          await deps.onTicketSettled?.(ticketId);
          if (waitingReason) deps.onTicketWaiting?.(ticketId, waitingReason);
          deps.onTicketsChanged?.();
        }
        if (parked) {
          deps.onInlineCandidateSettled?.(ticketId);
          if (interruptedContinue) await deps.resumeWaitingTicket?.(ticketId, ctx);
          return;
        }
        if (!relay) deps.onInlineCandidateSettled?.(ticketId);
        if (pending.externalExecution && relay && deps.retainExternalMemory) {
          await deps.retainExternalMemory(pending, relay.report, ctx).catch(() => {});
        }
        if (relay) {
          const targetConv = (await rt.conversation((relay.originConvId ?? ROOT_CONVERSATION_ID) as never, ctx))
            ?? (await rt.conversation(ROOT_CONVERSATION_ID, ctx));
          if (targetConv) {
            const { title, role, boardId, reviewTicketId, report, stagedDiff, uncertainReason, hasNativeSession } = relay;
            const sources = selectCitedSources([report.summary, report.deliverable ?? ""].join("\n"), availableSources);
            const searchSuggestions = sources.length
              ? [...new Set(evidence.flatMap((d) => (typeof d?.searchSuggestions === "string" && d.searchSuggestions.length <= 24_000 ? [d.searchSuggestions] : [])))].slice(-3)
              : [];
            const relayText = formatWorkerRelayMessage(compact({
              ticketId, title, role, boardId, reviewTicketId, report,
              stagedLines: stagedDiff ? formatStagedDiffRelayLines(stagedDiff) : [], sources, uncertainReason, hasNativeSession,
            }));
            const eventTools = ES.resolveRelayEventTools(stagedDiff, boardId, report);
            if (deps.onOriginConversationRelayed) await deps.onOriginConversationRelayed(Number(targetConv.id), ctx).catch(() => {});
            let notifyInline = false;
            await commitT(rt, ctx, ticketId, async (cur, st, tx) => {
              if (cur?.deliveryClaim === "claimed_inline") return undefined;
              if (cur?.deliveryClaim === "inline_waiting") {
                const ev = evaluateInlineClaim({ ticket: cur, report, stagedDiff, workerArtifacts: st.workerArtifacts?.[ticketId], sources });
                notifyInline = true;
                if (ev.canClaimInline && ev.inlineResult) {
                  if (ev.inlineTools.length) await injectEventToolsInTx(tx, targetConv.id, ev.inlineTools);
                  cur.deliveryClaim = "claimed_inline";
                  cur.inlineResult = ev.inlineResult;
                  return undefined;
                }
                cur.deliveryClaim = "escalated";
              }
              if (eventTools.length) await injectEventToolsInTx(tx, targetConv.id, eventTools);
              await submitAutomaticChatInput(tx, targetConv, {
                type: "input", content: relayText, whenBusy: "followUp", requestId: `kulo:relay:${ticketId}:${runEpoch}`,
                entry: {
                  kind: S.WorkerRelayEntry.kind,
                  data: compact({
                    ticketId, title, role, state: report.state, summary: report.summary, deliverable: report.deliverable ?? null,
                    pendingAssets: report.attachments?.length ? report.attachments.map((a) => a.id) : undefined,
                    question: report.question ?? null, sources: sources.length ? sources : undefined,
                    searchSuggestions: searchSuggestions.length ? searchSuggestions : undefined,
                  }),
                },
              });
              return undefined;
            });
            if (notifyInline) deps.onInlineCandidateSettled?.(ticketId);
          }
        }

        let repeated = false, continueExternal = false;
        await commitT(rt, ctx, ticketId, async (t, st, tx) => {
          if (t?.runEpoch === runEpoch) delete t.finalRelayPending;
          const originAlive = Boolean(t && TD.isTicketOriginTopicAlive(st, await tx.doc(SettingsAssistantDoc), t.originTopicId, true));
          if (t?.runEpoch === runEpoch && t.status === "ready" && t.externalExecution && t.wakePending && t.resumePrompt && !t.cleanupPending) {
            S.transitionTicketStatus(t, "waiting", rt.now());
            t.waiting = { reason: "time", since: rt.now(), until: rt.now(), detail: "继续已收到的补充要求" };
            continueExternal = true;
            return COMPLETED;
          }
          if (t?.runEpoch === runEpoch && t.status === "ready" && t.schedule?.repeatEverySeconds && t.schedule.deletedAt === undefined && originAlive) {
            const now = rt.now();
            const nextRunAt = TD.computeNextRepeatRunAt({ ...t.schedule, nextRunAt: null }, now);
            t.schedule.nextRunAt = nextRunAt;
            t.updatedAt = now;
            repeated = true;
            if (S.hasPendingWorkspaceApply(t)) return COMPLETED;
            t.waiting = { reason: "time", since: now, until: nextRunAt, detail: "等待下次定时执行" };
            S.transitionTicketStatus(t, "waiting", now);
            t.activeTaskId = Number(task.id);
            return sleepPhase(nextRunAt, { phase: "wait_until" });
          }
          return COMPLETED;
        });
        if (repeated) deps.onTicketsChanged?.();
        if (continueExternal) await deps.resumeWaitingTicket?.(ticketId, ctx);
      },

      wait_until: async (task, rt, ctx) => {
        const { ticketId, runEpoch } = task.input;
        const t = (await rt.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
        if (!t || t.runEpoch !== runEpoch || t.status !== "waiting" || t.waiting?.reason !== "time") {
          await commitVal(rt, ctx, ABORTED);
          return;
        }
        const until = t.waiting.until;
        if (until === undefined || !Number.isFinite(until) || until < 0) throw new Error("Timed Worker wait requires a valid deadline");
        if (until > rt.now()) {
          await rt.sleepUntil(until, { phase: "wait_until" }, ctx);
          return;
        }
        if (S.hasPendingWorkspaceApply(t)) {
          await rt.sleepUntil(rt.now() + 5_000, { phase: "wait_until" }, ctx);
          return;
        }
        const capDefer = deferOf(t, rt.now());
        if (capDefer != null && capDefer > rt.now()) {
          await commitT(rt, ctx, t.id, async (live) => {
            if (!live || live.runEpoch !== runEpoch || live.status !== "waiting" || !live.schedule) return ABORTED;
            applyCapDefer(live, capDefer, rt.now());
            return sleepPhase(capDefer, { phase: "wait_until" });
          });
          deps.onTicketsChanged?.();
          return;
        }
        if (!deps.resumeWaitingTicket) throw new Error("Timed Worker waits require a host resumeWaitingTicket handler");
        let shouldResume = false;
        await commitT(rt, ctx, t.id, async (live) => {
          if (!live || live.runEpoch !== runEpoch || live.status !== "waiting" || live.waiting?.reason !== "time") return ABORTED;
          live.wakePending = true;
          if (live.activeTaskId === Number(task.id)) live.activeTaskId = undefined;
          shouldResume = true;
          return COMPLETED;
        });
        if (shouldResume) void deps.resumeWaitingTicket(t.id, BG).catch((err) => console.error("[KuloScheduleWake]", err));
      },
    },

    abort: async (task, rt, ctx) => {
      let settled = false;
      await commitT(rt, ctx, task.input.ticketId, async (t, st) => {
        if (t?.runEpoch === task.input.runEpoch) {
          S.releaseSlot(st, task.input.ticketId);
          settled = true;
          if (t.activeTaskId === (task.id as number)) t.activeTaskId = undefined;
        }
        return ABORTED;
      });
      if (settled) {
        await deps.onTicketSettled?.(task.input.ticketId);
        deps.onTicketsChanged?.();
      }
    },
  });
}
