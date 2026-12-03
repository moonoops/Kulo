import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AttestKeyDurableObject, CloudflareRelayStateStore } from "../src/adapters/cloudflare-worker.js";
import { NodeSqliteRelayStateStore } from "../src/adapters/node-sqlite-store.js";
import type { RelayEnvironment } from "../src/core/config.js";
import {
  InMemoryRelayStateStore, type AssertionCounterUpdate, type AttestKeyRecord, type RelayAttestStateStore,
} from "../src/core/state-store.js";

const now = 1_800_000_000_000;
const record: AttestKeyRecord = {
  keyId: Buffer.alloc(32, 41).toString("base64"), spkiB64Url: Buffer.alloc(91, 43).toString("base64url"),
  rpIdHashHex: "a3".repeat(32), env: "production", platform: "watchos", bundleId: "io.kulo.app.watchkitapp",
  lastSignCount: 0, grantGeneration: 1, aaguid: "appattest",
};
const counter: AssertionCounterUpdate = {
  keyId: record.keyId, nextSignCount: 17, expectedRpIdHash: record.rpIdHashHex, expectedEnv: record.env,
  expectedBundleId: record.bundleId, expectedPlatform: record.platform, now,
};

/** A fresh snapshot commits only on success. Competing transactions share the same queue across actors. */
class StorageSnapshot {
  constructor(public entries = new Map<string, unknown>(), public alarmAt: number | null = null) {}
  async get<T>(key: string): Promise<T | undefined> { return structuredClone(this.entries.get(key)) as T | undefined; }
  async put(key: string, value: unknown): Promise<void> { this.entries.set(key, structuredClone(value)); }
  async delete(key: string): Promise<boolean> { return this.entries.delete(key); }
  async deleteAll(): Promise<void> { this.entries.clear(); }
  async setAlarm(time: number | Date): Promise<void> { this.alarmAt = Number(time); }
  async deleteAlarm(): Promise<void> { this.alarmAt = null; }
}

class DurableTestStorage extends StorageSnapshot {
  #tail = Promise.resolve();
  transactions = 0;
  transaction<T>(operation: (tx: StorageSnapshot) => Promise<T>): Promise<T> {
    const work = this.#tail.then(async () => {
      this.transactions++;
      const snapshot = new StorageSnapshot(structuredClone(this.entries), this.alarmAt);
      const value = await operation(snapshot);
      this.entries = snapshot.entries;
      this.alarmAt = snapshot.alarmAt;
      return value;
    });
    this.#tail = work.then(() => {}, () => {});
    return work;
  }
}

export class TestDurableNamespace {
  readonly shards = new Map<string, DurableTestStorage>();
  readonly actors = new Map<string, AttestKeyDurableObject>();
  readonly visits: string[] = [];
  readonly rpcBodies: { shard: string; body: string }[] = [];

  constructor(public env?: RelayEnvironment) {}

  evictActor(name: string): void {
    this.actors.delete(name);
  }

  idFromName(name: string) { return name; }
  get(id: unknown) {
    const name = String(id);
    const storage = this.shards.get(name) ?? new DurableTestStorage();
    this.shards.set(name, storage);
    let actor = this.actors.get(name);
    if (!actor) {
      actor = new AttestKeyDurableObject({ storage, blockConcurrencyWhile: operation => operation() }, this.env);
      this.actors.set(name, actor);
    }
    const target = actor;
    return { fetch: async (request: Request) => {
      this.visits.push(name);
      const body = await request.clone().text();
      this.rpcBodies.push({ shard: name, body });
      return target.fetch(request);
    } };
  }
}

function databaseFixture() {
  const directory = mkdtempSync(join(tmpdir(), "relay-sqlite-test-"));
  const path = join(directory, "state.sqlite");
  const open = new Set<NodeSqliteRelayStateStore>();
  const connect = () => {
    const store = new NodeSqliteRelayStateStore(path);
    open.add(store);
    return store;
  };
  const disconnect = (store: NodeSqliteRelayStateStore) => {
    if (open.delete(store)) store.close();
  };
  onTestFinished(() => {
    for (const store of open) disconnect(store);
    rmSync(directory, { recursive: true, force: true });
  });
  return { path, connect, disconnect };
}

function clients(adapter: "SQLite" | "Durable Object" | "memory"): [RelayAttestStateStore, RelayAttestStateStore] {
  if (adapter === "SQLite") {
    const { connect } = databaseFixture();
    return [connect(), connect()];
  }
  if (adapter === "Durable Object") {
    const namespace = new TestDurableNamespace();
    return [new CloudflareRelayStateStore(namespace), new CloudflareRelayStateStore(namespace)];
  }
  const memory = new InMemoryRelayStateStore();
  return [memory, memory];
}

describe.each(["SQLite", "Durable Object", "memory"] as const)("%s relay state", adapter => {
  it("consumes an issued challenge only once and expires it at its millisecond boundary", async () => {
    const stores = clients(adapter);
    const input = { challenge: "fresh", now, expiresAt: now + 200 };
    expect(await stores[0].consumeChallenge("absent", now)).toBe(false);
    await stores[0].issueChallenge(input);
    const consumed = await Promise.all(stores.map(store => store.consumeChallenge("fresh", now + 199)));
    expect(consumed.sort()).toEqual([false, true]);
    await expect(stores[1].issueChallenge({ ...input, now: now + 199, expiresAt: now + 500 })).rejects.toThrow();
    expect(await stores[0].consumeChallenge("fresh", now + 199)).toBe(false);
    await stores[1].issueChallenge({ ...input, challenge: "expires" });
    expect(await stores[0].consumeChallenge("expires", now + 200)).toBe(false);
  });

  it("keeps the first attestation and advances both counters only for a matching key scope", async () => {
    const [first, second] = clients(adapter);
    expect(await first.advanceAssertionCounter(counter)).toEqual({ ok: false, code: "unknown_key" });
    const saved = await Promise.all([first.saveAttestRecord(record), second.saveAttestRecord(record)]);
    expect(saved.filter(result => result.ok)).toHaveLength(1);
    expect(saved.find(result => !result.ok)).toEqual({ ok: false, code: "key_already_attested" });
    expect(await second.saveAttestRecord({ ...record, spkiB64Url: "different" })).toEqual({ ok: false, code: "key_already_attested" });
    for (const change of [
      { expectedRpIdHash: "b7".repeat(32) }, { expectedEnv: "sandbox" as const },
      { expectedBundleId: "io.kulo.app" }, { expectedPlatform: "ios" as const },
    ]) {
      expect(await first.advanceAssertionCounter({ ...counter, ...change })).toEqual({ ok: false, code: "key_scope_mismatch" });
    }
    expect(await second.getAttestRecord(record.keyId)).toEqual(record);
    const advanced = await Promise.all([first.advanceAssertionCounter(counter), second.advanceAssertionCounter(counter)]);
    expect(advanced).toContainEqual({ ok: true, grantGeneration: 2 });
    expect(advanced).toContainEqual({ ok: false, code: "stale_assertion_counter" });
    for (const nextSignCount of [0, 16, 17, 0x1_0000_0000]) {
      expect(await second.advanceAssertionCounter({ ...counter, nextSignCount })).toMatchObject({ ok: false });
    }
    expect(await second.advanceAssertionCounter({ ...counter, nextSignCount: 18 })).toEqual({ ok: true, grantGeneration: 3 });
    expect(await first.getAttestRecord(record.keyId)).toEqual({ ...record, lastSignCount: 18, grantGeneration: 3 });
  });

  it("shares a fixed rate window across clients and preserves the longest revocation", async () => {
    const [first, second] = clients(adapter);
    const results = await Promise.all([first, second, first].map(store => store.checkRateLimit("a", 2, 50, now)));
    expect(results.filter(r => r.allowed).map(r => r.remaining).sort()).toEqual([0, 1]);
    expect(results.find(r => !r.allowed)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 50 });
    expect(await first.checkRateLimit("b", 2, 50, now)).toEqual({ allowed: true, remaining: 1 });
    expect(await first.checkRateLimit("a", 2, 50, now + 49)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 1 });
    expect(await second.checkRateLimit("a", 2, 50, now + 50)).toEqual({ allowed: true, remaining: 1 });
    const grant = "device.7";
    await first.revokeGrant(grant, now + 250, now);
    await second.revokeGrant(grant, now + 1, now);
    expect(await first.isGrantRevoked(grant, now + 249)).toBe(true);
    expect(await first.isGrantRevoked("device.8", now + 249)).toBe(false);
    expect(await second.isGrantRevoked(grant, now + 250)).toBe(false);
  });
});

describe("SQLite deployment", () => {
  it("rolls back a failed counter update and accepts a later retry on the same connection", async () => {
    const { connect, path } = databaseFixture();
    const store = connect();
    await store.saveAttestRecord(record);
    const admin = new DatabaseSync(path);
    try {
      admin.exec("CREATE TRIGGER test_counter_abort BEFORE UPDATE ON attest_keys BEGIN SELECT RAISE(ABORT,'injected failure'); END");
      await expect(store.advanceAssertionCounter(counter)).rejects.toThrow("injected failure");
      expect(await store.getAttestRecord(record.keyId)).toEqual(record);
      admin.exec("DROP TRIGGER test_counter_abort");
      expect(await store.advanceAssertionCounter(counter)).toEqual({ ok: true, grantGeneration: 2 });
    } finally { admin.close(); }
  });

  it("opens WAL with NORMAL synchronization and a five second busy timeout, then recovers state after close", async () => {
    const fixture = databaseFixture();
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    let store: NodeSqliteRelayStateStore;
    try {
      store = fixture.connect();
      const db = exec.mock.contexts[0] as DatabaseSync;
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      expect(db.prepare("PRAGMA synchronous").get()).toMatchObject({ synchronous: 1 });
      expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 });
    } finally { exec.mockRestore(); }
    await store.saveAttestRecord(record);
    await store.advanceAssertionCounter(counter);
    await store.issueChallenge({ challenge: "single-use", expiresAt: now + 100, now });
    await store.issueChallenge({ challenge: "unclaimed", expiresAt: now + 100, now });
    await store.consumeChallenge("single-use", now);
    await store.checkRateLimit("per-client", 1, 100, now);
    await store.revokeGrant("device.1", now + 100, now);
    fixture.disconnect(store);
    const reopened = fixture.connect();
    expect(await reopened.consumeChallenge("single-use", now + 1)).toBe(false);
    expect(await reopened.consumeChallenge("unclaimed", now + 1)).toBe(true);
    expect(await reopened.getAttestRecord(record.keyId)).toEqual({ ...record, lastSignCount: 17, grantGeneration: 2 });
    expect(await reopened.checkRateLimit("per-client", 1, 100, now + 1)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 99 });
    expect(await reopened.isGrantRevoked("device.1", now + 1)).toBe(true);
  });

  it("admits a single winning SQLite writer on competing native threads", async () => {
    const { connect, path } = databaseFixture();
    const store = connect();
    await store.issueChallenge({ challenge: "concurrent", expiresAt: now + 100, now });
    await store.saveAttestRecord(record);
    const newKey = { ...record, keyId: Buffer.alloc(32, 77).toString("base64") };
    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const source = `
      const { parentPort, workerData: d } = require("node:worker_threads");
      const { tsImport } = require("tsx/esm/api");
      async function compete() {
        const { NodeSqliteRelayStateStore } = await tsImport(d.entry, d.base);
        const store = new NodeSqliteRelayStateStore(d.path);
        try {
          parentPort.postMessage("ready");
          if (Atomics.wait(d.gate, 0, 0, 10_000) === "timed-out") throw new Error("Workers did not reach SQLite barrier");
          const consumed = await store.consumeChallenge("concurrent", d.now);
          const saved = await store.saveAttestRecord(d.newKey);
          const advanced = await store.advanceAssertionCounter(d.counter);
          parentPort.postMessage({ consumed, saved, advanced });
        } finally { store.close(); }
      }
      compete().catch(error => { throw error; });
    `;
    const workerData = { entry: new URL("../src/adapters/node-sqlite-store.ts", import.meta.url).href,
      base: import.meta.url, gate, path, newKey, counter, now };
    const workers: Worker[] = [];
    try {
      const ready = [0, 1].map(() => {
        const worker = new Worker(source, { eval: true, workerData });
        workers.push(worker);
        return once(worker, "message");
      });
      expect(await Promise.all(ready)).toEqual([["ready"], ["ready"]]);
      const results = workers.map(worker => once(worker, "message").then(([result]) => result));
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      const rows = await Promise.all(results);
      expect(rows.filter(r => r.consumed)).toHaveLength(1);
      expect(rows.filter(r => r.saved.ok)).toHaveLength(1);
      expect(rows.filter(r => r.advanced.ok)).toHaveLength(1);
      expect(await store.getAttestRecord(record.keyId)).toMatchObject({ lastSignCount: 17, grantGeneration: 2 });
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  });
});

describe("bounded and expiring state", () => {
  it("retains live replay and quota records under capacity pressure and reclaims only expired entries", async () => {
    const store = new InMemoryRelayStateStore(1);
    const first = { challenge: "A", now, expiresAt: now + 20 };
    await store.issueChallenge(first);
    await expect(store.issueChallenge({ ...first, challenge: "B" })).rejects.toThrow();
    expect(await store.consumeChallenge("A", now + 1)).toBe(true);
    expect(await store.consumeChallenge("B", now + 1)).toBe(false);
    await store.issueChallenge({ challenge: "B", now: now + 20, expiresAt: now + 40 });
    expect(await store.consumeChallenge("B", now + 20)).toBe(true);
    await store.saveAttestRecord(record);
    await expect(store.saveAttestRecord({ ...record, keyId: "other-key" })).rejects.toThrow();
    expect(await store.getAttestRecord(record.keyId)).toEqual(record);
    await store.revokeGrant("a.1", now + 20, now);
    await expect(store.revokeGrant("b.1", now + 10, now)).rejects.toThrow();
    expect(await store.isGrantRevoked("a.1", now + 1)).toBe(true);
    await store.revokeGrant("b.1", now + 40, now + 20);
    expect(await store.isGrantRevoked("b.1", now + 20)).toBe(true);
    expect((await store.checkRateLimit("A", 1, 20, now)).allowed).toBe(true);
    expect((await store.checkRateLimit("B", 1, 20, now + 1)).allowed).toBe(false);
    expect((await store.checkRateLimit("A", 1, 20, now + 1)).allowed).toBe(false);
    expect((await store.checkRateLimit("B", 1, 20, now + 20)).allowed).toBe(true);
  });

  it("reschedules an older Durable Object alarm after a revocation extension, then releases expired storage", async () => {
    const namespace = new TestDurableNamespace();
    const store = new CloudflareRelayStateStore(namespace);
    await store.revokeGrant("device.1", now + 20, now);
    await store.revokeGrant("device.1", now + 50, now + 5);
    const storage = namespace.shards.get("grant:device.1")!;
    const actor = new AttestKeyDurableObject({ storage, blockConcurrencyWhile: op => op() });
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 20);
    try {
      await actor.alarm();
      expect(storage.alarmAt).toBe(now + 50);
      expect(await store.isGrantRevoked("device.1", now + 49)).toBe(true);
      clock.mockReturnValue(now + 50);
      await actor.alarm();
      expect(storage.alarmAt).toBeNull();
      expect(storage.entries.size).toBe(0);
    } finally { clock.mockRestore(); }
  });
});
