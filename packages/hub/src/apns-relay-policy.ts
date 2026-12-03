export const DIRECT_AUTH_FALLBACK_WINDOW_MS = 60_000;

export const INVALID_RELAY_GRANT_REASONS = new Set([
  "invalid_relay_token",
  "relay_token_expired",
  "relay_token_revoked",
  "sandbox_disabled",
]);

const directTopicRejectReasons = new Set(["TopicDisallowed", "DeviceTokenNotForTopic"]);
const directAuthFailureReasons = new Set([
  "InvalidProviderToken",
  "ExpiredProviderToken",
  "MissingProviderToken",
]);
const directConfigErrorReasons = new Set([
  "InvalidProviderToken",
  "ExpiredProviderToken",
  "MissingProviderToken",
]);

export interface DirectFailureCheck {
  ok?: boolean;
  status?: number;
  reason?: string;
}

export interface RelayFailureCheck {
  ok?: boolean;
  status?: number;
  reason?: string;
  uncertain?: boolean;
}

export type DirectFallbackKind = "topic_mismatch" | "provider_auth" | undefined;

export function classifyDirectFallback(result: DirectFailureCheck): DirectFallbackKind {
  if (result.ok) return undefined;
  const reason = result.reason ?? "";
  if ((result.status === 400 || result.status === 403) && directTopicRejectReasons.has(reason)) {
    return "topic_mismatch";
  }
  if ((result.status === 403 && directAuthFailureReasons.has(reason)) || reason === "ProviderCircuitOpen") {
    return "provider_auth";
  }
  return undefined;
}

export function directConfigErrorCode(result: DirectFailureCheck): string | undefined {
  if (result.ok || result.status !== 403 || !result.reason) return undefined;
  return directConfigErrorReasons.has(result.reason) ? result.reason : undefined;
}

export function isInvalidRelayGrantResponse(result: RelayFailureCheck): boolean {
  if (result.ok || result.uncertain || !result.reason) return false;
  if (!INVALID_RELAY_GRANT_REASONS.has(result.reason)) return false;
  return result.status === 401 || (result.status === 403 && result.reason === "sandbox_disabled");
}
