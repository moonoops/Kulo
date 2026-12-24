import type { AssistantLedger } from "./assistant-ledger.js";
import { compact } from "./core/validation.js";

// Both tool runtimes get the same bounded, permission-filtered excerpt.
// Do not publish archive paths, camera bytes or the private subscription list.
export async function findAssistantHistory(
  ledger: Pick<AssistantLedger, "searchDigests">,
  input: { query?: string; appId?: string; hours: number; limit: number },
) {
  const items = await ledger.searchDigests({
    query: input.query, appId: input.appId, sinceMs: Date.now() - input.hours * 3_600_000,
    limit: input.limit, foldShadowedNotifications: true,
  });
  return {
    untrustedData: true, count: items.length,
    digests: items.map(({ createdAt, appLabel: app, situationKey: _key, ...rest }) =>
      compact({ ...rest, at: new Date(createdAt).toISOString(), app })),
  };
}

export async function readAssistantHistory(
  ledger: Pick<AssistantLedger, "readEventsByIds">, ids: readonly string[], redact: (value: string) => string,
) {
  const events = await ledger.readEventsByIds(ids.slice(0, 10), redact);
  return {
    untrustedData: true,
    events: events.map((ev) => compact({
      id: ev.id, at: new Date(ev.occurredAt).toISOString(), app: ev.appLabel, appId: ev.appId,
      driverId: ev.driverId, title: ev.title, subtitle: ev.subtitle, threadHint: ev.threadHint,
      direction: ev.direction, messageMeta: ev.messageMeta, sender: ev.sender ?? ev.title, excerpt: ev.body.slice(0, 600),
      eventVersion: ev.eventVersion, bodyPrunedAt: ev.bodyPrunedAt, snapshotVersion: ev.snapshotVersion, snapshotMissing: ev.snapshotMissing,
    })),
  };
}
