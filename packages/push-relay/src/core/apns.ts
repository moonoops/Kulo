// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import type { PushRelayAttestRequest, PushRelaySendResponse } from "./schema.js";

export interface ApnsJwtProvider {
  getToken(nowMs?: number): Promise<string>;
  invalidate(teamId: string, keyId: string, expectedToken?: string): Promise<void> | void;
}
export interface ApnsJwtSigner { readonly teamId: string; readonly keyId: string; sign(nowMs?: number): Promise<string> }
export interface ApnsTransportInput {
  /** Local deadline check after a connection wait. Never serialized. */
  canSend?(): boolean;
  env: PushRelayAttestRequest["env"]; apnsToken: string; headers: Record<string, string>; payload: object; jwt: string;
}
export interface ApnsTransport { send(input: ApnsTransportInput): Promise<PushRelaySendResponse> }
export const checkJwtTime = (nowMs: number): void => {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
};
function parseApnsKeyDer(pem: string): Uint8Array<ArrayBuffer> {
  const m = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PRIVATE KEY-----$/.exec(pem.replaceAll("\\n", "\n").trim());
  if (!m) throw new TypeError("invalid_apns_signing_key");
  return E.base64Decode(m[1]!.replace(/\s/g, ""));
}
export const computeApnsKeyFingerprint = async (pem: string): Promise<string> =>
  E.hexEncode((await E.sha256(parseApnsKeyDer(pem))).subarray(0, 8));

export async function createApnsJwtSigner(opts: { teamId: string; keyId: string; privateKeyPem: string }): Promise<ApnsJwtSigner> {
  const { teamId, keyId } = opts;
  if (![teamId, keyId].every(id => /^[A-Z0-9]{10}$/.test(id))) throw new TypeError("invalid_apns_identity");
  const key = await crypto.subtle.importKey("pkcs8", parseApnsKeyDer(opts.privateKeyPem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const enc = (v: object) => E.base64UrlEncode(E.utf8Encode(JSON.stringify(v)));
  const header = enc({ alg: "ES256", kid: keyId });
  return {
    teamId, keyId,
    async sign(nowMs = Date.now()) {
      checkJwtTime(nowMs);
      const input = `${header}.${enc({ iss: teamId, iat: Math.floor(nowMs / 1000) })}`;
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, E.utf8Encode(input));
      return `${input}.${E.base64UrlEncode(new Uint8Array(sig))}`;
    },
  };
}
export async function createApnsJwtProvider(opts: { teamId: string; keyId: string; privateKeyPem: string }): Promise<ApnsJwtProvider> {
  const signer = await createApnsJwtSigner(opts);
  const { teamId, keyId } = signer;
  let entry: { issuedAt: number; promise: Promise<string>; token?: string } | undefined;
  return {
    getToken(nowMs = Date.now()) {
      checkJwtTime(nowMs);
      if (entry && nowMs >= entry.issuedAt && nowMs < entry.issuedAt + 50 * 60_000) return entry.promise;
      const promise = signer.sign(nowMs).then(token => {
        if (entry?.promise === promise) entry.token = token;
        return token;
      }).catch(err => {
        if (entry?.promise === promise) entry = undefined;
        throw err;
      });
      entry = { issuedAt: nowMs, promise };
      return promise;
    },
    invalidate(team, kid, expected) {
      if (team === teamId && kid === keyId && (expected === undefined || entry?.token === expected)) entry = undefined;
    },
  };
}
const APNS_REASONS = new Set([
  "BadCertificate", "BadCertificateEnvironment", "BadCollapseId", "BadDeviceToken", "BadEnvironmentKeyIdInToken",
  "BadExpirationDate", "BadMessageId", "BadPath", "BadPriority", "BadTopic", "DeviceTokenNotForTopic",
  "DuplicateHeaders", "ExpiredProviderToken", "ExpiredToken", "Forbidden", "IdleTimeout", "InternalServerError",
  "InvalidProviderToken", "InvalidPushType", "MethodNotAllowed", "MissingDeviceToken", "MissingProviderToken",
  "MissingTopic", "PayloadEmpty", "PayloadTooLarge", "ServiceUnavailable", "Shutdown", "TooManyProviderTokenUpdates",
  "TooManyRequests", "TopicDisallowed", "Unregistered", "UnrelatedKeyIdInToken",
]);
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function parseApnsResponse(status: number, headers: Headers, body: string, nowMs = Date.now()): PushRelaySendResponse {
  const reply: PushRelaySendResponse = { ok: status === 200, status };
  const id = headers.get("apns-id");
  if (id && UUID_RE.test(id)) reply.apnsId = id;
  if (!reply.ok) {
    let err: { reason?: unknown; timestamp?: unknown } | null = null;
    try { err = JSON.parse(body); } catch { /* non-JSON */ }
    reply.reason = typeof err?.reason === "string" && APNS_REASONS.has(err.reason) ? err.reason : "ApnsRejected";
    if (status === 410 && typeof err?.timestamp === "number" && Number.isSafeInteger(err.timestamp) && err.timestamp >= 0) {
      reply.timestamp = err.timestamp;
    }
  }
  const retry = headers.get("retry-after");
  if (retry !== null) {
    const delay = /^\d+(?:\.\d+)?$/.test(retry) ? Math.ceil(Number(retry) * 1000)
      : /GMT$/.test(retry) ? Math.max(0, Date.parse(retry) - nowMs) : NaN;
    if (Number.isSafeInteger(delay)) reply.retryAfterMs = delay;
  }
  return reply;
}
