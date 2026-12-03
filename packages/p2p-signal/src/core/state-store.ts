// SPDX-License-Identifier: Apache-2.0
import type { SignalBundleId, SignalEnv, SignalPlatform } from "./schema.js";

export interface SignalAttestKeyRecord {
  keyId: string;
  spkiB64Url: string;
  rpIdHashHex: string;
  env: SignalEnv;
  platform: SignalPlatform;
  bundleId: SignalBundleId;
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
  expectedEnv: SignalEnv;
  expectedBundleId: SignalBundleId;
  expectedPlatform: SignalPlatform;
  now: number;
}

export type SaveAttestResult = { ok: true } | { ok: false; code: "key_already_attested" };
export type AdvanceAssertionResult =
  | { ok: true; grantGeneration: number }
  | { ok: false; code: "unknown_key" | "key_scope_mismatch" | "stale_assertion_counter" };

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs?: number;
}

export interface PairingSlotEntry {
  sessionId: string;
  expiresAt: number;
}

export interface RateWindow {
  count: number;
  expiresAt: number;
}

/** Times and expiry bounds are Unix milliseconds. Expiry is exclusive. */
export interface SignalAuthStateStore {
  issueChallenge(input: IssuedChallenge): Promise<void>;
  consumeChallenge(challenge: string, now: number): Promise<boolean>;
  consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean>;
  getAttestRecord(keyId: string): Promise<SignalAttestKeyRecord | undefined>;
  saveAttestRecord(record: SignalAttestKeyRecord): Promise<SaveAttestResult>;
  advanceAssertionCounter(input: AssertionCounterUpdate): Promise<AdvanceAssertionResult>;
  nextDeviceGrantGeneration(keyId: string, env: SignalEnv, platform: SignalPlatform, bundleId: SignalBundleId, now: number): Promise<number>;
  checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult>;
  acquirePairingSlot(ipHash: string, sessionId: string, maxConcurrent: number, expiresAt: number, now: number): Promise<RateLimitResult>;
  releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void>;
}

export function checkStateTime(time: number): void {
  if (!Number.isSafeInteger(time) || time < 0) throw new RangeError("invalid_state_time");
}

export function projectAttestRecord(record: SignalAttestKeyRecord): SignalAttestKeyRecord {
  const { keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, aaguid, lastSignCount, grantGeneration } = record;
  if (!Number.isInteger(lastSignCount) || lastSignCount < 0 || lastSignCount > 0xffff_ffff
    || !Number.isSafeInteger(grantGeneration) || grantGeneration < 1) {
    throw new RangeError("invalid_attest_record");
  }
  return {
    keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, lastSignCount, grantGeneration,
    ...(aaguid === undefined ? {} : { aaguid }),
  };
}

export function evaluateAssertionCounter(
  record: SignalAttestKeyRecord | undefined,
  input: AssertionCounterUpdate,
): AdvanceAssertionResult {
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

export function evaluateRateWindow(
  previous: RateWindow | undefined,
  limit: number,
  windowMs: number,
  now: number,
): { result: RateLimitResult; next?: RateWindow } {
  checkStateTime(now);
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(windowMs) || windowMs <= 0
    || !Number.isSafeInteger(now + windowMs)) throw new RangeError("invalid_rate_limit");
  const current = previous && previous.expiresAt > now ? previous : { expiresAt: now + windowMs, count: 0 };
  if (current.count >= limit) return { result: { allowed: false, remaining: 0, retryAfterMs: current.expiresAt - now } };
  const next = { expiresAt: current.expiresAt, count: current.count + 1 };
  return { result: { allowed: true, remaining: limit - next.count }, next };
}

export function evaluatePairingSlots(
  previous: readonly PairingSlotEntry[] | undefined,
  sessionId: string,
  maxConcurrent: number,
  expiresAt: number,
  now: number,
): { result: RateLimitResult; next?: PairingSlotEntry[] } {
  checkStateTime(now);
  checkStateTime(expiresAt);
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError("invalid_pairing_concurrency");
  const live = (previous ?? []).filter(entry => entry.expiresAt > now && entry.sessionId !== sessionId);
  if (live.length >= maxConcurrent) {
    const earliest = live.reduce((min, item) => Math.min(min, item.expiresAt), Infinity);
    return { result: { allowed: false, remaining: 0, retryAfterMs: Math.max(1, earliest - now) } };
  }
  const next = [...live, { sessionId, expiresAt }];
  return { result: { allowed: true, remaining: maxConcurrent - next.length }, next };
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

  delete(key: string): void {
    this.#values.delete(key);
  }

  retryAfter(now: number): number {
    return Math.max(1, this.#earliestExpiry - now);
  }
}

export class InMemorySignalAuthStateStore implements SignalAuthStateStore {
  readonly #challenges: ExpiringEntries<{ expiresAt: number; consumed: boolean }>;
  readonly #nonces: ExpiringEntries<{ expiresAt: number }>;
  readonly #keys = new Map<string, SignalAttestKeyRecord>();
  readonly #rates: ExpiringEntries<RateWindow>;
  readonly #pairingSlots: ExpiringEntries<{ expiresAt: number; entries: PairingSlotEntry[] }>;

  constructor(readonly maxEntries = 10_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("invalid_state_capacity");
    this.#challenges = new ExpiringEntries(maxEntries);
    this.#nonces = new ExpiringEntries(maxEntries);
    this.#rates = new ExpiringEntries(maxEntries);
    this.#pairingSlots = new ExpiringEntries(maxEntries);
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

  async consumeOneTimeNonce(namespace: string, nonce: string, expiresAt: number, now: number): Promise<boolean> {
    checkStateTime(now);
    checkStateTime(expiresAt);
    if (expiresAt <= now) return false;
    const key = `${namespace}:${nonce}`;
    if (this.#nonces.get(key, now)) return false;
    if (!this.#nonces.put(key, { expiresAt }, now)) throw new Error("state_capacity_exceeded");
    return true;
  }

  async getAttestRecord(keyId: string): Promise<SignalAttestKeyRecord | undefined> {
    const record = this.#keys.get(keyId);
    return record && { ...record };
  }

  async saveAttestRecord(input: SignalAttestKeyRecord): Promise<SaveAttestResult> {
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

  async nextDeviceGrantGeneration(
    keyId: string,
    env: SignalEnv,
    platform: SignalPlatform,
    bundleId: SignalBundleId,
    now: number,
  ): Promise<number> {
    checkStateTime(now);
    const existing = this.#keys.get(keyId);
    if (!existing) {
      if (this.#keys.size >= this.maxEntries) throw new Error("state_capacity_exceeded");
      this.#keys.set(keyId, {
        keyId, spkiB64Url: "", rpIdHashHex: "", env, platform, bundleId, lastSignCount: 0, grantGeneration: 1,
      });
      return 1;
    }
    if (existing.grantGeneration >= Number.MAX_SAFE_INTEGER) throw new RangeError("grant_generation_exhausted");
    existing.grantGeneration += 1;
    return existing.grantGeneration;
  }

  async checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    checkStateTime(now);
    const { next, result } = evaluateRateWindow(this.#rates.get(bucket, now), limit, windowMs, now);
    if (next && !this.#rates.put(bucket, next, now)) {
      return { allowed: false, remaining: 0, retryAfterMs: this.#rates.retryAfter(now) };
    }
    return result;
  }

  async acquirePairingSlot(
    ipHash: string,
    sessionId: string,
    maxConcurrent: number,
    expiresAt: number,
    now: number,
  ): Promise<RateLimitResult> {
    checkStateTime(now);
    const existing = this.#pairingSlots.get(ipHash, now)?.entries;
    const { result, next } = evaluatePairingSlots(existing, sessionId, maxConcurrent, expiresAt, now);
    if (next) {
      const maxExp = next.reduce((max, item) => Math.max(max, item.expiresAt), expiresAt);
      if (!this.#pairingSlots.put(ipHash, { expiresAt: maxExp, entries: next }, now)) {
        return { allowed: false, remaining: 0, retryAfterMs: this.#pairingSlots.retryAfter(now) };
      }
    }
    return result;
  }

  async releasePairingSlot(ipHash: string, sessionId: string, now: number): Promise<void> {
    checkStateTime(now);
    const existing = this.#pairingSlots.get(ipHash, now);
    if (!existing) return;
    const remaining = existing.entries.filter(item => item.expiresAt > now && item.sessionId !== sessionId);
    if (remaining.length === 0) {
      this.#pairingSlots.delete(ipHash);
      return;
    }
    const maxExp = remaining.reduce((max, item) => Math.max(max, item.expiresAt), now + 1);
    this.#pairingSlots.put(ipHash, { expiresAt: maxExp, entries: remaining }, now);
  }
}
