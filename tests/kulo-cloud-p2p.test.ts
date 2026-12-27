import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { PassThrough, Duplex } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import * as S from "@kulo/p2p-signal";
import { NodeSignalRoomBroker } from "../packages/p2p-signal/src/adapters/node-server.js";
import { NodeSignalWebSocket } from "../packages/p2p-signal/src/adapters/node-ws.js";
import {
  CLUSTER_KULO_CLOUD_P2P_CAPABILITY as P2P_CAP, CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES as CAPS, TIER3_FIXED_FILES,
} from "../packages/hub/src/cluster-sync-extras.js";
import { collectSnapshotIdentityFiles, requiredSnapshotCapabilities, validateSnapshotForStaging } from "../packages/hub/src/cluster-sync-extras.js";
import { CloudP2pCoordinator } from "../packages/hub/src/cloud-p2p-coordinator.js";
import { CLOUD_P2P_CONFIG_FILE, CLOUD_P2P_VAULT_REF, CloudP2pStore } from "../packages/hub/src/cloud-p2p-coordinator.js";
import { hasRequiredStartupSecrets, isOptionalPushVaultRef } from "../packages/hub/src/connection-vault.js";
import { handleCloudP2pRoutes } from "../packages/hub/src/http/push-routes.js";
import { MobileConnector, type MobileConnectorCloudP2pConfig } from "../packages/hub/src/mobile-connector.js";
import { buildMobileProfile, encodeMobileInvitation, isStoredMobileInvitation, parseMobileMetadata } from "../packages/hub/src/mobile-pairing.js";
import { createTestVault } from "./helpers/domain-fixtures.js";
import { makeExecutable, useTempDir, writeTree } from "./helpers/temp-env.js";

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const has = (a: unknown, b: object) => expect(a).toMatchObject(b);
const eqBuf = (a: Uint8Array, b: Uint8Array) => eq(Buffer.from(a), Buffer.from(b));
const calls = (f: { mock: { calls: unknown[] } }) => f.mock.calls.length;
const b64 = (n: number, fill: number) => Buffer.alloc(n, fill).toString("base64url");
const noRem = <T>(localVault: T) => ({ localVault, rememberSecrets() {} });
const SIG = P.KULO_OFFICIAL_P2P_SIGNAL_ORIGIN;
const SPKI = "cd".repeat(32);
const [HASH_A, HASH_B] = ["11".repeat(32), "22".repeat(32)];
const HUB_TOKEN = `kps1.k1.${"A".repeat(48)}`;
const SEAL_KEY = `k1:${b64(32, 0x51)}`;
const DEV_SECRET = b64(32, 0x67);
const INV_ID = "11111111-2222-4333-8444-555555555555";
const REG_HDR = { "X-Kulo-Signal-Register-Secret": DEV_SECRET };

const mockStatus = (hubId: string, candidates: Array<{ route: string; origin: string }> = []) => ({
  hubId, spkiSHA256: SPKI, boundPort: 7790, candidates,
  tailscale: { mode: "unavailable" as const, state: "Stopped", loginAvailable: false },
});
const attestPayload = (seed: number, challenge: unknown, extra: Record<string, unknown>) => ({
  attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app",
  keyId: Buffer.alloc(32, seed).toString("base64"),
  attestationObject: randomBytes(16).toString("base64url"), challenge, env: "production", ...extra,
});
const makeQr = (hubId: string, p2pPairing: { sessionId: string; joinSecret: string; expiresAt: number }, token = b64(32, 0x66)) =>
  encodeMobileInvitation({
    version: 1, hubId, hubName: "Home Studio", spkiSHA256: SPKI, invitationId: INV_ID,
    invitationToken: token, expiresAt: p2pPairing.expiresAt, candidates: [], p2pPairing,
  });

async function makeCoord(
  hubId: string,
  opts: Partial<ConstructorParameters<typeof CloudP2pCoordinator>[0]> & { activeStatus?: ReturnType<typeof mockStatus> } = {},
) {
  const dir = useTempDir("kulo-cloud-p2p-", { realpath: false });
  const tv = createTestVault({ stateDir: dir });
  const cfgs: MobileConnectorCloudP2pConfig[] = [];
  const status = opts.activeStatus ?? mockStatus(hubId);
  const coordinator = new CloudP2pCoordinator({
    stateDir: dir, hubId, connectionManager: noRem(tv.liveVault),
    mobileConnector: {
      async configureCloudP2P(c) { cfgs.push(c); },
      activeStatus: "activeStatus" in opts ? opts.activeStatus : status,
      status: async () => status,
    },
    ...opts,
  });
  await coordinator.ready;
  return { dir, vault: tv.liveVault, cfgs, coordinator };
}

async function setupSignalHarness() {
  const clock = Date.UTC(2026, 2, 15, 12, 0, 0);
  const authStore = new S.InMemorySignalAuthStateStore();
  const broker = new NodeSignalRoomBroker({ authStore, now: () => clock });
  const { handler, sealKeys } = await S.createConfiguredSignalHandler({
    APPLE_TEAM_ID: "TESTTEAM42", SIGNAL_SEAL_KEYS: SEAL_KEY,
    ATTEST_MODE: "secret", SIGNAL_REGISTER_SECRET: DEV_SECRET, ALLOW_SANDBOX_ATTEST: "true",
  }, authStore, broker, { now: () => clock });
  const env = await makeCoord("hub-contract-1", {
    now: () => clock, getClusterEpoch: () => 3,
    signalFetch: (req) => handler.fetch(req, { clientKey: "198.51.100.10" }),
  });
  const signalJson = async (route: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers = new Headers(opts.headers);
    if (opts.body !== undefined) headers.set("content-type", "application/json");
    const resp = await handler.fetch(new Request(`${SIG}${route}`, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers, ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
    }), { clientKey: "198.51.100.20" });
    return { status: resp.status, body: (await resp.json()) as Record<string, unknown> };
  };
  const chall = async () => (await signalJson("/v1/challenge")).body.challenge;
  return { ...env, sealKeys, clock, signalJson, chall };
}

describe("CloudP2pStore persistence, Vault & grants", () => {
  it("persists 0600 config, survives locked vault & revokes", async () => {
    const dir = useTempDir("kulo-cloud-p2p-", { realpath: false });
    const tv = createTestVault({ stateDir: dir });
    const remembered: string[] = [];
    const persistEvents: Array<{ vaultChanged: boolean }> = [];
    const store1 = new CloudP2pStore({
      stateDir: dir,
      connectionManager: { localVault: tv.liveVault, rememberSecrets: (v) => remembered.push(...v) },
      onPersist: (info) => persistEvents.push(info),
    });
    await store1.ready;
    is(store1.enabled, true);
    await store1.setEnabled(false);
    is(store1.enabled, false);
    await store1.setEnabled(true);
    const refs = await tv.liveVault.storedRefs();
    eq([store1.enabled, Boolean(store1.roomId), Boolean(store1.roomPublicKey), refs.includes(CLOUD_P2P_VAULT_REF)], [true, true, true, true]);
    eq([remembered.some((v) => v.includes("BEGIN PRIVATE KEY")), persistEvents.some((e) => e.vaultChanged)], [true, true]);
    const filePath = path.join(dir, CLOUD_P2P_CONFIG_FILE);
    is(statSync(filePath).mode & 0o777, 0o600);
    expect(readFileSync(filePath, "utf8")).not.toContain("PRIVATE KEY");

    const future = Date.now() + 86_400_000;
    const grant = (s: CloudP2pStore, id: string, deviceHash: string, gen: number, tok?: string) =>
      s.saveDeviceGrant(id, {
        roomId: store1.roomId!, roomEpoch: 1, deviceHash, grantGeneration: gen,
        expiresAt: future, ...(tok && { hubSignalToken: tok }),
      });
    const saved = await grant(store1, "phone-1", HASH_A, 1, HUB_TOKEN);
    eq([saved.hubGrantReady, remembered.includes(HUB_TOKEN), readFileSync(filePath, "utf8").includes(HUB_TOKEN)], [true, true, false]);

    tv.lock();
    const store2 = new CloudP2pStore({ stateDir: dir, connectionManager: noRem(tv.liveVault) });
    await store2.ready;
    eq([store2.enabled, store2.vaultAvailable, store2.hubGrantReady, store2.getConnectorCredentials()], [true, false, false, undefined]);

    tv.unlock();
    is((await tv.liveVault.get(CLOUD_P2P_VAULT_REF))?.hubSignalToken, HUB_TOKEN);
    await store2.reloadFromDisk();
    eq([store2.vaultAvailable, store2.hubGrantReady, store2.roomId, store2.getConnectorCredentials()?.hubSignalToken], [
      true, true, store1.roomId, HUB_TOKEN,
    ]);

    await grant(store2, "phone-2", HASH_B, 3);
    is(store2.getView(true).pairedGrantCount, 2);
    await expect(grant(store2, "phone-2", HASH_B, 2)).rejects.toMatchObject({ code: "stale_cloud_p2p_grant", status: 409 });

    const rev = await store2.revokeDeviceGrant("phone-1");
    eq([rev.removed?.deviceHash, rev.roomEpoch, rev.revokeRequest?.bumpRoomEpoch], [HASH_A, 1, undefined]);
    eq(rev.revokeRequest?.target, { deviceHash: HASH_A, grantGeneration: 1, expiresAt: future });
    eq([store2.getConfig().devices["phone-1"], store2.getConfig().devices["phone-2"]?.grantGeneration], [undefined, 3]);
    const bumped = await store2.revokeDeviceGrant("phone-2", { bumpRoomEpoch: true });
    eq([bumped.roomEpoch, bumped.revokeRequest?.bumpRoomEpoch, bumped.revokeRequest?.minRoomEpoch], [2, true, 2]);
  });
});

describe("CloudP2pCoordinator Standby, replay & routes", () => {
  it("suppresses Standby/handover & replays MobileConnector", async () => {
    let [standby, handover] = [true, false];
    const broadcasts: Array<{ enabled: boolean; hubGrantReady: boolean }> = [];
    const ensureConnector = vi.fn();
    const { cfgs, coordinator } = await makeCoord("hub-ha-1", {
      activeStatus: undefined, isStandby: () => standby, isHandoverBarrierActive: () => handover,
      ensureMobileConnector: ensureConnector, getClusterEpoch: () => 5,
      broadcastCloudP2pUpdated: (e) => broadcasts.push({ enabled: e.enabled, hubGrantReady: e.hubGrantReady }),
    });
    await coordinator.setEnabled(true);
    eq([calls(ensureConnector), cfgs.at(-1), broadcasts.at(-1)], [0, { enabled: false, signalOrigin: SIG }, { enabled: true, hubGrantReady: false }]);
    is(coordinator.hasActiveTransportNeed(), false);
    standby = false;
    await coordinator.reloadFromDisk();
    is(calls(ensureConnector), 1);
    has(cfgs.at(-1)!, { enabled: true, signalOrigin: SIG, roomId: coordinator.store.roomId, clusterEpoch: 5 });
    await coordinator.setEnabled(false);
    is(coordinator.hasActiveTransportNeed(), false);
    await coordinator.setEnabled(true);
    handover = true;
    await coordinator.syncConnector();
    eq(cfgs.at(-1), { enabled: false, signalOrigin: SIG });

    const dir = useTempDir("kulo-connector-", { realpath: false });
    const logFile = path.join(dir, "rpc-log.jsonl");
    const baseSt = mockStatus("hub-replay", [{ route: "p2p", origin: P.CLOUD_P2P_SYNTHETIC_ORIGIN }]);
    const fakeBin = makeExecutable(dir, "fake-connector.mjs", [
      `#!${process.execPath}`,
      `import fs from "node:fs"; import rl from "node:readline";`,
      `let p2p = { enabled: false, state: "disabled" }; const st = ${JSON.stringify(baseSt)};`,
      `rl.createInterface({ input: process.stdin }).on("line", (l) => {`,
      `  if (!l.trim()) return; const m = JSON.parse(l);`,
      `  fs.appendFileSync(${JSON.stringify(logFile)}, l + "\\n");`,
      `  if (m.op === "configureCloudP2P") p2p = { enabled: !!m.params?.enabled, state: m.params?.enabled ? "connected" : "disabled" };`,
      `  process.stdout.write(JSON.stringify({ id: m.id, ok: true, result: m.op === "stop" ? { ok: true } : { ...st, p2p } }) + "\\n");`,
      `  if (m.op === "stop") process.exit(0);`,
      `});`,
    ].join("\n"));

    const conn = new MobileConnector({
      stateDir: dir, hubId: "hub-replay", upstream: async () => "http://127.0.0.1:7788",
      options: { binaryPath: fakeBin, listen: "127.0.0.1:0", systemTailscaleOrigins: [], enableTailscale: false },
    });
    await conn.configureCloudP2P({ enabled: true, signalOrigin: SIG, roomId: b64(32, 0x33), clusterEpoch: 2 });
    eq([conn.desiredCloudP2pConfig?.enabled, conn.routeForOrigin(P.CLOUD_P2P_SYNTHETIC_ORIGIN)], [true, "p2p"]);
    eq((await conn.status()).p2p, { enabled: true, state: "connected" });
    await conn.stop();
    eq((await conn.status()).p2p, { enabled: true, state: "connected" });
    await conn.close();
    const ops = readFileSync(logFile, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { op: string }).op);
    is(ops.filter((op) => op === "configureCloudP2P").length, 2);
  });

  it("enforces QR, HTTP gates, Standby sync & Vault rules", async () => {
    const expiresAt = Date.now() + 600_000;
    const pairing = { sessionId: b64(16, 0x44), joinSecret: b64(16, 0x55), expiresAt };
    expect(Buffer.byteLength(makeQr("hub-qr-1", pairing), "utf8")).toBeLessThanOrEqual(2100);
    const storedBase = {
      id: INV_ID, deviceId: "device-0123456789abcdef", tokenHash: "aa".repeat(32),
      name: "iPhone", expiresAt, metadata: { hubName: "Home Studio", spkiSHA256: SPKI, candidates: [] },
    };
    eq([
      isStoredMobileInvitation({ ...storedBase, p2pPairing: pairing }),
      isStoredMobileInvitation({ ...storedBase, p2pPairing: { sessionId: "bad", joinSecret: "x", expiresAt: 0 } }),
    ], [true, false]);
    const meta = parseMobileMetadata({
      hubName: "Home Studio", spkiSHA256: SPKI, candidates: [],
      cloudP2PPolicy: { enabled: true, signalOrigin: SIG, hubGrantReady: true, roomId: b64(32, 0x77), roomEpoch: 1 },
    }, undefined, true);
    eq([meta.candidates, meta.cloudP2PPolicy?.enabled], [[], true]);
    expect(() => parseMobileMetadata({ hubName: "Home Studio", spkiSHA256: SPKI, candidates: [] })).toThrow();
    is(buildMobileProfile("hub-qr-1", { id: storedBase.deviceId, name: "iPhone", pairedAt: 1 }, meta).cloudP2PPolicy?.enabled, true);

    const { coordinator } = await makeCoord("hub-http-1");
    const baseAuth = {
      principalId: "owner-1", hasOwnerHubControl: true, hasSecureOwnerTransport: true,
      isVerifiedMobileConnector: false, isTrustedMobilePeer: false, isMobilePrincipal: false,
      authSource: "bearer", isSshPrincipal: false,
    };
    async function invoke(method: string, pathname: string, opts: { body?: Record<string, unknown>; authority?: Record<string, unknown>; query?: string } = {}) {
      let [status, payload] = [0, undefined as any];
      const headers = new Map<string, string>();
      await handleCloudP2pRoutes({
        req: { method, headers: {} } as never,
        res: { setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v) } as never,
        pathname, parsedUrl: new URL(`https://hub.test${pathname}${opts.query ?? ""}`),
        authority: { ...baseAuth, ...opts.authority } as never,
        readJsonObject: async () => opts.body ?? {},
        sendJson: (_r, code, data) => {
          status = code;
          payload = data;
        },
      }, { coordinator, requireMobileConnector() {} });
      return { status, payload, headers };
    }
    const [cfgPath, vPath] = ["/api/mobile/cloud/p2p/config", "/api/mobile/cloud/p2p/voucher"];
    const mobileAuth = { principalId: "phone-1", isVerifiedMobileConnector: true, isTrustedMobilePeer: true, authSource: "bearer" };
    await expect(invoke("PUT", cfgPath, { body: { enabled: true }, authority: { hasSecureOwnerTransport: false } }))
      .rejects.toMatchObject({ status: 403, code: "apns_secure_transport_required" });
    const putOk = await invoke("PUT", cfgPath, { body: { enabled: true } });
    eq([putOk.status, putOk.headers.get("cache-control"), putOk.payload.enabled], [200, "no-store", true]);
    for (const o of [{ authority: { authSource: "local" } }, { query: "?token=leak", authority: mobileAuth }]) {
      await expect(invoke("POST", vPath, o)).rejects.toMatchObject({ status: 403, code: "mobile_tls_required" });
    }
    const vOk = await invoke("POST", vPath, { authority: mobileAuth });
    eq([vOk.status, vOk.payload.deviceId], [200, "phone-1"]);
    const m405 = await invoke("DELETE", cfgPath);
    eq([m405.status, m405.headers.get("allow")], [405, "GET, PUT"]);

    const reqCaps = (files: string[]) => requiredSnapshotCapabilities({ sqlite: [], files: files.map((p) => ({ path: p })) });
    expect(TIER3_FIXED_FILES).toContain(CLOUD_P2P_CONFIG_FILE);
    expect(CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS).toContain(CLOUD_P2P_CONFIG_FILE);
    is(CAPS.has(P2P_CAP), true);
    expect(reqCaps(["kulo-devices.json"])).not.toContain(P2P_CAP);
    expect(reqCaps(["kulo-devices.json", CLOUD_P2P_CONFIG_FILE])).toContain(P2P_CAP);
    const older = new Set([...CAPS].filter((c) => c !== P2P_CAP));
    const snap = { sqlite: [], files: [{ path: CLOUD_P2P_CONFIG_FILE }] };
    expect(() => validateSnapshotForStaging(snap, older)).toThrow(new RegExp(P2P_CAP));
    expect(() => validateSnapshotForStaging(snap, CAPS)).not.toThrow();

    const stateDir = useTempDir("kulo-identity-state-", { realpath: false });
    const snapsDir = path.join(stateDir, "snapshots");
    mkdirSync(snapsDir, { recursive: true });
    writeTree(stateDir, { [CLOUD_P2P_CONFIG_FILE]: '{"enabled":true}\n', "identity-note.md": "hello\n" });
    const rels = collectSnapshotIdentityFiles(stateDir, stateDir, snapsDir).map((e) => e.relPath);
    expect(rels).not.toContain(`identity/${CLOUD_P2P_CONFIG_FILE}`);
    expect(rels).toContain("identity/identity-note.md");
    is(isOptionalPushVaultRef(CLOUD_P2P_VAULT_REF), false);
    const reqSec = (refs: string[]) => hasRequiredStartupSecrets({ storedRefs: async () => refs });
    eq([await reqSec([CLOUD_P2P_VAULT_REF, "apns:auth-key", "health:default"]), await reqSec([CLOUD_P2P_VAULT_REF, "connection-1234"])], [false, true]);
  });
});

describe("@kulo/protocol + Hub <-> @kulo/p2p-signal contract", () => {
  it("aligns roomId & all three signed canonical messages", async () => {
    const { coordinator, clock } = await setupSignalHarness();
    const { roomId, roomPublicKey } = await coordinator.store.ensureRoomKeyPair();
    is(roomId, await S.deriveRoomId(roomPublicKey));
    const vF = { roomId, hubId: "hub-contract-1", deviceId: "mobile-iphone-1", spkiSHA256: SPKI, roomEpoch: 1, voucherExp: clock + 300_000 };
    eqBuf(P.buildCloudP2pGrantVoucherMessage(vF), S.buildHubGrantVoucherMessage(vF));
    const wF = { roomId, clusterEpoch: 7, ts: clock, nonce: "ws-nonce-0123456789" };
    eqBuf(P.buildCloudP2pHubWsProofMessage(wF), S.buildHubWsProofMessage(wF));
    const rF = { roomId, targetDeviceHash: SPKI, targetGrantGeneration: 2, bumpRoomEpoch: false, ts: clock, nonce: "revoke-nonce-01234567" };
    eqBuf(P.buildCloudP2pHubRevokeProofMessage(rF), S.buildHubRevokeProofMessage(rF));

    const p = S.parseHubWsProofHeader(coordinator.store.signHubWsProof(7)!)!;
    expect(p).toBeDefined();
    const chk = (clusterEpoch: number) =>
      S.verifyHubWsProof({ roomId, roomPublicKey, clusterEpoch, ts: p.ts, nonce: p.nonce, signature: p.signature, now: clock });
    eq([await chk(7), await chk(8)], [true, false]);
  });

  it("completes voucher -> grant -> save -> single revoke", async () => {
    const env = await setupSignalHarness();
    await env.coordinator.setEnabled(true);
    const vBody = (v: Awaited<ReturnType<typeof env.coordinator.issueVoucher>>, over = {}) => {
      const { signalOrigin: _, ...fields } = v;
      return { ...fields, ...over };
    };
    const grantDevice = async (deviceId: string, seed: number) => {
      const voucher = await env.coordinator.issueVoucher(deviceId);
      is(await S.verifyHubGrantVoucher({ ...voucher, now: env.clock }), true);
      const body = attestPayload(seed, await env.chall(), vBody(voucher));
      const res = await env.signalJson("/v1/signal/grant", { headers: REG_HDR, body });
      is(res.status, 200);
      const [cTok, hTok] = [String(res.body.clientSignalToken), String(res.body.hubSignalToken)];
      eq([cTok.startsWith("kps1."), hTok.startsWith("kps1.")], [true, true]);
      is(P.redactSensitiveText(`leaked ${cTok} ${hTok}`, [], { definiteOnly: true }), "leaked [已隐藏] [已隐藏]");
      has(await S.unsealSignalToken(env.sealKeys, hTok, env.clock), { scope: "hub", roomId: voucher.roomId });
      const deviceHash = await S.deriveSignalDeviceHash("apple_app_attest", body.keyId);
      const saved = await env.coordinator.saveMobileGrant(deviceId, {
        roomId: voucher.roomId, roomEpoch: Number(res.body.roomEpoch), deviceHash,
        grantGeneration: Number(res.body.grantGeneration), expiresAt: Number(res.body.expiresAt), hubSignalToken: hTok,
      });
      has(saved, { ok: true, roomId: voucher.roomId, roomEpoch: 1, hubGrantReady: true });
      return { voucher, deviceHash, hubTok: hTok };
    };

    const badV = await env.coordinator.issueVoucher("mobile-tampered");
    const badRes = await env.signalJson("/v1/signal/grant", {
      headers: REG_HDR, body: attestPayload(99, await env.chall(), vBody(badV, { deviceId: "different-device-id" })),
    });
    eq([badRes.status, badRes.body.code], [401, "invalid_voucher"]);

    const [phoneA, phoneB] = [await grantDevice("phone-a", 1), await grantDevice("phone-b", 2)];
    is(env.coordinator.getView(true).pairedGrantCount, 2);
    has(env.cfgs.at(-1)!, { enabled: true, signalOrigin: SIG, roomId: phoneA.voucher.roomId, hubSignalToken: phoneB.hubTok, clusterEpoch: 3 });

    const spy = new CloudP2pStore({ stateDir: env.dir, now: () => env.clock, connectionManager: noRem(env.vault) });
    await spy.ready;
    const { removed, revokeRequest: rev } = await spy.revokeDeviceGrant("phone-a");
    eq([removed?.deviceHash, rev?.bumpRoomEpoch], [phoneA.deviceHash, undefined]);
    const r = rev!;
    is(await S.verifyHubRevokeProof({
      roomId: r.roomId, roomPublicKey: r.roomPublicKey, targetDeviceHash: r.target!.deviceHash,
      targetGrantGeneration: r.target!.grantGeneration, ts: r.ts, nonce: r.nonce, signature: r.signature, now: env.clock,
    }), true);

    const revResp = await env.signalJson("/v1/signal/revoke", { body: r });
    eq([revResp.status, revResp.body], [200, expect.objectContaining({ ok: true, minRoomEpoch: 1 })]);
    const replay = await env.signalJson("/v1/signal/revoke", { body: r });
    eq([replay.status, replay.body.code], [401, "invalid_revoke_signature"]);

    await env.coordinator.reloadFromDisk();
    const cfg = env.coordinator.store.getConfig();
    eq([env.coordinator.getView(true).pairedGrantCount, cfg.devices["phone-b"]?.deviceHash, cfg.devices["phone-a"]], [1, phoneB.deviceHash, undefined]);
  });

  it("completes pairing session -> QR -> join -> cancel", async () => {
    const env = await setupSignalHarness();
    await env.coordinator.setEnabled(true);
    const created = await env.coordinator.createPairingSession({ spkiSHA256: SPKI });
    created.bindInvitation("invite-p2p-1");
    expect(created.pairing.sessionId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(created.pairing.joinSecret.length).toBeGreaterThanOrEqual(16);

    const ps = env.cfgs.at(-1)?.pairingSession!;
    eq([ps.sessionId, ps.hubPairingToken.startsWith("kpp1."), P.redactSensitiveText(ps.hubPairingToken, [], { definiteOnly: true })], [
      created.pairing.sessionId, true, "[已隐藏]",
    ]);
    has(await S.unsealPairingToken(env.sealKeys, ps.hubPairingToken, env.clock), { scope: "pairing_hub", sessionId: created.pairing.sessionId });
    expect(await S.computePairingJoinSecretHash(created.pairing.joinSecret)).toMatch(/^[0-9a-f]{64}$/);

    const qr = makeQr("hub-contract-1", created.pairing, "invite-secret-token-12345678901234567890123");
    expect(Buffer.byteLength(qr, "utf8")).toBeLessThan(1000);
    const decoded = JSON.parse(Buffer.from(new URL(qr).searchParams.get("data")!, "base64url").toString("utf8"));
    eq([decoded.candidates, decoded.p2pPairing], [[], { s: created.pairing.sessionId, k: created.pairing.joinSecret, e: created.pairing.expiresAt }]);
    const expanded = P.decodeMobileP2pPairing(decoded.p2pPairing);
    eq(expanded, created.pairing);

    const tryJoin = async (seed: number, inviteProof: string) => env.signalJson("/v1/pairing/join", {
      headers: REG_HDR, body: attestPayload(seed, await env.chall(), { sessionId: expanded.sessionId, inviteProof }),
    });
    const wrong = await tryJoin(10, "wrong-join-secret-0123456789");
    eq([wrong.status, wrong.body.code], [403, "invalid_invite_proof"]);
    const good = await tryJoin(11, expanded.joinSecret);
    eq([good.status, String(good.body.clientPairingToken).startsWith("kpp1."), Array.isArray(good.body.iceServers)], [200, true, true]);
    await env.coordinator.cancelPairingSession("invite-p2p-1");
    is(env.cfgs.at(-1)?.pairingSession, undefined);
    const afterCancel = await tryJoin(12, expanded.joinSecret);
    eq([afterCancel.status, afterCancel.body.code], [404, "pairing_session_not_found"]);
  });

  it("caps trickle_candidate per attempt on Object.prototype keys and rejects __proto__/constructor/prototype", async () => {
    for (const forbidden of ["__proto__", "constructor", "prototype"]) {
      eq(S.parseIncomingSignalMessage(JSON.stringify({
        type: "trickle_candidate", attemptId: forbidden, candidate: "candidate:1 1 UDP 1 127.0.0.1 9 typ host",
      })), { ok: false, reason: "invalid_frame" });
    }
    let now = Date.UTC(2026, 3, 1, 0, 0, 0);
    const broker = new NodeSignalRoomBroker({ now: () => now });
    const mkSock = () => {
      let att: unknown;
      let cbs: { onMessage: (sock: never, data: string) => Promise<void> } | undefined;
      const sent: Array<Record<string, unknown>> = [];
      const sock = {
        sent,
        send: (d: string) => { if (d !== "pong") sent.push(JSON.parse(d) as Record<string, unknown>); },
        close: () => {},
        serializeAttachment: (v: unknown) => { att = structuredClone(v); },
        deserializeAttachment: () => (att === undefined ? undefined : structuredClone(att)),
        attachCallbacks: (c: typeof cbs) => { cbs = c; },
        push: (frame: Record<string, unknown>) => cbs!.onMessage(sock as never, JSON.stringify(frame)),
      };
      return sock;
    };
    const hubSock = mkSock();
    const cliSock = mkSock();
    const basePeer = {
      kind: "room" as const, roomId: "room-proto-cap", hubId: "hub-1", spkiSHA256: SPKI,
      grantGeneration: 1, roomEpoch: 1, clusterEpoch: 1, exp: now + 3_600_000,
    };
    await broker.attachNodeWebSocket(hubSock as never, { ...basePeer, role: "hub", deviceHash: HASH_A });
    await broker.attachNodeWebSocket(cliSock as never, { ...basePeer, role: "client", deviceId: "phone-1", deviceHash: HASH_B });

    for (const key of ["toString", "valueOf"]) {
      for (let i = 0; i < 25; i += 1) {
        if (i === 20) now += 61_000;
        await cliSock.push({
          type: "trickle_candidate", attemptId: key, candidate: `candidate:${i} 1 UDP 1 127.0.0.1 ${5000 + i} typ host`,
        });
      }
      now += 61_000;
    }
    const forwardedToString = hubSock.sent.filter((m) => m.type === "trickle_candidate" && m.attemptId === "toString");
    const forwardedValueOf = hubSock.sent.filter((m) => m.type === "trickle_candidate" && m.attemptId === "valueOf");
    eq([forwardedToString.length, forwardedValueOf.length], [S.SIGNAL_MAX_CANDIDATES_PER_ATTEMPT, S.SIGNAL_MAX_CANDIDATES_PER_ATTEMPT]);
    const saved = cliSock.deserializeAttachment() as S.SignalSocketAttachment;
    eq([saved.attempts.toString, saved.attempts.valueOf], [S.SIGNAL_MAX_CANDIDATES_PER_ATTEMPT, S.SIGNAL_MAX_CANDIDATES_PER_ATTEMPT]);
    broker.stop();
  });

  it("rejects malformed or already-closed initialHead sockets without kicking live peers or leaking room.sockets", async () => {
    const now = Date.UTC(2026, 3, 2, 0, 0, 0);
    const broker = new NodeSignalRoomBroker({ now: () => now });
    await broker.initPairingSession("pair-live-1", {
      sessionId: "pair-live-1", hubId: "hub-1", spkiSHA256: SPKI,
      joinSecretHash: "ab".repeat(32), ipHash: "cd".repeat(32), createdAt: now, expiresAt: now + 600_000,
    });
    const peer1 = {
      kind: "pairing" as const, role: "hub" as const, roomId: "pair-live-1", hubId: "hub-1",
      spkiSHA256: SPKI, deviceHash: HASH_A, grantGeneration: 1, roomEpoch: 1, clusterEpoch: 1, exp: now + 600_000,
    };
    const mkDuplex = () => new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
    const pws1 = new NodeSignalWebSocket(mkDuplex());
    await broker.attachNodeWebSocket(pws1, peer1);
    is(pws1.isClosed, false);

    // Masked close frame in initialHead must NOT kick healthy pws1
    const pws2 = new NodeSignalWebSocket(mkDuplex(), Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
    await broker.attachNodeWebSocket(pws2, peer1);
    eq([pws2.isClosed, pws1.isClosed], [true, false]);

    // Malformed unmasked frame on fresh session must NOT leak dead socket in room.sockets
    await broker.initPairingSession("pair-dead-2", {
      sessionId: "pair-dead-2", hubId: "hub-2", spkiSHA256: SPKI,
      joinSecretHash: "ef".repeat(32), ipHash: "cd".repeat(32), createdAt: now, expiresAt: now + 600_000,
    });
    const qws1 = new NodeSignalWebSocket(mkDuplex(), Buffer.from([0x81, 0x00]));
    await broker.attachNodeWebSocket(qws1, { ...peer1, roomId: "pair-dead-2", hubId: "hub-2" });
    is(qws1.isClosed, true);
    const closeSpy = vi.spyOn(qws1, "close");
    broker.stop();
    is(closeSpy.mock.calls.length, 0);
    is(pws1.isClosed, true);
  });
});
