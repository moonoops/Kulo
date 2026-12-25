import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "../ambient-model-service.js";
import { admitEventReceipts, admitRules, claimProactiveNotificationSend, commitProactiveWakeFailureOrCompensation, confirmProactiveCompensationNotified, releaseProactiveNotificationSendLease, settleEventReceipts, type ProactiveNotificationIdentity } from "../assistant-delivery.js";
import type { AssistantLedger } from "../assistant-ledger.js";
import { collectIncomingMessageIds } from "../assistant-matter.js";
import type { AssistantProactiveWakeService, ExecuteProactiveWakeInput, ExecuteProactiveWakeOutcome } from "../assistant-proactive.js";
import { AssistantDoc, ensureAssistantState, hasOpenSituationPromise, isAssistantAppActive, isHealthAppId, mergeOutgoingResolutionIntoSituationInDoc, plainJson, recordSituationWokenInDoc, recordWatchRulesTriggeredInDoc, upsertAssistantCardInDoc, type AssistantDurableState, type AssistantSituationRecord } from "../assistant-state.js";
import { filterAuthorizedRecordedRuleIds, pruneSurvivingRecordedRules } from "../assistant-send-lease.js";
import { BackstageBudgetDoc, ensureBackstageBudgetState, evaluateWakeViaBackstageReview, grantBackstageSubscriptionInTx, isBackstageInferenceAuthorized, observeAssistantConnectorEpochs, revokeBackstageSubscriptionInTx, runBackstageReview, settleBackstageReviewTaskInTx, verifyBackstageSubscriptionGrant, type BackstageEvidenceItem, type BackstageReviewHost, type BackstageSubscriptionGrant } from "../backstage-review.js";
import type { CheckBackRuntime } from "../check-back-runtime.js";
import { DeliveryReceiptDoc } from "../delivery-receipts.js";
import { advanceHubGoalWaveStep, applyConfirmedRelationshipEvolution, BACKUP_RESTORE_PAUSE_REASON, createGoalWavePlanInTx, GoalConvergenceDoc, isLiveGoalAuthValidInTx, proposeRelationshipEvolutionInTx, reconcileGoalConvergenceOnStartup, reconfirmRestoredGoalInTx, syncContinuityHighwaterAfterCommit, verifyExternalEffectInHub, verifyForegroundUserEntryInTx, type CreateGoalWavePlanInput, type ExternalEffectVerificationOutcome, type FreezableGoalRecord, type FreezableWorkContinuityState, type ReconcileGoalConvergenceResult, type RelationshipFactInput, type StepRunnerOutput } from "../goal-convergence.js";
import { PROACTIVE_PREFERENCES_FILE, readIdentityContext, type KuloIdentityFiles } from "../identity-files.js";
import { publicationMemoryScopeInTx } from "../native-memory-scope.js";
import type { PlanAuthority } from "../ongoing-plan.js";
import { findMatchingForgottenTerm, relationshipForModel } from "../personality.js";
import { forgottenForScope, PersonalityDoc } from "../personality-doc.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, classifyProactiveTrack, computeProactiveAuthEpoch, enqueuePrivateAttachNextInTx, ProactiveDeliveryDoc, publicationRef, resolveDeliveryObligationId, settleProactiveDeliveryInTx } from "../proactive-delivery.js";
import { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow } from "../quiet-window.js";
import { resolveScheduleCallerFromState, scheduleAuthorityDenied } from "../schedule-authority.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "../settings.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "../settings-doc.js";
import { agentSelection, safeBackground } from "../specialist-models.js";
import { isActiveRootConversation, KuloStateDoc } from "../state.js";
import { aggregateSignalCoverage, assessSourceCoverage, confirmUnrequestedPublicationQuotaInTx, evaluateUnrequestedDeliveryGateInTx, explainProactiveWhyInTx, filterRightRailCandidates, getObservedConnectorEpoch, runL1SubconsciousTendingPass, setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc, type ExplainProactiveWhyQuery, type L1SubconsciousTendingResult, type ProactiveWhyExplanation, type SubconsciousRuntimeMode, type WorkPackEvidenceItem } from "../subconscious-tending.js";
import { ContentPublicationEntry, type ContentPublicationData } from "../ui-cards.js";
import type { KuloUploadStore } from "../uploads.js";
import { assertGoalAuthorityCurrent, deferProactiveDeliveryForQuietWindowInTx, ensureWorkContinuityState, isCommitmentOwed, registerCheckBackScheduleListener, resolveGoalInContinuityDoc, WorkContinuityDoc } from "../work-continuity.js";
import { executeWorkHandoffInTx, isMaintenanceRecordDigested, resolveProactivePreferencesTextInTx, WorkHandoffDoc, type KuloBackstageWakeEvent, type ReconcilePendingOwnerWakesResult } from "../work-handoff.js";
import { memberGrantKey } from "../workspace-binding.js";
import { KuloHttpError } from "./errors.js";
import { compact } from "./validation.js";

const QUIET_IDLE_DELAY_MS = 45_000;
const BS_REJECT_RE = /^(?:拒绝|不同意|不确认|取消|不要|别改|算了|暂不|no\b|reject\b|cancel\b|decline\b)/iu;
const BS_NEGATED_RE = /(?:不(?:要|用|必|同意|确认|开启|启用|打开|允许|授权)|别(?:开|开启|启用)|暂不|先不|先别|算了|取消|拒绝|撤回|\b(?:do\s+not|don't|never|no|not|cancel|reject|decline)\b)/iu;
const BS_QUESTION_RE = /[?？]|(?:吗|呢|星期几|几点|什么意思|怎么弄|为什么|怎么样|如何)\s*$/u;
const BS_DOMAIN_RE = /(?:幕后|后台|潜意识|主动整理|静默整理|幕后审议|后台审议|订阅推理|后台模型|幕后模型|\b(?:backstage|subconscious|background\s+(?:model|review)|ambient\s+model)\b)/iu;
const BS_ENABLE_RE = /(?:开启|启用|打开|激活|同意|授权|允许|配置|设置|切换|\b(?:enable|activate|turn\s+on|grant|allow|configure|set|active)\b)/iu;
const BS_DISABLE_RE = /(?:关闭|停用|拒绝|撤销|取消|静默|影子|\b(?:disable|turn\s+off|decline|revoke|shadow|off)\b)/iu;

export function hasExplicitBackstageConfigIntent(
  text: string, opts: { subconsciousMode?: SubconsciousRuntimeMode; subscriptionConsent?: "granted" | "declined" },
): boolean {
  const clean = text.trim();
  if (!clean || BS_QUESTION_RE.test(clean) || !BS_DOMAIN_RE.test(clean)) return false;
  const wantsEnable = opts.subscriptionConsent === "granted" || (opts.subscriptionConsent !== "declined" && opts.subconsciousMode === "active");
  return wantsEnable ? (!BS_REJECT_RE.test(clean) && !BS_NEGATED_RE.test(clean) && BS_ENABLE_RE.test(clean)) : (BS_DISABLE_RE.test(clean) || BS_ENABLE_RE.test(clean));
}

type BudgetWithDirectGrant = { subscriptionGrant?: BackstageSubscriptionGrant; directApiGrant?: BackstageSubscriptionGrant };

function inspectDirectBackstageGrant(
  choice: NonNullable<ReturnType<typeof agentSelection>>, settings: Readonly<KuloDurableSettings> | undefined,
  asst: Readonly<AssistantDurableState> | undefined, budget: Readonly<BudgetWithDirectGrant> | undefined, defaultProviderId?: string,
): { authorized: boolean; reason?: string; providerId: string; modelId: string; directKey?: string } {
  const providerId = choice.defaultProvider?.trim() || defaultProviderId || "kulo-gateway", modelId = choice.defaultModel?.trim() || "";
  if (!modelId) return { authorized: false, reason: "main_model_unconfigured", providerId, modelId };
  const sub = budget?.subscriptionGrant, dGrant = budget?.directApiGrant ?? sub;
  const subDeclinedDirect = sub?.consent === "declined" && !sub.clientId && !sub.providerId?.startsWith("acp:");
  if (asst?.backgroundModel.consent === "declined" || budget?.directApiGrant?.consent === "declined" || subDeclinedDirect) {
    return { authorized: false, reason: "backstage_model_declined", providerId, modelId };
  }
  const safeBg = settings ? safeBackground(settings, asst?.backgroundModel) : { mode: "off" as const, revision: 1 };
  const directKey = memberGrantKey({ defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off" }, settings?.externalClients, settings?.model);
  if (safeBg.mode !== "off") return { authorized: true, providerId, modelId, directKey };
  if (dGrant?.consent === "granted") {
    if (dGrant.clientId || dGrant.providerId?.startsWith("acp:") || (dGrant.providerId && dGrant.providerId !== providerId)
        || (dGrant.modelId && dGrant.modelId !== modelId) || (dGrant.bindingKey && directKey && dGrant.bindingKey !== directKey)) {
      return { authorized: false, reason: "backstage_subscription_binding_drifted", providerId, modelId, directKey };
    }
    return { authorized: true, providerId, modelId, directKey };
  }
  return { authorized: false, reason: "backstage_model_ungranted", providerId, modelId, directKey };
}

export async function checkBackstageReadyAndAuthorized(opts: {
  harness: Harness; ambientModel: AmbientModelService; defaultProviderId?: string; ctx?: Context;
}): Promise<{ ready: boolean; reason?: string; mode: SubconsciousRuntimeMode }> {
  const ctx = opts.ctx ?? BG;
  const [budget, tending, st, settings, asst, ambientStatus] = await Promise.all([
    opts.harness.snapshot(BackstageBudgetDoc, ctx), opts.harness.snapshot(SubconsciousTendingDoc, ctx),
    opts.harness.snapshot(KuloStateDoc, ctx), opts.harness.snapshot(KuloSettingsDoc, ctx), opts.harness.snapshot(AssistantDoc, ctx),
    typeof opts.ambientModel.status === "function" ? opts.ambientModel.status().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const mode: SubconsciousRuntimeMode = tending?.mode === "active" ? "active" : "shadow";
  const choice = st && settings ? agentSelection(st, settings, "kulo") : undefined;
  if (!choice) return { ready: false, reason: "main_model_unconfigured", mode };
  if (choice.mainBrain) {
    const mb = choice.mainBrain;
    const persistedSub = budget?.subscriptionGrant ?? (asst?.backgroundModel.mode === "kulo-provider" && asst.backgroundModel.providerId === mb.provider ? asst.backgroundModel : undefined);
    try {
      verifyBackstageSubscriptionGrant({ mainBrain: mb, externalClients: settings?.externalClients, grant: persistedSub, ambient: opts.ambientModel });
      return { ready: true, mode };
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      return { ready: false, reason: typeof code === "string" ? code : "backstage_subscription_consent_required", mode };
    }
  }
  const direct = inspectDirectBackstageGrant(choice, settings, asst, budget as BudgetWithDirectGrant | undefined, opts.defaultProviderId);
  if (!direct.authorized) return { ready: false, reason: direct.reason, mode };
  const extDirect = (budget as BudgetWithDirectGrant | undefined)?.directApiGrant;
  const hasDirectGrant = Boolean(extDirect?.consent === "granted" && extDirect.providerId === direct.providerId && extDirect.modelId === direct.modelId);
  if (!hasDirectGrant && asst?.backgroundModel && asst.backgroundModel.mode !== "off" && ambientStatus && (ambientStatus.mode === "off" || !ambientStatus.running || Boolean(ambientStatus.error))) {
    return { ready: false, reason: "assistant_model_unavailable", mode };
  }
  try {
    await opts.ambientModel.requireDirect(direct.providerId, direct.modelId);
    return { ready: true, mode };
  } catch {
    return { ready: false, reason: "assistant_model_unavailable", mode };
  }
}

export async function configureBackstageInTx(
  tx: Tx,
  input: { conversationId: number; userEntryId: number; automaticTurn?: boolean; subconsciousMode?: SubconsciousRuntimeMode; subscriptionConsent?: "granted" | "declined"; roleId?: "kulo" | "orchestrator"; defaultProviderId?: string; now?: number },
): Promise<{ mode: SubconsciousRuntimeMode; subscriptionGrant?: BackstageSubscriptionGrant }> {
  if (input.automaticTurn) throw scheduleAuthorityDenied("自动回合严禁修改幕后审议授权或潜意识模式。");
  const [st, sa, settings, asst, budget] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc), tx.doc(KuloSettingsDoc), tx.doc(AssistantDoc), tx.doc(BackstageBudgetDoc),
  ]);
  ensureBackstageBudgetState(budget);
  const caller = resolveScheduleCallerFromState(st, { conversationId: input.conversationId, isAutomaticTurn: false });
  if (caller.isWorker || caller.isAutomaticTurn || isActiveSettingsConversation(input.conversationId, sa) || !isActiveRootConversation(input.conversationId, st)) {
    throw scheduleAuthorityDenied("仅允许在 Kulo 主会话的真实前台用户回合配置幕后审议与潜意识模式。");
  }
  const verified = await verifyForegroundUserEntryInTx(tx, input.conversationId, input.userEntryId, "配置幕后审议与潜意识运行模式");
  if (!input.subconsciousMode && !input.subscriptionConsent) throw new KuloHttpError(400, "invalid_backstage_config", "configure_backstage 必须指定 subconscious_mode 或 subscription_consent。");
  if (!hasExplicitBackstageConfigIntent(verified.text, input)) throw scheduleAuthorityDenied("当前用户消息未包含明确的幕后审议、后台模型或潜意识运行配置意图，拒绝更改配置。");
  const roleId = input.roleId ?? "kulo", choice = agentSelection(st, settings, roleId), now = input.now ?? Date.now();
  const extBudget = budget as typeof budget & BudgetWithDirectGrant;
  let subscriptionGrant = budget.subscriptionGrant;
  if (input.subscriptionConsent === "declined") {
    subscriptionGrant = await revokeBackstageSubscriptionInTx(tx, { roleId, now });
    extBudget.directApiGrant = { consent: "declined", revision: (extBudget.directApiGrant?.revision ?? 0) + 1, updatedAt: now };
  } else if (input.subscriptionConsent === "granted") {
    if (choice?.mainBrain) {
      subscriptionGrant = await grantBackstageSubscriptionInTx(tx, { consent: "granted", roleId, now });
    } else if (choice?.defaultModel?.trim()) {
      const providerId = choice.defaultProvider?.trim() || input.defaultProviderId || "kulo-gateway", modelId = choice.defaultModel.trim();
      const bindingKey = memberGrantKey({ defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off" }, settings.externalClients, settings.model);
      if (!bindingKey) throw new KuloHttpError(409, "backstage_subscription_unavailable", "无法为当前直连模型生成有效的授权绑定指纹。");
      subscriptionGrant = compact({ consent: "granted" as const, bindingKey, providerId, modelId, revision: (budget.subscriptionGrant?.revision ?? 0) + 1, updatedAt: now });
      budget.subscriptionGrant = subscriptionGrant; extBudget.directApiGrant = subscriptionGrant; budget.revision++;
    } else {
      throw new KuloHttpError(409, "backstage_subscription_unavailable", "请先为 Kulo 配置可用的模型后再授予幕后推理权限。");
    }
  }
  if (input.subconsciousMode === "active") {
    if (!choice) throw new KuloHttpError(409, "backstage_model_ungranted", "未配置可用主脑模型，无法开启潜意识主动模式。");
    if (choice.mainBrain) {
      const mb = choice.mainBrain, sub = subscriptionGrant;
      if (!sub || sub.consent !== "granted" || !sub.bindingKey || sub.providerId !== mb.provider || sub.modelId !== mb.modelId || sub.clientId !== mb.clientId) {
        throw new KuloHttpError(409, "backstage_model_ungranted", "开启潜意识主动模式前必须先授予当前订阅主脑的幕后推理权限。");
      }
    } else if (!inspectDirectBackstageGrant(choice, settings, asst, { subscriptionGrant, directApiGrant: extBudget.directApiGrant }, input.defaultProviderId).authorized) {
      throw new KuloHttpError(409, "backstage_model_ungranted", "后台模型已关闭且未授予幕后推理费用权限，无法开启潜意识主动模式。");
    }
  }
  const mode = input.subconsciousMode
    ? await setSubconsciousRuntimeModeInTx(tx, input.subconsciousMode)
    : ((await tx.doc(SubconsciousTendingDoc)).mode === "active" ? "active" : "shadow");
  return compact({ mode, subscriptionGrant });
}

export function projectRightRailAssistantItems(items: readonly P.AssistantItemView[] | undefined, now = Date.now(), situations?: Readonly<Record<string, AssistantSituationRecord>>, opts?: { strictOnly?: boolean }): P.AssistantItemView[] {
  if (!Array.isArray(items) || !items.length) return [];
  const live = items.filter((i) => !P.isAssistantItemExpired(i, now)), strict = filterRightRailCandidates(live, { now });
  if (opts?.strictOnly) return plainJson(strict);
  const strictIds = new Set(strict.map((i) => i.id)), explicitKept: P.AssistantItemView[] = [], dedupedFyi = new Map<string, P.AssistantItemView>();
  for (const it of live) {
    if (filterRightRailCandidates([it], { now }).length > 0) continue;
    const sit = situations?.[it.situationId];
    if (it.kind === "alert" || it.rulesOnly === true || Boolean(it.linkedTopicId) || Boolean(sit && hasOpenSituationPromise(sit))) { explicitKept.push(it); continue; }
    const fk = `${it.sourceApp.trim().toLowerCase()}::${it.title.trim().toLowerCase().replace(/\s+/g, " ")}`, prev = dedupedFyi.get(fk);
    if (!prev || it.updatedAt > prev.updatedAt || (it.updatedAt === prev.updatedAt && it.revision > prev.revision)) dedupedFyi.set(fk, it);
  }
  return plainJson([...strict.filter((i) => strictIds.has(i.id)), ...explicitKept, ...dedupedFyi.values()].sort(P.compareAssistantItems));
}

export interface SuperagentToolInput {
  action: "explain_proactive_why" | "configure_backstage" | "create_wave_plan" | "advance_wave_step" | "reconfirm_restored_goal" | "propose_relationship_evolution" | "confirm_relationship_evolution";
  conversationId: number; userEntryId?: number; automaticTurn?: boolean; now: number; candidateKey?: string; deliveryKey?: string; publicationRef?: string;
  subconsciousMode?: SubconsciousRuntimeMode; subscriptionConsent?: "granted" | "declined"; backstageRole?: "kulo" | "orchestrator";
  topicId?: string; projectId?: string | null; goalId?: string; ticketId?: string; authorizedSources?: readonly string[]; waves?: CreateGoalWavePlanInput["waves"];
  waveId?: string; stepId?: string; fallbackSource?: string; externalEffectKey?: string; evidenceIds?: readonly string[]; assetIds?: readonly string[];
  resumeCheckBackDueAt?: number; facts?: readonly RelationshipFactInput[]; proposedContent?: string; summary?: string; proposalId?: string; expectedPayloadHash?: string; confirmToken?: string;
}
export type ExternalEffectProbe = { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string };
export interface HubSuperagentWiringDeps {
  stateDir: string; defaultProviderId?: string; harness: Harness; ambientModel: AmbientModelService; assistantLedger: AssistantLedger; identityFiles: KuloIdentityFiles;
  uploads: KuloUploadStore; proactiveWake: AssistantProactiveWakeService; checkBackRuntime: CheckBackRuntime; redactAsst: (text: string) => string;
  available?: PlanAuthority; canEmitNotification?: () => boolean; isSourceLive?: (source: string) => boolean | Promise<boolean>; reconcileOwnerWakes?: (ctx?: Context) => Promise<ReconcilePendingOwnerWakesResult>;
  canMutateState: () => boolean; isForegroundBusy: () => boolean; isVoiceCallActive: () => boolean; getIdentityDir: () => string; getAgentName: () => string;
  getUserName: () => string | undefined; getLanguage: () => P.KuloLanguage | undefined; getRootConversationId: () => number; refreshTopic: (topicId: string) => void;
  onItemsChanged: (rev: number, items: P.AssistantItemView[]) => void;
  validateWakeTargetLiveInTx: (tx: Tx, guard: { idempotencyKey?: string; ownerId: string; wakeKey?: string; targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; authEpoch?: string }) => Promise<boolean>;
}
export interface HubSuperagentAssembly {
  readonly backstageHost: BackstageReviewHost; handleKuloBackstageWake: (ev: KuloBackstageWakeEvent) => Promise<boolean>; executeCoordinatorWake: (input: ExecuteProactiveWakeInput) => Promise<ExecuteProactiveWakeOutcome>;
  noteForegroundActivity: (now?: number) => void; maybeScheduleQuietTending: (topicId?: string) => void; explainProactiveWhy: (query: ExplainProactiveWhyQuery, ctx?: Context) => Promise<ProactiveWhyExplanation>;
  runQuietSubconsciousPass: (opts?: { topicId?: string; goalId?: string; now?: number; minQuietGapMs?: number }, ctx?: Context) => Promise<L1SubconsciousTendingResult | undefined>;
  reconcileStartup: (opts?: { unverifiedReplica?: boolean; verifyExternalEffect?: (probe: ExternalEffectProbe) => Promise<ExternalEffectVerificationOutcome> }, ctx?: Context) => Promise<ReconcileGoalConvergenceResult>;
  setExternalEffectVerifier: (fn: ((probe: ExternalEffectProbe) => Promise<ExternalEffectVerificationOutcome>) | undefined) => void;
  setWaveStepRunner: (fn: ((ctx: { goalId: string; waveId: string; stepId: string; source: string; attemptNumber: number; externalEffectKey?: string }) => Promise<StepRunnerOutput>) | undefined) => void;
  handleTool: (input: SuperagentToolInput, ctx?: Context) => Promise<Record<string, unknown>>; close: () => void;
}

export function createHubSuperagentAssembly(deps: HubSuperagentWiringDeps): HubSuperagentAssembly {
  const { stateDir, harness, ambientModel, assistantLedger, identityFiles, uploads, proactiveWake, checkBackRuntime, redactAsst } = deps;
  let lastForegroundAt: number | undefined, quietTimer: ReturnType<typeof setTimeout> | null = null, closed = false;
  observeAssistantConnectorEpochs(harness);
  void harness.snapshot(AssistantDoc, BG).then((a) => { if (!closed && a) observeAssistantConnectorEpochs(harness, a); }).catch(() => {});
  let extVerifier: ((probe: ExternalEffectProbe) => Promise<ExternalEffectVerificationOutcome>) | undefined = (p) => verifyExternalEffectInHub(harness, p, BG);
  let waveRunner: Parameters<HubSuperagentAssembly["setWaveStepRunner"]>[0];
  const unsubHighwater = registerCheckBackScheduleListener(harness, (c) => syncContinuityHighwaterAfterCommit(harness, stateDir, Date.now(), c).then(() => {}));
  const commitObs = harness.observeCommits?.({
    advance: (pub) => {
      if (closed) return;
      let sawContOrHandoff = false, sawGoalConv = false;
      for (const ch of pub.changes) {
        if (ch.type !== "document" || ch.conversationId !== undefined) continue;
        const k = ch.record.kind;
        if (k === WorkContinuityDoc.definition.kind || k === WorkHandoffDoc.definition.kind) sawContOrHandoff = true;
        else if (k === GoalConvergenceDoc.definition.kind) sawGoalConv = true;
      }
      if (sawContOrHandoff && !sawGoalConv) {
        void syncContinuityHighwaterAfterCommit(harness, stateDir, Date.now(), BG).catch(() => {});
      } else if (sawGoalConv) {
        setImmediate(() => { if (!closed) void syncContinuityHighwaterAfterCommit(harness, stateDir, Date.now(), BG).catch(() => {}); });
      }
    },
    end: () => {},
  });
  const readPrefs = () => identityFiles.read("proactive-preferences.md").then((r) => (r.exists ? r.content : ""), () => undefined);
  const readLiveDiskPrefs = (): string | undefined => {
    const dir = deps.getIdentityDir()?.trim();
    return dir ? readIdentityContext(dir).find((d) => d.file === PROACTIVE_PREFERENCES_FILE)?.text : undefined;
  };

  const backstageHost: BackstageReviewHost = {
    harness, ambient: ambientModel, identityFiles, defaultProviderId: deps.defaultProviderId, getIdentityDir: deps.getIdentityDir, getAgentName: deps.getAgentName,
    getUserName: deps.getUserName, getLanguage: deps.getLanguage, redact: redactAsst, timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone, isForegroundBusy: deps.isForegroundBusy,
    isConnectorEnabled: async (src) => src.toLowerCase().startsWith("kulo:") || (!isHealthAppId(src) && isAssistantAppActive(await harness.snapshot(AssistantDoc, BG), src) && (deps.isSourceLive ? await deps.isSourceLive(src) : true)),
    fetchAuthorizedEvidence: async (req) => {
      if (req.sourceApp && isHealthAppId(req.sourceApp)) return { authorized: false, reason: "private_health_excluded" };
      const [asst0, st0] = await Promise.all([harness.snapshot(AssistantDoc, BG), harness.snapshot(KuloStateDoc, BG)]), tp0 = req.topicId === "root" ? st0?.topics?.root : st0?.topics?.[req.topicId];
      if ((req.topicId !== "root" && (!tp0 || tp0.deletedAt !== undefined || tp0.archived)) || computeProactiveAuthEpoch(asst0, st0, req.topicId, req.sourceApp) !== req.authEpoch) return { authorized: false, reason: "auth_epoch_changed" };
      const reqApps = req.query.sourceApps?.filter(Boolean), allowedApps = reqApps?.filter((a) => !isHealthAppId(a) && isAssistantAppActive(asst0, a));
      if (reqApps?.length && !allowedApps?.length) return { authorized: false, reason: "evidence_source_unauthorized" };
      const found = await assistantLedger.searchDigests({ query: req.query.query, appId: allowedApps?.length === 1 ? allowedApps[0] : undefined, sinceMs: Date.now() - 72 * 3_600_000, limit: Math.min(12, req.maxItems * 2) });
      const [asst, st, personal] = await Promise.all([harness.snapshot(AssistantDoc, BG), harness.snapshot(KuloStateDoc, BG), harness.snapshot(PersonalityDoc, BG)]);
      if (computeProactiveAuthEpoch(asst, st, req.topicId, req.sourceApp) !== req.authEpoch) return { authorized: false, reason: "auth_epoch_changed" };
      const terms = forgottenForScope(personal, req.projectId, "relationship");
      const items: BackstageEvidenceItem[] = found.filter((d) => !isHealthAppId(d.appId) && isAssistantAppActive(asst, d.appId) && (!allowedApps?.length || allowedApps.some((a) => d.appId === a || d.appId.startsWith(`${a}:`))) && !findMatchingForgottenTerm(`${d.appLabel}\n${d.category}\n${d.digest}`, terms))
        .slice(0, req.maxItems).map((d) => ({ id: `digest:${d.id}`, sourceApp: d.appId, sourceLabel: d.appLabel, category: d.category, summary: d.digest, occurredAt: d.createdAt, authEpoch: computeProactiveAuthEpoch(asst, st, req.topicId, d.appId), observedEpoch: getObservedConnectorEpoch(harness, asst, d.appId) }));
      const cov = aggregateSignalCoverage([...new Set([req.sourceApp, ...items.map((i) => i.sourceApp ?? "")].filter(Boolean))].map((s) => assessSourceCoverage({ sourceApp: s }, asst)));
      return { authorized: true, items, signalCoverage: cov.coverage };
    },
  };

  const publishDraftInTx = async (tx: Tx, p: { convId: number; wakeId: string; deliveryKey?: string; text: string; projectScope: string | null; now: number }) => {
    const [memScope, priorLatestEid] = await Promise.all([
      publicationMemoryScopeInTx(tx),
      typeof tx.latestEntryId === "function" ? tx.latestEntryId(p.convId as ConversationId) : Promise.resolve(undefined),
    ]);
    const entry = await tx.appendEntry(ContentPublicationEntry, p.convId as ConversationId, { data: compact({ parts: [{ partId: `superagent:${p.wakeId}`, type: "markdown", text: p.text }], fallbackText: p.text, wakeId: p.wakeId, deliveryKey: p.deliveryKey, projectScope: p.projectScope, memoryScope: memScope, createdAt: p.now }) as unknown as ContentPublicationData & JsonObject });
    const txWithPub = new Proxy(tx, {
      get(target, prop) {
        if (prop === "entry") return (id: EntryId) => (Number(id) === Number(entry.id) ? Promise.resolve(entry) : target.entry(id));
        if (prop === "latestEntryId") return (cid: ConversationId) => (Number(cid) === p.convId ? Promise.resolve(priorLatestEid) : target.latestEntryId(cid));
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    return { pubRef: publicationRef(p.convId, Number(entry.id)), txWithPub };
  };
  const bindWhyRefsInTx = async (txWithPub: Tx, p: { key: string; taskCandidateKey: string; pubRef: string; delivKey?: string; now: number }) => {
    await confirmUnrequestedPublicationQuotaInTx(txWithPub, { candidateKey: p.key, publicationRef: p.pubRef, deliveryKey: p.delivKey, now: p.now, skipHistoricalScan: true });
    await settleBackstageReviewTaskInTx(txWithPub, { candidateKey: p.taskCandidateKey, publicationRef: p.pubRef, now: p.now });
  };
  const deferRequestedBackstageInTx = async (tx: Tx, p: { idemp: string; entryId: string; topicId: string; convId: number; title: string; summary: string; rawSummary: string; quietEndsAt: number | null; now: number }) => {
    const rec = await admitProactiveDeliveryInTx(tx, { wakeId: p.idemp, target: p.topicId, conversationId: p.convId, generation: await allocateProactiveGenerationInTx(tx, p.idemp, p.topicId), track: "requested", situationId: p.idemp, situationKey: `backstage:${p.idemp}`, sourceApp: "kulo:backstage", sourceLabel: "Kulo", title: p.title, summary: p.summary, preExistingOwed: true, ruleIds: [], requestId: `kulo:backstage:${p.idemp}`, createdAt: p.now, updatedAt: p.now });
    await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: rec.key, now: p.now, quietEndsAt: p.quietEndsAt });
    await settleBackstageReviewTaskInTx(tx, { candidateKey: p.entryId, now: p.now });
    await executeWorkHandoffInTx(tx, { id: p.entryId, key: p.idemp, disposition: "record", summary: p.rawSummary, redact: redactAsst, now: p.now });
  };
  const sendLeasedNotification = async (p: { recKey: string; identity: ProactiveNotificationIdentity; situationId: string; topicId: string; title: string; summary: string; isCritical: boolean }): Promise<"confirmed" | "quiet_deferred" | "offline_deferred" | "rejected"> => {
    const claimed = await claimProactiveNotificationSend(harness, { recKey: p.recKey, expected: p.identity, verifySourceEvents: (ids, vers) => assistantLedger.verifySourceEvents(ids, vers), getPreferencesText: readPrefs, ledgerDbPath: assistantLedger.dbPath, now: () => Date.now() }, BG);
    if (claimed.deferredToQuiet) { await proactiveWake.syncQuietResumeTimer(false); return "quiet_deferred"; }
    if (!claimed.allowed || !claimed.sendToken) return "rejected";
    let confirmed = false, canEmit = true;
    try {
      canEmit = deps.canEmitNotification ? deps.canEmitNotification() : true;
      if (canEmit) {
        const emitted = proactiveWake.emitCardAlertNotification({ situationId: p.situationId, topicId: p.topicId, title: claimed.title ?? p.title, summary: p.summary, isCritical: p.isCritical, notificationId: p.identity.notificationId });
        if (emitted) confirmed = await confirmProactiveCompensationNotified(harness, p.recKey, () => Date.now(), BG, p.identity, claimed.sendToken);
        else canEmit = false;
      }
    } finally {
      if (!confirmed) await releaseProactiveNotificationSendLease(harness, p.recKey, claimed.sendToken, BG).catch(() => {});
    }
    if (confirmed) return "confirmed";
    return !canEmit ? "offline_deferred" : "rejected";
  };

  const resetReviewTaskRetryPending = async (candKey: string, hadPriorFp: string | undefined, reason: string) => {
    await harness.commit(async (tx) => {
      const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
      if (hadPriorFp === undefined) delete b.lastInputFingerprints[candKey];
      else b.lastInputFingerprints[candKey] = hadPriorFp;
      const t = b.reviewTasks?.[candKey];
      if (t) Object.assign(t, { status: "retry_pending" as const, retryable: true, outcomeReason: reason, updatedAt: Date.now() });
      b.revision++;
    }, BG).catch(() => {});
  };

  const handleKuloBackstageWake = async (ev: KuloBackstageWakeEvent): Promise<boolean> => {
    if (!deps.canMutateState()) return false;
    const idemp = ev.idempotencyKey ?? `${ev.key}:${ev.generation ?? 1}`, entryId = `backstage-wake:${idemp}`;
    const guard = { idempotencyKey: idemp, ownerId: "kulo", wakeKey: ev.key, targetKey: ev.targetKey, targetKind: ev.targetKind, authEpoch: ev.authEpoch };
    const pre = await harness.commit(async (tx) => {
      if (!deps.canMutateState() || !(await deps.validateWakeTargetLiveInTx(tx, guard))) return null;
      const [st, cont, conv] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc), tx.doc(GoalConvergenceDoc)]);
      ensureWorkContinuityState(cont);
      const goal = ev.targetKey ? resolveGoalInContinuityDoc(cont, ev.targetKey) : undefined;
      const fGoal = goal as FreezableGoalRecord | undefined, fCont = cont as FreezableWorkContinuityState;
      const cbMatch = /^checkback:(.+):([1-9]\d*)$/.exec(ev.key);
      const cb = cbMatch?.[1] ? cont.checkBacks[cbMatch[1]] : undefined;
      if (fGoal?.backupFrozen || (cb && ((cb as { backupFrozen?: boolean }).backupFrozen || cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON))
          || ((conv.backupFrozen || fCont.backupRestoreFrozen) && (!goal || (goal.status === "paused" && !fGoal?.reconfirmedByEntryId)))) {
        return null;
      }
      const rawTid = goal?.topicId ?? (ev.targetKind === "topic" && ev.targetKey ? ev.targetKey.replace(/^topic:/, "") : "root");
      const topicId = st.topics?.[rawTid] && !st.topics[rawTid]!.deletedAt && !st.topics[rawTid]!.archived ? rawTid : "root";
      return { goalId: goal?.id, ownerId: goal?.owner ?? "kulo", goalTitle: goal?.assistantDistillation.slice(0, 80), topicId, convId: st.topics?.[topicId]?.conversationId ?? deps.getRootConversationId(), projectId: goal?.projectId ?? st.topics?.[topicId]?.projectId ?? null };
    }, BG);
    if (!pre) return false;
    const requested = Boolean(ev.priority || ev.key.startsWith("checkback:") || pre.goalId), track = requested ? ("requested" as const) : ("unrequested" as const);
    const title = pre.goalTitle ? `目标复查：${pre.goalTitle}` : "幕后唤醒核验";
    const [authReady, infAuthorized, budgetSnap, tendingSnap, handoffSnap, delivSnap0] = await Promise.all([
      checkBackstageReadyAndAuthorized({ harness, ambientModel, defaultProviderId: deps.defaultProviderId }),
      isBackstageInferenceAuthorized(backstageHost),
      harness.snapshot(BackstageBudgetDoc, BG),
      harness.snapshot(SubconsciousTendingDoc, BG),
      harness.snapshot(WorkHandoffDoc, BG),
      harness.snapshot(ProactiveDeliveryDoc, BG),
    ]);
    const backstageActive = tendingSnap?.mode === "active" || budgetSnap?.subscriptionGrant?.consent === "granted" || (budgetSnap as BudgetWithDirectGrant | undefined)?.directApiGrant?.consent === "granted";
    if (!authReady.ready || !infAuthorized || !backstageActive) {
      if (requested) {
        await harness.commit(async (tx) => {
          const now = Date.now();
          await admitProactiveDeliveryInTx(tx, { wakeId: idemp, target: pre.topicId, conversationId: pre.convId, generation: await allocateProactiveGenerationInTx(tx, idemp, pre.topicId), track: "requested", situationId: idemp, situationKey: `backstage:${idemp}`, sourceApp: "kulo:backstage", sourceLabel: "Kulo", title, summary: redactAsst(ev.summary).slice(0, 600), preExistingOwed: true, ruleIds: [], requestId: `kulo:backstage-ungranted:${idemp}`, reviewOutcome: "blocked", disposition: "deliver", deliveryStatus: "owed", outcomeReason: authReady.reason ?? "backstage_model_ungranted", createdAt: now, updatedAt: now });
        }, BG);
      }
      return false;
    }
    const hadPriorFp = budgetSnap?.lastInputFingerprints?.[entryId];
    const priorAttachIds = new Set((delivSnap0?.attachNext?.[String(pre.convId)] ?? []).map((x) => x.id));
    const unsettledPriorRun = Boolean(budgetSnap?.reviewTasks?.[entryId] && !isMaintenanceRecordDigested(handoffSnap, idemp));
    let review;
    try {
      review = await runBackstageReview(backstageHost, {
        candidateKey: entryId, wakeId: idemp, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, goalId: pre.goalId,
        track, requested, kind: ev.key.startsWith("checkback:") ? "check_back" : "assistant_wake",
        sourceApp: "kulo:backstage", sourceLabel: "Kulo", signalCoverage: "partial", skipIfUnchanged: !unsettledPriorRun, deferTaskSettleToCaller: true,
        title, summary: ev.summary, events: [{ id: entryId, sourceApp: "kulo:backstage", sourceLabel: "Kulo", summary: ev.summary, occurredAt: ev.at }], now: Date.now(),
      });
    } catch {
      await resetReviewTaskRetryPending(entryId, hadPriorFp, "inference_exception");
      return false;
    }
    if (review.reviewOutcome === "blocked" || review.reviewOutcome === "failed" || review.reviewOutcome === "uncertain" || review.reviewOutcome === "cancelled") {
      if (review.reviewOutcome !== "cancelled") await resetReviewTaskRetryPending(entryId, hadPriorFp, review.outcomeReason ?? review.reviewOutcome);
      return false;
    }

    let stage;
    try {
      stage = await harness.commit(async (tx) => {
        const liveDiskPrefs = await readLiveDiskPrefs();
        if (!deps.canMutateState() || !(await deps.validateWakeTargetLiveInTx(tx, guard))) return { kind: "blocked" as const };
        const [st, asstDoc, personalDoc, delivDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(PersonalityDoc), tx.doc(ProactiveDeliveryDoc)]);
        const now = Date.now(), terms = forgottenForScope(personalDoc, pre.projectId);
        const draftHasTombstone = Boolean(review.draftText && findMatchingForgottenTerm(review.draftText, terms));
        const filteredDraft = review.draftText && !draftHasTombstone ? relationshipForModel(review.draftText, terms).trim() : undefined;
        const draftClean = filteredDraft && !findMatchingForgottenTerm(filteredDraft, terms) ? filteredDraft : undefined;
        const body = draftClean ?? relationshipForModel(ev.summary, terms).trim();
        const prefsText = (await resolveProactivePreferencesTextInTx(tx, { explicitText: liveDiskPrefs, ledgerDbPath: assistantLedger.dbPath, projectId: pre.projectId })).text;
        const effQuiet = evaluateEffectiveQuietWindow({ nowMs: now, quietHours: asstDoc.quietHours, proactivePreferencesText: prefsText, isCritical: false, isWatchRule: false, timezone: asstDoc.quietHours?.timezone });
        const quietEndsAt = effQuiet.nextEffectiveWakeAt ?? computeQuietHoursEndAfter(asstDoc.quietHours, now);
        const sitKey = `backstage:${pre.goalId ?? ev.key}`;
        if (track === "requested" && (review.deliveryStatus === "deferred" || review.outcomeReason === "proactive_preferences_quiet_hours" || effQuiet.quiet)) {
          await deferRequestedBackstageInTx(tx, { idemp, entryId, topicId: pre.topicId, convId: pre.convId, title, summary: body || title, rawSummary: ev.summary, quietEndsAt, now });
          return { kind: "quiet_deferred" as const };
        }
        if (review.disposition === "deliver" && draftClean) {
          const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: idemp, wakeId: idemp, situationKey: sitKey, goalId: pre.goalId, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, track, title, summary: draftClean, worthMentioningReason: review.whyEvidence, changesNextAction: true, timelyNow: true, lockScreenSafe: true, proactivePreferencesText: prefsText, executeHandoff: false, redact: redactAsst, now });
          if (track === "requested" && (gate.suppressionReason === "quiet_hours_deferred" || gate.suppressionReason?.includes("quiet"))) {
            await deferRequestedBackstageInTx(tx, { idemp, entryId, topicId: pre.topicId, convId: pre.convId, title, summary: draftClean, rawSummary: ev.summary, quietEndsAt, now });
            return { kind: "quiet_deferred" as const };
          }
          if (gate.finalDisposition === "deliver") {
            const { pubRef, txWithPub } = await publishDraftInTx(tx, { convId: pre.convId, wakeId: idemp, text: draftClean, projectScope: pre.projectId, now });
            const handoff = await executeWorkHandoffInTx(txWithPub, { id: entryId, key: idemp, wakeId: idemp, disposition: "deliver", topicId: pre.topicId, conversationId: pre.convId, track, requested, title, summary: draftClean, publicationRef: pubRef, redact: redactAsst, now });
            await bindWhyRefsInTx(txWithPub, { key: idemp, taskCandidateKey: entryId, pubRef, delivKey: handoff.deliveryRecord?.key, now });
            return { kind: "published" as const };
          }
          if (gate.finalDisposition === "attach_next") {
            await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, disposition: "attach_next", topicId: pre.topicId, conversationId: pre.convId, summary: draftClean, why: review.whyDelivery, redact: redactAsst, now });
            await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, now });
            return { kind: "done" as const };
          }
        }
        if (review.disposition === "wake_owner" && pre.ownerId !== "kulo" && pre.topicId !== "root") {
          const kuloCaller = resolveScheduleCallerFromState(st, { conversationId: st.topics?.root?.conversationId ?? deps.getRootConversationId(), topicId: "root", isAutomaticTurn: false });
          await executeWorkHandoffInTx(tx, { key: `${idemp}:owner`, disposition: "wake_owner", ownerId: pre.ownerId, topicId: pre.topicId, targetKey: pre.goalId ? `goal:${pre.goalId}` : ev.targetKey, targetKind: pre.goalId ? "goal" : ev.targetKind, caller: kuloCaller, priority: requested, summary: body || ev.summary, deferCallbacks: true, redact: redactAsst, now });
          await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, disposition: "record", summary: ev.summary, redact: redactAsst, now });
          await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, now });
          return { kind: "forwarded_owner_wake" as const };
        }
        if ((review.disposition === "attach_next" || review.disposition === "wake_owner") && body) {
          const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: idemp, wakeId: idemp, situationKey: sitKey, goalId: pre.goalId, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, track, title, summary: body, worthMentioningReason: review.whyEvidence, changesNextAction: true, timelyNow: true, preferredDisposition: "attach_next", proactivePreferencesText: prefsText, executeHandoff: false, redact: redactAsst, now });
          const ck = String(pre.convId), curList = delivDoc.attachNext?.[ck] ?? [];
          if (gate.finalDisposition === "attach_next" || gate.finalDisposition === "deliver") {
            const addedByReview = curList.find((x) => !priorAttachIds.has(x.id));
            if (!addedByReview) await enqueuePrivateAttachNextInTx(tx, { conversationId: pre.convId, topicId: pre.topicId, projectScope: pre.projectId, summary: body, why: review.whyDelivery, createdAt: now });
          } else if (curList.some((x) => !priorAttachIds.has(x.id))) {
            delivDoc.attachNext[ck] = curList.filter((x) => priorAttachIds.has(x.id));
          }
        }
        await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, disposition: "record", summary: ev.summary, redact: redactAsst, now });
        await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, now });
        return { kind: "done" as const };
      }, BG);
    } catch (err) {
      await resetReviewTaskRetryPending(entryId, hadPriorFp, "handoff_commit_rolled_back");
      throw err;
    }
    if (stage.kind === "blocked") {
      await resetReviewTaskRetryPending(entryId, hadPriorFp, "target_blocked_before_commit");
      return false;
    }
    if (stage.kind === "quiet_deferred") await proactiveWake.syncQuietResumeTimer(false);
    if (stage.kind === "forwarded_owner_wake") setImmediate(() => { void deps.reconcileOwnerWakes?.(BG).catch(() => {}); });
    if (stage.kind === "published") deps.refreshTopic(pre.topicId);
    await syncContinuityHighwaterAfterCommit(harness, stateDir);
    return true;
  };

  const executeCoordinatorWake = async (input: ExecuteProactiveWakeInput): Promise<ExecuteProactiveWakeOutcome> => {
    if (!deps.canMutateState()) return { status: "deferred_by_gate" };
    if (input.privateContext || isHealthAppId(input.digest.appId) || input.snapshotRef || deps.isVoiceCallActive()) return proactiveWake.executeWake(input);
    const [budget, tending, st, asst, authReady, infAuthorized] = await Promise.all([
      harness.snapshot(BackstageBudgetDoc, BG), harness.snapshot(SubconsciousTendingDoc, BG),
      harness.snapshot(KuloStateDoc, BG), harness.snapshot(AssistantDoc, BG),
      checkBackstageReadyAndAuthorized({ harness, ambientModel, defaultProviderId: deps.defaultProviderId }),
      isBackstageInferenceAuthorized(backstageHost),
    ]);
    const topicId = input.targetTopicId ?? input.matchedRules.find((r) => r.targetTopicId)?.targetTopicId ?? asst?.situations?.[input.situationId]?.linkedTopicId ?? "root";
    const tp = topicId === "root" ? st?.topics?.root : st?.topics?.[topicId], convId = tp?.conversationId ?? deps.getRootConversationId();
    const backstageEnabled = tending?.mode === "active";
    if (!authReady.ready || !infAuthorized || !backstageEnabled || st?.pausedChats?.[String(convId)] || (topicId !== "root" && (!tp || tp.deletedAt !== undefined || tp.archivedFromRoot))) return proactiveWake.executeWake(input);

    const ruleIds = input.matchedRules.map((r) => r.id), track = classifyProactiveTrack({ matchedRuleCount: ruleIds.length, isCritical: input.isCritical, requested: input.requested });
    const wakeId = `wake-bs-${randomUUID().replaceAll("-", "").slice(0, 12)}`, taskCandKey = `wake:assistant_wake:${wakeId}`, now0 = Date.now();
    const admitted = await harness.commit(async (tx) => {
      const [doc, state] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc)]); ensureAssistantState(doc);
      if (!deps.canMutateState() || !isAssistantAppActive(doc, input.digest.appId)) return { kind: "skipped" as const };
      const sit = doc.situations[input.situationId];
      if (sit?.status === "dismissed" && (input.priorStatus !== "dismissed" || sit.updatedAt > input.priorUpdatedAt)) return { kind: "dismissed" as const };
      const liveTp = topicId === "root" ? state.topics?.root : state.topics?.[topicId];
      if (topicId !== "root" && (!liveTp || liveTp.deletedAt !== undefined || liveTp.archivedFromRoot || Number(liveTp.conversationId) !== convId)) return { kind: "skipped" as const };
      if (input.matchedRules.length && !(await admitRules(tx, doc, input.matchedRules, topicId, now0, deps.available, false, { events: input.events, sourceApp: input.digest.appId }))) return { kind: "skipped" as const };
      if (await input.eventsAvailable?.() === false) return { kind: "skipped" as const };
      const gen = await allocateProactiveGenerationInTx(tx, wakeId, topicId);
      if (input.receiptKeys?.length && !(await admitEventReceipts(tx, input.receiptKeys, now0, { wakeId, target: topicId, generation: gen, ruleIds }))) return { kind: "skipped" as const };
      const preExistingOwed = hasOpenSituationPromise(sit) || undefined;
      const authEpoch = computeProactiveAuthEpoch(doc, state, topicId, input.digest.appId), sourceEventIds = input.events.map((e) => e.id).filter(Boolean);
      const verPairs = input.events.filter((e) => Boolean(e.id && e.eventVersion)).map((e) => [e.id, e.eventVersion!] as const);
      const epPairs = input.events.filter((e) => Boolean(e.id && e.sourceEpoch)).map((e) => [e.id, e.sourceEpoch!] as const);
      const rec = await admitProactiveDeliveryInTx(tx, { wakeId, target: topicId, conversationId: convId, generation: gen, track, situationId: input.situationId, situationKey: input.situationKey, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: input.summary, isCritical: input.isCritical || undefined, skipAssistantCard: input.skipAssistantCard || undefined, preExistingOwed, ruleIds, authEpoch, receiptKeys: input.receiptKeys, sourceEventIds: sourceEventIds.length ? sourceEventIds : undefined, sourceEventVersions: verPairs.length ? Object.fromEntries(verPairs) : undefined, sourceEpochs: epPairs.length ? Object.fromEntries(epPairs) : undefined, requestId: `kulo:assistant-wake:${wakeId}`, createdAt: now0, updatedAt: now0 });
      if (rec.wakeId !== wakeId || rec.deliveryStatus === "published" || Boolean(rec.publicationRef) || rec.notifiedAt !== undefined || rec.reviewOutcome === "silent_decided") {
        await settleEventReceipts(tx, input.receiptKeys, now0, ruleIds, rec.wakeId);
        return { kind: "deduplicated" as const };
      }
      const curCard = doc.items.find((x) => x.situationId === input.situationId);
      if (input.skipAssistantCard || (curCard && P.isAssistantDecisionItem(curCard))) recordSituationWokenInDoc(doc, input.situationId, now0, topicId);
      else upsertAssistantCardInDoc(doc, { situationId: input.situationId, situationKey: input.situationKey, kind: "alert", sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, envName: input.envName, matterIdentity: input.matterIdentity, incomingMessageIds: collectIncomingMessageIds(input.events), title: input.title, summary: input.summary, rulesOnly: input.rulesOnly, eventIds: input.digest.eventIds, linkedTopicId: topicId === "root" ? undefined : topicId, lastWokenAt: now0, now: now0 });
      mergeOutgoingResolutionIntoSituationInDoc(doc, input.situationId, input.outgoingResolutions ?? [], input.fallbackPromiseEvent);
      if (ruleIds.length) recordWatchRulesTriggeredInDoc(doc, ruleIds, now0, input.situationId);
      return { kind: "admitted" as const, recKey: rec.key, authEpoch, preExistingOwed, items: projectRightRailAssistantItems(doc.items, now0, doc.situations), rev: doc.assistantRevision };
    }, BG);
    if (admitted.kind !== "admitted") return { status: admitted.kind };
    deps.onItemsChanged(admitted.rev, admitted.items);

    const priorAttachIds = new Set(((await harness.snapshot(ProactiveDeliveryDoc, BG))?.attachNext?.[String(convId)] ?? []).map((x) => x.id));
    const purgeWakeAttachNextInDoc = (delivDoc: { attachNext?: Record<string, Array<{ id: string; deliveryRecordKey?: string }>> }) => {
      const ck = String(convId), list = delivDoc.attachNext?.[ck];
      if (Array.isArray(list)) delivDoc.attachNext![ck] = list.filter((x) => priorAttachIds.has(x.id) && x.deliveryRecordKey !== admitted.recKey) as never;
    };
    const cov = assessSourceCoverage({ sourceApp: input.digest.appId, driverId: input.events.at(-1)?.driverId }, asst);
    let res;
    try {
      res = await evaluateWakeViaBackstageReview(backstageHost, { candidateKey: taskCandKey, wakeKind: "assistant_wake", wakeId, deliveryRecordKey: admitted.recKey, topicId, conversationId: convId, projectId: tp?.projectId ?? null, track, requested: track === "requested", isCritical: input.isCritical, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: input.summary, matchedRules: input.matchedRules, signalCoverage: cov.coverage, preExistingOwed: admitted.preExistingOwed, events: input.events.map((e) => ({ id: e.id, sourceApp: e.appId, sourceLabel: e.appLabel, sender: e.sender, summary: e.body, occurredAt: e.occurredAt })) });
    } catch {
      res = { reviewOutcome: "failed" as const, disposition: "record" as const, deliveryStatus: (track === "requested" ? "owed" : "failed") as "owed" | "failed", whyEvidence: "inference_error", whyDelivery: "幕后审议异常", outcomeReason: "inference_failed", llmCalls: 0, usedEvidencePass: false };
    }
    if (res.reviewOutcome === "failed" || res.reviewOutcome === "uncertain" || res.reviewOutcome === "blocked") {
      const latestTerms = forgottenForScope(await harness.snapshot(PersonalityDoc, BG), tp?.projectId ?? null);
      if (res.outcomeReason === "forgotten_term_violation" || Boolean(findMatchingForgottenTerm(`${input.title}\n${input.summary}`, latestTerms))) {
        await harness.commit(async (tx) => {
          const now = Date.now(), delivDoc = await tx.doc(ProactiveDeliveryDoc), curRec = delivDoc.records?.[admitted.recKey];
          purgeWakeAttachNextInDoc(delivDoc as never);
          if (curRec && curRec.reviewOutcome !== "cancelled") await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: "forgotten_term_revoked", notificationPending: false, now });
          await settleBackstageReviewTaskInTx(tx, { candidateKey: taskCandKey, now });
          await settleEventReceipts(tx, input.receiptKeys, now, ruleIds, wakeId);
        }, BG);
        return { status: "skipped" };
      }
      const comp = await commitProactiveWakeFailureOrCompensation(harness, { recKey: admitted.recKey, wakeId, topicId, track, situationId: input.situationId, title: input.title, summary: input.summary, receiptKeys: input.receiptKeys, ruleIds, reviewOutcome: res.reviewOutcome === "uncertain" ? "uncertain" : "failed", reason: res.outcomeReason ?? res.reviewOutcome, skipAssistantCard: input.skipAssistantCard, verifySourceEvents: (ids, vers) => assistantLedger.verifySourceEvents(ids, vers), now: () => Date.now() }, BG);
      if (comp.itemsChanged) deps.onItemsChanged(comp.itemsChanged.revision, projectRightRailAssistantItems(comp.itemsChanged.items));
      if (!comp.shouldNotify || !comp.identity) return { status: "skipped" };
      const sent = await sendLeasedNotification({ recKey: admitted.recKey, identity: comp.identity, situationId: input.situationId, topicId, title: input.title, summary: input.summary, isCritical: input.isCritical });
      return sent === "confirmed" ? { status: "fallback_notified", topicId, reason: res.outcomeReason ?? res.reviewOutcome }
        : sent === "quiet_deferred" ? { status: "fallback_notified", topicId, reason: "quiet_hours_deferred" } : { status: "skipped" };
    }

    const cleanEvIds = input.events.map((e) => e.id).filter(Boolean);
    const verMap = Object.fromEntries(input.events.filter((e) => Boolean(e.id && e.eventVersion)).map((e) => [e.id, e.eventVersion!] as const));
    const liveReply = !ruleIds.length && !input.isCritical && input.events.length
      ? await assistantLedger.inspectOutgoingResolution({ events: input.events, situationKey: input.situationKey, matter: input.matterIdentity }).catch(() => undefined)
      : undefined;

    const pubStage = await harness.commit(async (tx) => {
      const [evAlive, liveDiskPrefs, deliveryDoc, asstDoc, stateDoc, personalDoc] = await Promise.all([
        cleanEvIds.length ? assistantLedger.verifySourceEvents(cleanEvIds, Object.keys(verMap).length ? verMap : undefined).catch(() => false) : Promise.resolve(true),
        readLiveDiskPrefs(),
        tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(PersonalityDoc),
      ]);
      ensureAssistantState(asstDoc);
      const now = Date.now(), curRec = deliveryDoc.records?.[admitted.recKey], liveTp = topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[topicId];
      let receiptCancelled = false;
      for (const rk of input.receiptKeys ?? curRec?.receiptKeys ?? []) {
        const ack = (await tx.doc(DeliveryReceiptDoc, rk, { action: "assistant.event", fingerprint: rk })).ack as { cancelled?: unknown; wakeId?: unknown } | undefined;
        if (ack?.cancelled === true || (ack?.wakeId && ack.wakeId !== wakeId)) { receiptCancelled = true; break; }
      }
      const sit = asstDoc.situations[input.situationId], wasDismissed = sit?.status === "dismissed" && (input.priorStatus !== "dismissed" || sit.updatedAt > input.priorUpdatedAt);
      const topicValid = topicId === "root" ? Boolean(!liveTp || (liveTp.deletedAt === undefined && Number(liveTp.conversationId) === convId)) : Boolean(liveTp && liveTp.deletedAt === undefined && !liveTp.archivedFromRoot && Number(liveTp.conversationId) === convId);
      const survivingRules = curRec && ruleIds.length ? filterAuthorizedRecordedRuleIds(asstDoc, curRec, topicId, now) : [];
      const revoked = !curRec || curRec.reviewOutcome === "cancelled" || curRec.supersededAt !== undefined || curRec.supersededByKey !== undefined || curRec.title === "[已删除]"
        || !evAlive || receiptCancelled || wasDismissed || !topicValid || !isAssistantAppActive(asstDoc, input.digest.appId)
        || computeProactiveAuthEpoch(asstDoc, stateDoc, topicId, input.digest.appId) !== admitted.authEpoch || (ruleIds.length > 0 && survivingRules.length === 0);
      if (revoked) {
        purgeWakeAttachNextInDoc(deliveryDoc as never);
        if (curRec && curRec.reviewOutcome !== "cancelled") {
          if (!evAlive) { curRec.title = "[已删除]"; curRec.summary = ""; }
          await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: !evAlive ? "source_event_deleted" : "revoked_before_publish", notificationPending: false, now });
        }
        await settleEventReceipts(tx, input.receiptKeys, now, ruleIds, wakeId); return { kind: "skipped" as const };
      }
      if (curRec.wakeId !== wakeId || curRec.deliveryStatus === "published" || Boolean(curRec.publicationRef) || curRec.notifiedAt !== undefined) {
        purgeWakeAttachNextInDoc(deliveryDoc as never);
        await settleEventReceipts(tx, input.receiptKeys, now, survivingRules.length ? survivingRules : ruleIds, curRec.wakeId);
        return { kind: "skipped" as const };
      }
      if (survivingRules.length > 0) pruneSurvivingRecordedRules(curRec, survivingRules);
      if (liveReply?.replied && liveReply.settled && !survivingRules.length && !input.isCritical) {
        purgeWakeAttachNextInDoc(deliveryDoc as never);
        await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "silent_decided", disposition: "record", deliveryStatus: "none", outcomeReason: "already_replied", notificationPending: false, now });
        await settleEventReceipts(tx, input.receiptKeys, now, survivingRules, wakeId); return { kind: "skipped" as const };
      }
      const projScope = liveTp?.projectId ?? null, terms = forgottenForScope(personalDoc, projScope);
      const prefsText = (await resolveProactivePreferencesTextInTx(tx, { explicitText: liveDiskPrefs, ledgerDbPath: assistantLedger.dbPath, projectId: projScope })).text;
      const effQuiet = input.isCritical ? { quiet: false, nextEffectiveWakeAt: null } : evaluateEffectiveQuietWindow({ nowMs: now, quietHours: asstDoc.quietHours, proactivePreferencesText: prefsText, isCritical: false, isWatchRule: survivingRules.length > 0, timezone: asstDoc.quietHours?.timezone });
      if (track === "requested" && !input.isCritical && (res.deliveryStatus === "deferred" || res.outcomeReason === "proactive_preferences_quiet_hours" || effQuiet.quiet)) {
        purgeWakeAttachNextInDoc(deliveryDoc as never);
        await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: admitted.recKey, now, quietEndsAt: effQuiet.nextEffectiveWakeAt ?? computeQuietHoursEndAfter(asstDoc.quietHours, now) });
        await settleBackstageReviewTaskInTx(tx, { candidateKey: taskCandKey, now });
        await settleEventReceipts(tx, input.receiptKeys, now, survivingRules.length ? survivingRules : ruleIds, wakeId); return { kind: "quiet_deferred" as const };
      }
      if (res.reviewOutcome === "cancelled") {
        purgeWakeAttachNextInDoc(deliveryDoc as never);
        await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: res.outcomeReason ?? "cancelled", notificationPending: false, now });
        await settleEventReceipts(tx, input.receiptKeys, now, survivingRules, wakeId); return { kind: "skipped" as const };
      }
      const attachMeta = compact({
        deliveryRecordKey: admitted.recKey, sourceApp: input.digest.appId,
        sourceEventIds: cleanEvIds.length ? cleanEvIds : undefined, authEpoch: admitted.authEpoch,
      });
      const persistVerifiedAttachNextInTx = async (summaryText: string) => {
        const ck = String(convId), curList = deliveryDoc.attachNext?.[ck] ?? [];
        const preAdded = curList.find((x) => !priorAttachIds.has(x.id));
        if (preAdded) {
          Object.assign(preAdded, { summary: summaryText.slice(0, 800), ...attachMeta });
        } else {
          const payload = { conversationId: convId, topicId, projectScope: projScope, summary: summaryText, why: res.whyDelivery, createdAt: now, ...attachMeta };
          const enqueued = await enqueuePrivateAttachNextInTx(tx, payload);
          Object.assign(enqueued, attachMeta);
        }
      };
      if (res.reviewOutcome === "silent_decided" || res.disposition === "attach_next" || !res.draftText) {
        if (res.disposition === "attach_next") {
          const preAdded = (deliveryDoc.attachNext?.[String(convId)] ?? []).find((x) => !priorAttachIds.has(x.id));
          const rawAttach = res.draftText ?? preAdded?.summary ?? input.summary;
          const safeAttach = relationshipForModel(rawAttach, terms).trim();
          if (safeAttach && !findMatchingForgottenTerm(rawAttach, terms) && !findMatchingForgottenTerm(safeAttach, terms) && !findMatchingForgottenTerm(`${input.title}\n${input.summary}`, terms)) {
            const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: wakeId, wakeId, deliveryRecordKey: admitted.recKey, matchedRuleIds: survivingRules, situationId: input.situationId, situationKey: input.situationKey, topicId, conversationId: convId, projectId: projScope, track, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: safeAttach, worthMentioningReason: res.whyEvidence, coverage: cov.coverage, coverageGapNote: cov.coverageGapNote, changesNextAction: true, timelyNow: true, preferredDisposition: "attach_next", proactivePreferencesText: prefsText, executeHandoff: false, redact: redactAsst, now });
            if (gate.finalDisposition === "attach_next" || gate.finalDisposition === "deliver") await persistVerifiedAttachNextInTx(safeAttach);
            else purgeWakeAttachNextInDoc(deliveryDoc as never);
          } else {
            purgeWakeAttachNextInDoc(deliveryDoc as never);
          }
        } else {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "silent_decided", disposition: "record", deliveryStatus: curRec.preExistingOwed ? "owed" : "none", outcomeReason: res.outcomeReason ?? "silent_decided", notificationPending: false, now });
        }
        await settleEventReceipts(tx, input.receiptKeys, now, survivingRules, wakeId); return { kind: "skipped" as const };
      }
      const cleanDraft = relationshipForModel(res.draftText, terms).trim();
      if (!cleanDraft || findMatchingForgottenTerm(res.draftText, terms) || findMatchingForgottenTerm(cleanDraft, terms) || findMatchingForgottenTerm(`${input.title}\n${input.summary}`, terms)) {
        purgeWakeAttachNextInDoc(deliveryDoc as never);
        await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: "forgotten_term_revoked", notificationPending: false, now });
        await settleEventReceipts(tx, input.receiptKeys, now, survivingRules, wakeId); return { kind: "skipped" as const };
      }
      const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: wakeId, wakeId, deliveryRecordKey: admitted.recKey, matchedRuleIds: survivingRules, situationId: input.situationId, situationKey: input.situationKey, topicId, conversationId: convId, projectId: projScope, track, isCritical: input.isCritical, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: cleanDraft, worthMentioningReason: res.whyEvidence, coverage: cov.coverage, coverageGapNote: cov.coverageGapNote, changesNextAction: true, timelyNow: true, lockScreenSafe: true, proactivePreferencesText: prefsText, executeHandoff: false, redact: redactAsst, now });
      if (gate.finalDisposition !== "deliver") {
        if (track === "requested" && !input.isCritical && (gate.suppressionReason === "quiet_hours_deferred" || gate.suppressionReason?.includes("quiet"))) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: admitted.recKey, now, quietEndsAt: effQuiet.nextEffectiveWakeAt ?? computeQuietHoursEndAfter(asstDoc.quietHours, now) });
          await settleBackstageReviewTaskInTx(tx, { candidateKey: taskCandKey, now });
          await settleEventReceipts(tx, input.receiptKeys, now, survivingRules, wakeId); return { kind: "quiet_deferred" as const };
        }
        if (gate.finalDisposition === "attach_next") await persistVerifiedAttachNextInTx(cleanDraft);
        else purgeWakeAttachNextInDoc(deliveryDoc as never);
        await settleEventReceipts(tx, input.receiptKeys, now, survivingRules, wakeId);
        await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: gate.finalDisposition === "attach_next" ? "prepared" : "silent_decided", disposition: gate.finalDisposition, deliveryStatus: track === "requested" ? "owed" : "none", outcomeReason: gate.suppressionReason, notificationPending: false, now });
        return { kind: "skipped" as const };
      }
      purgeWakeAttachNextInDoc(deliveryDoc as never);
      await settleEventReceipts(tx, input.receiptKeys, now, survivingRules, wakeId);
      const { pubRef, txWithPub } = await publishDraftInTx(tx, { convId, wakeId, deliveryKey: admitted.recKey, text: cleanDraft, projectScope: projScope, now });
      const obligationId = resolveDeliveryObligationId(curRec), notificationId = curRec.notificationId ?? `asst-bs:${obligationId}:${curRec.generation}`;
      await settleProactiveDeliveryInTx(txWithPub, admitted.recKey, { reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published", publicationRef: pubRef, notificationPending: true, notificationId, now });
      curRec.notificationPending = true; curRec.notificationId = notificationId;
      await bindWhyRefsInTx(txWithPub, { key: wakeId, taskCandidateKey: taskCandKey, pubRef, delivKey: admitted.recKey, now });
      return { kind: "published" as const, text: cleanDraft, survivingRules, identity: { obligationId, generation: curRec.generation, notificationId } };
    }, BG);

    if (pubStage.kind === "quiet_deferred") { await proactiveWake.syncQuietResumeTimer(false); return { status: "skipped" }; }
    if (pubStage.kind !== "published") return { status: "skipped" };
    deps.refreshTopic(topicId);
    const notifRes = await sendLeasedNotification({ recKey: admitted.recKey, identity: pubStage.identity, situationId: input.situationId, topicId, title: input.title, summary: pubStage.text, isCritical: input.isCritical });
    return notifRes === "confirmed" ? { status: "woken", topicId, wakeId, deliveredRuleIds: pubStage.survivingRules } : { status: "skipped" };
  };

  const runQuietSubconsciousPass: HubSuperagentAssembly["runQuietSubconsciousPass"] = async (opts = {}, ctx = BG) => {
    if (closed || !deps.canMutateState()) return undefined;
    const now = opts.now ?? Date.now(), recent = await assistantLedger.recentDigests({ sinceMs: now - 12 * 3_600_000, limit: 12 });
    const incrementalEvidence: WorkPackEvidenceItem[] = recent.items.filter((d) => !isHealthAppId(d.appId)).map((d) => ({ id: `digest:${d.id}`, sourceApp: d.appId, summary: d.digest, occurredAt: d.createdAt, watermark: String(d.id) }));
    return runL1SubconsciousTendingPass(harness, { ambientModel, topicId: opts.topicId, goalId: opts.goalId, incrementalEvidence, identityDir: deps.getIdentityDir(), redact: redactAsst, executeHandoff: true, isForegroundBusy: deps.isForegroundBusy, lastForegroundActivityAt: lastForegroundAt, minQuietGapMs: opts.minQuietGapMs, now }, ctx);
  };
  const maybeScheduleQuietTending = (topicId = "root") => {
    if (closed || quietTimer || !deps.canMutateState()) return;
    void Promise.all([harness.snapshot(SubconsciousTendingDoc, BG), harness.snapshot(WorkContinuityDoc, BG), harness.snapshot(AssistantDoc, BG)]).then(([td, cd, ad]) => {
      const hasWork = td?.mode === "active" || Object.values(cd?.goals ?? {}).some((g) => g.status === "active") || Object.values(cd?.commitments ?? {}).some(isCommitmentOwed);
      if (closed || quietTimer || !hasWork || !ad || ad.backgroundModel.mode === "off") return;
      quietTimer = setTimeout(() => { quietTimer = null; void runQuietSubconsciousPass({ topicId }).catch(() => {}); }, QUIET_IDLE_DELAY_MS); quietTimer.unref?.();
    }).catch(() => {});
  };

  const handleTool: HubSuperagentAssembly["handleTool"] = async (inp, ctx = BG) => {
    if (inp.action === "explain_proactive_why") return { why: await harness.commit((tx) => explainProactiveWhyInTx(tx, { candidateKey: inp.candidateKey, deliveryKey: inp.deliveryKey, publicationRef: inp.publicationRef, topicId: inp.topicId, conversationId: inp.conversationId, projectId: inp.projectId, redact: redactAsst }), ctx) };
    if (inp.automaticTurn) throw scheduleAuthorityDenied("自动后台唤醒或回调回合严禁推进波次、重确认恢复目标、修改协作关系或配置后台授权。");
    if (inp.action === "configure_backstage") {
      const cfg = await harness.commit((tx) => configureBackstageInTx(tx, { conversationId: inp.conversationId, userEntryId: inp.userEntryId ?? 0, automaticTurn: inp.automaticTurn, subconsciousMode: inp.subconsciousMode, subscriptionConsent: inp.subscriptionConsent, roleId: inp.backstageRole, defaultProviderId: deps.defaultProviderId, now: inp.now }), ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx); return cfg;
    }
    if (inp.action === "propose_relationship_evolution") {
      if (!isActiveRootConversation(inp.conversationId, await harness.snapshot(KuloStateDoc, ctx))) throw scheduleAuthorityDenied("协作关系演进提案仅允许在活跃的 Kulo 主会话中生成。");
      const cur = await identityFiles.read("relationship.md");
      const proposal = await harness.commit((tx) => proposeRelationshipEvolutionInTx(tx, { conversationId: inp.conversationId, proposedByEntryId: inp.userEntryId, topicId: "root", currentContent: cur.exists ? cur.content : "", expectedSha256: cur.version.sha256, directoryRevision: cur.version.directoryRevision, facts: inp.facts ?? [], proposedContent: inp.proposedContent, summary: inp.summary ?? "更新长期已确认协作偏好", now: inp.now }), ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
      return { proposal, unifiedDiff: proposal.unifiedDiff, confirmToken: proposal.confirmToken, requiresUserConfirmation: true };
    }
    if (inp.action === "confirm_relationship_evolution") return applyConfirmedRelationshipEvolution(harness, identityFiles, { proposalId: inp.proposalId ?? "", conversationId: inp.conversationId, confirmedByEntryId: inp.userEntryId ?? 0, expectedPayloadHash: inp.expectedPayloadHash, confirmToken: inp.confirmToken, stateDir, now: inp.now }, ctx);
    if (inp.action === "reconfirm_restored_goal") {
      const res = await harness.commit((tx) => reconfirmRestoredGoalInTx(tx, { goalId: inp.goalId ?? "", confirmedByEntryId: inp.userEntryId ?? 0, resumeCheckBackDueAt: inp.resumeCheckBackDueAt, isSourceLive: deps.isSourceLive, now: inp.now }), ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx); await checkBackRuntime.onScheduleChanged(ctx);
      void deps.reconcileOwnerWakes?.(BG).catch(() => {});
      return res;
    }
    if (inp.action === "create_wave_plan") {
      const plan = await harness.commit(async (tx) => {
        const [st, sa, cont] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc), tx.doc(WorkContinuityDoc)]);
        const caller = resolveScheduleCallerFromState(st, { conversationId: inp.conversationId, isAutomaticTurn: Boolean(inp.automaticTurn) });
        if (caller.isWorker || caller.isAutomaticTurn || isActiveSettingsConversation(inp.conversationId, sa)) throw scheduleAuthorityDenied();
        const goal = cont.goals[inp.goalId ?? ""];
        if (goal) { assertGoalAuthorityCurrent(goal, { actorId: caller.callerId }); if (!(await isLiveGoalAuthValidInTx(tx, goal, { isSourceLive: deps.isSourceLive }))) throw scheduleAuthorityDenied("目标关联的会话、工单代次或连接器授权已失效。"); }
        return createGoalWavePlanInTx(tx, { goalId: inp.goalId ?? "", authorizedSources: inp.authorizedSources ?? [], waves: inp.waves ?? [], sourceKind: "user_entry", isSourceLive: deps.isSourceLive, now: inp.now });
      }, ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx); return { plan };
    }
    return advanceHubGoalWaveStep({ harness, stateDir, assistantLedger, uploads, redact: redactAsst, isSourceLive: deps.isSourceLive, onScheduleChanged: (c) => checkBackRuntime.onScheduleChanged(c), waveRunner, extVerifier, input: { conversationId: inp.conversationId, automaticTurn: inp.automaticTurn, goalId: inp.goalId ?? "", waveId: inp.waveId ?? "", stepId: inp.stepId ?? "", fallbackSource: inp.fallbackSource, ticketId: inp.ticketId, evidenceIds: inp.evidenceIds, assetIds: inp.assetIds, externalEffectKey: inp.externalEffectKey, now: inp.now }, ctx });
  };

  return {
    backstageHost, handleKuloBackstageWake, executeCoordinatorWake, noteForegroundActivity: (now = Date.now()) => { lastForegroundAt = now; },
    maybeScheduleQuietTending, runQuietSubconsciousPass, explainProactiveWhy: (q, ctx = BG) => harness.commit((tx) => explainProactiveWhyInTx(tx, { ...q, redact: q.redact ?? redactAsst }), ctx),
    reconcileStartup: (o, ctx = BG) => reconcileGoalConvergenceOnStartup(harness, { stateDir, unverifiedReplica: o?.unverifiedReplica, assistantLedger, uploads, redact: redactAsst, isSourceLive: deps.isSourceLive, verifyExternalEffect: o?.verifyExternalEffect ?? extVerifier }, ctx),
    setExternalEffectVerifier: (fn) => { extVerifier = fn ?? ((p) => verifyExternalEffectInHub(harness, p, BG)); }, setWaveStepRunner: (fn) => { waveRunner = fn; }, handleTool,
    close: () => { closed = true; commitObs?.detach(); unsubHighwater(); if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; } },
  };
}
