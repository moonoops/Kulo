// SPDX-License-Identifier: Apache-2.0
import { readBoundedBody } from "./schema-http.js";

// --- Shared Auth State Store Primitives ---

export interface BaseAttestKeyRecord<E extends string = string, P extends string = string, B extends string = string> {
  keyId: string; spkiB64Url: string; rpIdHashHex: string; env: E; platform: P; bundleId: B;
  aaguid?: string; lastSignCount: number; grantGeneration: number;
}
export interface IssuedChallenge { challenge: string; expiresAt: number; now: number }
export interface BaseAssertionCounterUpdate<E extends string = string, P extends string = string, B extends string = string> {
  keyId: string; nextSignCount: number; expectedRpIdHash: string;
  expectedEnv: E; expectedBundleId: B | string; expectedPlatform: P; now: number;
}
export type SaveAttestResult = { ok: true } | { ok: false; code: "key_already_attested" };
export type AdvanceAssertionResult =
  | { ok: true; grantGeneration: number }
  | { ok: false; code: "unknown_key" | "key_scope_mismatch" | "stale_assertion_counter" };
export interface RateLimitResult { allowed: boolean; remaining: number; retryAfterMs?: number }
export interface RateWindow { count: number; expiresAt: number }

export interface BaseAttestStateStore<E extends string = string, P extends string = string, B extends string = string> {
  issueChallenge(input: IssuedChallenge): Promise<void>;
  consumeChallenge(challenge: string, now: number): Promise<boolean>;
  getAttestRecord(keyId: string): Promise<BaseAttestKeyRecord<E, P, B> | undefined>;
  saveAttestRecord(record: BaseAttestKeyRecord<E, P, B>): Promise<SaveAttestResult>;
  advanceAssertionCounter(input: BaseAssertionCounterUpdate<E, P, B>): Promise<AdvanceAssertionResult>;
  checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult>;
}

export function checkStateTime(time: number): void {
  if (!Number.isSafeInteger(time) || time < 0) throw new RangeError("invalid_state_time");
}

export function projectAttestRecord<E extends string, P extends string, B extends string>(
  record: BaseAttestKeyRecord<E, P, B>,
): BaseAttestKeyRecord<E, P, B> {
  const { keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, aaguid, lastSignCount, grantGeneration } = record;
  if (!Number.isInteger(lastSignCount) || lastSignCount < 0 || lastSignCount > 0xffff_ffff
    || !Number.isSafeInteger(grantGeneration) || grantGeneration < 1) throw new RangeError("invalid_attest_record");
  return {
    keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, lastSignCount, grantGeneration,
    ...(aaguid === undefined ? {} : { aaguid }),
  };
}

export function evaluateAssertionCounter<E extends string, P extends string, B extends string>(
  record: BaseAttestKeyRecord<E, P, B> | undefined,
  input: BaseAssertionCounterUpdate<E, P, B>,
): AdvanceAssertionResult {
  checkStateTime(input.now);
  if (!record) return { ok: false, code: "unknown_key" };
  if (record.keyId !== input.keyId || record.rpIdHashHex !== input.expectedRpIdHash
    || record.env !== input.expectedEnv || record.bundleId !== input.expectedBundleId
    || record.platform !== input.expectedPlatform) return { ok: false, code: "key_scope_mismatch" };
  if (!Number.isInteger(input.nextSignCount) || input.nextSignCount > 0xffff_ffff
    || input.nextSignCount <= record.lastSignCount) return { ok: false, code: "stale_assertion_counter" };
  if (record.grantGeneration >= Number.MAX_SAFE_INTEGER) throw new RangeError("grant_generation_exhausted");
  return { ok: true, grantGeneration: record.grantGeneration + 1 };
}

export function evaluateRateWindow(
  previous: RateWindow | undefined, limit: number, windowMs: number, now: number,
): { result: RateLimitResult; next?: RateWindow } {
  checkStateTime(now);
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(windowMs) || windowMs <= 0
    || !Number.isSafeInteger(now + windowMs)) throw new RangeError("invalid_rate_limit");
  const cur = previous && previous.expiresAt > now ? previous : { expiresAt: now + windowMs, count: 0 };
  if (cur.count >= limit) return { result: { allowed: false, remaining: 0, retryAfterMs: cur.expiresAt - now } };
  const next = { expiresAt: cur.expiresAt, count: cur.count + 1 };
  return { result: { allowed: true, remaining: limit - next.count }, next };
}

export class ExpiringEntries<T extends { expiresAt: number }> {
  readonly #values = new Map<string, T>();
  #earliest = Infinity;
  constructor(readonly capacity: number) {}

  get(key: string, now: number): T | undefined {
    const val = this.#values.get(key);
    if (val && val.expiresAt <= now) { this.#values.delete(key); return undefined; }
    return val;
  }

  put(key: string, value: T, now: number): boolean {
    if (this.#values.size >= this.capacity && !this.#values.has(key)) {
      if (this.#earliest <= now) {
        this.#earliest = Infinity;
        for (const [id, entry] of this.#values) {
          if (entry.expiresAt <= now) this.#values.delete(id);
          else this.#earliest = Math.min(this.#earliest, entry.expiresAt);
        }
      }
      if (this.#values.size >= this.capacity) return false;
    }
    this.#earliest = Math.min(this.#earliest, value.expiresAt);
    this.#values.set(key, value);
    return true;
  }

  delete(key: string): void { this.#values.delete(key); }
  retryAfter(now: number): number { return Math.max(1, this.#earliest - now); }
}

export class BaseInMemoryAttestStore<E extends string = string, P extends string = string, B extends string = string>
  implements BaseAttestStateStore<E, P, B> {
  readonly #challenges: ExpiringEntries<{ expiresAt: number; consumed: boolean }>;
  protected readonly keys = new Map<string, BaseAttestKeyRecord<E, P, B>>();
  readonly #rates: ExpiringEntries<RateWindow>;

  constructor(readonly maxEntries = 10_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("invalid_state_capacity");
    this.#challenges = new ExpiringEntries(maxEntries);
    this.#rates = new ExpiringEntries(maxEntries);
  }

  async issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    checkStateTime(now); checkStateTime(expiresAt);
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

  async getAttestRecord(keyId: string): Promise<BaseAttestKeyRecord<E, P, B> | undefined> {
    const rec = this.keys.get(keyId);
    return rec && { ...rec };
  }

  async saveAttestRecord(input: BaseAttestKeyRecord<E, P, B>): Promise<SaveAttestResult> {
    if (this.keys.has(input.keyId)) return { ok: false, code: "key_already_attested" };
    if (this.keys.size >= this.maxEntries) throw new Error("state_capacity_exceeded");
    this.keys.set(input.keyId, projectAttestRecord(input));
    return { ok: true };
  }

  async advanceAssertionCounter(input: BaseAssertionCounterUpdate<E, P, B>): Promise<AdvanceAssertionResult> {
    const rec = this.keys.get(input.keyId);
    const res = evaluateAssertionCounter(rec, input);
    if (rec && res.ok) { rec.lastSignCount = input.nextSignCount; rec.grantGeneration = res.grantGeneration; }
    return res;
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

// --- Cloudflare Workers Durable Object RPC & Base Store ---

export interface CfDurableObjectId { toString(): string }
export interface CfDurableObjectStub { fetch(request: Request): Promise<Response> }
export interface CfDurableObjectNamespace { idFromName(name: string): CfDurableObjectId; get(id: CfDurableObjectId): CfDurableObjectStub }
export interface CfDurableObjectTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  setAlarm(time: number): Promise<void>;
}
export interface CfDurableObjectStorage extends CfDurableObjectTransaction {
  transaction<T>(operation: (tx: CfDurableObjectTransaction) => Promise<T>): Promise<T>;
  delete?(key: string): Promise<boolean>;
  deleteAlarm(): Promise<void>;
  deleteAll(): Promise<void>;
}
export interface CfDurableObjectState {
  storage: CfDurableObjectStorage;
  blockConcurrencyWhile<T>(operation: () => Promise<T>): Promise<T>;
}
export interface CfExecutionContext { waitUntil(promise: Promise<unknown>): void }
export interface TemporaryEntry { expiresAt: number }
interface ChallengeEntry extends TemporaryEntry { consumed: boolean }

export type BaseAuthDoCommand<E extends string = string, P extends string = string, B extends string = string> =
  | { op: "issueChallenge"; now: number; expiresAt: number }
  | { op: "consumeChallenge"; now: number }
  | { op: "getAttestRecord" }
  | { op: "saveAttestRecord"; record: BaseAttestKeyRecord<E, P, B> }
  | { op: "advanceAssertionCounter"; update: BaseAssertionCounterUpdate<E, P, B> }
  | { op: "checkRateLimit"; now: number; limit: number; windowMs: number };

const rpcDecoder = new TextDecoder();

export async function callDoRpc<T>(
  objects: CfDurableObjectNamespace, shard: string, url: string, command: object,
  options: { rpcLimit: number; unavailableError: string; validate?: (value: unknown) => boolean },
): Promise<T> {
  const stub = objects.get(objects.idFromName(shard));
  const res = await stub.fetch(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
  }));
  if (res.status !== 200) { await res.body?.cancel(); throw new Error(options.unavailableError); }
  const reply: unknown = JSON.parse(rpcDecoder.decode(await readBoundedBody(res, options.rpcLimit)));
  if (!reply || typeof reply !== "object" || !("value" in reply)) throw new Error("invalid_state_response");
  if (options.validate && !options.validate(reply.value)) throw new Error("invalid_state_response");
  return (reply.value === null ? undefined : reply.value) as T;
}

export async function parseDoRpcRequest<T>(
  request: Request, expectedUrl: string, rpcLimit: number,
): Promise<{ ok: true; command: T } | { ok: false; status: 400 | 404 }> {
  if (request.method !== "POST" || request.url !== expectedUrl) return { ok: false, status: 404 };
  let command: unknown;
  try { command = JSON.parse(rpcDecoder.decode(await readBoundedBody(request, rpcLimit))); } catch { return { ok: false, status: 400 }; }
  return command && typeof command === "object" ? { ok: true, command: command as T } : { ok: false, status: 400 };
}

export async function executeBaseAuthDoCommand<E extends string, P extends string, B extends string>(
  tx: CfDurableObjectTransaction, cmd: BaseAuthDoCommand<E, P, B>,
): Promise<void | boolean | BaseAttestKeyRecord<E, P, B> | SaveAttestResult | AdvanceAssertionResult | RateLimitResult> {
  switch (cmd.op) {
    case "issueChallenge": {
      checkStateTime(cmd.expiresAt);
      if (cmd.expiresAt <= cmd.now) return;
      const cur = await tx.get<ChallengeEntry>("temporary");
      if (cur && cur.expiresAt > cmd.now) throw new Error("challenge_already_issued");
      await tx.put("temporary", { expiresAt: cmd.expiresAt, consumed: false });
      await tx.setAlarm(cmd.expiresAt);
      return;
    }
    case "consumeChallenge": {
      const cur = await tx.get<ChallengeEntry>("temporary");
      if (!cur || cur.consumed || cur.expiresAt <= cmd.now) return false;
      await tx.put("temporary", { expiresAt: cur.expiresAt, consumed: true });
      return true;
    }
    case "getAttestRecord": return tx.get<BaseAttestKeyRecord<E, P, B>>("attestation");
    case "saveAttestRecord": {
      if (await tx.get("attestation")) return { ok: false, code: "key_already_attested" };
      await tx.put("attestation", projectAttestRecord(cmd.record));
      return { ok: true };
    }
    case "advanceAssertionCounter": {
      const rec = await tx.get<BaseAttestKeyRecord<E, P, B>>("attestation");
      const res = evaluateAssertionCounter(rec, cmd.update);
      if (rec && res.ok) await tx.put("attestation", { ...rec, lastSignCount: cmd.update.nextSignCount, grantGeneration: res.grantGeneration });
      return res;
    }
    case "checkRateLimit": {
      const cur = await tx.get<RateWindow>("temporary");
      const { result, next } = evaluateRateWindow(cur, cmd.limit, cmd.windowMs, cmd.now);
      if (next) { await tx.put("temporary", next); if (next.expiresAt !== cur?.expiresAt) await tx.setAlarm(next.expiresAt); }
      return result;
    }
  }
}

export function runTemporaryExpiryAlarm(ctx: CfDurableObjectState): Promise<void> {
  return ctx.blockConcurrencyWhile(async () => {
    const cur = await ctx.storage.get<TemporaryEntry>("temporary");
    if (!cur) return;
    if (cur.expiresAt > Date.now()) { await ctx.storage.setAlarm(cur.expiresAt); return; }
    await ctx.storage.deleteAlarm();
    await ctx.storage.deleteAll();
  });
}

export abstract class BaseCloudflareAttestStore<E extends string = string, P extends string = string, B extends string = string>
  implements BaseAttestStateStore<E, P, B> {
  constructor(
    protected readonly objects: CfDurableObjectNamespace,
    protected readonly rpcUrl: string,
    protected readonly rpcLimit: number,
    protected readonly unavailableError: string,
  ) {}

  protected callRpc<T>(shard: string, command: object, validate?: (value: unknown) => boolean): Promise<T> {
    return callDoRpc<T>(this.objects, shard, this.rpcUrl, command, {
      rpcLimit: this.rpcLimit, unavailableError: this.unavailableError, validate,
    });
  }
  issueChallenge({ challenge, expiresAt, now }: IssuedChallenge): Promise<void> {
    return this.callRpc(`challenge:${challenge}`, { op: "issueChallenge", expiresAt, now });
  }
  consumeChallenge(challenge: string, now: number): Promise<boolean> {
    return this.callRpc(`challenge:${challenge}`, { op: "consumeChallenge", now }, v => typeof v === "boolean");
  }
  getAttestRecord(keyId: string): Promise<BaseAttestKeyRecord<E, P, B> | undefined> {
    return this.callRpc(`key:${keyId}`, { op: "getAttestRecord" });
  }
  saveAttestRecord(record: BaseAttestKeyRecord<E, P, B>): Promise<SaveAttestResult> {
    return this.callRpc(`key:${record.keyId}`, { op: "saveAttestRecord", record: projectAttestRecord(record) });
  }
  advanceAssertionCounter(update: BaseAssertionCounterUpdate<E, P, B>): Promise<AdvanceAssertionResult> {
    return this.callRpc(`key:${update.keyId}`, { op: "advanceAssertionCounter", update });
  }
  checkRateLimit(bucket: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    return this.callRpc(`rate:${bucket}`, { op: "checkRateLimit", limit, windowMs, now });
  }
}
