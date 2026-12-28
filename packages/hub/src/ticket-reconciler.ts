import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, TaskId } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import * as P from "@kulo/protocol";
import { assertExactWorkerAccess } from "./agent-routing.js";
import type { AndroidCalls } from "./capability-kernel.js";
import { externalPermissionFingerprint } from "./action-confirmations.js";
import { checkWorkerModelInTx, ensureConfirmedWorker } from "./worker-model-runtime.js";
import { WorkerModelError } from "./worker-model.js";
import { skipScheduledAlarmInTx } from "./workspace-schedule.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import { marksPrivateHealthTurn } from "./builtin-memory-entries.js";
import { privateMetadata } from "./orchestrator-tool-overflow.js";
import type { AcpMainBrainRelayDispatch } from "./chat-control.js";
import { publishExecutionAsset } from "./content-assets.js";
import { compact } from "./core/validation.js";
import { connectionPermitted, currentConnectionRequest, liveTicketConnections, privateConnectionChat, privateConnectionExecutor } from "./connection-access.js";
import { EXECUTION_FILE_CHUNK_BYTES, writeExecutionFile } from "./execution-files.js";
import {
  assertExternalAgentScope, createExternalAgentToolHandler, ExternalAgentToolError, McpOutputTurn,
  type ExternalAgentReportFile, type ExternalAgentToolHost,
  type ExternalAgentToolScope,
} from "./external-agent-tools.js";
import type { HubComputerController } from "./hub-computer-controller.js";
import type { HubConnectionsBridge } from "./hub-connections-bridge.js";
import type { HubHostActions } from "./hub-host-actions.js";
import type { HubWatchdog } from "./restart-gate.js";
import { KuloMediaJobsDoc } from "./media-jobs.js";
import { hasMediaWait, matchesMediaDelivery, reconcileMediaWait } from "./ticket-media-wait.js";
import { authorityEpoch, contextAuthorityStampInTx, nativeMemoryScope, nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { isWorkerProjectGrantCurrent, matchesWorkerProjectGrant, workerSessionScope } from "./worker-project-scope.js";
import { memberTicketInScope } from "./workspace-binding.js";
import { reconcileWorkspaceRestores, sealMemberCheckpoint } from "./workspace-checkpoints.js";
import { memberRequestId } from "./member-execution-tools.js";
import { canAnswerWorkerPermission, isWorkerRelayOriginCurrent, matchesWorkerRelayRun } from "./scheduler-relay.js";
import { publishMemberUpdate } from "./workspace-delivery.js";
import { reportDelegatedProgressInTx } from "./work-progress.js";
import { formatConnectionRequestMessage, formatWorkerRelayMessage } from "./prompts/events-and-jobs.js";
import { formatWorkerInitialPrompt } from "./prompts/external-agent.js";
import { spillOversizedReport } from "./report-overflow.js";
import { RESTART_GATE_WAIT_TOKEN_PREFIX } from "./restart-gate.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { SettingsAssistantDoc } from "./settings-assistant.js";
import { KuloSettingsDoc, resolveEffectiveIdentityDir } from "./settings.js";
import * as S from "./state.js";
import { bumpModelEscalationEpoch, cloneDurable, discardStagedMetadataInTx, isTicketClosed, sha256Hex, stagedInfoOf } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import type { TicketStagedApplyService } from "./ticket-quota-pause.js";
import { abortTicketConversations, canParkTicket, isDeliveringTicketReport, type DisabledMemberRun } from "./ticket-stop.js";
import type { SteerTicketParams } from "./tools-router.js";
import { sanitizeDiskFilename } from "./uploads.js";
import { canUseUploadSource } from "./upload-access.js";

const BG = BACKGROUND_CONTEXT;
const DONE_SUB = new Set(["ready", "failed", "stopped"]);
const usesEnv = (t: Readonly<P.TicketRecord>, envId: string) => t.envId === envId || TD.androidTargetsOf(t).includes(envId);

type ReconcilerDeps = Pick<TD.TicketCoreDeps, "harness" | "envManager" | "projects" | "connectionManager" | "runtimeGates"> & {
  config?: { stateDir: string };
  ports: {
    discardOutput?: (runId: string) => void;
    watchdog: Pick<HubWatchdog, "untrack">;
    computer: Pick<HubComputerController, "buildTicketSessionCleanupTasks">;
    hostActions: Pick<HubHostActions, "relayRequest">;
    connectionsBridge: Pick<HubConnectionsBridge, "resumeConnectionDecision">;
    stagedApply: Pick<TicketStagedApplyService, "discardTicketStagedWorkspace">;
    remoteAgents?: { isRemoteTicket: (t: Readonly<P.TicketRecord>) => boolean; request: (req: P.ExternalAgentRequest) => Promise<P.ExternalAgentResponse> };
    workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
    rescheduleStopped?: (ticketId: string, epoch: number) => Promise<boolean>;
    notifyInlineWaiters: (ticketId: string) => void;
    ensureTopicWatchedByConversation: (conversationId: number, ctx: Context) => Promise<void>;
    broadcastProjects: () => Promise<void>;
    steerTicket: (params: SteerTicketParams, ctx: Context) => Promise<P.TicketCardView>;
    onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, ctx: Context) => Promise<unknown> | void;
  };
};

export class TicketReconciler {
  #envTransition = Promise.resolve();
  #waitTransition = Promise.resolve();
  readonly #parking = new Map<string, Promise<void>>();

  constructor(private readonly d: ReconcilerDeps) {}

  isParking(id: string) { return this.#parking.has(id); }
  #online = (t: Readonly<P.TicketRecord>) => TD.isOnlineTicket(this.d.envManager, t);
  #tickets = async () => Object.values((await this.d.harness.snapshot(S.KuloStateDoc, BG))?.tickets ?? {});

  #editTicket(id: string, ctx: Context, fn: (live: P.TicketRecord, st: S.KuloDurableState) => void) {
    return this.d.harness.commit(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc), live = st.tickets[id];
      if (live) fn(live, st);
    }, ctx);
  }

  queueWaitReconcile(delivery?: { ticketId: string; jobId: string }) {
    const run = this.#waitTransition.then(async () => {
      const { harness, runtimeGates, ports, connectionManager } = this.d;
      if (runtimeGates.isClosed()) return;
      const tickets = async () => {
        if (!delivery) return this.#tickets();
        const t = (await harness.snapshot(S.KuloStateDoc, BG))?.tickets[delivery.ticketId];
        return t && matchesMediaDelivery(t, delivery.jobId) ? [t] : [];
      };
      for (const t of await tickets()) {
        if (!hasMediaWait(t) || !S.isTicketUnfinished(t)) continue;
        await harness.commit(async tx => {
          const state = await tx.doc(S.KuloStateDoc), live = state.tickets[t.id];
          if (!live || !hasMediaWait(live) || (delivery && !matchesMediaDelivery(live, delivery.jobId))) return;
          const jobs = (await tx.doc(KuloMediaJobsDoc)).jobs;
          reconcileMediaWait(live, jobs, state.workerArtifacts?.[live.id] ?? [], s => connectionManager.redact(P.redactSensitiveText(s)));
        }, BG);
      }
      for (const t of await tickets()) {
        if ((t.status !== "running" && t.status !== "pausing") || (t.waiting?.reason === "quota" && t.activeTaskId !== undefined)) {
          continue;
        }
        const w = t.waiting ?? (t.latestReport?.state === "blocked"
          ? { reason: "coordinator" as const, since: Date.now(), detail: t.latestReport.question ?? t.latestReport.summary } : undefined);
        if (w) await this.parkTicket(t.id, w);
      }
      const recovering = runtimeGates.isRecovering();
      for (const t of await tickets()) {
        if (t.status !== "waiting") continue;
        if (!recovering && t.wakePending && t.waiting?.reason !== "quota") await this.resumeWaitingTicket(t.id, BG);
        else if (t.waiting?.reason === "connection") await this.relayConnectionRequest(t.id);
        else if (t.waiting?.reason === "coordinator" && t.waiting.waitToken?.startsWith("host-action-req:")) await ports.hostActions.relayRequest(t.id);
      }
    });
    this.#waitTransition = run.catch((e) => console.error("[KuloWaitReconcile]", e));
    // Let media delivery retry a failed transaction without poisoning subsequent scans.
    return delivery ? run : this.#waitTransition;
  }

  queueEnvReconcile() {
    this.#envTransition = this.#envTransition.then(async () => {
      const { harness, envManager, projects, runtimeGates, ports } = this.d;
      if (runtimeGates.isClosed() || runtimeGates.isRecovering()) return;
      for (const t of await this.#tickets()) {
        if (!S.isTicketUnfinished(t) || (t.externalExecution && t.status === "running")) continue;
        if (!this.#online(t) && (t.status === "running" || t.status === "queued" || t.status === "pausing")) {
          await this.parkTicket(t.id, { reason: "env", since: Date.now(), detail: "等待执行设备上线" });
        }
      }
      for (const env of envManager.listEnvs()) {
        if (!env.online) continue;
        if (env.executionKind !== "native-device") {
          try {
            await projects.reconcileDevice(env.id);
            await reconcileWorkspaceRestores(this.d, env.id);
          } catch (e) {
            console.error(`[KuloProjects:reconcile:${env.id}]`, e);
          }
        }
        const cur = await harness.snapshot(S.KuloStateDoc, BG);
        for (const t of Object.values(cur?.tickets ?? {})) {
          if (!usesEnv(t, env.id) || !t.cleanupPending || cur?.slots.holders.includes(t.id)) continue;
          const cleanup = await this.releaseTicketExecution(t, { park: Boolean(t.waiting) && S.isTicketUnfinished(t) });
          await this.#editTicket(t.id, BG, (live, st) => {
            if (live.runEpoch !== t.runEpoch) return;
            live.cleanupPending = cleanup.cleanupPending;
            if (!cleanup.cleanupPending && (isTicketClosed(live) || (live.status === "ready" && !S.hasPendingWorkspaceApply(live)))) {
              discardStagedMetadataInTx(live, Date.now(), { includeExternal: isTicketClosed(live) });
            }
            if (!cleanup.cleanupPending && live.status !== "running" && live.status !== "pausing") {
              S.releaseSlot(st, live.id);
            }
          });
          if (!cleanup.cleanupPending && t.schedule?.plan?.stopRequestedAt && await ports.rescheduleStopped?.(t.id, t.runEpoch)) {
            runtimeGates.resumeIfNotRecovering();
          }
        }
        for (const t of await this.#tickets()) {
          const readyToWake = t.wakePending || t.waiting?.reason === "env" || (t.waiting?.reason === "time" && (t.waiting.until ?? 0) <= Date.now());
          if (usesEnv(t, env.id) && this.#online(t) && t.status === "waiting" && !t.cleanupPending && t.waiting?.reason !== "quota" && readyToWake) {
            await this.resumeWaitingTicket(t.id, BG);
          }
        }
      }
      await ports.broadcastProjects();
      await runtimeGates.broadcastTickets(BG);
    }).catch((e) => console.error("[KuloEnvReconcile]", e));
    return this.#envTransition;
  }

  async relayConnectionRequest(ticketId: string) {
    const { harness, connectionManager, runtimeGates, ports } = this.d;
    const t = (await harness.snapshot(S.KuloStateDoc, BG))?.tickets[ticketId];
    if (!t || t.status !== "waiting" || t.waiting?.reason !== "connection" || !t.waiting.waitToken) return;
    const req = await connectionManager.getRequest(t.waiting.waitToken);
    if (!req || req.ticketId !== t.id || req.conversationId !== t.workerConversationId) return;
    if (req.status !== "pending") {
      await ports.connectionsBridge.resumeConnectionDecision(req.id, req.status === "approved", BG);
      return;
    }
    const origin = await harness.conversation(TD.originConvIdOf(t), BG);
    if (!origin) return;
    const payload = JSON.stringify({ requestId: req.id, ticketId, connectionId: req.connectionId, reason: req.reason });
    const submitted = await harness.commit(async (tx) => {
      const acpMainBrain = P.isMainBrainProviderId((t.relayAssistant ?? (await tx.doc(KuloSettingsDoc)).model)?.mainBrain?.provider);
      const live = await tx.doc(S.KuloStateDoc);
      if (live.tickets[t.id]?.waiting?.waitToken !== req.id || !await isWorkerRelayOriginCurrent(tx, t)) return;
      const record = connectionManager.getConnectionRecord(req.connectionId);
      if (!currentConnectionRequest(t, req) || connectionManager.getRequest(req.id)?.status !== "pending" || !record ||
          !privateConnectionChat(live, TD.originConvIdOf(t)) || !connectionPermitted(record, privateConnectionExecutor(t.memberExecution))) return false;
      return TD.submitOriginEventInTx(tx, origin, {
        content: connectionManager.redact(formatConnectionRequestMessage(payload, { acpMainBrain })),
        requestId: `kulo:connection-request:${req.id}`, entryKind: S.CoordinatorEventEntry.kind,
        entryData: { eventKind: "connection_request", requestId: req.id, ticketId, connectionId: req.connectionId, createdAt: Date.now() },
        eventTools: ["kulo_connections", "kulo_connection_decide", "kulo_connection_grant"],
      });
    }, BG);
    if (submitted === false) {
      if (connectionManager.getRequest(req.id)?.status === "pending") connectionManager.decide(req.id, false);
      await ports.connectionsBridge.resumeConnectionDecision(req.id, false, BG);
      return;
    }
    if (submitted?.acpRelay && ports.onAcpMainBrainRelay) {
      await ports.ensureTopicWatchedByConversation(Number(origin.id), BG).catch(() => {});
      await Promise.resolve(ports.onAcpMainBrainRelay(submitted.acpRelay, BG)).catch(() => {});
    }
    await runtimeGates.broadcastTickets(BG);
  }

  async releaseTicketExecution(t: Readonly<P.TicketRecord>, opts: { park?: boolean } = {}): Promise<{ cleanupPending: boolean }> {
    const { harness, envManager, connectionManager, ports } = this.d;
    try {
      let extPending = false;
      const ext = t.externalExecution, runId = ext?.runId, staged = stagedInfoOf(t);
      if (runId) ports.discardOutput?.(runId);
      const isRemote = Boolean(ports.remoteAgents?.isRemoteTicket(t));
      if (runId && !(isRemote && opts.park)) {
        const reqExt = (r: P.ExternalAgentRequest) => isRemote ? ports.remoteAgents!.request(r) : envManager.requestExternalAgent(t.envId, r);
        await Promise.allSettled([reqExt({ operation: "cancel", runId })]);
        const discard = isTicketClosed(t) && staged.active;
        const [closed] = await Promise.allSettled([reqExt({ operation: "close", runId, ...(discard ? { discardStaged: true } : {}) })]);
        extPending = closed!.status !== "fulfilled" || closed.value.type !== "run"
          || closed.value.run.id !== runId || closed.value.run.taskId !== t.id || closed.value.run.quiescent !== true
          || (t.delegation?.admission !== undefined && (closed.value.run.kind !== ext!.binding.kind
            || t.delegation.admission.runId !== runId || t.delegation.admission.runEpoch !== closed.value.run.runEpoch));
      }
      if (ext) {
        const st = await harness.snapshot(S.KuloStateDoc, BG);
        const retiring = isTicketClosed(t) || t.status === "pausing";
        extPending ||= Object.values(st?.tickets ?? {}).some((c) => c.id !== t.id && c.parentTicketId === t.id && (c.cleanupPending || (retiring && S.isTicketUnfinished(c))));
      }
      const discardBuiltIn = staged.kind === "builtin" && staged.active && (isTicketClosed(t) || (t.status === "ready" && !S.hasPendingWorkspaceApply(t)));
      const [conn, worker, ...computer] = await Promise.allSettled([
        connectionManager.revoke(t.id),
        ext || t.executionDomain === "android"
          ? Promise.resolve({ cleanupPending: extPending })
          : (async () => {
              const rel = await envManager.releaseWorkerExecutionEnv(t.envId, S.getEffectiveWorkspaceDir(t), { scratchDir: t.scratchDir, executionKey: t.id });
              if (!rel.cleanupPending && t.memberExecution && t.projectId && !staged.active) {
                const mode = (await harness.snapshot(S.KuloStateDoc, BG))?.ticketExecutionModes?.[t.id];
                if (t.trustedWorkspaceWrite || mode?.mode === "trusted") await sealMemberCheckpoint(envManager, t, memberRequestId(t));
              }
              const stg = !rel.cleanupPending && discardBuiltIn ? await ports.stagedApply.discardTicketStagedWorkspace(t) : false;
              return { cleanupPending: rel.cleanupPending || stg };
            })(),
        ...TD.androidTargetsOf(t).map(async (deviceId) => {
          const res = await envManager.cancelAndroid(deviceId, {
            version: 1, controlId: `retire-${sha256Hex(`${t.id}:${t.runEpoch}:${deviceId}:${opts.park ? "park" : "stop"}`)}`,
            ticketId: t.id, runEpoch: t.runEpoch, reason: opts.park ? "task_epoch_parked" : "task_epoch_retired",
          });
          if (!res.quiescent && !(opts.park && res.epochQuiescent === true && res.resourcesRetained === true)) {
            throw new Error("手机任务尚未确认静止。");
          }
        }),
        ...ports.computer.buildTicketSessionCleanupTasks(t.id, compact({ ...opts, inheritedBrowserSession: t.inheritedBrowserSession })),
      ]);
      if (worker!.status === "rejected") throw worker!.reason;
      return { cleanupPending: conn!.status === "rejected" || worker!.value.cleanupPending || computer.some((r) => r.status === "rejected") };
    } catch (e) {
      console.error(`[KuloCleanup:${t.id}]`, e);
      return { cleanupPending: true };
    }
  }

  async parkDisabledMember(memberId: string) {
    const state = await this.d.harness.snapshot(S.KuloStateDoc, BG);
    const active = Object.values(state?.tickets ?? {}).filter(t => canParkTicket(t, state, { memberId, runEpoch: t.runEpoch }));
    await Promise.all(active.map(({ id, runEpoch }) => this.parkTicket(id, {
      reason: "user", since: Date.now(), detail: "执行成员已停用，请启用后重试。",
    }, { memberId, runEpoch })));
  }

  parkTicket(ticketId: string, waiting: P.TicketWait, disabled?: DisabledMemberRun) {
    const existing = this.#parking.get(ticketId);
    if (existing) return existing;
    const p = this.#parkNow(ticketId, waiting, disabled);
    this.#parking.set(ticketId, p);
    void p
      .finally(() => { if (this.#parking.get(ticketId) === p) this.#parking.delete(ticketId); })
      .catch((e) => console.error(`[KuloPause:${ticketId}]`, e));
    return p;
  }

  async #parkNow(ticketId: string, waiting: P.TicketWait, disabled?: DisabledMemberRun) {
    const { harness, runtimeGates, ports } = this.d;
    const snap = await harness.snapshot(S.KuloStateDoc, BG);
    const t = snap?.tickets[ticketId];
    if (!canParkTicket(t, snap, disabled)) return;
    const epoch = t.runEpoch + 1;
    const keepWait = (cur: Readonly<P.TicketRecord>, fb: NonNullable<P.TicketRecord["waiting"]>) =>
      cur.waiting && cur.waiting.reason !== "project" ? cur.waiting : fb;
    const preserved = keepWait(t, waiting);
    const started = await harness.commit(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc), live = st.tickets[ticketId];
      if (!canParkTicket(live, st, disabled) || live.runEpoch !== t.runEpoch) return false;
      if (live.activeTaskId !== undefined && live.latestReport?.state === "blocked"
        && (preserved.reason === "user" || preserved.reason === "coordinator")) {
        const task = await tx.task(live.activeTaskId as TaskId);
        if (isDeliveringTicketReport(task, ports.workerTicketTask.definition.name, live)) return false;
      }
      if (disabled) delete live.wakePending;
      live.runEpoch = epoch;
      bumpModelEscalationEpoch(live, t.runEpoch, epoch);
      if (st.ticketExecutionModes?.[ticketId]) {
        TD.setTicketExecModeInTx(st, ticketId, epoch, st.ticketExecutionModes[ticketId]!.mode);
      }
      const now = Date.now();
      S.transitionTicketStatus(live, "pausing", now);
      live.waiting = keepWait(live, preserved);
      if (live.waiting.reason === "connection") live.waiting.connectionRequestEpoch = t.runEpoch;
      live.updatedAt = now;
      return true;
    }, BG);
    if (!started) return;
    await abortTicketConversations(harness, t, snap, t.activeTaskId, BG);
    const cleanup = await this.releaseTicketExecution(t, { park: true });
    const groupQuestion = await harness.commit(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc), live = st.tickets[ticketId];
      if (!live || live.runEpoch !== epoch || live.status !== "pausing") return;
      for (const sub of Object.values(st.subagents ?? {})) {
        if (sub.ticketId === ticketId && !DONE_SUB.has(sub.state ?? "")) sub.state = "waiting";
      }
      const now = Date.now();
      S.transitionTicketStatus(live, "waiting", now);
      if (live.deliveryClaim === "inline_waiting") live.deliveryClaim = "escalated";
      live.activeTaskId = undefined;
      live.cleanupPending = cleanup.cleanupPending;
      live.updatedAt = now;
      S.releaseSlot(st, ticketId, { releaseWrite: live.waiting?.reason === "quota" ? false : !S.hasPendingWorkspaceApply(live) });
      if (live.waiting?.reason === "time") {
        live.activeTaskId = await TD.spawnWorkerTaskInTx(tx, ports.workerTicketTask, live, { runEpoch: live.runEpoch, promptOverride: null });
      }
      // A recovered worker can park before normal report delivery. Commit a
      // plain member question with that transition, leaving approval flows alone.
      const w = live.waiting;
      if (live.memberExecution?.mode === "delegated" && live.memberExecution.scope !== "private"
        && live.latestReport?.state === "blocked" && live.latestReport.question?.trim()
        && (w?.reason === "coordinator" || w?.reason === "user") && !w.waitToken && !w.cardId && !w.requestId) {
        if (!live.wakePending && await isWorkerRelayOriginCurrent(tx, live)) await publishMemberUpdate(tx, live);
        return true;
      }
    }, BG);
    this.#parking.delete(ticketId);
    ports.watchdog.untrack(ticketId, t.runEpoch);
    if ((await harness.snapshot(S.KuloStateDoc, BG))?.tickets[ticketId]?.wakePending) {
      await this.resumeWaitingTicket(ticketId, BG);
    }
    const isHostReq = Boolean(preserved.waitToken?.startsWith("host-action-req:"));
    const isBlockedCoord = preserved.reason === "coordinator" && !isHostReq;
    const suppressUser = preserved.waitToken?.startsWith("host-action:") || preserved.waitToken?.startsWith(RESTART_GATE_WAIT_TOKEN_PREFIX);
    if (!disabled && !groupQuestion && ((preserved.reason === "user" && !suppressUser) || isBlockedCoord)) {
      const latest = await harness.snapshot(S.KuloStateDoc, BG);
      const cur = latest?.tickets[ticketId];
      if (cur?.runEpoch === epoch && !cur.wakePending && latest && TD.isTicketOriginTopicAlive(latest, await harness.snapshot(SettingsAssistantDoc, BG), t.originTopicId)) {
        const report = cur.latestReport?.state === "blocked" ? cur.latestReport : undefined;
        const question = report?.question ?? preserved.detail ?? "请确认下一步";
        const origin = await harness.conversation(TD.originConvIdOf(t), BG);
        if (origin) {
          await ports.ensureTopicWatchedByConversation(Number(origin.id), BG);
          const submitted = await harness.commit((tx) => TD.submitOriginEventInTx(tx, origin, {
            content: ({ isAcp }) => (isBlockedCoord
              ? formatWorkerRelayMessage({ ticketId, title: cur.title, role: cur.role, report: report ?? { state: "blocked", summary: question, question, at: Date.now() }, acpMainBrain: isAcp })
              : `[KULO_WORKER_RELAY]\nTicket ${P.escapeUntrustedText(t.title)} is waiting on user confirmation: ${P.escapeUntrustedText(question)}\nRelay this single question concisely in the active conversation language without exposing internal IDs.`),
            requestId: isBlockedCoord ? `kulo:relay:${ticketId}:${epoch}` : `kulo:wait-user:${ticketId}:${epoch}`,
            entryKind: S.WorkerRelayEntry.kind,
            entryData: { ticketId, title: cur.title, role: cur.role, state: "blocked", summary: report?.summary ?? question, question, deliverable: report?.deliverable ?? null },
            eventTools: isBlockedCoord ? ["kulo_inspect", "kulo_ticket_ask_user"] : undefined,
          }), BG);
          if (submitted?.acpRelay && ports.onAcpMainBrainRelay) {
            await Promise.resolve(ports.onAcpMainBrainRelay(submitted.acpRelay, BG)).catch(() => {});
          }
        }
        runtimeGates.resumeIfNotRecovering();
      }
    }
    if (preserved.reason === "connection") await this.relayConnectionRequest(ticketId);
    if (preserved.reason === "coordinator" && isHostReq) await ports.hostActions.relayRequest(ticketId);
    ports.notifyInlineWaiters(ticketId);
    await runtimeGates.broadcastTickets(BG);
  }

  async resumeWaitingTicket(ticketId: string, ctx: Context) {
    const { harness, runtimeGates, ports } = this.d;
    // Startup reconciliation may discover a wake before the recovery fence is
    // released. Keep the durable wake marker and resume only after the fence.
    if (runtimeGates.isRecovering()) return;
    const t = (await harness.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
    const wr = t?.waiting?.reason;
    if (!t || t.status !== "waiting" || hasMediaWait(t) || wr === "quota" || t.cleanupPending || t.schedule?.plan?.pauseReason || t.schedule?.plan?.cancelledAt) return;
    if ((wr === "user" || wr === "connection" || wr === "coordinator") && !t.wakePending) return;
    if (!t.wakePending && t.schedule?.nextRunAt != null && S.hasPendingWorkspaceApply(t)) return;
    const now = Date.now();
    if (t.schedule?.nextRunAt != null && t.schedule.nextRunAt > now) return;
    if (!t.wakePending && t.waiting?.until !== undefined && t.waiting.until > now) return;
    if (t.schedule?.reminder && t.schedule.nextRunAt != null && await harness.commit(async tx => {
      const live = (await tx.doc(S.KuloStateDoc)).tickets[ticketId], schedule = live?.schedule;
      if (!live || live.runEpoch !== t.runEpoch || schedule?.nextRunAt !== t.schedule?.nextRunAt) return true;
      const next = schedule?.repeatEverySeconds ? TD.computeNextRepeatRunAt({ ...schedule, nextRunAt: null }, now) : undefined;
      if (!await skipScheduledAlarmInTx(tx, live, now, next)) return false;
      if (next && !live.activeTaskId) {
        live.activeTaskId = await TD.spawnWorkerTaskInTx(tx, ports.workerTicketTask, live, { runEpoch: live.runEpoch, promptOverride: null });
      }
      return true;
    }, ctx)) {
      await runtimeGates.broadcastTickets(ctx);
      return;
    }
    if (TD.missedScheduledWrite(t, now, !this.#online(t))) {
      await this.#editTicket(ticketId, ctx, (live) => {
        if (live.runEpoch === t.runEpoch && TD.missedScheduledWrite(live, now, !this.#online(live))) TD.pauseMissedWrite(live, now);
      });
      await runtimeGates.broadcastTickets(ctx);
      return;
    }
    if (!this.#online(t)) {
      if (wr === "time") {
        await this.#editTicket(ticketId, ctx, (cur) => {
          if (cur.runEpoch === t.runEpoch && cur.status === "waiting") {
            cur.waiting = { reason: "env", since: Date.now(), detail: "定时已到，等待执行设备上线" };
            cur.activeTaskId = undefined;
          }
        });
      }
      return;
    }
    try {
      const text = t.schedule?.nextRunAt != null
        ? `Scheduled execution time reached. Execute this run per your authorized mandate—inspect current state and any unconfirmed side-effect results first so prior side effects are not repeated.\n\n${formatWorkerInitialPrompt(t)}`
        : t.executionDomain === "android"
          ? "Wait condition satisfied. Re-observe the target Android phone first and verify prior action receipts and current screen state before continuing; never replay completed or uncertain side effects."
          : "Wait condition satisfied. Incorporate any follow-up instructions, inspect workspace file changes and unconfirmed tool results first, and continue without repeating completed side effects.";
      await ports.steerTicket({ ticketId, commandId: `wake:${ticketId}:${t.runEpoch}`, text }, ctx);
    } catch (e) {
      await this.#editTicket(ticketId, ctx, (cur) => {
        if (cur.runEpoch === t.runEpoch && cur.status === "waiting" && cur.waiting) {
          cur.waiting.detail = `恢复失败：${e instanceof Error ? e.message : String(e)}`;
          cur.updatedAt = Date.now();
        }
      });
      if (!(e instanceof ProjectError)) console.error(`[KuloResume:${ticketId}]`, e);
    }
  }
}

export interface ExternalCapabilityRuntime {
  browser?(scope: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  desktop?(scope: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  android?(scope: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  skill?(scope: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  web?(scope: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
  livingSummary?(scope: ExternalAgentToolScope, args: Record<string, unknown>): Promise<unknown>;
}

type ExternalRuntimeDeps = Omit<TD.TicketCoreDeps, "projects"> & {
  service?: (ticket: Readonly<P.TicketRecord>, args: unknown) => Promise<unknown>;
  stateDir: string; defaultIdentityDir: string;
  getBuiltinMemory?: () => Pick<BuiltinMemoryService, "isSharedEffectiveActive" | "recallForWorkerTicket" | "retainExternalMcpMemory"> | undefined;
  capabilities?: ExternalCapabilityRuntime;
  isCapabilityToolAllowed?: (ticket: Readonly<P.TicketRecord>, toolName: P.ExternalAgentMcpToolName) => boolean | Promise<boolean>;
  resolveEnabledMcpTools?: (ticket: Readonly<P.TicketRecord>) => readonly string[] | Promise<readonly string[]>;
  ports: {
    connectionsBridge: Pick<HubConnectionsBridge, "list" | "use">;
    stageWorkerArtifact: (
      asset: P.ChatAttachment,
      meta: { conversationId: number; topicId: string; ticketId: string; runEpoch: number; envId: string },
      callId: string,
    ) => Promise<void>;
    inspectWorker: (ticketId: string, ctx: Context) => Promise<P.WorkerInspectResult>;
  };
};

function sanitizeProposedFacts(
  raw: P.WorkerReportRecord["proposedFacts"],
  redact: (v: string) => string,
): P.WorkerReportRecord["proposedFacts"] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const out: NonNullable<P.WorkerReportRecord["proposedFacts"]> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || typeof item.content !== "string") continue;
    const content = redact(item.content).replace(/\0/g, "").trim().slice(0, 2000);
    if (!content) continue;
    const title = typeof item.title === "string" ? redact(item.title).replace(/\0/g, "").trim().slice(0, 160) || undefined : undefined;
    const category = typeof item.category === "string" ? redact(item.category).replace(/\0/g, "").trim().slice(0, 64) || undefined : undefined;
    out.push(compact({ title, content, category }));
    if (out.length >= 16) break;
  }
  return out.length ? out : undefined;
}

function applyExternalReportInTx(t: P.TicketRecord, finalized: P.WorkerReportRecord, nextVer: number) {
  const ext = t.externalExecution!;
  const ver = Math.max(nextVer, (ext.explicitReportVersion ?? 0) + 1);
  ext.explicitReportVersion = ver;
  t.latestReport = cloneDurable(finalized);
  if (finalized.state === "ready") ext.explicitReadyReport = { ...cloneDurable(finalized), runEpoch: t.runEpoch, version: ver };
  else if (finalized.state === "blocked" || finalized.state === "failed") delete ext.explicitReadyReport;
  ext.lastActivityAt = t.updatedAt = Date.now();
}

export class TicketExternalRuntime {
  readonly #outputs = new Map<string, McpOutputTurn>();
  readonly #androidCalls = new Map<string, AndroidCalls>();
  constructor(private readonly d: ExternalRuntimeDeps) {}

  revalidateOutputs() { for (const output of this.#outputs.values()) output.revalidate(); }

  discardOutput(id: string) {
    this.#androidCalls.delete(id);
    this.#outputs.get(id)?.discard();
    this.#outputs.delete(id);
  }

  async outputBoundary(t: Readonly<P.TicketRecord>, phase: "begin" | "complete" | "discard") {
    const id = t.externalExecution?.runId;
    if (!id) return;
    const prior = this.#outputs.get(id);
    if (phase === "complete") await prior?.finish();
    this.discardOutput(id);
    if (phase !== "begin" || !t.workerConversationId || t.memberExecution?.previewOnly) return;
    const { harness, connectionManager: cm, stateDir } = this.d;
    const cid = t.workerConversationId, source = t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId;
    const current = () => harness.commit(async tx => {
      const live = (await tx.doc(S.KuloStateDoc)).tickets[t.id];
      if (!live || live.status !== "running" || live.waiting || live.cleanupPending || live.externalExecution?.interruptPending
          || !matchesWorkerRelayRun(live, t) || !await isWorkerRelayOriginCurrent(tx, live)) return;
      if (source !== undefined) {
        const entry = await tx.entry(source as EntryId);
        if (!entry || entry.conversationId !== live.originConversationId || privateMetadata(entry.data) || marksPrivateHealthTurn(entry)) return;
      }
      const stamp = await contextAuthorityStampInTx(tx, cid);
      return { clearEpoch: stamp.clearTargetEpoch, authorityStamp: authorityEpoch(stamp, cm.mcpAuthority()) };
    }, BG);
    const grant = await current();
    if (!grant) return;
    this.#outputs.set(id, new McpOutputTurn(stateDir, `worker:${id}`, {
      ...grant, conversationId: cid, ticketId: t.id, projectId: t.projectId, runEpoch: t.runEpoch, nodeId: this.d.envManager.localEnvId,
    }, async () => (await current())?.authorityStamp === grant.authorityStamp,
    text => P.redactSensitiveText(P.redactDeviceInvitationText(text), cm.knownSecrets, { toolArchive: true }),
    source));
  }

  async #authorizedTicket(t: Readonly<P.TicketRecord>, ctx: Context) {
    const state = await this.d.harness.snapshot(S.KuloStateDoc, ctx), live = state?.tickets[t.id];
    if (!state || !live?.externalExecution || !memberTicketInScope(state, live) || isTicketClosed(live) || live.externalExecution.binding.envId !== live.envId
      || (live.externalExecution.sessionScope && await nativeMemoryScope(this.d.harness, ctx) !== live.externalExecution.memoryScope)
      || !matchesWorkerRelayRun(live, t) || (live.projectId !== undefined
        && !matchesWorkerProjectGrant(await this.d.harness.snapshot(KuloProjectsDoc, ctx), live))) return;
    if (live.externalExecution.modelRequirement || live.delegation || live.externalExecution.workspaceMode === "staged") await ensureConfirmedWorker(this.d.harness, this.d.envManager, live, ctx);
    return live;
  }

  async #requireGrant(t: Readonly<P.TicketRecord>, ctx: Context = BG) {
    if (!await this.#authorizedTicket(t, ctx)) throw new ExternalAgentToolError("capability_disabled", "任务或目录访问权限已变更。");
    return t;
  }

  #redact = (v: string) => this.d.connectionManager.redact(v);
  #connCaller = (t: Readonly<P.TicketRecord>) => ({
    kind: "worker" as const, conversationId: t.workerConversationId, ticketId: t.id,
    runEpoch: t.runEpoch, readOnly: P.isEffectiveExternalReadOnly(t), isSubagent: false,
  });

  #finalizeReport(t: Readonly<P.TicketRecord>, report: P.WorkerReportRecord, stagedAtts?: P.ChatAttachment[]) {
    const nextVer = (t.externalExecution!.explicitReportVersion ?? 0) + 1;
    const proposedFacts = t.memberExecution ? undefined : sanitizeProposedFacts(report.proposedFacts, this.#redact);
    const spilled = spillOversizedReport({
      uploads: this.d.uploads, ticketId: t.id, runEpoch: t.runEpoch, version: nextVer,
      ownerConversationId: t.workerConversationId, originConversationId: t.originConversationId, report,
    });
    return { finalized: compact({ ...spilled, attachments: stagedAtts?.length ? stagedAtts : undefined, proposedFacts }), nextVer };
  }

  createToolHandler() {
    const d = this.d;
    const snapT = async (scope: ExternalAgentToolScope) =>
      this.#requireGrant(assertExternalAgentScope(scope, (await d.harness.snapshot(S.KuloStateDoc, BG))?.tickets));
    const assertCapabilityAllowed = async (scope: ExternalAgentToolScope, toolName: P.ExternalAgentMcpToolName) => {
      const t = await snapT(scope);
      if (d.resolveEnabledMcpTools) {
        const enabled = await d.resolveEnabledMcpTools(t);
        if (!enabled.includes(toolName)) throw new ExternalAgentToolError("capability_disabled", `当前任务未开启能力工具 ${toolName}。`);
      }
      if (d.isCapabilityToolAllowed && !(await d.isCapabilityToolAllowed(t, toolName))) {
        throw new ExternalAgentToolError("capability_disabled", `当前任务未授权使用 ${toolName}。`);
      }
    };
    const forwardCapability = (toolName: P.ExternalAgentMcpToolName, key: keyof ExternalCapabilityRuntime) =>
      async (scope: ExternalAgentToolScope, args: Record<string, unknown>) => {
        await assertCapabilityAllowed(scope, toolName);
        const fn = d.capabilities?.[key];
        if (!fn) throw new ExternalAgentToolError("capability_unavailable", `能力内核尚未注入 ${toolName} 处理程序。`);
        if (key === "android" && scope.callId) {
          let calls = this.#androidCalls.get(scope.runId);
          if (!calls) this.#androidCalls.set(scope.runId, calls = new Map());
          return fn({ ...scope, androidCalls: calls }, args);
        }
        return fn(scope, args);
      };
    const output = (scope: ExternalAgentToolScope) => {
      const turn = this.#outputs.get(scope.runId);
      return turn?.ownsTicket(scope) ? turn : undefined;
    };
    const host: ExternalAgentToolHost & ExternalCapabilityRuntime = {
      output,
      readOutput: async (scope, args) => {
        await assertCapabilityAllowed(scope, "kulo_tool_output_read");
        return output(scope)?.read(args) ?? { status: "unavailable" };
      },
      service: async (scope, args) => {
        await assertCapabilityAllowed(scope, "kulo_service");
        if (!d.service) throw new ExternalAgentToolError("capability_disabled", "当前成员无法提交专业申请。");
        return d.service(await snapT(scope), args);
      },
      read: async (scope) => {
        const t = await snapT(scope);
        const ticket = cloneDurable(t.connectionIds?.length ? { ...t, connectionIds: liveTicketConnections(d.connectionManager, t) } : t);
        return { ticket, children: cloneDurable(t.externalExecution!.children ?? {}) };
      },
      report: async (scope, report, files) => {
        const t = await snapT(scope);
        const proof = report.state === "progress" ? await output(scope)?.progressEvidence() : undefined;
        const stagedAtts = files?.length ? await this.#stageReportFiles(scope, files) : undefined;
        if (stagedAtts) await this.#requireGrant(t);
        const { finalized, nextVer } = this.#finalizeReport(t, report, stagedAtts);
        await d.harness.commit(async (tx) => {
          const live = assertExternalAgentScope(scope, (await tx.doc(S.KuloStateDoc)).tickets);
          await checkWorkerModelInTx(tx, d.envManager, live, true);
          if (!matchesWorkerRelayRun(live, t) || !await isWorkerProjectGrantCurrent(tx, live)
            || (live.externalExecution?.sessionScope && live.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx))) throw new Error("任务或目录访问权限已变更。");
          if (live.latestReport && live.latestReport.state !== "progress" && finalized.state === "progress") {
            throw new ExternalAgentToolError("external_task_scope_expired", "本次任务已经提交结果。");
          }
          applyExternalReportInTx(live, finalized, nextVer);
          if (finalized.state === "progress" && !await publishMemberUpdate(tx, live)) {
            await reportDelegatedProgressInTx(tx, live, { kind: "external", proof });
          }
        }, BG);
        await d.runtimeGates.broadcastTickets(BG);
        const terminal = finalized.state === "ready" || finalized.state === "blocked" || finalized.state === "failed";
        return compact({
          recorded: true, pendingNativeCompletion: true,
          instruction: terminal ? "Report recorded. End your turn immediately with one brief sentence; do not repeat the full report or make further edits." : undefined,
          stagedAssets: stagedAtts?.length ? stagedAtts.map((a) => ({ id: a.id, name: a.name })) : undefined,
          overflowAssetId: finalized.overflowAsset?.id,
        });
      },
      memory: async (scope, toolName, args) => {
        const t = await snapT(scope);
        if (!t.projectId) throw new Error("未关联工作目录的任务不能访问共享记忆库。");
        const builtin = d.getBuiltinMemory?.();
        if (!builtin?.isSharedEffectiveActive()) throw new Error("当前未开启工作目录的共享记忆。");
        if (toolName === "kulo_memory_recall") {
          const hits = await builtin.recallForWorkerTicket(t, String(args.query ?? ""), 6, BG);
          return { results: hits.map((h) => ({ id: h.id, text: h.content, score: h.score, occurred_start: new Date(h.updatedAt || h.createdAt).toISOString().slice(0, 10) })) };
        }
        throw new Error("不支持的记忆工具操作。");
      },
      connectionsList: async (scope) => {
        const list = await d.ports.connectionsBridge.list(this.#connCaller(await snapT(scope)), BG);
        const granted = new Set(list.grantedConnectionIds);
        const entries = list.connections
          .filter((e) => granted.has(e.id))
          .map(({ instructions, ...rest }) =>
            compact({ ...rest, instructions: instructions ? instructions.slice(0, 1_000) : undefined }),
          );
        return { ...list, connections: entries, applications: list.applications.filter(a => granted.has(a.connectionId)), requests: [] };
      },
      connectionUse: async (scope, input) => d.ports.connectionsBridge.use(this.#connCaller(await snapT(scope)), input, BG),
      inspect: async (scope, childTaskId) => {
        const st = await d.harness.snapshot(S.KuloStateDoc, BG);
        const parent = await this.#requireGrant(assertExternalAgentScope(scope, st?.tickets));
        const child = st?.tickets[childTaskId];
        const owned = Object.values(parent.externalExecution!.children ?? {}).some((e) => e.taskId === child?.id);
        if (!child || child.parentTicketId !== parent.id || !owned) throw new Error("只能读取当前任务创建的协作任务。");
        return { taskId: child.id, title: child.title, status: child.status, report: child.latestReport };
      },
      browser: forwardCapability("kulo_browser", "browser"),
      desktop: forwardCapability("kulo_desktop", "desktop"),
      android: forwardCapability("kulo_android", "android"),
      skill: forwardCapability("kulo_skill", "skill"),
      web: forwardCapability("kulo_web", "web"),
      livingSummary: forwardCapability("kulo_living_summary", "livingSummary"),
      redact: this.#redact,
    };
    return createExternalAgentToolHandler(host);
  }

  async respondPermission(ticketId: string, permissionId: string, choiceId: string, runEpoch: number, ctx: Context = BG, fingerprint?: string) {
    const d = this.d;
    await d.delivery.queueTicket(ticketId, async () => {
      const t = (await d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
      const ext = t?.externalExecution;
      if (!t || !ext?.runId || t.status !== "running" || t.waiting || t.runEpoch !== runEpoch) {
        throw new Error("外部任务的执行资格已改变，请重新查看待授权操作。");
      }
      const pending = ext.pendingPermissions?.find((p) => p.id === permissionId);
      if (!pending?.choices.some((c) => c.id === choiceId)
        || TD.isLegacyCodexQuestion(ext.binding.kind, d.envManager.getEnvDescriptor(t.envId)?.capabilities, pending)) {
        throw new Error("待授权操作或选项已失效，请重新查看。");
      }
      if (!await d.harness.commit(async (tx) => {
        await checkWorkerModelInTx(tx, d.envManager, t, true);
        const e = (await tx.doc(S.KuloStateDoc)).tickets[ticketId]?.externalExecution;
        const live = e?.pendingPermissions?.find(p => p.id === permissionId);
        if (!live || !e?.runId || (fingerprint && externalPermissionFingerprint(ticketId, runEpoch, live, e.runId) !== fingerprint)) return false;
        return canAnswerWorkerPermission(tx, t, permissionId, choiceId);
      }, ctx)) {
        throw new Error("外部任务的执行资格已改变，请重新查看待授权操作。");
      }
      const res = await d.envManager.requestExternalAgent(t.envId, {
        operation: "respond", runId: ext.runId, permissionId, choiceId, ...(pending.operationHash && { operationHash: pending.operationHash }),
      });
      const run = TD.assertExternalRunMatch(res, ext.runId, t, runEpoch, "客户端返回了不匹配的授权回执。");
      await d.harness.commit(async (tx) => {
        const live = assertExternalAgentScope({ envId: t.envId, taskId: ticketId, runEpoch, runId: ext.runId! }, (await tx.doc(S.KuloStateDoc)).tickets);
        await checkWorkerModelInTx(tx, d.envManager, live, true);
        if (!matchesWorkerRelayRun(live, t) || !await isWorkerProjectGrantCurrent(tx, live)
          || (live.externalExecution?.sessionScope && live.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx))) throw new Error("任务或目录访问权限已变更。");
        live.externalExecution!.pendingPermissions = cloneDurable(run.permissions);
        if (live.externalExecution!.userPromptedPermissions?.length) {
          const active = new Set(run.permissions.map((p) => p.id));
          const pruned = live.externalExecution!.userPromptedPermissions.filter((id) => active.has(id));
          live.externalExecution!.userPromptedPermissions = pruned.length ? pruned : undefined;
        }
      }, ctx);
    });
    await d.runtimeGates.broadcastTickets(ctx);
    return d.ports.inspectWorker(ticketId, ctx);
  }

  async materializeAttachments(t: Readonly<P.TicketRecord>, attIds: readonly string[], ctx: Context) {
    const { harness, envManager, uploads } = this.d;
    if (!attIds.length || !t.scratchDir) return [];
    const envDesc = envManager.getEnvDescriptor(t.envId);
    if (!envDesc?.online) return [];
    const api = TD.pathApiForPlatform(envDesc.platform);
    const inputsDir = api.join(t.scratchDir, "inputs");
    const env = envManager.createExecutionEnv(t.envId, t.scratchDir);
    const scope = workerSessionScope(t);
    const assertActive = async (ids: readonly string[]) => {
      const [state, projects, settings] = await Promise.all([
        harness.snapshot(S.KuloStateDoc, ctx), harness.snapshot(KuloProjectsDoc, ctx), harness.snapshot(SettingsAssistantDoc, ctx),
      ]);
      const cur = state?.tickets[t.id];
      if (!state || !cur || isTicketClosed(cur) || !matchesWorkerRelayRun(cur, t) || cur.scratchDir !== t.scratchDir
        || workerSessionScope(cur) !== scope || !matchesWorkerProjectGrant(projects, cur)) {
        throw new Error("任务已结束或目录授权已变更，停止转存附件。");
      }
      if (!memberTicketInScope(state, cur)) throw new WorkerModelError(409, "member_scope_changed", "执行成员已不可用，停止转存附件。");
      if (cur.externalExecution?.modelRequirement || cur.delegation) {
        assertExactWorkerAccess(cur, await harness.snapshot(KuloSettingsDoc, ctx), envManager.getEnvDescriptor(cur.envId));
      }
      return ids.map((id) => uploads.getUpload(id, (record) => {
        if (record.internalOnly || canUseUploadSource({ state, projects, settings }, record, false, cur.id) === false) {
          throw new ProjectError(403, "attachment_forbidden", "原附件已失效，停止转存附件。");
        }
      }));
    };
    await assertActive(attIds);
    getOrThrow(await env.createDir(inputsDir, { recursive: true }, ctx));
    const epochPfx = t.runEpoch > 1 ? `e${t.runEpoch}-` : "";
    const results: Array<{ id: string; name: string; mimeType: string; path: string; size: number; sha256: string }> = [];
    for (const [index, id] of attIds.entries()) {
      const [loaded] = await assertActive([id]);
      if (!loaded) continue;
      const target = api.join(inputsDir, `${epochPfx}${String(index + 1).padStart(2, "0")}-${sanitizeDiskFilename(loaded.record.name)}`);
      const handle = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat();
        const stream = () => handle.createReadStream({ start: 0, autoClose: false, highWaterMark: EXECUTION_FILE_CHUNK_BYTES });
        let sha = loaded.record.sha256;
        if (!sha) {
          const h = createHash("sha256");
          for await (const c of stream()) h.update(c as Uint8Array);
          sha = h.digest("hex");
        }
        const written = await writeExecutionFile({
          env, root: t.scratchDir, target, size: stat.size, hash: sha, chunks: stream(), overwrite: true, context: ctx,
          assertActive: async () => { await assertActive([id]); },
        });
        results.push({ id: loaded.record.id, name: loaded.record.name, mimeType: loaded.record.mimeType, path: written.path, size: stat.size, sha256: sha });
      } finally {
        await handle.close();
      }
    }
    return results;
  }

  async consumePendingReports(t: Readonly<P.TicketRecord>, reports: readonly P.ExternalAgentPendingReport[], ctx: Context) {
    const { harness, envManager, uploads, runtimeGates } = this.d;
    const ackIds: string[] = [];
    let anyCommitted = false;
    for (const pending of reports) {
      const cur = await this.#authorizedTicket(t, ctx);
      if (!cur?.externalExecution) break;
      if (cur.externalExecution.consumedPendingReportIds?.includes(pending.reportId)) {
        ackIds.push(pending.reportId);
        continue;
      }
      const stagedAtts: P.ChatAttachment[] = [];
      for (const [index, file] of (pending.files ?? []).entries()) {
        if (index > 0) await this.#requireGrant(t, ctx);
        const ownerId = `agent:${cur.workerConversationId}`;
        const readRes = await envManager.createExecutionEnv(cur.envId, path.dirname(file.snapshotPath)).readBinaryFile(file.snapshotPath, ctx);
        await this.#requireGrant(t, ctx);
        if (!readRes.ok) throw new Error(`无法读取离线交卷文件快照：${file.originalPath}`);
        const bytes = Buffer.from(readRes.value);
        if (bytes.byteLength !== file.size || sha256Hex(bytes) !== file.sha256) {
          throw new Error(`离线交卷文件快照校验失败：${file.originalPath}`);
        }
        const saved = uploads.saveUpload({
          name: file.name ?? path.basename(file.originalPath), mimeType: file.mimeType, bytes, ownerId,
          idempotencyKey: `ext-outbox:${cur.id}:${cur.runEpoch}:${pending.reportId}:${index}`,
        });
        TD.bindTicketUpload(uploads, saved, cur, ownerId);
        stagedAtts.push(saved);
      }
      const { finalized, nextVer } = this.#finalizeReport(cur, compact({
        state: pending.state, summary: this.#redact(pending.summary),
        deliverable: pending.deliverable ? this.#redact(pending.deliverable) : undefined,
        question: pending.question ? this.#redact(pending.question) : undefined,
        proposedFacts: (pending as { proposedFacts?: P.WorkerReportRecord["proposedFacts"] }).proposedFacts,
        at: pending.at,
      }), stagedAtts);
      const accepted = await harness.commit(async (tx) => {
        const live = (await tx.doc(S.KuloStateDoc)).tickets[t.id];
        if (!live?.externalExecution || isTicketClosed(live) || !matchesWorkerRelayRun(live, t)
          || !await isWorkerProjectGrantCurrent(tx, live)
          || (live.externalExecution.sessionScope && live.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx))) return false;
        await checkWorkerModelInTx(tx, envManager, live, true);
        const consumed = live.externalExecution.consumedPendingReportIds ?? [];
        if (consumed.includes(pending.reportId)) return true;
        live.externalExecution.consumedPendingReportIds = [...consumed, pending.reportId];
        applyExternalReportInTx(live, finalized, nextVer);
        anyCommitted = true;
        return true;
      }, ctx);
      if (!accepted) break;
      ackIds.push(pending.reportId);
    }
    if (anyCommitted) await runtimeGates.broadcastTickets(ctx);
    return ackIds;
  }

  async #stageReportFiles(scope: ExternalAgentToolScope, files: ExternalAgentReportFile[]) {
    const d = this.d;
    const t = assertExternalAgentScope(scope, (await d.harness.snapshot(S.KuloStateDoc, BG))?.tickets);
    const envDesc = d.envManager.getEnvDescriptor(t.envId);
    if (!envDesc?.online) throw new Error("执行设备离线，无法读取待审产物文件。");
    const api = TD.pathApiForPlatform(envDesc.platform);
    const stagedInfo = stagedInfoOf(t);
    const stagedCwd = stagedInfo.kind === "external" && stagedInfo.active ? stagedInfo.stagedCwd : undefined;
    const protectedPaths = [d.stateDir, resolveEffectiveIdentityDir(d.liveSettings.get(), d.defaultIdentityDir)];
    const staged: P.ChatAttachment[] = [];
    for (const [index, item] of files.entries()) {
      await this.#requireGrant(t);
      const scratch = t.scratchDir && api.isAbsolute(item.path) && TD.isInsideDir(api, t.scratchDir, item.path);
      // A staged task never falls back to a same-named live project file,
      // even when its initial execution acknowledgment is still in flight.
      const allowedRoot = scratch ? t.scratchDir : stagedInfo.kind === "external" ? stagedCwd : t.workspaceDir;
      if (!allowedRoot) throw new ExternalAgentToolError("artifact_workspace_unavailable", "未确认本次任务的暂存目录，无法提交文件。");
      const resolvedPath = api.isAbsolute(item.path) ? item.path : api.resolve(allowedRoot, item.path);
      const callId = `external-report-file:${scope.runId}:${index}:${sha256Hex(resolvedPath).slice(0, 16)}`;
      const asset = await publishExecutionAsset(
        compact({ path: resolvedPath, name: item.name, mimeType: item.mimeType, caption: item.caption }),
        { env: d.envManager.createExecutionEnv(t.envId, allowedRoot), conversationId: t.workerConversationId as ConversationId, callId },
        BG, d.uploads,
        { allowedRoot, protectedPaths: protectedPaths.filter((p) => !TD.isInsideDir(api, p, allowedRoot)), trustedSandbox: true, ownerId: `agent:${t.workerConversationId}` },
      );
      await d.ports.stageWorkerArtifact(
        asset, { conversationId: t.workerConversationId, topicId: t.originTopicId ?? "root", ticketId: t.id, runEpoch: t.runEpoch, envId: t.envId }, callId,
      );
      staged.push(asset);
    }
    return staged;
  }
}
