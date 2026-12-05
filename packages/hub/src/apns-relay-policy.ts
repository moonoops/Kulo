export const INVALID_RELAY_GRANT_REASONS = new Set([
  "invalid_relay_token",
  "relay_token_expired",
  "relay_token_revoked",
  "sandbox_disabled",
]);

export interface RelayFailureCheck {
  ok?: boolean;
  status?: number;
  reason?: string;
  uncertain?: boolean;
}

export function isInvalidRelayGrantResponse(result: RelayFailureCheck): boolean {
  if (result.ok || result.uncertain || !result.reason) return false;
  if (!INVALID_RELAY_GRANT_REASONS.has(result.reason)) return false;
  return result.status === 401 || (result.status === 403 && result.reason === "sandbox_disabled");
}
