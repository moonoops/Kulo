/**
 * Zero-dependency shared text tokenization, English stemming/irregular forms,
 * FTS5 query construction, structured prefix stripping, and float32 vector math.
 * Layer-0 leaf (imports only `node:crypto`) to keep the Hub module graph strictly acyclic.
 */
import { createHash } from "node:crypto";

const PURE_CHITCHAT_RE = /^(?:好|好的|好呀|好哒|行|行吧|可以|收到|明白|知道了|懂了|嗯|嗯嗯|哦|喔|继续|继续吧|开始吧|谢谢|感谢|多谢|辛苦了|没事|没问题|ok|okay|yes|yeah|yep|no|nope|sure|thanks|thank you|thx|got it|continue|go ahead|done|nice|great|cool)[.!?,。！？，、~～\s]*$/i;

/** Structured timestamp token: `2026-12-10 14:54:40 (Thu, UTC+08:00)`, `2023/05/30 (Tue) 12:34`, `2024年3月2日`, `May 30, 2023`. */
const STRUCT_NUM_DATE = String.raw`\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s*\([^)\n]{0,24}\))?(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|UTC[+-]\d{1,2}(?::?\d{2})?|[+-]\d{2}:?\d{2}))?)?(?:\s*\([^)\n]{0,24}\))?`;
const STRUCT_TEXT_DATE = String.raw`(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s*\([^)\n]{0,24}\))?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|Z|UTC[+-]\d{1,2}(?::?\d{2})?|[+-]\d{2}:?\d{2}))?)?`;
const STRUCT_DATE = `(?:${STRUCT_NUM_DATE}|${STRUCT_TEXT_DATE})`;
const STRUCT_ENVELOPE_RE = new RegExp(String.raw`^[ \t]*\[\s*${STRUCT_NUM_DATE}(?:\s*\|[^\]\n]{0,200})?\](?:[ \t]*\r?\n|[ \t]+|$)`);
const STRUCT_DATE_LABEL_RE = new RegExp(
  String.raw`^[ \t]*(?:(?:current[ \t]+(?:date(?:[ \t]*(?:and|&)[ \t]*time)?|time|datetime)|today(?:'s[ \t]+date)?|date|当前(?:日期|时间)|今天)[ \t]*[:：]|today[ \t]+is|今天是)[ \t]*${STRUCT_DATE}[ \t,.;，。]*(?:[ \t]*\r?\n|[ \t]+|$)`,
  "i",
);

/**
 * Strips leading structured message/date scaffolding (e.g. `[2026-12-10 14:54:40 (Thu, UTC+08:00) | 发消息设备: ...]`
 * or `Current date: 2023/05/30 (Tue) 12:34`) so FTS tokens and exact identifiers come from the actual query.
 */
export function stripStructuredQueryPrefixes(text: string): string {
  let cur = text;
  for (let i = 0; i < 4; i++) {
    const next = cur.trimStart().replace(STRUCT_ENVELOPE_RE, "").replace(STRUCT_DATE_LABEL_RE, "");
    if (next === cur) break;
    cur = next;
  }
  return cur.trim();
}

export const normalizeMemoryText = (raw: string): string => raw.normalize("NFKC").replace(/\s+/g, " ").trim();

export const computeMemoryContentHash = (content: string): string =>
  createHash("sha256").update(normalizeMemoryText(content).toLocaleLowerCase("en-US")).digest("hex");

export function tokenizeForMemoryFts(raw: string, maxTokens = 160): string[] {
  const seen = new Set<string>(), out: string[] = [];
  const push = (tok: string) => {
    const clean = tok.replace(/["*:^()[\]{}]/g, "").trim();
    if (clean && !seen.has(clean) && out.length < maxTokens) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const [seg] of raw.normalize("NFKC").toLocaleLowerCase("en-US").matchAll(/[a-z0-9_]{2,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)) {
    if (out.length >= maxTokens) break;
    if (/^[a-z0-9_]+$/.test(seg)) {
      push(seg);
      if (seg.includes("_")) seg.split("_").forEach((p) => { if (p.length >= 2) push(p); });
      continue;
    }
    const chars = [...seg];
    if (chars.length === 1) push(chars[0]!);
    else for (let i = 0; i < chars.length - 1; i++) push(chars[i]! + chars[i + 1]!);
  }
  return out;
}

/** Bare calendar years (`1900..2099`), calendar dates, and clock times are temporal metadata, not exact identifiers. */
const TEMPORAL_TOKEN_RE = /^(?:(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])(?:[-/.](?:0?[1-9]|[12]\d|3[01]))?(?:t\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?|(?:0?[1-9]|[12]\d|3[01])[-/](?:0?[1-9]|[12]\d|3[01])[-/](?:19|20)\d{2}|(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?|(?:19|20)\d{2})$/;
export const isTemporalMemoryToken = (tok: string): boolean => TEMPORAL_TOKEN_RE.test(tok);

export function extractMemoryIdentifiers(raw: string, maxItems = 48): string[] {
  const seen = new Set<string>(), out: string[] = [];
  const stripped = stripStructuredQueryPrefixes(raw);
  for (const [hit] of stripped.normalize("NFKC").toLocaleLowerCase("en-US").matchAll(/(?:[a-z0-9_.-]+\/[a-z0-9_./-]+|[a-z0-9_]+(?:[.:-][a-z0-9_]+)+|[a-z]+(?:\+\+|#)|\b\d{3,5}\b)/gi)) {
    if (out.length >= maxItems) break;
    const clean = hit.replace(/^[,.;:!?()[\]{}<>"'`]+|[,.;:!?()[\]{}<>"'`]+$/g, "");
    if (clean.length >= 2 && clean.length <= 160 && !seen.has(clean) && !TEMPORAL_TOKEN_RE.test(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export const MEMORY_FTS_STOPWORDS: ReadonlySet<string> = new Set([
  "am", "an", "and", "any", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "for", "from", "had", "has", "have", "he",
  "her", "here", "hers", "him", "his", "how", "if", "in", "into", "is", "it", "its",
  "just", "me", "might", "mine", "must", "my", "no", "not", "of", "on", "or", "our",
  "ours", "shall", "she", "should", "so", "some", "than", "that", "the", "their",
  "them", "then", "there", "these", "they", "this", "those", "to", "too", "very",
  "was", "we", "were", "what", "when", "where", "which", "who", "whom", "why",
  "will", "with", "would", "you", "your", "yours",
]);

const IRREGULAR_WORD_GROUPS: readonly (readonly string[])[] = [
  ["buy", "buys", "buying", "bought"],
  ["go", "goes", "going", "went", "gone"],
  ["make", "makes", "making", "made"],
  ["take", "takes", "taking", "took", "taken"],
  ["see", "sees", "seeing", "saw", "seen"],
  ["give", "gives", "giving", "gave", "given"],
  ["eat", "eats", "eating", "ate", "eaten"],
  ["meet", "meets", "meeting", "meetings", "met"],
  ["teach", "teaches", "teaching", "taught"],
  ["think", "thinks", "thinking", "thought"],
  ["build", "builds", "building", "buildings", "built"],
  ["find", "finds", "finding", "findings", "found"],
  ["feel", "feels", "feeling", "feelings", "felt"],
  ["tell", "tells", "telling", "told"],
  ["spend", "spends", "spending", "spent"],
  ["write", "writes", "writing", "wrote", "written"],
  ["wear", "wears", "wearing", "wore", "worn"],
  ["drive", "drives", "driving", "drove", "driven"],
  ["run", "runs", "running", "ran"],
  ["win", "wins", "winning", "won"],
  ["lose", "loses", "losing", "lost"],
  ["choose", "chooses", "choosing", "chose", "chosen"],
  ["begin", "begins", "beginning", "began", "begun"],
  ["leave", "leaves", "leaving", "left"],
  ["lead", "leads", "leading", "led"],
  ["keep", "keeps", "keeping", "kept"],
  ["hold", "holds", "holding", "held"],
  ["bring", "brings", "bringing", "brought"],
  ["draw", "draws", "drawing", "drawings", "drew", "drawn"],
  ["grow", "grows", "growing", "grew", "grown"],
  ["swim", "swims", "swimming", "swam", "swum"],
  ["sing", "sings", "singing", "sang", "sung"],
  ["fly", "flies", "flying", "flew", "flown"],
  ["child", "children"],
  ["person", "people"],
];

const IRREGULAR_WORD_MAP = new Map<string, readonly string[]>();
for (const group of IRREGULAR_WORD_GROUPS) {
  for (const form of group) IRREGULAR_WORD_MAP.set(form, group);
}

/**
 * Expands a lowercased English word into whole-word inflectional variants (regular suffixes + common irregulars).
 * Never emits partial substrings that could poison relevance or excerpt positions.
 */
export function englishWordForms(word: string): string[] {
  const lower = word.toLocaleLowerCase("en-US");
  const directIrregular = IRREGULAR_WORD_MAP.get(lower);
  if (directIrregular) return [lower, ...directIrregular.filter((w) => w !== lower)];
  const base = lower.replace(/(?:ies|ied)$/, "y").replace(/(?:ing|ed)$/, "")
    .replace(/(sh|ch|x|ss)es$/, "$1").replace(/(?<![siu])s$/, "");
  const baseIrregular = IRREGULAR_WORD_MAP.get(base);
  if (baseIrregular) return [...new Set([lower, ...baseIrregular])];
  if (base.length < 3) return [lower];
  const stem = base.replace(/e$/, "");
  const variants = [lower, base, base + "s", stem + "ed", stem + "ing"];
  if (/ing$/.test(lower)) variants.push(lower + "s");
  if (/(?:ing|ed)$/.test(lower)) variants.push(base + "e", base + "es");
  if (/([bdgmnprt])\1$/.test(base)) variants.push(base.slice(0, -1));
  if (/^[^aeiou]*[aeiou][bdgmnprt]$/.test(base)) variants.push(base + base.at(-1) + "ing", base + base.at(-1) + "ed");
  if (/[^aeiou]y$/.test(base)) variants.push(base.slice(0, -1) + "ies", base.slice(0, -1) + "ied");
  if (/(?:sh|ch|x|ss)$/.test(base)) variants.push(base + "es");
  return [...new Set(variants)];
}

const MAX_FTS_QUERY_TERMS = 48;

export function buildSafeFtsMatchQuery(query: string, opts?: { expandEnglish?: boolean }): string | null {
  const stripped = stripStructuredQueryPrefixes(query);
  const raw = tokenizeForMemoryFts(stripped, 48).map((t) => t.replace(/"/g, "").trim()).filter(Boolean);
  if (!raw.length) return null;
  const filtered = raw.filter((t) => !MEMORY_FTS_STOPWORDS.has(t));
  const primary = (filtered.length ? filtered : raw).slice(0, 24);
  if (!opts?.expandEnglish) return primary.map((t) => `"${t}"`).join(" OR ");
  const seen = new Set<string>(primary);
  const expanded: string[] = [...primary];
  for (const tok of primary) {
    if (expanded.length >= MAX_FTS_QUERY_TERMS) break;
    if (!(/^[a-z]{3,}$/.test(tok) || IRREGULAR_WORD_MAP.has(tok))) continue;
    let addedForTok = 0;
    for (const form of englishWordForms(tok)) {
      if (expanded.length >= MAX_FTS_QUERY_TERMS || addedForTok >= 5) break;
      if (!form || seen.has(form) || MEMORY_FTS_STOPWORDS.has(form)) continue;
      seen.add(form);
      expanded.push(form);
      addedForTok += 1;
    }
  }
  return expanded.map((t) => `"${t}"`).join(" OR ");
}

function isChitchat(clean: string): boolean {
  return !clean || PURE_CHITCHAT_RE.test(clean) || [...clean].length < 2
    || !/[a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/iu.test(clean);
}

export function isChitchatRecallQuery(raw: string): boolean {
  return isChitchat(normalizeMemoryText(stripStructuredQueryPrefixes(raw)));
}

// Capability comes from current settings. A general recap has its own bounded
// read. Skip speculative retrieval only if every clause is self-contained.
const noPreviewClauses = [
  /^(?:你(?:现在)?)?(?:有|有没有|是否有)(?:一个|个)?(?:长期)?记忆(?:系统|功能)?(?:(?:能|可以)(?:读取|检索)(?:历史信息|聊天记录|历史对话))?(?:吗|么)?$/u,
  /^(?:你|你现在)?(?:能|可以|能不能|可不可以|是否能)(?:读取|读|看|访问|检索)(?:到)?(?:我们|咱们)?(?:两个)?(?:之间|之前|过去)?的?(?:记忆|聊天记录|历史信息|历史对话|对话历史)(?:吗|么)?$/u,
  /^(?:do you have (?:a )?(?:long[ -]term )?memory(?: system)?|can you (?:read|access|search) (?:our |my |the )?(?:chat history|past conversations|previous chats))$/i,
  /^(?:我们|咱们)?(?:最近|刚才)聊了(?:什么|啥)$/u,
  /^what (?:did we (?:talk about|discuss)|have we (?:talked about|discussed)) recently$/i,
];

export function shouldSkipAutoRecall(raw: string): boolean {
  const text = normalizeMemoryText(stripStructuredQueryPrefixes(raw));
  if (isChitchat(text)) return true;
  if (text.length > 200) return false;
  const clauses = text.split(/[,.!?。]+/u).map(s => s.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(s => noPreviewClauses.some(re => re.test(s)));
}

export function l2Normalize(vec: Float32Array): Float32Array | null {
  let sum = 0;
  for (const v of vec) sum += v * v;
  if (!Number.isFinite(sum) || sum <= 1e-12) return null;
  const inv = 1 / Math.sqrt(sum);
  return Float32Array.from(vec, (v) => v * inv);
}

export const float32ToBlob = (vec: Float32Array): Uint8Array =>
  new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);

export const blobToFloat32 = (blob: Uint8Array): Float32Array | null =>
  blob.byteLength && blob.byteLength % 4 === 0 ? new Float32Array(new Uint8Array(blob).buffer) : null;

export function dotProduct(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}
