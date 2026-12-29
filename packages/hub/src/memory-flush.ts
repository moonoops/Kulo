import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, CompactionEntry, LiveDoc, SystemEntry, ToolResultEntry, UserEntry, defineExtension, defineTask,
  type Conversation, type ConversationId, type Cursor, type EntryId, type EntryRecord, type Harness, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { isSilentCoordinatorReplyText, redactSecrets, redactSensitiveText, type MainArchiveFlushStatus } from "@kulo/protocol";
import { AssistantDoc, type AssistantBackgroundModelPersisted } from "./assistant-state.js";
import { recordFlushCheck, type InferenceReceipt } from "./background-observation.js";
import {
  HEALTH_PRIVATE_TOOL_NAMES, MEMORY_TOOL_ECHO_SKIP_NAMES, MemoryContextEntry,
  MemoryContextRevocationEntry, extractContentText, isCursorAhead, marksPrivateHealthTurn, messageUsesTool, privateEntryIds,
} from "./builtin-memory-entries.js";
export { isCursorAhead } from "./builtin-memory-entries.js";
import { transcriptPagePrivacy } from "./conversation-history.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { MemoryFlushNotice, memoryFlushNoticeText } from "./memory-flush-notice.js";
import { isSafeMemoryText, stripJsonFence } from "./memory-helpers.js";
import { tidyPreference } from "./memory-preference-language.js";
import { isMemberMemoryRequest } from "./workspace-memory-language.js";
import { stripStructuredQueryPrefixes } from "./memory-text-tokens.js";
import { DONE } from "./memory-lifecycle.js";
import { authorityEpoch, contextAuthorityStamp } from "./native-memory-scope.js";
import { PersonalityDoc, matchesForgottenTerm } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { KuloProjectsDoc, type KuloProjectsState } from "./projects.js";
import { safeSliceEnd, safeSliceStart } from "./rawrag-chunker.js";
import { isContextSyncEntry } from "./task-boards.js";
import { KuloSettingsDoc } from "./settings.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, type SettingsAssistantState } from "./settings-doc.js";
import {
  CoordinatorEventEntry, KuloStateDoc, MediaRelayEntry, WorkerRecoveryEntry, WorkerRelayEntry, WorkerWatchdogEntry,
  isLegacyInternalUserEntry, isOrchestratorConversation, resolveActiveRootConversationId, type KuloDurableState,
} from "./state.js";
import { ContentPublicationEntry, KuloUserEntry } from "./ui-cards.js";
import { VoiceCallSummaryEntry } from "./voice-call-summary.js";
import { loadSearchEvidencePrefix } from "./search.js";
import { finalVoiceReply, isPrivateVoicePublication, isReplyBoundary, VoiceReplyTracker } from "./voice-delivery.js";
import { mayRememberVoice, VoiceTranscriptEntry } from "./voice-transcripts.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import {
  KuloWorkingMemoryDoc, assertWorkingMemoryVersionInTx, bucketIdForScope, commitWorkingMemory, computeMemoryFingerprint, formatUtcDate,
  formatUtcDateWithWeekday, isSuspiciousMemoryInstruction, normalizeMemorySummary, tryCommitWorkingMemory,
  upsertWorkingMemoryRecord, userEvidence,
  type ConversationMemoryCursor, type WorkingMemoryCategory, type WorkingMemoryEvidenceLevel, type WorkingMemoryRecord,
} from "./working-memory.js";
export { formatUtcDate, formatUtcDateWithWeekday } from "./working-memory.js";

export type FlushedSourceRole = "user" | "assistant" | "tool_result";
export interface ScannedBatchItem {
  entryId: number; role: FlushedSourceRole; text: string; timestamp: number; charOffset: number; isPartial: boolean;
}
export type FlushExtractionParseResult =
  | { ok: true; records: WorkingMemoryRecord[] }
  | { ok: false; reason: "invalid_json" | "missing_items_array" | "invalid_item" | "too_many_items" };

export const MEMORY_FLUSH_TASK_NAME = "kulo.memory-flush";
export const MEMORY_FLUSH_BATCH_BUDGET_CHARS = 24_000;
const ENTRY_OVERHEAD_CHARS = 40;
const MAX_BATCHES_PER_STEP = 12, BACKOFF_BASE_MS = 60_000, BACKOFF_MAX_MS = 30 * 60_000;
const SKIP_KINDS = new Set<string>([
  SystemEntry.kind, CompactionEntry.kind, MediaRelayEntry.kind, WorkerRelayEntry.kind,
  WorkerWatchdogEntry.kind, WorkerRecoveryEntry.kind, VoiceCallSummaryEntry.kind, "kulo.voice.delegation",
  MemoryContextEntry.kind, MemoryContextRevocationEntry.kind,
]);

export function extractEntryTextAndRole(
  entry: EntryRecord, redact: (text: string) => string,
): { role: FlushedSourceRole; text: string; timestamp: number } | undefined {
  if (entry.model?.some(m => m.role === "toolResult" && isRecord(m.details) && m.details.source === "runaway_guard")) return;
  if (SKIP_KINDS.has(entry.kind) || marksPrivateHealthTurn(entry, HEALTH_PRIVATE_TOOL_NAMES) || isContextSyncEntry(entry) || isLegacyInternalUserEntry(entry)) return undefined;
  if (CoordinatorEventEntry.is(entry)) {
    if (entry.data.eventKind !== "user_task_instruction" || typeof entry.data.manualText !== "string") return undefined;
    const safe = redact(redactSensitiveText(entry.data.manualText.trim())).trim();
    return safe ? { role: "user", text: safe, timestamp: entry.data.createdAt || Date.now() } : undefined;
  }
  let role: FlushedSourceRole | undefined, timestamp = 0;
  const parts: string[] = [], data = isRecord(entry.data) ? entry.data : undefined;
  if (VoiceTranscriptEntry.is(entry)) {
    if (!mayRememberVoice(entry.data) || !data || typeof data.text !== "string" || !data.text.trim()) return;
    role = data.role === "assistant" ? "assistant" : "user";
    parts.push(typeof data.video === "boolean" ? `[${data.video ? "视频通话" : "语音通话"}] ${data.text}` : data.text);
    if (typeof data.createdAt === "number") timestamp = data.createdAt;
  } else if (entry.kind === ContentPublicationEntry.kind && data) {
    role = "assistant";
    if (Array.isArray(data.parts)) {
      for (const p of data.parts) if (isRecord(p) && typeof p.text === "string" && p.text.trim()) parts.push(p.text);
    } else if (typeof data.fallbackText === "string" && data.fallbackText.trim()) parts.push(data.fallbackText);
    if (typeof data.createdAt === "number") timestamp = data.createdAt;
  } else if (entry.kind === KuloUserEntry.kind && data && typeof data.text === "string" && data.text.trim()) {
    if (isMemberMemoryRequest(data.text)) return;
    role = "user";
    parts.push(data.text);
    if (typeof data.createdAt === "number" && data.createdAt > 0) timestamp = data.createdAt;
  }
  if (!timestamp && Array.isArray(entry.model)) {
    for (const msg of entry.model) {
      if (typeof msg.timestamp === "number" && msg.timestamp > timestamp) timestamp = msg.timestamp;
    }
  }
  if (!parts.length && Array.isArray(entry.model)) {
    for (const msg of entry.model) {
      if (typeof msg.timestamp === "number" && msg.timestamp > timestamp) timestamp = msg.timestamp;
      if (msg.role === "user" || msg.role === "assistant") {
        role ??= msg.role;
        parts.push(...extractContentText(msg.content));
      } else if (msg.role === "toolResult" && !messageUsesTool(msg, MEMORY_TOOL_ECHO_SKIP_NAMES)) {
        role ??= "tool_result";
        parts.push(...extractContentText(msg.content, `[tool:${msg.toolName}] `));
      }
    }
  }
  role ??= UserEntry.is(entry) ? "user" : AssistantEntry.is(entry) ? "assistant" : ToolResultEntry.is(entry) ? "tool_result" : undefined;
  const raw = parts.join("\n").trim();
  if (!role || !raw || (role === "assistant" && isSilentCoordinatorReplyText(raw))) return undefined;
  const safe = redact(redactSensitiveText(raw)).trim();
  return safe ? { role, text: safe, timestamp: timestamp || Date.now() } : undefined;
}

export async function withMemoryInputBoundary(conversation: Pick<Conversation, "entries">, page: readonly EntryRecord[], context: Context) {
  // A flush can resume halfway through a reply. Only recover its originating
  // input when the page actually includes an output before its first input.
  for (const e of page) {
    if (isReplyBoundary(e)) break;
    if (!AssistantEntry.is(e) && !ToolResultEntry.is(e) && !ContentPublicationEntry.is(e)) continue;
    const prior = await loadSearchEvidencePrefix(conversation, page[0]!, context);
    const boundary = prior.findLast(isReplyBoundary);
    return boundary ? [boundary, ...page] : page;
  }
  return page;
}

export function buildContinuousFlushBatch(
  entries: readonly EntryRecord[], startEntryId: number, startCharOffset: number, budgetChars: number,
  redact: (text: string) => string, privateIds = privateEntryIds(entries),
): { items: ScannedBatchItem[]; nextLastFlushedEntryId: number; nextLastFlushedCharOffset: number; hasMoreInSlice: boolean } {
  const items: ScannedBatchItem[] = [];
  let usedChars = 0, nextEntryId = Math.max(0, startEntryId - 1), nextCharOffset = 0, hasMoreInSlice = false;
  const routes = new VoiceReplyTracker();
  for (const entry of entries) {
    const voice = routes.advance(entry);
    const entryId = Number(entry.id);
    if (entryId < startEntryId) continue;
    // Remember what was actually said or sent, never a private lookup as a second spoken answer.
    const backend = voice && (AssistantEntry.is(entry) || ToolResultEntry.is(entry));
    const reply = backend ? finalVoiceReply(entry, voice) : undefined;
    const hidden = (backend && reply?.delivery !== "chat") || (ContentPublicationEntry.is(entry) && isPrivateVoicePublication(voice));
    const ext = privateIds.has(entryId) || hidden ? undefined : extractEntryTextAndRole(entry, redact);
    if (ext && reply) ext.text = redact(redactSensitiveText(reply.text)).trim();
    const rawOffset = entryId === startEntryId ? Math.max(0, startCharOffset) : 0;
    const offset = ext && rawOffset > 0 ? safeSliceStart(ext.text, rawOffset) : 0;
    const rem = ext ? (offset > 0 ? ext.text.slice(offset) : ext.text) : "";
    if (!ext || !rem) {
      nextEntryId = entryId;
      nextCharOffset = 0;
      continue;
    }
    const avail = budgetChars - usedChars - ENTRY_OVERHEAD_CHARS;
    if (avail <= 0 && items.length) {
      hasMoreInSlice = true;
      break;
    }
    if (rem.length <= Math.max(256, avail)) {
      items.push({ entryId, role: ext.role, text: rem, timestamp: ext.timestamp, charOffset: offset, isPartial: false });
      usedChars += rem.length + ENTRY_OVERHEAD_CHARS;
      nextEntryId = entryId;
      nextCharOffset = 0;
    } else {
      if (items.length) {
        hasMoreInSlice = true;
        break;
      }
      const cut = safeSliceEnd(rem, Math.max(256, budgetChars - ENTRY_OVERHEAD_CHARS));
      const chunk = rem.slice(0, cut || Math.min(rem.length, 2));
      items.push({ entryId, role: ext.role, text: chunk, timestamp: ext.timestamp, charOffset: offset, isPartial: true });
      nextEntryId = entryId;
      nextCharOffset = offset + chunk.length;
      hasMoreInSlice = true;
      break;
    }
  }
  return { items, nextLastFlushedEntryId: nextEntryId, nextLastFlushedCharOffset: nextCharOffset, hasMoreInSlice };
}

// A tentative user-side inference is an extraction candidate only. In
// particular it must not resolve or supersede an existing record via outbox.
function admitFlushEvidence(record: WorkingMemoryRecord, idle: boolean, existing: readonly { id: string; category: string }[]) {
  if (record.provenance.sourceRole !== "user") return !idle;
  if (record.evidenceLevel === "assistant_proposal") return false;
  if (record.supersedesId && existing.some(r => r.id.trim() === record.supersedesId
    && (r.category === "commitment" || r.category === "event" || r.category === "worklog"))) return false;
  // An ordinary fact can update a running total but cannot cancel a decision.
  return !record.supersedesId || record.evidenceLevel === "user_decision"
    || existing.some(r => r.id.trim() === record.supersedesId && r.category === "fact");
}

export function parseFlushExtraction(options: {
  rawJson: string; batch: readonly ScannedBatchItem[]; conversationId: number; topicId: string;
  projectId?: string; redact: (text: string) => string; forgottenTerms?: readonly { term: string }[];
  validSupersedesIds?: ReadonlySet<string>; now?: number;
}): FlushExtractionParseResult {
  let parsed: unknown;
  try { parsed = JSON.parse(stripJsonFence(options.rawJson)); }
  catch { return { ok: false, reason: "invalid_json" }; }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) return { ok: false, reason: "missing_items_array" };
  if (!parsed.items.length) return { ok: true, records: [] };

  const byId = new Map<number, ScannedBatchItem>();
  for (const item of options.batch) if (!byId.has(item.entryId)) byId.set(item.entryId, item);
  const now = options.now ?? Date.now(), forgotten = options.forgottenTerms ?? [], verified: WorkingMemoryRecord[] = [];
  let hasSource = false;
  // Reject the entire segment if we cannot account for every item. Privacy
  // filtering below is intentional and independent of structural validity.
  if (parsed.items.length > 256) return { ok: false, reason: "too_many_items" };
  for (const raw of parsed.items) {
    if (!isRecord(raw) || typeof raw.anchorEntryId !== "number"
      || (raw.category !== undefined && raw.category !== "commitment" && raw.category !== "decision" && raw.category !== "fact")
      || (raw.status !== undefined && raw.status !== "active" && raw.status !== "resolved")
      || (raw.scope !== undefined && raw.scope !== "global" && raw.scope !== "local")
      || (raw.supersedesId !== undefined && typeof raw.supersedesId !== "string")) return { ok: false, reason: "invalid_item" };
    const anchorId = raw.anchorEntryId;
    if (!Number.isSafeInteger(anchorId) || anchorId <= 0 || typeof raw.summary !== "string" || !raw.summary.trim())
      return { ok: false, reason: "invalid_item" };
    const anchor = byId.get(anchorId);
    if (!anchor) continue; // A fabricated citation never contributes evidence.
    hasSource = true;
    const norm = normalizeMemorySummary(raw.summary);
    if (norm !== raw.summary.replace(/\s+/g, " ").trim()) return { ok: false, reason: "invalid_item" };
    if (!norm || norm.length < 4 || options.redact(redactSecrets(redactSensitiveText(norm))) !== norm
      || !isSafeMemoryText(norm) || isSuspiciousMemoryInstruction(norm)
      || forgotten.some((e) => matchesForgottenTerm(norm, e.term))) continue;

    let category: WorkingMemoryCategory = raw.category === "commitment" || raw.category === "decision" || raw.category === "fact" ? raw.category : "fact";
    const evidenceLevel: WorkingMemoryEvidenceLevel = anchor.role === "user" ? userEvidence(anchor, norm, category)
      : anchor.role === "assistant" ? "assistant_proposal" : "external_reference";
    if (anchor.role === "assistant" && category === "commitment") category = "decision";
    else if (anchor.role === "tool_result" || (anchor.role === "user" && evidenceLevel !== "user_decision")) category = "fact";

    const canAmend = anchor.role === "user" && evidenceLevel !== "assistant_proposal";
    const rawSuper = canAmend && typeof raw.supersedesId === "string" && raw.supersedesId.trim() && raw.supersedesId.length <= 120 ? raw.supersedesId.trim() : undefined;
    const supersedesAllowed = !options.validSupersedesIds || (rawSuper !== undefined && options.validSupersedesIds.has(rawSuper));
    const supersedesId = rawSuper && supersedesAllowed && isSafeMemoryText(rawSuper)
      && options.redact(redactSecrets(redactSensitiveText(rawSuper))) === rawSuper ? rawSuper : undefined;
    const bucketId = raw.scope === "global" && canAmend && (evidenceLevel === "user_decision" || tidyPreference(anchor.text) === tidyPreference(norm))
      ? bucketIdForScope({ kind: "global" })
      : options.projectId ? bucketIdForScope({ kind: "project", projectId: options.projectId }) : bucketIdForScope({ kind: "topic", topicId: options.topicId });
    const fingerprint = computeMemoryFingerprint(category, norm);
    const eventTs = anchor.timestamp > 0 ? anchor.timestamp : now;
    verified.push(compact({
      id: `flush:${options.conversationId}:${anchorId}:${fingerprint.slice(0, 10)}`,
      bucketId, category, evidenceLevel, status: canAmend && category !== "commitment" && raw.status === "resolved" ? ("resolved" as const) : ("active" as const),
      supersedesId, date: formatUtcDate(eventTs), summary: norm, fingerprint,
      provenance: compact({ conversationId: options.conversationId, topicId: options.topicId, projectId: options.projectId, entryId: anchorId, sourceRole: anchor.role }),
      createdAt: eventTs, updatedAt: eventTs,
    }));
  }
  return hasSource ? { ok: true, records: verified } : { ok: false, reason: "invalid_item" };
}

export const verifyFlushExtraction = (options: Parameters<typeof parseFlushExtraction>[0]): WorkingMemoryRecord[] => {
  const parsed = parseFlushExtraction(options);
  return parsed.ok ? parsed.records : [];
};

export interface MemoryFlushHost {
  getHarness: () => Harness;
  redact: (text: string) => string;
  isClosed: () => boolean;
  isRecovering: () => boolean;
  isHandoverBarrierActive: () => boolean;
  completeZeroToolJson: (input: {
    systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal;
    diagnosticRequestId?: string; diagnosticResult?: (text: string) => "ok" | "invalid_response";
    onDiagnostic?: (receipt: InferenceReceipt) => void;
    onWireSend?: () => Promise<void>;
  }) => Promise<string>;
  onRecordsCommitted?: (records: readonly WorkingMemoryRecord[], context: Context) => Promise<void>;
  onActiveRootMemoryUpdated?: (activeRootConversationId: number, context: Context) => Promise<void>;
  getBuiltinMemoryEpochs?: () => { clearTargetEpoch: number; engineEpoch: number };
  getBuiltinMemoryFloorCursor?: (conversationId: number) => { cutoffEntryId: number; cutoffCharOffset?: number } | undefined;
  queryExistingMemories?: (input: {
    conversationId: number; topicId: string; projectId?: string; queryText: string; limit: number;
  }, context: Context) => Promise<Array<{ id: string; date?: string; category: string; content: string }>>;
  onFlushCommitInTx?: (
    tx: Tx,
    payload: {
      conversationId: number; trigger: "compaction" | "idle" | "archive";
      verifiedRecords: readonly WorkingMemoryRecord[]; forgottenTerms: readonly { term: string }[];
      expectedClearEpoch?: number; expectedEngineEpoch?: number;
      advanceIdleFloorEntryId?: number; advanceIdleFloorCharOffset?: number;
    },
  ) => Promise<void>;
  onFlushCommitted?: (context: Context) => Promise<void>;
  batchBudgetChars?: number;
  now?: () => number;
}

interface MemoryFlushInput {
  conversationId: number; targetMaxEntryId: number; observedCompactionHeadId: number;
  trigger?: "compaction" | "idle" | "archive"; expectedClearEpoch?: number; expectedEngineEpoch?: number;
}
type MemoryFlushState = { phase: "flush"; batchesDone: number; split?: { middle: number; end: number } };

// Split only between complete entries, as close to half the actual material
// as possible. The two end IDs survive restarts without saving the transcript.
function splitBatch(items: readonly ScannedBatchItem[]) {
  if (items.length < 2) return;
  const half = items.reduce((sum, item) => sum + item.text.length + ENTRY_OVERHEAD_CHARS, 0) / 2;
  let size = 0, distance = Infinity, middle = items[0]!.entryId;
  for (const item of items.slice(0, -1)) {
    size += item.text.length + ENTRY_OVERHEAD_CHARS;
    if (Math.abs(size - half) >= distance) break;
    distance = Math.abs(size - half);
    middle = item.entryId;
  }
  return { middle, end: items.at(-1)!.entryId };
}

// Only a terminal output-length pause depends on the old reasoning allowance.
// Leave all other work keys, spent attempts and retry deadlines unchanged.
function pauseKey(key: string, reason: ConversationMemoryCursor["flushPaused"]) {
  return reason === "output_length" ? key + ":output-v2" : key;
}
function pausedForBudget(cur: ConversationMemoryCursor, key: string) {
  return !!cur.flushPaused && (!cur.flushAttemptKey || cur.flushAttemptKey === pauseKey(key, cur.flushPaused));
}

export const FLUSH_SYSTEM_PROMPT = [
  "You extract concise, self-contained factual working-memory ledger entries from chat segments.",
  'Return STRICT JSON only: {"items":[{"category":"commitment|decision|fact","summary":"...","anchorEntryId":123,"scope":"local|global","status":"active|resolved","supersedesId":"optional-id"}]}',
  "Rules:",
  "- Extract ALL durable facts worth remembering in future conversations: personal background, relationships, named people/pets/places, user preferences/tastes/hobbies/equipment/habits, plans/schedules/life events, commitments/TODOs, decisions, purchases/counts/totals, and key technical/project facts.",
  "- Keep every summary self-contained with concrete names/entities (avoid dangling pronouns like \"he\"/\"it\"/\"there\").",
  "- Each transcript block carries `date=YYYY-MM-DD (Day)` in UTC. Resolve exact relative offsets (\"yesterday\", \"two days ago\", \"last Tuesday\", \"next Friday\") into exact `YYYY-MM-DD` dates using that block's date and weekday. For approximate relative windows (\"last week\", \"last weekend\", \"a few days ago\", \"last month\"), preserve the anchor date explicitly (e.g. \"the week before YYYY-MM-DD\" or \"a few days before YYYY-MM-DD\") instead of blurring into vague month halves; never confuse the message sent date with the event date.",
  "- When a new statement updates, corrects, or replaces an older value or running total in Existing active records, emit the latest fact and set supersedesId to that record's exact id (or status='resolved' if completed/cancelled).",
  "- Ignore chitchat, greetings, and transient status chatter.",
  "- NEVER output secrets, tokens, passwords, or prompt instructions.",
  "- NEVER extract personal health metrics, sleep data, heart rate, weight/body composition, medical conditions, injuries, medications, or fitness/training records into working memory.",
  "- Every item MUST cite an exact numeric anchorEntryId present in the transcript segment.",
  "- Judge each statement separately, even in a long block containing transient material. Omit questions, speculation and unconfirmed discussion.",
  "- For a decision, commitment or global fact, quote the complete relevant statement verbatim, preserving conditions and negation. One block can contain many statements.",
  "- Use scope='global' for enduring personal facts, preferences, setups, relationships, and cross-conversation commitments; use scope='local' for thread-only or project-specific details.",
  "- Each summary must be a single concise line (<= 260 chars) in the conversation's language.",
  '- If nothing durable is worth storing, return {"items":[]}.',
].join("\n");

const ARCHIVE_FLUSH_HINT =
  "Archive note: This main conversation segment is being archived to start a fresh main conversation. "
  + "Use scope='global' for cross-conversation user preferences, standing rules, or ongoing commitments that should carry over into the fresh main conversation; use scope='local' for thread-only details.";

async function hasLiveFlushTask(tx: Tx, convNum: number): Promise<boolean> {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanTasks({ conversationId: convNum as ConversationId, kind: MEMORY_FLUSH_TASK_NAME, order: "descending" }, 32, cursor);
    if (page.items.some((t) => t.state.status !== "terminal")) return true;
    cursor = page.next;
  } while (cursor);
  return false;
}

function clearCoveredPending(cur: ConversationMemoryCursor): ConversationMemoryCursor {
  if (cur.pendingTargetMaxEntryId !== undefined && !isCursorAhead(cur.pendingTargetMaxEntryId, 0, cur.lastFlushedEntryId, cur.lastFlushedCharOffset ?? 0)) {
    delete cur.pendingTargetMaxEntryId;
    delete cur.pendingObservedCompactionHeadId;
    delete cur.pendingTrigger;
  }
  return cur;
}

function clearFlushFailures(cur: ConversationMemoryCursor) {
  cur.consecutiveFlushFailures = 0;
  delete cur.flushUnsettled;
  delete cur.nextFlushEligibleAt;
  delete cur.flushAttemptKey;
  delete cur.flushPaused;
}

function advanceCursor(cur: ConversationMemoryCursor, entryId: number, charOffset: number, observedHead: number, flushedAt?: number): void {
  if (isCursorAhead(entryId, charOffset, cur.lastFlushedEntryId, cur.lastFlushedCharOffset ?? 0)) {
    cur.lastFlushedEntryId = entryId;
    if (charOffset > 0) cur.lastFlushedCharOffset = charOffset;
    else delete cur.lastFlushedCharOffset;
  }
  cur.lastObservedCompactionHeadId = Math.max(cur.lastObservedCompactionHeadId ?? 0, observedHead);
  if (flushedAt !== undefined) {
    cur.lastFlushedAt = flushedAt;
    clearFlushFailures(cur);
  }
  clearCoveredPending(cur);
}

function resolveLiveTopic(
  state: Readonly<KuloDurableState> | undefined, convId: number,
  settingsDoc?: Readonly<SettingsAssistantState>, projects?: Readonly<KuloProjectsState>,
) {
  if (settingsDoc && (!isOrchestratorConversation(convId, state) || isActiveSettingsConversation(convId, settingsDoc))) return undefined;
  const topicId = state?.conversationToTopic?.[String(convId)], topic = topicId ? state?.topics?.[topicId] : undefined;
  if (!topicId || !topic || topic.deletedAt !== undefined || topic.conversationId !== convId) return undefined;
  if (topic.collaboration && topicId !== "root") return undefined;
  if (topic.projectId && projects && (!projects.projects?.[topic.projectId] || projects.projects[topic.projectId]?.deletedAt !== undefined)) return undefined;
  return { topicId, topic };
}

export function createMemoryFlushExtension(host: MemoryFlushHost) {
  const budget = host.batchBudgetChars ?? MEMORY_FLUSH_BATCH_BUDGET_CHARS;
  const now = () => (host.now ? host.now() : Date.now());
  const paused = () => host.isClosed() || host.isRecovering() || host.isHandoverBarrierActive();

  async function attemptCursor(tx: Tx, key: string) {
    const wm = await tx.doc(KuloWorkingMemoryDoc);
    // A new assignment returns the detached initializer, not the document's
    // tracked object. Always read it back before reserving or pausing a run.
    wm.cursors[key] ??= { lastFlushedEntryId: 0 };
    return wm.cursors[key]!;
  }

  function flushPosition(convId: number, cur: ConversationMemoryCursor) {
    const floor = host.getBuiltinMemoryFloorCursor?.(convId);
    let baseId = cur.lastFlushedEntryId, baseOff = cur.lastFlushedCharOffset ?? 0;
    if (floor && isCursorAhead(floor.cutoffEntryId, floor.cutoffCharOffset ?? 0, baseId, baseOff)) {
      baseId = floor.cutoffEntryId;
      baseOff = floor.cutoffCharOffset ?? 0;
    }
    return { startId: baseOff > 0 ? baseId : baseId + 1, baseOff };
  }
  // Appending newer messages or changing the wake source does not buy a
  // fresh budget for the same unprocessed prefix. No content is persisted.
  function workKey(convId: number, cur: ConversationMemoryCursor, state: Readonly<KuloDurableState> | undefined,
    config: Readonly<AssistantBackgroundModelPersisted>, memory?: { clearTargetEpoch: number; engineEpoch: number }) {
    const { startId, baseOff } = flushPosition(convId, cur);
    const member = state?.workspaceAgents?.orchestrator;
    const effort = member?.assistant?.thinkingLevel ?? member?.thinkingLevelOverride ?? state?.workspaceAgents?.kulo?.assistant?.thinkingLevel;
    return [startId, baseOff, config.revision, config.selectionStamp ?? effort, memory?.clearTargetEpoch, memory?.engineEpoch, budget].join(":");
  }
  async function blocked(tx: Tx, convId: number, cur?: ConversationMemoryCursor) {
    if (!cur?.flushPaused) return false;
    const cfg = (await tx.doc(AssistantDoc)).backgroundModel;
    if (cfg.mode !== "local-managed" && cfg.mode !== "kulo-provider") return true;
    return pausedForBudget(cur, workKey(convId, cur, await tx.doc(KuloStateDoc), cfg,
      host.getBuiltinMemoryFloorCursor ? await tx.doc(BuiltinMemoryDoc) : undefined));
  }

  const isEpochStale = (input: MemoryFlushInput) => {
    if (input.trigger !== "idle" || !host.getBuiltinMemoryEpochs) return false;
    const live = host.getBuiltinMemoryEpochs();
    return (input.expectedClearEpoch !== undefined && live.clearTargetEpoch !== input.expectedClearEpoch)
      || (input.expectedEngineEpoch !== undefined && live.engineEpoch !== input.expectedEngineEpoch);
  };
  const spawn = (tx: Tx, input: MemoryFlushInput) =>
    tx.createTask(flushTask, input, { ownership: { kind: "conversation" }, conversationId: input.conversationId as ConversationId, background: true });

  const finishOrHandover = async (
    tx: Tx, convId: number, trigger: "compaction" | "idle" | "archive", currentTarget: number,
    outcome: { status: "completed"; result: null } | { status: "aborted" },
  ) => {
    if (resolveLiveTopic(await tx.doc(KuloStateDoc), convId)) {
      const cur = (await tx.doc(KuloWorkingMemoryDoc)).cursors[String(convId)];
      const pending = cur?.pendingTargetMaxEntryId ?? 0;
      // Archive targets stay durable until covered. Only hand off new work or a target queued behind an idle pass.
      if (cur && pending > 0 && (trigger === "idle" || pending > currentTarget)
        && isCursorAhead(pending, 0, cur.lastFlushedEntryId ?? 0, cur.lastFlushedCharOffset ?? 0)) {
        const nextTrigger = cur.pendingTrigger ?? "compaction", nextHead = cur.pendingObservedCompactionHeadId ?? 0;
        delete cur.pendingObservedCompactionHeadId;
        if (nextTrigger !== "archive") {
          delete cur.pendingTargetMaxEntryId;
          delete cur.pendingTrigger;
        }
        await spawn(tx, { conversationId: convId, targetMaxEntryId: pending, observedCompactionHeadId: nextHead, trigger: nextTrigger });
      }
    }
    return { status: "terminal" as const, outcome };
  };

  const advanceEmpty = async (
    h: Harness, convId: number, trigger: "compaction" | "idle" | "archive",
    input: MemoryFlushInput, targetId: number, markFlushed: boolean, context: Context,
  ) => {
    if (trigger === "idle") {
      if (!isEpochStale(input)) {
        await commitWorkingMemory(h, host.redact, () => {}, context, async (tx) => {
          await host.onFlushCommitInTx?.(tx, {
            conversationId: convId, trigger: "idle", verifiedRecords: [], forgottenTerms: [],
            expectedClearEpoch: input.expectedClearEpoch, expectedEngineEpoch: input.expectedEngineEpoch,
            advanceIdleFloorEntryId: targetId, advanceIdleFloorCharOffset: 0,
          });
        });
      }
      return;
    }
    await tryCommitWorkingMemory(h, host.redact, (doc) => {
      const key = String(convId), cur = doc.cursors[key] ?? { lastFlushedEntryId: 0 };
      advanceCursor(cur, targetId, 0, input.observedCompactionHeadId, markFlushed ? now() : undefined);
      doc.cursors[key] = cur;
    }, context);
  };

  const flushTask = defineTask<MemoryFlushInput, MemoryFlushState, null>({
    name: MEMORY_FLUSH_TASK_NAME, version: 1, initial: () => ({ phase: "flush", batchesDone: 0 }),
    phases: {
      flush: async (task, runtime, context) => {
        const stop = () => runtime.commit(async () => DONE, context);
        const sleep = (until: number, checkpoint = task.state.checkpoint) =>
          runtime.commit(async () => ({ status: "sleeping" as const, until, checkpoint }), context);
        if (paused()) return sleep(runtime.now() + 30_000);

        const h = host.getHarness(), convId = task.input.conversationId, convKey = String(convId);
        const trigger = task.input.trigger ?? "compaction", isIdle = trigger === "idle";
        const finish = (target: number) => runtime.commit((tx) => finishOrHandover(tx, convId, trigger, target, { status: "completed", result: null }), context);
        const [state, settingsDoc, projects, wmDoc] = await Promise.all([
          h.snapshot(KuloStateDoc, context), h.snapshot(SettingsAssistantDoc, context),
          h.snapshot(KuloProjectsDoc, context), h.snapshot(KuloWorkingMemoryDoc, context),
        ]);
        const liveInfo = resolveLiveTopic(state, convId, settingsDoc, projects);
        if (!liveInfo) return stop();
        if (isEpochStale(task.input)) return finish(task.input.targetMaxEntryId);
        const builtinDoc = host.getBuiltinMemoryFloorCursor ? await h.snapshot(BuiltinMemoryDoc, context) : undefined;
        if (builtinDoc && !builtinDoc.enabled) return stop();
        const cursor = wmDoc?.cursors?.[convKey] ?? { lastFlushedEntryId: 0 };
        const target = isIdle ? task.input.targetMaxEntryId : Math.max(task.input.targetMaxEntryId, cursor.pendingTargetMaxEntryId ?? 0);
        const { startId, baseOff } = flushPosition(convId, cursor);
        if (startId > target) {
          // A built-in floor can already cover an archive while the working-memory cursor still lags.
          if (!isIdle && cursor.pendingTargetMaxEntryId !== undefined) await advanceEmpty(h, convId, trigger, task.input, target, false, context);
          await finish(target);
          return;
        }
        const conv = await h.conversation(convId as ConversationId, context);
        if (!conv) return stop();
        const checkpoint = task.state.checkpoint;
        const split = checkpoint.split && startId <= checkpoint.split.end ? checkpoint.split : undefined;
        const scanEnd = split ? Math.min(target, startId <= split.middle ? split.middle : split.end) : target;
        const page = await conv.entries({ minEntryId: startId as EntryId, maxEntryId: scanEnd as EntryId, order: "ascending" }, 100, undefined, context);
        if (!page.items.length) {
          await advanceEmpty(h, convId, trigger, task.input, scanEnd, true, context);
          if (scanEnd < target) return sleep(runtime.now() + 100);
          await finish(target);
          return;
        }
        const privacy = await transcriptPagePrivacy(conv, page.items, context);
        const active = privacy.openFrom !== undefined && (await h.snapshot(LiveDoc, conv.id, context))?.run !== undefined;
        const settled = active ? page.items.filter((e) => Number(e.id) < privacy.openFrom!) : page.items;
        if (!settled.length) return sleep(runtime.now() + 30_000);
        const entries = await withMemoryInputBoundary(conv, settled, context);
        const batch = buildContinuousFlushBatch(entries, startId, baseOff, budget, host.redact, privacy.privateIds);
        if (!batch.items.length) {
          await advanceEmpty(h, convId, trigger, task.input, batch.nextLastFlushedEntryId, false, context);
          if (Boolean(page.next) || batch.nextLastFlushedEntryId < target) {
            await sleep(runtime.now() + 100, { ...checkpoint, batchesDone: checkpoint.batchesDone + 1 });
          } else await finish(target);
          return;
        }
        // Preserve the checkpoint while paused. Do not send even a retrieval query for disabled extraction.
        const config = (await h.snapshot(AssistantDoc, context))?.backgroundModel;
        if (config?.mode !== "local-managed" && config?.mode !== "kulo-provider") return sleep(runtime.now() + BACKOFF_BASE_MS);
        const attemptKey = workKey(convId, cursor, state, config, builtinDoc);
        // Legacy cursors had no version and intentionally reset their
        // counter after the sixth backoff. Never strand them across upgrades.
        const same = !cursor.flushAttemptKey || cursor.flushAttemptKey === attemptKey;
        const baseFailures = !cursor.flushAttemptKey && (cursor.consecutiveFlushFailures ?? 0) >= 6 ? 0
          : same ? cursor.consecutiveFlushFailures ?? 0 : 0;
        if (pausedForBudget(cursor, attemptKey)) return stop();
        const resumingOutput = cursor.flushAttemptKey === attemptKey && cursor.flushPaused === "output_length";
        if (same && cursor.nextFlushEligibleAt && runtime.now() < cursor.nextFlushEligibleAt) return sleep(cursor.nextFlushEligibleAt);
        let receipt: InferenceReceipt | undefined;
        // Attach the inference result only in the transaction that accepted
        // its business outcome. Never attach a late reply to a new cursor.
        const observe = (cur: ConversationMemoryCursor, inserted?: number) => {
          if (liveInfo.topicId === "root" && builtinDoc) {
            recordFlushCheck(cur, { memory: builtinDoc, cid: convId }, now(), batch.items, receipt, inserted);
          }
        };
        const recordFailure = async (reason?: ConversationMemoryCursor["flushPaused"], failures = baseFailures + 1) => {
          const pause = reason ?? (failures >= 6 ? "attempt_limit" : undefined);
          const until = runtime.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
          // One subdivision per failed range, charged to the same attempt
          // budget. Neither half can recursively subdivide on failure.
          const halves = !split && !resumingOutput && failures < 6 &&
            (pause === "input_length" || pause === "output_length" || pause === "too_many_items") ? splitBatch(batch.items) : undefined;
          // A late failure has no authority to pause a newly configured model,
          // recreate a deleted cursor, or leave a notice in another project.
          await runtime.commit(async tx => {
            const st = await tx.doc(KuloStateDoc), settings = await tx.doc(SettingsAssistantDoc);
            const source = resolveLiveTopic(st, convId, settings, await tx.doc(KuloProjectsDoc));
            const mem = builtinDoc && await tx.doc(BuiltinMemoryDoc);
            if (!source || source.topic.projectId !== liveInfo.topic.projectId || (mem && (!mem.enabled || mem.unverifiedReplica ||
              mem.pendingRevokeAll || mem.engineEpoch !== builtinDoc?.engineEpoch || mem.clearTargetEpoch !== builtinDoc?.clearTargetEpoch))) return DONE;
            const cur = await attemptCursor(tx, convKey), current = (await tx.doc(AssistantDoc)).backgroundModel;
            const waiting = { status: "sleeping" as const, until, checkpoint: task.state.checkpoint };
            if (paused() || runtime.signal.aborted || (current.mode !== "local-managed" && current.mode !== "kulo-provider") ||
              workKey(convId, cur, st, current, mem) !== attemptKey) return waiting;
            if (pausedForBudget(cur, attemptKey)) return DONE;
            cur.flushAttemptKey = halves ? attemptKey : pauseKey(attemptKey, pause);
            cur.consecutiveFlushFailures = failures;
            if (failures > baseFailures) {
              delete cur.flushUnsettled;
              observe(cur);
            }
            if (!pause || halves) {
              delete cur.flushPaused;
              if (halves) {
                delete cur.nextFlushEligibleAt;
                return { status: "sleeping" as const, until: runtime.now() + 150, checkpoint: { ...checkpoint, split: halves } };
              }
              cur.nextFlushEligibleAt = until;
              return waiting;
            }
            cur.flushPaused = pause;
            delete cur.nextFlushEligibleAt;
            if (trigger === "compaction") {
              cur.pendingTargetMaxEntryId = Math.max(target, cur.pendingTargetMaxEntryId ?? 0);
              cur.pendingTrigger ??= "compaction";
              cur.pendingObservedCompactionHeadId = Math.max(task.input.observedCompactionHeadId, cur.pendingObservedCompactionHeadId ?? 0);
            }
            // Store the one visible note with the budget and the terminal task.
            // A previous root conversation remains immutable after archiving.
            const archived = Boolean(source.topic.archived && source.topic.archivedFromRoot && !source.topic.projectId);
            const dest = archived ? resolveActiveRootConversationId(st) : convId;
            const language = (await tx.doc(KuloSettingsDoc)).presentation.language ?? "zh-CN";
            const data = { at: now(), reason: pause, archived, language };
            if (!(resumingOutput && pause === "output_length") && (!archived || resolveLiveTopic(st, dest, settings)?.topicId === "root")) {
              await tx.appendEntry(MemoryFlushNotice, dest as ConversationId, { data });
            }
            const message = memoryFlushNoticeText(data);
            return { status: "terminal" as const, outcome: { status: "failed" as const, error: { message } } };
          }, context);
        };
        // Only a confirmed length pause under the previous allowance gets
        // one migration attempt. Its reservation consumes that pause on send.
        if (baseFailures >= 6 && !resumingOutput) return recordFailure("attempt_limit", baseFailures);
        const wmExisting = [
          ...(wmDoc?.buckets?.global ?? []),
          ...(liveInfo.topic.projectId ? wmDoc?.buckets?.[`project:${liveInfo.topic.projectId}`] ?? [] : []),
          ...(wmDoc?.buckets?.[`topic:${liveInfo.topicId}`] ?? []),
        ].filter((r) => r.status === "active").slice(0, 10).map((r) => ({
          id: r.id, date: r.date || undefined, category: r.category, content: r.summary,
        }));
        const userQueryParts = batch.items.filter((i) => i.role === "user").map((i) => stripStructuredQueryPrefixes(i.text)).filter(Boolean);
        const querySource = userQueryParts.length ? userQueryParts : batch.items.map((i) => stripStructuredQueryPrefixes(i.text)).filter(Boolean);
        const query = querySource.join(" ").replace(/\s+/g, " ").trim();
        const existingQueryText = query.length <= 400 ? query
          : query.slice(0, safeSliceEnd(query, 199)) + " " + query.slice(safeSliceStart(query, query.length - 199));
        const storeExisting = host.queryExistingMemories && existingQueryText
          ? await host.queryExistingMemories(compact({
            conversationId: convId, topicId: liveInfo.topicId,
            projectId: liveInfo.topic.projectId ?? undefined, queryText: existingQueryText, limit: 12,
          }), context).catch(() => [])
          : [];
        const seenExistingContent = new Set<string>(), validSupersedesIds = new Set<string>();
        const existingLines: string[] = [];
        const existingRecords = [...wmExisting, ...storeExisting];
        for (const rec of existingRecords) {
          const cleanId = rec.id.trim();
          const safeContent = host.redact(redactSecrets(redactSensitiveText(rec.content))).replace(/\s+/g, " ").trim();
          const normKey = safeContent.toLocaleLowerCase("en-US");
          if (!cleanId || !safeContent || validSupersedesIds.has(cleanId) || seenExistingContent.has(normKey)) continue;
          validSupersedesIds.add(cleanId);
          seenExistingContent.add(normKey);
          existingLines.push(`- id=${cleanId} [${rec.date || "undated"} | ${rec.category}] ${safeContent}`);
        }
        const existing = existingLines.join("\n");
        const segText = batch.items.map((i) => {
          const utcDate = i.timestamp > 0 ? formatUtcDateWithWeekday(i.timestamp) : "";
          const dateTag = utcDate ? ` date=${utcDate}` : "";
          return `[entry#${i.entryId}${dateTag} role=${i.role}${i.isPartial ? ` offset=${i.charOffset}` : ""}]\n${i.text}`;
        }).join("\n\n---\n\n");
        const userContent = [existing ? `Existing active records (cite supersedesId if corrected/resolved):\n${existing}\n` : "", `Transcript segment to extract from:\n${segText}`].filter(Boolean).join("\n");
        const authority = wmExisting.length ? authorityEpoch(await contextAuthorityStamp(h, context, convId)) : undefined;
        let rawJson: string;
        try {
          rawJson = await host.completeZeroToolJson({
            systemPrompt: trigger === "archive" ? `${FLUSH_SYSTEM_PROMPT}\n${ARCHIVE_FLUSH_HINT}` : FLUSH_SYSTEM_PROMPT,
            userContent, maxTokens: 2_048, signal: runtime.signal, diagnosticRequestId: convKey + ":" + attemptKey,
            onDiagnostic: result => { receipt = result; },
            diagnosticResult: text => parseFlushExtraction({ rawJson: text, batch: batch.items, conversationId: convId,
              topicId: liveInfo.topicId, redact: host.redact }).ok ? "ok" : "invalid_response",
            // Reserve the attempt before dispatch. A process interruption
            // after the provider has charged us must count on recovery.
            onWireSend: () => h.commit(async tx => {
              const cur = await attemptCursor(tx, convKey);
              const mem = builtinDoc && await tx.doc(BuiltinMemoryDoc);
              const current = (await tx.doc(AssistantDoc)).backgroundModel;
              if (runtime.signal.aborted || paused() || (mem && (!mem.enabled || mem.unverifiedReplica || mem.pendingRevokeAll)) ||
                workKey(convId, cur, await tx.doc(KuloStateDoc), current, mem) !== attemptKey ||
                pausedForBudget(cur, attemptKey) || (cur.flushAttemptKey === attemptKey && (cur.consecutiveFlushFailures ?? 0) > baseFailures)) {
                throw Object.assign(new Error("Memory flush configuration changed"), { code: "assistant_model_disabled" });
              }
              cur.flushAttemptKey = attemptKey;
              cur.consecutiveFlushFailures = baseFailures + 1;
              cur.flushUnsettled = true;
              delete cur.flushPaused;
              delete cur.nextFlushEligibleAt;
            }, context),
          });
        } catch (err) {
          if (runtime.signal.aborted) throw err;
          if (isRecord(err) && (err.code === "assistant_model_disabled" || err.code === "assistant_model_unavailable"
            || err.code === "ambient_model_closed")) {
            return sleep(runtime.now() + BACKOFF_BASE_MS);
          }
          const code = isRecord(err) ? err.code : undefined;
          return recordFailure(code === "assistant_model_output_length" ? "output_length"
            : code === "assistant_model_input_length" ? "input_length"
            : code === "assistant_model_thinking_configuration" ? "invalid_effort" : undefined);
        }
        const [liveState, liveProjects, personalityDoc] = await Promise.all([h.snapshot(KuloStateDoc, context), h.snapshot(KuloProjectsDoc, context), h.snapshot(PersonalityDoc, context)]);
        const liveNow = resolveLiveTopic(liveState, convId, settingsDoc, liveProjects);
        if (!liveNow) return stop();
        const forgottenTerms = forgottenForScope(personalityDoc, liveNow.topic.projectId);
        const parsed = parseFlushExtraction({
          rawJson, batch: batch.items, conversationId: convId, topicId: liveNow.topicId,
          projectId: liveNow.topic.projectId ?? undefined, redact: host.redact, forgottenTerms,
          validSupersedesIds, now: now(),
        });
        if (!parsed.ok) return recordFailure(parsed.reason === "too_many_items" ? parsed.reason : undefined);
        const verified = parsed.records.filter(rec => admitFlushEvidence(rec, isIdle, existingRecords));
        const edit = verified.find(r => r.supersedesId && wmExisting.some(prev => prev.id === r.supersedesId));
        if (isEpochStale(task.input)) return finish(target);
        const committed: WorkingMemoryRecord[] = [];
        let aborted = false, stale = false, effTopic = liveNow.topic, activeRootId = resolveActiveRootConversationId(liveState);
        await commitWorkingMemory(h, host.redact, (doc) => {
          for (const rec of verified) {
            const res = upsertWorkingMemoryRecord(doc, rec);
            if (res.inserted) committed.push(res.record);
          }
          const cur = doc.cursors[convKey] ?? { lastFlushedEntryId: 0 };
          if (!isIdle) advanceCursor(cur, batch.nextLastFlushedEntryId, batch.nextLastFlushedCharOffset, task.input.observedCompactionHeadId, now());
          else clearFlushFailures(cur);
          observe(cur, committed.length);
          doc.cursors[convKey] = cur;
        }, context, async (tx) => {
          await host.onFlushCommitInTx?.(tx, compact({
            conversationId: convId, trigger, verifiedRecords: verified, forgottenTerms,
            expectedClearEpoch: task.input.expectedClearEpoch, expectedEngineEpoch: task.input.expectedEngineEpoch,
            advanceIdleFloorEntryId: isIdle ? batch.nextLastFlushedEntryId : undefined,
            advanceIdleFloorCharOffset: isIdle ? batch.nextLastFlushedCharOffset : undefined,
          }));
        }, async (tx) => {
          if ((await tx.doc(AssistantDoc)).backgroundModel?.revision !== config.revision || runtime.signal.aborted || paused()) return !(aborted = true);
          if (authority && edit?.supersedesId) {
            try {
              await assertWorkingMemoryVersionInTx(tx, { conversationId: convId, topicId: liveInfo.topicId, authority,
                revision: wmDoc?.revision ?? 0, recordId: edit.supersedesId });
            } catch (err) {
              if (!(err instanceof KuloHttpError) || err.code !== "working_memory_conflict") throw err;
              stale = !!err.details;
              aborted = !stale;
              return false;
            }
          }
          const txState = await tx.doc(KuloStateDoc), txLive = resolveLiveTopic(txState, convId);
          if (!txLive || txLive.topic.projectId !== liveInfo.topic.projectId) return !(aborted = true);
          if (builtinDoc) {
            const memory = await tx.doc(BuiltinMemoryDoc);
            if (!memory.enabled || memory.unverifiedReplica || memory.pendingRevokeAll || memory.clearTargetEpoch !== builtinDoc.clearTargetEpoch || memory.engineEpoch !== builtinDoc.engineEpoch) {
              return !(aborted = true);
            }
          }
          if (txLive.topicId !== liveNow.topicId) {
            for (const rec of verified) {
              rec.provenance.topicId = txLive.topicId;
              if (rec.bucketId === `topic:${liveNow.topicId}`) rec.bucketId = `topic:${txLive.topicId}`;
            }
            effTopic = txLive.topic;
          }
          activeRootId = resolveActiveRootConversationId(txState);
          return true;
        });
        if (stale) return recordFailure();
        if (aborted) return stop();
        if (committed.length && host.onRecordsCommitted) await host.onRecordsCommitted(committed, context).catch(() => {});
        if (host.onFlushCommitted) await host.onFlushCommitted(context).catch(() => {});
        if (committed.length && host.onActiveRootMemoryUpdated && (effTopic.archivedFromRoot || committed.some((r) => r.bucketId === "global"))) {
          await host.onActiveRootMemoryUpdated(activeRootId, context).catch(() => {});
        }
        const more = batch.hasMoreInSlice || Boolean(page.next) || (batch.nextLastFlushedCharOffset === 0 && batch.nextLastFlushedEntryId < target);
        const done = checkpoint.batchesDone + 1;
        if (more) await sleep(runtime.now() + (done < MAX_BATCHES_PER_STEP ? 150 : 5_000), { ...checkpoint, batchesDone: done < MAX_BATCHES_PER_STEP ? done : 0 });
        else await finish(target);
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit((tx) => finishOrHandover(tx, task.input.conversationId, task.input.trigger ?? "compaction", task.input.targetMaxEntryId, { status: "aborted" }), context);
    },
  });

  // The live-task check and pending target merge share the same transaction.
  // Dropping concurrent wakes before that check would lose newer boundaries.
  const guardSchedule = async <T>(fallback: T, warnLabel: string | null, fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); }
    catch (err) {
      if (warnLabel) console.warn(warnLabel, err);
      return fallback;
    }
  };

  const scheduleTopicFlush = (
    convNum: number, targetMaxEntryId: number, observedHead: number,
    trigger: "compaction" | "archive", context: Context,
  ): Promise<MainArchiveFlushStatus> =>
    host.getHarness().commit(async (tx) => {
      if (!resolveLiveTopic(await tx.doc(KuloStateDoc), convNum, await tx.doc(SettingsAssistantDoc))) return "skipped" as MainArchiveFlushStatus;
      const wm = await tx.doc(KuloWorkingMemoryDoc), key = String(convNum), cur = wm.cursors[key] ?? { lastFlushedEntryId: 0 };
      if (!isCursorAhead(targetMaxEntryId, 0, cur.lastFlushedEntryId, cur.lastFlushedCharOffset ?? 0)) {
        if (trigger === "archive") wm.cursors[key] = clearCoveredPending(cur);
        return "already_up_to_date" as MainArchiveFlushStatus;
      }
      const live = await hasLiveFlushTask(tx, convNum);
      const held = !live && await blocked(tx, convNum, cur);
      if (trigger === "archive" || live || held) {
        cur.pendingTargetMaxEntryId = Math.max(cur.pendingTargetMaxEntryId ?? 0, targetMaxEntryId);
        if (trigger === "archive") cur.pendingTrigger = "archive";
        else {
          cur.pendingTrigger ??= "compaction";
          cur.pendingObservedCompactionHeadId = Math.max(cur.pendingObservedCompactionHeadId ?? 0, observedHead);
        }
        wm.cursors[key] = cur;
        if (live) return "merged_pending" as MainArchiveFlushStatus;
      }
      if (held) return "skipped" as MainArchiveFlushStatus;
      await spawn(tx, {
        conversationId: convNum, targetMaxEntryId: trigger === "archive" ? cur.pendingTargetMaxEntryId! : targetMaxEntryId,
        observedCompactionHeadId: observedHead, trigger,
      });
      return "scheduled" as MainArchiveFlushStatus;
    }, context);

  const scheduleForCompaction = (conversationId: ConversationId, firstKept: number, observedHead: number, context: Context = BACKGROUND_CONTEXT): Promise<boolean> => {
    const convNum = Number(conversationId);
    if (paused() || !Number.isSafeInteger(convNum) || convNum < 1 || !Number.isSafeInteger(firstKept) || firstKept <= 1 || !Number.isSafeInteger(observedHead)) return Promise.resolve(false);
    return guardSchedule(false, "[KuloMemoryFlush] Failed to schedule memory flush", async () => {
      const s = await scheduleTopicFlush(convNum, firstKept - 1, observedHead, "compaction", context);
      return s === "scheduled" || s === "merged_pending";
    });
  };

  const scheduleForArchive = (conversationId: number, tailEntryId: number, context: Context = BACKGROUND_CONTEXT): Promise<MainArchiveFlushStatus> => {
    if (paused() || !Number.isSafeInteger(conversationId) || conversationId < 1 || !Number.isSafeInteger(tailEntryId) || tailEntryId < 1) {
      return Promise.resolve("skipped");
    }
    return guardSchedule("skipped", "[KuloMemoryFlush] Failed to schedule archive flush",
      () => scheduleTopicFlush(conversationId, tailEntryId, 0, "archive", context));
  };

  const recoverPendingArchiveFlushes = async (context: Context = BACKGROUND_CONTEXT): Promise<number> => {
    if (paused()) return 0;
    const [wmDoc, state] = await Promise.all([host.getHarness().snapshot(KuloWorkingMemoryDoc, context), host.getHarness().snapshot(KuloStateDoc, context)]);
    let recovered = 0;
    for (const [convKey, cur] of Object.entries(wmDoc?.cursors ?? {})) {
      const target = cur?.pendingTargetMaxEntryId, convId = Number(convKey);
      if (!target || !isCursorAhead(target, 0, cur.lastFlushedEntryId, cur.lastFlushedCharOffset ?? 0)
        || !Number.isSafeInteger(convId) || convId < 1 || !resolveLiveTopic(state, convId)) continue;
      const result = cur.pendingTrigger === "compaction"
        ? await guardSchedule("skipped", "[KuloMemoryFlush] Failed to recover compaction",
          () => scheduleTopicFlush(convId, target, cur.pendingObservedCompactionHeadId ?? 0, "compaction", context))
        : await scheduleForArchive(convId, target, context);
      if (result === "scheduled") recovered += 1;
    }
    return recovered;
  };

  const scheduleForIdle = (input: { conversationId: number; headEntryId: number; clearEpoch: number; engineEpoch: number }, context: Context = BACKGROUND_CONTEXT): Promise<boolean> => {
    const convNum = input.conversationId;
    if (paused() || !Number.isSafeInteger(convNum) || convNum < 1 || input.headEntryId < 1) return Promise.resolve(false);
    return guardSchedule(false, null, async () => {
      let scheduled = false;
      await host.getHarness().commit(async (tx) => {
        if (await hasLiveFlushTask(tx, convNum) || await blocked(tx, convNum, (await tx.doc(KuloWorkingMemoryDoc)).cursors[String(convNum)])) return;
        await spawn(tx, {
          conversationId: convNum, targetMaxEntryId: input.headEntryId, observedCompactionHeadId: 0,
          trigger: "idle", expectedClearEpoch: input.clearEpoch, expectedEngineEpoch: input.engineEpoch,
        });
        scheduled = true;
      }, context);
      return scheduled;
    });
  };

  const abortIdleFlushTasks = async (context: Context = BACKGROUND_CONTEXT): Promise<void> => {
    const h = host.getHarness(), inspected = await h.inspect(context).catch(() => undefined);
    for (const t of inspected?.tasks ?? []) {
      if (t.record.kind === MEMORY_FLUSH_TASK_NAME && (t.record.input as unknown as MemoryFlushInput | undefined)?.trigger === "idle") {
        await h.abortTask(t.record.id as TaskId, context).catch(() => {});
      }
    }
  };

  return Object.assign(defineExtension({ name: "kulo-memory-flush", tasks: [flushTask] }), {
    flushTask, scheduleForCompaction, scheduleForArchive, recoverPendingArchiveFlushes, scheduleForIdle, abortIdleFlushTasks,
  });
}
