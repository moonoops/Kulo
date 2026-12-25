import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { AssistantDoc, ensureAssistantState, hasOpenSituationPromise, isAssistantAppActive, isHealthAppId, isSparkAppId, type AssistantDurableState } from "./assistant-state.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";
import { evaluateProactivePreferencesText, getLatestProactivePreferencesDirectorySnapshot, isUneditedIdentityPlaceholder, PROACTIVE_PREFERENCES_FILE, readIdentityContext } from "./identity-files.js";
import { forgottenForScope, PersonalityDoc, type ForgottenTermEntry } from "./personality-doc.js";
import { computeProactiveAuthEpoch, ensureProactiveDeliveryState, ProactiveDeliveryDoc, type HandoffDisposition, type ProactiveDeliveryTrack } from "./proactive-delivery.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { cloneContinuity as clone, continuityUid, ensureWorkContinuityState, isCommitmentOwed, isWithinQuietHours, redactContinuitySummary, reviewDecisionBasisInTx, WorkContinuityDoc, type DecisionBasisRecord, type GoalRecord, type WorkCommitmentEpistemic, type WorkCommitmentRecord } from "./work-continuity.js";
import { ensureWorkHandoffState, executeWorkHandoffInTx, isMaintenanceRecordDigested, WorkHandoffDoc, type ExecuteWorkHandoffResult } from "./work-handoff.js";

export type SignalCoverage = "complete" | "partial" | "unavailable";
export type SubconsciousRuntimeMode = "shadow" | "active";
export const MAX_DAILY_UNREQUESTED_NORMAL = 2, MAX_DAILY_UNREQUESTED_TIME_SENSITIVE = 3;
const MAX_PACK_EV = 16, MAX_WHY = 160, MAX_SHADOW = 160, MAX_PARTIALS = 128, QUIET_GAP_MS = 45_000, DEDUPE_MS = 12 * 3600_000;
const ASCII_TERM_RE = /^[a-z0-9][a-z0-9 _.-]*[a-z0-9]$|^[a-z0-9]{2,}$/i;
const NO_REPLY_RE = /对方(?:尚)?未回复|对方还没回|对方没回|一直没(?:有)?回复?|(?:尚)?未收到(?:对方)?回复|未见(?:对方)?回复|没人回复|\bno\s+reply\s+yet\b|\bhas(?:n't|\s+not)\s+replied\b|\bhaven't\s+heard\s+back\b/iu;
const NOT_SENT_RE = /(?:用户|你)(?:尚)?未发(?:送|出|邮件)?|(?:用户|你)还没(?:有)?发(?:送|出|邮件)?|发件箱(?:里)?没看到|尚未发送(?:邮件)?|\b(?:user|you)\s+ha(?:s|ve)(?:n't|\s+not)\s+sent\b|\bnot\s+sent\s+yet\b/iu;
const ALL_DONE_RE = /(?:事项|问题|任务|承诺|全部)?已(?:经)?全部(?:解决|处理|完成|搞定|结清)|全部(?:已)?(?:解决|搞定|结清)|均已(?:解决|处理完毕)|\ball\s+(?:matters\s+|issues\s+|items\s+)?resolved\b|\beverything\s+is\s+resolved\b|\bcompletely\s+resolved\b/iu;
const PSYCH_EVAL_RE = /人格(?:画像|特质|缺陷|评估|倾向)|心理(?:画像|评估|诊断|状态分析|剖析)|依恋类型|讨好型人格|焦虑型人格|\b(?:personality\s+(?:profile|assessment|trait|disorder)|psychological\s+(?:evaluation|diagnosis|profiling))\b/iu;
const AUTH_EXP_RE = /鉴权(?:已)?失效|授权(?:已)?(?:过期|失效)|认证(?:已)?失效|请重新(?:登录|授权)|密钥(?:已)?失效|\b(?:auth(?:entication|orization)?\s*(?:expired|failed|invalid)|token\s*expired|missing_scope|re-?authenticate)\b/iu;
const FALLBACK_RE = /未分析(?:兜底)?|未能完成(?:后台)?分析|后台模型不可用|待人工核对原消息|\b(?:unanalyzed|analysis[_\s-]unavailable|fallback)\b/iu;
const FAULT_RE = /安全告警|安全风险|入侵|门锁|漏水|烟雾|系统故障|服务崩溃|状态未决|连接中断|\b(?:security\s+alert|intrusion|system\s+fault|crash|critical\s+fault)\b/iu;
const HEALTH_TEXT_RE = /\b(?:apple[-_ ]?health|com\.apple\.health|privateHealth|hrv)\b|静息心率/iu;
const L1_PROMPT = "你是 Kulo 的 L1 潜意识整理器（零工具纯 JSON）。硬红线：1.严禁将承诺或事项直接标为 fulfilled/resolved（部分进展入 partialProposals 并保留未完成部分开放）；2.extractedFacts 严格区分 confirmed（须引用户原话证据ID）与 inferred（须含非空 evidenceRefs 与正整数 recordedAt）；3.覆盖非 complete 时禁断言对方未回/用户未发/已全部解决；4.禁人格心理评价、禁提交草稿、禁建计划。";

export interface SourceCoverageInput { sourceApp: string; driverId?: P.ConnectorDriverId | string; enabled?: boolean; online?: boolean; permission?: P.ConnectorPermissionState; fetchError?: string; gapDetected?: boolean; fidelity?: "notification" | "local-db" | "structured"; hasFullOutboxProof?: boolean; larkDiagnostics?: Pick<P.LarkChannelDiagnostics, "status" | "coverage" | "missingScopes" | "error">; explicitCoverage?: SignalCoverage; watermark?: string }
export interface SourceCoverageAssessment { sourceApp: string; coverage: SignalCoverage; coverageGapNote?: string; watermark?: string }
export interface L0StagedWatermarkSnapshot { stageId: string; gateInputsFingerprint: string; sourceWatermarks: Record<string, string>; coverage: SignalCoverage; coverageBySource: Record<string, SignalCoverage>; coverageGapNotes: string[]; coverageGapNote?: string; stagedAt: number }
export interface L0GateCursorState { gateKey: string; committedFingerprint?: string; committedWatermarks: Record<string, string>; committedAt?: number; lastAcceptedBy?: "l1" | "backstage"; lastReceiptRef?: string; staged?: L0StagedWatermarkSnapshot }
export interface DailyUnrequestedQuotaBucket { dayKey: string; normalCount: number; timeSensitiveCount: number; deliveredKeys: string[]; shadowNormalCount: number; shadowTimeSensitiveCount: number }
export interface BlockerPromptRecord { blockerKey: string; firstPromptedAt: number; lastSeenAt: number; promptCount: number; suppressedCount: number }
export interface L1ExtractedFact { id: string; claim: string; epistemic: WorkCommitmentEpistemic; evidenceRefs: string[]; recordedAt: number; entities?: string[]; dueAt?: number; coverage: SignalCoverage; coverageGapNote?: string }
export interface L1PartialProgressProposal { id: string; topicId: string; conversationId: number; goalId?: string; targetCommitmentId?: string; targetSituationId?: string; completedSummary: string; remainingOpenSummary: string; evidenceRefs: string[]; keepObligationOpen: true; requiresBackstageReview: boolean; coverage: SignalCoverage; coverageGapNote?: string; createdAt: number }
export interface ProactiveEvidenceChain { worthMentioningReason: string; evidenceRefs: string[]; epistemic?: WorkCommitmentEpistemic; coverage: SignalCoverage; coverageGapNote?: string; challengedDecisionBasisId?: string; capturedAt: number }
export type UnrequestedGateName = "changes_next_action" | "timely_now" | "novel_info" | "blocker_once" | "lock_screen_safe" | "proactive_preferences" | "daily_quota";
export interface UnrequestedGateStepVerdict { gate: UnrequestedGateName; passed: boolean; detail?: string }
export interface ProactiveDeliveryChain { mode: SubconsciousRuntimeMode; track: ProactiveDeliveryTrack; gates: UnrequestedGateStepVerdict[]; quotaSnapshot?: { dayKey: string; timeSensitive: boolean; usedBefore: number; limit: number; exempt: boolean }; suppressed: boolean; suppressionReason?: string; shadowIntercepted: boolean; wouldDisposition: HandoffDisposition; finalDisposition: HandoffDisposition; deliveryKey?: string; publicationRef?: string; decidedAt: number }
export interface ProactiveWhyTraceRecord { candidateKey: string; deliveryKey?: string; publicationRef?: string; topicId: string; conversationId: number; projectId?: string | null; track: ProactiveDeliveryTrack; title: string; summary: string; evidenceChain: ProactiveEvidenceChain; deliveryChain: ProactiveDeliveryChain; createdAt: number; updatedAt: number }
export interface SubconsciousShadowLogEntry { id: string; candidateKey: string; backend: string; modelId?: string; coldStart?: boolean; latencyMs: number; inputTokens?: number; outputTokens?: number; totalTokens?: number; costUSD?: number; track: ProactiveDeliveryTrack; wouldDeliver: boolean; wouldDisposition: HandoffDisposition; suppressionReason?: string; preservedOwedObligation?: boolean; at: number }
export interface SubconsciousTendingDurableState { revision: number; mode: SubconsciousRuntimeMode; gates: Record<string, L0GateCursorState>; dailyQuota: Record<string, DailyUnrequestedQuotaBucket>; blockerPromptedByKey: Record<string, BlockerPromptRecord>; whyRecords: Record<string, ProactiveWhyTraceRecord>; shadowTelemetry: SubconsciousShadowLogEntry[]; partialProposals: Record<string, L1PartialProgressProposal> }

export const SubconsciousTendingDoc = defineDoc<SubconsciousTendingDurableState & JsonObject>({
  kind: "kulo.subconscious_tending", version: 1, scope: "session",
  initial: () => ({ revision: 0, mode: "shadow", gates: {}, dailyQuota: {}, blockerPromptedByKey: {}, whyRecords: {}, shadowTelemetry: [], partialProposals: {} }) as unknown as SubconsciousTendingDurableState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});
export function ensureSubconsciousTendingState(doc: SubconsciousTendingDurableState): void {
  if (typeof doc.revision !== "number" || !Number.isFinite(doc.revision)) doc.revision = 0;
  if (doc.mode !== "shadow" && doc.mode !== "active") doc.mode = "shadow";
  for (const k of ["gates", "dailyQuota", "blockerPromptedByKey", "whyRecords", "partialProposals"] as const) if (!isRecord(doc[k])) doc[k] = {};
  if (!Array.isArray(doc.shadowTelemetry)) doc.shadowTelemetry = [];
}
export async function setSubconsciousRuntimeModeInTx(tx: Tx, mode: SubconsciousRuntimeMode): Promise<SubconsciousRuntimeMode> {
  const doc = await tx.doc(SubconsciousTendingDoc); ensureSubconsciousTendingState(doc);
  if (doc.mode !== mode) { doc.mode = mode; doc.revision++; }
  return doc.mode;
}
async function loadTendingDocsInTx(tx: Tx) {
  const [tendingDoc, continuityDoc, asstDoc, stateDoc, handoffDoc, deliveryDoc, personalDoc] = await Promise.all([tx.doc(SubconsciousTendingDoc), tx.doc(WorkContinuityDoc), tx.doc(AssistantDoc), tx.doc(KuloStateDoc), tx.doc(WorkHandoffDoc), tx.doc(ProactiveDeliveryDoc), tx.doc(PersonalityDoc)]);
  ensureSubconsciousTendingState(tendingDoc); ensureWorkContinuityState(continuityDoc); ensureAssistantState(asstDoc); ensureWorkHandoffState(handoffDoc); ensureProactiveDeliveryState(deliveryDoc);
  return { tendingDoc, continuityDoc, asstDoc, stateDoc, handoffDoc, deliveryDoc, personalDoc };
}
const matchesForgotten = (text: string, term: string): boolean => {
  const c = term.replace(/\s+/g, " ").trim();
  return Boolean(text && c && (ASCII_TERM_RE.test(c) ? new RegExp(`(?<![a-z0-9])${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(text) : text.toLowerCase().includes(c.toLowerCase())));
};
const hasForgotten = (text: string, terms: readonly ForgottenTermEntry[]) => terms.some((e) => matchesForgotten(text, e.term));
const isHealth = (s: string, app?: string) => Boolean((app && isHealthAppId(app)) || HEALTH_TEXT_RE.test(s));
function scrubText(raw: string, max: number, terms: readonly ForgottenTermEntry[], redact?: (t: string) => string): { text: string; filtered: boolean } {
  let filtered = false;
  const kept = raw.replace(/\r\n?/g, "\n").split("\n").filter((l) => (hasForgotten(l, terms) ? ((filtered = true), false) : true)).join(" ").trim();
  if (!kept) return { text: "", filtered };
  const clean = redactContinuitySummary((redact ?? ((t: string) => t))(kept), max);
  return hasForgotten(clean, terms) ? { text: "", filtered: true } : { text: clean, filtered };
}
function formatDayKey(nowMs: number, tz?: string): string {
  const opts: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
  try { return new Intl.DateTimeFormat("en-CA", { ...opts, timeZone: tz?.trim() || "UTC" }).format(nowMs); } catch { return new Intl.DateTimeFormat("en-CA", { ...opts, timeZone: "UTC" }).format(nowMs); }
}
function pruneMap<T>(map: Record<string, T>, max: number, tsOf: (v: T) => number): void {
  const all = Object.entries(map); if (all.length > max) all.sort((a, b) => tsOf(a[1]) - tsOf(b[1])).slice(0, all.length - max).forEach(([k]) => delete map[k]);
}

// --- 1. L0 Two-Phase Gate (Stage -> Commit) & Explicit Signal Coverage Honesty (§4.1) ---
export function assessSourceCoverage(input: SourceCoverageInput, asstDoc?: Readonly<AssistantDurableState>): SourceCoverageAssessment {
  const src = input.sourceApp.trim() || "unknown", low = src.toLowerCase(), isSpark = low === "spark" || low === "spark-mail" || input.driverId === "spark-mail" || isSparkAppId(src);
  const enabled = input.enabled !== undefined ? input.enabled : (asstDoc ? isAssistantAppActive(asstDoc, src) : true);
  if (!enabled || input.online === false || Boolean(input.fetchError?.trim()) || (input.permission !== undefined && input.permission !== "granted") || input.larkDiagnostics?.status === "error" || input.explicitCoverage === "unavailable") {
    const detail = input.fetchError?.trim() || input.larkDiagnostics?.error?.trim() || (!enabled ? "来源未启用或已静音" : input.online === false ? "连接器离线" : "权限不足或拉取失败");
    return compact({ sourceApp: src, coverage: "unavailable" as SignalCoverage, watermark: input.watermark, coverageGapNote: `来源 ${src} 当前不可用（${detail}），无法核实对方回复或用户外部处理状态。` });
  }
  if ((isSpark && input.hasFullOutboxProof !== true) || input.driverId === "macos-notifications" || input.fidelity === "notification" || input.gapDetected === true || input.explicitCoverage === "partial" || input.larkDiagnostics?.status === "partial" || input.larkDiagnostics?.status === "missing_scope" || input.larkDiagnostics?.coverage === "partial") {
    const reason = isSpark && input.hasFullOutboxProof !== true ? "Spark 缺少全量发件箱证明，未见发件记录不代表用户未发送或对方未回复" : input.larkDiagnostics?.missingScopes?.length ? `缺少授权范围（${input.larkDiagnostics.missingScopes.join(",")}）` : input.gapDetected ? "增量事件流存在缺口" : "仅具备通知级或部分视野覆盖";
    return compact({ sourceApp: src, coverage: "partial" as SignalCoverage, watermark: input.watermark, coverageGapNote: `来源 ${src} 信号覆盖不全（${reason}），结论存在盲区。` });
  }
  return compact({ sourceApp: src, coverage: "complete" as SignalCoverage, watermark: input.watermark });
}
export function aggregateSignalCoverage(assessments: readonly SourceCoverageAssessment[]): { coverage: SignalCoverage; coverageBySource: Record<string, SignalCoverage>; coverageGapNotes: string[]; coverageGapNote?: string } {
  if (!assessments.length) return { coverage: "complete", coverageBySource: {}, coverageGapNotes: [] };
  const coverageBySource: Record<string, SignalCoverage> = {}, notes: string[] = [];
  let comp = 0, unavail = 0;
  for (const a of assessments) {
    coverageBySource[a.sourceApp] = a.coverage; if (a.coverage === "complete") comp++; else if (a.coverage === "unavailable") unavail++;
    if (a.coverageGapNote && !notes.includes(a.coverageGapNote)) notes.push(a.coverageGapNote);
  }
  const coverage: SignalCoverage = comp === assessments.length ? "complete" : unavail === assessments.length ? "unavailable" : "partial";
  return compact({ coverage, coverageBySource, coverageGapNotes: notes, coverageGapNote: coverage === "complete" ? undefined : (notes.join("；") || `当前信号覆盖度为 ${coverage}，无法作全知判断。`) });
}
export function validateCoverageHonesty(text: string, coverage: SignalCoverage): { ok: boolean; violation?: "counterparty_no_reply_assertion" | "user_not_sent_assertion" | "all_resolved_assertion" } {
  if (coverage === "complete" || !text.trim()) return { ok: true };
  if (NO_REPLY_RE.test(text)) return { ok: false, violation: "counterparty_no_reply_assertion" };
  if (NOT_SENT_RE.test(text)) return { ok: false, violation: "user_not_sent_assertion" };
  return ALL_DONE_RE.test(text) ? { ok: false, violation: "all_resolved_assertion" } : { ok: true };
}
const withGapNote = <T extends { coverage: SignalCoverage; coverageGapNote?: string }>(it: T, fb?: string): T =>
  it.coverage === "complete" ? it : { ...it, coverageGapNote: it.coverageGapNote?.trim() || fb?.trim() || `当前来源信号覆盖为 ${it.coverage}，可能遗漏外部最新进展。` };
export interface StageL0GateInput { gateKey: string; sources?: readonly SourceCoverageInput[]; watermarks?: Record<string, string>; evidenceDigests?: readonly string[]; goalRevision?: number; commitmentDigest?: string; now?: number }
export interface StagedL0GateResult { gateKey: string; hasDelta: boolean; shouldInvokeLlm: boolean; stageId?: string; gateInputsFingerprint: string; previousCommittedFingerprint?: string; sourceWatermarks: Record<string, string>; coverage: SignalCoverage; coverageBySource: Record<string, SignalCoverage>; coverageGapNotes: string[]; coverageGapNote?: string }
export async function stageL0GateInputsInTx(tx: Tx, input: StageL0GateInput): Promise<StagedL0GateResult> {
  const [doc, asstDoc] = await Promise.all([tx.doc(SubconsciousTendingDoc), tx.doc(AssistantDoc)]);
  ensureSubconsciousTendingState(doc); ensureAssistantState(asstDoc);
  const gateKey = input.gateKey.trim() || "default", now = input.now ?? Date.now(), agg = aggregateSignalCoverage((input.sources ?? []).map((s) => assessSourceCoverage(s, asstDoc)));
  const sourceWatermarks: Record<string, string> = {};
  for (const s of input.sources ?? []) if (s.watermark) sourceWatermarks[s.sourceApp.trim()] = s.watermark;
  for (const [k, v] of Object.entries(input.watermarks ?? {})) if (typeof v === "string" && v) sourceWatermarks[k.trim()] = v;
  const digests = [...new Set((input.evidenceDigests ?? []).map((d) => d.trim()).filter(Boolean))].sort();
  const gateInputsFingerprint = createHash("sha256").update(JSON.stringify({ gateKey, w: Object.keys(sourceWatermarks).sort().map((k) => [k, sourceWatermarks[k]]), c: Object.keys(agg.coverageBySource).sort().map((k) => [k, agg.coverageBySource[k]]), e: digests, gr: input.goalRevision ?? null, cd: input.commitmentDigest ?? null })).digest("hex");
  const cur = doc.gates[gateKey] ?? { gateKey, committedWatermarks: {} };
  const isEmptyColdTick = !cur.committedFingerprint && !Object.keys(sourceWatermarks).length && !digests.length && input.goalRevision === undefined && !input.commitmentDigest;
  if (isEmptyColdTick || cur.committedFingerprint === gateInputsFingerprint) {
    if (cur.staged) { delete cur.staged; doc.gates[gateKey] = cur; doc.revision++; }
    return compact({ gateKey, hasDelta: false, shouldInvokeLlm: false, gateInputsFingerprint, previousCommittedFingerprint: cur.committedFingerprint, sourceWatermarks, ...agg });
  }
  const stageId = cur.staged?.gateInputsFingerprint === gateInputsFingerprint ? cur.staged.stageId : `stg-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  cur.staged = compact({ stageId, gateInputsFingerprint, sourceWatermarks, ...agg, stagedAt: now }); doc.gates[gateKey] = cur; doc.revision++;
  return compact({ gateKey, hasDelta: true, shouldInvokeLlm: true, stageId, gateInputsFingerprint, previousCommittedFingerprint: cur.committedFingerprint, sourceWatermarks, ...agg });
}
export interface CommitL0GateInput { gateKey: string; gateInputsFingerprint: string; stageId?: string; acceptedBy: "l1" | "backstage"; receiptRef?: string; now?: number }
export type CommitL0GateResult = { committed: true; alreadyCommitted?: boolean; committedFingerprint: string; committedWatermarks: Record<string, string> } | { committed: false; reason: "not_staged" | "fingerprint_mismatch" | "stage_id_mismatch" };
export async function commitL0GateWatermarkInTx(tx: Tx, input: CommitL0GateInput): Promise<CommitL0GateResult> {
  const doc = await tx.doc(SubconsciousTendingDoc); ensureSubconsciousTendingState(doc);
  const cur = doc.gates[input.gateKey.trim() || "default"];
  if (!cur) return { committed: false, reason: "not_staged" };
  if (!cur.staged) return cur.committedFingerprint === input.gateInputsFingerprint ? { committed: true, alreadyCommitted: true, committedFingerprint: cur.committedFingerprint, committedWatermarks: { ...cur.committedWatermarks } } : { committed: false, reason: "not_staged" };
  if (cur.staged.gateInputsFingerprint !== input.gateInputsFingerprint) return { committed: false, reason: "fingerprint_mismatch" };
  if (input.stageId && cur.staged.stageId !== input.stageId) return { committed: false, reason: "stage_id_mismatch" };
  Object.assign(cur, { committedFingerprint: cur.staged.gateInputsFingerprint, committedWatermarks: { ...cur.committedWatermarks, ...cur.staged.sourceWatermarks }, committedAt: input.now ?? Date.now(), lastAcceptedBy: input.acceptedBy, ...(input.receiptRef ? { lastReceiptRef: input.receiptRef } : {}) });
  delete cur.staged; doc.revision++;
  return { committed: true, committedFingerprint: cur.committedFingerprint!, committedWatermarks: { ...cur.committedWatermarks } };
}

// --- 2. L1 Bounded Work Pack, Quiet-Moment Pass, #3 Guard, Epistemic Validation & #13 Revocation ---
export interface WorkPackEvidenceItem { id: string; sourceApp: string; summary: string; occurredAt: number; direction?: "incoming" | "outgoing" | "unknown"; isUserWords?: boolean; isPrivateHealth?: boolean; watermark?: string }
export interface WorkPackUserAction { id: string; action: "reply" | "edit" | "dismiss" | "confirm" | "note"; summary: string; at: number; sourceApp?: string; isUserWords?: boolean; isPrivateHealth?: boolean }
export interface SubconsciousAuthSnapshot { topicId: string; conversationId: number; projectId?: string | null; goalId?: string; goalGeneration?: number; goalAuthEpoch?: string; sourceAuthEpochs: Record<string, string> }
export interface BoundedSubconsciousWorkPack { gateKey: string; initiator: string; topicId: string; conversationId: number; projectId?: string | null; goal?: Pick<GoalRecord, "id" | "userWords" | "assistantDistillation" | "acceptanceCriteria" | "stopCondition" | "status" | "revision" | "generation" | "authEpoch">; incrementalEvidence: WorkPackEvidenceItem[]; previousWatermarks: Record<string, string>; candidateWatermarks: Record<string, string>; coverage: SignalCoverage; coverageBySource: Record<string, SignalCoverage>; coverageGapNotes: string[]; coverageGapNote?: string; userFollowUpActions: WorkPackUserAction[]; openCommitments: Array<Pick<WorkCommitmentRecord, "id" | "actor" | "summary" | "epistemic" | "dueAt" | "status">>; openSituations: Array<{ id: string; key: string; sourceApp: string; title: string; hasOpenPromise: boolean }>; pastReminders: Array<{ key: string; title: string; summary: string; deliveryStatus: string; updatedAt: number }>; activeDecisionBases: Array<Pick<DecisionBasisRecord, "id" | "goalId" | "claim" | "assumptions" | "evidenceRefs">>; userWordsEvidenceIds: string[]; validEvidenceIds: string[]; excludedPrivateHealthCount: number; filteredForgottenCount: number; authSnapshot: SubconsciousAuthSnapshot; assembledAt: number }
export interface AssembleBoundedWorkPackInput { gateKey?: string; initiator?: string; topicId?: string; conversationId?: number; goalId?: string; projectId?: string | null; incrementalEvidence?: readonly WorkPackEvidenceItem[]; sources?: readonly SourceCoverageInput[]; userFollowUpActions?: readonly WorkPackUserAction[]; redact?: (text: string) => string; maxEvidenceItems?: number; now?: number }
export function evaluateQuietMomentEligibility(opts: { now: number; isForegroundBusy?: () => boolean; lastForegroundActivityAt?: number; minQuietGapMs?: number; signal?: AbortSignal }): { eligible: boolean; reason?: "aborted" | "foreground_busy" | "active_conversation_cooldown" } {
  if (opts.signal?.aborted) return { eligible: false, reason: "aborted" };
  if (opts.isForegroundBusy?.()) return { eligible: false, reason: "foreground_busy" };
  return opts.lastForegroundActivityAt !== undefined && opts.now - opts.lastForegroundActivityAt < (opts.minQuietGapMs ?? QUIET_GAP_MS) ? { eligible: false, reason: "active_conversation_cooldown" } : { eligible: true };
}
export async function assembleBoundedWorkPackInTx(tx: Tx, input: AssembleBoundedWorkPackInput): Promise<BoundedSubconsciousWorkPack> {
  const now = input.now ?? Date.now(), { tendingDoc, continuityDoc, asstDoc, stateDoc, deliveryDoc, personalDoc } = await loadTendingDocsInTx(tx);
  const rawGoal = input.goalId ? continuityDoc.goals[input.goalId] : undefined;
  const topicId = input.topicId?.trim() || rawGoal?.topicId || (input.conversationId !== undefined ? stateDoc.conversationToTopic?.[String(input.conversationId)] : undefined) || "root";
  const topic = stateDoc.topics?.[topicId], conversationId = input.conversationId ?? rawGoal?.conversationId ?? topic?.conversationId ?? 1;
  const projectId = input.projectId !== undefined ? input.projectId : (rawGoal?.projectId ?? topic?.projectId ?? null);
  const gateKey = input.gateKey?.trim() || (rawGoal ? `goal:${rawGoal.id}` : `topic:${topicId}`), terms = forgottenForScope(personalDoc, projectId);
  let excludedPrivateHealthCount = 0, filteredForgottenCount = 0;
  const clean = (s: string, max: number) => { const r = scrubText(s, max, terms, input.redact); if (r.filtered) filteredForgottenCount++; return r.text; };
  const dropHealth = (flag?: boolean, text = "", app?: string) => (flag || isHealth(text, app)) ? (excludedPrivateHealthCount++, true) : false;
  const maxEv = Math.max(1, Math.min(MAX_PACK_EV, input.maxEvidenceItems ?? 12));
  const incrementalEvidence: WorkPackEvidenceItem[] = [], userFollowUpActions: WorkPackUserAction[] = [];
  const userEvIds = new Set<string>(), validEvIds = new Set<string>(), extSources = new Set<string>(), candidateWatermarks: Record<string, string> = {};
  for (const ev of (input.incrementalEvidence ?? []).slice(-maxEv * 2)) {
    if (dropHealth(ev.isPrivateHealth, ev.summary, ev.sourceApp)) continue;
    const summary = clean(ev.summary, 400), src = ev.sourceApp.trim() || "assistant";
    if (!summary) continue;
    if (!src.startsWith("kulo:") && src !== "assistant") extSources.add(src);
    if (ev.watermark) candidateWatermarks[src] = ev.watermark;
    incrementalEvidence.push(compact({ ...ev, sourceApp: src, summary })); validEvIds.add(ev.id);
    if (ev.isUserWords || ev.direction === "outgoing") userEvIds.add(ev.id);
    if (incrementalEvidence.length >= maxEv) break;
  }
  for (const act of (input.userFollowUpActions ?? []).slice(-8)) {
    if (dropHealth(act.isPrivateHealth, act.summary, act.sourceApp)) continue;
    const summary = clean(act.summary, 280);
    if (!summary) continue;
    userFollowUpActions.push(compact({ ...act, summary })); validEvIds.add(act.id);
    if (act.isUserWords !== false && (act.action === "reply" || act.action === "note" || act.isUserWords)) userEvIds.add(act.id);
  }
  const sourceMap = new Map<string, SourceCoverageInput>();
  for (const s of input.sources ?? []) {
    if (dropHealth(false, "", s.sourceApp)) continue;
    const k = s.sourceApp.trim(); sourceMap.set(k, s);
    if (!k.startsWith("kulo:") && k !== "assistant") extSources.add(k);
    if (s.watermark) candidateWatermarks[k] = s.watermark;
  }
  for (const src of extSources) if (!sourceMap.has(src)) sourceMap.set(src, { sourceApp: src, watermark: candidateWatermarks[src] });
  const agg = aggregateSignalCoverage([...sourceMap.values()].map((s) => assessSourceCoverage(s, asstDoc)));
  let goal: BoundedSubconsciousWorkPack["goal"];
  if (rawGoal && !dropHealth(false, `${rawGoal.userWords} ${rawGoal.assistantDistillation}`)) {
    const uw = clean(rawGoal.userWords, 600), ad = clean(rawGoal.assistantDistillation, 500);
    if (uw || ad) {
      goal = { id: rawGoal.id, userWords: uw || ad, assistantDistillation: ad || uw, acceptanceCriteria: rawGoal.acceptanceCriteria.map((c) => ({ ...c, description: clean(c.description, 240) })).filter((c) => Boolean(c.description)), stopCondition: clean(rawGoal.stopCondition, 240) || "完成目标", status: rawGoal.status, revision: rawGoal.revision, generation: rawGoal.generation, authEpoch: rawGoal.authEpoch };
      validEvIds.add(`goal:${rawGoal.id}:userWords`); if (uw) userEvIds.add(`goal:${rawGoal.id}:userWords`);
    }
  }
  const openCommitments = Object.values(continuityDoc.commitments).filter((c) => isCommitmentOwed(c) && (c.topicId === topicId || (rawGoal && c.goalId === rawGoal.id))).slice(-12)
    .flatMap((c) => { if (dropHealth(false, c.summary)) return []; const summary = clean(c.summary, 300); return summary ? [{ id: c.id, actor: c.actor, summary, epistemic: c.epistemic, dueAt: c.dueAt, status: c.status }] : []; });
  const openSituations = Object.values(asstDoc.situations).filter((s) => (s.status === "open" || hasOpenSituationPromise(s)) && (s.linkedTopicId ?? "root") === topicId).slice(-12)
    .flatMap((s) => { if (dropHealth(false, s.title, s.sourceApp)) return []; const title = clean(s.title, 160); return title ? [{ id: s.id, key: s.key, sourceApp: s.sourceApp, title, hasOpenPromise: hasOpenSituationPromise(s) }] : []; });
  const pastReminders = Object.values(deliveryDoc.records).filter((r) => r.target === topicId && r.reviewOutcome !== "cancelled").sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8)
    .flatMap((r) => { if (dropHealth(r.privateContext, `${r.title} ${r.summary}`, r.sourceApp)) return []; const title = clean(r.title, 140), summary = clean(r.summary, 240); return title || summary ? [{ key: r.key, title, summary, deliveryStatus: r.deliveryStatus, updatedAt: r.updatedAt }] : []; });
  const activeDecisionBases = Object.values(continuityDoc.decisionBases).filter((b) => b.status === "active" && (b.topicId === topicId || (rawGoal && b.goalId === rawGoal.id))).slice(-10)
    .flatMap((b) => { if (dropHealth(false, `${b.claim} ${b.assumptions.join(" ")}`)) return []; const claim = clean(b.claim, 320); return claim ? [{ id: b.id, goalId: b.goalId, claim, assumptions: b.assumptions.map((a) => clean(a, 200)).filter(Boolean), evidenceRefs: [...b.evidenceRefs] }] : []; });
  const sourceAuthEpochs = Object.fromEntries([...extSources].map((src) => [src, computeProactiveAuthEpoch(asstDoc, stateDoc, topicId, src)]));
  return compact({ gateKey, initiator: input.initiator?.trim() || "kulo", topicId, conversationId, projectId, goal, incrementalEvidence, previousWatermarks: { ...(tendingDoc.gates[gateKey]?.committedWatermarks ?? {}) }, candidateWatermarks, ...agg, userFollowUpActions, openCommitments, openSituations, pastReminders, activeDecisionBases, userWordsEvidenceIds: [...userEvIds], validEvidenceIds: [...validEvIds], excludedPrivateHealthCount, filteredForgottenCount, authSnapshot: compact({ topicId, conversationId, projectId, goalId: rawGoal?.id, goalGeneration: rawGoal?.generation, goalAuthEpoch: rawGoal?.authEpoch, sourceAuthEpochs }), assembledAt: now });
}
function checkAuthLive(snap: SubconsciousAuthSnapshot, stateDoc: Readonly<KuloDurableState>, asstDoc: Readonly<AssistantDurableState>, continuityDoc: Readonly<{ goals: Record<string, GoalRecord> }>): { ok: true } | { ok: false; reason: string } {
  const tp = stateDoc.topics?.[snap.topicId];
  if (tp && (tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot || Number(tp.conversationId) !== snap.conversationId)) return { ok: false, reason: "topic_revoked_or_archived" };
  if (snap.goalId) {
    const g = continuityDoc.goals[snap.goalId];
    if (!g || g.status === "cancelled") return { ok: false, reason: "goal_cancelled" };
    if ((snap.goalGeneration !== undefined && g.generation !== snap.goalGeneration) || (snap.goalAuthEpoch !== undefined && g.authEpoch !== snap.goalAuthEpoch)) return { ok: false, reason: "goal_authority_changed" };
  }
  for (const [src, exp] of Object.entries(snap.sourceAuthEpochs)) {
    if (!isAssistantAppActive(asstDoc, src)) return { ok: false, reason: `connector_disabled:${src}` };
    if (computeProactiveAuthEpoch(asstDoc, stateDoc, snap.topicId, src) !== exp) return { ok: false, reason: `connector_auth_epoch_changed:${src}` };
  }
  return { ok: true };
}
export interface SubconsciousDeliveryCandidateInput { key: string; topicId?: string; conversationId?: number; projectId?: string | null; track?: ProactiveDeliveryTrack; title: string; summary: string; worthMentioningReason?: string; evidenceRefs?: readonly string[]; epistemic?: WorkCommitmentEpistemic; coverage?: SignalCoverage; coverageGapNote?: string; changesNextAction?: boolean; timelyNow?: boolean; deadlineAt?: number; timeSensitive?: boolean; isCritical?: boolean; kind?: string; sourceApp?: string; sourceLabel?: string; sender?: string; keywords?: readonly string[]; situationId?: string; situationKey?: string; supersedesDigested?: boolean; blockerKey?: string; asksToPauseBlocker?: boolean; lockScreenSafe?: boolean; privateHealth?: boolean; privateContext?: boolean; challengedDecisionBasisId?: string; preferredDisposition?: "deliver" | "attach_next"; proactivePreferencesText?: string; identityDir?: string; timezone?: string; mode?: SubconsciousRuntimeMode; executeHandoff?: boolean; telemetry?: { backend?: string; modelId?: string; coldStart?: boolean; latencyMs?: number; inputTokens?: number; outputTokens?: number; totalTokens?: number; costUSD?: number }; redact?: (text: string) => string; now?: number }
export interface L1AmbientModelClient { completeZeroToolJson: AmbientModelService["completeZeroToolJson"] }
export interface RunL1SubconsciousTendingInput extends AssembleBoundedWorkPackInput { ambientModel: Pick<AmbientModelService, "completeZeroToolJson">; watermarks?: Record<string, string>; evidenceDigests?: readonly string[]; goalRevision?: number; commitmentDigest?: string; mode?: SubconsciousRuntimeMode; backendLabel?: string; coldStart?: boolean; proactivePreferencesText?: string; identityDir?: string; timezone?: string; executeHandoff?: boolean; deferWatermarkCommitToBackstage?: boolean; isForegroundBusy?: () => boolean; lastForegroundActivityAt?: number; minQuietGapMs?: number; signal?: AbortSignal; maxTokens?: number }
export interface L1RejectedItem { kind: "fact" | "partial_proposal" | "candidate" | "direct_resolution" | "side_effect"; reason: string; detail?: string }
export interface L1SubconsciousTendingResult { status: "completed" | "noop_unchanged" | "deferred_quiet_moment" | "aborted_revoked" | "failed"; reason?: string; llmCalls: number; discardedInFlight?: boolean; gateInputsFingerprint?: string; stageId?: string; watermarkCommitted?: boolean; coverage?: SignalCoverage; coverageGapNote?: string; workPack?: BoundedSubconsciousWorkPack; extractedFacts: L1ExtractedFact[]; partialProposals: L1PartialProgressProposal[]; challengedDecisionBases: DecisionBasisRecord[]; evaluatedCandidates: UnrequestedGateDecision[]; rejectedItems: L1RejectedItem[] }

export async function runL1SubconsciousTendingPass(harness: Harness, input: RunL1SubconsciousTendingInput, ctx: Context = BG): Promise<L1SubconsciousTendingResult> {
  const startNow = input.now ?? Date.now();
  const empty = (status: L1SubconsciousTendingResult["status"], extra: Partial<L1SubconsciousTendingResult> = {}): L1SubconsciousTendingResult => ({ status, llmCalls: 0, extractedFacts: [], partialProposals: [], challengedDecisionBases: [], evaluatedCandidates: [], rejectedItems: [], ...extra });
  const quiet = evaluateQuietMomentEligibility({ now: startNow, isForegroundBusy: input.isForegroundBusy, lastForegroundActivityAt: input.lastForegroundActivityAt, minQuietGapMs: input.minQuietGapMs, signal: input.signal });
  if (!quiet.eligible) return empty("deferred_quiet_moment", { reason: quiet.reason });
  const pre = await harness.commit(async (tx) => {
    const { stateDoc, asstDoc, continuityDoc, tendingDoc } = await loadTendingDocsInTx(tx);
    if (input.goalId && (!continuityDoc.goals[input.goalId] || continuityDoc.goals[input.goalId]!.status === "cancelled")) return { kind: "revoked" as const, reason: "goal_cancelled" };
    const workPack = await assembleBoundedWorkPackInTx(tx, { ...input, now: startNow }), preExistedGate = Boolean(tendingDoc.gates[workPack.gateKey]);
    const authOk = checkAuthLive(workPack.authSnapshot, stateDoc, asstDoc, continuityDoc);
    if (!authOk.ok) return { kind: "revoked" as const, reason: authOk.reason };
    const staged = await stageL0GateInputsInTx(tx, { gateKey: workPack.gateKey, sources: input.sources, watermarks: { ...workPack.candidateWatermarks, ...input.watermarks }, evidenceDigests: input.evidenceDigests ?? [...workPack.incrementalEvidence.map((e) => `${e.id}:${e.summary}`), ...workPack.userFollowUpActions.map((a) => `${a.id}:${a.summary}`)], goalRevision: input.goalRevision ?? workPack.goal?.revision, commitmentDigest: input.commitmentDigest, now: startNow });
    return { kind: "ready" as const, workPack, staged, preExistedGate };
  }, ctx);
  if (pre.kind === "revoked") return empty("aborted_revoked", { reason: pre.reason });
  if (!pre.staged.shouldInvokeLlm) return empty("noop_unchanged", { gateInputsFingerprint: pre.staged.gateInputsFingerprint, coverage: pre.workPack.coverage, coverageGapNote: pre.workPack.coverageGapNote, workPack: pre.workPack });
  let modelId: string | undefined, totalTokens: number | undefined, costUSD: number | undefined, rawText = "";
  const t0 = Date.now();
  try {
    rawText = await input.ambientModel.completeZeroToolJson({
      systemPrompt: L1_PROMPT, maxTokens: input.maxTokens ?? 900, preferMainModel: false, signal: input.signal,
      userContent: JSON.stringify(compact({ goal: pre.workPack.goal, coverage: pre.workPack.coverage, coverageGapNote: pre.workPack.coverageGapNote, incrementalEvidence: pre.workPack.incrementalEvidence, userFollowUpActions: pre.workPack.userFollowUpActions, openCommitments: pre.workPack.openCommitments, openSituations: pre.workPack.openSituations, activeDecisionBases: pre.workPack.activeDecisionBases, pastReminders: pre.workPack.pastReminders })),
      onModelResolved: (v) => { modelId = v; }, onUsage: (tok, cost) => { totalTokens = tok; costUSD = cost; },
    });
  } catch (err) {
    return input.signal?.aborted ? empty("aborted_revoked", { reason: "signal_aborted", llmCalls: 1, discardedInFlight: true })
      : empty("failed", { reason: err instanceof Error ? err.message : "l1_inference_failed", llmCalls: 1, gateInputsFingerprint: pre.staged.gateInputsFingerprint, stageId: pre.staged.stageId });
  }
  const latencyMs = Math.max(1, Date.now() - t0);
  let parsed: Record<string, unknown>;
  try {
    const p: unknown = JSON.parse(rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim());
    if (!isRecord(p)) throw new Error("non_object_json");
    parsed = p;
  } catch { return empty("failed", { reason: "l1_invalid_json", llmCalls: 1, gateInputsFingerprint: pre.staged.gateInputsFingerprint, stageId: pre.staged.stageId }); }
  const wp = pre.workPack, rejectedItems: L1RejectedItem[] = [], userEvSet = new Set(wp.userWordsEvidenceIds), validEvSet = new Set(wp.validEvidenceIds);
  const cleanRefs = (raw: unknown) => Array.isArray(raw) ? [...new Set(raw.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean))] : [];
  for (const [f, reason] of [["personalityEvaluation", "forbidden_personality_evaluation"], ["psychologicalProfile", "forbidden_personality_evaluation"], ["relationshipPatch", "forbidden_personality_mutation"], ["personalityPatch", "forbidden_personality_mutation"], ["externalDrafts", "forbidden_external_draft_submission"], ["submitDrafts", "forbidden_external_draft_submission"], ["pendingActions", "forbidden_external_draft_submission"], ["newSchedules", "forbidden_schedule_creation"], ["createCheckins", "forbidden_schedule_creation"], ["createWatchRules", "forbidden_schedule_creation"]] as const) {
    const v = parsed[f]; if (v !== undefined && v !== null && (!Array.isArray(v) || v.length > 0)) rejectedItems.push({ kind: "side_effect", reason, detail: f });
  }
  for (const f of ["resolvedCommitmentIds", "fulfilledCommitmentIds", "resolvedSituationIds", "markResolved"] as const) {
    const v = parsed[f]; if (v === true || (Array.isArray(v) && v.length > 0) || (typeof v === "string" && v.trim())) rejectedItems.push({ kind: "direct_resolution", reason: "l1_direct_resolution_forbidden", detail: f });
  }
  const extractedFacts: L1ExtractedFact[] = [], partialProposals: L1PartialProgressProposal[] = [];
  for (const rf of Array.isArray(parsed.extractedFacts) ? parsed.extractedFacts : []) {
    if (!isRecord(rf)) continue;
    const claim = readNonEmptyString(rf.claim, 500), ep = rf.epistemic, refs = cleanRefs(rf.evidenceRefs);
    if (!claim || (ep !== "confirmed" && ep !== "inferred")) { rejectedItems.push({ kind: "fact", reason: "invalid_fact_shape", detail: claim ?? "missing" }); continue; }
    if (PSYCH_EVAL_RE.test(claim)) { rejectedItems.push({ kind: "side_effect", reason: "forbidden_personality_evaluation", detail: claim }); continue; }
    const cov = validateCoverageHonesty(claim, wp.coverage);
    if (!cov.ok) { rejectedItems.push({ kind: "fact", reason: `coverage_honesty_violation:${cov.violation}`, detail: claim }); continue; }
    if (ep === "confirmed" && (!refs.length || !refs.some((r) => userEvSet.has(r)))) { rejectedItems.push({ kind: "fact", reason: "confirmed_requires_user_words_evidence", detail: claim }); continue; }
    if (ep === "inferred" && (!refs.length || (validEvSet.size > 0 && !refs.some((r) => validEvSet.has(r))) || typeof rf.recordedAt !== "number" || !Number.isFinite(rf.recordedAt) || rf.recordedAt <= 0)) {
      rejectedItems.push({ kind: "fact", reason: "inferred_missing_evidence_or_timestamp", detail: claim }); continue;
    }
    const fact: L1ExtractedFact = compact({ id: readNonEmptyString(rf.id, 80) ?? continuityUid("fact"), claim, epistemic: ep as WorkCommitmentEpistemic, evidenceRefs: refs, recordedAt: typeof rf.recordedAt === "number" && Number.isFinite(rf.recordedAt) && rf.recordedAt > 0 ? rf.recordedAt : startNow, entities: Array.isArray(rf.entities) ? cleanRefs(rf.entities).slice(0, 8) : undefined, dueAt: typeof rf.dueAt === "number" && Number.isFinite(rf.dueAt) ? rf.dueAt : undefined, coverage: wp.coverage, coverageGapNote: wp.coverageGapNote });
    extractedFacts.push(withGapNote(fact, wp.coverageGapNote));
  }
  for (const rp of Array.isArray(parsed.partialProposals) ? parsed.partialProposals : []) {
    if (!isRecord(rp)) continue;
    if (rp.status === "fulfilled" || rp.status === "resolved" || rp.markResolved === true) rejectedItems.push({ kind: "direct_resolution", reason: "l1_direct_resolution_forbidden", detail: readNonEmptyString(rp.targetCommitmentId ?? rp.targetSituationId, 80) });
    const comp = readNonEmptyString(rp.completedSummary, 400), refs = cleanRefs(rp.evidenceRefs);
    const rem = readNonEmptyString(rp.remainingOpenSummary, 400) ?? (rp.kind === "likely_resolved" ? "待主脑复核确认无遗留义务前保持开放" : undefined);
    if (!comp || !rem || !refs.length) { rejectedItems.push({ kind: "partial_proposal", reason: "partial_proposal_missing_open_remainder_or_evidence" }); continue; }
    const cov = validateCoverageHonesty(`${comp} ${rem}`, wp.coverage);
    if (!cov.ok) { rejectedItems.push({ kind: "partial_proposal", reason: `coverage_honesty_violation:${cov.violation}` }); continue; }
    const prop: L1PartialProgressProposal = compact({ id: readNonEmptyString(rp.id, 80) ?? continuityUid("part"), topicId: wp.topicId, conversationId: wp.conversationId, goalId: wp.goal?.id, targetCommitmentId: readNonEmptyString(rp.targetCommitmentId, 120), targetSituationId: readNonEmptyString(rp.targetSituationId, 120), completedSummary: comp, remainingOpenSummary: rem, evidenceRefs: refs, keepObligationOpen: true as const, requiresBackstageReview: rp.requiresBackstageReview !== false, coverage: wp.coverage, coverageGapNote: wp.coverageGapNote, createdAt: startNow });
    partialProposals.push(withGapNote(prop, wp.coverageGapNote));
  }
  const activeBasisIds = new Set(wp.activeDecisionBases.map((b) => b.id));
  const challengedSpecs = (Array.isArray(parsed.challengedDecisions) ? parsed.challengedDecisions : []).flatMap((rc) => {
    if (!isRecord(rc)) return [];
    const id = readNonEmptyString(rc.decisionBasisId ?? rc.id, 120), refs = cleanRefs(rc.evidenceRefs), reason = readNonEmptyString(rc.reason, 400) ?? "新证据推翻既有假设";
    return id && activeBasisIds.has(id) && refs.length && validateCoverageHonesty(reason, wp.coverage).ok ? [{ id, reason, refs }] : [];
  });
  const rawCandidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
  return harness.commit(async (tx) => {
    const { stateDoc, asstDoc, continuityDoc, tendingDoc, personalDoc } = await loadTendingDocsInTx(tx), settleNow = input.now ?? Date.now();
    const postAuth = input.signal?.aborted ? { ok: false as const, reason: "signal_aborted" } : checkAuthLive(wp.authSnapshot, stateDoc, asstDoc, continuityDoc);
    if (!postAuth.ok) {
      const g = tendingDoc.gates[wp.gateKey];
      if (g && g.staged?.stageId === pre.staged.stageId) { if (!pre.preExistedGate && !g.committedFingerprint) delete tendingDoc.gates[wp.gateKey]; else delete g.staged; }
      return empty("aborted_revoked", { reason: postAuth.reason, llmCalls: 1, discardedInFlight: true });
    }
    const terms = forgottenForScope(personalDoc, wp.projectId), safePost = (s: string, max: number) => scrubText(s, max, terms, input.redact).text;
    const safeFacts = extractedFacts.flatMap((f) => { const c = safePost(f.claim, 500); return c ? [{ ...f, claim: c }] : []; });
    const safeProposals = partialProposals.flatMap((p) => {
      const c = safePost(p.completedSummary, 400), r = safePost(p.remainingOpenSummary, 400);
      if (!c || !r) return [];
      const st = { ...p, completedSummary: c, remainingOpenSummary: r }; tendingDoc.partialProposals[st.id] = st; return [st];
    });
    pruneMap(tendingDoc.partialProposals, MAX_PARTIALS, (v) => v.createdAt);
    const challengedDecisionBases: DecisionBasisRecord[] = [], candidateQueue: SubconsciousDeliveryCandidateInput[] = [];
    for (const ch of challengedSpecs) {
      if (continuityDoc.decisionBases[ch.id]?.status !== "active") continue;
      challengedDecisionBases.push((await reviewDecisionBasisInTx(tx, { id: ch.id, status: "challenged", now: settleNow })).previous);
      candidateQueue.push({ key: `decision-challenged:${ch.id}:${pre.staged.gateInputsFingerprint.slice(0, 10)}`, topicId: wp.topicId, conversationId: wp.conversationId, projectId: wp.projectId, track: "unrequested", kind: "decision_revision", title: "过往建议依据发生变化", summary: safePost(ch.reason, 400) || "新证据影响了先前的判断假设，建议复核。", worthMentioningReason: safePost(ch.reason, 300), evidenceRefs: ch.refs, epistemic: "inferred", coverage: wp.coverage, coverageGapNote: wp.coverageGapNote, changesNextAction: true, timelyNow: true, lockScreenSafe: true, challengedDecisionBasisId: ch.id });
    }
    for (const rc of rawCandidates) {
      if (!isRecord(rc)) continue;
      const title = readNonEmptyString(rc.title, 160), summary = readNonEmptyString(rc.summary, 600);
      if (!title || !summary) continue;
      if (PSYCH_EVAL_RE.test(`${title} ${summary}`)) { rejectedItems.push({ kind: "side_effect", reason: "forbidden_personality_evaluation", detail: title }); continue; }
      const cov = validateCoverageHonesty(`${title} ${summary}`, wp.coverage);
      if (!cov.ok) { rejectedItems.push({ kind: "candidate", reason: `coverage_honesty_violation:${cov.violation}`, detail: title }); continue; }
      const ct = safePost(title, 160), cs = safePost(summary, 600);
      if (!ct || !cs) continue;
      candidateQueue.push({ key: readNonEmptyString(rc.key, 120) ?? `l1-cand:${continuityUid("c")}`, topicId: wp.topicId, conversationId: wp.conversationId, projectId: wp.projectId, track: rc.track === "requested" ? "requested" : "unrequested", kind: readNonEmptyString(rc.kind, 60), title: ct, summary: cs, worthMentioningReason: readNonEmptyString(rc.worthMentioningReason, 320), evidenceRefs: cleanRefs(rc.evidenceRefs), epistemic: rc.epistemic === "confirmed" ? "confirmed" : "inferred", coverage: wp.coverage, coverageGapNote: wp.coverageGapNote, changesNextAction: rc.changesNextAction === true, timelyNow: rc.timelyNow !== false, timeSensitive: rc.timeSensitive === true, deadlineAt: typeof rc.deadlineAt === "number" ? rc.deadlineAt : undefined, blockerKey: readNonEmptyString(rc.blockerKey, 120), asksToPauseBlocker: rc.asksToPauseBlocker === true, lockScreenSafe: rc.lockScreenSafe !== false, preferredDisposition: rc.preferredDisposition === "attach_next" ? "attach_next" : "deliver" });
    }
    const evaluatedCandidates: UnrequestedGateDecision[] = [];
    for (let i = 0; i < candidateQueue.length; i++) {
      evaluatedCandidates.push(await evaluateUnrequestedDeliveryGateInTx(tx, { ...candidateQueue[i]!, mode: input.mode, executeHandoff: input.executeHandoff, proactivePreferencesText: input.proactivePreferencesText, identityDir: input.identityDir, timezone: input.timezone, redact: input.redact, now: settleNow, telemetry: i === 0 ? { backend: input.backendLabel ?? "ambient-l1", modelId, coldStart: input.coldStart, latencyMs, totalTokens, costUSD } : undefined }));
    }
    if (!candidateQueue.length && (input.mode ?? tendingDoc.mode) === "shadow") {
      pushShadowLog(tendingDoc, { candidateKey: `quiet-pass:${wp.gateKey}`, backend: input.backendLabel ?? "ambient-l1", modelId, coldStart: input.coldStart, latencyMs, totalTokens, costUSD, track: "unrequested", wouldDeliver: false, wouldDisposition: "record", suppressionReason: "no_proactive_candidate", at: settleNow });
    }
    const holdWatermark = input.deferWatermarkCommitToBackstage === true && (safeProposals.some((p) => p.requiresBackstageReview) || challengedDecisionBases.length > 0);
    const watermarkCommitted = holdWatermark ? false : (await commitL0GateWatermarkInTx(tx, { gateKey: wp.gateKey, stageId: pre.staged.stageId, gateInputsFingerprint: pre.staged.gateInputsFingerprint, acceptedBy: "l1", now: settleNow })).committed;
    tendingDoc.revision++;
    return { status: "completed" as const, llmCalls: 1, gateInputsFingerprint: pre.staged.gateInputsFingerprint, stageId: pre.staged.stageId, watermarkCommitted, coverage: wp.coverage, coverageGapNote: wp.coverageGapNote, workPack: wp, extractedFacts: safeFacts, partialProposals: safeProposals, challengedDecisionBases, evaluatedCandidates, rejectedItems };
  }, ctx);
}

// --- 3. Shadow / Active 5-Gate Admission, Blocker Once, Right-Rail Filter & Dual-Chain `why` (§5.1–§5.2) ---
function pushShadowLog(doc: SubconsciousTendingDurableState, entry: Omit<SubconsciousShadowLogEntry, "id">): void {
  doc.shadowTelemetry = [...doc.shadowTelemetry, compact({ id: continuityUid("shd"), ...entry })].slice(-MAX_SHADOW);
}
export interface UnrequestedGateDecision { candidateKey: string; mode: SubconsciousRuntimeMode; track: ProactiveDeliveryTrack; allowedByGates: boolean; disturbedUser: boolean; shadowIntercepted: boolean; wouldDisposition: HandoffDisposition; finalDisposition: HandoffDisposition; suppressionReason?: string; coverage: SignalCoverage; coverageGapNote?: string; gates: ReadonlyArray<UnrequestedGateStepVerdict>; whyRecord: ProactiveWhyTraceRecord; handoffResult?: ExecuteWorkHandoffResult }
export async function evaluateUnrequestedDeliveryGateInTx(tx: Tx, candidate: SubconsciousDeliveryCandidateInput): Promise<UnrequestedGateDecision> {
  const now = candidate.now ?? Date.now(), { tendingDoc, continuityDoc, asstDoc, stateDoc, handoffDoc, deliveryDoc, personalDoc } = await loadTendingDocsInTx(tx);
  const mode = candidate.mode ?? tendingDoc.mode, track: ProactiveDeliveryTrack = candidate.track ?? "unrequested";
  const topicId = candidate.topicId?.trim() || "root", topic = stateDoc.topics?.[topicId], conversationId = candidate.conversationId ?? topic?.conversationId ?? 1;
  const projectId = candidate.projectId !== undefined ? candidate.projectId : (topic?.projectId ?? null);
  const terms = forgottenForScope(personalDoc, projectId), tz = candidate.timezone ?? asstDoc.quietHours?.timezone ?? "UTC", dayKey = formatDayKey(now, tz);
  const srcOff = Boolean(candidate.sourceApp && !candidate.sourceApp.startsWith("kulo:") && candidate.sourceApp !== "assistant" && !isAssistantAppActive(asstDoc, candidate.sourceApp));
  const coverage: SignalCoverage = candidate.coverage ?? (candidate.sourceApp ? assessSourceCoverage({ sourceApp: candidate.sourceApp }, asstDoc).coverage : "complete");
  const coverageGapNote = coverage === "complete" ? undefined : (candidate.coverageGapNote?.trim() || `当前来源信号覆盖度为 ${coverage}，可能存在外部未捕获进展。`);
  const covCheck = validateCoverageHonesty(`${candidate.title} ${candidate.summary} ${candidate.worthMentioningReason ?? ""}`, coverage);
  let rawPrefs = candidate.proactivePreferencesText;
  if (rawPrefs === undefined) {
    const dir = candidate.identityDir?.trim() || "";
    const pick = (dir ? readIdentityContext(dir).find((d) => d.file === PROACTIVE_PREFERENCES_FILE)?.text ?? getLatestProactivePreferencesDirectorySnapshot(dir)?.content : undefined) ?? continuityDoc.proactivePreferencesSnapshot ?? getLatestProactivePreferencesDirectorySnapshot()?.content ?? "";
    rawPrefs = isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, pick) ? "" : pick;
  }
  const prefEval = evaluateProactivePreferencesText(rawPrefs ? scrubText(rawPrefs, 16_000, terms, candidate.redact).text : "", { track, isCritical: candidate.isCritical, kind: candidate.kind, topicId, topicTitle: topic?.title, sourceApp: candidate.sourceApp, sender: candidate.sender, keywords: candidate.keywords, title: candidate.title, summary: candidate.summary, nowMs: now, timezone: tz });
  const inQuietHours = !candidate.isCritical && isWithinQuietHours(asstDoc.quietHours, now), gates: UnrequestedGateStepVerdict[] = [];
  let suppressionReason: string | undefined = srcOff ? `connector_disabled:${candidate.sourceApp}` : covCheck.ok ? undefined : `coverage_honesty_violation:${covCheck.violation}`;
  let quotaSnapshot: ProactiveDeliveryChain["quotaSnapshot"];
  if (track === "unrequested") {
    const g1 = Boolean(candidate.changesNextAction === true && covCheck.ok && !srcOff);
    gates.push({ gate: "changes_next_action", passed: g1, detail: g1 ? "changes_user_next_step" : (suppressionReason ?? "no_action_change") });
    const g2 = Boolean(candidate.timelyNow !== false && (candidate.deadlineAt === undefined || now < candidate.deadlineAt));
    gates.push({ gate: "timely_now", passed: g2, detail: g2 ? "on_time" : "too_late_or_untimely" });
    const sitKey = candidate.situationKey ?? candidate.key, digested = !candidate.supersedesDigested && isMaintenanceRecordDigested(handoffDoc, candidate.key);
    const recentDup = !candidate.supersedesDigested && Object.values(deliveryDoc.records).some((r) => r.reviewOutcome !== "cancelled" && (r.deliveryStatus === "published" || r.deliveryStatus === "owed") && (r.situationKey === sitKey || r.wakeId === candidate.key) && now - r.updatedAt < DEDUPE_MS);
    gates.push({ gate: "novel_info", passed: !digested && !recentDup, detail: digested ? "already_in_maintenance_log" : recentDup ? "recently_reminded" : "novel" });
    const bKey = candidate.blockerKey?.trim(), isBlockerPrompt = Boolean(bKey && candidate.asksToPauseBlocker !== false), prevBlocker = isBlockerPrompt && bKey ? tendingDoc.blockerPromptedByKey[bKey] : undefined;
    if (isBlockerPrompt && bKey) {
      gates.push({ gate: "blocker_once", passed: !prevBlocker, detail: !prevBlocker ? "first_blocker_prompt" : "blocker_pause_already_prompted" });
      if (prevBlocker) { prevBlocker.lastSeenAt = now; prevBlocker.suppressedCount++; }
    }
    const combined = `${candidate.title}\n${candidate.summary}`;
    const g4 = !(candidate.privateHealth || candidate.privateContext || candidate.lockScreenSafe === false || (candidate.sourceApp && isHealthAppId(candidate.sourceApp)) || P.isSensitiveNotificationPayload({ appId: candidate.sourceApp ?? "kulo", title: candidate.title, body: candidate.summary }) || hasForgotten(combined, terms) || P.redactSecrets(P.redactSensitiveText(combined)) !== combined);
    gates.push({ gate: "lock_screen_safe", passed: g4, detail: g4 ? "safe" : "lock_screen_privacy_risk" });
    const g5 = prefEval.allowed && !inQuietHours;
    gates.push({ gate: "proactive_preferences", passed: g5, detail: !prefEval.allowed ? (prefEval.reason ?? prefEval.action) : inQuietHours ? "quiet_hours" : "allowed" });
    const bucket = tendingDoc.dailyQuota[dayKey] ??= { dayKey, normalCount: 0, timeSensitiveCount: 0, deliveredKeys: [], shadowNormalCount: 0, shadowTimeSensitiveCount: 0 };
    const ts = candidate.timeSensitive === true, limit = ts ? MAX_DAILY_UNREQUESTED_TIME_SENSITIVE : MAX_DAILY_UNREQUESTED_NORMAL;
    const usedBefore = mode === "shadow" ? (ts ? bucket.shadowTimeSensitiveCount : bucket.shadowNormalCount) : (ts ? bucket.timeSensitiveCount : bucket.normalCount);
    const wantsDeliver = (candidate.preferredDisposition ?? "deliver") === "deliver", gQuota = !wantsDeliver || usedBefore < limit;
    quotaSnapshot = { dayKey, timeSensitive: ts, usedBefore, limit, exempt: false };
    gates.push({ gate: "daily_quota", passed: gQuota, detail: gQuota ? `${usedBefore}/${limit}` : (ts ? "daily_time_sensitive_quota_exceeded" : "daily_normal_quota_exceeded") });
    if (!gates.every((g) => g.passed)) {
      const failed = gates.find((g) => !g.passed); suppressionReason ??= failed?.detail ?? failed?.gate ?? "gate_rejected";
    } else {
      if (isBlockerPrompt && bKey) tendingDoc.blockerPromptedByKey[bKey] = { blockerKey: bKey, firstPromptedAt: now, lastSeenAt: now, promptCount: 1, suppressedCount: 0 };
      if (wantsDeliver) {
        if (mode === "shadow") { if (ts) bucket.shadowTimeSensitiveCount++; else bucket.shadowNormalCount++; }
        else { if (ts) bucket.timeSensitiveCount++; else bucket.normalCount++; bucket.deliveredKeys = [...bucket.deliveredKeys, candidate.key].slice(-16); }
      }
    }
  } else {
    quotaSnapshot = { dayKey, timeSensitive: Boolean(candidate.timeSensitive), usedBefore: 0, limit: 0, exempt: true };
    const ok = !srcOff && prefEval.allowed && !(inQuietHours && asstDoc.quietHours?.allowWatchRules !== true);
    gates.push({ gate: "proactive_preferences", passed: ok, detail: srcOff ? `connector_disabled:${candidate.sourceApp}` : ok ? "requested_exempt_quota" : "quiet_hours_deferred" });
    if (!ok) suppressionReason ??= "quiet_hours_deferred";
  }
  const allowedByGates = !suppressionReason, preferred: HandoffDisposition = candidate.preferredDisposition ?? "deliver";
  const wouldDisposition: HandoffDisposition = allowedByGates ? preferred : "record", shadowIntercepted = allowedByGates && mode === "shadow";
  const finalDisposition: HandoffDisposition = shadowIntercepted ? "record" : wouldDisposition, disturbedUser = finalDisposition === "deliver";
  const safeTitle = scrubText(candidate.title, 160, terms, candidate.redact).text || "主动提醒", baseSum = scrubText(candidate.summary, 600, terms, candidate.redact).text || safeTitle;
  const safeSummary = coverage !== "complete" && coverageGapNote && !baseSum.includes(coverageGapNote) ? `${baseSum}（注：${coverageGapNote}）`.slice(0, 760) : baseSum;
  const safeReason = scrubText(candidate.worthMentioningReason ?? candidate.summary, 360, terms, candidate.redact).text || safeTitle;
  const handoffResult = candidate.executeHandoff && finalDisposition !== "record"
    ? await executeWorkHandoffInTx(tx, { disposition: finalDisposition, key: candidate.key, topicId, conversationId, title: safeTitle, summary: safeSummary, why: safeReason, track, requested: track === "requested", isCritical: candidate.isCritical, situationId: candidate.situationId, situationKey: candidate.situationKey, sourceApp: candidate.sourceApp, sourceLabel: candidate.sourceLabel, supersedesDigested: candidate.supersedesDigested, redact: candidate.redact, now })
    : undefined;
  if (mode === "shadow" || candidate.telemetry) {
    pushShadowLog(tendingDoc, { candidateKey: candidate.key, backend: candidate.telemetry?.backend ?? "subconscious-gate", modelId: candidate.telemetry?.modelId, coldStart: candidate.telemetry?.coldStart, latencyMs: candidate.telemetry?.latencyMs ?? 0, inputTokens: candidate.telemetry?.inputTokens, outputTokens: candidate.telemetry?.outputTokens, totalTokens: candidate.telemetry?.totalTokens, costUSD: candidate.telemetry?.costUSD, track, wouldDeliver: wouldDisposition === "deliver", wouldDisposition, suppressionReason, preservedOwedObligation: track === "requested", at: now });
  }
  const deliveryKey = handoffResult?.deliveryRecord?.key, publicationRef = handoffResult?.deliveryRecord?.publicationRef;
  const whyRecord: ProactiveWhyTraceRecord = compact({
    candidateKey: candidate.key, deliveryKey, publicationRef, topicId, conversationId, projectId, track, title: safeTitle, summary: safeSummary,
    evidenceChain: compact({ worthMentioningReason: safeReason, evidenceRefs: [...new Set((candidate.evidenceRefs ?? []).map((r) => r.trim()).filter(Boolean))], epistemic: candidate.epistemic, coverage, coverageGapNote, challengedDecisionBasisId: candidate.challengedDecisionBasisId, capturedAt: now }),
    deliveryChain: compact({ mode, track, gates, quotaSnapshot, suppressed: !allowedByGates, suppressionReason, shadowIntercepted, wouldDisposition, finalDisposition, deliveryKey, publicationRef, decidedAt: now }),
    createdAt: tendingDoc.whyRecords[candidate.key]?.createdAt ?? now, updatedAt: now,
  });
  tendingDoc.whyRecords[candidate.key] = whyRecord; pruneMap(tendingDoc.whyRecords, MAX_WHY, (v) => v.updatedAt); tendingDoc.revision++;
  return compact({ candidateKey: candidate.key, mode, track, allowedByGates, disturbedUser, shadowIntercepted, wouldDisposition, finalDisposition, suppressionReason, coverage, coverageGapNote, gates, whyRecord: clone(whyRecord), handoffResult });
}
export async function clearBlockerPromptedInTx(tx: Tx, blockerKey: string): Promise<boolean> {
  const doc = await tx.doc(SubconsciousTendingDoc); ensureSubconsciousTendingState(doc);
  const k = blockerKey.trim(); if (!k || !doc.blockerPromptedByKey[k]) return false;
  delete doc.blockerPromptedByKey[k]; doc.revision++; return true;
}
export type RightRailCandidateInput = P.AssistantItemView & { category?: "security" | "system_fault" | "auth_expired" | "unanalyzed_fallback" | string; isCriticalSecurity?: boolean; isSystemFault?: boolean; isAuthExpired?: boolean; isUnanalyzedFallback?: boolean };
export function filterRightRailCandidates<T extends RightRailCandidateInput>(items: readonly T[], opts?: { now?: number }): T[] {
  const now = opts?.now ?? Date.now(), decisions: T[] = [], deduped = new Map<string, T>();
  for (const item of items) {
    if (P.isAssistantItemExpired(item, now)) continue;
    if (P.isAssistantDecisionItem(item)) { decisions.push(item); continue; }
    const text = `${item.title}\n${item.summary}\n${item.pendingAction?.lastError ?? ""}`;
    const cls = item.isCriticalSecurity || item.isSystemFault || item.category === "security" || item.category === "system_fault" || (item.sourceApp === "home-assistant" && item.kind === "alert") || (item.kind === "alert" && FAULT_RE.test(text)) ? "fault"
      : item.isAuthExpired || item.category === "auth_expired" || AUTH_EXP_RE.test(text) ? "auth"
      : item.isUnanalyzedFallback || item.category === "unanalyzed_fallback" || (item.rulesOnly === true && item.kind === "alert") || FALLBACK_RE.test(text) ? "fallback" : null;
    if (!cls) continue;
    const norm = item.title.trim().toLowerCase().replace(/\s+/g, " "), dKey = `${cls}:${item.sourceApp.trim().toLowerCase()}:${item.situationId || norm}:${norm}`;
    const prev = deduped.get(dKey);
    if (!prev || item.updatedAt > prev.updatedAt || (item.updatedAt === prev.updatedAt && item.revision > prev.revision)) deduped.set(dKey, item);
  }
  return [...decisions, ...deduped.values()].sort(P.compareAssistantItems);
}
export interface ExplainProactiveWhyQuery { candidateKey?: string; deliveryKey?: string; publicationRef?: string; topicId?: string; conversationId?: number; projectId?: string | null; redact?: (text: string) => string }
export interface ProactiveWhyExplanation { found: boolean; record?: ProactiveWhyTraceRecord; explanationText: string }
export async function explainProactiveWhyInTx(tx: Tx, query: ExplainProactiveWhyQuery): Promise<ProactiveWhyExplanation> {
  const { tendingDoc, stateDoc, personalDoc } = await loadTendingDocsInTx(tx);
  const matched = Object.values(tendingDoc.whyRecords).sort((a, b) => b.updatedAt - a.updatedAt).find((r) =>
    (!query.topicId || r.topicId === query.topicId) && (query.conversationId === undefined || r.conversationId === query.conversationId) && (query.projectId === undefined || (r.projectId ?? null) === query.projectId)
    && (query.candidateKey ? r.candidateKey === query.candidateKey : query.deliveryKey ? r.deliveryKey === query.deliveryKey : query.publicationRef ? r.publicationRef === query.publicationRef : true));
  if (!matched) return { found: false, explanationText: "我没有查到这条提醒对应的后台判断记录，因此不做猜测解释。" };
  const pid = query.projectId !== undefined ? query.projectId : (matched.projectId ?? stateDoc.topics?.[matched.topicId]?.projectId ?? null);
  const terms = forgottenForScope(personalDoc, pid), clean = (s: string, max: number) => scrubText(s, max, terms, query.redact).text;
  const reason = clean(matched.evidenceChain.worthMentioningReason, 320) || "与当前正在跟进的事项直接相关";
  const gap = matched.evidenceChain.coverage !== "complete" ? (clean(matched.evidenceChain.coverageGapNote ?? "", 240) || "部分外部来源视野不完整") : undefined;
  const refCount = matched.evidenceChain.evidenceRefs.length, trackLabel = matched.track === "requested" ? "这是你此前明确交办或设置关注的事项" : "这属于可能影响你下一步安排的动态";
  const delivDesc = matched.deliveryChain.shadowIntercepted ? "当前处于静默校准期，因此仅在后台记录判断而未打扰你"
    : matched.deliveryChain.suppressed ? `当时因未通过免打扰或频次筛选（${matched.deliveryChain.suppressionReason ?? "已抑制"}）未主动推送`
    : matched.deliveryChain.finalDisposition === "attach_next" ? "已暂存为顺带提示，仅在你聊到相关话题时补充" : "确认来得及处理、无锁屏隐私风险且在每日提醒配额内后才向你发出";
  const explanationText = [`${trackLabel}：${reason}${refCount ? `（依据 ${refCount} 条增量记录核对）` : ""}。`, gap ? `需要如实说明的是：${gap}。` : "", `在投递环节，${delivDesc}。`].filter(Boolean).join("");
  const record: ProactiveWhyTraceRecord = { ...clone(matched), title: clean(matched.title, 160) || "已脱敏提醒", summary: clean(matched.summary, 600) || "已按隐私或遗忘规则脱敏", evidenceChain: { ...clone(matched.evidenceChain), worthMentioningReason: reason, ...(gap ? { coverageGapNote: gap } : {}) } };
  return { found: true, record, explanationText };
}
export function summarizeShadowCalibration(doc: Readonly<SubconsciousTendingDurableState> | undefined) {
  const logs = doc?.shadowTelemetry ?? [], byBackend: Record<string, { runs: number; coldRuns: number; sumMs: number; totalTokens: number; totalCostUSD: number }> = {};
  let wouldDeliverCount = 0, obligationPreservedCount = 0;
  for (const e of logs) {
    if (e.wouldDeliver) wouldDeliverCount++; if (e.preservedOwedObligation) obligationPreservedCount++;
    const b = byBackend[e.backend] ??= { runs: 0, coldRuns: 0, sumMs: 0, totalTokens: 0, totalCostUSD: 0 };
    b.runs++; if (e.coldStart) b.coldRuns++; b.sumMs += e.latencyMs; b.totalTokens += e.totalTokens ?? 0; b.totalCostUSD += e.costUSD ?? 0;
  }
  return { totalRuns: logs.length, wouldDeliverCount, obligationPreservedCount, byBackend: Object.fromEntries(Object.entries(byBackend).map(([k, v]) => [k, { runs: v.runs, coldRuns: v.coldRuns, avgLatencyMs: v.runs ? Math.round(v.sumMs / v.runs) : 0, totalTokens: v.totalTokens, totalCostUSD: Number(v.totalCostUSD.toFixed(6)) }])) };
}
