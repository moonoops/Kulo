// SPDX-License-Identifier: Apache-2.0
import * as C from "./codec.js";
import type { BaseAttestStateStore } from "./state-do.js";

// --- Strict Schema Validation DSL ---
export interface ValidationError { code: "invalid_type" | "invalid_value" | "missing_field" | "unknown_field"; path: string[] }
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: ValidationError };
export type Reader<T> = (input: unknown, path: string[]) => ValidationResult<T>;
export type Optional<T> = { optional: Reader<T> };
export type Fields<T> = { [K in keyof T]-?: undefined extends T[K] ? Optional<Exclude<T[K], undefined>> : Reader<T[K]> };
export type EdgeEnv = "sandbox" | "production";
export type ApplePlatform = "ios" | "watchos";
export type AppleBundleId = "io.kulo.app" | "io.kulo.app.watchkitapp";

export const rejected = (code: ValidationError["code"], path: string[]) => ({ ok: false as const, error: { code, path } });
export const optional = <T>(reader: Reader<T>): Optional<T> => ({ optional: reader });
export const validator = <T>(reader: Reader<T>) => (input: unknown): ValidationResult<T> => reader(input, []);
export const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function strictObject<T extends object>(fields: Fields<T>): Reader<T> {
  const entries: [string, Reader<unknown> | Optional<unknown>][] = Object.entries(fields);
  return (input, path) => {
    if (!isRecord(input)) return rejected("invalid_type", path);
    for (const k of Reflect.ownKeys(input)) {
      if (typeof k !== "string" || !Object.hasOwn(fields, k)) return rejected("unknown_field", [...path, String(k)]);
    }
    const out: Record<string, unknown> = {};
    for (const [k, f] of entries) {
      const d = Object.getOwnPropertyDescriptor(input, k);
      const fp = [...path, k];
      if (!d) {
        if (typeof f !== "function") continue;
        return rejected("missing_field", fp);
      }
      if (!d.enumerable || !Object.hasOwn(d, "value")) return rejected("invalid_type", fp);
      if (typeof f !== "function" && d.value === undefined) {
        out[k] = undefined;
        continue;
      }
      const res = (typeof f === "function" ? f : f.optional)(d.value, fp);
      if (!res.ok) return res;
      out[k] = res.value;
    }
    return { ok: true, value: out as T };
  };
}
export function taggedUnion<T>(key: string, readers: Record<string, Reader<T>>): Reader<T> {
  return (input, path) => {
    if (!isRecord(input)) return rejected("invalid_type", path);
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d) return rejected("missing_field", [...path, key]);
    if (!d.enumerable || !Object.hasOwn(d, "value") || typeof d.value !== "string") return rejected("invalid_type", [...path, key]);
    return Object.hasOwn(readers, d.value) ? readers[d.value]!(input, path) : rejected("invalid_value", [...path, key]);
  };
}
export const textMatching = (accept: RegExp | ((v: string) => boolean)): Reader<string> => (v, p) =>
  typeof v !== "string" ? rejected("invalid_type", p)
    : (accept instanceof RegExp ? accept.test(v) : accept(v)) ? { ok: true, value: v } : rejected("invalid_value", p);
export const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Reader<number> => (v, p) =>
  typeof v !== "number" ? rejected("invalid_type", p)
    : !Number.isSafeInteger(v) || v < min || v > max ? rejected("invalid_value", p) : { ok: true, value: v };
export const oneOf = <T extends string | number | boolean>(...allowed: T[]): Reader<T> => (v, p) =>
  allowed.includes(v as T) ? { ok: true, value: v as T }
    : rejected(typeof v === typeof allowed[0] ? "invalid_value" : "invalid_type", p);
export function isCanonicalBase64Url(text: string, min: number, max: number): boolean {
  if (text.length < Math.ceil(min * 4 / 3) || text.length > Math.ceil(max * 4 / 3)) return false;
  try {
    const n = C.base64UrlDecode(text).length;
    return n >= min && n <= max;
  } catch { return false; }
}
export const base64Url = (min: number, max: number): Reader<string> => textMatching(v => isCanonicalBase64Url(v, min, max));
export function isSealedTokenFormat(v: string, prefix: string): boolean {
  if (v.length > prefix.length + 66 + Math.ceil(4096 * 4 / 3)) return false;
  const [p, kid, body, ...rest] = v.split(".");
  return p === prefix && !!kid && /^[A-Za-z0-9_-]{1,64}$/.test(kid) && !!body && isCanonicalBase64Url(body, 29, 4096) && !rest.length;
}
export function checkAppleScope<T extends { platform: ApplePlatform; bundleId: AppleBundleId }>(res: ValidationResult<T>): ValidationResult<T> {
  if (!res.ok) return res;
  return res.value.bundleId === (res.value.platform === "ios" ? "io.kulo.app" : "io.kulo.app.watchkitapp") ? res : rejected("invalid_value", ["bundleId"]);
}
export const nonNegativeInt = integer(0);
export const positiveInt = integer(1);
export const booleanReader = oneOf(true, false);
export const envReader = oneOf<EdgeEnv>("sandbox", "production");
export const applePlatformReader = oneOf<ApplePlatform>("ios", "watchos");
export const appleBundleReader = oneOf<AppleBundleId>("io.kulo.app", "io.kulo.app.watchkitapp");
export const sha256HexReader = textMatching(/^[0-9a-f]{64}$/);
export const identifierReader = textMatching(/^[A-Za-z0-9._-]{1,128}$/);
export const appleKeyIdReader = textMatching(v => /^[A-Za-z0-9+/]{43}=$/.test(v) && btoa(atob(v)) === v);
export const sealedTokenReader = (prefix: string) => textMatching(v => isSealedTokenFormat(v, prefix));

// --- Edge HTTP, Config & Handler Kit ---
export class EdgeHttpError<C extends string = string> extends Error {
  constructor(readonly status: number, readonly code: C, readonly retryAfterMs?: number) { super(code); }
}
export async function readBoundedBody(
  msg: Request | Response, limit: number, onOversized: () => Error = () => new EdgeHttpError(413, "payload_too_large"),
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("invalid_body_limit");
  const stream = msg.body;
  if (Number(msg.headers.get("content-length")) > limit) {
    void stream?.cancel().catch(() => undefined);
    throw onOversized();
  }
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      total += r.value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => undefined);
        throw onOversized();
      }
      if (r.value.byteLength) chunks.push(r.value);
    }
  } finally { reader.releaseLock(); }
  return C.concatBytes(...chunks);
}
export async function readBoundedJson(req: Request, limit: number, onOver: () => Error, onBad: () => Error): Promise<unknown> {
  const bytes = await readBoundedBody(req, limit, onOver);
  try { return JSON.parse(C.utf8Decode(bytes)); } catch { throw onBad(); }
}
export async function readValidatedJson<T, C extends string>(
  req: Request, limit: number, validate: (input: unknown) => ValidationResult<T>,
  fail: (status: number, code: C) => EdgeHttpError<C>,
  opts: { oversized: C; invalid: C; tokenFields?: readonly string[]; tokenCode?: C },
): Promise<T> {
  const res = validate(await readBoundedJson(req, limit, () => fail(413, opts.oversized), () => fail(400, opts.invalid)));
  if (res.ok) return res.value;
  if (opts.tokenCode && opts.tokenFields?.includes(res.error.path[0] ?? "") && res.error.code !== "missing_field") throw fail(401, opts.tokenCode);
  throw fail(400, opts.invalid);
}
export function jsonResponse(body: object, status = 200, retryAfterMs?: number): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (retryAfterMs !== undefined) headers["retry-after"] = String(Math.ceil(retryAfterMs / 1000));
  return Response.json(body, { status, headers });
}
export const hashClientScope = async (clientKey?: string): Promise<string> =>
  clientKey ? C.hexEncode(await C.sha256(C.utf8Encode(clientKey))) : "unidentified";
export function parseBoolFlag(raw: string | undefined, def: boolean, err: string): boolean {
  if (raw === undefined) return def;
  if (!["0", "1", "false", "true"].includes(raw)) throw new TypeError(err);
  return raw === "1" || raw === "true";
}
function checkAttestMode(raw?: string, secret?: string): "strict" | "secret" {
  const mode = raw ?? "strict";
  if (mode !== "strict" && mode !== "secret") throw new TypeError("invalid_attest_mode");
  if (mode === "secret" && !secret) throw new TypeError("missing_register_secret");
  return mode;
}
export function createIsolateCache<E, P extends { readonly fingerprint: string }, V>(
  parse: (env: E) => Promise<P>, build: (parsed: P) => Promise<V>,
): (env: E) => Promise<V> {
  let cached: { fingerprint: string; value: V } | undefined;
  return async (env: E) => {
    const p = await parse(env);
    if (cached?.fingerprint === p.fingerprint) return cached.value;
    const value = await build(p);
    return cached?.fingerprint === p.fingerprint ? cached.value : (cached = { fingerprint: p.fingerprint, value }).value;
  };
}
export async function parseEdgeBaseAuth(o: {
  teamId?: string; sealKeysRaw?: string; activeSealKid?: string; attestMode?: string;
  registerSecret?: string; allowSandboxRaw?: string; missingError: string; teamIdError: string;
}) {
  if (!o.teamId || !o.sealKeysRaw) throw new TypeError(o.missingError);
  if (!/^[A-Z0-9]{10}$/.test(o.teamId)) throw new TypeError(o.teamIdError);
  const attestMode = checkAttestMode(o.attestMode, o.registerSecret);
  const allowSandbox = parseBoolFlag(o.allowSandboxRaw, false, "invalid_sandbox_setting");
  const [sealDigest, secretDigest] = await Promise.all([
    C.sha256(C.utf8Encode(o.sealKeysRaw)).then(C.hexEncode),
    attestMode === "secret" ? C.sha256(C.utf8Encode(o.registerSecret!)).then(C.hexEncode) : Promise.resolve(""),
  ]);
  return {
    teamId: o.teamId, sealKeysRaw: o.sealKeysRaw, activeSealKid: o.activeSealKid,
    attestMode, registerSecret: o.registerSecret, allowSandbox, sealDigest, secretDigest,
  };
}
export function createEdgeFetch<R extends string, C extends string, Ctx>(opts: {
  routes: ReadonlyMap<string, R>; unknownRoute: R; internalCode: C;
  isError: (err: unknown) => err is EdgeHttpError<C>;
  dispatch: (request: Request, route: R, ctx: Ctx) => Promise<Response>;
  log?: (event: { event: R; status: number; code?: C }) => void;
}) {
  return async (request: Request, ctx: Ctx = {} as Ctx): Promise<Response> => {
    const event = opts.routes.get(new URL(request.url).pathname) ?? opts.unknownRoute;
    let response: Response;
    let code: C | undefined;
    try { response = await opts.dispatch(request, event, ctx); } catch (err) {
      const f = opts.isError(err) ? err : new EdgeHttpError(500, opts.internalCode);
      code = f.code;
      response = jsonResponse({ ok: false, code, ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) }, f.status, f.retryAfterMs);
    }
    try { opts.log?.({ event, status: response.status, ...(code ? { code } : {}) }); } catch { /* observer */ }
    return response;
  };
}
type CommonEdgeCode = "rate_limited" | "invalid_register_secret" | "invalid_challenge" | "sandbox_disabled";
export function createEdgeHandlerKit<B extends string, C extends string>(o: {
  store: Pick<BaseAttestStateStore, "issueChallenge" | "consumeChallenge" | "checkRateLimit">;
  attestMode?: "strict" | "secret"; registerSecret?: string; secretHeader: string; allowSandbox?: boolean;
  now?: () => number; challengeTtlMs?: number; defaultLimits: Record<B, number>;
  rateLimits?: Partial<Record<B, number>>; extraPositive?: readonly number[]; limitsError: string;
  fail: (status: number, code: CommonEdgeCode, retryAfterMs?: number) => EdgeHttpError<C>;
}) {
  const now = o.now ?? Date.now;
  const mode = checkAttestMode(o.attestMode, o.registerSecret);
  const secretHash = mode === "secret" ? C.sha256(C.utf8Encode(o.registerSecret!)) : undefined;
  const challengeTtl = o.challengeTtlMs ?? 5 * 60_000;
  const limits = { ...o.defaultLimits, ...o.rateLimits };
  if (![challengeTtl, ...(o.extraPositive ?? []), ...Object.values<number>(limits)].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError(o.limitsError);
  }
  const checkLimit = async (bucket: B, subject: string, windowMs = 60_000) => {
    const r = await o.store.checkRateLimit(`${bucket}:${subject}`, limits[bucket], windowMs, now());
    if (!r.allowed) throw o.fail(429, "rate_limited", r.retryAfterMs);
  };
  const checkAttestGate = async (http: Request, bucket: B, challenge: string, env: EdgeEnv, clientKey?: string) => {
    await checkLimit(bucket, await hashClientScope(clientKey));
    if (secretHash && !C.constantTimeEqual(await C.sha256(C.utf8Encode(http.headers.get(o.secretHeader) ?? "")), await secretHash)) {
      throw o.fail(401, "invalid_register_secret");
    }
    const t = now();
    if (!await o.store.consumeChallenge(challenge, t)) throw o.fail(401, "invalid_challenge");
    if (env === "sandbox" && !o.allowSandbox) throw o.fail(403, "sandbox_disabled");
    return t;
  };
  const handleChallenge = async (bucket: B, clientKey?: string) => {
    await checkLimit(bucket, await hashClientScope(clientKey));
    const [challenge, issued] = [C.base64UrlEncode(crypto.getRandomValues(new Uint8Array(32))), now()];
    const expiresAt = issued + challengeTtl;
    await o.store.issueChallenge({ challenge, expiresAt, now: issued });
    return jsonResponse({ challenge, expiresAt });
  };
  return { now, mode, limits, checkLimit, checkAttestGate, handleChallenge, healthResponse: () => jsonResponse({ ok: true, attestMode: mode, ready: true }) };
}
