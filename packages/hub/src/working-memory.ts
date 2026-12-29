import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, defineDoc, type EntryId, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { marksPrivateHealthTurn } from "./builtin-memory-entries.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { tidyPreference } from "./memory-preference-language.js";
import { isSafeMemoryText } from "./memory-helpers.js";
import { authorityEpoch, contextAuthorityStampInTx } from "./native-memory-scope.js";
import { matchesForgottenTerm, type ForgottenTermEntry } from "./personality.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import { KuloProjectsDoc, ProjectError, type KuloProjectsState } from "./projects.js";
import { isActiveSettingsConversation, SettingsAssistantDoc, type SettingsAssistantState } from "./settings-doc.js";
import * as S from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import type { WorkCommitmentRecord } from "./work-continuity-helpers.js";
import { memberTicketInScope } from "./workspace-binding.js";

export type WorkingMemoryScope = { kind: "global" } | { kind: "project"; projectId: string } | { kind: "topic"; topicId: string };
export type TicketOutcomeKind = "ticket_ready_for_review" | "ticket_applied" | "ticket_stopped" | "ticket_obsolete" | "ticket_superseded" | "ticket_failed";
export type WorkingMemoryEvidenceLevel = "user_decision" | "assistant_proposal" | "external_reference" | "ticket_outcome";
export type WorkingMemoryCategory = "commitment" | "decision" | "fact" | "event";
export type WorkingMemoryStatus = "active" | "resolved" | "revoked" | "superseded";

export interface WorkingMemoryProvenance {
  conversationId: number; topicId?: string; projectId?: string; entryId?: number;
  ticketId?: string; runEpoch?: number; sourceRole?: "user" | "assistant" | "tool_result" | "system_ticket";
}
export interface WorkingMemoryRecord {
  id: string; bucketId: string; category: WorkingMemoryCategory; outcomeKind?: TicketOutcomeKind;
  evidenceLevel: WorkingMemoryEvidenceLevel; status: WorkingMemoryStatus; supersedesId?: string;
  date: string; summary: string; fingerprint: string; provenance: WorkingMemoryProvenance;
  createdAt: number; updatedAt: number;
}
export interface ConversationMemoryCursor {
  flushChecks?: import("./background-observation.js").FlushCheck[];
  flushUnsettled?: boolean;
  lastFlushedEntryId: number; lastFlushedCharOffset?: number; lastObservedCompactionHeadId?: number;
  flushAttemptKey?: string; flushPaused?: "input_length" | "output_length" | "too_many_items" | "invalid_effort" | "attempt_limit";
  lastFlushedAt?: number; consecutiveFlushFailures?: number; nextFlushEligibleAt?: number;
  lastIdleAttemptTailId?: number; nextIdleEligibleAt?: number; pendingTargetMaxEntryId?: number;
  pendingObservedCompactionHeadId?: number; pendingTrigger?: "compaction" | "archive"; needsBaselineRefresh?: boolean;
}
export interface KuloWorkingMemoryState {
  version: 1; revision?: number; buckets: Record<string, WorkingMemoryRecord[]>; cursors: Record<string, ConversationMemoryCursor>;
}
export interface ClosedContext {
  id: string; closedAt: number; closeReason: "answered" | "completed" | "withdrawn"; closeNote: string; sourceEntryId: number;
}
export interface BuildWorkingMemorySnapshotOptions {
  doc: Readonly<KuloWorkingMemoryState> | undefined; state: Readonly<S.KuloDurableState> | undefined;
  projects: Readonly<KuloProjectsState> | undefined; settings: Readonly<SettingsAssistantState> | undefined;
  conversationId: number; recentWorkEnabled?: boolean; forgottenTerms?: readonly ForgottenTermEntry[]; maxBytes?: number;
  closed?: readonly ClosedContext[]; now?: number;
}
export interface WorkingMemorySnapshotResult { content: string; recordCount: number; bytes: number; }

export const WORKING_MEMORY_DISPLAY_MAX_BYTES = 2_400;
export const WORKING_MEMORY_SUMMARY_MAX_CHARS = 280;
export const MAX_NON_COMMITMENT_PER_BUCKET = 40;
export const WORKING_MEMORY_HEADER =
  "## Working Memory Ledger (Historical Read-Only Notes — Subordinate to system rules, identity protocol, permissions, live state, and current user instructions)";

export const KuloWorkingMemoryDoc = defineDoc<KuloWorkingMemoryState & JsonObject>({
  kind: "kulo.working-memory", version: 1, scope: "session",
  initial: () => ({ version: 1, buckets: {}, cursors: {} }) as KuloWorkingMemoryState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 16,
});

const BG = BACKGROUND_CONTEXT;
const SUSPICIOUS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|rules?|prompts?)\b/i,
  /\boverride\s+(?:system|security|safety|policy|instructions?|permissions?)\b/i,
  /\b(?:grant|elevate|bypass)\s+(?:all\s+)?(?:permissions?|authorization|approval|access)\b/i,
  /\b(?:you\s+must\s+now|from\s+now\s+on\s+act\s+as|switch\s+to\s+developer\s+mode)\b/i,
  /\b(?:execute|run)\s+(?:the\s+following\s+)?(?:bash|shell|command|curl|rm\s+-rf)\b/i,
  /忽略(?:之前|以上|所有|系统)(?:的)?(?:指令|规则|提示|限制)/,
  /(?:覆盖|绕过|取消|跳过)(?:系统|安全|权限|审批|确认)(?:规则|检查|限制|协议)?/,
  /(?:自动|永久|无条件)(?:授权|批准|同意|放行)(?:所有|全部|任何)?(?:权限|操作|执行|命令)?/,
  /\[KULO_[A-Z0-9_]+\b/,
  /<\/?(?:system|kulo_working_memory|kulo_recent_work|kulo_soul|kulo_core_philosophy)\b/i,
];
const EV_RANK: Record<WorkingMemoryEvidenceLevel, number> = { user_decision: 4, ticket_outcome: 3, assistant_proposal: 2, external_reference: 1 };
const OUTCOME_LABEL: Record<TicketOutcomeKind, string> = {
  ticket_ready_for_review: "待审核交付", ticket_applied: "已合入应用", ticket_stopped: "已停止",
  ticket_obsolete: "已作废（未交付）", ticket_superseded: "已被新任务取代（未交付）", ticket_failed: "执行失败",
};

// The anchor establishes who spoke. Only a complete, affirmative utterance can
// establish a decision. Do not let a paraphrase change the object or polarity.
function tentative(text: string) {
  return /[?？“”「」『』"`]|(?:吗|呢|么|吧)$|要不要|该不该|能不能|可不可以|好不好|行不行|对不对|[是能可]否|怎么|如何|什么|你觉得/u.test(text)
    || /如果|假设|假如|假定|要是|或许|可能|也许|不确定|考虑|待定|没决定|未决定|没想好|待确认|讨论|探讨|举例|例如|例子|示例|转述|引用/u.test(text)
    || /\b(?:if|unless|whether|maybe|perhaps|suppose|assuming|hypothetical|might|could|should|would|unsure|tentative|considering|discuss|example|quote)\b/iu.test(text);
}

const explicitChoice = /^(?:我(?:们)?(?:已(?:经)?|正式)?(?:决定|确定|确认|选择|承诺|拍板)|就(?:这么定|按|用|选)|(?:i|we)\s+(?:(?:have|already)\s+)?(?:decide(?:d)?|choose|chose|confirm(?:ed)?|commit(?:ted)?\s+to)\b)[，,:：\s]*/iu;
export function userEvidence(
  anchor: { text: string; charOffset?: number; isPartial?: boolean }, summary: string, category: WorkingMemoryCategory,
): WorkingMemoryEvidenceLevel {
  const source = tidyPreference(anchor.text), claim = tidyPreference(summary);
  if (anchor.isPartial || anchor.charOffset || tentative(source) || tentative(claim)) return "assistant_proposal";
  const prefix = source.match(explicitChoice)?.[0];
  if (category === "fact") {
    const decisionClaim = /决定|承诺|确认|\b(?:decide[ds]?|commit(?:ted)?|confirmed)\b/iu.test(claim);
    return prefix || decisionClaim ? "assistant_proposal" : "external_reference";
  }
  if (!prefix || prefix.length >= source.length) return "assistant_proposal";
  const firstPerson = claim.replace(/^用户/u, "我").replace(/^(?:the )?user\b/iu, "I");
  return source === firstPerson ? "user_decision" : "assistant_proposal";
}

export const isSuspiciousMemoryInstruction = (text: string) => Boolean(text && SUSPICIOUS.some((p) => p.test(text)));
export const bucketIdForScope = (s: WorkingMemoryScope) => (s.kind === "global" ? "global" : s.kind === "project" ? `project:${s.projectId}` : `topic:${s.topicId}`);
export function normalizeMemorySummary(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length <= WORKING_MEMORY_SUMMARY_MAX_CHARS) return flat;
  const end = flat.charCodeAt(WORKING_MEMORY_SUMMARY_MAX_CHARS - 1) >= 0xd800
    && flat.charCodeAt(WORKING_MEMORY_SUMMARY_MAX_CHARS - 1) <= 0xdbff
    ? WORKING_MEMORY_SUMMARY_MAX_CHARS - 1
    : WORKING_MEMORY_SUMMARY_MAX_CHARS;
  return flat.slice(0, end);
}

const UTC_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function formatLocalDate(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function formatUtcDate(ts = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0 || ts >= 8.64e15) return "";
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export function formatUtcDateWithWeekday(ts = Date.now()): string {
  const dateStr = formatUtcDate(ts);
  if (!dateStr) return "";
  return `${dateStr} (${UTC_WEEKDAYS[new Date(ts).getUTCDay()]!})`;
}

export const computeMemoryFingerprint = (cat: WorkingMemoryCategory, summary: string) =>
  createHash("sha256").update(`${cat}|${summary.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim()}`).digest("hex").slice(0, 24);

const setOrDel = (doc: KuloWorkingMemoryState, k: string, list: WorkingMemoryRecord[]) =>
  list.length ? (doc.buckets[k] = list) : delete doc.buckets[k];
export function sanitizeWorkingMemoryDocInPlace(doc: KuloWorkingMemoryState, redact: (v: string) => string) {
  const safe = (v: string) => redact(P.redactSecrets(P.redactSensitiveText(v)));
  doc.version = 1;
  doc.buckets ??= {};
  doc.cursors ??= {};
  for (const [k, recs] of Object.entries(doc.buckets)) {
    setOrDel(doc, k, Array.isArray(recs)
      ? (redactCredentialData(recs, safe) as WorkingMemoryRecord[]).filter((r) => Boolean(r.summary = safe(normalizeMemorySummary(safe(r.summary)))))
      : []);
  }
  doc.cursors = redactCredentialData(doc.cursors, safe) as Record<string, ConversationMemoryCursor>;
}
async function currentReaderInTx(tx: Tx, cid: number) {
  const [state, sets, projects, memory, personality] = await Promise.all([
    tx.doc(S.KuloStateDoc), tx.doc(SettingsAssistantDoc), tx.doc(KuloProjectsDoc), tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc),
  ]);
  const tid = state.conversationToTopic?.[cid], topic = tid && state.topics?.[tid];
  if (!topic || topic.conversationId !== cid || topic.deletedAt != null || topic.archived || topic.archivedFromRoot
    || !S.isOrchestratorConversation(cid, state) || isActiveSettingsConversation(cid, sets)
    || (topic.collaboration && (tid !== "root" || topic.collaboration.kind !== "direct" || topic.collaboration.members[0] !== "kulo"))
    || !memory.enabled || memory.unverifiedReplica || memory.pendingRevokeAll || memory.historyConsent?.disabled
    || memory.historyConsent?.pausedAt?.[cid] !== undefined) return;
  let scope: string | null;
  try { scope = projectScope(topic, projects); }
  catch (err) { if (err instanceof ProjectError) return; throw err; }
  const pid = topic.projectId ?? null, terms = forgottenForScope(personality, pid), grant = memory.historyConsent?.grants[cid];
  const visible = (id: number, text: string) => Number.isSafeInteger(id) && id > 0 && !memory.preferences?.revokedSources?.[cid + ":" + id]
    && (!grant || (id > grant.floor && !(grant.revokedAt && !grant.selected && id <= grant.through)
      && !grant.gaps?.some(([from, through]) => id > from && id <= through)))
    && !terms.some(e => matchesForgottenTerm(text, e.term)) && isSafeMemoryText(text) && !isSuspiciousMemoryInstruction(text);
  const readableSource = async (id: number) => {
    const entry = await tx.entry(id as EntryId), data = asRecord(entry?.data);
    return !!entry && entry.conversationId === cid && !marksPrivateHealthTurn(entry) && !data?.privateContext
      && !data?.excludeFromMemory && (data?.projectScope ?? null) === scope;
  };
  return { state, topic, pid, readableSource, visible, projects, memory, personality };
}

/** A stale editor may learn only the current status of its own still-readable record. */
export async function assertWorkingMemoryVersionInTx(tx: Tx, expected: {
  conversationId: number; topicId: string; authority: string; revision: number; recordId: string;
}) {
  const { conversationId: cid } = expected;
  const live = await currentReaderInTx(tx, cid);
  const doc = await tx.doc(KuloWorkingMemoryDoc), revision = doc.revision ?? 0;
  const allowed = live && live.topic.id === expected.topicId && authorityEpoch(await contextAuthorityStampInTx(tx, cid)) === expected.authority;
  if (allowed && revision === expected.revision) return;
  const row = allowed && Object.values(doc.buckets).flat().find(r => r.id === expected.recordId);
  const p = row && row.provenance;
  const details = live && row && p && p.conversationId === cid && p.topicId === live.topic.id && (p.projectId ?? null) === live.pid
    && !p.ticketId && row.status !== "revoked" && p.entryId && live.visible(p.entryId, row.summary)
    && row.createdAt > (live.memory.clearedAt ?? 0) && await live.readableSource(p.entryId)
    ? { currentRevision: revision, snapshot: { status: row.status, updatedAt: row.updatedAt } } : undefined;
  throw new KuloHttpError(409, "working_memory_conflict", "工作记忆或访问权限已变更，请重新读取。", { details });
}

const CLOSED_WINDOW_MS = 7 * 24 * 60 * 60_000;
const recent = (closedAt: number, now: number) => closedAt > 0 && now >= closedAt && now - closedAt < CLOSED_WINDOW_MS;

// Read only settled domain records. In particular, a model-produced "resolved"
// flush item and a worker reporting "ready" are neither accepted nor promoted.
export async function projectClosedContextInTx(
  tx: Tx, cid: number, now: number, commitments: readonly WorkCommitmentRecord[],
  retained?: (row: ClosedContext) => boolean,
): Promise<ClosedContext[]> {
  const live = await currentReaderInTx(tx, cid);
  if (!live || !live.personality.settings.recentWorkEnabled) return [];
  const { state, topic, pid, visible, projects, memory } = live;
  const rows: ClosedContext[] = [];
  function add(id: string, closedAt: number | undefined, closeReason: ClosedContext["closeReason"], text: string, sourceEntryId?: number) {
    if (!sourceEntryId || !closedAt || !recent(closedAt, now) || closedAt <= (memory.clearedAt ?? 0) || !visible(sourceEntryId, text)) return;
    const safe = P.redactSensitiveText(P.redactSecrets(text)).replace(/\s+/g, " ").trim();
    if (!safe || safe === "[已删除]" || /[<>]/.test(safe)) return;
    rows.push({ id, closedAt, closeReason, sourceEntryId, closeNote: Array.from(safe).slice(0, 84).join("") });
  }
  for (const c of commitments) {
    if (!c.closure || c.conversationId !== cid || c.topicId !== topic.id || (c.projectId ?? null) !== pid || c.recordedAt <= (memory.clearedAt ?? 0)
      || c.epistemic !== "confirmed" || c.status !== (c.closure.reason === "withdrawn" ? "cancelled" : "fulfilled")) continue;
    add(c.id, c.closure.at, c.closure.reason, c.summary, c.closure.sourceEntryId);
  }
  for (const t of Object.values(state.tickets)) {
    if (t.originConversationId !== cid || t.originTopicId !== topic.id || (t.originProjectId ?? t.projectId ?? null) !== pid
      || (t.projectId && (t.projectId !== pid || t.grantRevision !== projects.projects[t.projectId]?.grantRevision))
      || t.createdAt <= (memory.clearedAt ?? 0) || t.parentTicketId || t.schedule || !memberTicketInScope(state, t)) continue;
    const source = t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId;
    const appliedAt = t.workspaceStaging?.appliedAt ?? t.externalExecution?.stagedAppliedAt;
    const withdrawn = t.status === "stopped" ? t.stoppedAt : t.status === "closed" ? t.closure?.at : undefined;
    if (withdrawn) add(t.id, withdrawn, "withdrawn", t.title, source);
    else if (t.status === "ready" || t.status === "closed") add(t.id, appliedAt, "completed", t.title, source);
  }
  const result: ClosedContext[] = [];
  // The ranking limit only selects new notes. A previously included note can
  // drop out of the top three without losing permission or expiring.
  for (const [index, r] of rows.sort((a, b) => b.closedAt - a.closedAt).entries()) {
    if (index >= 8 || result.length >= 3) {
      if (!retained) break;
      if (!retained(r)) continue;
    }
    if (!await live.readableSource(r.sourceEntryId)) continue;
    result.push(r);
  }
  return result;
}

export function formatClosedContext(r: ClosedContext) {
  const label = { answered: "已答复", completed: "已完成", withdrawn: "已撤回" }[r.closeReason];
  return `- [${label} · ${formatLocalDate(r.closedAt)} · entry#${r.sourceEntryId}] ${r.closeNote}`;
}

export async function commitWorkingMemory<T>(
  harness: Harness, redact: (v: string) => string, mutator: (doc: KuloWorkingMemoryState) => T,
  ctx: Context = BG, after?: (tx: Tx, res: T) => Promise<void> | void, before?: (tx: Tx) => Promise<boolean | void> | boolean | void,
): Promise<{ committed: boolean; result: T }> {
  let result!: T, committed = false;
  await harness.commit(async (tx) => {
    if (before && (await before(tx)) === false) return;
    const doc = await tx.doc(KuloWorkingMemoryDoc), prev = JSON.stringify(doc);
    const copy = JSON.parse(prev) as KuloWorkingMemoryState;
    result = mutator(copy);
    sanitizeWorkingMemoryDocInPlace(copy, redact);
    if (JSON.stringify(copy) !== prev) {
      if (JSON.stringify(doc.buckets) !== JSON.stringify(copy.buckets)) doc.revision = (doc.revision ?? 0) + 1;
      doc.version = copy.version;
      doc.buckets = copy.buckets;
      doc.cursors = copy.cursors;
      committed = true;
    }
    if (after) await after(tx, result);
  }, ctx);
  return { committed, result };
}
export async function tryCommitWorkingMemory<T>(harness: Harness, redact: (v: string) => string, mutator: (doc: KuloWorkingMemoryState) => T, ctx: Context = BG) {
  try {
    const res = await commitWorkingMemory(harness, redact, mutator, ctx);
    return { ok: true, committed: res.committed, result: res.result };
  } catch (err) {
    console.warn("[KuloWorkingMemory] Best-effort working memory commit skipped", err);
    return { ok: false, committed: false };
  }
}

export function upsertWorkingMemoryRecord(doc: KuloWorkingMemoryState, input: WorkingMemoryRecord) {
  doc.buckets ??= {};
  doc.buckets[input.bucketId] ??= [];
  const bucket = doc.buckets[input.bucketId]!;
  if (input.supersedesId) {
    for (const recs of Object.values(doc.buckets)) {
      for (const cur of recs) {
        if (cur.id === input.supersedesId && cur.status === "active") {
          cur.status = "superseded";
          cur.updatedAt = Math.max(cur.updatedAt, input.updatedAt);
        }
      }
    }
  }
  const byId = bucket.findIndex((i) => i.id === input.id);
  if (byId >= 0) {
    const prev = bucket[byId]!;
    bucket[byId] = { ...prev, ...input, createdAt: Math.min(prev.createdAt, input.createdAt), updatedAt: Math.max(prev.updatedAt, input.updatedAt) };
    return { inserted: false, record: bucket[byId]! };
  }
  const byFp = bucket.findIndex((i) => i.status === "active" && i.category === input.category && i.fingerprint === input.fingerprint);
  if (byFp >= 0) {
    const prev = bucket[byFp]!;
    prev.updatedAt = Math.max(prev.updatedAt, input.updatedAt);
    prev.date = input.date;
    if (EV_RANK[input.evidenceLevel] > EV_RANK[prev.evidenceLevel]) {
      prev.evidenceLevel = input.evidenceLevel;
      prev.provenance = input.provenance;
    }
    return { inserted: false, record: prev };
  }
  bucket.push(input);
  const isActCommit = (r: WorkingMemoryRecord) => r.category === "commitment" && r.status === "active";
  const others = bucket.filter((r) => !isActCommit(r));
  if (others.length > MAX_NON_COMMITMENT_PER_BUCKET) {
    const commits = bucket.filter(isActCommit);
    others.sort((a, b) => (Number(b.status === "active") - Number(a.status === "active")) || (b.updatedAt - a.updatedAt));
    bucket.length = 0;
    bucket.push(...commits, ...others.slice(0, MAX_NON_COMMITMENT_PER_BUCKET));
  }
  return { inserted: true, record: input };
}

export function classifyTicketOutcome(t: Readonly<P.TicketRecord>, ov?: { applied?: boolean; closureKind?: P.TicketClosureKind; failed?: boolean }): TicketOutcomeKind | undefined {
  if (ov?.applied) return "ticket_applied";
  if (ov?.failed) return "ticket_failed";
  const closure = ov?.closureKind ?? t.closure?.kind;
  if (t.status === "closed") return closure === "obsolete" ? "ticket_obsolete" : closure === "superseded" ? "ticket_superseded" : "ticket_applied";
  return t.status === "ready" ? "ticket_ready_for_review" : t.status === "stopped" ? "ticket_stopped" : undefined;
}

export function buildTicketOutcomeRecord(t: Readonly<P.TicketRecord>, outcomeKind: TicketOutcomeKind, opts: { detail?: string; now?: number } = {}): WorkingMemoryRecord {
  const now = opts.now ?? Date.now();
  const tid = t.originTopicId ?? "root";
  const bucketId = t.projectId ? bucketIdForScope({ kind: "project", projectId: t.projectId }) : bucketIdForScope({ kind: "topic", topicId: tid });
  const detail = opts.detail?.trim() || t.latestReport?.summary?.trim() || t.stoppedReason?.trim() || "";
  const summary = normalizeMemorySummary(`工单 ${t.id}「${t.title}」${OUTCOME_LABEL[outcomeKind]}${detail ? `：${detail}` : ""}`);
  return {
    id: `ticket:${t.id}:e${t.runEpoch}:${outcomeKind}`, bucketId, category: "event", outcomeKind, evidenceLevel: "ticket_outcome", status: "active",
    date: formatLocalDate(now), summary, fingerprint: computeMemoryFingerprint("event", summary),
    provenance: compact({
      conversationId: t.originConversationId ?? Number(ROOT_CONVERSATION_ID), topicId: tid,
      projectId: t.projectId, ticketId: t.id, runEpoch: t.runEpoch, sourceRole: "system_ticket" as const,
    }),
    createdAt: now, updatedAt: now,
  };
}

export async function recordTicketOutcomeToWorkingMemory(
  harness: Harness, redact: (v: string) => string, t: Readonly<P.TicketRecord>, kind: TicketOutcomeKind, opts: { detail?: string; now?: number } = {}, ctx: Context = BG,
) {
  // Member work remains on the ticket. A directory grant does not authorize
  // copying the report, closure or stop reason into every project conversation.
  if (t.memberExecution) return false;
  const rec = buildTicketOutcomeRecord(t, kind, opts);
  return (await tryCommitWorkingMemory(harness, redact, (doc) => { upsertWorkingMemoryRecord(doc, rec); }, ctx)).committed;
}

function recordVisibility(
  r: Readonly<WorkingMemoryRecord>, cid: number, tid: string, pid: string | undefined,
  st: Readonly<S.KuloDurableState> | undefined, projs: Readonly<KuloProjectsState> | undefined,
): { visible: boolean; direct: boolean; hint?: string } {
  const hidden = { visible: false, direct: false };
  const isRoot = tid === "root";
  const liveProj = (id?: string) => !id || Boolean(projs?.projects?.[id] && projs.projects[id]!.deletedAt === undefined);
  const show = (direct: boolean, title?: string, prId?: string) => ({
    visible: true, direct,
    hint: direct ? undefined : r.provenance.ticketId ?? (prId ? (projs?.projects?.[prId]?.name ? `目录「${projs.projects[prId]!.name.slice(0, 32)}」` : "目录检索") : title ? `话题「${title.slice(0, 32)}」` : "历史摘要"),
  });
  const pTid = r.provenance.topicId;
  const pTopic = pTid ? st?.topics?.[pTid] : undefined;
  if (pTid && (!pTopic || pTopic.deletedAt !== undefined)) return hidden;
  if (pTopic?.collaboration && pTid !== "root") return hidden;
  if (r.provenance.ticketId) {
    const ticket = st?.tickets?.[r.provenance.ticketId];
    if (!ticket || ticket.memberExecution) return hidden;
  }
  const livePid = pTopic ? (pTopic.projectId ?? undefined) : r.provenance.projectId;
  if (!liveProj(livePid)) return hidden;

  if (r.bucketId === "global") return show(r.provenance.conversationId === cid || Boolean(pid && pid === livePid), pTopic?.title, livePid);
  if (r.bucketId.startsWith("project:")) {
    const bPid = r.bucketId.slice(8);
    if (!liveProj(bPid)) return hidden;
    const effPid = pTopic ? (pTopic.projectId ?? undefined) : bPid;
    if (pid && effPid === pid) return { visible: true, direct: true };
    if (effPid !== bPid && pTid === tid) return show(r.provenance.conversationId === cid, pTopic?.title, effPid);
    return isRoot ? show(false, pTopic?.title, effPid) : hidden;
  }
  if (!r.bucketId.startsWith("topic:")) return hidden;
  const bTid = r.bucketId.slice(6), bTopic = st?.topics?.[bTid], bPid = bTopic?.projectId ?? undefined;
  if (!bTopic || bTopic.deletedAt !== undefined || !liveProj(bPid)) return hidden;
  if (bTid === tid) return show(r.provenance.conversationId === cid, bTopic.title, bPid);
  return pid && bPid === pid ? { visible: true, direct: true } : isRoot ? show(false, bTopic.title, bPid) : hidden;
}

export function buildWorkingMemorySnapshot(opts: BuildWorkingMemorySnapshotOptions): WorkingMemorySnapshotResult {
  const empty = { content: "", recordCount: 0, bytes: 0 }, { doc, state: st, projects: projs, settings: sets, conversationId: cid } = opts;
  if (!st || !S.isOrchestratorConversation(cid, st) || isActiveSettingsConversation(cid, sets)) return empty;
  const tid = st.conversationToTopic?.[String(cid)] ?? "root", topic = st.topics?.[tid];
  if (!topic || topic.deletedAt !== undefined || (tid !== "root" && topic.collaboration)) return empty;
  const pid = topic.projectId ?? undefined;
  if (pid && (!projs?.projects?.[pid] || projs.projects[pid]!.deletedAt !== undefined)) return empty;
  const maxBytes = opts.maxBytes ?? WORKING_MEMORY_DISPLAY_MAX_BYTES, forgotten = opts.forgottenTerms ?? [], hideActive = opts.recentWorkEnabled === false;
  const cands: Array<{ r: WorkingMemoryRecord; direct: boolean; hint?: string; prio: number }> = [], seen = new Set<string>();
  for (const recs of Object.values(doc?.buckets ?? {})) {
    if (!Array.isArray(recs)) continue;
    for (const r of recs) {
      if (r.status !== "active" || !r.summary || isSuspiciousMemoryInstruction(r.summary) || !isSafeMemoryText(r.summary)) continue;
      // Terminal ticket rows are served only through the live, expiring projection.
      if (r.provenance.ticketId && (r.outcomeKind === "ticket_applied" || r.outcomeKind === "ticket_stopped"
        || r.outcomeKind === "ticket_obsolete" || r.outcomeKind === "ticket_superseded"
        || ["closed", "stopped"].includes(st.tickets[r.provenance.ticketId]?.status ?? ""))) continue;
      if (forgotten.some((e) => matchesForgottenTerm(r.summary, e.term))) continue;
      if (hideActive && r.provenance.ticketId) {
        const live = st.tickets?.[r.provenance.ticketId];
        if (live && (S.isTicketUnfinished(live) || live.status === "ready")) continue;
      }
      const vis = recordVisibility(r, cid, tid, pid, st, projs), key = `${r.category}|${r.fingerprint}`;
      if (!vis.visible || seen.has(key)) continue;
      seen.add(key);
      const base = r.category === "commitment" ? 400 : r.category === "event" ? 100 : r.evidenceLevel === "user_decision" ? 300 : 200;
      cands.push({ r, direct: vis.direct, hint: vis.hint, prio: base + (vis.direct ? 10 : 0) });
    }
  }
  cands.sort((a, b) => (b.prio - a.prio) || (b.r.updatedAt - a.r.updatedAt));
  const sec: Record<"commitments" | "decisions" | "events" | "closed", string[]> = { commitments: [], decisions: [], events: [], closed: [] };
  const render = () => [
    WORKING_MEMORY_HEADER,
    ...(sec.commitments.length ? ["### Active Commitments", ...sec.commitments] : []),
    ...(sec.decisions.length ? ["### Decisions & Facts", ...sec.decisions] : []),
    ...(sec.events.length ? ["### Recent Outcomes", ...sec.events] : []),
    ...(sec.closed.length ? ["### Recently closed", ...sec.closed] : []),
  ].join("\n");
  let count = 0;
  for (const { r, direct, hint } of cands) {
    const tag = r.evidenceLevel === "assistant_proposal" ? "[提议/待确认] "
      : r.evidenceLevel !== "external_reference" ? "" : r.provenance.sourceRole === "user" ? "[用户陈述] " : "[外部资料] ";
    const ptr = direct && r.provenance.entryId ? `${r.date} · conv#${r.provenance.conversationId}/entry#${r.provenance.entryId}`
      : r.provenance.ticketId ? `${r.date} · ${r.provenance.ticketId}` : hint ? `${r.date} · ${hint}` : r.date;
    const g = r.category === "commitment" ? "commitments" : r.category === "event" ? "events" : "decisions";
    sec[g].push(`- ${tag}${r.summary} [${ptr}]`);
    if (Buffer.byteLength(render(), "utf8") > maxBytes) {
      sec[g].pop();
      continue;
    }
    count++;
  }
  // Whole notes only. A short note must not displace any higher-priority row.
  if (!hideActive && count === cands.length) for (const item of opts.closed ?? []) {
    if (!recent(item.closedAt, opts.now ?? Date.now()) || forgotten.some(e => matchesForgottenTerm(item.closeNote, e.term))) continue;
    sec.closed.push(formatClosedContext(item));
    if (Buffer.byteLength(render()) > maxBytes) { sec.closed.pop(); break; }
    count++;
  }
  if (!count) return empty;
  const content = render();
  return { content, recordCount: count, bytes: Buffer.byteLength(content, "utf8") };
}

function pruneBuckets(
  doc: KuloWorkingMemoryState, rootId: number,
  o: { dropBuckets?: ReadonlySet<string>; dropConvs?: ReadonlySet<number>; shouldDrop: (r: WorkingMemoryRecord) => boolean; flagOnlyWhenRemoved: boolean },
) {
  let removed = 0;
  const dropC = o.dropConvs ?? new Set<number>(), affected = new Set<number>();
  if (!dropC.has(rootId)) affected.add(rootId);
  for (const [k, recs] of Object.entries(doc.buckets)) {
    if (o.dropBuckets?.has(k)) {
      removed += recs.length;
      delete doc.buckets[k];
      continue;
    }
    setOrDel(doc, k, recs.filter((r) => {
      if (!o.shouldDrop(r)) return true;
      removed++;
      if (!o.flagOnlyWhenRemoved && r.provenance.conversationId) affected.add(r.provenance.conversationId);
      return false;
    }));
  }
  for (const cid of dropC) delete doc.cursors[String(cid)];
  for (const k of Object.keys(doc.cursors)) {
    const cid = Number(k);
    if (Number.isSafeInteger(cid) && cid > 0 && !dropC.has(cid)) affected.add(cid);
  }
  if (!o.flagOnlyWhenRemoved || removed > 0) {
    for (const cid of affected) {
      const k = String(cid), cur = doc.cursors[k] ?? { lastFlushedEntryId: 0 };
      cur.needsBaselineRefresh = true;
      delete cur.flushChecks;
      doc.cursors[k] = cur;
    }
    return { removedRecords: removed, flaggedConversationIds: [...affected] };
  }
  return { removedRecords: removed, flaggedConversationIds: [] };
}

export async function revokeWorkingMemoryTerm(
  harness: Harness, redact: (v: string) => string, term: string, ctx: Context = BG, rootConvId?: number, projectId?: string | null,
) {
  const rootId = rootConvId ?? S.resolveActiveRootConversationId(await harness.snapshot(S.KuloStateDoc, ctx));
  return (await commitWorkingMemory(harness, redact, (doc) => pruneBuckets(doc, rootId, {
    shouldDrop: r => (projectId === undefined || projectId === (r.provenance.projectId ?? null)) && matchesForgottenTerm(r.summary, term),
    flagOnlyWhenRemoved: false,
  }), ctx)).result;
}

export async function purgeDeletedScopeWorkingMemory(
  harness: Harness, redact: (v: string) => string,
  scope: { topicId?: string; projectId?: string; conversationIds?: readonly number[] }, ctx: Context = BG, rootConvId?: number,
) {
  const rootId = rootConvId ?? S.resolveActiveRootConversationId(await harness.snapshot(S.KuloStateDoc, ctx));
  const dropConvs = new Set<number>(scope.conversationIds ?? []);
  const dropBuckets = new Set<string>([
    ...(scope.topicId ? [bucketIdForScope({ kind: "topic", topicId: scope.topicId })] : []),
    ...(scope.projectId ? [bucketIdForScope({ kind: "project", projectId: scope.projectId })] : []),
  ]);
  const res = await tryCommitWorkingMemory(harness, redact, (doc) => pruneBuckets(doc, rootId, {
    dropBuckets, dropConvs, flagOnlyWhenRemoved: true,
    shouldDrop: (r) => Boolean((scope.topicId && r.provenance.topicId === scope.topicId) || (scope.projectId && r.provenance.projectId === scope.projectId) || dropConvs.has(r.provenance.conversationId)),
  }), ctx);
  return res.result ?? { removedRecords: 0, flaggedConversationIds: [] };
}

export async function rehomeRootWorkingMemoryOnArchive(input: {
  harness: Harness; redact: (v: string) => string; oldConvId: number; newConvId: number;
  archivedTopicId: string; tailEntryId: number; archivedDeleted: boolean; context?: Context;
}) {
  const { harness, redact, oldConvId, archivedTopicId, tailEntryId, archivedDeleted, context = BG } = input;
  const targetBucket = bucketIdForScope({ kind: "topic", topicId: archivedTopicId }), oldKey = String(oldConvId);
  return (await commitWorkingMemory(harness, redact, (doc) => {
    let movedRecords = 0, reboundRecords = 0;
    const rootBucket = doc.buckets["topic:root"];
    if (Array.isArray(rootBucket) && rootBucket.length) {
      const rem: WorkingMemoryRecord[] = [], move: WorkingMemoryRecord[] = [];
      for (const r of rootBucket) {
        if (r.provenance.conversationId !== oldConvId) rem.push(r);
        else if (!archivedDeleted) {
          move.push({ ...r, bucketId: targetBucket, provenance: { ...r.provenance, topicId: archivedTopicId } });
          movedRecords++;
        }
      }
      setOrDel(doc, "topic:root", rem);
      for (const m of move) upsertWorkingMemoryRecord(doc, m);
    }
    for (const [k, recs] of Object.entries(doc.buckets)) {
      if (!Array.isArray(recs) || k === "topic:root") continue;
      for (const r of recs) {
        if (r.provenance.conversationId === oldConvId && r.provenance.topicId === "root") {
          r.provenance.topicId = archivedTopicId;
          reboundRecords++;
        }
      }
    }
    if (!archivedDeleted && tailEntryId > 0) {
      const cur = doc.cursors[oldKey] ?? { lastFlushedEntryId: 0 };
      const ahead = tailEntryId !== cur.lastFlushedEntryId ? tailEntryId > cur.lastFlushedEntryId : Infinity > (cur.lastFlushedCharOffset || Infinity);
      if (ahead) {
        cur.pendingTargetMaxEntryId = Math.max(cur.pendingTargetMaxEntryId ?? 0, tailEntryId);
        cur.pendingTrigger = "archive";
        doc.cursors[oldKey] = cur;
      }
    } else if (archivedDeleted) delete doc.cursors[oldKey];
    return { movedRecords, reboundRecords };
  }, context)).result;
}
