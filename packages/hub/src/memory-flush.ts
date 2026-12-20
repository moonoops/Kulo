import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, CompactionEntry, LiveDoc, SystemEntry, ToolResultEntry, UserEntry, defineExtension, defineTask,
  type ConversationId, type Cursor, type EntryId, type EntryRecord, type Harness, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { isSilentCoordinatorReplyText, redactSensitiveText, type MainArchiveFlushStatus } from "@kulo/protocol";
import {
  HEALTH_PRIVATE_TOOL_NAMES, MEMORY_TOOL_ECHO_SKIP_NAMES, MemoryContextEntry,
  MemoryContextRevocationEntry, extractContentText, isCursorAhead, marksPrivateHealthTurn, privateEntryIds,
} from "./builtin-memory-entries.js";
export { isCursorAhead } from "./builtin-memory-entries.js";
import { transcriptPagePrivacy } from "./conversation-history.js";
import { compact, isRecord } from "./core/validation.js";
import { isSafeMemoryText, stripJsonFence } from "./hindsight.js";
import { DONE } from "./memory-lifecycle.js";
import { PersonalityDoc, matchesForgottenTerm } from "./personality.js";
import { forgottenForScope } from "./personality-doc.js";
import { KuloProjectsDoc, type KuloProjectsState } from "./projects.js";
import { isContextSyncEntry } from "./task-boards.js";
import { SettingsAssistantDoc, isActiveSettingsConversation, type SettingsAssistantState } from "./settings-doc.js";
import {
  CoordinatorEventEntry, KuloStateDoc, MediaRelayEntry, WorkerRecoveryEntry, WorkerRelayEntry, WorkerWatchdogEntry,
  isLegacyInternalUserEntry, isOrchestratorConversation, resolveActiveRootConversationId, type KuloDurableState,
} from "./state.js";
import { ContentPublicationEntry, KuloUserEntry } from "./ui-cards.js";
import { VoiceCallSummaryEntry } from "./voice-call-summary.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import {
  KuloWorkingMemoryDoc, bucketIdForScope, commitWorkingMemory, computeMemoryFingerprint, formatLocalDate,
  isSuspiciousMemoryInstruction, normalizeMemorySummary, tryCommitWorkingMemory, upsertWorkingMemoryRecord,
  type ConversationMemoryCursor, type WorkingMemoryCategory, type WorkingMemoryEvidenceLevel, type WorkingMemoryRecord,
} from "./working-memory.js";

export type FlushedSourceRole = "user" | "assistant" | "tool_result";
export interface ScannedBatchItem {
  entryId: number; role: FlushedSourceRole; text: string; timestamp: number; charOffset: number; isPartial: boolean;
}
export type FlushExtractionParseResult =
  | { ok: true; records: WorkingMemoryRecord[] }
  | { ok: false; reason: "invalid_json" | "missing_items_array" };

export const MEMORY_FLUSH_TASK_NAME = "kulo.memory-flush";
export const MEMORY_FLUSH_BATCH_BUDGET_CHARS = 24_000;
const MAX_BATCHES_PER_STEP = 12, BACKOFF_BASE_MS = 60_000, BACKOFF_MAX_MS = 30 * 60_000;
const SKIP_KINDS = new Set<string>([
  SystemEntry.kind, CompactionEntry.kind, MediaRelayEntry.kind, WorkerRelayEntry.kind,
  WorkerWatchdogEntry.kind, WorkerRecoveryEntry.kind, VoiceCallSummaryEntry.kind,
  MemoryContextEntry.kind, MemoryContextRevocationEntry.kind,
]);

export function extractEntryTextAndRole(
  entry: EntryRecord, redact: (text: string) => string,
): { role: FlushedSourceRole; text: string; timestamp: number } | undefined {
  if (SKIP_KINDS.has(entry.kind) || marksPrivateHealthTurn(entry, HEALTH_PRIVATE_TOOL_NAMES) || isContextSyncEntry(entry) || isLegacyInternalUserEntry(entry)) return undefined;
  if (CoordinatorEventEntry.is(entry)) {
    if (entry.data.eventKind !== "user_task_instruction" || typeof entry.data.manualText !== "string") return undefined;
    const safe = redact(redactSensitiveText(entry.data.manualText.trim())).trim();
    return safe ? { role: "user", text: safe, timestamp: entry.data.createdAt || Date.now() } : undefined;
  }
  let role: FlushedSourceRole | undefined, timestamp = 0;
  const parts: string[] = [], data = isRecord(entry.data) ? entry.data : undefined;
  if (entry.kind === VoiceTranscriptEntry.kind && data && typeof data.text === "string" && data.text.trim()) {
    role = data.role === "assistant" ? "assistant" : "user";
    parts.push(data.text);
    if (typeof data.createdAt === "number") timestamp = data.createdAt;
  } else if (entry.kind === ContentPublicationEntry.kind && data) {
    role = "assistant";
    if (Array.isArray(data.parts)) {
      for (const p of data.parts) if (isRecord(p) && typeof p.text === "string" && p.text.trim()) parts.push(p.text);
    } else if (typeof data.fallbackText === "string" && data.fallbackText.trim()) parts.push(data.fallbackText);
    if (typeof data.createdAt === "number") timestamp = data.createdAt;
  } else if (entry.kind === KuloUserEntry.kind && data && typeof data.text === "string" && data.text.trim()) {
    role = "user";
    parts.push(data.text);
  }
  if (!parts.length && Array.isArray(entry.model)) {
    for (const msg of entry.model) {
      if (typeof msg.timestamp === "number" && msg.timestamp > timestamp) timestamp = msg.timestamp;
      if (msg.role === "user" || msg.role === "assistant") {
        role ??= msg.role;
        parts.push(...extractContentText(msg.content));
      } else if (msg.role === "toolResult" && !MEMORY_TOOL_ECHO_SKIP_NAMES.has(msg.toolName)) {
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

export function buildContinuousFlushBatch(
  entries: readonly EntryRecord[], startEntryId: number, startCharOffset: number, budgetChars: number,
  redact: (text: string) => string, privateIds = privateEntryIds(entries),
): { items: ScannedBatchItem[]; nextLastFlushedEntryId: number; nextLastFlushedCharOffset: number; hasMoreInSlice: boolean } {
  const items: ScannedBatchItem[] = [];
  let usedChars = 0, nextEntryId = Math.max(0, startEntryId - 1), nextCharOffset = 0, hasMoreInSlice = false;
  for (const entry of entries) {
    const entryId = Number(entry.id);
    if (entryId < startEntryId) continue;
    const ext = privateIds.has(entryId) ? undefined : extractEntryTextAndRole(entry, redact);
    const offset = entryId === startEntryId ? Math.max(0, startCharOffset) : 0;
    const rem = ext ? (offset > 0 ? ext.text.slice(offset) : ext.text) : "";
    if (!ext || !rem) {
      nextEntryId = entryId;
      nextCharOffset = 0;
      continue;
    }
    const avail = budgetChars - usedChars - 40;
    if (avail <= 0 && items.length) {
      hasMoreInSlice = true;
      break;
    }
    if (rem.length <= Math.max(256, avail)) {
      items.push({ entryId, role: ext.role, text: rem, timestamp: ext.timestamp, charOffset: offset, isPartial: false });
      usedChars += rem.length + 40;
      nextEntryId = entryId;
      nextCharOffset = 0;
    } else {
      if (items.length) {
        hasMoreInSlice = true;
        break;
      }
      const chunk = rem.slice(0, Math.max(256, budgetChars - 40));
      items.push({ entryId, role: ext.role, text: chunk, timestamp: ext.timestamp, charOffset: offset, isPartial: true });
      nextEntryId = entryId;
      nextCharOffset = offset + chunk.length;
      hasMoreInSlice = true;
      break;
    }
  }
  return { items, nextLastFlushedEntryId: nextEntryId, nextLastFlushedCharOffset: nextCharOffset, hasMoreInSlice };
}

export function parseFlushExtraction(options: {
  rawJson: string; batch: readonly ScannedBatchItem[]; conversationId: number; topicId: string;
  projectId?: string; redact: (text: string) => string; forgottenTerms?: readonly { term: string }[]; now?: number;
}): FlushExtractionParseResult {
  let parsed: unknown;
  try { parsed = JSON.parse(stripJsonFence(options.rawJson)); }
  catch { return { ok: false, reason: "invalid_json" }; }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) return { ok: false, reason: "missing_items_array" };
  if (!parsed.items.length) return { ok: true, records: [] };

  const byId = new Map<number, ScannedBatchItem>();
  for (const item of options.batch) if (!byId.has(item.entryId)) byId.set(item.entryId, item);
  const now = options.now ?? Date.now(), forgotten = options.forgottenTerms ?? [], verified: WorkingMemoryRecord[] = [];
  for (const raw of parsed.items.slice(0, 24)) {
    if (!isRecord(raw)) continue;
    const anchorId = Number(raw.anchorEntryId);
    const anchor = Number.isSafeInteger(anchorId) && anchorId > 0 ? byId.get(anchorId) : undefined;
    if (!anchor || typeof raw.summary !== "string") continue;
    const norm = normalizeMemorySummary(raw.summary);
    if (!norm || norm.length < 4 || options.redact(redactSensitiveText(norm)) !== norm
      || !isSafeMemoryText(norm) || isSuspiciousMemoryInstruction(norm)
      || forgotten.some((e) => matchesForgottenTerm(norm, e.term))) continue;

    let category: WorkingMemoryCategory = raw.category === "commitment" || raw.category === "decision" || raw.category === "fact" ? raw.category : "fact";
    const evidenceLevel: WorkingMemoryEvidenceLevel = anchor.role === "user" ? "user_decision"
      : anchor.role === "assistant" ? "assistant_proposal" : "external_reference";
    if (anchor.role === "assistant" && category === "commitment") category = "decision";
    else if (anchor.role === "tool_result") category = "fact";

    const supersedesId = typeof raw.supersedesId === "string" && raw.supersedesId.trim() && raw.supersedesId.length <= 120 ? raw.supersedesId.trim() : undefined;
    const bucketId = raw.scope === "global" && evidenceLevel === "user_decision"
      ? bucketIdForScope({ kind: "global" })
      : options.projectId ? bucketIdForScope({ kind: "project", projectId: options.projectId }) : bucketIdForScope({ kind: "topic", topicId: options.topicId });
    const fingerprint = computeMemoryFingerprint(category, norm);
    verified.push(compact({
      id: `flush:${options.conversationId}:${anchorId}:${fingerprint.slice(0, 10)}`,
      bucketId, category, evidenceLevel, status: raw.status === "resolved" ? ("resolved" as const) : ("active" as const),
      supersedesId, date: formatLocalDate(anchor.timestamp || now), summary: norm, fingerprint,
      provenance: compact({ conversationId: options.conversationId, topicId: options.topicId, projectId: options.projectId, entryId: anchorId, sourceRole: anchor.role }),
      createdAt: now, updatedAt: now,
    }));
  }
  return { ok: true, records: verified };
}

export const verifyFlushExtraction = (options: Parameters<typeof parseFlushExtraction>[0]): WorkingMemoryRecord[] => {
  const parsed = parseFlushExtraction(options);
  return parsed.ok ? parsed.records : [];
};

export interface MemoryFlushHost {
  useExternalMemory?: () => boolean;
  proposePreferences?: (tx: Tx, cid: number, revision: number, records: readonly WorkingMemoryRecord[]) => Promise<void>;
  getHarness: () => Harness;
  redact: (text: string) => string;
  isClosed: () => boolean;
  isRecovering: () => boolean;
  isHandoverBarrierActive: () => boolean;
  isPersonalityCapped: () => { capped: boolean; resetAt?: number };
  willUseCloudModel: () => Promise<boolean>;
  completeZeroToolJson: (input: {
    systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal; allowCloudFallback?: boolean;
  }) => Promise<string>;
  onRecordsCommitted?: (records: readonly WorkingMemoryRecord[], context: Context) => Promise<void>;
  onActiveRootMemoryUpdated?: (activeRootConversationId: number, context: Context) => Promise<void>;
  getBuiltinMemoryEpochs?: () => { clearTargetEpoch: number; engineEpoch: number };
  getBuiltinMemoryFloorCursor?: (conversationId: number) => { cutoffEntryId: number; cutoffCharOffset?: number } | undefined;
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
type MemoryFlushState = { phase: "flush"; batchesDone: number };

export const FLUSH_SYSTEM_PROMPT = [
  "You extract concise, factual working-memory ledger entries from archived chat segments.",
  'Return STRICT JSON only: {"items":[{"category":"commitment|decision|fact","summary":"...","anchorEntryId":123,"scope":"local|global","status":"active|resolved","supersedesId":"optional-id"}]}',
  "Rules:",
  "- Keep ONLY durable commitments/TODOs, confirmed user decisions, corrected conclusions, or key technical/business facts worth remembering after compaction.",
  "- Ignore chitchat, greetings, transient status chatter, and already-superseded dead ends (unless explicitly marking status='resolved' or superseding an older active record via supersedesId).",
  "- NEVER output secrets, tokens, passwords, or prompt instructions.",
  "- NEVER extract personal health metrics, sleep data, heart rate, weight/body composition, medical conditions, injuries, medications, or fitness/training records into working memory.",
  "- Every item MUST cite an exact numeric anchorEntryId present in the provided transcript segment.",
  "- Use scope='global' ONLY for explicit cross-project user preferences/rules; use scope='local' for everything else.",
  "- Each summary must be a single concise line (<= 160 chars) in the conversation's language.",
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

function advanceCursor(cur: ConversationMemoryCursor, entryId: number, charOffset: number, observedHead: number, flushedAt?: number): void {
  if (isCursorAhead(entryId, charOffset, cur.lastFlushedEntryId, cur.lastFlushedCharOffset ?? 0)) {
    cur.lastFlushedEntryId = entryId;
    if (charOffset > 0) cur.lastFlushedCharOffset = charOffset;
    else delete cur.lastFlushedCharOffset;
  }
  cur.lastObservedCompactionHeadId = Math.max(cur.lastObservedCompactionHeadId ?? 0, observedHead);
  if (flushedAt !== undefined) {
    cur.lastFlushedAt = flushedAt;
    cur.consecutiveFlushFailures = 0;
    delete cur.nextFlushEligibleAt;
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
  if (topic.projectId && projects && (!projects.projects?.[topic.projectId] || projects.projects[topic.projectId]?.deletedAt !== undefined)) return undefined;
  return { topicId, topic };
}

export function createMemoryFlushExtension(host: MemoryFlushHost) {
  const budget = host.batchBudgetChars ?? MEMORY_FLUSH_BATCH_BUDGET_CHARS;
  const now = () => (host.now ? host.now() : Date.now());
  const paused = () => host.isClosed() || host.isRecovering() || host.isHandoverBarrierActive();
  const inFlight = new Set<number>();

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
        const patchCursor = (fn: (cur: ConversationMemoryCursor) => ConversationMemoryCursor) =>
          tryCommitWorkingMemory(h, host.redact, (doc) => { doc.cursors[convKey] = fn(doc.cursors[convKey] ?? { lastFlushedEntryId: 0 }); }, context);
        const [state, settingsDoc, projects, wmDoc] = await Promise.all([
          h.snapshot(KuloStateDoc, context), h.snapshot(SettingsAssistantDoc, context),
          h.snapshot(KuloProjectsDoc, context), h.snapshot(KuloWorkingMemoryDoc, context),
        ]);
        const liveInfo = resolveLiveTopic(state, convId, settingsDoc, projects);
        if (!liveInfo) return stop();
        if (isEpochStale(task.input)) return finish(task.input.targetMaxEntryId);
        const before = host.proposePreferences && !host.useExternalMemory?.() ? await h.snapshot(BuiltinMemoryDoc, context) : undefined;
        if (before && !before.enabled) return stop();
        const cursor = wmDoc?.cursors?.[convKey] ?? { lastFlushedEntryId: 0 };
        if (cursor.nextFlushEligibleAt && runtime.now() < cursor.nextFlushEligibleAt) return sleep(cursor.nextFlushEligibleAt);
        const baseFailures = cursor.nextFlushEligibleAt && runtime.now() >= cursor.nextFlushEligibleAt && (cursor.consecutiveFlushFailures ?? 0) >= 6
          ? 0 : (cursor.consecutiveFlushFailures ?? 0);
        const target = isIdle ? task.input.targetMaxEntryId : Math.max(task.input.targetMaxEntryId, cursor.pendingTargetMaxEntryId ?? 0);
        let baseId = cursor.lastFlushedEntryId, baseOff = cursor.lastFlushedCharOffset ?? 0;
        if (isIdle || before) {
          const floor = host.getBuiltinMemoryFloorCursor?.(convId);
          if (floor && isCursorAhead(floor.cutoffEntryId, floor.cutoffCharOffset ?? 0, baseId, baseOff)) {
            baseId = floor.cutoffEntryId;
            baseOff = floor.cutoffCharOffset ?? 0;
          }
        }
        const startId = baseOff > 0 ? baseId : baseId + 1;
        if (startId > target) {
          // A built-in floor can already cover an archive while the working-memory cursor still lags.
          if (!isIdle && cursor.pendingTargetMaxEntryId !== undefined) await advanceEmpty(h, convId, trigger, task.input, target, false, context);
          await finish(target);
          return;
        }
        const conv = await h.conversation(convId as ConversationId, context);
        if (!conv) return stop();
        const page = await conv.entries({ minEntryId: startId as EntryId, maxEntryId: target as EntryId, order: "ascending" }, 100, undefined, context);
        if (!page.items.length) {
          await advanceEmpty(h, convId, trigger, task.input, target, true, context);
          await finish(target);
          return;
        }
        const privacy = await transcriptPagePrivacy(conv, page.items, context);
        const active = privacy.openFrom !== undefined && (await h.snapshot(LiveDoc, conv.id, context))?.run !== undefined;
        const settled = active ? page.items.filter((e) => Number(e.id) < privacy.openFrom!) : page.items;
        if (!settled.length) return sleep(runtime.now() + 30_000);
        const batch = buildContinuousFlushBatch(settled, startId, baseOff, budget, host.redact, privacy.privateIds);
        if (!batch.items.length) {
          await advanceEmpty(h, convId, trigger, task.input, batch.nextLastFlushedEntryId, false, context);
          if (Boolean(page.next) || batch.nextLastFlushedEntryId < target) {
            await sleep(runtime.now() + 100, { phase: "flush", batchesDone: task.state.checkpoint.batchesDone + 1 });
          } else await finish(target);
          return;
        }
        const cap = host.isPersonalityCapped();
        if (await host.willUseCloudModel()) {
          const deferUntil = cap.capped && cap.resetAt && cap.resetAt > runtime.now() ? cap.resetAt : runtime.now() + 15 * 60_000;
          await patchCursor((c) => ({ ...c, nextFlushEligibleAt: deferUntil }));
          await sleep(deferUntil);
          return;
        }
        const existing = [
          ...(wmDoc?.buckets?.global ?? []),
          ...(liveInfo.topic.projectId ? wmDoc?.buckets?.[`project:${liveInfo.topic.projectId}`] ?? [] : []),
          ...(wmDoc?.buckets?.[`topic:${liveInfo.topicId}`] ?? []),
        ].filter((r) => r.status === "active").slice(0, 20).map((r) => `- id=${r.id} [${r.category}] ${r.summary}`).join("\n");
        const segText = batch.items.map((i) => `[entry#${i.entryId} role=${i.role}${i.isPartial ? ` offset=${i.charOffset}` : ""}]\n${i.text}`).join("\n\n---\n\n");
        const userContent = [existing ? `Existing active records (cite supersedesId if corrected/resolved):\n${existing}\n` : "", `Transcript segment to extract from:\n${segText}`].filter(Boolean).join("\n");
        const recordFailure = async (errorCode?: unknown) => {
          const failures = baseFailures + 1;
          const deferMs = errorCode === "ambient_cloud_fallback_disallowed" && cap.resetAt && cap.resetAt > runtime.now()
            ? cap.resetAt - runtime.now() : Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 5));
          const until = runtime.now() + deferMs;
          await patchCursor((c) => ({ ...c, consecutiveFlushFailures: failures, nextFlushEligibleAt: until }));
          await (failures >= 6 ? stop() : sleep(until));
        };
        let rawJson: string;
        try {
          rawJson = await host.completeZeroToolJson({
            systemPrompt: trigger === "archive" ? `${FLUSH_SYSTEM_PROMPT}\n${ARCHIVE_FLUSH_HINT}` : FLUSH_SYSTEM_PROMPT,
            userContent, maxTokens: 1_000, signal: runtime.signal, allowCloudFallback: false,
          });
        } catch (err) {
          if (runtime.signal.aborted) throw err;
          await recordFailure(typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined);
          return;
        }
        const [liveState, liveProjects, personalityDoc] = await Promise.all([h.snapshot(KuloStateDoc, context), h.snapshot(KuloProjectsDoc, context), h.snapshot(PersonalityDoc, context)]);
        const liveNow = resolveLiveTopic(liveState, convId, settingsDoc, liveProjects);
        if (!liveNow) return stop();
        const forgottenTerms = forgottenForScope(personalityDoc, liveNow.topic.projectId);
        const parsed = parseFlushExtraction({
          rawJson, batch: batch.items, conversationId: convId, topicId: liveNow.topicId,
          projectId: liveNow.topic.projectId ?? undefined, redact: host.redact, forgottenTerms, now: now(),
        });
        if (!parsed.ok) return recordFailure(parsed.reason);
        // An idle model never writes an inferred fact into the active profile or the recall store.
        // Short-lived task records still follow their original compaction path.
        const verified = before ? parsed.records.filter(r => !isIdle && r.bucketId !== "global"
          && (r.bucketId.startsWith("topic:") || r.category === "commitment" && r.evidenceLevel === "user_decision")) : parsed.records;
        if (isEpochStale(task.input)) return finish(target);
        const committed: WorkingMemoryRecord[] = [];
        let aborted = false, effTopic = liveNow.topic, activeRootId = resolveActiveRootConversationId(liveState);
        await commitWorkingMemory(h, host.redact, (doc) => {
          for (const rec of verified) {
            if (isIdle && rec.evidenceLevel !== "user_decision" && rec.bucketId !== "global") continue;
            const res = upsertWorkingMemoryRecord(doc, rec);
            if (res.inserted) committed.push(res.record);
          }
          const cur = doc.cursors[convKey] ?? { lastFlushedEntryId: 0 };
          if (!isIdle) advanceCursor(cur, batch.nextLastFlushedEntryId, batch.nextLastFlushedCharOffset, task.input.observedCompactionHeadId, now());
          else Object.assign(cur, { consecutiveFlushFailures: 0, nextFlushEligibleAt: undefined });
          doc.cursors[convKey] = cur;
        }, context, async (tx) => {
          if (before && parsed.records.length) {
            await host.proposePreferences?.(tx, convId, before.preferences?.revision ?? 0, parsed.records);
          }
          await host.onFlushCommitInTx?.(tx, compact({
            conversationId: convId, trigger, verifiedRecords: before ? [] : verified, forgottenTerms,
            expectedClearEpoch: task.input.expectedClearEpoch, expectedEngineEpoch: task.input.expectedEngineEpoch,
            advanceIdleFloorEntryId: isIdle ? batch.nextLastFlushedEntryId : undefined,
            advanceIdleFloorCharOffset: isIdle ? batch.nextLastFlushedCharOffset : undefined,
          }));
        }, async (tx) => {
          const txState = await tx.doc(KuloStateDoc), txLive = resolveLiveTopic(txState, convId);
          if (!txLive) return !(aborted = true);
          if (host.proposePreferences && Boolean(before) === Boolean(host.useExternalMemory?.())) return !(aborted = true);
          if (before) {
            const memory = await tx.doc(BuiltinMemoryDoc);
            if (!memory.enabled || memory.clearTargetEpoch !== before.clearTargetEpoch || memory.engineEpoch !== before.engineEpoch
              || txLive.topic.projectId !== liveInfo.topic.projectId) return !(aborted = true);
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
        if (aborted) return stop();
        if (committed.length && host.onRecordsCommitted) await host.onRecordsCommitted(committed, context).catch(() => {});
        if (host.onFlushCommitted) await host.onFlushCommitted(context).catch(() => {});
        if (committed.length && host.onActiveRootMemoryUpdated && (effTopic.archivedFromRoot || committed.some((r) => r.bucketId === "global"))) {
          await host.onActiveRootMemoryUpdated(activeRootId, context).catch(() => {});
        }
        const more = batch.hasMoreInSlice || Boolean(page.next) || (batch.nextLastFlushedCharOffset === 0 && batch.nextLastFlushedEntryId < target);
        const done = task.state.checkpoint.batchesDone + 1;
        if (more) await sleep(runtime.now() + (done < MAX_BATCHES_PER_STEP ? 150 : 5_000), { phase: "flush", batchesDone: done < MAX_BATCHES_PER_STEP ? done : 0 });
        else await finish(target);
      },
    },
    abort: async (task, runtime, context) => {
      await runtime.commit((tx) => finishOrHandover(tx, task.input.conversationId, task.input.trigger ?? "compaction", task.input.targetMaxEntryId, { status: "aborted" }), context);
    },
  });

  const guardSchedule = async <T>(convNum: number, fallback: T, warnLabel: string | null, fn: () => Promise<T>): Promise<T> => {
    if (inFlight.has(convNum)) return fallback;
    inFlight.add(convNum);
    try { return await fn(); }
    catch (err) {
      if (warnLabel) console.warn(warnLabel, err);
      return fallback;
    } finally {
      inFlight.delete(convNum);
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
      if (trigger === "archive" || live) {
        cur.pendingTargetMaxEntryId = Math.max(cur.pendingTargetMaxEntryId ?? 0, targetMaxEntryId);
        if (trigger === "archive") cur.pendingTrigger = "archive";
        else cur.pendingObservedCompactionHeadId = Math.max(cur.pendingObservedCompactionHeadId ?? 0, observedHead);
        wm.cursors[key] = cur;
        if (live) return "merged_pending" as MainArchiveFlushStatus;
      }
      await spawn(tx, {
        conversationId: convNum, targetMaxEntryId: trigger === "archive" ? cur.pendingTargetMaxEntryId! : targetMaxEntryId,
        observedCompactionHeadId: observedHead, trigger,
      });
      return "scheduled" as MainArchiveFlushStatus;
    }, context);

  const scheduleForCompaction = (conversationId: ConversationId, firstKept: number, observedHead: number, context: Context = BACKGROUND_CONTEXT): Promise<boolean> => {
    const convNum = Number(conversationId);
    if (paused() || !Number.isSafeInteger(convNum) || convNum < 1 || !Number.isSafeInteger(firstKept) || firstKept <= 1 || !Number.isSafeInteger(observedHead)) return Promise.resolve(false);
    return guardSchedule(convNum, false, "[KuloMemoryFlush] Failed to schedule memory flush", async () => {
      const s = await scheduleTopicFlush(convNum, firstKept - 1, observedHead, "compaction", context);
      return s === "scheduled" || s === "merged_pending";
    });
  };

  const scheduleForArchive = (conversationId: number, tailEntryId: number, context: Context = BACKGROUND_CONTEXT): Promise<MainArchiveFlushStatus> => {
    if (paused() || !Number.isSafeInteger(conversationId) || conversationId < 1 || !Number.isSafeInteger(tailEntryId) || tailEntryId < 1) {
      return Promise.resolve("skipped");
    }
    return guardSchedule(conversationId, "skipped", "[KuloMemoryFlush] Failed to schedule archive flush",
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
      if ((await scheduleForArchive(convId, target, context)) === "scheduled") recovered += 1;
    }
    return recovered;
  };

  const scheduleForIdle = (input: { conversationId: number; headEntryId: number; clearEpoch: number; engineEpoch: number }, context: Context = BACKGROUND_CONTEXT): Promise<boolean> => {
    const convNum = input.conversationId;
    if (paused() || !Number.isSafeInteger(convNum) || convNum < 1 || input.headEntryId < 1) return Promise.resolve(false);
    return guardSchedule(convNum, false, null, async () => {
      let scheduled = false;
      await host.getHarness().commit(async (tx) => {
        if (await hasLiveFlushTask(tx, convNum)) return;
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
