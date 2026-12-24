/** Pure zero-dependency RawRAG chunker supporting single-turn and multi-turn sliding-window dialogue chunks. */

export const RAWRAG_CHUNK_WIN = 520;
export const RAWRAG_CHUNK_STEP = 400;
export const RAWRAG_WINDOW_MAX_CHARS = 750;
export const RAWRAG_WINDOW_MAX_TURNS = 3;
export const RAWRAG_WINDOW_MAX_GAP_MS = 30 * 60_000;
export const RAWRAG_PREV_CONTEXT_MAX_CHARS = 120;
export const RAWRAG_SHORT_TURN_MAX_CHARS = 180;
export const RAWRAG_SEARCH_NEIGHBOR_MAX_CHARS = 360;
export const RAWRAG_NEIGHBOR_SNIPPET_MAX_CHARS = 360;

/** Matches a leading speaker/label prefix (`"Alice: "`, `"Dr. Smith: "`, `"小明："`). */
export const LEADING_SPEAKER_PREFIX_RE = /^([A-Z][\p{L}\d ._-]{0,28}|[\p{Script=Han}]{1,8})\s*[:：]\s+/u;

export interface RawRagChunkMeta {
  createdAt?: number;
  role?: "user" | "assistant";
  prevTurnContext?: string;
}

export interface RawRagChunk {
  offset: number;
  text: string;
}

export interface RawRagDialogueTurn {
  eid: number;
  breakBefore?: boolean;
  role: "user" | "assistant";
  createdAt: number;
  text: string;
}

export interface RawRagWindowChunk {
  anchorEid: number;
  offset: number;
  text: string;
  windowEids: number[];
}

const TRIVIAL_ACK_RE = /^(?:ok(?:ay)?|yes|yep|yeah|no|nope|sure|got it|noted|thanks|thank you|thx|sounds good|will do|understood|好的[，,。！!]?(?:已记下|收到|明白|没问题)?|好哒|行|收到|明白[，,。！!]?(?:没问题)?|没问题|知道了|懂了|嗯+)[.。!！,，~\s]*$/iu;
const ANAPHORIC_START_EN_RE = /^(?:yes|yeah|yep|yup|no|nope|nah|sure|right|exactly|true|agreed|same|also|too|actually|wait|well|oh|wow|awesome|nice|great|thanks|thank you|haha|lol|he|she|they|them|him|her|his|their|it|its|that|this|those|these|there|here|one|both|either|neither|mine|ours)\b/i;
const ANAPHORIC_START_ZH_RE = /^(?:是的?|对[啊呀的]?|没错|嗯|哦|哇|太好了|好[的呀]|不是|没[有啊]|也[是就]|还有|另外|而且|不过|其实|对了|他|她|它|他们|她们|那[个里儿边次家些]?|这[个里儿边次家些]?|同上|一样)/u;

export function isTrivialAck(text: string): boolean {
  const clean = text.replace(/\s+/g, " ").trim();
  return !clean || TRIVIAL_ACK_RE.test(clean);
}

/**
 * Preceding-turn context is attached only for short turns (`< 180c`) or turns beginning with
 * anaphoric/reply continuation cues, so long self-contained turns never inherit another speaker's topic.
 */
export function needsPrevTurnContext(clean: string): boolean {
  if (isTrivialAck(clean)) return false;
  if (clean.length < RAWRAG_SHORT_TURN_MAX_CHARS) return true;
  const body = clean.replace(LEADING_SPEAKER_PREFIX_RE, "").trimStart();
  return ANAPHORIC_START_EN_RE.test(body) || ANAPHORIC_START_ZH_RE.test(body);
}

function formatChunkDate(ts?: number): string {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0 && ts < 8.64e15
    ? new Date(ts).toISOString().slice(0, 10)
    : "";
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Avoid slicing between a UTF-16 high and low surrogate pair at the end of a slice. */
export function safeSliceEnd(str: string, end: number): number {
  const clamped = Math.max(0, Math.min(str.length, end));
  if (clamped > 0 && clamped < str.length
    && isHighSurrogate(str.charCodeAt(clamped - 1)) && isLowSurrogate(str.charCodeAt(clamped))) {
    return clamped - 1;
  }
  return clamped;
}

/** Avoid slicing between a UTF-16 high and low surrogate pair at the start of a slice. */
export function safeSliceStart(str: string, start: number): number {
  const clamped = Math.max(0, Math.min(str.length, start));
  if (clamped > 0 && clamped < str.length
    && isLowSurrogate(str.charCodeAt(clamped)) && isHighSurrogate(str.charCodeAt(clamped - 1))) {
    return clamped + 1;
  }
  return clamped;
}

export function truncateNeighborSnippet(raw: string, maxChars = RAWRAG_NEIGHBOR_SNIPPET_MAX_CHARS): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  const cut = safeSliceEnd(clean, Math.max(1, maxChars - 1));
  return `${clean.slice(0, cut).trimEnd()}…`;
}

function buildHeaderPrefix(meta?: RawRagChunkMeta): string {
  if (!meta) return "";
  const dateStr = formatChunkDate(meta.createdAt);
  const parts = [dateStr, meta.role].filter(Boolean);
  return parts.length ? `[${parts.join(" | ")}] ` : "";
}

function buildReplyTail(clean: string, meta?: RawRagChunkMeta): string {
  if (!meta?.prevTurnContext || !needsPrevTurnContext(clean)) return "";
  const snippet = truncateNeighborSnippet(meta.prevTurnContext, RAWRAG_PREV_CONTEXT_MAX_CHARS);
  return snippet ? ` [Replying to: ${snippet}]` : "";
}

/**
 * Splits a single verbatim message into overlapping semantic chunks (`520/400`) and optionally enriches
 * them with `[YYYY-MM-DD | role]` and tail-anchored `[Replying to: <=120c]` on short/anaphoric chunk 0.
 */
export function chunkForRawRag(raw: string, meta?: RawRagChunkMeta): RawRagChunk[] {
  const clean = raw.replace(/\r\n?/g, "\n").trim();
  if (!clean) return [];
  const header = buildHeaderPrefix(meta);
  const replyTail = buildReplyTail(clean, meta);
  const decorate = (piece: string, offset: number): string =>
    `${header}${piece}${offset === 0 ? replyTail : ""}`;

  if (clean.length <= RAWRAG_CHUNK_WIN) {
    return [{ offset: 0, text: decorate(clean, 0) }];
  }

  const out: RawRagChunk[] = [];
  for (let pos = 0; pos < clean.length;) {
    let end = safeSliceEnd(clean, pos + RAWRAG_CHUNK_WIN);
    if (end <= pos) end = Math.min(clean.length, pos + 2);
    if (end < clean.length) {
      const floor = safeSliceStart(clean, pos + Math.floor(RAWRAG_CHUNK_WIN * 0.6));
      const slice = clean.slice(floor, end);
      const hit = Math.max(
        slice.lastIndexOf("\n"),
        slice.lastIndexOf("。"),
        slice.lastIndexOf("！"),
        slice.lastIndexOf("？"),
        slice.lastIndexOf(". "),
        slice.lastIndexOf("! "),
        slice.lastIndexOf("? "),
      );
      if (hit >= 0) end = safeSliceEnd(clean, floor + hit + 1);
    }
    const piece = clean.slice(pos, end).trim();
    if (piece) out.push({ offset: pos, text: decorate(piece, pos) });
    if (end >= clean.length) break;
    const rawNext = Math.max(pos + 64, end - (RAWRAG_CHUNK_WIN - RAWRAG_CHUNK_STEP));
    pos = safeSliceStart(clean, rawNext);
    if (pos <= 0) break;
  }
  return out;
}

/** Returns true when two timestamps are within 30m AND on the same UTC calendar day (so windows never straddle dates). */
export function withinRawRagWindowGap(prevCreated: number, curCreated: number): boolean {
  if (!prevCreated || !curCreated) return true;
  if (Math.abs(curCreated - prevCreated) > RAWRAG_WINDOW_MAX_GAP_MS) return false;
  return formatChunkDate(prevCreated) === formatChunkDate(curCreated);
}

/**
 * Packs consecutive authorized same-conversation turns (<= 30 min gap, same UTC day, 2–3 turns, <= 750 chars, 1-turn overlap)
 * into multi-turn dialogue windows (`[YYYY-MM-DD | role] <text>` per turn), while falling back cleanly
 * to UTF-16-safe single-turn overlapping chunks for oversized turns (> 750 chars).
 */
export function chunkDialogueTurnsForRawRag(
  turns: readonly RawRagDialogueTurn[],
  opts?: {
    usedAnchorEids?: ReadonlySet<number>;
    emitOnlyEids?: ReadonlySet<number>;
  },
): RawRagWindowChunk[] {
  const prepared = turns
    .map((t) => {
      const clean = t.text.replace(/\r\n?/g, "\n").trim();
      if (!clean) return undefined;
      const line = `${buildHeaderPrefix({ createdAt: t.createdAt, role: t.role })}${clean}`;
      return { ...t, clean, line };
    })
    .filter((t): t is RawRagDialogueTurn & { clean: string; line: string } => Boolean(t));
  if (!prepared.length) return [];

  const out: RawRagWindowChunk[] = [];
  const used = new Set<number>(opts?.usedAnchorEids ?? []);
  const allowEmit = (eid: number) => !opts?.emitOnlyEids || opts.emitOnlyEids.has(eid);

  const flushRun = (run: Array<RawRagDialogueTurn & { clean: string; line: string }>) => {
    for (let i = 0; i < run.length;) {
      let end = i;
      let chars = run[i]!.line.length;
      while (end + 1 < run.length && end - i + 1 < RAWRAG_WINDOW_MAX_TURNS) {
        const nextLen = run[end + 1]!.line.length + 1;
        if (chars + nextLen > RAWRAG_WINDOW_MAX_CHARS) break;
        chars += nextLen;
        end += 1;
      }
      const slice = run.slice(i, end + 1);
      const anchor = slice.find((t) => t.role === "user" && !used.has(t.eid) && allowEmit(t.eid))
        ?? slice.find((t) => !used.has(t.eid) && allowEmit(t.eid))
        ?? slice.find((t) => t.role === "user" && !used.has(t.eid))
        ?? slice.find((t) => !used.has(t.eid));
      if (anchor && allowEmit(anchor.eid)) {
        used.add(anchor.eid);
        out.push({
          anchorEid: anchor.eid,
          offset: 0,
          text: slice.map((t) => t.line).join("\n"),
          windowEids: slice.map((t) => t.eid),
        });
      }
      if (end >= run.length - 1) break;
      i = end > i ? end : i + 1;
    }
  };

  let run: Array<RawRagDialogueTurn & { clean: string; line: string }> = [];
  for (const t of prepared) {
    if (t.line.length > RAWRAG_WINDOW_MAX_CHARS) {
      if (run.length) { flushRun(run); run = []; }
      if (allowEmit(t.eid) && !used.has(t.eid)) {
        used.add(t.eid);
        for (const ch of chunkForRawRag(t.clean, { createdAt: t.createdAt, role: t.role })) {
          out.push({ anchorEid: t.eid, offset: ch.offset, text: ch.text, windowEids: [t.eid] });
        }
      }
      continue;
    }
    const prev = run.at(-1);
    if (prev && (t.breakBefore || !withinRawRagWindowGap(prev.createdAt, t.createdAt))) {
      flushRun(run);
      run = [t];
    } else {
      run.push(t);
    }
  }
  if (run.length) flushRun(run);
  return out;
}
