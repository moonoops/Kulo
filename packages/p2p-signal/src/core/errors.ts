// SPDX-License-Identifier: Apache-2.0

export type SignalErrorCode =
  | "invalid_request"
  | "not_found"
  | "method_not_allowed"
  | "payload_too_large"
  | "upgrade_required"
  | "invalid_challenge"
  | "invalid_attestation"
  | "invalid_assertion"
  | "invalid_play_integrity"
  | "invalid_voucher"
  | "invalid_hub_proof"
  | "invalid_revoke_signature"
  | "sandbox_disabled"
  | "invalid_register_secret"
  | "key_already_attested"
  | "unknown_key"
  | "key_scope_mismatch"
  | "stale_assertion_counter"
  | "rate_limited"
  | "invalid_signal_token"
  | "invalid_pairing_token"
  | "token_expired"
  | "grant_revoked"
  | "pairing_session_not_found"
  | "pairing_session_expired"
  | "pairing_slot_taken"
  | "invalid_invite_proof"
  | "signal_unavailable"
  | "internal_error";

export class SignalError extends Error {
  constructor(readonly status: number, readonly code: SignalErrorCode, readonly retryAfterMs?: number) {
    super(code);
  }
}

export const WS_CLOSE_BINARY_NOT_ALLOWED = 1003;
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
export const WS_CLOSE_TOKEN_EXPIRED = 4001;
export const WS_CLOSE_RATE_LIMITED = 4002;
export const WS_CLOSE_GRANT_REVOKED = 4003;
export const WS_CLOSE_SESSION_REPLACED = 4004;
export const WS_CLOSE_ROOM_FULL = 4005;
export const WS_CLOSE_PAIRING_EXPIRED = 4006;
export const WS_CLOSE_INVALID_FRAME = 4007;
export const WS_CLOSE_STALE_CLUSTER_EPOCH = 4010;
