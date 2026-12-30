import type * as D from "@earendil-works/pi-durable";
import type { BackgroundQuery } from "./background-evidence.js";
import { asRecord, compact } from "./core/validation.js";
import { safeSliceEnd, safeSliceStart } from "./rawrag-chunker.js";
import type { KuloDurableState as State, WorkspacePassage } from "./state.js";
import { workspacePublicScope } from "./workspace-public-scope.js";
import {
  clipWorkspaceText, publicWorkspaceMessages, publicWorkspaceRequests, publicWorkspaceText, type PublicWorkspaceMessage,
} from "./workspace-publication.js";

const ref = (id: number) => `msg:${id}`;
const unavailable = { unavailable: true };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Keep the most recent contiguous portion, in chronological order. Account
// for encoded data (including JSON escapes), not just the original text.
function tail<T>(rows: T[], budget: number, count: number) {
  let start = rows.length;
  while (start > 0 && rows.length - start < count && (budget -= bytes(rows[start - 1]) + 1) >= 0) start--;
  return rows.slice(start);
}

function excerpt(text: string, start: number, limit: number) {
  const offset = safeSliceStart(text, start);
  const end = safeSliceEnd(text, offset + limit);
  return { text: text.slice(offset, end), offset, nextOffset: end < text.length ? end : undefined,
    truncated: offset > 0 || end < text.length || undefined };
}

// Only public passages that reached the deciding call can be handed on.
// Never pass a model's query, private scratch text or a stale quote to a
// responder. Authorization and the referenced text are resolved again there.
export function routedPassages(evidence: readonly unknown[]): WorkspacePassage[] {
  const refs = new Map<number, WorkspacePassage>();
  const add = (item: unknown) => {
    const row = asRecord(item);
    if (!row || typeof row.id !== "number" || row.ref !== ref(row.id) || typeof row.text !== "string") return;
    const offset = typeof row.offset === "number" ? row.offset : 0;
    if (!refs.has(row.id)) refs.set(row.id, compact({ id: row.id, offset, length: row.text.length,
      preview: row.offset === undefined && row.truncated ? true as const : undefined }));
  };
  // Prefer passages explicitly opened in the final round over broad earlier
  // search matches. Keep the source of a quoted answer alongside the hit.
  for (const e of evidence.slice().reverse()) {
    const result = asRecord(asRecord(e)?.result);
    if (!result) continue;
    add(result.message);
    add(result.latest);
    if (Array.isArray(result.context)) result.context.forEach(add);
    if (Array.isArray(result.matches)) for (const hit of result.matches) {
      add(hit);
      const record = asRecord(hit);
      add(record?.parent);
      if (Array.isArray(record?.replies)) record.replies.forEach(add);
    }
    if (Array.isArray(result.replies)) result.replies.forEach(add);
  }
  return [...refs.values()].slice(0, 8);
}

/** Only published sources in this conversation. The cutoff is the received
 * message, not the time the model happens to be scheduled. Never reuse a
 * previous result as a grant to read a message or to follow its references. */
export async function workspaceRoutingEvidence(
  tx: D.Tx, st: Readonly<State>, cid: number, project: string | null, before: number, redact: (text: string) => string,
  query?: BackgroundQuery,
): Promise<unknown> {
  return (await workspaceRoutingBatch(tx, st, cid, project, before, redact, [query]))[0];
}

// Resolve a batch against one permission check and one causal snapshot. No
// transaction or row cache survives the next round of model inference.
export async function workspaceRoutingBatch(
  tx: D.Tx, st: Readonly<State>, cid: number, project: string | null, before: number, redact: (text: string) => string,
  batch: readonly (BackgroundQuery | undefined)[],
): Promise<unknown[]> {
  const scope = await workspacePublicScope(tx, st, cid, { before, lookup: batch.some(Boolean) });
  if (!scope || scope.project !== project) return batch.map(query => query ? unavailable : undefined);
  const rows = await publicWorkspaceMessages(scope);
  const clean = (s: string) => publicWorkspaceText(s, redact);
  const fields = (row: PublicWorkspaceMessage) => ({
    ref: ref(row.id), id: row.id, at: row.at, from: clean(row.from), authorId: row.authorId,
    to: row.to && clean(row.to), in_reply_to: row.in_reply_to, replyRef: row.in_reply_to && ref(row.in_reply_to),
  });
  const preview = (row: PublicWorkspaceMessage, limit: number) => {
    const text = clean(row.text);
    return compact({ ...fields(row), text: clipWorkspaceText(text, limit), truncated: text.length > limit || undefined });
  };
  const gaps = scope.truncated;

  const byId = new Map(rows.map(r => [r.id, r]));
  const needWork = batch.some(q => !q || q.op === "status" || q.op === "search" && (!q.sources || q.sources.includes("work")));
  const active = needWork ? await publicWorkspaceRequests(scope, st, cid, before) : [];
  const allWork = active.flatMap(r => {
    const row = byId.get(r.id);
    if (!row || row.authorId) return [];
    const update = r.cursor && byId.get(r.cursor), text = clean(row.text);
    return [compact({ ref: ref(row.id), at: row.at, memberId: r.memberId, member: clean(r.member), executorId: r.executorId,
      status: r.status, request: clipWorkspaceText(text, 240), truncated: text.length > 240 || undefined,
      update: update ? preview(update, 260) : undefined })];
  });

  const childrenById = new Map<number, PublicWorkspaceMessage[]>();
  for (const row of rows) {
    if (!row.in_reply_to) continue;
    const children = childrenById.get(row.in_reply_to) ?? [];
    children.push(row);
    childrenById.set(row.in_reply_to, children);
  }

  return batch.map(query => {
    if (query?.op === "read") {
      const row = rows.find(r => ref(r.id) === query.ref);
      if (!row) return compact({ ...unavailable, truncated: gaps || undefined });
      const text = clean(row.text), offset = query.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return unavailable;
      const message = compact({ ...fields(row), ...excerpt(text, offset, 1800) });
      const index = rows.indexOf(row);
      const withReplies = query.include?.includes("replies");
      const neighbors = query.include?.includes("context") ? rows.filter((r, i) =>
        r.id === row.in_reply_to || (Math.abs(index - i) === 1 && (!withReplies || r.in_reply_to !== row.id))) : [];
      const children = withReplies ? childrenById.get(row.id) ?? [] : [];
      const context = tail(neighbors.map(r => preview(r, 240)), 3000, 3);
      const replies = tail(children.slice(-6).map(r => preview(r, 280)), 4000, 6);
      return compact({ message, context: context.length ? context : undefined, replies: replies.length ? replies : undefined,
        truncated: gaps || context.length < neighbors.length || replies.length < children.length || undefined });
    }

    const sources = query?.op === "search" ? query.sources ?? ["history", "work"] : ["work"];
    if (!sources.length || sources.some(source => source !== "history" && source !== "work")) return unavailable;
    const work = sources.includes("work") ? allWork : [];

    if (!query) {
      const recent = tail(rows.slice(-12).map(r => preview(r, 900)), 14000, 12);
      const requests = tail(work, 3600, 6);
      // Only an exhaustive empty projection proves there is nothing to
      // consult. Older pages may still contain accessible public messages.
      if (!recent.length && !requests.length && !gaps && !rows.length) return;
      return compact({ recent, requests: requests.length ? requests : undefined,
        truncated: gaps || recent.length < rows.length || requests.length < work.length || undefined });
    }

    if (query.op === "status") {
      const row = rows.find(r => ref(r.id) === query.ref);
      if (query.ref !== undefined && !row) return compact({ ...unavailable, truncated: gaps || undefined });
      const id = row?.authorId ? row.in_reply_to : row?.id;
      const items = id ? work.filter(r => r.ref === ref(id)) : work;
      const results = tail(items, 13000, 12);
      // A public reply is evidence of a response, not proof of task completion.
      const latest = id && rows.findLast(r => r.authorId && r.in_reply_to === id);
      return compact({ work: results, latest: latest ? preview(latest, 400) : undefined,
        truncated: gaps || results.length < items.length || undefined });
    }

    const terms = query.query.trim().normalize("NFKC").toLowerCase().split(/\s+/u);
    if (!terms[0]) return unavailable;
    const matches = [];
    const inRange = (r: PublicWorkspaceMessage) =>
      (query.after === undefined || (r.timestamp !== undefined && r.timestamp > query.after))
      && (query.before === undefined || (r.timestamp !== undefined && r.timestamp < query.before));
    for (const row of rows) {
      if (!inRange(row)) continue;
      const related = work.filter(r => r.ref === ref(row.id) || r.update?.id === row.id);
      if (!sources.includes("history") && !related.length) continue;
      const meta = fields(row), text = clean(row.text);
      const normalized = text.normalize("NFKC").toLowerCase();
      const labels = [meta.from, meta.to, meta.authorId, ...related.flatMap(r => [r.member, r.memberId, r.executorId, r.status])]
        .join(" ").normalize("NFKC").toLowerCase();
      if (!terms.every(term => normalized.includes(term) || labels.includes(term))) continue;
      const pos = terms.map(term => normalized.indexOf(term)).find(n => n >= 0) ?? 0;
      const slice = excerpt(text, Math.min(Math.max(0, text.length - 420), Math.max(0, pos - 100)), 420);
      const parent = row.in_reply_to && byId.get(row.in_reply_to);
      const replies = sources.includes("history") ? childrenById.get(row.id)?.filter(inRange) : undefined;
      matches.push(compact({ ...meta, ...slice,
        parent: sources.includes("history") && parent && inRange(parent) ? preview(parent, 180) : undefined,
        replies: replies?.length ? replies.slice(-2).map(r => preview(r, 180)) : undefined,
        moreReplies: replies && replies.length > 2 || undefined,
        source: related.length ? "work" : "history",
        work: related.length ? related.map(({ memberId, executorId, status }) => compact({ memberId, executorId, status })) : undefined }));
    }
    const results = tail(matches, 16000, 8);
    return compact({ matches: results, truncated: gaps || results.length < matches.length || undefined });
  });
}
