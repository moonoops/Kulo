import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { UserEntry, type EntryId, type Harness, type Tx } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import type { ChatAttachment, VerificationReceipt } from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantDoc, isAssistantAppActive, isHealthAppId, type AssistantDurableState } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import {
  BACKUP_RESTORE_PAUSE_REASON, CONTINUITY_DIGEST_VERSION, CONTINUITY_HIGHWATER_FILENAME,
  GoalConvergenceDoc, parseContinuityTicketRef, REJECT_CONFIRM_RE, resolveEffectiveTicketConnectorSources,
  type ContinuityHighwaterBeacon, type ExecutedGoalWaveStep, type FreezableCheckBackRecord,
  type FreezableGoalRecord, type FreezableWorkContinuityState, type GoalConvergenceDurableState,
  type GoalWave, type GoalWavePlan, type GoalWaveStep, type PendingDispatchHighwaterEntry, type WaveStepAttemptOutcome,
} from "./goal-convergence-effects.js";
import { findMatchingForgottenTerm, PersonalityDoc } from "./personality.js";
import { forgottenForScope, type PersonalityState } from "./personality-doc.js";
import { KuloProjectsDoc } from "./projects.js";
import { computeWorkTargetAuthEpoch, extractUserEntryPlainText, isAutomaticScheduleTurnEntry, scheduleAuthorityDenied } from "./schedule-authority.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import type { KuloUploadStore } from "./uploads.js";
import { canAgentFollowOrControlTicketInDocs, ensureWorkContinuityState, extractReferencedTicketIds, reqContinuityText, WorkContinuityDoc, type GoalRecord, type WorkContinuityDurableState } from "./work-continuity-doc.js";
import { directMemberOfTopic, ensureWorkHandoffState, isGoalWorkAuthorityLiveInDocs, isSelfOwnerTransferredGrant, isWorkGrantLiveInDocs, lookupGrantAlias, WorkHandoffDoc, type WorkHandoffDurableState } from "./work-handoff.js";
import { computeDeliverableRevision, evaluateWorkVerification, formatBoundEvidenceRef, isReservedBuiltinCriterionId, isVerificationAcceptedForCurrentTicket, verifyCustomCriterionEvidence, type RequiredVerificationCriterionInput } from "./work-verification.js";

export * from "./goal-convergence-effects.js";

export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
export const mkStepAttachment = (assetId: string, stepId: string, size = 1): ChatAttachment =>
  ({ id: assetId, name: `${stepId}.md`, mimeType: "text/markdown", size, kind: "file", url: `/api/uploads/${assetId}` });

interface LedgerBarrierState {
  activeBarriers: number;
  taintedFrames: Set<Set<string>>;
  pendingReEntrantDeletes: Set<string>;
  deferredMutations: Array<() => Promise<unknown>>;
  waiters: Array<() => void>;
}
const ledgerBarrierStates = new WeakMap<object, LedgerBarrierState>();
const inVerifyAls = new AsyncLocalStorage<Set<object>>();
const activeFrameAls = new AsyncLocalStorage<Map<object, Set<string>>>();

function ensureLedgerBarrierWrapped(ledger: AssistantLedger): LedgerBarrierState {
  let state = ledgerBarrierStates.get(ledger);
  if (state) return state;
  state = { activeBarriers: 0, taintedFrames: new Set(), pendingReEntrantDeletes: new Set(), deferredMutations: [], waiters: [] };
  ledgerBarrierStates.set(ledger, state);
  const waitUntilBarrierClear = (st: LedgerBarrierState): Promise<void> =>
    st.activeBarriers <= 0 ? Promise.resolve() : new Promise<void>((resolve) => { st.waiters.push(resolve); });
  if (typeof ledger.deleteEvents === "function") {
    const origDelete = ledger.deleteEvents.bind(ledger);
    ledger.deleteEvents = async (eventIds: readonly string[]) => {
      const inVerify = inVerifyAls.getStore()?.has(ledger) === true;
      if (state!.activeBarriers > 0) {
        if (inVerify) {
          for (const frame of state!.taintedFrames) for (const id of eventIds) if (id) frame.add(id);
          const snapIds = eventIds.filter(Boolean);
          for (const id of snapIds) state!.pendingReEntrantDeletes.add(id);
          state!.deferredMutations.push(async () => {
            try { await origDelete(snapIds); }
            finally { for (const id of snapIds) state!.pendingReEntrantDeletes.delete(id); }
          });
          return snapIds.length;
        }
        await waitUntilBarrierClear(state!);
      }
      return origDelete(eventIds);
    };
  }
  if (typeof ledger.pruneExpiredBodies === "function") {
    const origPrune = ledger.pruneExpiredBodies.bind(ledger);
    ledger.pruneExpiredBodies = async (now?: number) => {
      const inVerify = inVerifyAls.getStore()?.has(ledger) === true;
      if (state!.activeBarriers > 0) {
        if (inVerify) {
          for (const frame of state!.taintedFrames) frame.add("*");
          state!.pendingReEntrantDeletes.add("*");
          state!.deferredMutations.push(async () => {
            try { await origPrune(now); }
            finally { state!.pendingReEntrantDeletes.delete("*"); }
          });
          return 0;
        }
        await waitUntilBarrierClear(state!);
      }
      return origPrune(now);
    };
  }
  return state;
}

export async function runWithLedgerVerificationBarrier<T>(
  ledger: AssistantLedger | undefined, fn: () => Promise<T>,
): Promise<T> {
  if (!ledger) return fn();
  const state = ensureLedgerBarrierWrapped(ledger);
  const frameTainted = new Set<string>();
  state.activeBarriers += 1;
  state.taintedFrames.add(frameTainted);
  const nextFrames = new Map(activeFrameAls.getStore());
  nextFrames.set(ledger, frameTainted);
  try {
    const res = await activeFrameAls.run(nextFrames, async () => {
      const withNative = (ledger as AssistantLedger & { withVerificationBarrier?: <R>(cb: () => Promise<R>) => Promise<R> }).withVerificationBarrier;
      return typeof withNative === "function" ? withNative.call(ledger, fn) : fn();
    });
    return res as T;
  } finally {
    state.taintedFrames.delete(frameTainted);
    state.activeBarriers = Math.max(0, state.activeBarriers - 1);
    if (state.activeBarriers === 0) {
      const deferred = state.deferredMutations.splice(0, state.deferredMutations.length);
      for (const m of deferred) await m().catch(() => {});
      if (state.waiters.length > 0) {
        for (const w of state.waiters.splice(0, state.waiters.length)) w();
      }
    }
  }
}

export function ensureGoalConvergenceState(doc: GoalConvergenceDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision) || doc.revision < 0) doc.revision = 0;
  if (typeof doc.committedEpoch !== "number" || !Number.isFinite(doc.committedEpoch) || doc.committedEpoch < 0) doc.committedEpoch = 0;
  if (!isRecord(doc.plans)) doc.plans = {};
  if (!isRecord(doc.externalEffects)) doc.externalEffects = {};
  if (!isRecord(doc.relationshipProposals)) doc.relationshipProposals = {};
}

export function locateWaveAndStep(plan: GoalWavePlan, waveId: string, stepId: string): { wave: GoalWave; step: GoalWaveStep } {
  const wave = plan.waves.find((w) => w.id === waveId), step = wave?.waveSteps.find((s) => s.id === stepId);
  if (!wave || !step) throw new KuloHttpError(404, "wave_step_not_found", `未找到目标波次步骤 ${waveId}/${stepId}。`);
  return { wave, step };
}
export function assertWavePrerequisitesCompleted(plan: Readonly<GoalWavePlan>, wave: Readonly<GoalWave>): void {
  for (const depId of wave.dependsOn) {
    if (plan.waves.find((w) => w.id === depId)?.status !== "completed") {
      throw new KuloHttpError(409, "wave_prerequisite_incomplete", `前置波次 ${depId} 尚未全部满足屏障条件，禁止提前推进下一波次。`);
    }
  }
}
export function markAttemptHistoryOutcome(step: GoalWaveStep, reservationId: string | undefined, outcome: WaveStepAttemptOutcome, now: number): void {
  if (!Array.isArray(step.attemptHistory)) step.attemptHistory = [];
  const entry = reservationId
    ? [...step.attemptHistory].reverse().find((h) => h.reservationId === reservationId)
    : [...step.attemptHistory].reverse().find((h) => h.outcome === "in_flight");
  if (entry) { entry.outcome = outcome; entry.settledAt = now; }
}
export const computePersistedRecoveryCount = (step: Readonly<GoalWaveStep>, goalGeneration: number): number =>
  (step.attemptHistory ?? []).filter((h) => h.generation === goalGeneration && h.outcome === "interrupted_reset").length;

export function goalStepWorkspace(state: KuloDurableState, goal: GoalRecord, step: GoalWaveStep) {
  const tid = parseContinuityTicketRef(step.ticketId ?? goal.ticketId)?.ticketId;
  const ticket = tid ? state.tickets?.[tid] : undefined;
  // An external action without a workspace ticket is not undone by restoring local files.
  const scope = goal.projectId === undefined ? state.topics?.[goal.topicId]?.projectId : goal.projectId;
  const projectId = ticket?.projectId ?? (step.externalEffectKey ? undefined : scope ?? undefined);
  return { projectId, ticket };
}

export async function goalWorkspaceVersion(tx: Tx, goal: GoalRecord, step: GoalWaveStep) {
  const { projectId, ticket } = goalStepWorkspace(await tx.doc(KuloStateDoc), goal, step);
  const epoch = projectId ? (await tx.doc(KuloProjectsDoc)).projects[projectId]?.workspaceEpoch ?? 0 : undefined;
  const staleTicket = ticket?.projectId && (ticket.workspaceEpoch ?? 0) !== epoch;
  const staleReservation = step.inFlight && ((step.inFlight.workspaceEpoch ?? 0) !== (epoch ?? 0)
    || (step.inFlight.workspaceProjectId && step.inFlight.workspaceProjectId !== projectId));
  const stale = Boolean(staleTicket || staleReservation);
  return { version: compact({ workspaceProjectId: projectId, workspaceEpoch: epoch }), stale };
}

export function evaluateWaveBarrier(plan: GoalWavePlan, wave: GoalWave): { waveCompleted: boolean; goalCompleted: boolean } {
  const ready = (w: GoalWave) => w.dependsOn.every((id) => plan.waves.find((p) => p.id === id)?.status === "completed")
    && w.waveSteps.every((s) => !s.required ? (s.status === "accepted" || s.status === "failed") : (s.status === "accepted" && s.latestReceipt?.verdict === "accepted"));
  if (!ready(wave)) {
    return { waveCompleted: false, goalCompleted: false };
  }
  wave.status = "completed";
  // A restored prerequisite can unblock a downstream wave with still-valid independent receipts.
  for (const dependent of plan.waves) if (dependent.status === "pending" && ready(dependent)) dependent.status = "completed";
  const nextIdx = plan.waves.findIndex((w) => w.status !== "completed");
  plan.currentWaveIndex = nextIdx >= 0 ? nextIdx : plan.waves.length - 1;
  if (nextIdx === -1) plan.status = "completed";
  return { waveCompleted: true, goalCompleted: nextIdx === -1 };
}

export function evaluateStepAcceptance(opts: {
  goal: Readonly<GoalRecord>; plan: Readonly<GoalWavePlan>; waveId: string; step: Readonly<GoalWaveStep>;
  attemptNumber: number; usedSource: string; state: "ready" | "failed" | "blocked"; summary: string; deliverable?: string; assetId?: string;
  explicitCriteria: ReadonlyArray<RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }>;
  pendingEffects: readonly string[]; isEvidenceReadable?: (idOrRef: string) => boolean; readEvidenceText?: (assetId: string) => string | undefined;
  evidenceTextById?: ReadonlyMap<string, string>; evidenceTexts?: readonly string[]; now: number;
}): VerificationReceipt {
  const tid = `${opts.goal.id}:${opts.waveId}:${opts.step.id}`;
  const report: P.WorkerReportRecord = compact({
    state: opts.state, summary: opts.summary, deliverable: opts.deliverable,
    attachments: opts.assetId ? [mkStepAttachment(opts.assetId, opts.step.id, opts.deliverable?.length ?? 1)] : undefined, at: opts.now,
  });
  const dRev = computeDeliverableRevision({ id: tid, runEpoch: opts.attemptNumber, latestReport: report }, report);
  const sanitizedExplicit = opts.explicitCriteria.filter((c) => !isReservedBuiltinCriterionId(c.id));
  const explicitById = new Map(sanitizedExplicit.map((c) => [c.id, c]));
  const goalDescById = new Map((opts.goal.acceptanceCriteria ?? []).map((c) => [c.id, c.description]));
  const stepRefs = [...(opts.step.evidenceIds ?? []), ...(opts.step.assetIds ?? [])];
  const readableStepRefs = opts.isEvidenceReadable ? stepRefs.filter((r) => opts.isEvidenceReadable!(r)) : stepRefs;
  const resolveRefTexts = (ids: readonly string[]): string[] => {
    const out: string[] = [];
    for (const id of ids) {
      const txt = opts.evidenceTextById?.get(id) ?? opts.readEvidenceText?.(id);
      if (txt?.trim()) out.push(txt.trim());
    }
    return out;
  };
  const stepRefTexts = resolveRefTexts(readableStepRefs);
  const checkCritReadable = (c: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }): boolean => {
    if (!opts.isEvidenceReadable) return true;
    const rawIds = c.rawEvidenceIds ?? [], refs = c.evidenceRefs ?? [];
    if (c.result === "passed" && rawIds.length === 0 && refs.length === 0) return false;
    return rawIds.every((id) => opts.isEvidenceReadable!(id)) && refs.every((r) => opts.isEvidenceReadable!(r));
  };
  const checkCritContent = (cid: string, c?: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }) => {
    const backing = opts.evidenceTextById
      ? [...resolveRefTexts(c?.rawEvidenceIds ?? []), ...stepRefTexts, ...(opts.assetId ? resolveRefTexts([opts.assetId]) : []), ...(opts.evidenceTexts ?? [])]
      : [opts.summary, opts.deliverable ?? "", ...(opts.assetId ? [opts.readEvidenceText?.(opts.assetId) ?? ""] : []), ...stepRefTexts];
    return verifyCustomCriterionEvidence(cid, goalDescById.get(cid), backing, {
      stepTitle: opts.step.title, goalSummary: opts.goal.assistantDistillation, usedSource: opts.usedSource,
    });
  };
  let hasUnreadableCrit = false;
  const toCrit = (cid: string, found?: RequiredVerificationCriterionInput & { rawEvidenceIds?: readonly string[] }): RequiredVerificationCriterionInput => {
    if (isReservedBuiltinCriterionId(cid)) return { id: cid, trustLevel: "untrusted" };
    if (!found) {
      if (readableStepRefs.length > 0 && stepRefTexts.length > 0) {
        const rel = verifyCustomCriterionEvidence(cid, goalDescById.get(cid), stepRefTexts, {
          stepTitle: opts.step.title, goalSummary: opts.goal.assistantDistillation, usedSource: opts.usedSource,
        });
        if (rel.status === "passed") {
          const bound = readableStepRefs.map((r) => formatBoundEvidenceRef("criterion", tid, opts.attemptNumber, opts.plan.planRevision, dRev, r));
          return { id: cid, result: "passed", evidenceRefs: bound, trustLevel: "untrusted" };
        }
        return { id: cid, result: rel.status, evidenceRefs: [], trustLevel: "untrusted", gap: rel.gap };
      }
      return { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `缺少必需验收项 ${cid} 的结果与证据。` };
    }
    if (!checkCritReadable(found)) {
      hasUnreadableCrit = true;
      return { id: cid, result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `验收项 ${cid} 引用的证据不存在或不可读。` };
    }
    if (found.result === "passed") {
      const rel = checkCritContent(cid, found);
      if (rel.status !== "passed") return { id: cid, result: rel.status, evidenceRefs: [], trustLevel: "untrusted", gap: rel.gap };
    }
    return { id: found.id, result: found.result, evidenceRefs: found.evidenceRefs, trustLevel: "untrusted", gap: found.gap };
  };
  const fullCriteria: RequiredVerificationCriterionInput[] = [
    ...opts.step.requiredCriteriaIds.map((cid) => toCrit(cid, explicitById.get(cid))),
    ...sanitizedExplicit.filter((c) => !opts.step.requiredCriteriaIds.includes(c.id)).map((c) => toCrit(c.id, c)),
  ];
  const ticket: P.TicketRecord = {
    id: tid, commandId: `wave:${tid}`, title: opts.step.title, goal: opts.goal.assistantDistillation, scope: opts.usedSource,
    acceptance: opts.step.acceptanceText, role: opts.goal.owner, status: opts.state === "ready" ? "ready" : "waiting",
    envId: "local", workspaceDir: "", workerConversationId: 0, projectRevision: opts.plan.planRevision, runEpoch: opts.attemptNumber,
    createdAt: opts.plan.createdAt, updatedAt: opts.now, latestReport: report,
    delegation: { id: `del:${tid}`, fingerprint: "wave", rootTicketId: tid, mode: "standard", reworkCount: opts.step.reworkCount, owner: { provider: "kulo" }, executor: { envId: "local", role: opts.goal.owner, bindingKey: opts.usedSource } },
  };
  const receipt = evaluateWorkVerification({
    ticket, report, authorizationCurrent: true, isEvidenceReadable: opts.isEvidenceReadable,
    readEvidenceText: opts.readEvidenceText, extraVerifiedTexts: stepRefTexts, requiredCriteria: fullCriteria, pendingEffects: opts.pendingEffects, now: opts.now,
  });
  if (opts.isEvidenceReadable) {
    const unreadableStepRef = stepRefs.find((r) => !opts.isEvidenceReadable!(r));
    const normTk = parseContinuityTicketRef(opts.step.ticketId)?.ticketId;
    const hasVerifiedRef = Boolean(
      (opts.assetId && opts.isEvidenceReadable(opts.assetId))
      || (normTk && (opts.isEvidenceReadable(`ticket:${normTk}`) || opts.isEvidenceReadable(normTk)))
      || stepRefs.some((r) => opts.isEvidenceReadable!(r))
      || sanitizedExplicit.some((c) => ((c.rawEvidenceIds?.length ?? 0) > 0 || (c.evidenceRefs?.length ?? 0) > 0) && checkCritReadable(c)),
    );
    if (unreadableStepRef || hasUnreadableCrit || !hasVerifiedRef) {
      const idx = receipt.criteria.findIndex((c) => c.id === "deliverable_evidence");
      const gap = unreadableStepRef ? `步骤引用的持久化证据 '${unreadableStepRef}' 不存在或不可读。` : "缺少经真实账本、已验收工单或托管资产核实的可读证据。";
      const patched: P.VerificationCriterionResult = { id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap };
      if (idx >= 0) receipt.criteria[idx] = patched; else receipt.criteria.push(patched);
      if (receipt.verdict === "accepted") { receipt.verdict = "blocked"; receipt.summary = gap; }
    }
  }
  return receipt;
}

export function measureRealGoalProgress(
  plan: GoalWavePlan, wave: GoalWave, step: GoalWaveStep, receipt: VerificationReceipt,
  executed: Omit<ExecutedGoalWaveStep, "reserved">, isEvidenceReadable?: (idOrRef: string) => boolean,
): boolean {
  const snap = plan.progressSnapshot, deliverablePassed = receipt.criteria.find((c) => c.id === "deliverable_evidence")?.result === "passed";
  const nonReservedReq = step.requiredCriteriaIds.filter((id) => !isReservedBuiltinCriterionId(id));
  const substantiveIds = nonReservedReq.length ? new Set(nonReservedReq) : new Set(["deliverable_evidence", "acceptance_criteria"]);
  let hasProgress = false;
  for (const c of receipt.criteria) {
    const key = `${wave.id}:${step.id}:${c.id}`;
    if (substantiveIds.has(c.id) && c.result === "passed" && !snap.passedRequiredCriteria.includes(key)) { snap.passedRequiredCriteria.push(key); hasProgress = true; }
  }
  for (const evKey of executed.logicalEvidenceKeys) {
    if ((!isEvidenceReadable || isEvidenceReadable(evKey)) && !snap.verifiedEvidenceKeys.includes(evKey)) { snap.verifiedEvidenceKeys.push(evKey); hasProgress = true; }
  }
  if (receipt.verdict === "accepted") {
    const fp = canonicalFingerprint({ waveId: wave.id, stepId: step.id, assetId: executed.assetId ?? null, summary: executed.checkpointSummary, body: executed.deliverableText ?? "" });
    if (!snap.verifiedDeliverableFingerprints.includes(fp)) { snap.verifiedDeliverableFingerprints.push(fp); hasProgress = true; }
  }
  if (executed.assetId && deliverablePassed && (!isEvidenceReadable || isEvidenceReadable(executed.assetId)) && !snap.verifiedDeliverableFingerprints.includes(`asset:${executed.assetId}`)) {
    snap.verifiedDeliverableFingerprints.push(`asset:${executed.assetId}`); hasProgress = true;
  }
  const curBlockers = receipt.criteria.filter((c) => c.result !== "passed").map((c) => `${wave.id}:${step.id}:${c.id}`), prefix = `${wave.id}:${step.id}:`;
  if (receipt.criteria.find((c) => c.id === "execution_integrity")?.result === "passed" && snap.activeBlockers.some((b) => b.startsWith(prefix) && !curBlockers.includes(b))) hasProgress = true;
  snap.activeBlockers = [...snap.activeBlockers.filter((b) => !b.startsWith(prefix)), ...curBlockers];
  return hasProgress;
}

export const computeGoalConvergenceDigest = (doc: Readonly<GoalConvergenceDurableState>): string => canonicalFingerprint({
  committedEpoch: doc.committedEpoch, revision: doc.revision, backupFrozen: Boolean(doc.backupFrozen),
  plans: Object.keys(doc.plans).sort().map((gid) => ({
    gid, rev: doc.plans[gid]!.planRevision, brk: doc.plans[gid]!.breakerEpoch ?? 0, st: doc.plans[gid]!.status,
    w: doc.plans[gid]!.currentWaveIndex, frz: Boolean(doc.plans[gid]!.backupFrozen),
    steps: doc.plans[gid]!.waves.flatMap((w) => w.waveSteps.map((s) => `${w.id}:${s.id}:${s.status}:${s.attemptCount}:${s.reworkCount}:${s.recoveryCount}`)),
  })),
  effects: Object.keys(doc.externalEffects ?? {}).sort().map((k) => `${k}:${doc.externalEffects[k]!.goalId}:${doc.externalEffects[k]!.status}`),
});

export function computeCombinedContinuityEpoch(
  convDoc?: Readonly<GoalConvergenceDurableState>, contDoc?: Readonly<WorkContinuityDurableState>, handoffDoc?: Readonly<WorkHandoffDurableState>,
): number {
  const fCont = contDoc as Readonly<FreezableWorkContinuityState> | undefined;
  return (convDoc?.committedEpoch ?? 0) + (contDoc?.revision ?? 0) + (fCont?.mutationEpoch ?? 0) + (handoffDoc?.grantRevisionSeq ?? 0);
}

export function computeCombinedContinuityDigestV1(
  convDoc?: Readonly<GoalConvergenceDurableState>, contDoc?: Readonly<WorkContinuityDurableState>, handoffDoc?: Readonly<WorkHandoffDurableState>,
): string {
  const fCont = contDoc as Readonly<FreezableWorkContinuityState> | undefined;
  const normConv: GoalConvergenceDurableState = convDoc
    ? { ...convDoc, plans: convDoc.plans ?? {}, externalEffects: convDoc.externalEffects ?? {}, relationshipProposals: convDoc.relationshipProposals ?? {} }
    : { revision: 0, committedEpoch: 0, plans: {}, externalEffects: {}, relationshipProposals: {} };
  return canonicalFingerprint({
    conv: computeGoalConvergenceDigest(normConv),
    contRev: contDoc?.revision ?? 0, contMut: fCont?.mutationEpoch ?? 0, contFrz: Boolean(fCont?.backupRestoreFrozen), cbSeq: contDoc?.checkBackSeq ?? 0,
    goals: Object.keys(contDoc?.goals ?? {}).sort().map((id) => {
      const g = contDoc!.goals[id]! as Readonly<FreezableGoalRecord>;
      return [g.id, g.status, g.generation, g.revision, g.owner, g.supervisors, g.authEpoch, Boolean(g.backupFrozen)];
    }),
    cbs: Object.keys(contDoc?.checkBacks ?? {}).sort().map((id) => {
      const cb = contDoc!.checkBacks[id]! as Readonly<FreezableCheckBackRecord>;
      return [cb.id, cb.goalId, cb.status, cb.generation, cb.revision, cb.dueAt, cb.pauseReason ?? null, Boolean(cb.backupFrozen)];
    }),
    grantSeq: handoffDoc?.grantRevisionSeq ?? 0,
  });
}

export function computeCombinedContinuityDigest(
  convDoc?: Readonly<GoalConvergenceDurableState>, contDoc?: Readonly<WorkContinuityDurableState>, handoffDoc?: Readonly<WorkHandoffDurableState>,
): string {
  const fCont = contDoc as Readonly<FreezableWorkContinuityState> | undefined;
  const normConv: GoalConvergenceDurableState = convDoc
    ? { ...convDoc, plans: convDoc.plans ?? {}, externalEffects: convDoc.externalEffects ?? {}, relationshipProposals: convDoc.relationshipProposals ?? {} }
    : { revision: 0, committedEpoch: 0, plans: {}, externalEffects: {}, relationshipProposals: {} };
  return canonicalFingerprint({
    conv: computeGoalConvergenceDigest(normConv),
    contRev: contDoc?.revision ?? 0, contMut: fCont?.mutationEpoch ?? 0, contFrz: Boolean(fCont?.backupRestoreFrozen), cbSeq: contDoc?.checkBackSeq ?? 0,
    goals: Object.keys(contDoc?.goals ?? {}).sort().map((id) => {
      const g = contDoc!.goals[id]! as Readonly<FreezableGoalRecord>;
      return [g.id, g.status, g.generation, g.revision, g.owner, g.supervisors, g.authEpoch, Boolean(g.backupFrozen)];
    }),
    cbs: Object.keys(contDoc?.checkBacks ?? {}).sort().map((id) => {
      const cb = contDoc!.checkBacks[id]! as Readonly<FreezableCheckBackRecord>;
      return [cb.id, cb.goalId, cb.status, cb.generation, cb.revision, cb.dueAt, cb.pauseReason ?? null, Boolean(cb.backupFrozen)];
    }),
    grantSeq: handoffDoc?.grantRevisionSeq ?? 0,
    frozenWakes: Object.keys(normConv.frozenPendingWakes ?? {}).sort(),
    pendingWakes: Object.keys(handoffDoc?.pendingWakes ?? {}).sort()
      .filter((k) => Boolean(handoffDoc!.pendingWakes![k] && handoffDoc!.pendingWakes![k]!.status !== "dispatched"))
      .map((k) => {
        const w = handoffDoc!.pendingWakes![k]!;
        return [w.idempotencyKey, w.key, w.ownerId, w.mode, w.status, w.generation, w.targetKey ?? null, w.topicId ?? null, w.authEpoch ?? null];
      }),
  });
}

export function readContinuityHighwater(stateDir: string): ContinuityHighwaterBeacon & { corrupted?: boolean } {
  const raw = readJsonFile<unknown>(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), {
    fallback: { maxEpoch: 0, lastStateDigest: "" }, noFollow: true,
    onCorrupt: () => ({ maxEpoch: Number.MAX_SAFE_INTEGER, lastStateDigest: "corrupted", corrupted: true }),
  });
  if (!isRecord(raw) || typeof raw.maxEpoch !== "number" || !Number.isFinite(raw.maxEpoch) || raw.maxEpoch < 0) {
    return { maxEpoch: Number.MAX_SAFE_INTEGER, lastStateDigest: "corrupted", corrupted: true };
  }
  let pendingDispatchReservations: Record<string, PendingDispatchHighwaterEntry> | undefined;
  if (isRecord(raw.pendingDispatchReservations)) {
    const cleaned: Record<string, PendingDispatchHighwaterEntry> = {};
    for (const [rid, val] of Object.entries(raw.pendingDispatchReservations)) {
      if (!rid.trim() || !isRecord(val) || typeof val.goalId !== "string" || typeof val.waveId !== "string" || typeof val.stepId !== "string") continue;
      cleaned[rid] = compact({
        goalId: val.goalId, waveId: val.waveId, stepId: val.stepId,
        externalEffectKey: typeof val.externalEffectKey === "string" && val.externalEffectKey.trim() ? val.externalEffectKey.trim() : undefined,
        at: typeof val.at === "number" && Number.isFinite(val.at) ? val.at : 0,
      });
    }
    if (Object.keys(cleaned).length > 0) pendingDispatchReservations = cleaned;
  }
  return compact({
    maxEpoch: raw.maxEpoch, lastStateDigest: typeof raw.lastStateDigest === "string" ? raw.lastStateDigest : "",
    digestVersion: typeof raw.digestVersion === "number" && Number.isSafeInteger(raw.digestVersion) && raw.digestVersion >= 1 ? raw.digestVersion : undefined,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : undefined,
    pendingDispatchReservations,
    corrupted: raw.corrupted === true ? true : undefined,
  });
}

export function recordPendingDispatchInHighwater(
  stateDir: string | undefined, entry: { reservationId: string } & PendingDispatchHighwaterEntry,
): ContinuityHighwaterBeacon | undefined {
  if (!stateDir) return undefined;
  const prev = readContinuityHighwater(stateDir);
  if (prev.corrupted) return prev;
  const pending = { ...(prev.pendingDispatchReservations ?? {}), [entry.reservationId]: compact({ goalId: entry.goalId, waveId: entry.waveId, stepId: entry.stepId, externalEffectKey: entry.externalEffectKey, at: entry.at }) };
  const next: ContinuityHighwaterBeacon = compact({
    maxEpoch: prev.maxEpoch, lastStateDigest: prev.lastStateDigest, digestVersion: prev.digestVersion,
    updatedAt: Math.max(prev.updatedAt ?? 0, entry.at), pendingDispatchReservations: pending,
  });
  writeJsonFileAtomic(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), next);
  return next;
}

export function clearPendingDispatchInHighwater(stateDir: string | undefined, reservationId: string, now = Date.now()): void {
  if (!stateDir) return;
  const prev = readContinuityHighwater(stateDir);
  if (prev.corrupted || !prev.pendingDispatchReservations?.[reservationId]) return;
  const pending = { ...prev.pendingDispatchReservations };
  delete pending[reservationId];
  const next: ContinuityHighwaterBeacon = compact({
    maxEpoch: prev.maxEpoch, lastStateDigest: prev.lastStateDigest, digestVersion: prev.digestVersion,
    updatedAt: Math.max(prev.updatedAt ?? 0, now),
    pendingDispatchReservations: Object.keys(pending).length > 0 ? pending : undefined,
  });
  writeJsonFileAtomic(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), next);
}

export function advanceContinuityHighwater(
  stateDir: string, committedEpoch: number, lastStateDigest: string, now = Date.now(),
  digestVersion: number = CONTINUITY_DIGEST_VERSION, activeInFlightReservationIds?: ReadonlySet<string>,
): ContinuityHighwaterBeacon {
  const prev = readContinuityHighwater(stateDir);
  if (prev.corrupted) return prev;
  const advancing = committedEpoch >= prev.maxEpoch;
  let pending = prev.pendingDispatchReservations;
  if (pending && activeInFlightReservationIds) {
    const filtered: Record<string, PendingDispatchHighwaterEntry> = {};
    for (const [rid, entry] of Object.entries(pending)) {
      if (activeInFlightReservationIds.has(rid)) filtered[rid] = entry;
    }
    pending = Object.keys(filtered).length > 0 ? filtered : undefined;
  }
  const next: ContinuityHighwaterBeacon = compact({
    maxEpoch: Math.max(prev.maxEpoch, committedEpoch),
    lastStateDigest: advancing ? lastStateDigest : prev.lastStateDigest,
    digestVersion: advancing ? digestVersion : prev.digestVersion,
    updatedAt: now,
    pendingDispatchReservations: pending,
  });
  writeJsonFileAtomic(path.join(stateDir, CONTINUITY_HIGHWATER_FILENAME), next);
  return next;
}

/** Call ONLY after `harness.commit(...)` resolves — never inside an uncommitted `tx`! */
export async function syncContinuityHighwaterAfterCommit(
  harness: Harness, stateDir: string | undefined, now = Date.now(), ctx: Context = BG,
): Promise<ContinuityHighwaterBeacon | undefined> {
  if (!stateDir) return undefined;
  const [convSnap, contSnap, handoffSnap] = await Promise.all([
    harness.snapshot(GoalConvergenceDoc, ctx), harness.snapshot(WorkContinuityDoc, ctx), harness.snapshot(WorkHandoffDoc, ctx),
  ]);
  const liveInFlightIds = new Set<string>();
  for (const pl of Object.values(convSnap?.plans ?? {})) {
    for (const r of Object.values(pl.activeReservations ?? {})) if (r?.reservationId) liveInFlightIds.add(r.reservationId);
    for (const w of pl.waves) for (const s of w.waveSteps) {
      if ((s.status === "in_flight" || s.status === "reconcile_required") && s.inFlight?.reservationId) liveInFlightIds.add(s.inFlight.reservationId);
    }
  }
  for (const eff of Object.values(convSnap?.externalEffects ?? {})) {
    if ((eff.status === "in_flight" || eff.status === "reconcile_required") && eff.reservationId) liveInFlightIds.add(eff.reservationId);
  }
  return advanceContinuityHighwater(stateDir, computeCombinedContinuityEpoch(convSnap, contSnap, handoffSnap), computeCombinedContinuityDigest(convSnap, contSnap, handoffSnap), now, CONTINUITY_DIGEST_VERSION, liveInFlightIds);
}

export function bumpEpochInMemory(doc: GoalConvergenceDurableState): void { doc.revision += 1; doc.committedEpoch += 1; }
export function assertAuthorizedSource(source: string, authorizedSources: readonly string[], label = "信息源"): string {
  const clean = reqContinuityText(source, label, 160);
  if (!authorizedSources.includes(clean)) throw new KuloHttpError(403, "unauthorized_source_expansion", `${label} '${clean}' 超出原始授权域，严禁静默扩权。`);
  return clean;
}

export function isPlanBackupFrozen(
  doc: Readonly<GoalConvergenceDurableState>, plan: Readonly<GoalWavePlan>, memReplica?: string, goal?: Readonly<GoalRecord>,
): boolean {
  const fGoal = goal as Readonly<FreezableGoalRecord> | undefined;
  const reconfirmed = Boolean(plan.reconfirmedByEntryId || fGoal?.reconfirmedByEntryId || doc.reconfirmedGoalIds?.[plan.goalId]);
  return Boolean(
    plan.backupFrozen || fGoal?.backupFrozen || plan.pauseReason === BACKUP_RESTORE_PAUSE_REASON
    || ((doc.unverifiedReplica || memReplica) && !reconfirmed) || (doc.backupFrozen && !reconfirmed && plan.status === "paused"),
  );
}

export function hasReconcileRequiredGoalExternalEffectInDoc(doc: Readonly<GoalConvergenceDurableState>, goalId: string): boolean {
  if (Object.values(doc.externalEffects ?? {}).some((e) => e.goalId === goalId && e.status === "reconcile_required")) return true;
  return Boolean(doc.plans[goalId]?.waves.some((w) => w.waveSteps.some((s) => s.status === "reconcile_required")));
}

export function hasPendingGoalExternalEffectInDoc(doc: Readonly<GoalConvergenceDurableState>, goalId: string): boolean {
  if (Object.values(doc.externalEffects ?? {}).some((e) => e.goalId === goalId && (e.status === "reconcile_required" || e.status === "in_flight"))) return true;
  return Boolean(doc.plans[goalId]?.waves.some((w) => w.waveSteps.some((s) =>
    s.status === "reconcile_required" || Boolean(s.inFlight?.externalEffectKey && !s.inFlight.effectVerified))));
}

export async function inspectLiveGoalAndSourceAuthInTx(
  tx: Tx, goal: Readonly<GoalRecord>,
  opts?: { plan?: Readonly<GoalWavePlan>; waveId?: string; step?: Readonly<Pick<GoalWaveStep, "id" | "ticketId" | "ticketRunEpoch">>; activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean> },
): Promise<{ goalValid: boolean; sourceValid: boolean }> {
  const [stateDoc, asstDoc, handoffDoc, continuityDoc] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkHandoffDoc), tx.doc(WorkContinuityDoc),
  ]);
  ensureWorkHandoffState(handoffDoc); ensureWorkContinuityState(continuityDoc);
  if (goal.status === "cancelled") return { goalValid: false, sourceValid: false };
  const liveGoalInCont = continuityDoc.goals?.[goal.id];
  const genHw = continuityDoc.goalGenerationHighWater?.[goal.id];
  if (genHw !== undefined && goal.generation < genHw) return { goalValid: false, sourceValid: false };
  const goalLastRev = (goal as { lastGrantRevision?: number }).lastGrantRevision;
  const liveGoalLastRev = (liveGoalInCont as { lastGrantRevision?: number } | undefined)?.lastGrantRevision;
  const revHw = Math.max(goalLastRev ?? 0, liveGoalLastRev ?? 0, continuityDoc.goalGrantRevisionHighWater?.[goal.id] ?? 0);
  if ((goalLastRev !== undefined && revHw > goalLastRev) || (liveGoalLastRev !== undefined && goalLastRev === undefined)) {
    return { goalValid: false, sourceValid: false };
  }
  const grant = lookupGrantAlias(handoffDoc, `goal:${goal.id}`, "goal")?.grant;
  if (grant && revHw > 0 && (grant.revision === undefined || grant.revision !== revHw || (goalLastRev !== undefined && grant.revision !== goalLastRev))) {
    return { goalValid: false, sourceValid: false };
  }
  if (goal.authEpoch.startsWith("wa1:")) {
    if (!isGoalWorkAuthorityLiveInDocs(handoffDoc, stateDoc, asstDoc, goal, continuityDoc)) {
      return { goalValid: false, sourceValid: false };
    }
  } else {
    const tp = goal.topicId === "root" ? stateDoc.topics?.root : stateDoc.topics?.[goal.topicId];
    if (tp && (tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== goal.conversationId)) return { goalValid: false, sourceValid: false };
    if (goal.owner !== "kulo" && stateDoc.workspaceAgents && Object.keys(stateDoc.workspaceAgents).length > 0) {
      const ag = stateDoc.workspaceAgents[goal.owner], agTp = ag?.topicId ? stateDoc.topics?.[ag.topicId] : undefined;
      if (!ag || ag.enabled === false || (agTp && (agTp.deletedAt !== undefined || agTp.archived || agTp.archivedFromRoot))) return { goalValid: false, sourceValid: false };
    }
    if (grant && (!isWorkGrantLiveInDocs(handoffDoc, stateDoc, asstDoc, grant) || grant.generation !== goal.generation || grant.ownerId !== goal.owner)) {
      return { goalValid: false, sourceValid: false };
    }
    const topicTid = goal.topicId || "root", topicGrant = lookupGrantAlias(handoffDoc, topicTid, "topic")?.grant;
    const topicDirect = topicTid === "root" ? "kulo" : directMemberOfTopic(stateDoc, topicTid);
    const topicOwnerTransferred = Boolean(
      topicGrant && (topicGrant.ownerTransferred === true || (topicGrant.ownerTransferred === undefined
        && (topicGrant.generation > 1 || (topicDirect !== undefined && topicGrant.ownerId !== topicDirect) || (topicTid === "root" && topicGrant.ownerId !== "kulo")))),
    );
    if (topicOwnerTransferred && (!grant || !isSelfOwnerTransferredGrant(grant, handoffDoc))) {
      if (!isWorkGrantLiveInDocs(handoffDoc, stateDoc, asstDoc, topicGrant) || goal.owner !== topicGrant!.ownerId) return { goalValid: false, sourceValid: false };
    }
    if (goal.authEpoch) {
      const supervisors = grant?.supervisors ?? goal.supervisors, gens = grant ? [goal.generation] : [...new Set([goal.generation, 1])];
      const epochMatches = gens.some((gen) => goal.authEpoch === computeWorkTargetAuthEpoch(stateDoc, asstDoc, {
        targetKey: grant?.targetKey ?? `goal:${goal.id}`, topicId: grant?.topicId ?? goal.topicId,
        projectId: grant?.projectId !== undefined ? grant.projectId : goal.projectId, ownerId: goal.owner, supervisors, generation: gen,
      }));
      if (!epochMatches || (grant && grant.authEpoch !== goal.authEpoch)) return { goalValid: false, sourceValid: false };
    }
  }
  if (opts?.step?.ticketId && !parseContinuityTicketRef(opts.step.ticketId)) return { goalValid: false, sourceValid: false };
  const parsedGoalTk = parseContinuityTicketRef(goal.ticketId), parsedStepTk = parseContinuityTicketRef(opts?.step?.ticketId);
  const normGoalTid = parsedGoalTk?.ticketId, normStepTid = parsedStepTk?.ticketId;
  const allTids = new Set<string>(extractReferencedTicketIds(stateDoc, {
    ticketId: normStepTid ?? normGoalTid, monitoringSignal: goal.monitoringSignal, deliveryTarget: goal.deliveryTarget, stopCondition: goal.stopCondition,
  }));
  if (normGoalTid) allTids.add(normGoalTid);
  if (normStepTid) allTids.add(normStepTid);
  const src = opts?.activeSource?.trim();
  const sourcesToVerify = new Set<string>(src ? [src] : []);
  const hasTicketsMap = Object.keys(stateDoc.tickets ?? {}).length > 0;
  for (const tid of allTids) {
    const liveTk = stateDoc.tickets?.[tid];
    if (!liveTk) {
      if (hasTicketsMap || tid === normStepTid || (tid === normGoalTid && goal.ticketRunEpoch !== undefined)) return { goalValid: false, sourceValid: false };
      continue;
    }
    if (liveTk.status === "closed" || liveTk.schedule?.deletedAt !== undefined || Boolean(liveTk.schedule?.plan?.cancelledAt)) return { goalValid: false, sourceValid: false };
    const pinned = opts?.plan?.pinnedTicketRunEpochs?.[tid];
    if (pinned !== undefined && liveTk.runEpoch !== pinned) return { goalValid: false, sourceValid: false };
    if (tid === normGoalTid) {
      if (goal.ticketRunEpoch !== undefined && liveTk.runEpoch !== goal.ticketRunEpoch) return { goalValid: false, sourceValid: false };
      if (parsedGoalTk?.declaredRunEpoch !== undefined && liveTk.runEpoch !== parsedGoalTk.declaredRunEpoch) return { goalValid: false, sourceValid: false };
      if (!normStepTid && src) {
        const effGoalSrcs = resolveEffectiveTicketConnectorSources(liveTk, src, goal, opts?.plan, opts?.step?.id, opts?.waveId, asstDoc);
        if (effGoalSrcs) for (const es of effGoalSrcs) if (es) sourcesToVerify.add(es);
      }
    }
    if (tid === normStepTid) {
      if (opts?.step?.ticketRunEpoch !== undefined && liveTk.runEpoch !== opts.step.ticketRunEpoch) return { goalValid: false, sourceValid: false };
      if (parsedStepTk?.declaredRunEpoch !== undefined && liveTk.runEpoch !== parsedStepTk.declaredRunEpoch) return { goalValid: false, sourceValid: false };
      const effStepSrcs = resolveEffectiveTicketConnectorSources(liveTk, src, goal, opts?.plan, opts?.step?.id, opts?.waveId, asstDoc);
      if (!effStepSrcs) return { goalValid: false, sourceValid: false };
      if (src) for (const es of effStepSrcs) if (es) sourcesToVerify.add(es);
    }
    if (!canAgentFollowOrControlTicketInDocs(stateDoc, asstDoc, handoffDoc.grants, goal.owner, liveTk, goal.topicId, goal.conversationId)) return { goalValid: false, sourceValid: false };
  }
  if (!src) return { goalValid: true, sourceValid: true };
  for (const effSrc of sourcesToVerify) {
    const app = effSrc.split(":")[0]?.trim().toLowerCase() ?? "", effLow = effSrc.toLowerCase();
    if (asstDoc.mutedApps?.some((m) => m.toLowerCase() === effLow || (app && m.toLowerCase() === app))) return { goalValid: true, sourceValid: false };
    if (app === "lark" && !isAssistantAppActive(asstDoc, effSrc)) return { goalValid: true, sourceValid: false };
    if ((app === "spark" || app === "spark-mail") && !isAssistantAppActive(asstDoc, "spark")) return { goalValid: true, sourceValid: false };
    if ((app === "apple-health" || isHealthAppId(effSrc)) && !isAssistantAppActive(asstDoc, "apple-health")) return { goalValid: true, sourceValid: false };
    if ((app === "home-assistant" || app === "ha") && !isAssistantAppActive(asstDoc, "home-assistant")) return { goalValid: true, sourceValid: false };
    if (opts?.isSourceLive && !(await opts.isSourceLive(effSrc))) return { goalValid: true, sourceValid: false };
  }
  return { goalValid: true, sourceValid: true };
}

export async function isLiveGoalAuthValidInTx(
  tx: Tx, goal: Readonly<GoalRecord>,
  activeSourceOrOpts?: string | { plan?: Readonly<GoalWavePlan>; waveId?: string; step?: Readonly<Pick<GoalWaveStep, "id" | "ticketId" | "ticketRunEpoch">>; activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean> },
): Promise<boolean> {
  const res = await inspectLiveGoalAndSourceAuthInTx(tx, goal, typeof activeSourceOrOpts === "string" ? { activeSource: activeSourceOrOpts } : activeSourceOrOpts);
  return res.goalValid && res.sourceValid;
}

export async function verifyForegroundUserEntryInTx(
  tx: Tx, conversationId: number | undefined, entryId: number | undefined, actionLabel: string, opts?: { allowCancelVerb?: boolean },
): Promise<{ conversationId: number; text: string }> {
  if (!Number.isSafeInteger(entryId) || (entryId ?? 0) <= 0) throw scheduleAuthorityDenied(`${actionLabel}必须绑定真实前台用户消息条目凭据。`);
  const entry = await tx.entry(entryId as EntryId);
  if (!entry || (conversationId !== undefined && Number(entry.conversationId) !== conversationId) || !(KuloUserEntry.is(entry) || UserEntry.is(entry)) || isAutomaticScheduleTurnEntry(entry)) {
    throw scheduleAuthorityDenied(`${actionLabel}关联的消息条目不存在、跨会话或并非真实前台用户消息。`);
  }
  const text = extractUserEntryPlainText(entry).trim();
  if (!text || (!opts?.allowCancelVerb && REJECT_CONFIRM_RE.test(text))) throw scheduleAuthorityDenied(`${actionLabel}缺少明确的用户前台确认指令。`);
  return { conversationId: Number(entry.conversationId), text };
}

export interface LiveEvidenceVerifierDocs {
  st?: Readonly<KuloDurableState>; asst?: Readonly<AssistantDurableState>; cont?: Readonly<WorkContinuityDurableState>;
  conv?: Readonly<GoalConvergenceDurableState>; handoff?: Readonly<WorkHandoffDurableState>; personal?: Readonly<PersonalityState>;
}

export async function buildHubWaveEvidenceVerifier(opts: {
  harness: Harness; assistantLedger?: AssistantLedger; uploads?: KuloUploadStore;
  goalId: string; waveId: string; stepId: string; conversationId: number;
  activeSource?: string; isSourceLive?: (source: string) => boolean | Promise<boolean>;
  candidateIds: readonly string[]; redact: (s: string) => string;
  livePersonalDoc?: Readonly<PersonalityState>; liveDocs?: LiveEvidenceVerifierDocs; ctx?: Context;
}): Promise<{
  isEvidenceReadable: (idOrRef: string) => boolean; readEvidenceText: (assetId: string) => string | undefined;
  digestTexts: ReadonlyMap<string, string>; evidenceTextById: ReadonlyMap<string, string>; evidenceTexts: readonly string[];
  verifyBatchAlive: (checkTainted?: boolean) => Promise<boolean>;
}> {
  const ctx = opts.ctx ?? BG, ld = opts.liveDocs;
  const [st, asst, cont, conv, handoff, personalSnap] = await Promise.all([
    ld?.st ? Promise.resolve(ld.st) : opts.harness.snapshot(KuloStateDoc, ctx),
    ld?.asst ? Promise.resolve(ld.asst) : opts.harness.snapshot(AssistantDoc, ctx),
    ld?.cont ? Promise.resolve(ld.cont) : opts.harness.snapshot(WorkContinuityDoc, ctx),
    ld?.conv ? Promise.resolve(ld.conv) : opts.harness.snapshot(GoalConvergenceDoc, ctx),
    ld?.handoff ? Promise.resolve(ld.handoff) : opts.harness.snapshot(WorkHandoffDoc, ctx),
    ld?.personal ? Promise.resolve(ld.personal) : opts.livePersonalDoc ? Promise.resolve(opts.livePersonalDoc) : opts.harness.snapshot(PersonalityDoc, ctx),
  ]);
  const goal = cont?.goals[opts.goalId], plan = conv?.plans[opts.goalId];
  const step = plan?.waves.find((w) => w.id === opts.waveId)?.waveSteps.find((s) => s.id === opts.stepId);
  const terms = forgottenForScope(personalSnap, goal?.projectId ?? null);
  const goalCid = goal?.conversationId ?? opts.conversationId, stepSource = (opts.activeSource ?? step?.activeSource)?.trim() ?? "";
  const stepSourceAuthorized = Boolean(stepSource && plan?.authorizedSources.includes(stepSource) && (!step || stepSource === step.primarySource || step.authorizedFallbackSources.includes(stepSource)));
  const liveCache = new Map<string, boolean>();
  const checkLive = async (src: string): Promise<boolean> => {
    if (!src) return false;
    if (liveCache.has(src)) return liveCache.get(src)!;
    const ok = opts.isSourceLive ? Boolean(await opts.isSourceLive(src)) : true;
    liveCache.set(src, ok); return ok;
  };
  const normStepTid = parseContinuityTicketRef(step?.ticketId)?.ticketId, normGoalTid = parseContinuityTicketRef(goal?.ticketId)?.ticketId;
  const boundStepTk = normStepTid ? st?.tickets?.[normStepTid] : undefined;
  const boundStepTkSources = goal && boundStepTk ? resolveEffectiveTicketConnectorSources(boundStepTk, stepSource, goal, plan, step?.id, opts.waveId, asst) : undefined;
  let stepSourceLive = stepSource ? await checkLive(stepSource) : false;
  if (stepSourceLive && boundStepTk && (!boundStepTkSources || !boundStepTkSources.length)) stepSourceLive = false;
  if (stepSourceLive && boundStepTkSources) {
    for (const bs of boundStepTkSources) if (!isAssistantAppActive(asst, bs) || !(await checkLive(bs))) { stepSourceLive = false; break; }
  }
  const srcMatchesStep = async (appId: string): Promise<boolean> => {
    const actualLive = appId ? await checkLive(appId) : false;
    const fitsNarrowed = !boundStepTkSources?.length || boundStepTkSources.some((bs) => appId === bs || appId.startsWith(`${bs}:`));
    return !isHealthAppId(appId) && isAssistantAppActive(asst, appId) && stepSourceAuthorized && stepSourceLive && actualLive && fitsNarrowed && (appId === stepSource || appId.startsWith(`${stepSource}:`));
  };
  const verifiedIds = new Set<string>(), verifiedCleanTargets = new Set<string>(), evidenceTexts: string[] = [];
  const readableAssets = new Map<string, string>(), digestTexts = new Map<string, string>(), evidenceTextById = new Map<string, string>();
  const markVerified = (rawId: string, txt?: string) => {
    verifiedIds.add(rawId);
    const cleanTarget = rawId.replace(/[^A-Za-z0-9._/-]+/g, "_").slice(0, 80);
    verifiedCleanTargets.add(cleanTarget);
    if (txt?.trim()) { evidenceTextById.set(rawId, txt.trim()); evidenceTextById.set(cleanTarget, txt.trim()); }
  };
  const checkAsset = (aid: string): boolean => {
    if (!opts.uploads) return false;
    const loaded = opts.uploads.getUpload(aid);
    if (!loaded || loaded.record.internalOnly) return false;
    const convScopes = [`conversation:${goalCid}`, `conversation:${opts.conversationId}`], tkIds = [normStepTid, normGoalTid].filter((x): x is string => Boolean(x));
    const inBoundTicket = tkIds.some((tid) => Boolean(st?.tickets?.[tid]?.latestReport?.attachments?.some((a) => a.id === aid) || st?.tickets?.[tid]?.latestReport?.overflowAsset?.id === aid));
    const owned = convScopes.some((sc) => loaded.record.ownerId === sc || loaded.record.referenceScopes?.includes(sc))
      || tkIds.some((tid) => loaded.record.ownerId === `ticket:${tid}` || loaded.record.referenceScopes?.includes(`ticket:${tid}`)) || inBoundTicket;
    if (!owned) return false;
    let bytes: Buffer;
    try { bytes = opts.uploads.readUploadBytes(loaded); } catch { return false; }
    let assetTxt: string | undefined;
    if (loaded.record.kind === "file" && (loaded.record.mimeType.startsWith("text/") || loaded.record.mimeType === "application/json") && bytes.byteLength <= 256 * 1024) {
      const text = bytes.toString("utf8");
      if (findMatchingForgottenTerm(text, terms)) return false;
      readableAssets.set(aid, text); evidenceTexts.push(text); assetTxt = text;
    }
    markVerified(aid, assetTxt);
    return true;
  };
  const eventCandidates: string[] = [], digestCandidates: Array<{ raw: string; id: string }> = [];
  for (const raw of [...new Set(opts.candidateIds.map((x) => x.trim()).filter(Boolean))]) {
    if (raw.startsWith("att_")) { checkAsset(raw); continue; }
    if (raw.startsWith("digest:") || raw.startsWith("dig-")) { digestCandidates.push({ raw, id: raw.startsWith("digest:") ? raw.slice(7) : raw }); continue; }
    const isExplicitTkRef = /^ticket:/i.test(raw);
    const parsedTk = isExplicitTkRef ? parseContinuityTicketRef(raw) : (st?.tickets?.[raw] ? { ticketId: raw } : (raw.includes(":e") ? parseContinuityTicketRef(raw) : null));
    if (isExplicitTkRef && !parsedTk) continue;
    if (parsedTk && st?.tickets?.[parsedTk.ticketId]) {
      const tkId = parsedTk.ticketId, tk = st.tickets[tkId]!;
      if ((tkId !== normStepTid && tkId !== normGoalTid) || (normStepTid && tkId !== normStepTid)) continue;
      const tkEffSources = goal ? resolveEffectiveTicketConnectorSources(tk, stepSource, goal, plan, step?.id, opts.waveId, asst) : null;
      if (!goal || !tkEffSources) continue;
      let tkSourcesLive = stepSourceLive;
      if (tkSourcesLive) {
        for (const es of tkEffSources) if (!isAssistantAppActive(asst, es) || !(await checkLive(es))) { tkSourcesLive = false; break; }
      }
      const pinnedEpoch = plan?.pinnedTicketRunEpochs?.[tkId];
      const epochOk = (parsedTk.declaredRunEpoch === undefined || tk.runEpoch === parsedTk.declaredRunEpoch)
        && (tkId !== normStepTid || step?.ticketRunEpoch === undefined || tk.runEpoch === step.ticketRunEpoch)
        && (tkId !== normGoalTid || goal.ticketRunEpoch === undefined || tk.runEpoch === goal.ticketRunEpoch)
        && (pinnedEpoch === undefined || tk.runEpoch === pinnedEpoch);
      const authOk = canAgentFollowOrControlTicketInDocs(st, asst, handoff?.grants, goal.owner, tk, goal.topicId, goal.conversationId);
      const relayOk = tk.finalRelay?.state !== "withheld" && (!tk.finalRelay || tk.finalRelay.runEpoch === tk.runEpoch);
      const tkBody = `${tk.latestReport?.summary ?? ""}\n${tk.latestReport?.deliverable ?? ""}`;
      const verOk = !findMatchingForgottenTerm(tkBody, terms) && (isVerificationAcceptedForCurrentTicket(tk)
        || (tk.status === "ready" && tk.latestReport?.state === "ready" && evaluateWorkVerification({ ticket: tk, report: tk.latestReport, authorizationCurrent: true, isEvidenceReadable: (id) => !id.startsWith("att_") || checkAsset(id), readEvidenceText: (id) => readableAssets.get(id) }).verdict === "accepted"));
      if (authOk && tkSourcesLive && epochOk && tk.status === "ready" && tk.latestReport?.state === "ready" && relayOk && verOk) {
        markVerified(raw, tkBody); markVerified(`ticket:${tkId}`, tkBody); markVerified(tkId, tkBody); evidenceTexts.push(tkBody);
      }
      continue;
    }
    if (!isExplicitTkRef) eventCandidates.push(raw);
  }

  const batchEventIds = new Set<string>(), batchEventVersions: Record<string, string> = {};
  const stagedEvents: Array<{ id: string; text: string; body?: string }> = [];
  const stagedDigests: Array<{ raw: string; text?: string }> = [];
  if (opts.assistantLedger && eventCandidates.length) {
    const loadedEvents = await opts.assistantLedger.readEventsByIds(eventCandidates, opts.redact).catch(() => []);
    for (const ev of loadedEvents) {
      if (ev.bodyPrunedAt !== undefined || ev.messageMeta?.deleted === true) continue;
      const evTxt = `${ev.title ?? ""}\n${ev.body ?? ""}`.trim();
      if (findMatchingForgottenTerm(evTxt, terms) || !(await srcMatchesStep(ev.appId))) continue;
      batchEventIds.add(ev.id);
      if (ev.eventVersion) batchEventVersions[ev.id] = ev.eventVersion;
      stagedEvents.push({ id: ev.id, text: ev.body ?? evTxt, body: ev.body });
    }
  }
  if (opts.assistantLedger && digestCandidates.length) {
    const recent = await opts.assistantLedger.recentDigests({ limit: 200, includeNoise: true }).catch(() => ({ items: [] }));
    const byId = new Map(recent.items.map((d) => [String(d.id), d]));
    for (const dc of digestCandidates) {
      let hit = byId.get(dc.id);
      if (!hit) hit = (await opts.assistantLedger.searchDigests({ query: dc.id, limit: 20, foldShadowedNotifications: false }).catch(() => [])).find((d) => String(d.id) === dc.id);
      if (!hit || !(await srcMatchesStep(hit.appId)) || findMatchingForgottenTerm(hit.digest ?? "", terms)) continue;
      for (const eid of hit.eventIds ?? []) if (eid) batchEventIds.add(eid);
      stagedDigests.push({ raw: dc.raw, text: hit.digest?.trim() });
    }
  }
  const allBatchIds = [...batchEventIds];
  const verArg = Object.keys(batchEventVersions).length ? batchEventVersions : undefined;
  const verifyBatchAlive = async (checkTainted = false): Promise<boolean> => {
    if (!opts.assistantLedger || !allBatchIds.length) return true;
    const ledger = opts.assistantLedger;
    const nextVerifySet = new Set(inVerifyAls.getStore());
    nextVerifySet.add(ledger);
    const ok = await inVerifyAls.run(nextVerifySet, () => ledger.verifySourceEvents(allBatchIds, verArg).catch(() => false));
    if (!ok) return false;
    if (checkTainted) {
      const tainted = activeFrameAls.getStore()?.get(ledger);
      const pendingDel = ledgerBarrierStates.get(ledger)?.pendingReEntrantDeletes;
      if (tainted && (tainted.has("*") || allBatchIds.some((id) => tainted.has(id)))) return false;
      if (pendingDel && (pendingDel.has("*") || allBatchIds.some((id) => pendingDel.has(id)))) return false;
    }
    return true;
  };

  if (await verifyBatchAlive()) {
    for (const ev of stagedEvents) { markVerified(ev.id, ev.text); if (ev.body) evidenceTexts.push(ev.body); }
    for (const dg of stagedDigests) { markVerified(dg.raw, dg.text); if (dg.text) { digestTexts.set(dg.raw, dg.text); evidenceTexts.push(dg.text); } }
  }

  const isEvidenceReadable = (idOrRef: string): boolean => {
    if (idOrRef.startsWith("att_")) return verifiedIds.has(idOrRef) || checkAsset(idOrRef);
    const assetBound = /^ev:(?:asset|overflow):.+:e\d+:p\d+:d[0-9a-f]{16}:([^:]+)$/.exec(idOrRef);
    if (assetBound) return assetBound[1]!.startsWith("att_") ? (verifiedIds.has(assetBound[1]!) || checkAsset(assetBound[1]!)) : verifiedIds.has(assetBound[1]!);
    const critBound = /^ev:criterion:.+:e\d+:p\d+:d[0-9a-f]{16}:([^:]+)$/.exec(idOrRef);
    if (critBound) return verifiedCleanTargets.has(critBound[1]!);
    if (idOrRef.startsWith("ev:")) return false;
    if (idOrRef.includes(":")) {
      const parts = idOrRef.split(":");
      if (parts.length >= 4 && parts[0] === opts.waveId && parts[1] === opts.stepId) return verifiedIds.has(parts.slice(3).join(":"));
    }
    return verifiedIds.has(idOrRef);
  };
  return { isEvidenceReadable, readEvidenceText: (aid) => readableAssets.get(aid), digestTexts, evidenceTextById, evidenceTexts, verifyBatchAlive };
}
