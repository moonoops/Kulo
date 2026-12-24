import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import type { PreferenceState } from "./memory-preferences-state.js";

/** Native replay and API handover use committed entry ids. A mask applies to
 * the full turn, including an answer that could quote the forgotten line. */
export function withoutRevokedEntries(entries: readonly EntryRecord[], prefs: PreferenceState | undefined) {
  const revoked = prefs?.revokedSources;
  if (!revoked || !entries.length) return entries;
  const keep: EntryRecord[] = [];
  for (const { from, to } of transcriptPrivacyTurns(entries)) {
    const turn = entries.slice(from, to);
    if (!turn.some(e => revoked[e.conversationId + ":" + e.id])) keep.push(...turn);
  }
  return keep;
}

/** Pi request messages no longer have entry ids. Match the admitted user
 * message timestamp in this conversation only. Keep current input and system
 * deltas intact; never send an orphaned tool result. */
export function withoutRevokedMessages(messages: readonly Message[], prefs: PreferenceState | undefined, cid: number) {
  if (!prefs?.revokedSourceTimes) return;
  const hidden = new Set(Object.entries(prefs.revokedSourceTimes)
    .filter(([key]) => key.startsWith(cid + ":") && prefs.revokedSources?.[key]).map(([, timestamp]) => timestamp));
  if (!hidden.size) return;
  const current = messages.findLastIndex(m => m.role === "user");
  let exclude = false;
  const keep = messages.filter((m, index) => {
    if (m.role === "user") exclude = index < current && hidden.has(m.timestamp);
    return !exclude || m.role === "system";
  });
  return keep.length === messages.length ? undefined : keep;
}
