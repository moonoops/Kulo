import type { HistoryCandidate } from "./authorized-history-index.js";
import { isOnlyQuestion, type HistoryQuery } from "./history-relevance.js";

export type HistoryFragment = HistoryCandidate & {
  role: "user" | "assistant";
  created: number;
  offset: number;
  normalized: string;
};

function locate(q: HistoryQuery, text: string) {
  const found = new Map<number, { position: number; weight: number }>();
  const words = q.english || /[a-z]/.test(q.normalized) ? new Map<string, number>() : undefined;
  if (words) for (const m of text.matchAll(/[a-z0-9_]+/g)) {
    if (!words.has(m[0])) words.set(m[0], m.index);
  }
  for (const [i, group] of q.groups.entries()) {
    for (const term of group) {
      const whole = words && /^[a-z0-9_]+$/.test(term);
      const position = whole ? words.get(term) ?? -1 : text.indexOf(term);
      if (position < 0) continue;
      const weight = (term === group[0] ? 1 : 0.82) * (whole ? 1 : Math.min(2, term.length / 2));
      found.set(i, { position, weight });
      break;
    }
  }
  return found;
}

// Count only currently authorized topics. This deliberately avoids global BM25
// statistics, which would let activity in one project affect another.
export function rankHistory(rows: HistoryFragment[], q: HistoryQuery, limit: number, deep: boolean) {
  const support = q.groups.map(() => new Set<number>());
  const candidates = [];
  for (const row of rows) {
    const text = row.normalized.trimEnd();
    if ((q.normalized === text && /[?？]$/.test(text)) || (!q.reply && isOnlyQuestion(text))) continue;
    const found = locate(q, text);
    if (!found.size) continue;
    for (const i of found.keys()) support[i]!.add(row.cid);
    candidates.push({ row, found });
  }
  const weighted = q.english || deep;
  const weights = support.map(ids => weighted ? 1 / Math.sqrt(1 + Math.log(Math.max(1, ids.size))) : 1);
  const topics = new Map<number, Set<number>>();
  if (deep) for (const { row, found } of candidates) {
    let topic = topics.get(row.cid);
    if (!topic) topics.set(row.cid, topic = new Set());
    for (const i of found.keys()) topic.add(i);
  }
  const ranked = candidates.map(({ row, found }) => {
    let score = 0, center = Infinity, strongest = -1;
    for (const [i, { position, weight }] of found) {
      const value = weight * weights[i]!;
      score += value;
      if (value > strongest || (value === strongest && position < center)) {
        strongest = value;
        center = position;
      }
    }
    if (weighted) {
      const nearby = [...found.values()].filter(x => Math.abs(x.position - center) < 100).length;
      score *= 1 + 0.15 * Math.log(nearby);
      const topic = topics.get(row.cid);
      if (topic) for (const i of topic) {
        if (!found.has(i)) score += weights[i]! * 0.24;
      }
      if (q.reply && row.role === "assistant") score *= 1.28;
    }
    return { ...row, score, position: row.offset + center };
  }).sort((a, b) =>
    b.score - a.score
    || (!q.reply ? Number(b.role === "user") - Number(a.role === "user") : 0)
    || b.created - a.created
    || b.eid - a.eid,
  );
  const threshold = (ranked[0]?.score ?? 0) * (deep ? 0 : 0.5);
  const best = new Map<number, typeof ranked[number]>();
  for (const row of ranked) {
    if (row.score < threshold) break;
    if (!best.has(row.eid)) best.set(row.eid, row);
  }
  // For a multi-event question a long discussion of one event can displace
  // every other occasion. Apply the same ordering before slicing each page.
  const hits = Array.from(best.values());
  if (deep && !q.reply && /几次|多少|一共|总共|历次|先后|分别|最近|最早|\b(?:how many|how much|total|first|last|recently|most recent|between|different)\b/iu.test(q.normalized)) {
    const counts = new Map<number, number>();
    for (const hit of hits) {
      const previous = counts.get(hit.cid) ?? 0;
      counts.set(hit.cid, previous + 1);
      hit.score /= Math.sqrt(1 + previous);
    }
    hits.sort((a, b) => b.score - a.score);
  }
  return hits.slice(0, limit);
}
