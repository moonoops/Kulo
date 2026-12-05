// SPDX-License-Identifier: Apache-2.0
import { checkStateTime, type RateLimitResult } from "@kulo/edge-core";
import { BaseSqliteAttestStore, decodeAttestRow } from "@kulo/edge-core/node";
import { evaluatePairingSlots, type PairingSlotEntry, type SignalAuthStateStore } from "../core/handler.js";
import type { SignalRoomStorage, SignalRoomStorageTx } from "../core/room-engine.js";
import type { SignalBundleId, SignalEnv, SignalPlatform } from "../core/schema.js";

const EXTRA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS nonces (nonce_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS nonce_expiry ON nonces(expires_at);
  CREATE TABLE IF NOT EXISTS pairing_slots (ip_hash TEXT PRIMARY KEY, entries_json TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS pairing_slot_expiry ON pairing_slots(expires_at);
  CREATE TABLE IF NOT EXISTS room_kv (shard TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY (shard, key)) STRICT;
  CREATE TABLE IF NOT EXISTS room_alarms (shard TEXT PRIMARY KEY, alarm_at INTEGER NOT NULL) STRICT;
`;

export class NodeSqliteSignalStore
  extends BaseSqliteAttestStore<SignalEnv, SignalPlatform, SignalBundleId>
  implements SignalAuthStateStore {
  readonly #ext;

  constructor(path: string) {
    super(path, EXTRA_SCHEMA, ["challenges", "nonces", "rate_limits", "pairing_slots"]);
    const db = this.db;
    this.#ext = {
      insertNonce: db.prepare("INSERT INTO nonces(nonce_key, expires_at) VALUES (?, ?) ON CONFLICT(nonce_key) DO UPDATE SET expires_at = excluded.expires_at WHERE nonces.expires_at <= ?"),
      readSlots: db.prepare("SELECT entries_json, expires_at FROM pairing_slots WHERE ip_hash = ?"),
      writeSlots: db.prepare("INSERT INTO pairing_slots(ip_hash, entries_json, expires_at) VALUES (?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET entries_json = excluded.entries_json, expires_at = excluded.expires_at"),
      deleteSlots: db.prepare("DELETE FROM pairing_slots WHERE ip_hash = ?"),
      readRoomKv: db.prepare("SELECT value_json FROM room_kv WHERE shard = ? AND key = ?"),
      writeRoomKv: db.prepare("INSERT INTO room_kv(shard, key, value_json) VALUES (?, ?, ?) ON CONFLICT(shard, key) DO UPDATE SET value_json = excluded.value_json"),
      deleteRoomKvKey: db.prepare("DELETE FROM room_kv WHERE shard = ? AND key = ?"),
      deleteRoomKvAll: db.prepare("DELETE FROM room_kv WHERE shard = ?"),
      setRoomAlarm: db.prepare("INSERT INTO room_alarms(shard, alarm_at) VALUES (?, ?) ON CONFLICT(shard) DO UPDATE SET alarm_at = excluded.alarm_at"),
      deleteRoomAlarm: db.prepare("DELETE FROM room_alarms WHERE shard = ?"),
      readDueAlarms: db.prepare("SELECT shard FROM room_alarms WHERE alarm_at <= ?"),
    };
  }

  async consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean> {
    return this.transaction(() => {
      checkStateTime(expiresAt);
      return expiresAt > now && this.#ext.insertNonce.run(`${namespace}:${nonce}`, expiresAt, now).changes === 1;
    }, now);
  }

  async nextDeviceGrantGeneration(keyId: string, env: SignalEnv, platform: SignalPlatform, bundleId: SignalBundleId, now: number): Promise<number> {
    return this.transaction(() => {
      const existing = decodeAttestRow<SignalEnv, SignalPlatform, SignalBundleId>(this.baseSql.readAttest.get(keyId));
      if (!existing) { this.baseSql.saveAttest.run(keyId, "", "", env, platform, bundleId, null, 0, 1); return 1; }
      const nextGen = existing.grantGeneration + 1;
      this.baseSql.advanceAttest.run(existing.lastSignCount, nextGen, keyId);
      return nextGen;
    }, now);
  }

  async acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number): Promise<RateLimitResult> {
    return this.transaction(() => {
      const row = this.#ext.readSlots.get(ipHash);
      const prev = row ? JSON.parse(row.entries_json as string) as PairingSlotEntry[] : undefined;
      const { result, next } = evaluatePairingSlots(prev, sessionId, maxConcurrent, expiresAt, now);
      if (next) this.#ext.writeSlots.run(ipHash, JSON.stringify(next), next.reduce((m, i) => Math.max(m, i.expiresAt), expiresAt));
      return result;
    }, now);
  }

  async releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void> {
    this.transaction(() => {
      const row = this.#ext.readSlots.get(ipHash);
      if (!row) return;
      const rem = (JSON.parse(row.entries_json as string) as PairingSlotEntry[])
        .filter(item => item.expiresAt > now && item.sessionId !== sessionId);
      if (!rem.length) { this.#ext.deleteSlots.run(ipHash); return; }
      this.#ext.writeSlots.run(ipHash, JSON.stringify(rem), rem.reduce((m, i) => Math.max(m, i.expiresAt), now + 1));
    }, now);
  }

  createRoomStorage(shard: string, onAlarmChanged?: (shard: string, alarmAt: number | null) => void): SignalRoomStorage {
    const read = <T>(key: string): T | undefined => {
      const row = this.#ext.readRoomKv.get(shard, key);
      return row ? JSON.parse(row.value_json as string) as T : undefined;
    };
    const write = (key: string, value: unknown) => { this.#ext.writeRoomKv.run(shard, key, JSON.stringify(value)); };
    const setAlarmSync = (time: number) => { this.#ext.setRoomAlarm.run(shard, time); onAlarmChanged?.(shard, time); };
    let queue = Promise.resolve();
    const txObj: SignalRoomStorageTx = {
      get: async <T>(k: string) => read<T>(k),
      put: async <T>(k: string, v: T) => write(k, v),
      setAlarm: async (t: number) => setAlarmSync(t),
    };
    return {
      get: async <T>(k: string) => read<T>(k),
      put: async <T>(k: string, v: T) => { this.transaction(() => write(k, v)); },
      delete: async (k: string) => this.transaction(() => this.#ext.deleteRoomKvKey.run(shard, k).changes > 0),
      deleteAll: async () => { this.transaction(() => { this.#ext.deleteRoomKvAll.run(shard); this.#ext.deleteRoomAlarm.run(shard); }); onAlarmChanged?.(shard, null); },
      setAlarm: async (t: number) => { this.transaction(() => setAlarmSync(t)); },
      deleteAlarm: async () => { this.transaction(() => { this.#ext.deleteRoomAlarm.run(shard); }); onAlarmChanged?.(shard, null); },
      transaction: <T>(op: (tx: SignalRoomStorageTx) => Promise<T>): Promise<T> => {
        const work = queue.then(() => op(txObj));
        queue = work.then(() => {}, () => {});
        return work;
      },
    };
  }

  getDueAlarmShards(now: number): string[] { return this.#ext.readDueAlarms.all(now).map(row => row.shard as string); }
}
