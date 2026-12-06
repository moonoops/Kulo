import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { buildStagedApplyConfirmCard, stagedApplyFingerprint, type KuloActionConfirmations } from "./action-confirmations.js";
import { DEFAULT_COMPACTION_CONFIG, DEFAULT_CONTEXT_WINDOW, type KuloModelConfig } from "./config.js";
import type { KuloConnections } from "./connections.js";
import type { HubServices } from "./core/hub-kernel.js";
import { compact, readNonEmptyString as nonEmpty } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import * as DR from "./delivery-receipts.js";
import type { HubDeliveryCoordinator } from "./hub-delivery-coordinator.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { KULO_GATEWAY_PROVIDER_ID, resolveModelThinkingSelection } from "./models.js";
import { assertProjectBinding, KuloProjectsDoc, type KuloProjects } from "./projects.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { SettingsAssistantDoc } from "./settings-assistant.js";
import * as S from "./state.js";
import { cloneDurable, isTicketClosed, resolveTicketExecMode, resolveWorkerEffectiveModel, type WorkerModelSelection } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import type { TicketReconciler } from "./ticket-reconciler.js";
import { abortTicketConversations } from "./ticket-stop.js";
import type { ApplyStagedChangesParams } from "./tools-router.js";
import { isLoopbackBaseUrl, type KuloUsageCaps } from "./usage-caps.js";
import { recordTicketOutcomeToWorkingMemory } from "./working-memory.js";

export const QUOTA_PAUSE_ERROR_MAX_CHARS = 240;
const BG = BACKGROUND_CONTEXT;
function fail(status: number, code: string, message: string): never { TD.failProject(status, code, message); }
const RECENT_RESUME_DEDUP_MS = 15_000;

export function sanitizeTicketQuotaText(raw: string | undefined, redact?: (t: string) => string, maxLen = QUOTA_PAUSE_ERROR_MAX_CHARS) {
  const apply = (v: string) =>
    redactCredentialData({ text: P.redactSensitiveText(P.redactSecrets(redact ? redact(P.redactSecrets(v)) : P.redactSecrets(v))) }, redact ?? ((s) => s)).text;
  return apply(apply(raw ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen)).slice(0, maxLen);
}

function classifyQuotaKind(reason: string | undefined, detail: string | undefined, modelId: string | undefined, src: "builtin" | "external") {
  const tr = reason?.trim();
  if (tr === "usage_cap") return compact({ kind: "usage_cap" as P.TicketQuotaPauseKind, title: "已达到用量上限保护", rawDetail: detail || undefined });
  if (tr && tr !== "model_error" && tr !== "external_error") return undefined;
  const desc = P.describeKuloError({ reason: tr || "model_error", detail, modelId });
  const kind: P.TicketQuotaPauseKind | undefined = desc.kind === "quota"
    ? (src === "external" ? "external_quota" : "provider_quota")
    : desc.kind === "rate_limit" ? "rate_limit_exhausted" : undefined;
  return kind ? compact({ kind, title: desc.title, rawDetail: desc.rawDetail || undefined }) : undefined;
}

export const isQuotaPauseCheckpoint = (cp: { unansweredReason?: string; unansweredDetail?: string }) =>
  Boolean(cp.unansweredReason && classifyQuotaKind(cp.unansweredReason, cp.unansweredDetail, undefined, "builtin"));

export function classifyQuotaPauseFromUnanswered(i: {
  ticket: Readonly<P.TicketRecord>; unansweredReason?: string; unansweredDetail?: string;
  rolePreset?: Pick<P.RolePreset, "provider" | "modelId" | "thinkingLevel">; defaultModel?: WorkerModelSelection;
  redact?: (text: string) => string; now: number;
}): P.TicketQuotaPause | undefined {
  if (!i.unansweredReason) return undefined;
  const eff = i.defaultModel
    ? resolveWorkerEffectiveModel({ ticket: i.ticket, rolePreset: i.rolePreset, defaultModel: i.defaultModel })
    : { provider: i.ticket.providerOverride ?? nonEmpty(i.rolePreset?.provider), modelId: i.ticket.modelOverride ?? nonEmpty(i.rolePreset?.modelId) ?? "" };
  const hit = classifyQuotaKind(i.unansweredReason, i.unansweredDetail, eff.modelId || undefined, "builtin");
  return hit ? compact({
    kind: hit.kind, provider: eff.provider || undefined, modelId: eff.modelId || undefined,
    errorMessage: sanitizeTicketQuotaText(i.unansweredDetail || hit.rawDetail || hit.title, i.redact) || hit.title, pausedAt: i.now,
  }) : undefined;
}

export function classifyQuotaPauseFromExternalFailure(i: {
  ticket: Readonly<P.TicketRecord>; error?: string; externalClientId?: string; redact?: (text: string) => string; now: number;
}): P.TicketQuotaPause | undefined {
  const modelId = i.ticket.externalExecution?.modelId ?? i.ticket.modelOverride;
  const hit = classifyQuotaKind("model_error", i.error, modelId, "external");
  if (!hit) return undefined;
  const clientId = nonEmpty(i.externalClientId) || P.parseDirectExternalClientRoleId(i.ticket.role)
    || (i.ticket.externalExecution ? P.externalClientConnectionId(i.ticket.externalExecution.binding) : undefined);
  return compact({
    kind: hit.kind, externalClientId: clientId, modelId: modelId || undefined,
    errorMessage: sanitizeTicketQuotaText(i.error || hit.rawDetail || hit.title, i.redact) || hit.title, pausedAt: i.now,
  });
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
  const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  return { id, key: DR.deliveryReceiptKey(id), fingerprint: sha({ principalId, payload }), action: "ticket.resume_override", legacyKey: sha([principalId, id]), legacyFingerprint: sha(payload) };
}

export interface TicketQuotaResumePorts {
  redact: (text: string) => string; fallbackProviderId: string;
  workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
  reconciler: Pick<TicketReconciler, "releaseTicketExecution" | "isParking" | "queueEnvReconcile">;
  syncWorkerConversation: (ticket: Readonly<P.TicketRecord>, context: Context) => Promise<void>;
  refreshExternalQuota?: (clientId: string) => void;
}
export interface TicketQuotaResumeDeps {
  harness: Harness; models: Models; envManager: EnvManager; projects: KuloProjects; usageCaps: KuloUsageCaps;
  liveSettings: LiveSettingsStore; delivery: HubDeliveryCoordinator; runtimeGates: HubRuntimeGates; ports: TicketQuotaResumePorts;
}

export class TicketQuotaResumeService {
  readonly #d: TicketQuotaResumeDeps;
  readonly #recent = new Map<string, { key: string; at: number; epoch: number }>();

  constructor(
    init: TicketQuotaResumeDeps | {
      services: Pick<HubServices, "harness" | "envManager" | "projects" | "usageCaps" | "settings" | "runtimeGates">;
      models: Models; delivery: HubDeliveryCoordinator; ports: TicketQuotaResumePorts;
    },
  ) {
    this.#d = TD.unpackServices<TicketQuotaResumeDeps>(init);
  }

  #card(t: Readonly<P.TicketRecord>) {
    const cfg = this.#d.liveSettings.get();
    return S.toTicketCardView(t, cfg.roles, cfg.externalClients);
  }

  async #replayReceipt(r: Readonly<DR.DeliveryReceipt>, ctx: Context) {
    const t = (await this.#d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets[String(r.ack.ticketId)];
    if (!t) fail(404, "ticket_not_found", "任务不存在。");
    return { ticket: this.#card(t), resumed: false };
  }

  resumeWithOverride(ticketId: string, input: P.TicketResumeOverrideRequest, ctx: Context = BG, principalId = "local") {
    const intent = buildResumeIntent(ticketId, input, principalId);
    return this.#d.delivery.withDelivery(
      intent, ctx, () => this.#d.delivery.queueTicket(ticketId, () => this.#resumeNow(ticketId, input, ctx, intent)),
      (r) => this.#replayReceipt(r, ctx),
    );
  }

  #targetBaseUrl(provider: string, modelId: string, cfg: P.ModelGatewayConfig) {
    return cfg.customProviders?.find((cp) => cp.id === provider)?.baseUrl
      ?? (provider === KULO_GATEWAY_PROVIDER_ID ? cfg.baseUrl : undefined)
      ?? this.#d.models.getModel(provider, modelId)?.baseUrl
      ?? (provider === this.#d.ports.fallbackProviderId || provider === cfg.defaultProvider ? cfg.baseUrl : undefined);
  }

  async #resumeNow(ticketId: string, input: P.TicketResumeOverrideRequest, ctx: Context, intent?: DR.DeliveryIntent): Promise<P.TicketResumeOverrideResponse> {
    const d = this.#d;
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
    if (!isQuotaPaused && !t.runHealthStuck) {
      const recent = this.#recent.get(ticketId);
      if (recent && Date.now() - recent.at <= RECENT_RESUME_DEDUP_MS && recent.key === dedupKey && (t.status === "queued" || t.status === "running" || t.wakePending)) {
        if (intent) await d.harness.commit((tx) => DR.writeDeliveryReceipt(tx, intent, { ticketId }), ctx);
        return { ticket: this.#card(t), resumed: false };
      }
      fail(409, "ticket_not_resumable", "当前任务未处于额度暂停或停滞告警状态，不能执行换模型恢复。");
    }
    await TD.assertTicketProjectAuthorized(d.projects, d.envManager, t, ctx, { checkRevision: true, bindingMsg: "项目位置或授权已变更，请创建新任务。" });

    const rolePreset = cfg.roles[t.role];
    let extClientToRefresh: string | undefined;
    let extThinking: { apply: boolean; value?: string } = { apply: false };
    let modelChanged = false;
    if (t.externalExecution) {
      const ext = t.externalExecution;
      const clientId = P.parseDirectExternalClientRoleId(t.role) ?? nonEmpty(rolePreset?.externalClientId) ?? P.externalClientConnectionId(ext.binding);
      if (reqP && reqP !== clientId && reqP !== ext.binding.kind) {
        fail(409, "cross_engine_resume_denied", "同一任务不支持跨引擎切换；请在当前外部客户端内选择模型，或新建替代任务。");
      }
      if (t.quotaPause?.kind === "usage_cap" && d.usageCaps.snapshot().capped) {
        fail(403, "usage_cap_bypass_denied", "当前仍处于用量上限保护期，不能通过切换云端模型绕过预算；请放宽预算上限或等待额度重置。");
      }
      const models = cfg.externalClients?.[clientId]?.models ?? [];
      const nextM = reqM ?? ext.modelId ?? t.modelOverride;
      if (reqM && models.length && !models.some((m) => m.id === reqM)) fail(400, "invalid_external_model", `当前客户端不支持模型「${reqM}」。`);
      modelChanged = Boolean(reqM && reqM !== (ext.modelId ?? t.modelOverride));
      const eff = P.resolveExternalModelEffortPolicy(nextM ? models.find((m) => m.id === nextM) : models.find((m) => m.isDefault), ext.binding.kind, models);
      if (eff.capability === "unsupported") extThinking = { apply: true, value: undefined };
      else if (reqT !== undefined) {
        if (reqT === "auto") extThinking = { apply: true, value: undefined };
        else if (eff.capability !== "supported" || eff.efforts.includes(reqT)) extThinking = { apply: true, value: reqT };
      }
      if (isQuotaPaused && P.isQuotaSupportedExternalAgentKind(ext.binding.kind)) extClientToRefresh = clientId;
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
      try { resolveModelThinkingSelection(d.models, resP, nextEff.modelId, nextEff.thinkingLevel, gwCfg); }
      catch (e) { fail(400, "invalid_model", e instanceof Error ? e.message : "目标模型配置无效。"); }
      if (t.quotaPause?.kind === "usage_cap" && d.usageCaps.snapshot().capped && !isLoopbackBaseUrl(this.#targetBaseUrl(resP, nextEff.modelId, cfg.model))) {
        fail(403, "usage_cap_bypass_denied", "当前仍处于用量上限保护期，严禁通过切换云端模型绕过预算；请放宽预算上限、等待重置，或切换至本机模型。");
      }
      modelChanged = (nextEff.provider ?? d.ports.fallbackProviderId) !== (prevEff.provider ?? d.ports.fallbackProviderId) || nextEff.modelId !== prevEff.modelId;
    }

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
      const st = await tx.doc(S.KuloStateDoc);
      const live = st.tickets[ticketId];
      if (!live) fail(404, "ticket_not_found", "任务不存在。");
      if (isTicketClosed(live)) fail(409, "ticket_stopped", "任务已停止或已关闭，不能恢复。");
      if (live.projectId) {
        const proj = assertProjectBinding(await tx.doc(KuloProjectsDoc), live.projectId);
        if (!TD.matchesTicketProjectBinding(proj, live)) fail(409, "project_binding_changed", "项目位置或授权已变更，请创建新任务。");
        if (live.projectRevision !== undefined && proj.revision !== live.projectRevision) {
          fail(409, "project_revision_changed", "项目基线版本已变更，为避免盲目覆写请先核对差异或创建新任务。");
        }
      }
      if (!((live.status === "waiting" && live.waiting?.reason === "quota") || live.runHealthStuck)) {
        await DR.writeDeliveryReceipt(tx, intent, { ticketId: live.id });
        return { card: this.#card(live), resumed: false, created: false, updatedTicket: undefined as P.TicketRecord | undefined };
      }
      if (live.externalExecution) {
        if (reqM !== undefined) {
          live.modelOverride = reqM;
          live.externalExecution.modelId = reqM;
        }
        if (extThinking.apply) {
          if (extThinking.value !== undefined) {
            live.thinkingOverride = extThinking.value;
            live.externalExecution.thinkingLevel = extThinking.value;
          } else {
            delete live.thinkingOverride;
            delete live.externalExecution.thinkingLevel;
          }
        }
      } else {
        if (reqP !== undefined) live.providerOverride = reqP;
        if (reqM !== undefined) live.modelOverride = reqM;
        if (reqT !== undefined) live.thinkingOverride = reqT;
      }
      const now = Date.now();
      const prevEpoch = live.runEpoch;
      const preserveEsc = !live.externalExecution && reqP === undefined && reqM === undefined && !live.providerOverride && !live.modelOverride && live.modelEscalation?.runEpoch === prevEpoch;
      delete live.quotaPause;
      delete live.runHealthStuck;
      if (!preserveEsc) delete live.modelEscalation;
      live.recovery = live.autoRecoverySuppressed = undefined;
      live.updatedAt = now;
      S.recordProcessedCommand(st, cleanCmdId, live.id, "resume_override");
      await DR.writeDeliveryReceipt(tx, intent, { ticketId: live.id });

      const { created } = await TD.requeueTicketRunInTx(tx, st, live, {
        workerTask: d.ports.workerTicketTask, prompt: resumePrompt,
        devicesOnline: TD.areTicketDevicesOnline(live, (id) => d.envManager.getEnvDescriptor(id)),
        cleanupPending: releaseCleanup || Boolean(live.cleanupPending),
        summary: modelChanged ? "已切换模型，正在继续执行。" : "已恢复任务，等待继续执行。",
        now, execMode: resolveTicketExecMode(d.envManager, live), preserveEscalation: preserveEsc,
      });
      return { card: this.#card(live), resumed: true, created, updatedTicket: cloneDurable(live) };
    }, ctx);

    if (committed.resumed && committed.updatedTicket) {
      this.#recent.set(ticketId, { key: dedupKey, at: Date.now(), epoch: committed.updatedTicket.runEpoch });
      if (!committed.updatedTicket.externalExecution) await d.ports.syncWorkerConversation(committed.updatedTicket, ctx);
      if (extClientToRefresh) d.ports.refreshExternalQuota?.(extClientToRefresh);
      if (committed.created) d.runtimeGates.resumeIfNotRecovering();
      else void d.ports.reconciler.queueEnvReconcile();
      await d.runtimeGates.broadcastTickets(ctx);
    }
    return { ticket: committed.card, resumed: committed.resumed };
  }
}

interface TicketStagedApplyDeps {
  harness: Harness;
  envManager: Pick<EnvManager, "getEnvDescriptor" | "prepareStagedWorkspace" | "inspectStagedWorkspaceDiff" | "discardStagedWorkspace" | "applyStagedWorkspaceChanges" | "requestExternalAgent">;
  projects: Pick<KuloProjects, "ensureAuthorized">;
  actionConfirmations: KuloActionConfirmations;
  connectionManager: Pick<KuloConnections, "redact">;
  delivery: Pick<HubDeliveryCoordinator, "queueTicket">;
  runtimeGates: Pick<HubRuntimeGates, "resumeIfNotRecovering" | "broadcastTickets">;
  workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
}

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
    ...prev, hasChanges: added.length + modified.length + deleted.length + (emptyDirsAdded?.length ?? 0) + (emptyDirsDeleted?.length ?? 0) > 0,
    added, modified, deleted, emptyDirsAdded, emptyDirsDeleted,
    modeChanged: keep(prev.modeChanged), sensitivePaths: keep(prev.sensitivePaths), autoExecPaths: keep(prev.autoExecPaths),
    conflictFiles: drop(prev.conflictFiles),
  };
}

export class TicketStagedApplyService {
  readonly #d: TicketStagedApplyDeps;

  constructor(
    init: TicketStagedApplyDeps | {
      services: Pick<HubServices, "harness" | "envManager" | "projects" | "actionConfirmations" | "connectionManager" | "runtimeGates">;
      delivery: Pick<HubDeliveryCoordinator, "queueTicket">; workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
    },
  ) {
    this.#d = TD.unpackServices<TicketStagedApplyDeps>(init);
  }

  #redact = (v: string) => this.#d.connectionManager.redact(v);

  async prepareBuiltInStagedWorkspace(t: Readonly<P.TicketRecord>, ctx: Context) {
    if (!t.projectId) throw new Error("Staged workspace requires a bound project");
    const proj = await this.#d.projects.ensureAuthorized(t.projectId, ctx);
    if (!TD.matchesTicketProjectBinding(proj, t)) fail(409, "project_binding_changed", "项目目录或授权版本已变化，请创建新任务。");
    const fresh = Boolean(t.workspaceStaging?.appliedAt || t.workspaceStaging?.discardedAt);
    return this.#d.envManager.prepareStagedWorkspace(t.envId, compact({
      taskId: t.id, projectId: proj.id, sourceDir: proj.workspaceDir, directoryId: proj.directoryId,
      grantRevision: proj.grantRevision, fresh: fresh ? true : undefined,
    }));
  }

  async inspectBuiltInStagedDiffSummary(t: Readonly<P.TicketRecord>): Promise<P.StagedWorkspaceDiffSummary | undefined> {
    const info = TD.stagedInfoOf(t);
    if (info.kind !== "builtin" || info.appliedAt || info.discardedAt || !info.stagedCwd || !this.#d.envManager.getEnvDescriptor(t.envId)?.online) return undefined;
    const r = redactCredentialData(await this.#d.envManager.inspectStagedWorkspaceDiff(t.envId, t.id), this.#redact);
    return compact({
      hasChanges: r.hasChanges, added: r.added, modified: r.modified, deleted: r.deleted,
      emptyDirsAdded: r.emptyDirsAdded?.length ? r.emptyDirsAdded : undefined, emptyDirsDeleted: r.emptyDirsDeleted?.length ? r.emptyDirsDeleted : undefined,
      modeChanged: r.modeChanged?.length ? r.modeChanged : undefined, sensitivePaths: r.sensitivePaths?.length ? r.sensitivePaths : undefined,
      autoExecPaths: r.autoExecPaths?.length ? r.autoExecPaths : undefined, conflictFiles: r.conflictFiles,
      unifiedPreview: r.unifiedPreview.slice(0, 24 * 1024), truncated: r.truncated,
    });
  }

  async discardTicketStagedWorkspace(t: Readonly<P.TicketRecord>): Promise<boolean> {
    const online = Boolean(this.#d.envManager.getEnvDescriptor(t.envId)?.online);
    const info = TD.stagedInfoOf(t);
    const tryDiscard = async (fn: () => Promise<unknown>) => {
      if (!online) return true;
      try {
        await fn();
        return false;
      } catch {
        return true;
      }
    };
    if (t.externalExecution) {
      const { runId, stagedCwd, stagedAppliedAt } = t.externalExecution;
      return runId && stagedCwd && !stagedAppliedAt
        ? tryDiscard(() => this.#d.envManager.requestExternalAgent(t.envId, { operation: "close", runId, discardStaged: true })) : false;
    }
    return info.kind === "builtin" && !info.appliedAt && !info.discardedAt && info.stagedCwd
      ? tryDiscard(() => this.#d.envManager.discardStagedWorkspace(t.envId, t.id, t.projectId)) : false;
  }

  async applyStagedChangesFromTool(params: ApplyStagedChangesParams, source: { conversationId: number; callId: string }, ctx: Context = BG) {
    const d = this.#d;
    const st = await d.harness.snapshot(S.KuloStateDoc, ctx);
    const t = st?.tickets[params.ticketId];
    const info = t ? TD.stagedInfoOf(t) : {};
    if (!t || !info.kind || info.appliedAt) return this.applyStagedChanges(params, ctx);
    if (params.askUser !== true) {
      const applied = await this.applyStagedChanges(params, ctx);
      for (const item of await d.actionConfirmations.listPendingForConversation(source.conversationId, ctx)) {
        if (item.payload.kind === "staged_apply" && item.payload.ticketId === t.id) {
          await d.actionConfirmations.resolveProgrammatically(item.id, { status: "approved", selectedChoiceId: "confirm", resultSummary: "已通过对话合并", markExecuted: true }, ctx);
        }
      }
      const reviewers = Object.values(st?.tickets ?? {}).filter((o) => o.reviewTicketId === t.id && S.isTicketUnfinished(o)).map((o) => o.id);
      return reviewers.length ? { ...applied, activeReviewers: reviewers, note: `合并已完成；请注意独立评审任务 ${reviewers.join(", ")} 仍在基于合并前快照继续复核。` } : applied;
    }
    let stagedDiff = info.diff;
    if (!stagedDiff && !S.isTicketUnfinished(t) && !isTicketClosed(t)) {
      try { stagedDiff = await this.inspectStagedDiff(t.id, undefined, ctx); } catch {}
    }
    const sel = params.paths?.length ? new Set(params.paths) : undefined;
    const sensitivePaths = (stagedDiff?.sensitivePaths ?? []).filter((e) => !sel || sel.has(e));
    const conflictFiles = (stagedDiff?.conflictFiles ?? []).filter((e) => !sel || sel.has(e));
    const fingerprint = stagedApplyFingerprint({
      ticketId: t.id, runEpoch: t.runEpoch, paths: params.paths,
      allowConflicts: Boolean(params.allowConflicts), sensitivePaths, conflictFiles,
    });
    const existing = await d.actionConfirmations.lookup(source.conversationId, "staged_apply", fingerprint, ctx);
    if (existing?.status === "approved") {
      const applied = await this.applyStagedChanges(params, ctx);
      await d.actionConfirmations.markExecuted(existing.id, ctx);
      return applied;
    }
    const topicId = st?.conversationToTopic?.[String(source.conversationId)];
    const built = buildStagedApplyConfirmCard({ ticketId: t.id, sensitivePaths, conflictFiles, allowConflicts: Boolean(params.allowConflicts) });
    const { confirmation } = await d.actionConfirmations.ensurePendingCard(compact({
      conversationId: source.conversationId, topicId: topicId || undefined, ticketId: t.id, callId: source.callId,
      kind: "staged_apply" as const, fingerprint, cardInput: built.input, logicalIds: built.logicalIds,
      payload: compact({
        kind: "staged_apply" as const, ticketId: t.id, runEpoch: t.runEpoch, commandId: params.commandId,
        paths: params.paths?.length ? [...params.paths] : undefined, allowConflicts: Boolean(params.allowConflicts), sensitivePaths, conflictFiles,
      }),
    }), ctx);
    return {
      status: "awaiting_user_confirmation", cardId: confirmation.cardId, requestId: confirmation.id, ticketId: t.id, sensitivePaths, conflictFiles,
      message: "已向用户展示合并确认卡片（含允许/拒绝/手动输入），对话不阻塞；若用户直接在聊天中同意，你可以直接调用 kulo_apply_staged_changes 完成合并并自动收口卡片。",
    };
  }

  async #loadStaged(ticketId: string, ctx: Context) {
    const snap = await this.#d.harness.snapshot(S.KuloStateDoc, ctx);
    const t = snap?.tickets[ticketId];
    if (!t) fail(404, "ticket_not_found", `任务 '${ticketId}' 不存在。`);
    const info = TD.stagedInfoOf(t);
    if (!info.kind) fail(400, "staged_workspace_unavailable", "该任务未使用隔离副本（staged）工作区模式。");
    return { snap, t, info };
  }

  async inspectStagedDiff(ticketId: string, filePath?: string, ctx: Context = BG): Promise<P.StagedWorkspaceDiffDetail> {
    const d = this.#d;
    const { t, info } = await this.#loadStaged(ticketId, ctx);
    if (info.appliedAt) fail(409, "staged_already_applied", "该任务的隔离副本变更已经合并回项目目录。");
    if (info.discardedAt) fail(409, "staged_already_discarded", "该任务的隔离副本已被清理或丢弃。");
    if (!d.envManager.getEnvDescriptor(t.envId)?.online) fail(503, "device_offline", "执行设备离线，暂时无法读取隔离副本差异。");
    if (info.kind === "external") {
      const res = await d.envManager.requestExternalAgent(t.envId, compact({ operation: "diff" as const, taskId: t.id, filePath: filePath?.trim() || undefined }));
      if (res.type !== "diff") throw new Error("客户端未返回有效的差异结果。");
      return redactCredentialData(res.diff, this.#redact);
    }
    return redactCredentialData(await d.envManager.inspectStagedWorkspaceDiff(t.envId, t.id, filePath), this.#redact);
  }

  async applyStagedChanges(params: ApplyStagedChangesParams, ctx: Context = BG): Promise<P.StagedWorkspaceApplyResult> {
    const cleanCmdId = params.commandId?.trim();
    if (!cleanCmdId) fail(400, "invalid_command_id", "合并操作需要有效的 command_id。");
    return this.#d.delivery.queueTicket(params.ticketId, async () => {
      const d = this.#d;
      const { snap, t, info } = await this.#loadStaged(params.ticketId, ctx);
      if (params.originConversationId !== undefined && TD.originConvIdOf(t) !== params.originConversationId) {
        fail(403, "ticket_scope_denied", "不能跨会话合并其他对话的任务变更。");
      }
      const priorCmd = snap?.processedCommands?.[cleanCmdId];
      if (priorCmd && (priorCmd.ticketId !== t.id || priorCmd.action !== "apply_staged")) DR.legacyDeliveryConflict();
      if (info.appliedAt) return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
      if (info.discardedAt) fail(409, "staged_already_discarded", "该任务的隔离副本已被清理或丢弃。");
      if (S.isTicketUnfinished(t)) fail(409, "ticket_still_running", "请等待任务结束当前轮执行后再合并变更。");
      if (isTicketClosed(t)) fail(409, "ticket_stopped", "已停止或关闭的任务不能再合并隔离副本。");
      if (!t.projectId) fail(400, "project_required", "隔离副本合并需要绑定的项目。");
      if (!d.envManager.getEnvDescriptor(t.envId)?.online) fail(503, "device_offline", "执行设备离线，请待设备重连后再合并。");
      const proj = await d.projects.ensureAuthorized(t.projectId, ctx);
      if (!TD.matchesTicketProjectBinding(proj, t)) fail(409, "project_binding_changed", "项目目录或授权版本已变化，不能将旧副本覆盖到新目录。");
      const req = compact({
        taskId: t.id, projectId: proj.id, directoryId: proj.directoryId, grantRevision: proj.grantRevision,
        paths: params.paths?.length ? params.paths : undefined, allowConflicts: params.allowConflicts ? true : undefined,
      });
      let applied: P.StagedWorkspaceApplyResult;
      if (info.kind === "external") {
        const res = await d.envManager.requestExternalAgent(t.envId, { operation: "apply", ...req });
        if (res.type !== "apply") throw new Error("执行节点未返回有效的合并回执。");
        applied = res.applied;
      } else applied = await d.envManager.applyStagedWorkspaceChanges(t.envId, req);
      const digest = createHash("sha256").update(JSON.stringify([t.id, t.runEpoch, applied.appliedAdded, applied.appliedModified, applied.appliedDeleted])).digest("hex").slice(0, 32);
      let unlocked = false;
      await d.harness.commit(async (tx) => {
        const st = await tx.doc(S.KuloStateDoc);
        const cur = st.tickets[t.id];
        if (!cur) return;
        S.recordProcessedCommand(st, cleanCmdId, t.id, "apply_staged");
        const now = Date.now();
        const appliedSet = new Set([...applied.appliedAdded, ...applied.appliedModified, ...applied.appliedDeleted]);
        const ext = cur.externalExecution, ws = cur.workspaceStaging;
        if (ext?.workspaceMode === "staged") {
          if (applied.cleanedUp) {
            ext.stagedAppliedAt = now;
            delete ext.stagedCwd;
            delete ext.stagedDiff;
          } else if (ext.stagedDiff) ext.stagedDiff = filterStagedDiff(ext.stagedDiff, appliedSet);
        } else if (ws?.mode === "staged") {
          if (applied.cleanedUp) {
            ws.appliedAt = now;
            ws.appliedDigest = digest;
            delete ws.stagedCwd;
            delete ws.stagedDiff;
          } else if (ws.stagedDiff) ws.stagedDiff = filterStagedDiff(ws.stagedDiff, appliedSet);
        }
        if (!S.hasPendingWorkspaceApply(cur)) {
          S.releaseProjectWrite(st, cur.id);
          unlocked = true;
          if (cur.status === "ready" && cur.schedule?.repeatEverySeconds && cur.schedule.deletedAt === undefined && cur.activeTaskId === undefined && TD.isTicketOriginTopicAlive(st, await tx.doc(SettingsAssistantDoc), cur.originTopicId)) {
            const nextRunAt = TD.computeNextRepeatRunAt(cur.schedule, now);
            cur.schedule.nextRunAt = nextRunAt;
            cur.waiting = { reason: "time", since: now, until: nextRunAt, detail: "等待下次定时执行" };
            S.transitionTicketStatus(cur, "waiting", now);
            cur.activeTaskId = await TD.spawnWorkerTaskInTx(tx, d.workerTicketTask, cur, { runEpoch: cur.runEpoch, promptOverride: null });
          }
        }
        cur.updatedAt = now;
      }, ctx);
      if (unlocked) d.runtimeGates.resumeIfNotRecovering();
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
