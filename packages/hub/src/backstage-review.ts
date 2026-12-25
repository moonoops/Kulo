import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { AssistantDoc, isAssistantAppActive, isHealthAppId, type AssistantDurableState } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "./core/validation.js";
import { evaluateProactivePreferencesText, IDENTITY_AGREEMENT_FILE, isUneditedIdentityPlaceholder, PROACTIVE_PREFERENCES_FILE, readIdentityContext, type KuloIdentityFiles } from "./identity-files.js";
import { installedGrantKey } from "./installed-model.js";
import { stripJsonFence } from "./memory-helpers.js";
import { findMatchingForgottenTerm, relationshipForModel } from "./personality.js";
import { forgottenForScope, PersonalityDoc, type ForgottenTermEntry } from "./personality-doc.js";
import { classifyProactiveTrack, computeProactiveAuthEpoch, enqueuePrivateAttachNextInTx, ProactiveDeliveryDoc, settleProactiveDeliveryInTx, type BackstageReviewOutcome, type HandoffDisposition, type ProactiveDeliveryStatus, type ProactiveDeliveryTrack } from "./proactive-delivery.js";
import { KuloSettingsDoc } from "./settings.js";
import { agentSelection } from "./specialist-models.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { getObservedConnectorEpoch, hasPersistedOwnerWakeHandoff, observeAssistantConnectorEpochs, snapshotObservedConnectorEpochs, SubconsciousTendingDoc, type SubconsciousRuntimeMode } from "./subconscious-tending.js";
import { ensureWorkContinuityState, isCommitmentOwed, preserveCommitmentsOwedInDoc, resolveGoalInContinuityDoc, WorkContinuityDoc } from "./work-continuity-doc.js";
import { WorkHandoffDoc } from "./work-handoff.js";
import { ZERO_TOOL_THINKING_HEADROOM_TOKENS } from "./zero-tool-thinking.js";

export { observeAssistantConnectorEpochs };
export const DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP = 4, BACKSTAGE_THINKING_HEADROOM_TOKENS = ZERO_TOOL_THINKING_HEADROOM_TOKENS, BACKSTAGE_REVIEW_IN_FLIGHT_LEASE_MS = 60_000;
const MAX_BUCKETS = 32, MAX_FINGERPRINTS = 256, MAX_EVIDENCE_ITEMS = 6, MAX_EVIDENCE_CHARS = 3_200, MAX_DRAFT_CHARS = 2_400, HEALTH_CATEGORY_SET = new Set<string>(P.APPLE_HEALTH_CATEGORIES);

export type BackstageSignalCoverage = "complete" | "partial" | "unavailable";
export type TerminalBackstageOutcome = Exclude<BackstageReviewOutcome, "pending" | "needs_evidence">;
export type BackstageReviewTaskStatus = "in_flight" | "retry_pending" | "settled";
export interface BackstageReviewTaskRecord { candidateKey: string; fingerprint: string; track: ProactiveDeliveryTrack; status: BackstageReviewTaskStatus; wakeId?: string; topicId: string; conversationId: number; goalId?: string; deliveryRecordKey?: string; lastOutcome?: TerminalBackstageOutcome; lastDisposition?: HandoffDisposition; outcomeReason?: string; retryable: boolean; attempts: number; updatedAt: number }
export interface BackstageSubscriptionGrant { consent?: "granted" | "declined"; bindingKey?: string; providerId?: string; modelId?: string; clientId?: string; revision: number; updatedAt: number }
export interface BackstageDirectApiGrant { consent?: "granted" | "declined"; providerId?: string; modelId?: string; revision: number; updatedAt: number }
export interface BackstageDailyUsageBucket { dayKey: string; unrequestedCalls: number; requestedCalls: number; llmCalls: number; meteredInputTokens: number; meteredOutputTokens: number; meteredThinkingHeadroomTokens: number; meteredTotalTokens: number; subscriptionCalls: number; unknownUsageCalls: number; zeroDeltaSkips: number; updatedAt: number }
export interface BackstageBudgetDurableState { revision: number; dailyCapUnrequested: number; subscriptionGrant?: BackstageSubscriptionGrant; directApiGrant?: BackstageDirectApiGrant; buckets: Record<string, BackstageDailyUsageBucket>; lastInputFingerprints: Record<string, string>; reviewTasks?: Record<string, BackstageReviewTaskRecord> }
export const BackstageBudgetDoc = defineDoc<BackstageBudgetDurableState & JsonObject>({
  kind: "kulo.backstage_budget", version: 1, scope: "session", checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
  initial: () => ({ revision: 0, dailyCapUnrequested: DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP, buckets: {}, lastInputFingerprints: {}, reviewTasks: {} }) as unknown as BackstageBudgetDurableState & JsonObject,
});
export interface BackstageEvidenceItem { id?: string; title?: string; sourceApp?: string; accountId?: string; scope?: string; authEpoch?: string; observedEpoch?: string; sourceLabel?: string; category?: string; sender?: string; summary: string; occurredAt?: number; isPrivateHealth?: boolean }
export interface BackstageEvidenceQuery { query: string; scope?: string; sourceApps?: string[]; limit?: number }
export interface BackstageAuthorizedEvidenceRequest { query: BackstageEvidenceQuery; topicId: string; conversationId: number; projectId: string | null; sourceApp: string; authEpoch: string; maxItems: number; maxChars: number }
export interface BackstageAuthorizedEvidenceResult { authorized: boolean; reason?: string; items?: ReadonlyArray<BackstageEvidenceItem>; signalCoverage?: BackstageSignalCoverage }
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
export interface BackstageReviewResult { outcome: TerminalBackstageOutcome; reviewOutcome: TerminalBackstageOutcome; disposition: HandoffDisposition; deliveryStatus: ProactiveDeliveryStatus; draftText?: string; whyEvidence: string; whyDelivery: string; outcomeReason?: string; errorCode?: string; retryable?: boolean; llmCalls: number; usedEvidencePass: boolean; discardedStaleResult?: boolean }
export interface BackstageVoiceContext { agentName: string; userName?: string; language: P.KuloLanguage; identityAgreement: string; relationship: string; proactivePreferences: string; forgottenTerms: ForgottenTermEntry[] }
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
  if (cur) Object.assign(cur, { status: "settled" as const, retryable: false, outcomeReason: opts.outcomeReason ?? (opts.publicationRef ? "published" : cur.outcomeReason), updatedAt: opts.now ?? Date.now() });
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
  if (opts.consent === "declined") {
    const declined: BackstageSubscriptionGrant = { consent: "declined", revision, updatedAt: now };
    budget.subscriptionGrant = declined; budget.revision++; return declined;
  }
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

interface BackstageAuthInspection { authorized: boolean; errorCode?: string; message?: string; mainBrain?: P.MainBrainConfig; subscriptionKey?: string; defaultProvider?: string; defaultModel?: string; thinkingLevel?: P.ThinkingEffort }

async function inspectBackstageInferenceAuthorization(
  host: BackstageReviewHost, budgetDoc?: Readonly<BackstageBudgetDurableState>, tendingDoc?: Readonly<{ mode?: SubconsciousRuntimeMode }>,
): Promise<BackstageAuthInspection> {
  observeAssistantConnectorEpochs(host.harness);
  const [stateSnap, settingsSnap, liveBudget, _liveTending, asstSnap, ambientStatus] = await Promise.all([
    host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(KuloSettingsDoc, BG),
    budgetDoc !== undefined ? Promise.resolve(budgetDoc) : host.harness.snapshot(BackstageBudgetDoc, BG),
    tendingDoc !== undefined ? Promise.resolve(tendingDoc) : host.harness.snapshot(SubconsciousTendingDoc, BG),
    host.harness.snapshot(AssistantDoc, BG),
    typeof host.ambient.status === "function" ? host.ambient.status().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  if (asstSnap) observeAssistantConnectorEpochs(host.harness, asstSnap);
  const choice = stateSnap && settingsSnap ? agentSelection(stateSnap, settingsSnap, "kulo") : undefined, mb = choice?.mainBrain;
  if (mb) {
    const persistedSub = host.subscriptionGrant ?? liveBudget?.subscriptionGrant ?? (asstSnap?.backgroundModel.mode === "kulo-provider" && asstSnap.backgroundModel.providerId === mb.provider ? asstSnap.backgroundModel : undefined);
    try {
      const subscriptionKey = verifyBackstageSubscriptionGrant({ mainBrain: mb, externalClients: settingsSnap?.externalClients, grant: persistedSub, ambient: host.ambient });
      return { authorized: true, mainBrain: mb, subscriptionKey };
    } catch (err) {
      const code = asRecord(err)?.code;
      return { authorized: false, errorCode: typeof code === "string" ? code : "backstage_model_ungranted", message: err instanceof Error ? err.message : "幕后订阅推理未获显式授权" };
    }
  }
  const modelId = choice?.defaultModel?.trim();
  if (!modelId) return { authorized: false, errorCode: "assistant_model_unavailable", message: "未配置可用的模型" };
  const providerId = choice?.defaultProvider?.trim() || host.defaultProviderId || "kulo-gateway";
  if (typeof host.ambient.requireDirect === "function") {
    try { await host.ambient.requireDirect(providerId, modelId); }
    catch (err) { const code = asRecord(err)?.code; return { authorized: false, errorCode: typeof code === "string" ? code : "assistant_model_unavailable", message: err instanceof Error ? err.message : "模型不可用" }; }
  }
  const directGrant = host.directApiGrant ?? liveBudget?.directApiGrant;
  if (directGrant?.consent === "declined" || asstSnap?.backgroundModel.consent === "declined") {
    return { authorized: false, errorCode: "backstage_model_declined", message: "后台模型或幕后直连推理授权已被拒绝" };
  }
  const bg = asstSnap?.backgroundModel;
  const bgReady = Boolean(bg && bg.mode !== "off" && bg.mode !== "auto" && bg.consent !== "declined" && !P.isMainBrainProviderId(bg.providerId) && ambientStatus && ambientStatus.mode !== "off" && ambientStatus.running && !ambientStatus.error);
  const directGrantReady = Boolean(directGrant?.consent === "granted" && directGrant.providerId === providerId && directGrant.modelId === modelId);
  if (!bgReady && !directGrantReady) return { authorized: false, errorCode: "backstage_model_ungranted", message: "后台模型已关闭且未授予当前直连主脑幕后推理费用权限" };
  return { authorized: true, defaultProvider: providerId, defaultModel: modelId, thinkingLevel: choice?.thinkingLevel };
}
export async function isBackstageInferenceAuthorized(host: BackstageReviewHost, budgetDoc?: Readonly<BackstageBudgetDurableState>, tendingDoc?: Readonly<{ mode?: SubconsciousRuntimeMode }>): Promise<boolean> {
  return (await inspectBackstageInferenceAuthorization(host, budgetDoc, tendingDoc)).authorized;
}

export function isPrivateHealthEvidence(item: { title?: string; sourceApp?: string; sourceLabel?: string; category?: string; sender?: string; summary?: string; isPrivateHealth?: boolean }): boolean {
  if (item.isPrivateHealth === true || (item.sourceApp && isHealthAppId(item.sourceApp)) || (item.sourceLabel && isHealthAppId(item.sourceLabel))) return true;
  if (item.category && HEALTH_CATEGORY_SET.has(item.category)) return true;
  const combined = `${item.title ?? ""}\n${item.summary ?? ""}`;
  return Boolean(combined.trim() && /\bapple[\s_-]?health\b|privateHealth|心率变异性|静息心率明细/i.test(combined));
}

const scrubText = (raw: string, redact: (s: string) => string, max: number): string => P.redactSecrets(P.redactSensitiveText(redact(raw))).replace(/\0+/g, "").trim().slice(0, max);
const isExternalEvidenceSource = (src: string | undefined): boolean => { const low = src?.trim().toLowerCase() ?? ""; return Boolean(low && low !== "assistant" && !low.startsWith("kulo:")); };
function resolveEvidenceSourceApp(sourceApp?: string, accountId?: string): string {
  const s = sourceApp?.trim() ?? ""; return !s ? "" : (accountId?.trim() && !s.includes(":") && s.toLowerCase() === "lark" ? `lark:${accountId.trim()}` : s);
}
function hasForgottenHitInEvidence(item: Pick<BackstageEvidenceItem, "title" | "summary" | "sender" | "sourceLabel">, terms: readonly ForgottenTermEntry[] | undefined): boolean {
  return Boolean(terms?.length && [item.title, item.summary, item.sender, item.sourceLabel].some((f) => Boolean(f && findMatchingForgottenTerm(f, terms))));
}
function isEvidenceScopeAllowed(itemScope: string | undefined, topicId: string, projectId?: string | null): boolean {
  const clean = itemScope?.trim(); if (!clean) return true;
  const expected = projectId ? `project:${projectId}` : `topic:${topicId}`;
  return clean === expected || clean === topicId || (projectId !== null && projectId !== undefined && clean === projectId);
}
function isEvidenceItemSourceLive(
  item: Pick<BackstageEvidenceItem, "sourceApp" | "accountId" | "scope" | "authEpoch" | "observedEpoch">,
  opts: { harness?: Harness; asstDoc?: Readonly<AssistantDurableState>; stateDoc?: Readonly<KuloDurableState>; topicId: string; projectId?: string | null; requireActive?: boolean; hostConnMap?: ReadonlyMap<string, boolean> },
): boolean {
  if (!isEvidenceScopeAllowed(item.scope, opts.topicId, opts.projectId)) return false;
  const effSrc = resolveEvidenceSourceApp(item.sourceApp, item.accountId);
  if (!isExternalEvidenceSource(effSrc)) return true;
  if (opts.hostConnMap?.get(effSrc) === false) return false;
  const base = effSrc.includes(":") ? effSrc.split(":")[0]! : effSrc;
  if (opts.asstDoc?.mutedApps?.includes(effSrc) || opts.asstDoc?.mutedApps?.includes(base) || (item.sourceApp?.trim() && opts.asstDoc?.mutedApps?.includes(item.sourceApp.trim()))) return false;
  if (opts.requireActive && !isAssistantAppActive(opts.asstDoc, effSrc)) return false;
  if (item.authEpoch && computeProactiveAuthEpoch(opts.asstDoc, opts.stateDoc, opts.topicId, effSrc) !== item.authEpoch) return false;
  return !item.observedEpoch || getObservedConnectorEpoch(opts.harness, opts.asstDoc, effSrc) === item.observedEpoch;
}
export function sanitizeBackstageEvidenceItems(
  items: ReadonlyArray<BackstageEvidenceItem> | undefined, redact: (s: string) => string, maxItems = MAX_EVIDENCE_ITEMS, maxChars = MAX_EVIDENCE_CHARS, forgottenTerms?: readonly ForgottenTermEntry[],
): BackstageEvidenceItem[] {
  if (!items?.length) return [];
  const out: BackstageEvidenceItem[] = []; let used = 0;
  for (const item of items) {
    if (out.length >= maxItems || used >= maxChars) break;
    if (!item || isPrivateHealthEvidence(item) || hasForgottenHitInEvidence(item, forgottenTerms)) continue;
    const summary = scrubText(item.summary ?? "", redact, Math.min(800, maxChars - used));
    if (!summary) continue;
    used += summary.length;
    const effSrc = resolveEvidenceSourceApp(item.sourceApp, item.accountId);
    out.push(compact({
      id: item.id ? scrubText(item.id, redact, 80) : undefined, title: item.title ? scrubText(item.title, redact, 160) : undefined,
      sourceApp: effSrc ? scrubText(effSrc, redact, 80) : undefined, accountId: item.accountId ? scrubText(item.accountId, redact, 64) : undefined,
      scope: item.scope ? scrubText(item.scope, redact, 120) : undefined, authEpoch: item.authEpoch ? item.authEpoch.trim().slice(0, 128) : undefined,
      observedEpoch: item.observedEpoch ? item.observedEpoch.trim().slice(0, 64) : undefined, sourceLabel: item.sourceLabel ? scrubText(item.sourceLabel, redact, 80) : undefined,
      category: item.category ? scrubText(item.category, redact, 64) : undefined, sender: item.sender ? scrubText(item.sender, redact, 80) : undefined, summary, occurredAt: item.occurredAt,
    }));
  }
  return out;
}

export async function loadBackstageVoiceContext(
  host: Pick<BackstageReviewHost, "harness" | "identityFiles" | "getIdentityDir" | "getAgentName" | "getUserName" | "getLanguage" | "redact">,
  projectId?: string | null, ctx: Context = BG,
): Promise<BackstageVoiceContext> {
  const redact = host.redact ?? ((s: string) => s), language: P.KuloLanguage = host.getLanguage?.() === "en" ? "en" : "zh-CN";
  const terms = forgottenForScope(await host.harness.snapshot(PersonalityDoc, ctx), projectId, "relationship");
  let rawIdentity = "", rawRel = "", rawPrefs = "";
  if (host.identityFiles) {
    const [idDoc, relDoc, prefDoc] = await Promise.all([
      host.identityFiles.read(IDENTITY_AGREEMENT_FILE, { language }).catch(() => undefined),
      host.identityFiles.read("relationship.md", { language }).catch(() => undefined),
      host.identityFiles.read(PROACTIVE_PREFERENCES_FILE, { language }).catch(() => undefined),
    ]);
    rawIdentity = idDoc?.exists ? idDoc.content : ""; rawRel = relDoc?.exists ? relDoc.content : ""; rawPrefs = prefDoc?.exists ? prefDoc.content : "";
  } else if (host.getIdentityDir) {
    for (const doc of readIdentityContext(host.getIdentityDir())) {
      if (doc.file === IDENTITY_AGREEMENT_FILE) rawIdentity = doc.text;
      else if (doc.file === "relationship.md") rawRel = doc.text;
      else if (doc.file === PROACTIVE_PREFERENCES_FILE) rawPrefs = doc.text;
    }
  }
  const cleanDoc = (file: P.IdentityFile, raw: string): string => {
    if (!raw || isUneditedIdentityPlaceholder(file, raw)) return "";
    const filtered = relationshipForModel(raw, terms).trim();
    return !filtered || isUneditedIdentityPlaceholder(file, filtered) ? "" : scrubText(filtered, redact, 4_000);
  };
  const cleanUser = host.getUserName?.()?.replace(/[\r\n\0]+/g, " ").trim();
  return compact({
    agentName: host.getAgentName?.()?.trim() || "Kulo", userName: cleanUser ? scrubText(cleanUser, redact, 80) : undefined, language,
    identityAgreement: cleanDoc(IDENTITY_AGREEMENT_FILE, rawIdentity), relationship: cleanDoc("relationship.md", rawRel),
    proactivePreferences: cleanDoc(PROACTIVE_PREFERENCES_FILE, rawPrefs), forgottenTerms: terms,
  });
}
export function buildBackstageSystemPrompt(opts: { voice: BackstageVoiceContext; signalCoverage: BackstageSignalCoverage; allowEvidencePass: boolean; track: ProactiveDeliveryTrack }): string {
  const { voice, signalCoverage, allowEvidencePass, track } = opts, zh = voice.language !== "en";
  const userLine = voice.userName ? (zh ? `- 用户称呼偏好：「${voice.userName}」（自然称呼，勿每句强带）。` : `- User prefers to be addressed as "${voice.userName}" naturally when appropriate.`) : "";
  const coverageLine = signalCoverage === "complete"
    ? (zh ? "- 信号覆盖度：complete（授权渠道已对齐）。" : "- Signal coverage: complete.")
    : (zh ? `- 信号覆盖度：${signalCoverage}（覆盖不全！严禁断言“对方未回”“发件箱没发”或“已全部解决”，如实说明缺口）。` : `- Signal coverage: ${signalCoverage} (incomplete coverage! Never assert "they haven't replied" or "all resolved"; state gaps plainly).`);
  const contracts = zh ? [
    `你是 ${voice.agentName} 的无会话零工具幕后审议引擎（轨：${track}）。仅输出单个严格 JSON 对象，严禁调用任何工具、严禁输出 [COORDINATOR_OK]。`,
    "## §3.1 统一声线与六条语气契约（凡生成 deliver 面向用户草稿必须遵守）\n1. 区分分享与派活：日常倾诉不强转工单、不机械推销服务。 2. 先人话、后事实，非评判口吻：先有温度承接再给事实，绝不审判催促（禁说“你还没发”），区分可选建议与硬截止。 3. 对判断持续负责：新事实推翻旧建议主动修正；看不到记录不等于未处理；有据不装懂。 4. 不许空口承诺：无持久化收据不声称已安排好。 5. 自然节拍：直奔重点（<=3 短段），不乱加 emoji，禁客服套话与人设扮演。 6. 去内部黑话与可溯源：统一第一人称（“我”），隐去内部表名/文件名/工具名/ID/标记词，如实填写 whyEvidence 与 whyDelivery。",
    userLine, coverageLine,
  ] : [
    `You are ${voice.agentName}'s isolated zero-tool backstage review engine (track: ${track}). Output a single strict JSON object only. Never call tools or emit [COORDINATOR_OK].`,
    "## §3.1 Unified Voice & Six Tone Contracts (mandatory whenever disposition === \"deliver\")\n1. Sharing vs Assigning: never turn casual remarks into tickets or pitch services. 2. Human context before facts, non-judgmental tone: acknowledge context warmly first; state deadlines without nagging or judging (never say \"you haven't sent\"); distinguish optional ideas from hard deadlines. 3. Continuous ownership: revise past advice when overturned; missing records != inaction; never bluff. 4. No empty promises without durable receipts. 5. Natural pacing: direct, <=3 short blocks, no unprompted emoji, no clichés/role-play. 6. Zero internal jargon: unified first person (\"I\"), hide internal IDs/files/tools/tags; populate honest whyEvidence & whyDelivery.",
    userLine, coverageLine,
  ];
  const schema = allowEvidencePass
    ? `JSON Schema: {"outcome":"silent_decided"|"prepared"|"publish_requested"|"needs_evidence","disposition":"record"|"attach_next"|"wake_owner"|"deliver","draftText"?:string,"whyEvidence":string,"whyDelivery":string,"evidenceQuery"?:{"query":string,"scope"?:string,"sourceApps"?:string[]}}`
    : `JSON Schema (FINAL PASS - needs_evidence forbidden): {"outcome":"silent_decided"|"prepared"|"publish_requested","disposition":"record"|"attach_next"|"wake_owner"|"deliver","draftText"?:string,"whyEvidence":string,"whyDelivery":string}`;
  return [...contracts.filter(Boolean), schema, voice.identityAgreement ? `## identity-agreement.md\n${voice.identityAgreement}` : "", voice.relationship ? `## relationship.md\n${voice.relationship}` : "", voice.proactivePreferences ? `## proactive-preferences.md\n${voice.proactivePreferences}` : ""].filter(Boolean).join("\n\n");
}

interface AuthoritySnapshot { ok: boolean; reason?: string; authEpoch: string; observedEpoch?: string; conversationId: number; topicId: string; connectorWasActive?: boolean; goalGeneration?: number; goalAuthEpoch?: string }

async function captureAuthoritySnapshot(
  host: BackstageReviewHost, input: { topicId: string; conversationId?: number; sourceApp: string; goalId?: string; requireConnectorActive?: boolean },
  pinned?: AuthoritySnapshot, inTx?: Tx,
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
    const hostConnOk = host.isConnectorEnabled ? await host.isConnectorEnabled(input.sourceApp) : true;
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

type ParsedModelVerdict =
  | { ok: true; outcome: "needs_evidence"; query: BackstageEvidenceQuery; whyEvidence: string; whyDelivery: string }
  | { ok: true; outcome: "silent_decided" | "prepared" | "publish_requested"; disposition: HandoffDisposition; draftText?: string; whyEvidence: string; whyDelivery: string }
  | { ok: false; outcome: "failed" | "uncertain"; reason: string };

function parseBackstageVerdict(rawText: string, opts: { allowEvidencePass: boolean; redact: (s: string) => string; forgottenTerms: readonly ForgottenTermEntry[] }): ParsedModelVerdict {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, outcome: "failed", reason: "empty_output" };
  if (trimmed === "[COORDINATOR_OK]" || P.isSilentCoordinatorReplyText(trimmed)) return { ok: false, outcome: "failed", reason: "legacy_coordinator_token_rejected" };
  let parsed: unknown;
  try { parsed = JSON.parse(stripJsonFence(trimmed)); } catch { return { ok: false, outcome: "failed", reason: "invalid_json" }; }
  if (!isRecord(parsed)) return { ok: false, outcome: "failed", reason: "invalid_json_object" };
  const rawOutcome = readNonEmptyString(parsed.outcome, 40);
  const whyEvidence = scrubText(readNonEmptyString(parsed.whyEvidence, 600) ?? "基于幕后增量证据核验", opts.redact, 600);
  const whyDelivery = scrubText(readNonEmptyString(parsed.whyDelivery, 600) ?? "按双轨防打扰策略裁决", opts.redact, 600);
  if (rawOutcome === "needs_evidence") {
    if (!opts.allowEvidencePass) return { ok: false, outcome: "uncertain", reason: "needs_evidence_exhausted" };
    const qRec = asRecord(parsed.evidenceQuery);
    const qStr = typeof parsed.evidenceQuery === "string" ? parsed.evidenceQuery : readNonEmptyString(qRec?.query, 300);
    if (!qStr?.trim()) return { ok: false, outcome: "uncertain", reason: "invalid_evidence_query" };
    const sourceApps = Array.isArray(qRec?.sourceApps) ? qRec.sourceApps.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 4) : undefined;
    return { ok: true, outcome: "needs_evidence", whyEvidence, whyDelivery, query: compact({ query: scrubText(qStr, opts.redact, 300), scope: readNonEmptyString(qRec?.scope, 80), sourceApps }) };
  }
  if (rawOutcome !== "silent_decided" && rawOutcome !== "prepared" && rawOutcome !== "publish_requested") return { ok: false, outcome: "failed", reason: "invalid_outcome_enum" };
  const rawDisp = readNonEmptyString(parsed.disposition, 32);
  const disposition: HandoffDisposition = rawDisp === "record" || rawDisp === "attach_next" || rawDisp === "wake_owner" || rawDisp === "deliver"
    ? rawDisp : (rawOutcome === "publish_requested" ? "deliver" : rawOutcome === "prepared" ? "attach_next" : "record");
  let draftText: string | undefined;
  if (typeof parsed.draftText === "string" && parsed.draftText.trim()) {
    if (parsed.draftText.includes("[COORDINATOR_OK]") || isPrivateHealthEvidence({ summary: parsed.draftText })) return { ok: false, outcome: "failed", reason: "unsafe_draft_content" };
    const filtered = relationshipForModel(parsed.draftText, opts.forgottenTerms);
    if (findMatchingForgottenTerm(filtered, opts.forgottenTerms)) return { ok: false, outcome: "failed", reason: "forgotten_term_violation" };
    draftText = scrubText(filtered, opts.redact, MAX_DRAFT_CHARS);
  }
  if ((disposition === "deliver" || rawOutcome === "publish_requested") && !draftText) return { ok: false, outcome: "failed", reason: "deliver_missing_draft" };
  const normalizedOutcome: "silent_decided" | "prepared" | "publish_requested" =
    disposition === "deliver" ? "publish_requested" : (rawOutcome === "publish_requested" ? "prepared" : rawOutcome);
  return compact({ ok: true as const, outcome: normalizedOutcome, disposition, draftText, whyEvidence, whyDelivery });
}

function classifyInferenceError(err: unknown, foregroundBusy: boolean): { outcome: "failed" | "uncertain"; reason: string; errorCode?: string } {
  if (foregroundBusy) return { outcome: "uncertain", reason: "foreground_busy_preempted" };
  const rec = asRecord(err), code = typeof rec?.code === "string" ? rec.code : undefined, status = typeof rec?.status === "number" ? rec.status : undefined;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (status === 429 || /429|quota|rate[_\s-]?limit|exhausted|insufficient_quota/i.test(msg)) return compact({ outcome: "failed" as const, reason: "quota_exhausted", errorCode: code });
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
    return compact({ outcome: "uncertain" as const, reason: /time/i.test(msg) || err.name === "TimeoutError" ? "timeout" : "aborted", errorCode: code });
  }
  if (/timed?\s*out|deadline/i.test(msg)) return compact({ outcome: "uncertain" as const, reason: "timeout", errorCode: code });
  if (/disconnect|offline|closed|ECONN|socket|env_restart/i.test(msg)) return compact({ outcome: "uncertain" as const, reason: "disconnect", errorCode: code });
  return compact({ outcome: "failed" as const, reason: code || "inference_failed", errorCode: code });
}

class BackstageBeforeSendAbort extends Error {
  constructor(readonly kind: "blocked" | "cancelled", readonly reason: string, readonly errorCode?: string, message?: string) {
    super(message ?? reason); this.name = "BackstageBeforeSendAbort";
  }
}

export async function runBackstageReview(host: BackstageReviewHost, input: BackstageReviewInput): Promise<BackstageReviewResult> {
  observeAssistantConnectorEpochs(host.harness);
  const redact = host.redact ?? ((s: string) => s), evalNow = () => host.now?.() ?? Date.now();
  const occurredAt = input.occurredAt ?? input.now;
  const topicId = input.topicId?.trim() || "root", sourceApp = input.sourceApp?.trim() || "";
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

  const [budgetSnap0, _tendingSnap0, personalSnap0, asstSnap0, stateSnap0, deliverySnap0, handoffSnap0] = await Promise.all([
    host.harness.snapshot(BackstageBudgetDoc, BG), host.harness.snapshot(SubconsciousTendingDoc, BG), host.harness.snapshot(PersonalityDoc, BG),
    host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(ProactiveDeliveryDoc, BG), host.harness.snapshot(WorkHandoffDoc, BG),
  ]);
  if (asstSnap0) observeAssistantConnectorEpochs(host.harness, asstSnap0);
  const initialTerms = forgottenForScope(personalSnap0, input.projectId, "relationship"), initialTermNorms = new Set(initialTerms.map((t) => t.normalized || t.term.trim().toLowerCase()));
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
      r.deliveryStatus === "published" && Boolean(r.publicationRef) && (
        (input.deliveryRecordKey && r.key === input.deliveryRecordKey) || (priorTask?.deliveryRecordKey && r.key === priorTask.deliveryRecordKey)
        || (input.wakeId && r.wakeId === input.wakeId) || (priorTask?.wakeId && r.wakeId === priorTask.wakeId)));
    const wakeFwdDone = priorTask.lastDisposition === "wake_owner" && hasPersistedOwnerWakeHandoff(handoffSnap0, candKey, input.wakeId ?? priorTask.wakeId);
    if (pubDone || wakeFwdDone) {
      await host.harness.commit((tx) => settleBackstageReviewTaskInTx(tx, { candidateKey: candKey, fingerprint: priorTask!.fingerprint, now: evalNow() }), BG);
      priorTask = { ...priorTask, status: "settled", retryable: false };
    }
  }

  const priorSettledOk = priorTask?.status === "settled" && priorTask.fingerprint === fingerprint
    && (priorTask.lastOutcome === "silent_decided" || priorTask.lastOutcome === "prepared" || priorTask.lastOutcome === "publish_requested");
  const canSkipDigested = input.skipIfUnchanged !== false
    && (budgetSnap0?.lastInputFingerprints?.[candKey] === fingerprint || priorSettledOk)
    && priorTask?.status !== "retry_pending" && priorTask?.status !== "in_flight"
    && priorTask?.lastOutcome !== "blocked" && priorTask?.lastOutcome !== "cancelled";
  if (canSkipDigested) {
    await markZeroSkip();
    return fin("silent_decided", "record", baseOwed, "unchanged_fingerprint", "输入指纹未变化，零模型调用跳过", { outcomeReason: "unchanged_fingerprint", retryable: false });
  }

  const saveTask = (doc: BackstageBudgetDurableState, patch: {
    status: BackstageReviewTaskStatus; retryable: boolean; conversationId?: number;
    lastOutcome?: TerminalBackstageOutcome; lastDisposition?: HandoffDisposition; outcomeReason?: string;
    attempts?: number; updatedAt: number;
  }) => upsertReviewTaskInDoc(doc, compact({
    candidateKey: candKey, fingerprint, track, status: patch.status,
    wakeId: input.wakeId, topicId, conversationId: patch.conversationId ?? stage1.conversationId,
    goalId: input.goalId, deliveryRecordKey: input.deliveryRecordKey,
    lastOutcome: patch.lastOutcome, lastDisposition: patch.lastDisposition, outcomeReason: patch.outcomeReason,
    retryable: patch.retryable, attempts: patch.attempts ?? doc.reviewTasks?.[candKey]?.attempts ?? 1, updatedAt: patch.updatedAt,
  }) as BackstageReviewTaskRecord);

  let sessionSlotCharged = false, chargedDayKey = formatBackstageDayKey(evalNow(), host.timezone?.());
  const persistRetryPending = async (outcome: "failed" | "uncertain", reason: string, refundUnrequestedSlot = false) => {
    const st: ProactiveDeliveryStatus = baseOwed === "owed" ? "owed" : outcome, ts = evalNow();
    await host.harness.commit(async (tx) => {
      const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
      if (refundUnrequestedSlot && sessionSlotCharged && track === "unrequested") {
        const bk = getOrCreateDailyBucket(b, chargedDayKey, ts);
        bk.unrequestedCalls = Math.max(0, bk.unrequestedCalls - 1); bk.updatedAt = ts;
      }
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
    const reason = input.signal?.aborted ? "aborted" : "foreground_busy_preempted";
    const st = await persistRetryPending("uncertain", reason, false);
    return fin("uncertain", "record", st, "foreground_busy_preempted", "前台繁忙或信号抢占，保留待重试状态", { outcomeReason: reason, retryable: true });
  }

  const authCheck = await inspectBackstageInferenceAuthorization(host);
  if (!authCheck.authorized) {
    if (priorTask?.status === "in_flight" || baseOwed === "owed") {
      return settleBlockedTask("backstage_model_ungranted", authCheck.message ?? "后台模型未就绪或未获幕后推理授权", "backstage_model_ungranted", authCheck.errorCode ?? "backstage_model_ungranted");
    }
    return fin("blocked", "record", baseOwed, "backstage_model_ungranted", authCheck.message ?? "后台模型未就绪或未获幕后推理授权", {
      outcomeReason: "backstage_model_ungranted", errorCode: authCheck.errorCode ?? "backstage_model_ungranted", retryable: false,
    });
  }
  const mb = authCheck.mainBrain, subscriptionKey = authCheck.subscriptionKey;
  const directProvider = authCheck.defaultProvider || host.defaultProviderId || "kulo-gateway", directModel = authCheck.defaultModel;

  const resolveCap = (doc: BackstageBudgetDurableState) =>
    input.dailyCapUnrequested !== undefined ? Math.max(0, Math.min(DEFAULT_UNREQUESTED_BACKSTAGE_DAILY_CAP, Math.trunc(input.dailyCapUnrequested))) : doc.dailyCapUnrequested;
  const preAdmit = await host.harness.commit(async (tx) => {
    const doc = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(doc);
    const ts = evalNow(), curDay = formatBackstageDayKey(ts, host.timezone?.()), cap = resolveCap(doc);
    const bucket = getOrCreateDailyBucket(doc, curDay, ts);
    if (track === "unrequested" && bucket.unrequestedCalls >= cap) {
      if (doc.reviewTasks?.[candKey]?.status === "in_flight") {
        saveTask(doc, { status: "settled", lastOutcome: "blocked", lastDisposition: "record", outcomeReason: "unrequested_daily_cap_reached", retryable: false, updatedAt: ts });
        doc.revision++;
      }
      return { allowed: false as const, cap };
    }
    saveTask(doc, { status: "in_flight", retryable: true, attempts: (doc.reviewTasks?.[candKey]?.attempts ?? 0) + 1, updatedAt: ts });
    doc.revision++;
    return { allowed: true as const, cap };
  }, BG);
  if (!preAdmit.allowed) {
    return fin("blocked", "record", baseOwed, "unrequested_daily_cap_reached", `今日自发幕后判断已达上限 (${preAdmit.cap}/${preAdmit.cap})`, {
      outcomeReason: "unrequested_daily_cap_reached", retryable: false,
    });
  }

  let voice = await loadBackstageVoiceContext(host, input.projectId);
  let verifiedSupplementary: BackstageEvidenceItem[] = [];

  const verifyLiveInputAuthorityAndTombstones = async (suppItems: readonly BackstageEvidenceItem[], extraTexts: readonly (string | undefined)[]) => {
    const liveStage = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1);
    if (!liveStage.ok) throw new BackstageBeforeSendAbort("cancelled", liveStage.reason ?? "authority_revoked");
    const [lAsst, lState, lPersonal, lDeliv] = await Promise.all([host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(PersonalityDoc, BG), host.harness.snapshot(ProactiveDeliveryDoc, BG)]);
    const liveTerms = forgottenForScope(lPersonal, input.projectId, "relationship"), hostConnMap = new Map<string, boolean>();
    if (host.isConnectorEnabled) {
      for (const s of new Set([...rawBoundEvents, ...suppItems].map((i) => resolveEvidenceSourceApp(i.sourceApp, i.accountId)).filter(isExternalEvidenceSource))) hostConnMap.set(s, Boolean(await host.isConnectorEnabled(s)));
    }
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
    return { lAsst, lState, liveTerms };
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
    const beforeSend = async () => {
      if (input.signal?.aborted || (await host.isForegroundBusy?.())) throw Object.assign(new Error("Foreground preempted"), { name: "AbortError" });
      const liveModelAuth = await inspectBackstageInferenceAuthorization(host);
      if (!liveModelAuth.authorized) throw new BackstageBeforeSendAbort("blocked", liveModelAuth.errorCode ?? "backstage_model_ungranted", liveModelAuth.errorCode ?? "backstage_model_ungranted", liveModelAuth.message);
      if (mb && subscriptionKey) {
        if (!liveModelAuth.mainBrain || liveModelAuth.subscriptionKey !== subscriptionKey || liveModelAuth.mainBrain.provider !== mb.provider || liveModelAuth.mainBrain.modelId !== mb.modelId || liveModelAuth.mainBrain.clientId !== mb.clientId) {
          throw new BackstageBeforeSendAbort("blocked", "backstage_subscription_binding_drifted", "backstage_subscription_binding_drifted", "幕后订阅主脑绑定在发送前已变更");
        }
      } else if (liveModelAuth.mainBrain || liveModelAuth.defaultProvider !== directProvider || liveModelAuth.defaultModel !== directModel) {
        throw new BackstageBeforeSendAbort("blocked", "backstage_model_ungranted", "backstage_model_ungranted", "幕后直连主脑绑定在发送前已变更");
      }
      const { liveTerms: sendTerms } = await verifyLiveInputAuthorityAndTombstones(extraEvidence, priorTexts);
      if (sendTerms.length && findMatchingForgottenTerm(userPayload, sendTerms)) throw new BackstageBeforeSendAbort("cancelled", "forgotten_term_revoked");
      if (!countedThisInvoke) {
        const sendTs = evalNow(); invokeDayKey = formatBackstageDayKey(sendTs, host.timezone?.());
        if (!sessionSlotCharged) {
          const admitAtSend = await host.harness.commit(async (tx) => {
            const doc = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(doc);
            const cap = resolveCap(doc), bucket = getOrCreateDailyBucket(doc, invokeDayKey, sendTs);
            if (track === "unrequested" && bucket.unrequestedCalls >= cap) return { allowed: false as const, cap };
            if (track === "unrequested") bucket.unrequestedCalls++; else bucket.requestedCalls++;
            bucket.updatedAt = sendTs; doc.revision++; return { allowed: true as const, cap };
          }, BG);
          if (!admitAtSend.allowed) throw new BackstageBeforeSendAbort("blocked", "unrequested_daily_cap_reached", "unrequested_daily_cap_reached", `今日自发幕后判断已达上限 (${admitAtSend.cap}/${admitAtSend.cap})`);
          sessionSlotCharged = true; chargedDayKey = invokeDayKey;
        }
        countedThisInvoke = true; llmCalls++;
      }
    };
    const raw = mb && subscriptionKey
      ? await host.ambient.completeInstalled(mb, subscriptionKey, { purpose: "backstage_review", systemPrompt, userContent: userPayload, maxTokens, signal: input.signal, beforeSend, onUsage: (t) => { callTokens = t; } })
      : await host.ambient.completeBoundText(directProvider, directModel!, { purpose: "backstage_review", thinkingLevel: authCheck.thinkingLevel, systemPrompt, userContent: userPayload, maxTokens, signal: input.signal, beforeSend, onUsage: (t) => { callTokens = t; } });
    const estIn = Math.ceil((systemPrompt.length + userPayload.length) / 4), estOut = Math.ceil(raw.length / 4);
    const headroom = !mb || mb.thinkingLevel !== "off" ? BACKSTAGE_THINKING_HEADROOM_TOKENS : 0;
    await host.harness.commit(async (tx) => {
      const ts = evalNow(), b = await tx.doc(BackstageBudgetDoc), bucket = getOrCreateDailyBucket(b, invokeDayKey, ts);
      bucket.llmCalls++; if (mb) bucket.subscriptionCalls++;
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
    if (err instanceof BackstageBeforeSendAbort) {
      return err.kind === "blocked" ? settleBlockedTask(err.reason, err.message, err.reason, err.errorCode) : settleCancelled(err.reason, llmCalls > 0);
    }
    const c = classifyInferenceError(err, Boolean(await host.isForegroundBusy?.()));
    return settleFailure(c.outcome, c.reason, c.errorCode);
  }

  if (verdict.ok && verdict.outcome === "needs_evidence") {
    const stage2 = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1);
    if (!stage2.ok) return settleCancelled(stage2.reason ?? "revoked_before_evidence", true);
    if (!host.fetchAuthorizedEvidence) return settleFailure("uncertain", "evidence_callback_unavailable");
    const [preEvAsst, preEvState] = await Promise.all([host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG)]);
    const preEvObsEpochAtStart = snapshotObservedConnectorEpochs(host.harness, preEvAsst);
    let fetched: BackstageAuthorizedEvidenceResult;
    try {
      fetched = await host.fetchAuthorizedEvidence({ query: verdict.query, topicId, conversationId: stage1.conversationId, projectId: input.projectId ?? null, sourceApp, authEpoch: stage1.authEpoch, maxItems: MAX_EVIDENCE_ITEMS, maxChars: MAX_EVIDENCE_CHARS });
    } catch { return settleFailure("uncertain", "evidence_fetch_failed"); }
    usedEvidencePass = true;
    if (!fetched.authorized) {
      return settleBlockedTask(verdict.whyEvidence, fetched.reason ?? "补证超出授权范围", fetched.reason ?? "evidence_query_unauthorized");
    }
    if (fetched.signalCoverage) signalCoverage = fetched.signalCoverage;

    const stage2Post = await captureAuthoritySnapshot(host, { ...authSpec, conversationId: stage1.conversationId }, stage1);
    if (!stage2Post.ok) return settleCancelled(stage2Post.reason ?? "revoked_during_evidence", true);
    const [postEvAsst, postEvState, postEvPersonal] = await Promise.all([
      host.harness.snapshot(AssistantDoc, BG), host.harness.snapshot(KuloStateDoc, BG), host.harness.snapshot(PersonalityDoc, BG),
    ]);
    const liveTerms = forgottenForScope(postEvPersonal, input.projectId, "relationship");
    const addedMidFlightTerms = liveTerms.filter((t) => !initialTermNorms.has(t.normalized || t.term.trim().toLowerCase()));
    voice = { ...voice, forgottenTerms: liveTerms };
    const rawItems = (fetched.items ?? []).filter((it) => Boolean(it && !isPrivateHealthEvidence(it))).map((it) => {
      const effSrc = resolveEvidenceSourceApp(it.sourceApp, it.accountId);
      return compact({
        ...it, sourceApp: effSrc || undefined, scope: it.scope ?? expectedScope,
        authEpoch: it.authEpoch ?? (isExternalEvidenceSource(effSrc) ? computeProactiveAuthEpoch(preEvAsst, preEvState, topicId, effSrc) : undefined),
        observedEpoch: it.observedEpoch ?? (isExternalEvidenceSource(effSrc) ? preEvObsEpochAtStart(effSrc) : undefined),
      });
    });
    const hostConnMap = new Map<string, boolean>();
    if (host.isConnectorEnabled) {
      for (const src of new Set(rawItems.map((i) => i.sourceApp).filter((s): s is string => isExternalEvidenceSource(s)))) hostConnMap.set(src, Boolean(await host.isConnectorEnabled(src)));
    }
    let revokedByAuth = 0, droppedByTombstone = 0, hitMidFlightTombstone = false;
    const authFilteredItems: BackstageEvidenceItem[] = [];
    for (const it of rawItems) {
      if (!isEvidenceItemSourceLive(it, { harness: host.harness, asstDoc: postEvAsst, stateDoc: postEvState, topicId, projectId: input.projectId, requireActive: true, hostConnMap })) { revokedByAuth++; continue; }
      if (addedMidFlightTerms.length && hasForgottenHitInEvidence(it, addedMidFlightTerms)) hitMidFlightTombstone = true;
      if (hasForgottenHitInEvidence(it, liveTerms)) { droppedByTombstone++; continue; }
      authFilteredItems.push(it);
    }
    if (verdict.query.sourceApps?.length) {
      for (const qSrc of verdict.query.sourceApps) {
        const effQ = resolveEvidenceSourceApp(qSrc);
        if (isExternalEvidenceSource(effQ)) {
          const baseQ = effQ.includes(":") ? effQ.split(":")[0]! : effQ;
          if (!isAssistantAppActive(postEvAsst, effQ) || postEvAsst?.mutedApps?.includes(effQ) || postEvAsst?.mutedApps?.includes(baseQ) || preEvObsEpochAtStart(effQ) !== getObservedConnectorEpoch(host.harness, postEvAsst, effQ) || (host.isConnectorEnabled && !(await host.isConnectorEnabled(effQ)))) revokedByAuth++;
        }
      }
    }
    if (revokedByAuth > 0) return settleBlockedTask(verdict.whyEvidence, "补证来源在查询期间已撤权或授权代次变更，拒绝继续推理", "evidence_source_revoked");
    if (hitMidFlightTombstone) return settleCancelled("forgotten_term_revoked", true);
    verifiedSupplementary = sanitizeBackstageEvidenceItems(authFilteredItems, redact, MAX_EVIDENCE_ITEMS, MAX_EVIDENCE_CHARS, liveTerms);
    if (!verifiedSupplementary.length && droppedByTombstone > 0) return settleBlockedTask(verdict.whyEvidence, "补证来源命中遗忘墓碑，拒绝继续推理", "evidence_forgotten_tombstone");
    try {
      const p1Texts = [verdict.whyEvidence, verdict.whyDelivery, verdict.query.query];
      verdict = parseBackstageVerdict(await invokeOnce(false, verifiedSupplementary, p1Texts), { allowEvidencePass: false, redact, forgottenTerms: voice.forgottenTerms });
    } catch (err) {
      if (err instanceof BackstageBeforeSendAbort) {
        return err.kind === "blocked" ? settleBlockedTask(err.reason, err.message, err.reason, err.errorCode) : settleCancelled(err.reason, true);
      }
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
    const txTerms = forgottenForScope(txPersonal, input.projectId, "relationship");

    const rawEventRevoked = rawBoundEvents.some((ev) =>
      !isEvidenceItemSourceLive(ev, { harness: host.harness, asstDoc: txAsst, stateDoc: txState, topicId, projectId: input.projectId, requireActive: Boolean(input.requireConnectorActive), hostConnMap: preCommitConnMap })
      || hasForgottenHitInEvidence(ev, txTerms));
    const candTextTombstoned = [input.title, input.summary, input.sourceLabel].some((f) => Boolean(f && findMatchingForgottenTerm(f, txTerms)));
    if (rawEventRevoked || candTextTombstoned || verifiedSupplementary.some((it) =>
      !isEvidenceItemSourceLive(it, { harness: host.harness, asstDoc: txAsst, stateDoc: txState, topicId, projectId: input.projectId, requireActive: true, hostConnMap: preCommitConnMap })
      || hasForgottenHitInEvidence(it, txTerms))) {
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
    const linkedOwed = Object.values(continuityDoc.commitments).filter((c) =>
      isCommitmentOwed(c) && ((input.goalId && c.goalId === input.goalId) || (input.deliveryRecordKey && c.deliveryRecordKey === input.deliveryRecordKey)));
    const mustPreserveOwed = baseOwed === "owed" || existingRec?.deliveryStatus === "owed" || existingRec?.deliveryStatus === "deferred" || linkedOwed.length > 0;
    if (linkedOwed.length > 0) preserveCommitmentsOwedInDoc(continuityDoc, linkedOwed, commitNow);

    const needsExternalSettle = (input.deferTaskSettleToCaller === true && (finalDisposition === "deliver" || finalDisposition === "wake_owner" || finalDisposition === "attach_next") && !input.handoffSettled && !input.publicationRef)
      || (finalDisposition === "wake_owner" && !input.handoffSettled);
    let deliveryStatus: ProactiveDeliveryStatus = prefDeferred
      ? "deferred" : finalDisposition === "deliver" ? "owed"
      : mustPreserveOwed ? (existingRec?.deliveryStatus === "deferred" ? "deferred" : "owed") : "none";
    if (finalDisposition === "attach_next" && !input.deferTaskSettleToCaller && (finalDraft || finalVerdict.whyEvidence)) {
      await enqueuePrivateAttachNextInTx(tx, { conversationId: stage3.conversationId, topicId, projectScope: input.projectId ?? null, summary: finalDraft ?? scrubText(input.summary, redact, 600), why: finalWhyDelivery, createdAt: commitNow });
    }
    if (input.deliveryRecordKey) {
      const settled = await settleProactiveDeliveryInTx(tx, input.deliveryRecordKey, { reviewOutcome: finalOutcome, disposition: finalDisposition, deliveryStatus, outcomeReason: prefDeferred ? "proactive_preferences_quiet_hours" : "backstage_reviewed", now: commitNow });
      if (settled) deliveryStatus = settled.deliveryStatus;
    }

    const isTerminallySettled = !needsExternalSettle && (
      finalOutcome === "silent_decided" || (finalOutcome === "prepared" && finalDisposition !== "wake_owner")
      || deliveryStatus === "deferred" || (finalOutcome === "publish_requested" && (deliveryStatus === "published" || Boolean(input.publicationRef) || input.handoffSettled === true))
    );
    if (isTerminallySettled) {
      recordDigestedFingerprintInDoc(budgetDoc, candKey, fingerprint);
      saveTask(budgetDoc, { status: "settled", conversationId: stage3.conversationId, lastOutcome: finalOutcome, lastDisposition: finalDisposition, outcomeReason: prefDeferred ? "proactive_preferences_quiet_hours" : "backstage_reviewed", retryable: false, updatedAt: commitNow });
    } else {
      if (budgetDoc.lastInputFingerprints[candKey] === fingerprint) delete budgetDoc.lastInputFingerprints[candKey];
      const waitReason = finalDisposition === "wake_owner" ? "awaiting_owner_wake_handoff" : finalDisposition === "attach_next" ? "awaiting_atomic_handoff" : "awaiting_atomic_publication";
      saveTask(budgetDoc, { status: "retry_pending", conversationId: stage3.conversationId, lastOutcome: finalOutcome, lastDisposition: finalDisposition, outcomeReason: waitReason, retryable: true, updatedAt: commitNow });
    }
    budgetDoc.revision++;

    return fin(finalOutcome, finalDisposition, deliveryStatus, finalVerdict.whyEvidence, finalWhyDelivery, {
      draftText: finalDisposition === "deliver" || (input.deferTaskSettleToCaller && finalDisposition === "attach_next") ? finalDraft : undefined,
      outcomeReason: prefDeferred ? "proactive_preferences_quiet_hours" : "backstage_reviewed",
      retryable: !isTerminallySettled,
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
