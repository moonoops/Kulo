// SPDX-License-Identifier: Apache-2.0
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import workerDefault, { createCloudflareSignalWorkerHandler } from "../src/adapters/cloudflare-worker.js";
import { createNodeP2pSignalServer, NodeSignalRoomBroker } from "../src/adapters/node-server.js";
import { NodeSqliteSignalStore } from "../src/adapters/node-sqlite-store.js";
import {
  APPLE_APP_ATTEST_ROOT_PEM, buildPairingAttestClientData, buildSignalAttestClientData,
  computePairingJoinSecretHash, createConfiguredSignalHandler, deriveSignalDeviceHash,
  PAIRING_SESSION_TTL_MS, PRODUCTION_SIGNAL_TOKEN_TTL_MS, resolveIceConfig, SANDBOX_SIGNAL_TOKEN_TTL_MS,
  SIGNAL_ACTIVE_WINDOW_MS, unsealSignalToken, parseSealKeyRing,
  type SignalSocketAttachment,
} from "../src/index.js";
import {
  createAppleAssertion, createAppleAttestation, createAppleDevice, createAttestAuthority,
  createHubRoomIdentity, createMockCfEnvironment, createPlayIntegritySigner,
  DEV_SECRET, extractMockClientSocket, NOW, SAMPLE_SPKI, SEAL_SETTING, TEAM,
  type MockCfWebSocket,
} from "./signal-fixtures.js";

async function jsonReq(handler: (req: Request) => Promise<Response>, path: string, opts: {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  ip?: string;
} = {}) {
  const headers = new Headers(opts.headers);
  if (opts.ip) headers.set("cf-connecting-ip", opts.ip);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  const resp = await handler(new Request("https://signal.kulo.dev" + path, {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  }));
  return { status: resp.status, headers: resp.headers, body: await resp.json() as Record<string, unknown> };
}

async function wsConnect(handler: (req: Request) => Promise<Response>, path: string, opts: {
  token?: string;
  clusterEpoch?: number;
  hubProof?: string;
} = {}) {
  const headers = new Headers({ upgrade: "websocket" });
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.clusterEpoch !== undefined) headers.set("x-kulo-cluster-epoch", String(opts.clusterEpoch));
  if (opts.hubProof) headers.set("x-kulo-hub-proof", opts.hubProof);
  return handler(new Request("https://signal.kulo.dev" + path, { method: "GET", headers }));
}

function sendFromClient(shard: ReturnType<ReturnType<typeof createMockCfEnvironment>["getRoomShard"]>, clientWs: MockCfWebSocket, msg: string | ArrayBuffer) {
  return shard.actor.webSocketMessage(clientWs.peer!, msg);
}

describe("Ed25519 room ownership + dual-factor hardware attestation", () => {
  it("pins Apple App Attestation Root CA fingerprint and completes dual-factor Apple App Attest grant + assertion renewal", async () => {
    const rootCert = new X509Certificate(APPLE_APP_ATTEST_ROOT_PEM);
    expect(rootCert.fingerprint256.replaceAll(":", "").toLowerCase())
      .toBe("1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932");

    let clock = NOW;
    const authority = createAttestAuthority();
    const device = createAppleDevice();
    const hub = await createHubRoomIdentity();
    const mock = createMockCfEnvironment({ now: () => clock });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, {
      now: () => clock,
      trustedRoots: [authority.root],
    });

    const health = await jsonReq(handler, "/healthz");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true, attestMode: "strict", ready: true });

    // 1. Initial App Attest attestation + Ed25519 hubGrantVoucher
    const ch1 = (await jsonReq(handler, "/v1/challenge", { ip: "198.51.100.1" })).body.challenge as string;
    const voucherExp = clock + 5 * 60_000;
    const clientData1 = buildSignalAttestClientData({
      challenge: ch1, roomId: hub.roomId, deviceId: "device-0011223344556677",
      env: "production", platform: "ios", bundleId: "io.kulo.app",
    });
    const grant1 = await jsonReq(handler, "/v1/signal/grant", {
      ip: "198.51.100.1",
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: device.keyId,
        attestationObject: createAppleAttestation(authority, device, { env: "production", bundleId: "io.kulo.app", clientData: clientData1 }),
        challenge: ch1,
        env: "production",
        roomId: hub.roomId,
        roomPublicKey: hub.roomPublicKey,
        hubId: "hub-alpha",
        deviceId: "device-0011223344556677",
        spkiSHA256: SAMPLE_SPKI,
        roomEpoch: 1,
        voucherExp,
        hubGrantVoucher: hub.signVoucher({
          roomId: hub.roomId, hubId: "hub-alpha", deviceId: "device-0011223344556677",
          spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
        }),
      },
    });
    expect(grant1.status).toBe(200);
    expect(grant1.body.grantGeneration).toBe(1);
    expect(grant1.body.expiresAt).toBe(clock + PRODUCTION_SIGNAL_TOKEN_TTL_MS);
    expect(grant1.body.clientSignalToken).toMatch(/^kps1\.k1\./);
    expect(grant1.body.hubSignalToken).toMatch(/^kps1\.k1\./);

    // 2. Renewal via App Attest assertion with monotonic signCount (raw P1363)
    const ch2 = (await jsonReq(handler, "/v1/challenge", { ip: "198.51.100.1" })).body.challenge as string;
    const clientData2 = buildSignalAttestClientData({
      challenge: ch2, roomId: hub.roomId, deviceId: "device-0011223344556677",
      env: "production", platform: "ios", bundleId: "io.kulo.app",
    });
    const grant2 = await jsonReq(handler, "/v1/signal/grant", {
      ip: "198.51.100.1",
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: device.keyId,
        assertion: createAppleAssertion(device, { bundleId: "io.kulo.app", clientData: clientData2, count: 1, raw: true }),
        challenge: ch2,
        env: "production",
        roomId: hub.roomId,
        roomPublicKey: hub.roomPublicKey,
        hubId: "hub-alpha",
        deviceId: "device-0011223344556677",
        spkiSHA256: SAMPLE_SPKI,
        roomEpoch: 1,
        voucherExp,
        includeHubToken: false,
        hubGrantVoucher: hub.signVoucher({
          roomId: hub.roomId, hubId: "hub-alpha", deviceId: "device-0011223344556677",
          spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
        }),
      },
    });
    expect(grant2.status).toBe(200);
    expect(grant2.body.grantGeneration).toBe(2);
    expect(grant2.body.hubSignalToken).toBeUndefined();

    // 3. Stale assertion counter rejected (409)
    const ch3 = (await jsonReq(handler, "/v1/challenge", { ip: "198.51.100.1" })).body.challenge as string;
    const clientData3 = buildSignalAttestClientData({
      challenge: ch3, roomId: hub.roomId, deviceId: "device-0011223344556677",
      env: "production", platform: "ios", bundleId: "io.kulo.app",
    });
    const stale = await jsonReq(handler, "/v1/signal/grant", {
      ip: "198.51.100.1",
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: device.keyId,
        assertion: createAppleAssertion(device, { bundleId: "io.kulo.app", clientData: clientData3, count: 1 }),
        challenge: ch3,
        env: "production",
        roomId: hub.roomId,
        roomPublicKey: hub.roomPublicKey,
        hubId: "hub-alpha",
        deviceId: "device-0011223344556677",
        spkiSHA256: SAMPLE_SPKI,
        roomEpoch: 1,
        voucherExp,
        hubGrantVoucher: hub.signVoucher({
          roomId: hub.roomId, hubId: "hub-alpha", deviceId: "device-0011223344556677",
          spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
        }),
      },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("stale_assertion_counter");
  });

  it("blocks room hijacking by a different Ed25519 key, tampered voucher fields, expired vouchers, and enforces <= 24h sandbox TTL", async () => {
    const clock = NOW;
    const authority = createAttestAuthority();
    const attackerDevice = createAppleDevice();
    const victimHub = await createHubRoomIdentity();
    const attackerHub = await createHubRoomIdentity();
    const mock = createMockCfEnvironment({ now: () => clock });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, {
      now: () => clock,
      trustedRoots: [authority.root],
    });

    const voucherExp = clock + 5 * 60_000;
    const attemptGrant = async (patch: Record<string, unknown>) => {
      const ch = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
      const targetRoomId = (patch.roomId as string | undefined) ?? victimHub.roomId;
      const env = (patch.env as "production" | "sandbox" | undefined) ?? "production";
      const clientData = buildSignalAttestClientData({
        challenge: ch, roomId: targetRoomId, deviceId: "device-1111111111111111",
        env, platform: "ios", bundleId: "io.kulo.app",
      });
      return jsonReq(handler, "/v1/signal/grant", {
        body: {
          attestPlatform: "apple_app_attest",
          platform: "ios",
          bundleId: "io.kulo.app",
          keyId: attackerDevice.keyId,
          attestationObject: createAppleAttestation(authority, attackerDevice, { env, bundleId: "io.kulo.app", clientData }),
          challenge: ch,
          env,
          roomId: victimHub.roomId,
          roomPublicKey: victimHub.roomPublicKey,
          hubId: "hub-victim",
          deviceId: "device-1111111111111111",
          spkiSHA256: SAMPLE_SPKI,
          roomEpoch: 1,
          voucherExp,
          hubGrantVoucher: victimHub.signVoucher({
            roomId: victimHub.roomId, hubId: "hub-victim", deviceId: "device-1111111111111111",
            spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
          }),
          ...patch,
        },
      });
    };

    // Attacker tries to claim victim's roomId with attacker's key pair
    const hijack1 = await attemptGrant({
      roomPublicKey: attackerHub.roomPublicKey,
      hubGrantVoucher: attackerHub.signVoucher({
        roomId: victimHub.roomId, hubId: "hub-victim", deviceId: "device-1111111111111111",
        spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
      }),
    });
    expect(hijack1.status).toBe(401);
    expect(hijack1.body.code).toBe("invalid_voucher");

    // Attacker tries signing with attacker key while submitting victim roomPublicKey
    const hijack2 = await attemptGrant({
      hubGrantVoucher: attackerHub.signVoucher({
        roomId: victimHub.roomId, hubId: "hub-victim", deviceId: "device-1111111111111111",
        spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
      }),
    });
    expect(hijack2.status).toBe(401);
    expect(hijack2.body.code).toBe("invalid_voucher");

    // Tampered spkiSHA256 or expired voucherExp
    expect((await attemptGrant({ spkiSHA256: "cd".repeat(32) })).body.code).toBe("invalid_voucher");
    expect((await attemptGrant({
      voucherExp: clock - 1,
      hubGrantVoucher: victimHub.signVoucher({
        roomId: victimHub.roomId, hubId: "hub-victim", deviceId: "device-1111111111111111",
        spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp: clock - 1,
      }),
    })).body.code).toBe("invalid_voucher");

    // Sandbox token TTL strictly <= 24 hours
    const sandboxGrant = await attemptGrant({ env: "sandbox" });
    expect(sandboxGrant.status).toBe(200);
    expect(sandboxGrant.body.expiresAt).toBe(clock + SANDBOX_SIGNAL_TOKEN_TTL_MS);
    const ring = await parseSealKeyRing(SEAL_SETTING);
    const unsealed = await unsealSignalToken(ring, sandboxGrant.body.clientSignalToken as string, clock);
    expect(unsealed.env).toBe("sandbox");
    expect(unsealed.exp - unsealed.iat).toBe(SANDBOX_SIGNAL_TOKEN_TTL_MS);

    // Disabling ALLOW_SANDBOX_ATTEST blocks sandbox tokens at edge BEFORE waking DO
    const prodOnlyHandler = await createCloudflareSignalWorkerHandler({
      ...mock.env,
      ALLOW_SANDBOX_ATTEST: "false",
    }, { now: () => clock, trustedRoots: [authority.root] });
    mock.roomVisits.length = 0;
    const blockedWs = await wsConnect(prodOnlyHandler, "/v1/room/ws", {
      token: sandboxGrant.body.clientSignalToken as string,
    });
    expect(blockedWs.status).toBe(403);
    expect(await blockedWs.json()).toEqual({ ok: false, code: "sandbox_disabled" });
    expect(mock.roomVisits).toEqual([]);
  });

  it("verifies Google Play Integrity 4-factor verdicts (PLAY_RECOGNIZED, packageName, nonce, cert digest, MEETS_DEVICE_INTEGRITY)", async () => {
    const clock = NOW;
    const pi = createPlayIntegritySigner();
    const hub = await createHubRoomIdentity();
    const mock = createMockCfEnvironment({
      now: () => clock,
      env: {
        PLAY_INTEGRITY_CERT_DIGESTS: pi.certDigestHex,
        PLAY_INTEGRITY_PUBLIC_KEYS: JSON.stringify({ keys: [pi.publicJwk] }),
      },
    });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });
    const voucherExp = clock + 5 * 60_000;

    const runAndroidGrant = async (overrides?: Record<string, unknown>) => {
      const ch = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
      const integrityToken = pi.buildValidSignalToken({
        challenge: ch, roomId: hub.roomId, deviceId: "device-android0001", env: "production", now: clock, overrides,
      });
      return jsonReq(handler, "/v1/signal/grant", {
        body: {
          attestPlatform: "google_play_integrity",
          platform: "android",
          bundleId: "io.kulo.app",
          keyId: "android-install-key-0123456789abcdef",
          integrityToken,
          challenge: ch,
          env: "production",
          roomId: hub.roomId,
          roomPublicKey: hub.roomPublicKey,
          hubId: "hub-alpha",
          deviceId: "device-android0001",
          spkiSHA256: SAMPLE_SPKI,
          roomEpoch: 1,
          voucherExp,
          hubGrantVoucher: hub.signVoucher({
            roomId: hub.roomId, hubId: "hub-alpha", deviceId: "device-android0001",
            spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
          }),
        },
      });
    };

    const ok = await runAndroidGrant();
    expect(ok.status).toBe(200);
    expect(ok.body.grantGeneration).toBe(1);

    // Reject missing MEETS_DEVICE_INTEGRITY
    const weakDevice = await runAndroidGrant({ deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_BASIC_INTEGRITY"] } });
    expect(weakDevice.status).toBe(401);
    expect(weakDevice.body.code).toBe("invalid_play_integrity");

    // Reject unrecognized app
    const unrec = await runAndroidGrant({
      appIntegrity: {
        appRecognitionVerdict: "UNRECOGNIZED_VERSION",
        packageName: "io.kulo.app",
        certificateSha256Digests: [pi.certDigestB64Url],
      },
    });
    expect(unrec.status).toBe(401);

    // Reject wrong signing certificate digest
    const badCert = await runAndroidGrant({
      appIntegrity: {
        appRecognitionVerdict: "PLAY_RECOGNIZED",
        packageName: "io.kulo.app",
        certificateSha256Digests: [Buffer.alloc(32, 0x99).toString("base64url")],
      },
    });
    expect(badCert.status).toBe(401);
  });
});

describe("10-minute remote pairing room (anti-squatting, IP limits, alarm cleanup)", () => {
  it("enforces joinSecretHash preimage verification, 1-client slot, IP concurrency/hourly limits, and alarm deleteAll()", async () => {
    let clock = NOW;
    const authority = createAttestAuthority();
    const attacker = createAppleDevice();
    const legitimate = createAppleDevice();
    const mock = createMockCfEnvironment({ now: () => clock });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, {
      now: () => clock,
      trustedRoots: [authority.root],
    });

    const pairingSecret = "secret-qr-preimage-128bit-xyz001";
    const joinSecretHash = await computePairingJoinSecretHash(pairingSecret);

    // Create pairing session -> exact 10-minute TTL & Cloudflare STUN default
    const sess1 = await jsonReq(handler, "/v1/pairing/session", {
      ip: "203.0.113.10",
      body: { hubId: "hub-home", spkiSHA256: SAMPLE_SPKI, joinSecretHash },
    });
    expect(sess1.status).toBe(200);
    expect(sess1.body.expiresAt).toBe(clock + PAIRING_SESSION_TTL_MS);
    expect(sess1.body.iceServers).toEqual([{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] }]);
    const sessionId = sess1.body.sessionId as string;
    const hubPairingToken = sess1.body.hubPairingToken as string;

    // 2nd concurrent session succeeds, 3rd concurrent from same IP blocked (<= 2 concurrent)
    const sess2 = await jsonReq(handler, "/v1/pairing/session", {
      ip: "203.0.113.10",
      body: { hubId: "hub-home", spkiSHA256: SAMPLE_SPKI, joinSecretHash },
    });
    expect(sess2.status).toBe(200);
    const sess3 = await jsonReq(handler, "/v1/pairing/session", {
      ip: "203.0.113.10",
      body: { hubId: "hub-home", spkiSHA256: SAMPLE_SPKI, joinSecretHash },
    });
    expect(sess3.status).toBe(429);
    expect(sess3.body.code).toBe("rate_limited");

    // Cancelling sess2 frees concurrency slot and clears storage via deleteAll()
    const del2 = await jsonReq(handler, "/v1/pairing/session", {
      method: "DELETE",
      headers: { authorization: `Bearer ${sess2.body.hubPairingToken as string}` },
    });
    expect(del2.status).toBe(200);
    expect(mock.getRoomShard(`pair:${sess2.body.sessionId as string}`).storage.deleteAllCount).toBe(1);

    // Attacker tries to squat sessionId with wrong inviteProof -> 403, slot remains open
    const chBad = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
    const badClientData = buildPairingAttestClientData({
      challenge: chBad, sessionId, env: "production", platform: "ios", bundleId: "io.kulo.app",
    });
    const squat = await jsonReq(handler, "/v1/pairing/join", {
      body: {
        sessionId,
        inviteProof: "wrong-secret-guess-00000000000000",
        challenge: chBad,
        env: "production",
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: attacker.keyId,
        attestationObject: createAppleAttestation(authority, attacker, { env: "production", bundleId: "io.kulo.app", clientData: badClientData }),
      },
    });
    expect(squat.status).toBe(403);
    expect(squat.body.code).toBe("invalid_invite_proof");

    // Legitimate phone joins with matching inviteProof -> 200
    const chOk = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
    const okClientData = buildPairingAttestClientData({
      challenge: chOk, sessionId, env: "production", platform: "ios", bundleId: "io.kulo.app",
    });
    const joined = await jsonReq(handler, "/v1/pairing/join", {
      body: {
        sessionId,
        inviteProof: pairingSecret,
        challenge: chOk,
        env: "production",
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: legitimate.keyId,
        attestationObject: createAppleAttestation(authority, legitimate, { env: "production", bundleId: "io.kulo.app", clientData: okClientData }),
      },
    });
    expect(joined.status).toBe(200);
    const clientPairingToken = joined.body.clientPairingToken as string;

    // Second join attempt (even with valid secret!) -> 409 pairing_slot_taken
    const chSecond = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
    const secondClientData = buildPairingAttestClientData({
      challenge: chSecond, sessionId, env: "production", platform: "ios", bundleId: "io.kulo.app",
    });
    const secondJoin = await jsonReq(handler, "/v1/pairing/join", {
      body: {
        sessionId,
        inviteProof: pairingSecret,
        challenge: chSecond,
        env: "production",
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: attacker.keyId,
        assertion: createAppleAssertion(attacker, { bundleId: "io.kulo.app", clientData: secondClientData, count: 1 }),
      },
    });
    expect(secondJoin.status).toBe(409);
    expect(secondJoin.body.code).toBe("pairing_slot_taken");

    // Both connect via /v1/pairing/ws (and kpp1 is rejected on /v1/room/ws)
    expect((await wsConnect(handler, "/v1/room/ws", { token: hubPairingToken })).status).toBe(401);
    const hubWs = extractMockClientSocket(await wsConnect(handler, "/v1/pairing/ws", { token: hubPairingToken }));
    const clientWs = extractMockClientSocket(await wsConnect(handler, "/v1/pairing/ws", { token: clientPairingToken }));
    const pairShard = mock.getRoomShard(`pair:${sessionId}`);
    await sendFromClient(pairShard, clientWs, JSON.stringify({
      type: "dial_request", attemptId: "pair-1", ufrag: "u1", pwd: "p1", candidates: ["candidate:1 1 udp 1 1.2.3.4 4000 typ srflx"],
    }));
    expect(hubWs.received.some(m => JSON.parse(m).type === "dial_request")).toBe(true);

    // Advance 10 minutes -> alarm() closes sockets (4006) and deletes all storage
    clock += PAIRING_SESSION_TTL_MS;
    await pairShard.actor.alarm();
    expect(hubWs.closeCode).toBe(4006);
    expect(clientWs.closeCode).toBe(4006);
    expect(pairShard.storage.deleteAllCount).toBe(1);
    expect(pairShard.storage.entries.size).toBe(0);

    // Verify per-IP hourly limit of 10/hour on a fresh IP (cancelling each session so concurrency never blocks)
    for (let i = 0; i < 10; i++) {
      const res = await jsonReq(handler, "/v1/pairing/session", {
        ip: "203.0.113.99",
        body: { hubId: "hub-home", spkiSHA256: SAMPLE_SPKI, joinSecretHash },
      });
      expect(res.status).toBe(200);
      await jsonReq(handler, "/v1/pairing/session", {
        method: "DELETE",
        headers: { authorization: `Bearer ${res.body.hubPairingToken as string}` },
      });
    }
    const eleventh = await jsonReq(handler, "/v1/pairing/session", {
      ip: "203.0.113.99",
      body: { hubId: "hub-home", spkiSHA256: SAMPLE_SPKI, joinSecretHash },
    });
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.code).toBe("rate_limited");
  });
});

describe("Hibernation anti-amnesia, multi-device revocation, clusterEpoch 4010, and anti-relay hard locks", () => {
  async function issueSecretGrant(
    handler: (req: Request) => Promise<Response>,
    hub: Awaited<ReturnType<typeof createHubRoomIdentity>>,
    deviceId: string,
    keyId: string,
    clock: number,
    roomEpoch = 1,
  ) {
    const ch = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
    const voucherExp = clock + 5 * 60_000;
    const res = await jsonReq(handler, "/v1/signal/grant", {
      headers: { "x-kulo-signal-register-secret": DEV_SECRET },
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId,
        attestationObject: "AA",
        challenge: ch,
        env: "production",
        roomId: hub.roomId,
        roomPublicKey: hub.roomPublicKey,
        hubId: "hub-primary",
        deviceId,
        spkiSHA256: SAMPLE_SPKI,
        roomEpoch,
        voucherExp,
        hubGrantVoucher: hub.signVoucher({
          roomId: hub.roomId, hubId: "hub-primary", deviceId, spkiSHA256: SAMPLE_SPKI, roomEpoch, voucherExp,
        }),
      },
    });
    expect(res.status).toBe(200);
    return res.body as { clientSignalToken: string; hubSignalToken: string; grantGeneration: number; expiresAt: number };
  }

  it("supports multi-device independent revocation + epoch bump, clusterEpoch 4010 fencing, and edge pre-auth", async () => {
    const clock = NOW;
    const hub = await createHubRoomIdentity();
    const mock = createMockCfEnvironment({
      now: () => clock,
      env: { ATTEST_MODE: "secret", SIGNAL_REGISTER_SECRET: DEV_SECRET },
    });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });

    const keyA = Buffer.alloc(32, 0x11).toString("base64");
    const keyB = Buffer.alloc(32, 0x22).toString("base64");
    const grantA = await issueSecretGrant(handler, hub, "device-aaaaaaaaaaaaaaaa", keyA, clock);
    const grantB = await issueSecretGrant(handler, hub, "device-bbbbbbbbbbbbbbbb", keyB, clock);

    // Anonymous / malformed WS rejected at edge WITHOUT waking SIGNAL_ROOM DO
    mock.roomVisits.length = 0;
    expect((await wsConnect(handler, "/v1/room/ws")).status).toBe(401);
    expect((await wsConnect(handler, "/v1/room/ws", { token: "kps1.k1.tampered" })).status).toBe(401);
    expect(mock.roomVisits).toEqual([]);

    // Tampered X-Kulo-Hub-Proof rejected at edge without waking DO
    const badProofResp = await wsConnect(handler, "/v1/room/ws", {
      token: grantA.hubSignalToken,
      clusterEpoch: 5,
      hubProof: hub.signWsProof({ clusterEpoch: 4, ts: clock, nonce: "nonce-1234567890abcdef" }),
    });
    expect(badProofResp.status).toBe(401);
    expect(await badProofResp.json()).toEqual({ ok: false, code: "invalid_hub_proof" });
    expect(mock.roomVisits).toEqual([]);

    // Hub connects with clusterEpoch = 5 + valid X-Kulo-Hub-Proof
    const hubWs5 = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", {
      token: grantA.hubSignalToken,
      clusterEpoch: 5,
      hubProof: hub.signWsProof({ clusterEpoch: 5, ts: clock, nonce: "nonce-1234567890abcdef" }),
    }));
    expect(hubWs5.closed).toBe(false);
    expect(JSON.parse(hubWs5.received[0]!)).toMatchObject({ type: "ice_config", roomEpoch: 1 });

    // Stale old primary with clusterEpoch = 4 receives fatal 4010 stale_cluster_epoch and does NOT displace Hub 5
    const staleHubWs4 = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", {
      token: grantA.hubSignalToken,
      clusterEpoch: 4,
      hubProof: hub.signWsProof({ clusterEpoch: 4, ts: clock, nonce: "nonce-stale-1234567890" }),
    }));
    expect(staleHubWs4.closed).toBe(true);
    expect(staleHubWs4.closeCode).toBe(4010);
    expect(staleHubWs4.closeReason).toBe("stale_cluster_epoch");
    expect(hubWs5.closed).toBe(false);

    // Connect both mobile clients A and B
    const clientA = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grantA.clientSignalToken }));
    const clientB = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grantB.clientSignalToken }));
    expect(clientA.closed).toBe(false);
    expect(clientB.closed).toBe(false);

    // Hub revokes ONLY Phone A -> Phone A immediately kicked with 4003, Phone B & Hub stay online
    const hashA = await deriveSignalDeviceHash("apple_app_attest", keyA);
    const revokeNonce = "revoke-nonce-0001-abcdef";
    const revokeA = await jsonReq(handler, "/v1/signal/revoke", {
      body: {
        hubSignalToken: grantA.hubSignalToken,
        roomId: hub.roomId,
        roomPublicKey: hub.roomPublicKey,
        target: { deviceHash: hashA, grantGeneration: 1 },
        ts: clock,
        nonce: revokeNonce,
        signature: hub.signRevoke({ targetDeviceHash: hashA, targetGrantGeneration: 1, ts: clock, nonce: revokeNonce }),
      },
    });
    expect(revokeA.status).toBe(200);
    expect(revokeA.body).toMatchObject({ ok: true, minRoomEpoch: 1, kickedCount: 1 });
    expect(clientA.closed).toBe(true);
    expect(clientA.closeCode).toBe(4003);
    expect(clientA.closeReason).toBe("grant_revoked");
    expect(clientB.closed).toBe(false);
    expect(hubWs5.closed).toBe(false);

    // Phone A cannot reconnect with revoked token (immediately closed 4003)
    const clientAReconnect = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grantA.clientSignalToken }));
    expect(clientAReconnect.closeCode).toBe(4003);

    // Replaying Hub revoke nonce is rejected (401)
    const replayRevoke = await jsonReq(handler, "/v1/signal/revoke", {
      body: {
        hubSignalToken: grantA.hubSignalToken,
        roomId: hub.roomId,
        roomPublicKey: hub.roomPublicKey,
        target: { deviceHash: hashA, grantGeneration: 1 },
        ts: clock,
        nonce: revokeNonce,
        signature: hub.signRevoke({ targetDeviceHash: hashA, targetGrantGeneration: 1, ts: clock, nonce: revokeNonce }),
      },
    });
    expect(replayRevoke.status).toBe(401);

    // Phone B self-revokes -> Phone B kicked with 4003, Hub still online
    const selfRevoke = await jsonReq(handler, "/v1/signal/revoke", {
      body: { clientSignalToken: grantB.clientSignalToken },
    });
    expect(selfRevoke.status).toBe(200);
    expect(clientB.closeCode).toBe(4003);
    expect(hubWs5.closed).toBe(false);

    // Hub bumps roomEpoch -> Hub with roomEpoch=1 is kicked with 4003
    const bumpNonce = "bump-nonce-0002-abcdef01";
    const bump = await jsonReq(handler, "/v1/signal/revoke", {
      body: {
        hubSignalToken: grantA.hubSignalToken,
        roomId: hub.roomId,
        roomPublicKey: hub.roomPublicKey,
        bumpRoomEpoch: true,
        ts: clock,
        nonce: bumpNonce,
        signature: hub.signRevoke({ bumpRoomEpoch: true, ts: clock, nonce: bumpNonce }),
      },
    });
    expect(bump.status).toBe(200);
    expect(bump.body).toMatchObject({ ok: true, minRoomEpoch: 2, kickedCount: 1 });
    expect(hubWs5.closeCode).toBe(4003);
  });

  it("preserves rate limits, trickle candidate caps, and token expiry across Hibernation DO rebuild with ZERO hot-path SQLite writes", async () => {
    let clock = NOW;
    const hub = await createHubRoomIdentity();
    const customIce = [{
      urls: ["stun:stun.kulo.example:3478", "turns:turn.kulo.example:5349?transport=tcp"],
      username: "u-temp",
      credential: "c-temp",
      expiresAt: clock + 3600_000,
    }];
    const mock = createMockCfEnvironment({
      now: () => clock,
      env: {
        ATTEST_MODE: "secret",
        SIGNAL_REGISTER_SECRET: DEV_SECRET,
        SIGNAL_ICE_SERVERS_JSON: JSON.stringify(customIce),
      },
    });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });
    const grant = await issueSecretGrant(handler, hub, "device-hib0001", Buffer.alloc(32, 0x33).toString("base64"), clock);

    const hubWs = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grant.hubSignalToken }));
    const clientWs = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grant.clientSignalToken }));
    const shard = mock.getRoomShard(`room:${hub.roomId}`);

    // Verify auto-response ("ping" -> "pong"), dynamic ICE config, and compact < 512B attachment
    expect(shard.autoResponse).toEqual({ request: "ping", response: "pong" });
    expect(JSON.parse(clientWs.received[0]!)).toMatchObject({ type: "ice_config", iceServers: customIce, expiresAt: clock + 3600_000 });
    expect(Buffer.byteLength(JSON.stringify(clientWs.peer!.attachment))).toBeLessThan(512);

    // Zero hot-path SQLite put() writes during webSocketMessage!
    const putsBeforeMessages = shard.storage.putCount;

    // Plain-text "ping" returns "pong" without counting against 30 msg/min
    await sendFromClient(shard, clientWs, "ping");
    expect(clientWs.received.at(-1)).toBe("pong");
    expect((clientWs.peer!.attachment as SignalSocketAttachment).msgCount).toBe(0);

    // Send dial_request + 10 trickle_candidates before hibernation
    await sendFromClient(shard, clientWs, JSON.stringify({ type: "dial_request", attemptId: "att-1", ufrag: "u", pwd: "p" }));
    for (let i = 0; i < 10; i++) {
      await sendFromClient(shard, clientWs, JSON.stringify({
        type: "trickle_candidate", attemptId: "att-1", candidate: `candidate:${i} 1 udp 1 1.2.3.4 ${5000 + i} typ srflx`,
      }));
    }
    expect(shard.storage.putCount).toBe(putsBeforeMessages);

    // SIMULATE CLOUDFLARE HIBERNATION: completely destroy DO actor instance and recreate from scratch!
    shard.hibernateAndRebuild();

    // Send 8 more trickle_candidates for same attemptId -> only 6 more forwarded (total strictly 16!)
    for (let i = 10; i < 18; i++) {
      await sendFromClient(shard, clientWs, JSON.stringify({
        type: "trickle_candidate", attemptId: "att-1", candidate: `candidate:${i} 1 udp 1 1.2.3.4 ${5000 + i} typ srflx`,
      }));
    }
    const receivedTrickles = hubWs.received.map(raw => JSON.parse(raw)).filter(f => f.type === "trickle_candidate");
    expect(receivedTrickles).toHaveLength(16);

    // Hibernation rebuild again, then push over 30 msg/min (we already sent 1 + 18 = 19 messages)
    shard.hibernateAndRebuild();
    for (let i = 0; i < 11; i++) {
      await sendFromClient(shard, clientWs, JSON.stringify({ type: "peer_status" }));
    }
    expect(clientWs.closed).toBe(false);
    // 31st message in same 60s window closes with 4002 rate_limited!
    await sendFromClient(shard, clientWs, JSON.stringify({ type: "peer_status" }));
    expect(clientWs.closed).toBe(true);
    expect(clientWs.closeCode).toBe(4002);
    expect(shard.storage.putCount).toBe(putsBeforeMessages);

    // Reconnect client, test 4 KiB hard lock, binary rejection, and post-hibernation token expiry
    const clientBin = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grant.clientSignalToken }));
    await sendFromClient(shard, clientBin, new Uint8Array([1, 2, 3, 4]).buffer);
    expect(clientBin.closeCode).toBe(1003);

    const clientBig = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grant.clientSignalToken }));
    // Multi-byte UTF-8 > 4096 bytes even though string.length < 4096
    await sendFromClient(shard, clientBig, JSON.stringify({ type: "trickle_candidate", attemptId: "a", candidate: "中".repeat(1400) }));
    expect(clientBig.closeCode).toBe(1009);

    const clientBadFrame = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grant.clientSignalToken }));
    await sendFromClient(shard, clientBadFrame, JSON.stringify({ type: "relay_blob", data: "nope" }));
    expect(clientBadFrame.closeCode).toBe(4007);

    // Post-hibernation expiry enforcement
    const clientExp = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: grant.clientSignalToken }));
    shard.hibernateAndRebuild();
    clock = grant.expiresAt;
    await sendFromClient(shard, clientExp, JSON.stringify({ type: "peer_status" }));
    expect(clientExp.closeCode).toBe(4001);
  });

  it("enforces 8-client room cap (4005), 30s active dial window alarm across Hibernation, requireHubWsProof, seal-key rotation, and TURN expiry fallback", async () => {
    let clock = NOW;
    const hub = await createHubRoomIdentity();
    const key2 = Buffer.alloc(32, 0x88).toString("base64url");
    const rotatedRingSetting = `k1:${Buffer.alloc(32, 0x51).toString("base64url")},k2:${key2}`;
    const mock = createMockCfEnvironment({
      now: () => clock,
      env: {
        ATTEST_MODE: "secret",
        SIGNAL_REGISTER_SECRET: DEV_SECRET,
        REQUIRE_HUB_WS_PROOF: "true",
        SIGNAL_SEAL_KEYS: rotatedRingSetting,
        SIGNAL_ACTIVE_SEAL_KID: "k2",
      },
    });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });
    const g0 = await issueSecretGrant(handler, hub, "device-cap-0", Buffer.alloc(32, 0xa0).toString("base64"), clock);
    expect(g0.clientSignalToken).toMatch(/^kps1\.k2\./);

    // Seal-key AAD binds kid: swapping .k2. to .k1. fails decryption even with same ring
    const ring = await parseSealKeyRing(rotatedRingSetting, "k2");
    await expect(unsealSignalToken(ring, g0.clientSignalToken.replace(".k2.", ".k1."), clock)).rejects.toThrow("invalid_signal_token");

    // REQUIRE_HUB_WS_PROOF rejects Hub WS without X-Kulo-Hub-Proof at edge without waking DO
    mock.roomVisits.length = 0;
    const noProof = await wsConnect(handler, "/v1/room/ws", { token: g0.hubSignalToken, clusterEpoch: 1 });
    expect(noProof.status).toBe(401);
    expect(await noProof.json()).toEqual({ ok: false, code: "invalid_hub_proof" });
    expect(mock.roomVisits).toEqual([]);

    // Connect 8 distinct mobile clients; 9th gets 4005 room_full; reconnecting client 0 replaces old socket (4004)
    const clients: MockCfWebSocket[] = [];
    for (let i = 0; i < 8; i++) {
      const g = i === 0 ? g0 : await issueSecretGrant(handler, hub, `device-cap-${i}`, Buffer.alloc(32, 0xa0 + i).toString("base64"), clock);
      const ws = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: g.clientSignalToken }));
      expect(ws.closed).toBe(false);
      clients.push(ws);
    }
    const g9 = await issueSecretGrant(handler, hub, "device-cap-8", Buffer.alloc(32, 0xa8).toString("base64"), clock);
    const ninth = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: g9.clientSignalToken }));
    expect(ninth.closeCode).toBe(4005);

    const replaced0 = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", { token: g0.clientSignalToken }));
    expect(clients[0]!.closeCode).toBe(4004);
    expect(replaced0.closed).toBe(false);

    // 30s active signaling window timeout via alarm() survives Hibernation rebuild
    const shard = mock.getRoomShard(`room:${hub.roomId}`);
    const hubWs = extractMockClientSocket(await wsConnect(handler, "/v1/room/ws", {
      token: g0.hubSignalToken,
      clusterEpoch: 1,
      hubProof: hub.signWsProof({ clusterEpoch: 1, ts: clock, nonce: "proof-nonce-0001-abcdef" }),
    }));
    expect(hubWs.closed).toBe(false);
    await sendFromClient(shard, replaced0, JSON.stringify({ type: "dial_request", attemptId: "win-1", ufrag: "u", pwd: "p" }));
    expect(shard.storage.alarmAt).toBe(clock + SIGNAL_ACTIVE_WINDOW_MS);

    shard.hibernateAndRebuild();
    clock += SIGNAL_ACTIVE_WINDOW_MS;
    await shard.actor.alarm();
    expect(replaced0.received.map(m => JSON.parse(m))).toContainEqual({
      type: "dial_cancel", attemptId: "win-1", reason: "signal_window_timeout",
    });

    // Expired TURN entry pruned cleanly back to default Cloudflare STUN
    const fallbackIce = resolveIceConfig([{ urls: ["turn:turn.example:3478"], username: "u", credential: "c", expiresAt: clock - 1 }], clock);
    expect(fallbackIce.iceServers).toEqual([{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] }]);

    // Default Worker export handles healthz cleanly and returns 503 when DO bindings are missing
    const okHealth = await workerDefault.fetch(new Request("https://signal.kulo.dev/healthz"), mock.env);
    expect(okHealth.status).toBe(200);
    const badEnv = await workerDefault.fetch(new Request("https://signal.kulo.dev/healthz"), {} as never);
    expect(badEnv.status).toBe(503);
  });
});

describe("Node 22 SQLite + RFC 6455 WebSocket adapter & static isolation guard", () => {
  it("runs end-to-end HTTP + real WebSocket signaling on Node 22 with SQLite persistence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p2p-signal-node-"));
    const dbPath = join(dir, "signal.sqlite");
    const store = new NodeSqliteSignalStore(dbPath);
    const roomBroker = new NodeSignalRoomBroker({ authStore: store, sqliteStore: store });
    const { handler } = await createConfiguredSignalHandler({
      APPLE_TEAM_ID: TEAM,
      SIGNAL_SEAL_KEYS: SEAL_SETTING,
      ATTEST_MODE: "secret",
      SIGNAL_REGISTER_SECRET: DEV_SECRET,
      ALLOW_SANDBOX_ATTEST: "true",
    }, store, roomBroker);
    const server = createNodeP2pSignalServer({ handler, roomBroker });

    let persistedRoomId = "";
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP port");
      const baseHttp = `http://127.0.0.1:${addr.port}`;
      const baseWs = `ws://127.0.0.1:${addr.port}`;

      const hub = await createHubRoomIdentity();
      persistedRoomId = hub.roomId;
      const chResp = await fetch(`${baseHttp}/v1/challenge`);
      expect(chResp.status).toBe(200);
      const { challenge } = await chResp.json() as { challenge: string };
      const now = Date.now();
      const voucherExp = now + 5 * 60_000;
      const grantResp = await fetch(`${baseHttp}/v1/signal/grant`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-kulo-signal-register-secret": DEV_SECRET },
        body: JSON.stringify({
          attestPlatform: "apple_app_attest",
          platform: "ios",
          bundleId: "io.kulo.app",
          keyId: Buffer.alloc(32, 0x77).toString("base64"),
          attestationObject: "AA",
          challenge,
          env: "production",
          roomId: hub.roomId,
          roomPublicKey: hub.roomPublicKey,
          hubId: "hub-node",
          deviceId: "device-node001",
          spkiSHA256: SAMPLE_SPKI,
          roomEpoch: 1,
          voucherExp,
          hubGrantVoucher: hub.signVoucher({
            roomId: hub.roomId, hubId: "hub-node", deviceId: "device-node001",
            spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
          }),
        }),
      });
      expect(grantResp.status).toBe(200);
      const { clientSignalToken, hubSignalToken } = await grantResp.json() as {
        clientSignalToken: string; hubSignalToken: string;
      };

      // Use Node 22 built-in WebSocket with custom headers support (undici) or verify raw RFC 6455 upgrade via http.request
      const openRawWs = async (path: string, headers: Record<string, string>) => {
        const http = await import("node:http");
        const crypto = await import("node:crypto");
        const wsKey = crypto.randomBytes(16).toString("base64");
        return new Promise<{
          socket: import("node:net").Socket;
          sendText(text: string): void;
          sendBinary(bytes: Buffer): void;
          nextMessage(): Promise<{ opcode: number; payload: Buffer }>;
        }>((resolve, reject) => {
          const req = http.request({
            host: "127.0.0.1",
            port: addr.port,
            path,
            headers: {
              Connection: "Upgrade",
              Upgrade: "websocket",
              "Sec-WebSocket-Version": "13",
              "Sec-WebSocket-Key": wsKey,
              ...headers,
            },
          });
          req.on("error", reject);
          req.on("response", res => reject(new Error(`HTTP_${res.statusCode}`)));
          req.on("upgrade", (_res, socket, head) => {
            let buf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
            const queue: { opcode: number; payload: Buffer }[] = [];
            const waiters: ((msg: { opcode: number; payload: Buffer }) => void)[] = [];
            const push = (msg: { opcode: number; payload: Buffer }) => {
              const w = waiters.shift();
              if (w) w(msg); else queue.push(msg);
            };
            const drain = () => {
              while (buf.length >= 2) {
                const opcode = buf[0]! & 0x0f;
                let len = buf[1]! & 0x7f;
                let off = 2;
                if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
                if (buf.length < off + len) return;
                const payload = Buffer.from(buf.subarray(off, off + len));
                buf = buf.subarray(off + len);
                push({ opcode, payload });
              }
            };
            socket.on("data", (chunk: Buffer) => { buf = Buffer.concat([buf, chunk]); drain(); });
            drain();
            const sendMasked = (opcode: number, data: Buffer) => {
              const mask = crypto.randomBytes(4);
              const masked = Buffer.alloc(data.length);
              for (let i = 0; i < data.length; i++) masked[i] = data[i]! ^ mask[i & 3]!;
              const hdr = data.length < 126
                ? Buffer.from([0x80 | opcode, 0x80 | data.length])
                : Buffer.from([0x80 | opcode, 0x80 | 126, data.length >> 8, data.length & 0xff]);
              socket.write(Buffer.concat([hdr, mask, masked]));
            };
            resolve({
              socket,
              sendText: text => sendMasked(0x1, Buffer.from(text, "utf8")),
              sendBinary: bytes => sendMasked(0x2, bytes),
              nextMessage: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise(r => waiters.push(r)),
            });
          });
          req.end();
        });
      };

      expect(baseWs).toMatch(/^ws:\/\//);
      await expect(openRawWs("/v1/room/ws", {})).rejects.toThrow("HTTP_401");

      const hubConn = await openRawWs("/v1/room/ws", { Authorization: `Bearer ${hubSignalToken}`, "X-Kulo-Cluster-Epoch": "2" });
      const hubIce = JSON.parse((await hubConn.nextMessage()).payload.toString("utf8"));
      expect(hubIce.type).toBe("ice_config");

      // Plain-text ping -> pong
      hubConn.sendText("ping");
      expect((await hubConn.nextMessage()).payload.toString("utf8")).toBe("pong");

      // Stale clusterEpoch 1 gets 4010 close frame
      const staleConn = await openRawWs("/v1/room/ws", { Authorization: `Bearer ${hubSignalToken}`, "X-Kulo-Cluster-Epoch": "1" });
      const staleClose = await staleConn.nextMessage();
      expect(staleClose.opcode).toBe(0x8);
      expect(staleClose.payload.readUInt16BE(0)).toBe(4010);

      // Client connects, exchanges dial_request -> Hub, then binary frame triggers 1003
      const clientConn = await openRawWs("/v1/room/ws", { Authorization: `Bearer ${clientSignalToken}` });
      expect(JSON.parse((await clientConn.nextMessage()).payload.toString("utf8")).type).toBe("ice_config");
      expect(JSON.parse((await hubConn.nextMessage()).payload.toString("utf8"))).toMatchObject({ type: "peer_status", role: "client", online: true });

      clientConn.sendText(JSON.stringify({ type: "dial_request", attemptId: "node-1", ufrag: "uu", pwd: "pp" }));
      const forwarded = JSON.parse((await hubConn.nextMessage()).payload.toString("utf8"));
      expect(forwarded).toMatchObject({ type: "dial_request", attemptId: "node-1", fromDeviceId: "device-node001" });

      clientConn.sendBinary(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      const binClose = await clientConn.nextMessage();
      expect(binClose.opcode).toBe(0x8);
      expect(binClose.payload.readUInt16BE(0)).toBe(1003);

      // Oversized > 4096B UTF-8 frame triggers 1009 over real RFC 6455 transport
      const bigConn = await openRawWs("/v1/room/ws", { Authorization: `Bearer ${clientSignalToken}` });
      expect(JSON.parse((await bigConn.nextMessage()).payload.toString("utf8")).type).toBe("ice_config");
      bigConn.sendText(JSON.stringify({ type: "trickle_candidate", attemptId: "big-1", candidate: "x".repeat(4200) }));
      const bigClose = await bigConn.nextMessage();
      expect(bigClose.opcode).toBe(0x8);
      expect(bigClose.payload.readUInt16BE(0)).toBe(1009);

      hubConn.socket.destroy();
      staleConn.socket.destroy();
      clientConn.socket.destroy();
      bigConn.socket.destroy();
    } finally {
      roomBroker.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }

    // Reopen SQLite database and verify maxClusterEpoch=2 and attestation record persist across restart
    const reopened = new NodeSqliteSignalStore(dbPath);
    try {
      const persistedMeta = await reopened.createRoomStorage(`room:${persistedRoomId}`).get<{ maxClusterEpoch: number }>("room_meta");
      expect(persistedMeta).toMatchObject({ maxClusterEpoch: 2 });
      const persistedAttest = await reopened.getAttestRecord(Buffer.alloc(32, 0x77).toString("base64"));
      expect(persistedAttest).toMatchObject({ platform: "ios", grantGeneration: 1 });
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces zero @kulo/* dependencies, zero node:/Buffer/process in Worker & core sources, and <= 900 lines per file", () => {
    const pkgDir = join(import.meta.dirname, "..");
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    expect(pkgJson.license).toBe("Apache-2.0");
    expect(pkgJson.dependencies).toBeUndefined();

    const srcRoot = join(pkgDir, "src");
    function walk(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : entry.name.endsWith(".ts") ? [full] : [];
      });
    }
    const files = walk(srcRoot);
    expect(files.length).toBeGreaterThanOrEqual(15);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const lines = source.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
      expect(lines, file).toBeLessThanOrEqual(900);
      expect(source, file).not.toMatch(/@kulo\//);
      const isNodeAdapter = file.includes("/adapters/node-");
      if (!isNodeAdapter) {
        expect(source, file).not.toMatch(/node:|\bBuffer\b|\bprocess\b/);
      }
    }
  });
});
