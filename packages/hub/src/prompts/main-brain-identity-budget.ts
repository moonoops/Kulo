import { createHash } from "node:crypto";
import {
  redactSensitiveText,
  type ExternalAgentKind, type IdentityFile, type MainBrainInstructionDeliveryState, type MainBrainPosture,
} from "@kulo/protocol";
import { KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, isUneditedIdentityPlaceholder } from "./identity-templates.js";

export const INLINE_KULO_INSTRUCTIONS_WRAPPER_CHARS = "<kulo_instructions>\n\n</kulo_instructions>".length;
export const INLINE_SESSION_CONTEXT_WRAPPER_CHARS = "<kulo_session_context>\n\n</kulo_session_context>".length;
export const INLINE_CONTEXT_DELTA_WRAPPER_CHARS = "<kulo_context_delta>\n\n</kulo_context_delta>".length;

const MAX_IDENTITY_DOC_CHARS = 8_000, MAX_PROACTIVE_PREFS_PROMPT_CHARS = 320;
const PROACTIVE_PREF_TEMPLATE_LINES = new Set<string>(
  [KULO_IDENTITY_TEMPLATES["proactive-preferences.md"], KULO_IDENTITY_TEMPLATES_ZH["proactive-preferences.md"]]
    .flatMap((tpl) => tpl.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean)),
);
const HIGH_PRIORITY_SAFETY_CLAUSE_RE =
  /绝不越权|绝不执行|严禁执行|禁止执行|不得执行|未授权外部变更|未授权|未经确认|未经授权|外发或高危|高危操作|正式承诺须有收据|真实工具凭据|真实工具收据|伪造[^\n，,。；;]{0,12}(?:回执|收据|凭据)|不装懂|unauthorized\s+external|without\s+explicit\s+confirmation|without\s+authorization|never\s+fabricate|never\s+execute\s+unauthorized|never\s+bluff|confirm\s+destructive|outbound\s+actions|promises\s+with\s+receipts|verify\s+tool\s+receipts/i;
const PROHIBITION_SPAN_RE =
  /(?:(?:未经|未获|在未)[^\n，,、。！？.!?;；]{0,24}?(?:绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|不要|不能|勿)|(?:绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|未获授权不得|未经授权不得|未经确认不得))[^\n，,、。！？.!?;；]{1,80}[，,、。！？.!?;；]?|\b(?:without\s+[^.!?;,\n]{1,32}\s+)?(?:never|must\s+not|mustn't|do\s+not|don't|shall\s+not|cannot|can't|prohibited\s+from)\s+(?:execute|run|perform|modify|mutate|delete|fabricate|bypass|expose|send|share|leak|override|disclose|bluff)[^.!?;,\n]{0,120}[,.!?;]?/giu;
const SECONDARY_CORE_CLAUSE_RE =
  /第一人称|始终以[“"']?我|核实|核验|收据|凭据|高危|外发|确认|Speak\s+naturally\s+as\s+"I"|Speak\s+directly\s+in\s+first\s+person|first[- ]person|verified\s+results|verify|receipt|destructive|outbound|confirm/i;
const ZH_NEG_LEAD_SUFFIX_RE =
  /(?:(?:未经|未获|在未)[^\n，,、。！？.!?;；]{0,24}?(?:绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|不要|不能|勿)?|(?:绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|不要|不能|勿))[^\n，,、。！？.!?;；]{0,28}$/u;
const EN_NEG_LEAD_SUFFIX_RE =
  /\b(?:without\s+[^.!?;,\n]{1,32}\s+)?(?:never|must\s+not|mustn't|do\s+not|don't|shall\s+not|cannot|can't|prohibited\s+from|refuse\s+to)\b[^.!?;,\n]{0,56}$/iu;
const DANGLING_NEGATION_TAIL_RE =
  /(?:(?:未经|未获|在未)[^\n，,、。！？.!?;；]{0,20}?(?:绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|不要|不能|勿)?|(?:绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|不要|不能|勿)|\b(?:never|must\s+not|mustn't|do\s+not|don't|shall\s+not|cannot|can't|prohibited\s+from|refuse\s+to)\s*)$/iu;
const ANY_NEGATION_TOKEN_RE =
  /(?:未经|未获|在未|绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|不要|不能|勿|\b(?:never|must\s+not|mustn't|do\s+not|don't|shall\s+not|cannot|can't|prohibited\s+from|refuse\s+to)\b)/giu;

export interface IdentityContextSlice {
  language?: string; userName?: string; redact?: (text: string) => string;
  identityDocuments?: ReadonlyArray<{ file: IdentityFile | string; text: string }>;
}
export interface IdentityPromptSnapshot { userName: string; docs: Map<string, string>; }
export interface RenderedIdentityDocBlock {
  file: string; renderedText: string; renderedBody: string; coversAllChanges: boolean; requiredSnippets?: readonly string[];
}
export interface CompactIdentityBaselineDigests { u: string; hasUser: boolean; d: Record<string, string[]>; }
export interface ProgressiveIdentitySyncCursor { baseHash: string; targetHash: string; ranges: Record<string, [number, number]>; }
export interface IdentityDocDiffInfo {
  status: "unchanged" | "modified" | "added" | "unknown_baseline";
  changeStart: number; changeEnd: number; hadDeletion?: boolean; prevBody?: string;
}
export interface IdentityBaselineDiff {
  hasKnownBaseline: boolean; userNameChanged: boolean; removedFiles: string[]; docs: Map<string, IdentityDocDiffInfo>;
}
export interface IdentityRenderTrackingOptions {
  baselineDiff?: IdentityBaselineDiff; syncCursor?: ProgressiveIdentitySyncCursor;
  renderedBlocksOut?: RenderedIdentityDocBlock[]; nextCursorOut?: Record<string, [number, number]>;
}
type DurableStateWithIdentityMeta = MainBrainInstructionDeliveryState & {
  identityDigests?: CompactIdentityBaselineDigests; identitySyncCursor?: ProgressiveIdentitySyncCursor;
};

const PLANNED_IDENTITY_SNAPSHOTS = new Map<string, IdentityPromptSnapshot>();
const COMMITTED_IDENTITY_SNAPSHOTS = new Map<string, IdentityPromptSnapshot>();
const LAST_SYNCED_BY_CONVERSATION = new Map<string, { hash: string; snap: IdentityPromptSnapshot }>();
const PENDING_CURSOR_BY_STATE = new WeakMap<object, ProgressiveIdentitySyncCursor>();
const shortHash8 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 6);

function setLru<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  map.delete(key); map.set(key, val);
  while (map.size > max) map.delete(map.keys().next().value!);
}
export function clearMainBrainIdentitySnapshotCaches(): void {
  PLANNED_IDENTITY_SNAPSHOTS.clear(); COMMITTED_IDENTITY_SNAPSHOTS.clear(); LAST_SYNCED_BY_CONVERSATION.clear();
}
export function recordPlannedIdentitySnapshot(hash: string, snap: IdentityPromptSnapshot): void {
  setLru(PLANNED_IDENTITY_SNAPSHOTS, hash, snap, 512);
}
export function recordPendingProgressiveSyncCursor(prevState: MainBrainInstructionDeliveryState | undefined, cursor: ProgressiveIdentitySyncCursor | undefined): void {
  if (!prevState || typeof prevState !== "object") return;
  if (cursor && Object.keys(cursor.ranges).length > 0) PENDING_CURSOR_BY_STATE.set(prevState, cursor);
  else PENDING_CURSOR_BY_STATE.delete(prevState);
}

export function chunkIdentityDocBody(body: string): string[] {
  if (!body) return [];
  const chunks: string[] = [];
  for (let start = 0; start < body.length;) {
    if (body.length - start <= 36) { chunks.push(body.slice(start)); break; }
    const nl = body.indexOf("\n", start);
    if (nl >= start && nl - start < 44) { chunks.push(body.slice(start, nl + 1)); start = nl + 1; continue; }
    let cut = -1;
    const winEnd = Math.min(body.length, start + 44);
    for (let i = start + 16; i < winEnd; i++) {
      const ch = body[i]!;
      if (ch === "\n" || ch === "。" || ch === "！" || ch === "？" || ch === "；" || ((ch === "." || ch === "!" || ch === "?") && /\s/.test(body[i + 1] ?? ""))) {
        cut = i + 1; break;
      }
    }
    if (cut < 0) cut = Math.min(body.length, start + 36);
    chunks.push(body.slice(start, cut));
    start = cut;
  }
  return chunks;
}

export function computeIdentityBaselineDigests(snap: IdentityPromptSnapshot): CompactIdentityBaselineDigests {
  const d: Record<string, string[]> = {};
  for (const [file, body] of snap.docs) d[file] = chunkIdentityDocBody(body).map(shortHash8);
  return { u: shortHash8(snap.userName), hasUser: Boolean(snap.userName), d };
}

export function attachCommittedIdentityStateMeta(
  nextState: MainBrainInstructionDeliveryState,
  opts: { prev?: MainBrainInstructionDeliveryState; sameClient: boolean; identityHash: string; conversationKey?: string },
): MainBrainInstructionDeliveryState {
  const convHit = opts.conversationKey ? LAST_SYNCED_BY_CONVERSATION.get(opts.conversationKey) : undefined;
  const snap = COMMITTED_IDENTITY_SNAPSHOTS.get(opts.identityHash)
    ?? PLANNED_IDENTITY_SNAPSHOTS.get(opts.identityHash)
    ?? (convHit?.hash === opts.identityHash ? convHit.snap : undefined);
  if (snap) {
    setLru(COMMITTED_IDENTITY_SNAPSHOTS, opts.identityHash, snap, 2_048);
    if (opts.conversationKey) setLru(LAST_SYNCED_BY_CONVERSATION, opts.conversationKey, { hash: opts.identityHash, snap }, 512);
  }
  const prevExt = opts.sameClient ? (opts.prev as DurableStateWithIdentityMeta | undefined) : undefined;
  const digests = snap ? computeIdentityBaselineDigests(snap) : prevExt?.identityDigests;
  const pendingCursor = opts.sameClient && opts.prev && prevExt?.identityHash === opts.identityHash ? PENDING_CURSOR_BY_STATE.get(opts.prev) : undefined;
  const out = nextState as DurableStateWithIdentityMeta;
  if (digests) out.identityDigests = digests;
  if (pendingCursor && pendingCursor.baseHash === opts.identityHash && Object.keys(pendingCursor.ranges).length > 0) out.identitySyncCursor = pendingCursor;
  return out;
}

function docDiffFromPrevBody(prevBody: string | undefined, nextBody: string): IdentityDocDiffInfo {
  if (prevBody === undefined) return { status: "added", changeStart: 0, changeEnd: nextBody.length };
  if (prevBody === nextBody) return { status: "unchanged", changeStart: nextBody.length, changeEnd: nextBody.length, prevBody };
  const { p, endOld, endNext } = diffSpanBounds(prevBody, nextBody);
  return { status: "modified", changeStart: p, changeEnd: endNext, hadDeletion: endOld > p, prevBody };
}

function buildDiffFromPriorSnap(priorSnap: IdentityPromptSnapshot | undefined, curSnap: IdentityPromptSnapshot): IdentityBaselineDiff {
  const docs = new Map<string, IdentityDocDiffInfo>();
  for (const [file, body] of curSnap.docs) {
    docs.set(file, priorSnap ? docDiffFromPrevBody(priorSnap.docs.get(file), body) : { status: "unknown_baseline", changeStart: 0, changeEnd: body.length });
  }
  return {
    hasKnownBaseline: Boolean(priorSnap),
    userNameChanged: priorSnap ? curSnap.userName !== priorSnap.userName : Boolean(curSnap.userName),
    removedFiles: priorSnap ? [...priorSnap.docs.keys()].filter((k) => !curSnap.docs.has(k)) : [],
    docs,
  };
}

export function resolveIdentityBaselineState(opts: {
  prevIdentityHash?: string; targetIdentityHash: string; conversationKey?: string;
  prevState?: MainBrainInstructionDeliveryState; curSnap: IdentityPromptSnapshot;
}): { priorSnap?: IdentityPromptSnapshot; baselineDiff: IdentityBaselineDiff; activeCursor?: ProgressiveIdentitySyncCursor } {
  const { prevIdentityHash, targetIdentityHash, conversationKey, prevState, curSnap } = opts;
  const convHit = conversationKey ? LAST_SYNCED_BY_CONVERSATION.get(conversationKey) : undefined;
  const priorSnap = prevIdentityHash
    ? ((convHit?.hash === prevIdentityHash ? convHit.snap : undefined)
      ?? COMMITTED_IDENTITY_SNAPSHOTS.get(prevIdentityHash) ?? PLANNED_IDENTITY_SNAPSHOTS.get(prevIdentityHash))
    : undefined;
  const prevExt = prevState as DurableStateWithIdentityMeta | undefined;
  const priorDigests = prevIdentityHash && prevExt?.identityHash === prevIdentityHash ? prevExt.identityDigests : undefined;
  const rawCursor = (prevState ? PENDING_CURSOR_BY_STATE.get(prevState) : undefined) ?? prevExt?.identitySyncCursor;
  const activeCursor = prevIdentityHash && rawCursor?.baseHash === prevIdentityHash && rawCursor.targetHash === targetIdentityHash ? rawCursor : undefined;
  if (priorSnap || !priorDigests) return { priorSnap, baselineDiff: buildDiffFromPriorSnap(priorSnap, curSnap), activeCursor };

  const docs = new Map<string, IdentityDocDiffInfo>();
  for (const [file, nextBody] of curSnap.docs) {
    const prevHashes = priorDigests.d[file];
    if (!prevHashes) { docs.set(file, { status: "added", changeStart: 0, changeEnd: nextBody.length }); continue; }
    const nextChunks = chunkIdentityDocBody(nextBody), nextHashes = nextChunks.map(shortHash8);
    let pre = 0, suf = 0;
    const minLen = Math.min(prevHashes.length, nextHashes.length);
    while (pre < minLen && prevHashes[pre] === nextHashes[pre]) pre++;
    while (suf < prevHashes.length - pre && suf < nextHashes.length - pre && prevHashes[prevHashes.length - 1 - suf] === nextHashes[nextHashes.length - 1 - suf]) suf++;
    if (pre === prevHashes.length && pre === nextHashes.length) {
      docs.set(file, { status: "unchanged", changeStart: nextBody.length, changeEnd: nextBody.length });
    } else {
      let changeStart = 0, tailKeep = 0;
      for (let i = 0; i < pre; i++) changeStart += nextChunks[i]!.length;
      for (let i = nextChunks.length - suf; i < nextChunks.length; i++) tailKeep += nextChunks[i]!.length;
      docs.set(file, { status: "modified", changeStart, changeEnd: Math.max(changeStart, nextBody.length - tailKeep), hadDeletion: pre + suf < prevHashes.length });
    }
  }
  return {
    priorSnap, activeCursor,
    baselineDiff: {
      hasKnownBaseline: true,
      userNameChanged: shortHash8(curSnap.userName) !== priorDigests.u,
      removedFiles: Object.keys(priorDigests.d).filter((k) => !curSnap.docs.has(k)),
      docs,
    },
  };
}

export const usesOutOfBandStaticSoulChannel = (kind?: ExternalAgentKind, posture: MainBrainPosture = "isolated_brain"): boolean =>
  kind === "hermes" && posture === "isolated_brain";

export const clipEllipsis = (text: string, maxChars: number): string => {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  return maxChars === 1 ? "…" : `${clean.slice(0, maxChars - 1).trimEnd()}…`;
};

const truncateIdentityText = (text: string, maxChars: number): string => {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}\n…(truncated)`;
};

export function clipAtClauseBoundary(text: string, maxChars: number): string {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 2) return clipEllipsis(clean, maxChars);
  const window = clean.slice(0, maxChars - 1);
  let best = -1;
  for (const sep of ["\n", "。", "；", ". ", "; ", "！", "!", "，", ", "]) {
    const idx = window.lastIndexOf(sep);
    const end = idx >= 0 ? idx + sep.trimEnd().length : -1;
    if (end >= Math.floor((maxChars - 1) * 0.55) && end > best) best = end;
  }
  return best > 0 ? `${clean.slice(0, best).trimEnd()}…` : clipEllipsis(clean, maxChars);
}

function diffSpanBounds(oldStr: string, nextStr: string): { p: number; endOld: number; endNext: number } {
  let p = 0, s = 0;
  const minLen = Math.min(oldStr.length, nextStr.length);
  while (p < minLen && oldStr.charCodeAt(p) === nextStr.charCodeAt(p)) p++;
  while (s < oldStr.length - p && s < nextStr.length - p && oldStr.charCodeAt(oldStr.length - 1 - s) === nextStr.charCodeAt(nextStr.length - 1 - s)) s++;
  return { p, endOld: oldStr.length - s, endNext: nextStr.length - s };
}

function expandLeftToNegationStart(text: string, pos: number): number {
  const winStart = Math.max(0, pos - 56), before = text.slice(winStart, pos);
  let best = pos;
  const zhM = ZH_NEG_LEAD_SUFFIX_RE.exec(before), enM = EN_NEG_LEAD_SUFFIX_RE.exec(before);
  if (zhM) best = Math.min(best, winStart + zhM.index);
  if (enM) best = Math.min(best, winStart + enM.index);
  return best;
}

function findProtectedSpansInClause(cRaw: string, cBase: number, diff?: { p: number; endNext: number }): Array<[number, number]> {
  const rawSpans: Array<[number, number]> = [];
  for (const m of cRaw.matchAll(new RegExp(HIGH_PRIORITY_SAFETY_CLAUSE_RE.source, "giu"))) rawSpans.push([expandLeftToNegationStart(cRaw, m.index ?? 0), cRaw.length]);
  for (const m of cRaw.matchAll(PROHIBITION_SPAN_RE)) rawSpans.push([expandLeftToNegationStart(cRaw, m.index ?? 0), cRaw.length]);
  if (diff && cBase + cRaw.length > diff.p && cBase < Math.max(diff.p + 1, diff.endNext)) {
    const relS = expandLeftToNegationStart(cRaw, Math.max(0, diff.p - cBase));
    rawSpans.push([relS, Math.min(cRaw.length, Math.max(relS + 1, diff.endNext - cBase))]);
  }
  if (!rawSpans.length) return [];
  rawSpans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [rawSpans[0]!];
  for (let i = 1; i < rawSpans.length; i++) {
    const prev = merged[merged.length - 1]!, cur = rawSpans[i]!;
    if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1]); else merged.push([cur[0], cur[1]]);
  }
  return merged;
}

function adjustCutBeforeNegation(rem: string, proposedCut: number): number {
  let cut = proposedCut;
  for (const m of rem.matchAll(ANY_NEGATION_TOKEN_RE)) {
    const s = expandLeftToNegationStart(rem, m.index ?? 0);
    if (s > 0 && s < cut) { cut = s; break; }
  }
  const dangling = DANGLING_NEGATION_TAIL_RE.exec(rem.slice(0, cut));
  return dangling && dangling.index > 0 ? dangling.index : cut;
}

export function prioritizeIdentityAgreementBody(
  body: string, maxChars: number, priorBody?: string, explicitDiff?: { p: number; endNext: number },
): string {
  const clean = body.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  const diff = explicitDiff ?? (priorBody !== undefined && priorBody.trim() !== clean ? diffSpanBounds(priorBody.trim(), clean) : undefined);
  const lines = clean.split("\n").map((l) => l.trimEnd()).filter((l) => Boolean(l.trim()));
  const heading = lines[0]?.startsWith("#") ? lines[0].trim() : undefined;
  const contentLines = heading ? lines.slice(1) : lines;
  const items: Array<{ idx: number; raw: string; compact: string; tier: 0 | 1 | 2 }> = [];
  const seen = new Set<string>();
  let seq = 0;
  const stripBullet = (s: string) => s.replace(/^[-*•]\s*(?:\*\*[^*\n]{1,56}\*\*\s*[:：]\s*)?/, "").trim() || s;
  const emitPiece = (rawPiece: string, absStart: number, absEnd: number) => {
    let pieceStart = absStart;
    if (pieceStart > 0) {
      const pre = clean.slice(Math.max(0, pieceStart - 24), pieceStart);
      const dm = DANGLING_NEGATION_TAIL_RE.exec(pre);
      if (dm) pieceStart = Math.max(0, pieceStart - (pre.length - dm.index));
    }
    const raw = (pieceStart < absStart ? clean.slice(pieceStart, absEnd) : rawPiece).trim();
    if (!raw || seen.has(raw)) return;
    seen.add(raw);
    const overlapsDiff = Boolean(diff && absEnd > diff.p && pieceStart < Math.max(diff.p + 1, diff.endNext));
    const tier: 0 | 1 | 2 = overlapsDiff || HIGH_PRIORITY_SAFETY_CLAUSE_RE.test(raw) ? 0 : SECONDARY_CORE_CLAUSE_RE.test(raw) ? 1 : 2;
    items.push({ idx: seq++, raw, compact: stripBullet(raw), tier });
  };
  const emitLinearSegment = (seg: string, segBase: number) => {
    for (let subPos = 0; subPos < seg.length;) {
      while (subPos < seg.length && /\s/.test(seg[subPos]!)) subPos++;
      if (subPos >= seg.length) break;
      const rem = seg.slice(subPos).trimEnd();
      if (!rem) break;
      if (stripBullet(rem).length <= maxChars) { emitPiece(rem, segBase + subPos, segBase + subPos + rem.length); break; }
      let cut = adjustCutBeforeNegation(rem, Math.min(maxChars, rem.length - 1));
      if (cut === Math.min(maxChars, rem.length - 1)) {
        for (let k = cut - 1, minB = Math.max(1, Math.floor(cut * 0.6)); k >= minB; k--) {
          if (/\s/.test(rem[k]!)) { cut = k + 1; break; }
        }
      }
      cut = Math.max(1, Math.min(cut, maxChars, rem.length - 1));
      emitPiece(rem.slice(0, cut), segBase + subPos, segBase + subPos + cut);
      subPos += cut;
    }
  };
  const pushSentence = (sentRaw: string, sentStart: number, sentEnd: number) => {
    const trimmed = sentRaw.trim();
    if (!trimmed) return;
    const rawClauses = [...sentRaw.matchAll(/[^，,、—]+[，,、—]?/gu)].map((m) => ({ text: m[0], start: sentStart + (m.index ?? 0) }));
    const hasLongPrefixBeforeSafety = rawClauses.some((c) => (findProtectedSpansInClause(c.text, c.start, diff)[0]?.[0] ?? 0) >= 48);
    if (stripBullet(trimmed).length <= maxChars && !hasLongPrefixBeforeSafety) { emitPiece(trimmed, sentStart, sentEnd); return; }
    const mergedClauses: Array<{ text: string; start: number }> = [];
    for (const cur of rawClauses) {
      const prev = mergedClauses[mergedClauses.length - 1];
      if (prev) {
        const combined = prev.text + cur.text;
        const prevIsCond = /(?:未经|未获|在未|\b(?:unless|without)\b)/iu.test(prev.text) && prev.text.trim().length <= 40;
        const curStartsNeg = /^\s*(?:绝不|决不|切勿|严禁|禁止|不得|不可|千万不要|切记不要|不要|不能|勿|\b(?:never|must\s+not|mustn't|do\s+not|don't|shall\s+not|cannot|can't)\b)/iu.test(cur.text);
        const prevHasNeg = ANY_NEGATION_TOKEN_RE.test(prev.text); ANY_NEGATION_TOKEN_RE.lastIndex = 0;
        const curIsCoord = /^\s*(?:或(?:者)?|以及|并且|且|并|也不|亦不|\b(?:or|nor)\b)/iu.test(cur.text);
        if (stripBullet(combined.trim()).length <= maxChars && ((prevIsCond && curStartsNeg) || (prevHasNeg && curIsCoord))) { prev.text = combined; continue; }
      }
      mergedClauses.push({ ...cur });
    }
    for (const cl of mergedClauses) {
      const spans = findProtectedSpansInClause(cl.text, cl.start, diff);
      if (!spans.length || (stripBullet(cl.text.trim()).length <= maxChars && spans[0]![0] < 48)) { emitLinearSegment(cl.text, cl.start); continue; }
      let cursor = 0;
      for (const [spStart, spEnd] of spans) {
        if (spStart > cursor) emitLinearSegment(cl.text.slice(cursor, spStart), cl.start + cursor);
        emitLinearSegment(cl.text.slice(spStart, spEnd), cl.start + spStart);
        cursor = spEnd;
      }
      if (cursor < cl.text.length) emitLinearSegment(cl.text.slice(cursor), cl.start + cursor);
    }
  };
  let searchFrom = heading ? clean.indexOf(heading) + heading.length : 0;
  for (const line of contentLines) {
    const linePos = clean.indexOf(line, searchFrom), basePos = linePos >= 0 ? linePos : searchFrom;
    if (linePos >= 0) searchFrom = linePos + line.length;
    for (const m of line.matchAll(/[^。！？.!?;；\n]+[。！？.!?;；]?/gu)) {
      const start = basePos + (m.index ?? 0);
      pushSentence(m[0], start, start + m[0].length);
    }
  }
  const pack = (useCompact: boolean) => {
    const ordered = [...items].sort((a, b) => a.tier - b.tier || a.idx - b.idx);
    const picked: Array<{ idx: number; tier: 0 | 1 | 2; text: string }> = [], pickedIdx = new Set<number>();
    let used = 0, t0 = 0, t1 = 0;
    for (const it of ordered) {
      const text = useCompact ? it.compact : it.raw, sep = picked.length > 0 ? 1 : 0;
      if (used + sep + text.length <= maxChars) {
        picked.push({ idx: it.idx, tier: it.tier, text }); pickedIdx.add(it.idx); used += sep + text.length;
        if (it.tier === 0) t0++; else if (it.tier === 1) t1++;
      }
    }
    const headReserve = heading && used + heading.length + 1 <= maxChars ? heading.length + 1 : 0;
    for (const it of items) {
      if (pickedIdx.has(it.idx) || it.tier !== 2) continue;
      const sep = picked.length > 0 ? 1 : 0, rem = maxChars - headReserve - used - sep;
      if (rem >= 4) {
        const src = useCompact ? it.compact : it.raw;
        const cut = Math.max(1, Math.min(adjustCutBeforeNegation(src, Math.min(rem - 1, src.length)), rem - 1));
        const text = `${src.slice(0, cut).trimEnd()}…`;
        if (text && used + sep + text.length + headReserve <= maxChars) { picked.push({ idx: it.idx, tier: 2, text }); used += sep + text.length; break; }
      }
    }
    return { picked, t0, t1 };
  };
  const rawPack = pack(false), compactPack = pack(true);
  const chosen = compactPack.t0 > rawPack.t0
    || (compactPack.t0 === rawPack.t0 && compactPack.t1 > rawPack.t1)
    || (compactPack.t0 === rawPack.t0 && compactPack.t1 === rawPack.t1 && compactPack.picked.length > rawPack.picked.length)
    ? compactPack : rawPack;
  if (chosen.picked.length > 0) {
    const sorted = [...chosen.picked].sort((a, b) => a.idx - b.idx);
    const joined = sorted.map((x) => x.text).join(sorted.some((x) => /^[-*•]/.test(x.text)) ? "\n" : " ").trim();
    return heading && heading.length + 1 + joined.length <= maxChars ? `${heading}\n${joined}` : joined;
  }
  const safetyMatch = HIGH_PRIORITY_SAFETY_CLAUSE_RE.exec(clean);
  if (safetyMatch && maxChars >= 4) {
    const negStart = expandLeftToNegationStart(clean, safetyMatch.index);
    const avail = Math.max(1, maxChars - (negStart > 0 ? 1 : 0) - 1);
    const winEnd = Math.min(clean.length, negStart + avail + (negStart + avail >= clean.length ? 1 : 0));
    return `${negStart > 0 ? "…" : ""}${clean.slice(negStart, winEnd).trim()}${winEnd < clean.length ? "…" : ""}`;
  }
  return clipAtClauseBoundary(clean, maxChars);
}

export function formatIdentityDocumentBody(file: IdentityFile | string, rawText: string, redact: (v: string) => string): string {
  if (file !== "proactive-preferences.md") return truncateIdentityText(redact(rawText), MAX_IDENTITY_DOC_CHARS);
  const stripped = rawText.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd())
    .filter((l) => { const t = l.trim(); return Boolean(t) && !PROACTIVE_PREF_TEMPLATE_LINES.has(t); }).join("\n").trim();
  return clipEllipsis(redact(stripped || rawText.trim()), MAX_PROACTIVE_PREFS_PROMPT_CHARS);
}

export function captureMainBrainIdentitySnapshot(
  ctx: Pick<IdentityContextSlice, "userName" | "identityDocuments" | "redact">,
): IdentityPromptSnapshot {
  const redact = (value: string) => redactSensitiveText(ctx.redact?.(value) ?? value);
  const cleanUserName = ctx.userName?.replace(/[\r\n\0]+/g, " ").trim() ?? "";
  const userName = cleanUserName ? clipEllipsis(redact(cleanUserName), 80) : "";
  const docs = new Map<string, string>();
  for (const d of ctx.identityDocuments ?? []) {
    if (isUneditedIdentityPlaceholder(d.file, d.text)) continue;
    const body = formatIdentityDocumentBody(d.file, d.text, redact);
    if (body) docs.set(d.file, body);
  }
  return { userName, docs };
}

function computeDiffAnchorSnippet(nextBody: string, p: number, endNext: number): string {
  const changedLen = Math.max(0, endNext - p), minAnchor = changedLen >= 8 ? 0 : Math.min(8, Math.max(3, 8 - changedLen));
  const lineStart = nextBody.lastIndexOf("\n", Math.max(0, p - 1)) + 1;
  const nlAfter = nextBody.indexOf("\n", endNext), lineEnd = nlAfter >= 0 ? nlAfter : nextBody.length;
  let aStart = p, aEnd = endNext;
  if (p > 0 && endNext === nextBody.length) aStart = Math.max(lineStart, p - minAnchor);
  else if (p === 0 && endNext < nextBody.length) aEnd = Math.min(lineEnd, endNext + minAnchor);
  else {
    aStart = Math.max(Math.min(p, lineStart), p - Math.ceil(minAnchor / 2));
    aEnd = Math.min(Math.max(endNext, lineEnd), endNext + Math.floor(minAnchor / 2));
  }
  const primary = nextBody.slice(aStart, aEnd).trim() || nextBody.slice(Math.max(0, p - minAnchor), Math.min(nextBody.length, endNext + minAnchor)).trim();
  return primary.length > 64 ? primary.slice(-64).trim() : primary;
}

function extractSpanWindow(
  nextBody: string, p: number, endChange: number, maxChars: number,
): { excerpt: string; complete: boolean; nextRange?: [number, number]; requiredSnippets: string[] } {
  if (maxChars <= 0) return { excerpt: "", complete: false, nextRange: [p, Math.max(p + 1, endChange)], requiredSnippets: [] };
  const req = [computeDiffAnchorSnippet(nextBody, p, endChange)];
  if (nextBody.length <= maxChars) return { excerpt: nextBody, complete: true, requiredSnippets: req };
  const spanLen = Math.max(0, endChange - p), stripped = nextBody.replace(/^#[^\n]+\n+/, "").trim() || nextBody;
  if (stripped.length <= maxChars && p >= nextBody.length - stripped.length) return { excerpt: stripped, complete: true, requiredSnippets: req };
  if (maxChars < 4) return { excerpt: "", complete: false, nextRange: [p, Math.max(p + 1, endChange)], requiredSnippets: [] };
  if (endChange === nextBody.length && spanLen <= maxChars - 1) {
    const winStart = Math.max(0, nextBody.length - (maxChars - 1));
    return { excerpt: winStart > 0 ? `…${nextBody.slice(winStart)}` : nextBody, complete: true, requiredSnippets: req };
  }
  const anchorEnd = Math.max(p + 1, endChange), innerCap = maxChars - (p > 0 ? 1 : 0) - (anchorEnd < nextBody.length ? 1 : 0);
  if (innerCap >= 1 && spanLen <= innerCap) {
    const extra = innerCap - spanLen, lineStart = nextBody.lastIndexOf("\n", Math.max(0, p - 1)) + 1;
    const preCtx = Math.min(extra, Math.max(Math.min(extra, p - lineStart), Math.floor(extra * 0.6)));
    let winStart = Math.max(0, p - preCtx), winEnd = Math.min(nextBody.length, winStart + innerCap);
    if (winEnd < endChange) { winEnd = endChange; winStart = Math.max(0, winEnd - innerCap); }
    return { excerpt: `${winStart > 0 ? "…" : ""}${nextBody.slice(winStart, winEnd).trim()}${winEnd < nextBody.length ? "…" : ""}`, complete: true, requiredSnippets: req };
  }
  const step = Math.max(1, maxChars - (p > 0 ? 1 : 0) - 1), sliceEnd = Math.min(endChange, p + step);
  const slice = nextBody.slice(p, sliceEnd).trim();
  return {
    excerpt: `${p > 0 ? "…" : ""}${slice}${sliceEnd < nextBody.length ? "…" : ""}`,
    complete: sliceEnd >= endChange,
    ...(sliceEnd < endChange ? { nextRange: [sliceEnd, endChange] as [number, number] } : {}),
    requiredSnippets: slice ? [slice.slice(-Math.min(32, slice.length)).trim()] : [],
  };
}

export function extractChangedDocWindow(file: string, prevBody: string | undefined, nextBody: string, maxChars: number): { excerpt: string; complete: boolean } {
  if (maxChars <= 0) return { excerpt: "", complete: false };
  if (nextBody.length <= maxChars) return { excerpt: nextBody, complete: true };
  if (prevBody === undefined && file === "identity-agreement.md") {
    const prio = prioritizeIdentityAgreementBody(nextBody, maxChars);
    return { excerpt: prio, complete: prio === nextBody };
  }
  const { p, endNext } = diffSpanBounds(prevBody ?? "", nextBody);
  const res = extractSpanWindow(nextBody, p, endNext, maxChars);
  return { excerpt: res.excerpt, complete: res.complete };
}

function renderIdentityDocWithTracking(opts: {
  file: string; header: string; body: string; cap: number; reanchor: boolean;
  docDiff?: IdentityDocDiffInfo; cursorRange?: [number, number];
  renderedBlocksOut?: RenderedIdentityDocBlock[]; nextCursorOut?: Record<string, [number, number]>;
}): string {
  const { file, header, body, cap, reanchor, docDiff, cursorRange, renderedBlocksOut, nextCursorOut } = opts;
  const rec = (renderedBody: string, coversAllChanges: boolean, requiredSnippets?: readonly string[], nextRange?: [number, number]) => {
    renderedBlocksOut?.push({ file, renderedBody, renderedText: `${header}${renderedBody}`, coversAllChanges, requiredSnippets });
    if (nextRange && nextRange[0] < nextRange[1] && nextCursorOut) nextCursorOut[file] = nextRange;
    return renderedBody;
  };
  const defRender = () => (file === "identity-agreement.md" ? prioritizeIdentityAgreementBody(body, cap) : clipEllipsis(body, cap));
  if (cap <= 0) return rec("", docDiff?.status === "unchanged", [], [0, body.length]);
  if (!docDiff) { const rb = defRender(); return rec(rb, rb === body, rb ? [rb.slice(-Math.min(32, rb.length)).trim()] : []); }
  if (docDiff.status === "unchanged") return rec(defRender(), true);
  if (cursorRange) {
    if (cursorRange[0] >= cursorRange[1]) return rec(defRender(), true);
    const w = extractSpanWindow(body, cursorRange[0], cursorRange[1], cap);
    return rec(w.excerpt || clipEllipsis(body, cap), w.complete, w.requiredSnippets, w.nextRange);
  }
  if (body.length <= cap) return rec(body, true, [computeDiffAnchorSnippet(body, docDiff.changeStart, docDiff.changeEnd)]);
  if (docDiff.status === "unknown_baseline") {
    if (file === "identity-agreement.md" && reanchor) {
      const prio = prioritizeIdentityAgreementBody(body, cap);
      return rec(prio, prio === body, [prio.slice(-Math.min(32, prio.length)).trim()], prio === body ? undefined : [0, body.length]);
    }
    if (cap >= 12) {
      const headLen = Math.max(4, Math.floor((cap - 3) * 0.42)), tailLen = Math.max(4, cap - 3 - headLen);
      const tailStart = Math.max(headLen, body.length - tailLen);
      const tailStr = body.slice(tailStart).trimStart(), complete = tailStart <= headLen;
      return rec(`${body.slice(0, headLen).trimEnd()}\n…\n${tailStr}`, complete, [tailStr.slice(-Math.min(32, tailStr.length)).trim()], complete ? undefined : [headLen, tailStart]);
    }
    const w = extractSpanWindow(body, 0, body.length, cap);
    return rec(w.excerpt, w.complete, w.requiredSnippets, w.nextRange);
  }
  if (docDiff.status === "added") {
    const w = extractSpanWindow(body, 0, body.length, cap);
    return rec(w.excerpt || clipEllipsis(body, cap), w.complete, w.requiredSnippets, w.nextRange);
  }
  if (file === "identity-agreement.md") {
    const anchor = computeDiffAnchorSnippet(body, docDiff.changeStart, docDiff.changeEnd);
    const prio = prioritizeIdentityAgreementBody(body, cap, docDiff.prevBody, { p: docDiff.changeStart, endNext: docDiff.changeEnd });
    if (!anchor || prio.includes(anchor)) return rec(prio, true, anchor ? [anchor] : []);
  }
  const w = extractSpanWindow(body, docDiff.changeStart, docDiff.changeEnd, cap);
  return rec(w.excerpt || clipEllipsis(body, cap), w.complete, w.requiredSnippets, w.nextRange);
}

export function formatDynamicPersonalSections(
  docs: ReadonlyArray<{ file: IdentityFile | string; text: string }>,
  redact: (v: string) => string, maxTotalChars: number, priorSnap?: IdentityPromptSnapshot, tracking?: IdentityRenderTrackingOptions,
): string[] {
  const items = docs.map((d) => ({ file: d.file, header: `## ${d.file}\n`, body: formatIdentityDocumentBody(d.file, d.text, redact) })).filter((it) => Boolean(it.body));
  if (!items.length || maxTotalChars <= 0) return [];
  const diffFor = (it: (typeof items)[number]) => tracking?.baselineDiff ? tracking.baselineDiff.docs.get(it.file) : priorSnap ? docDiffFromPrevBody(priorSnap.docs.get(it.file), it.body) : undefined;
  const renderBody = (it: (typeof items)[number], cap: number) => renderIdentityDocWithTracking({
    file: it.file, header: it.header, body: it.body, cap, reanchor: true, docDiff: diffFor(it),
    cursorRange: tracking?.syncCursor?.ranges[it.file], renderedBlocksOut: tracking?.renderedBlocksOut, nextCursorOut: tracking?.nextCursorOut,
  });
  const fullLen = items.reduce((s, it) => s + it.header.length + it.body.length, 0) + (items.length - 1) * 2;
  if (fullLen <= maxTotalChars) return items.map((it) => `${it.header}${renderBody(it, it.body.length)}`);
  const overhead = items.reduce((s, it) => s + it.header.length, 0) + (items.length - 1) * 2;
  if (maxTotalChars <= overhead + items.length) {
    const out: string[] = [];
    let rem = maxTotalChars;
    for (const it of [...items].sort((a, b) => (a.file === "proactive-preferences.md" ? -1 : b.file === "proactive-preferences.md" ? 1 : 0))) {
      const sep = out.length ? 2 : 0, avail = rem - sep - it.header.length;
      if (avail < 1) continue;
      const body = renderBody(it, avail);
      out.push(`${it.header}${body}`); rem -= sep + it.header.length + body.length;
    }
    return out;
  }
  const availBody = maxTotalChars - overhead;
  if (items.length === 1) return [`${items[0]!.header}${renderBody(items[0]!, availBody)}`];
  const caps = new Map<string, number>(), hasBaseline = Boolean(tracking?.baselineDiff || priorSnap);
  const isChanged = (it: (typeof items)[number]) => {
    const cr = tracking?.syncCursor?.ranges[it.file];
    return cr ? cr[0] < cr[1] : Boolean(diffFor(it) && diffFor(it)!.status !== "unchanged");
  };
  const changed = hasBaseline ? items.filter(isChanged) : [], unchanged = hasBaseline ? items.filter((it) => !isChanged(it)) : [];
  if (changed.length > 0 && unchanged.length > 0) {
    let rem = availBody;
    for (const u of unchanged) {
      const safeCap = Math.max(1, Math.min(u.body.length, Math.max(14, Math.min(28, Math.floor(availBody * 0.3))), rem - changed.length));
      caps.set(u.file, safeCap); rem -= safeCap;
    }
    const each = Math.max(1, Math.floor(rem / changed.length));
    changed.forEach((c, idx) => caps.set(c.file, idx === changed.length - 1 ? Math.max(1, rem - each * (changed.length - 1)) : each));
  } else {
    const prefs = items.find((it) => it.file === "proactive-preferences.md"), others = items.filter((it) => it !== prefs);
    if (prefs && others.length === 1) {
      const other = others[0]!;
      let prefsCap = Math.min(prefs.body.length, Math.max(Math.min(120, Math.floor(availBody / 2)), Math.floor(availBody * 0.4)));
      let otherCap = Math.min(other.body.length, Math.max(1, availBody - prefsCap));
      if (otherCap < availBody - prefsCap) prefsCap = Math.min(prefs.body.length, availBody - otherCap);
      if (prefsCap < availBody - otherCap) otherCap = Math.min(other.body.length, availBody - prefsCap);
      caps.set(prefs.file, prefsCap); caps.set(other.file, otherCap);
    } else {
      const each = Math.max(1, Math.floor(availBody / items.length));
      items.forEach((it, idx) => caps.set(it.file, idx === items.length - 1 ? availBody - each * (items.length - 1) : each));
    }
  }
  return items.map((it) => `${it.header}${renderBody(it, caps.get(it.file) ?? 1)}`);
}

export function buildMainBrainIdentityDelta(
  ctx: IdentityContextSlice,
  opts?: { emitClearedWhenEmpty?: boolean; maxChars?: number; priorSnap?: IdentityPromptSnapshot } & IdentityRenderTrackingOptions,
): string {
  const isEn = ctx.language?.trim().toLowerCase().startsWith("en") ?? false;
  const redact = (value: string) => redactSensitiveText(ctx.redact?.(value) ?? value);
  const cleanUserName = ctx.userName?.replace(/[\r\n\0]+/g, " ").trim() ?? "";
  const redactedName = cleanUserName ? clipEllipsis(redact(cleanUserName), 80) : "";
  const docs = (ctx.identityDocuments ?? []).filter((d) => !isUneditedIdentityPlaceholder(d.file, d.text));
  const heading = isEn ? "# Identity & Relationship Agreements" : "# 身份与关系约定";
  const userNameBlock = redactedName
    ? (isEn ? `- User preferred name: ${redactedName} (use naturally when appropriate; do not repeat every turn).` : `- 用户约定称呼：${redactedName}（日常自然使用即可，不必每条重复）。`) : "";
  const compactUserNameBlock = redactedName ? (isEn ? `- User preferred name: ${redactedName}.` : `- 用户约定称呼：${redactedName}。`) : "";
  const docItems = docs.map((d) => ({ file: d.file, header: `## ${d.file}\n`, body: formatIdentityDocumentBody(d.file, d.text, redact) })).filter((it) => Boolean(it.body));
  const diffFor = (it: (typeof docItems)[number]) => opts?.baselineDiff ? opts.baselineDiff.docs.get(it.file) : opts?.priorSnap ? docDiffFromPrevBody(opts.priorSnap.docs.get(it.file), it.body) : undefined;
  const blocks: string[] = [...(userNameBlock ? [userNameBlock] : []), ...docItems.map((it) => `${it.header}${it.body}`)];
  if (!blocks.length) return opts?.emitClearedWhenEmpty ? `${heading}\n${isEn ? "(cleared)" : "（已清空）"}` : "";
  const full = `${heading}\n${blocks.join("\n\n")}`;
  if (opts?.maxChars === undefined || full.length <= opts.maxChars) {
    for (const it of docItems) opts?.renderedBlocksOut?.push({ file: it.file, renderedBody: it.body, renderedText: `${it.header}${it.body}`, coversAllChanges: true });
    return full;
  }
  const cap = opts.maxChars;
  if (cap <= 0) return "";
  if (cap <= heading.length + 2) return clipEllipsis(full, cap);
  const outBlocks: string[] = [];
  let rem = cap - heading.length - 1;
  if (compactUserNameBlock) {
    const chosenUser = rem >= compactUserNameBlock.length + (docItems.length ? docItems[0]!.header.length + 6 : 0)
      ? compactUserNameBlock : clipEllipsis(compactUserNameBlock, Math.max(1, rem - (docItems.length ? docItems[0]!.header.length + 4 : 0)));
    if (chosenUser) { outBlocks.push(chosenUser); rem -= chosenUser.length; }
  }
  const renderDoc = (it: (typeof docItems)[number], avail: number) => renderIdentityDocWithTracking({
    file: it.file, header: it.header, body: it.body, cap: avail, reanchor: true, docDiff: diffFor(it),
    cursorRange: opts?.syncCursor?.ranges[it.file], renderedBlocksOut: opts?.renderedBlocksOut, nextCursorOut: opts?.nextCursorOut,
  });
  if (docItems.length && rem > 0) {
    const docRem = rem - (outBlocks.length ? 2 : 0);
    const headersOverhead = docItems.reduce((s, it) => s + it.header.length, 0) + (docItems.length - 1) * 2;
    if (docRem > headersOverhead + docItems.length) {
      let availBody = docRem - headersOverhead;
      const alloc = new Array<number>(docItems.length).fill(0), pendingIdx = docItems.map((_, idx) => idx);
      while (pendingIdx.length && availBody > 0) {
        const share = Math.max(1, Math.floor(availBody / pendingIdx.length));
        let settledShort = false;
        for (let k = pendingIdx.length - 1; k >= 0; k--) {
          const idx = pendingIdx[k]!;
          if (docItems[idx]!.body.length <= share) { alloc[idx] = docItems[idx]!.body.length; availBody -= alloc[idx]!; pendingIdx.splice(k, 1); settledShort = true; }
        }
        if (!settledShort) { pendingIdx.forEach((idx, k) => { alloc[idx] = k === pendingIdx.length - 1 ? availBody - share * (pendingIdx.length - 1) : share; }); break; }
      }
      for (let i = 0; i < docItems.length; i++) outBlocks.push(`${docItems[i]!.header}${renderDoc(docItems[i]!, Math.max(1, alloc[i]!))}`);
    } else {
      for (let i = 0, left = docRem; i < docItems.length; i++) {
        const itemSep = i > 0 ? 2 : 0, avail = left - itemSep - docItems[i]!.header.length;
        if (avail < 1) break;
        const body = renderDoc(docItems[i]!, avail);
        outBlocks.push(`${docItems[i]!.header}${body}`); left -= itemSep + docItems[i]!.header.length + body.length;
      }
    }
  }
  const capped = outBlocks.length ? `${heading}\n${outBlocks.join("\n\n")}` : clipEllipsis(full, cap);
  return capped.length <= cap ? capped : clipEllipsis(capped, cap);
}

export function buildMainBrainSurgicalIdentityDelta(
  ctx: IdentityContextSlice, priorSnap: IdentityPromptSnapshot | undefined, maxChars: number, tracking?: IdentityRenderTrackingOptions,
): { text: string; complete: boolean; renderedBlocks: RenderedIdentityDocBlock[]; nextCursorRanges?: Record<string, [number, number]> } {
  const renderedBlocks = tracking?.renderedBlocksOut ?? [], nextCursorRanges = tracking?.nextCursorOut ?? {};
  const isEn = ctx.language?.trim().toLowerCase().startsWith("en") ?? false;
  const heading = isEn ? "# Identity & Relationship Agreements" : "# 身份与关系约定";
  const cur = captureMainBrainIdentitySnapshot(ctx);
  if (!cur.userName && cur.docs.size === 0) {
    const cleared = `${heading}\n${isEn ? "(cleared)" : "（已清空）"}`;
    return { text: cleared.length <= maxChars ? cleared : clipEllipsis(cleared, maxChars), complete: cleared.length <= maxChars, renderedBlocks };
  }
  if (maxChars <= heading.length + 4) return { text: "", complete: false, renderedBlocks };
  const diff = tracking?.baselineDiff ?? buildDiffFromPriorSnap(priorSnap, cur);
  const blocks: string[] = [];
  let rem = maxChars - heading.length - 1, complete = true;
  if (diff.userNameChanged && !tracking?.syncCursor) {
    const nameLine = cur.userName
      ? (isEn ? `- User preferred name: ${cur.userName}.` : `- 用户约定称呼：${cur.userName}。`)
      : (isEn ? "- User preferred name: (cleared)." : "- 用户约定称呼：（已清空）。");
    if (nameLine.length <= rem) { blocks.push(nameLine); rem -= nameLine.length; } else complete = false;
  }
  if (diff.removedFiles.length && !tracking?.syncCursor) {
    const sep = blocks.length ? 2 : 0, rmLine = isEn ? `- Cleared: ${diff.removedFiles.join(", ")}` : `- 已清空：${diff.removedFiles.join("、")}`;
    if (sep + rmLine.length <= rem) { blocks.push(rmLine); rem -= sep + rmLine.length; } else complete = false;
  }
  const changedDocs = [...cur.docs.entries()]
    .filter(([file]) => {
      const cr = tracking?.syncCursor?.ranges[file];
      return cr ? cr[0] < cr[1] : !tracking?.syncCursor && diff.docs.get(file)?.status !== "unchanged";
    })
    .sort(([a], [b]) => (a === "identity-agreement.md" ? 1 : b === "identity-agreement.md" ? -1 : 0))
    .map(([file, body]) => ({ file, header: `## ${file}\n`, body, docDiff: diff.docs.get(file) }));

  if (changedDocs.length) {
    const firstDocSep = blocks.length ? 2 : 0;
    const docRem = rem - firstDocSep, headersCost = changedDocs.reduce((s, d) => s + d.header.length, 0) + (changedDocs.length - 1) * 2;
    if (docRem < headersCost + changedDocs.length * 24) {
      for (let left = docRem, docsAdded = 0, i = 0; i < changedDocs.length; i++) {
        const d = changedDocs[i]!, sep = docsAdded > 0 ? 2 : 0, avail = left - sep - d.header.length;
        if (avail < 8) {
          complete = false;
          nextCursorRanges[d.file] = tracking?.syncCursor?.ranges[d.file] ?? [d.docDiff?.changeStart ?? 0, d.docDiff?.changeEnd ?? d.body.length];
          continue;
        }
        const startCount = renderedBlocks.length;
        const excerpt = renderIdentityDocWithTracking({ file: d.file, header: d.header, body: d.body, cap: avail, reanchor: false, docDiff: d.docDiff, cursorRange: tracking?.syncCursor?.ranges[d.file], renderedBlocksOut: renderedBlocks, nextCursorOut: nextCursorRanges });
        if (!renderedBlocks[startCount]?.coversAllChanges) complete = false;
        if (excerpt) { blocks.push(`${d.header}${excerpt}`); left -= sep + d.header.length + excerpt.length; docsAdded++; }
      }
    } else {
      let availBody = docRem - headersCost;
      const alloc = new Array<number>(changedDocs.length).fill(0), pending = changedDocs.map((_, idx) => idx);
      while (pending.length && availBody > 0) {
        const share = Math.max(4, Math.floor(availBody / pending.length));
        let settled = false;
        for (let k = pending.length - 1; k >= 0; k--) {
          const idx = pending[k]!, d = changedDocs[idx]!, cr = tracking?.syncCursor?.ranges[d.file];
          const needed = cr ? Math.max(4, cr[1] - cr[0] + 2) : d.body.length;
          if (needed <= share) { alloc[idx] = needed; availBody -= needed; pending.splice(k, 1); settled = true; }
        }
        if (!settled) { pending.forEach((idx, k) => { alloc[idx] = k === pending.length - 1 ? Math.max(4, availBody - share * (pending.length - 1)) : share; }); break; }
      }
      changedDocs.forEach((d, idx) => {
        const startCount = renderedBlocks.length;
        const excerpt = renderIdentityDocWithTracking({ file: d.file, header: d.header, body: d.body, cap: Math.max(4, alloc[idx]!), reanchor: false, docDiff: d.docDiff, cursorRange: tracking?.syncCursor?.ranges[d.file], renderedBlocksOut: renderedBlocks, nextCursorOut: nextCursorRanges });
        if (!renderedBlocks[startCount]?.coversAllChanges || !excerpt) complete = false;
        if (excerpt) blocks.push(`${d.header}${excerpt}`);
      });
    }
  }
  if (!blocks.length) return { text: "", complete: false, renderedBlocks, nextCursorRanges };
  const assembled = `${heading}\n${blocks.join("\n\n")}`;
  return {
    text: assembled, complete: complete && assembled.length <= maxChars && Object.keys(nextCursorRanges).length === 0,
    renderedBlocks, ...(Object.keys(nextCursorRanges).length ? { nextCursorRanges } : {}),
  };
}

function clipDeltaWireSimulate(text: string, maxChars: number): string {
  const clean = text.trim();
  if (maxChars <= 0) return "";
  if (clean.length <= maxChars) return clean;
  let lastHdr = -1;
  for (const m of clean.matchAll(/\n## [a-z0-9._-]+\.md\n/gi)) lastHdr = m.index ?? -1;
  if (lastHdr < 0) lastHdr = clean.lastIndexOf("\n## ");
  if (lastHdr >= 0) {
    const hdrEnd = clean.indexOf("\n", lastHdr + 4);
    if (hdrEnd > 0 && hdrEnd + 6 <= maxChars) {
      const prefix = clean.slice(0, hdrEnd + 1), body = clean.slice(hdrEnd + 1).trim(), avail = maxChars - prefix.length;
      if (avail >= 4 && body.length > avail) return `${prefix}…${body.slice(body.length - (avail - 1))}`;
    }
  }
  return clipEllipsis(clean, maxChars);
}

export function verifyMainBrainTurnIdentityDelivery(opts: {
  reanchor: boolean; kind?: ExternalAgentKind; posture?: MainBrainPosture; combinedCap: number; skillCost: number;
  outOfBand: boolean; staticPrompt: string; sessionSeed?: string; contextDelta?: string; maxDeltaChars?: number;
  surgicalComplete: boolean; priorSnap?: IdentityPromptSnapshot; baselineDiff?: IdentityBaselineDiff;
  activeCursor?: ProgressiveIdentitySyncCursor; curSnap: IdentityPromptSnapshot; renderedBlocks?: readonly RenderedIdentityDocBlock[];
}): boolean {
  const { reanchor, kind, combinedCap, skillCost, outOfBand, staticPrompt, sessionSeed, contextDelta, priorSnap, curSnap } = opts;
  let finalWirePayload = "";
  if (reanchor) {
    const nativeSys = kind === "antigravity" || kind === "pi" || kind === "claude-code" || outOfBand;
    const staticWithSkill = staticPrompt.length + (outOfBand ? 0 : skillCost);
    if (nativeSys) {
      const maxSeed = Math.max(0, combinedCap - (outOfBand ? skillCost : staticWithSkill + 2) - INLINE_SESSION_CONTEXT_WRAPPER_CHARS);
      finalWirePayload = [staticPrompt, sessionSeed ? clipEllipsis(sessionSeed, maxSeed) : ""].filter(Boolean).join("\n\n");
    } else {
      const maxSeed = Math.max(0, combinedCap - staticWithSkill - INLINE_KULO_INSTRUCTIONS_WRAPPER_CHARS - 2);
      const combined = [staticPrompt, sessionSeed ? clipEllipsis(sessionSeed, maxSeed) : ""].filter(Boolean).join("\n\n");
      finalWirePayload = clipEllipsis(combined, Math.max(1, combinedCap - INLINE_KULO_INSTRUCTIONS_WRAPPER_CHARS - (outOfBand ? 0 : skillCost)));
    }
  } else {
    if (!opts.surgicalComplete || !contextDelta) return false;
    const maxDelta = opts.maxDeltaChars ?? Math.max(0, combinedCap - (outOfBand ? 0 : staticPrompt.length + 2) - skillCost - INLINE_CONTEXT_DELTA_WRAPPER_CHARS);
    finalWirePayload = clipDeltaWireSimulate(contextDelta, maxDelta);
  }
  const diff = opts.baselineDiff ?? buildDiffFromPriorSnap(priorSnap, curSnap);
  if (diff.userNameChanged && !opts.activeCursor) {
    if (curSnap.userName ? !finalWirePayload.includes(curSnap.userName) : (!reanchor && !finalWirePayload.includes("(cleared)") && !finalWirePayload.includes("（已清空）"))) return false;
  }
  if (!opts.activeCursor) {
    for (const rmFile of diff.removedFiles) {
      if ((!reanchor && !finalWirePayload.includes(rmFile)) || (reanchor && finalWirePayload.includes(`## ${rmFile}\n`))) return false;
    }
  }
  const blockByFile = new Map((opts.renderedBlocks ?? []).map((b) => [b.file, b] as const));
  for (const [file, nextBody] of curSnap.docs) {
    const cr = opts.activeCursor?.ranges[file];
    if (opts.activeCursor ? (!cr || cr[0] >= cr[1]) : diff.docs.get(file)?.status === "unchanged") continue;
    const block = blockByFile.get(file);
    if (!block) { if (!opts.renderedBlocks && finalWirePayload.includes(`## ${file}\n${nextBody}`)) continue; return false; }
    if (!block.coversAllChanges) return false;
    if (finalWirePayload.includes(block.renderedText)) continue;
    const marker = `## ${file}\n`, mIdx = finalWirePayload.indexOf(marker);
    const afterMarker = mIdx >= 0 ? finalWirePayload.slice(mIdx + marker.length) : "";
    if (!(mIdx >= 0 && block.requiredSnippets?.length && block.requiredSnippets.every((s) => Boolean(s) && afterMarker.includes(s)))) return false;
  }
  return true;
}
