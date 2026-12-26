import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { IdentitySaved, VerificationReceipt } from "@kulo/protocol";
import { ActionConfirmationsDoc, effectiveConfirmationEffect, type PendingActionConfirmation } from "./action-confirmations.js";
import type { AssistantDurableState } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { isRecord } from "./core/validation.js";
import { DeliveryReceiptDoc, deliveryReceiptKey } from "./delivery-receipts.js";
import { scheduleAuthorityDenied } from "./schedule-authority.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { normalizeContinuityTicketId, WorkContinuityDoc, type CheckBackRecord, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import type { PendingOwnerWakeRecord } from "./work-handoff.js";
import type { RequiredVerificationCriterionInput, VerificationContentSourceKind } from "./work-verification.js";

export const CONTINUITY_HIGHWATER_FILENAME = "continuity-highwater.json" as const;
export const CONTINUITY_DIGEST_VERSION = 2 as const;
export const BACKUP_RESTORE_PAUSE_REASON = "检测到旧备份恢复，已冻结历史自动任务，请重新确认授权" as const;
export const MAX_STEP_AUTO_RETRIES = 1, NO_PROGRESS_CIRCUIT_BREAKER_THRESHOLD = 2;

export type DispatchPhase = "not_sent" | "dispatch_started";
export type GoalWaveStepStatus = "pending" | "in_flight" | "rework_pending" | "reconcile_required" | "accepted" | "failed" | "blocked" | "paused";
export type GoalWaveStatus = "pending" | "running" | "paused" | "blocked" | "completed";
export type GoalWavePlanStatus = "active" | "paused" | "blocked" | "completed" | "cancelled";
export type CircuitBreakerTriggerKind = "consecutive_no_progress" | "chain_retry_exhausted" | "auth_expired" | "unknown_external_effect";
export type ExternalEffectLedgerStatus = "in_flight" | "reconcile_required" | "applied" | "not_applied";
export type WaveStepAttemptOutcome = "in_flight" | "accepted" | "rework" | "failed" | "circuit_broken" | "reconcile_required" | "interrupted_reset" | "not_sent_reset" | "stale_generation" | "backup_frozen_reset";

export interface WaveStepAttemptRecord { attemptNumber: number; generation: number; reservationId: string; activeSource: string; dispatchPhase?: DispatchPhase; reservedAt: number; settledAt?: number; outcome: WaveStepAttemptOutcome }
export interface InFlightWaveStep {
  workspaceProjectId?: string; workspaceEpoch?: number;
  reservationId: string; reservedGeneration: number; reservedAuthEpoch: string; reservedBreakerEpoch?: number;
  reservedPlanRevision?: number; activeSource: string; attemptNumber: number; externalEffectKey?: string;
  expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  dispatchPhase?: DispatchPhase; effectVerified?: boolean; reservedAt: number;
}
export interface GoalWaveStep {
  workspaceProjectId?: string; workspaceEpoch?: number;
  invalidatedReceipts?: Array<{ projectId: string; workspaceEpoch: number; receipt: VerificationReceipt; evidenceIds?: string[]; assetIds?: string[] }>;
  id: string; title: string; required: boolean; primarySource: string; authorizedFallbackSources: string[]; activeSource: string; triedSources: string[];
  ticketId?: string; ticketRunEpoch?: number; evidenceIds?: string[]; assetIds?: string[]; acceptanceText?: string; requiredCriteriaIds: string[];
  externalEffectKey?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  status: GoalWaveStepStatus; attemptCount: number; reworkCount: number; recoveryCount: number;
  attemptHistory?: WaveStepAttemptRecord[]; inFlight?: InFlightWaveStep; latestReceipt?: VerificationReceipt;
  deliverableRevision?: string; assetId?: string; checkpointSummary?: string; verifiedEvidenceRefs: string[]; lastError?: string;
}
export interface GoalWave { id: string; index: number; title: string; dependsOn: string[]; status: GoalWaveStatus; waveSteps: GoalWaveStep[] }
export interface GoalCircuitBreakerState {
  triggered: true; triggerKind: CircuitBreakerTriggerKind; reason: string; waveId: string; stepId: string;
  missingPrerequisite: string; consecutiveNoProgress: number; triggeredAt: number; notifiedOnce: true; blockedDeliveryKey: string;
}
export interface GoalProgressSnapshot { passedRequiredCriteria: string[]; verifiedEvidenceKeys: string[]; verifiedDeliverableFingerprints: string[]; activeBlockers: string[] }
export interface GoalWavePlan {
  goalId: string; planRevision: number; breakerEpoch?: number; authorizedSources: string[]; pinnedTicketRunEpochs?: Record<string, number>;
  activeReservations?: Record<string, InFlightWaveStep>;
  backupFrozen?: boolean; currentWaveIndex: number; waves: GoalWave[]; status: GoalWavePlanStatus; pauseReason?: string;
  circuitBreakerReason?: string; circuitBreaker?: GoalCircuitBreakerState; progressSnapshot: GoalProgressSnapshot;
  reconfirmedByEntryId?: number; createdAt: number; updatedAt: number;
}
export interface ExternalEffectLedgerRecord {
  externalEffectKey: string; goalId: string; goalGeneration?: number; goalAuthEpoch?: string; planRevision: number; waveId: string; stepId: string;
  reservationId: string; reservedGeneration: number; reservedAuthEpoch: string; activeSource?: string; source: string;
  expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  ticketId?: string; ticketRunEpoch?: number; topicId?: string; conversationId?: number; dispatchPhase?: DispatchPhase;
  status: ExternalEffectLedgerStatus; verifiedSummary?: string; verifiedAssetId?: string; lastReason?: string; createdAt: number; updatedAt: number;
}
export interface ReservedGoalWaveStep {
  goalId: string; waveId: string; stepId: string; planRevision: number; authorizedSources: string[]; authorizedFallbackSources: string[];
  requiredCriteriaIds: string[]; acceptanceText?: string; stepEvidenceIds?: string[]; stepAssetIds?: string[];
  stepTicketId?: string; goalTicketId?: string; reservation: InFlightWaveStep;
}
export interface StepRunnerOutput {
  state?: "ready" | "failed" | "blocked"; summary: string; deliverable?: string; sourceUnavailable?: boolean; requestedFallbackSource?: string;
  effectVerified?: boolean; pendingEffects?: readonly string[];
  criteria?: ReadonlyArray<{ id: string; result: P.VerificationCriterionStatus; evidenceIds?: readonly string[]; evidenceRefs?: readonly string[]; gap?: string }>;
}
export interface ExecutedGoalWaveStep {
  reserved: ReservedGoalWaveStep; usedSource: string; triedSources: string[]; state: "ready" | "failed" | "blocked";
  checkpointSummary: string; deliverableText?: string; assetId?: string; effectVerified?: boolean; effectAttempted?: boolean; preRunnerAbort?: boolean; authExpired?: boolean;
  pendingEffects: string[]; delegationInjectionIgnored: boolean; criteria: Array<RequiredVerificationCriterionInput & { rawEvidenceIds?: string[] }>;
  logicalEvidenceKeys: string[]; error?: string;
}
export interface RelationshipFactInput { id?: string; text: string; epistemic: "confirmed" | "inferred"; sourceKind?: VerificationContentSourceKind; privateHealth?: boolean }
export interface RelationshipEvolutionProposal {
  id: string; conversationId: number; topicId: string; status: "pending_confirmation" | "applying" | "applied" | "rejected";
  proposedByEntryId: number; minConfirmEntryId: number; expectedSha256: string | null; expectedRelationshipSha256: string | null; directoryRevision: number;
  baseContent: string; proposedContent: string; targetSha256?: string; renderedTargetContent?: string; applyingByEntryId?: number; lastSavedReceipt?: IdentitySaved;
  unifiedDiff: string; summary: string; confirmedFactRefs: string[]; payloadHash: string;
  confirmToken?: string; confirmedByEntryId?: number; appliedAt?: number; createdAt: number; updatedAt: number;
}
export interface PendingDispatchHighwaterEntry {
  goalId: string; waveId: string; stepId: string; externalEffectKey?: string; at: number;
}
export interface ContinuityHighwaterBeacon {
  maxEpoch: number; lastStateDigest: string; digestVersion?: number; updatedAt?: number;
  pendingDispatchReservations?: Record<string, PendingDispatchHighwaterEntry>;
}
export interface ConsumedGoalReconfirmRecord { goalId?: string; goalIds: string[]; allowBatchAll: boolean; freezeEpoch?: number; restoredGeneration?: number }
export interface GoalConvergenceDurableState {
  revision: number; committedEpoch: number; backupFrozen?: boolean; backupFreezeReason?: string; unverifiedReplica?: boolean; lastFrozenReplicaToken?: string;
  frozenAfterEntryIdByConv?: Record<string, number>; reconfirmedGoalIds?: Record<string, number>;
  frozenPendingWakes?: Record<string, PendingOwnerWakeRecord & { backupFrozen?: boolean }>;
  consumedGoalReconfirmEntries?: Record<string, ConsumedGoalReconfirmRecord>;
  consumedConfirmEntryIds?: Record<string, string>;
  consumedRelationshipConfirmEntries?: Record<string, string>;
  plans: Record<string, GoalWavePlan>; externalEffects: Record<string, ExternalEffectLedgerRecord>;
  relationshipProposals: Record<string, RelationshipEvolutionProposal>;
}
export type ExternalEffectVerificationOutcome =
  | { status: "applied"; summary?: string; deliverable?: string; assetId?: string; criteria?: ReadonlyArray<{ id: string; result: P.VerificationCriterionStatus; evidenceIds?: readonly string[]; evidenceRefs?: readonly string[]; gap?: string }> }
  | { status: "not_applied" }
  | { status: "unknown"; reason?: string };

export type FreezableGoalRecord = GoalRecord & {
  backupFrozen?: boolean; frozenAfterEntryId?: number; frozenAtGeneration?: number;
  frozenReason?: string; frozenHighwaterEpoch?: number; reconfirmedByEntryId?: number;
};
export type FreezableCheckBackRecord = CheckBackRecord & { backupFrozen?: boolean; frozenAfterEntryId?: number };
export type FreezableWorkContinuityState = WorkContinuityDurableState & { backupRestoreFrozen?: boolean; mutationEpoch?: number };

export const GoalConvergenceDoc = defineDoc<GoalConvergenceDurableState & JsonObject>({
  kind: "kulo.goal_convergence", version: 1, scope: "session", checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
  initial: () => ({ revision: 0, committedEpoch: 0, plans: {}, externalEffects: {}, relationshipProposals: {} }) as unknown as GoalConvergenceDurableState & JsonObject,
});

export const REJECT_CONFIRM_RE = /^(?:拒绝|不同意|不确认|取消|不要|别改|算了|暂不|no\b|reject\b|cancel\b|decline\b)/iu;
export const NON_EFFECT_DELIVERY_ACTIONS = new Set([
  "chat.send", "chat.abort", "chat.retry",
  "assistant.event", "assistant.item_action", "assistant.dismiss", "assistant.snooze", "assistant.acknowledge",
  "ui.card_submit", "ui.action", "proactive.notification",
  "ticket.steer", "ticket.retry", "ticket.stop", "ticket.close", "ticket.resume_override",
  "schedule.stop", "schedule.delete",
]);
export const CONNECTOR_QUALIFIER_RE = /^(?:lark|spark|spark-mail|home-assistant|ha|apple-health|github|slack|docs|env|device)(?::|$)/i;

export const normConnectorFamily = (raw: string | undefined): string => {
  const low = raw?.trim().toLowerCase() ?? "";
  return low === "spark-mail" ? "spark" : low === "ha" ? "home-assistant" : low;
};

export function parseContinuityTicketRef(raw: string | undefined): { ticketId: string; declaredRunEpoch?: number } | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const body = trimmed.replace(/^ticket:/i, "").trim();
  if (!body) return null;
  if (!body.includes(":")) return { ticketId: body };
  const m = /^([^:]+):e([1-9]\d*)$/i.exec(body);
  return m ? { ticketId: m[1]!.trim(), declaredRunEpoch: Number(m[2]) } : null;
}

export function isTicketBoundToAnotherStepInPlan(
  plan: Readonly<GoalWavePlan> | undefined, ticketId: string, currentStepId?: string, currentWaveId?: string,
): boolean {
  if (!plan || !ticketId) return false;
  return plan.waves.some((w) => w.waveSteps.some((s) => {
    const isSameStep = currentWaveId !== undefined ? (w.id === currentWaveId && s.id === currentStepId) : s.id === currentStepId;
    return !isSameStep && (parseContinuityTicketRef(s.ticketId)?.ticketId ?? normalizeContinuityTicketId(s.ticketId)) === ticketId;
  }));
}

function isModelOrDigestAccountRef(rawVal: string, hasExecutorModelClient: boolean): boolean {
  const trimmed = rawVal.trim();
  if (!trimmed) return true;
  const stripped = trimmed.replace(/^(?:account|profile|acct):/i, "").trim().toLowerCase();
  if (CONNECTOR_QUALIFIER_RE.test(stripped)) return false;
  if (hasExecutorModelClient) return true;
  return /^[0-9a-f]{16,128}$/i.test(trimmed)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)
    || /^(?:openai|openai-codex|codex|anthropic|claude|google|gemini|antigravity|opencode|pi|cursor|windsurf|ollama|omlx|vllm|openrouter|deepseek|qwen|xai|mistral|acp|member|ext|del|delegation|sha256|fp|hash|tok|sess|key|sub|uid|usr|org)(?:[:/_-]|$)/i.test(trimmed)
    || /^acct[_-]/i.test(trimmed)
    || /[@/\s=]/.test(trimmed);
}

export function resolveEffectiveTicketConnectorSources(
  tk: Readonly<P.TicketRecord>, stepSource: string | undefined, goal?: Readonly<GoalRecord>,
  plan?: Readonly<GoalWavePlan>, currentStepId?: string, currentWaveId?: string,
  asstDoc?: Readonly<Pick<AssistantDurableState, "lark" | "mutedApps">>,
): string[] | null {
  if (isTicketBoundToAnotherStepInPlan(plan, tk.id, currentStepId, currentWaveId)) return null;
  if (tk.projectId && goal?.projectId && tk.projectId !== goal.projectId) return null;
  const srcTrim = stepSource?.trim() ?? "", srcLow = srcTrim.toLowerCase();
  if (!srcLow) return [];
  const [rawFam, ...restParts] = srcLow.split(":");
  const origAcctRaw = srcTrim.includes(":") ? srcTrim.slice(srcTrim.indexOf(":") + 1).trim() : "";
  const stepFam = normConnectorFamily(rawFam), stepAcct = restParts.join(":").trim() || undefined;
  const origCaseByLow = new Map<string, string>();
  const noteCase = (rawAcct: string | undefined) => {
    const clean = rawAcct?.trim();
    if (clean && !origCaseByLow.has(clean.toLowerCase())) origCaseByLow.set(clean.toLowerCase(), clean);
  };
  if (origAcctRaw) noteCase(origAcctRaw);
  const knownStepFamAccounts = new Set<string>(), otherFamAccounts = new Set<string>();
  let planHasBroadStepFam = false;
  for (const asrc of plan?.authorizedSources ?? []) {
    const trimA = asrc.trim(), low = trimA.toLowerCase(), idx = low.indexOf(":");
    const fam = normConnectorFamily(idx > 0 ? low.slice(0, idx) : low);
    const acct = idx > 0 && idx < low.length - 1 ? low.slice(idx + 1).trim() : "";
    if (idx > 0 && idx < trimA.length - 1) noteCase(trimA.slice(idx + 1));
    if (fam === stepFam) {
      if (acct) knownStepFamAccounts.add(acct); else planHasBroadStepFam = true;
    } else if (acct) otherFamAccounts.add(acct);
  }
  const liveLarkProfiles = stepFam === "lark" && Array.isArray(asstDoc?.lark?.selectedProfiles) && asstDoc.lark.selectedProfiles.length > 0
    ? new Set(asstDoc.lark.selectedProfiles.map((p) => { noteCase(p); return p.trim().toLowerCase(); }).filter(Boolean))
    : undefined;
  const specificConstraints: Array<Set<string>> = [];
  if (stepAcct) specificConstraints.push(new Set([stepAcct]));
  if (!planHasBroadStepFam && knownStepFamAccounts.size > 0) specificConstraints.push(new Set(knownStepFamAccounts));
  const parseExplicitConnector = (rawVal: string): { fam: string; acct?: string } | undefined => {
    const strippedRaw = rawVal.trim().replace(/^(?:account|profile|acct):/i, "").trim(), body = strippedRaw.toLowerCase();
    if (!body || !CONNECTOR_QUALIFIER_RE.test(body)) return undefined;
    const colonIdx = strippedRaw.indexOf(":");
    if (colonIdx > 0 && colonIdx < strippedRaw.length - 1) noteCase(strippedRaw.slice(colonIdx + 1));
    const [qf, ...qr] = body.split(":"), qAcct = qr.join(":").trim() || undefined;
    return { fam: normConnectorFamily(qf), acct: qAcct };
  };
  const extTk = tk as Readonly<P.TicketRecord & { sourceApp?: string; accountRef?: string }>;
  if (extTk.sourceApp?.trim() && extTk.sourceApp.trim().toLowerCase() !== "local") {
    const p = parseExplicitConnector(extTk.sourceApp);
    if (!p || p.fam !== stepFam) return null;
    if (p.acct) specificConstraints.push(new Set([p.acct]));
  }
  if (tk.connectionIds?.length) {
    const parsedConns = tk.connectionIds.map(parseExplicitConnector).filter((x): x is { fam: string; acct?: string } => Boolean(x));
    const sameFam = parsedConns.filter((c) => c.fam === stepFam);
    if (parsedConns.length > 0 && sameFam.length === 0) return null;
    if (sameFam.length > 0 && !sameFam.some((c) => !c.acct)) specificConstraints.push(new Set(sameFam.map((c) => c.acct!)));
  }
  const addAccountConstraint = (rawVal: string | undefined, hasModelClient: boolean): boolean => {
    const trimmed = rawVal?.trim();
    if (!trimmed || trimmed.toLowerCase() === "local") return true;
    const p = parseExplicitConnector(trimmed);
    if (p) {
      if (p.fam !== stepFam) return false;
      if (p.acct) specificConstraints.push(new Set([p.acct]));
      return true;
    }
    if (isModelOrDigestAccountRef(trimmed, hasModelClient)) return true;
    const origBody = trimmed.replace(/^(?:account|profile):/i, "").trim(), body = origBody.toLowerCase();
    if (!body) return true;
    if (otherFamAccounts.has(body) && !knownStepFamAccounts.has(body)) return false;
    noteCase(origBody); specificConstraints.push(new Set([body])); return true;
  };
  if (!addAccountConstraint(extTk.accountRef, false)) return null;
  const hasExecModelClient = Boolean(tk.externalExecution?.clientId || tk.delegation?.executor?.clientId || tk.delegation?.executor?.modelId || tk.memberExecution);
  if (!addAccountConstraint(tk.delegation?.executor?.accountRef, hasExecModelClient)) return null;
  if (tk.scope?.trim() && tk.scope.trim().toLowerCase() !== "local") {
    const trimmedScope = tk.scope.trim(), hasAcctPrefix = /^(?:account|profile):/i.test(trimmedScope);
    const p = parseExplicitConnector(trimmedScope);
    if (p) {
      if (p.fam !== stepFam) return null;
      if (p.acct) specificConstraints.push(new Set([p.acct]));
    } else {
      const origBody = trimmedScope.replace(/^(?:account|profile):/i, "").trim(), body = origBody.toLowerCase();
      if (otherFamAccounts.has(body) && !knownStepFamAccounts.has(body)) return null;
      const isBareConnectorProfile = !tk.workspaceDir && !tk.projectId && !tk.externalExecution && !tk.memberExecution
        && /^[a-z][a-z0-9._-]{1,31}$/i.test(body) && !["all", "root", "main", "none", "read_only", "staged", "direct"].includes(body);
      if (body && (hasAcctPrefix || knownStepFamAccounts.has(body) || Boolean(liveLarkProfiles?.has(body)) || isBareConnectorProfile)) {
        noteCase(origBody); specificConstraints.push(new Set([body]));
      }
    }
  }
  if (tk.delegation?.executor?.bindingKey?.trim()) {
    const p = parseExplicitConnector(tk.delegation.executor.bindingKey);
    if (p) {
      if (p.fam !== stepFam) return null;
      if (p.acct) specificConstraints.push(new Set([p.acct]));
    }
  }
  const allConstraints = [...specificConstraints, ...(liveLarkProfiles && liveLarkProfiles.size > 0 ? [liveLarkProfiles] : [])];
  if (allConstraints.length > 0) {
    const acctMatches = (a: string, b: string) => a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);
    let inter = [...allConstraints[0]!];
    for (let i = 1; i < allConstraints.length; i++) {
      const next = [...allConstraints[i]!], merged: string[] = [];
      for (const a of inter) for (const b of next) if (acctMatches(a, b)) {
        const spec = a.length >= b.length ? a : b;
        if (!merged.includes(spec)) merged.push(spec);
      }
      inter = merged;
      if (inter.length === 0) return null;
    }
    if (specificConstraints.length > 0) return inter.map((acct) => `${stepFam}:${origCaseByLow.get(acct) ?? acct}`);
  }
  return [srcTrim];
}

export function isTicketCompatibleWithStepSource(
  tk: Readonly<P.TicketRecord>, stepSource: string | undefined, goal?: Readonly<GoalRecord>,
  plan?: Readonly<GoalWavePlan>, currentStepId?: string, currentWaveId?: string,
  asstDoc?: Readonly<Pick<AssistantDurableState, "lark" | "mutedApps">>,
): boolean {
  return resolveEffectiveTicketConnectorSources(tk, stepSource, goal, plan, currentStepId, currentWaveId, asstDoc) !== null;
}

export function isLedgerOwnedByStep(
  led: Readonly<ExternalEffectLedgerRecord> | undefined,
  owner: { goalId: string; waveId?: string; stepId?: string; reservationId?: string },
): led is ExternalEffectLedgerRecord {
  return Boolean(
    led && led.goalId === owner.goalId
    && (!owner.waveId || led.waveId === owner.waveId)
    && (!owner.stepId || led.stepId === owner.stepId)
    && (!owner.reservationId || led.reservationId === owner.reservationId),
  );
}

export function validateFrozenEffectExpectation(
  sources: readonly string[], expectedEffectKind?: string, expectedCanonicalTarget?: string,
): void {
  if (expectedEffectKind && NON_EFFECT_DELIVERY_ACTIONS.has(expectedEffectKind)) {
    throw new KuloHttpError(400, "invalid_external_effect_expectation", `非外部副作用动作 '${expectedEffectKind}' 不可作为外部副作用预期类型。`);
  }
  const allowedFamilies = new Set(sources.map((s) => normConnectorFamily(s.split(":")[0])).filter(Boolean));
  if (expectedEffectKind && allowedFamilies.size > 0) {
    const kindFam = normConnectorFamily(expectedEffectKind.split(/[.:_/]/)[0]);
    if (kindFam && kindFam !== "host" && kindFam !== "staged" && !allowedFamilies.has(kindFam)) {
      throw new KuloHttpError(403, "unauthorized_source_expansion", `预期外部动作 '${expectedEffectKind}' 超出步骤授权信息源范围。`);
    }
  }
  if (expectedCanonicalTarget && (expectedCanonicalTarget.includes(":") || expectedCanonicalTarget.includes("/")) && allowedFamilies.size > 0) {
    const targetFam = normConnectorFamily(expectedCanonicalTarget.split(/[:/]/)[0]);
    if (targetFam && targetFam !== "host" && targetFam !== "ticket" && !allowedFamilies.has(targetFam)) {
      throw new KuloHttpError(403, "unauthorized_source_expansion", `预期外部目标 '${expectedCanonicalTarget}' 超出步骤授权信息源范围。`);
    }
  }
}

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function matchesAuthorizedSourceFamily(effectKind: string, canonicalTarget: string, activeSource: string | undefined): boolean {
  const srcFam = normConnectorFamily(activeSource?.split(":")[0]);
  if (!srcFam) return true;
  const kindFam = normConnectorFamily(effectKind.split(/[.:_/]/)[0]);
  const targetFam = normConnectorFamily(canonicalTarget.split(/[:/]/)[0]);
  return kindFam === srcFam && ((!canonicalTarget.includes(":") && !canonicalTarget.includes("/")) || targetFam === srcFam || targetFam === "ticket");
}

function parseTicketTargetPrefix(rawTarget: string | undefined): { ticketId: string; declaredRunEpoch?: number } | null {
  if (!rawTarget || !/^ticket:/i.test(rawTarget)) return null;
  const rest = rawTarget.replace(/^ticket:/i, "").trim();
  if (!rest) return { ticketId: "" };
  const parts = rest.split(":");
  const ticketId = parts[0]?.trim() ?? "";
  if (!ticketId) return { ticketId: "" };
  if (parts.length >= 2 && /^e\d*$/i.test(parts[1]!)) {
    const ep = /^e([1-9]\d*)$/i.exec(parts[1]!);
    return ep ? { ticketId, declaredRunEpoch: Number(ep[1]) } : { ticketId: "" };
  }
  return { ticketId };
}

function verifyReceiptTicketAttribution(
  attr: Record<string, unknown>, expTicketId: string | undefined, expTicketEpoch: number | undefined,
): boolean {
  const rawTicketId = nonEmptyStr(attr.ticketId), rawTicketRef = nonEmptyStr(attr.ticketRef), rawCanon = nonEmptyStr(attr.canonicalTarget);
  const hasRawEpoch = attr.ticketRunEpoch !== undefined;
  const ackEpoch = typeof attr.ticketRunEpoch === "number" && Number.isSafeInteger(attr.ticketRunEpoch) && attr.ticketRunEpoch >= 1
    ? attr.ticketRunEpoch
    : undefined;
  if (hasRawEpoch && ackEpoch === undefined) return false;

  const parsedId = rawTicketId !== undefined ? parseContinuityTicketRef(rawTicketId) : undefined;
  if (rawTicketId !== undefined && !parsedId) return false;
  const parsedRef = rawTicketRef !== undefined ? parseContinuityTicketRef(rawTicketRef) : undefined;
  if (rawTicketRef !== undefined && !parsedRef) return false;
  const parsedCanon = parseTicketTargetPrefix(rawCanon);
  if (parsedCanon && !parsedCanon.ticketId) return false;

  const seenIds = [parsedId?.ticketId, parsedRef?.ticketId, parsedCanon?.ticketId].filter((x): x is string => Boolean(x));
  if (new Set(seenIds).size > 1) return false;

  const suffixEpochs: number[] = [];
  for (const ep of [parsedId?.declaredRunEpoch, parsedRef?.declaredRunEpoch, parsedCanon?.declaredRunEpoch]) {
    if (ep !== undefined) suffixEpochs.push(ep);
  }
  for (const rawField of [rawTicketId, rawTicketRef, rawCanon]) {
    if (!rawField) continue;
    for (const m of rawField.matchAll(/:e(\d+)(?=$|[:/])/gi)) {
      const n = Number(m[1]);
      if (!Number.isSafeInteger(n) || n < 1) return false;
      suffixEpochs.push(n);
    }
  }
  if (new Set(suffixEpochs).size > 1) return false;
  for (const sEp of suffixEpochs) {
    if (expTicketEpoch !== undefined && sEp !== expTicketEpoch) return false;
    if (ackEpoch !== undefined && sEp !== ackEpoch) return false;
    if (ackEpoch === undefined && expTicketEpoch === undefined) return false;
  }

  if (expTicketId) {
    if (expTicketEpoch === undefined || !Number.isSafeInteger(expTicketEpoch) || expTicketEpoch < 1) return false;
    if (!parsedId || parsedId.ticketId !== expTicketId) return false;
    if (parsedId.declaredRunEpoch === undefined || parsedId.declaredRunEpoch !== expTicketEpoch) return false;
    if (seenIds.some((id) => id !== expTicketId)) return false;
    if (ackEpoch === undefined || ackEpoch !== expTicketEpoch) return false;
  } else if (ackEpoch !== undefined && suffixEpochs.some((sEp) => sEp !== ackEpoch)) {
    return false;
  }
  return true;
}

export async function verifyExternalEffectInHub(
  harness: Harness,
  probe: {
    goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string;
    reservationId?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  },
  ctx: Context = BG,
): Promise<ExternalEffectVerificationOutcome> {
  const key = probe.externalEffectKey.trim();
  if (!key) return { status: "unknown", reason: "externalEffectKey 为空" };
  const [acDoc, stDoc, contDoc, convDoc] = await Promise.all([
    harness.snapshot(ActionConfirmationsDoc, ctx), harness.snapshot(KuloStateDoc, ctx),
    harness.snapshot(WorkContinuityDoc, ctx), harness.snapshot(GoalConvergenceDoc, ctx),
  ]);
  const rawLed = convDoc?.externalEffects?.[key];
  const led = isLedgerOwnedByStep(rawLed, { goalId: probe.goalId, waveId: probe.waveId, stepId: probe.stepId }) ? rawLed : undefined;
  const goal = contDoc?.goals?.[probe.goalId];
  const plan = convDoc?.plans?.[probe.goalId], step = plan?.waves.find((w) => w.id === probe.waveId)?.waveSteps.find((s) => s.id === probe.stepId);
  const perStepRes = plan?.activeReservations?.[`${probe.waveId}:${probe.stepId}`];
  const actRes = perStepRes ?? step?.inFlight;
  const distinctExtKeys = new Set([
    key, nonEmptyStr(step?.externalEffectKey), nonEmptyStr(step?.inFlight?.externalEffectKey),
    nonEmptyStr(perStepRes?.externalEffectKey), nonEmptyStr(led?.externalEffectKey),
  ].filter((x): x is string => Boolean(x)));
  if (distinctExtKeys.size > 1) {
    return { status: "unknown", reason: "计划步骤冻结的 externalEffectKey 与在途预留、账本或探针键不一致，拒绝验收并隔离对账" };
  }
  if (convDoc?.externalEffects && Object.values(convDoc.externalEffects).some((e) =>
    e && e.externalEffectKey !== key && isLedgerOwnedByStep(e, { goalId: probe.goalId, waveId: probe.waveId, stepId: probe.stepId, reservationId: nonEmptyStr(probe.reservationId) ?? nonEmptyStr(actRes?.reservationId) }))) {
    return { status: "unknown", reason: "检测到同一步骤预留关联了不同的外部效果账本键，拒绝验收并隔离对账" };
  }
  const expTopicId = led?.topicId ?? goal?.topicId, expConvId = led?.conversationId ?? goal?.conversationId;
  const expResId = nonEmptyStr(probe.reservationId) ?? nonEmptyStr(actRes?.reservationId) ?? nonEmptyStr(led?.reservationId);
  const durableEffKind = nonEmptyStr(actRes?.expectedEffectKind) ?? nonEmptyStr(led?.expectedEffectKind) ?? nonEmptyStr(step?.expectedEffectKind);
  const durableTarget = nonEmptyStr(actRes?.expectedCanonicalTarget) ?? nonEmptyStr(led?.expectedCanonicalTarget) ?? nonEmptyStr(step?.expectedCanonicalTarget);
  const durableDigest = nonEmptyStr(actRes?.expectedOperationDigest) ?? nonEmptyStr(led?.expectedOperationDigest) ?? nonEmptyStr(step?.expectedOperationDigest);
  const probeKind = nonEmptyStr(probe.expectedEffectKind), probeTarget = nonEmptyStr(probe.expectedCanonicalTarget), probeDigest = nonEmptyStr(probe.expectedOperationDigest);
  if ((durableEffKind && probeKind && durableEffKind !== probeKind) || (durableTarget && probeTarget && durableTarget !== probeTarget) || (durableDigest && probeDigest && durableDigest !== probeDigest)) {
    return { status: "unknown", reason: "外部状态探针预期约束与持久化冻结记录不一致" };
  }
  const hasDurableStepOrLedger = Boolean(step || led || actRes);
  const expEffKind = hasDurableStepOrLedger ? durableEffKind : (durableEffKind ?? probeKind);
  const expTarget = hasDurableStepOrLedger ? durableTarget : (durableTarget ?? probeTarget);
  const expDigest = hasDurableStepOrLedger ? durableDigest : (durableDigest ?? probeDigest);
  const expSource = nonEmptyStr(actRes?.activeSource) ?? nonEmptyStr(led?.activeSource) ?? nonEmptyStr(led?.source) ?? nonEmptyStr(step?.activeSource);
  if (!expResId || !expEffKind || !expTarget || !expDigest || NON_EFFECT_DELIVERY_ACTIONS.has(expEffKind)) {
    return { status: "unknown", reason: "步骤或预留记录缺少完整冻结的 reservationId / expectedEffectKind / expectedCanonicalTarget / expectedOperationDigest，拒绝回执验收" };
  }
  const expTicketId = parseContinuityTicketRef(led?.ticketId ?? step?.ticketId ?? goal?.ticketId)?.ticketId;
  const expTicketEpoch = led?.ticketRunEpoch ?? step?.ticketRunEpoch
    ?? (expTicketId ? ((expTicketId === parseContinuityTicketRef(goal?.ticketId)?.ticketId ? goal?.ticketRunEpoch : undefined) ?? plan?.pinnedTicketRunEpochs?.[expTicketId]) : undefined);
  if (expTicketId && (typeof expTicketEpoch !== "number" || !Number.isSafeInteger(expTicketEpoch) || expTicketEpoch < 1)) {
    return { status: "unknown", reason: `绑定工单 '${expTicketId}' 缺少持久化预留代次（ticketRunEpoch），拒绝借用实时工单代次验收` };
  }
  const boundTk = expTicketId ? stDoc?.tickets?.[expTicketId] : undefined;
  const boundTkUnsettledOrDrifted = Boolean(expTicketId && (!boundTk || boundTk.status === "running" || boundTk.status === "pausing" || boundTk.status === "queued" || !boundTk.latestReport || (expTicketEpoch !== undefined && boundTk.runEpoch !== expTicketEpoch)));
  const stripped = key.startsWith("delivery:") ? key.slice(9).trim() : key;
  for (const rk of [...new Set([key, deliveryReceiptKey(key), stripped, deliveryReceiptKey(stripped)].filter(Boolean))]) {
    const dr = await harness.snapshot(DeliveryReceiptDoc, rk, ctx);
    if (!dr || dr.phase === "empty" || NON_EFFECT_DELIVERY_ACTIONS.has(dr.action) || /^(?:assistant\.item|chat\.|ui\.)/.test(dr.action)) continue;
    const ack = isRecord(dr.ack) ? dr.ack : {};
    const effKind = nonEmptyStr(ack.effectKind), canonTarget = nonEmptyStr(ack.canonicalTarget), opDigest = nonEmptyStr(ack.operationDigest), ackResId = nonEmptyStr(ack.reservationId), ackExtKey = nonEmptyStr(ack.externalEffectKey);
    if (ackExtKey && ackExtKey !== key) continue;
    const hasPositiveAttribution = Boolean(
      effKind && !NON_EFFECT_DELIVERY_ACTIONS.has(effKind) && dr.action === effKind
      && (!nonEmptyStr(ack.expectedAction) || dr.action === nonEmptyStr(ack.expectedAction))
      && effKind === expEffKind && matchesAuthorizedSourceFamily(effKind, canonTarget ?? "", expSource)
      && canonTarget === expTarget && opDigest === expDigest && ackResId === expResId
      && nonEmptyStr(ack.goalId) === probe.goalId && nonEmptyStr(ack.waveId) === probe.waveId && nonEmptyStr(ack.stepId) === probe.stepId
      && typeof ack.goalGeneration === "number" && Number.isSafeInteger(ack.goalGeneration) && ack.goalGeneration === probe.reservedGeneration
      && (ack.topicId === undefined || expTopicId === undefined || String(ack.topicId) === expTopicId)
      && (ack.conversationId === undefined || expConvId === undefined || Number(ack.conversationId) === Number(expConvId))
      && verifyReceiptTicketAttribution(ack, expTicketId, expTicketEpoch),
    );
    if (!hasPositiveAttribution) continue;
    if (dr.phase === "admitted" || ack.delivery === "queued" || ack.status === "queued" || ack.status === "pending" || ack.pending === true) {
      return { status: "unknown", reason: `交付回执 ${key} 处于未完成排队/未决态` };
    }
    if (dr.phase === "complete") {
      if (ack.cancelled === true || ack.denied === true || ack.applied === false) return { status: "not_applied" };
      if (ack.ok === false) return { status: "unknown", reason: `交付回执 ${key} 未确认成功` };
      if (boundTkUnsettledOrDrifted && !(parseContinuityTicketRef(String(ack.ticketId ?? ""))?.ticketId === expTicketId && ack.ticketRunEpoch === expTicketEpoch)) {
        return { status: "unknown", reason: `关联工单 '${expTicketId}' 仍在运行无报告或执行代次已变更，拒绝凭非绑定回执确认生效` };
      }
      return { status: "applied", summary: `已从 DeliveryReceiptDoc (${dr.action}) 核实外部动作 ${key} 已完成` };
    }
  }
  const matchesRecordAttribution = (attr: Record<string, unknown>, fallbackKind?: string): boolean => {
    const effKind = nonEmptyStr(attr.effectKind) ?? fallbackKind;
    return Boolean(
      nonEmptyStr(attr.reservationId) === expResId && nonEmptyStr(attr.goalId) === probe.goalId
      && attr.goalGeneration === probe.reservedGeneration && nonEmptyStr(attr.waveId) === probe.waveId && nonEmptyStr(attr.stepId) === probe.stepId
      && nonEmptyStr(attr.canonicalTarget) === expTarget && nonEmptyStr(attr.operationDigest) === expDigest
      && effKind === expEffKind && verifyReceiptTicketAttribution(attr, expTicketId, expTicketEpoch),
    );
  };
  const matchedConf: PendingActionConfirmation | undefined = [...Object.values(acDoc?.byId ?? {}), ...Object.values(acDoc?.byCardId ?? {})].find((r) => {
    if (!r || (expConvId !== undefined && Number(r.conversationId) !== Number(expConvId))) return false;
    const keyHit = r.id === key || r.cardId === key || r.fingerprint === key
      || (r.payload.kind === "staged_apply" && r.payload.commandId === key) || (r.payload.kind === "host_action" && r.payload.requestId === key);
    if (!keyHit) return false;
    const rawPayload = isRecord(r.payload) ? r.payload : {};
    const attr = isRecord((rawPayload as { attribution?: unknown }).attribution) ? (rawPayload as { attribution: Record<string, unknown> }).attribution : rawPayload;
    return matchesRecordAttribution(attr, r.payload.kind);
  });
  if (matchedConf) {
    const eff = effectiveConfirmationEffect(matchedConf);
    if (eff === "confirmed" && matchedConf.status === "approved") return { status: "applied", summary: `已从 ActionConfirmationsDoc 核实确认动作 ${matchedConf.id} 已完成` };
    if (matchedConf.status === "denied" || eff === "failed_pre_dispatch" || ((matchedConf.status === "pending" || matchedConf.status === "pending_orchestrator") && eff === "none")) return { status: "not_applied" };
    return { status: "unknown", reason: matchedConf.lastError ?? `确认动作 ${matchedConf.id} 处于 ${eff} 未决态` };
  }
  if (expTicketId && boundTk && (expTicketEpoch === undefined || boundTk.runEpoch === expTicketEpoch)) {
    const stg = boundTk.workspaceStaging as (Record<string, unknown> & NonNullable<P.TicketRecord["workspaceStaging"]>) | undefined;
    if (stg?.appliedAt && (stg.appliedDigest === key || key === `ticket:${boundTk.id}:staged_apply`) && matchesRecordAttribution(stg, "staged_apply")) {
      return { status: "applied", summary: `已核实工单 ${boundTk.id} 暂存修改已合并落盘` };
    }
    const hitAction = boundTk.outwardActions?.find((a) =>
      (a.label === key || `ticket:${boundTk.id}:${a.kind}:${a.label}` === key || `${boundTk.id}:${a.label}` === key)
      && matchesRecordAttribution(a as unknown as Record<string, unknown>, a.kind));
    if (hitAction) {
      if (boundTk.status === "running" || boundTk.status === "pausing" || boundTk.status === "queued" || !boundTk.latestReport || boundTk.externalExecution?.uncertainReason) {
        return { status: "unknown", reason: `关联工单 ${boundTk.id} 仍在运行或终态未决` };
      }
      return { status: "applied", summary: `已核实工单 ${boundTk.id} 外部动作回执 (${hitAction.kind}:${hitAction.label})` };
    }
  }
  return { status: "unknown", reason: `未找到外部动作 '${key}' 的完整正向归属持久化回执，Fail-Closed 拒绝盲目重放` };
}

export const PSYCH_EVAL_RE = /(?:依恋类型|人格障碍|心理画像|自恋型|讨好型人格|焦虑型依恋|精神分析|neurotic|narcissis|attachment\s+style)/iu;
const NEG_WORD_SRC = "(?:并未|未曾|尚未|暂未|从未|未予|未经|还没(?:有)?|没有|没曾|并不|并非|不是|不曾|不会|不能|不可|不得|禁止|拒绝|不同意|不批准|不确认|不接受|不取消|不删除|不恢复|不解冻|不打算|不准备|不想|不愿(?:意)?|无意|无需|不用|不必|不要|切勿|勿|未(?!来)|没(?!问题|关系|事|错)|别|不|\\b(?:not|never|no|neither|without|refuse(?:\\s+to)?|reject|decline|forbid|prohibit|don't|do\\s+not|didn't|did\\s+not|haven't|have\\s+not|hasn't|has\\s+not|won't|will\\s+not|can't|cannot|shouldn't|should\\s+not|wouldn't|would\\s+not)\\b)";
export const UNDECIDED_OR_CONDITIONAL_RE = /(?:是否|要不要|该不该|应不应该|能不能|可不可以|好不好|行不行|还没决定|尚未决定|未决定|没定下来|没想好|还在考虑|再考虑|考虑一下|待定|不确定|拿不准|犹豫|纠结|\b(?:whether(?:\s+or\s+not)?(?:\s+to)?|undecided|not\s+sure|unsure|haven't\s+decided|have\s+not\s+decided|hasn't\s+decided|still\s+considering|considering\s+whether|let\s+me\s+think)\b)/iu;
const REL_TARGET_VERBS_SRC = "(?:同意|确认|批准|授权|采纳|允许|接受|应用|保存|写入|修改|改|更新|落地|生效|\\b(?:approve|confirm|agree|adopt|apply|save|write|update|accept|allow)\\b)";
const RECONFIRM_TARGET_VERBS_SRC = "(?:恢复|解冻|确认|重新确认|重新启用|重启|启用|开启|继续|执行|推进|跟进|运行|派发|同意|批准|\\b(?:reconfirm|unfreeze|resume|restart|continue|enable|confirm|approve)\\b)";
const WAKE_CANCEL_TARGET_VERBS_SRC = "(?:取消|删除|清除|清理|移除|作废|丢弃|放弃|\\b(?:cancel|delete|remove|clear|drop|discard)\\b)";
const makeClauseNegRe = (verbsSrc: string) => new RegExp(`${NEG_WORD_SRC}(?:[^，,。；;！!？?\\n\\r]{0,12}|[A-Za-z0-9\\s'-]{0,20})${verbsSrc}`, "iu");
const REL_CLAUSE_NEG_RE = makeClauseNegRe(REL_TARGET_VERBS_SRC);
const RECONFIRM_CLAUSE_NEG_RE = makeClauseNegRe(RECONFIRM_TARGET_VERBS_SRC);
const WAKE_CANCEL_CLAUSE_NEG_RE = makeClauseNegRe(WAKE_CANCEL_TARGET_VERBS_SRC);
const STANDALONE_NON_CANCEL_ABORT_RE = /(?:暂不|先不|先别|算了|取消|拒绝|撤回|作罢|\b(?:hold\s+off|cancel|reject|decline)\b)/iu;
const STANDALONE_CANCEL_ABORT_RE = /^(?:拒绝|不同意|不确认|不要|算了|暂不|先不|先别|no\b|reject\b|decline\b)/iu;

export type ConfirmationActionGuardKind = "relationship_approve" | "goal_reconfirm" | "wake_reconfirm" | "wake_cancel";

export function hasNegatedOrUndecidedActionClause(text: string, kind: ConfirmationActionGuardKind): boolean {
  const clean = text.trim();
  if (!clean || INTERROGATIVE_RE.test(clean) || UNDECIDED_OR_CONDITIONAL_RE.test(clean)) return true;
  if (kind === "wake_cancel") {
    if (STANDALONE_CANCEL_ABORT_RE.test(clean)) return true;
  } else if (REJECT_CONFIRM_RE.test(clean) || STANDALONE_NON_CANCEL_ABORT_RE.test(clean)) {
    return true;
  }
  const negRe = kind === "relationship_approve" ? REL_CLAUSE_NEG_RE : kind === "wake_cancel" ? WAKE_CANCEL_CLAUSE_NEG_RE : RECONFIRM_CLAUSE_NEG_RE;
  for (const rawClause of clean.split(/[，,。；;！!？?\n\r]+/u)) {
    const clause = rawClause.trim().replace(/(?:刚才|之前|上次)?(?:尚未|还未|未|没)完成的/gu, "待续的");
    if (!clause) continue;
    if (negRe.test(clause)) return true;
  }
  return false;
}

export const NEGATED_INTENT_RE = REL_CLAUSE_NEG_RE;
export const INTERROGATIVE_RE = /[?？]|(?:吗|呢|星期几|几点|什么意思|怎么弄|为什么|怎么样|如何)\s*$/u;
export const REL_RECEIPT_OR_DEFER_RE = /(?:确认\s*收到|已\s*收到|收到[^\n。；;]{0,24}?(?:提案|方案|更新|约定|偏好|草稿)|知悉|知道了|了解了|先收下|稍后|回头|晚点|待会|改天|以后|之后再|再看|先看(?:一下|看)?|先放(?:着|一放)?|暂不|缓一缓|等等再|\b(?:later|noted|got\s+it|received|acknowledge(?:\s+receipt)?|check\s+later|review\s+later|look\s+at\s+(?:it|this)\s+later|hold\s+on)\b)/iu;
export const REL_ADOPTION_APPROVE_RE = /(?:同意(?:\s*(?:按此|修改|更新|写入|采纳|应用|保存|生效|这条|该|上述|此|提案|方案|协作))?|确认\s*(?:同意|批准|更新|修改|写入|应用|采纳|保存|生效|落地)|批准(?:\s*(?:修改|更新|写入|应用|采纳|保存|关系提案|协作关系|这条|该|提案|方案))?|采纳(?:\s*(?:并|这条|该|提案|方案|更新|修改))?|(?:请|正式|直接|立即)\s*(?:应用|写入|采纳)\s*(?:这条|该|上述)?(?:提案|方案|关系|约定|偏好)|按(?:这个|此|上述)(?:改|更新|修改|保存|写入|应用)|就这么(?:改|更新|定|保存)|\b(?:approve(?:\s+and\s+(?:apply|save))?|confirm\s+(?:and\s+)?(?:apply|update|save|write|adopt)|agree\s+to\s+(?:apply|update|save|adopt)|apply\s+(?:this|the)\s+(?:relationship\s+)?(?:proposal|update))\b)/iu;
export const REL_NON_PROPOSAL_ARTIFACT_RE = /(?:会议纪要|纪要|周报(?!习惯|偏好)|日报(?!习惯|偏好)|月报(?!习惯|偏好)|笔记|文档草稿|报告草稿|附件|表格|截图|代码|保存这(?:份|篇|段)(?!\s*(?:协作关系|关系提案|偏好提案|协作约定))|\b(?:meeting\s+(?:notes|minutes)|save\s+this\s+(?:note|report|document|draft|file))\b)/iu;
export const REL_EXPLICIT_TARGET_RE = /(?:relationship\.md|协作关系|关系(?:演进)?提案|关系更新|协作(?:约定|偏好|习惯)|相处(?:习惯|偏好|方式)|(?:长期|汇报|沟通|工作)(?:偏好|习惯)|演进提案|(?:这条|该|上述|当前)(?:提案|习惯|偏好|约定)|\b(?:relationship\s+(?:proposal|document|agreement|update|evolution)|collaboration\s+(?:proposal|agreement|preference|habit))\b)/iu;
const REL_GENERIC_STOPWORDS_RE = /(?:更新|修改|新增|记录|长期|已确认|用户|协作|项目|工作|沟通|日常|关系|偏好|习惯|约定|提案|方案|格式|方式|常规|请|的|和|与|在|中|把|按|将)/gu;
const GOAL_RECONFIRM_ACTION_RE = /(?:恢复|解冻|重新确认|重新启用|重启|继续(?:执行|推进|跟进|运行|恢复)|确认(?:恢复|继续|执行|解冻)|\b(?:reconfirm|unfreeze|resume|restart|continue\s+(?:executing|running|the\s+goal|goal|task))\b)/iu;
const GOAL_RECONFIRM_NOUN_RE = /(?:目标|任务|计划|波次|复查|\b(?:goal|goals|task|tasks|plan|plans|wave|waves|check[-_ ]?backs?)\b)/iu;
const WAKE_TARGET_NOUN_RE = /(?:唤醒|提醒|待派发|消息提醒|复查提醒|冻结提醒|冻结唤醒|历史提醒|历史唤醒|\b(?:wake|wakes|reminder|reminders)\b)/iu;
const GOAL_ONLY_NOUN_RE = /(?:目标|任务|计划|波次|\b(?:goal|goals|task|tasks|plan|plans|wave|waves)\b)/iu;
const WAKE_CANCEL_ACTION_RE = /(?:取消|删除|清除|清理|移除|作废|丢弃|放弃|不用再提醒|不再提醒|\b(?:cancel|delete|remove|clear|drop|discard)\b)/iu;
const GOAL_RECONFIRM_JOKE_RE = /(?:讲(?:个|刚才的|一个)?笑话|讲故事|聊(?:天|刚才)|说刚才的话|\btell\s+(?:the\s+|a\s+)?joke\b)/iu;
export const SINGLE_ONLY_MODIFIER_RE = /(?:^|[\s，,。；;：:])(?:只|仅|单独|唯独|先只)\s*(?:确认|恢复|解冻|启用|继续|取消|删除)|\b(?:only|just)\s+(?:resume|unfreeze|reconfirm|confirm|cancel|delete)\b/iu;
export const BATCH_WAKE_RECONFIRM_RE = /(?:(?:恢复|解冻|重启|重新确认|继续)\s*(?:全部|所有|全量|本话题(?:的|下)?(?:全部|所有)?)?(?:备份)?(?:冻结|历史|待派发)?(?:的)?\s*(?:唤醒|提醒)|\b(?:resume|unfreeze|reconfirm)\s+all\s+(?:frozen\s+|restored\s+)?(?:wakes|reminders)\b)/iu;
export const BATCH_WAKE_CANCEL_RE = /(?:(?:取消|删除|清除|清理|移除|作废)\s*(?:全部|所有|全量|本话题(?:的|下)?(?:全部|所有)?)\s*(?:备份)?(?:冻结|历史|待派发)?(?:的)?\s*(?:唤醒|提醒)|(?:全部|所有)\s*(?:备份)?(?:冻结|历史|待派发)?(?:唤醒|提醒)\s*(?:都|均|全部)?\s*(?:取消|删除|清除|清理)|\b(?:cancel|delete|clear|remove)\s+all\s+(?:frozen\s+|restored\s+|pending\s+)?(?:wakes|reminders)\b)/iu;
const EXPLICIT_WORK_ID_RE = /\b(?:goal|g|wake|pw|cb|checkback|tkt|ticket|plan|wave|topic)\s*[:：/]\s*[A-Za-z0-9_:-]+|\b(?:goal|g|wake|pw|cb|checkback|tkt|ticket|plan|wave|topic)[-_][A-Za-z0-9_:-]+|\b[A-Za-z]+[-_][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*\b/giu;
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function extractExplicitWorkTargetIds(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(EXPLICIT_WORK_ID_RE)) {
    const tok = m[0]?.trim().replace(/\s*([:：/])\s*/g, (_, sep: string) => (sep === "：" ? ":" : sep));
    if (tok && !/^(?:utf-8|iso-8601|sha-256|zh-cn|en-us)$/i.test(tok)) out.push(tok);
  }
  return [...new Set(out)];
}

export const explicitTokenMatchesGoalId = (tok: string, goalId: string): boolean => {
  const low = tok.toLowerCase(), gid = goalId.toLowerCase();
  return low === gid || low === `goal:${gid}`;
};

export function containsExactIdentifier(text: string, rawId: string): boolean {
  const clean = text.trim(), id = rawId.trim();
  return Boolean(clean && id && new RegExp(`(?<![A-Za-z0-9_:-])${escRe(id)}(?![A-Za-z0-9_:-])`, "u").test(clean));
}

export function containsExactGoalId(text: string, goalId: string): boolean {
  const clean = text.trim(), id = goalId.trim();
  if (!clean || !id) return false;
  if (id.includes(":")) return containsExactIdentifier(clean, id);
  return new RegExp(`(?:(?<![A-Za-z0-9_:/：-])${escRe(id)}|(?<![A-Za-z0-9_-])goal\\s*[:：]\\s*${escRe(id)})(?![A-Za-z0-9_-])`, "iu").test(clean);
}

function containsPhraseTokenBounded(haystack: string, phrase: string): boolean {
  const p = phrase.trim();
  if (!p) return false;
  const pre = /^[A-Za-z0-9_-]/.test(p) ? "(?<![A-Za-z0-9_:/：-])" : "";
  const suf = /[A-Za-z0-9_-]$/.test(p) ? "(?![A-Za-z0-9_-])" : "";
  return new RegExp(`${pre}${escRe(p)}${suf}`, "u").test(haystack);
}

export const isBatchReconfirmAllGoalsIntent = (text: string): boolean => {
  const clean = text.trim();
  if (!clean || SINGLE_ONLY_MODIFIER_RE.test(clean) || hasNegatedOrUndecidedActionClause(clean, "goal_reconfirm")) return false;
  return /(?:(?:恢复|解冻|重启|重新确认|继续执行)\s*(?:全部|所有|全量|各项)\s*(?:冻结|历史|恢复)?(?:的)?\s*(?:目标|任务|计划)|(?:全部|所有)\s*(?:冻结)?(?:目标|任务)\s*(?:都|均|全部)?\s*(?:恢复|解冻|继续执行)|\b(?:resume|unfreeze|reconfirm)\s+all\s+(?:frozen\s+|restored\s+)?(?:goals|tasks)\b)/iu.test(clean);
};

export function doesTextMatchGoalTarget(text: string, goal: Readonly<GoalRecord>, peers: readonly Readonly<GoalRecord>[] = []): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (containsExactGoalId(clean, goal.id)) return true;
  const otherPeers = peers.filter((p) => p.id !== goal.id);
  if (otherPeers.some((o) => containsExactGoalId(clean, o.id))) return false;
  const dist = goal.assistantDistillation.trim(), words = goal.userWords.trim();
  const shadowedByLongerPeer = (cand: string) => otherPeers.some((o) =>
    [o.assistantDistillation.trim(), o.userWords.trim()].some((op) => op.length > cand.length && op.includes(cand) && containsPhraseTokenBounded(clean, op)));
  if (dist.length >= 2 && containsPhraseTokenBounded(clean, dist) && !shadowedByLongerPeer(dist)) return true;
  if (words.length >= 2 && containsPhraseTokenBounded(clean, words) && !shadowedByLongerPeer(words)) return true;
  const otherText = otherPeers.map((p) => `${p.assistantDistillation}\n${p.userWords}`).join("\n");
  return `${dist} ${words}`.split(/[\s,，。；;：:、/()（）「」【】[\]\-]+/u).map((t) => t.trim()).filter((t) => t.length >= 4)
    .some((t) => containsPhraseTokenBounded(clean, t) && !otherText.includes(t));
}

export function hasExplicitGoalReconfirmIntent(text: string, goalId?: string, goal?: Readonly<GoalRecord>): boolean {
  const clean = text.trim();
  if (!clean || hasNegatedOrUndecidedActionClause(clean, "goal_reconfirm") || GOAL_RECONFIRM_JOKE_RE.test(clean)) return false;
  const namesExactGoal = Boolean(goalId && containsExactGoalId(clean, goalId));
  const matchesGoalText = Boolean(goal && doesTextMatchGoalTarget(clean, goal));
  if (WAKE_TARGET_NOUN_RE.test(clean) && !GOAL_RECONFIRM_NOUN_RE.test(clean) && !namesExactGoal && !matchesGoalText) {
    throw new KuloHttpError(403, "confirm_target_kind_mismatch", "用户消息仅请求恢复普通提醒或唤醒（Wake），未授权解冻目标（Goal）。");
  }
  if (namesExactGoal && (REL_ADOPTION_APPROVE_RE.test(clean) || GOAL_RECONFIRM_ACTION_RE.test(clean))) return true;
  return GOAL_RECONFIRM_ACTION_RE.test(clean) && (GOAL_RECONFIRM_NOUN_RE.test(clean) || matchesGoalText);
}

function resolveWakeTopicIdInState(w: Readonly<PendingOwnerWakeRecord>, stateDoc: Readonly<KuloDurableState>): string {
  if (w.topicId?.trim()) return w.topicId.trim();
  if (w.targetKind === "topic" && w.targetKey?.trim()) return w.targetKey.trim().replace(/^topic:/i, "") || "root";
  if (w.ownerId && w.ownerId !== "kulo" && stateDoc.workspaceAgents?.[w.ownerId]?.topicId) return stateDoc.workspaceAgents[w.ownerId]!.topicId!;
  return "root";
}

export function resolveCallerWakeTopicScope(stateDoc: Readonly<KuloDurableState>, callerCid: number, requestedTopicId?: string): string {
  const mappedTopic = stateDoc.conversationToTopic?.[String(callerCid)] ?? (isActiveRootConversation(callerCid, stateDoc) ? "root" : undefined);
  if (!mappedTopic) throw scheduleAuthorityDenied("当前会话未绑定有效话题，无权解冻或取消备份冻结唤醒。");
  if (mappedTopic !== "root" && requestedTopicId?.trim() && requestedTopicId.trim() !== mappedTopic) {
    throw new KuloHttpError(403, "wake_scope_mismatch", `非主会话话题 '${mappedTopic}' 严禁跨话题操作 '${requestedTopicId}' 的冻结唤醒。`);
  }
  return mappedTopic;
}

export function isWakeAllowedInCallerScope(w: Readonly<PendingOwnerWakeRecord>, stateDoc: Readonly<KuloDurableState>, callerTopicId: string, text: string): boolean {
  const wakeTopic = resolveWakeTopicIdInState(w, stateDoc);
  if (callerTopicId !== "root") return wakeTopic === callerTopicId;
  if (/(?:本|当前|这个|该)(?:话题|会话)|\bthis\s+(?:topic|chat|conversation)\b/iu.test(text)) return wakeTopic === "root";
  return true;
}

export function parseWakeKeySpec(raw: string): { normalized: string; baseKey: string; generation?: number } {
  const clean = raw.trim().toLowerCase().replace(/^wake:/, "");
  const m = /^(.+?):([1-9]\d*)$/.exec(clean);
  return m ? { normalized: clean, baseKey: m[1]!, generation: Number(m[2]) } : { normalized: clean, baseKey: clean };
}

export const wakeNeedleMatchesId = (id: string, needle: string): boolean => {
  const idSpec = parseWakeKeySpec(id), needleSpec = parseWakeKeySpec(needle);
  if (!idSpec.baseKey || idSpec.baseKey !== needleSpec.baseKey) return false;
  return idSpec.generation === needleSpec.generation;
};

export function doesWakeRecordMatchNeedle(
  wk: string, w: Readonly<PendingOwnerWakeRecord>, needle: string, explicitWakeIdsFromText: readonly string[] = [],
): boolean {
  const needleSpec = parseWakeKeySpec(needle);
  const wkSpec = parseWakeKeySpec(wk), recBase = w.key.trim().toLowerCase().replace(/^wake:/, ""), recGen = w.generation;
  const targetHit = Boolean(w.targetKey && w.targetKey.trim().toLowerCase() === needle.trim().toLowerCase());
  const keyHit = needleSpec.generation !== undefined
    ? ((wkSpec.baseKey === needleSpec.baseKey && wkSpec.generation === needleSpec.generation) || (recBase === needleSpec.baseKey && recGen === needleSpec.generation))
    : (recBase === needleSpec.baseKey || wk.trim().toLowerCase() === needleSpec.normalized);
  if (!keyHit && !targetHit) return false;
  if (explicitWakeIdsFromText.length > 0) {
    return explicitWakeIdsFromText.some((eid) => {
      if (w.targetKey && w.targetKey.trim().toLowerCase() === eid.trim().toLowerCase()) return true;
      const eSpec = parseWakeKeySpec(eid);
      if (eSpec.baseKey !== recBase && eSpec.baseKey !== wkSpec.baseKey) return false;
      return eSpec.generation === undefined || eSpec.generation === (wkSpec.generation ?? recGen);
    });
  }
  return true;
}

export function hasExplicitWakeReconfirmIntent(text: string, wakeKey?: string): boolean {
  const clean = text.trim();
  if (!clean || hasNegatedOrUndecidedActionClause(clean, "wake_reconfirm") || GOAL_RECONFIRM_JOKE_RE.test(clean)) return false;
  const namesExactWake = Boolean(wakeKey && !wakeKey.startsWith("topic:") && !wakeKey.startsWith("goal:") && containsExactIdentifier(clean, wakeKey));
  if (!WAKE_TARGET_NOUN_RE.test(clean) && !namesExactWake) {
    if (GOAL_ONLY_NOUN_RE.test(clean)) throw new KuloHttpError(403, "confirm_target_kind_mismatch", "用户消息仅请求恢复目标（Goal），未授权解冻普通唤醒或提醒。");
    return false;
  }
  return GOAL_RECONFIRM_ACTION_RE.test(clean) || (namesExactWake && REL_ADOPTION_APPROVE_RE.test(clean));
}

export function hasExplicitWakeCancelIntent(text: string, wakeKey?: string): boolean {
  const clean = text.trim();
  if (!clean || hasNegatedOrUndecidedActionClause(clean, "wake_cancel") || GOAL_RECONFIRM_JOKE_RE.test(clean) || !WAKE_CANCEL_ACTION_RE.test(clean)) return false;
  const namesExactWake = Boolean(wakeKey && !wakeKey.startsWith("topic:") && !wakeKey.startsWith("goal:") && containsExactIdentifier(clean, wakeKey));
  if (!WAKE_TARGET_NOUN_RE.test(clean) && !namesExactWake) {
    if (GOAL_ONLY_NOUN_RE.test(clean)) throw new KuloHttpError(403, "confirm_target_kind_mismatch", "用户消息针对目标（Goal），未授权取消普通冻结唤醒或提醒。");
    return false;
  }
  return true;
}

export function buildUnifiedMarkdownDiff(previous: string, next: string, fileLabel = "relationship.md"): string {
  const oldLines = previous.replace(/\r\n?/g, "\n").split("\n"), newLines = next.replace(/\r\n?/g, "\n").split("\n");
  const out = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`], oldSet = new Set(oldLines), newSet = new Set(newLines);
  for (const l of oldLines) if (!newSet.has(l)) out.push(`-${l}`);
  for (const l of newLines) out.push(oldSet.has(l) ? ` ${l}` : `+${l}`);
  return out.join("\n");
}

function extractDistinctiveProposalPhrases(p: Readonly<RelationshipEvolutionProposal>): string[] {
  const rawLines = [p.summary.trim(), ...p.unifiedDiff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.replace(/^\+\s*(?:-\s*)?/, "").trim())];
  const phrases: string[] = [];
  for (const line of rawLines) for (const seg of line.split(/[，,。；;：:\n\r]+/u)) {
    const trimmed = seg.trim(), core = trimmed.replace(REL_GENERIC_STOPWORDS_RE, "").replace(/[^\p{L}\p{N}]+/gu, "");
    if (trimmed.length >= 4 && core.length >= 3) phrases.push(trimmed);
  }
  return [...new Set(phrases)];
}

export function hasExplicitRelationshipApprovalIntent(
  text: string, proposalId?: string, confirmToken?: string, proposal?: Readonly<RelationshipEvolutionProposal>,
): boolean {
  const clean = text.trim();
  if (!clean || hasNegatedOrUndecidedActionClause(clean, "relationship_approve") || REL_RECEIPT_OR_DEFER_RE.test(clean) || !REL_ADOPTION_APPROVE_RE.test(clean)) return false;
  if ((proposalId && containsExactIdentifier(clean, proposalId)) || (confirmToken && containsExactIdentifier(clean, confirmToken))) return true;
  if (REL_NON_PROPOSAL_ARTIFACT_RE.test(clean) && !clean.toLowerCase().includes("relationship.md")) return false;
  return REL_EXPLICIT_TARGET_RE.test(clean) || Boolean(proposal && extractDistinctiveProposalPhrases(proposal).some((ph) => clean.includes(ph)));
}

export function assertRelationshipProposalTargetMatches(
  text: string, prop: Readonly<RelationshipEvolutionProposal>, all: Readonly<Record<string, RelationshipEvolutionProposal>>,
): void {
  const clean = text.trim();
  const mismatch = () => new KuloHttpError(403, "proposal_target_mismatch", "用户消息明确指向的演进提案目标与当前提交确认的 proposalId 不匹配，拒绝串单写入。");
  for (const m of clean.matchAll(/\brelprop[-_][A-Za-z0-9_-]+/gu)) if (m[0] !== prop.id) throw mismatch();
  for (const m of clean.matchAll(/\breltok[-_][A-Za-z0-9_-]+/gu)) if (m[0] !== prop.confirmToken) throw mismatch();
  const convProps = Object.values(all).filter((p) => p.conversationId === prop.conversationId).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const pendingProps = convProps.filter((p) => p.status === "pending_confirmation" || p.status === "applying");
  const ordMap: Record<string, number> = { a: 0, "1": 0, "一": 0, b: 1, "2": 1, "二": 1, c: 2, "3": 2, "三": 2, d: 3, "4": 3, "四": 3 };
  const hasExplicitLabel = (p: Readonly<RelationshipEvolutionProposal>, lbl: string) =>
    p.id.toLowerCase() === lbl.toLowerCase() || new RegExp(`(?:(?:提案|方案|\\bproposal)\\s*#?|^)\\s*${escRe(lbl)}(?![A-Za-z0-9_-])`, "iu").test(p.summary);
  let matchedByDesignator = false;
  for (const m of clean.matchAll(/(?:提案|方案|\bproposal)\s*#?([A-Za-z0-9一二三四]+)(?![A-Za-z0-9_-])/giu)) {
    const lbl = m[1]!.trim();
    if (!lbl || /^rel(?:ationship|prop|tok)/i.test(lbl) || lbl === prop.id) continue;
    if (hasExplicitLabel(prop, lbl)) { matchedByDesignator = true; continue; }
    if (convProps.some((o) => o.id !== prop.id && hasExplicitLabel(o, lbl))) throw mismatch();
    const ord = ordMap[lbl.toLowerCase()];
    if (ord !== undefined && (pendingProps.length > 1 ? pendingProps : convProps)[ord]?.id === prop.id) { matchedByDesignator = true; continue; }
    throw mismatch();
  }
  const propPhrases = extractDistinctiveProposalPhrases(prop);
  const hitsProp = containsExactIdentifier(clean, prop.id) || Boolean(prop.confirmToken && containsExactIdentifier(clean, prop.confirmToken))
    || matchedByDesignator || propPhrases.some((ph) => clean.includes(ph));
  for (const other of convProps) {
    if (other.id === prop.id) continue;
    if (containsExactIdentifier(clean, other.id) || (other.confirmToken && containsExactIdentifier(clean, other.confirmToken))) throw mismatch();
    if (extractDistinctiveProposalPhrases(other).some((ph) => !propPhrases.includes(ph) && clean.includes(ph)) && !hitsProp) throw mismatch();
  }
  if (pendingProps.length > 1 && !hitsProp) throw mismatch();
  if (!hitsProp && !REL_EXPLICIT_TARGET_RE.test(clean)) throw scheduleAuthorityDenied("用户消息未明确引用该协作关系演进提案或具体约定内容，拒绝写入 relationship.md。");
}
