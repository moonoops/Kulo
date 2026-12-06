import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildCloudP2pGrantVoucherMessage, buildCloudP2pHubRevokeProofMessage,
  buildCloudP2pHubWsProofMessage, CLOUD_P2P_SYNTHETIC_ORIGIN, decodeMobileP2pPairing,
  KULO_OFFICIAL_P2P_SIGNAL_ORIGIN as SIG_ORIGIN, redactSensitiveText,
} from "@kulo/protocol";
import {
  buildHubGrantVoucherMessage, buildHubRevokeProofMessage, buildHubWsProofMessage,
  computePairingJoinSecretHash, createConfiguredSignalHandler, deriveRoomId,
  deriveSignalDeviceHash, InMemorySignalAuthStateStore, parseHubWsProofHeader,
  unsealPairingToken, unsealSignalToken, verifyHubGrantVoucher,
  verifyHubRevokeProof, verifyHubWsProof,
} from "@kulo/p2p-signal";
import { NodeSignalRoomBroker } from "../packages/p2p-signal/src/adapters/node-server.js";
import {
  CLUSTER_KULO_CLOUD_P2P_CAPABILITY as P2P_CAP, CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES as CAPS, TIER3_FIXED_FILES,
} from "../packages/hub/src/cluster-sync-paths.js";
import {
  collectSnapshotIdentityFiles, requiredSnapshotCapabilities, validateSnapshotForStaging,
} from "../packages/hub/src/cluster-sync-extras.js";
import { CloudP2pCoordinator } from "../packages/hub/src/cloud-p2p-coordinator.js";
import { CLOUD_P2P_CONFIG_FILE, CLOUD_P2P_VAULT_REF, CloudP2pStore } from "../packages/hub/src/cloud-p2p-store.js";
import { hasRequiredStartupSecrets, isOptionalPushVaultRef } from "../packages/hub/src/connection-vault.js";
import { handleCloudP2pRoutes } from "../packages/hub/src/http/cloud-p2p-routes.js";
import { MobileConnector, type MobileConnectorCloudP2pConfig } from "../packages/hub/src/mobile-connector.js";
import {
  buildMobileProfile, encodeMobileInvitation, isStoredMobileInvitation, parseMobileMetadata,
} from "../packages/hub/src/mobile-pairing.js";
import { useTempDir } from "./helpers/temp-env.js";

const SAMPLE_SPKI = "cd".repeat(32);
const HASH_A = "11".repeat(32);
const HASH_B = "22".repeat(32);
const HUB_TOKEN = `kps1.k1.${"A".repeat(48)}`;
const SEAL_SETTING = "k1:" + Buffer.alloc(32, 0x51).toString("base64url");
const DEV_SECRET = Buffer.alloc(32, 0x67).toString("base64url");

function makeVault(avail = true) {
  const data = new Map<string, Record<string, string>>();
  const locked = () => Object.assign(new Error("Vault is locked"), { code: "connection_vault_locked", status: 503 });
  const guard = () => {
    if (!vault.available) throw locked();
  };
  const vault = {
    available: avail, data,
    async ready() {
      return vault.available
        ? { available: true as const }
        : { available: false as const, error: "connection_vault_locked", message: "Vault is locked" };
    },
    async get(ref: string) {
      guard();
      const v = data.get(ref);
      return v ? { ...v } : undefined;
    },
    async set(ref: string, fields: Record<string, string>) {
      guard();
      data.set(ref, { ...fields });
    },
    async delete(ref: string) {
      guard();
      data.delete(ref);
    },
  };
  return vault;
}

const mockStatus = (hubId: string) => ({
  hubId, spkiSHA256: SAMPLE_SPKI, boundPort: 7790, candidates: [],
  tailscale: { mode: "unavailable" as const, state: "Stopped", loginAvailable: false },
});

const attestPayload = (seed: number, challenge: unknown, extra: Record<string, unknown>) => ({
  attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app",
  keyId: Buffer.alloc(32, seed).toString("base64"),
  attestationObject: randomBytes(16).toString("base64url"),
  challenge, env: "production", ...extra,
});

function decodeQrData(uri: string): Record<string, unknown> {
  const data = new URL(uri).searchParams.get("data");
  if (!data) throw new Error("Missing QR data parameter");
  return JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as Record<string, unknown>;
}

async function makeCoord(hubId: string, opts: Partial<ConstructorParameters<typeof CloudP2pCoordinator>[0]> & { activeStatus?: ReturnType<typeof mockStatus> } = {}) {
  const dir = useTempDir("kulo-cloud-p2p-", { realpath: false });
  const vault = makeVault(true);
  const cfgs: MobileConnectorCloudP2pConfig[] = [];
  const status = opts.activeStatus ?? mockStatus(hubId);
  const coordinator = new CloudP2pCoordinator({
    stateDir: dir, hubId,
    connectionManager: { localVault: vault, rememberSecrets() {} },
    mobileConnector: {
      async configureCloudP2P(c) {
        cfgs.push(c);
      },
      activeStatus: "activeStatus" in opts ? opts.activeStatus : status,
      async status() {
        return status;
      },
    },
    ...opts,
  });
  await coordinator.ready;
  return { dir, vault, cfgs, coordinator };
}

async function setupSignalHarness() {
  let clock = Date.UTC(2026, 2, 15, 12, 0, 0);
  const authStore = new InMemorySignalAuthStateStore();
  const broker = new NodeSignalRoomBroker({ authStore, now: () => clock });
  const { handler, sealKeys } = await createConfiguredSignalHandler({
    APPLE_TEAM_ID: "TESTTEAM42", SIGNAL_SEAL_KEYS: SEAL_SETTING,
    ATTEST_MODE: "secret", SIGNAL_REGISTER_SECRET: DEV_SECRET, ALLOW_SANDBOX_ATTEST: "true",
  }, authStore, broker, { now: () => clock });
  const env = await makeCoord("hub-contract-1", {
    now: () => clock, getClusterEpoch: () => 3,
    signalFetch: (req) => handler.fetch(req, { clientKey: "198.51.100.10" }),
  });
  const signalJson = async (route: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers = new Headers(opts.headers);
    if (opts.body !== undefined) headers.set("content-type", "application/json");
    const resp = await handler.fetch(new Request(`${SIG_ORIGIN}${route}`, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }), { clientKey: "198.51.100.20" });
    return { status: resp.status, body: (await resp.json()) as Record<string, unknown> };
  };
  return { ...env, sealKeys, getClock: () => clock, signalJson };
}

describe("CloudP2pStore persistence, Vault locking & multi-device grants", () => {
  it("persists 0600 config, survives locked-vault startup without overwriting disk/vault, and tracks grants", async () => {
    const dir = useTempDir("kulo-cloud-p2p-", { realpath: false });
    const vault = makeVault(true);
    const remembered: string[] = [];
    const persistEvents: Array<{ vaultChanged: boolean }> = [];
    const store1 = new CloudP2pStore({
      stateDir: dir,
      connectionManager: { localVault: vault, rememberSecrets: (v) => remembered.push(...v) },
      onPersist: (info) => persistEvents.push(info),
    });
    await store1.ready;
    expect(store1.enabled).toBe(false);
    await store1.setEnabled(true);
    expect([store1.enabled, Boolean(store1.roomId), Boolean(store1.roomPublicKey), vault.data.has(CLOUD_P2P_VAULT_REF)]).toEqual([true, true, true, true]);
    expect([remembered.some((v) => v.includes("BEGIN PRIVATE KEY")), persistEvents.some((e) => e.vaultChanged)]).toEqual([true, true]);

    const filePath = path.join(dir, CLOUD_P2P_CONFIG_FILE);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(readFileSync(filePath, "utf8")).not.toContain("PRIVATE KEY");

    const future = Date.now() + 86_400_000;
    const saved = await store1.saveDeviceGrant("phone-1", {
      roomId: store1.roomId!, roomEpoch: 1, deviceHash: HASH_A, grantGeneration: 1, expiresAt: future, hubSignalToken: HUB_TOKEN,
    });
    expect([saved.hubGrantReady, remembered.includes(HUB_TOKEN), readFileSync(filePath, "utf8").includes(HUB_TOKEN)]).toEqual([true, true, false]);

    vault.available = false;
    const store2 = new CloudP2pStore({ stateDir: dir, connectionManager: { localVault: vault, rememberSecrets() {} } });
    await store2.ready;
    expect([store2.enabled, store2.vaultAvailable, store2.hubGrantReady, store2.getConnectorCredentials()]).toEqual([true, false, false, undefined]);
    expect(vault.data.get(CLOUD_P2P_VAULT_REF)?.hubSignalToken).toBe(HUB_TOKEN);

    vault.available = true;
    await store2.reloadFromDisk();
    expect([store2.vaultAvailable, store2.hubGrantReady, store2.roomId, store2.getConnectorCredentials()?.hubSignalToken])
      .toEqual([true, true, store1.roomId, HUB_TOKEN]);

    // Multi-device grants, stale generation guard & targeted vs epoch-bumped revoke
    await store2.saveDeviceGrant("phone-2", { roomId: store2.roomId!, roomEpoch: 1, deviceHash: HASH_B, grantGeneration: 3, expiresAt: future });
    expect(store2.getView(true).pairedGrantCount).toBe(2);
    await expect(store2.saveDeviceGrant("phone-2", { roomId: store2.roomId!, roomEpoch: 1, deviceHash: HASH_B, grantGeneration: 2, expiresAt: future }))
      .rejects.toMatchObject({ code: "stale_cloud_p2p_grant", status: 409 });

    const rev = await store2.revokeDeviceGrant("phone-1");
    expect([rev.removed?.deviceHash, rev.roomEpoch, rev.revokeRequest?.bumpRoomEpoch]).toEqual([HASH_A, 1, undefined]);
    expect(rev.revokeRequest?.target).toEqual({ deviceHash: HASH_A, grantGeneration: 1, expiresAt: future });
    expect([store2.getConfig().devices["phone-1"], store2.getConfig().devices["phone-2"]?.grantGeneration]).toEqual([undefined, 3]);
    const bumped = await store2.revokeDeviceGrant("phone-2", { bumpRoomEpoch: true });
    expect([bumped.roomEpoch, bumped.revokeRequest?.bumpRoomEpoch, bumped.revokeRequest?.minRoomEpoch]).toEqual([2, true, 2]);
  });
});

describe("CloudP2pCoordinator Standby suppression, MobileConnector replay & routes", () => {
  it("suppresses P2P while Standby/handover and replays desiredCloudP2P across connector restarts", async () => {
    let standby = true;
    let handover = false;
    const broadcasts: Array<{ enabled: boolean; hubGrantReady: boolean }> = [];
    const ensureConnector = vi.fn();
    const { cfgs, coordinator } = await makeCoord("hub-ha-1", {
      activeStatus: undefined, isStandby: () => standby, isHandoverBarrierActive: () => handover,
      ensureMobileConnector: ensureConnector, getClusterEpoch: () => 5,
      broadcastCloudP2pUpdated: (e) => broadcasts.push({ enabled: e.enabled, hubGrantReady: e.hubGrantReady }),
    });
    await coordinator.setEnabled(true);
    expect(ensureConnector).not.toHaveBeenCalled();
    expect([cfgs.at(-1), broadcasts.at(-1)]).toEqual([{ enabled: false, signalOrigin: SIG_ORIGIN }, { enabled: true, hubGrantReady: false }]);

    standby = false;
    await coordinator.reloadFromDisk();
    expect(ensureConnector).toHaveBeenCalledTimes(1);
    expect(cfgs.at(-1)).toMatchObject({ enabled: true, signalOrigin: SIG_ORIGIN, roomId: coordinator.store.roomId, clusterEpoch: 5 });

    handover = true;
    await coordinator.syncConnector();
    expect(cfgs.at(-1)).toEqual({ enabled: false, signalOrigin: SIG_ORIGIN });

    // MobileConnector replay across restart
    const dir = useTempDir("kulo-connector-", { realpath: false });
    const logFile = path.join(dir, "rpc-log.jsonl");
    const fakeBin = path.join(dir, "fake-connector.mjs");
    writeFileSync(fakeBin, [
      `#!${process.execPath}`,
      `import fs from "node:fs";`,
      `import readline from "node:readline";`,
      `let p2p = { enabled: false, state: "disabled" };`,
      `const mk = () => ({`,
      `  hubId: "hub-replay", spkiSHA256: ${JSON.stringify(SAMPLE_SPKI)}, boundPort: 7790,`,
      `  candidates: [{ route: "p2p", origin: ${JSON.stringify(CLOUD_P2P_SYNTHETIC_ORIGIN)} }],`,
      `  tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false }, p2p,`,
      `});`,
      `readline.createInterface({ input: process.stdin }).on("line", (l) => {`,
      `  if (!l.trim()) return;`,
      `  const m = JSON.parse(l);`,
      `  fs.appendFileSync(${JSON.stringify(logFile)}, l + "\\n");`,
      `  if (m.op === "configureCloudP2P")`,
      `    p2p = { enabled: Boolean(m.params?.enabled), state: m.params?.enabled ? "connected" : "disabled" };`,
      `  const result = m.op === "stop" ? { ok: true } : mk();`,
      `  process.stdout.write(JSON.stringify({ id: m.id, ok: true, result }) + "\\n");`,
      `  if (m.op === "stop") process.exit(0);`,
      `});`,
    ].join("\n"));
    chmodSync(fakeBin, 0o755);

    const conn = new MobileConnector({
      stateDir: dir, hubId: "hub-replay", upstream: async () => "http://127.0.0.1:7788",
      options: { binaryPath: fakeBin, listen: "127.0.0.1:0", systemTailscaleOrigins: [], enableTailscale: false },
    });
    await conn.configureCloudP2P({ enabled: true, signalOrigin: SIG_ORIGIN, roomId: Buffer.alloc(32, 0x33).toString("base64url"), clusterEpoch: 2 });
    expect([conn.desiredCloudP2pConfig?.enabled, conn.routeForOrigin(CLOUD_P2P_SYNTHETIC_ORIGIN)]).toEqual([true, "p2p"]);
    expect((await conn.status()).p2p).toEqual({ enabled: true, state: "connected" });
    await conn.stop();
    expect((await conn.status()).p2p).toEqual({ enabled: true, state: "connected" });
    await conn.close();
    const ops = readFileSync(logFile, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { op: string }).op);
    expect(ops.filter((op) => op === "configureCloudP2P")).toHaveLength(2);
  });

  it("enforces compact P2P QR, HTTP route security gates, Standby sync 4-place guards, and Vault exemption", async () => {
    const expiresAt = Date.now() + 600_000;
    const pairing = { sessionId: Buffer.alloc(16, 0x44).toString("base64url"), joinSecret: Buffer.alloc(16, 0x55).toString("base64url"), expiresAt };
    const qrValue = encodeMobileInvitation({
      version: 1, hubId: "hub-qr-1", hubName: "Home Studio", spkiSHA256: SAMPLE_SPKI,
      invitationId: "11111111-2222-4333-8444-555555555555",
      invitationToken: Buffer.alloc(32, 0x66).toString("base64url"), expiresAt, candidates: [], p2pPairing: pairing,
    });
    expect(Buffer.byteLength(qrValue, "utf8")).toBeLessThanOrEqual(2100);
    const storedBase = {
      id: "11111111-2222-4333-8444-555555555555", deviceId: "device-0123456789abcdef", tokenHash: "aa".repeat(32),
      name: "iPhone", expiresAt, metadata: { hubName: "Home Studio", spkiSHA256: SAMPLE_SPKI, candidates: [] },
    };
    expect(isStoredMobileInvitation({ ...storedBase, p2pPairing: pairing })).toBe(true);
    expect(isStoredMobileInvitation({ ...storedBase, p2pPairing: { sessionId: "bad", joinSecret: "x", expiresAt: 0 } })).toBe(false);
    const meta = parseMobileMetadata({
      hubName: "Home Studio", spkiSHA256: SAMPLE_SPKI, candidates: [],
      cloudP2PPolicy: { enabled: true, signalOrigin: SIG_ORIGIN, hubGrantReady: true, roomId: Buffer.alloc(32, 0x77).toString("base64url"), roomEpoch: 1 },
    }, undefined, true);
    expect([meta.candidates, meta.cloudP2PPolicy?.enabled]).toEqual([[], true]);
    expect(() => parseMobileMetadata({ hubName: "Home Studio", spkiSHA256: SAMPLE_SPKI, candidates: [] })).toThrow();
    expect(buildMobileProfile("hub-qr-1", { id: "device-0123456789abcdef", name: "iPhone", pairedAt: 1 }, meta).cloudP2PPolicy?.enabled).toBe(true);

    // HTTP route security gates
    const { coordinator } = await makeCoord("hub-http-1");
    async function invoke(method: string, pathname: string, opts: { body?: Record<string, unknown>; authority?: Record<string, unknown>; query?: string } = {}) {
      let status = 0;
      let payload: unknown;
      const headers = new Map<string, string>();
      await handleCloudP2pRoutes({
        req: { method, headers: {} } as unknown as IncomingMessage,
        res: { setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v) } as unknown as ServerResponse,
        pathname, parsedUrl: new URL(`https://hub.test${pathname}${opts.query ?? ""}`),
        authority: {
          principalId: "owner-1", hasOwnerHubControl: true, hasSecureOwnerTransport: true,
          isVerifiedMobileConnector: false, isTrustedMobilePeer: false, isMobilePrincipal: false,
          authSource: "bearer", isSshPrincipal: false, ...opts.authority,
        } as never,
        readJsonObject: async () => opts.body ?? {},
        sendJson: (_r, code, data) => {
          status = code;
          payload = data;
        },
      }, { coordinator, requireMobileConnector() {} });
      return { status, payload, headers };
    }
    const cfgPath = "/api/mobile/cloud/p2p/config";
    const vPath = "/api/mobile/cloud/p2p/voucher";
    const mobileAuth = { principalId: "phone-1", isVerifiedMobileConnector: true, isTrustedMobilePeer: true, authSource: "bearer" };
    await expect(
      invoke("PUT", cfgPath, { body: { enabled: true }, authority: { hasSecureOwnerTransport: false } }),
    ).rejects.toMatchObject({ status: 403, code: "apns_secure_transport_required" });
    const putOk = await invoke("PUT", cfgPath, { body: { enabled: true } });
    expect([putOk.status, putOk.headers.get("cache-control"), (putOk.payload as { enabled: boolean }).enabled])
      .toEqual([200, "no-store", true]);
    await expect(invoke("POST", vPath, { authority: { authSource: "local" } }))
      .rejects.toMatchObject({ status: 403, code: "mobile_tls_required" });
    await expect(invoke("POST", vPath, { query: "?token=leak", authority: mobileAuth }))
      .rejects.toMatchObject({ status: 403, code: "mobile_tls_required" });
    const vOk = await invoke("POST", vPath, { authority: mobileAuth });
    expect([vOk.status, (vOk.payload as { deviceId: string }).deviceId]).toEqual([200, "phone-1"]);
    const m405 = await invoke("DELETE", cfgPath);
    expect([m405.status, m405.headers.get("allow")]).toEqual([405, "GET, PUT"]);

    // 4-place Standby sync guards & Vault exemption
    expect(TIER3_FIXED_FILES).toContain(CLOUD_P2P_CONFIG_FILE);
    expect(CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS).toContain(CLOUD_P2P_CONFIG_FILE);
    expect(CAPS.has(P2P_CAP)).toBe(true);
    expect(requiredSnapshotCapabilities({ sqlite: [], files: [{ path: "kulo-devices.json" }] })).not.toContain(P2P_CAP);
    expect(requiredSnapshotCapabilities({ sqlite: [], files: [{ path: "kulo-devices.json" }, { path: CLOUD_P2P_CONFIG_FILE }] })).toContain(P2P_CAP);
    const older = new Set([...CAPS].filter((c) => c !== P2P_CAP));
    const snap = { sqlite: [], files: [{ path: CLOUD_P2P_CONFIG_FILE }] };
    expect(() => validateSnapshotForStaging(snap, older)).toThrow(new RegExp(P2P_CAP));
    expect(() => validateSnapshotForStaging(snap, CAPS)).not.toThrow();

    const stateDir = useTempDir("kulo-identity-state-", { realpath: false });
    const snapsDir = path.join(stateDir, "snapshots");
    mkdirSync(snapsDir, { recursive: true });
    writeFileSync(path.join(stateDir, CLOUD_P2P_CONFIG_FILE), '{"enabled":true}\n');
    writeFileSync(path.join(stateDir, "identity-note.md"), "hello\n");
    const rels = collectSnapshotIdentityFiles(stateDir, stateDir, snapsDir).map((e) => e.relPath);
    expect(rels).not.toContain(`identity/${CLOUD_P2P_CONFIG_FILE}`);
    expect(rels).toContain("identity/identity-note.md");
    expect(isOptionalPushVaultRef(CLOUD_P2P_VAULT_REF)).toBe(false);
    expect(await hasRequiredStartupSecrets({ storedRefs: async () => [CLOUD_P2P_VAULT_REF, "apns:auth-key", "health:default"] })).toBe(false);
    expect(await hasRequiredStartupSecrets({ storedRefs: async () => [CLOUD_P2P_VAULT_REF, "connection-1234"] })).toBe(true);
  });
});

describe("@kulo/protocol + Hub <-> @kulo/p2p-signal bidirectional contract", () => {
  it("aligns Ed25519 roomId derivation and all three signed canonical messages byte-for-byte", async () => {
    const { coordinator, getClock } = await setupSignalHarness();
    const { roomId, roomPublicKey } = await coordinator.store.ensureRoomKeyPair();
    expect(roomId).toBe(await deriveRoomId(roomPublicKey));

    const vF = { roomId, hubId: "hub-contract-1", deviceId: "mobile-iphone-1", spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp: getClock() + 300_000 };
    expect(Buffer.from(buildCloudP2pGrantVoucherMessage(vF))).toEqual(Buffer.from(buildHubGrantVoucherMessage(vF)));
    const wF = { roomId, clusterEpoch: 7, ts: getClock(), nonce: "ws-nonce-0123456789" };
    expect(Buffer.from(buildCloudP2pHubWsProofMessage(wF))).toEqual(Buffer.from(buildHubWsProofMessage(wF)));
    const rF = { roomId, targetDeviceHash: "cd".repeat(32), targetGrantGeneration: 2, bumpRoomEpoch: false, ts: getClock(), nonce: "revoke-nonce-01234567" };
    expect(Buffer.from(buildCloudP2pHubRevokeProofMessage(rF))).toEqual(Buffer.from(buildHubRevokeProofMessage(rF)));

    const parsed = parseHubWsProofHeader(coordinator.store.signHubWsProof(7)!);
    expect(parsed).toBeDefined();
    const checkWs = (clusterEpoch: number) => verifyHubWsProof({
      roomId, roomPublicKey, clusterEpoch, ts: parsed!.ts, nonce: parsed!.nonce, signature: parsed!.signature, now: getClock(),
    });
    expect([await checkWs(7), await checkWs(8)]).toEqual([true, false]);
  });

  it("completes voucher -> /v1/signal/grant -> saveMobileGrant -> single-device /v1/signal/revoke", async () => {
    const env = await setupSignalHarness();
    await env.coordinator.setEnabled(true);
    const regHdr = { "X-Kulo-Signal-Register-Secret": DEV_SECRET };

    const voucherBody = (v: Awaited<ReturnType<typeof env.coordinator.issueVoucher>>, over: Record<string, unknown> = {}) => {
      const { signalOrigin: _, ...fields } = v;
      return { ...fields, ...over };
    };

    async function grantDevice(deviceId: string, seed: number) {
      const voucher = await env.coordinator.issueVoucher(deviceId);
      expect(await verifyHubGrantVoucher({ ...voucher, now: env.getClock() })).toBe(true);
      const ch = await env.signalJson("/v1/challenge");
      expect(ch.status).toBe(200);
      const body = attestPayload(seed, ch.body.challenge, voucherBody(voucher));
      const res = await env.signalJson("/v1/signal/grant", { headers: regHdr, body });
      expect(res.status).toBe(200);
      const [cTok, hTok] = [String(res.body.clientSignalToken), String(res.body.hubSignalToken)];
      expect([cTok.startsWith("kps1."), hTok.startsWith("kps1.")]).toEqual([true, true]);
      expect(redactSensitiveText(`leaked ${cTok} ${hTok}`, [], { definiteOnly: true }))
        .toBe("leaked [已隐藏] [已隐藏]");
      expect(await unsealSignalToken(env.sealKeys, hTok, env.getClock()))
        .toMatchObject({ scope: "hub", roomId: voucher.roomId });
      const deviceHash = await deriveSignalDeviceHash("apple_app_attest", body.keyId);
      const saved = await env.coordinator.saveMobileGrant(deviceId, {
        roomId: voucher.roomId, roomEpoch: Number(res.body.roomEpoch), deviceHash,
        grantGeneration: Number(res.body.grantGeneration), expiresAt: Number(res.body.expiresAt), hubSignalToken: hTok,
      });
      expect(saved).toMatchObject({ ok: true, roomId: voucher.roomId, roomEpoch: 1, hubGrantReady: true });
      return { voucher, deviceHash, hubTok: hTok };
    }

    const badV = await env.coordinator.issueVoucher("mobile-tampered");
    const badRes = await env.signalJson("/v1/signal/grant", {
      headers: regHdr,
      body: attestPayload(99, (await env.signalJson("/v1/challenge")).body.challenge, voucherBody(badV, { deviceId: "different-device-id" })),
    });
    expect([badRes.status, badRes.body.code]).toEqual([401, "invalid_voucher"]);

    const [phoneA, phoneB] = [await grantDevice("phone-a", 1), await grantDevice("phone-b", 2)];
    expect(env.coordinator.getView(true).pairedGrantCount).toBe(2);
    expect(env.cfgs.at(-1)).toMatchObject({
      enabled: true, signalOrigin: SIG_ORIGIN, roomId: phoneA.voucher.roomId, hubSignalToken: phoneB.hubTok, clusterEpoch: 3,
    });

    const spy = new CloudP2pStore({
      stateDir: env.dir, now: env.getClock, connectionManager: { localVault: env.vault, rememberSecrets() {} },
    });
    await spy.ready;
    const { removed, revokeRequest: revReq } = await spy.revokeDeviceGrant("phone-a");
    expect([removed?.deviceHash, revReq?.bumpRoomEpoch]).toEqual([phoneA.deviceHash, undefined]);
    expect(await verifyHubRevokeProof({
      roomId: revReq!.roomId, roomPublicKey: revReq!.roomPublicKey,
      targetDeviceHash: revReq!.target!.deviceHash, targetGrantGeneration: revReq!.target!.grantGeneration,
      ts: revReq!.ts, nonce: revReq!.nonce, signature: revReq!.signature, now: env.getClock(),
    })).toBe(true);

    const revResp = await env.signalJson("/v1/signal/revoke", { body: revReq });
    expect([revResp.status, revResp.body]).toEqual([200, expect.objectContaining({ ok: true, minRoomEpoch: 1 })]);
    const replay = await env.signalJson("/v1/signal/revoke", { body: revReq });
    expect([replay.status, replay.body.code]).toEqual([401, "invalid_revoke_signature"]);

    await env.coordinator.reloadFromDisk();
    const cfg = env.coordinator.store.getConfig();
    expect([env.coordinator.getView(true).pairedGrantCount, cfg.devices["phone-b"]?.deviceHash, cfg.devices["phone-a"]])
      .toEqual([1, phoneB.deviceHash, undefined]);
  });

  it("completes 10-minute pairing session create -> compact QR -> /v1/pairing/join -> DELETE cancel", async () => {
    const env = await setupSignalHarness();
    await env.coordinator.setEnabled(true);
    const created = await env.coordinator.createPairingSession({ spkiSHA256: SAMPLE_SPKI });
    created.bindInvitation("invite-p2p-1");
    expect(created.pairing.sessionId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(created.pairing.joinSecret.length).toBeGreaterThanOrEqual(16);

    const ps = env.cfgs.at(-1)?.pairingSession;
    expect([ps?.sessionId, ps?.hubPairingToken.startsWith("kpp1."), redactSensitiveText(ps!.hubPairingToken, [], { definiteOnly: true })])
      .toEqual([created.pairing.sessionId, true, "[已隐藏]"]);
    expect(await unsealPairingToken(env.sealKeys, ps!.hubPairingToken, env.getClock())).toMatchObject({ scope: "pairing_hub", sessionId: created.pairing.sessionId });
    expect(await computePairingJoinSecretHash(created.pairing.joinSecret)).toMatch(/^[0-9a-f]{64}$/);

    const qrValue = encodeMobileInvitation({
      version: 1, hubId: "hub-contract-1", hubName: "Studio Mac", spkiSHA256: SAMPLE_SPKI,
      invitationId: "11111111-2222-4333-8444-555555555555",
      invitationToken: "invite-secret-token-12345678901234567890123",
      expiresAt: created.pairing.expiresAt, candidates: [], p2pPairing: created.pairing,
    });
    expect(Buffer.byteLength(qrValue, "utf8")).toBeLessThan(1000);
    const decoded = decodeQrData(qrValue);
    expect([decoded.candidates, decoded.p2pPairing]).toEqual([[], { s: created.pairing.sessionId, k: created.pairing.joinSecret, e: created.pairing.expiresAt }]);
    const expanded = decodeMobileP2pPairing(decoded.p2pPairing as never);
    expect(expanded).toEqual(created.pairing);

    const tryJoin = async (seed: number, inviteProof: string) => env.signalJson("/v1/pairing/join", {
      headers: { "X-Kulo-Signal-Register-Secret": DEV_SECRET },
      body: attestPayload(seed, (await env.signalJson("/v1/challenge")).body.challenge, { sessionId: expanded.sessionId, inviteProof }),
    });
    const wrong = await tryJoin(10, "wrong-join-secret-0123456789");
    expect([wrong.status, wrong.body.code]).toEqual([403, "invalid_invite_proof"]);
    const good = await tryJoin(11, expanded.joinSecret);
    expect([good.status, String(good.body.clientPairingToken).startsWith("kpp1."), Array.isArray(good.body.iceServers)]).toEqual([200, true, true]);
    await env.coordinator.cancelPairingSession("invite-p2p-1");
    expect(env.cfgs.at(-1)?.pairingSession).toBeUndefined();
    const afterCancel = await tryJoin(12, expanded.joinSecret);
    expect([afterCancel.status, afterCancel.body.code]).toEqual([404, "pairing_session_not_found"]);
  });
});
