# Kulo Push Relay

Kulo Push Relay sends encrypted alerts and background notifications to Apple Push Notification service (APNs). A device first proves its identity with Apple App Attest and receives a sealed, 90-day relay token. Its Hub can then send a notification using that token. The package runs independently on Node.js 22 or Cloudflare Workers and is distributed under the [Apache-2.0 license](LICENSE).

The relay opens each token in memory to obtain its APNs destination. It can see the device token, source address, time, notification type and approximate payload size. The Hub and device hold the message decryption key. The relay accepts only the fixed envelope and generic localized alert templates. The grant's `deviceHash` derives from the App Attest key ID and stays stable across APNs token refreshes. Each push checks revocation and rate-limit state. Persistent state also holds attestation keys and counters and expiring challenges. Keep request bodies, credentials and tokens out of ingress and platform logs.

## Configuration

Both runtimes use the following settings. Supply credentials through your deployment's secret manager.

| Setting | Value |
| --- | --- |
| `APPLE_TEAM_ID` | Ten-character Apple team ID for the app and APNs signing key. |
| `APNS_KEY_ID` | Ten-character Apple APNs signing key ID. The key needs access to the target environment and app topic. |
| `APNS_PRIVATE_KEY_P8` | PKCS#8 P-256 PEM from Apple. The loader accepts literal newlines or escaped `\n`. |
| `RELAY_SEAL_KEYS` | Key ring for sealing grants. Each key is 32 cryptographically random bytes encoded as unpadded Base64URL. Use `kid1:<key1>,kid2:<key2>` or a flat JSON object such as `{"kid1":"<key1>","kid2":"<key2>"}`. Key IDs may contain 1–64 letters, digits, underscores or hyphens. |
| `RELAY_ACTIVE_SEAL_KID` | Optional ID used to issue new grants. Defaults to the first key listed. Every listed key can open its own grants. |
| `ATTEST_MODE` | Defaults to `strict`, required for official deployments. It verifies the Apple certificate chain and device proof for `io.kulo.app` or `io.kulo.app.watchkitapp`. |
| `ALLOW_SANDBOX_ATTEST` | Defaults to `false`. Enable on a development instance to accept the sandbox App Attest environment. |
| `RELAY_REGISTER_SECRET` | Required only for `ATTEST_MODE=secret` on an isolated self-hosted development or CI instance. In that mode a shape-valid registration or renewal also requires the `X-Kulo-Relay-Register-Secret` header. Use separate signing keys, seal keys and state for this instance. Keep the secret on the test harness. |

The v1 strict verifier accepts a single bounded, canonically encoded CBOR extension map after the attested COSE public key, even when the extension data (ED) flag is clear. A set ED flag requires the map. The verifier rejects malformed maps and all other trailing bytes. The certificate nonce covers the complete authenticator data, including the extensions. [Apple's attestation object validation guide](https://developer.apple.com/documentation/devicecheck/attestation-object-validation-guide.md).

## Node.js and Docker

With the required variables exported by your secret manager, run the following from this package directory. The build context contains this package alone.

```sh
docker build -t kulo-push-relay .
docker run -d --name kulo-push-relay \
  -p 127.0.0.1:8080:8080 \
  -v kulo-push-relay-state:/data \
  -e APPLE_TEAM_ID -e APNS_KEY_ID -e APNS_PRIVATE_KEY_P8 -e RELAY_SEAL_KEYS \
  -e RELAY_ACTIVE_SEAL_KID \
  kulo-push-relay
curl --fail http://127.0.0.1:8080/healthz
```

The final image runs as the Node user, uses built-in modules and writes SQLite state under `/data`. Keep the volume across upgrades. Point an HTTPS reverse proxy at the published loopback port. For a standalone Node installation, use Node 22.24.0 or newer in the 22.x line and run these commands from the package directory.

```sh
npm install --include=dev --ignore-scripts
npm run build
node dist/node/adapters/node-server.js
```

| Node setting | Default and behavior |
| --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `8080`. The image listens on `0.0.0.0` inside the container. |
| `RELAY_SQLITE_PATH` | `./relay-state.sqlite` locally, `/data/relay-state.sqlite` in the image. Its parent directory must be writable by the service account. Back up the live database with SQLite's backup facility, or stop the service before copying the volume. |
| `APNS_PRIVATE_KEY_PATH` | Optional path to a mounted PEM secret, for example `/run/secrets/apns.p8`. Node reads the file at startup when `APNS_PRIVATE_KEY_P8` is absent or empty. |
| `TRUST_PROXY` | `false` uses the socket peer for client rate limits. Set `true` only behind a single trusted ingress that overwrites or appends the actual connecting address to `X-Forwarded-For` and blocks direct access. The relay uses the rightmost IP. |
| `APNS_PROXY_URL` | An `http://` or `https://` CONNECT proxy, optionally with URL-encoded Basic credentials. It takes precedence over `HTTPS_PROXY` and `https_proxy`. An explicitly empty `APNS_PROXY_URL` selects a direct connection. SOCKS schemes are rejected. Pass the chosen variable to Docker with `-e`. |

Allow outbound TLS to `api.push.apple.com` and, for sandbox sends, `api.sandbox.push.apple.com`. The Node adapter negotiates HTTP/2, multiplexes requests and reuses the connection until it is idle for three minutes or the peer closes it. A connection failure on port 443 can select port 2197. A stream whose response was lost returns `ApnsDeliveryUnknown`. Replaying that notification could deliver it twice.

## Cloudflare Workers

[wrangler.toml](wrangler.toml) is configured for the official custom domain `push-relay.kulo.dev` (replace it with a hostname in your own Cloudflare zone when self-hosting). The configuration disables `workers.dev` and preview URLs, binds the SQLite-backed Durable Object class `AttestKeyDurableObject` as `ATTEST_STATE` (coordinating attestation keys, challenges, 16-shard revocation lists with 60s isolate caching, and the singleton APNs JWT cache per signing key), attaches edge-native `[[ratelimits]]` bindings (`RL_PUSH_DEVICE`, `RL_PUSH_IP`, `RL_AUTH_IP`) so steady-state `/v1/push` requests incur zero DO writes, and includes the initial migration. `ALLOW_SANDBOX_ATTEST` is set to `"true"` for single-environment TestFlight/dev rollout and can be switched back to `"false"` for broad public release. [Cloudflare custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) and [Durable Object migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/).

From this package directory, supply secrets via Wrangler's interactive prompts or stdin pipes from your secret manager (avoid passing private keys as command-line arguments). Set the active key ID in Wrangler's `[vars]` for a staged rotation.

```sh
npx wrangler secret put APPLE_TEAM_ID
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_PRIVATE_KEY_P8
npx wrangler secret put RELAY_SEAL_KEYS
npx wrangler deploy
```

Check `GET https://<your-hostname>/healthz` for HTTP 200 and `attestMode: "strict"`. The Worker reaches APNs through platform HTTPS fetch.

## Key rotation

1. Generate a fresh 32-byte seal key and a fresh key ID. Back up both keys in the secret manager. Pin `RELAY_ACTIVE_SEAL_KID` to the old ID.
2. Roll out a ring containing both keys to every instance. Once all readers accept the new ID, switch `RELAY_ACTIVE_SEAL_KID` to it to start issuing new grants. Both generations can be served during this rollout.
3. Retain the old key for at least 90 days after the **last issuance under that key**, including any rollback. Remove it after those grants expire. Removing a compromised key sooner invalidates its outstanding grants and requires affected devices to register or renew.

## HTTP interface

| Request | Result |
| --- | --- |
| `GET /healthz` | Readiness and configured attestation mode. |
| `GET /v1/challenge` | Single-use registration challenge and Unix expiry in milliseconds. |
| `POST /v1/register/attest` | Initial device proof. Returns `relayToken`, `expiresAt` and `grantGeneration`. |
| `POST /v1/register/assert` | Renewal using a fresh challenge and increasing App Attest signature counter. |
| `POST /v1/push` | Accepts `e2ee_alert` or `e2ee_background`. Returns Apple's acceptance or rejection, including its request ID, 410 timestamp in milliseconds and retry delay when supplied. |
| `POST /v1/revoke` | Revokes the grant named by `relayToken`. |

Final APNs JSON is limited to 4096 UTF-8 bytes, including the generic template and all metadata. Encrypted content including the authentication tag is limited to 2700 bytes. Use `GET /healthz` for container health and an attested test device to check end-to-end delivery.

See also: [Kulo Repository](../../README.md) · [Official Services & Privacy](https://kulo.dev/en/docs/official-services-privacy/)
