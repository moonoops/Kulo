// SPDX-License-Identifier: Apache-2.0
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { SignalBundleId, SignalEnv, SignalPlatform } from "../core/schema.js";
import type { SignalRoomStorage, SignalRoomStorageTx } from "../core/room-engine.js";
import {
  checkStateTime, evaluateAssertionCounter, evaluatePairingSlots, evaluateRateWindow, projectAttestRecord,
  type AdvanceAssertionResult, type AssertionCounterUpdate, type IssuedChallenge, type PairingSlotEntry,
  type RateLimitResult, type SaveAttestResult, type SignalAttestKeyRecord, type SignalAuthStateStore,
} from "../core/state-store.js";

const schema = `
  CREATE TABLE IF NOT EXISTS challenges (
    challenge TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS challenge_expiry ON challenges(expires_at);

  CREATE TABLE IF NOT EXISTS nonces (
    nonce_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS nonce_expiry ON nonces(expires_at);

  CREATE TABLE IF NOT EXISTS attest_keys (
    key_id TEXT PRIMARY KEY, spki_b64url TEXT NOT NULL, rp_id_hash_hex TEXT NOT NULL,
    env TEXT NOT NULL, platform TEXT NOT NULL, bundle_id TEXT NOT NULL, aaguid TEXT,
    last_sign_count INTEGER NOT NULL, grant_generation INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS rate_limits (
    bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS rate_limit_expiry ON rate_limits(expires_at);

  CREATE TABLE IF NOT EXISTS pairing_slots (
    ip_hash TEXT PRIMARY KEY, entries_json TEXT NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pairing_slot_expiry ON pairing_slots(expires_at);

  CREATE TABLE IF NOT EXISTS room_kv (
    shard TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
    PRIMARY KEY (shard, key)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS room_alarms (
    shard TEXT PRIMARY KEY, alarm_at INTEGER NOT NULL
  ) STRICT;
`;

function buildStatements(db: DatabaseSync) {
  return {
    issueChallenge: db.prepare(`INSERT INTO challenges(challenge, expires_at) VALUES (?, ?)
      ON CONFLICT(challenge) DO UPDATE SET expires_at = excluded.expires_at, consumed = 0
      WHERE challenges.expires_at <= ?`),
    consumeChallenge: db.prepare("UPDATE challenges SET consumed = 1 WHERE challenge = ? AND expires_at > ? AND consumed = 0"),
    insertNonce: db.prepare(`INSERT INTO nonces(nonce_key, expires_at) VALUES (?, ?)
      ON CONFLICT(nonce_key) DO UPDATE SET expires_at = excluded.expires_at
      WHERE nonces.expires_at <= ?`),
    saveAttest: db.prepare(`INSERT INTO attest_keys(key_id, spki_b64url, rp_id_hash_hex, env, platform, bundle_id,
      aaguid, last_sign_count, grant_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key_id) DO NOTHING`),
    readAttest: db.prepare("SELECT * FROM attest_keys WHERE key_id = ?"),
    advanceAttest: db.prepare("UPDATE attest_keys SET last_sign_count = ?, grant_generation = ? WHERE key_id = ?"),
    readRate: db.prepare("SELECT hits, expires_at FROM rate_limits WHERE bucket = ?"),
    writeRate: db.prepare(`INSERT INTO rate_limits(bucket, hits, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(bucket) DO UPDATE SET hits = excluded.hits, expires_at = excluded.expires_at`),
    readSlots: db.prepare("SELECT entries_json, expires_at FROM pairing_slots WHERE ip_hash = ?"),
    writeSlots: db.prepare(`INSERT INTO pairing_slots(ip_hash, entries_json, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(ip_hash) DO UPDATE SET entries_json = excluded.entries_json, expires_at = excluded.expires_at`),
    deleteSlots: db.prepare("DELETE FROM pairing_slots WHERE ip_hash = ?"),
    readRoomKv: db.prepare("SELECT value_json FROM room_kv WHERE shard = ? AND key = ?"),
    writeRoomKv: db.prepare(`INSERT INTO room_kv(shard, key, value_json) VALUES (?, ?, ?)
      ON CONFLICT(shard, key) DO UPDATE SET value_json = excluded.value_json`),
    deleteRoomKvKey: db.prepare("DELETE FROM room_kv WHERE shard = ? AND key = ?"),
    deleteRoomKvAll: db.prepare("DELETE FROM room_kv WHERE shard = ?"),
    setRoomAlarm: db.prepare(`INSERT INTO room_alarms(shard, alarm_at) VALUES (?, ?)
      ON CONFLICT(shard) DO UPDATE SET alarm_at = excluded.alarm_at`),
    deleteRoomAlarm: db.prepare("DELETE FROM room_alarms WHERE shard = ?"),
    readDueAlarms: db.prepare("SELECT shard FROM room_alarms WHERE alarm_at <= ?"),
    purge: ["challenges", "nonces", "rate_limits", "pairing_slots"].map(table => db.prepare(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE expires_at <= ? ORDER BY expires_at LIMIT 64)`,
    )),
  };
}

function decodeAttestRow(row: Record<string, SQLOutputValue> | undefined): SignalAttestKeyRecord | undefined {
  if (!row) return undefined;
  return {
    keyId: row.key_id as string,
    spkiB64Url: row.spki_b64url as string,
    rpIdHashHex: row.rp_id_hash_hex as string,
    env: row.env as SignalEnv,
    platform: row.platform as SignalPlatform,
    bundleId: row.bundle_id as SignalBundleId,
    lastSignCount: row.last_sign_count as number,
    grantGeneration: row.grant_generation as number,
    ...(row.aaguid === null ? {} : { aaguid: row.aaguid as string }),
  };
}

export class NodeSqliteSignalStore implements SignalAuthStateStore {
  readonly #db: DatabaseSync;
  readonly #sql: ReturnType<typeof buildStatements>;
  #closed = false;

  constructor(path: string) {
    const db = new DatabaseSync(path);
    this.#db = db;
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      this.#transaction(() => db.exec(schema));
      this.#sql = buildStatements(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    if (!this.#closed) this.#db.close();
    this.#closed = true;
  }

  #transaction<T>(operation: () => T, now?: number): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (now !== undefined) {
        checkStateTime(now);
        for (const stmt of this.#sql.purge) stmt.run(now);
      }
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction !== false) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  async issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    this.#transaction(() => {
      checkStateTime(expiresAt);
      if (expiresAt <= now) return;
      if (!this.#sql.issueChallenge.run(challenge, expiresAt, now).changes) throw new Error("challenge_already_issued");
    }, now);
  }

  async consumeChallenge(challenge: string, now: number): Promise<boolean> {
    return this.#transaction(() => this.#sql.consumeChallenge.run(challenge, now).changes === 1, now);
  }

  async consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean> {
    return this.#transaction(() => {
      checkStateTime(expiresAt);
      if (expiresAt <= now) return false;
      return this.#sql.insertNonce.run(`${namespace}:${nonce}`, expiresAt, now).changes === 1;
    }, now);
  }

  async getAttestRecord(keyId: string): Promise<SignalAttestKeyRecord | undefined> {
    return decodeAttestRow(this.#sql.readAttest.get(keyId));
  }

  async saveAttestRecord(input: SignalAttestKeyRecord): Promise<SaveAttestResult> {
    const record = projectAttestRecord(input);
    return this.#transaction(() => {
      const { changes } = this.#sql.saveAttest.run(
        record.keyId, record.spkiB64Url, record.rpIdHashHex, record.env,
        record.platform, record.bundleId, record.aaguid ?? null, record.lastSignCount, record.grantGeneration,
      );
      return changes === 1 ? { ok: true } : { ok: false, code: "key_already_attested" };
    });
  }

  async advanceAssertionCounter(input: AssertionCounterUpdate): Promise<AdvanceAssertionResult> {
    return this.#transaction(() => {
      const record = decodeAttestRow(this.#sql.readAttest.get(input.keyId));
      const result = evaluateAssertionCounter(record, input);
      if (result.ok) this.#sql.advanceAttest.run(input.nextSignCount, result.grantGeneration, input.keyId);
      return result;
    }, input.now);
  }

  async nextDeviceGrantGeneration(
    keyId: string,
    env: SignalEnv,
    platform: SignalPlatform,
    bundleId: SignalBundleId,
    now: number,
  ): Promise<number> {
    return this.#transaction(() => {
      const existing = decodeAttestRow(this.#sql.readAttest.get(keyId));
      if (!existing) {
        this.#sql.saveAttest.run(keyId, "", "", env, platform, bundleId, null, 0, 1);
        return 1;
      }
      const nextGen = existing.grantGeneration + 1;
      this.#sql.advanceAttest.run(existing.lastSignCount, nextGen, keyId);
      return nextGen;
    }, now);
  }

  async checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    return this.#transaction(() => {
      const row = this.#sql.readRate.get(bucket);
      const previous = row && { count: row.hits as number, expiresAt: row.expires_at as number };
      const { result, next } = evaluateRateWindow(previous, limit, windowMs, now);
      if (next) this.#sql.writeRate.run(bucket, next.count, next.expiresAt);
      return result;
    }, now);
  }

  async acquirePairingSlot(
    ipHash: string,
    sessionId: string,
    maxConcurrent: number,
    expiresAt: number,
    now: number,
  ): Promise<RateLimitResult> {
    return this.#transaction(() => {
      const row = this.#sql.readSlots.get(ipHash);
      const prevEntries = row ? JSON.parse(row.entries_json as string) as PairingSlotEntry[] : undefined;
      const { result, next } = evaluatePairingSlots(prevEntries, sessionId, maxConcurrent, expiresAt, now);
      if (next) {
        const maxExp = next.reduce((max, item) => Math.max(max, item.expiresAt), expiresAt);
        this.#sql.writeSlots.run(ipHash, JSON.stringify(next), maxExp);
      }
      return result;
    }, now);
  }

  async releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void> {
    this.#transaction(() => {
      const row = this.#sql.readSlots.get(ipHash);
      if (!row) return;
      const entries = JSON.parse(row.entries_json as string) as PairingSlotEntry[];
      const remaining = entries.filter(item => item.expiresAt > now && item.sessionId !== sessionId);
      if (remaining.length === 0) {
        this.#sql.deleteSlots.run(ipHash);
        return;
      }
      const maxExp = remaining.reduce((max, item) => Math.max(max, item.expiresAt), now + 1);
      this.#sql.writeSlots.run(ipHash, JSON.stringify(remaining), maxExp);
    }, now);
  }

  /** Create a shard-scoped SignalRoomStorage backed by this SQLite database. */
  createRoomStorage(shard: string, onAlarmChanged?: (shard: string, alarmAt: number | null) => void): SignalRoomStorage {
    const read = <T>(key: string): T | undefined => {
      const row = this.#sql.readRoomKv.get(shard, key);
      return row ? JSON.parse(row.value_json as string) as T : undefined;
    };
    const write = (key: string, value: unknown): void => {
      this.#sql.writeRoomKv.run(shard, key, JSON.stringify(value));
    };
    const setAlarmSync = (time: number): void => {
      this.#sql.setRoomAlarm.run(shard, time);
      onAlarmChanged?.(shard, time);
    };
    let queue = Promise.resolve();
    const txObj: SignalRoomStorageTx = {
      get: async <T>(key: string) => read<T>(key),
      put: async <T>(key: string, value: T) => { write(key, value); },
      setAlarm: async (time: number) => { setAlarmSync(time); },
    };
    return {
      get: async <T>(key: string) => read<T>(key),
      put: async <T>(key: string, value: T) => { this.#transaction(() => write(key, value)); },
      delete: async (key: string) => this.#transaction(() => this.#sql.deleteRoomKvKey.run(shard, key).changes > 0),
      deleteAll: async () => {
        this.#transaction(() => {
          this.#sql.deleteRoomKvAll.run(shard);
          this.#sql.deleteRoomAlarm.run(shard);
        });
        onAlarmChanged?.(shard, null);
      },
      setAlarm: async (time: number) => { this.#transaction(() => setAlarmSync(time)); },
      deleteAlarm: async () => {
        this.#transaction(() => { this.#sql.deleteRoomAlarm.run(shard); });
        onAlarmChanged?.(shard, null);
      },
      transaction: <T>(operation: (tx: SignalRoomStorageTx) => Promise<T>): Promise<T> => {
        const work = queue.then(() => operation(txObj));
        queue = work.then(() => {}, () => {});
        return work;
      },
    };
  }

  getDueAlarmShards(now: number): string[] {
    const rows = this.#sql.readDueAlarms.all(now);
    return rows.map(row => row.shard as string);
  }
}
