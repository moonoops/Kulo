export type RelayErrorCode =
  | "invalid_request" | "not_found" | "method_not_allowed" | "payload_too_large"
  | "invalid_challenge" | "invalid_attestation" | "invalid_assertion" | "sandbox_disabled"
  | "invalid_register_secret" | "key_already_attested" | "unknown_key"
  | "key_scope_mismatch" | "stale_assertion_counter" | "rate_limited"
  | "invalid_relay_token" | "relay_token_expired" | "relay_token_revoked"
  | "apns_circuit_open" | "apns_transport_error" | "internal_error";

export class RelayError extends Error {
  constructor(readonly status: number, readonly code: RelayErrorCode, readonly retryAfterMs?: number) {
    super(code);
  }
}
