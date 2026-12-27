/** Pure zero-dependency RawRAG cosine calibration, rerank fusion, and date-aware formatting helpers. */

export type RawRagEmbeddingProfile = "e5" | "generic";

export interface RerankScoreItem {
  index: number;
  score: number;
}

export interface RerankFusionEntry<T> {
  item: T;
  rrf: number;
  hasFts: boolean;
  role?: "user" | "assistant";
}

export function detectEmbeddingProfile(opts: { presetMode?: string; modelId?: string }): RawRagEmbeddingProfile {
  if (opts.presetMode === "e5") return "e5";
  if (opts.modelId && /(?:^|[/._-])e5(?:[/._:-]|$)/i.test(opts.modelId)) return "e5";
  return "generic";
}

/**
 * Calibrated cosine floor per embedding family:
 * - `e5` models exhibit narrow upper-cone cosines (~0.70–0.92), so generic 0.40 admits pure noise.
 * - `generic` isotropic embeddings (OpenAI, BGE-M3, Qwen, Gemini) often score paraphrases at 0.30–0.48.
 */
export function resolveVectorFloor(profile: RawRagEmbeddingProfile, hasRerank: boolean): number {
  if (profile === "e5") return hasRerank ? 0.68 : 0.75;
  return hasRerank ? 0.28 : 0.38;
}

/** Maximum score gap below top-1 vector hit before trimming low-relevance tail candidates. */
export function resolveVectorRelativeDrop(profile: RawRagEmbeddingProfile, hasRerank = false): number {
  if (profile === "e5") return hasRerank ? 0.18 : 0.14;
  return hasRerank ? 0.35 : 0.28;
}

export function filterAdaptiveVectorHits<T extends { score: number }>(
  scored: readonly T[],
  opts: { minCosine: number; topK: number; relativeDrop?: number },
): T[] {
  if (opts.topK <= 0) return [];
  const passed = scored.filter((item) => Number.isFinite(item.score) && item.score >= opts.minCosine);
  if (!passed.length) return [];
  const top1 = passed[0]!.score;
  const rel = opts.relativeDrop;
  if (rel !== undefined && rel > 0 && passed.length > 1) {
    const floor = Math.max(opts.minCosine, top1 - rel);
    return passed.filter((item) => item.score >= floor).slice(0, opts.topK);
  }
  return passed.slice(0, opts.topK);
}

const DATE_ROLE_PREFIX_RE = /^\[\d{4}-\d{2}-\d{2}(?:\s*\|\s*(?:user|assistant))?\]\s*/i;

export function formatDatePrefix(ts?: number): string {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0 && ts < 8.64e15
    ? new Date(ts).toISOString().slice(0, 10)
    : "";
}

/** Prepends `[YYYY-MM-DD | role]` metadata for cross-encoder reranking without double-prefixing enriched chunks. */
export function formatDocForRerank(
  text: string,
  meta?: { createdAt?: number; role?: "user" | "assistant" },
): string {
  const clean = text.trim();
  if (!clean) return "";
  if (DATE_ROLE_PREFIX_RE.test(clean)) return clean;
  const dateStr = formatDatePrefix(meta?.createdAt);
  const parts = [dateStr, meta?.role].filter(Boolean);
  return parts.length ? `[${parts.join(" | ")}] ${clean}` : clean;
}

export function formatMemoryForRerank(hit: {
  content: string;
  createdAt?: number;
  updatedAt?: number;
  role?: "user" | "assistant";
}): string {
  return formatDocForRerank(hit.content, {
    createdAt: hit.updatedAt || hit.createdAt,
    role: hit.role,
  });
}

export interface DiversifyByGroupOptions<T> {
  maxPerGroup: number;
  limit: number;
  /** Optional score-gated cap bypass allowing high-confidence dominant-group hits up to `maxHighPerGroup`. */
  maxHighPerGroup?: number;
  isHighScore?: (item: T) => boolean;
}

/**
 * Lossless per-group diversity filter: accepts at most `maxPerGroup` items per defined group key
 * (or `maxHighPerGroup` when `isHighScore(item)` holds) on the primary pass, then backfills any
 * remaining slots up to `limit` from overflow in exact ranked order.
 */
export function diversifyByGroup<T>(
  items: readonly T[],
  getGroupKey: (item: T) => string | number | undefined,
  opts: DiversifyByGroupOptions<T>,
): T[] {
  if (!items.length || opts.limit <= 0) return [];
  const baseCap = Number.isFinite(opts.maxPerGroup) ? Math.max(1, Math.trunc(opts.maxPerGroup)) : items.length;
  const highCap = opts.isHighScore && opts.maxHighPerGroup !== undefined && Number.isFinite(opts.maxHighPerGroup)
    ? Math.max(baseCap, Math.trunc(opts.maxHighPerGroup))
    : baseCap;
  const primary: T[] = [];
  const overflow: T[] = [];
  const counts = new Map<string | number, number>();
  for (const item of items) {
    const key = getGroupKey(item);
    if (key !== undefined) {
      const cnt = counts.get(key) ?? 0;
      const itemCap = highCap > baseCap && opts.isHighScore!(item) ? highCap : baseCap;
      if (cnt >= itemCap) {
        overflow.push(item);
        continue;
      }
      counts.set(key, cnt + 1);
    }
    primary.push(item);
    if (primary.length >= opts.limit) break;
  }
  if (primary.length < opts.limit && overflow.length) {
    return [...primary, ...overflow.slice(0, opts.limit - primary.length)];
  }
  return primary;
}

const EVIDENCE_SEMANTIC_FLOOR = 0.06;
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const hasNegativeRerankLogit = (reranked: readonly RerankScoreItem[]) =>
  reranked.some((r) => Number.isFinite(r.score) && r.score < 0);

/**
 * Fuses cross-encoder rerank scores with normalized RRF scores (`0.78 * rerank + 0.22 * rrfNorm`).
 * - `"search"` mode never guillotines semantic candidates, applies optional lossless (and score-gated)
 *   per-group diversity, and fills up to `opts.limit`.
 * - `"evidence"` mode applies a light `0.06` floor to semantic-only hits to keep auto-recall high-precision.
 */
export function fuseRerankAndRrf<T>(
  merged: readonly RerankFusionEntry<T>[],
  reranked: readonly RerankScoreItem[],
  opts: {
    mode: "evidence" | "search";
    limit: number;
    getGroupKey?: (item: T) => string | number | undefined;
    maxPerGroup?: number;
    maxHighPerGroup?: number;
    highScoreFloor?: number;
    highScoreMaxDrop?: number;
  },
): T[] {
  if (!merged.length || opts.limit <= 0) return [];
  let maxRrf = 0;
  for (const m of merged) if (m.rrf > maxRrf) maxRrf = m.rrf;
  const rrfDenom = maxRrf > 1e-12 ? maxRrf : 1;

  const useSigmoid = hasNegativeRerankLogit(reranked);
  let maxRerank = 0;
  if (!useSigmoid) {
    for (const r of reranked) if (Number.isFinite(r.score) && r.score > maxRerank) maxRerank = r.score;
  }
  const rerankDenom = maxRerank > 1 ? maxRerank : 1;

  const seen = new Set<number>();
  const scored: Array<{ entry: RerankFusionEntry<T>; combined: number; rawScore: number; normScore: number; idx: number }> = [];
  for (const r of reranked) {
    if (seen.has(r.index)) continue;
    const entry = merged[r.index];
    if (!entry) continue;
    seen.add(r.index);
    const rawScore = useSigmoid
      ? (Number.isFinite(r.score) ? r.score : r.score === Infinity ? Infinity : -Infinity)
      : (Number.isFinite(r.score) ? Math.max(0, r.score) : 0);
    const normScore = useSigmoid
      ? (Number.isFinite(r.score) ? sigmoid(r.score) : r.score === Infinity ? 1 : 0)
      : rawScore / rerankDenom;
    if (opts.mode === "evidence" && !entry.hasFts && normScore < EVIDENCE_SEMANTIC_FLOOR) continue;
    const rrfNorm = entry.rrf / rrfDenom;
    const combined = 0.78 * normScore + 0.22 * rrfNorm;
    scored.push({ entry, combined, rawScore, normScore, idx: r.index });
  }

  scored.sort((a, b) =>
    (Math.abs(b.combined - a.combined) > 1e-6 ? b.combined - a.combined : 0)
    || (Math.abs(b.rawScore - a.rawScore) > 1e-6 ? (b.rawScore > a.rawScore ? 1 : -1) : 0)
    || Number(b.entry.role === "user") - Number(a.entry.role === "user")
    || b.entry.rrf - a.entry.rrf
    || a.idx - b.idx,
  );

  const rankedEntries: Array<{ item: T; normScore: number }> = scored.map((s) => ({
    item: s.entry.item,
    normScore: s.normScore,
  }));
  if (opts.mode === "search") {
    for (let i = 0; i < merged.length; i++) {
      if (!seen.has(i)) rankedEntries.push({ item: merged[i]!.item, normScore: 0 });
    }
    if (opts.getGroupKey && opts.maxPerGroup && opts.maxPerGroup >= 1) {
      const highCap = opts.maxHighPerGroup ?? opts.maxPerGroup;
      const minHigh = opts.highScoreFloor ?? 0.5;
      const maxDrop = opts.highScoreMaxDrop ?? 0.15;
      let topNorm = 0;
      for (const s of scored) if (s.normScore > topNorm) topNorm = s.normScore;
      const threshold = Math.max(minHigh, topNorm - maxDrop);
      return diversifyByGroup(rankedEntries, (r) => opts.getGroupKey!(r.item), {
        maxPerGroup: opts.maxPerGroup,
        limit: opts.limit,
        ...(highCap > opts.maxPerGroup && topNorm >= minHigh
          ? { maxHighPerGroup: highCap, isHighScore: (r) => r.normScore >= threshold }
          : {}),
      }).map((r) => r.item);
    }
  }
  return rankedEntries.slice(0, opts.limit).map((r) => r.item);
}

/**
 * Orders reranked built-in memory hits, breaking near-ties (`< 0.04`) in favor of newer updates,
 * optionally enforcing a normalized precision floor (`minScore`) for non-exact hits,
 * and guaranteeing that an exact identifier hit is preserved within `limit`.
 */
export function rankMemoryRerankHits<T extends { id: string; exactHit?: boolean; updatedAt?: number; createdAt?: number }>(
  pool: readonly T[],
  reranked: readonly RerankScoreItem[],
  limit: number,
  opts?: { minScore?: number },
): T[] {
  if (!pool.length || limit <= 0) return [];
  const useSigmoid = hasNegativeRerankLogit(reranked);
  let maxRerank = 0;
  if (!useSigmoid) {
    for (const r of reranked) if (Number.isFinite(r.score) && r.score > maxRerank) maxRerank = r.score;
  }
  const rerankDenom = maxRerank > 1 ? maxRerank : 1;

  const seen = new Set<number>();
  const scored: Array<{ hit: T; score: number; raw: number; normScore: number; ts: number; idx: number }> = [];
  for (const r of reranked) {
    if (seen.has(r.index)) continue;
    const hit = pool[r.index];
    if (!hit) continue;
    seen.add(r.index);
    const raw = useSigmoid
      ? (Number.isFinite(r.score) ? r.score : r.score === Infinity ? Infinity : -Infinity)
      : (Number.isFinite(r.score) ? r.score : 0);
    const normScore = useSigmoid
      ? (Number.isFinite(r.score) ? sigmoid(r.score) : r.score === Infinity ? 1 : 0)
      : Math.max(0, raw) / rerankDenom;
    const score = useSigmoid ? normScore : raw;
    scored.push({
      hit,
      score,
      raw,
      normScore,
      ts: hit.updatedAt || hit.createdAt || 0,
      idx: r.index,
    });
  }
  if (!scored.length) return pool.slice(0, limit);
  const minScore = opts?.minScore;
  const gated = minScore !== undefined && minScore > 0
    ? scored.filter((s) => Boolean(s.hit.exactHit) || s.normScore >= minScore)
    : scored;
  if (!gated.length) {
    const exact = pool.find((h) => h.exactHit);
    return exact ? [exact] : [];
  }
  // Strict weak ordering first, then group contiguous near-ties (< 0.04 from cluster anchor)
  // and order each cluster by recency so output is 100% deterministic & permutation-invariant.
  const cmpRaw = (a: { raw: number }, b: { raw: number }) => (b.raw === a.raw ? 0 : b.raw > a.raw ? 1 : -1);
  gated.sort((a, b) => b.score - a.score || cmpRaw(a, b) || b.ts - a.ts || a.idx - b.idx);
  const ordered: typeof gated = [];
  for (let i = 0; i < gated.length;) {
    const anchor = gated[i]!.score;
    let j = i + 1;
    while (j < gated.length && anchor - gated[j]!.score < 0.04) j += 1;
    const cluster = gated.slice(i, j);
    if (cluster.length > 1) {
      cluster.sort((a, b) => b.ts - a.ts || b.score - a.score || cmpRaw(a, b) || a.idx - b.idx);
    }
    ordered.push(...cluster);
    i = j;
  }
  let selected = ordered.slice(0, limit).map((s) => s.hit);
  const exact = pool.find((h) => h.exactHit);
  if (exact && limit >= 1 && !selected.some((h) => h.id === exact.id)) {
    selected = [...selected.slice(0, limit - 1), exact];
  }
  return selected;
}
