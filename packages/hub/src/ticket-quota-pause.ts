import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import * as P from "@kulo/protocol";
import { buildStagedApplyConfirmCard, stagedApplyFingerprint, type KuloActionConfirmations } from "./action-confirmations.js";
import { DEFAULT_COMPACTION_CONFIG, DEFAULT_CONTEXT_WINDOW, type KuloModelConfig } from "./config.js";
import { compact, readNonEmptyString as nonEmpty } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import * as DR from "./delivery-receipts.js";
import { resolveModelThinkingSelection } from "./models.js";
import { assertProjectBinding, KuloProjectsDoc } from "./projects.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import * as S from "./state.js";
import { KuloSettingsDoc } from "./settings.js";
import { checkWorkerModelInTx } from "./worker-model-runtime.js";
import { cloneDurable, isTicketClosed, resolveTicketExecMode, resolveWorkerEffectiveModel, sha256Hex, stagedInfoOf, ticketResultDelivery, type WorkerModelSelection } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import { workerFollowUpBlock } from "./ticket-handoff.js";
import type { TicketReconciler } from "./ticket-reconciler.js";
import type { TaskId, Tx } from "@earendil-works/pi-durable";
import { assertTicketOperationInTx, pendingTicketResult, safeTicketCard, ticketResultReview, ticketReviewScope } from "./ticket-review.js";
import { resolveWorkerRelayOrigin, workerRelayKey } from "./scheduler-relay.js";
import { bindStagedReviewInTx, originalReviewIntent, requestedAgainInTx, requestedReviewInTx, reviewable } from "./staged-review.js";
import type { TurnContextReader } from "./hub-kernel-ports.js";
import { abortTicketConversations } from "./ticket-stop.js";
import type { ApplyStagedChangesParams } from "./tools-router.js";
import type { KuloUploadStore } from "./uploads.js";
import { evaluateWorkVerification, isVerificationAcceptedForCurrentTicket } from "./work-verification.js";
import { recordTicketOutcomeToWorkingMemory } from "./working-memory.js";
import { advanceSequentialAssignmentInTx, getRegisteredSettlementHost } from "./workspace-workflow.js";

export const QUOTA_PAUSE_ERROR_MAX_CHARS = 240;
const BG = BACKGROUND_CONTEXT, RECENT_RESUME_DEDUP_MS = 15_000;
function fail(status: number, code: string, msg: string): never {
  TD.failProject(status, code, msg);
}
const isResumable = (t: Readonly<P.TicketRecord>) =>
  (t.status === "waiting" && t.waiting?.reason === "quota") || Boolean(t.runHealthStuck);

function assertWorkerCanResume(t: Readonly<P.TicketRecord>) {
  if (workerFollowUpBlock(t)) {
    fail(409, "worker_session_resume_unsupported", "该客户端不支持恢复原会话，任务未重新执行。请先核对已有结果和已执行的操作，再决定是否另行派单。");
  }
}

export function sanitizeTicketQuotaText(raw: string | undefined, redact?: (t: string) => string, maxLen = QUOTA_PAUSE_ERROR_MAX_CHARS) {
  const apply = (v: string) =>
    redactCredentialData({ text: P.redactSensitiveText(P.redactSecrets(redact ? redact(P.redactSecrets(v)) : P.redactSecrets(v))) }, redact ?? ((s) => s)).text;
  return apply(apply(raw ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen)).slice(0, maxLen);
}

function classifyQuotaKind(reason: string | undefined, detail: string | undefined, modelId: string | undefined, src: "builtin" | "external") {
  const tr = reason?.trim();
  if (tr && tr !== "model_error" && tr !== "external_error") return undefined;
  const desc = P.describeKuloError({ reason: tr || "model_error", detail, modelId });
  const kind: P.TicketQuotaPauseKind | undefined = desc.kind === "quota"
    ? (src === "external" ? "external_quota" : "provider_quota")
    : desc.kind === "rate_limit" ? "rate_limit_exhausted" : undefined;
  return kind ? compact({ kind, title: desc.title, rawDetail: desc.rawDetail || undefined }) : undefined;
}

export const isQuotaPauseCheckpoint = (cp: { unansweredReason?: string; unansweredDetail?: string }) =>
  Boolean(cp.unansweredReason && classifyQuotaKind(cp.unansweredReason, cp.unansweredDetail, undefined, "builtin"));

function buildQuotaPause(
  hit: ReturnType<typeof classifyQuotaKind>, extra: { provider?: string; externalClientId?: string; modelId?: string },
  rawErr: string | undefined, redact: ((t: string) => string) | undefined, now: number,
): P.TicketQuotaPause | undefined {
  return hit ? compact({ kind: hit.kind, ...extra, errorMessage: sanitizeTicketQuotaText(rawErr || hit.rawDetail || hit.title, redact) || hit.title, pausedAt: now }) : undefined;
}

export function classifyQuotaPauseFromUnanswered(i: {
  ticket: Readonly<P.TicketRecord>; unansweredReason?: string; unansweredDetail?: string;
  rolePreset?: Pick<P.RolePreset, "provider" | "modelId" | "thinkingLevel">; defaultModel?: WorkerModelSelection;
  redact?: (text: string) => string; now: number;
}): P.TicketQuotaPause | undefined {
  if (!i.unansweredReason) return undefined;
  const member = i.ticket.memberExecution?.assistant;
  const eff = member ? { provider: member.defaultProvider, modelId: member.defaultModel } : i.defaultModel
    ? resolveWorkerEffectiveModel({ ticket: i.ticket, rolePreset: i.rolePreset, defaultModel: i.defaultModel })
    : { provider: i.ticket.providerOverride ?? nonEmpty(i.rolePreset?.provider), modelId: i.ticket.modelOverride ?? nonEmpty(i.rolePreset?.modelId) ?? "" };
  return buildQuotaPause(classifyQuotaKind(i.unansweredReason, i.unansweredDetail, eff.modelId || undefined, "builtin"), { provider: eff.provider || undefined, modelId: eff.modelId || undefined }, i.unansweredDetail, i.redact, i.now);
}

export function classifyQuotaPauseFromExternalFailure(i: {
  ticket: Readonly<P.TicketRecord>; error?: string; externalClientId?: string; redact?: (text: string) => string; now: number;
}): P.TicketQuotaPause | undefined {
  const member = i.ticket.memberExecution;
  const modelId = member ? member.assistant.mainBrain?.modelId : i.ticket.externalExecution?.modelId ?? i.ticket.modelOverride;
  const clientId = member ? member.assistant.mainBrain?.clientId
    : nonEmpty(i.externalClientId) || P.parseDirectExternalClientRoleId(i.ticket.role)
      || (i.ticket.externalExecution ? P.externalClientConnectionId(i.ticket.externalExecution.binding) : undefined);
  return buildQuotaPause(classifyQuotaKind("model_error", i.error, modelId, "external"), { externalClientId: clientId, modelId: modelId || undefined }, i.error, i.redact, i.now);
}

export function downgradeQuotaWaitingToUser(st: S.KuloDurableState, redact?: (t: string) => string, now = Date.now()) {
  const ids: string[] = [];
  for (const t of Object.values(st.tickets ?? {})) {
    if (t.waiting?.reason !== "quota") continue;
    const s = sanitizeTicketQuotaText(t.waiting.detail || t.quotaPause?.errorMessage || "模型额度已耗尽，任务已暂停，请确认后继续或停止。", redact);
    t.waiting = { ...t.waiting, reason: "user", detail: s.startsWith("额度暂停") ? s : sanitizeTicketQuotaText(`额度暂停：${s}`, redact) };
    delete t.quotaPause;
    t.updatedAt = now;
    ids.push(t.id);
  }
  return { downgradedTicketIds: ids };
}

function buildResumeIntent(ticketId: string, i: Readonly<P.TicketResumeOverrideRequest>, principalId: string): DR.DeliveryIntent | undefined {
  const id = nonEmpty(i.commandId);
  if (!id) return undefined;
  const payload = { ticketId, provider: nonEmpty(i.provider), modelId: nonEmpty(i.modelId), thinkingLevel: nonEmpty(i.thinkingLevel), note: nonEmpty(i.note) };
  const sha = (v: unknown) => sha256Hex(JSON.stringify(v));
  return { id, key: DR.deliveryReceiptKey(id), fingerprint: sha({ principalId, payload }), action: "ticket.resume_override", legacyKey: sha([principalId, id]), legacyFingerprint: sha(payload) };
}

export interface TicketQuotaResumePorts {
  redact: (text: string) => string; fallbackProviderId: string;
  workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
  reconciler: Pick<TicketReconciler, "releaseTicketExecution" | "isParking" | "queueEnvReconcile">;
  syncWorkerConversation?: (ticket: Readonly<P.TicketRecord>, context: Context) => Promise<void>;
  refreshExternalQuota?: (clientId: string) => void;
}
export interface TicketQuotaResumeDeps extends Pick<TD.TicketCoreDeps, "harness" | "envManager" | "projects" | "liveSettings" | "delivery" | "runtimeGates"> {
  models: Models; ports: TicketQuotaResumePorts;
}

export class TicketQuotaResumeService {
  readonly #recent = new Map<string, { key: string; at: number; epoch: number }>();

  constructor(private readonly d: TicketQuotaResumeDeps) {}

  #card(t: Readonly<P.TicketRecord>) {
    const cfg = this.d.liveSettings.get();
    return S.toTicketCardView(t, t.memberExecution ? {} : cfg.roles, cfg.externalClients);
  }

  async #replayReceipt(r: Readonly<DR.DeliveryReceipt>, ctx: Context) {
    return this.d.harness.commit(async (tx) => {
      const scope = await ticketReviewScope(tx), t = scope.state.tickets[String(r.ack.ticketId)];
      if (!t) fail(404, "ticket_not_found", "任务不存在。");
      const review = ticketResultReview(scope, t);
      return { ticket: review || pendingTicketResult(t) ? safeTicketCard(t, review) : this.#card(t), resumed: false };
    }, ctx);
  }

  resumeWithOverride(ticketId: string, input: P.TicketResumeOverrideRequest, ctx: Context = BG, principalId = "local") {
    const intent = buildResumeIntent(ticketId, input, principalId);
    return this.d.delivery.withDelivery(
      intent, ctx, () => this.d.delivery.queueTicket(ticketId, () => this.#resumeNow(ticketId, input, ctx, intent)),
      (r) => this.#replayReceipt(r, ctx),
    );
  }

  async #resumeNow(ticketId: string, input: P.TicketResumeOverrideRequest, ctx: Context, intent?: DR.DeliveryIntent): Promise<P.TicketResumeOverrideResponse> {
    const d = this.d;
    const cfg = d.liveSettings.get();
    const snap = await d.harness.snapshot(S.KuloStateDoc, ctx);
    const t = snap?.tickets[ticketId];
    if (!t) fail(404, "ticket_not_found", "任务不存在。");
    if (isTicketClosed(t)) fail(409, "ticket_stopped", "任务已停止或已关闭，不能恢复。");
    const reqP = nonEmpty(input.provider);
    const reqM = nonEmpty(input.modelId);
    const reqT = nonEmpty(input.thinkingLevel) as P.RoleThinkingEffort | undefined;
    const dedupKey = JSON.stringify([reqP ?? "", reqM ?? "", reqT ?? ""]);
    const isQuotaPaused = t.status === "waiting" && t.waiting?.reason === "quota";
    if (!isResumable(t)) {
      const recent = this.#recent.get(ticketId);
      if (recent && recent.epoch === t.runEpoch && Date.now() - recent.at <= RECENT_RESUME_DEDUP_MS
        && recent.key === dedupKey && (t.status === "queued" || t.status === "running" || t.wakePending)) {
        // The admitted worker may have acquired a run id since the first click. Check the
        // current epoch and grants atomically. This branch never starts a second run.
        return d.harness.commit(async (tx) => {
          const scope = await ticketReviewScope(tx), live = scope.state.tickets[ticketId];
          if (!live || live.runEpoch !== recent.epoch) fail(409, "ticket_not_resumable", "执行已变化，请重新查看任务。");
          const review = ticketResultReview(scope, live);
          if (intent) await DR.writeDeliveryReceipt(tx, intent, { ticketId });
          return { ticket: review || pendingTicketResult(live) ? safeTicketCard(live, review) : this.#card(live), resumed: false };
        }, ctx);
      }
      fail(409, "ticket_not_resumable", "当前任务未处于额度暂停或停滞告警状态，不能执行换模型恢复。");
    }
    await d.harness.commit((tx) => assertTicketOperationInTx(tx, t), ctx);
    await TD.assertTicketProjectAuthorized(d.projects, d.envManager, t, ctx, { checkRevision: true, bindingMsg: "目录位置或授权已变更，请创建新任务。" });

    const member = t.memberExecution?.assistant;
    const rolePreset = member ? undefined : cfg.roles[t.role];
    let extClientToRefresh: string | undefined;
    let extThinking: { apply: boolean; value?: string } = { apply: false };
    let modelChanged = false;
    if (member) {
      // Validate before aborting a stuck run. The member grant pins both
      // the provider account and model; a retry must not rewrite either.
      const mb = member.mainBrain;
      if ((reqP && reqP !== (mb ? mb.clientId : member.defaultProvider))
        || (reqM && reqM !== (mb?.modelId ?? member.defaultModel))
        || (reqT && reqT !== (mb?.thinkingLevel ?? member.thinkingLevel))) {
        fail(409, "member_binding_conflict", "恢复原工作需使用原成员的模型与账号。请用原设置重试。");
      }
      await d.harness.commit(tx => checkWorkerModelInTx(tx, d.envManager, t), ctx);
      if (mb) {
        if (isQuotaPaused && t.externalExecution && P.isQuotaSupportedExternalAgentKind(t.externalExecution.binding.kind)) {
          extClientToRefresh = mb.clientId;
        }
      } else {
        try {
          resolveModelThinkingSelection(d.models, member.defaultProvider || d.ports.fallbackProviderId,
            member.defaultModel, member.thinkingLevel, { ...cfg.model, customProviders: cfg.model.customProviders ?? [] });
        } catch (e) {
          fail(400, "invalid_model", e instanceof Error ? e.message : "原成员模型已不可用。");
        }
      }
    } else if (t.externalExecution) {
      const ext = t.externalExecution;
      if (ext.modelRequirement) {
        if (input.modelId !== undefined && input.modelId !== ext.modelRequirement.modelId) {
          fail(409, "external_model_role_conflict", "恢复任务不能更换已指定的型号，请重新派单。");
        }
        await d.harness.commit((tx) => checkWorkerModelInTx(tx, d.envManager, t), ctx);
      }
      const clientId = P.parseDirectExternalClientRoleId(t.role) ?? nonEmpty(rolePreset?.externalClientId) ?? P.externalClientConnectionId(ext.binding);
      if (reqP && reqP !== clientId && reqP !== ext.binding.kind) {
        fail(409, "cross_engine_resume_denied", "同一任务不支持跨引擎切换；请在当前外部客户端内选择模型，或新建替代任务。");
      }
      const models = cfg.externalClients?.[clientId]?.models ?? [];
      const nextM = reqM ?? ext.modelId ?? t.modelOverride;
      if (reqM && models.length && !models.some((m) => m.id === reqM)) {
        fail(400, "invalid_external_model", `当前客户端不支持模型「${reqM}」。`);
      }
      modelChanged = Boolean(reqM && reqM !== (ext.modelId ?? t.modelOverride));
      extThinking = TD.resolveExternalThinking(ext.binding.kind, models, nextM, undefined, reqT, true);
      if (isQuotaPaused && P.isQuotaSupportedExternalAgentKind(ext.binding.kind)) {
        extClientToRefresh = clientId;
      }
    } else {
      if (reqP && (reqP.startsWith("client:") || Object.hasOwn(cfg.externalClients ?? {}, reqP))) {
        fail(409, "cross_engine_resume_denied", "同一任务不支持跨引擎切换；内置任务只能切换到可用的内置模型。");
      }
      const defModel = { provider: cfg.model.defaultProvider, modelId: cfg.model.defaultModel, thinkingLevel: cfg.model.thinkingLevel };
      const prevEff = resolveWorkerEffectiveModel({ ticket: t, rolePreset, defaultModel: defModel });
      const nextEff = resolveWorkerEffectiveModel({
        ticket: {
          providerOverride: reqP ?? t.providerOverride, modelOverride: reqM ?? t.modelOverride,
          thinkingOverride: reqT ?? t.thinkingOverride, modelEscalation: reqP || reqM ? undefined : t.modelEscalation, runEpoch: t.runEpoch,
        },
        rolePreset, defaultModel: defModel,
      });
      const resP = nonEmpty(nextEff.provider) || d.ports.fallbackProviderId;
      const gwCfg: KuloModelConfig = {
        ...cfg.model, contextWindow: cfg.model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        compaction: cfg.model.compaction ?? { ...DEFAULT_COMPACTION_CONFIG }, customProviders: cfg.model.customProviders ?? [],
      };
      try {
        resolveModelThinkingSelection(d.models, resP, nextEff.modelId, nextEff.thinkingLevel, gwCfg);
      } catch (e) {
        fail(400, "invalid_model", e instanceof Error ? e.message : "目标模型配置无效。");
      }
      modelChanged = (nextEff.provider ?? d.ports.fallbackProviderId) !== (prevEff.provider ?? d.ports.fallbackProviderId) || nextEff.modelId !== prevEff.modelId;
    }

    // A stuck worker must not be interrupted for a follow-up it cannot receive.
    assertWorkerCanResume(t);
    let releaseCleanup = Boolean(t.cleanupPending);
    if (t.status === "running" || t.status === "pausing") {
      await abortTicketConversations(d.harness, t, snap, t.activeTaskId, ctx);
      releaseCleanup = (await d.ports.reconciler.releaseTicketExecution(t, { park: true })).cleanupPending;
    }
    const cleanNote = nonEmpty(input.note) ? sanitizeTicketQuotaText(input.note, d.ports.redact, 1500) : undefined;
    const resumePrompt = [
      `The user resumed this task ${modelChanged ? "with an updated model" : "after quota pause"}. Inspect the current workspace state and prior tool results first, then continue without repeating completed side effects.`,
      cleanNote,
    ].filter(Boolean).join("\n\n");
    const cleanCmdId = nonEmpty(input.commandId);

    const committed = await d.harness.commit(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc), live = st.tickets[ticketId];
      if (!live) fail(404, "ticket_not_found", "任务不存在。");
      if (isTicketClosed(live)) fail(409, "ticket_stopped", "任务已停止或已关闭，不能恢复。");
      await assertTicketOperationInTx(tx, t);
      await checkWorkerModelInTx(tx, d.envManager, live);
      if (live.projectId) {
        const proj = assertProjectBinding(await tx.doc(KuloProjectsDoc), live.projectId);
        if (!TD.matchesTicketProjectBinding(proj, live)) {
          fail(409, "project_binding_changed", "目录位置或授权已变更，请创建新任务。");
        }
        if (live.projectRevision !== undefined && proj.revision !== live.projectRevision) {
          fail(409, "project_revision_changed", "工作目录的基线版本已变更，为避免盲目覆写请先核对差异或创建新任务。");
        }
      }
      if (!isResumable(live)) {
        await DR.writeDeliveryReceipt(tx, intent, { ticketId: live.id });
        return { card: this.#card(live), resumed: false, created: false, updatedTicket: undefined as P.TicketRecord | undefined };
      }
      assertWorkerCanResume(live);
      if (!live.memberExecution && live.externalExecution) {
        if (reqM !== undefined) live.modelOverride = live.externalExecution.modelId = reqM;
        if (extThinking.apply) {
          if (extThinking.value !== undefined) live.thinkingOverride = live.externalExecution.thinkingLevel = extThinking.value;
          else {
            delete live.thinkingOverride;
            delete live.externalExecution.thinkingLevel;
          }
        }
      } else if (!live.memberExecution) {
        if (reqP !== undefined) live.providerOverride = reqP;
        if (reqM !== undefined) live.modelOverride = reqM;
        if (reqT !== undefined) live.thinkingOverride = reqT;
      }
      const now = Date.now();
      const preserveEsc = !live.memberExecution && !live.externalExecution && reqP === undefined && reqM === undefined && !live.providerOverride && !live.modelOverride && live.modelEscalation?.runEpoch === live.runEpoch;
      delete live.quotaPause;
      delete live.runHealthStuck;
      if (!preserveEsc) delete live.modelEscalation;
      live.recovery = live.autoRecoverySuppressed = undefined;
      live.updatedAt = now;
      await TD.writeCmdReceiptInTx(tx, st, cleanCmdId, live.id, "resume_override", intent);
      const { created } = await TD.requeueTicketRunInTx(tx, st, live, {
        workerTask: d.ports.workerTicketTask, prompt: resumePrompt, devicesOnline: TD.isOnlineTicket(d.envManager, live),
        cleanupPending: releaseCleanup || Boolean(live.cleanupPending),
        summary: modelChanged ? "已切换模型，正在继续执行。" : "已恢复任务，等待继续执行。",
        now, execMode: resolveTicketExecMode(d.envManager, live), preserveEscalation: preserveEsc,
      });
      return { card: this.#card(live), resumed: true, created, updatedTicket: cloneDurable(live) };
    }, ctx);

    if (committed.resumed && committed.updatedTicket) {
      this.#recent.set(ticketId, { key: dedupKey, at: Date.now(), epoch: committed.updatedTicket.runEpoch });
      if (extClientToRefresh) d.ports.refreshExternalQuota?.(extClientToRefresh);
      if (committed.created) d.runtimeGates.resumeIfNotRecovering();
      else void d.ports.reconciler.queueEnvReconcile();
      await d.runtimeGates.broadcastTickets(ctx);
    }
    return { ticket: committed.card, resumed: committed.resumed };
  }
}

type StagedApplyDeps = Pick<TD.TicketCoreDeps, "harness" | "envManager" | "projects" | "connectionManager" | "delivery" | "runtimeGates"> & {
  actionConfirmations: KuloActionConfirmations; workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
  turnContext: TurnContextReader; uploads?: KuloUploadStore;
};

function filterStagedDiff(prev: P.StagedWorkspaceDiffSummary, appliedSet: ReadonlySet<string>): P.StagedWorkspaceDiffSummary {
  const drop = (a: string[]) => a.filter((p) => !appliedSet.has(p));
  const keep = (a?: string[]) => {
    const f = a ? drop(a) : undefined;
    return f?.length ? f : undefined;
  };
  const added = drop(prev.added);
  const modified = drop(prev.modified);
  const deleted = drop(prev.deleted);
  const emptyDirsAdded = keep(prev.emptyDirsAdded);
  const emptyDirsDeleted = keep(prev.emptyDirsDeleted);
  return {
    ...prev, digest: undefined, added, modified, deleted, emptyDirsAdded, emptyDirsDeleted,
    hasChanges: added.length + modified.length + deleted.length + (emptyDirsAdded?.length ?? 0) + (emptyDirsDeleted?.length ?? 0) > 0,
    modeChanged: keep(prev.modeChanged), sensitivePaths: keep(prev.sensitivePaths), autoExecPaths: keep(prev.autoExecPaths),
    conflictFiles: drop(prev.conflictFiles),
  };
}

// computeStagedDiff hashes every changed entry. Only the empty set produces this digest.
const emptyStagedDigest = sha256Hex("");
function verifiedEmptyDiff(d?: P.StagedWorkspaceDiffSummary) {
  const empty = (v: unknown) => Array.isArray(v) && v.length === 0;
  return d?.hasChanges === false && d.digest === emptyStagedDigest && d.truncated === false && d.unifiedPreview === ""
    && [d.added, d.modified, d.deleted, d.conflictFiles].every(empty)
    && [d.emptyDirsAdded, d.emptyDirsDeleted, d.modeChanged, d.sensitivePaths, d.autoExecPaths].every(v => v === undefined || empty(v));
}

function clearedEmptyRun(t: Readonly<P.TicketRecord>) {
  const e = t.externalExecution, delivery = ticketResultDelivery(t);
  if (!t.projectId || t.status !== "ready" || t.latestReport?.state !== "ready" || t.cleanupPending !== false ||
      t.activeTaskId !== undefined || (delivery !== "submitted" && delivery !== "inline") ||
      e?.workspaceMode !== "staged" || e.uncertainReason || e.readOnlyViolation ||
      e.stagedAppliedAt !== undefined || e.stagedCwd !== undefined || !verifiedEmptyDiff(e.stagedDiff) ||
      e.runId !== `kulo:external:${t.id}:${t.runEpoch}`) return;
  return e.runId;
}

export class TicketStagedApplyService {
  constructor(private readonly d: StagedApplyDeps) {}

  #redact = (v: string) => this.d.connectionManager.redact(v);

  async prepareBuiltInStagedWorkspace(t: Readonly<P.TicketRecord>, ctx: Context) {
    if (!t.projectId) throw new Error("Staged workspace requires an authorized directory");
    const proj = await this.d.projects.ensureAuthorized(t.projectId, ctx);
    if (!TD.matchesTicketProjectBinding(proj, t)) {
      fail(409, "project_binding_changed", "工作目录或授权版本已变化，请创建新任务。");
    }
    const fresh = Boolean(t.workspaceStaging?.appliedAt || t.workspaceStaging?.discardedAt);
    const prepared = await this.d.envManager.prepareStagedWorkspace(t.envId, compact({
      taskId: t.id, projectId: proj.id, sourceDir: proj.workspaceDir, directoryId: proj.directoryId,
      grantRevision: proj.grantRevision, fresh: fresh ? true : undefined,
    }));
    // Built-in Env stages under <grant scratch>/staged/<task>. ACP uses
    // <grant scratch>/<task>/staged and has a separate receipt validator.
    const path = TD.pathApiForPlatform(proj.platform);
    if (!proj.scratchRoot || !path.isAbsolute(proj.scratchRoot)
      || prepared.stagedCwd !== path.join(proj.scratchRoot, "staged", t.id)) {
      fail(409, "staged_workspace_changed", "暂存目录与本次目录授权不符，未写入文件。");
    }
    return prepared;
  }

  async inspectBuiltInStagedDiffSummary(t: Readonly<P.TicketRecord>): Promise<P.StagedWorkspaceDiffSummary | undefined> {
    const info = stagedInfoOf(t);
    if (info.kind !== "builtin" || !info.active || !this.d.envManager.getEnvDescriptor(t.envId)?.online) {
      return undefined;
    }
    const r = redactCredentialData(await this.d.envManager.inspectStagedWorkspaceDiff(t.envId, t.id), this.#redact);
    return compact({
      digest: r.digest, hasChanges: r.hasChanges, added: r.added, modified: r.modified, deleted: r.deleted,
      emptyDirsAdded: r.emptyDirsAdded?.length ? r.emptyDirsAdded : undefined, emptyDirsDeleted: r.emptyDirsDeleted?.length ? r.emptyDirsDeleted : undefined,
      modeChanged: r.modeChanged?.length ? r.modeChanged : undefined, sensitivePaths: r.sensitivePaths?.length ? r.sensitivePaths : undefined,
      autoExecPaths: r.autoExecPaths?.length ? r.autoExecPaths : undefined, conflictFiles: r.conflictFiles,
      unifiedPreview: r.unifiedPreview.slice(0, 24 * 1024), truncated: r.truncated,
    });
  }

  #uploads(): KuloUploadStore | undefined {
    return this.d.uploads ?? getRegisteredSettlementHost(this.d.harness)?.uploads;
  }

  async #reverifyAndAdvanceInTx(tx: Tx, st: S.KuloDurableState, cur: P.TicketRecord, now: number) {
    const uploads = this.#uploads();
    const ownerKey = await resolveWorkerRelayOrigin(tx, cur);
    const readEvidenceText = uploads && typeof uploads.readUploadBytes === "function"
      ? (id: string) => {
          const loaded = uploads.getUpload(id);
          if (!loaded || loaded.record.kind !== "file" || loaded.record.size > 65_536) return undefined;
          try {
            const bytes = uploads.readUploadBytes(loaded);
            return bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0) ? undefined : bytes.toString("utf8");
          } catch { return undefined; }
        }
      : undefined;
    cur.verification = evaluateWorkVerification({
      ticket: cur,
      authorizationCurrent: Boolean(ownerKey && cur.originConversationId),
      hasPendingWorkspaceApply: S.hasPendingWorkspaceApply(cur),
      isEvidenceReadable: uploads ? (id) => Boolean(uploads.getUpload(id)) : undefined,
      readEvidenceText,
      now,
    });
    if (ownerKey && cur.finalRelay?.runEpoch === cur.runEpoch) cur.finalRelay.viewKey = workerRelayKey(cur);
    let advancedTicket: P.TicketRecord | undefined;
    let abortedTaskIds: number[] = [];
    if (
      !S.hasPendingWorkspaceApply(cur)
      && cur.status === "ready"
      && cur.delegation?.review?.runEpoch === cur.runEpoch
      && !cur.wakePending
      && !cur.resumePrompt
      && isVerificationAcceptedForCurrentTicket(cur)
    ) {
      // Always bind downstream sequential claim & prerequisite lineage to the original immutable `finalRelay.key` (MF-08b).
      const relKey = cur.finalRelay?.key ?? workerRelayKey(cur);
      const adv = await advanceSequentialAssignmentInTx(tx, st, cur, relKey, {
        envManager: this.d.envManager,
        uploads,
        redact: this.#redact,
        spawnNextWorkerTaskInTx: (innerTx, next) =>
          TD.spawnWorkerTaskInTx(
            innerTx,
            this.d.workerTicketTask,
            { id: next.ticketId, originConversationId: next.originConversationId },
            { runEpoch: next.runEpoch, promptOverride: null, attachmentIds: next.attachmentIds },
          ),
      }, now);
      if (adv.kind === "advanced") {
        advancedTicket = adv.ticket;
        abortedTaskIds = adv.abortedTaskIds ?? [];
      }
    }
    return { advancedTicket, abortedTaskIds };
  }

  async discardTicketStagedWorkspace(t: Readonly<P.TicketRecord>): Promise<boolean> {
    const online = Boolean(this.d.envManager.getEnvDescriptor(t.envId)?.online);
    const info = stagedInfoOf(t);
    const tryDiscard = async (fn: () => Promise<unknown>) => {
      if (!online) return true;
      try {
        await fn();
        return false;
      } catch {
        return true;
      }
    };
    const cleanupPending = t.externalExecution
      ? (t.externalExecution.runId && info.active
          ? await tryDiscard(() => this.d.envManager.requestExternalAgent(t.envId, { operation: "close", runId: t.externalExecution!.runId!, discardStaged: true }))
          : false)
      : (info.kind === "builtin" && info.active
          ? await tryDiscard(() => this.d.envManager.discardStagedWorkspace(t.envId, t.id, t.projectId))
          : false);
    if (!cleanupPending) {
      let advancedTicket: P.TicketRecord | undefined;
      let abortedTaskIds: number[] = [];
      let changed = false;
      await this.d.harness.commit(async (tx) => {
        const st = await tx.doc(S.KuloStateDoc), cur = st.tickets[t.id];
        if (!cur || !cur.verification || S.hasPendingWorkspaceApply(cur)) return;
        const hadStagedPending = cur.verification.pendingEffects.includes("pending_staged_workspace_apply");
        if (!hadStagedPending && cur.status !== "ready") return;
        const out = await this.#reverifyAndAdvanceInTx(tx, st, cur, Date.now());
        advancedTicket = out.advancedTicket;
        abortedTaskIds = out.abortedTaskIds;
        changed = hadStagedPending || Boolean(advancedTicket);
      }, BG).catch(() => {});
      for (const taskId of abortedTaskIds) await this.d.harness.abortTask(taskId as TaskId, BG).catch(() => {});
      const uploads = this.#uploads();
      if (advancedTicket && uploads) TD.bindDispatchedAttachments(uploads, advancedTicket);
      if (advancedTicket) this.d.runtimeGates.resumeIfNotRecovering();
      if (changed) await this.d.runtimeGates.broadcastTickets(BG).catch(() => {});
    }
    return cleanupPending;
  }

  async discardStagedChanges(
    params: { ticketId: string; commandId?: string; originConversationId?: number },
    ctx: Context = BG,
  ): Promise<{ discarded: boolean }> {
    return this.d.delivery.queueTicket(params.ticketId, async () => {
      const { t, info } = await this.#loadStaged(params.ticketId, ctx);
      if (params.originConversationId !== undefined && TD.originConvIdOf(t) !== params.originConversationId) {
        fail(403, "ticket_scope_denied", "不能跨会话丢弃其他对话的暂存变更。");
      }
      if (info.appliedAt) fail(409, "staged_already_applied", "该任务的隔离副本已经合并，不能再丢弃。");
      if (info.discardedAt) return { discarded: true };
      if (S.isTicketUnfinished(t) || t.cleanupPending) fail(409, "ticket_still_running", "请等待任务结束当前轮执行后再丢弃暂存变更。");
      if (params.originConversationId !== undefined) {
        await this.d.harness.commit((tx) => assertTicketOperationInTx(tx, t, params.originConversationId), ctx);
      }
      const cleanupFailed = await this.discardTicketStagedWorkspace(t);
      let advancedTicket: P.TicketRecord | undefined;
      let abortedTaskIds: number[] = [];
      await this.d.harness.commit(async (tx) => {
        const st = await tx.doc(S.KuloStateDoc), cur = st.tickets[t.id];
        if (!cur) return;
        if (params.originConversationId !== undefined) {
          await assertTicketOperationInTx(tx, t, params.originConversationId);
        }
        if (params.commandId?.trim()) S.recordProcessedCommand(st, params.commandId.trim(), t.id, "discard_staged");
        const now = Date.now();
        TD.discardStagedMetadataInTx(cur, now);
        if (cleanupFailed) cur.cleanupPending = true;
        S.releaseProjectWrite(st, cur.id, { force: !cleanupFailed });
        const out = await this.#reverifyAndAdvanceInTx(tx, st, cur, now);
        advancedTicket = out.advancedTicket;
        abortedTaskIds = out.abortedTaskIds;
        cur.updatedAt = now;
      }, ctx);
      for (const taskId of abortedTaskIds) await this.d.harness.abortTask(taskId as TaskId, ctx).catch(() => {});
      const uploads = this.#uploads();
      if (advancedTicket && uploads) TD.bindDispatchedAttachments(uploads, advancedTicket);
      if (!cleanupFailed || advancedTicket) this.d.runtimeGates.resumeIfNotRecovering();
      await this.d.runtimeGates.broadcastTickets(ctx);
      return { discarded: !cleanupFailed };
    });
  }

  async requestUserReviewIfNeeded(ticketId: string, key: string, ctx: Context = BG) {
    const t = (await this.d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets[ticketId];
    if (!t?.memberExecution?.sourceEntryId || !t.originConversationId || !S.hasPendingWorkspaceApply(t) ||
        !await this.d.harness.commit(tx => requestedReviewInTx(tx, t, key), ctx)) return;
    const commandId = `staged-review:${ticketId}:${t.runEpoch}:${key}`;
    const source = { conversationId: t.originConversationId, callId: commandId };
    await this.d.delivery.queueTicket(ticketId, () => this.#requestReview({ ticketId, commandId }, source, ctx, key));
  }

  applyStagedChangesFromTool(params: ApplyStagedChangesParams, source: { conversationId: number; callId: string }, ctx: Context = BG) {
    return this.d.delivery.queueTicket(params.ticketId, () => this.#requestReview(params, source, ctx));
  }

  async #requestReview(params: ApplyStagedChangesParams, source: { conversationId: number; callId: string }, ctx: Context, relayKey?: string) {
    const d = this.d;
    const st = await d.harness.snapshot(S.KuloStateDoc, ctx);
    const t = st?.tickets[params.ticketId];
    const info = t ? stagedInfoOf(t) : { active: false as const };
    if (!t || !info.kind) fail(409, "staged_unavailable", "该任务没有可供应用的隔离副本。");
    if (params.originConversationId !== undefined && params.originConversationId !== source.conversationId) {
      fail(403, "ticket_scope_denied", "不能跨会话申请合并其他对话的任务变更。");
    }
    await d.harness.commit((tx) => assertTicketOperationInTx(tx, t, source.conversationId), ctx);
    if (info.appliedAt) return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
    // Only the user's explicit confirmation can apply a staged copy. A second
    // model call without askUser must not bypass the pending decision.
    if (P.isEffectiveExternalReadOnly(t)) fail(403, "staged_read_only", "只读任务不能应用暂存变更。");
    if (!reviewable(t)) fail(409, "staged_unavailable", "当前任务尚不能应用暂存变更。");
    const sel = params.paths?.length ? new Set(params.paths) : undefined;
    const version = (diff: P.StagedWorkspaceDiffSummary) => {
      if (!diff.hasChanges) fail(409, "staged_unavailable", "没有待应用的修改。");
      if (!diff.digest || !/^[a-f0-9]{64}$/.test(diff.digest)) {
        fail(409, "staged_digest_unavailable", "执行设备尚不支持核对暂存内容，请升级后重新确认。");
      }
      const payload = compact({
        kind: "staged_apply" as const, ticketId: t.id, runEpoch: t.runEpoch, expectedDigest: diff.digest, commandId: params.commandId,
        paths: sel ? [...sel] : undefined, allowConflicts: Boolean(params.allowConflicts),
        sensitivePaths: (diff.sensitivePaths ?? []).filter(path => !sel || sel.has(path)),
        conflictFiles: diff.conflictFiles.filter(path => !sel || sel.has(path)),
      });
      return { payload, fingerprint: stagedApplyFingerprint(payload) };
    };
    let target = version(info.diff?.digest ? info.diff : await this.inspectStagedDiff(t.id, undefined, ctx));
    const bound = t.stagedReview?.runEpoch === t.runEpoch ? await d.actionConfirmations.getById(t.stagedReview.requestId, ctx)
      : await d.actionConfirmations.lookup(source.conversationId, "staged_apply", target.fingerprint, ctx);
    if (bound && bound.fingerprint !== target.fingerprint && (bound.status === "pending" || bound.status === "pending_orchestrator")) {
      fail(409, "staged_review_pending", "本次修改已有确认请求，请先处理原申请。");
    }
    // Only a fresh, explicit user turn may ask again. A tool call never consumes
    // a prior approval, including one whose write failed or was interrupted.
    const resolved = bound?.status === "denied" || bound?.status === "approved";
    const held = !relayKey && !bound && await d.harness.commit(tx => originalReviewIntent(tx, t), ctx) === "hold";
    let renewal: { entryId: number; after: number } | undefined;
    if (resolved || held || t.stagedReview?.declinedAt) {
      const turn = TD.normalizeModelOriginTurn(params.originTurn, source.conversationId, params.originToolTaskId);
      const entryId = turn ? turn.inputEntryIds.length === 1 ? turn.inputEntryIds[0] : undefined
        : params.originToolTaskId ? (await d.turnContext.currentControlInput(source.conversationId, ctx, params.originToolTaskId))?.id : undefined;
      const after = t.stagedReview?.declinedAt ?? bound?.resolvedAt ?? t.createdAt;
      if (relayKey || !entryId || !await d.harness.commit(tx => requestedAgainInTx(tx, t, entryId, after), ctx)) {
        return { status: "staged_review_closed", ticketId: t.id, message: "修改已保留。请等待用户明确要求重新申请。" };
      }
      renewal = { entryId, after };
      target = version(await this.inspectStagedDiff(t.id, undefined, ctx));
    }
    const topicId = st?.conversationToTopic?.[String(source.conversationId)];
    const { sensitivePaths, conflictFiles } = target.payload;
    const built = buildStagedApplyConfirmCard({ ...target.payload, title: this.#redact(t.title) });
    const { confirmation } = await d.actionConfirmations.ensurePendingCard({
      conversationId: source.conversationId, topicId: topicId || undefined, ticketId: t.id, callId: source.callId,
      kind: "staged_apply", ...target, cardInput: built.input, logicalIds: built.logicalIds,
      bindInTx: (tx, request) => bindStagedReviewInTx(tx, t, request, relayKey, renewal),
    }, ctx);
    const applyToolName = P.isMainBrainProviderId((t.relayAssistant ?? (await d.harness.snapshot(KuloSettingsDoc, ctx))?.model)?.mainBrain?.provider)
      ? `kulo_tasks(action='apply', task_id=${JSON.stringify(t.id)})`
      : "kulo_apply_staged_changes";
    return {
      status: "awaiting_user_confirmation", cardId: confirmation.cardId, requestId: confirmation.id, ticketId: t.id, sensitivePaths, conflictFiles,
      message: `已请用户确认本次暂存变更。请等待确认结果，重复调用 ${applyToolName} 不会代替用户授权。`,
    };
  }

  async #loadStaged(ticketId: string, ctx: Context) {
    const snap = await this.d.harness.snapshot(S.KuloStateDoc, ctx);
    const t = snap?.tickets[ticketId];
    if (!t) fail(404, "ticket_not_found", `任务 '${ticketId}' 不存在。`);
    const info = stagedInfoOf(t);
    if (!info.kind) fail(400, "staged_workspace_unavailable", "该任务未使用隔离副本（staged）工作区模式。");
    return { snap, t, info };
  }

  async inspectStagedDiff(ticketId: string, filePath?: string, ctx: Context = BG): Promise<P.StagedWorkspaceDiffDetail> {
    const d = this.d, { t, info } = await this.#loadStaged(ticketId, ctx);
    if (info.appliedAt) fail(409, "staged_already_applied", "该任务的隔离副本变更已经合并回原目录。");
    if (info.discardedAt) fail(409, "staged_already_discarded", "该任务的隔离副本已被清理或丢弃。");
    await d.harness.commit((tx) => assertTicketOperationInTx(tx, t), ctx);
    if (!d.envManager.getEnvDescriptor(t.envId)?.online) {
      fail(503, "device_offline", "执行设备离线，暂时无法读取隔离副本差异。");
    }
    if (info.kind === "external") {
      const path = filePath?.trim() || undefined;
      let res: P.ExternalAgentResponse;
      try {
        res = await d.envManager.requestExternalAgent(t.envId, compact({ operation: "diff" as const, taskId: t.id, filePath: path }));
      } catch (err) {
        // Automatic discard is best-effort, so a surviving workspace always wins.
        // A ticket summary can outlive its epoch. Cross-check the Env's final receipt.
        const runId = clearedEmptyRun(t);
        if (path || !runId || !(err instanceof Error) || err.message !== "Staged workspace unavailable") throw err;
        const verify = () => d.harness.commit(async tx => {
          await assertTicketOperationInTx(tx, t);
          const live = (await tx.doc(S.KuloStateDoc)).tickets[t.id];
          if (!live || clearedEmptyRun(live) !== runId || live.externalExecution?.sessionId !== t.externalExecution?.sessionId) throw err;
        }, ctx);
        await verify();
        const receipt = await d.envManager.requestExternalAgent(t.envId, { operation: "inspect", runId, afterSequence: t.externalExecution?.lastSequence });
        const run = TD.assertExternalRunMatch(receipt, runId, t, t.runEpoch);
        if (run.state !== "completed" || run.quiescent !== true || run.error !== undefined || run.uncertainReason ||
            run.readOnlyViolation || run.pendingReports?.length || !run.stagedCwd ||
            run.sessionId !== t.externalExecution?.sessionId || !verifiedEmptyDiff(run.stagedDiff)) throw err;
        await verify();
        return { digest: emptyStagedDigest, hasChanges: false, added: [], modified: [], deleted: [], conflictFiles: [],
          unifiedPreview: "", truncated: false, diff: "" };
      }
      if (res.type !== "diff") throw new Error("客户端未返回有效的差异结果。");
      await d.harness.commit((tx) => assertTicketOperationInTx(tx, t), ctx);
      return redactCredentialData(res.diff, this.#redact);
    }
    const diff = await d.envManager.inspectStagedWorkspaceDiff(t.envId, t.id, filePath);
    await d.harness.commit((tx) => assertTicketOperationInTx(tx, t), ctx);
    return redactCredentialData(diff, this.#redact);
  }

  async applyStagedChanges(params: ApplyStagedChangesParams, ctx: Context = BG): Promise<P.StagedWorkspaceApplyResult> {
    const cleanCmdId = params.commandId?.trim();
    if (!cleanCmdId) fail(400, "invalid_command_id", "合并操作需要有效的 command_id。");
    return this.d.delivery.queueTicket(params.ticketId, async () => {
      const d = this.d;
      const { snap, t, info } = await this.#loadStaged(params.ticketId, ctx);
      if (params.expectedRunEpoch !== undefined && params.expectedRunEpoch !== t.runEpoch) {
        fail(409, "staged_run_changed", "任务已重新执行，请查看最新差异后再确认。");
      }
      if ((params.expectedRunEpoch !== undefined || params.expectedDigest !== undefined) && !/^[a-f0-9]{64}$/.test(params.expectedDigest ?? "")) {
        fail(409, "staged_digest_invalid", "无法核对暂存内容，请重新查看差异。");
      }
      if (params.originConversationId !== undefined && TD.originConvIdOf(t) !== params.originConversationId) {
        fail(403, "ticket_scope_denied", "不能跨会话合并其他对话的任务变更。");
      }
      const priorCmd = S.ownRecordValue(snap?.processedCommands, cleanCmdId);
      if (priorCmd && (priorCmd.ticketId !== t.id || priorCmd.action !== "apply_staged")) {
        DR.legacyDeliveryConflict();
      }
      if (info.appliedAt) {
        return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
      }
      if (info.discardedAt) fail(409, "staged_already_discarded", "该任务的隔离副本已被清理或丢弃。");
      if (P.isEffectiveExternalReadOnly(t)) fail(403, "staged_read_only", "只读任务不能应用暂存变更。");
      if (S.isTicketUnfinished(t) || t.cleanupPending) fail(409, "ticket_still_running", "请等待任务结束当前轮执行后再合并变更。");
      if (isTicketClosed(t)) fail(409, "ticket_stopped", "已停止或关闭的任务不能再合并隔离副本。");
      if (!t.projectId) fail(400, "project_required", "合并隔离副本需要已授权的工作目录。");
      if (!d.envManager.getEnvDescriptor(t.envId)?.online) {
        fail(503, "device_offline", "执行设备离线，请待设备重连后再合并。");
      }
      const proj = await d.projects.ensureAuthorized(t.projectId, ctx);
      if (!TD.matchesTicketProjectBinding(proj, t)) {
        fail(409, "project_binding_changed", "工作目录或授权版本已变化，不能将旧副本覆盖到新目录。");
      }
      if (params.originConversationId !== undefined && params.expectedDigest) {
        const current = await this.inspectStagedDiff(t.id, undefined, ctx);
        if (!current.hasChanges || current.digest !== params.expectedDigest) {
          fail(409, "staged_review_changed", "暂存内容或原目录已变化，请重新查看差异后确认。");
        }
      }
      await d.harness.commit((tx) => assertTicketOperationInTx(tx, t, params.originConversationId), ctx);
      const req = compact({
        taskId: t.id, projectId: proj.id, directoryId: proj.directoryId, grantRevision: proj.grantRevision, expectedDigest: params.expectedDigest,
        paths: params.paths?.length ? params.paths : undefined, allowConflicts: params.allowConflicts ? true : undefined,
      });
      let applied: P.StagedWorkspaceApplyResult;
      if (info.kind === "external") {
        const res = await d.envManager.requestExternalAgent(t.envId, { operation: "apply", ...req });
        if (res.type !== "apply") throw new Error("执行节点未返回有效的合并回执。");
        applied = res.applied;
      } else {
        applied = await d.envManager.applyStagedWorkspaceChanges(t.envId, req);
      }
      const digest = sha256Hex(JSON.stringify([t.id, t.runEpoch, applied.appliedAdded, applied.appliedModified, applied.appliedDeleted])).slice(0, 32);
      let unlocked = false;
      let advancedTicket: P.TicketRecord | undefined;
      let abortedTaskIds: number[] = [];
      await d.harness.commit(async (tx) => {
        const st = await tx.doc(S.KuloStateDoc), cur = st.tickets[t.id];
        if (!cur) return;
        await assertTicketOperationInTx(tx, t, params.originConversationId);
        S.recordProcessedCommand(st, cleanCmdId, t.id, "apply_staged");
        const now = Date.now();
        const appliedSet = new Set([...applied.appliedAdded, ...applied.appliedModified, ...applied.appliedDeleted]);
        const target = cur.externalExecution?.workspaceMode === "staged"
          ? { obj: cur.externalExecution, ext: true } : cur.workspaceStaging?.mode === "staged" ? { obj: cur.workspaceStaging, ext: false } : undefined;
        if (target) {
          if (applied.cleanedUp) {
            if (target.ext) (target.obj as NonNullable<P.TicketRecord["externalExecution"]>).stagedAppliedAt = now;
            else {
              const w = target.obj as NonNullable<P.TicketRecord["workspaceStaging"]>;
              w.appliedAt = now;
              w.appliedDigest = digest;
            }
            delete target.obj.stagedCwd;
            delete target.obj.stagedDiff;
          } else if (target.obj.stagedDiff) target.obj.stagedDiff = filterStagedDiff(target.obj.stagedDiff, appliedSet);
        }
        // Merging changes deliberately changes the staged diff in the receipt's fingerprint.
        // Preserve the original delivery key and pin the authorized post-merge view separately.
        const postApply = await this.#reverifyAndAdvanceInTx(tx, st, cur, now);
        advancedTicket = postApply.advancedTicket;
        abortedTaskIds = postApply.abortedTaskIds;
        if (!S.hasPendingWorkspaceApply(cur)) {
          S.releaseProjectWrite(st, cur.id);
          unlocked = true;
          if (cur.activeTaskId === undefined) {
            await TD.scheduleNextRepeatInTx(tx, st, cur, now, { workerTask: d.workerTicketTask });
          }
        }
        cur.updatedAt = now;
      }, ctx);
      for (const taskId of abortedTaskIds) await d.harness.abortTask(taskId as TaskId, ctx).catch(() => {});
      const uploads = this.#uploads();
      if (advancedTicket && uploads) TD.bindDispatchedAttachments(uploads, advancedTicket);
      if (unlocked || advancedTicket) d.runtimeGates.resumeIfNotRecovering();
      // A user can also apply the reviewed version from the task detail.
      // Retire the matching card without reusing its approval or dispatching again.
      if (params.originConversationId === undefined && t.stagedReview?.runEpoch === t.runEpoch &&
          !t.stagedReview.declinedAt && t.stagedReview.digest === params.expectedDigest) {
        await d.actionConfirmations.resolveProgrammatically(t.stagedReview.requestId, {
          status: applied.cleanedUp ? "approved" : "denied",
          resultSummary: applied.cleanedUp ? "已在任务详情应用" : "修改已变化，请重新查看差异",
        }, ctx);
      }
      await d.runtimeGates.broadcastTickets(ctx);
      const appliedTicket = (await d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets[params.ticketId];
      if (appliedTicket) {
        const n = applied.appliedAdded.length + applied.appliedModified.length + applied.appliedDeleted.length;
        void recordTicketOutcomeToWorkingMemory(d.harness, this.#redact, appliedTicket, "ticket_applied", { detail: `已合入 ${n} 项文件变更` }, ctx).catch(() => {});
      }
      return applied;
    });
  }
}
