import type { PushRelayAttestRequest } from "./schema.js";

export interface AttestKeyRecord {
  keyId: string;
  spkiB64Url: string;
  rpIdHashHex: string;
  env: PushRelayAttestRequest["env"];
  platform: PushRelayAttestRequest["platform"];
  bundleId: PushRelayAttestRequest["bundleId"];
  aaguid?: string;
  lastSignCount: number;
  grantGeneration: number;
}

export interface IssuedChallenge {
  challenge: string;
  expiresAt: number;
  now: number;
}

export interface AssertionCounterUpdate {
  keyId: string;
  nextSignCount: number;
  expectedRpIdHash: string;
  expectedEnv: AttestKeyRecord["env"];
  expectedBundleId: string;
  expectedPlatform: AttestKeyRecord["platform"];
  now: number;
}

export type SaveAttestResult = { ok: true } | { ok: false; code: "key_already_attested" };
export type AdvanceAssertionResult = { ok: true; grantGeneration: number } | {
  ok: false;
  code: "unknown_key" | "key_scope_mismatch" | "stale_assertion_counter";
};

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs?: number;
}

/** Times and expiry bounds are Unix milliseconds. Expiry is exclusive. */
export interface RelayAttestStateStore {
  issueChallenge(input: IssuedChallenge): Promise<void>;
  consumeChallenge(challenge: string, now: number): Promise<boolean>;
  getAttestRecord(keyId: string): Promise<AttestKeyRecord | undefined>;
  saveAttestRecord(record: AttestKeyRecord): Promise<SaveAttestResult>;
  advanceAssertionCounter(input: AssertionCounterUpdate): Promise<AdvanceAssertionResult>;
  isGrantRevoked(grantKey: string, now: number): Promise<boolean>;
  revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void>;
  checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult>;
}

/** Keep persistence projections narrow even if a caller passes a richer object. */
export function projectAttestRecord(record: AttestKeyRecord): AttestKeyRecord {
  const { keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, aaguid, lastSignCount, grantGeneration } = record;
  if (!Number.isInteger(lastSignCount) || lastSignCount < 0 || lastSignCount > 0xffff_ffff
    || !Number.isSafeInteger(grantGeneration) || grantGeneration < 1) {
    throw new RangeError("invalid_attest_record");
  }
  return { keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, lastSignCount, grantGeneration,
    ...(aaguid === undefined ? {} : { aaguid }) };
}

/** The lookup, comparison and write of both counters must share one transaction. */
export function evaluateAssertionCounter(record: AttestKeyRecord | undefined, input: AssertionCounterUpdate): AdvanceAssertionResult {
  checkStateTime(input.now);
  if (!record) return { ok: false, code: "unknown_key" };
  if (record.keyId !== input.keyId || record.rpIdHashHex !== input.expectedRpIdHash || record.env !== input.expectedEnv
    || record.bundleId !== input.expectedBundleId || record.platform !== input.expectedPlatform) {
    return { ok: false, code: "key_scope_mismatch" };
  }
  if (!Number.isInteger(input.nextSignCount) || input.nextSignCount > 0xffff_ffff || input.nextSignCount <= record.lastSignCount) {
    return { ok: false, code: "stale_assertion_counter" };
  }
  if (record.grantGeneration >= Number.MAX_SAFE_INTEGER) throw new RangeError("grant_generation_exhausted");
  return { ok: true, grantGeneration: record.grantGeneration + 1 };
}

export interface RateWindow {
  count: number;
  expiresAt: number;
}

export function checkStateTime(time: number): void {
  if (!Number.isSafeInteger(time) || time < 0) throw new RangeError("invalid_state_time");
}

export function evaluateRateWindow(previous: RateWindow | undefined, limit: number, windowMs: number, now: number):
  { result: RateLimitResult; next?: RateWindow } {
  checkStateTime(now);
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(windowMs) || windowMs <= 0
    || !Number.isSafeInteger(now + windowMs)) throw new RangeError("invalid_rate_limit");
  const current = previous && previous.expiresAt > now ? previous : { expiresAt: now + windowMs, count: 0 };
  if (current.count >= limit) return { result: { allowed: false, remaining: 0, retryAfterMs: current.expiresAt - now } };
  const next = { expiresAt: current.expiresAt, count: current.count + 1 };
  return { result: { allowed: true, remaining: limit - next.count }, next };
}

class ExpiringEntries<T extends { expiresAt: number }> {
  readonly #values = new Map<string, T>();
  #earliestExpiry = Infinity;

  constructor(readonly capacity: number) {}

  get(key: string, now: number): T | undefined {
    const value = this.#values.get(key);
    if (value && value.expiresAt <= now) {
      this.#values.delete(key);
      return undefined;
    }
    return value;
  }

  /** On pressure, reclaim expired entries, never a live proof, denial or quota. */
  put(key: string, value: T, now: number): boolean {
    if (this.#values.size >= this.capacity && !this.#values.has(key)) {
      if (this.#earliestExpiry <= now) {
        this.#earliestExpiry = Infinity;
        for (const [id, entry] of this.#values) {
          if (entry.expiresAt <= now) this.#values.delete(id);
          else this.#earliestExpiry = Math.min(this.#earliestExpiry, entry.expiresAt);
        }
      }
      if (this.#values.size >= this.capacity) return false;
    }
    this.#earliestExpiry = Math.min(this.#earliestExpiry, value.expiresAt);
    this.#values.set(key, value);
    return true;
  }

  retryAfter(now: number): number { return Math.max(1, this.#earliestExpiry - now); }
}

export class InMemoryRelayStateStore implements RelayAttestStateStore {
  readonly #challenges: ExpiringEntries<{ expiresAt: number; consumed: boolean }>;
  readonly #keys = new Map<string, AttestKeyRecord>();
  readonly #revoked: ExpiringEntries<{ expiresAt: number }>;
  readonly #rates: ExpiringEntries<RateWindow>;

  constructor(readonly maxEntries = 10_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("invalid_state_capacity");
    this.#challenges = new ExpiringEntries(maxEntries);
    this.#revoked = new ExpiringEntries(maxEntries);
    this.#rates = new ExpiringEntries(maxEntries);
  }

  async issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    checkStateTime(now);
    checkStateTime(expiresAt);
    if (expiresAt <= now) return;
    if (this.#challenges.get(challenge, now)) throw new Error("challenge_already_issued");
    if (!this.#challenges.put(challenge, { expiresAt, consumed: false }, now)) throw new Error("state_capacity_exceeded");
  }

  async consumeChallenge(challenge: string, now: number): Promise<boolean> {
    checkStateTime(now);
    const entry = this.#challenges.get(challenge, now);
    if (!entry || entry.consumed) return false;
    entry.consumed = true;
    return true;
  }

  async getAttestRecord(keyId: string): Promise<AttestKeyRecord | undefined> {
    const record = this.#keys.get(keyId);
    return record && { ...record };
  }

  async saveAttestRecord(input: AttestKeyRecord): Promise<SaveAttestResult> {
    if (this.#keys.has(input.keyId)) return { ok: false, code: "key_already_attested" };
    if (this.#keys.size >= this.maxEntries) throw new Error("state_capacity_exceeded");
    this.#keys.set(input.keyId, projectAttestRecord(input));
    return { ok: true };
  }

  async advanceAssertionCounter(input: AssertionCounterUpdate): Promise<AdvanceAssertionResult> {
    const record = this.#keys.get(input.keyId);
    const decision = evaluateAssertionCounter(record, input);
    if (record && decision.ok) {
      record.lastSignCount = input.nextSignCount;
      record.grantGeneration = decision.grantGeneration;
    }
    return decision;
  }

  async isGrantRevoked(grantKey: string, now: number): Promise<boolean> {
    checkStateTime(now);
    return this.#revoked.get(grantKey, now) !== undefined;
  }

  async revokeGrant(grantKey: string, expiresAt: number, now: number): Promise<void> {
    checkStateTime(now);
    checkStateTime(expiresAt);
    const previous = this.#revoked.get(grantKey, now);
    if (expiresAt <= now || (previous && previous.expiresAt >= expiresAt)) return;
    if (!this.#revoked.put(grantKey, { expiresAt }, now)) throw new Error("state_capacity_exceeded");
  }

  async checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    checkStateTime(now);
    const { next, result } = evaluateRateWindow(this.#rates.get(bucket, now), limit, windowMs, now);
    if (next && !this.#rates.put(bucket, next, now)) {
      return { allowed: false, remaining: 0, retryAfterMs: this.#rates.retryAfter(now) };
    }
    return result;
  }
}
