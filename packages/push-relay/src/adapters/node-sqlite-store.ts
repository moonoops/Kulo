import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  checkStateTime, evaluateAssertionCounter, evaluateRateWindow, projectAttestRecord,
  type AdvanceAssertionResult, type AssertionCounterUpdate, type AttestKeyRecord, type IssuedChallenge,
  type RateLimitResult, type RelayAttestStateStore, type SaveAttestResult,
} from "../core/state-store.js";

const schema = `
  CREATE TABLE IF NOT EXISTS challenges (
    challenge TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS challenge_expiry ON challenges(expires_at);
  CREATE TABLE IF NOT EXISTS attest_keys (
    key_id TEXT PRIMARY KEY, spki_b64url TEXT NOT NULL, rp_id_hash_hex TEXT NOT NULL,
    env TEXT NOT NULL, platform TEXT NOT NULL, bundle_id TEXT NOT NULL, aaguid TEXT,
    last_sign_count INTEGER NOT NULL, grant_generation INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS revoked_grants (
    grant_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS revoked_grant_expiry ON revoked_grants(expires_at);
  CREATE TABLE IF NOT EXISTS rate_limits (
    bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS rate_limit_expiry ON rate_limits(expires_at);
`;

function statements(db: DatabaseSync) {
  return {
    issue: db.prepare(`INSERT INTO challenges(challenge, expires_at) VALUES (?, ?)
      ON CONFLICT(challenge) DO UPDATE SET expires_at = excluded.expires_at, consumed = 0
      WHERE challenges.expires_at <= ?`),
    consume: db.prepare("UPDATE challenges SET consumed = 1 WHERE challenge = ? AND expires_at > ? AND consumed = 0"),
    save: db.prepare(`INSERT INTO attest_keys(key_id, spki_b64url, rp_id_hash_hex, env, platform, bundle_id,
      aaguid, last_sign_count, grant_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key_id) DO NOTHING`),
    read: db.prepare("SELECT * FROM attest_keys WHERE key_id = ?"),
    advance: db.prepare("UPDATE attest_keys SET last_sign_count = ?, grant_generation = ? WHERE key_id = ?"),
    revoked: db.prepare("SELECT expires_at FROM revoked_grants WHERE grant_key = ?"),
    removeExpiredGrant: db.prepare("DELETE FROM revoked_grants WHERE grant_key = ? AND expires_at <= ?"),
    revoke: db.prepare(`INSERT INTO revoked_grants(grant_key, expires_at) VALUES (?, ?)
      ON CONFLICT(grant_key) DO UPDATE SET expires_at = excluded.expires_at
      WHERE revoked_grants.expires_at < excluded.expires_at`),
    readRate: db.prepare("SELECT hits, expires_at FROM rate_limits WHERE bucket = ?"),
    writeRate: db.prepare(`INSERT INTO rate_limits(bucket, hits, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(bucket) DO UPDATE SET hits = excluded.hits, expires_at = excluded.expires_at`),
    // Indexed, bounded batches keep a long-idle database from monopolizing the writer lock.
    purge: ["challenges", "revoked_grants", "rate_limits"].map(table => db.prepare(
      `DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE expires_at <= ? ORDER BY expires_at LIMIT 64
      )`,
    )),
  };
}

function decodeRecord(row: Record<string, SQLOutputValue> | undefined): AttestKeyRecord | undefined {
  if (!row) return undefined;
  return {
    keyId: row.key_id as string, spkiB64Url: row.spki_b64url as string, rpIdHashHex: row.rp_id_hash_hex as string,
    env: row.env as AttestKeyRecord["env"], platform: row.platform as AttestKeyRecord["platform"],
    bundleId: row.bundle_id as AttestKeyRecord["bundleId"],
    lastSignCount: row.last_sign_count as number, grantGeneration: row.grant_generation as number,
    ...(row.aaguid === null ? {} : { aaguid: row.aaguid as string }),
  };
}

export class NodeSqliteRelayStateStore implements RelayAttestStateStore {
  readonly #db: DatabaseSync;
  readonly #sql: ReturnType<typeof statements>;
  #closed = false;

  constructor(path: string) {
    const db = new DatabaseSync(path);
    this.#db = db;
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      this.#transaction(() => db.exec(schema));
      this.#sql = statements(db);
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
        for (const statement of this.#sql.purge) statement.run(now);
      }
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      // Releases before 22.16 do not expose the transaction state.
      if (this.#db.isTransaction !== false) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  async issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    this.#transaction(() => {
      checkStateTime(expiresAt);
      if (expiresAt <= now) return;
      if (!this.#sql.issue.run(challenge, expiresAt, now).changes) throw new Error("challenge_already_issued");
    }, now);
  }

  async consumeChallenge(challenge: string, now: number): Promise<boolean> {
    return this.#transaction(() => this.#sql.consume.run(challenge, now).changes === 1, now);
  }

  async getAttestRecord(keyId: string): Promise<AttestKeyRecord | undefined> {
    return decodeRecord(this.#sql.read.get(keyId));
  }

  async saveAttestRecord(input: AttestKeyRecord): Promise<SaveAttestResult> {
    const record = projectAttestRecord(input);
    return this.#transaction(() => {
      const { changes } = this.#sql.save.run(record.keyId, record.spkiB64Url, record.rpIdHashHex, record.env,
        record.platform, record.bundleId, record.aaguid ?? null, record.lastSignCount, record.grantGeneration);
      return changes === 1 ? { ok: true } : { ok: false, code: "key_already_attested" };
    });
  }

  async advanceAssertionCounter(input: AssertionCounterUpdate): Promise<AdvanceAssertionResult> {
    return this.#transaction(() => {
      const record = decodeRecord(this.#sql.read.get(input.keyId));
      const result = evaluateAssertionCounter(record, input);
      if (result.ok) this.#sql.advance.run(input.nextSignCount, result.grantGeneration, input.keyId);
      return result;
    }, input.now);
  }

  async isGrantRevoked(grantKey: string, now: number): Promise<boolean> {
    checkStateTime(now);
    const row = this.#sql.revoked.get(grantKey);
    if (!row) return false;
    if ((row.expires_at as number) > now) return true;
    // Another writer may have extended this denial since the read. Recheck under the lock.
    return this.#transaction(() => {
      this.#sql.removeExpiredGrant.run(grantKey, now);
      return this.#sql.revoked.get(grantKey) !== undefined;
    }, now);
  }

  async revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void> {
    this.#transaction(() => {
      checkStateTime(expiresAt);
      if (expiresAt > now) this.#sql.revoke.run(grantKey, expiresAt);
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
}
