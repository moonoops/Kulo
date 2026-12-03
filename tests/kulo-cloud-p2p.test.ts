import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_P2P_SYNTHETIC_ORIGIN,
  KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
} from "@kulo/protocol";
import {
  CLUSTER_KULO_CLOUD_P2P_CAPABILITY,
  CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES,
  TIER3_FIXED_FILES,
} from "../packages/hub/src/cluster-sync-paths.js";
import {
  collectSnapshotIdentityFiles,
  requiredSnapshotCapabilities,
  validateSnapshotForStaging,
} from "../packages/hub/src/cluster-sync-extras.js";
import { CloudP2pCoordinator } from "../packages/hub/src/cloud-p2p-coordinator.js";
import {
  CLOUD_P2P_CONFIG_FILE,
  CLOUD_P2P_VAULT_REF,
  CloudP2pStore,
} from "../packages/hub/src/cloud-p2p-store.js";
import { hasRequiredStartupSecrets, isOptionalPushVaultRef } from "../packages/hub/src/connection-vault.js";
import { handleCloudP2pRoutes } from "../packages/hub/src/http/cloud-p2p-routes.js";
import { MobileConnector, type MobileConnectorCloudP2pConfig } from "../packages/hub/src/mobile-connector.js";
import {
  buildMobileProfile,
  encodeMobileInvitation,
  isStoredMobileInvitation,
  parseMobileMetadata,
} from "../packages/hub/src/mobile-pairing.js";

const SAMPLE_SPKI = "cd".repeat(32);
const SAMPLE_HASH_A = "11".repeat(32);
const SAMPLE_HASH_B = "22".repeat(32);
const SAMPLE_HUB_TOKEN = `kps1.k1.${"A".repeat(48)}`;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix = "kulo-cloud-p2p-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeToggleVault(initiallyAvailable = true) {
  const data = new Map<string, Record<string, string>>();
  return {
    available: initiallyAvailable,
    data,
    async ready() {
      return this.available
        ? { available: true as const }
        : { available: false as const, error: "connection_vault_locked", message: "Vault is locked" };
    },
    async get(ref: string) {
      if (!this.available) throw Object.assign(new Error("Vault is locked"), { code: "connection_vault_locked", status: 503 });
      const value = data.get(ref);
      return value ? { ...value } : undefined;
    },
    async set(ref: string, fields: Record<string, string>) {
      if (!this.available) throw Object.assign(new Error("Vault is locked"), { code: "connection_vault_locked", status: 503 });
      data.set(ref, { ...fields });
    },
    async delete(ref: string) {
      if (!this.available) throw Object.assign(new Error("Vault is locked"), { code: "connection_vault_locked", status: 503 });
      data.delete(ref);
    },
  };
}

describe("CloudP2pStore persistence, Vault locking & multi-device grants", () => {
  it("persists 0600 config, survives locked-vault startup without overwriting disk/vault, and recovers on reload", async () => {
    const dir = makeTempDir();
    const vault = makeToggleVault(true);
    const remembered: string[] = [];
    const persistEvents: Array<{ vaultChanged: boolean }> = [];

    const store1 = new CloudP2pStore({
      stateDir: dir,
      connectionManager: { localVault: vault, rememberSecrets(values) { remembered.push(...values); } },
      onPersist(info) { persistEvents.push(info); },
    });
    await store1.ready;
    expect(store1.enabled).toBe(false);

    await store1.setEnabled(true);
    expect(store1.enabled).toBe(true);
    expect(store1.roomId).toBeDefined();
    expect(store1.roomPublicKey).toBeDefined();
    expect(vault.data.has(CLOUD_P2P_VAULT_REF)).toBe(true);
    expect(remembered.some(value => value.includes("BEGIN PRIVATE KEY"))).toBe(true);
    expect(persistEvents.some(e => e.vaultChanged)).toBe(true);

    const filePath = path.join(dir, CLOUD_P2P_CONFIG_FILE);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    const diskText = readFileSync(filePath, "utf8");
    expect(diskText).not.toContain("PRIVATE KEY");

    const saved = await store1.saveDeviceGrant("phone-1", {
      roomId: store1.roomId!,
      roomEpoch: 1,
      deviceHash: SAMPLE_HASH_A,
      grantGeneration: 1,
      expiresAt: Date.now() + 86_400_000,
      hubSignalToken: SAMPLE_HUB_TOKEN,
    });
    expect(saved.hubGrantReady).toBe(true);
    expect(remembered).toContain(SAMPLE_HUB_TOKEN);
    expect(readFileSync(filePath, "utf8")).not.toContain(SAMPLE_HUB_TOKEN);

    // Restart with Vault locked -> must NOT wipe disk config or vault secrets
    vault.available = false;
    const store2 = new CloudP2pStore({
      stateDir: dir,
      connectionManager: { localVault: vault, rememberSecrets() {} },
    });
    await store2.ready;
    expect(store2.enabled).toBe(true);
    expect(store2.vaultAvailable).toBe(false);
    expect(store2.hubGrantReady).toBe(false);
    expect(store2.getConnectorCredentials()).toBeUndefined();
    expect(vault.data.get(CLOUD_P2P_VAULT_REF)?.hubSignalToken).toBe(SAMPLE_HUB_TOKEN);

    // Unlock Vault and reload -> recovers identical roomId and hubSignalToken
    vault.available = true;
    await store2.reloadFromDisk();
    expect(store2.vaultAvailable).toBe(true);
    expect(store2.hubGrantReady).toBe(true);
    expect(store2.roomId).toBe(store1.roomId);
    expect(store2.getConnectorCredentials()?.hubSignalToken).toBe(SAMPLE_HUB_TOKEN);
  });

  it("tracks multi-device grants independently and revokes a single device without disturbing peers", async () => {
    const dir = makeTempDir();
    const vault = makeToggleVault(true);
    const store = new CloudP2pStore({
      stateDir: dir,
      connectionManager: { localVault: vault, rememberSecrets() {} },
    });
    await store.ready;
    await store.setEnabled(true);
    const roomId = store.roomId!;
    const future = Date.now() + 86_400_000;

    await store.saveDeviceGrant("phone-1", {
      roomId, roomEpoch: 1, deviceHash: SAMPLE_HASH_A, grantGeneration: 1, expiresAt: future, hubSignalToken: SAMPLE_HUB_TOKEN,
    });
    await store.saveDeviceGrant("phone-2", {
      roomId, roomEpoch: 1, deviceHash: SAMPLE_HASH_B, grantGeneration: 3, expiresAt: future,
    });
    expect(store.getView(true).pairedGrantCount).toBe(2);

    // Rejects stale generation for phone-2
    await expect(store.saveDeviceGrant("phone-2", {
      roomId, roomEpoch: 1, deviceHash: SAMPLE_HASH_B, grantGeneration: 2, expiresAt: future,
    })).rejects.toMatchObject({ code: "stale_cloud_p2p_grant", status: 409 });

    // Single-device revoke removes phone-1 only and preserves roomEpoch=1 & phone-2
    const revoked = await store.revokeDeviceGrant("phone-1");
    expect(revoked.removed?.deviceHash).toBe(SAMPLE_HASH_A);
    expect(revoked.roomEpoch).toBe(1);
    expect(revoked.revokeRequest?.bumpRoomEpoch).toBeUndefined();
    expect(revoked.revokeRequest?.target).toEqual({
      deviceHash: SAMPLE_HASH_A,
      grantGeneration: 1,
      expiresAt: future,
    });
    expect(store.getConfig().devices["phone-1"]).toBeUndefined();
    expect(store.getConfig().devices["phone-2"]?.grantGeneration).toBe(3);

    // Explicit bumpRoomEpoch increments roomEpoch
    const bumped = await store.revokeDeviceGrant("phone-2", { bumpRoomEpoch: true });
    expect(bumped.roomEpoch).toBe(2);
    expect(bumped.revokeRequest?.bumpRoomEpoch).toBe(true);
    expect(bumped.revokeRequest?.minRoomEpoch).toBe(2);
  });
});

describe("CloudP2pCoordinator Standby suppression, broadcasts & MobileConnector replay", () => {
  it("suppresses P2P connection while Standby or during handover barrier, then enables on promotion reload", async () => {
    const dir = makeTempDir();
    const vault = makeToggleVault(true);
    let standby = true;
    let handover = false;
    const connectorConfigs: MobileConnectorCloudP2pConfig[] = [];
    const broadcasts: Array<{ enabled: boolean; hubGrantReady: boolean }> = [];
    const ensureConnector = vi.fn();

    const coordinator = new CloudP2pCoordinator({
      stateDir: dir,
      hubId: "hub-ha-1",
      connectionManager: { localVault: vault, rememberSecrets() {} },
      isStandby: () => standby,
      isHandoverBarrierActive: () => handover,
      ensureMobileConnector: ensureConnector,
      getClusterEpoch: () => 5,
      broadcastCloudP2pUpdated: (event) => broadcasts.push({ enabled: event.enabled, hubGrantReady: event.hubGrantReady }),
      mobileConnector: {
        async configureCloudP2P(config) { connectorConfigs.push(config); },
        activeStatus: undefined,
        async status() { throw new Error("not started"); },
      },
    });
    await coordinator.ready;

    await coordinator.setEnabled(true);
    expect(ensureConnector).not.toHaveBeenCalled();
    expect(connectorConfigs.at(-1)).toEqual({ enabled: false, signalOrigin: KULO_OFFICIAL_P2P_SIGNAL_ORIGIN });
    expect(broadcasts.at(-1)).toEqual({ enabled: true, hubGrantReady: false });

    // Promotion: Standby -> Primary + reloadFromDisk
    standby = false;
    await coordinator.reloadFromDisk();
    expect(ensureConnector).toHaveBeenCalledTimes(1);
    expect(connectorConfigs.at(-1)).toMatchObject({
      enabled: true,
      signalOrigin: KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
      roomId: coordinator.store.roomId,
      clusterEpoch: 5,
    });

    // Handover barrier suppresses connector immediately
    handover = true;
    await coordinator.syncConnector();
    expect(connectorConfigs.at(-1)).toEqual({ enabled: false, signalOrigin: KULO_OFFICIAL_P2P_SIGNAL_ORIGIN });
  });

  it("caches desiredCloudP2P config in MobileConnector, replays it across restart, and recognizes synthetic p2p origin", async () => {
    const dir = makeTempDir("kulo-connector-");
    const logFile = path.join(dir, "rpc-log.jsonl");
    const fakeBin = path.join(dir, "fake-connector.mjs");
    writeFileSync(fakeBin, [
      `#!${process.execPath}`,
      `import fs from "node:fs";`,
      `import readline from "node:readline";`,
      `const rl = readline.createInterface({ input: process.stdin });`,
      `const spki = ${JSON.stringify(SAMPLE_SPKI)};`,
      `let p2p = { enabled: false, state: "disabled" };`,
      `rl.on("line", (line) => {`,
      `  if (!line.trim()) return;`,
      `  const msg = JSON.parse(line);`,
      `  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(msg) + "\\n");`,
      `  const makeStatus = () => ({`,
      `    hubId: "hub-replay", spkiSHA256: spki, boundPort: 7790,`,
      `    candidates: [{ route: "p2p", origin: ${JSON.stringify(CLOUD_P2P_SYNTHETIC_ORIGIN)} }],`,
      `    tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },`,
      `    p2p,`,
      `  });`,
      `  if (msg.op === "configureCloudP2P") {`,
      `    p2p = { enabled: Boolean(msg.params?.enabled), state: msg.params?.enabled ? "connected" : "disabled" };`,
      `    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: makeStatus() }) + "\\n");`,
      `  } else if (msg.op === "stop") {`,
      `    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { ok: true } }) + "\\n");`,
      `    process.exit(0);`,
      `  } else {`,
      `    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: makeStatus() }) + "\\n");`,
      `  }`,
      `});`,
    ].join("\n"));
    chmodSync(fakeBin, 0o755);

    const connector = new MobileConnector({
      stateDir: dir,
      hubId: "hub-replay",
      upstream: async () => "http://127.0.0.1:7788",
      options: { binaryPath: fakeBin, listen: "127.0.0.1:0", systemTailscaleOrigins: [], enableTailscale: false },
    });

    await connector.configureCloudP2P({
      enabled: true,
      signalOrigin: KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
      roomId: Buffer.alloc(32, 0x33).toString("base64url"),
      clusterEpoch: 2,
    });
    expect(connector.desiredCloudP2pConfig?.enabled).toBe(true);
    expect(connector.routeForOrigin(CLOUD_P2P_SYNTHETIC_ORIGIN)).toBe("p2p");

    const status = await connector.status();
    expect(status.p2p).toEqual({ enabled: true, state: "connected" });

    // Stop and restart -> desiredCloudP2P must replay automatically
    await connector.stop();
    const restarted = await connector.status();
    expect(restarted.p2p).toEqual({ enabled: true, state: "connected" });
    await connector.close();

    const rpcLines = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line) as { op: string });
    expect(rpcLines.filter(entry => entry.op === "configureCloudP2P")).toHaveLength(2);
  });
});

describe("mobile-pairing compact P2P QR & HTTP route security gates", () => {
  it("accepts empty candidates when p2pPairing is present and enforces 2100B QR budget", () => {
    const expiresAt = Date.now() + 600_000;
    const pairing = {
      sessionId: Buffer.alloc(16, 0x44).toString("base64url"),
      joinSecret: Buffer.alloc(16, 0x55).toString("base64url"),
      expiresAt,
    };
    const qrValue = encodeMobileInvitation({
      version: 1,
      hubId: "hub-qr-1",
      hubName: "Home Studio",
      spkiSHA256: SAMPLE_SPKI,
      invitationId: "11111111-2222-4333-8444-555555555555",
      invitationToken: Buffer.alloc(32, 0x66).toString("base64url"),
      expiresAt,
      candidates: [],
      p2pPairing: pairing,
    });
    expect(Buffer.byteLength(qrValue, "utf8")).toBeLessThanOrEqual(2100);
    expect(isStoredMobileInvitation({
      id: "11111111-2222-4333-8444-555555555555",
      deviceId: "device-0123456789abcdef",
      tokenHash: "aa".repeat(32),
      name: "iPhone",
      expiresAt,
      metadata: { hubName: "Home Studio", spkiSHA256: SAMPLE_SPKI, candidates: [] },
      p2pPairing: pairing,
    })).toBe(true);
    expect(isStoredMobileInvitation({
      id: "11111111-2222-4333-8444-555555555555",
      deviceId: "device-0123456789abcdef",
      tokenHash: "aa".repeat(32),
      name: "iPhone",
      expiresAt,
      metadata: { hubName: "Home Studio", spkiSHA256: SAMPLE_SPKI, candidates: [] },
      p2pPairing: { sessionId: "bad", joinSecret: "x", expiresAt: 0 },
    })).toBe(false);

    const meta = parseMobileMetadata({
      hubName: "Home Studio",
      spkiSHA256: SAMPLE_SPKI,
      candidates: [],
      cloudP2PPolicy: {
        enabled: true,
        signalOrigin: KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
        hubGrantReady: true,
        roomId: Buffer.alloc(32, 0x77).toString("base64url"),
        roomEpoch: 1,
      },
    }, undefined, true);
    expect(meta.candidates).toEqual([]);
    expect(meta.cloudP2PPolicy?.enabled).toBe(true);
    expect(() => parseMobileMetadata({ hubName: "Home Studio", spkiSHA256: SAMPLE_SPKI, candidates: [] })).toThrow();

    const profile = buildMobileProfile(
      "hub-qr-1",
      { id: "device-0123456789abcdef", name: "iPhone", pairedAt: 1 },
      meta,
    );
    expect(profile.cloudP2PPolicy?.enabled).toBe(true);
  });

  it("enforces owner/HTTPS gates on config routes and trusted-mobile bearer gates on voucher/grant routes", async () => {
    const dir = makeTempDir();
    const vault = makeToggleVault(true);
    const coordinator = new CloudP2pCoordinator({
      stateDir: dir,
      hubId: "hub-http-1",
      connectionManager: { localVault: vault, rememberSecrets() {} },
      mobileConnector: {
        async configureCloudP2P() {},
        activeStatus: {
          hubId: "hub-http-1",
          spkiSHA256: SAMPLE_SPKI,
          boundPort: 7790,
          candidates: [],
          tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
        },
        async status() { throw new Error("unused"); },
      },
    });
    await coordinator.ready;

    async function invoke(opts: {
      method: string;
      pathname: string;
      body?: Record<string, unknown>;
      authority: Partial<{
        principalId: string;
        hasOwnerHubControl: boolean;
        hasSecureOwnerTransport: boolean;
        isVerifiedMobileConnector: boolean;
        isTrustedMobilePeer: boolean;
        isMobilePrincipal: boolean;
        authSource: "bearer" | "local" | "cookie";
        isSshPrincipal: boolean;
      }>;
      query?: string;
      contentLength?: number;
    }) {
      let status = 0;
      let payload: unknown;
      const headers = new Map<string, string>();
      const res = {
        setHeader(k: string, v: string) { headers.set(k.toLowerCase(), v); },
      } as unknown as ServerResponse;
      const req = {
        method: opts.method,
        headers: opts.contentLength !== undefined ? { "content-length": String(opts.contentLength) } : {},
      } as unknown as IncomingMessage;
      const handled = await handleCloudP2pRoutes(
        {
          req,
          res,
          pathname: opts.pathname,
          parsedUrl: new URL(`https://hub.test${opts.pathname}${opts.query ?? ""}`),
          authority: {
            principalId: "owner-1",
            hasOwnerHubControl: true,
            hasSecureOwnerTransport: true,
            isVerifiedMobileConnector: false,
            isTrustedMobilePeer: false,
            isMobilePrincipal: false,
            authSource: "bearer",
            isSshPrincipal: false,
            ...opts.authority,
          } as never,
          readJsonObject: async () => opts.body ?? {},
          sendJson: (_res, code, data) => { status = code; payload = data; },
        },
        {
          coordinator,
          requireMobileConnector() {},
        },
      );
      return { handled, status, payload, headers };
    }

    // PUT config blocked on non-secure owner transport (403 apns_secure_transport_required)
    await expect(invoke({
      method: "PUT",
      pathname: "/api/mobile/cloud/p2p/config",
      body: { enabled: true },
      authority: { hasSecureOwnerTransport: false },
    })).rejects.toMatchObject({ status: 403, code: "apns_secure_transport_required" });

    // PUT config succeeds on secure owner transport
    const putOk = await invoke({
      method: "PUT",
      pathname: "/api/mobile/cloud/p2p/config",
      body: { enabled: true },
      authority: { hasSecureOwnerTransport: true },
    });
    expect(putOk.status).toBe(200);
    expect(putOk.headers.get("cache-control")).toBe("no-store");
    expect((putOk.payload as { enabled: boolean }).enabled).toBe(true);

    // POST voucher rejects non-mobile caller and query token
    await expect(invoke({
      method: "POST",
      pathname: "/api/mobile/cloud/p2p/voucher",
      authority: { isVerifiedMobileConnector: false, isTrustedMobilePeer: false, authSource: "local" },
    })).rejects.toMatchObject({ status: 403, code: "mobile_tls_required" });
    await expect(invoke({
      method: "POST",
      pathname: "/api/mobile/cloud/p2p/voucher",
      query: "?token=leak",
      authority: { principalId: "phone-1", isVerifiedMobileConnector: true, isTrustedMobilePeer: true, authSource: "bearer" },
    })).rejects.toMatchObject({ status: 403, code: "mobile_tls_required" });

    // POST voucher succeeds for verified trusted mobile bearer
    const voucherOk = await invoke({
      method: "POST",
      pathname: "/api/mobile/cloud/p2p/voucher",
      authority: { principalId: "phone-1", isVerifiedMobileConnector: true, isTrustedMobilePeer: true, authSource: "bearer" },
    });
    expect(voucherOk.status).toBe(200);
    expect((voucherOk.payload as { deviceId: string }).deviceId).toBe("phone-1");

    // Unsupported method -> 405
    const method405 = await invoke({ method: "DELETE", pathname: "/api/mobile/cloud/p2p/config", authority: {} });
    expect(method405.status).toBe(405);
    expect(method405.headers.get("allow")).toBe("GET, PUT");
  });
});

describe("Multi-host Standby sync 4-place guards & Vault startup exemption", () => {
  it("registers kulo-cloud-p2p.json across all four Standby sync safety invariants", () => {
    // 1. Included in TIER3_FIXED_FILES
    expect(TIER3_FIXED_FILES).toContain(CLOUD_P2P_CONFIG_FILE);

    // 2. Included in CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS
    expect(CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS).toContain(CLOUD_P2P_CONFIG_FILE);

    // 3. Registered in SUPPORTED_STANDBY_SYNC_CAPABILITIES, requiredSnapshotCapabilities & validateSnapshotForStaging
    expect(SUPPORTED_STANDBY_SYNC_CAPABILITIES.has(CLUSTER_KULO_CLOUD_P2P_CAPABILITY)).toBe(true);
    expect(requiredSnapshotCapabilities({ sqlite: [], files: [{ path: "kulo-devices.json" }] }))
      .not.toContain(CLUSTER_KULO_CLOUD_P2P_CAPABILITY);
    expect(requiredSnapshotCapabilities({ sqlite: [], files: [{ path: "kulo-devices.json" }, { path: CLOUD_P2P_CONFIG_FILE }] }))
      .toContain(CLUSTER_KULO_CLOUD_P2P_CAPABILITY);

    // Older Standby lacking cloud-p2p capability must reject snapshots containing kulo-cloud-p2p.json
    const olderSupported = new Set([...SUPPORTED_STANDBY_SYNC_CAPABILITIES].filter(cap => cap !== CLUSTER_KULO_CLOUD_P2P_CAPABILITY));
    expect(() => validateSnapshotForStaging(
      { sqlite: [], files: [{ path: CLOUD_P2P_CONFIG_FILE }] },
      olderSupported,
    )).toThrow(new RegExp(CLUSTER_KULO_CLOUD_P2P_CAPABILITY));
    expect(() => validateSnapshotForStaging(
      { sqlite: [], files: [{ path: CLOUD_P2P_CONFIG_FILE }] },
      SUPPORTED_STANDBY_SYNC_CAPABILITIES,
    )).not.toThrow();

    // 4. Excluded from collectSnapshotIdentityFiles (never overwritten during identity-only sync)
    const stateDir = makeTempDir("kulo-identity-state-");
    const snapshotsDir = path.join(stateDir, "snapshots");
    mkdirSync(snapshotsDir, { recursive: true });
    writeFileSync(path.join(stateDir, CLOUD_P2P_CONFIG_FILE), '{"enabled":true}\n');
    writeFileSync(path.join(stateDir, "identity-note.md"), "hello\n");
    const identityFiles = collectSnapshotIdentityFiles(stateDir, stateDir, snapshotsDir);
    expect(identityFiles.map(entry => entry.relPath)).not.toContain(`identity/${CLOUD_P2P_CONFIG_FILE}`);
    expect(identityFiles.map(entry => entry.relPath)).toContain("identity/identity-note.md");
  });

  it("exempts cloud-p2p:* from hasRequiredStartupSecrets without altering isOptionalPushVaultRef", async () => {
    expect(isOptionalPushVaultRef(CLOUD_P2P_VAULT_REF)).toBe(false);
    expect(await hasRequiredStartupSecrets({
      storedRefs: async () => [CLOUD_P2P_VAULT_REF, "apns:auth-key", "health:default"],
    })).toBe(false);
    expect(await hasRequiredStartupSecrets({
      storedRefs: async () => [CLOUD_P2P_VAULT_REF, "connection-1234"],
    })).toBe(true);
  });
});
