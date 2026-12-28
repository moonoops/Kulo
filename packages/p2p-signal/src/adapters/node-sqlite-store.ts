// SPDX-License-Identifier: Apache-2.0
import { checkStateTime, createSerialQueue, type RateLimitResult } from "@kulo/edge-core";
import { BaseSqliteAttestStore, decodeAttestRow } from "@kulo/edge-core/node";
import { evaluatePairingSlots, prunePairingSlots, type PairingSlotEntry, type SignalAuthStateStore } from "../core/handler.js";
import type { SignalRoomStorage, SignalRoomStorageTx } from "../core/room-engine.js";
import type { SignalBundleId, SignalEnv, SignalPlatform, TurnGuardState } from "../core/schema.js";
import { isValidTurnGuardState } from "../core/turn.js";

const EXTRA_SCHEMA = `
  CREATE TABLE IF NOT EXISTS nonces (nonce_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS nonce_expiry ON nonces(expires_at);
  CREATE TABLE IF NOT EXISTS pairing_slots (ip_hash TEXT PRIMARY KEY, entries_json TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS pairing_slot_expiry ON pairing_slots(expires_at);
  CREATE TABLE IF NOT EXISTS room_kv (shard TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY (shard, key)) STRICT;
  CREATE TABLE IF NOT EXISTS room_alarms (shard TEXT PRIMARY KEY, alarm_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS turn_guard (id INTEGER PRIMARY KEY CHECK (id = 1), state_json TEXT NOT NULL) STRICT;
`;
export class NodeSqliteSignalStore
  extends BaseSqliteAttestStore<SignalEnv, SignalPlatform, SignalBundleId>
  implements SignalAuthStateStore {
  readonly #ext;
  constructor(path: string) {
    super(path, EXTRA_SCHEMA, ["challenges", "nonces", "rate_limits", "pairing_slots"]);
    const p = (sql: string) => this.db.prepare(sql);
    this.#ext = {
      insertNonce: p("INSERT INTO nonces(nonce_key,expires_at) VALUES (?,?) ON CONFLICT(nonce_key) DO UPDATE SET expires_at=excluded.expires_at WHERE nonces.expires_at<=?"),
      readSlots: p("SELECT entries_json,expires_at FROM pairing_slots WHERE ip_hash=?"),
      writeSlots: p("INSERT INTO pairing_slots(ip_hash,entries_json,expires_at) VALUES (?,?,?) ON CONFLICT(ip_hash) DO UPDATE SET entries_json=excluded.entries_json,expires_at=excluded.expires_at"),
      deleteSlots: p("DELETE FROM pairing_slots WHERE ip_hash=?"),
      readKv: p("SELECT value_json FROM room_kv WHERE shard=? AND key=?"),
      writeKv: p("INSERT INTO room_kv(shard,key,value_json) VALUES (?,?,?) ON CONFLICT(shard,key) DO UPDATE SET value_json=excluded.value_json"),
      delKvKey: p("DELETE FROM room_kv WHERE shard=? AND key=?"),
      delKvAll: p("DELETE FROM room_kv WHERE shard=?"),
      setAlarm: p("INSERT INTO room_alarms(shard,alarm_at) VALUES (?,?) ON CONFLICT(shard) DO UPDATE SET alarm_at=excluded.alarm_at"),
      delAlarm: p("DELETE FROM room_alarms WHERE shard=?"),
      dueAlarms: p("SELECT shard FROM room_alarms WHERE alarm_at<=?"),
      readTurnGuard: p("SELECT state_json FROM turn_guard WHERE id=1"),
      writeTurnGuard: p("INSERT INTO turn_guard(id,state_json) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json"),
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
      const storeKey = platform === "android" ? `play-key:${keyId}` : keyId;
      const existing = decodeAttestRow<SignalEnv, SignalPlatform, SignalBundleId>(this.baseSql.readAttest.get(storeKey));
      if (!existing) {
        this.baseSql.saveAttest.run(storeKey, "", "", env, platform, bundleId, null, 0, 1);
        return 1;
      }
      if (existing.platform !== platform) throw new Error("key_platform_mismatch");
      const nextGen = existing.grantGeneration + 1;
      this.baseSql.advanceAttest.run(existing.lastSignCount, nextGen, storeKey);
      return nextGen;
    }, now);
  }
  async acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number): Promise<RateLimitResult> {
    return this.transaction(() => {
      const row = this.#ext.readSlots.get(ipHash);
      const prev = row ? JSON.parse(row.entries_json as string) as PairingSlotEntry[] : undefined;
      const { result, next, maxExp } = evaluatePairingSlots(prev, sessionId, maxConcurrent, expiresAt, now);
      if (next) this.#ext.writeSlots.run(ipHash, JSON.stringify(next), maxExp!);
      return result;
    }, now);
  }
  async releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void> {
    this.transaction(() => {
      const row = this.#ext.readSlots.get(ipHash);
      if (!row) return;
      const { rem, maxExp } = prunePairingSlots(JSON.parse(row.entries_json as string) as PairingSlotEntry[], sessionId, now);
      if (!rem.length) this.#ext.deleteSlots.run(ipHash);
      else this.#ext.writeSlots.run(ipHash, JSON.stringify(rem), maxExp);
    }, now);
  }
  createRoomStorage(shard: string, onAlarm?: (shard: string, alarmAt: number | null) => void): SignalRoomStorage {
    const read = <T>(k: string): T | undefined => {
      const row = this.#ext.readKv.get(shard, k);
      return row ? JSON.parse(row.value_json as string) as T : undefined;
    };
    const write = (k: string, v: unknown) => void this.#ext.writeKv.run(shard, k, JSON.stringify(v));
    const setAlarm = (t: number) => {
      this.#ext.setAlarm.run(shard, t);
      onAlarm?.(shard, t);
    };
    const clear = (all: boolean) => {
      this.transaction(() => {
        if (all) this.#ext.delKvAll.run(shard);
        this.#ext.delAlarm.run(shard);
      });
      onAlarm?.(shard, null);
    };
    const enqueue = createSerialQueue();
    const txObj: SignalRoomStorageTx = { get: async k => read(k), put: async (k, v) => write(k, v), setAlarm: async t => setAlarm(t) };
    return {
      get: txObj.get, put: async (k, v) => this.transaction(() => write(k, v)),
      delete: async k => this.transaction(() => this.#ext.delKvKey.run(shard, k).changes > 0),
      deleteAll: async () => clear(true), setAlarm: async t => this.transaction(() => setAlarm(t)),
      deleteAlarm: async () => clear(false), transaction: op => enqueue(() => op(txObj)),
    };
  }
  async getTurnGuardState(): Promise<TurnGuardState | undefined> {
    const row = this.#ext.readTurnGuard.get();
    if (!row) return undefined;
    const parsed: unknown = JSON.parse(row.state_json as string);
    return isValidTurnGuardState(parsed) ? parsed : undefined;
  }
  async setTurnGuardState(state: TurnGuardState): Promise<void> {
    if (!isValidTurnGuardState(state)) throw new Error("invalid_turn_guard_state");
    this.#ext.writeTurnGuard.run(JSON.stringify(state));
  }
  getDueAlarmShards(now: number): string[] { return this.#ext.dueAlarms.all(now).map(r => r.shard as string); }
}
