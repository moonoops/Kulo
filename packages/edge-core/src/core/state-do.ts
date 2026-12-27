// SPDX-License-Identifier: Apache-2.0
import { jsonResponse, readBoundedBody } from "./schema-http.js";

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
export const checkStateTime = (...ts: number[]): void => {
  for (const t of ts) if (!Number.isSafeInteger(t) || t < 0) throw new RangeError("invalid_state_time");
};
export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(op: () => Promise<T>): Promise<T> => {
    const work = tail.then(op, op);
    tail = work.then(() => undefined, () => undefined);
    return work;
  };
}
export function projectAttestRecord<E extends string, P extends string, B extends string>(r: BaseAttestKeyRecord<E, P, B>): BaseAttestKeyRecord<E, P, B> {
  const { keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, aaguid, lastSignCount, grantGeneration } = r;
  if (!Number.isInteger(lastSignCount) || lastSignCount < 0 || lastSignCount > 0xffff_ffff
    || !Number.isSafeInteger(grantGeneration) || grantGeneration < 1) throw new RangeError("invalid_attest_record");
  return { keyId, spkiB64Url, rpIdHashHex, env, platform, bundleId, lastSignCount, grantGeneration, ...(aaguid === undefined ? {} : { aaguid }) };
}
export function evaluateAssertionCounter<E extends string, P extends string, B extends string>(
  r: BaseAttestKeyRecord<E, P, B> | undefined, i: BaseAssertionCounterUpdate<E, P, B>,
): AdvanceAssertionResult {
  checkStateTime(i.now);
  if (!r) return { ok: false, code: "unknown_key" };
  if (r.keyId !== i.keyId || r.rpIdHashHex !== i.expectedRpIdHash || r.env !== i.expectedEnv
    || r.bundleId !== i.expectedBundleId || r.platform !== i.expectedPlatform) return { ok: false, code: "key_scope_mismatch" };
  if (!Number.isInteger(i.nextSignCount) || i.nextSignCount > 0xffff_ffff || i.nextSignCount <= r.lastSignCount) {
    return { ok: false, code: "stale_assertion_counter" };
  }
  if (r.grantGeneration >= Number.MAX_SAFE_INTEGER) throw new RangeError("grant_generation_exhausted");
  return { ok: true, grantGeneration: r.grantGeneration + 1 };
}
export function evaluateRateWindow(prev: RateWindow | undefined, limit: number, windowMs: number, now: number): { result: RateLimitResult; next?: RateWindow } {
  checkStateTime(now);
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(windowMs) || windowMs <= 0
    || !Number.isSafeInteger(now + windowMs)) throw new RangeError("invalid_rate_limit");
  const cur = prev && prev.expiresAt > now ? prev : { expiresAt: now + windowMs, count: 0 };
  if (cur.count >= limit) return { result: { allowed: false, remaining: 0, retryAfterMs: cur.expiresAt - now } };
  const next = { expiresAt: cur.expiresAt, count: cur.count + 1 };
  return { result: { allowed: true, remaining: limit - next.count }, next };
}
export class ExpiringEntries<T extends { expiresAt: number }> {
  readonly #map = new Map<string, T>();
  #earliest = Infinity;
  constructor(readonly capacity: number) {}
  get(key: string, now: number): T | undefined {
    const v = this.#map.get(key);
    if (!v || v.expiresAt > now) return v;
    this.#map.delete(key);
    return undefined;
  }
  put(key: string, val: T, now: number): boolean {
    if (this.#map.size >= this.capacity && !this.#map.has(key)) {
      if (this.#earliest <= now) {
        this.#earliest = Infinity;
        for (const [id, e] of this.#map) {
          if (e.expiresAt <= now) this.#map.delete(id);
          else this.#earliest = Math.min(this.#earliest, e.expiresAt);
        }
      }
      if (this.#map.size >= this.capacity) return false;
    }
    this.#earliest = Math.min(this.#earliest, val.expiresAt);
    this.#map.set(key, val);
    return true;
  }
  delete(key: string) { this.#map.delete(key); }
  retryAfter(now: number) { return Math.max(1, this.#earliest - now); }
}
export class BaseInMemoryAttestStore<E extends string = string, P extends string = string, B extends string = string>
  implements BaseAttestStateStore<E, P, B> {
  readonly #ch: ExpiringEntries<{ expiresAt: number; consumed: boolean }>;
  protected readonly keys = new Map<string, BaseAttestKeyRecord<E, P, B>>();
  readonly #rates: ExpiringEntries<RateWindow>;
  constructor(readonly maxEntries = 10_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError("invalid_state_capacity");
    this.#ch = new ExpiringEntries(maxEntries);
    this.#rates = new ExpiringEntries(maxEntries);
  }
  async issueChallenge({ challenge, expiresAt, now }: IssuedChallenge) {
    checkStateTime(now, expiresAt);
    if (expiresAt <= now) return;
    if (this.#ch.get(challenge, now)) throw new Error("challenge_already_issued");
    if (!this.#ch.put(challenge, { expiresAt, consumed: false }, now)) throw new Error("state_capacity_exceeded");
  }
  async consumeChallenge(ch: string, now: number) {
    checkStateTime(now);
    const e = this.#ch.get(ch, now);
    if (!e || e.consumed) return false;
    e.consumed = true;
    return true;
  }
  async getAttestRecord(k: string) { return this.keys.has(k) ? { ...this.keys.get(k)! } : undefined; }
  async saveAttestRecord(i: BaseAttestKeyRecord<E, P, B>): Promise<SaveAttestResult> {
    if (this.keys.has(i.keyId)) return { ok: false, code: "key_already_attested" };
    if (this.keys.size >= this.maxEntries) throw new Error("state_capacity_exceeded");
    this.keys.set(i.keyId, projectAttestRecord(i));
    return { ok: true };
  }
  async advanceAssertionCounter(i: BaseAssertionCounterUpdate<E, P, B>) {
    const r = this.keys.get(i.keyId);
    const res = evaluateAssertionCounter(r, i);
    if (r && res.ok) {
      r.lastSignCount = i.nextSignCount;
      r.grantGeneration = res.grantGeneration;
    }
    return res;
  }
  async checkRateLimit(b: string, limit: number, win: number, now: number): Promise<RateLimitResult> {
    checkStateTime(now);
    const { next, result } = evaluateRateWindow(this.#rates.get(b, now), limit, win, now);
    return next && !this.#rates.put(b, next, now) ? { allowed: false, remaining: 0, retryAfterMs: this.#rates.retryAfter(now) } : result;
  }
}

// --- Cloudflare Workers Durable Object RPC & Base Store ---
export interface CfDurableObjectId { toString(): string }
export interface CfDurableObjectStub { fetch(request: Request): Promise<Response> }
export interface CfDurableObjectNamespace { idFromName(name: string): CfDurableObjectId; get(id: CfDurableObjectId): CfDurableObjectStub }
export interface CfRateLimitOutcome { readonly success: boolean }
export interface CfRateLimiter { limit(options: { key: string }): Promise<CfRateLimitOutcome> }
export interface EdgeRateLimitRule { readonly limiter: CfRateLimiter; readonly retryAfterMs?: number }
export interface CfDurableObjectTransaction {
  get<T>(key: string): Promise<T | undefined>; put<T>(key: string, value: T): Promise<void>; setAlarm(time: number): Promise<void>;
}
export interface CfDurableObjectStorage extends CfDurableObjectTransaction {
  transaction<T>(op: (tx: CfDurableObjectTransaction) => Promise<T>): Promise<T>;
  delete?(key: string): Promise<boolean>; deleteAlarm(): Promise<void>; deleteAll(): Promise<void>;
}
export interface CfDurableObjectState { storage: CfDurableObjectStorage; blockConcurrencyWhile<T>(op: () => Promise<T>): Promise<T> }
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
export async function putDoTemp<T extends TemporaryEntry>(tx: CfDurableObjectTransaction, val: T, setAlarm = true): Promise<void> {
  await tx.put("temporary", val);
  if (setAlarm) await tx.setAlarm(val.expiresAt);
}
export async function callDoRpc<T>(
  objects: CfDurableObjectNamespace, shard: string, url: string, command: object,
  opts: { rpcLimit: number; unavailableError: string; validate?: (v: unknown) => boolean },
): Promise<T> {
  const res = await objects.get(objects.idFromName(shard)).fetch(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
  }));
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Error(opts.unavailableError);
  }
  const reply: unknown = JSON.parse(rpcDecoder.decode(await readBoundedBody(res, opts.rpcLimit)));
  if (!reply || typeof reply !== "object" || !("value" in reply) || (opts.validate && !opts.validate(reply.value))) {
    throw new Error("invalid_state_response");
  }
  return (reply.value === null ? undefined : reply.value) as T;
}
export async function handleDoRpc<T>(req: Request, url: string, limit: number, run: (cmd: T) => Promise<unknown>): Promise<Response> {
  if (req.method !== "POST" || req.url !== url) return new Response(null, { status: 404 });
  let cmd: unknown;
  try { cmd = JSON.parse(rpcDecoder.decode(await readBoundedBody(req, limit))); } catch { return new Response(null, { status: 400 }); }
  return cmd && typeof cmd === "object" ? Response.json({ value: (await run(cmd as T)) ?? null }) : new Response(null, { status: 400 });
}
export const cfClientKey = (req: Request) => req.headers.get("cf-connecting-ip") ?? undefined;
export function createCfWorkerEntry<E>(code: string, handle: (req: Request, env: E, clientKey?: string) => Promise<Response>) {
  return {
    async fetch(req: Request, env: E, _ctx?: CfExecutionContext): Promise<Response> {
      try { return await handle(req, env, cfClientKey(req)); }
      catch { return jsonResponse({ ok: false, code }, 503); }
    },
  };
}
export async function executeBaseAuthDoCommand<E extends string, P extends string, B extends string>(
  tx: CfDurableObjectTransaction, cmd: BaseAuthDoCommand<E, P, B>,
): Promise<void | boolean | BaseAttestKeyRecord<E, P, B> | SaveAttestResult | AdvanceAssertionResult | RateLimitResult> {
  if (cmd.op === "issueChallenge" || cmd.op === "consumeChallenge") {
    const cur = await tx.get<ChallengeEntry>("temporary");
    if (cmd.op === "consumeChallenge") {
      if (!cur || cur.consumed || cur.expiresAt <= cmd.now) return false;
      await tx.put("temporary", { expiresAt: cur.expiresAt, consumed: true });
      return true;
    }
    checkStateTime(cmd.expiresAt);
    if (cmd.expiresAt <= cmd.now) return;
    if (cur && cur.expiresAt > cmd.now) throw new Error("challenge_already_issued");
    return putDoTemp(tx, { expiresAt: cmd.expiresAt, consumed: false });
  }
  if (cmd.op === "getAttestRecord") return tx.get<BaseAttestKeyRecord<E, P, B>>("attestation");
  if (cmd.op === "saveAttestRecord") {
    if (await tx.get("attestation")) return { ok: false, code: "key_already_attested" };
    await tx.put("attestation", projectAttestRecord(cmd.record));
    return { ok: true };
  }
  if (cmd.op === "advanceAssertionCounter") {
    const r = await tx.get<BaseAttestKeyRecord<E, P, B>>("attestation");
    const res = evaluateAssertionCounter(r, cmd.update);
    if (r && res.ok) await tx.put("attestation", { ...r, lastSignCount: cmd.update.nextSignCount, grantGeneration: res.grantGeneration });
    return res;
  }
  const cur = await tx.get<RateWindow>("temporary");
  const { result, next } = evaluateRateWindow(cur, cmd.limit, cmd.windowMs, cmd.now);
  if (next) await putDoTemp(tx, next, next.expiresAt !== cur?.expiresAt);
  return result;
}
export const runTemporaryExpiryAlarm = (ctx: CfDurableObjectState) => ctx.blockConcurrencyWhile(async () => {
  const cur = await ctx.storage.get<TemporaryEntry>("temporary");
  if (!cur) return;
  if (cur.expiresAt > Date.now()) return ctx.storage.setAlarm(cur.expiresAt);
  await ctx.storage.deleteAlarm();
  await ctx.storage.deleteAll();
});
export function resolveEdgeRateLimitRule(
  rules: ReadonlyMap<string, EdgeRateLimitRule> | undefined,
  bucket: string,
): EdgeRateLimitRule | undefined {
  if (!rules || rules.size === 0) return undefined;
  let best: EdgeRateLimitRule | undefined;
  let bestLen = -1;
  for (const [prefix, rule] of rules) {
    if ((bucket === prefix || bucket.startsWith(`${prefix}:`)) && prefix.length > bestLen) {
      best = rule;
      bestLen = prefix.length;
    }
  }
  return best;
}
export abstract class BaseCloudflareAttestStore<E extends string = string, P extends string = string, B extends string = string>
  implements BaseAttestStateStore<E, P, B> {
  constructor(
    protected readonly objects: CfDurableObjectNamespace, protected readonly rpcUrl: string,
    protected readonly rpcLimit: number, protected readonly unavailableError: string,
    protected readonly edgeRateLimiters?: ReadonlyMap<string, EdgeRateLimitRule>,
  ) {}
  protected callRpc<T>(shard: string, cmd: object, validate?: (v: unknown) => boolean) {
    return callDoRpc<T>(this.objects, shard, this.rpcUrl, cmd, { rpcLimit: this.rpcLimit, unavailableError: this.unavailableError, validate });
  }
  issueChallenge({ challenge, expiresAt, now }: IssuedChallenge) { return this.callRpc<void>(`challenge:${challenge}`, { op: "issueChallenge", expiresAt, now }); }
  consumeChallenge(ch: string, now: number) { return this.callRpc<boolean>(`challenge:${ch}`, { op: "consumeChallenge", now }, v => typeof v === "boolean"); }
  getAttestRecord(k: string) { return this.callRpc<BaseAttestKeyRecord<E, P, B> | undefined>(`key:${k}`, { op: "getAttestRecord" }); }
  saveAttestRecord(r: BaseAttestKeyRecord<E, P, B>) { return this.callRpc<SaveAttestResult>(`key:${r.keyId}`, { op: "saveAttestRecord", record: projectAttestRecord(r) }); }
  advanceAssertionCounter(u: BaseAssertionCounterUpdate<E, P, B>) { return this.callRpc<AdvanceAssertionResult>(`key:${u.keyId}`, { op: "advanceAssertionCounter", update: u }); }
  async checkRateLimit(b: string, limit: number, windowMs: number, now: number): Promise<RateLimitResult> {
    const edgeRule = resolveEdgeRateLimitRule(this.edgeRateLimiters, b);
    if (edgeRule) {
      checkStateTime(now);
      const { success } = await edgeRule.limiter.limit({ key: b });
      return success ? { allowed: true, remaining: 1 } : { allowed: false, remaining: 0, retryAfterMs: edgeRule.retryAfterMs ?? windowMs };
    }
    return this.callRpc<RateLimitResult>(`rate:${b}`, { op: "checkRateLimit", limit, windowMs, now });
  }
}
