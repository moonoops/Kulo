import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "../ambient-model-service.js";
import { admitEventReceipts, settleEventReceipts } from "../assistant-delivery.js";
import type { AssistantLedger } from "../assistant-ledger.js";
import type { AssistantProactiveWakeService, ExecuteProactiveWakeInput, ExecuteProactiveWakeOutcome } from "../assistant-proactive.js";
import { AssistantDoc, ensureAssistantState, hasOpenSituationPromise, isAssistantAppActive, isHealthAppId, plainJson, recordSituationWokenInDoc, recordWatchRulesTriggeredInDoc, type AssistantSituationRecord } from "../assistant-state.js";
import { BackstageBudgetDoc, evaluateWakeViaBackstageReview, runBackstageReview, type BackstageEvidenceItem, type BackstageReviewHost } from "../backstage-review.js";
import type { CheckBackRuntime } from "../check-back-runtime.js";
import { applyConfirmedRelationshipEvolution, createGoalWavePlanInTx, executeGoalWaveStep, proposeRelationshipEvolutionInTx, reconcileGoalConvergenceOnStartup, reconfirmRestoredGoalInTx, reserveGoalWaveStepInTx, settleGoalWaveStepInTx, switchGoalStepFallbackSourceInTx, type CreateGoalWavePlanInput, type ExternalEffectVerificationOutcome, type ReconcileGoalConvergenceResult, type RelationshipFactInput, type StepRunnerOutput } from "../goal-convergence.js";
import type { KuloIdentityFiles } from "../identity-files.js";
import { publicationMemoryScopeInTx } from "../native-memory-scope.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, classifyProactiveTrack, computeProactiveAuthEpoch, publicationRef, settleProactiveDeliveryInTx } from "../proactive-delivery.js";
import { canControlScheduleTarget, resolveScheduleCallerFromState, scheduleAuthorityDenied } from "../schedule-authority.js";
import { isActiveRootConversation, KuloStateDoc } from "../state.js";
import { aggregateSignalCoverage, assessSourceCoverage, evaluateUnrequestedDeliveryGateInTx, explainProactiveWhyInTx, filterRightRailCandidates, runL1SubconsciousTendingPass, SubconsciousTendingDoc, type ExplainProactiveWhyQuery, type L1SubconsciousTendingResult, type ProactiveWhyExplanation, type WorkPackEvidenceItem } from "../subconscious-tending.js";
import { ContentPublicationEntry, type ContentPublicationData } from "../ui-cards.js";
import type { KuloUploadStore } from "../uploads.js";
import { assertGoalAuthorityCurrent, ensureWorkContinuityState, isCommitmentOwed, resolveGoalInContinuityDoc, WorkContinuityDoc } from "../work-continuity.js";
import { executeWorkHandoffInTx, type KuloBackstageWakeEvent } from "../work-handoff.js";
import { compact } from "./validation.js";

const QUIET_IDLE_DELAY_MS = 45_000;

export function projectRightRailAssistantItems(
  items: readonly P.AssistantItemView[] | undefined, now = Date.now(),
  situations?: Readonly<Record<string, AssistantSituationRecord>>, opts?: { strictOnly?: boolean },
): P.AssistantItemView[] {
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
  action: "explain_proactive_why" | "create_wave_plan" | "advance_wave_step" | "reconfirm_restored_goal" | "propose_relationship_evolution" | "confirm_relationship_evolution";
  conversationId: number; userEntryId?: number; automaticTurn?: boolean; now: number; candidateKey?: string; deliveryKey?: string; publicationRef?: string;
  topicId?: string; projectId?: string | null; goalId?: string; authorizedSources?: readonly string[]; waves?: CreateGoalWavePlanInput["waves"];
  waveId?: string; stepId?: string; fallbackSource?: string; externalEffectKey?: string; isRecoveryAttempt?: boolean; stepOutput?: StepRunnerOutput;
  resumeCheckBackDueAt?: number; facts?: readonly RelationshipFactInput[]; proposedContent?: string; summary?: string; proposalId?: string; expectedPayloadHash?: string;
}
export type ExternalEffectProbe = { goalId: string; waveId: string; stepId: string; externalEffectKey: string; reservedGeneration: number; reservedAuthEpoch: string };
export interface HubSuperagentWiringDeps {
  stateDir: string; defaultProviderId?: string; harness: Harness; ambientModel: AmbientModelService; assistantLedger: AssistantLedger; identityFiles: KuloIdentityFiles;
  uploads: KuloUploadStore; proactiveWake: AssistantProactiveWakeService; checkBackRuntime: CheckBackRuntime; redactAsst: (text: string) => string;
  canMutateState: () => boolean; isForegroundBusy: () => boolean; isVoiceCallActive: () => boolean; getIdentityDir: () => string; getAgentName: () => string;
  getUserName: () => string | undefined; getLanguage: () => P.KuloLanguage | undefined; getRootConversationId: () => number;
  refreshTopic: (topicId: string) => void; onItemsChanged: (rev: number, items: P.AssistantItemView[]) => void;
  validateWakeTargetLiveInTx: (tx: Tx, guard: { idempotencyKey?: string; ownerId: string; wakeKey?: string; targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; authEpoch?: string }) => Promise<boolean>;
}
export interface HubSuperagentAssembly {
  readonly backstageHost: BackstageReviewHost; handleKuloBackstageWake: (ev: KuloBackstageWakeEvent) => Promise<boolean>;
  executeCoordinatorWake: (input: ExecuteProactiveWakeInput) => Promise<ExecuteProactiveWakeOutcome>; noteForegroundActivity: (now?: number) => void;
  maybeScheduleQuietTending: (topicId?: string) => void; explainProactiveWhy: (query: ExplainProactiveWhyQuery, ctx?: Context) => Promise<ProactiveWhyExplanation>;
  runQuietSubconsciousPass: (opts?: { topicId?: string; goalId?: string; now?: number; minQuietGapMs?: number }, ctx?: Context) => Promise<L1SubconsciousTendingResult | undefined>;
  reconcileStartup: (opts?: { unverifiedReplica?: boolean; verifyExternalEffect?: (probe: ExternalEffectProbe) => Promise<ExternalEffectVerificationOutcome> }, ctx?: Context) => Promise<ReconcileGoalConvergenceResult>;
  setExternalEffectVerifier: (fn: ((probe: ExternalEffectProbe) => Promise<ExternalEffectVerificationOutcome>) | undefined) => void;
  setWaveStepRunner: (fn: ((ctx: { goalId: string; waveId: string; stepId: string; source: string; attemptNumber: number; externalEffectKey?: string }) => Promise<StepRunnerOutput>) | undefined) => void;
  handleTool: (input: SuperagentToolInput, ctx?: Context) => Promise<Record<string, unknown>>; close: () => void;
}

export function createHubSuperagentAssembly(deps: HubSuperagentWiringDeps): HubSuperagentAssembly {
  const { stateDir, harness, ambientModel, assistantLedger, identityFiles, uploads, proactiveWake, checkBackRuntime, redactAsst } = deps;
  let lastForegroundAt: number | undefined, quietTimer: ReturnType<typeof setTimeout> | null = null, closed = false;
  let extVerifier: ((probe: ExternalEffectProbe) => Promise<ExternalEffectVerificationOutcome>) | undefined, waveRunner: Parameters<HubSuperagentAssembly["setWaveStepRunner"]>[0];

  const backstageHost: BackstageReviewHost = {
    harness, ambient: ambientModel, identityFiles, defaultProviderId: deps.defaultProviderId, getIdentityDir: deps.getIdentityDir, getAgentName: deps.getAgentName,
    getUserName: deps.getUserName, getLanguage: deps.getLanguage, redact: redactAsst, timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone, isForegroundBusy: deps.isForegroundBusy,
    isConnectorEnabled: async (src) => src.toLowerCase().startsWith("kulo:") || (!isHealthAppId(src) && isAssistantAppActive(await harness.snapshot(AssistantDoc, BG), src)),
    fetchAuthorizedEvidence: async (req) => {
      if (req.sourceApp && isHealthAppId(req.sourceApp)) return { authorized: false, reason: "private_health_excluded" };
      const [asst, st] = await Promise.all([harness.snapshot(AssistantDoc, BG), harness.snapshot(KuloStateDoc, BG)]), tp = req.topicId === "root" ? st?.topics?.root : st?.topics?.[req.topicId];
      if ((req.topicId !== "root" && (!tp || tp.deletedAt !== undefined || tp.archived)) || computeProactiveAuthEpoch(asst, st, req.topicId, req.sourceApp) !== req.authEpoch) return { authorized: false, reason: "auth_epoch_changed" };
      const reqApps = req.query.sourceApps?.filter(Boolean), allowedApps = reqApps?.filter((a) => !isHealthAppId(a) && isAssistantAppActive(asst, a));
      if (reqApps?.length && !allowedApps?.length) return { authorized: false, reason: "evidence_source_unauthorized" };
      const found = await assistantLedger.searchDigests({ query: req.query.query, appId: allowedApps?.length === 1 ? allowedApps[0] : undefined, sinceMs: Date.now() - 72 * 3_600_000, limit: Math.min(12, req.maxItems * 2) });
      const items: BackstageEvidenceItem[] = found.filter((d) => !isHealthAppId(d.appId) && isAssistantAppActive(asst, d.appId) && (!allowedApps?.length || allowedApps.some((a) => d.appId === a || d.appId.startsWith(`${a}:`))))
        .slice(0, req.maxItems).map((d) => ({ id: `digest:${d.id}`, sourceApp: d.appId, sourceLabel: d.appLabel, category: d.category, summary: d.digest, occurredAt: d.createdAt }));
      const cov = aggregateSignalCoverage([...new Set([req.sourceApp, ...items.map((i) => i.sourceApp ?? "")].filter(Boolean))].map((s) => assessSourceCoverage({ sourceApp: s }, asst)));
      return { authorized: true, items, signalCoverage: cov.coverage };
    },
  };

  const publishDraftInTx = async (tx: Tx, p: { convId: number; wakeId: string; deliveryKey?: string; text: string; projectScope: string | null; now: number }) => {
    const entry = await tx.appendEntry(ContentPublicationEntry, p.convId as ConversationId, { data: compact({ parts: [{ partId: `superagent:${p.wakeId}`, type: "markdown", text: p.text }], fallbackText: p.text, wakeId: p.wakeId, deliveryKey: p.deliveryKey, projectScope: p.projectScope, memoryScope: await publicationMemoryScopeInTx(tx), createdAt: p.now }) as unknown as ContentPublicationData & JsonObject });
    return publicationRef(p.convId, Number(entry.id));
  };
  const bindWhyRefsInTx = async (tx: Tx, key: string, pubRef: string, delivKey?: string) => {
    const why = (await tx.doc(SubconsciousTendingDoc)).whyRecords[key];
    if (why) { why.publicationRef = pubRef; why.deliveryKey = delivKey; why.deliveryChain.publicationRef = pubRef; why.deliveryChain.deliveryKey = delivKey; }
  };

  const handleKuloBackstageWake = async (ev: KuloBackstageWakeEvent): Promise<boolean> => {
    if (!deps.canMutateState()) return false;
    const idemp = ev.idempotencyKey ?? `${ev.key}:${ev.generation ?? 1}`, entryId = `backstage-wake:${idemp}`;
    const guard = { idempotencyKey: idemp, ownerId: "kulo", wakeKey: ev.key, targetKey: ev.targetKey, targetKind: ev.targetKind, authEpoch: ev.authEpoch };
    const pre = await harness.commit(async (tx) => {
      if (!deps.canMutateState() || !(await deps.validateWakeTargetLiveInTx(tx, guard))) return null;
      const [st, cont] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc)]); ensureWorkContinuityState(cont);
      const goal = ev.targetKey ? resolveGoalInContinuityDoc(cont, ev.targetKey) : undefined;
      const rawTid = goal?.topicId ?? (ev.targetKind === "topic" && ev.targetKey ? ev.targetKey.replace(/^topic:/, "") : "root");
      const topicId = st.topics?.[rawTid] && !st.topics[rawTid]!.deletedAt && !st.topics[rawTid]!.archived ? rawTid : "root";
      return { goalId: goal?.id, ownerId: goal?.owner ?? "kulo", goalTitle: goal?.assistantDistillation.slice(0, 80), topicId, convId: st.topics?.[topicId]?.conversationId ?? deps.getRootConversationId(), projectId: goal?.projectId ?? st.topics?.[topicId]?.projectId ?? null };
    }, BG);
    if (!pre) return false;
    const requested = Boolean(ev.priority || ev.key.startsWith("checkback:") || pre.goalId), track = requested ? ("requested" as const) : ("unrequested" as const);
    const title = pre.goalTitle ? `目标复查：${pre.goalTitle}` : "幕后唤醒核验";
    const review = await runBackstageReview(backstageHost, { candidateKey: entryId, wakeId: idemp, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, goalId: pre.goalId, track, requested, kind: ev.key.startsWith("checkback:") ? "check_back" : "assistant_wake", sourceApp: "kulo:backstage", sourceLabel: "Kulo", title, summary: ev.summary, now: ev.at });
    const stage = await harness.commit(async (tx) => {
      if (!deps.canMutateState() || !(await deps.validateWakeTargetLiveInTx(tx, guard))) return { kind: "blocked" as const };
      const now = Date.now(), body = review.draftText ?? ev.summary;
      if (review.disposition === "deliver" && review.draftText) {
        const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: idemp, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, track, title, summary: review.draftText, worthMentioningReason: review.whyEvidence, changesNextAction: true, timelyNow: true, lockScreenSafe: true, executeHandoff: false, redact: redactAsst, now });
        if (gate.finalDisposition === "deliver") return { kind: "publish" as const, pubRef: await publishDraftInTx(tx, { convId: pre.convId, wakeId: idemp, text: review.draftText, projectScope: pre.projectId, now }), draftText: review.draftText, now };
        if (gate.finalDisposition === "attach_next") { await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, disposition: "attach_next", topicId: pre.topicId, conversationId: pre.convId, summary: review.draftText, why: review.whyDelivery, redact: redactAsst, now }); return { kind: "done" as const }; }
      }
      if (review.disposition === "wake_owner" && pre.ownerId !== "kulo" && pre.topicId !== "root") {
        await executeWorkHandoffInTx(tx, { key: `${idemp}:owner`, disposition: "wake_owner", ownerId: pre.ownerId, topicId: pre.topicId, targetKey: pre.goalId ? `goal:${pre.goalId}` : undefined, targetKind: pre.goalId ? "goal" : undefined, summary: body, deferCallbacks: true, redact: redactAsst, now });
      } else if (review.disposition === "attach_next" || review.disposition === "wake_owner") {
        await evaluateUnrequestedDeliveryGateInTx(tx, { key: idemp, topicId: pre.topicId, conversationId: pre.convId, projectId: pre.projectId, track, title, summary: body, worthMentioningReason: review.whyEvidence, changesNextAction: true, timelyNow: true, preferredDisposition: "attach_next", executeHandoff: review.disposition === "wake_owner", redact: redactAsst, now });
      }
      await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, disposition: "record", summary: ev.summary, redact: redactAsst, now: ev.at });
      return { kind: "done" as const };
    }, BG);
    if (stage.kind === "blocked") return false;
    if (stage.kind === "publish") {
      await harness.commit(async (tx) => {
        const handoff = await executeWorkHandoffInTx(tx, { id: entryId, key: idemp, wakeId: idemp, disposition: "deliver", topicId: pre.topicId, conversationId: pre.convId, track, requested, title, summary: stage.draftText, publicationRef: stage.pubRef, redact: redactAsst, now: stage.now });
        await bindWhyRefsInTx(tx, idemp, stage.pubRef, handoff.deliveryRecord?.key);
      }, BG);
      deps.refreshTopic(pre.topicId);
    }
    return true;
  };

  const executeCoordinatorWake = async (input: ExecuteProactiveWakeInput): Promise<ExecuteProactiveWakeOutcome> => {
    if (input.privateContext || isHealthAppId(input.digest.appId) || input.snapshotRef || deps.isVoiceCallActive()) return proactiveWake.executeWake(input);
    const [budget, tending, st, asst] = await Promise.all([harness.snapshot(BackstageBudgetDoc, BG), harness.snapshot(SubconsciousTendingDoc, BG), harness.snapshot(KuloStateDoc, BG), harness.snapshot(AssistantDoc, BG)]);
    const topicId = input.targetTopicId ?? input.matchedRules.find((r) => r.targetTopicId)?.targetTopicId ?? asst?.situations?.[input.situationId]?.linkedTopicId ?? "root";
    const tp = topicId === "root" ? st?.topics?.root : st?.topics?.[topicId], convId = tp?.conversationId ?? deps.getRootConversationId();
    if (!(budget?.subscriptionGrant?.consent === "granted" || tending?.mode === "active") || st?.pausedChats?.[String(convId)] || (topicId !== "root" && (!tp || tp.deletedAt !== undefined || tp.archivedFromRoot))) return proactiveWake.executeWake(input);
    const ruleIds = input.matchedRules.map((r) => r.id), track = classifyProactiveTrack({ matchedRuleCount: ruleIds.length, isCritical: input.isCritical, requested: input.requested });
    const wakeId = `wake-bs-${randomUUID().replaceAll("-", "").slice(0, 12)}`, now0 = Date.now();
    const admitted = await harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc); ensureAssistantState(doc);
      if (!isAssistantAppActive(doc, input.digest.appId)) return null;
      const gen = await allocateProactiveGenerationInTx(tx, wakeId, topicId);
      if (input.receiptKeys?.length && !(await admitEventReceipts(tx, input.receiptKeys, now0, { wakeId, target: topicId, generation: gen, ruleIds }))) return null;
      const preExistingOwed = hasOpenSituationPromise(doc.situations[input.situationId]) || undefined;
      recordSituationWokenInDoc(doc, input.situationId, now0, topicId);
      if (ruleIds.length) recordWatchRulesTriggeredInDoc(doc, ruleIds, now0, input.situationId);
      const rec = await admitProactiveDeliveryInTx(tx, { wakeId, target: topicId, conversationId: convId, generation: gen, track, situationId: input.situationId, situationKey: input.situationKey, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: input.summary, isCritical: input.isCritical || undefined, preExistingOwed, ruleIds, receiptKeys: input.receiptKeys, sourceEventIds: input.events.map((e) => e.id).filter(Boolean), requestId: `kulo:assistant-wake:${wakeId}`, createdAt: now0, updatedAt: now0 });
      return { recKey: rec.key, preExistingOwed, items: projectRightRailAssistantItems(doc.items, now0, doc.situations), rev: doc.assistantRevision };
    }, BG);
    if (!admitted) return { status: "skipped" };
    deps.onItemsChanged(admitted.rev, admitted.items);
    const cov = assessSourceCoverage({ sourceApp: input.digest.appId, driverId: input.events.at(-1)?.driverId }, asst);
    const res = await evaluateWakeViaBackstageReview(backstageHost, { wakeKind: "assistant_wake", wakeId, deliveryRecordKey: admitted.recKey, topicId, conversationId: convId, projectId: tp?.projectId ?? null, track, requested: track === "requested", isCritical: input.isCritical, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: input.summary, matchedRules: input.matchedRules, signalCoverage: cov.coverage, preExistingOwed: admitted.preExistingOwed, events: input.events.map((e) => ({ id: e.id, sourceApp: e.appId, sourceLabel: e.appLabel, sender: e.sender, summary: e.body, occurredAt: e.occurredAt })) });
    const pubStage = await harness.commit(async (tx) => {
      const now = Date.now();
      if (res.reviewOutcome === "silent_decided" || res.disposition === "attach_next") {
        await settleEventReceipts(tx, input.receiptKeys, now, ruleIds, wakeId);
        if (res.disposition === "attach_next") await evaluateUnrequestedDeliveryGateInTx(tx, { key: wakeId, topicId, conversationId: convId, projectId: tp?.projectId ?? null, track, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: input.summary, worthMentioningReason: res.whyEvidence, coverage: cov.coverage, coverageGapNote: cov.coverageGapNote, changesNextAction: true, timelyNow: true, preferredDisposition: "attach_next", executeHandoff: false, redact: redactAsst, now });
        return undefined;
      }
      if (res.disposition === "deliver" && res.draftText) {
        const gate = await evaluateUnrequestedDeliveryGateInTx(tx, { key: wakeId, topicId, conversationId: convId, projectId: tp?.projectId ?? null, track, isCritical: input.isCritical, sourceApp: input.digest.appId, sourceLabel: input.digest.appLabel, title: input.title, summary: res.draftText, worthMentioningReason: res.whyEvidence, coverage: cov.coverage, coverageGapNote: cov.coverageGapNote, changesNextAction: true, timelyNow: true, lockScreenSafe: true, executeHandoff: false, redact: redactAsst, now });
        if (gate.finalDisposition === "deliver") return { pubRef: await publishDraftInTx(tx, { convId, wakeId, deliveryKey: admitted.recKey, text: res.draftText, projectScope: tp?.projectId ?? null, now }), text: res.draftText, now };
        await settleEventReceipts(tx, input.receiptKeys, now, ruleIds, wakeId);
        await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "silent_decided", disposition: gate.finalDisposition, deliveryStatus: track === "requested" ? "owed" : "none", outcomeReason: gate.suppressionReason, now });
      }
      return undefined;
    }, BG);
    if (pubStage) {
      await harness.commit(async (tx) => {
        await settleProactiveDeliveryInTx(tx, admitted.recKey, { reviewOutcome: "publish_requested", disposition: "deliver", deliveryStatus: "published", publicationRef: pubStage.pubRef, now: pubStage.now });
        await settleEventReceipts(tx, input.receiptKeys, pubStage.now, ruleIds, wakeId); await bindWhyRefsInTx(tx, wakeId, pubStage.pubRef, admitted.recKey);
      }, BG);
      deps.refreshTopic(topicId); proactiveWake.emitCardAlertNotification({ situationId: input.situationId, topicId, title: input.title, summary: pubStage.text, isCritical: input.isCritical });
    }
    return { status: "woken", topicId, wakeId };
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
    if (inp.automaticTurn) throw scheduleAuthorityDenied("自动后台唤醒或回调回合严禁推进波次、重确认恢复目标或修改协作关系。");
    if (inp.action === "propose_relationship_evolution") {
      if (!isActiveRootConversation(inp.conversationId, await harness.snapshot(KuloStateDoc, ctx))) throw scheduleAuthorityDenied("协作关系演进提案仅允许在活跃的 Kulo 主会话中生成。");
      const cur = await identityFiles.read("relationship.md");
      const proposal = await harness.commit((tx) => proposeRelationshipEvolutionInTx(tx, { conversationId: inp.conversationId, topicId: "root", currentContent: cur.exists ? cur.content : "", expectedSha256: cur.version.sha256, directoryRevision: cur.version.directoryRevision, facts: inp.facts ?? [], proposedContent: inp.proposedContent, summary: inp.summary ?? "更新长期已确认协作偏好", stateDir, now: inp.now }), ctx);
      return { proposal, unifiedDiff: proposal.unifiedDiff, requiresUserConfirmation: true };
    }
    if (inp.action === "confirm_relationship_evolution") return applyConfirmedRelationshipEvolution(harness, identityFiles, { proposalId: inp.proposalId ?? "", conversationId: inp.conversationId, confirmedByEntryId: inp.userEntryId ?? 0, expectedPayloadHash: inp.expectedPayloadHash, stateDir, now: inp.now }, ctx);
    if (inp.action === "reconfirm_restored_goal") {
      const res = await harness.commit((tx) => reconfirmRestoredGoalInTx(tx, { goalId: inp.goalId ?? "", confirmedByEntryId: inp.userEntryId ?? 0, resumeCheckBackDueAt: inp.resumeCheckBackDueAt, stateDir, now: inp.now }), ctx);
      await checkBackRuntime.onScheduleChanged(ctx); return res;
    }
    if (inp.action === "create_wave_plan") {
      return { plan: await harness.commit(async (tx) => {
        const [st, cont] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc)]), caller = resolveScheduleCallerFromState(st, { conversationId: inp.conversationId, isAutomaticTurn: false }), goal = cont.goals[inp.goalId ?? ""];
        if (goal) { if (!canControlScheduleTarget(st, caller, { topicId: goal.topicId })) throw scheduleAuthorityDenied(); assertGoalAuthorityCurrent(goal, { actorId: caller.callerId }); }
        return createGoalWavePlanInTx(tx, { goalId: inp.goalId ?? "", authorizedSources: inp.authorizedSources ?? [], waves: inp.waves ?? [], sourceKind: "user_entry", stateDir, now: inp.now });
      }, ctx) };
    }
    const reserved = await harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc), caller = resolveScheduleCallerFromState(st, { conversationId: inp.conversationId, isAutomaticTurn: false });
      if (caller.isWorker) throw scheduleAuthorityDenied();
      if (inp.fallbackSource) await switchGoalStepFallbackSourceInTx(tx, { goalId: inp.goalId ?? "", waveId: inp.waveId ?? "", stepId: inp.stepId ?? "", fallbackSource: inp.fallbackSource, stateDir, now: inp.now });
      return reserveGoalWaveStepInTx(tx, { goalId: inp.goalId ?? "", waveId: inp.waveId ?? "", stepId: inp.stepId ?? "", actorId: caller.callerId, externalEffectKey: inp.externalEffectKey, isRecoveryAttempt: inp.isRecoveryAttempt, stateDir, now: inp.now });
    }, ctx);
    const executed = await executeGoalWaveStep({
      reserved, redact: redactAsst, now: inp.now,
      saveAsset: async (art) => ({ assetId: uploads.saveUpload({ name: art.filename, mimeType: art.mimeType, bytes: Buffer.from(art.content, "utf8"), ownerId: `conversation:${inp.conversationId}`, idempotencyKey: `wave:${art.goalId}:${art.waveId}:${art.stepId}:${reserved.reservation.attemptNumber}` }).id }),
      runStep: async (rc) => inp.stepOutput ?? (waveRunner ? waveRunner({ goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, ...rc }) : { state: "ready", summary: `已完成步骤 ${reserved.stepId} (${rc.source})` }),
    });
    const settled = await harness.commit((tx) => settleGoalWaveStepInTx(tx, { goalId: reserved.goalId, waveId: reserved.waveId, stepId: reserved.stepId, reservationId: reserved.reservation.reservationId, executed, stateDir, now: inp.now }), ctx);
    if (settled.outcome === "circuit_broken" || settled.outcome === "reconcile_required" || settled.goalCompleted) await checkBackRuntime.onScheduleChanged(ctx);
    return { settled };
  };

  return {
    backstageHost, handleKuloBackstageWake, executeCoordinatorWake,
    noteForegroundActivity: (now = Date.now()) => { lastForegroundAt = now; }, maybeScheduleQuietTending, runQuietSubconsciousPass,
    explainProactiveWhy: (q, ctx = BG) => harness.commit((tx) => explainProactiveWhyInTx(tx, { ...q, redact: q.redact ?? redactAsst }), ctx),
    reconcileStartup: (o, ctx = BG) => reconcileGoalConvergenceOnStartup(harness, { stateDir, unverifiedReplica: o?.unverifiedReplica, verifyExternalEffect: o?.verifyExternalEffect ?? extVerifier }, ctx),
    setExternalEffectVerifier: (fn) => { extVerifier = fn; }, setWaveStepRunner: (fn) => { waveRunner = fn; }, handleTool,
    close: () => { closed = true; if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; } },
  };
}
