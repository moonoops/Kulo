import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { AssistantDoc, isAssistantAppActive } from "./assistant-state.js";
import {
  buildBackstageSystemPrompt, classifyInferenceError, collectScopedForgottenTerms, collectUsedEvidenceEventIds, collectUsedEvidenceSources,
  hasForgottenHitInEvidence, isEvidenceItemSourceLive, isExternalEvidenceSource, isPrivateHealthEvidence,
  loadBackstageVoiceContext, MAX_EVIDENCE_CHARS, MAX_EVIDENCE_ITEMS, parseBackstageVerdict, resolveEvidenceSourceApp,
  sanitizeBackstageEvidenceItems, scrubBackstageText as scrubText, verifyFetchedSupplementaryItems,
  type BackstageAuthorizedEvidenceRequest, type BackstageAuthorizedEvidenceResult, type BackstageEvidenceItem,
  type BackstageEvidenceQuery, type BackstageSignalCoverage, type BackstageUsedEvidenceSource,
  type BackstageVoiceContext, type ParsedModelVerdict, type TerminalBackstageOutcome,
} from "./backstage-review-evidence.js";
import { getObservedConnectorEpoch, observeAssistantConnectorEpochs, snapshotObservedConnectorEpochs } from "./connector-epochs.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { evaluateProactivePreferencesText, type KuloIdentityFiles } from "./identity-files.js";
import { installedGrantKey } from "./installed-model.js";
import { findMatchingForgottenTerm, relationshipForModel, stripAllForgottenTermsFromMarkdown } from "./personality.js";
import { PersonalityDoc } from "./personality-doc.js";
import { classifyProactiveTrack, computeProactiveAuthEpoch, enqueuePrivateAttachNextInTx, ProactiveDeliveryDoc, settleProactiveDeliveryInTx, type HandoffDisposition, type ProactiveDeliveryStatus, type ProactiveDeliveryTrack } from "./proactive-delivery.js";
import { KuloSettingsDoc } from "./settings.js";
import { agentSelection, safeBackground } from "./specialist-models.js";
import { KuloStateDoc } from "./state.js";
import { hasPersistedOwnerWakeHandoff, SubconsciousTendingDoc, type SubconsciousRuntimeMode } from "./subconscious-tending.js";
import { ensureWorkContinuityState, isCommitmentOwed, preserveCommitmentsOwedInDoc, resolveGoalInContinuityDoc, WorkContinuityDoc } from "./work-continuity-doc.js";
import { WorkHandoffDoc } from "./work-handoff.js";
import { ZERO_TOOL_THINKING_HEADROOM_TOKENS } from "./zero-tool-thinking.js";

export {
  buildBackstageSystemPrompt, isPrivateHealthEvidence, loadBackstageVoiceContext, observeAssistantConnectorEpochs, sanitizeBackstageEvidenceItems,
  type BackstageAuthorizedEvidenceRequest, type BackstageAuthorizedEvidenceResult, type BackstageEvidenceItem,
  type BackstageEvidenceQuery, type BackstageSignalCoverage, type BackstageUsedEvidenceSource, type BackstageVoiceContext, type TerminalBackstageOutcome,
};
export const DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP = 4, BACKSTAGE_THINKING_HEADROOM_TOKENS = ZERO_TOOL_THINKING_HEADROOM_TOKENS, BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS = 60_000;
const MAX_BUCKETS = 32, MAX_FINGERPRINTS = 256;

export type BackstageReviewTaskStatus = "in_flight" | "retry_pending" | "settled";
export interface BackstageReviewTaskRecord {
  candidateKey: string; fingerprint: string; track: ProactiveDeliveryTrack; status: BackstageReviewTaskStatus;
  wakeId?: string; topicId: string; conversationId: number; goalId?: string; deliveryRecordKey?: string;
  lastOutcome?: TerminalBackstageOutcome; lastDisposition?: HandoffDisposition; outcomeReason?: string;
  draftText?: string; whyEvidence?: string; whyDelivery?: string;
  usedEvidenceSources?: BackstageUsedEvidenceSource[]; usedEvidenceEventIds?: string[];
  retryable: boolean; attempts: number; updatedAt: number;
}
export interface BackstageSubscriptionGrant { consent?: "granted" | "declined"; bindingKey?: string; providerId?: string; modelId?: string; clientId?: string; revision: number; updatedAt: number }
export interface BackstageDirectApiGrant { consent?: "granted" | "declined"; providerId?: string; modelId?: string; revision: number; updatedAt: number }
export interface BackstageDailyUsageBucket { dayKey: string; unrequestedCalls: number; requestedCalls: number; llmCalls: number; meteredInputTokens: number; meteredOutputTokens: number; meteredThinkingHeadroomTokens: number; meteredTotalTokens: number; subscriptionCalls: number; unknownUsageCalls: number; zeroDeltaSkips: number; updatedAt: number }
export interface BackstageBudgetDurableState { revision: number; dailyCapUnrequested: number; subscriptionGrant?: BackstageSubscriptionGrant; directApiGrant?: BackstageDirectApiGrant; buckets: Record<string, BackstageDailyUsageBucket>; lastInputFingerprints: Record<string, string>; reviewTasks?: Record<string, BackstageReviewTaskRecord> }
export const BackstageBudgetDoc = defineDoc<BackstageBudgetDurableState & JsonObject>({
  kind: "kulo.backstage_budget", version: 1, scope: "session", checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
  initial: () => ({ revision: 0, dailyCapUnrequested: DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP, buckets: {}, lastInputFingerprints: {}, reviewTasks: {} }) as unknown as BackstageBudgetDurableState & JsonObject,
});

export interface BackstageReviewHost {
  harness: Harness; ambient: AmbientModelService; identityFiles?: KuloIdentityFiles; defaultProviderId?: string;
  getIdentityDir?: () => string; getAgentName?: () => string; getUserName?: () => string | undefined; getLanguage?: () => P.KuloLanguage | undefined;
  redact?: (text: string) => string; now?: () => number; timezone?: () => string | undefined;
  isForegroundBusy?: () => boolean | Promise<boolean>; isConnectorEnabled?: (sourceApp: string) => boolean | Promise<boolean>;
  fetchAuthorizedEvidence?: (req: BackstageAuthorizedEvidenceRequest) => Promise<BackstageAuthorizedEvidenceResult>;
  subscriptionGrant?: Pick<BackstageSubscriptionGrant, "consent" | "bindingKey" | "providerId" | "modelId" | "clientId">;
  directApiGrant?: Pick<BackstageDirectApiGrant, "consent" | "providerId" | "modelId">;
}
export interface BackstageReviewInput {
  candidateKey?: string; wakeId?: string; topicId?: string; conversationId?: number; projectId?: string | null; goalId?: string;
  track?: ProactiveDeliveryTrack; requested?: boolean; isCritical?: boolean; kind?: string; sourceApp?: string; sourceLabel?: string;
  title: string; summary: string; events?: ReadonlyArray<BackstageEvidenceItem>; matchedRules?: ReadonlyArray<P.AssistantWatchRule>;
  signalCoverage?: BackstageSignalCoverage; hasEffectiveDelta?: boolean; inputFingerprint?: string; skipIfUnchanged?: boolean;
  preExistingOwed?: boolean; deliveryRecordKey?: string; requireConnectorActive?: boolean; dailyCapUnrequested?: number; maxTokens?: number;
  deferTaskSettleToCaller?: boolean; handoffSettled?: boolean; publicationRef?: string; occurredAt?: number; now?: number; signal?: AbortSignal;
}
export interface BackstageReviewResult {
  outcome: TerminalBackstageOutcome; reviewOutcome: TerminalBackstageOutcome; disposition: HandoffDisposition;
  deliveryStatus: ProactiveDeliveryStatus; draftText?: string; whyEvidence: string; whyDelivery: string;
  outcomeReason?: string; errorCode?: string; retryable?: boolean; llmCalls: number;
  usedEvidencePass: boolean; usedEvidenceSources?: BackstageUsedEvidenceSource[];
  usedEvidenceEventIds?: string[]; discardedStaleResult?: boolean;
}
export interface BackstageWakeBridgeInput extends Omit<BackstageReviewInput, "candidateKey"> { wakeKind?: "assistant_wake" | "main_checkin" | "check_back" | "decision_revision"; candidateKey?: string }
export type BackstageWakeBridgeResult = Omit<BackstageReviewResult, "outcome" | "errorCode">;

export function ensureBackstageBudgetState(doc: BackstageBudgetDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision)) doc.revision = 0;
  const raw = typeof doc.dailyCapUnrequested === "number" && Number.isFinite(doc.dailyCapUnrequested) ? doc.dailyCapUnrequested : DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP;
  doc.dailyCapUnrequested = Math.max(0, Math.min(DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP, Math.trunc(raw)));
  if (!isRecord(doc.buckets)) doc.buckets = {};
  if (!isRecord(doc.lastInputFingerprints)) doc.lastInputFingerprints = {};
  if (!isRecord(doc.reviewTasks)) doc.reviewTasks = {};
}
function recordDigestedFingerprintInDoc(doc: BackstageBudgetDurableState, candKey: string, fingerprint: string): void {
  ensureBackstageBudgetState(doc); doc.lastInputFingerprints[candKey] = fingerprint;
  const fpKeys = Object.keys(doc.lastInputFingerprints); if (fpKeys.length > MAX_FINGERPRINTS) delete doc.lastInputFingerprints[fpKeys[0]!];
}
function upsertReviewTaskInDoc(doc: BackstageBudgetDurableState, rec: BackstageReviewTaskRecord): void {
  ensureBackstageBudgetState(doc); doc.reviewTasks![rec.candidateKey] = rec;
  const all = Object.values(doc.reviewTasks!);
  if (all.length > MAX_FINGERPRINTS) all.filter((t) => t.status === "settled").sort((a, b) => a.updatedAt - b.updatedAt).slice(0, Math.max(0, all.length - MAX_FINGERPRINTS)).forEach((t) => delete doc.reviewTasks![t.candidateKey]);
}
export async function settleBackstageReviewTaskInTx(tx: Tx, opts: { candidateKey: string; fingerprint?: string; publicationRef?: string; outcomeReason?: string; now?: number }): Promise<boolean> {
  const doc = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(doc);
  const cur = doc.reviewTasks?.[opts.candidateKey], fp = opts.fingerprint?.trim() || cur?.fingerprint;
  if (!cur && !fp) return false;
  if (cur) {
    Object.assign(cur, { status: "settled" as const, retryable: false, outcomeReason: opts.outcomeReason ?? (opts.publicationRef ? "published" : cur.outcomeReason), updatedAt: opts.now ?? Date.now() });
    delete cur.draftText; delete cur.whyEvidence; delete cur.whyDelivery;
  }
  if (fp) recordDigestedFingerprintInDoc(doc, opts.candidateKey, fp);
  doc.revision++; return true;
}
export function hasInFlightBackstageReview(budgetDoc: Readonly<Pick<BackstageBudgetDurableState, "reviewTasks">> | undefined, keyOrWakeId?: string, nowMs = Date.now(), leaseMs = BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS): boolean {
  const tasks = budgetDoc?.reviewTasks, needle = keyOrWakeId?.trim();
  return Boolean(tasks && isRecord(tasks) && Object.values(tasks).some((t) => Boolean(t && t.status === "in_flight" && (typeof t.updatedAt !== "number" || !Number.isFinite(t.updatedAt) || nowMs - t.updatedAt < leaseMs) && (!needle || t.candidateKey === needle || t.wakeId === needle || t.deliveryRecordKey === needle))));
}
export function formatBackstageDayKey(nowMs: number, timezone?: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: timezone?.trim() || undefined }).formatToParts(nowMs);
    const y = parts.find((p) => p.type === "year")?.value, m = parts.find((p) => p.type === "month")?.value, d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { /* fallback UTC */ }
  return new Date(nowMs).toISOString().slice(0, 10);
}
function getOrCreateDailyBucket(doc: BackstageBudgetDurableState, dayKey: string, now: number): BackstageDailyUsageBucket {
  ensureBackstageBudgetState(doc);
  if (!doc.buckets[dayKey]) {
    doc.buckets[dayKey] = { dayKey, unrequestedCalls: 0, requestedCalls: 0, llmCalls: 0, meteredInputTokens: 0, meteredOutputTokens: 0, meteredThinkingHeadroomTokens: 0, meteredTotalTokens: 0, subscriptionCalls: 0, unknownUsageCalls: 0, zeroDeltaSkips: 0, updatedAt: now };
    for (const k of Object.keys(doc.buckets).sort().slice(0, Math.max(0, Object.keys(doc.buckets).length - MAX_BUCKETS))) delete doc.buckets[k];
  }
  return doc.buckets[dayKey]!;
}

export async function grantBackstageSubscriptionInTx(tx: Tx, opts: { consent: "granted" | "declined"; roleId?: "kulo" | "orchestrator"; now?: number }): Promise<BackstageSubscriptionGrant> {
  const [budget, state, settings] = await Promise.all([tx.doc(BackstageBudgetDoc), tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc)]);
  ensureBackstageBudgetState(budget);
  const now = opts.now ?? Date.now(), revision = (budget.subscriptionGrant?.revision ?? 0) + 1;
  if (opts.consent === "declined") { const declined: BackstageSubscriptionGrant = { consent: "declined", revision, updatedAt: now }; budget.subscriptionGrant = declined; budget.revision++; return declined; }
  const mb = agentSelection(state, settings, opts.roleId ?? "kulo")?.mainBrain;
  if (!mb || (mb.provider !== "acp:antigravity" && mb.provider !== "acp:pi")) throw new KuloHttpError(409, "backstage_subscription_unavailable", "请先为 Kulo 选择已验证的 Antigravity 或 Pi 主脑型号。");
  const bindingKey = installedGrantKey(settings.externalClients, mb);
  if (!bindingKey) throw new KuloHttpError(409, "backstage_subscription_unavailable", "无法为当前订阅客户端生成有效的绑定凭据。");
  const granted: BackstageSubscriptionGrant = compact({ consent: "granted" as const, bindingKey, providerId: mb.provider, modelId: mb.modelId, clientId: mb.clientId, revision, updatedAt: now });
  budget.subscriptionGrant = granted; budget.revision++; return granted;
}
export const revokeBackstageSubscriptionInTx = (tx: Tx, opts?: { roleId?: "kulo" | "orchestrator"; now?: number }): Promise<BackstageSubscriptionGrant> =>
  grantBackstageSubscriptionInTx(tx, { consent: "declined", roleId: opts?.roleId, now: opts?.now });

export async function grantBackstageDirectApiInTx(tx: Tx, opts: { consent: "granted" | "declined"; providerId?: string; modelId?: string; roleId?: "kulo" | "orchestrator"; defaultProviderId?: string; now?: number }): Promise<BackstageDirectApiGrant> {
  const [budget, state, settings] = await Promise.all([tx.doc(BackstageBudgetDoc), tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc)]);
  ensureBackstageBudgetState(budget);
  const now = opts.now ?? Date.now(), revision = (budget.directApiGrant?.revision ?? 0) + 1;
  if (opts.consent === "declined") { const declined: BackstageDirectApiGrant = { consent: "declined", revision, updatedAt: now }; budget.directApiGrant = declined; budget.revision++; return declined; }
  const choice = agentSelection(state, settings, opts.roleId ?? "kulo");
  const providerId = opts.providerId?.trim() || choice?.defaultProvider?.trim() || opts.defaultProviderId?.trim() || "kulo-gateway", modelId = opts.modelId?.trim() || choice?.defaultModel?.trim();
  if (!modelId) throw new KuloHttpError(409, "assistant_model_unavailable", "请先为 Kulo 配置有效的直连模型后再授予费用权限。");
  const granted: BackstageDirectApiGrant = { consent: "granted", providerId, modelId, revision, updatedAt: now };
  budget.directApiGrant = granted; budget.revision++; return granted;
}
export const revokeBackstageDirectApiInTx = (tx: Tx, opts?: { roleId?: "kulo" | "orchestrator"; now?: number }): Promise<BackstageDirectApiGrant> =>
  grantBackstageDirectApiInTx(tx, { consent: "declined", roleId: opts?.roleId, now: opts?.now });

export function verifyBackstageSubscriptionGrant(opts: {
  mainBrain: P.MainBrainConfig; externalClients: Readonly<Record<string, P.ExternalClientConnection>> | undefined;
  grant: Pick<BackstageSubscriptionGrant, "consent" | "bindingKey" | "providerId" | "modelId" | "clientId"> | undefined;
  ambient: Pick<AmbientModelService, "requireInstalled">;
}): string {
  const { mainBrain: mb, externalClients, grant, ambient } = opts;
  if (mb.provider !== "acp:antigravity" && mb.provider !== "acp:pi") throw new KuloHttpError(409, "backstage_provider_unsupported", "当前外置主脑不支持无会话零工具幕后短推理。");
  const liveKey = installedGrantKey(externalClients, mb);
  if (!liveKey) throw new KuloHttpError(409, "assistant_model_unavailable", "所选订阅主脑客户端或型号不可用。");
  if (!grant || grant.consent !== "granted" || !grant.bindingKey) throw new KuloHttpError(409, "backstage_subscription_consent_required", "调用订阅主脑进行幕后推理前必须完成显式授权。");
  if (grant.bindingKey !== liveKey || (grant.providerId !== undefined && grant.providerId !== mb.provider)
      || (grant.clientId !== undefined && grant.clientId !== mb.clientId) || (grant.modelId !== undefined && grant.modelId !== mb.modelId)) {
    throw new KuloHttpError(409, "backstage_subscription_binding_drifted", "订阅主脑的模型、设备或验证状态已变更，请重新授权。");
  }
  if (ambient.requireInstalled(mb, "backstage_review").key !== liveKey) throw new KuloHttpError(409, "backstage_subscription_binding_drifted", "订阅主脑绑定校验不一致，已阻断幕后调用。");
  return liveKey;
}

export type BackstageExecutionRoute = "subscription_main_brain" | "direct_main_brain" | "local_ambient" | "kulo_provider_background";
interface BackstageAuthInspection {
  authorized: boolean; route?: BackstageExecutionRoute; errorCode?: string; message?: string;
  mainBrain?: P.MainBrainConfig; subscriptionKey?: string; defaultProvider?: string; defaultModel?: string;
  localModelId?: string; thinkingLevel?: P.ThinkingEffort;
}
const isLocalBgMode = (m: unknown): boolean => m === "local-managed" || m === "local";

async function inspectBackstageInferenceAuthorization(
  host: BackstageReviewHost, budgetDoc?: Readonly<BackstageBudgetDurableState>, tendingDoc?: Readonly<{ mode?: SubconsciousRuntimeMode }>,
): Promise<BackstageAuthInspection> {
  observeAssistantConnectorEpochs(host.harness);
  const [stateSnap, settingsSnap, liveBudget, liveTending, asstSnap, ambientStatus] = await Promise.all([
    host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(KuloSettingsDoc, BG),
    budgetDoc !== undefined ? Promise.resolve(budgetDoc) : host.harness.snapshot(BackstageBudgetDoc, BG),
    tendingDoc !== undefined ? Promise.resolve(tendingDoc) : host.harness.snapshot(SubconsciousTendingDoc, BG),
    host.harness.snapshot(AssistantDoc, BG),
    typeof host.ambient.status === "function" ? host.ambient.status().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  if (asstSnap) observeAssistantConnectorEpochs(host.harness, asstSnap);
  const shadowDeny = (): BackstageAuthInspection => ({
    authorized: false, errorCode: "backstage_shadow_mode",
    message: "潜意识与幕后审议当前处于影子静默模式（shadow），未开启主动运行（active），禁止发起模型调用。",
  });
  const choice = stateSnap && settingsSnap ? agentSelection(stateSnap, settingsSnap, "kulo") : undefined, mb = choice?.mainBrain;
  if (mb) {
    const persistedSub = host.subscriptionGrant ?? liveBudget?.subscriptionGrant ?? (asstSnap?.backgroundModel.mode === "kulo-provider" && asstSnap.backgroundModel.providerId === mb.provider && asstSnap.backgroundModel.consent === "granted" ? asstSnap.backgroundModel : undefined);
    try {
      const subscriptionKey = verifyBackstageSubscriptionGrant({ mainBrain: mb, externalClients: settingsSnap?.externalClients, grant: persistedSub, ambient: host.ambient });
      return liveTending?.mode === "active" ? { authorized: true, route: "subscription_main_brain", mainBrain: mb, subscriptionKey } : shadowDeny();
    } catch (err) {
      const code = asRecord(err)?.code;
      return { authorized: false, errorCode: typeof code === "string" ? code : "backstage_model_ungranted", message: err instanceof Error ? err.message : "幕后订阅推理未获显式授权" };
    }
  }
  const subAsDirect = liveBudget?.subscriptionGrant && !liveBudget.subscriptionGrant.clientId && !liveBudget.subscriptionGrant.providerId?.startsWith("acp:") ? liveBudget.subscriptionGrant : undefined;
  const directGrant = host.directApiGrant ?? liveBudget?.directApiGrant ?? subAsDirect;
  const bg = asstSnap?.backgroundModel;
  if (directGrant?.consent === "declined" || bg?.consent === "declined") {
    return { authorized: false, errorCode: "backstage_model_declined", message: "后台模型或幕后直连推理授权已被拒绝" };
  }
  const mainModelId = choice?.defaultModel?.trim(), mainProviderId = choice?.defaultProvider?.trim() || host.defaultProviderId || "kulo-gateway";
  const directGrantReady = Boolean(mainModelId && directGrant?.consent === "granted" && directGrant.providerId === mainProviderId && directGrant.modelId === mainModelId && !(directGrant as { clientId?: string }).clientId && !directGrant.providerId.startsWith("acp:"));
  if (directGrantReady) {
    if (typeof host.ambient.requireDirect === "function") {
      try { await host.ambient.requireDirect(mainProviderId, mainModelId!); }
      catch (err) { const code = asRecord(err)?.code; return { authorized: false, errorCode: typeof code === "string" ? code : "assistant_model_unavailable", message: err instanceof Error ? err.message : "模型不可用" }; }
    }
    return liveTending?.mode === "active" ? { authorized: true, route: "direct_main_brain", defaultProvider: mainProviderId, defaultModel: mainModelId!, thinkingLevel: choice?.thinkingLevel } : shadowDeny();
  }
  if (bg && isLocalBgMode(bg.mode)) {
    const localModelId = bg.modelId?.trim() || ambientStatus?.modelId?.trim();
    const localReady = Boolean(localModelId && ambientStatus && isLocalBgMode(ambientStatus.mode) && ambientStatus.running && !ambientStatus.error);
    if (!localReady) return { authorized: false, errorCode: "assistant_model_unavailable", message: ambientStatus?.error || "本机后台模型未就绪或不可用" };
    return liveTending?.mode === "active" ? { authorized: true, route: "local_ambient", localModelId } : shadowDeny();
  }
  if (bg && bg.mode === "kulo-provider") {
    if (bg.consent !== "granted" || P.isMainBrainProviderId(bg.providerId)) {
      return { authorized: false, errorCode: "backstage_model_ungranted", message: "后台模型未完成显式费用授权" };
    }
    const safeBg = settingsSnap ? safeBackground(settingsSnap, bg) : bg;
    const bgProvider = safeBg.mode === "kulo-provider" ? safeBg.providerId?.trim() : undefined, bgModel = safeBg.mode === "kulo-provider" ? safeBg.modelId?.trim() : undefined;
    if (!bgProvider || !bgModel) return { authorized: false, errorCode: "backstage_model_ungranted", message: "后台模型授权绑定已变更，请重新确认" };
    if (ambientStatus && (ambientStatus.mode !== "kulo-provider" || !ambientStatus.running || Boolean(ambientStatus.error))) {
      return { authorized: false, errorCode: "assistant_model_unavailable", message: ambientStatus.error || "已选后台模型不可用" };
    }
    if (typeof host.ambient.requireDirect === "function") {
      try { await host.ambient.requireDirect(bgProvider, bgModel); }
      catch (err) { const code = asRecord(err)?.code; return { authorized: false, errorCode: typeof code === "string" ? code : "assistant_model_unavailable", message: err instanceof Error ? err.message : "后台模型不可用" }; }
    }
    const effort = bgProvider === mainProviderId && bgModel === mainModelId ? choice?.thinkingLevel : undefined;
    return liveTending?.mode === "active" ? { authorized: true, route: "kulo_provider_background", defaultProvider: bgProvider, defaultModel: bgModel, thinkingLevel: effort } : shadowDeny();
  }
  if (!mainModelId) return { authorized: false, errorCode: "assistant_model_unavailable", message: "未配置可用的模型" };
  if (typeof host.ambient.requireDirect === "function") {
    try { await host.ambient.requireDirect(mainProviderId, mainModelId); }
    catch (err) { const code = asRecord(err)?.code; return { authorized: false, errorCode: typeof code === "string" ? code : "assistant_model_unavailable", message: err instanceof Error ? err.message : "模型不可用" }; }
  }
  return { authorized: false, errorCode: "backstage_model_ungranted", message: "后台模型已关闭且未授予当前直连主脑幕后推理费用权限" };
}
export async function isBackstageInferenceAuthorized(host: BackstageReviewHost, budgetDoc?: Readonly<BackstageBudgetDurableState>, tendingDoc?: Readonly<{ mode?: SubconsciousRuntimeMode }>): Promise<boolean> {
  return (await inspectBackstageInferenceAuthorization(host, budgetDoc, tendingDoc)).authorized;
}

interface AuthoritySnapshot { ok: boolean; reason?: string; authEpoch: string; observedEpoch?: string; conversationId: number; topicId: string; connectorWasActive?: boolean; goalGeneration?: number; goalAuthEpoch?: string }

async function captureAuthoritySnapshot(
  host: BackstageReviewHost, input: { topicId: string; conversationId?: number; sourceApp: string; goalId?: string; requireConnectorActive?: boolean },
  pinned?: AuthoritySnapshot, inTx?: Tx, hostConnOverride?: ReadonlyMap<string, boolean>,
): Promise<AuthoritySnapshot> {
  const [asstDoc, stateDoc, continuityDoc] = inTx
    ? await Promise.all([inTx.doc(AssistantDoc), inTx.doc(KuloStateDoc), inTx.doc(WorkContinuityDoc)])
    : await Promise.all([host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(WorkContinuityDoc, BG)]);
  if (asstDoc) observeAssistantConnectorEpochs(host.harness, asstDoc);
  const topic = stateDoc?.topics?.[input.topicId];
  if (input.topicId !== "root" && (!topic || topic.deletedAt !== undefined || topic.archived)) return { ok: false, reason: "topic_revoked", authEpoch: "", conversationId: input.conversationId ?? 0, topicId: input.topicId };
  const conversationId = input.conversationId ?? topic?.conversationId ?? stateDoc?.topics?.root?.conversationId ?? 1;
  const authEpoch = computeProactiveAuthEpoch(asstDoc, stateDoc, input.topicId, input.sourceApp);
  const observedEpoch = isExternalEvidenceSource(input.sourceApp) ? getObservedConnectorEpoch(host.harness, asstDoc, input.sourceApp) : undefined;
  if (pinned && (authEpoch !== pinned.authEpoch || (pinned.observedEpoch !== undefined && observedEpoch !== pinned.observedEpoch))) {
    return { ok: false, reason: "auth_epoch_changed", authEpoch, observedEpoch, conversationId, topicId: input.topicId };
  }
  let connectorWasActive = false;
  if (input.sourceApp) {
    const hostConnOk = hostConnOverride?.has(input.sourceApp) ? Boolean(hostConnOverride.get(input.sourceApp)) : (host.isConnectorEnabled ? await host.isConnectorEnabled(input.sourceApp) : true);
    connectorWasActive = Boolean(asstDoc && isAssistantAppActive(asstDoc, input.sourceApp));
    if (!hostConnOk || (input.requireConnectorActive && !connectorWasActive) || (pinned?.connectorWasActive && !connectorWasActive)) {
      return { ok: false, reason: "connector_disabled", authEpoch, observedEpoch, conversationId, topicId: input.topicId };
    }
    const base = input.sourceApp.includes(":") ? input.sourceApp.split(":")[0]! : input.sourceApp;
    if (pinned && (asstDoc?.mutedApps?.includes(input.sourceApp) || asstDoc?.mutedApps?.includes(base))) return { ok: false, reason: "connector_muted", authEpoch, observedEpoch, conversationId, topicId: input.topicId };
  }
  let goalGeneration: number | undefined, goalAuthEpoch: string | undefined;
  if (input.goalId) {
    const goal = continuityDoc ? resolveGoalInContinuityDoc(continuityDoc, input.goalId) : undefined;
    if (!goal || goal.status === "cancelled") return { ok: false, reason: "goal_cancelled", authEpoch, observedEpoch, conversationId, topicId: input.topicId };
    goalGeneration = goal.generation; goalAuthEpoch = goal.authEpoch;
    if (pinned && (goal.generation !== pinned.goalGeneration || goal.authEpoch !== pinned.goalAuthEpoch)) {
      return { ok: false, reason: "goal_generation_revoked", authEpoch, observedEpoch, conversationId, topicId: input.topicId };
    }
  }
  return compact({ ok: true, authEpoch, observedEpoch, conversationId, topicId: input.topicId, connectorWasActive, goalGeneration, goalAuthEpoch });
}

class BackstageBeforeSendAbort extends Error {
  constructor(readonly kind: "blocked" | "cancelled", readonly reason: string, readonly errorCode?: string, message?: string) {
    super(message ?? reason); this.name = "BackstageBeforeSendAbort";
  }
}

export async function runBackstageReview(host: BackstageReviewHost, input: BackstageReviewInput): Promise<BackstageReviewResult> {
  observeAssistantConnectorEpochs(host.harness);
  const redact = host.redact ?? ((s: string) => s), evalNow = () => host.now?.() ?? Date.now();
  const occurredAt = input.occurredAt ?? input.now, topicId = input.topicId?.trim() || "root", sourceApp = input.sourceApp?.trim() || "";
  const expectedScope = input.projectId ? `project:${input.projectId}` : `topic:${topicId}`;
  const track = input.track ?? classifyProactiveTrack({ matchedRuleCount: input.matchedRules?.length ?? 0, isCritical: input.isCritical, requested: input.requested });
  const baseOwed: ProactiveDeliveryStatus = input.preExistingOwed || track === "requested" ? "owed" : "none";
  let llmCalls = 0, usedEvidencePass = false;
  const fin = (outcome: TerminalBackstageOutcome, disposition: HandoffDisposition, deliveryStatus: ProactiveDeliveryStatus,
    whyEvidence: string, whyDelivery: string, extra?: Partial<BackstageReviewResult>): BackstageReviewResult =>
    compact({ outcome, reviewOutcome: outcome, disposition, deliveryStatus, whyEvidence, whyDelivery, llmCalls, usedEvidencePass, ...extra });

  if (isPrivateHealthEvidence({ sourceApp, sourceLabel: input.sourceLabel, title: input.title, summary: input.summary })) {
    return fin("blocked", "record", baseOwed, "private_health_excluded", "Apple Health 明细禁止进入幕后短推理与草稿", { outcomeReason: "private_health_excluded", retryable: false });
  }
  const authSpec = { topicId, conversationId: input.conversationId, sourceApp, goalId: input.goalId, requireConnectorActive: input.requireConnectorActive };
  const stage1 = await captureAuthoritySnapshot(host, authSpec);
  if (!stage1.ok) return fin("cancelled", "record", "none", "authority_revoked", `发起前撤权或目标取消 (${stage1.reason})`, { outcomeReason: stage1.reason, retryable: false });

  const [budgetSnap0, personalSnap0, asstSnap0, stateSnap0, deliverySnap0, handoffSnap0] = await Promise.all([
    host.harness.snapshot(BackstageBudgetDoc, BG), host.harness.snapshot(PersonalityDoc, BG),
    host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG),
    host.harness.snapshot(ProactiveDeliveryDoc, BG), host.harness.snapshot(WorkHandoffDoc, BG),
  ]);
  if (asstSnap0) observeAssistantConnectorEpochs(host.harness, asstSnap0);
  const initialTerms = collectScopedForgottenTerms(personalSnap0, input.projectId), initialTermNorms = new Set(initialTerms.map((t) => t.normalized || t.term.trim().toLowerCase()));
  const nonHealthEvents = (input.events ?? []).filter((ev) => Boolean(ev && !isPrivateHealthEvidence(ev)));
  const rawBoundEvents = nonHealthEvents.filter((ev) => isEvidenceItemSourceLive(ev, { harness: host.harness, asstDoc: asstSnap0, stateDoc: stateSnap0, topicId, projectId: input.projectId, requireActive: false })).map((ev) => {
    const effSrc = resolveEvidenceSourceApp(ev.sourceApp, ev.accountId);
    return compact({ ...ev, sourceApp: effSrc || undefined, scope: ev.scope ?? expectedScope, authEpoch: ev.authEpoch ?? (isExternalEvidenceSource(effSrc) ? computeProactiveAuthEpoch(asstSnap0, stateSnap0, topicId, effSrc) : undefined), observedEpoch: ev.observedEpoch ?? (isExternalEvidenceSource(effSrc) ? getObservedConnectorEpoch(host.harness, asstSnap0, effSrc) : undefined) });
  });
  if (nonHealthEvents.length > 0 && rawBoundEvents.length !== nonHealthEvents.length) return fin("cancelled", "record", "none", "authority_revoked", "原始事件来源已撤权或越界", { outcomeReason: "event_source_revoked", retryable: false });
  const cleanEvents0 = sanitizeBackstageEvidenceItems(rawBoundEvents, redact, MAX_EVIDENCE_ITEMS, MAX_EVIDENCE_CHARS, initialTerms);
  let signalCoverage: BackstageSignalCoverage = input.signalCoverage ?? "partial";
  const fingerprint = input.inputFingerprint?.trim() || createHash("sha256").update(JSON.stringify([input.title, input.summary, signalCoverage, cleanEvents0.map((e) => [e.id, e.sourceApp, e.summary, e.occurredAt])])).digest("hex").slice(0, 32);
  const candKey = input.candidateKey?.trim() || `${topicId}:${sourceApp || "general"}:${input.goalId ?? input.wakeId ?? input.title.slice(0, 40)}`;
  const markZeroSkip = () => host.harness.commit(async (tx) => { const ts = evalNow(), b = await tx.doc(BackstageBudgetDoc); getOrCreateDailyBucket(b, formatBackstageDayKey(ts, host.timezone?.()), ts).zeroDeltaSkips++; b.revision++; }, BG);
  if (input.hasEffectiveDelta === false) { await markZeroSkip(); return fin("silent_decided", "record", baseOwed, "no_effective_delta", "无有效增量，零模型调用静默跳过", { outcomeReason: "no_effective_delta", retryable: false }); }

  let priorTask = budgetSnap0?.reviewTasks?.[candKey];
  if (priorTask && priorTask.status !== "settled") {
    const pubDone = priorTask.lastOutcome === "publish_requested" && Object.values(deliverySnap0?.records ?? {}).some((r) =>
      r.deliveryStatus === "published" && Boolean(r.publicationRef) && ((input.deliveryRecordKey && r.key === input.deliveryRecordKey) || (priorTask?.deliveryRecordKey && r.key === priorTask.deliveryRecordKey) || (input.wakeId && r.wakeId === input.wakeId) || (priorTask?.wakeId && r.wakeId === priorTask.wakeId)));
    const wakeFwdDone = priorTask.lastDisposition === "wake_owner" && hasPersistedOwnerWakeHandoff(handoffSnap0, candKey, input.wakeId ?? priorTask.wakeId);
    if (pubDone || wakeFwdDone) {
      await host.harness.commit((tx) => settleBackstageReviewTaskInTx(tx, { candidateKey: candKey, fingerprint: priorTask!.fingerprint, now: evalNow() }), BG);
      priorTask = { ...priorTask, status: "settled", retryable: false };
    }
  }

  const priorSettledOk = priorTask?.status === "settled" && priorTask.fingerprint === fingerprint
    && (priorTask.lastOutcome === "silent_decided" || priorTask.lastOutcome === "prepared" || priorTask.lastOutcome === "publish_requested");
  const canSkipDigested = input.skipIfUnchanged !== false && (budgetSnap0?.lastInputFingerprints?.[candKey] === fingerprint || priorSettledOk)
    && priorTask?.status !== "retry_pending" && priorTask?.status !== "in_flight" && priorTask?.lastOutcome !== "blocked" && priorTask?.lastOutcome !== "cancelled";
  if (canSkipDigested) { await markZeroSkip(); return fin("silent_decided", "record", baseOwed, "unchanged_fingerprint", "输入指纹未变化，零模型调用跳过", { outcomeReason: "unchanged_fingerprint", retryable: false }); }

  const saveTask = (doc: BackstageBudgetDurableState, patch: { status: BackstageReviewTaskStatus; retryable: boolean; conversationId?: number; lastOutcome?: TerminalBackstageOutcome; lastDisposition?: HandoffDisposition; outcomeReason?: string; draftText?: string; whyEvidence?: string; whyDelivery?: string; usedEvidenceSources?: BackstageUsedEvidenceSource[]; usedEvidenceEventIds?: string[]; attempts?: number; updatedAt: number }) =>
    upsertReviewTaskInDoc(doc, compact({
      candidateKey: candKey, fingerprint, track, status: patch.status, wakeId: input.wakeId, topicId,
      conversationId: patch.conversationId ?? stage1.conversationId, goalId: input.goalId, deliveryRecordKey: input.deliveryRecordKey,
      lastOutcome: patch.lastOutcome, lastDisposition: patch.lastDisposition, outcomeReason: patch.outcomeReason,
      draftText: patch.draftText, whyEvidence: patch.whyEvidence, whyDelivery: patch.whyDelivery,
      usedEvidenceSources: patch.usedEvidenceSources, usedEvidenceEventIds: patch.usedEvidenceEventIds,
      retryable: patch.retryable, attempts: patch.attempts ?? doc.reviewTasks?.[candKey]?.attempts ?? 1, updatedAt: patch.updatedAt,
    }) as BackstageReviewTaskRecord);

  let sessionSlotCharged = false, chargedDayKey = formatBackstageDayKey(evalNow(), host.timezone?.());
  const persistRetryPending = async (outcome: "failed" | "uncertain", reason: string, refundUnrequestedSlot = false) => {
    const st: ProactiveDeliveryStatus = baseOwed === "owed" ? "owed" : outcome, ts = evalNow();
    await host.harness.commit(async (tx) => {
      const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
      if (refundUnrequestedSlot && sessionSlotCharged && track === "unrequested") { const bk = getOrCreateDailyBucket(b, chargedDayKey, ts); bk.unrequestedCalls = Math.max(0, bk.unrequestedCalls - 1); bk.updatedAt = ts; }
      if (b.lastInputFingerprints[candKey] === fingerprint) delete b.lastInputFingerprints[candKey];
      saveTask(b, { status: "retry_pending", lastOutcome: outcome, lastDisposition: "record", outcomeReason: reason, retryable: true, attempts: b.reviewTasks?.[candKey]?.attempts ?? 0, updatedAt: ts });
      b.revision++;
      if (input.deliveryRecordKey) await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: outcome, disposition: "record", deliveryStatus: st, outcomeReason: reason, now: ts });
    }, BG);
    return st;
  };
  const settleBlockedTask = async (whyEv: string, whyDeliv: string, reason: string, errorCode?: string) => {
    const ts = evalNow(), taskStatus: BackstageReviewTaskStatus = baseOwed === "owed" ? "retry_pending" : "settled";
    await host.harness.commit(async (tx) => {
      const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
      if (b.lastInputFingerprints[candKey] === fingerprint) delete b.lastInputFingerprints[candKey];
      saveTask(b, { status: taskStatus, lastOutcome: "blocked", lastDisposition: "record", outcomeReason: reason, retryable: baseOwed === "owed", updatedAt: ts });
      b.revision++;
      if (input.deliveryRecordKey) await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: "blocked", disposition: "record", deliveryStatus: baseOwed, outcomeReason: reason, now: ts });
    }, BG);
    return fin("blocked", "record", baseOwed, whyEv, whyDeliv, { outcomeReason: reason, errorCode, retryable: false });
  };

  if (input.signal?.aborted || (await host.isForegroundBusy?.())) {
    const reason = input.signal?.aborted ? "aborted" : "foreground_busy_preempted", st = await persistRetryPending("uncertain", reason, false);
    return fin("uncertain", "record", st, "foreground_busy_preempted", "前台繁忙或信号抢占，保留待重试状态", { outcomeReason: reason, retryable: true });
  }

  const authCheck = await inspectBackstageInferenceAuthorization(host);
  if (!authCheck.authorized) {
    const blockCode = authCheck.errorCode ?? "backstage_model_ungranted", blockReason = blockCode === "backstage_shadow_mode" ? "backstage_shadow_mode" : "backstage_model_ungranted";
    const blockMsg = authCheck.message ?? "后台模型未就绪或未获幕后推理授权";
    if (priorTask?.status === "in_flight" || baseOwed === "owed") return settleBlockedTask(blockReason, blockMsg, blockReason, blockCode);
    return fin("blocked", "record", baseOwed, blockReason, blockMsg, { outcomeReason: blockReason, errorCode: blockCode, retryable: false });
  }
  const pinnedRoute = authCheck.route!, mb = authCheck.mainBrain, subscriptionKey = authCheck.subscriptionKey;
  const directProvider = authCheck.defaultProvider || host.defaultProviderId || "kulo-gateway", directModel = authCheck.defaultModel, pinnedLocalModel = authCheck.localModelId;

  const resolveCap = (doc?: Readonly<Pick<BackstageBudgetDurableState, "dailyCapUnrequested">>) =>
    input.dailyCapUnrequested !== undefined ? Math.max(0, Math.min(DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP, Math.trunc(input.dailyCapUnrequested))) : (doc?.dailyCapUnrequested ?? DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP);
  const preAdmit = await host.harness.commit(async (tx) => {
    const doc = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(doc);
    const ts = evalNow(), curDay = formatBackstageDayKey(ts, host.timezone?.()), cap = resolveCap(doc), bucket = getOrCreateDailyBucket(doc, curDay, ts);
    if (track === "unrequested" && bucket.unrequestedCalls >= cap) {
      if (doc.reviewTasks?.[candKey]?.status === "in_flight") { saveTask(doc, { status: "settled", lastOutcome: "blocked", lastDisposition: "record", outcomeReason: "unrequested_daily_cap_reached", retryable: false, updatedAt: ts }); doc.revision++; }
      return { allowed: false as const, cap };
    }
    saveTask(doc, { status: "in_flight", retryable: true, attempts: (doc.reviewTasks?.[candKey]?.attempts ?? 0) + 1, updatedAt: ts });
    doc.revision++; return { allowed: true as const, cap };
  }, BG);
  if (!preAdmit.allowed) return fin("blocked", "record", baseOwed, "unrequested_daily_cap_reached", `今日自发幕后判断已达上限 (${preAdmit.cap}/${preAdmit.cap})`, { outcomeReason: "unrequested_daily_cap_reached", retryable: false });

  let voice = await loadBackstageVoiceContext(host, input.projectId);
  let verifiedSupplementary: BackstageEvidenceItem[] = [];

  const collectHostConnectorMap = async (suppItems: readonly BackstageEvidenceItem[]) => {
    const map = new Map<string, boolean>();
    if (!host.isConnectorEnabled) return map;
    const srcs = new Set<string>();
    if (sourceApp) srcs.add(sourceApp);
    for (const s of [...rawBoundEvents, ...suppItems].map((i) => resolveEvidenceSourceApp(i.sourceApp, i.accountId)).filter(isExternalEvidenceSource)) srcs.add(s);
    for (const s of srcs) map.set(s, Boolean(await host.isConnectorEnabled(s)));
    return map;
  };
  const hasForgottenInPromptOrPayload = (sys: string, usr: string, terms: ReturnType<typeof collectScopedForgottenTerms>) =>
    Boolean(terms.length && (findMatchingForgottenTerm(sys, terms) || stripAllForgottenTermsFromMarkdown(sys, terms).removedLines > 0 || findMatchingForgottenTerm(usr, terms)));

  const verifyLiveInputAuthorityAndTombstones = async (suppItems: readonly BackstageEvidenceItem[], extraTexts: readonly (string | undefined)[]) => {
    const hostConnMap = await collectHostConnectorMap(suppItems);
    const liveStage = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1, undefined, hostConnMap);
    if (!liveStage.ok) throw new BackstageBeforeSendAbort("cancelled", liveStage.reason ?? "authority_revoked");
    const [lAsst, lState, lPersonal, lDeliv] = await Promise.all([host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(PersonalityDoc, BG), host.harness.snapshot(ProactiveDeliveryDoc, BG)]);
    const liveTerms = collectScopedForgottenTerms(lPersonal, input.projectId);
    for (const ev of rawBoundEvents) {
      if (!isEvidenceItemSourceLive(ev, { harness: host.harness, asstDoc: lAsst, stateDoc: lState, topicId, projectId: input.projectId, requireActive: Boolean(input.requireConnectorActive || isAssistantAppActive(asstSnap0, ev.sourceApp ?? "")), hostConnMap })) throw new BackstageBeforeSendAbort("cancelled", "event_source_revoked");
      if (hasForgottenHitInEvidence(ev, liveTerms)) throw new BackstageBeforeSendAbort("cancelled", "forgotten_term_revoked");
    }
    for (const it of suppItems) {
      if (!isEvidenceItemSourceLive(it, { harness: host.harness, asstDoc: lAsst, stateDoc: lState, topicId, projectId: input.projectId, requireActive: true, hostConnMap })) throw new BackstageBeforeSendAbort("cancelled", "evidence_source_revoked");
      if (hasForgottenHitInEvidence(it, liveTerms)) throw new BackstageBeforeSendAbort("cancelled", "forgotten_term_revoked");
    }
    const sitId = input.deliveryRecordKey ? lDeliv?.records?.[input.deliveryRecordKey]?.situationId : undefined, sit = sitId ? lAsst?.situations?.[sitId] : undefined;
    if ([input.title, input.summary, input.sourceLabel, sit?.title, sit?.sourceLabel, ...(input.matchedRules ?? []).flatMap((r) => [r.label, r.condition]), ...extraTexts].some((f) => Boolean(f && findMatchingForgottenTerm(f, liveTerms)))) {
      throw new BackstageBeforeSendAbort("cancelled", "forgotten_term_revoked");
    }
    return { lAsst, lState, liveTerms, hostConnMap };
  };

  const invokeOnce = async (allowEvidencePass: boolean, extraEvidence: readonly BackstageEvidenceItem[] = [], priorTexts: readonly (string | undefined)[] = []) => {
    if (input.signal?.aborted || (await host.isForegroundBusy?.())) throw Object.assign(new Error("Foreground preempted"), { name: "AbortError" });
    voice = await loadBackstageVoiceContext(host, input.projectId);
    const { liveTerms } = await verifyLiveInputAuthorityAndTombstones(extraEvidence, priorTexts);
    voice = { ...voice, forgottenTerms: liveTerms };
    const liveCleanEvents = sanitizeBackstageEvidenceItems(rawBoundEvents, redact, MAX_EVIDENCE_ITEMS, MAX_EVIDENCE_CHARS, liveTerms);
    const liveCleanSupp = extraEvidence.length ? sanitizeBackstageEvidenceItems(extraEvidence, redact, MAX_EVIDENCE_ITEMS, MAX_EVIDENCE_CHARS, liveTerms) : [];
    const cleanTitle = scrubText(relationshipForModel(input.title, liveTerms), redact, 240), cleanSummary = scrubText(relationshipForModel(input.summary, liveTerms), redact, 1_600);
    const systemPrompt = buildBackstageSystemPrompt({ voice, signalCoverage, allowEvidencePass, track });
    const userPayload = JSON.stringify(compact({
      wakeId: input.wakeId, topicId, goalId: input.goalId, track, signalCoverage, occurredAt, title: cleanTitle, summary: cleanSummary,
      matchedRules: input.matchedRules?.map((r) => ({ id: r.id, label: scrubText(r.label, redact, 80), condition: r.condition ? scrubText(r.condition, redact, 160) : undefined })),
      events: liveCleanEvents, supplementaryEvidence: liveCleanSupp.length ? liveCleanSupp : undefined,
    }));
    let callTokens: number | undefined, countedThisInvoke = false, invokeDayKey = formatBackstageDayKey(evalNow(), host.timezone?.());
    const maxTokens = input.maxTokens ?? 900;

    const assertLiveRouteMatches = (liveModelAuth: BackstageAuthInspection) => {
      if (!liveModelAuth.authorized || liveModelAuth.route !== pinnedRoute) {
        const errCode = liveModelAuth.errorCode ?? (pinnedRoute === "subscription_main_brain" ? "backstage_subscription_binding_drifted" : "backstage_model_ungranted");
        throw new BackstageBeforeSendAbort("blocked", errCode, errCode, liveModelAuth.message ?? "幕后推理授权路由在发送前已变更");
      }
      if (pinnedRoute === "subscription_main_brain") {
        if (!mb || !liveModelAuth.mainBrain || liveModelAuth.subscriptionKey !== subscriptionKey || liveModelAuth.mainBrain.provider !== mb.provider || liveModelAuth.mainBrain.modelId !== mb.modelId || liveModelAuth.mainBrain.clientId !== mb.clientId) {
          throw new BackstageBeforeSendAbort("blocked", "backstage_subscription_binding_drifted", "backstage_subscription_binding_drifted", "幕后订阅主脑绑定在发送前已变更");
        }
      } else if (pinnedRoute === "local_ambient") {
        if (liveModelAuth.localModelId !== pinnedLocalModel) {
          throw new BackstageBeforeSendAbort("blocked", "backstage_model_ungranted", "backstage_model_ungranted", "本机后台模型绑定在发送前已变更");
        }
      } else if (liveModelAuth.defaultProvider !== directProvider || liveModelAuth.defaultModel !== directModel) {
        throw new BackstageBeforeSendAbort("blocked", "backstage_model_ungranted", "backstage_model_ungranted", "幕后直连模型绑定在发送前已变更");
      }
    };
    const verifyPreWireGates = async () => {
      if (input.signal?.aborted || (await host.isForegroundBusy?.())) throw Object.assign(new Error("Foreground preempted"), { name: "AbortError" });
      assertLiveRouteMatches(await inspectBackstageInferenceAuthorization(host));
      const { liveTerms: sendTerms, hostConnMap } = await verifyLiveInputAuthorityAndTombstones(extraEvidence, priorTexts);
      if (hasForgottenInPromptOrPayload(systemPrompt, userPayload, sendTerms)) {
        throw new BackstageBeforeSendAbort("cancelled", "forgotten_term_revoked");
      }
      return hostConnMap;
    };
    const beforeSend = async () => {
      await verifyPreWireGates();
      if (!countedThisInvoke && track === "unrequested" && !sessionSlotCharged) {
        const preBudget = await host.harness.snapshot(BackstageBudgetDoc, BG), preDay = formatBackstageDayKey(evalNow(), host.timezone?.()), cap = resolveCap(preBudget);
        if ((preBudget?.buckets?.[preDay]?.unrequestedCalls ?? 0) >= cap) throw new BackstageBeforeSendAbort("blocked", "unrequested_daily_cap_reached", "unrequested_daily_cap_reached", `今日自发幕后判断已达上限 (${cap}/${cap})`);
      }
    };
    const onWireSend = async () => {
      const wireConnMap = await verifyPreWireGates();
      if (countedThisInvoke) return;
      const admitAtWire = await host.harness.commit(async (tx) => {
        const [doc, tending, txPersonal, txAsst, txState, txSettings, , txDeliv] = await Promise.all([
          tx.doc(BackstageBudgetDoc), tx.doc(SubconsciousTendingDoc), tx.doc(PersonalityDoc),
          tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc), tx.doc(WorkContinuityDoc), tx.doc(ProactiveDeliveryDoc),
        ]);
        const wireNow = evalNow(), liveDayKey = formatBackstageDayKey(wireNow, host.timezone?.());
        ensureBackstageBudgetState(doc);
        const liveStage = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1, tx, wireConnMap);
        if (!liveStage.ok) return { ok: false as const, kind: "cancelled" as const, reason: liveStage.reason ?? "authority_revoked" };
        for (const ev of rawBoundEvents) {
          if (!isEvidenceItemSourceLive(ev, { harness: host.harness, asstDoc: txAsst, stateDoc: txState, topicId, projectId: input.projectId, requireActive: Boolean(input.requireConnectorActive || isAssistantAppActive(asstSnap0, ev.sourceApp ?? "")), hostConnMap: wireConnMap })) {
            return { ok: false as const, kind: "cancelled" as const, reason: "event_source_revoked" };
          }
        }
        for (const it of extraEvidence) {
          if (!isEvidenceItemSourceLive(it, { harness: host.harness, asstDoc: txAsst, stateDoc: txState, topicId, projectId: input.projectId, requireActive: true, hostConnMap: wireConnMap })) {
            return { ok: false as const, kind: "cancelled" as const, reason: "evidence_source_revoked" };
          }
        }
        const txTerms = collectScopedForgottenTerms(txPersonal, input.projectId);
        if (txTerms.length > 0) {
          const sitId = input.deliveryRecordKey ? txDeliv.records?.[input.deliveryRecordKey]?.situationId : undefined, sit = sitId ? txAsst.situations?.[sitId] : undefined;
          const inputHit = rawBoundEvents.some((ev) => hasForgottenHitInEvidence(ev, txTerms))
            || extraEvidence.some((it) => hasForgottenHitInEvidence(it, txTerms))
            || [input.title, input.summary, input.sourceLabel, sit?.title, sit?.sourceLabel, ...(input.matchedRules ?? []).flatMap((r) => [r.label, r.condition]), ...priorTexts].some((f) => Boolean(f && findMatchingForgottenTerm(f, txTerms)));
          if (inputHit || hasForgottenInPromptOrPayload(systemPrompt, userPayload, txTerms)) {
            return { ok: false as const, kind: "cancelled" as const, reason: "forgotten_term_revoked" };
          }
        }
        if (tending.mode !== "active") {
          return { ok: false as const, kind: "blocked" as const, reason: "backstage_shadow_mode", errorCode: "backstage_shadow_mode", message: "潜意识与幕后审议已切换为影子模式，已阻断发送" };
        }
        const txChoice = agentSelection(txState, txSettings, "kulo"), txMb = txChoice?.mainBrain, txBg = txAsst.backgroundModel;
        const txSubAsDirect = doc.subscriptionGrant && !doc.subscriptionGrant.clientId && !doc.subscriptionGrant.providerId?.startsWith("acp:") ? doc.subscriptionGrant : undefined;
        const txDirectGrant = host.directApiGrant ?? doc.directApiGrant ?? txSubAsDirect;
        if (pinnedRoute === "subscription_main_brain") {
          const pSub = host.subscriptionGrant ?? doc.subscriptionGrant ?? (txBg.mode === "kulo-provider" && txBg.providerId === mb?.provider && txBg.consent === "granted" ? txBg : undefined);
          try {
            if (!mb || !txMb || txMb.provider !== mb.provider || txMb.modelId !== mb.modelId || txMb.clientId !== mb.clientId || verifyBackstageSubscriptionGrant({ mainBrain: txMb, externalClients: txSettings.externalClients, grant: pSub, ambient: host.ambient }) !== subscriptionKey) {
              return { ok: false as const, kind: "blocked" as const, reason: "backstage_subscription_binding_drifted", errorCode: "backstage_subscription_binding_drifted", message: "幕后订阅主脑绑定在发送前已变更" };
            }
          } catch (err) {
            const c = typeof asRecord(err)?.code === "string" ? String(asRecord(err)!.code) : "backstage_subscription_binding_drifted";
            return { ok: false as const, kind: "blocked" as const, reason: c, errorCode: c, message: err instanceof Error ? err.message : c };
          }
        } else if (txDirectGrant?.consent === "declined" || txBg.consent === "declined") {
          return { ok: false as const, kind: "blocked" as const, reason: "backstage_model_declined", errorCode: "backstage_model_declined", message: "后台模型或幕后直连推理授权已被拒绝" };
        } else if (pinnedRoute === "direct_main_brain") {
          const pProv = txChoice?.defaultProvider?.trim() || host.defaultProviderId || "kulo-gateway", pMod = txChoice?.defaultModel?.trim();
          if (txMb || pProv !== directProvider || pMod !== directModel || txDirectGrant?.consent !== "granted" || txDirectGrant.providerId !== directProvider || txDirectGrant.modelId !== directModel) {
            return { ok: false as const, kind: "blocked" as const, reason: "backstage_model_ungranted", errorCode: "backstage_model_ungranted", message: "幕后直连主脑授权在发送前已变更" };
          }
        } else if (pinnedRoute === "local_ambient") {
          if (txMb || !isLocalBgMode(txBg.mode) || (txBg.modelId?.trim() || pinnedLocalModel) !== pinnedLocalModel) {
            return { ok: false as const, kind: "blocked" as const, reason: "backstage_model_ungranted", errorCode: "backstage_model_ungranted", message: "本机后台模型状态在发送前已变更" };
          }
        } else if (txMb || txBg.mode !== "kulo-provider" || txBg.consent !== "granted" || safeBackground(txSettings, txBg).mode !== "kulo-provider" || txBg.providerId?.trim() !== directProvider || txBg.modelId?.trim() !== directModel) {
          return { ok: false as const, kind: "blocked" as const, reason: "backstage_model_ungranted", errorCode: "backstage_model_ungranted", message: "后台模型授权在发送前已变更" };
        }
        const cap = resolveCap(doc), bucket = getOrCreateDailyBucket(doc, liveDayKey, wireNow);
        const needsSlotCharge = !sessionSlotCharged || (track === "unrequested" && chargedDayKey !== liveDayKey);
        if (needsSlotCharge) {
          if (track === "unrequested" && bucket.unrequestedCalls >= cap) {
            return { ok: false as const, kind: "blocked" as const, reason: "unrequested_daily_cap_reached", errorCode: "unrequested_daily_cap_reached", message: `今日自发幕后判断已达上限 (${cap}/${cap})` };
          }
          if (track === "unrequested") bucket.unrequestedCalls++; else bucket.requestedCalls++;
          bucket.updatedAt = wireNow; doc.revision++;
        }
        if (doc.reviewTasks?.[candKey]?.status === "in_flight") doc.reviewTasks[candKey]!.updatedAt = Math.max(doc.reviewTasks[candKey]!.updatedAt, wireNow);
        return { ok: true as const, liveDayKey, chargedSlot: needsSlotCharge };
      }, BG);
      if (!admitAtWire.ok) throw new BackstageBeforeSendAbort(admitAtWire.kind, admitAtWire.reason, admitAtWire.errorCode, admitAtWire.message);
      invokeDayKey = admitAtWire.liveDayKey;
      if (admitAtWire.chargedSlot) { sessionSlotCharged = true; chargedDayKey = admitAtWire.liveDayKey; }
      countedThisInvoke = true; llmCalls++;
    };

    const raw = pinnedRoute === "subscription_main_brain"
      ? await host.ambient.completeInstalled(mb!, subscriptionKey!, { purpose: "backstage_review", systemPrompt, userContent: userPayload, maxTokens, signal: input.signal, beforeSend, onWireSend, onUsage: (t) => { callTokens = t; } })
      : pinnedRoute === "local_ambient"
        ? await host.ambient.completeZeroToolJson({ purpose: "backstage_review", systemPrompt, userContent: userPayload, maxTokens, signal: input.signal, preferMainModel: false, localOnly: true, allowCloudFallback: false, beforeSend, onWireSend, onUsage: (t) => { callTokens = t; } })
        : await host.ambient.completeBoundText(directProvider, directModel!, { purpose: "backstage_review", thinkingLevel: authCheck.thinkingLevel, systemPrompt, userContent: userPayload, maxTokens, signal: input.signal, beforeSend, onWireSend, onUsage: (t) => { callTokens = t; } });
    if (!countedThisInvoke) await onWireSend();
    const estIn = Math.ceil((systemPrompt.length + userPayload.length) / 4), estOut = Math.ceil(raw.length / 4);
    const headroom = pinnedRoute === "local_ambient" ? 0 : (!mb || mb.thinkingLevel !== "off" ? BACKSTAGE_THINKING_HEADROOM_TOKENS : 0);
    await host.harness.commit(async (tx) => {
      const ts = evalNow(), b = await tx.doc(BackstageBudgetDoc), bucket = getOrCreateDailyBucket(b, invokeDayKey, ts);
      bucket.llmCalls++; if (pinnedRoute === "subscription_main_brain") bucket.subscriptionCalls++;
      if (typeof callTokens === "number" && callTokens > 0) {
        bucket.meteredInputTokens += estIn; bucket.meteredOutputTokens += estOut;
        bucket.meteredThinkingHeadroomTokens += headroom; bucket.meteredTotalTokens += callTokens + headroom;
      } else { bucket.unknownUsageCalls++; bucket.meteredThinkingHeadroomTokens += headroom; }
      bucket.updatedAt = ts; b.revision++;
    }, BG);
    return raw;
  };

  const settleFailure = async (outcome: "failed" | "uncertain", reason: string, errorCode?: string) => {
    const st = await persistRetryPending(outcome, reason, llmCalls === 0);
    return fin(outcome, "record", st, reason, "幕后短推理异常，严禁冒充静默并保留既有交付义务", { outcomeReason: reason, errorCode, retryable: true });
  };
  const settleCancelled = async (reason: string, discarded: boolean) => {
    const ts = evalNow();
    await host.harness.commit(async (tx) => {
      const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
      if (b.lastInputFingerprints[candKey] === fingerprint) delete b.lastInputFingerprints[candKey];
      saveTask(b, { status: "settled", lastOutcome: "cancelled", lastDisposition: "record", outcomeReason: reason, retryable: false, updatedAt: ts });
      b.revision++;
      if (input.deliveryRecordKey) await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: reason, now: ts });
    }, BG);
    return fin("cancelled", "record", "none", "cancelled_mid_flight", `中途撤权或目标取消 (${reason})，已废弃在途结果`, { outcomeReason: reason, retryable: false, discardedStaleResult: discarded || undefined });
  };

  let verdict: ParsedModelVerdict;
  try {
    verdict = parseBackstageVerdict(await invokeOnce(Boolean(host.fetchAuthorizedEvidence)), { allowEvidencePass: Boolean(host.fetchAuthorizedEvidence), redact, forgottenTerms: voice.forgottenTerms });
  } catch (err) {
    if (err instanceof BackstageBeforeSendAbort) return err.kind === "blocked" ? settleBlockedTask(err.reason, err.message, err.reason, err.errorCode) : settleCancelled(err.reason, llmCalls > 0);
    const c = classifyInferenceError(err, Boolean(await host.isForegroundBusy?.()));
    return settleFailure(c.outcome, c.reason, c.errorCode);
  }

  if (verdict.ok && verdict.outcome === "needs_evidence") {
    const stage2 = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1);
    if (!stage2.ok) return settleCancelled(stage2.reason ?? "revoked_before_evidence", true);
    if (!host.fetchAuthorizedEvidence) return settleFailure("uncertain", "evidence_callback_unavailable");
    const [preEvAsst, preEvState] = await Promise.all([host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG)]);
    if (preEvAsst) observeAssistantConnectorEpochs(host.harness, preEvAsst);
    const preEvObsEpochAtStart = snapshotObservedConnectorEpochs(host.harness, preEvAsst);
    let fetched: BackstageAuthorizedEvidenceResult;
    try {
      fetched = await host.fetchAuthorizedEvidence({ query: verdict.query, topicId, conversationId: stage1.conversationId, projectId: input.projectId ?? null, sourceApp, authEpoch: stage1.authEpoch, maxItems: MAX_EVIDENCE_ITEMS, maxChars: MAX_EVIDENCE_CHARS });
    } catch { return settleFailure("uncertain", "evidence_fetch_failed"); }
    usedEvidencePass = true;
    if (!fetched.authorized) return settleBlockedTask(verdict.whyEvidence, fetched.reason ?? "补证超出授权范围", fetched.reason ?? "evidence_query_unauthorized");
    if (fetched.signalCoverage) signalCoverage = fetched.signalCoverage;

    const stage2Post = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1);
    if (!stage2Post.ok) return settleCancelled(stage2Post.reason ?? "revoked_during_evidence", true);
    const [postEvAsst, postEvState, postEvPersonal] = await Promise.all([host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(PersonalityDoc, BG)]);
    if (postEvAsst) observeAssistantConnectorEpochs(host.harness, postEvAsst);
    const postEvObsEpoch = snapshotObservedConnectorEpochs(host.harness, postEvAsst);
    const liveTerms = collectScopedForgottenTerms(postEvPersonal, input.projectId);
    const addedMidFlightTerms = liveTerms.filter((t) => !initialTermNorms.has(t.normalized || t.term.trim().toLowerCase()));
    voice = { ...voice, forgottenTerms: liveTerms };
    const hostConnMap = new Map<string, boolean>();
    if (host.isConnectorEnabled) {
      const candidateSrcs = new Set<string>();
      for (const it of fetched.items ?? []) { const eff = resolveEvidenceSourceApp(it?.sourceApp, it?.accountId); if (isExternalEvidenceSource(eff)) candidateSrcs.add(eff); }
      for (const qSrc of verdict.query.sourceApps ?? []) { const effQ = resolveEvidenceSourceApp(qSrc); if (isExternalEvidenceSource(effQ)) candidateSrcs.add(effQ); }
      for (const src of candidateSrcs) hostConnMap.set(src, Boolean(await host.isConnectorEnabled(src)));
    }
    const checked = verifyFetchedSupplementaryItems({
      items: fetched.items, querySourceApps: verdict.query.sourceApps, expectedScope, topicId, projectId: input.projectId,
      harness: host.harness, preAsst: preEvAsst, preState: preEvState, preObsOf: preEvObsEpochAtStart,
      postAsst: postEvAsst, postState: postEvState, postObsOf: postEvObsEpoch, hostConnMap, liveTerms, addedMidFlightTerms,
    });
    if (checked.revokedByAuth > 0) return settleBlockedTask(verdict.whyEvidence, "补证来源在查询期间已撤权或授权代次变更，拒绝继续推理", "evidence_source_revoked");
    if (checked.hitMidFlightTombstone) return settleCancelled("forgotten_term_revoked", true);
    verifiedSupplementary = sanitizeBackstageEvidenceItems(checked.authFilteredItems, redact, MAX_EVIDENCE_ITEMS, MAX_EVIDENCE_CHARS, liveTerms);
    if (!verifiedSupplementary.length && checked.droppedByTombstone > 0) return settleBlockedTask(verdict.whyEvidence, "补证来源命中遗忘墓碑，拒绝继续推理", "evidence_forgotten_tombstone");
    try {
      const p1Texts = [verdict.whyEvidence, verdict.whyDelivery, verdict.query.query];
      verdict = parseBackstageVerdict(await invokeOnce(false, verifiedSupplementary, p1Texts), { allowEvidencePass: false, redact, forgottenTerms: voice.forgottenTerms });
    } catch (err) {
      if (err instanceof BackstageBeforeSendAbort) return err.kind === "blocked" ? settleBlockedTask(err.reason, err.message, err.reason, err.errorCode) : settleCancelled(err.reason, true);
      const c = classifyInferenceError(err, Boolean(await host.isForegroundBusy?.()));
      return settleFailure(c.outcome, c.reason, c.errorCode);
    }
  }

  if (!verdict.ok) return settleFailure(verdict.outcome, verdict.reason);
  if (verdict.outcome === "needs_evidence") return settleFailure("uncertain", "needs_evidence_exhausted");
  const finalVerdict = verdict;

  let finalOutcome: TerminalBackstageOutcome = finalVerdict.outcome, finalDisposition: HandoffDisposition = finalVerdict.disposition;
  let finalDraft = finalVerdict.draftText, finalWhyDelivery = finalVerdict.whyDelivery, prefDeferred = false;
  if (finalDisposition === "deliver" && voice.proactivePreferences) {
    const prefEval = evaluateProactivePreferencesText(voice.proactivePreferences, { track, isCritical: input.isCritical, kind: input.kind, topicId, sourceApp, title: input.title, summary: input.summary, nowMs: evalNow(), timezone: host.timezone?.() });
    if (!prefEval.allowed) {
      if (prefEval.action === "defer_quiet_hours") {
        prefDeferred = true; finalOutcome = "prepared"; finalDisposition = track === "requested" ? "record" : "attach_next";
        finalWhyDelivery = `${finalWhyDelivery}（安静时段 ${prefEval.quietWindow?.start}-${prefEval.quietWindow?.end} 延后）`;
      } else {
        finalOutcome = "silent_decided"; finalDisposition = "record"; finalDraft = undefined;
        finalWhyDelivery = `${finalWhyDelivery}（偏好抑制：${prefEval.reason ?? prefEval.action}）`;
      }
    }
  }

  if (host.isConnectorEnabled && sourceApp && !(await host.isConnectorEnabled(sourceApp))) return settleCancelled("connector_disabled", true);
  const preCommitConnMap = new Map<string, boolean>();
  if (host.isConnectorEnabled && (verifiedSupplementary.length || rawBoundEvents.length)) {
    for (const src of new Set([...rawBoundEvents, ...verifiedSupplementary].map((i) => i.sourceApp).filter((s): s is string => isExternalEvidenceSource(s)))) {
      preCommitConnMap.set(src, Boolean(await host.isConnectorEnabled(src)));
    }
  }

  return host.harness.commit(async (tx) => {
    const commitNow = evalNow();
    const stage3 = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1, tx);
    if (!stage3.ok) {
      const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
      saveTask(b, { status: "settled", lastOutcome: "cancelled", lastDisposition: "record", outcomeReason: stage3.reason ?? "revoked_before_commit", retryable: false, updatedAt: commitNow });
      b.revision++;
      if (input.deliveryRecordKey) await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: stage3.reason ?? "revoked_before_commit", now: commitNow });
      return fin("cancelled", "record", "none", "cancelled_before_commit", `落盘前撤权或目标取消 (${stage3.reason})`, { outcomeReason: stage3.reason, retryable: false, discardedStaleResult: true });
    }
    const [txAsst, txState, txPersonal, budgetDoc, continuityDoc, deliveryDoc] = await Promise.all([
      tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(PersonalityDoc),
      tx.doc(BackstageBudgetDoc), tx.doc(WorkContinuityDoc), tx.doc(ProactiveDeliveryDoc),
    ]);
    ensureBackstageBudgetState(budgetDoc); ensureWorkContinuityState(continuityDoc);
    const txTerms = collectScopedForgottenTerms(txPersonal, input.projectId);

    const rawEventRevoked = rawBoundEvents.some((ev) => !isEvidenceItemSourceLive(ev, { harness: host.harness, asstDoc: txAsst, stateDoc: txState, topicId, projectId: input.projectId, requireActive: Boolean(input.requireConnectorActive), hostConnMap: preCommitConnMap }) || hasForgottenHitInEvidence(ev, txTerms));
    const candTextTombstoned = [input.title, input.summary, input.sourceLabel].some((f) => Boolean(f && findMatchingForgottenTerm(f, txTerms)));
    if (rawEventRevoked || candTextTombstoned || verifiedSupplementary.some((it) => !isEvidenceItemSourceLive(it, { harness: host.harness, asstDoc: txAsst, stateDoc: txState, topicId, projectId: input.projectId, requireActive: true, hostConnMap: preCommitConnMap }) || hasForgottenHitInEvidence(it, txTerms))) {
      const cancelReason = rawEventRevoked || candTextTombstoned ? "forgotten_or_source_revoked_before_commit" : "supplementary_evidence_revoked_before_commit";
      saveTask(budgetDoc, { status: "settled", conversationId: stage3.conversationId, lastOutcome: "cancelled", lastDisposition: "record", outcomeReason: cancelReason, retryable: false, updatedAt: commitNow });
      budgetDoc.revision++;
      if (input.deliveryRecordKey) await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: cancelReason, now: commitNow });
      return fin("cancelled", "record", "none", "cancelled_before_commit", "来源或补证在落盘前撤权或命中遗忘墓碑，已废弃草稿", { outcomeReason: cancelReason, retryable: false, discardedStaleResult: true });
    }
    if (finalDraft && findMatchingForgottenTerm(finalDraft, txTerms)) {
      const st: ProactiveDeliveryStatus = baseOwed === "owed" ? "owed" : "failed";
      saveTask(budgetDoc, { status: "retry_pending", conversationId: stage3.conversationId, lastOutcome: "failed", lastDisposition: "record", outcomeReason: "forgotten_term_violation", retryable: true, updatedAt: commitNow });
      budgetDoc.revision++;
      if (input.deliveryRecordKey) await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: "failed", disposition: "record", deliveryStatus: st, outcomeReason: "forgotten_term_violation", now: commitNow });
      return fin("failed", "record", st, "forgotten_term_violation", "草稿命中最新遗忘墓碑，已拦截发布", { outcomeReason: "forgotten_term_violation", retryable: true });
    }

    const existingRec = input.deliveryRecordKey ? deliveryDoc.records?.[input.deliveryRecordKey] : undefined;
    const linkedOwed = Object.values(continuityDoc.commitments).filter((c) => isCommitmentOwed(c) && ((input.goalId && c.goalId === input.goalId) || (input.deliveryRecordKey && c.deliveryRecordKey === input.deliveryRecordKey)));
    const mustPreserveOwed = baseOwed === "owed" || existingRec?.deliveryStatus === "owed" || existingRec?.deliveryStatus === "deferred" || linkedOwed.length > 0;
    if (linkedOwed.length > 0) preserveCommitmentsOwedInDoc(continuityDoc, linkedOwed, commitNow);

    const allEvidenceItems = [...rawBoundEvents, ...verifiedSupplementary];
    const usedEvidenceSources = collectUsedEvidenceSources(allEvidenceItems, { harness: host.harness, asstDoc: txAsst, stateDoc: txState, topicId });
    const usedEvidenceEventIds = collectUsedEvidenceEventIds(allEvidenceItems);
    const deferLeaseActive = input.deferTaskSettleToCaller === true && !input.handoffSettled && !input.publicationRef;
    const needsExternalSettle = deferLeaseActive || (finalDisposition === "wake_owner" && !input.handoffSettled);
    let deliveryStatus: ProactiveDeliveryStatus = prefDeferred ? "deferred" : finalDisposition === "deliver" ? "owed" : mustPreserveOwed ? (existingRec?.deliveryStatus === "deferred" ? "deferred" : "owed") : "none";
    if (finalDisposition === "attach_next" && !input.deferTaskSettleToCaller && (finalDraft || finalVerdict.whyEvidence)) {
      await enqueuePrivateAttachNextInTx(tx, {
        conversationId: stage3.conversationId, topicId, projectScope: input.projectId ?? null,
        summary: finalDraft ?? scrubText(input.summary, redact, 600), why: finalWhyDelivery,
        sourceEventIds: usedEvidenceEventIds.length ? usedEvidenceEventIds : undefined, createdAt: commitNow,
      });
    }
    if (input.deliveryRecordKey) {
      if (deferLeaseActive) {
        if (existingRec && existingRec.reviewOutcome !== "cancelled" && existingRec.supersededAt === undefined && existingRec.deliveryStatus !== "published") {
          existingRec.updatedAt = Math.max(existingRec.updatedAt, commitNow);
        }
      } else {
        const settled = await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: finalOutcome, disposition: finalDisposition, deliveryStatus, outcomeReason: prefDeferred ? "proactive_preferences_quiet_hours" : "backstage_reviewed", now: commitNow });
        if (settled) deliveryStatus = settled.deliveryStatus;
      }
    }

    const outDraft = finalDisposition === "deliver" || (input.deferTaskSettleToCaller && finalDisposition === "attach_next") ? finalDraft : undefined;
    const isTerminallySettled = !needsExternalSettle && (finalOutcome === "silent_decided" || (finalOutcome === "prepared" && finalDisposition !== "wake_owner") || deliveryStatus === "deferred" || (finalOutcome === "publish_requested" && (deliveryStatus === "published" || Boolean(input.publicationRef) || input.handoffSettled === true)));
    if (isTerminallySettled) {
      recordDigestedFingerprintInDoc(budgetDoc, candKey, fingerprint);
      saveTask(budgetDoc, { status: "settled", conversationId: stage3.conversationId, lastOutcome: finalOutcome, lastDisposition: finalDisposition, outcomeReason: prefDeferred ? "proactive_preferences_quiet_hours" : "backstage_reviewed", retryable: false, updatedAt: commitNow });
    } else {
      if (budgetDoc.lastInputFingerprints[candKey] === fingerprint) delete budgetDoc.lastInputFingerprints[candKey];
      const waitReason = finalDisposition === "wake_owner" ? "awaiting_owner_wake_handoff" : finalDisposition === "attach_next" ? "awaiting_atomic_handoff" : finalDisposition === "deliver" ? "awaiting_atomic_publication" : "awaiting_caller_settle";
      saveTask(budgetDoc, {
        status: deferLeaseActive ? "in_flight" : "retry_pending",
        conversationId: stage3.conversationId, lastOutcome: finalOutcome, lastDisposition: finalDisposition, outcomeReason: waitReason,
        draftText: deferLeaseActive ? outDraft : undefined,
        whyEvidence: deferLeaseActive ? finalVerdict.whyEvidence : undefined,
        whyDelivery: deferLeaseActive ? finalWhyDelivery : undefined,
        usedEvidenceSources: deferLeaseActive && usedEvidenceSources.length ? usedEvidenceSources : undefined,
        usedEvidenceEventIds: deferLeaseActive && usedEvidenceEventIds.length ? usedEvidenceEventIds : undefined,
        retryable: true, updatedAt: commitNow,
      });
    }
    budgetDoc.revision++;

    return fin(finalOutcome, finalDisposition, deliveryStatus, finalVerdict.whyEvidence, finalWhyDelivery, {
      draftText: outDraft,
      outcomeReason: prefDeferred ? "proactive_preferences_quiet_hours" : "backstage_reviewed",
      retryable: !isTerminallySettled,
      usedEvidenceSources: usedEvidenceSources.length ? usedEvidenceSources : undefined,
      usedEvidenceEventIds: usedEvidenceEventIds.length ? usedEvidenceEventIds : undefined,
    });
  }, BG);
}

export async function evaluateWakeViaBackstageReview(host: BackstageReviewHost, wake: BackstageWakeBridgeInput): Promise<BackstageWakeBridgeResult> {
  const { outcome: _o, errorCode: _e, ...rest } = await runBackstageReview(host, {
    ...wake, kind: wake.kind ?? wake.wakeKind ?? "assistant_wake",
    candidateKey: wake.candidateKey ?? `wake:${wake.wakeKind ?? "assistant_wake"}:${wake.wakeId ?? wake.title}`,
  });
  return rest;
}
