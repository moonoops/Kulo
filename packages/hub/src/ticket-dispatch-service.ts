import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { canonicalExecutionPath, type EnvManager } from "@kulo/env";
import { ROOT_CONVERSATION_ID, type AgentChange, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import * as AR from "./agent-routing.js";
import { validPreferenceIds } from "./memory-preferences.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { captureDelegation } from "./ticket-delegation.js";
import { assistantConflict, resolveConversationAssistant } from "./topic-assistant.js";
import { chatRoutingData } from "./chat-submissions.js";
import * as BT from "./action-confirmations.js";
import type { KuloConnections } from "./connections.js";
import type { HubServices } from "./core/hub-kernel.js";
import { asRecord, compact, readNonEmptyString as nonEmpty } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { canSwitchEnvDuringRecovery, reconcileTopicRoutingTarget } from "./env-routing-policy.js";
import { assertExternalAgentScope } from "./external-agent-tools.js";
import type { HubRuntimeGates, InlineDispatchWaiters, LiveSettingsStore, TurnContextReader } from "./hub-kernel-ports.js";
import { assertProjectBinding, KuloProjects, KuloProjectsDoc } from "./projects.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { assertTicketOperationInTx, ticketReviewScope } from "./ticket-review.js";
import { reviewSourceKey } from "./ticket-review-source.js";
import { ticketInputUpload } from "./ticket-upload-access.js";
import { requireWorkerModelDevice, resolveWorkerModel, validateWorkerModelInput, workerClientId } from "./worker-model.js";
import { isActiveSettingsConversation, SettingsAssistantDoc, settingsTopicId } from "./settings-assistant.js";
import { KuloSettingsDoc } from "./settings.js";
import * as S from "./state.js";
import { attachDispatchedTicketToBoardInTx } from "./task-boards.js";
import { assertRecoveryGuard, sameRecoveryScope } from "./task-recovery.js";
import { cloneDurable } from "./ticket-card-view.js";
import * as TD from "./ticket-dispatch.js";
import type { DispatchTicketModelOutcome } from "./tools-router.js";
import { parseUserEntryContent, type KuloUploadStore } from "./uploads.js";

export {
  MAX_ORIGIN_TURN_INPUT_ENTRY_IDS, hasModelDispatchOrigin, isModelDispatch, isTrustedManualDispatch,
  normalizeModelOriginTurn, selectOriginTurnControlInputs, validateReviewTargetTicket,
  type DispatchTicketInput, type ModelOriginTurn,
} from "./ticket-dispatch.js";

const BG = BACKGROUND_CONTEXT;
function fail(status: number, code: string, message: string, details?: Record<string, unknown>): never { TD.failProject(status, code, message, details); }
const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "task";
const MAIN_BRAIN_DEFAULT_INLINE_WAIT_MS = 20_000;
const MAIN_BRAIN_MAX_INLINE_WAIT_MS = 24_000;
const clampWaitMs = (v: number | undefined, fallback: number, max = 55_000) =>
  (v !== undefined ? Math.max(0, Math.min(max, Math.trunc(v))) : Math.max(0, Math.min(max, fallback)));
const resolveDefaultWaitMs = (configured: number, isMainBrainExternal: boolean) =>
  isMainBrainExternal && configured > 0 ? Math.min(MAIN_BRAIN_MAX_INLINE_WAIT_MS, Math.max(configured, MAIN_BRAIN_DEFAULT_INLINE_WAIT_MS)) : configured;

export async function resolveOriginTurnControlInputs(
  harness: Harness, originTurn: TD.ModelOriginTurn, ctx: Context, expectedConvId?: number,
): Promise<EntryRecord[]> {
  const norm = TD.normalizeModelOriginTurn(originTurn, expectedConvId);
  if (!norm) return [];
  const conv = await harness.conversation(norm.conversationId as ConversationId, ctx);
  if (!conv) fail(409, "agent_assignment_source_missing", "无法核对这次任务的原始用户消息，请重新发起指派。");
  const wanted = new Set(norm.inputEntryIds);
  const found = new Map<number, EntryRecord>();
  const collect = (items: readonly EntryRecord[]) => {
    for (const item of items) {
      const id = Number(item.id);
      if (wanted.has(id) && Number(item.conversationId) === norm.conversationId) found.set(id, item);
    }
  };
  const minId = norm.inputEntryIds[0]!;
  const maxId = norm.inputEntryIds.at(-1)!;
  if (maxId - minId + 1 <= 200) {
    collect((await conv.entries({ minEntryId: minId as EntryId, maxEntryId: maxId as EntryId }, 200, undefined, ctx)).items);
  } else {
    for (const id of norm.inputEntryIds) {
      collect((await conv.entries({ minEntryId: id as EntryId, maxEntryId: id as EntryId }, 1, undefined, ctx)).items);
    }
  }
  if (found.size !== wanted.size) fail(409, "origin_turn_entries_missing", "无法核对任务来源回合的输入消息。");
  const inputs = TD.selectOriginTurnControlInputs([...found.values()]);
  if (!inputs.length) fail(409, "agent_assignment_source_missing", "无法核对这次任务的原始用户消息，请重新发起指派。");
  return inputs;
}

interface TicketDispatchWorkerOps {
  workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
  resolveWorkerAgent?: (p: string | undefined, m: string, t: P.ThinkingEffort) => { model: { provider: string; modelId: string }; thinkingLevel: P.BuiltinThinkingEffort };
  workerTools?: (opts: { executionDomain: "computer" | "android" | undefined; androidTargetIds: readonly string[]; allowSubagents: boolean; readOnly?: boolean; hasProject?: boolean }) => Pick<AgentChange, "extensions" | "tools">;
  discardTicketStagedWorkspace?: (ticket: Readonly<P.TicketRecord>) => Promise<unknown>;
}
interface TicketDispatchServiceDeps {
  harness: Harness; getRootConversation: () => Conversation; inlineDispatchWaitMs: number;
  envManager: EnvManager; projects: KuloProjects; uploads: KuloUploadStore; connectionManager: KuloConnections;
  liveSettings: LiveSettingsStore; runtimeGates: HubRuntimeGates; inlineWaiters: InlineDispatchWaiters;
  turnContext: TurnContextReader; computerTransfer?: BT.ComputerBrowserTransferPort; workerOps: TicketDispatchWorkerOps;
}

function resolveRootTicket(st: Readonly<S.KuloDurableState> | undefined, id: string) {
  let t = st?.tickets[id];
  const seen = new Set<string>();
  while (t?.parentTicketId && !seen.has(t.id)) {
    seen.add(t.id);
    t = st?.tickets[t.parentTicketId] ?? t;
  }
  return t;
}

type DispatchResult = { card: P.TicketCardView; browserSessionInherited?: boolean; browserSessionInheritReason?: string };

export class TicketDispatchService {
  readonly #d: TicketDispatchServiceDeps;

  constructor(
    init: TicketDispatchServiceDeps | {
      services: Pick<HubServices, "harness" | "rootConversation" | "envManager" | "projects" | "uploads" | "connectionManager" | "settings" | "runtimeGates" | "inlineWaiters" | "turnContext">;
      inlineDispatchWaitMs: number; computerTransfer?: BT.ComputerBrowserTransferPort; workerOps: TicketDispatchWorkerOps;
    },
  ) {
    this.#d = TD.unpackServices<TicketDispatchServiceDeps>(init);
  }

  #redact = (v: string) => this.#d.connectionManager.redact(v);
  #intentOf = (text: string) => {
    const c = this.#d.liveSettings.get();
    return text ? AR.extractAgentDispatchIntent(text, c.roles, this.#d.envManager.listEnvs(), c.externalClients) : undefined;
  };

  async dispatchTicket(params: TD.DispatchTicketInput, ctx: Context = BG): Promise<P.TicketCardView> {
    return (await this.#dispatchInternal(params, ctx)).card;
  }

  async #dispatchInternal(params: TD.DispatchTicketInput, ctx: Context = BG): Promise<DispatchResult> {
    const d = this.#d;
    let p = redactCredentialData(params, this.#redact);
    validateWorkerModelInput(p);
    const fingerprint = canonicalFingerprint({ ...p, inlineWaitMs: undefined });
    const requestedAgent = p.role;
    const normTurn = TD.normalizeModelOriginTurn(p.originTurn, p.originConversationId, p.originToolTaskId);
    if (normTurn) p = { ...p, originConversationId: normTurn.conversationId, originTurn: normTurn };
    const inputs = normTurn
      ? await resolveOriginTurnControlInputs(d.harness, normTurn, ctx, p.originConversationId)
      : await d.turnContext.currentControlInputs(p.originConversationId, ctx, p.originToolTaskId);
    const firstIn = inputs[0];
    const recGuard = firstIn && S.WorkerRecoveryEntry.is(firstIn)
      ? firstIn.data
      : firstIn && S.CoordinatorEventEntry.is(firstIn) && firstIn.data?.sourceEntryKind === S.WorkerRecoveryEntry.kind
          && typeof firstIn.data.ticketId === "string" && typeof (firstIn.data as Record<string, unknown>).rootTicketId === "string"
        ? (firstIn.data as unknown as S.WorkerRecoveryEntryData)
        : undefined;
    const originConvId = p.originConversationId ?? Number(d.getRootConversation().id);
    const cfg = d.liveSettings.get();
    const { roles, externalClients: clients } = cfg;
    const lang = cfg.presentation.language;
    const st0 = await d.harness.snapshot(S.KuloStateDoc, ctx);
    const actor = p.ownerAssistant ?? await d.harness.commit(tx => resolveConversationAssistant(tx, originConvId), ctx);
    const modelDispatch = TD.isModelDispatch(p);
    if (modelDispatch && !nonEmpty(p.projectId) && nonEmpty(p.workspaceDir)) {
      p = TD.bindWorkspaceDirToProject(p, await d.projects.list(ctx), {
        canonicalizeLocal: canonicalExecutionPath,
        isLocalEnv: (id) => d.envManager.isLocalEnv(id),
      });
    }
    const selInput = p.sourceRequestId ? inputs.find((i) => chatRoutingData(i).requestId === p.sourceRequestId) : inputs[0];
    if (p.sourceRequestId && (!modelDispatch || !selInput)) fail(409, "source_message_unavailable", "请使用当前待处理消息的 requestId 指定任务来源。");
    const dispatchSource: TD.DispatchSourceContext = modelDispatch
      ? await this.agentDispatchSource(p.originConversationId, p.originToolTaskId, ctx, p.sourceRequestId ? selInput?.id : normTurn ? inputs[0]?.id : undefined, normTurn)
      : { continuing: false };
    if (dispatchSource.relaySettledReady && !dispatchSource.input && !dispatchSource.intent?.targets?.length
      && dispatchSource.relayTicketId && st0?.tickets[dispatchSource.relayTicketId]?.delegation?.mode === "standard"
      && firstIn && S.isAutomaticSystemInputEntry(firstIn)) {
      fail(409, "rework_same_ticket", "自动返工请在原委托内追加要求，不可新建任务。");
    }
    const rawSender = chatRoutingData(modelDispatch ? selInput ?? dispatchSource.input : undefined);

    const envs = d.envManager.listEnvs();
    const getEnv = (id: string) => d.envManager.getEnvDescriptor(id);
    const checkReplayModel = (t: Readonly<P.TicketRecord>, current: Pick<typeof cfg, "roles" | "externalClients">) => {
      if (t.delegation && t.delegation.fingerprint !== fingerprint) fail(409, "dispatch_command_conflict", "该委托编号已用于其他内容，请核对原任务。");
      if (t.externalExecution?.modelRequirement?.modelId !== p.modelId || (p.modelId && (
        AR.resolveRequestedAgentId(requestedAgent, current.roles, current.externalClients, { exactModel: true, envId: t.envId }) !== t.role
        || (p.envId && p.envId !== t.envId) || (p.projectId && p.projectId !== t.projectId)
      ))) fail(409, "dispatch_command_conflict", "该派单编号已用于不同的模型或角色，请重新确认。");
      if (p.modelId) AR.assertExactWorkerAccess(t, current, getEnv(t.envId));
    };
    const isLocal = (id: string) => d.envManager.isLocalEnv(id);
    const onlineEnvIds = new Set(envs.filter((e) => e.online).map((e) => e.id));
    const prior = TD.checkDispatchAdmission({
      state: st0, paused: cfg.executor.paused, params: p, originConversationId: originConvId,
      dispatchSource, activeRoles: roles, externalClients: clients, language: lang,
      mainBrain: actor.mainBrain, onlineEnvIds,
    });
    if (prior) {
      await d.harness.commit(async (tx) => {
        checkReplayModel(prior, await tx.doc(KuloSettingsDoc));
        if (modelDispatch && (prior.finalRelay ? !await isWorkerRelayCommitted(tx, prior.id, prior.finalRelay.key)
          : !await isWorkerRelayOriginCurrent(tx, prior))) {
          fail(409, "ticket_relay_expired", "本次回传已失效，请查看原任务状态。");
        }
        await assertTicketOperationInTx(tx, prior, originConvId);
        const scope = await ticketReviewScope(tx);
        for (const id of prior.inputAttachmentIds ?? []) ticketInputUpload(scope, d.uploads, id);
      }, ctx);
      TD.bindDispatchedAttachments(d.uploads, prior);
      return compact({ card: S.toTicketCardView(prior, roles), browserSessionInherited: p.inheritBrowserSession ? Boolean(prior.inheritedBrowserSession) : undefined });
    }

    const executeAt = TD.parseDispatchSchedule(p.executeAt, p.repeatEverySeconds, Boolean(recGuard));
    const preferences = p.preferenceIds && P.PlanPreferenceIdsSchema.parse(p.preferenceIds);
    if (preferences && !executeAt) fail(400, "invalid_plan_preferences", "请仅为定时计划指定依赖的偏好。");
    if (st0) assertRecoveryGuard(st0, recGuard);
    if (recGuard && !p.projectId && !p.workspaceDir) p.workspaceDir = st0!.tickets[recGuard.ticketId]!.workspaceDir;

    const connIds = [...new Set(p.connectionIds ?? [])];
    let connRevs: Record<string, number> = {};
    if (connIds.length > 32 || connIds.some((id) => typeof id !== "string" || !id.trim())) throw new Error("任务连接授权无效。");
    if (connIds.length) {
      const avail = (await d.connectionManager.snapshot()).connections;
      const known = new Set(avail.map((c) => c.id));
      if (connIds.some((id) => !known.has(id))) throw new Error("任务引用了不存在的连接。");
      connRevs = Object.fromEntries(avail.filter((c) => connIds.includes(c.id)).map((c) => [c.id, c.revision]));
    }

    const setsSnap = await d.harness.snapshot(SettingsAssistantDoc, ctx);
    const revId = nonEmpty(p.reviewTicketId);
    const reviewTarget = revId ? TD.validateReviewTargetTicket(st0, await d.harness.snapshot(KuloProjectsDoc, ctx), setsSnap, originConvId, revId) : undefined;
    if (reviewTarget && nonEmpty(p.projectId) && reviewTarget.projectId && p.projectId!.trim() !== reviewTarget.projectId) {
      fail(409, "review_project_mismatch", "评审工单指定的项目与被评审任务所属项目不一致。");
    }
    const originIsSettings = !S.isOrchestratorConversation(originConvId, st0) && isActiveSettingsConversation(originConvId, setsSnap);
    const originTopicId = originIsSettings ? settingsTopicId(originConvId) : st0?.conversationToTopic?.[String(originConvId)] ?? "root";
    const originTopic = originIsSettings ? undefined : st0?.topics?.[originTopicId];
    if (originTopic?.deletedAt) fail(404, "topic_deleted", "会话已删除。");
    const sender = originTopic ? { ...rawSender, targetDeviceId: reconcileTopicRoutingTarget(rawSender.targetDeviceId, originTopic.targetDeviceId, true) } : rawSender;
    if (sender.source && dispatchSource.continuing && Object.values(st0?.tickets ?? {}).some((t) => t.originTopicId === originTopicId && !t.parentTicketId && !["stopped", "closed"].includes(t.status))) {
      fail(409, "continue_existing_ticket", "请推进（steer）所指的原工单继续执行（主脑：kulo_tasks(action='steer')），沿用其执行设备和任务范围。");
    }
    if (p.workspaceMode !== undefined && !["staged", "direct", "read_only"].includes(p.workspaceMode)) fail(400, "invalid_workspace_mode", "工作区隔离模式无效。");
    const hubTrust = d.envManager.getExecutionTrustMode() ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
    if (modelDispatch && p.workspaceMode === "direct" && hubTrust !== "trusted") {
      fail(400, "invalid_workspace_mode", "项目写任务在隔离沙箱模式下默认在隔离副本（staged）中执行，模型不能直接指定 direct 模式。");
    }
    if (p.targetScope !== undefined && p.targetScope !== "hub_local" && p.targetScope !== "sender_device") fail(400, "invalid_target_scope", "任务目标位置参数无效。");
    const contextSummary = nonEmpty(p.contextSummary) ? this.#redact(p.contextSummary!.trim()).slice(0, 16_000) : undefined;
    const atts = [...new Set((p.attachmentIds ?? []).map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
    if (atts.length > 16 || (p.attachmentIds ?? []).some((id) => typeof id !== "string" || !id.trim())) fail(400, "invalid_attachments", "派单附件标识无效或超过数量上限。");
    if (atts.length) {
      const allowed = new Set([`conversation:${originConvId}`]);
      for (const ex of Object.values(st0?.tickets ?? {})) {
        if ((ex.originConversationId ?? Number(ROOT_CONVERSATION_ID)) === originConvId && (ex.originTopicId ?? "root") === originTopicId) {
          allowed.add(`ticket:${ex.id}`);
          allowed.add(`conversation:${ex.workerConversationId}`);
        }
      }
      await d.harness.commit(async (tx) => {
        const scope = await ticketReviewScope(tx);
        for (const id of atts) {
          const loaded = ticketInputUpload(scope, d.uploads, id);
          if (loaded.record.internalOnly) fail(403, "internal_overflow_asset_not_dispatchable", "内部工具溢出资产仅限当前对话主 Agent 审阅，不可转发给后台任务。");
          if (TD.hasModelDispatchOrigin(p) && !d.uploads.canReadUpload(id, `agent:${originConvId}`, (s) => allowed.has(s))) fail(403, "attachment_forbidden", "当前对话无权将该附件传递给后台任务。");
        }
      }, ctx);
    }

    const recTicket = recGuard ? st0?.tickets[recGuard.ticketId] : undefined;
    const priorTurns = modelDispatch && !recTicket
      ? await this.#recentPriorUserTurns(p.originConversationId, ctx, p.originToolTaskId, normTurn, new Set(inputs.map((e) => e.id)))
      : [];
    const activeBrowserEnv = p.inheritBrowserSession && !originIsSettings ? d.computerTransfer?.activeOrchestratorBrowserEnvId(originTopicId) : undefined;
    const domain = TD.resolveDispatchDomain({
      params: p, sender, dispatchSource, recoveryTicket: recTicket, originTopic, reviewTarget, inputAttachmentIds: atts,
      priorUserTurns: priorTurns, envs, activeRoles: roles, activeBrowserEnvId: activeBrowserEnv, getEnvDescriptor: getEnv,
    });
    let proj = domain.projectId ? await d.projects.get(domain.projectId, ctx) : undefined;
    const modelEnv = proj?.deviceId ?? domain.fixedTargetId ?? recTicket?.envId ?? domain.namedEnv ?? domain.proposedEnv;
    if (p.modelId) {
      const role = AR.resolveRequestedAgentId(requestedAgent, roles, clients, { exactModel: true, envId: modelEnv, lang });
      if (!role) fail(409, "agent_not_configured", "未找到指定的客户端或角色，请重新选择。");
      p = { ...p, role };
    }
    const plan = TD.resolveDispatchAgentAndEnv({
      params: p, domain, project: proj, modelDispatch, recoveryTicket: recTicket, originTopic, inputs, sender, dispatchSource, envs,
      localEnvId: d.envManager.localEnvId, localEnv: getEnv(d.envManager.localEnvId),
      activeRoles: roles, activeExternalClients: clients, activeLanguage: lang,
      getEnvDescriptor: getEnv, isLocalEnv: isLocal, executionTrustMode: hubTrust,
      inheritedBrowserEnvId: !nonEmpty(p.envId) && !domain.projectId ? activeBrowserEnv : undefined,
      pickDefaultWorkerEnvId: () => d.envManager.pickDefaultWorkerEnvId(),
      mainBrain: actor.mainBrain, onlineEnvIds,
    });
    if (proj && getEnv(proj.deviceId)?.online) proj = await d.projects.ensureAuthorized(proj.id, ctx);

    const { fixedTargetId, fixedTarget, proposedEnv, executionDomain, androidDeviceIds } = domain;
    const { routingEnv, routing, roleId, rolePreset, externalBinding: extBind, targetEnvId, envBinding, waitForSource, agentEnv } = plan;
    if (!extBind) {
      fail(409, "no_external_worker_available", "内置 Coding Worker 已在 Kulo 0.2.0 移除，请连接并选择可用的外部智能体（或启用隔离主脑）。");
    }
    const isAndroid = executionDomain === "android";
    const isHubRemote = P.isHubRemoteAgentBinding(extBind);
    const targetIsLocal = isLocal(targetEnvId) || targetEnvId === "local";
    if (proj && !isHubRemote && proposedEnv && proposedEnv !== proj.deviceId) fail(400, "project_binding_conflict", "执行设备必须与项目所属设备一致。");
    const pathApi = proj?.platform === "win32" || TD.isWinPath(proj?.workspaceDir ?? "") ? path.win32 : path.posix;
    if (proj && nonEmpty(p.workspaceDir)) {
      const projRoot = pathApi.resolve(proj.workspaceDir);
      const reqWs = pathApi.resolve(p.workspaceDir!.trim());
      const reqWsCanon = targetIsLocal ? pathApi.resolve(canonicalExecutionPath(reqWs)) : reqWs;
      const inProj = modelDispatch
        ? (TD.isInsideDir(pathApi, projRoot, reqWs) || TD.isInsideDir(pathApi, projRoot, reqWsCanon))
        : (reqWs === projRoot || reqWsCanon === projRoot);
      if (!inProj) fail(400, "project_binding_conflict", "工作目录必须与项目授权目录一致。");
    }
    const targetDesc = getEnv(targetEnvId);
    if (p.modelId) {
      if (roleId !== p.role || extBind.envId !== targetEnvId) fail(409, "agent_binding_conflict", "指定型号与当前角色或执行设备冲突。");
      requireWorkerModelDevice(targetDesc, targetEnvId);
    }
    const targetTrust = P.resolveEffectiveExecutionMode({ hubTrustMode: hubTrust, descriptor: targetDesc, isLocal: targetIsLocal });
    if (p.workspaceMode === "direct" && targetTrust !== "trusted") {
      fail(400, "invalid_workspace_mode", "目标设备当前处于隔离沙箱或未支持本机信任协议，不能使用 direct 模式。");
    }
    if (isAndroid && !androidDeviceIds.length) {
      const phoneCand = [proposedEnv, fixedTargetId, domain.namedEnv, recTicket?.androidDeviceIds?.[0], domain.namedAgent ? undefined : plan.sourceEnv]
        .find((id) => id && P.hasAndroidNativeCapability(getEnv(id)));
      if (phoneCand) androidDeviceIds.push(phoneCand);
    }
    if (isAndroid && targetDesc?.executionKind === "native-device") {
      fail(400, "execution_domain_mismatch", "外部执行智能体必须运行在支持 ACP 的电脑设备上。");
    }
    if (!isAndroid && targetDesc?.executionKind === "native-device") {
      fail(400, "execution_domain_mismatch", "任务执行类型与目标设备不符。");
    }
    if (isAndroid && !androidDeviceIds.length) {
      fail(409, "android_device_unavailable", "请指定至少一台在线的 Android 设备执行手机任务。");
    }
    if (plan.sourceEnv && isAndroid && P.hasAndroidNativeCapability(getEnv(plan.sourceEnv)) && !proposedEnv && androidDeviceIds.some((id) => id !== plan.sourceEnv)) {
      fail(409, "target_device_conflict", "当前手机任务默认使用发信手机。要操作其他手机，请明确指定目标设备。");
    }
    for (const id of androidDeviceIds) {
      const phone = getEnv(id);
      if (!P.hasAndroidNativeCapability(phone) || !phone?.capabilities.includes("android-native-v1")) fail(409, "android_device_unavailable", `手机 ${id} 尚未接入原生控制协议。`);
    }
    if (fixedTargetId && !isHubRemote) {
      if (fixedTarget?.executionKind === "native-device") {
        if (!androidDeviceIds.length || androidDeviceIds.some((id) => id !== fixedTargetId)) {
          fail(403, "target_device_conflict", "任务必须使用当前会话明确选择的手机。");
        }
      } else if (targetEnvId !== fixedTargetId) {
        fail(403, "target_device_conflict", "任务必须使用当前会话明确选择的电脑。");
      }
    }
    if (!targetDesc && !proj && !isHubRemote) throw new Error(`Execution environment '${targetEnvId}' is not registered. Available: ${envs.map((e) => e.id).join(", ")}`);

    const sep = proj ? pathApi.sep : targetDesc?.platform === "win32" ? "\\" : "/";
    const cleanRoot = isAndroid || isHubRemote ? "" : (targetDesc?.rootDir ?? pathApi.dirname(proj!.workspaceDir)).replace(/[\\/]+$/, "");
    const scratchRoot = proj?.scratchRoot ?? `${cleanRoot}${sep}scratch`;
    const parent = p.parentTicketId ? st0?.tickets[p.parentTicketId] : undefined;
    if (p.parentTicketId && (!parent?.externalExecution || parent.status !== "running" || parent.delegation?.mode === "standard" || !parent.externalExecution.allowSubagents || parent.projectId !== proj?.id)) {
      fail(403, "external_parent_invalid", "子任务的父级执行资格或项目范围已失效。");
    }
    const reqRO = Boolean(isHubRemote || reviewTarget || rolePreset?.readOnly || routing.readOnly || (parent && P.isEffectiveExternalReadOnly(parent)) || p.workspaceMode === "read_only");
    const isReadOnly = reqRO;
    const defWrite: P.ExternalWorkspaceMode = targetTrust === "trusted" ? "direct" : "staged";
    if (!reqRO && p.workspaceMode === "staged" && (!proj || extBind.kind === "grok-bot")) {
      fail(409, "staging_unavailable", "暂存需要支持隔离副本的项目，未改为直接写入。");
    }
    const extWs: P.ExternalWorkspaceMode | undefined = isHubRemote || !proj ? undefined : reqRO ? "read_only" : p.workspaceMode ?? defWrite;
    const effExecMode = P.resolveEffectiveExecutionMode({ hubTrustMode: hubTrust, descriptor: targetDesc, isLocal: targetIsLocal });
    const clientId = workerClientId(rolePreset)!;
    const extClientModels = clients?.[clientId]?.models ?? [];
    const modelRequirement = p.modelId ? resolveWorkerModel(rolePreset, clients, p.modelId) : undefined;
    const resolvedExtModelId = modelRequirement?.modelId ?? nonEmpty(rolePreset?.modelId)
      ?? (extBind.kind === "codex"
        ? (extClientModels.find((m) => m.isDefault)?.id ?? extClientModels[0]?.id)
        : undefined);
    let nativeThinking: string | undefined;
    if (rolePreset) {
      const models = extClientModels;
      const expId = modelRequirement?.modelId ?? nonEmpty(rolePreset.modelId);
      const tModel = expId ? models.find((m) => m.id === expId) : models.find((m) => m.isDefault);
      const pol = P.resolveExternalModelEffortPolicy(tModel, extBind.kind, models);
      if (rolePreset.thinkingLevel && rolePreset.thinkingLevel !== "auto") {
        if (pol.capability !== "unsupported" && (pol.capability !== "supported" || pol.efforts.includes(rolePreset.thinkingLevel))) {
          nativeThinking = rolePreset.thinkingLevel;
        }
      } else if (p.thinkingLevel) {
        const adv = P.resolveExternalModelEffortPolicy(tModel ?? (!expId ? models[0] : undefined), extBind.kind, models);
        if (adv.capability === "supported") {
          if (adv.efforts.includes(p.thinkingLevel)) nativeThinking = p.thinkingLevel;
          else if (p.thinkingLevel === "off" && adv.efforts.includes("none")) nativeThinking = "none";
        }
      }
    }
    let isRemoteDed = TD.isDedicatedRemoteRoot({ isLocal: isLocal(targetEnvId), rootDir: targetDesc?.rootDir });
    const inferWs = () => TD.inferDispatchWorkspace({
      envRootDir: cleanRoot, isReadOnly, texts: [p.goal, p.scope, p.acceptance],
      coordinatorReadPaths: [], isRemoteDedicatedRoot: isRemoteDed,
    });
    const inferred = !proj && !nonEmpty(p.workspaceDir) && !isAndroid ? inferWs() : undefined;
    const reqDir = nonEmpty(p.workspaceDir) || (inferred && inferred.kind !== "default" ? inferred.dir : undefined);
    if (!proj && modelDispatch && nonEmpty(p.workspaceDir) && !isAndroid) {
      TD.assertModelWorkspaceDirAllowed(p.workspaceDir!, cleanRoot, {
        isReadOnly, canonicalize: isLocal(targetEnvId) ? canonicalExecutionPath : undefined,
      });
    }
    if (!proj && reqDir) {
      const probe = { envId: targetEnvId, workspaceDir: isLocal(targetEnvId) ? canonicalExecutionPath(reqDir) : reqDir } as P.TicketRecord;
      const overlap = (await d.projects.list(ctx)).find((pr) => S.ticketsShareWriteScope(probe, { envId: pr.deviceId, workspaceDir: pr.workspaceDir } as P.TicketRecord));
      if (overlap && inferred?.kind === "env_root_readonly" && !nonEmpty(p.workspaceDir)) isRemoteDed = false;
      else if (overlap) fail(400, "project_required", `该目录属于项目 ${overlap.name}，请使用 project_id 派单。`, { projectId: overlap.id });
    }
    const bReq = p.inheritBrowserSession === true ? {
      requested: true,
      candidate: !originIsSettings ? d.computerTransfer?.inspectOrchestratorBrowserForTransfer(originTopicId, targetEnvId) : undefined,
      hasSameTurnBrowserCall: modelDispatch && p.originToolTaskId !== undefined ? await this.#hasSameTurnBrowserCall(originConvId, p.originToolTaskId, ctx) : false,
    } : undefined;

    const originConv = await d.harness.conversation(originConvId as ConversationId, ctx);
    if (!originConv || Number(originConv.id) !== originConvId) fail(404, "topic_deleted", "原会话已失效。");
    const discardedStaged: P.TicketRecord[] = [];
    type AdmitOut = {
      ticket: P.TicketRecord; pendingBrowserTransfer?: { topicId: string; envId: string; sessionId: string };
      browserSessionInherited?: boolean; browserSessionInheritReason?: string;
    };
    const outcome = await originConv.commit<AdmitOut>(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const curSet = await tx.doc(SettingsAssistantDoc);
      const projsDoc = await tx.doc(KuloProjectsDoc);
      for (const id of atts) ticketInputUpload({ state: st, projects: projsDoc, settings: curSet }, d.uploads, id);
      const liveCfg = d.liveSettings.get();
      S.ensureDefaultRootTopic(st, liveCfg.presentation.agentName);
      if (proj) assertProjectBinding(projsDoc, proj.id, proj.revision);
      const isSetOrigin = !S.isOrchestratorConversation(originConvId, st) && isActiveSettingsConversation(originConvId, curSet);
      const mappedTopicId = st.conversationToTopic?.[String(originConvId)];
      const liveTopic = mappedTopicId ? st.topics?.[mappedTopicId] : undefined;
      if (preferences && !await validPreferenceIds(tx, preferences, liveTopic?.projectId ?? undefined)) {
        fail(409, "invalid_plan_preferences", "无法使用指定的偏好。");
      }
      if (isSetOrigin !== originIsSettings || (isSetOrigin ? curSet.archivedConversationIds?.includes(originConvId)
        : !liveTopic || mappedTopicId !== originTopicId || liveTopic.conversationId !== originConvId
          || liveTopic.deletedAt !== undefined || liveTopic.archived || liveTopic.archivedFromRoot)) {
        fail(404, "topic_deleted", "原会话已失效。");
      }
      if ((liveTopic?.projectId ?? null) !== (originTopic?.projectId ?? null)) fail(409, "project_binding_changed", "会话所属项目已改变，请重新派单。");
      const settings = await tx.doc(KuloSettingsDoc);
      if (!p.ownerAssistant && !isDeepStrictEqual(actor, await resolveConversationAssistant(tx, originConvId))) throw assistantConflict();
      const liveEnvs = d.envManager.listEnvs();
      const liveOnlineIds = new Set(liveEnvs.filter((e) => e.online).map((e) => e.id));
      const dup = TD.checkDispatchAdmission({
        state: st, paused: settings.executor.paused, params: p, originConversationId: originConvId, dispatchSource,
        activeRoles: settings.roles, externalClients: settings.externalClients, language: settings.presentation.language,
        mainBrain: actor.mainBrain, onlineEnvIds: liveOnlineIds,
      });
      if (dup) {
        checkReplayModel(dup, settings);
        if (modelDispatch && (dup.finalRelay ? !await isWorkerRelayCommitted(tx, dup.id, dup.finalRelay.key)
          : !await isWorkerRelayOriginCurrent(tx, dup))) fail(409, "ticket_relay_expired", "本次回传已失效，请查看原任务状态。");
        await assertTicketOperationInTx(tx, dup, originConvId);
        const cloned = cloneDurable(dup);
        return compact({ ticket: cloned, browserSessionInherited: bReq?.requested ? Boolean(cloned.inheritedBrowserSession) : undefined });
      }
      const curRouting = AR.resolveAgentDispatch({
        roles: TD.stripExternalDispatchPolicy(settings.roles, Boolean(androidDeviceIds.length || isAndroid)),
        externalClients: settings.externalClients, language: settings.presentation.language, ...dispatchSource,
        requestedRole: plan.resolvedRequestedRole ?? p.role, taskKind: p.taskKind, workspaceMode: p.workspaceMode, projectId: proj?.id, envId: routingEnv, trustedManual: TD.isTrustedManualDispatch(p),
        mainBrain: actor.mainBrain, onlineEnvIds: liveOnlineIds,
      });
      const curRole = AR.resolveRoleOrDirectClient(roleId, settings.roles, settings.externalClients, settings.presentation.language);
      if (curRouting.role !== roleId || !isDeepStrictEqual(curRole, rolePreset)) {
        fail(409, "agent_configuration_changed", "派单期间智能体或默认承接范围已改变，请读取最新配置后重新指派。");
      }
      AR.assertAgentDispatchAvailable(curRole, { envs: liveEnvs, envId: agentEnv, allowOffline: waitForSource });
      if (modelRequirement) {
        requireWorkerModelDevice(getEnv(targetEnvId), targetEnvId);
        if (AR.resolveRequestedAgentId(requestedAgent, settings.roles, settings.externalClients, { exactModel: true, envId: modelEnv, lang }) !== roleId
          || !isDeepStrictEqual(modelRequirement, resolveWorkerModel(curRole!, settings.externalClients, modelRequirement.modelId))) {
          fail(409, "external_model_changed", "派单期间型号、设备或账号发生变化，请重新验证客户端。");
        }
      }
      assertRecoveryGuard(st, recGuard);
      if (recGuard) {
        const failed = st.tickets[recGuard.ticketId]!;
        if (
          !p.supersedes?.some((o) => o.ticketId === failed.id) || targetEnvId !== failed.envId
          || proj?.id !== failed.projectId || proj?.grantRevision !== failed.grantRevision || proj?.directoryId !== failed.directoryId
          || (P.isEffectiveExternalReadOnly(failed) && !isReadOnly)
          || (failed.externalExecution?.workspaceMode === "staged" && !isReadOnly && extWs !== "staged")
          || executionDomain !== (failed.executionDomain ?? "computer")
          || androidDeviceIds.some((id) => !TD.androidTargetsOf(failed).includes(id))
          || connIds.some((id) => !failed.connectionIds?.includes(id) || connRevs[id] !== failed.connectionRevisions?.[id])
        ) throw new Error("替代方案必须关联原任务并保持原设备、项目、连接和只读授权边界。");
        if (nonEmpty(p.workspaceDir) && pathApi.normalize(p.workspaceDir!) !== pathApi.normalize(failed.workspaceDir)) {
          throw new Error("自动恢复不能扩大原任务的工作目录。");
        }
      }

      const txTopicId = originTopicId;
      const ticketId = `T-${String(st.nextTicketNumber++).padStart(4, "0")}`;
      const workspaceDir = isAndroid || isHubRemote ? "" : proj?.workspaceDir || nonEmpty(p.workspaceDir) || (() => {
        const inf = inferWs();
        return inf.kind === "default" ? `${cleanRoot}${sep}table${sep}${ticketId}-${slug(p.title)}` : inf.dir;
      })();
      const scratchDir = isAndroid || isHubRemote ? undefined : `${scratchRoot}${sep}${ticketId}`;
      const now = Date.now();
      const supersededIds: string[] = [];
      for (const sup of p.supersedes ?? []) {
        const old = st.tickets[sup.ticketId];
        if (!old || (old.status !== "ready" && old.status !== "failed") || !sameRecoveryScope(old, { originTopicId: txTopicId, projectId: proj?.id })) {
          throw new Error("只能替代同一会话和项目中已完成或失败的任务。");
        }
        if (!supersededIds.includes(old.id)) supersededIds.push(old.id);
      }

      const isMainBrainExternal = Boolean(p.originTurn && extBind);
      const waitMs = clampWaitMs(
        p.inlineWaitMs,
        resolveDefaultWaitMs(d.inlineDispatchWaitMs, isMainBrainExternal),
        isMainBrainExternal ? MAIN_BRAIN_MAX_INLINE_WAIT_MS : 55_000,
      );
      const candWrite = compact({
        envId: targetEnvId, workspaceDir, directoryId: proj?.directoryId, readOnly: isReadOnly,
        executionDomain, androidDeviceIds: androidDeviceIds.length ? androidDeviceIds : undefined,
      }) as P.TicketRecord;
      if (!isReadOnly && !isAndroid && supersededIds.length) {
        for (const oldId of supersededIds) {
          const old = st.tickets[oldId];
          if (!old || !S.hasPendingWorkspaceApply(old) || !S.ticketsShareWriteScope(candWrite, old)) continue;
          if (modelDispatch || p.parentTicketId) fail(409, "staged_confirmation_required", "请先由用户确认应用或放弃原任务的暂存变更。");
          discardedStaged.push(cloneDurable(old));
          TD.discardStagedMetadataInTx(old, now);
          S.releaseProjectWrite(st, old.id, { force: true });
          old.updatedAt = now;
        }
      }

      const all = Object.values(st.tickets);
      const writeConflict = !isAndroid && !isReadOnly && all.some(
        (o) => (o.status === "running" || o.status === "pausing" || (!supersededIds.includes(o.id) && S.hasPendingWorkspaceApply(o))) && S.ticketsShareWriteScope(candWrite, o),
      );
      const transferConflict = writeConflict || (!isAndroid && !isReadOnly && all.some(
        (o) => (o.cleanupPending || (o.status === "queued" && !o.readOnly && (!o.waiting || o.waiting.reason === "project"))) && S.ticketsShareWriteScope(candWrite, o),
      ));
      const queuedAhead = all.filter(
        (o) => o.status === "queued" && !o.cleanupPending && (!o.waiting || o.waiting.reason === "project") && !st.slots.holders.includes(o.id) && TD.areTicketDevicesOnline(o, getEnv),
      ).length;
      const hasSlot = BT.hasImmediateWorkerSlotForNewTicket({
        paused: settings.executor.paused, maxConcurrentWorkers: settings.executor.maxConcurrentWorkers,
        activeHolders: st.slots.holders, queuedRunnableAheadCount: queuedAhead,
        writeConflictExists: transferConflict, targetDevicesOnline: TD.areTicketDevicesOnline(candWrite, getEnv),
      });
      const bDec = bReq?.requested ? BT.evaluateBrowserSessionTransferEligibility({
        requested: true, isOrchestratorCaller: S.isOrchestratorConversation(originConvId, st) && !isSetOrigin && !p.parentTicketId,
        executionDomain, isExternalAgent: Boolean(extBind), isScheduled: executeAt !== undefined,
        workerEffectiveMode: effExecMode, isReadOnly, targetEnvId,
        candidate: bReq.candidate, hasSameTurnBrowserCall: bReq.hasSameTurnBrowserCall, hasImmediateWorkerSlot: hasSlot,
      }) : undefined;
      const allowExternalInline = Boolean(normTurn);
      const eligibleInline = modelDispatch && (allowExternalInline || !extBind) && waitMs > 0 && executeAt === undefined && !recGuard && !p.parentTicketId
        && hasSlot && TD.areTicketDevicesOnline(candWrite, getEnv) && !writeConflict;
      const txReview = nonEmpty(p.reviewTicketId) ? TD.validateReviewTargetTicket(st, projsDoc, curSet, originConvId, p.reviewTicketId!) : undefined;
      if (txReview && (!reviewTarget || reviewSourceKey(txReview) !== reviewSourceKey(reviewTarget))) {
        fail(409, "review_source_changed", "待评审结果已变更，请重新派单。");
      }
      const boardId = attachDispatchedTicketToBoardInTx(
        st, projsDoc, curSet,
        {
          ticketId, ticketTitle: p.title.trim(), ticketGoal: p.goal.trim(), ticketProjectId: proj?.id,
          originConversationId: originConvId, originTopicId: txTopicId,
          requestedBoardId: p.boardId, requestedBoardTitle: p.boardTitle, reviewTicket: txReview, now,
        },
        this.#redact,
      );
      const recState = supersededIds.map((id) => st.tickets[id]?.recovery).find((v) => v?.state === "recovering");
      let collabDepth: number | undefined;
      let collabAncestors: string[] | undefined;
      let collabMode: "sync_wait" | "async_report" | undefined;
      if (p.parentTicketId) {
        const req = p.parentExternalRequest;
        if (!req) throw new Error("外部协作缺少已认证的父任务请求。");
        const curP0 = st.tickets[p.parentTicketId];
        const curP = assertExternalAgentScope({ envId: curP0?.envId ?? targetEnvId, taskId: p.parentTicketId, runId: req.runId, runEpoch: req.runEpoch }, st.tickets);
        const pRole = AR.resolveRoleOrDirectClient(curP.role, liveCfg.roles, liveCfg.externalClients, liveCfg.presentation.language);
        const cRole = AR.resolveRoleOrDirectClient(roleId, liveCfg.roles, liveCfg.externalClients, liveCfg.presentation.language);
        if (
          curP.delegation?.mode === "standard" || !curP.externalExecution!.allowSubagents || !pRole?.allowSubagents || pRole.enabled === false
          || !cRole || cRole.enabled === false || (curP.readOnly && !isReadOnly) || (P.isEffectiveExternalReadOnly(curP) && !reqRO)
          || curP.projectId !== proj?.id || curP.workspaceDir !== workspaceDir || connIds.some((id) => !curP.connectionIds?.includes(id))
        ) throw new Error("协作请求超出父任务当前的授权范围。");
        const children = curP.externalExecution!.children ?? {};
        const prevChild = children[req.requestId];
        if (prevChild) throw new Error(prevChild.fingerprint === req.fingerprint ? "该协作请求已有子任务，请读取原任务。" : "该协作编号已用于另一份任务。");
        if (Object.keys(children).length >= liveCfg.executor.maxSubagentsPerTicket) throw new Error("当前任务已达到子智能体上限。");
        curP.externalExecution!.children = { ...children, [req.requestId]: { taskId: ticketId, fingerprint: req.fingerprint } };
        collabDepth = (curP.collabDepth ?? 0) + 1;
        collabAncestors = [...(curP.collabAncestors ?? []), curP.id];
        collabMode = p.collabMode ?? "async_report";
      }

      const draft = compact({
        id: ticketId, commandId: p.commandId, boardId, reviewTicketId: txReview?.id, reviewSourceKey: txReview && reviewSourceKey(txReview),
        title: p.title.trim(), userSummary: nonEmpty(p.userSummary), goal: p.goal.trim(), scope: p.scope.trim(),
        acceptance: nonEmpty(p.acceptance), assignment: nonEmpty(p.assignment), contextSummary,
        inputAttachmentIds: atts.length ? [...atts] : undefined, role: roleId,
        agentAssignment: routing.source !== "legacy" ? compact({
          agentId: roleId, source: routing.source, taskKind: routing.taskKind,
          requestedName: routing.requestedName, sourceEntryId: dispatchSource.inheritedAssignment?.sourceEntryId ?? dispatchSource.entryId,
        }) : undefined,
        parentTicketId: p.parentTicketId || undefined,
        collabDepth, collabAncestors, collabMode,
        externalExecution: compact({
          clientId, configuredModelId: nonEmpty(rolePreset.modelId) ?? null, modelRequirement,
          binding: cloneDurable(extBind), workspaceMode: extWs, effectiveReadOnly: reqRO ? true : undefined,
          modelId: resolvedExtModelId, thinkingLevel: nativeThinking && nativeThinking !== "auto" ? nativeThinking : undefined,
          serviceTier: nonEmpty(rolePreset?.serviceTier), instructions: rolePreset?.prompt?.trim() ?? "", allowSubagents: Boolean(rolePreset?.allowSubagents),
        }),
        status: executeAt === undefined ? "queued" : "waiting", envId: targetEnvId, envBinding,
        deviceStateTouched: bDec?.eligible ? true : undefined,
        inheritedBrowserSession: bDec?.eligible ? { envId: bDec.candidate.envId, sessionId: bDec.candidate.sessionId } : undefined,
        senderSource: sender.source ? { deviceId: sender.source.deviceId, name: sender.source.name } : undefined,
        executionDomain, androidDeviceIds: androidDeviceIds.length ? androidDeviceIds : undefined,
        workspaceDir, scratchDir, readOnly: isReadOnly,
        connectionIds: connIds.length ? [...connIds] : undefined, connectionRevisions: connIds.length ? { ...connRevs } : undefined,
        projectId: proj?.id, projectRevision: proj?.revision, directoryId: proj?.directoryId, grantRevision: proj?.grantRevision,
        runEpoch: 1, createdAt: now, updatedAt: now, queuedAt: now, accumulatedRunningMs: 0,
        schedule: executeAt !== undefined ? compact({ executeAt, nextRunAt: executeAt, repeatEverySeconds: p.repeatEverySeconds,
          plan: preferences ? { revision: 1, preferenceIds: preferences } : undefined }) : undefined,
        waiting: executeAt !== undefined ? { reason: "time" as const, since: now, until: executeAt, detail: "等待定时执行" } : undefined,
        supersedes: supersededIds.length ? supersededIds : undefined,
        recovery: recState ? { ...recState } : undefined,
        deliveryClaim: eligibleInline ? "inline_waiting" : "escalated",
        originTopicId: txTopicId, originConversationId: originConvId,
        originProjectId: liveTopic?.projectId ?? null,
      }) as Omit<P.TicketRecord, "workerConversationId" | "activeTaskId">;

      const worker = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const taskId = await tx.createTask(
        d.workerOps.workerTicketTask,
        compact({ ticketId: draft.id, runEpoch: draft.runEpoch, promptOverride: null, attachmentIds: draft.inputAttachmentIds?.length ? draft.inputAttachmentIds : undefined }),
        { ownership: { kind: "conversation" }, background: true },
      );
      const created: P.TicketRecord = { ...draft, workerConversationId: Number(worker.id), activeTaskId: Number(taskId) };
      await captureDelegation(tx, created, fingerprint, p.ownerAssistant);
      st.tickets[created.id] = created;
      st.commandIndex[created.commandId] = created.id;
      st.conversationToTicket[String(worker.id)] = created.id;
      TD.setTicketExecModeInTx(st, created.id, created.runEpoch, effExecMode);
      if (bDec?.eligible) {
        const topic = st.topics?.[txTopicId];
        if (topic) topic.browserSessionEpoch = (topic.browserSessionEpoch ?? 1) + 1;
      }
      return compact({
        ticket: created,
        pendingBrowserTransfer: bDec?.eligible ? { topicId: txTopicId, envId: bDec.candidate.envId, sessionId: bDec.candidate.sessionId } : undefined,
        browserSessionInherited: bDec ? bDec.eligible : undefined,
        browserSessionInheritReason: bDec && !bDec.eligible ? bDec.reason : undefined,
      });
    }, ctx);

    const admitted = outcome.ticket;
    let { browserSessionInherited, browserSessionInheritReason } = outcome;
    if (outcome.pendingBrowserTransfer) {
      const tr = outcome.pendingBrowserTransfer;
      const ok = d.computerTransfer?.commitOrchestratorBrowserTransferToTicket({
        topicId: tr.topicId, expectedSessionId: tr.sessionId, envId: tr.envId,
        ticketId: admitted.id, workerConversationId: admitted.workerConversationId, runEpoch: admitted.runEpoch,
      });
      if (!ok) {
        await d.harness.commit(async (tx) => {
          const live = (await tx.doc(S.KuloStateDoc)).tickets[admitted.id];
          if (live && live.inheritedBrowserSession?.sessionId === tr.sessionId) delete live.inheritedBrowserSession;
        }, ctx).catch(() => {});
        browserSessionInherited = false;
        browserSessionInheritReason = "transfer_commit_race";
      }
    }
    if (discardedStaged.length && d.workerOps.discardTicketStagedWorkspace) {
      await Promise.allSettled(discardedStaged.map((old) => d.workerOps.discardTicketStagedWorkspace!(old)));
    }
    TD.bindDispatchedAttachments(d.uploads, admitted);
    d.runtimeGates.resumeIfNotRecovering();
    await d.runtimeGates.broadcastTickets(ctx);
    return compact({ card: S.toTicketCardView(admitted, roles, clients), browserSessionInherited, browserSessionInheritReason });
  }

  async #resolveToolTaskAssistantId(toolTaskId: number, ctx: Context, throwOnInvalid: boolean) {
    let cur = toolTaskId;
    for (let depth = 0; depth < 16; depth++) {
      const inp = (await this.#d.harness.commit((tx) => tx.task(cur as never), ctx))?.input as { kind?: string; assistant?: number; parent?: number } | undefined;
      if (inp?.kind === "model" && typeof inp.assistant === "number") return inp.assistant;
      if (inp?.kind !== "nested" || typeof inp.parent !== "number") {
        if (throwOnInvalid) fail(409, "agent_assignment_source_missing", "无法核对派单工具对应的用户消息。");
        return undefined;
      }
      cur = inp.parent;
    }
    if (throwOnInvalid) fail(409, "agent_assignment_source_missing", "派单上下文层级无效，请重新发起指派。");
    return undefined;
  }

  async #hasSameTurnBrowserCall(originConvId: number, toolTaskId: number, ctx: Context) {
    const conv = await this.#d.harness.conversation(originConvId as ConversationId, ctx);
    const aid = conv ? await this.#resolveToolTaskAssistantId(toolTaskId, ctx, false) : undefined;
    if (!conv || aid === undefined) return false;
    const items = (await conv.entries({ minEntryId: aid as EntryId, maxEntryId: aid as EntryId }, 1, undefined, ctx)).items;
    return BT.assistantEntryHasBrowserCall(items.find((i) => Number(i.id) === aid));
  }

  async #coordinatorEvidencePaths(originConvId: number, inputs: readonly EntryRecord[], targetEnvId: string, boundEnvId: string | undefined, ctx: Context) {
    let coordEnvId = boundEnvId;
    if (!coordEnvId) { try { coordEnvId = this.#d.envManager.pickDefaultEnvId(); } catch { return []; } }
    if (coordEnvId !== targetEnvId || !inputs.length) return [];
    const conv = await this.#d.harness.conversation(originConvId as ConversationId, ctx);
    if (!conv) return [];
    const page = await conv.entries({ minEntryId: Math.min(...inputs.map((e) => Number(e.id))) as EntryId }, 200, undefined, ctx);
    return TD.collectCoordinatorEvidencePaths(page.items, { redact: this.#redact });
  }

  async #recentPriorUserTurns(
    convId: number | undefined, ctx: Context, toolTaskId: number | undefined,
    originTurn: { conversationId: number; inputEntryIds: number[] } | undefined, excludeIds: ReadonlySet<EntryId>,
  ) {
    if (!originTurn) return this.#d.turnContext.recentPriorUserTurns(convId, ctx, toolTaskId, excludeIds);
    const conv = await this.#d.harness.conversation(originTurn.conversationId as ConversationId, ctx);
    return conv ? TD.collectPriorUserTurns((await conv.context(ctx, { at: originTurn.inputEntryIds.at(-1)! as EntryId })).entries, excludeIds) : [];
  }

  async dispatchTicketForModel(params: TD.DispatchTicketInput, ctx: Context = BG): Promise<DispatchTicketModelOutcome> {
    const d = this.#d;
    const view = (t: Readonly<P.TicketRecord>) => S.toTicketCardView(t, d.liveSettings.get().roles);
    const dispatched = await this.#dispatchInternal(params, ctx);
    const card = dispatched.card;
    const browserMeta = compact({
      browserSessionInherited: dispatched.browserSessionInherited,
      browserSessionInheritReason: dispatched.browserSessionInheritReason,
    });
    const initSt = await d.harness.snapshot(S.KuloStateDoc, ctx);
    const initT = initSt?.tickets[card.id];
    const isMainBrainExternal = Boolean(initT?.externalExecution && params.originTurn);
    const waitMs = initT?.externalExecution && !params.originTurn
      ? 0
      : clampWaitMs(
          params.inlineWaitMs,
          resolveDefaultWaitMs(d.inlineDispatchWaitMs, isMainBrainExternal),
          isMainBrainExternal ? MAIN_BRAIN_MAX_INLINE_WAIT_MS : 55_000,
        );
    const claimed = initT?.deliveryClaim === "claimed_inline" && initT.inlineResult;
    const shouldWait = initT?.deliveryClaim === "inline_waiting" && waitMs > 0;
    if (!claimed && !shouldWait && !card.latestReport) {
      return compact({ ticket: card, blockedByPendingMerge: TD.findPendingMergeBlocker(initSt, initT), ...browserMeta });
    }
    if (shouldWait) await d.inlineWaiters.wait({
      ticketId: card.id, timeoutMs: waitMs, abortSignal: ctx.abortSignal, isClosed: () => d.runtimeGates.isClosed(),
      shouldWakeImmediately: async () => {
        const cur = (await d.harness.snapshot(S.KuloStateDoc, BG))?.tickets[card.id];
        return !cur || cur.deliveryClaim !== "inline_waiting" || cur.status === "stopped" || cur.status === "closed" || cur.status === "failed";
      },
    });
    const out = await d.harness.commit(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const cur = st.tickets[card.id];
      const origin = params.originTurn?.conversationId ?? params.originConversationId ?? Number(d.getRootConversation().id);
      if (!cur || cur.runEpoch !== initT?.runEpoch || cur.originConversationId !== origin) {
        fail(409, "ticket_relay_expired", "本次回传已失效，请查看原任务状态。");
      }
      const receipt = cur.finalRelay?.runEpoch === cur.runEpoch ? cur.finalRelay : undefined;
      const valid = receipt && receipt.state !== "pending"
        ? await isWorkerRelayCommitted(tx, cur.id, receipt.key) : await isWorkerRelayOriginCurrent(tx, cur);
      if (!valid) fail(409, "ticket_relay_expired", "本次回传已失效，请查看原任务状态。");
      if (cur.deliveryClaim === "claimed_inline" && cur.inlineResult) {
        if (cur.finalRelay && receipt?.state !== "inline") fail(409, "ticket_relay_expired", "本次回传已失效，请查看原任务状态。");
        return { ticket: view(cur), inlineDelivery: cloneDurable(cur.inlineResult), escalatedNow: false };
      }
      let escalatedNow = false;
      if (cur.deliveryClaim === "inline_waiting") {
        cur.deliveryClaim = "escalated";
        cur.updatedAt = Date.now();
        escalatedNow = true;
      }
      const blocker = TD.findPendingMergeBlocker(st, cur);
      const ticket = view(cur);
      if (receipt) {
        delete ticket.latestReport;
        if (ticket.waiting) delete ticket.waiting.detail;
      }
      return { ticket, escalatedNow, blockedByPendingMerge: blocker ? cloneDurable(blocker) : undefined };
    }, withoutAbortSignal(ctx));
    if (out.escalatedNow && !d.runtimeGates.isClosed()) await d.runtimeGates.broadcastTickets(withoutAbortSignal(ctx));
    return compact({
      ticket: out.ticket, inlineDelivery: out.inlineDelivery,
      blockedByPendingMerge: out.inlineDelivery ? undefined : out.blockedByPendingMerge, ...browserMeta,
    });
  }

  #extractEntryTextAndIntent(entry: EntryRecord) {
    const data = entry.data as Record<string, unknown> | undefined;
    const msg = entry.model?.find((item) => item.role === "user");
    const text = typeof data?.text === "string" ? data.text : msg?.role === "user" ? parseUserEntryContent(msg.content).text : "";
    const intent = data && Object.hasOwn(data, "agentDispatchIntent") ? AR.capturedAgentIntent(data.agentDispatchIntent) : this.#intentOf(text);
    return { text, intent };
  }

  async #readEntryAgentIntent(conv: Awaited<ReturnType<Harness["conversation"]>>, entryId: number, ctx: Context) {
    if (!conv || !Number.isSafeInteger(entryId) || entryId < 1) return undefined;
    const entry = (await conv.entries({ minEntryId: entryId as EntryId, maxEntryId: entryId as EntryId }, 1, undefined, ctx)).items.find((i) => Number(i.id) === entryId);
    if (!entry || S.isLegacyInternalUserEntry(entry)) return undefined;
    if (S.CoordinatorEventEntry.is(entry)) return this.#intentOf(entry.data.eventKind === "user_task_instruction" ? (entry.data.manualText ?? "") : "");
    return this.#extractEntryTextAndIntent(entry).intent;
  }

  async agentDispatchSource(
    conversationId: number | undefined, toolTaskId: number | undefined, ctx: Context, selectedInput?: EntryId, originTurn?: TD.ModelOriginTurn,
  ): Promise<TD.DispatchSourceContext> {
    const normTurn = TD.normalizeModelOriginTurn(originTurn, conversationId, toolTaskId);
    const effConvId = conversationId ?? normTurn?.conversationId;
    if (effConvId === undefined) return {};
    const d = this.#d;
    const conv = await d.harness.conversation(effConvId as ConversationId, ctx);
    if (!conv) fail(409, "agent_assignment_source_missing", "无法核对这次任务的原始用户消息，请重新发起指派。");
    let assistant: number | undefined = selectedInput;
    if (normTurn !== undefined && assistant === undefined) assistant = Number((await resolveOriginTurnControlInputs(d.harness, normTurn, ctx, effConvId))[0]!.id);
    else if (toolTaskId !== undefined && assistant === undefined) assistant = await this.#resolveToolTaskAssistantId(toolTaskId, ctx, true);

    let cursor: Parameters<typeof conv.entries>[2];
    let continuing = false;
    let input: EntryRecord | undefined;
    const inheritOf = async (tid: string) => {
      const a = resolveRootTicket(await d.harness.snapshot(S.KuloStateDoc, ctx), tid)?.agentAssignment;
      return a && (a.source === "explicit" || a.source === "manual") ? cloneDurable(a) : undefined;
    };
    for (let pageIdx = 0; pageIdx < 20; pageIdx++) {
      const page = await conv.entries(assistant === undefined ? {} : { maxEntryId: assistant as EntryId }, 200, cursor, ctx);
      for (const entry of [...page.items].sort((a, b) => Number(b.id) - Number(a.id))) {
        if (!S.isRecoveryInputBoundary(entry)) continue;
        const eid = Number(entry.id);
        if (S.MediaRelayEntry.is(entry) || S.isLegacyInternalUserEntry(entry)) return { entryId: eid, input, continuing };
        const relayRequestId = nonEmpty(asRecord(entry.data)?.requestId);
        if (S.CoordinatorEventEntry.is(entry)) {
          if (entry.data.eventKind === "user_task_instruction") {
            const intent = this.#intentOf(entry.data.manualText?.trim() ?? "");
            if (intent) return { entryId: eid, intent, input: input ?? entry, continuing };
          }
          const inheritedAssignment = entry.data.ticketId ? await inheritOf(entry.data.ticketId) : undefined;
          const relayReady = entry.data?.sourceEntryKind === S.WorkerRelayEntry.kind && entry.data.state === "ready";
          return compact({ entryId: eid, input, continuing, relaySettledReady: relayReady ? true : undefined, relayTicketId: relayReady ? entry.data.ticketId : undefined, relayRequestId, inheritedAssignment });
        }
        if (S.WorkerRelayEntry.is(entry) || S.WorkerRecoveryEntry.is(entry) || S.WorkerWatchdogEntry.is(entry)) {
          const inheritedAssignment = await inheritOf(entry.data.ticketId);
          const relayReady = S.WorkerRelayEntry.is(entry) && entry.data.state === "ready";
          if (relayReady && inheritedAssignment?.source === "explicit" && inheritedAssignment.sourceEntryId !== undefined) {
            const originIntent = await this.#readEntryAgentIntent(conv, inheritedAssignment.sourceEntryId, ctx);
            if (originIntent && originIntent.targets.length > 1) return { entryId: eid, intent: originIntent, input, continuing, relaySettledReady: true, relayTicketId: entry.data.ticketId, relayRequestId };
          }
          return compact({ entryId: eid, input, continuing, relaySettledReady: relayReady ? true : undefined, relayTicketId: relayReady ? entry.data.ticketId : undefined, relayRequestId, inheritedAssignment });
        }
        input ??= entry;
        const { text, intent } = this.#extractEntryTextAndIntent(entry);
        if (!intent && !continuing && /^(?:请|帮我)?\s*(?:继续(?:执行|处理|推进|完成|原任务|这个任务)?|接着(?:做|执行|处理)?|重试(?:一下|这个任务)?|再试(?:一次|一下)?|continue|retry)[\s,，。.!！]*$/i.test(text.trim())) {
          continuing = true;
          continue;
        }
        if (!intent && continuing) {
          const st = await d.harness.snapshot(S.KuloStateDoc, ctx);
          const byAgent = new Map(
            Object.values(st?.tickets ?? {})
              .filter((t) => t.originConversationId === effConvId && t.agentAssignment?.sourceEntryId === eid && t.agentAssignment)
              .map((t) => [t.agentAssignment!.agentId, t.agentAssignment!]),
          );
          if (byAgent.size > 1) fail(409, "agent_selection_required", "此前任务由多个 Agent 分工，请明确要继续哪一个任务或 Agent。");
          const inh = byAgent.values().next().value as P.AgentAssignment | undefined;
          if (inh) return { entryId: eid, inheritedAssignment: cloneDurable(inh), input, continuing };
        }
        return { entryId: eid, intent, input, continuing };
      }
      if (!page.next) {
        if (toolTaskId !== undefined || normTurn !== undefined) fail(409, "agent_assignment_source_missing", "原始派发消息已不可用，请重新说明任务和指定 Agent。");
        return {};
      }
      cursor = page.next;
    }
    fail(409, "agent_assignment_source_missing", "原始指派消息过远，无法安全核对，请重新说明要使用的 Agent。");
  }
}
