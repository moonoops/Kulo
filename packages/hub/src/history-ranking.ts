import type { HistoryCandidate } from "./authorized-history-index.js";
import { chineseRecallQuestion, isOnlyQuestion, type HistoryQuery } from "./history-relevance.js";

export type HistoryFragment = HistoryCandidate & {
  role: "user" | "assistant";
  created: number;
  offset: number;
  normalized: string;
};

const months = "january february march april may june july august september october november december".split(" ");

// An event may be recounted later. Prefer contemporaneous evidence in a
// targeted search but leave date filtering to explicit after/before bounds.
function queryMonth(text: string) {
  let start: number | undefined, end: number | undefined;
  for (const match of text.matchAll(/\b([a-z]{3,9})\.?\s+(?=((?:19|20)\d{2})(?!\d))|(?<!\d)((?:19|20)\d{2})(?:年(1[0-2]|0?[1-9])月|-(0[1-9]|1[0-2])(?!\d))/g)) {
    const index = match[1]
      ? months.findIndex(name => name === match[1] || name.slice(0, 3) === match[1])
      : Number(match[4] ?? match[5]) - 1;
    if (index < 0) continue;
    const year = Number(match[2] ?? match[3]);
    const from = Date.UTC(year, index);
    if (start !== undefined && from !== start) return;
    start = from;
    end = Date.UTC(year, index + 1);
  }
  if (start !== undefined && end !== undefined) return { start, end };
}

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

// In supplied dialogue, "Alex: I bought a wheel" and "Casey: Nice wheel,
// Alex" share the same search words. Use a small tie-break for a first-hand
// account only if repeated speaker labels identify one unambiguous subject.
// This changes relevance, never the source role, permissions or attribution.
function preferSpeakerReports<T extends HistoryFragment & { score: number }>(hits: T[], q: HistoryQuery) {
  if (hits.length < 4 || !q.english || q.userClaim || q.reply || q.groups.length < 2) return;
  const speakers = new Map<string, T[]>();
  for (const hit of hits) {
    if (hit.offset || hit.role !== "user") continue;
    const name = /^([a-z]{2,28})\s*:\s+/.exec(hit.normalized)?.[1];
    if (!name) continue;
    const rows = speakers.get(name) ?? [];
    rows.push(hit);
    speakers.set(name, rows);
  }
  if ([...speakers.values()].filter(rows => rows.length > 1).length < 2) return;
  const named = q.groups.filter(group => speakers.has(group[0]!));
  if (named.length !== 1) return;
  const reports = speakers.get(named[0]![0]!)!;
  if (reports.length < 2) return;
  const clues = new Set(q.groups.filter(group => group !== named[0]).flat());
  const preferred = new Set<T>();
  for (const row of reports) {
    const text = row.normalized.slice(row.normalized.indexOf(":") + 1);
    if (/\bi(?:['’](?:ve|m)|\s+(?:\w+\s+)?(?:\w+ed|had|have|did|went|was|got|took|felt|made|left|met|saw|bought|won|lost|found|began))\b/.test(text)
      && text.match(/[a-z0-9_]+/g)?.some(t => clues.has(t))) preferred.add(row);
  }
  if (!preferred.size) return;
  // Keep the strongest direct hit and preserve identical ordering on all pages.
  const first = hits[0]!;
  const score = (hit: T) => hit === first ? Infinity : hit.score * (preferred.has(hit) ? 1.2 : 1);
  hits.sort((a, b) => score(b) - score(a));
}

// Count only currently authorized topics. This deliberately avoids global BM25
// statistics, which would let activity in one project affect another.
export function rankHistory(rows: HistoryFragment[], q: HistoryQuery, limit: number, deep: boolean, roleFiltered = false) {
  const support = q.groups.map(() => new Set<number>());
  const candidates = [];
  const questionBody = chineseRecallQuestion(q.normalized) ? q.normalized.replace(/[?？]$/, "") : undefined;
  for (const row of rows) {
    const text = row.normalized.trimEnd();
    if (questionBody === text || (q.normalized === text && /[?？]$/.test(text)) || (!q.reply && isOnlyQuestion(text))) continue;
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
  const month = deep ? queryMonth(q.normalized) : undefined;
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
      if (month && row.created >= month.start && row.created < month.end) score *= 1.4;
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
  if (deep && !roleFiltered) preferSpeakerReports(hits, q);
  return hits.slice(0, limit);
}
