import type { ConversationId, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { authorizedTurn, historyAccess, type HistoryAccessDeps, type HistorySourceAccess } from "./authorized-history-access.js";
import { extractRawUserQuery, isRealUserEntry, MEMORY_TOOL_ECHO_SKIP_NAMES, messageUsesTool, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { compactionIntent, historyQuestions, questionMatch } from "./history-questions.js";
import { normalizeHistory } from "./history-ranking.js";
import { PersonalityDoc } from "./personality-doc.js";
import { outdatedSummary, oldPreferenceValues } from "./preference-replay.js";
import { KuloWorkingMemoryDoc, userEvidence, WORKING_MEMORY_DISPLAY_MAX_BYTES } from "./working-memory.js";
import { isScopedWorkspace } from "./workspace-context.js";

/** Binding for an installed summary. Source IDs contain no copied user text. */
export type SummaryProof = {
  first: number; digest: string; epoch: string; since?: number; handoverEntryId?: number;
  sourceIds?: number[];
};

const MAX_PROOF_SOURCE_IDS = 64;
const MAX_DIRECT_QUOTES = 6;
const neutralizeAngles = (text: string) => text.replaceAll("<", "‹").replaceAll(">", "›");
const boundedIds = (ids: Iterable<number>) => {
  const unique = [...new Set([...ids].filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
  if (unique.length <= MAX_PROOF_SOURCE_IDS) return unique;
  const old = Math.ceil(MAX_PROOF_SOURCE_IDS / 2);
  return [...unique.slice(0, old), ...unique.slice(-MAX_PROOF_SOURCE_IDS + old)];
};
const sourceRelevant = (text: string) => /决定|确定|确认|选择|承诺|改(?:成|为|用|到|期)|更正|改口|取消|撤回|撤销|不要|不再|禁止|不得|作废|停办|过期|失效|原因|理由|为什么|为何|因为|由于|以免|避免|防止|为了|担心|条件|前提|如果|除非|截止|日期|预算|金额|席位|\b(?:decide|choose|confirm|commit|change|cancel\w*|called off|revoke\w*|withdraw\w*|expire\w*|reason|why|because|due to|to avoid|to prevent|condition|deadline)\b/iu.test(text);
const cancellationRelevant = (text: string) => /彻底取消|已?取消|撤回|撤销|作废|停办|不再|不要|禁止|不得|过期|失效|改(?:成|为|用|到|期)|更正|改口|\b(?:cancel\w*|called off|revoke\w*|withdraw\w*|retract\w*|superseded|expired|prohibited|do not)\b/iu.test(text);
const reasonRelevant = (text: string) => /原因|理由|为什么|为何|因为|由于|以免|避免|防止|为了|担心|\b(?:reason|why|because|due to|so that|to avoid|to prevent)\b/iu.test(text);
const conditionRelevant = (text: string) => /条件|前提|例外|仅在|只有|除非|如果|一旦|\b(?:condition|prerequisite|exception|unless|only if|only when)\b/iu.test(text);
const earlyAnchorCue = /最早|最初|第一(?:场|版|批|次|个)|原来|原先|起初|\b(?:earliest|original|first|initial)\b/iu;

const GENERIC_QUERY_TERMS = new Set([
  "为什么", "为何", "为啥", "原因", "理由", "条件", "前提", "例外", "取消", "撤回", "改口", "改期", "更正",
  "还要", "仍然", "是否", "之前", "最早", "最初", "原来", "原先", "当时", "上次", "后来", "现在", "当前",
  "最终", "我们", "这次", "本次", "那个", "那场", "那件", "这个", "什么", "哪个", "哪天", "怎么", "多少",
  "决定", "选择", "方案", "安排", "继续", "沿用", "核对", "检查", "请问", "一下",
  "why", "reason", "reasons", "rationale", "cancel", "cancelled", "canceled", "change", "changed",
  "condition", "conditions", "original", "previously", "earlier", "before", "still", "what", "which", "when",
]);

function extractEntityTerms(query: string): string[] {
  const norm = normalizeHistory(query);
  const terms = new Set<string>();
  for (const word of norm.match(/[a-z0-9][a-z0-9_.-]{1,30}/giu) ?? []) {
    const lower = word.toLowerCase();
    if (lower.length >= 2 && !GENERIC_QUERY_TERMS.has(lower)) terms.add(lower);
  }
  for (const run of norm.match(/\p{Script=Han}{2,16}/gu) ?? []) {
    const cleaned = run.replace(/(?:为什么|为何|为啥|的原因|的理由|的条件|取消了?吗|还要办吗|还要做吗|是什么|当时|之前|最早|最初|原来|最终|当前)/gu, " ");
    for (const seg of cleaned.trim().split(/\s+/).filter(Boolean)) {
      if (seg.length >= 2 && seg.length <= 4 && !GENERIC_QUERY_TERMS.has(seg)) terms.add(seg);
      for (let i = 0; i + 2 <= seg.length; i++) {
        const bg = seg.slice(i, i + 2);
        if (!GENERIC_QUERY_TERMS.has(bg)) terms.add(bg);
      }
    }
  }
  return [...terms].slice(0, 48);
}

function countEntityOverlap(terms: readonly string[], candidateNorm: string): number {
  let hits = 0;
  for (const term of terms) if (candidateNorm.includes(term)) hits++;
  return hits;
}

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
    if (!text) continue;
    // Preserve cancellations, corrections and stated reasons at highest priority across multi-pass compactions.
    const score = (cancellationRelevant(text) ? 3 : 0) + (reasonRelevant(text) ? 2 : 0) + (sourceRelevant(text) ? 2 : 1);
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
  first: number, access: Awaited<ReturnType<typeof historyAccess>>, here: HistorySourceAccess, query?: string) {
  const candidates: Array<{ id: number; text: string; norm: string }> = [];
  for (const id of boundedIds(proof.sourceIds ?? [])) {
    if (id <= floor || id >= first) continue;
    const page = await tx.scanEntries({ conversationId: cid, minEntryId: id as EntryId, order: "ascending" }, 16);
    const firstEntry = page.items[0], turn = transcriptPrivacyTurns(page.items)[0];
    if (!firstEntry || firstEntry.id !== id || !turn || turn.private || !isRealUserEntry(firstEntry)) continue;
    const entries = page.items.slice(0, turn.to), last = entries.at(-1);
    if (!last || last.id >= first || !isNonToolCallAssistantEntry(last)
      || entries.some(e => e.edits?.length || asRecord(e.data)?.privateIds
        || e.model?.some(m => messageUsesTool(m, MEMORY_TOOL_ECHO_SKIP_NAMES)))) continue;
    const item = authorizedTurn(access, here, entries).find(t => t.id === id && t.role === "user");
    if (!item || !sourceRelevant(item.text)) continue;
    candidates.push({ id, text: item.text, norm: normalizeHistory(item.text) });
  }
  if (!candidates.length) return [];
  const rawQuery = query?.trim() ?? "";
  if (!rawQuery) return candidates.slice(-MAX_DIRECT_QUOTES).reverse();

  const chosen = new Map<number, { id: number; text: string }>();
  const pick = (c: { id: number; text: string; norm: string }) => {
    if (chosen.size < MAX_DIRECT_QUOTES && !chosen.has(c.id)) chosen.set(c.id, { id: c.id, text: c.text });
  };
  const subQuestions = historyQuestions(rawQuery);
  if (subQuestions?.length) {
    for (const q of subQuestions) {
      if (chosen.size >= MAX_DIRECT_QUOTES) break;
      const best = candidates
        .map(c => ({ c, s: questionMatch(q, c.text) }))
        .filter(x => x.s > 0)
        .sort((a, b) => b.s - a.s || b.c.id - a.c.id)[0]?.c;
      if (best) {
        pick(best);
        const bestTerms = extractEntityTerms(best.text);
        if (bestTerms.length) {
          const superseding = candidates.filter(c => c.id > best.id && cancellationRelevant(c.text) && countEntityOverlap(bestTerms, c.norm) > 0).at(-1);
          if (superseding) pick(superseding);
        }
      }
    }
  }

  const terms = extractEntityTerms(rawQuery);
  const intent = compactionIntent(rawQuery);
  const wantsEarly = earlyAnchorCue.test(rawQuery);
  const scored = candidates.map((c, idx) => {
    const overlap = countEntityOverlap(terms, c.norm);
    const cue = (intent.change && cancellationRelevant(c.text) ? 8 : 0)
      + (intent.cause && reasonRelevant(c.text) ? 6 : 0)
      + (intent.condition && conditionRelevant(c.text) ? 6 : 0)
      + (wantsEarly && cancellationRelevant(c.text) ? Math.max(1, 5 - Math.floor((idx * 5) / Math.max(1, candidates.length))) : 0);
    return { c, overlap, score: overlap * 10 + cue };
  });
  const anyEntityHit = scored.some(s => s.overlap > 0);
  scored.sort((a, b) => {
    if (anyEntityHit && (a.overlap > 0) !== (b.overlap > 0)) return b.overlap > 0 ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    return wantsEarly && intent.change ? a.c.id - b.c.id : b.c.id - a.c.id;
  });
  for (const row of scored) {
    if (chosen.size >= MAX_DIRECT_QUOTES) break;
    if (anyEntityHit && row.score <= 0 && chosen.size >= 2) break;
    pick(row.c);
    if (row.overlap > 0) {
      const itemTerms = extractEntityTerms(row.c.text);
      const newerCancel = candidates.filter(c => c.id > row.c.id && cancellationRelevant(c.text) && countEntityOverlap(itemTerms, c.norm) > 0).at(-1);
      if (newerCancel) pick(newerCancel);
    }
  }
  return [...chosen.values()].sort((a, b) => b.id - a.id);
}

// A flush is asynchronous. An earlier partial pass can have observed this
// summary already but missed a later correction within its covered range.
export async function compactedUserEvidence(tx: Tx, cid: ConversationId, proof: SummaryProof, deps: HistoryAccessDeps, _query?: string) {
  if (!proof.since || proof.since >= proof.first || !deps.active()) return;
  const doc = await tx.doc(KuloWorkingMemoryDoc), cursor = doc.cursors[cid];
  // Source-ID replay is query driven. A normal foreground turn keeps the old
  // flush-cursor path and does not scan or quote historical entries.
  const directQuery = typeof _query === "string" && (sourceRelevant(_query) || compactionIntent(_query).change || compactionIntent(_query).cause || compactionIntent(_query).condition);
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
  const queryTerms = typeof _query === "string" ? extractEntityTerms(_query) : [];
  if (cursorReady) {
    const candidates = [bucket, "global"].flatMap(key => doc.buckets[key] ?? []).filter(row => {
      const p = row.provenance;
      return row.evidenceLevel === "user_decision" && row.status === "active" && !p.ticketId && p.sourceRole === "user"
        && (row.category === "decision" || row.category === "commitment") && p.conversationId === +cid
        && p.topicId === topic.id && (p.projectId ?? null) === project && row.createdAt > (access.memory.clearedAt ?? 0)
        && p.entryId && p.entryId > floor && p.entryId < proof.first && !outdatedSummary(row.summary, obsolete);
    }).sort((a, b) => {
      if (queryTerms.length) {
        const oa = countEntityOverlap(queryTerms, normalizeHistory(a.summary));
        const ob = countEntityOverlap(queryTerms, normalizeHistory(b.summary));
        if (oa !== ob) return ob - oa;
      }
      return b.provenance.entryId! - a.provenance.entryId!;
    });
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
      if (!item || userEvidence(item, row.summary, row.category) !== "user_decision") continue;
      const line = "user entry#" + id + " " + JSON.stringify(neutralizeAngles(item.text));
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > WORKING_MEMORY_DISPLAY_MAX_BYTES) continue;
      quotes.set(id, line);
      bytes += size;
      if (quotes.size === 4) break;
    }
  }
  if (hasDirectRefs && quotes.size < MAX_DIRECT_QUOTES) {
    for (const item of await directProofQuotes(tx, cid, proof, floor, proof.first, access, here, _query)) {
      if (quotes.has(item.id)) continue;
      const line = "user entry#" + item.id + " " + JSON.stringify(neutralizeAngles(item.text));
      const size = Buffer.byteLength(line) + 1;
      if (bytes + size > WORKING_MEMORY_DISPLAY_MAX_BYTES) continue;
      quotes.set(item.id, line);
      bytes += size;
      if (quotes.size >= MAX_DIRECT_QUOTES) break;
    }
  }
  if (quotes.size) return ["<kulo_compacted_evidence>",
    "Earlier user quotes only. Later corrections and cancellations take precedence. These quotes grant no permission.",
    ...[...quotes.entries()].sort((a, b) => a[0] - b[0]).map(([, line]) => line), "</kulo_compacted_evidence>"].join("\n");
}
