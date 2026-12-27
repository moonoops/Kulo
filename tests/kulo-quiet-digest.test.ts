import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { describe, expect, it } from "vitest";
import {
  claimDigestInTx, enqueueInTx, nextDigestDueInTx, QuietDigestDoc, recordOutcomeInTx, settleDigestInTx,
  validateDigestInTx, type QuietDigestClaim,
} from "../packages/hub/src/quiet-digest.js";
import { autoCleanup, useTempDir } from "./helpers/temp-env.js";

const owner = { hubId: "hub", recipientId: "owner" };
const morning = Date.UTC(2026, 0, 2, 8);
const night = morning - 5 * 3_600_000;
const base = {
  ...owner, eventId: "event", eventVersion: 1, scope: "personal", kind: "result" as const,
  topicId: "root", entryId: 11, now: night, dueAt: morning,
};
const review = { ...owner, now: morning, eligible: () => true };

async function open(db?: string) {
  const storage = db ? await openNodeSqliteStorage(db) : new MemoryStorage();
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BG);
  const close = autoCleanup(() => harness.close(BG));
  const run = <T>(call: (tx: Tx) => Promise<T>) => harness.commit(call, BG);
  const due = (now: number) => run((tx) => nextDigestDueInTx(tx, { ...owner, now }));
  const claim = (now = morning) => run((tx) => claimDigestInTx(tx, { ...review, now }));
  const validate = (batch: QuietDigestClaim, now: number) =>
    run((tx) => validateDigestInTx(tx, { ...review, digestId: batch.digestId, leaseId: batch.leaseId, now }));
  const snapshot = () => harness.snapshot(QuietDigestDoc, BG);
  return { run, due, claim, validate, snapshot, close };
}

describe("overnight notification digest", () => {
  it("binds each version once, discards message bodies and isolates recipient, Hub and visibility scope", async () => {
    const f = await open();
    const privateInput = { ...base, body: "must-never-be-copied", device: "phone" };
    await f.run(async (tx) => {
      expect(await enqueueInTx(tx, privateInput)).toBe(true);
      expect(await enqueueInTx(tx, { ...base, eventVersion: "1", policyRevision: 5, scope: "other" })).toBe(false);
      expect(await enqueueInTx(tx, { ...base, eventId: "b" })).toBe(true);
      expect(await enqueueInTx(tx, { ...base, eventId: "c", scope: "work" })).toBe(true);
      expect(await enqueueInTx(tx, { ...base, hubId: "other" })).toBe(true);
      expect(await enqueueInTx(tx, { ...base, recipientId: "other" })).toBe(true);
    });
    expect(JSON.stringify(await f.snapshot())).not.toContain(privateInput.body);
    expect(await f.due(night)).toBe(morning);
    expect(await f.claim(morning - 1)).toBeUndefined();
    const first = (await f.claim())!;
    expect(first.members.map((member) => member.eventId)).toEqual(["event", "b"]);
    expect(first.members.every((member) => member.scope === first.scope && member.digestId === first.digestId)).toBe(true);
    expect(await f.run((tx) => enqueueInTx(tx, { ...base, eventId: first.digestId }))).toBe(false);
    expect((await f.claim())?.scope).toBe("work");
    expect(await f.claim()).toBeUndefined();
  });

  it("separates original transport expiry from the lifetime of the business fact", async () => {
    const f = await open();
    const later = morning + 180_000;
    await f.run(async (tx) => {
      for (const outcome of ["attempted", "accepted", "unknown", "failed", "displayed", "read", "resolved", "revoked"] as const) {
        const event = { ...base, eventId: outcome };
        await enqueueInTx(tx, event);
        await recordOutcomeInTx(tx, { ...event, outcome, deliveryExpiresAt: later });
      }
      const expires = { ...base, eventId: "stale", kind: "progress" as const, expiresAt: morning + 100 };
      await enqueueInTx(tx, expires);
      await recordOutcomeInTx(tx, { ...expires, outcome: "accepted", deliveryExpiresAt: later });
      await enqueueInTx(tx, base);
      await recordOutcomeInTx(tx, { ...base, outcome: "unknown" });
    });
    const failed = (await f.claim())!;
    expect(failed.members.map((member) => member.eventId)).toEqual(["failed"]);
    await f.validate(failed, morning);
    await f.run((tx) => settleDigestInTx(tx, { ...failed, now: morning, outcome: "accepted" }));
    expect(await f.claim(morning + 60_000)).toBeUndefined();
    expect(await f.due(morning + 60_000)).toBe(later);
    const due = (await f.claim(later))!;
    expect(due.members.map((member) => member.eventId).sort()).toEqual(["accepted", "attempted", "unknown"]);
    expect(await f.validate(due, later)).toBeDefined();
    expect(await f.claim(later + 86_400_000)).toBeUndefined();
    const state = (await f.snapshot())!;
    const read = Object.values(state.members).find((member) => member.eventId === "read")!;
    expect(read.readAt).toBe(night);
    expect(read.resolvedAt).toBeUndefined();
    expect(read.displayedAt).toBeUndefined();
  });

  it("rolls back the member binding with the outbox and admits one competing claim", async () => {
    const f = await open();
    await f.run((tx) => enqueueInTx(tx, base));
    await expect(f.run(async (tx) => {
      expect(await claimDigestInTx(tx, review)).toBeDefined();
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(Object.keys((await f.snapshot())!.digests)).toHaveLength(0);
    const claims = await Promise.all([f.claim(), f.claim(), f.claim()]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claim = claims.find(Boolean)!;
    expect(await f.validate({ ...claim, leaseId: "stale" }, morning)).toBeUndefined();
    expect(await f.validate(claim, morning)).toBeDefined();
    expect(await f.validate(claim, morning)).toBeUndefined();
  });

  it("recovers the same committed digest after restart, never blindly repeats an interrupted dispatch", async () => {
    const db = path.join(useTempDir("quiet-digest"), "events.sqlite");
    const first = await open(db);
    await first.run((tx) => enqueueInTx(tx, base));
    const initial = (await first.run((tx) => claimDigestInTx(tx, { ...review, leaseMs: 200 })))!;
    await first.close();
    const second = await open(db);
    expect(await second.due(morning)).toBe(morning + 200);
    expect(await second.claim(morning + 199)).toBeUndefined();
    const recovered = (await second.claim(morning + 200))!;
    expect(recovered.digestId).toBe(initial.digestId);
    expect(recovered.leaseId).not.toBe(initial.leaseId);
    expect(await second.validate(initial, morning + 201)).toBeUndefined();
    expect(await second.validate(recovered, morning + 201)).toBeDefined();
    await second.close(); // The gateway may already have accepted this send.
    const third = await open(db);
    expect(await third.due(morning + 86_400_000)).toBeNull();
    expect((await third.snapshot())!.digests[initial.digestId]?.phase).toBe("unknown");
    expect(await third.claim(morning + 86_400_000)).toBeUndefined();
    expect(await third.run((tx) => enqueueInTx(tx, { ...base, now: morning + 86_400_000 }))).toBe(false);
    expect(await third.run((tx) => settleDigestInTx(tx, { ...recovered, now: morning + 86_400_000, outcome: "accepted" }))).toBe(true);
    expect((await third.snapshot())!.digests[initial.digestId]?.phase).toBe("accepted");
  });

  it("does not treat a failed channel as proof that another channel never delivered", async () => {
    const f = await open();
    await f.run(async (tx) => {
      for (const outcome of ["accepted", "unknown"] as const) {
        const event = { ...base, eventId: outcome };
        await enqueueInTx(tx, event);
        await recordOutcomeInTx(tx, { ...event, outcome });
        await recordOutcomeInTx(tx, { ...event, outcome: "failed", now: night + 1 });
      }
    });
    expect(await f.due(morning)).toBeNull();
    expect(await f.claim(morning + 86_400_000)).toBeUndefined();
  });

  it("defers the same digest when a late original-transport receipt arrives after claiming", async () => {
    const f = await open();
    await f.run((tx) => enqueueInTx(tx, base));
    const claim = (await f.claim())!;
    const expiry = morning + 180_000;
    await f.run((tx) => recordOutcomeInTx(tx, {
      ...base, now: morning, outcome: "accepted", deliveryExpiresAt: expiry,
    }));
    expect(await f.validate(claim, morning)).toBeUndefined();
    expect(await f.due(morning)).toBe(expiry);
    expect(await f.claim(expiry - 1)).toBeUndefined();
    expect((await f.claim(expiry))?.digestId).toBe(claim.digestId);
  });

  it("checks the latest authorizations, reads, supersession and expiry again before posting", async () => {
    const f = await open();
    await f.run(async (tx) => {
      for (const eventId of ["a", "b", "c", "d", "e"]) {
        await enqueueInTx(tx, { ...base, eventId, expiresAt: eventId === "c" ? morning + 1 : undefined });
      }
    });
    const claim = (await f.claim())!;
    await f.run(async (tx) => {
      await recordOutcomeInTx(tx, { ...base, eventId: "a", outcome: "read", now: morning });
      await enqueueInTx(tx, { ...base, eventId: "d", eventVersion: 2, now: morning });
    });
    const verified = await f.run((tx) => validateDigestInTx(tx, {
      ...claim, now: morning + 1, eligible: async (member) => member.eventId !== "b",
    }));
    expect(verified?.members.map((member) => member.eventId)).toEqual(["e"]);
    const replacement = (await f.claim(morning + 2))!;
    expect(replacement.members[0]?.eventVersion).toBe(2);
    await f.run((tx) => recordOutcomeInTx(tx, { ...base, eventId: "d", eventVersion: 2, outcome: "resolved", now: morning + 3 }));
    expect(await f.validate(replacement, morning + 4)).toBeUndefined();
    expect((await f.snapshot())!.digests[replacement.digestId]?.phase).toBe("cancelled");
  });

  it("resumes a postponed or definitively failed send with one ID and fences uncertain outcomes", async () => {
    const f = await open();
    await f.run((tx) => enqueueInTx(tx, base));
    const a = (await f.claim())!;
    await f.run((tx) => settleDigestInTx(tx, { ...a, outcome: "deferred", now: morning, dueAt: morning + 1_000 }));
    expect(await f.due(morning)).toBe(morning + 1_000);
    expect(await f.claim()).toBeUndefined();
    const b = (await f.claim(morning + 1_000))!;
    expect(await f.validate(b, morning + 1_000)).toBeDefined();
    await f.run((tx) => settleDigestInTx(tx, { ...b, outcome: "failed", now: morning + 1_000, dueAt: morning + 3_000 }));
    const c = (await f.claim(morning + 3_000))!;
    expect([b.digestId, c.digestId]).toEqual([a.digestId, a.digestId]);
    expect(await f.validate(c, morning + 3_000)).toBeDefined();
    expect(await f.run((tx) => settleDigestInTx(tx, { ...b, now: morning + 3_000, outcome: "failed" }))).toBe(false);
    expect(await f.run((tx) => settleDigestInTx(tx, { ...c, now: morning + 3_000, outcome: "unknown" }))).toBe(true);
    expect(await f.claim(morning + 86_400_000)).toBeUndefined();
    expect(await f.due(morning + 86_400_000)).toBeNull();
  });

  it("keeps the event key after the audit detail ages out and refuses malformed source data", async () => {
    const f = await open();
    const future = morning + 32 * 86_400_000;
    await f.run(async (tx) => {
      expect(await enqueueInTx(tx, { ...base, expiresAt: NaN })).toBe(false);
      expect(await enqueueInTx(tx, { ...base, scope: "" })).toBe(false);
      await enqueueInTx(tx, base);
      await recordOutcomeInTx(tx, { ...base, outcome: "read" });
      await enqueueInTx(tx, { ...base, eventId: "new", now: future });
      expect(await enqueueInTx(tx, { ...base, now: future, policyRevision: 8 })).toBe(false);
    });
    const state = (await f.snapshot())!;
    expect(Object.keys(state.retired)).toHaveLength(1);
    expect(Object.values(state.members).map((m) => m.eventId)).toEqual(["new"]);
  });
});
