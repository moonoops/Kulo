/** Pure helpers for Plan C adaptive bubble layout: Markdown breakout splitting & consecutive message grouping. */
import type { ChatDisplayItem, WorkspaceAuthor } from "@kulo/protocol";

export const sameResponseAuthor = (a?: WorkspaceAuthor, b?: WorkspaceAuthor) =>
  a?.id === b?.id && a?.thinkingLevelOverride === b?.thinkingLevelOverride &&
  (!a?.thinkingLevelOverride || a.thinkingLevelLabel === b?.thinkingLevelLabel);

export interface BubbleMarkdownSegment {
  readonly kind: "prose" | "breakout";
  readonly text: string;
}

export interface ChatGroupFlags {
  readonly continued: boolean;
  readonly hasNextSame: boolean;
}

const REF_OR_FOOTNOTE_RE = /^\s*\[[^\]]+\]:|\[\^/m;
const FENCE_OPEN_RE = /^([ ]{0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const TABLE_SEP_RE = /^[ ]{0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;
const STANDALONE_IMAGE_RE = /^[ ]{0,3}(?:!\[[^\]]*\]\([^)]+\)|\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\))[ \t]*$/;

function hasTablePipe(line: string): boolean {
  const trimmed = line.trim();
  return Boolean(trimmed) && trimmed.includes("|") && !trimmed.startsWith(">");
}

/**
 * Splits assistant Markdown into alternating prose (bubble-wrapped) and breakout
 * (full-width fenced code blocks, GFM tables, standalone images) segments.
 * Preserves reference-style link/footnote documents as a single prose segment so links never break.
 */
export function splitBubbleMarkdownSegments(text: string): BubbleMarkdownSegment[] {
  if (!text.trim()) return [];
  if (REF_OR_FOOTNOTE_RE.test(text)) return [{ kind: "prose", text }];

  const lines = text.split("\n");
  const segments: BubbleMarkdownSegment[] = [];
  let proseBuf: string[] = [];

  const flushProse = () => {
    const joined = proseBuf.join("\n").replace(/^\s*\n+|\n+\s*$/g, "");
    proseBuf = [];
    if (joined.trim()) segments.push({ kind: "prose", text: joined });
  };

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const line = rawLine.replace(/\r$/, "");

    // 1. Top-level fenced code block (``` or ~~~)
    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen && (fenceOpen[2]![0] === "~" || !(fenceOpen[3] ?? "").includes("`"))) {
      const fenceChar = fenceOpen[2]![0]!;
      const fenceLen = fenceOpen[2]!.length;
      const codeLines: string[] = [rawLine];
      i++;
      while (i < lines.length) {
        const curRaw = lines[i]!;
        const cur = curRaw.replace(/\r$/, "");
        codeLines.push(curRaw);
        i++;
        const close = FENCE_CLOSE_RE.exec(cur);
        if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) break;
      }
      flushProse();
      segments.push({ kind: "breakout", text: codeLines.join("\n") });
      continue;
    }

    // 2. Top-level GFM pipe table
    if (i + 1 < lines.length && hasTablePipe(line) && TABLE_SEP_RE.test(lines[i + 1]!.replace(/\r$/, ""))) {
      const tableLines: string[] = [rawLine, lines[i + 1]!];
      i += 2;
      while (i < lines.length) {
        const curRaw = lines[i]!;
        const cur = curRaw.replace(/\r$/, "");
        if (!cur.trim() || !hasTablePipe(cur)) break;
        tableLines.push(curRaw);
        i++;
      }
      flushProse();
      segments.push({ kind: "breakout", text: tableLines.join("\n") });
      continue;
    }

    // 3. Standalone Markdown image block (surrounded by blank lines or start/end)
    if (STANDALONE_IMAGE_RE.test(line)) {
      const prevBlank = i === 0 || !lines[i - 1]!.trim();
      const nextBlank = i + 1 >= lines.length || !lines[i + 1]!.trim();
      if (prevBlank && nextBlank) {
        flushProse();
        segments.push({ kind: "breakout", text: line.trim() });
        i++;
        continue;
      }
    }

    proseBuf.push(rawLine);
    i++;
  }

  flushProse();
  return segments;
}

export type BubbleSpeaker = Pick<ChatDisplayItem, "role" | "author" | "createdAt">;
const CONTINUATION_MS = 5 * 60_000;

function sameGroup(a: BubbleSpeaker, b: BubbleSpeaker): boolean {
  if (a.role !== b.role || (a.role !== "user" && a.role !== "assistant")) return false;
  if (!sameResponseAuthor(a.author, b.author) || a.author?.name !== b.author?.name || a.author?.avatar !== b.author?.avatar) return false;
  const start = a.createdAt, end = b.createdAt;
  return start !== undefined && end !== undefined && end >= start && end - start <= CONTINUATION_MS &&
    new Date(start).getDate() === new Date(end).getDate();
}

/** Group only adjacent visible messages. A null entry is an intervening card or event. */
export function resolveChatGroupFlags(rows: readonly (BubbleSpeaker | null)[]): ChatGroupFlags[] {
  let continued = false;
  return rows.map((row, i) => {
    const next = rows[i + 1];
    const hasNextSame = Boolean(row && next && sameGroup(row, next));
    const flags = { continued, hasNextSame };
    continued = hasNextSame;
    return flags;
  });
}
