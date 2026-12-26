import type { AssistantLedger } from "./assistant-ledger.js";
import { compact } from "./core/validation.js";

// Both tool runtimes get the same bounded, permission-filtered excerpt.
// Do not publish archive paths, camera bytes or the private subscription list.
export async function findAssistantHistory(
  ledger: Pick<AssistantLedger, "searchDigests">,
  input: { query?: string; appId?: string; hours: number; limit: number; localKind?: "messages" | "mail" },
) {
  const items = await ledger.searchDigests({
    query: input.query, appId: input.appId, sinceMs: Date.now() - input.hours * 3_600_000,
    limit: input.limit, foldShadowedNotifications: true, localKind: input.localKind,
  });
  return {
    untrustedData: true, count: items.length,
    digests: items.map(({ createdAt, appLabel: app, situationKey: _key, ...rest }) =>
      compact({ ...rest, at: new Date(createdAt).toISOString(), app })),
  };
}

export async function readAssistantHistory(
  ledger: Pick<AssistantLedger, "readEventsByIds">, ids: readonly string[], redact: (value: string) => string, localLarkOnly = false,
) {
  const events = await ledger.readEventsByIds(ids.slice(0, 10), redact, localLarkOnly);
  return {
    untrustedData: true,
    events: events.map((ev) => compact({
      id: ev.id, at: new Date(ev.occurredAt).toISOString(), app: ev.appLabel, appId: ev.appId,
      driverId: ev.driverId, title: ev.title, subtitle: ev.subtitle, threadHint: ev.threadHint,
      direction: ev.direction, messageMeta: ev.messageMeta, sender: ev.sender ?? ev.title, excerpt: ev.body.slice(0, 600),
      receivedAt: localLarkOnly ? ev.receivedAt : undefined,
      eventVersion: ev.eventVersion, bodyPrunedAt: ev.bodyPrunedAt, snapshotVersion: ev.snapshotVersion, snapshotMissing: ev.snapshotMissing,
    })),
  };
}

export async function localAssistantDigestView(ledger: AssistantLedger, input: {
  kind?: "messages" | "mail" | "calendar"; app?: string; hours?: number; limit?: number; query?: string;
  from?: number; until?: number;
}, redact: (text: string) => string) {
  const now = Date.now(), { kind = "messages", app, query, hours = 24, limit = 20 } = input;
  if (kind === "calendar") {
    const from = input.from ?? now - hours * 3_600_000, until = input.until ?? now + hours * 3_600_000;
    const ids = await ledger.localCalendarIds({ from, until, app, query, limit: limit + 1 });
    const events = [];
    for (let i = 0; i < Math.min(ids.length, limit); i += 20) {
      events.push(...await ledger.readEventsByIds(ids.slice(i, Math.min(limit, i + 20)), redact, true));
    }
    const rows = events.filter(e => !e.messageMeta?.deleted && e.nativeEventId.startsWith("lark:cal:"));
    return {
      untrustedData: true, coverage: rows.length ? "partial" : "unavailable", from, until,
      freshness: { lastReceivedAt: rows.length ? Math.max(...rows.map(e => e.receivedAt)) : null, lastSyncAt: null },
      missing: ["end_time", "cancellation_status", "unsynced_events"], truncated: ids.length > limit,
      events: rows.map(({ id, title, occurredAt, receivedAt }) => ({ id, title, occurredAt, receivedAt })),
    };
  }
  const { digests } = await findAssistantHistory(ledger, { query, appId: app, hours, limit, localKind: kind });
  return {
    untrustedData: true, coverage: digests.length ? "partial" : "unavailable", hours,
    freshness: { lastDigestAt: digests[0]?.at ?? null, lastSyncAt: null },
    missing: kind === "mail" ? ["full_body", "unsynced_mail"] : ["reply_status", "unsynced_messages"],
    digests: digests.map(({ at, app, digest, direction, eventIds }) =>
      compact({ at, app, digest, direction, eventIds: kind === "messages" ? eventIds : undefined })),
  };
}
