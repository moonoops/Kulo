import type { PushRelayAttestRequest, PushRelaySendResponse } from "./schema.js";

export interface ApnsTransportInput {
  env: PushRelayAttestRequest["env"];
  apnsToken: string;
  headers: Record<string, string>;
  payload: object;
  jwt: string;
}

export interface ApnsTransport {
  send(input: ApnsTransportInput): Promise<PushRelaySendResponse>;
}

const reasons = new Set([
  "BadCertificate", "BadCertificateEnvironment", "BadCollapseId", "BadDeviceToken", "BadEnvironmentKeyIdInToken",
  "BadExpirationDate", "BadMessageId", "BadPath", "BadPriority", "BadTopic", "DeviceTokenNotForTopic",
  "DuplicateHeaders", "ExpiredProviderToken", "ExpiredToken", "Forbidden", "IdleTimeout", "InternalServerError",
  "InvalidProviderToken", "InvalidPushType", "MethodNotAllowed", "MissingDeviceToken", "MissingProviderToken",
  "MissingTopic", "PayloadEmpty", "PayloadTooLarge", "ServiceUnavailable", "Shutdown", "TooManyProviderTokenUpdates",
  "TooManyRequests", "TopicDisallowed", "Unregistered", "UnrelatedKeyIdInToken",
]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function parseApnsResponse(status: number, headers: Headers, body: string, nowMs = Date.now()): PushRelaySendResponse {
  const reply: PushRelaySendResponse = { ok: status === 200, status };
  const id = headers.get("apns-id");
  if (id && uuid.test(id)) reply.apnsId = id;
  if (!reply.ok) {
    let error: { reason?: unknown; timestamp?: unknown } | null = null;
    try { error = JSON.parse(body); } catch { /* An upstream may return a non-JSON rejection. */ }
    const reason = error?.reason;
    reply.reason = typeof reason === "string" && reasons.has(reason) ? reason : "ApnsRejected";
    const timestamp = error?.timestamp;
    if (status === 410 && typeof timestamp === "number" && Number.isSafeInteger(timestamp) && timestamp >= 0) {
      reply.timestamp = timestamp;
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
