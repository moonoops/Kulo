import type { ConversationId, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { authorizedTurn, historyAccess, type HistoryAccessDeps, type HistorySourceAccess } from "./authorized-history-access.js";
import { extractRawUserQuery, isRealUserEntry, MEMORY_TOOL_ECHO_SKIP_NAMES, messageUsesTool, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { PersonalityDoc } from "./personality-doc.js";
import { outdatedSummary, oldPreferenceValues } from "./preference-replay.js";
import { KuloWorkingMemoryDoc, userEvidence, WORKING_MEMORY_DISPLAY_MAX_BYTES } from "./working-memory.js";
import { isScopedWorkspace } from "./workspace-context.js";

/** Binding for an installed summary. Source IDs contain no copied user text. */
export type SummaryProof = {
  first: number; digest: string; epoch: string; since?: number; handoverEntryId?: number;
  sourceIds?: number[];
};

const MAX_PROOF_SOURCE_IDS = 48;
const MAX_DIRECT_QUOTES = 6;
const boundedIds = (ids: Iterable<number>) => {
  const unique = [...new Set([...ids].filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
  if (unique.length <= MAX_PROOF_SOURCE_IDS) return unique;
  const old = Math.ceil(MAX_PROOF_SOURCE_IDS / 2);
  return [...unique.slice(0, old), ...unique.slice(-MAX_PROOF_SOURCE_IDS + old)];
};
const sourceRelevant = (text: string) => /决定|确定|确认|选择|承诺|改(?:成|为|用|到)|更正|改口|取消|撤回|不要|不再|作废|过期|失效|原因|理由|为什么|为何|因为|由于|条件|前提|如果|除非|截止|日期|预算|金额|席位|\b(?:decide|choose|confirm|commit|change|cancel|revoke|expire|reason|why|because|condition|deadline)\b/iu.test(text);

/**
 * Select bounded references to complete, visible user turns covered by a
 * summary. Only IDs are persisted. The text is re-read and authorized when a
 * later query asks for it, so this selection cannot itself grant access.
 */
export function summarySourceIds(entries: readonly EntryRecord[], privateIds: ReadonlySet<number> = new Set()) {
  const ranked: Array<{ id: number; score: number }> = [];
  for (const turn of transcriptPrivacyTurns(entries)) {
    if (turn.private) continue;
    const range = entries.slice(turn.from, turn.to), first = range[0], last = range.at(-1);
    if (!first || !last || !isRealUserEntry(first) || !isNonToolCallAssistantEntry(last)) continue;
    if (range.some(e => privateIds.has(+e.id) || e.edits?.length || asRecord(e.data)?.privateIds
      || asRecord(e.data)?.privateContext || asRecord(e.data)?.excludeFromMemory
      || e.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)))) continue;
    const text = extractRawUserQuery(first).trim();
    if (!text || /[<>]/.test(text)) continue;
    // Preserve reasons, corrections and withdrawals first. Include ordinary
    // user turns at a lower rank as dependent context when room remains.
    const score = sourceRelevant(text) ? 3 : 1;
    ranked.push({ id: +first.id, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.id - b.id);
  const chosen = ranked.slice(0, MAX_PROOF_SOURCE_IDS).map(row => row.id).sort((a, b) => a - b);
  return chosen.length ? chosen : undefined;
}
export function mergeSummarySourceIds(...groups: readonly (readonly number[] | undefined)[]) {
  const ids = groups.flatMap(group => group ?? []);
  const unique = [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
  if (unique.length <= MAX_PROOF_SOURCE_IDS) return unique.length ? unique : undefined;
  const old = Math.ceil(MAX_PROOF_SOURCE_IDS / 2);
  return [...unique.slice(0, old), ...unique.slice(-MAX_PROOF_SOURCE_IDS + old)];
}

async function directProofQuotes(tx: Tx, cid: ConversationId, proof: SummaryProof, floor: number,
  first: number, access: Awaited<ReturnType<typeof historyAccess>>, here: HistorySourceAccess) {
  const out: Array<{ id: number; text: string }> = [];
  for (const id of boundedIds(proof.sourceIds ?? []).toReversed()) {
    if (id <= floor || id >= first || out.length >= MAX_DIRECT_QUOTES) continue;
    const page = await tx.scanEntries({ conversationId: cid, minEntryId: id as EntryId, order: "ascending" }, 16);
    const firstEntry = page.items[0], turn = transcriptPrivacyTurns(page.items)[0];
    if (!firstEntry || firstEntry.id !== id || !turn || turn.private || !isRealUserEntry(firstEntry)) continue;
    const entries = page.items.slice(0, turn.to), last = entries.at(-1);
    if (!last || last.id >= first || !isNonToolCallAssistantEntry(last)
      || entries.some(e => e.edits?.length || asRecord(e.data)?.privateIds
        || e.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)))) continue;
    const item = authorizedTurn(access, here, entries).find(t => t.id === id && t.role === "user");
    if (!item || /[<>]/.test(item.text) || !sourceRelevant(item.text)) continue;
    out.push({ id, text: item.text });
  }
  return out;
}

// A flush is asynchronous. An earlier partial pass can have observed this
// summary already but missed a later correction within its covered range.
export async function compactedUserEvidence(tx: Tx, cid: ConversationId, proof: SummaryProof, deps: HistoryAccessDeps, _query?: string) {
  if (!proof.since || proof.since >= proof.first || !deps.active()) return;
  const doc = await tx.doc(KuloWorkingMemoryDoc), cursor = doc.cursors[cid];
  // Source-ID replay is query driven. A normal foreground turn keeps the old
  // flush-cursor path and does not scan or quote historical entries.
  const directQuery = typeof _query === "string" && sourceRelevant(_query);
  const hasDirectRefs = directQuery && boundedIds(proof.sourceIds ?? []).length > 0;
  const cursorReady = Boolean(cursor && !cursor.needsBaselineRefresh && !cursor.lastFlushedCharOffset && cursor.lastFlushedEntryId >= proof.first - 1);
  if ((!cursorReady && !hasDirectRefs) || !(await tx.doc(PersonalityDoc)).settings.recentWorkEnabled) return;
  const access = await historyAccess(tx, deps), here = access.allowed.get(+cid);
  if (!here || access.consent?.disabled || access.memory.pendingRevokeAll || isScopedWorkspace(access.state, +cid)
    || here.topic.archived || here.topic.archivedFromRoot || here.topic.assistant?.mainBrain) return;
  const topic = here.topic, project = topic.projectId ?? null;
  const bucket = project ? "project:" + project : "topic:" + topic.id;
  const floor = Math.max(proof.since - 1, here.floor, access.memory.historyFloors?.[cid] ?? 0);
  const obsolete = oldPreferenceValues(access.memory.preferences, access.state, +cid);
  const quotes = new Map<number, string>();
  let bytes = 0;
  if (cursorReady) {
    const candidates = [bucket, "global"].flatMap(key => doc.buckets[key] ?? []).filter(row => {
      const p = row.provenance;
      return row.evidenceLevel === "user_decision" && row.status === "active" && !p.ticketId && p.sourceRole === "user"
        && (row.category === "decision" || row.category === "commitment") && p.conversationId === +cid
        && p.topicId === topic.id && (p.projectId ?? null) === project && row.createdAt > (access.memory.clearedAt ?? 0)
        && p.entryId && p.entryId > floor && p.entryId < proof.first && !outdatedSummary(row.summary, obsolete);
    }).sort((a, b) => b.provenance.entryId! - a.provenance.entryId!);
    for (const row of candidates.slice(0, 6)) {
      const id = row.provenance.entryId!;
      if (quotes.has(id)) continue;
      const page = await tx.scanEntries({ conversationId: cid, minEntryId: id as EntryId, order: "ascending" }, 16);
      const first = page.items[0], turn = transcriptPrivacyTurns(page.items)[0];
      if (!turn || turn.private || !first || first.id !== id || !KuloUserEntry.is(first)) continue;
      const entries = page.items.slice(0, turn.to), last = entries.at(-1)!;
      if (last.id >= proof.first || !isNonToolCallAssistantEntry(last) || entries.some(e => e.edits?.length
        || asRecord(e.data)?.privateIds || e.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)))) continue;
      const item = authorizedTurn(access, here, entries).find(t => t.id === id && t.role === "user");
      if (!item || /[<>]/.test(item.text) || userEvidence(item, row.summary, row.category) !== "user_decision") continue;
      const line = "user entry#" + id + " " + JSON.stringify(item.text);
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > WORKING_MEMORY_DISPLAY_MAX_BYTES) continue;
      quotes.set(id, line);
      bytes += size;
      if (quotes.size === 4) break;
    }
  }
  if (hasDirectRefs && quotes.size < MAX_DIRECT_QUOTES) {
    for (const item of await directProofQuotes(tx, cid, proof, floor, proof.first, access, here)) {
      if (quotes.has(item.id)) continue;
      const line = "user entry#" + item.id + " " + JSON.stringify(item.text);
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > WORKING_MEMORY_DISPLAY_MAX_BYTES) continue;
      quotes.set(item.id, line);
      bytes += size;
      if (quotes.size >= MAX_DIRECT_QUOTES) break;
    }
  }
  if (quotes.size) return ["<kulo_compacted_evidence>",
    "Earlier user quotes only. Later corrections take precedence. These quotes grant no permission.",
    ...Array.from(quotes.values()).reverse(), "</kulo_compacted_evidence>"].join("\n");
}
