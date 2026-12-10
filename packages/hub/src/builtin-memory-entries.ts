/** Shared durable entry tokens, predicates, and formatting helpers for Kulo memory context (pure leaf). */
import { UserEntry, defineEntry, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import type { TicketRecord } from "@kulo/protocol";
import { isHealthAutonomousWake, isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import type { BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { compact, isRecord } from "./core/validation.js";
import { CoordinatorEventEntry, isLegacyInternalUserEntry } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

export const MEMORY_CONTEXT_PREFIX = "[KULO_MEMORY_CONTEXT ";
export interface MemoryContextEntryData {
  sourceId: string; text: string; engine?: "builtin" | "hindsight"; clearEpoch?: number; memoryIds?: string[]; targetEntryId?: number;
}
export interface MemoryContextRevocationData { reason: string; targetEntryId: number; revokedSourceIds: string[] }
export const MemoryContextEntry = defineEntry<MemoryContextEntryData & JsonObject>("kulo.memory-context");
export const MemoryContextRevocationEntry = defineEntry<MemoryContextRevocationData & JsonObject>("kulo.memory-context-revocation");

export const BUILTIN_MEMORY_TOOL_NAMES = ["kulo_memory_recall", "kulo_memory_retain"] as const;
export const BUILTIN_MEMORY_DISPLAY_REDACTED_TOOLS: ReadonlySet<string> = new Set(BUILTIN_MEMORY_TOOL_NAMES);
export const HEALTH_PRIVATE_TOOL_NAMES: ReadonlySet<string> = new Set(["kulo_apple_health", "kulo_health_write"]);
export const MEMORY_TOOL_ECHO_SKIP_NAMES: ReadonlySet<string> = new Set([
  ...HEALTH_PRIVATE_TOOL_NAMES, "kulo_memory_recall", "kulo_memory_retain", "hindsight_recall", "hindsight_retain",
]);

export const messageUsesTool = (msg: Message, names: ReadonlySet<string>): boolean =>
  (msg.role === "toolResult" && (names.has(msg.toolName) || msg.nestedCalls?.calls.some((c) => names.has(c.name))))
  || (Array.isArray(msg.content) && msg.content.some((p) => p.type === "toolCall" && names.has(p.name)));

export const entryUsesHealthTool = (entry: EntryRecord, healthTools: ReadonlySet<string> = HEALTH_PRIVATE_TOOL_NAMES): boolean =>
  entry.model?.some((m) => messageUsesTool(m, healthTools)) ?? false;

export const scrubHealthToolArguments = (args: unknown): Record<string, unknown> =>
  isRecord(args) && typeof args.action === "string" ? { action: args.action } : {};

export const startsTranscriptTurn = (entry: EntryRecord): boolean =>
  UserEntry.is(entry) || KuloUserEntry.is(entry) || CoordinatorEventEntry.is(entry)
  || (VoiceTranscriptEntry.is(entry) && entry.data.role === "user");

export const marksPrivateHealthTurn = (entry: EntryRecord, privateTools: ReadonlySet<string> = HEALTH_PRIVATE_TOOL_NAMES): boolean =>
  (isRecord(entry.data) && entry.data.privateHealth === true) || entryUsesHealthTool(entry, privateTools)
  || (CoordinatorEventEntry.is(entry) && (entry.data.privateContext === true || isHealthAutonomousWake(entry.data)));

export function transcriptPrivacyTurns(entries: readonly EntryRecord[]) {
  const turns: Array<{ from: number; to: number; private: boolean }> = [];
  let turn: { from: number; to: number; private: boolean } | undefined;
  for (const [i, entry] of entries.entries()) {
    if (!turn || startsTranscriptTurn(entry)) {
      turn = { from: i, to: i + 1, private: false };
      turns.push(turn);
    }
    turn.to = i + 1;
    turn.private ||= marksPrivateHealthTurn(entry, HEALTH_PRIVATE_TOOL_NAMES);
    if (isNonToolCallAssistantEntry(entry)) turn = undefined;
  }
  return turns;
}

export function privateEntryIds(entries: readonly EntryRecord[], turns = transcriptPrivacyTurns(entries)): Set<number> {
  const ids = new Set<number>();
  for (const t of turns) {
    if (!t.private) continue;
    for (let i = t.from; i < t.to; ++i) ids.add(Number(entries[i]!.id));
  }
  return ids;
}

export const isMemoryContextMessageText = (text: string): boolean => text.startsWith(MEMORY_CONTEXT_PREFIX);
export function extractMemoryContextSourceId(text: string): string | undefined {
  if (!text.startsWith(MEMORY_CONTEXT_PREFIX)) return undefined;
  const end = text.indexOf("]");
  return end > MEMORY_CONTEXT_PREFIX.length ? text.slice(MEMORY_CONTEXT_PREFIX.length, end).trim() || undefined : undefined;
}

export const isCursorAhead = (nextId: number, nextOff: number, curId: number, curOff: number): boolean =>
  nextId !== curId ? nextId > curId : (nextOff > 0 ? nextOff : Infinity) > (curOff > 0 ? curOff : Infinity);
export const extractContentText = (content: unknown, prefix = ""): string[] =>
  typeof content === "string" ? [prefix + content]
    : Array.isArray(content)
      ? content.filter((b): b is { type: "text"; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string" && Boolean(b.text)).map((b) => prefix + b.text)
      : [];
export const wrapMemoryContextBlock = (sourceId: string, header: string, body: string): string =>
  body ? `${MEMORY_CONTEXT_PREFIX}${sourceId}]\n${header}\n${body}` : "";

export const isRealUserEntry = (e: EntryRecord): boolean =>
  KuloUserEntry.is(e) || e.kind === "kulo.voice.delegation" || (UserEntry.is(e) && !isLegacyInternalUserEntry(e));

/** Structured timestamp token: `2026-12-10 14:54:40 (Thu, UTC+08:00)`, `2023/05/30 (Tue) 12:34`, `2024年3月2日`, `May 30, 2023`. */
const STRUCT_NUM_DATE = String.raw`\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s*\([^)\n]{0,24}\))?(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|UTC[+-]\d{1,2}(?::?\d{2})?|[+-]\d{2}:?\d{2}))?)?(?:\s*\([^)\n]{0,24}\))?`;
const STRUCT_TEXT_DATE = String.raw`(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s*\([^)\n]{0,24}\))?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|Z|UTC[+-]\d{1,2}(?::?\d{2})?|[+-]\d{2}:?\d{2}))?)?`;
const STRUCT_DATE = `(?:${STRUCT_NUM_DATE}|${STRUCT_TEXT_DATE})`;
const STRUCT_ENVELOPE_RE = new RegExp(String.raw`^[ \t]*\[\s*${STRUCT_NUM_DATE}(?:\s*\|[^\]\n]{0,200})?\](?:[ \t]*\r?\n|[ \t]+|$)`);
const STRUCT_DATE_LABEL_RE = new RegExp(
  String.raw`^[ \t]*(?:(?:current[ \t]+(?:date(?:[ \t]*(?:and|&)[ \t]*time)?|time|datetime)|today(?:'s[ \t]+date)?|date|当前(?:日期|时间)|今天)[ \t]*[:：]|today[ \t]+is|今天是)[ \t]*${STRUCT_DATE}[ \t,.;，。]*(?:[ \t]*\r?\n|[ \t]+|$)`, "i",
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

export const extractRawUserQuery = (entry: EntryRecord): string => stripStructuredQueryPrefixes(
  KuloUserEntry.is(entry) && typeof entry.data?.text === "string"
    ? entry.data.text.trim()
    : (entry.model ?? []).filter((m) => m.role === "user").flatMap((m) => extractContentText(m.content)).join("\n")
        .replace(/(?:\n\n|^)\[KULO_AGENT_ASSIGNMENT\]\n\{[^\n]*\}\nAuthoritative Agent assignment constraint[^\n]*$/, "")
        .replace(/(?:\n\n|^)\[KULO_MESSAGE_SOURCE\]\n\{[^\n]*\}(?=\n\n|$)/, "").trim()
        .replace(/^\[(?:回复消息|Replying to)[^\]]*\][\s\S]*?(?:\n\n|$)/i, "")
        .replace(/\[(?:附件|Attachment):[^\]]*\]/gi, "").trim(),
);

/** Parse a UTC `YYYY-MM-DD` date (`start` -> 00:00:00.000Z, `end` -> 23:59:59.999Z) or ISO-8601 timestamp. */
export function parseMemoryDateBound(raw: string, edge: "start" | "end"): number {
  const trimmed = raw.trim(), label = edge === "start" ? "after" : "before";
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i);
  if (!m) throw new Error(`Invalid date bound '${trimmed}' (expected YYYY-MM-DD or ISO-8601 timestamp).`);
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const chk = new Date(Date.UTC(y, mo - 1, d));
  const ms = m[4] ? Date.parse(trimmed)
    : edge === "start" ? Date.UTC(y, mo - 1, d, 0, 0, 0, 0) : Date.UTC(y, mo - 1, d, 23, 59, 59, 999);
  if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d || !Number.isFinite(ms)) {
    throw new Error(m[4] ? `Invalid ISO-8601 timestamp for ${label}: '${trimmed}'.` : `Invalid date for ${label}: '${trimmed}' (expected valid YYYY-MM-DD or ISO-8601).`);
  }
  return ms;
}
export const formatMemoryDate = (h: { createdAt: number; updatedAt: number }): string => {
  const ts = h.updatedAt || h.createdAt;
  return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "";
};

export const collectRevokedIds = (entries: readonly EntryRecord[]): Set<string> =>
  new Set(entries.flatMap((e) => (MemoryContextRevocationEntry.is(e) && Array.isArray(e.data?.revokedSourceIds) ? e.data.revokedSourceIds : [])));

export function findTrailingUserContribution(view: { entries: readonly EntryRecord[]; contributions: readonly (readonly Message[])[] } | undefined) {
  const idx = view ? view.contributions.findLastIndex((c) => c.length > 0 && !c.every((m) => m.role === "system")) : -1;
  const messages = idx >= 0 ? view!.contributions[idx] : undefined;
  return messages?.length && messages.every((m) => m.role === "user") ? { entry: view!.entries[idx]!, messages } : undefined;
}
export function buildMemoryContextReplace(
  baseData: MemoryContextEntryData, memMsg: Message, tail?: { entry: EntryRecord; messages: readonly Message[] },
) {
  if (!tail) return { data: baseData as MemoryContextEntryData & JsonObject, model: [memMsg] };
  const messages = [...tail.messages.slice(0, -1), memMsg, tail.messages.at(-1)!];
  return {
    data: { ...baseData, targetEntryId: Number(tail.entry.id) } as MemoryContextEntryData & JsonObject,
    edits: [{ target: tail.entry.id, action: "replace" as const, messages }],
    messages,
  };
}

function packBulletLines(
  items: Iterable<{ text: string; datePrefix?: string }>,
  opts: { maxItems?: number; maxItemChars: number; maxTotalChars: number; dedup?: boolean },
): string[] {
  const seen = opts.dedup ? new Set<string>() : undefined, lines: string[] = [];
  let total = 0;
  for (const item of items) {
    if (opts.maxItems !== undefined && lines.length >= opts.maxItems) break;
    const clean = item.text.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (seen) {
      const k = clean.toLocaleLowerCase("en-US");
      if (seen.has(k)) continue;
      seen.add(k);
    }
    const body = clean.length > opts.maxItemChars ? `${clean.slice(0, opts.maxItemChars - 1).trimEnd()}…` : clean;
    const line = item.datePrefix ? `- [${item.datePrefix}] ${body}` : `- ${body}`;
    const sep = lines.length ? 1 : 0;
    if (total + sep + line.length > opts.maxTotalChars) {
      if (!lines.length) lines.push(`${line.slice(0, opts.maxTotalChars - 1).trimEnd()}…`);
      break;
    }
    lines.push(line);
    total += sep + line.length;
  }
  return lines;
}
export function formatBuiltinRecallBlock(o: {
  sourceId: string; header: string; hits: readonly BuiltinMemoryRecallHit[];
  redact: (text: string) => string; maxItemChars?: number; maxTotalChars?: number;
}): string {
  return wrapMemoryContextBlock(o.sourceId, o.header, packBulletLines(
    o.hits.map((h) => ({ text: o.redact(h.content), datePrefix: formatMemoryDate(h) })),
    { maxItemChars: o.maxItemChars ?? 280, maxTotalChars: o.maxTotalChars ?? 1_200 },
  ).join("\n"));
}
export interface RecallPayloadItem { text?: unknown; occurred_start?: unknown }
export function buildTicketRecallQuery(ticket: Pick<TicketRecord, "title" | "goal" | "scope">): string {
  const seen = new Set<string>(), parts: string[] = [];
  for (const raw of [ticket.title, ticket.goal, ticket.scope]) {
    const clean = raw?.replace(/\s+/g, " ").trim();
    if (!clean || /^[\s.*\/\\-]+$/.test(clean)) continue;
    const key = clean.toLocaleLowerCase("en-US");
    if (!seen.has(key)) {
      seen.add(key);
      parts.push(clean);
    }
  }
  return (parts.join(" — ") || ticket.title.trim() || "project context").slice(0, 1_200);
}
export function parseRecallPayload(raw: string): { results?: RecallPayloadItem[]; code?: string; parseError?: boolean } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return { code: "INVALID_JSON", parseError: true };
    return compact({ results: Array.isArray(parsed.results) ? (parsed.results as RecallPayloadItem[]) : undefined, code: typeof parsed.code === "string" ? parsed.code : undefined });
  } catch { return { code: "INVALID_JSON", parseError: true }; }
}
export function formatRecalledMemoryItems(results: ReadonlyArray<RecallPayloadItem> | undefined): string {
  if (!Array.isArray(results) || !results.length) return "";
  return packBulletLines(
    results.filter((i): i is RecallPayloadItem & { text: string } => isRecord(i) && typeof i.text === "string")
      .map((i) => ({ text: i.text, datePrefix: typeof i.occurred_start === "string" ? i.occurred_start.trim().match(/^(\d{4}-\d{2}-\d{2})/)?.[1] : undefined })),
    { maxItems: 6, maxItemChars: 480, maxTotalChars: 2_400, dedup: true },
  ).join("\n");
}
