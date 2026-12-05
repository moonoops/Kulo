// SPDX-License-Identifier: Apache-2.0
import { base64UrlEncode, constantTimeEqual, hexEncode, sha256, utf8Decode, utf8Encode } from "./codec.js";
import type { BaseAttestStateStore } from "./state-do.js";

// --- Strict Schema Validation DSL ---

export interface ValidationError {
  code: "invalid_type" | "invalid_value" | "missing_field" | "unknown_field";
  path: string[];
}
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: ValidationError };
export type Reader<T> = (input: unknown, path: string[]) => ValidationResult<T>;
export type Optional<T> = { optional: Reader<T> };
export type Fields<T> = {
  [K in keyof T]-?: undefined extends T[K] ? Optional<Exclude<T[K], undefined>> : Reader<T[K]>;
};

export const rejected = (code: ValidationError["code"], path: string[]) => ({ ok: false as const, error: { code, path } });
export const optional = <T>(reader: Reader<T>): Optional<T> => ({ optional: reader });
export const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function strictObject<T extends object>(fields: Fields<T>): Reader<T> {
  const entries: [string, Reader<unknown> | Optional<unknown>][] = Object.entries(fields);
  return (input, path) => {
    if (!isRecord(input)) return rejected("invalid_type", path);
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== "string" || !Object.hasOwn(fields, key)) return rejected("unknown_field", [...path, String(key)]);
    }
    const parsed: Record<string, unknown> = {};
    for (const [key, field] of entries) {
      const desc = Object.getOwnPropertyDescriptor(input, key);
      const fieldPath = [...path, key];
      if (!desc) { if (typeof field !== "function") continue; return rejected("missing_field", fieldPath); }
      if (!desc.enumerable || !Object.hasOwn(desc, "value")) return rejected("invalid_type", fieldPath);
      if (typeof field !== "function" && desc.value === undefined) { parsed[key] = undefined; continue; }
      const res = (typeof field === "function" ? field : field.optional)(desc.value, fieldPath);
      if (!res.ok) return res;
      parsed[key] = res.value;
    }
    return { ok: true, value: parsed as T };
  };
}

export const textMatching = (accept: (v: string) => boolean): Reader<string> => (input, path) =>
  typeof input !== "string" ? rejected("invalid_type", path) : accept(input) ? { ok: true, value: input } : rejected("invalid_value", path);

export const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Reader<number> => (input, path) =>
  typeof input !== "number" ? rejected("invalid_type", path)
    : !Number.isSafeInteger(input) || input < min || input > max ? rejected("invalid_value", path)
    : { ok: true, value: input };

export const oneOf = <T extends string | number | boolean>(...allowed: T[]): Reader<T> => (input, path) =>
  allowed.includes(input as T) ? { ok: true, value: input as T }
    : rejected(typeof input === typeof allowed[0] ? "invalid_value" : "invalid_type", path);

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function isCanonicalBase64Url(text: string, minBytes: number, maxBytes: number): boolean {
  const size = text.length;
  if (size < Math.ceil(minBytes * 4 / 3) || size > Math.ceil(maxBytes * 4 / 3) || /[^A-Za-z0-9_-]/.test(text)) return false;
  const tail = size % 4;
  if (tail === 1) return false;
  const last = B64URL_ALPHABET.indexOf(text.charAt(size - 1));
  return tail === 2 ? (last & 15) === 0 : tail === 3 ? (last & 3) === 0 : true;
}

export const base64Url = (minBytes: number, maxBytes: number): Reader<string> =>
  textMatching(v => isCanonicalBase64Url(v, minBytes, maxBytes));

export function isSealedTokenFormat(value: string, expectedPrefix: string): boolean {
  if (value.length > expectedPrefix.length + 66 + Math.ceil(4096 * 4 / 3)) return false;
  const [prefix, kid, body, ...rest] = value.split(".");
  return prefix === expectedPrefix && !!kid && /^[A-Za-z0-9_-]{1,64}$/.test(kid)
    && !!body && isCanonicalBase64Url(body, 29, 4096) && rest.length === 0;
}

export const nonNegativeInt = integer(0);
export const positiveInt = integer(1);
export const booleanReader = oneOf(true, false);
export const sha256HexReader = textMatching(v => /^[0-9a-f]{64}$/.test(v));
export const identifierReader = textMatching(v => /^[A-Za-z0-9._-]{1,128}$/.test(v));
export const appleKeyIdReader = textMatching(v => /^[A-Za-z0-9+/]{43}=$/.test(v) && btoa(atob(v)) === v);

// --- Edge HTTP, Config & Error Helpers ---

export class EdgeHttpError<C extends string = string> extends Error {
  constructor(readonly status: number, readonly code: C, readonly retryAfterMs?: number) { super(code); }
}

export async function readBoundedBody(
  message: Request | Response,
  limit: number,
  onOversized: () => Error = () => new EdgeHttpError(413, "payload_too_large"),
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("invalid_body_limit");
  const stream = message.body;
  if (Number(message.headers.get("content-length")) > limit) {
    void stream?.cancel().catch(() => undefined);
    throw onOversized();
  }
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) { void reader.cancel().catch(() => undefined); throw onOversized(); }
      if (value.byteLength) chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) { out.set(chunk, off); off += chunk.length; }
  return out;
}

export async function readBoundedJson(
  request: Request, limit: number, onOversized: () => Error, onInvalid: () => Error,
): Promise<unknown> {
  const bytes = await readBoundedBody(request, limit, onOversized);
  try { return JSON.parse(utf8Decode(bytes)); } catch { throw onInvalid(); }
}

export function jsonResponse(body: object, status = 200, retryAfterMs?: number): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (retryAfterMs !== undefined) headers["retry-after"] = String(Math.ceil(retryAfterMs / 1000));
  return Response.json(body, { status, headers });
}

export const hashClientScope = async (clientKey?: string): Promise<string> =>
  clientKey ? hexEncode(await sha256(utf8Encode(clientKey))) : "unidentified";

export function parseBoolFlag(raw: string | undefined, defaultValue: boolean, errorCode: string): boolean {
  if (raw === undefined) return defaultValue;
  if (!["0", "1", "false", "true"].includes(raw)) throw new TypeError(errorCode);
  return raw === "1" || raw === "true";
}

export async function verifyRegisterSecretHeader(
  request: Request,
  headerName: string,
  expectedHash: Promise<Uint8Array<ArrayBuffer>> | undefined,
  onInvalid: () => Error,
): Promise<void> {
  if (!expectedHash) return;
  if (!constantTimeEqual(await sha256(utf8Encode(request.headers.get(headerName) ?? "")), await expectedHash)) {
    throw onInvalid();
  }
}

export function createIsolateCache<E, P extends { readonly fingerprint: string }, C>(
  parse: (env: E) => Promise<P>,
  build: (parsed: P) => Promise<C>,
): (env: E) => Promise<C> {
  let cached: { fingerprint: string; value: C } | undefined;
  return async (env: E) => {
    const parsed = await parse(env);
    if (cached?.fingerprint === parsed.fingerprint) return cached.value;
    const value = await build(parsed);
    if (cached?.fingerprint === parsed.fingerprint) return cached.value;
    cached = { fingerprint: parsed.fingerprint, value };
    return value;
  };
}

export async function parseEdgeBaseAuth(opts: {
  teamId?: string; sealKeysRaw?: string; activeSealKid?: string; attestMode?: string;
  registerSecret?: string; allowSandboxRaw?: string; missingError: string; teamIdError: string;
}) {
  if (!opts.teamId || !opts.sealKeysRaw) throw new TypeError(opts.missingError);
  if (!/^[A-Z0-9]{10}$/.test(opts.teamId)) throw new TypeError(opts.teamIdError);
  const attestMode = opts.attestMode ?? "strict";
  if (attestMode !== "strict" && attestMode !== "secret") throw new TypeError("invalid_attest_mode");
  if (attestMode === "secret" && !opts.registerSecret) throw new TypeError("missing_register_secret");
  const allowSandbox = parseBoolFlag(opts.allowSandboxRaw, false, "invalid_sandbox_setting");
  const [sealDigest, secretDigest] = await Promise.all([
    sha256(utf8Encode(opts.sealKeysRaw)).then(hexEncode),
    attestMode === "secret" ? sha256(utf8Encode(opts.registerSecret!)).then(hexEncode) : Promise.resolve(""),
  ]);
  return {
    teamId: opts.teamId, sealKeysRaw: opts.sealKeysRaw, activeSealKid: opts.activeSealKid,
    attestMode: attestMode as "strict" | "secret", registerSecret: opts.registerSecret,
    allowSandbox, sealDigest, secretDigest,
  };
}

export async function issueEdgeChallengeResponse(
  store: Pick<BaseAttestStateStore, "issueChallenge">, now: () => number, challengeTtl: number,
): Promise<Response> {
  const challenge = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const issued = now();
  const expiresAt = issued + challengeTtl;
  await store.issueChallenge({ challenge, expiresAt, now: issued });
  return jsonResponse({ challenge, expiresAt });
}

export function createEdgeFetch<R extends string, C extends string, Ctx>(opts: {
  routes: ReadonlyMap<string, R>;
  unknownRoute: R;
  internalCode: C;
  isError: (err: unknown) => err is EdgeHttpError<C>;
  dispatch: (request: Request, route: R, ctx: Ctx) => Promise<Response>;
  log?: (event: { event: R; status: number; code?: C }) => void;
}) {
  return async (request: Request, ctx: Ctx): Promise<Response> => {
    const event = opts.routes.get(new URL(request.url).pathname) ?? opts.unknownRoute;
    let response: Response;
    let code: C | undefined;
    try { response = await opts.dispatch(request, event, ctx); } catch (err) {
      const f = opts.isError(err) ? err : new EdgeHttpError(500, opts.internalCode);
      code = f.code;
      response = jsonResponse(
        { ok: false, code, ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) },
        f.status, f.retryAfterMs,
      );
    }
    try { opts.log?.({ event, status: response.status, ...(code ? { code } : {}) }); } catch { /* observer */ }
    return response;
  };
}
