# Kulo P2P Signal (`@kulo/p2p-signal`)

Standalone, zero-dependency P2P ICE signaling service for Kulo (`signal.kulo.dev`), licensed under [Apache-2.0](LICENSE) and supporting both **Cloudflare Workers** (SQLite-backed Hibernatable WebSocket Durable Objects) and **Node.js 22**.

This service exchanges short-lived ICE connection setup frames only. It never relays application payloads or media streams.

## Security Model

- **Cryptographic Room Ownership**: Every Hub owns a persistent Ed25519 key pair `(roomPublicKey, roomPrivateKey)`. The room routing key is `roomId = base64url(SHA256(roomPublicKey))`. Issuing signaling grants (`POST /v1/signal/grant`) requires both mobile hardware attestation (Apple App Attest 9-step verification with cached built-in Apple Root CA, or Google Play Integrity 4-factor verification) and a short-lived Ed25519 `hubGrantVoucher` signed by `roomPrivateKey`.
- **Sealed Tokens (`kps1` / `kpp1`)**: AES-256-GCM sealed tokens with pre-imported key ring caching (`production` TTL 90 days; `sandbox` TTL <= 24 hours; pairing TTL 10 minutes).
- **10-Minute Remote Pairing (`POST /v1/pairing/session` & `/v1/pairing/join`)**: Strict IP hourly rate limit (10/hour) and active concurrency limit (<= 2). Pairing rooms store only `joinSecretHash = SHA256(pairingJoinSecret)` and allow at most 1 attested mobile client presenting the matching `inviteProof`. Expired rooms are reclaimed by `alarm()` + `deleteAll()`.
- **Edge Pre-Auth & Hibernation Safety**: WebSocket upgrades (`GET /v1/room/ws`, `GET /v1/pairing/ws`) verify `Authorization: Bearer <token>` and Ed25519 `X-Kulo-Hub-Proof` in Worker edge memory before invoking Durable Objects; Hub WS proof nonce anti-replay is co-located inside `HubSignalRoomDurableObject` (with Hibernation-safe hub attachment retention and zero SQLite writes). Edge `[[ratelimits]]` (`RL_SIGNAL_AUTH_IP`) handle 60s auth buckets without touching DO storage. Connection state (`role`, `roomId`, `deviceId`, `deviceHash`, `grantGeneration`, `roomEpoch`, `clusterEpoch`, `exp`, 30 msg/min window, per-attempt trickle counters) lives in `ws.serializeAttachment()` with zero hot-path SQLite writes.
- **Anti-Relay Hard Locks**: Supports RFC 6455 protocol Ping/Pong (zero DO wakeups and zero 20:1 request billing) alongside legacy plain-text `"ping"` / `"pong"` auto-response, immediate rejection of binary frames (`1003`) and UTF-8 frames > 4096 bytes (`1009`), strict JSON control frame whitelist (`dial_request`, `dial_answer`, `trickle_candidate` <= 16/attempt, `dial_cancel`, `peer_status`, `ice_config`), and `clusterEpoch` split-brain fencing (`4010 stale_cluster_epoch`).

## Configuration

| Variable | Description |
| --- | --- |
| `APPLE_TEAM_ID` | Ten-character Apple Team ID used for App Attest `rpIdHash` binding. |
| `SIGNAL_SEAL_KEYS` | Key ring of 32-byte unpadded Base64URL AES-256-GCM keys (`kid1:<key1>,kid2:<key2>` or flat JSON object). |
| `SIGNAL_ACTIVE_SEAL_KID` | Optional key ID selected for newly sealed tokens during key rotation. |
| `ATTEST_MODE` | `strict` (default, required for production) or `secret` (local/CI only, requires `SIGNAL_REGISTER_SECRET`). |
| `ALLOW_SANDBOX_ATTEST` | `true` or `false` (default `false`; `wrangler.toml` enables `true` for TestFlight/dev rollout with <= 24h sandbox token TTL). |
| `REQUIRE_HUB_WS_PROOF` | Optional `true`/`false` (default `true`); when `true`, Hub WS connections must include a valid, single-use Ed25519 `X-Kulo-Hub-Proof` header. |
| `PLAY_INTEGRITY_CERT_DIGESTS` | Comma-separated SHA-256 signing certificate digests (hex or Base64URL) accepted for Android `io.kulo.app`. |
| `PLAY_INTEGRITY_PUBLIC_KEYS` | Optional JSON JWK set (`ES256`/`RS256`) for verifying signed Play Integrity JWS tokens. |
| `SIGNAL_ICE_SERVERS_JSON` | Optional JSON array of standard `RTCIceServer` objects (`urls`, `username?`, `credential?`, `expiresAt?`). Defaults to Cloudflare public STUN (`stun:stun.cloudflare.com:3478`, `stun:stun.cloudflare.com:53`). |
| `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` | Optional Cloudflare Realtime TURN credentials for lowest-priority on-demand TURN fallback (`POST /v1/signal/turn-credentials`). |
| `CF_TURN_TTL_SECONDS` | Short-lived TURN credential TTL in seconds (`60..3600`, default `900`). |
| `CF_ACCOUNT_ID` / `CF_ANALYTICS_API_TOKEN` | Optional Cloudflare GraphQL Analytics credentials queried by the hourly Cron trigger (`0 * * * *`) to enforce monthly TURN egress guardrails. |
| `TURN_BUDGET_DEGRADE_GB` / `TURN_BUDGET_HARD_STOP_GB` | Monthly TURN egress guard thresholds in decimal GB (defaults: `850` -> `text_only`, `1800` -> `off` / `503 turn_budget_exhausted`). |
| `TURN_GUARD_OVERRIDE_MODE` | Optional manual kill-switch override (`normal`, `text_only`, or `off`). |

## HTTP & WebSocket Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Readiness and attestation mode. |
| `GET /v1/challenge` | Single-use 5-minute attestation challenge. |
| `POST /v1/signal/grant` | Dual-factor mobile hardware proof + Hub Ed25519 `hubGrantVoucher` -> `clientSignalToken` (+ optional `hubSignalToken`). |
| `POST /v1/signal/revoke` | Client self-revocation (`clientSignalToken`) or Hub-signed single-device / `minRoomEpoch` revocation (immediately closes matching WS with `4003`). |
| `POST /v1/signal/turn-credentials` | Authenticated mobile client (`Authorization: Bearer <clientSignalToken>`) requests short-lived Cloudflare Realtime TURN credentials + anti-SSRF sealed `turnTicket` (`kpt1`) + active media policy (`normal`/`text_only`, or `503 turn_budget_exhausted`). |
| `POST /v1/pairing/session` | Hub creates a 10-minute pairing room (`hubId`, `spkiSHA256`, `joinSecretHash`). |
| `DELETE /v1/pairing/session` | Hub cancels an active pairing room (`Authorization: Bearer <hubPairingToken>`). |
| `POST /v1/pairing/join` | Mobile app joins a pairing room with hardware proof + `inviteProof` -> one-time `clientPairingToken`. |
| `GET /v1/room/ws` | Authenticated formal signaling WebSocket (`Authorization: Bearer <kps1>`, optional `X-Kulo-Cluster-Epoch` & `X-Kulo-Hub-Proof`). |
| `GET /v1/pairing/ws` | Authenticated 10-minute pairing WebSocket (`Authorization: Bearer <kpp1>`). |

## Cloudflare Workers Deployment

```sh
npx wrangler secret put APPLE_TEAM_ID
npx wrangler secret put SIGNAL_SEAL_KEYS
npx wrangler deploy
```

## Node.js 22 Local Run

```sh
pnpm --filter @kulo/p2p-signal build
node packages/p2p-signal/dist/node/adapters/node-server.js
```

See also: [Kulo Repository](../../README.md) · [Official Services & Privacy](https://kulo.dev/en/docs/official-services-privacy/)
