import { AssistantEntry, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import { chatRoutingData, KuloUserEntry } from "./chat-submissions.js";
import { reconcileTopicRoutingTarget, type ChatRoutingSignals, type PriorUserDeviceTurn } from "./env-routing-policy.js";
import { isInternalCoordinatorInputEntry, isLegacyInternalUserEntry, isRecoveryInputBoundary } from "./state.js";
import { TurnAbortedEntry } from "./turn-aborted.js";

export function controlInputs(entries: readonly EntryRecord[]) {
  const out: EntryRecord[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const e = entries[index]!;
    if (out.length && (AssistantEntry.is(e) || TurnAbortedEntry.is(e))) break;
    if (!isRecoveryInputBoundary(e)) continue;
    if (isInternalCoordinatorInputEntry(e) || isLegacyInternalUserEntry(e)) return out.length ? out : [e];
    out.push(e);
  }
  return out;
}

export function priorUserDeviceTurns(entries: readonly EntryRecord[], exclude: ReadonlySet<EntryId>, limit = 12) {
  const out: PriorUserDeviceTurn[] = [];
  for (let index = entries.length - 1; index >= 0 && out.length < limit; index--) {
    const e = entries[index]!;
    if (exclude.has(e.id) || !KuloUserEntry.is(e) || e.data.workspaceParallel) continue;
    const r = chatRoutingData(e);
    out.push({ text: r.text, targetDeviceId: r.targetDeviceId || undefined, sourceDeviceId: r.source?.deviceId });
  }
  return out;
}

// Project only the user's routing signals. The prompt and tool guard use the
// same rules, but tools read the transcript at their own assistant entry.
export function chatDeviceContext(entries: readonly EntryRecord[], topic?: { targetDeviceId?: string }) {
  const inputs = controlInputs(entries);
  const routings: ChatRoutingSignals[] = inputs.map(e => {
    const r = chatRoutingData(e);
    return {
      text: r.text, sourceDeviceId: r.source?.deviceId, sourceKind: r.source?.kind,
      targetDeviceId: reconcileTopicRoutingTarget(r.targetDeviceId, topic?.targetDeviceId, Boolean(topic)),
    };
  });
  const first = routings[0];
  const priorUserTurns = first?.sourceKind && !first.targetDeviceId
    ? priorUserDeviceTurns(entries, new Set(inputs.map(e => e.id)), first.sourceKind === "computer" ? 1 : 12) : undefined;
  return { routings, priorUserTurns };
}
