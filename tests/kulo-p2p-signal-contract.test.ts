import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCloudP2pGrantVoucherMessage,
  buildCloudP2pHubRevokeProofMessage,
  buildCloudP2pHubWsProofMessage,
  decodeMobileP2pPairing,
  KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
  redactSensitiveText,
} from "@kulo/protocol";
import {
  buildHubGrantVoucherMessage,
  buildHubRevokeProofMessage,
  buildHubWsProofMessage,
  computePairingJoinSecretHash,
  createConfiguredSignalHandler,
  deriveRoomId,
  deriveSignalDeviceHash,
  InMemorySignalAuthStateStore,
  parseHubWsProofHeader,
  unsealPairingToken,
  unsealSignalToken,
  verifyHubGrantVoucher,
  verifyHubRevokeProof,
  verifyHubWsProof,
} from "@kulo/p2p-signal";
import { NodeSignalRoomBroker } from "../packages/p2p-signal/src/adapters/node-server.js";
import { CloudP2pCoordinator } from "../packages/hub/src/cloud-p2p-coordinator.js";
import { CloudP2pStore } from "../packages/hub/src/cloud-p2p-store.js";
import type { MobileConnectorCloudP2pConfig } from "../packages/hub/src/mobile-connector.js";
import { encodeMobileInvitation } from "../packages/hub/src/mobile-pairing.js";

const TEAM = "TESTTEAM42";
const SEAL_SETTING = "k1:" + Buffer.alloc(32, 0x51).toString("base64url");
const DEV_SECRET = Buffer.alloc(32, 0x67).toString("base64url");
const SAMPLE_SPKI = "ab".repeat(32);

function decodeQrData(uri: string): Record<string, unknown> {
  const data = new URL(uri).searchParams.get("data");
  if (!data) throw new Error("Missing QR data parameter");
  return JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as Record<string, unknown>;
}

function makeMemoryVault() {
  const data = new Map<string, Record<string, string>>();
  return {
    data,
    async ready() { return { available: true as const }; },
    async get(ref: string) {
      const value = data.get(ref);
      return value ? { ...value } : undefined;
    },
    async set(ref: string, fields: Record<string, string>) { data.set(ref, { ...fields }); },
    async delete(ref: string) { data.delete(ref); },
  };
}

function makeAppleKeyId(seed: number): string {
  return Buffer.alloc(32, seed).toString("base64");
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function setupSignalHarness() {
  const dir = mkdtempSync(path.join(tmpdir(), "kulo-p2p-contract-"));
  tempDirs.push(dir);
  let clock = Date.UTC(2026, 2, 15, 12, 0, 0);
  const authStore = new InMemorySignalAuthStateStore();
  const roomBroker = new NodeSignalRoomBroker({ authStore, now: () => clock });
  const { handler, sealKeys } = await createConfiguredSignalHandler(
    {
      APPLE_TEAM_ID: TEAM,
      SIGNAL_SEAL_KEYS: SEAL_SETTING,
      ATTEST_MODE: "secret",
      SIGNAL_REGISTER_SECRET: DEV_SECRET,
      ALLOW_SANDBOX_ATTEST: "true",
    },
    authStore,
    roomBroker,
    { now: () => clock },
  );
  const vault = makeMemoryVault();
  const remembered: string[] = [];
  const connectorConfigs: MobileConnectorCloudP2pConfig[] = [];
  const coordinator = new CloudP2pCoordinator({
    stateDir: dir,
    hubId: "hub-contract-1",
    now: () => clock,
    connectionManager: {
      localVault: vault,
      rememberSecrets(values) { remembered.push(...values); },
    },
    mobileConnector: {
      async configureCloudP2P(config) { connectorConfigs.push(config); },
      activeStatus: {
        hubId: "hub-contract-1",
        spkiSHA256: SAMPLE_SPKI,
        boundPort: 7790,
        candidates: [],
        tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
      },
      async status() {
        return {
          hubId: "hub-contract-1",
          spkiSHA256: SAMPLE_SPKI,
          boundPort: 7790,
          candidates: [],
          tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
        };
      },
    },
    getClusterEpoch: () => 3,
    signalFetch: (request) => handler.fetch(request, { clientKey: "198.51.100.10" }),
  });
  await coordinator.ready;
  return {
    dir,
    vault,
    remembered,
    connectorConfigs,
    coordinator,
    handler,
    sealKeys,
    getClock: () => clock,
    advance: (ms: number) => { clock += ms; },
    async signalJson(route: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
      const headers = new Headers(opts.headers);
      if (opts.body !== undefined) headers.set("content-type", "application/json");
      const resp = await handler.fetch(new Request(`${KULO_OFFICIAL_P2P_SIGNAL_ORIGIN}${route}`, {
        method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      }), { clientKey: "198.51.100.20" });
      return { status: resp.status, body: await resp.json() as Record<string, unknown> };
    },
  };
}

describe("@kulo/protocol + Hub <-> @kulo/p2p-signal bidirectional contract", () => {
  it("aligns Ed25519 roomId derivation and all three signed canonical messages byte-for-byte", async () => {
    const { coordinator, getClock } = await setupSignalHarness();
    const { roomId, roomPublicKey } = await coordinator.store.ensureRoomKeyPair();
    expect(roomId).toBe(await deriveRoomId(roomPublicKey));

    const voucherFields = {
      roomId,
      hubId: "hub-contract-1",
      deviceId: "mobile-iphone-1",
      spkiSHA256: SAMPLE_SPKI,
      roomEpoch: 1,
      voucherExp: getClock() + 300_000,
    };
    expect(Buffer.from(buildCloudP2pGrantVoucherMessage(voucherFields)))
      .toEqual(Buffer.from(buildHubGrantVoucherMessage(voucherFields)));

    const wsFields = { roomId, clusterEpoch: 7, ts: getClock(), nonce: "ws-nonce-0123456789" };
    expect(Buffer.from(buildCloudP2pHubWsProofMessage(wsFields)))
      .toEqual(Buffer.from(buildHubWsProofMessage(wsFields)));

    const revokeFields = {
      roomId,
      targetDeviceHash: "cd".repeat(32),
      targetGrantGeneration: 2,
      bumpRoomEpoch: false,
      ts: getClock(),
      nonce: "revoke-nonce-01234567",
    };
    expect(Buffer.from(buildCloudP2pHubRevokeProofMessage(revokeFields)))
      .toEqual(Buffer.from(buildHubRevokeProofMessage(revokeFields)));

    const proofHeader = coordinator.store.signHubWsProof(7);
    expect(proofHeader).toBeDefined();
    const parsedProof = parseHubWsProofHeader(proofHeader!);
    expect(parsedProof).toBeDefined();
    expect(await verifyHubWsProof({
      roomId,
      roomPublicKey,
      clusterEpoch: 7,
      ts: parsedProof!.ts,
      nonce: parsedProof!.nonce,
      signature: parsedProof!.signature,
      now: getClock(),
    })).toBe(true);
    expect(await verifyHubWsProof({
      roomId,
      roomPublicKey,
      clusterEpoch: 8,
      ts: parsedProof!.ts,
      nonce: parsedProof!.nonce,
      signature: parsedProof!.signature,
      now: getClock(),
    })).toBe(false);
  });

  it("completes real voucher -> /v1/signal/grant -> saveMobileGrant -> targeted single-device /v1/signal/revoke", async () => {
    const env = await setupSignalHarness();
    await env.coordinator.setEnabled(true);

    async function grantMobileDevice(deviceId: string, appleSeed: number) {
      const voucher = await env.coordinator.issueVoucher(deviceId);
      expect(await verifyHubGrantVoucher({ ...voucher, now: env.getClock() })).toBe(true);
      const ch = await env.signalJson("/v1/challenge");
      expect(ch.status).toBe(200);
      const keyId = makeAppleKeyId(appleSeed);
      const grantRes = await env.signalJson("/v1/signal/grant", {
        headers: { "X-Kulo-Signal-Register-Secret": DEV_SECRET },
        body: {
          attestPlatform: "apple_app_attest",
          platform: "ios",
          bundleId: "io.kulo.app",
          keyId,
          attestationObject: randomBytes(16).toString("base64url"),
          challenge: ch.body.challenge,
          env: "production",
          roomId: voucher.roomId,
          roomPublicKey: voucher.roomPublicKey,
          hubId: voucher.hubId,
          deviceId: voucher.deviceId,
          spkiSHA256: voucher.spkiSHA256,
          roomEpoch: voucher.roomEpoch,
          voucherExp: voucher.voucherExp,
          hubGrantVoucher: voucher.hubGrantVoucher,
        },
      });
      expect(grantRes.status).toBe(200);
      const clientSignalToken = String(grantRes.body.clientSignalToken);
      const hubSignalToken = String(grantRes.body.hubSignalToken);
      expect(clientSignalToken.startsWith("kps1.")).toBe(true);
      expect(hubSignalToken.startsWith("kps1.")).toBe(true);
      expect(redactSensitiveText(`leaked ${clientSignalToken} ${hubSignalToken}`, [], { definiteOnly: true }))
        .toBe("leaked [已隐藏] [已隐藏]");

      const unsealedHub = await unsealSignalToken(env.sealKeys, hubSignalToken, env.getClock());
      expect(unsealedHub.scope).toBe("hub");
      expect(unsealedHub.roomId).toBe(voucher.roomId);

      const deviceHash = await deriveSignalDeviceHash("apple_app_attest", keyId);
      const saved = await env.coordinator.saveMobileGrant(deviceId, {
        roomId: voucher.roomId,
        roomEpoch: Number(grantRes.body.roomEpoch),
        deviceHash,
        grantGeneration: Number(grantRes.body.grantGeneration),
        expiresAt: Number(grantRes.body.expiresAt),
        hubSignalToken,
      });
      expect(saved).toMatchObject({ ok: true, roomId: voucher.roomId, roomEpoch: 1, hubGrantReady: true });
      return { voucher, keyId, deviceHash, clientSignalToken, hubSignalToken };
    }

    // Tampered voucher is rejected by real p2p-signal
    const badVoucher = await env.coordinator.issueVoucher("mobile-tampered");
    const badCh = await env.signalJson("/v1/challenge");
    const badRes = await env.signalJson("/v1/signal/grant", {
      headers: { "X-Kulo-Signal-Register-Secret": DEV_SECRET },
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: makeAppleKeyId(99),
        attestationObject: randomBytes(16).toString("base64url"),
        challenge: badCh.body.challenge,
        env: "production",
        roomId: badVoucher.roomId,
        roomPublicKey: badVoucher.roomPublicKey,
        hubId: badVoucher.hubId,
        deviceId: "different-device-id",
        spkiSHA256: badVoucher.spkiSHA256,
        roomEpoch: badVoucher.roomEpoch,
        voucherExp: badVoucher.voucherExp,
        hubGrantVoucher: badVoucher.hubGrantVoucher,
      },
    });
    expect(badRes.status).toBe(401);
    expect(badRes.body.code).toBe("invalid_voucher");

    // Two phones obtain real grants independently
    const phoneA = await grantMobileDevice("phone-a", 1);
    const phoneB = await grantMobileDevice("phone-b", 2);
    expect(env.coordinator.getView(true).pairedGrantCount).toBe(2);
    expect(env.connectorConfigs.at(-1)).toMatchObject({
      enabled: true,
      signalOrigin: KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
      roomId: phoneA.voucher.roomId,
      hubSignalToken: phoneB.hubSignalToken,
      clusterEpoch: 3,
    });

    // Capture the real revoke request made by coordinator.onDeviceRemoved("phone-a")
    const revokeCalls: Array<{ status: number; body: Record<string, unknown>; requestBody: Record<string, unknown> }> = [];
    const storeSpy = new CloudP2pStore({
      stateDir: env.dir,
      now: env.getClock,
      connectionManager: { localVault: env.vault, rememberSecrets() {} },
    });
    await storeSpy.ready;
    const { removed, revokeRequest } = await storeSpy.revokeDeviceGrant("phone-a");
    expect(removed?.deviceHash).toBe(phoneA.deviceHash);
    expect(revokeRequest).toBeDefined();
    expect(revokeRequest?.bumpRoomEpoch).toBeUndefined();
    expect(await verifyHubRevokeProof({
      roomId: revokeRequest!.roomId,
      roomPublicKey: revokeRequest!.roomPublicKey,
      targetDeviceHash: revokeRequest!.target!.deviceHash,
      targetGrantGeneration: revokeRequest!.target!.grantGeneration,
      ts: revokeRequest!.ts,
      nonce: revokeRequest!.nonce,
      signature: revokeRequest!.signature,
      now: env.getClock(),
    })).toBe(true);

    // Send the real Hub-signed single-device revoke to p2p-signal
    const revokeResp = await env.signalJson("/v1/signal/revoke", { body: revokeRequest });
    revokeCalls.push({ status: revokeResp.status, body: revokeResp.body, requestBody: revokeRequest as unknown as Record<string, unknown> });
    expect(revokeResp.status).toBe(200);
    // Single-device revoke must NOT bump minRoomEpoch (preserves Phone B & Hub)
    expect(revokeResp.body).toMatchObject({ ok: true, minRoomEpoch: 1 });

    // Replaying the exact same revoke nonce is rejected by p2p-signal
    const replayResp = await env.signalJson("/v1/signal/revoke", { body: revokeRequest });
    expect(replayResp.status).toBe(401);
    expect(replayResp.body.code).toBe("invalid_revoke_signature");

    // Phone B remains registered on disk
    await env.coordinator.reloadFromDisk();
    expect(env.coordinator.getView(true).pairedGrantCount).toBe(1);
    expect(env.coordinator.store.getConfig().devices["phone-b"]?.deviceHash).toBe(phoneB.deviceHash);
    expect(env.coordinator.store.getConfig().devices["phone-a"]).toBeUndefined();
  });

  it("completes real 10-minute pairing session create -> compact QR -> /v1/pairing/join -> DELETE cancel", async () => {
    const env = await setupSignalHarness();
    await env.coordinator.setEnabled(true);

    const created = await env.coordinator.createPairingSession({ spkiSHA256: SAMPLE_SPKI });
    created.bindInvitation("invite-p2p-1");
    expect(created.pairing.sessionId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(created.pairing.joinSecret.length).toBeGreaterThanOrEqual(16);

    // Connector received hubPairingToken (kpp1.*)
    const lastConnector = env.connectorConfigs.at(-1);
    expect(lastConnector?.pairingSession?.sessionId).toBe(created.pairing.sessionId);
    expect(lastConnector?.pairingSession?.hubPairingToken.startsWith("kpp1.")).toBe(true);
    expect(redactSensitiveText(lastConnector!.pairingSession!.hubPairingToken, [], { definiteOnly: true }))
      .toBe("[已隐藏]");
    const unsealedHubPairing = await unsealPairingToken(
      env.sealKeys,
      lastConnector!.pairingSession!.hubPairingToken,
      env.getClock(),
    );
    expect(unsealedHubPairing.scope).toBe("pairing_hub");
    expect(unsealedHubPairing.sessionId).toBe(created.pairing.sessionId);
    expect(await computePairingJoinSecretHash(created.pairing.joinSecret)).toMatch(/^[0-9a-f]{64}$/);

    // Compact QR encoding works with candidates: [] and stays well under 2100B
    const qrValue = encodeMobileInvitation({
      version: 1,
      hubId: "hub-contract-1",
      hubName: "Studio Mac",
      spkiSHA256: SAMPLE_SPKI,
      invitationId: "11111111-2222-4333-8444-555555555555",
      invitationToken: "invite-secret-token-12345678901234567890123",
      expiresAt: created.pairing.expiresAt,
      candidates: [],
      p2pPairing: created.pairing,
    });
    expect(Buffer.byteLength(qrValue, "utf8")).toBeLessThan(1000);
    const decodedQr = decodeQrData(qrValue);
    expect(decodedQr.candidates).toEqual([]);
    expect(decodedQr.p2pPairing).toEqual({
      s: created.pairing.sessionId,
      k: created.pairing.joinSecret,
      e: created.pairing.expiresAt,
    });
    const expanded = decodeMobileP2pPairing(decodedQr.p2pPairing as never);
    expect(expanded).toEqual({
      sessionId: created.pairing.sessionId,
      joinSecret: created.pairing.joinSecret,
      expiresAt: created.pairing.expiresAt,
    });

    // Wrong joinSecret fails with 403 invalid_invite_proof
    const chWrong = await env.signalJson("/v1/challenge");
    const wrongJoin = await env.signalJson("/v1/pairing/join", {
      headers: { "X-Kulo-Signal-Register-Secret": DEV_SECRET },
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: makeAppleKeyId(10),
        attestationObject: randomBytes(16).toString("base64url"),
        challenge: chWrong.body.challenge,
        env: "production",
        sessionId: expanded.sessionId,
        inviteProof: "wrong-join-secret-0123456789",
      },
    });
    expect(wrongJoin.status).toBe(403);
    expect(wrongJoin.body.code).toBe("invalid_invite_proof");

    // Correct joinSecret from decoded compact QR succeeds with clientPairingToken (kpp1.*)
    const chGood = await env.signalJson("/v1/challenge");
    const goodJoin = await env.signalJson("/v1/pairing/join", {
      headers: { "X-Kulo-Signal-Register-Secret": DEV_SECRET },
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: makeAppleKeyId(11),
        attestationObject: randomBytes(16).toString("base64url"),
        challenge: chGood.body.challenge,
        env: "production",
        sessionId: expanded.sessionId,
        inviteProof: expanded.joinSecret,
      },
    });
    expect(goodJoin.status).toBe(200);
    expect(String(goodJoin.body.clientPairingToken).startsWith("kpp1.")).toBe(true);
    expect(Array.isArray(goodJoin.body.iceServers)).toBe(true);

    // Hub cancels pairing session -> real DELETE /v1/pairing/session succeeds & clears connector pairingSession
    await env.coordinator.cancelPairingSession("invite-p2p-1");
    expect(env.connectorConfigs.at(-1)?.pairingSession).toBeUndefined();

    // Subsequent join on cancelled session returns 404 pairing_session_not_found
    const chAfter = await env.signalJson("/v1/challenge");
    const afterCancel = await env.signalJson("/v1/pairing/join", {
      headers: { "X-Kulo-Signal-Register-Secret": DEV_SECRET },
      body: {
        attestPlatform: "apple_app_attest",
        platform: "ios",
        bundleId: "io.kulo.app",
        keyId: makeAppleKeyId(12),
        attestationObject: randomBytes(16).toString("base64url"),
        challenge: chAfter.body.challenge,
        env: "production",
        sessionId: expanded.sessionId,
        inviteProof: expanded.joinSecret,
      },
    });
    expect(afterCancel.status).toBe(404);
    expect(afterCancel.body.code).toBe("pairing_session_not_found");
  });
});
