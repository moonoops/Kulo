import { describe, expect, it } from "vitest";
import ledger from "./fixtures/thread-ledger-vectors.json" with { type: "json" };

// Validate the shared data contract here. The clients will replay the JSON independently.
const sequences = {
  live_then_stale_snapshot: ["snapshot", "live", "snapshot"],
  terminal_then_late_live: ["live", "live"],
  queued_to_committed: ["optimistic", "queued", "committed"],
  failed_then_late_success: ["optimistic", "failed", "committed"],
  same_text_cross_device: ["optimistic", "committed"],
  same_text_different_attachments: ["optimistic", "optimistic", "committed"],
  old_page_vs_newer_privacy_revocation: ["snapshot", "privacy", "page"],
  hub_restart_stream_epoch: ["snapshot", "snapshot", "live"],
  cluster_failover: ["snapshot", "snapshot", "committed", "committed"],
  watch_direct_and_relay_duplicate: ["committed", "committed"],
};

type Name = keyof typeof sequences;
type Version = { messagesRevision: number; liveRevision: number; privacyRevision: number; maxCommittedEntryId: number };
type Run = { runId: string; runSeq: number; phase: string; text: string } | null;
type Tombstone = { entryId: number; revision: number; reason: string };
interface Message {
  entryId?: number;
  requestId?: string;
  submissionId?: string;
  deviceId?: string;
  attachmentIds?: string[];
  text: string;
  role: string;
}
type Row = Message & { sendKey: string; status: string };
interface Event extends Partial<Message>, Partial<Version> {
  kind: string;
  scope: string;
  version?: Version;
  transport?: string;
  message?: Message;
  messages?: Message[];
  run?: Run;
  tombstones?: Tombstone[];
}
interface Vector {
  name: string;
  events: Event[];
  expected: { scope: string; version: Version; messages: Row[]; run: Run; tombstones: Tombstone[] };
}
const vectors: Vector[] = ledger.vectors;

function checkProjection({ events, expected }: Vector) {
  expect(Object.hasOwn(ledger.scopes, expected.scope)).toBe(true);
  for (const event of events) expect(Object.hasOwn(ledger.scopes, event.scope)).toBe(true);
  const current = events.filter(event => event.scope === expected.scope);
  const versions = current.map(event => event.version ?? event);
  for (const key of ["messagesRevision", "liveRevision", "privacyRevision"] as const) {
    const values = versions.map(version => version[key] ?? 0);
    expect(values.every(n => Number.isSafeInteger(n) && n >= 0)).toBe(true);
    expect(expected.version[key]).toBe(Math.max(...values));
  }
  const ids = expected.messages.flatMap(row => row.entryId === undefined ? [] : [row.entryId]);
  expect(expected.version.maxCommittedEntryId).toBe(Math.max(0, ...ids));
  expect(new Set(ids).size).toBe(ids.length);
  expect(new Set(expected.messages.map(row => row.sendKey)).size).toBe(expected.messages.length);
  const sources = current.flatMap(e => e.messages ?? (e.message ? [e.message] : []));
  for (const row of expected.messages) {
    const key = row.requestId ? "req:" + row.requestId : row.submissionId ? "sub:" + row.submissionId : "entry:" + row.entryId;
    expect(row.sendKey).toBe(key);
    expect(row.status).toBe(row.entryId === undefined ? "pending" : "committed");
    const source = row.entryId === undefined
      ? current.find(e => e.kind === "optimistic" && e.requestId === row.requestId)
      : sources.find(m => m.entryId === row.entryId);
    expect(source?.text).toBe(row.text);
    expect(source?.attachmentIds).toEqual(row.attachmentIds);
    expect(expected.tombstones.some(t => t.entryId === row.entryId)).toBe(false);
  }
  expect(expected.tombstones).toEqual(current.flatMap(e => e.tombstones ?? []));
  expect(expected.run).toEqual(current.find(e =>
    (e.liveRevision ?? e.version?.liveRevision) === expected.version.liveRevision)?.run ?? null);
}

function checkSameText(events: Event[], rows: Row[]) {
  expect(events[0]!.text).toBe(events.at(-1)!.message!.text);
  expect(rows.map(row => [row.status, row.requestId])).toEqual([
    ["committed", events.at(-1)!.message!.requestId], ["pending", events[0]!.requestId],
  ]);
  expect(rows[0]!.requestId).not.toBe(rows[1]!.requestId);
}

describe("four-client thread ledger vectors", () => {
  it("defines exactly the shared scenarios and separates restart from primary promotion", () => {
    expect(ledger.schemaVersion).toBe(1);
    expect(vectors.map(v => v.name).sort()).toEqual(Object.keys(sequences).sort());
    const { primary, restarted, promoted } = ledger.scopes;
    expect(new Set([primary.streamEpoch, restarted.streamEpoch, promoted.streamEpoch]).size).toBe(3);
    expect(restarted).toEqual({ ...primary, streamEpoch: restarted.streamEpoch });
    expect(promoted.nodeId).not.toBe(primary.nodeId);
    expect(promoted).toEqual({ ...primary, nodeId: promoted.nodeId, streamEpoch: promoted.streamEpoch });
  });

  it.each(vectors)("$name", vector => {
    const { events, expected, name } = vector;
    expect(events.map(e => e.kind)).toEqual(sequences[name as Name]);
    checkProjection(vector);
    const first = events[0]!, second = events[1]!, last = events.at(-1)!;
    const rows = expected.messages;
    switch (name) {
      case "live_then_stale_snapshot":
        expect(last.version!.liveRevision).toBeLessThan(second.liveRevision!);
        expect(last.version!.messagesRevision).toBeGreaterThan(first.version!.messagesRevision);
        expect(expected.run).toEqual(second.run);
        expect(rows.map(m => m.entryId)).toEqual(last.messages!.map(m => m.entryId));
        break;
      case "terminal_then_late_live":
        expect([expected.run!.phase, last.run!.phase]).toEqual(["completed", "running"]);
        expect(first.run!.runId).toBe(last.run!.runId);
        expect(first.run!.runSeq).toBeGreaterThan(last.run!.runSeq);
        break;
      case "queued_to_committed":
        expect(second.entryId).toBeLessThan(0);
        expect(second.requestId).toBe(first.requestId);
        expect(last.message!.requestId).toBeUndefined();
        expect(last.message!.submissionId).toBe(second.submissionId);
        expect(rows).toMatchObject([{ requestId: first.requestId, submissionId: second.submissionId, status: "committed" }]);
        break;
      case "failed_then_late_success":
        expect(second.requestId).toBe(first.requestId);
        expect(last.message!.requestId).toBe(first.requestId);
        expect(rows).toMatchObject([{ requestId: first.requestId, status: "committed" }]);
        break;
      case "same_text_cross_device":
        checkSameText(events, rows);
        expect(first.deviceId).not.toBe(last.message!.deviceId);
        break;
      case "same_text_different_attachments":
        checkSameText(events, rows);
        expect(first.attachmentIds).not.toEqual(second.attachmentIds);
        expect(last.message!.attachmentIds).toEqual(second.attachmentIds);
        break;
      case "old_page_vs_newer_privacy_revocation":
        expect(last.privacyRevision).toBeLessThan(second.privacyRevision!);
        expect(last.messages![0]).toEqual(first.messages![0]);
        expect(expected.tombstones).toEqual([{ entryId: last.messages![0]!.entryId, revision: second.privacyRevision, reason: "revoked" }]);
        expect(rows.map(m => m.entryId)).toEqual([first.messages![1]!.entryId]);
        break;
      case "hub_restart_stream_epoch":
      case "cluster_failover":
        expect(second.scope).toBe(name === "cluster_failover" ? "promoted" : "restarted");
        expect(second.version!.messagesRevision).toBeLessThan(first.version!.messagesRevision);
        expect(last.scope).toBe(first.scope);
        expect(expected.scope).toBe(second.scope);
        expect(expected.run).toBeNull();
        expect(rows.map(m => m.entryId)).toEqual(name === "cluster_failover"
          ? [second.messages![0]!.entryId, events[2]!.message!.entryId] : [second.messages![0]!.entryId]);
        break;
      case "watch_direct_and_relay_duplicate":
        expect([first.transport, last.transport]).toEqual(["direct", "relay"]);
        expect(last).toEqual({ ...first, transport: "relay" });
        expect(rows).toMatchObject([{ entryId: first.message!.entryId, submissionId: first.message!.submissionId }]);
        break;
    }
  });
});
