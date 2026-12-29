import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { stripGroupContext, transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { asRecord } from "./core/validation.js";
import type { PreferenceState } from "./memory-preferences-state.js";

export const WORKSPACE_WATCH_SILENT = "<kulo:watching/>";

/** The tool's control value can be emitted on its own or after a progress
 * sentence, including across two streaming chunks. */
export function visibleWorkspaceText(text: string, streaming = false) {
  const i = text.lastIndexOf("<");
  if (i < 0) return text;
  if (streaming && WORKSPACE_WATCH_SILENT.startsWith(text.slice(i))) text = text.slice(0, i);
  return text.replaceAll(WORKSPACE_WATCH_SILENT, "");
}

// A public mirror belongs to its own execution. Its user message must not
// split the host's tool round or inherit the host's memory/authority scope.
export const isParallelWorkspaceEntry = (entry: EntryRecord) => asRecord(entry.data)?.workspaceParallel === true;
export const withoutParallelWorkspaceEntries = (entries: readonly EntryRecord[]) =>
  entries.some(isParallelWorkspaceEntry) ? entries.filter(e => !isParallelWorkspaceEntry(e)) : entries;

/** Native replay and API handover use committed entry ids. A mask applies to
 * the full turn, including an answer that could quote the forgotten line. */
export function withoutRevokedEntries(entries: readonly EntryRecord[], prefs: PreferenceState | undefined) {
  entries = withoutParallelWorkspaceEntries(entries);
  const revoked = prefs?.revokedSources;
  if (!revoked || !entries.length) return entries;
  const keep: EntryRecord[] = [];
  for (const { from, to } of transcriptPrivacyTurns(entries)) {
    const turn = entries.slice(from, to);
    if (!turn.some(e => revoked[e.conversationId + ":" + e.id])) keep.push(...turn);
  }
  return keep;
}

function previousInput(m: Message) {
  if (m.role !== "user") return m;
  if (typeof m.content === "string") {
    const content = stripGroupContext(m.content);
    return content === m.content ? m : { ...m, content };
  }
  const first = m.content[0];
  if (first?.type !== "text") return m;
  const text = stripGroupContext(first.text);
  return text === first.text ? m : { ...m, content: [{ ...first, text }, ...m.content.slice(1)] };
}

/** Pi request messages no longer have entry ids. Match the admitted user
 * message timestamp in this conversation only. Keep the current snapshot
 * and system deltas intact; never send an orphaned tool result. */
export function withoutRevokedMessages(messages: readonly Message[], prefs: PreferenceState | undefined, cid: number,
  active = messages.findLastIndex(m => m.role === "user")) {
  const hidden = prefs?.revokedSourceTimes && new Set(Object.entries(prefs.revokedSourceTimes)
    .filter(([key]) => key.startsWith(cid + ":") && prefs.revokedSources?.[key]).map(([, timestamp]) => timestamp));
  const current = messages.findLastIndex(m => m.role === "user");
  if (current <= 0) return;
  let exclude = false, keep: Message[] | undefined;
  for (let i = 0; i < current; ++i) {
    const m = messages[i]!;
    if (m.role === "user") exclude = !!hidden?.has(m.timestamp);
    const next = exclude && m.role !== "system" ? undefined : i < active ? previousInput(m) : m;
    if (next !== m) keep ??= messages.slice(0, i);
    if (next) keep?.push(next);
  }
  return keep?.concat(messages.slice(current));
}
