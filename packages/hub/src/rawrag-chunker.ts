/** Pure zero-dependency RawRAG chunker with date/role headers and safe preceding-turn context. */

export const RAWRAG_CHUNK_WIN = 520;
export const RAWRAG_CHUNK_STEP = 400;
export const RAWRAG_PREV_CONTEXT_MAX_CHARS = 160;
export const RAWRAG_NEIGHBOR_SNIPPET_MAX_CHARS = 240;

export interface RawRagChunkMeta {
  createdAt?: number;
  role?: "user" | "assistant";
  prevTurnContext?: string;
}

export interface RawRagChunk {
  offset: number;
  text: string;
}

const TRIVIAL_ACK_RE = /^(?:ok(?:ay)?|yes|yep|yeah|no|nope|sure|got it|noted|thanks|thank you|thx|sounds good|will do|understood|好的[，,。！!]?(?:已记下|收到|明白|没问题)?|好哒|行|收到|明白[，,。！!]?(?:没问题)?|没问题|知道了|懂了|嗯+)[.。!！,，~\s]*$/iu;

export function isTrivialAck(text: string): boolean {
  const clean = text.replace(/\s+/g, " ").trim();
  return !clean || TRIVIAL_ACK_RE.test(clean);
}

function formatChunkDate(ts?: number): string {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0 && ts < 8.64e15
    ? new Date(ts).toISOString().slice(0, 10)
    : "";
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Avoid slicing between a UTF-16 high and low surrogate pair at the end of a slice. */
function safeSliceEnd(str: string, end: number): number {
  const clamped = Math.max(0, Math.min(str.length, end));
  if (clamped > 0 && clamped < str.length
    && isHighSurrogate(str.charCodeAt(clamped - 1)) && isLowSurrogate(str.charCodeAt(clamped))) {
    return clamped - 1;
  }
  return clamped;
}

/** Avoid slicing between a UTF-16 high and low surrogate pair at the start of a slice. */
function safeSliceStart(str: string, start: number): number {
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

function buildPrevPrefix(clean: string, meta?: RawRagChunkMeta): string {
  if (!meta?.prevTurnContext || isTrivialAck(clean)) return "";
  const snippet = truncateNeighborSnippet(meta.prevTurnContext, RAWRAG_PREV_CONTEXT_MAX_CHARS);
  return snippet ? `[Prev: ${snippet}] ` : "";
}

/**
 * Splits a verbatim message into overlapping semantic chunks (`520/400`) and optionally enriches
 * them with `[YYYY-MM-DD | role]` and `[Prev: <=160c]` metadata on chunk 0 so short or anaphoric
 * replies remain searchable without ever mutating verbatim display fragments.
 */
export function chunkForRawRag(raw: string, meta?: RawRagChunkMeta): RawRagChunk[] {
  const clean = raw.replace(/\r\n?/g, "\n").trim();
  if (!clean) return [];
  const header = buildHeaderPrefix(meta);
  const prev = buildPrevPrefix(clean, meta);
  const decorate = (piece: string, offset: number): string =>
    `${header}${offset === 0 ? prev : ""}${piece}`;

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
