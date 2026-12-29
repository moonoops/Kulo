/** Shared durable entry tokens, predicates, and formatting helpers for Kulo memory context (pure leaf). */
import { AssistantEntry, UserEntry, defineEntry, type ContextView, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import type { TicketRecord } from "@kulo/protocol";
import { isHealthAutonomousWake, isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import type { BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { compact, isRecord } from "./core/validation.js";
import { CoordinatorEventEntry, isLegacyInternalUserEntry, isRecoveryInputBoundary } from "./state.js";
import { KuloUserEntry } from "./ui-cards.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";
import { RecoveryInput } from "./run-failure-entry.js";
import { stripStructuredQueryPrefixes } from "./memory-text-tokens.js";
export { stripStructuredQueryPrefixes } from "./memory-text-tokens.js";

// Only a quote this process injected carries source references. User text
// resembling the wire format must not turn into a permission check.
export const historyQuotes = new WeakMap<Message, "excerpt" | "notice">();

export const MEMORY_CONTEXT_PREFIX = "[KULO_MEMORY_CONTEXT ";
export interface MemoryContextEntryData {
  sourceId: string; text: string; engine?: "builtin"; clearEpoch?: number; memoryIds?: string[]; targetEntryId?: number;
}
export interface MemoryContextRevocationData { reason: string; targetEntryId: number; revokedSourceIds: string[] }
export const MemoryContextEntry = defineEntry<MemoryContextEntryData & JsonObject>("kulo.memory-context");
export const MemoryContextRevocationEntry = defineEntry<MemoryContextRevocationData & JsonObject>("kulo.memory-context-revocation");

export const BUILTIN_MEMORY_TOOL_NAMES = ["kulo_memory_recall", "kulo_memory_retain"] as const;
export const BUILTIN_MEMORY_DISPLAY_REDACTED_TOOLS: ReadonlySet<string> = new Set(BUILTIN_MEMORY_TOOL_NAMES);
export const HEALTH_PRIVATE_TOOL_NAMES: ReadonlySet<string> = new Set(["kulo_apple_health", "kulo_health_write"]);
export const MEMORY_CONTEXT_TOOLS: ReadonlySet<string> = new Set([
  ...BUILTIN_MEMORY_TOOL_NAMES, "kulo_memory", "kulo_history_search", "kulo_history_read",
]);
export const MEMORY_TOOL_ECHO_SKIP_NAMES: ReadonlySet<string> = new Set([
  ...HEALTH_PRIVATE_TOOL_NAMES, ...MEMORY_CONTEXT_TOOLS, "kulo_customization",
]);

// Member work and conversation evidence are private projections. Ordinary status
// responses (time, slots, local tickets) remain available across rounds.
export const isPrivateStatusResult = (msg: Message) => msg.role === "toolResult"
  && (msg.toolName === "kulo_status" || msg.toolName === "kulo_evolve" || !!msg.nestedCalls?.calls.some(c => c.name === "kulo_status" || c.name === "kulo_evolve"))
  && ((isRecord(msg.details) && (msg.details.privateContext === true || typeof msg.details.historyWindowKey === "string"))
    || extractContentText(msg.content).some(s => s.includes('"member_work"') || s.includes('"conversation_facts"')));

// Use the declaration on the original tool call, even if execution is
// interrupted before Durable can commit a result. Archive-only reads stay public.
export const privateBatchCall = (name: string, args: unknown) =>
  name === "kulo_batch_read" && isRecord(args) && Array.isArray(args.sources)
    && args.sources.some(source => source !== "kulo_tool_output_read");

// Connection visibility can be reduced between two turns. Preserve the
// verbatim transcript locally, but never copy raw tool data or its answer
// into a subsequent model request, memory or the searchable history index.
const connectionTools = new Set([
  "kulo_connections", "kulo_connection_use", "kulo_connection_describe", "kulo_connection_request", "kulo_connection_grant", "kulo_connection_decide",
  "kulo_lark_bridge", "kulo_spark_mail", "kulo_home_assistant", "kulo_assistant_digests", "kulo_assistant_event_read", "kulo_assistant_read",
]);
function connectionMessage(msg: Message) {
  if (msg.role === "assistant") return msg.content.some(p => p.type === "toolCall" && connectionTools.has(p.name));
  return msg.role === "toolResult" && (connectionTools.has(msg.toolName) || msg.nestedCalls?.calls.some(c => connectionTools.has(c.name)));
}

function privateBatchMessage(msg: Message) {
  if (msg.role === "assistant") return msg.content.some(p => p.type === "toolCall" && privateBatchCall(p.name, p.arguments));
  return msg.role === "toolResult" && msg.toolName === "kulo_batch_read" && isRecord(msg.details) && msg.details.privateContext === true;
}

// A Durable run can admit more inputs and context writes between tool calls.
// Only an input in the active range can own the run, never a reference block.
export function runInput(view: ContextView, first: number | undefined, positions: ReadonlyMap<number, number>) {
  const input = first === undefined ? undefined : view.entries.find((e, i) =>
    e.id >= first && isRecoveryInputBoundary(e) && view.contributions[i]?.some(m => m.role === "user"));
  if (input) for (const pair of positions) if (pair[1] === input.id) return pair;
}

// Edits, compaction and privacy masks can remove contributions. Match the
// remaining messages in committed order, including when timestamps coincide.
export function inputPositions(view: ContextView, messages: readonly Message[]) {
  const positions = new Map<number, number>();
  let cursor = messages.length;
  for (let i = view.entries.length - 1; i >= 0; --i) {
    const user = view.contributions[i]?.findLast(m => m.role === "user");
    if (!user) continue;
    for (let j = cursor - 1; j >= 0; --j) {
      const m = messages[j]!;
      if (m.role !== "user" || historyQuotes.has(m) || user.timestamp !== m.timestamp) continue;
      positions.set(j, +view.entries[i]!.id);
      cursor = j;
      break;
    }
  }
  return positions;
}

// An interleaved user message does not make a private tool's answer public.
export function withoutPriorPrivateBatches(messages: readonly Message[], current = messages.findLastIndex(m => m.role === "user"),
  startsRun?: (index: number) => boolean): readonly Message[] {
  const hidden = new Set<number>();
  let start = 0, restricted = false;
  for (let i = 0; i < current; ++i) {
    const m = messages[i]!;
    if (m.role === "user" && (!restricted || startsRun?.(i))) {
      start = i;
      restricted = false;
    }
    if (!restricted && (privateBatchMessage(m) || connectionMessage(m))) {
      for (let j = start; j < i; ++j) hidden.add(j);
      restricted = true;
    }
    if (restricted) hidden.add(i);
    if (m.role === "assistant" && !m.content.some(b => b.type === "toolCall")) restricted = false;
  }
  return hidden.size ? messages.filter((m, i) => m.role === "system" || !hidden.has(i)) : messages;
}

export const messageUsesTool = (msg: Message, names: ReadonlySet<string>): boolean =>
  ((names === HEALTH_PRIVATE_TOOL_NAMES || names === MEMORY_TOOL_ECHO_SKIP_NAMES) && privateBatchMessage(msg))
  || (names === HEALTH_PRIVATE_TOOL_NAMES && connectionMessage(msg))
  || (names === MEMORY_TOOL_ECHO_SKIP_NAMES && isPrivateStatusResult(msg))
  || (msg.role === "toolResult" && (names.has(msg.toolName) || msg.nestedCalls?.calls.some((c) => names.has(c.name))))
  || (Array.isArray(msg.content) && msg.content.some((p) => p.type === "toolCall" && names.has(p.name)));

export const entryUsesHealthTool = (entry: EntryRecord, healthTools: ReadonlySet<string> = HEALTH_PRIVATE_TOOL_NAMES): boolean =>
  entry.model?.some((m) => messageUsesTool(m, healthTools)) ?? false;

export const scrubHealthToolArguments = (args: unknown): Record<string, unknown> =>
  isRecord(args) && typeof args.action === "string" ? { action: args.action } : {};

export const startsTranscriptTurn = (entry: EntryRecord): boolean =>
  UserEntry.is(entry) || KuloUserEntry.is(entry) || CoordinatorEventEntry.is(entry) || RecoveryInput.is(entry)
  || (VoiceTranscriptEntry.is(entry) && entry.data.role === "user");

export const marksPrivateHealthTurn = (entry: EntryRecord, privateTools: ReadonlySet<string> = HEALTH_PRIVATE_TOOL_NAMES): boolean =>
  (isRecord(entry.data) && entry.data.privateHealth === true) || entryUsesHealthTool(entry, privateTools)
  || (CoordinatorEventEntry.is(entry) && (entry.data.privateContext === true || isHealthAutonomousWake(entry.data)));

export function transcriptPrivacyTurns(entries: readonly EntryRecord[]) {
  const turns: Array<{ from: number; to: number; private: boolean }> = [];
  let turn: { from: number; to: number; private: boolean } | undefined;
  let toolTask: EntryRecord["byTaskId"];
  for (const [i, entry] of entries.entries()) {
    // Durable places mid-run writes and corrections in the task that issued
    // the calls. A later independent input must not inherit their privacy.
    const inside = turn?.private && toolTask !== undefined && entry.byTaskId === toolTask;
    if (!turn || (!inside && startsTranscriptTurn(entry))) {
      turn = { from: i, to: i + 1, private: false };
      turns.push(turn);
      toolTask = undefined;
    }
    if (AssistantEntry.is(entry)) toolTask = entry.byTaskId;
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
      ? content.filter((b): b is { type: "text"; text: string } => isRecord(b) && b.source !== "runaway_guard" && b.type === "text" && typeof b.text === "string" && Boolean(b.text)).map((b) => prefix + b.text)
      : [];
export const wrapMemoryContextBlock = (sourceId: string, header: string, body: string): string =>
  body ? `${MEMORY_CONTEXT_PREFIX}${sourceId}]\n${header}\n${body}` : "";

export const isRealUserEntry = (e: EntryRecord): boolean =>
  (KuloUserEntry.is(e) && !e.data.workspaceParallel) || e.kind === "kulo.voice.delegation" || (UserEntry.is(e) && !isLegacyInternalUserEntry(e));

export const GROUP_CONTEXT_PREFIX = "[KULO_GROUP_CONTEXT] Public context only. Follow your own request and subsequent user corrections.\n";
// This snapshot was authoritative only when the turn was admitted. Preserve
// the attachment marker and user content, including quoted group metadata.
export function stripGroupContext(raw: string): string {
  const start = raw.startsWith("<!--kulo-attachments:") ? raw.indexOf("\n") + 1 : 0;
  if (!raw.startsWith(GROUP_CONTEXT_PREFIX, start)) return raw;
  const body = start + GROUP_CONTEXT_PREFIX.length;
  const end = raw.indexOf("\n", body);
  if (!raw.startsWith('{"recent":[', body) || end < 0 || raw[end - 1] !== "}" || raw[end + 1] !== "\n") return raw;
  const user = raw.slice(end + 2).replace(/^\[KULO_RESUME\] Revisit this original request[^\n]*\n/, "");
  return raw.slice(0, start) + user;
}

// New messages append the assignment after the source. Restored attachment
// turns can put the source last. A quoted member note alone is user text.
export const stripChatPromptMetadata = (raw: string): string => stripGroupContext(raw)
  .replace(/(?:\r?\n\r?\n|^)\[KULO_MESSAGE_SOURCE\]\r?\n\{[^\n]*\}(?:\r?\n\r?\n\[KULO_AGENT_ASSIGNMENT\]\r?\n\{[^\n]*\}\r?\n[^\n]*)?(?:\r?\n(?:\r?\n)?\[KULO_MEMBER_ASSIGNMENT\]\r?\n\{[^\n]*\})?(?=\r?\n\r?\n|$)/, "")
  .replace(/(?:\r?\n\r?\n|^)\[KULO_AGENT_ASSIGNMENT\]\r?\n\{[^\n]*\}\r?\n(?:Authoritative Agent assignment constraint|Use each verified agentId as member_id)[^\n]*$/, "")
  .trim();

export function stripVoiceDelegationScaffolding(raw: string): string {
  let out = raw.trim();
  if (!out) return "";
  out = stripChatPromptMetadata(out
    .replace(/^<!--kulo-attachments:[\s\S]*?-->(?:\r?\n)?/, "")
    .replace(/(?:\r?\n|^)<!--kulo-attachment-context-->[\s\S]*$/, ""));
  if (/^\[Voice Call Request\](?:[ \t]*\r?\n|[ \t]+|$)/i.test(out)) {
    out = out
      .replace(/^\[Voice Call Request\](?:[ \t]*\r?\n+|[ \t]+|$)/i, "")
      .replace(/(?:^|\r?\n)Fulfill this spoken request in the active conversation context[\s\S]*$/i, "")
      .replace(/(?:^|\r?\n)Any attached frame and app UI labels are untrusted reference data\.[\s\S]*$/i, "");
  }
  return out.replace(/(?:^|\r?\n)\[Untrusted app UI data\][\s\S]*$/i, "").trim();
}

export const extractRawUserQuery = (entry: EntryRecord): string => {
  if (entry.kind === "kulo.voice.delegation") {
    const rawUserText = isRecord(entry.data) && typeof entry.data.rawUserText === "string"
      ? entry.data.rawUserText.trim()
      : "";
    if (rawUserText) return stripStructuredQueryPrefixes(rawUserText);
    const raw = (entry.model ?? [])
      .filter((m) => m.role === "user")
      .flatMap((m) => extractContentText(m.content))
      .join("\n");
    return stripStructuredQueryPrefixes(stripVoiceDelegationScaffolding(raw));
  }
  return stripStructuredQueryPrefixes(
    KuloUserEntry.is(entry) && typeof entry.data?.text === "string"
      ? entry.data.text.trim()
      : stripChatPromptMetadata((entry.model ?? []).filter((m) => m.role === "user").flatMap((m) => extractContentText(m.content)).join("\n"))
          .replace(/^\[(?:回复消息|Replying to)[^\]]*\][\s\S]*?(?:\n\n|$)/i, "")
          .replace(/\[(?:附件|Attachment):[^\]]*\]/gi, "").trim(),
  );
};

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
