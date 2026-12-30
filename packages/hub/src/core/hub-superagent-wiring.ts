import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "../ambient-model-service.js";
import { admitEventReceipts, admitRules, claimProactiveNotificationSend, commitProactiveWakeFailureOrCompensation, confirmProactiveCompensationNotified, releaseProactiveNotificationSendLease, settleEventReceipts, type ProactiveNotificationIdentity } from "../assistant-delivery.js";
import type { AssistantLedger } from "../assistant-ledger.js";
import { collectIncomingMessageIds } from "../assistant-matter.js";
import type { OwnerSubmission } from "../assistant-owner-submit.js";
import type { AssistantProactiveWakeService, ExecuteProactiveWakeInput, ExecuteProactiveWakeOutcome } from "../assistant-proactive.js";
import { AssistantDoc, ensureAssistantState, hasOpenSituationPromise, isAssistantAppActive, isHealthAppId, mergeOutgoingResolutionIntoSituationInDoc, plainJson, recordSituationWokenInDoc, recordWatchRulesTriggeredInDoc, upsertAssistantCardInDoc } from "../assistant-state.js";
import { filterAuthorizedRecordedRuleIds, hasAuthorizedQuietExemptRecordedRule, pruneSurvivingRecordedRules } from "../assistant-send-lease.js";
import { BackstageBudgetDoc, ensureBackstageBudgetState, evaluateWakeViaBackstageReview, inspectBackstageWakePolicy, isBackstageInferenceAuthorized, observeAssistantConnectorEpochs, runBackstageReview, settleBackstageReviewTaskInTx, type BackstageReviewHost, type BackstageReviewTaskRecord } from "../backstage-review.js";
import type { CheckBackRuntime } from "../check-back-runtime.js";
import { DeliveryReceiptDoc } from "../delivery-receipts.js";
import { advanceHubGoalWaveStep, BACKUP_RESTORE_PAUSE_REASON, cancelFrozenPendingWakeInTx, createGoalWavePlanInTx, GoalConvergenceDoc, isLiveGoalAuthValidInTx, reconcileGoalConvergenceOnStartup, reconfirmRestoredGoalInTx, reconfirmRestoredWakeInTx, syncContinuityHighwaterAfterCommit, verifyExternalEffectInHub, type CreateGoalWavePlanInput, type ExternalEffectVerificationOutcome, type FreezableGoalRecord, type FreezableWorkContinuityState, type ReconcileGoalConvergenceResult, type StepRunnerOutput } from "../goal-convergence.js";
import { PROACTIVE_PREFERENCES_FILE, readIdentityContext, type KuloIdentityFiles } from "../identity-files.js";
import type { PlanAuthority } from "../ongoing-plan.js";
import { canReadPersonalDigests } from "../personal-evidence-scope.js";
import { filterForgottenMarkdown, findMatchingForgottenTerm } from "../personality.js";
import { PersonalityDoc } from "../personality-doc.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, classifyProactiveTrack, computeProactiveAuthEpoch, enqueuePrivateAttachNextInTx, ProactiveDeliveryDoc, resolveDeliveryObligationId, settleProactiveDeliveryInTx, type EnqueuePrivateAttachNextInput } from "../proactive-delivery.js";
import { computeQuietHoursEndAfter, evaluateEffectiveQuietWindow } from "../quiet-window.js";
import { resolveScheduleCallerFromState, scheduleAuthorityDenied } from "../schedule-authority.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "../settings-doc.js";
import { isActiveRootConversation, KuloStateDoc } from "../state.js";
import { aggregateSignalCoverage, assessSourceCoverage, evaluateUnrequestedDeliveryGateInTx, explainProactiveWhyInTx, snapshotObservedConnectorEpochs, SubconsciousTendingDoc, type ExplainProactiveWhyQuery, type L1SubconsciousTendingResult, type ProactiveWhyExplanation, type SubconsciousRuntimeMode } from "../subconscious-tending.js";
import type { KuloUploadStore } from "../uploads.js";
import { assertGoalAuthorityCurrent, ensureWorkContinuityState, registerCheckBackScheduleListener, resolveGoalInContinuityDoc, WorkContinuityDoc } from "../work-continuity.js";
import { ensureWorkHandoffState, executeWorkHandoffInTx, isMaintenanceRecordDigested, resolveProactivePreferencesTextInTx, WorkHandoffDoc, type KuloBackstageWakeEvent, type ReconcilePendingOwnerWakesResult } from "../work-handoff.js";
import {
  areUsedSourcesValidInDocs, backstageWorkTarget, bindBackstageWhyRefsInTx, buildSuppEpochsMap, checkBackstageReadyAndAuthorized,
  claimExpiredBackstageDraftInTx, clearDeferredBackstageDraftOnRec, collectBackstageForgottenTerms,
  collectSupplementaryEventIds, configureBackstageInTx, deferRequestedBackstageInTx,
  findReusableBackstageDeliveryInDoc, hasExplicitBackstageConfigIntent, holdBackstageReviewTaskInFlight,
  inspectDirectBackstageGrant, mergeUsedEvidenceSources, persistQuietDeferredBackstageDraftInTx,
  projectRightRailAssistantItems, publishBackstageDraftInTx,
  QuotaConfirmAbortError, resetBackstageReviewTaskInHarness, resolveEffectiveBackstageHostInHarness, settleTaskWithLeaseInTx,
  type CapturedEvidenceSource, type EvidenceItemWithEvents, type RecoverableBackstageDeliveryRec,
} from "./hub-superagent-helpers.js";
import { compact } from "./validation.js";
import { createIdleReviewService } from "./hub-idle-review.js";
import { createPersonalFollowupRuntime } from "./hub-personal-followup.js";

export { checkBackstageReadyAndAuthorized, configureBackstageInTx, hasExplicitBackstageConfigIntent, inspectDirectBackstageGrant, projectRightRailAssistantItems };

export interface SuperagentToolInput {
  action:
    | "explain_proactive_why" | "configure_backstage" | "create_wave_plan" | "advance_wave_step"
    | "reconfirm_restored_goal" | "reconfirm_restored_wake" | "cancel_frozen_wake";
  conversationId: number; userEntryId?: number; automaticTurn?: boolean; now: number; candidateKey?: string; deliveryKey?: string; publicationRef?: string;
  subconsciousMode?: SubconsciousRuntimeMode; subscriptionConsent?: "granted" | "declined"; backstageRole?: "kulo" | "orchestrator";
  topicId?: string; projectId?: string | null; goalId?: string; ticketId?: string; wakeKey?: string; cancel?: boolean;
  authorizedSources?: readonly string[]; waves?: CreateGoalWavePlanInput["waves"];
  waveId?: string; stepId?: string; fallbackSource?: string; externalEffectKey?: string;
  expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
  evidenceIds?: readonly string[]; assetIds?: readonly string[];
  resumeCheckBackDueAt?: number; summary?: string;
}
export type ExternalEffectProbe = {
  goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string;
  reservationId?: string; expectedEffectKind?: string; expectedCanonicalTarget?: string; expectedOperationDigest?: string;
};
export interface HubSuperagentWiringDeps {
  stateDir: string; defaultProviderId?: string; harness: Harness; ambientModel: AmbientModelService; assistantLedger: AssistantLedger; identityFiles: KuloIdentityFiles;
  uploads: KuloUploadStore; proactiveWake: AssistantProactiveWakeService; checkBackRuntime: CheckBackRuntime; redactAsst: (text: string) => string;
  available?: PlanAuthority; canEmitNotification?: () => boolean; isSourceLive?: (source: string) => boolean | Promise<boolean>; reconcileOwnerWakes?: (ctx?: Context) => Promise<ReconcilePendingOwnerWakesResult>;
  sleepActive?: () => boolean;
  memoryActive?: () => boolean;
  canMutateState: () => boolean; isForegroundBusy: () => boolean; isVoiceCallActive: () => boolean; getIdentityDir: () => string; getAgentName: () => string;
  getUserName: () => string | undefined; getLanguage: () => P.KuloLanguage | undefined; getRootConversationId: () => number; refreshTopic: (topicId: string) => void;
  onItemsChanged: (rev: number, items: P.AssistantItemView[]) => void;
  validateWakeTargetLiveInTx: (tx: Tx, guard: { idempotencyKey?: string; ownerId: string; wakeKey?: string; targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; authEpoch?: string }) => Promise<boolean>;
}
export interface HubSuperagentAssembly {
  startPersonalFollowups: (reset?: boolean) => Promise<void>;
  runPersonalFollowupPass: ReturnType<typeof createPersonalFollowupRuntime>["flush"];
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
  let closed = false;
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
      const [asst0, st0] = await Promise.all([harness.snapshot(AssistantDoc, BG), harness.snapshot(KuloStateDoc, BG)]);
      if (!canReadPersonalDigests(st0, req)) return { authorized: false, reason: "evidence_scope_unauthorized" };
      if (computeProactiveAuthEpoch(asst0, st0, req.topicId, req.sourceApp) !== req.authEpoch) return { authorized: false, reason: "auth_epoch_changed" };
      const preObsAtStart = snapshotObservedConnectorEpochs(harness, asst0);
      const reqApps = req.query.sourceApps?.filter(Boolean), allowedApps = reqApps?.filter((a) => !isHealthAppId(a) && isAssistantAppActive(asst0, a));
      if (reqApps?.length && !allowedApps?.length) return { authorized: false, reason: "evidence_source_unauthorized" };
      const found = await assistantLedger.searchDigests({ query: req.query.query, appId: allowedApps?.length === 1 ? allowedApps[0] : undefined, sinceMs: Date.now() - 72 * 3_600_000, limit: Math.min(12, req.maxItems * 2) });
      const [asst, st, personal] = await Promise.all([harness.snapshot(AssistantDoc, BG), harness.snapshot(KuloStateDoc, BG), harness.snapshot(PersonalityDoc, BG)]);
      if (!canReadPersonalDigests(st, req)) return { authorized: false, reason: "evidence_scope_unauthorized" };
      if (computeProactiveAuthEpoch(asst, st, req.topicId, req.sourceApp) !== req.authEpoch) return { authorized: false, reason: "auth_epoch_changed" };
      const postObsAtEnd = snapshotObservedConnectorEpochs(harness, asst);
      const terms = collectBackstageForgottenTerms(personal, req.projectId);
      const items: EvidenceItemWithEvents[] = [];
      for (const d of found) {
        if (isHealthAppId(d.appId)) continue;
        if (allowedApps?.length && !allowedApps.some((a) => d.appId === a || d.appId.startsWith(`${a}:`))) continue;
        if (findMatchingForgottenTerm(`${d.appLabel}\n${d.category}\n${d.digest}`, terms)) continue;
        const activeBefore = isAssistantAppActive(asst0, d.appId), activeAfter = isAssistantAppActive(asst, d.appId);
        const preAuth = computeProactiveAuthEpoch(asst0, st0, req.topicId, d.appId), postAuth = computeProactiveAuthEpoch(asst, st, req.topicId, d.appId);
        const preObs = preObsAtStart(d.appId), postObs = postObsAtEnd(d.appId);
        if (!activeBefore && !activeAfter && preAuth === postAuth && preObs === postObs) continue;
        if (!activeBefore || !activeAfter || preAuth !== postAuth || preObs !== postObs) return { authorized: false, reason: "evidence_source_revoked" };
        if (items.length < req.maxItems) {
          items.push({ id: `digest:${d.id}`, sourceApp: d.appId, sourceLabel: d.appLabel, category: d.category, summary: d.digest, occurredAt: d.createdAt, authEpoch: preAuth, observedEpoch: preObs, eventIds: d.eventIds ? [...d.eventIds] : undefined });
        }
      }
      const cov = aggregateSignalCoverage([...new Set([req.sourceApp, ...items.map((i) => i.sourceApp ?? "")].filter(Boolean))].map((s) => assessSourceCoverage({ sourceApp: s }, asst)));
      return { authorized: true, items, signalCoverage: cov.coverage };
    },
  };

  const resolveEffectiveBackstageHost = () => resolveEffectiveBackstageHostInHarness(harness, backstageHost, deps.defaultProviderId);
  const personal = createPersonalFollowupRuntime({ ...deps, readyHost: resolveEffectiveBackstageHost });
  const makeScopedHost = (baseHost: BackstageReviewHost, captured: CapturedEvidenceSource[]): BackstageReviewHost => ({
    ...baseHost,
    fetchAuthorizedEvidence: async (req) => {
      const out = await backstageHost.fetchAuthorizedEvidence!(req);
      for (const it of (out.authorized && out.items ? out.items : []) as EvidenceItemWithEvents[]) {
        const s = it.sourceApp?.trim();
        if (s && !s.toLowerCase().startsWith("kulo:") && it.authEpoch && it.observedEpoch !== undefined) {
          captured.push({ sourceApp: s, authEpoch: it.authEpoch, observedEpoch: String(it.observedEpoch), supplementary: true, eventIds: it.eventIds ? [...it.eventIds] : undefined });
        }
      }
      return out;
    },
  });
  const checkUsedSourcesLiveOutsideTx = async (sources: readonly CapturedEvidenceSource[]): Promise<boolean> => {
    if (!deps.isSourceLive || !sources.length) return true;
    for (const s of new Set(sources.map((x) => x.sourceApp))) if (!(await deps.isSourceLive(s))) return false;
    return true;
  };
  const sendLeasedNotification = async (p: { recKey: string; identity: ProactiveNotificationIdentity; situationId: string; topicId: string; title: string; summary: string; isCritical: boolean; nowFn?: () => number }): Promise<"confirmed" | "quiet_deferred" | "offline_deferred" | "rejected"> => {
    const evalNow = p.nowFn ?? (() => Date.now());
    const claimed = await claimProactiveNotificationSend(harness, { recKey: p.recKey, expected: p.identity, verifySourceEvents: (ids, vers) => assistantLedger.verifySourceEvents(ids, vers), getPreferencesText: readPrefs, ledgerDbPath: assistantLedger.dbPath, now: evalNow }, BG);
    if (claimed.deferredToQuiet) { await proactiveWake.syncQuietResumeTimer(false); return "quiet_deferred"; }
    if (!claimed.allowed || !claimed.sendToken) return "rejected";
    let confirmed = false, canEmit = true;
    try {
      canEmit = deps.canEmitNotification ? deps.canEmitNotification() : true;
      if (canEmit) {
        const emitted = proactiveWake.emitCardAlertNotification({ situationId: p.situationId, topicId: p.topicId, title: claimed.title ?? p.title, summary: p.summary, isCritical: p.isCritical, notificationId: p.identity.notificationId });
        if (emitted) confirmed = await confirmProactiveCompensationNotified(harness, p.recKey, evalNow, BG, p.identity, claimed.sendToken);
        else canEmit = false;
      }
    } finally {
      if (!confirmed) await releaseProactiveNotificationSendLease(harness, p.recKey, claimed.sendToken, BG).catch(() => {});
    }
    return confirmed ? "confirmed" : (!canEmit ? "offline_deferred" : "rejected");
  };
  const resetReviewTaskRetryPending = (candKey: string, hadPriorFp: string | undefined, reason: string, settle = false) =>
    resetBackstageReviewTaskInHarness(harness, candKey, hadPriorFp, reason, settle);

  const resolveEvalNow = (explicit?: number): number =>
    explicit !== undefined && explicit > 0
      ? (Math.abs(Date.now() - explicit) < 60_000 ? Math.max(explicit, Date.now()) : explicit)
      : Date.now();

  const settlePersistedOrLiveBackstageDecision = async (p: {
    recKey: string; wakeId: string; taskCandKey: string; expectedLeaseToken?: string;
    topicId: string; convId: number; track: "requested" | "unrequested";
    situationId: string; situationKey: string; sourceApp: string; sourceLabel: string;
    title: string; summary: string; isCritical: boolean; ruleIds: readonly string[];
    receiptKeys?: readonly string[]; authEpoch?: string;
    priorStatus?: "open" | "resolved" | "dismissed"; priorUpdatedAt: number;
    cleanEvIds: readonly string[]; verMap: Readonly<Record<string, string>>;
    usedWakeSources: readonly CapturedEvidenceSource[];
    suppWakeEvs: { allIds: string[]; realLedgerEventIds: string[] };
    liveReply?: { replied?: boolean; settled?: boolean };
    coverage?: ReturnType<typeof assessSourceCoverage>;
    decision: {
      reviewOutcome?: BackstageReviewTaskRecord["lastOutcome"];
      disposition?: BackstageReviewTaskRecord["lastDisposition"];
      draftText?: string; whyEvidence: string; whyDelivery: string;
      deliveryStatus?: string; outcomeReason?: string;
    };
    evalNow?: number;
  }): Promise<{ kind: "skipped" | "fenced" | "quiet_deferred" } | { kind: "owner"; handoff: OwnerSubmission } | { kind: "published"; text: string; survivingRules: string[]; identity: ProactiveNotificationIdentity }> => {
    const ownerConv = p.decision.disposition === "wake_owner" ? await proactiveWake.ownerConversation(p.topicId, p.convId) : undefined;
    const primarySourceLive = !p.sourceApp || p.sourceApp.toLowerCase().startsWith("kulo:") || !deps.isSourceLive
      ? true
      : Boolean(await deps.isSourceLive(p.sourceApp));
    const usedWakeSourcesLive = await checkUsedSourcesLiveOutsideTx(p.usedWakeSources);
    const allAttachEventIds = [...new Set([...p.cleanEvIds, ...p.suppWakeEvs.allIds])];
    const allRealLedgerEventIds = [...new Set([...p.cleanEvIds, ...p.suppWakeEvs.realLedgerEventIds])];
    const suppSourceEpochs = buildSuppEpochsMap(p.usedWakeSources, p.sourceApp);
    const purgeWakeAttachNextInDoc = (delivDoc: { attachNext?: Record<string, Array<{ id: string; deliveryRecordKey?: string }>> }) => {
      const ck = String(p.convId), list = delivDoc.attachNext?.[ck];
      if (Array.isArray(list)) delivDoc.attachNext![ck] = list.filter((x) => x.deliveryRecordKey !== p.recKey) as never;
    };
    try {
      return await harness.commit(async (tx) => {
        const [evAlive, suppEvAlive, liveDiskPrefs, budgetDoc, deliveryDoc, asstDoc, stateDoc, personalDoc] = await Promise.all([
          p.cleanEvIds.length ? assistantLedger.verifySourceEvents(p.cleanEvIds, Object.keys(p.verMap).length ? p.verMap : undefined).catch(() => false) : Promise.resolve(true),
          p.suppWakeEvs.realLedgerEventIds.length ? assistantLedger.verifySourceEvents(p.suppWakeEvs.realLedgerEventIds).catch(() => false) : Promise.resolve(true),
          readLiveDiskPrefs(),
          tx.doc(BackstageBudgetDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(PersonalityDoc),
        ]);
        ensureBackstageBudgetState(budgetDoc); ensureAssistantState(asstDoc);
        const curTask = budgetDoc.reviewTasks?.[p.taskCandKey];
        if (p.expectedLeaseToken && (!curTask || curTask.status === "settled" || (curTask.leaseToken && curTask.leaseToken !== p.expectedLeaseToken))) {
          return { kind: "fenced" as const };
        }
        const curRec = deliveryDoc.records?.[p.recKey], liveTp = p.topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[p.topicId];
        const now = Math.max(resolveEvalNow(p.evalNow), curRec?.updatedAt ?? 0, curRec?.createdAt ?? 0);
        let receiptCancelled = false;
        for (const rk of p.receiptKeys ?? curRec?.receiptKeys ?? []) {
          const ack = (await tx.doc(DeliveryReceiptDoc, rk, { action: "assistant.event", fingerprint: rk })).ack as { cancelled?: unknown; wakeId?: unknown } | undefined;
          if (ack?.cancelled === true || (ack?.wakeId && ack.wakeId !== p.wakeId)) { receiptCancelled = true; break; }
        }
        const sit = asstDoc.situations[p.situationId];
        const wasDismissed = sit?.status === "dismissed" && (p.priorStatus !== "dismissed" || sit.updatedAt > p.priorUpdatedAt);
        const topicValid = p.topicId === "root"
          ? Boolean(!liveTp || (liveTp.deletedAt === undefined && Number(liveTp.conversationId) === p.convId))
          : Boolean(liveTp && liveTp.deletedAt === undefined && !liveTp.archivedFromRoot && Number(liveTp.conversationId) === p.convId);
        const survivingRules = curRec && p.ruleIds.length ? filterAuthorizedRecordedRuleIds(asstDoc, curRec, p.topicId, now) : [];
        const usedSourcesOk = suppEvAlive && usedWakeSourcesLive && areUsedSourcesValidInDocs(harness, p.usedWakeSources, asstDoc, stateDoc, p.topicId);
        const expectedAuth = p.authEpoch ?? curRec?.authEpoch;
        const revoked = !curRec || curRec.reviewOutcome === "cancelled" || curRec.supersededAt !== undefined || curRec.supersededByKey !== undefined || curRec.title === "[已删除]"
          || !evAlive || !primarySourceLive || receiptCancelled || wasDismissed || !topicValid || !isAssistantAppActive(asstDoc, p.sourceApp)
          || Boolean(expectedAuth && computeProactiveAuthEpoch(asstDoc, stateDoc, p.topicId, p.sourceApp) !== expectedAuth)
          || !usedSourcesOk || (p.ruleIds.length > 0 && survivingRules.length === 0);
        if (revoked) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          if (curRec && curRec.reviewOutcome !== "cancelled") {
            if (!evAlive) { curRec.title = "[已删除]"; curRec.summary = ""; }
            await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: !evAlive ? "source_event_deleted" : !usedSourcesOk ? "supplementary_evidence_revoked" : "revoked_before_publish", notificationPending: false, now });
          }
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec?.receiptKeys, now, p.ruleIds, p.wakeId);
          return { kind: "skipped" as const };
        }
        if (curRec.wakeId !== p.wakeId || curRec.deliveryStatus === "published" || Boolean(curRec.publicationRef) || curRec.notifiedAt !== undefined) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules.length ? survivingRules : p.ruleIds, curRec.wakeId);
          return { kind: "skipped" as const };
        }
        if (survivingRules.length > 0) pruneSurvivingRecordedRules(curRec, survivingRules);
        if (allRealLedgerEventIds.length) curRec.sourceEventIds = [...new Set([...(curRec.sourceEventIds ?? []), ...allRealLedgerEventIds])];
        if (Object.keys(suppSourceEpochs).length) curRec.sourceEpochs = { ...(curRec.sourceEpochs ?? {}), ...suppSourceEpochs };
        if (p.liveReply?.replied && p.liveReply.settled && !survivingRules.length && !p.isCritical) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "silent_decided", disposition: "record", deliveryStatus: "none", outcomeReason: "already_replied", notificationPending: false, now });
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
          return { kind: "skipped" as const };
        }
        const projScope = liveTp?.projectId ?? null, terms = collectBackstageForgottenTerms(personalDoc, projScope);
        const prefsText = (await resolveProactivePreferencesTextInTx(tx, { explicitText: liveDiskPrefs, ledgerDbPath: assistantLedger.dbPath, projectId: projScope })).text;
        const hasQuietExemptRule = Boolean(survivingRules.length > 0 && hasAuthorizedQuietExemptRecordedRule(asstDoc, curRec, p.topicId, now));
        const effQuiet = p.isCritical ? { quiet: false, nextEffectiveWakeAt: null } : evaluateEffectiveQuietWindow({ nowMs: now, quietHours: asstDoc.quietHours, proactivePreferencesText: prefsText, isCritical: false, isWatchRule: hasQuietExemptRule, timezone: asstDoc.quietHours?.timezone });
        const quietEndsAt = effQuiet.nextEffectiveWakeAt ?? computeQuietHoursEndAfter(asstDoc.quietHours, now);
        const res = p.decision, cov = p.coverage ?? assessSourceCoverage({ sourceApp: p.sourceApp }, asstDoc);
        if (res.reviewOutcome === "cancelled") {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: res.outcomeReason ?? "cancelled", notificationPending: false, now });
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
          return { kind: "skipped" as const };
        }
        const hasForgottenScanHit = [res.draftText, curRec.title, p.title, curRec.summary, p.summary, res.whyDelivery, res.whyEvidence]
          .some((t) => Boolean(t && findMatchingForgottenTerm(t, terms)));
        if (hasForgottenScanHit) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: "forgotten_term_revoked", notificationPending: false, now });
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, outcomeReason: "forgotten_term_revoked", now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
          return { kind: "skipped" as const };
        }
        if (res.disposition === "wake_owner") {
          if (!curTask || curRec.submissionId !== undefined) return { kind: "fenced" as const };
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          const ready = !effQuiet.quiet && !budgetDoc.localOnly && deps.canMutateState() && !deps.sleepActive?.()
            && (await tx.doc(SubconsciousTendingDoc)).mode === "active";
          const handoff = ready ? await proactiveWake.submitOwnerInTx(tx, ownerConv, curRec, survivingRules, res, now) : undefined;
          if (!handoff) {
            const reason = effQuiet.quiet ? "owner_quiet_deferred" : "owner_not_admitted";
            Object.assign(curRec, { reviewOutcome: "pending", disposition: "wake_owner", outcomeReason: reason, updatedAt: now });
            if (p.track === "requested" || curRec.preExistingOwed) curRec.deliveryStatus = "owed";
            Object.assign(curTask, { status: "retry_pending", retryable: true, outcomeReason: reason, updatedAt: now });
            if (effQuiet.quiet && quietEndsAt && quietEndsAt > now) curTask.resumeAt = quietEndsAt;
            else delete curTask.resumeAt;
            budgetDoc.revision++;
            return curTask.resumeAt ? { kind: "quiet_deferred" as const } : { kind: "skipped" as const };
          }
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, outcomeReason: "owner_submitted", now });
          return { kind: "owner" as const, handoff };
        }
        const isAttachNext = res.disposition === "attach_next";
        const deferredPublication = res.outcomeReason === "proactive_preferences_quiet_hours";
        if (!isAttachNext && (res.reviewOutcome === "silent_decided" || !res.draftText?.trim() || (res.disposition !== "deliver" && !deferredPublication))) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "silent_decided", disposition: "record", deliveryStatus: curRec.preExistingOwed ? "owed" : "none", outcomeReason: res.outcomeReason ?? "silent_decided", notificationPending: false, now });
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
          return { kind: "skipped" as const };
        }
        const rawDraftOrAttach = isAttachNext ? (res.draftText ?? p.summary) : res.draftText!;
        const cleanDraft = filterForgottenMarkdown(rawDraftOrAttach, terms).trim();
        if (!cleanDraft || findMatchingForgottenTerm(cleanDraft, terms)) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          clearDeferredBackstageDraftOnRec(curRec);
          await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: "forgotten_term_revoked", notificationPending: false, now });
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, outcomeReason: "forgotten_term_revoked", now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
          return { kind: "skipped" as const };
        }
        const effDisp: "deliver" | "attach_next" = isAttachNext ? "attach_next" : "deliver";
        const attachMeta = compact({
          deliveryRecordKey: p.recKey, sourceApp: p.sourceApp, situationId: p.situationId,
          sourceEventIds: allAttachEventIds.length ? allAttachEventIds : undefined, authEpoch: expectedAuth,
        });
        const attachExtra = Object.keys(suppSourceEpochs).length ? { sourceEpochs: suppSourceEpochs } : {};
        const persistVerifiedAttachNextInTx = async (summaryText: string) => {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          const payload: EnqueuePrivateAttachNextInput & { sourceEpochs?: Record<string, string> } = {
            conversationId: p.convId, topicId: p.topicId, projectScope: projScope, summary: summaryText.slice(0, 800), why: res.whyDelivery, createdAt: now, ...attachMeta, ...attachExtra,
          };
          const enqueued = await enqueuePrivateAttachNextInTx(tx, payload);
          const inDoc = deliveryDoc.attachNext?.[String(p.convId)]?.find((x) => x.id === enqueued.id);
          if (inDoc) Object.assign(inDoc, attachMeta, attachExtra);
        };
        const gateRuleIds = effQuiet.quiet ? [] : survivingRules;
        const gate = await evaluateUnrequestedDeliveryGateInTx(tx, {
          key: p.wakeId, wakeId: p.wakeId, deliveryRecordKey: p.recKey, matchedRuleIds: gateRuleIds,
          situationId: p.situationId, situationKey: p.situationKey, topicId: p.topicId, conversationId: p.convId,
          projectId: projScope, track: p.track, isCritical: p.isCritical, sourceApp: p.sourceApp, sourceLabel: p.sourceLabel,
          title: p.title, summary: cleanDraft, worthMentioningReason: res.whyEvidence, coverage: cov.coverage, coverageGapNote: cov.coverageGapNote,
          changesNextAction: true, timelyNow: true, ...(isAttachNext ? { preferredDisposition: "attach_next" as const } : { lockScreenSafe: true }),
          proactivePreferencesText: prefsText, executeHandoff: false, redact: redactAsst, now,
        });
        const nonQuietGateRejected = gate.gates.some((g) => !g.passed && g.gate !== "proactive_preferences");
        const isQuietBlocked = !p.isCritical && !nonQuietGateRejected && (
          effQuiet.quiet || (!hasQuietExemptRule && (res.deliveryStatus === "deferred" || res.outcomeReason === "proactive_preferences_quiet_hours"))
          || gate.suppressionReason === "quiet_hours" || gate.suppressionReason === "quiet_hours_deferred"
          || gate.suppressionReason === "defer_quiet_hours" || Boolean(gate.suppressionReason?.includes("quiet"))
        );
        if (isQuietBlocked) {
          purgeWakeAttachNextInDoc(deliveryDoc as never);
          await persistQuietDeferredBackstageDraftInTx(tx, {
            recKey: p.recKey, taskCandKey: p.taskCandKey, wakeId: p.wakeId, topicId: p.topicId, convId: p.convId, track: p.track,
            disposition: effDisp, draftText: cleanDraft, whyEvidence: res.whyEvidence, whyDelivery: res.whyDelivery,
            usedEvidenceSources: p.usedWakeSources, supplementaryEventIds: allAttachEventIds, quietEndsAt, now,
          });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules.length ? survivingRules : p.ruleIds, p.wakeId);
          return { kind: "quiet_deferred" as const };
        }
        clearDeferredBackstageDraftOnRec(curRec);
        if (isAttachNext) {
          if (gate.finalDisposition === "attach_next" || gate.finalDisposition === "deliver") {
            await persistVerifiedAttachNextInTx(cleanDraft);
            await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "prepared", disposition: "attach_next", deliveryStatus: curRec.preExistingOwed ? "owed" : "none", outcomeReason: "attach_next_enqueued", notificationPending: false, now });
          } else {
            purgeWakeAttachNextInDoc(deliveryDoc as never);
            await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "silent_decided", disposition: "record", deliveryStatus: curRec.preExistingOwed ? "owed" : "none", outcomeReason: gate.suppressionReason ?? "suppressed", notificationPending: false, now });
          }
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
          return { kind: "skipped" as const };
        }
        if (gate.finalDisposition !== "deliver") {
          if (gate.finalDisposition === "attach_next") await persistVerifiedAttachNextInTx(cleanDraft);
          else purgeWakeAttachNextInDoc(deliveryDoc as never);
          await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, expectedLeaseToken: p.expectedLeaseToken, now });
          await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
          await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: gate.finalDisposition === "attach_next" ? "prepared" : "silent_decided", disposition: gate.finalDisposition === "attach_next" ? "attach_next" : "record", deliveryStatus: p.track === "requested" ? "owed" : "none", outcomeReason: gate.suppressionReason ?? (effQuiet.quiet ? "quiet_hours" : undefined), notificationPending: false, now });
          return { kind: "skipped" as const };
        }
        purgeWakeAttachNextInDoc(deliveryDoc as never);
        await settleEventReceipts(tx, p.receiptKeys ?? curRec.receiptKeys, now, survivingRules, p.wakeId);
        const { pubRef, txWithPub } = await publishBackstageDraftInTx(tx, { convId: p.convId, wakeId: p.wakeId, deliveryKey: p.recKey, text: cleanDraft, projectScope: projScope, now });
        const obligationId = resolveDeliveryObligationId(curRec), notificationId = curRec.notificationId ?? `asst-bs:${obligationId}:${curRec.generation}`;
        await settleProactiveDeliveryInTx(txWithPub, p.recKey, { reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published", publicationRef: pubRef, notificationPending: true, notificationId, now });
        curRec.notificationPending = true; curRec.notificationId = notificationId;
        await bindBackstageWhyRefsInTx(txWithPub, { key: p.wakeId, taskCandidateKey: p.taskCandKey, pubRef, delivKey: p.recKey, expectedLeaseToken: p.expectedLeaseToken, now });
        return { kind: "published" as const, text: cleanDraft, survivingRules, identity: { obligationId, generation: curRec.generation, notificationId } };
      }, BG);
    } catch (err) {
      if (!(err instanceof QuotaConfirmAbortError)) {
        await resetReviewTaskRetryPending(p.taskCandKey, undefined, "pub_stage_exception");
        throw err;
      }
      return harness.commit(async (tx) => {
        const now = Math.max(p.evalNow ?? 0, Date.now()), delivDoc = await tx.doc(ProactiveDeliveryDoc), bDoc = await tx.doc(BackstageBudgetDoc);
        const curTask = bDoc.reviewTasks?.[p.taskCandKey];
        if (p.expectedLeaseToken && (!curTask || curTask.status === "settled" || (curTask.leaseToken && curTask.leaseToken !== p.expectedLeaseToken))) {
          return { kind: "fenced" as const };
        }
        purgeWakeAttachNextInDoc(delivDoc as never);
        await settleProactiveDeliveryInTx(tx, p.recKey, { reviewOutcome: "silent_decided", disposition: "record", deliveryStatus: "none", outcomeReason: "quota_confirm_rejected", notificationPending: false, now });
        await settleTaskWithLeaseInTx(tx, { candidateKey: p.taskCandKey, outcomeReason: "quota_confirm_rejected", expectedLeaseToken: p.expectedLeaseToken, now });
        await settleEventReceipts(tx, p.receiptKeys, now, p.ruleIds, p.wakeId);
        return { kind: "skipped" as const };
      }, BG);
    }
  };

  const recoverPersistedBackstageDraft = async (rec: RecoverableBackstageDeliveryRec, rawNow: number): Promise<boolean> => {
    if (closed || !deps.canMutateState()) return false;
    const now = resolveEvalNow(rawNow);
    const claimed = await harness.commit((tx) => claimExpiredBackstageDraftInTx(tx, rec, now), BG);
    if (claimed.kind === "none") return false;
    if (claimed.kind !== "claimed") return true;
    const cleanEvIds = (rec.sourceEventIds ?? []).filter(Boolean);
    const usedWakeSources = mergeUsedEvidenceSources({ usedEvidenceSources: claimed.usedEvidenceSources }, [], rec.sourceApp);
    const suppWakeEvs = collectSupplementaryEventIds({ usedEvidenceEventIds: claimed.usedEvidenceEventIds }, []);
    const liveReply = !rec.ruleIds.length && !rec.isCritical && cleanEvIds.length
      ? await assistantLedger.inspectOutgoingResolution({ eventIds: cleanEvIds, sourceApp: rec.sourceApp, situationKey: rec.situationKey, title: rec.title }).catch(() => undefined)
      : undefined;
    const stage = await settlePersistedOrLiveBackstageDecision({
      recKey: rec.key, wakeId: rec.wakeId, taskCandKey: claimed.candidateKey, expectedLeaseToken: claimed.recoveryLeaseToken,
      topicId: rec.target, convId: rec.conversationId, track: rec.track,
      situationId: rec.situationId, situationKey: rec.situationKey, sourceApp: rec.sourceApp, sourceLabel: rec.sourceLabel,
      title: rec.title, summary: rec.summary, isCritical: Boolean(rec.isCritical), ruleIds: rec.ruleIds ?? [],
      receiptKeys: rec.receiptKeys, authEpoch: rec.authEpoch, priorUpdatedAt: rec.createdAt ?? 0,
      cleanEvIds, verMap: rec.sourceEventVersions ?? {}, usedWakeSources, suppWakeEvs, liveReply,
      decision: { reviewOutcome: claimed.reviewOutcome, disposition: claimed.disposition, draftText: claimed.draftText, whyEvidence: claimed.whyEvidence, whyDelivery: claimed.whyDelivery },
      evalNow: now,
    });
    if (stage.kind === "owner") return proactiveWake.continueOwner(stage.handoff);
    if (stage.kind === "quiet_deferred") { await proactiveWake.syncQuietResumeTimer(false); return true; }
    if (stage.kind === "published") {
      deps.refreshTopic(rec.target);
      await sendLeasedNotification({ recKey: rec.key, identity: stage.identity, situationId: rec.situationId, topicId: rec.target, title: rec.title, summary: stage.text, isCritical: Boolean(rec.isCritical), nowFn: () => resolveEvalNow(now) });
    }
    return true;
  };

  proactiveWake.setBackstageDraftRecoveryHandler(recoverPersistedBackstageDraft);

  const handleKuloBackstageWake = async (ev: KuloBackstageWakeEvent): Promise<boolean> => {
    if (!deps.canMutateState()) return false;
    const idemp = ev.idempotencyKey ?? `${ev.key}:${ev.generation ?? 1}`, entryId = `backstage-wake:${idemp}`;
    const guard = { idempotencyKey: idemp, ownerId: "kulo", wakeKey: ev.key, targetKey: ev.targetKey, targetKind: ev.targetKind, authEpoch: ev.authEpoch };
    const pre = await harness.commit(async (tx) => {
      if (!deps.canMutateState() || !(await deps.validateWakeTargetLiveInTx(tx, guard))) return null;
      const [st, cont, conv, handoff] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc), tx.doc(GoalConvergenceDoc), tx.doc(WorkHandoffDoc)]);
      ensureWorkContinuityState(cont); ensureWorkHandoffState(handoff);
      const pw = handoff.pendingWakes?.[idemp] as { backupFrozen?: boolean } | undefined;
      if ((ev as { backupFrozen?: boolean }).backupFrozen || pw?.backupFrozen || Boolean(conv.frozenPendingWakes?.[idemp])) return null;
      const goal = ev.targetKey && ev.targetKind !== "ticket" && ev.targetKind !== "topic" ? resolveGoalInContinuityDoc(cont, ev.targetKey) : undefined;
      const fGoal = goal as FreezableGoalRecord | undefined, fCont = cont as FreezableWorkContinuityState;
      const cbMatch = /^checkback:(.+):([1-9]\d*)$/.exec(ev.key);
      const cb = cbMatch?.[1] ? cont.checkBacks[cbMatch[1]] : undefined;
      if (fGoal?.backupFrozen || (cb && ((cb as { backupFrozen?: boolean }).backupFrozen || cb.pauseReason === BACKUP_RESTORE_PAUSE_REASON))
          || (goal && (conv.backupFrozen || fCont.backupRestoreFrozen) && goal.status === "paused" && !fGoal?.reconfirmedByEntryId)) {
        return null;
      }
      if (ev.targetKind === "goal" && !goal) return null;
      const target = goal ? { topicId: goal.topicId, ownerId: goal.owner, generation: goal.generation, authEpoch: goal.authEpoch }
        : await backstageWorkTarget(tx, ev);
      if (!target) return null;
      const topic = st.topics?.[target.topicId];
      if (!topic || topic.deletedAt != null || topic.archived || topic.archivedFromRoot) return null;
      return { ...target, goalId: goal?.id, goalTitle: goal?.assistantDistillation.slice(0, 80), convId: topic.conversationId, projectId: goal?.projectId ?? topic.projectId ?? null };
    }, BG);
    if (!pre) return false;
    const requested = Boolean(ev.priority || ev.key.startsWith("checkback:") || pre.goalId), track = requested ? ("requested" as const) : ("unrequested" as const);
    const title = pre.goalTitle ? `目标复查：${pre.goalTitle}` : "幕后唤醒核验";
    const tendingSnap = await harness.snapshot(SubconsciousTendingDoc, BG);
    const backstageActive = tendingSnap?.mode === "active";
    const effHost = backstageActive ? await resolveEffectiveBackstageHost() : backstageHost;
    const [authReady, infAuthorized, budgetSnap, handoffSnap] = backstageActive
      ? await Promise.all([
          checkBackstageReadyAndAuthorized({ harness, ambientModel, defaultProviderId: deps.defaultProviderId }),
          isBackstageInferenceAuthorized(effHost),
          harness.snapshot(BackstageBudgetDoc, BG),
          harness.snapshot(WorkHandoffDoc, BG),
        ])
      : [{ ready: false, reason: "backstage_shadow_mode", mode: "shadow" as const }, false, undefined, undefined];
    if (!backstageActive || !authReady.ready || !infAuthorized) {
      if (requested) {
        await harness.commit(async (tx) => {
          const now = Date.now(), delivDoc = await tx.doc(ProactiveDeliveryDoc);
          const existing = findReusableBackstageDeliveryInDoc(delivDoc as never, idemp, pre.topicId, pre.convId);
          if (existing) Object.assign(existing, { reviewOutcome: "blocked", deliveryStatus: "owed", outcomeReason: authReady.reason ?? "backstage_model_ungranted", updatedAt: now });
          else await admitProactiveDeliveryInTx(tx, { wakeId: idemp, target: pre.topicId, conversationId: pre.convId, generation: await allocateProactiveGenerationInTx(tx, idemp, pre.topicId), track: "requested", situationId: idemp, situationKey: `backstage:${idemp}`, sourceApp: "kulo:backstage", sourceLabel: "Kulo", title, summary: redactAsst(ev.summary).slice(0, 600), preExistingOwed: true, ruleIds: [], requestId: `kulo:backstage-ungranted:${idemp}`, reviewOutcome: "blocked", disposition: "deliver", deliveryStatus: "owed", outcomeReason: authReady.reason ?? "backstage_model_ungranted", createdAt: now, updatedAt: now });
        }, BG);
      }
      return false;
    }
    const hadPriorFp = budgetSnap?.lastInputFingerprints?.[entryId];
    const prior = budgetSnap?.reviewTasks?.[entryId];
    if (isMaintenanceRecordDigested(handoffSnap, idemp)) return true;
    if (prior?.lastDisposition === "wake_owner" && prior.outcomeReason === "owner_not_admitted"
      && (pre.ownerId === "kulo" || pre.topicId === "root")) return false;
    const unsettledPriorRun = Boolean(prior);
    const capturedSupp: CapturedEvidenceSource[] = [];
    let review;
    try {
      review = await runBackstageReview(makeScopedHost(effHost, capturedSupp), {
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
    if (review.outcomeReason === "lease_fenced") return false;
    const lease = await holdBackstageReviewTaskInFlight(harness, entryId, undefined, review);
    const usedSources = mergeUsedEvidenceSources(review, capturedSupp, "kulo:backstage");
    const suppEvs = collectSupplementaryEventIds(review, capturedSupp);
    const suppEpochs = buildSuppEpochsMap(usedSources, "kulo:backstage");
    const [usedSourcesLive, suppEventsAlive] = await Promise.all([
      checkUsedSourcesLiveOutsideTx(usedSources),
      suppEvs.realLedgerEventIds.length ? assistantLedger.verifySourceEvents(suppEvs.realLedgerEventIds).catch(() => false) : Promise.resolve(true),
    ]);

    let stage;
    try {
      stage = await harness.commit(async (tx) => {
        const liveDiskPrefs = await readLiveDiskPrefs();
        if (!deps.canMutateState() || !(await deps.validateWakeTargetLiveInTx(tx, guard))) return { kind: "blocked" as const };
        const [st, asstDoc, personalDoc, delivDoc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(PersonalityDoc), tx.doc(ProactiveDeliveryDoc)]);
        ensureAssistantState(asstDoc);
        const task = (await tx.doc(BackstageBudgetDoc)).reviewTasks?.[entryId];
        if (lease && (task?.leaseToken !== lease || task.status === "settled")) return { kind: "fenced" as const };
        const target = st.topics?.[pre.topicId], goal = pre.goalId && (await tx.doc(WorkContinuityDoc)).goals[pre.goalId];
        const live = pre.goalId ? (goal && { generation: goal.generation, ownerId: goal.owner, topicId: goal.topicId, authEpoch: goal.authEpoch })
          : await backstageWorkTarget(tx, ev);
        if (!target || target.deletedAt != null || target.archived || target.archivedFromRoot || target.conversationId !== pre.convId
          || !live || live.generation !== pre.generation || live.ownerId !== pre.ownerId || live.topicId !== pre.topicId
          || live.authEpoch !== pre.authEpoch) return { kind: "blocked" as const };
        const now = Date.now(), terms = collectBackstageForgottenTerms(personalDoc, pre.projectId);
        if (!suppEventsAlive || !usedSourcesLive || !areUsedSourcesValidInDocs(harness, usedSources, asstDoc, st, pre.topicId)) {
          await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, outcomeReason: "supplementary_evidence_revoked", now });
          return { kind: "blocked" as const };
        }
        if ([review.draftText, title, ev.summary, review.whyDelivery, review.whyEvidence].some((t) => Boolean(t && findMatchingForgottenTerm(t, terms)))) {
          await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, topicId: pre.topicId, conversationId: pre.convId, disposition: "record", summary: "[已撤销]", redact: redactAsst, now });
          await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, outcomeReason: "forgotten_term_revoked", now });
          return { kind: "done" as const };
        }
        const draftHasTombstone = Boolean(review.draftText && findMatchingForgottenTerm(review.draftText, terms));
        const filteredDraft = review.draftText && !draftHasTombstone ? filterForgottenMarkdown(review.draftText, terms).trim() : undefined;
        const draftClean = filteredDraft && !findMatchingForgottenTerm(filteredDraft, terms) ? filteredDraft : undefined;
        const body = draftClean ?? filterForgottenMarkdown(ev.summary, terms).trim();
        const prefsText = (await resolveProactivePreferencesTextInTx(tx, { explicitText: liveDiskPrefs, ledgerDbPath: assistantLedger.dbPath, projectId: pre.projectId })).text;
        const effQuiet = evaluateEffectiveQuietWindow({ nowMs: now, quietHours: asstDoc.quietHours, proactivePreferencesText: prefsText, isCritical: false, isWatchRule: false, timezone: asstDoc.quietHours?.timezone });
        const quietEndsAt = effQuiet.nextEffectiveWakeAt ?? computeQuietHoursEndAfter(asstDoc.quietHours, now);
        const sitKey = `backstage:${pre.goalId ?? ev.key}`;
        const enqueueBackstageAttachInTx = async (summaryText: string) => {
          const extra = Object.keys(suppEpochs).length ? { sourceEpochs: suppEpochs } : {};
          const payload: EnqueuePrivateAttachNextInput & { sourceEpochs?: Record<string, string> } = {
            conversationId: pre.convId, topicId: pre.topicId, projectScope: pre.projectId, summary: summaryText, why: review.whyDelivery,
            sourceEventIds: suppEvs.allIds.length ? suppEvs.allIds : undefined, createdAt: now, ...extra,
          };
          const enqueued = await enqueuePrivateAttachNextInTx(tx, payload);
          const inDoc = delivDoc.attachNext?.[String(pre.convId)]?.find((x) => x.id === enqueued.id);
          if (inDoc) Object.assign(inDoc, extra, suppEvs.allIds.length ? { sourceEventIds: suppEvs.allIds } : {});
        };
        if (review.disposition === "wake_owner" && (pre.ownerId === "kulo" || pre.topicId === "root" || effQuiet.quiet)) {
          // No automatic foreground turn is authorized for this isolated callback.
          // Keep the parent wake pending. Never publish or attach its internal brief.
          return { kind: "pending_owner" as const };
        }
        if (track === "requested" && (review.deliveryStatus === "deferred" || review.outcomeReason === "proactive_preferences_quiet_hours" || effQuiet.quiet)) {
          await deferRequestedBackstageInTx(tx, { idemp, entryId, topicId: pre.topicId, convId: pre.convId, title, summary: body || title, rawSummary: ev.summary, quietEndsAt, redact: redactAsst, now });
          return { kind: "quiet_deferred" as const };
        }
        if (review.disposition === "deliver" && draftClean) {
          const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: idemp, wakeId: idemp, situationKey: sitKey, goalId: pre.goalId, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, track, title, summary: draftClean, worthMentioningReason: review.whyEvidence, changesNextAction: true, timelyNow: true, lockScreenSafe: true, proactivePreferencesText: prefsText, executeHandoff: false, redact: redactAsst, now });
          if (track === "requested" && (gate.suppressionReason === "quiet_hours_deferred" || gate.suppressionReason?.includes("quiet"))) {
            await deferRequestedBackstageInTx(tx, { idemp, entryId, topicId: pre.topicId, convId: pre.convId, title, summary: draftClean, rawSummary: ev.summary, quietEndsAt, redact: redactAsst, now });
            return { kind: "quiet_deferred" as const };
          }
          if (gate.finalDisposition === "deliver" && !effQuiet.quiet) {
            const existingRec = findReusableBackstageDeliveryInDoc(delivDoc as never, idemp, pre.topicId, pre.convId);
            const preRecKey = existingRec?.key ?? (await admitProactiveDeliveryInTx(tx, { wakeId: idemp, target: pre.topicId, conversationId: pre.convId, generation: await allocateProactiveGenerationInTx(tx, idemp, pre.topicId), track, situationId: idemp, situationKey: `backstage:${idemp}`, sourceApp: "kulo:backstage", sourceLabel: "Kulo", title, summary: draftClean, preExistingOwed: requested || undefined, ruleIds: [], sourceEventIds: suppEvs.allIds.length ? suppEvs.allIds : undefined, sourceEpochs: Object.keys(suppEpochs).length ? suppEpochs : undefined, requestId: `kulo:backstage:${idemp}`, createdAt: now, updatedAt: now })).key;
            const { pubRef, txWithPub } = await publishBackstageDraftInTx(tx, { convId: pre.convId, wakeId: idemp, deliveryKey: preRecKey, text: draftClean, projectScope: pre.projectId, now });
            const handoff = await executeWorkHandoffInTx(txWithPub, { id: entryId, key: idemp, wakeId: idemp, deliveryKey: preRecKey, disposition: "deliver", topicId: pre.topicId, conversationId: pre.convId, track, requested, title, summary: draftClean, publicationRef: pubRef, redact: redactAsst, now });
            await bindBackstageWhyRefsInTx(txWithPub, { key: idemp, taskCandidateKey: entryId, pubRef, delivKey: handoff.deliveryRecord?.key ?? preRecKey, now });
            return { kind: "published" as const };
          }
          if (gate.finalDisposition === "attach_next") {
            await enqueueBackstageAttachInTx(draftClean);
            await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, topicId: pre.topicId, conversationId: pre.convId, disposition: "record", summary: ev.summary, redact: redactAsst, now });
            await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, now });
            return { kind: "done" as const };
          }
        }
        if (review.disposition === "wake_owner" && pre.ownerId !== "kulo" && pre.topicId !== "root") {
          const kuloCaller = resolveScheduleCallerFromState(st, { conversationId: st.topics?.root?.conversationId ?? deps.getRootConversationId(), topicId: "root", isAutomaticTurn: false });
          // The action question is independent of whether there is a draft.
          // Keep the original request and leave space in the mailbox for both.
          const summary = [ev.summary.slice(0, 320), review.whyDelivery.slice(0, 300), draftClean ?? review.whyEvidence].filter(Boolean).join(" · ");
          await executeWorkHandoffInTx(tx, {
            key: `${idemp}:owner`, disposition: "wake_owner", ownerId: pre.ownerId, topicId: pre.topicId,
            targetKey: pre.goalId ? `goal:${pre.goalId}` : ev.targetKey, targetKind: pre.goalId ? "goal" : ev.targetKind,
            caller: kuloCaller, priority: requested, summary, deferCallbacks: true, redact: redactAsst, now,
          });
          await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, topicId: pre.topicId, conversationId: pre.convId, disposition: "record", summary: ev.summary, redact: redactAsst, now });
          await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, now });
          return { kind: "forwarded_owner_wake" as const };
        }
        if (review.disposition === "attach_next" && body) {
          const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: idemp, wakeId: idemp, situationKey: sitKey, goalId: pre.goalId, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, track, title, summary: body, worthMentioningReason: review.whyEvidence, changesNextAction: true, timelyNow: true, preferredDisposition: "attach_next", proactivePreferencesText: prefsText, executeHandoff: false, redact: redactAsst, now });
          if (gate.finalDisposition === "attach_next" || gate.finalDisposition === "deliver") await enqueueBackstageAttachInTx(body);
        }
        await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, topicId: pre.topicId, conversationId: pre.convId, disposition: "record", summary: ev.summary, redact: redactAsst, now });
        await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, now });
        return { kind: "done" as const };
      }, BG);
    } catch (err) {
      if (err instanceof QuotaConfirmAbortError) {
        await harness.commit(async (tx) => {
          const now = Date.now();
          await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, topicId: pre.topicId, conversationId: pre.convId, disposition: "record", summary: ev.summary, redact: redactAsst, now });
          await settleBackstageReviewTaskInTx(tx, { candidateKey: entryId, outcomeReason: "quota_confirm_rejected", now });
        }, BG);
        stage = { kind: "done" as const };
      } else {
        await resetReviewTaskRetryPending(entryId, hadPriorFp, "handoff_commit_rolled_back");
        throw err;
      }
    }
    if (stage.kind === "fenced") return false;
    if (stage.kind === "pending_owner") {
      await resetReviewTaskRetryPending(entryId, hadPriorFp, "owner_not_admitted");
      return false;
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
    const effHost = await resolveEffectiveBackstageHost();
    const [tending, budget, st, asst, authReady] = await Promise.all([
      harness.snapshot(SubconsciousTendingDoc, BG), harness.snapshot(BackstageBudgetDoc, BG),
      harness.snapshot(KuloStateDoc, BG), harness.snapshot(AssistantDoc, BG),
      checkBackstageReadyAndAuthorized({ harness, ambientModel, defaultProviderId: deps.defaultProviderId }),
    ]);
    const wakePolicy = await inspectBackstageWakePolicy(effHost, budget, tending);
    const topicId = input.targetTopicId ?? input.matchedRules.find((r) => r.targetTopicId)?.targetTopicId ?? asst?.situations?.[input.situationId]?.linkedTopicId ?? "root";
    const tp = topicId === "root" ? st?.topics?.root : st?.topics?.[topicId], convId = tp?.conversationId ?? deps.getRootConversationId();
    const backstageEnabled = wakePolicy.mode === "active", localOnlyRestricted = wakePolicy.localOnly;
    if (!backstageEnabled && !localOnlyRestricted && !wakePolicy.restrictiveBlock) return proactiveWake.executeWake(input);
    if (topicId !== "root" && (!tp || tp.deletedAt !== undefined || tp.archivedFromRoot)) return { status: "skipped" };
    const skipBackstageInference = !backstageEnabled || !authReady.ready || !wakePolicy.authorized || Boolean(st?.pausedChats?.[String(convId)]);

    const ruleIds = input.matchedRules.map((r) => r.id), track = classifyProactiveTrack({ matchedRuleCount: ruleIds.length, isCritical: input.isCritical, requested: input.requested });
    const wakeId = `wake-bs-${randomUUID().replaceAll("-", "").slice(0, 12)}`, taskCandKey = `wake:assistant_wake:${wakeId}`, now0 = Date.now();
    const initialLeaseToken = `wake-lease:${wakeId}:${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const admitted = await harness.commit(async (tx) => {
      const [doc, state, budgetDoc] = await Promise.all([tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(BackstageBudgetDoc)]);
      ensureAssistantState(doc); ensureBackstageBudgetState(budgetDoc);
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
      if (!skipBackstageInference) {
        (budgetDoc.reviewTasks ??= {})[taskCandKey] = {
          candidateKey: taskCandKey, fingerprint: `admit:${wakeId}`, track, status: "in_flight",
          wakeId, topicId, conversationId: convId, deliveryRecordKey: rec.key, leaseToken: initialLeaseToken, retryable: true, attempts: 0, updatedAt: now0,
        };
        budgetDoc.revision++;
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
    await proactiveWake.syncQuietResumeTimer(false);

    const cov = assessSourceCoverage({ sourceApp: input.digest.appId, driverId: input.events.at(-1)?.driverId }, asst);
    const capturedWakeSupp: CapturedEvidenceSource[] = [];
    let res;
    if (skipBackstageInference) {
      const unavailableReason = !authReady.ready
        ? (authReady.reason ?? wakePolicy.errorCode ?? "backstage_model_unavailable")
        : !wakePolicy.authorized
          ? (wakePolicy.errorCode ?? "backstage_model_ungranted")
          : !backstageEnabled
            ? "backstage_local_only_shadow"
            : "chat_paused";
      res = { reviewOutcome: "blocked" as const, disposition: "record" as const, deliveryStatus: (track === "requested" ? "owed" : "failed") as "owed" | "failed", whyEvidence: unavailableReason, whyDelivery: "后台推理受限于仅本地/授权约束或暂不可用，执行零推理降级结算", outcomeReason: unavailableReason, llmCalls: 0, usedEvidencePass: false };
    } else {
      try {
        res = await evaluateWakeViaBackstageReview(makeScopedHost(effHost, capturedWakeSupp), { candidateKey: taskCandKey, wakeKind: "assistant_wake", wakeId, deliveryRecordKey: admitted.recKey, deferTaskSettleToCaller: true, topicId, conversationId: convId, projectId: tp?.projectId ?? null, track, requested: track === "requested", isCritical: input.isCritical, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: input.summary, matchedRules: input.matchedRules, signalCoverage: cov.coverage, preExistingOwed: admitted.preExistingOwed, events: input.events.map((e) => ({ id: e.id, sourceApp: e.appId, sourceLabel: e.appLabel, sender: e.sender, summary: e.body, occurredAt: e.occurredAt })) });
      } catch {
        res = { reviewOutcome: "failed" as const, disposition: "record" as const, deliveryStatus: (track === "requested" ? "owed" : "failed") as "owed" | "failed", whyEvidence: "inference_error", whyDelivery: "幕后审议异常", outcomeReason: "inference_failed", llmCalls: 0, usedEvidencePass: false };
      }
    }
    if (res.reviewOutcome === "failed" || res.reviewOutcome === "uncertain" || res.reviewOutcome === "blocked") {
      const latestTerms = collectBackstageForgottenTerms(await harness.snapshot(PersonalityDoc, BG), tp?.projectId ?? null);
      if (res.outcomeReason === "forgotten_term_violation" || Boolean(findMatchingForgottenTerm(`${input.title}\n${input.summary}`, latestTerms))) {
        await harness.commit(async (tx) => {
          const now = Date.now(), delivDoc = await tx.doc(ProactiveDeliveryDoc), curRec = delivDoc.records?.[admitted.recKey];
          const ck = String(convId), list = delivDoc.attachNext?.[ck];
          if (Array.isArray(list)) delivDoc.attachNext![ck] = list.filter((x) => x.deliveryRecordKey !== admitted.recKey) as never;
          if (curRec && curRec.reviewOutcome !== "cancelled") await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "cancelled", disposition: "record", deliveryStatus: "none", outcomeReason: "forgotten_term_revoked", notificationPending: false, now });
          await settleBackstageReviewTaskInTx(tx, { candidateKey: taskCandKey, now });
          await settleEventReceipts(tx, input.receiptKeys, now, ruleIds, wakeId);
        }, BG);
        return { status: "skipped" };
      }
      const comp = await commitProactiveWakeFailureOrCompensation(harness, { recKey: admitted.recKey, wakeId, topicId, track, situationId: input.situationId, title: input.title, summary: input.summary, receiptKeys: input.receiptKeys, ruleIds, reviewOutcome: res.reviewOutcome === "uncertain" ? "uncertain" : "failed", reason: res.outcomeReason ?? res.reviewOutcome, skipAssistantCard: input.skipAssistantCard, verifySourceEvents: (ids, vers) => assistantLedger.verifySourceEvents(ids, vers), now: () => Date.now() }, BG);
      await resetReviewTaskRetryPending(taskCandKey, undefined, res.outcomeReason ?? res.reviewOutcome, true);
      if (comp.itemsChanged) deps.onItemsChanged(comp.itemsChanged.revision, projectRightRailAssistantItems(comp.itemsChanged.items));
      if (!comp.shouldNotify || !comp.identity) return { status: "skipped" };
      const sent = await sendLeasedNotification({ recKey: admitted.recKey, identity: comp.identity, situationId: input.situationId, topicId, title: input.title, summary: input.summary, isCritical: input.isCritical });
      return sent === "confirmed" ? { status: "fallback_notified", topicId, reason: res.outcomeReason ?? res.reviewOutcome }
        : sent === "quiet_deferred" ? { status: "fallback_notified", topicId, reason: "quiet_hours_deferred" } : { status: "skipped" };
    }

    if (res.outcomeReason === "lease_fenced") return { status: "skipped" };
    const usedWakeSources = mergeUsedEvidenceSources(res, capturedWakeSupp, input.digest.appId);
    const suppWakeEvs = collectSupplementaryEventIds(res, capturedWakeSupp);
    const cleanEvIds = input.events.map((e) => e.id).filter(Boolean);
    const verMap = Object.fromEntries(input.events.filter((e) => Boolean(e.id && e.eventVersion)).map((e) => [e.id, e.eventVersion!] as const));
    const heldLeaseToken = await holdBackstageReviewTaskInFlight(
      harness, taskCandKey, admitted.recKey,
      { ...res, usedEvidenceSources: usedWakeSources, usedEvidenceEventIds: [...new Set([...cleanEvIds, ...suppWakeEvs.allIds])], leaseToken: res.leaseToken },
      initialLeaseToken,
    );
    const liveReply = !ruleIds.length && !input.isCritical && input.events.length
      ? await assistantLedger.inspectOutgoingResolution({ events: input.events, situationKey: input.situationKey, matter: input.matterIdentity }).catch(() => undefined)
      : undefined;

    const pubStage = await settlePersistedOrLiveBackstageDecision({
      recKey: admitted.recKey, wakeId, taskCandKey, expectedLeaseToken: heldLeaseToken,
      topicId, convId, track, situationId: input.situationId, situationKey: input.situationKey,
      sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: input.summary,
      isCritical: input.isCritical, ruleIds, receiptKeys: input.receiptKeys, authEpoch: admitted.authEpoch,
      priorStatus: input.priorStatus, priorUpdatedAt: input.priorUpdatedAt,
      cleanEvIds, verMap, usedWakeSources, suppWakeEvs, liveReply, coverage: cov, decision: res,
    });

    if (pubStage.kind === "owner") return await proactiveWake.continueOwner(pubStage.handoff)
      ? { status: "woken", topicId, wakeId, deliveredRuleIds: [...pubStage.handoff.ruleIds] } : { status: "skipped" };
    if (pubStage.kind === "quiet_deferred") { await proactiveWake.syncQuietResumeTimer(false); return { status: "skipped" }; }
    if (pubStage.kind !== "published") return { status: "skipped" };
    deps.refreshTopic(topicId);
    const notifRes = await sendLeasedNotification({ recKey: admitted.recKey, identity: pubStage.identity, situationId: input.situationId, topicId, title: input.title, summary: pubStage.text, isCritical: input.isCritical });
    return notifRes === "confirmed" ? { status: "woken", topicId, wakeId, deliveredRuleIds: pubStage.survivingRules } : { status: "skipped" };
  };

  const idle = createIdleReviewService(deps, resolveEffectiveBackstageHost);

  const handleTool: HubSuperagentAssembly["handleTool"] = async (inp, ctx = BG) => {
    if (inp.action === "explain_proactive_why") return { why: await harness.commit(async (tx) => plainJson(await explainProactiveWhyInTx(tx, { candidateKey: inp.candidateKey, deliveryKey: inp.deliveryKey, publicationRef: inp.publicationRef, topicId: inp.topicId, conversationId: inp.conversationId, projectId: inp.projectId, redact: redactAsst })), ctx) };
    if (inp.automaticTurn) throw scheduleAuthorityDenied("自动后台唤醒或回调回合严禁推进波次、重确认恢复目标或配置后台授权。");
    if (inp.action === "configure_backstage") {
      const cfg = await harness.commit(async (tx) => plainJson(await configureBackstageInTx(tx, { conversationId: inp.conversationId, userEntryId: inp.userEntryId ?? 0, automaticTurn: inp.automaticTurn, subconsciousMode: inp.subconsciousMode, subscriptionConsent: inp.subscriptionConsent, roleId: inp.backstageRole, defaultProviderId: deps.defaultProviderId, now: inp.now })), ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx); return cfg;
    }
    if (inp.action === "cancel_frozen_wake" || (inp.action === "reconfirm_restored_goal" && inp.cancel === true && inp.wakeKey?.trim())) {
      const res = await harness.commit(async (tx) => {
        const [st, sa] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc)]);
        const caller = resolveScheduleCallerFromState(st, { conversationId: inp.conversationId, isAutomaticTurn: Boolean(inp.automaticTurn) });
        if (caller.isWorker || caller.isAutomaticTurn || isActiveSettingsConversation(inp.conversationId, sa)) throw scheduleAuthorityDenied();
        return plainJson(await cancelFrozenPendingWakeInTx(tx, { wakeKey: inp.wakeKey ?? "", confirmedByEntryId: inp.userEntryId ?? 0, conversationId: inp.conversationId, topicId: inp.topicId, requireUserConfirmation: true, now: inp.now }));
      }, ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
      return res;
    }
    if (inp.action === "reconfirm_restored_wake" || (inp.action === "reconfirm_restored_goal" && !inp.goalId?.trim() && inp.wakeKey?.trim())) {
      const res = await harness.commit(async (tx) => plainJson(await reconfirmRestoredWakeInTx(tx, { wakeKey: inp.wakeKey ?? "", confirmedByEntryId: inp.userEntryId ?? 0, conversationId: inp.conversationId, topicId: inp.topicId, now: inp.now })), ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx);
      void deps.reconcileOwnerWakes?.(BG).catch(() => {});
      return res;
    }
    if (inp.action === "reconfirm_restored_goal") {
      const res = await harness.commit(async (tx) => plainJson(await reconfirmRestoredGoalInTx(tx, { goalId: inp.goalId ?? "", confirmedByEntryId: inp.userEntryId ?? 0, resumeCheckBackDueAt: inp.resumeCheckBackDueAt, isSourceLive: deps.isSourceLive, now: inp.now })), ctx);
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
        return plainJson(await createGoalWavePlanInTx(tx, { goalId: inp.goalId ?? "", authorizedSources: inp.authorizedSources ?? [], waves: inp.waves ?? [], sourceKind: "user_entry", isSourceLive: deps.isSourceLive, now: inp.now }));
      }, ctx);
      await syncContinuityHighwaterAfterCommit(harness, stateDir, inp.now, ctx); return { plan };
    }
    return advanceHubGoalWaveStep({ harness, stateDir, assistantLedger, uploads, redact: redactAsst, isSourceLive: deps.isSourceLive, onScheduleChanged: (c) => checkBackRuntime.onScheduleChanged(c), waveRunner, extVerifier, input: { conversationId: inp.conversationId, automaticTurn: inp.automaticTurn, goalId: inp.goalId ?? "", waveId: inp.waveId ?? "", stepId: inp.stepId ?? "", fallbackSource: inp.fallbackSource, ticketId: inp.ticketId, evidenceIds: inp.evidenceIds, assetIds: inp.assetIds, externalEffectKey: inp.externalEffectKey, expectedEffectKind: inp.expectedEffectKind, expectedCanonicalTarget: inp.expectedCanonicalTarget, expectedOperationDigest: inp.expectedOperationDigest, now: inp.now }, ctx });
  };

  return {
    startPersonalFollowups: personal.start, runPersonalFollowupPass: personal.flush,
    backstageHost, handleKuloBackstageWake, executeCoordinatorWake, noteForegroundActivity: (now = Date.now()) => { idle.noteActivity(now); personal.noteForegroundActivity(now); },
    maybeScheduleQuietTending: idle.schedule, runQuietSubconsciousPass: idle.run, explainProactiveWhy: (q, ctx = BG) => harness.commit(async (tx) => plainJson(await explainProactiveWhyInTx(tx, { ...q, redact: q.redact ?? redactAsst })), ctx),
    reconcileStartup: async (o, ctx = BG) => {
      const result = await reconcileGoalConvergenceOnStartup(harness, { stateDir, unverifiedReplica: o?.unverifiedReplica, assistantLedger, uploads, redact: redactAsst, isSourceLive: deps.isSourceLive, verifyExternalEffect: o?.verifyExternalEffect ?? extVerifier }, ctx);
      if (!o?.unverifiedReplica) idle.resume();
      return result;
    },
    setExternalEffectVerifier: (fn) => { extVerifier = fn ?? ((p) => verifyExternalEffectInHub(harness, p, BG)); }, setWaveStepRunner: (fn) => { waveRunner = fn; }, handleTool,
    close: () => { closed = true; personal.close(); commitObs?.detach(); unsubHighwater(); idle.close(); },
  };
}
