# Kulo Bridge Relay

Kulo Bridge Relay is an optional, minimal, zero-payload-storage reverse HTTPS-to-WebSocket tunnel for Kulo Personal Bridge (`/_bridge/personal/*`). It lets personal cloud agents (such as ChatGPT Dots, Grok Bot, and Meta Muse) reach a Kulo Hub behind NAT without exposing a public IP or home router port.

Distributed under the [Apache-2.0 license](LICENSE), the relay runs independently on **Cloudflare Workers** (Hibernatable WebSocket Durable Objects) or **Node.js 22.24 / Docker** (with SQLite state).

## Security & Privacy Model

- **Strict path isolation**: Only `/b/<routeId>/mcp`, `/b/<routeId>/webhook/<provider>`, and `/b/<routeId>/artifacts/<token>` are forwarded. All other paths (including Hub `/api/*`) are rejected at the relay edge (`403`) and again inside the Hub tunnel client.
- **Ed25519 Hub identity binding**: Each Hub registers with a signed single-use challenge using its Ed25519 keypair. The `routeId` is deterministically derived from `SHA-256(SPKI)`, preventing route hijacking while staying stable across restarts.
- **Bounded payload & zero disk logging**: Request and response bodies are strictly capped at `256 KiB` and never written to disk or logs.
- **Edge-native rate limiting & pre-auth**: Cloudflare deployments attach `[[ratelimits]]` bindings (`RL_BRIDGE_FORWARD`, `RL_BRIDGE_AUTH_IP`, `RL_BRIDGE_WS_IP`) so forwarding and tunnel handshakes incur zero DO rate-limit writes; `/v1/tunnels/ws` verifies the sealed `tunnelToken` in edge memory before evaluating rate limits.
- **Public-safe tier**: Because third-party SaaS apps speak standard HTTPS/JSON to the relay edge, Kulo's Hub client enforces `public_safe` privacy screening (secret & PEM redaction/blocking) on official relay routes. Users who need private end-to-end tunnels without any third-party relay can use their own Cloudflare Tunnel or self-host this image.

## Configuration

| Variable | Description |
| --- | --- |
| `BRIDGE_SEAL_KEYS` | Required 32-byte Base64URL AES-GCM key ring (`k1:<b64url>,k2:<b64url>` or flat JSON). |
| `BRIDGE_ACTIVE_SEAL_KID` | Optional active key ID for issuing new tunnel tokens. |
| `BRIDGE_REGISTER_SECRET` | Optional shared secret required via `X-Kulo-Bridge-Register-Secret` on `/v1/tunnels/register` for private self-hosted deployments. |
| `BRIDGE_FORWARD_TIMEOUT_MS` | Per-request tunnel timeout in milliseconds (default `30000`). |
| `HOST`, `PORT`, `BRIDGE_SQLITE_PATH`, `TRUST_PROXY` | Node 22 adapter settings (defaults: `127.0.0.1`, `8789`, `./bridge-state.sqlite`, `false`). |

## HTTP & WebSocket Interface

| Route | Purpose |
| --- | --- |
| `GET /healthz` | Readiness probe. |
| `POST /v1/tunnels/challenge` | Issues a single-use 5-minute challenge for Hub registration. |
| `POST /v1/tunnels/register` | Verifies Ed25519 challenge signature and issues `{ routeId, tunnelToken, expiresAt }`. |
| `GET /v1/tunnels/ws?routeId=<id>` | Upgrades an authenticated Hub (`X-Kulo-Tunnel-Token`) to the reverse WebSocket tunnel. |
| `ANY /b/<routeId>/<subpath>` | Forwards allowed Personal Bridge subpaths (`mcp`, `webhook/<p>`, `artifacts/<t>`) over the active Hub tunnel. |

## Cloudflare Workers Deployment

```sh
npx wrangler secret put BRIDGE_SEAL_KEYS
npx wrangler deploy
```

## Node.js 22 & Docker

```sh
# Local Node.js 22 run from repository root
pnpm --filter @kulo/bridge-relay build
node packages/bridge-relay/dist/node/adapters/node-server.js

# Or build the standalone container from packages/bridge-relay/
docker build -t kulo-bridge-relay .
```

See also: [Kulo Repository](../../README.md) · [Official Services & Privacy](https://kulo.dev/en/docs/official-services-privacy/)
