import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, verifyAndDecryptClusterEnvelope } from "@kulo/env";
import { DEFAULT_PUSH_RELAY_CONFIG, KULO_OFFICIAL_PUSH_RELAY_ORIGIN, type MobilePushE2eeRegistration } from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPiEnvRegistration, PUSH_V2_SYNC_CAPABILITY } from "../packages/env/src/agent-transport.js";
import { buildCoreStateProtectedPaths, createTrustedWorkerSession, KULO_CORE_STATE_SENSITIVE_NAMES } from "../packages/env/src/trusted-execution.js";
import { ApnsRelayStore, apnsDeviceVaultRef, resolvePushRelayOrigin } from "../packages/hub/src/apns-relay-store.js";
import { createApnsRuntime, type ApnsRuntimeOptions } from "../packages/hub/src/apns-runtime.js";
import type { ApnsSender } from "../packages/hub/src/apns-sender.js";
import { applyReplicaForPromotion, resolveClusterPaths } from "../packages/hub/src/cluster-lifecycle.js";
import { APNS_HEALTH_MANIFEST_RESOURCE, manifestEnvelopeResource, readApnsDevicesVersion, requiredSnapshotCapabilities } from "../packages/hub/src/cluster-sync-extras.js";
import {
  clearStalePromotionFiles, CLUSTER_APNS_HEALTH_CAPABILITY, CLUSTER_PUSH_FILES, CLUSTER_PUSH_V2_CAPABILITY,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES, verifyStagedManifestBuiltinMemory,
} from "../packages/hub/src/cluster-sync-paths.js";
import { ClusterSyncService, ensureLocalClusterKeys, readReplicaState, StandbyReplicator } from "../packages/hub/src/cluster-sync.js";
import { ConnectionVaultError, createStandbyVaultNamespace, isOptionalPushVaultRef, LocalConnectionVault, type ConnectionVaultKeyStore } from "../packages/hub/src/connection-vault.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { handleApnsRoutes } from "../packages/hub/src/http/apns-routes.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { SecureCredentialStore } from "../packages/hub/src/secure-provider-credentials.js";

const deviceId = "paired-phone";
const retainedDeviceId = "paired-tablet";
const deviceRef = "apns:device:paired-phone";
const channelRef = "push-channel:paired-channel";
const relayFile = "push-relay.json";
const devicesFile = "apns-devices.json";
const newPushFiles = [relayFile, "push-channels.json", "push-privacy-state.json"];
const pushCache = "cache/push-runtime-state.json";
let root: string;
let cleanup: Array<() => void | Promise<void>>;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-push-standby-")));
  cleanup = [];
});
afterEach(async () => {
  try { for (const close of cleanup.reverse()) await close(); }
  finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); }
});

class MemoryKeyStore implements ConnectionVaultKeyStore {
  private keys = new Map<string, Buffer>();
  locked = false;
  async checkAvailability() {
    if (this.locked) throw new ConnectionVaultError("connection_vault_locked");
  }
  async getOrCreateKey(namespace: string, create = true) {
    await this.checkAvailability();
    if (create && !this.keys.has(namespace)) this.keys.set(namespace, randomBytes(32));
    const key = this.keys.get(namespace);
    if (!key) throw new ConnectionVaultError("connection_vault_key_missing");
    return Buffer.from(key);
  }
}

function vaultFixture(stateDir = root) {
  const keyStore = new MemoryKeyStore();
  const reopen = () => new LocalConnectionVault({ stateDir, keyStore });
  return { keyStore, reopen, vault: reopen() };
}

function registration(kid = "first-kid", keyVersion = 1): MobilePushE2eeRegistration {
  return { alg: "A256GCM", kid, keyVersion, pushKeyB64Url: randomBytes(32).toString("base64url") };
}

function storedKey(input: MobilePushE2eeRegistration) {
  return { pushKeySecret: input.pushKeyB64Url, kid: input.kid, keyVersion: String(input.keyVersion) };
}

function writeJson(dir: string, relative: string, data: unknown) {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}

function relay(
  vault: LocalConnectionVault,
  options: Partial<Pick<ConstructorParameters<typeof ApnsRelayStore>[0], "env" | "relayOrigin" | "now" | "onPersist">> = {},
) {
  const rememberSecrets = vi.fn<(values: readonly string[]) => void>();
  const onPersist = vi.fn(options.onPersist ?? (() => {}));
  const store = new ApnsRelayStore({
    stateDir: path.dirname(vault.filePath), connectionManager: { localVault: vault, rememberSecrets },
    env: {}, ...options, onPersist,
  });
  return { store, onPersist, rememberSecrets };
}

describe("APNs relay policy and device key storage", () => {
  it("defaults to the disabled official relay and only accepts canonical HTTPS origins", async () => {
    const { vault } = vaultFixture();
    const { store } = relay(vault);
    await store.ready;
    expect(store.getConfig()).toEqual(DEFAULT_PUSH_RELAY_CONFIG);
    expect(store.enabled).toBe(false);
    expect(store.getRelayPolicy().enabled).toBe(false);
    expect(KULO_OFFICIAL_PUSH_RELAY_ORIGIN).toBe("https://push-relay.kulo.dev");
    expect(store.relayOrigin).toBe(KULO_OFFICIAL_PUSH_RELAY_ORIGIN);
    expect(fs.existsSync(path.join(root, relayFile))).toBe(false);
    const env = { KULO_PUSH_RELAY_ORIGIN: "https://custom.example:8443" };
    expect(resolvePushRelayOrigin({ env })).toBe(env.KULO_PUSH_RELAY_ORIGIN);
    for (const invalid of ["broken", "http://custom.example", "https://custom.example:0", "https://user@custom.example",
      "https://custom.example/private", "https://custom.example?token=value", "https://custom.example#fragment"]) {
      expect(resolvePushRelayOrigin({ env: { KULO_PUSH_RELAY_ORIGIN: invalid } })).toBe(KULO_OFFICIAL_PUSH_RELAY_ORIGIN);
    }
    const explicit = "https://configured.example";
    const override = relay(vault, { env, relayOrigin: explicit }).store;
    await override.ready;
    await override.setEnabled(true);
    expect(override.getRelayPolicy()).toEqual({ enabled: true, origin: explicit });
    expect(() => resolvePushRelayOrigin({ env, relayOrigin: "http://configured.example" }))
      .toThrow(expect.objectContaining({ code: "invalid_push_relay_origin", status: 400 }));
  });

  it("atomically replaces the private switch file and advances its timestamp with a locked vault", async () => {
    const { keyStore, vault, reopen } = vaultFixture();
    await vault.set(deviceRef, storedKey(registration()));
    keyStore.locked = true;
    const { store, onPersist } = relay(reopen(), { now: () => 100 });
    await store.ready;
    expect(store.vaultAvailable).toBe(false);
    await store.setEnabled(true);
    const file = path.join(root, relayFile);
    const original = { version: 1, enabled: true, updatedAt: 100 };
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(original);
    expect(await store.setEnabled(true)).toEqual(original);
    const fd = fs.openSync(file, "r");
    try {
      await store.setEnabled(false);
      expect(JSON.parse(fs.readFileSync(fd, "utf8"))).toEqual(original);
    } finally { fs.closeSync(fd); }
    const updated = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(updated).toEqual({ version: 1, enabled: false, updatedAt: expect.any(Number) });
    expect(updated.updatedAt).toBeGreaterThan(original.updatedAt);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(onPersist.mock.calls).toEqual([[{ vaultChanged: false }], [{ vaultChanged: false }]]);
    expect(fs.readdirSync(root).sort()).toEqual(["connection-vault.json", relayFile]);
    const reopened = relay(reopen()).store;
    await reopened.ready;
    expect(reopened.getConfig()).toEqual(updated);
  });

  it("keeps the 32-byte key exclusively in the vault and returns independent in-memory copies", async () => {
    const { vault, reopen } = vaultFixture();
    const { store, rememberSecrets, onPersist } = relay(vault);
    await store.ready;
    expect(apnsDeviceVaultRef(deviceId)).toBe(deviceRef);
    const first = registration();
    await store.saveDevicePushKey(deviceId, first);
    expect(await vault.get(deviceRef)).toEqual(storedKey(first));
    expect(fs.readdirSync(root)).toEqual(["connection-vault.json"]);
    expect(fs.readFileSync(vault.filePath, "utf8").includes(first.pushKeyB64Url)).toBe(false);
    expect(rememberSecrets.mock.calls.flatMap(([values]) => values)).toContain(first.pushKeyB64Url);
    expect(onPersist.mock.calls).toEqual([[{ vaultChanged: true }]]);
    const key = store.getDevicePushKey(deviceId)!;
    expect(key).toMatchObject({ alg: "A256GCM", kid: first.kid, keyVersion: 1 });
    expect(Buffer.from(key.pushKey).toString("base64url") === first.pushKeyB64Url).toBe(true);
    key.pushKey.fill(0);
    key.kid = "caller-edit";
    expect(store.getDeviceE2eeMetadata(deviceId)).toEqual({ kid: first.kid, keyVersion: 1 });
    expect(Buffer.from(store.getDevicePushKey(deviceId)!.pushKey).toString("base64url") === first.pushKeyB64Url).toBe(true);
    const cold = relay(reopen());
    await cold.store.ready;
    expect(cold.store.getDevicePushKey(deviceId)?.pushKeyB64Url === first.pushKeyB64Url).toBe(true);
    expect(cold.rememberSecrets.mock.calls.flatMap(([values]) => values)).toContain(first.pushKeyB64Url);
    expect(cold.onPersist).not.toHaveBeenCalled();
  });

  it("acknowledges identical retries without a write and requires explicit reset to reuse a lower version", async () => {
    const { vault } = vaultFixture();
    const { store, onPersist } = relay(vault);
    await store.ready;
    const first = registration(), rotated = registration("second-kid", 2);
    await store.saveDevicePushKey(deviceId, first);
    await store.saveDevicePushKey(deviceId, rotated);
    expect(await vault.get(deviceRef)).toEqual(storedKey(rotated));
    onPersist.mockClear();
    const bytes = fs.readFileSync(vault.filePath);
    await store.saveDevicePushKey(deviceId, { ...rotated });
    await expect(store.saveDevicePushKey(deviceId, first)).rejects.toMatchObject({ status: 409, code: "stale_e2ee_key_version" });
    for (const conflict of [{ ...rotated, kid: "different-kid" }, registration(rotated.kid, 2)]) {
      await expect(store.saveDevicePushKey(deviceId, conflict)).rejects.toMatchObject({ status: 409, code: "e2ee_key_conflict" });
    }
    expect(fs.readFileSync(vault.filePath).equals(bytes)).toBe(true);
    expect(onPersist).not.toHaveBeenCalled();
    await store.saveDevicePushKey(deviceId, first, { resetE2ee: true });
    expect(await vault.get(deviceRef)).toEqual(storedKey(first));
    expect(onPersist.mock.calls).toEqual([[{ vaultChanged: true }]]);
  });

  it("serializes concurrent registrations so retries do not write over a rotation", async () => {
    const { vault } = vaultFixture();
    const { store, onPersist } = relay(vault);
    const first = registration(), next = registration("next-kid", 2);
    const write = vi.spyOn(vault, "set");
    const results = await Promise.allSettled([first, next, next, first].map(key => store.saveDevicePushKey(deviceId, key)));
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "rejected"]);
    expect(results[3]).toMatchObject({ reason: { code: "stale_e2ee_key_version", status: 409 } });
    expect(write).toHaveBeenCalledTimes(2);
    expect(onPersist.mock.calls).toEqual([[{ vaultChanged: true }], [{ vaultChanged: true }]]);
    expect(await vault.get(deviceRef)).toEqual(storedKey(next));
    expect(store.getDevicePushKey(deviceId)?.pushKeyB64Url === next.pushKeyB64Url).toBe(true);
  });

  it("deletes one device and clears the remaining device keys while preserving other vault owners", async () => {
    const { vault } = vaultFixture();
    await vault.set(channelRef, { tokenSecret: randomUUID() });
    await vault.set("apns:auth-key", { privateKey: randomUUID() });
    const { store, onPersist } = relay(vault);
    await store.ready;
    for (const id of [deviceId, "watch", "tablet"]) await store.saveDevicePushKey(id, registration());
    expect(store.listDeviceKeyIds().sort()).toEqual([deviceId, "tablet", "watch"]);
    onPersist.mockClear();
    expect(await store.deleteDeviceKey("watch")).toBe(true);
    expect(await store.deleteDeviceKey("watch")).toBe(false);
    expect(await vault.get("apns:device:watch")).toBeUndefined();
    expect(store.getDeviceE2eeStatus("watch")).toBe("missing");
    expect(store.listDeviceKeyIds().sort()).toEqual([deviceId, "tablet"]);
    expect(onPersist.mock.calls).toEqual([[{ vaultChanged: true }]]);
    onPersist.mockClear();
    expect(await store.clearAllDeviceKeys()).toBe(true);
    expect(await store.clearAllDeviceKeys()).toBe(false);
    expect(onPersist.mock.calls).toEqual([[{ vaultChanged: true }]]);
    expect(await vault.refs()).toEqual(expect.arrayContaining(["apns:auth-key", channelRef]));
    expect(await vault.refs()).toHaveLength(2);
    expect(store.listDeviceKeyIds()).toEqual([]);
  });

  it("distinguishes a locked stored device from a missing device and reloads after unlock", async () => {
    const { vault, keyStore, reopen } = vaultFixture();
    const input = registration();
    await vault.set(deviceRef, storedKey(input));
    keyStore.locked = true;
    const { store, onPersist, rememberSecrets } = relay(reopen());
    await store.ready;
    expect(store.vaultAvailable).toBe(false);
    expect(store.vaultError).toBe("connection_vault_locked");
    expect(store.getDeviceE2eeStatus(deviceId)).toBe("locked");
    expect(store.getDeviceE2eeStatus("never-paired")).toBe("missing");
    expect(store.getDevicePushKey(deviceId)).toBeUndefined();
    for (const write of [
      () => store.saveDevicePushKey(deviceId, registration("replacement", 2)),
      () => store.deleteDeviceKey(deviceId),
      () => store.clearAllDeviceKeys(),
    ]) await expect(write()).rejects.toMatchObject({ code: "connection_vault_locked" });
    expect(onPersist).not.toHaveBeenCalled();
    keyStore.locked = false;
    await store.reloadFromDisk();
    expect(store.vaultAvailable).toBe(true);
    expect(store.vaultError).toBeUndefined();
    expect(store.getDeviceE2eeStatus(deviceId)).toBe("ready");
    expect(store.getDevicePushKey(deviceId)?.pushKeyB64Url === input.pushKeyB64Url).toBe(true);
    expect(rememberSecrets.mock.calls.flatMap(([values]) => values)).toContain(input.pushKeyB64Url);
    expect(onPersist).not.toHaveBeenCalled();
  });

  it.each(["missing", "unreadable"])("drops cached keys when the vault locks during enumeration and its index is %s", async index => {
    const { vault } = vaultFixture();
    const input = registration();
    await vault.set(deviceRef, storedKey(input));
    const withoutIndex = {
      ready: () => vault.ready(), entries: () => vault.entries(),
      get: vault.get.bind(vault), set: vault.set.bind(vault), delete: vault.delete.bind(vault),
      ...(index === "unreadable" ? { storedRefs: async () => { throw new ConnectionVaultError("connection_vault_io"); } } : {}),
    };
    const rememberSecrets = vi.fn();
    const store = new ApnsRelayStore({ stateDir: root, env: {}, connectionManager: { localVault: withoutIndex, rememberSecrets } });
    await store.ready;
    expect(store.getDeviceE2eeStatus(deviceId)).toBe("ready");
    vi.spyOn(vault, "entries").mockRejectedValueOnce(new ConnectionVaultError("connection_vault_locked"));
    await store.reloadFromDisk();
    expect(store.vaultError).toBe("connection_vault_locked");
    expect(store.getDevicePushKey(deviceId)).toBeUndefined();
    expect(store.getDeviceE2eeMetadata(deviceId)).toBeUndefined();
    expect(store.listDeviceKeyIds()).toEqual([]);
    for (const id of [deviceId, "unknown-device"]) expect(store.getDeviceE2eeStatus(id)).toBe("locked");
    await store.reloadFromDisk();
    expect(store.getDevicePushKey(deviceId)?.pushKeyB64Url === input.pushKeyB64Url).toBe(true);
    expect(store.getDeviceE2eeStatus("unknown-device")).toBe("missing");
  });

  it("validates device references and refuses registration without a configured vault", async () => {
    const onPersist = vi.fn();
    const store = new ApnsRelayStore({ stateDir: root, env: {}, connectionManager: { rememberSecrets: vi.fn() }, onPersist });
    await store.ready;
    for (const id of ["", "with/slash", "with space", "x".repeat(200)]) {
      expect(() => apnsDeviceVaultRef(id)).toThrow(expect.objectContaining({ code: "invalid_device_id", status: 400 }));
    }
    await expect(store.saveDevicePushKey(deviceId, registration())).rejects.toMatchObject({ code: "connection_vault_unavailable", status: 503 });
    expect(onPersist).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("rejects a malformed policy or a policy symlink without replacing either", async () => {
    const { vault } = vaultFixture();
    const policy = path.join(root, relayFile);
    fs.writeFileSync(policy, "{broken");
    const invalid = { status: 500, code: "push_relay_state_invalid" };
    await expect(relay(vault).store.ready).rejects.toMatchObject(invalid);
    expect(fs.readFileSync(policy, "utf8")).toBe("{broken");
    if (process.platform === "win32") return;
    const target = path.join(root, "separate-policy.json");
    writeJson(root, "separate-policy.json", { version: 1, enabled: true });
    fs.unlinkSync(policy);
    fs.symlinkSync(target, policy);
    await expect(relay(vault).store.ready).rejects.toMatchObject(invalid);
    expect(fs.lstatSync(policy).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ version: 1, enabled: true });
  });
});

function connectionStores(vault: LocalConnectionVault) {
  const stateDir = path.dirname(vault.filePath);
  const connections = new KuloConnections({ stateDir, vault });
  cleanup.push(() => connections.closeAsync());
  const providers = new SecureCredentialStore({ vault, legacyPath: path.join(stateDir, "credentials.json") });
  return { connections, providers };
}

async function pushRuntime(localVault: ApnsRuntimeOptions["connectionManager"]["localVault"], relayStore?: ApnsRelayStore) {
  const send = vi.fn<ApnsSender["send"]>(async () => ({ ok: true, status: 200 }));
  const isMobilePrincipal = (id: string) => id === deviceId || id === retainedDeviceId;
  const devices = { enabled: true, localNodeId: "host", authenticateClient: () => undefined,
    isLocalPrincipal: (id: string) => id === "host", isMobilePrincipal,
    isActivePairedPrincipal: isMobilePrincipal, isSshPrincipal: () => false };
  const runtime = createApnsRuntime({
    stateDir: root, hubId: "hub", devices, relayStore, sender: { send, close: vi.fn(), rotate: vi.fn() },
    connectionManager: { localVault, rememberSecrets: vi.fn(), redact: text => text },
    getCurrentTicketBoard: () => ({ tickets: [] }), listTopics: async () => [], isHandoverBarrierActive: () => false,
    getSettings: () => ({ blocks: { presentation: { value: { agentName: "Test" } } } }),
  });
  cleanup.push(() => runtime.close());
  await runtime.ready;
  const device = { apnsToken: randomBytes(32).toString("hex"), bundleId: "io.kulo.app", environment: "sandbox" as const };
  return { runtime, store: runtime.store, device, send, devices };
}

function lockablePushVault() {
  const { reopen, vault, keyStore } = vaultFixture();
  let current = vault;
  const localVault = {
    ready: () => current.ready(), entries: () => current.entries(), storedRefs: () => current.storedRefs(),
    get: ref => current.get(ref), set: (ref, fields) => current.set(ref, fields), delete: ref => current.delete(ref),
  } satisfies NonNullable<ApnsRuntimeOptions["connectionManager"]["localVault"]>;
  // Reopening drops the Vault handle's cached master key and exercises the locked keystore.
  const lock = () => { keyStore.locked = true; current = reopen(); };
  return { vault, localVault, lock, unlock: () => { keyStore.locked = false; } };
}

function directOnlyVault(vault: LocalConnectionVault) {
  return { ready: vault.ready.bind(vault), get: vault.get.bind(vault), set: vault.set.bind(vault), delete: vault.delete.bind(vault) };
}

describe("APNs registration and delivery state across vault transitions", () => {
  it.each([false, true])("collects the key orphaned by a direct 410 during lock with same-ID re-registration %s", async reRegister => {
    const { vault, localVault, lock, unlock } = lockablePushVault();
    const { runtime, store, device, send } = await pushRuntime(localVault);
    const privateKeyPem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    await store.saveConfig({ enabled: true, keyId: "A123456789", teamId: "B123456789", privateKeyPem });
    const key = registration();
    const retainedKey = registration("tablet");
    await store.registerDevice(retainedDeviceId, { ...device, apnsToken: randomBytes(32).toString("hex"), e2ee: retainedKey }, { protocolVersion: 2 });
    await store.registerDevice(deviceId, { ...device, e2ee: key, tokenGeneration: 1 }, { protocolVersion: 2 });
    const initialGeneration = store.getDevice(deviceId)!.tokenGeneration;
    await store.registerDevice(deviceId, { ...device, tokenGeneration: 2 }, { protocolVersion: 2 });
    store.updateDeviceState(deviceId, { pendingBadgeCount: 4 });
    const rows = () => JSON.parse(fs.readFileSync(path.join(root, devicesFile), "utf8")).devices;
    const encrypted = fs.readFileSync(vault.filePath);
    lock();
    expect(await store.removeIfMatches(deviceId, device.apnsToken, initialGeneration)).toBe(false);
    await expect(store.removeDevice(deviceId)).rejects.toMatchObject({ code: "connection_vault_locked" });
    expect(rows()[deviceId].e2ee.kid).toBe(key.kid);
    const removeKey = store.relayStore.deleteDeviceKey.bind(store.relayStore);
    vi.spyOn(store.relayStore, "deleteDeviceKey").mockImplementationOnce(id => {
      expect(rows()[id]).toBeUndefined();
      return removeKey(id);
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    send.mockResolvedValueOnce({ ok: false, status: 410, reason: "Unregistered" });
    expect((await runtime.sendTestPush({ deviceId })).results[0]).toMatchObject({ deviceId, status: 410, reason: "Unregistered" });
    expect(rows()[deviceId]).toBeUndefined();
    expect(store.getDevice(deviceId)).toBeUndefined();
    expect(warning.mock.calls).toEqual([["APNs device key cleanup deferred until vault unlock."]]);
    expect(fs.readFileSync(vault.filePath).equals(encrypted)).toBe(true);
    expect(await vault.storedRefs()).toContain(deviceRef);
    const replacement = { ...device, apnsToken: randomBytes(32).toString("hex") };
    if (reRegister) await store.registerDevice(deviceId, replacement, { protocolVersion: 2 });
    unlock();
    await runtime.reloadFromDisk();
    expect(await vault.get(deviceRef)).toBeUndefined();
    expect(await vault.get(apnsDeviceVaultRef(retainedDeviceId))).toEqual(storedKey(retainedKey));
    expect(await vault.refs()).toContain("apns:auth-key");
    expect(store.getDevice(deviceId)?.apnsToken).toBe(reRegister ? replacement.apnsToken : undefined);
    if (reRegister) {
      await expect(store.registerDevice(deviceId, { ...replacement, e2ee: registration("new-kid", 1) }, { protocolVersion: 2 }))
        .resolves.toMatchObject({ e2eeStatus: "ready" });
    }
  });

  it("accepts an explicit key reset after unlock before reloading a deferred device key", async () => {
    const { vault, localVault, lock, unlock } = lockablePushVault();
    const { store, device } = await pushRuntime(localVault);
    await store.registerDevice(deviceId, { ...device, e2ee: registration() }, { protocolVersion: 2 });
    lock();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.removeDevice(deviceId, { allowDeferredVaultCleanup: true });
    unlock();
    const next = registration("replacement", 1);
    const register = (resetE2ee?: true) => store.registerDevice(deviceId, { ...device, e2ee: next, resetE2ee }, { protocolVersion: 2 });
    await expect(register()).rejects.toMatchObject({ code: "e2ee_key_conflict" });
    await expect(register(true)).resolves.toMatchObject({ e2eeStatus: "ready", e2ee: { kid: next.kid } });
    await store.reloadFromDisk();
    expect(await vault.get(deviceRef)).toEqual(storedKey(next));
  });

  it.each(["grantGeneration", "relayToken", "expiresAt"] as const)("clears only the stale delivery state when a relay %s changes", async field => {
    const { store, device } = await pushRuntime(vaultFixture().vault);
    const relayToken = () => "kpr1.test." + randomBytes(32).toString("base64url");
    const grant = { relayToken: relayToken(), grantGeneration: 1, expiresAt: Date.now() + 86_400_000, origin: store.relayStore.relayOrigin };
    const changes = { grantGeneration: 2, relayToken: relayToken(), expiresAt: grant.expiresAt + 86_400_000 };
    const renewed = { ...grant, [field]: changes[field] };
    const register = (pushRelay: typeof grant) => store.registerDevice(deviceId, { ...device, pushRelay }, { protocolVersion: 2 });
    const initial = await register(grant);
    const failure = { pendingBadgeCount: 7, consecutiveBadTokenErrors: 1, badTokenRoute: "pushRelay" as const, lastErrorCode: "BadDeviceToken", lastErrorAt: 100 };
    store.updateDeviceState(deviceId, failure);
    await register(grant);
    await store.reloadFromDisk();
    expect(store.getDeviceState(deviceId)).toMatchObject(failure);
    expect((await register(renewed)).tokenGeneration).toBe(initial.tokenGeneration);
    expect(await store.clearDevicePushRelay(deviceId, grant.relayToken, renewed.expiresAt, {
      expectedGrant: grant, receiptState: { lastErrorCode: "Unregistered" },
    })).toBe(false);
    const check = () => {
      const state = store.getDeviceState(deviceId);
      expect(state).toMatchObject({ pendingBadgeCount: 7, consecutiveBadTokenErrors: 0 });
      expect([state.lastErrorAt, state.lastErrorCode, state.badTokenRoute]).toEqual([undefined, undefined, undefined]);
      expect(store.getDevice(deviceId)?.pushRelay).toEqual(renewed);
    };
    check();
    const cache = fs.readFileSync(path.join(root, "cache", "apns-runtime-state.json"), "utf8");
    expect(cache).not.toContain("BadDeviceToken");
    expect(cache).not.toContain(renewed.relayToken);
    await store.reloadFromDisk();
    check();
  });

  it.each(["shared", "injected"])("reloads %s relay keys on an owner GET after a relay-only vault error", async mode => {
    const { localVault, lock, unlock } = lockablePushVault();
    const injected = mode === "injected";
    const direct = injected ? directOnlyVault(vaultFixture(path.join(root, "direct")).vault) : localVault;
    const relayStore = injected ? new ApnsRelayStore({ stateDir: root, connectionManager: { localVault, rememberSecrets: vi.fn() } }) : undefined;
    const { runtime, store, device, devices } = await pushRuntime(direct, relayStore);
    const key = registration();
    const register = (e2ee: MobilePushE2eeRegistration) => store.registerDevice(deviceId, { ...device, e2ee }, { protocolVersion: 2 });
    await register(key);
    lock();
    await expect(register(registration("replacement", 2))).rejects.toMatchObject({ code: "connection_vault_locked" });
    expect(store.getConfigView(true)).toMatchObject({ vaultAvailable: false, vaultError: "connection_vault_locked",
      registeredDevices: [{ deviceId, e2eeStatus: "locked" }] });
    unlock();
    const reload = vi.spyOn(runtime, "reloadFromDisk");
    const socket = new Socket();
    cleanup.push(() => { socket.destroy(); });
    Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
    const parsedUrl = new URL("http://localhost/api/mobile/push/config");
    const hubAdminToken = randomUUID(), req = new IncomingMessage(socket), res = new ServerResponse(req);
    req.method = "GET";
    req.headers = { host: parsedUrl.host, authorization: "Bearer " + hubAdminToken };
    const authority = resolveHubRequestAuthority({ req, parsedUrl, hubAdminToken, devices, requestOrigin: () => parsedUrl.origin });
    const sendJson = vi.fn();
    await handleApnsRoutes({ req, res, authority, parsedUrl, pathname: parsedUrl.pathname, readJsonObject: async () => ({}), sendJson },
      { runtime, requireMobileConnector: vi.fn(), mobileTestRequests: new Map() });
    expect(reload).toHaveBeenCalledOnce();
    expect(sendJson).toHaveBeenCalledWith(res, 200, expect.objectContaining({ vaultAvailable: true,
      registeredDevices: [expect.objectContaining({ deviceId, e2eeStatus: "ready", e2eeKeyId: key.kid })] }));
    expect(store.getConfigView(true).vaultError).toBeUndefined();
  });

  it("retains direct vault availability and reads direct error counts from older caches without a route", async () => {
    const { vault } = vaultFixture();
    const { store, device } = await pushRuntime(directOnlyVault(vault));
    await store.registerDevice(deviceId, device);
    store.updateDeviceState(deviceId, { consecutiveBadTokenErrors: 1 });
    await store.reloadFromDisk();
    expect(store.relayStore.vaultAvailable).toBe(false);
    expect(store.getConfigView(true)).toMatchObject({ vaultAvailable: true, vaultError: undefined });
    expect(store.getDeviceState(deviceId)).toMatchObject({ consecutiveBadTokenErrors: 1, badTokenRoute: "direct" });
  });
});

describe("optional push vault entries during Hub startup", () => {
  it("exempts the exact APNs auth key and its specified device and channel prefixes", () => {
    for (const ref of ["apns:auth-key", deviceRef, "apns:device:watch", "apns:device:", channelRef, "push-channel:", "push-channel:webhook-1"]) {
      expect(isOptionalPushVaultRef(ref), ref).toBe(true);
    }
    for (const ref of ["", "apns", "apns:auth-key-backup", "apns:device", "push-channel",
      "push-channels:one", "health:one", "provider:one", "durable-secret:one", "connection:one"]) {
      expect(isOptionalPushVaultRef(ref), ref).toBe(false);
    }
  });

  it.each([
    { name: "device", refs: [deviceRef] }, { name: "channel", refs: [channelRef] },
    { name: "device and channel", refs: [deviceRef, channelRef] },
  ])("allows read-only provider startup with a locked $name vault, then writes after unlock", async ({ refs }) => {
    const { vault, keyStore, reopen } = vaultFixture();
    for (const ref of refs) await vault.set(ref, ref === deviceRef ? storedKey(registration()) : { tokenSecret: randomUUID() });
    const before = fs.readFileSync(vault.filePath);
    keyStore.locked = true;
    const { connections, providers } = connectionStores(reopen());
    await connections.initialize();
    await providers.initialize();
    const provider = "synthetic-provider";
    expect(await providers.read(provider)).toBeUndefined();
    expect(await providers.list()).toEqual([]);
    expect(await providers.secrets()).toEqual([]);
    const credential = { type: "api_key", key: randomUUID() } as const;
    const update = vi.fn(async () => credential);
    await expect(providers.modify(provider, update)).rejects.toMatchObject({ code: "connection_vault_locked" });
    await expect(providers.delete(provider)).rejects.toMatchObject({ code: "connection_vault_locked" });
    expect(update).not.toHaveBeenCalled();
    expect(fs.readFileSync(vault.filePath).equals(before)).toBe(true);
    keyStore.locked = false;
    await providers.modify(provider, update);
    expect(await providers.read(provider)).toEqual(credential);
    expect(await providers.list()).toEqual([{ providerId: provider, type: "api_key" }]);
    expect(await providers.secrets()).toContain(credential.key);
    await providers.delete(provider);
    expect(await vault.refs()).toEqual(refs);
  });

  it.each(["provider", "durable secret", "malformed Vault"])("refuses locked startup with a push key and %s", async kind => {
    const { vault, keyStore, reopen } = vaultFixture();
    await vault.set(deviceRef, storedKey(registration()));
    if (kind === "provider") {
      const { providers } = connectionStores(vault);
      await providers.modify("test-provider", async () => ({ type: "api_key", key: randomUUID() }));
    } else if (kind === "durable secret") {
      await vault.set("durable-secret:another", { value: randomUUID() });
    } else {
      const doc = JSON.parse(fs.readFileSync(vault.filePath, "utf8"));
      delete doc.entries[deviceRef].tag;
      fs.writeFileSync(vault.filePath, JSON.stringify(doc));
    }
    const bytes = fs.readFileSync(vault.filePath);
    keyStore.locked = true;
    const { connections, providers } = connectionStores(reopen());
    await expect(connections.initialize()).rejects.toMatchObject({ code: "connection_vault_unavailable", status: 503 });
    const error = { code: kind === "malformed Vault" ? "connection_vault_corrupt" : "connection_vault_locked" };
    for (const read of [() => providers.initialize(), () => providers.read("test-provider"), () => providers.list(), () => providers.secrets()]) {
      await expect(read()).rejects.toMatchObject(error);
    }
    expect(fs.readFileSync(vault.filePath).equals(bytes)).toBe(true);
  });

  it("redacts push credentials and credential-bearing URLs loaded from the vault, preserving public metadata", async () => {
    const { vault, reopen } = vaultFixture();
    const deviceNames = ["pushKey", "pushKeySecret", "push_key", "push-key-secret"];
    const channelNames = ["deviceKey", "deviceKeySecret", "device_key", "device-key-secret",
      "barkEncryptKey", "barkEncryptKeySecret", "bark_encrypt_key", "bark-encrypt-key-secret",
      "basicPassword", "basicPasswordSecret", "basic_password", "basic-password-secret",
      "signingSecret", "signing_secret", "signing-secret", "authHeader", "authHeaderSecret", "auth_header", "auth-header-secret",
      "tokenSecret", "token_secret", "token-secret"];
    const privateFields = (names: string[]) => Object.fromEntries(names.map(name => [name, randomUUID()]));
    const deviceSecrets = privateFields(deviceNames), channelSecrets = privateFields(channelNames);
    const publicFields = { kid: "phone-metadata", keyVersion: "12345", basicUser: "public-username" };
    await vault.set(deviceRef, { ...deviceSecrets, kid: publicFields.kid, keyVersion: publicFields.keyVersion });
    await vault.set(channelRef, { ...channelSecrets, basicUser: publicFields.basicUser, endpointUrlSecret: "https://api.day.app" });
    await vault.set("push-channel:bare-ntfy", { endpoint_url_secret: "https://ntfy.sh" });
    const endpoints = [
      "https://example.invalid/private-topic",
      "https://example.invalid?chosen=synthetic",
      "https://receiver:synthetic@example.invalid",
    ];
    for (const [index, url] of endpoints.entries()) {
      const name = ["endpointUrlSecret", "endpoint_url_secret", "endpoint-url-secret"][index]!;
      await vault.set("push-channel:url-" + index, { [name]: url });
    }
    const { connections } = connectionStores(reopen());
    await connections.initialize();
    for (const value of [...Object.values(deviceSecrets), ...Object.values(channelSecrets), ...endpoints]) {
      expect(connections.containsKnownSecret(value)).toBe(true);
      expect(connections.redact("text " + value).includes(value)).toBe(false);
    }
    const publicInfo = ["https://api.day.app", "https://ntfy.sh", "https://example.invalid", ...Object.values(publicFields)].join(" ");
    expect(connections.containsKnownSecret(publicInfo)).toBe(false);
    expect(connections.redact(publicInfo)).toBe(publicInfo);
  });
});

describe("push snapshot inventory", () => {
  it("reads the devices version from the snapshot bytes and requires push-v2 only for v2 devices", () => {
    const file = path.join(root, devicesFile);
    const inventory = { sqlite: [], files: [{ path: devicesFile }] };
    for (const version of [1, 2]) {
      writeJson(root, devicesFile, { devices: {}, version });
      expect(readApnsDevicesVersion(file)).toBe(version);
      const expected = [CLUSTER_APNS_HEALTH_CAPABILITY, ...(version === 2 ? ["push-v2"] : [])];
      expect(requiredSnapshotCapabilities({ ...inventory, apnsDevicesVersion: version })).toEqual(expected);
      expect(requiredSnapshotCapabilities({ ...inventory, readApnsDevicesVersion: () => version })).toEqual(expected);
      expect(requiredSnapshotCapabilities({ ...inventory, filesDir: root })).toEqual(expected);
      expect(manifestEnvelopeResource(inventory)).toBe(APNS_HEALTH_MANIFEST_RESOURCE);
    }
    expect(requiredSnapshotCapabilities({ sqlite: [], files: [], filesDir: root })).toEqual([]);
    expect(manifestEnvelopeResource({ sqlite: [], files: [] })).toBe("manifest");
    expect(CLUSTER_PUSH_V2_CAPABILITY).toBe("push-v2");
    expect(APNS_HEALTH_MANIFEST_RESOURCE).toBe("manifest:apns-health-v1");
    expect([...CLUSTER_PUSH_FILES].sort()).toEqual(["apns-config.json", devicesFile, ...newPushFiles].sort());
  });

  it("uses the declared version, then the callback, then a regular snapshot file", () => {
    writeJson(root, devicesFile, { version: 2 });
    const inventory = { sqlite: [], files: [{ path: devicesFile }], filesDir: root };
    const reader = vi.fn(() => 1);
    expect(requiredSnapshotCapabilities({ ...inventory, apnsDevicesVersion: 2, readApnsDevicesVersion: reader })).toContain("push-v2");
    expect(reader).not.toHaveBeenCalled();
    expect(requiredSnapshotCapabilities({ ...inventory, readApnsDevicesVersion: reader })).not.toContain("push-v2");
    expect(requiredSnapshotCapabilities({ ...inventory, readApnsDevicesVersion: () => undefined })).toContain("push-v2");
    for (const value of [{}, { version: "2" }, { version: 1.5 }]) {
      writeJson(root, devicesFile, value);
      expect(requiredSnapshotCapabilities(inventory)).not.toContain("push-v2");
    }
    const file = path.join(root, devicesFile);
    fs.writeFileSync(file, "{");
    expect(readApnsDevicesVersion(file)).toBeUndefined();
    fs.unlinkSync(file);
    expect(readApnsDevicesVersion(file)).toBeUndefined();
    if (process.platform !== "win32") {
      writeJson(root, "other.json", { version: 2 });
      fs.symlinkSync(path.join(root, "other.json"), file);
      expect(readApnsDevicesVersion(file)).toBeUndefined();
    }
  });

  it("checks all three v2 filenames in staging even when capabilities were omitted", () => {
    simulatePrePushV2Standby();
    for (const name of newPushFiles) {
      writeJson(root, name, { version: 1 });
      expect(() => verifyStagedManifestBuiltinMemory(root, {})).toThrow("当前备用主机不支持同步能力：push-v2");
      fs.unlinkSync(path.join(root, name));
    }
  });

  it("clears every stale push file and only delivery state from the cache on promotion", () => {
    for (const name of [...CLUSTER_PUSH_FILES, pushCache, "cache/keep.json"]) writeJson(root, name, {});
    clearStalePromotionFiles(root);
    for (const name of CLUSTER_PUSH_FILES) expect(fs.existsSync(path.join(root, name))).toBe(false);
    expect(fs.readdirSync(path.join(root, "cache"))).toEqual(["keep.json"]);
  });
});

async function replication({ overlapIdentity = false } = {}) {
  const primary = resolveClusterPaths(path.join(root, "primary"));
  const standby = resolveClusterPaths(path.join(root, "standby"));
  const { keyStore: primaryKeyStore, vault: primaryVault } = vaultFixture(primary.hubStateDir);
  const standbyKeyStore = new MemoryKeyStore();
  const [primaryKeys, standbyKeys] = await Promise.all([
    ensureLocalClusterKeys({ ...primary, keyStore: primaryKeyStore }),
    ensureLocalClusterKeys({ ...standby, keyStore: standbyKeyStore }),
  ]);
  const hubId = randomUUID(), syncToken = randomUUID();
  const service = new ClusterSyncService({
    stateDir: primary.hubStateDir, getHubId: () => hubId, getClusterEpoch: () => 1,
    getPrimaryNodeId: () => "primary", hasRemoteStandbys: () => true,
    getEffectiveIdentityDir: () => overlapIdentity ? primary.hubStateDir : path.join(primary.hubStateDir, "identity"),
    readVaultEntries: () => primaryVault.entries(), getSenderKeys: () => primaryKeys,
    resolveStandbyPublicKey: id => id === "standby" ? standbyKeys.x25519PublicKey : undefined,
    notifySyncAvailable: () => {},
  });
  cleanup.push(() => service.close());
  const peer = new StandbyReplicator({
    ...standby, hubId, nodeId: "standby", syncToken, keyStore: standbyKeyStore,
    getPrimaryUrl: () => "https://primary.invalid", getPrimaryNodeId: () => "primary", getClusterEpoch: () => 1,
    getPrimaryIdentityPublicKey: () => primaryKeys.ed25519PublicKey, getNodeKeys: async () => standbyKeys,
  });
  cleanup.push(() => peer.stop());
  const requests: string[] = [];
  const guard = new ClusterNonceGuard();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const auth = guard.verifyAndConsume({
      headerValue: new Headers(init?.headers).get(CLUSTER_AUTH_HEADER) ?? undefined,
      method: init?.method ?? "GET", pathWithQuery: url.pathname + url.search,
      body: typeof init?.body === "string" ? init.body : undefined,
      resolveSecret: id => id === "standby" ? syncToken : undefined,
    });
    if (!auth.ok) throw new Error("Invalid cluster request: " + auth.reason);
    requests.push(url.pathname);
    const generation = Number(url.searchParams.get("generation"));
    switch (url.pathname) {
      case "/api/cluster/sync/manifest": return Response.json(await service.serveManifest(auth.nodeId, auth.nonce));
      case "/api/cluster/sync/vault": return Response.json(await service.serveVault(auth.nodeId, auth.nonce, generation));
      case "/api/cluster/sync/sqlite-pages":
        return Response.json(await service.serveSqlitePages(auth.nodeId, auth.nonce, JSON.parse(String(init?.body))));
      case "/api/cluster/sync/file":
        return Response.json(await service.serveFile(auth.nodeId, auth.nonce, {
          generation, relPath: url.searchParams.get("path")!, offset: Number(url.searchParams.get("offset")),
          ...(url.searchParams.has("length") ? { length: Number(url.searchParams.get("length")) } : {}),
        }));
      default: throw new Error("Unexpected sync route: " + url.pathname);
    }
  });
  const replicaVault = () => new LocalConnectionVault({
    stateDir: peer.replicaDir, keyStore: standbyKeyStore, namespaceOverride: createStandbyVaultNamespace(standby.dataDir),
  });
  return { primary, primaryKeys, primaryVault, standby, standbyKeys, standbyKeyStore, hubId, syncToken, service, peer, requests, replicaVault };
}

function simulatePrePushV2Standby() {
  const supported = new Set([...SUPPORTED_STANDBY_SYNC_CAPABILITIES].filter(cap => cap !== "push-v2"));
  return vi.spyOn(SUPPORTED_STANDBY_SYNC_CAPABILITIES, "has").mockImplementation(cap => supported.has(cap));
}

describe("encrypted push replication and standby promotion", () => {
  it.each([
    { file: "apns-config.json", version: 1, needsPush: false },
    { file: devicesFile, version: 1, needsPush: false },
    { file: devicesFile, version: 2, needsPush: true },
    ...newPushFiles.map(file => ({ file, version: 1, needsPush: true })),
  ])("negotiates $file version $version with an APNs-capable pre-push-v2 standby", async ({ file, version, needsPush }) => {
    const { primary, primaryKeys, standby, standbyKeys, service, peer, requests, hubId } = await replication();
    writeJson(primary.hubStateDir, file, file === devicesFile ? { version, tokenGeneration: 0, devices: {} } : { version });
    const published = await service.flushNow();
    const nonce = randomUUID();
    const envelope = await service.serveManifest("standby", nonce);
    const open = (resource: string) => verifyAndDecryptClusterEnvelope({
      envelope, expectedHubId: hubId, expectedMinEpoch: 1, expectedRequestNonce: nonce,
      expectedTargetNodeId: "standby", expectedSenderIdentityPublicKey: primaryKeys.ed25519PublicKey,
      recipientX25519PrivateDerB64: standbyKeys.x25519PrivateDerB64, expectedResourceId: resource,
    });
    const manifest = JSON.parse(open(APNS_HEALTH_MANIFEST_RESOURCE).toString("utf8"));
    expect(manifest).toEqual(published);
    expect(() => open("manifest:push-v2")).toThrow();
    expect(manifest.requiredCapabilities).toEqual([CLUSTER_APNS_HEALTH_CAPABILITY, ...(needsPush ? ["push-v2"] : [])]);
    simulatePrePushV2Standby();
    if (needsPush) {
      expect(await peer.triggerSync()).toBeNull();
      expect(peer.status).toMatchObject({ state: "error", error: expect.stringContaining("push-v2"), syncedGeneration: 0 });
      expect(requests).toEqual(["/api/cluster/sync/manifest"]);
      expect(fs.existsSync(path.join(standby.standbyDir, "staging"))).toBe(false);
      expect(fs.existsSync(peer.replicaDir)).toBe(false);
    } else {
      const state = await peer.syncForHandover(published.generation);
      expect(state.generation).toBe(published.generation);
      expect(fs.readFileSync(path.join(peer.replicaDir, file))).toEqual(fs.readFileSync(path.join(primary.hubStateDir, file)));
    }
  });

  it("rejects staged v2 device bytes from a signed manifest that omits push-v2, preserving the previous replica", async () => {
    const { primary, standby, service, peer, requests } = await replication();
    simulatePrePushV2Standby();
    writeJson(primary.hubStateDir, devicesFile, { version: 1, tokenGeneration: 1, devices: {} });
    const baseline = await service.flushNow();
    const state = await peer.syncForHandover(baseline.generation);
    const replicaDevices = path.join(peer.replicaDir, devicesFile);
    const before = fs.readFileSync(replicaDevices);
    writeJson(primary.hubStateDir, devicesFile, { version: 2, tokenGeneration: 2, devices: {} });
    const next = await service.flushNow();
    expect(next.requiredCapabilities).toContain("push-v2");
    // The primary signs this inconsistent declaration; the downloaded file still has its genuine v2 hash.
    next.requiredCapabilities = [CLUSTER_APNS_HEALTH_CAPABILITY];
    requests.length = 0;
    expect(await peer.triggerSync()).toBeNull();
    expect(requests).toContain("/api/cluster/sync/file");
    expect(peer.status).toMatchObject({ state: "error", error: expect.stringContaining("push-v2"), syncedGeneration: state.generation });
    expect(fs.readFileSync(replicaDevices).equals(before)).toBe(true);
    expect(readReplicaState(peer.replicaDir)).toEqual(state);
    expect(fs.readdirSync(path.join(standby.standbyDir, "staging"))).toEqual([]);
  });

  it("excludes every push file and delivery cache from overlapping identity traversal", async () => {
    const { primary, service } = await replication({ overlapIdentity: true });
    for (const file of CLUSTER_PUSH_FILES) writeJson(primary.hubStateDir, file, { version: 1 });
    writeJson(primary.hubStateDir, pushCache, { localFailure: true });
    fs.writeFileSync(path.join(primary.hubStateDir, "relationship.md"), "portable identity");
    const paths = (await service.flushNow()).files.map(file => file.path);
    expect(paths).toContain("identity/relationship.md");
    for (const file of CLUSTER_PUSH_FILES) {
      expect(paths).toContain(file);
      expect(paths).not.toContain("identity/" + file);
    }
    expect(paths.some(file => file.includes("push-runtime-state.json"))).toBe(false);
  });

  it("re-encrypts both push vault namespaces on the standby and promotes only the latest push state", async () => {
    const { primary, primaryKeys, primaryVault, standby, standbyKeys, standbyKeyStore,
      hubId, syncToken, service, peer, requests, replicaVault } = await replication();
    const source = primary.hubStateDir, destination = standby.hubStateDir;
    const db = new DatabaseSync(path.join(source, "kulo.sqlite"));
    try { db.exec("CREATE TABLE example(id INTEGER PRIMARY KEY)"); } finally { db.close(); }
    writeJson(source, "devices.json", {
      version: 1, enabled: true, hubId, localNodeId: "primary", primaryNodeId: "primary", clusterEpoch: 1,
      devices: [{ id: "primary", keys: primaryKeys }, { id: "standby", keys: standbyKeys }].map(({ id, keys }) => ({
        id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1, standby: true,
        envToken: randomUUID(), clientToken: randomUUID(), syncToken: id === "standby" ? syncToken : randomUUID(),
        identityPublicKey: keys.ed25519PublicKey, standbyPublicKey: keys.x25519PublicKey,
      })),
    });
    writeJson(source, "apns-config.json", { version: 1, enabled: false, keyScope: "both", bundleId: "io.kulo.app", contentPreview: "title" });
    writeJson(source, "push-privacy-state.json", { version: 1, privateTopicIds: ["private-topic"], privateTicketIds: [] });
    writeJson(source, "push-channels.json", { version: 1, channels: [{ id: "paired-channel", type: "ntfy", endpointSummary: "https://notify.example" }] });
    writeJson(source, pushCache, { localFailure: true });
    const channel = { endpointUrlSecret: "https://notify.example/" + randomUUID(), tokenSecret: randomUUID() };
    await primaryVault.set(channelRef, channel);
    service.markDirty("vault");
    const { store } = relay(primaryVault, { onPersist: ({ vaultChanged }) => service.markDirty(vaultChanged ? "vault" : "files") });
    await store.ready;
    const initialRevision = service.currentVaultRevision;
    await store.setEnabled(true);
    expect(service.currentVaultRevision).toBe(initialRevision);
    const token = randomBytes(32).toString("hex");
    async function registerKey(key: MobilePushE2eeRegistration) {
      await store.saveDevicePushKey(deviceId, key);
      writeJson(source, devicesFile, { version: 2, tokenGeneration: 1, devices: { [deviceId]: {
        deviceId, apnsToken: token, environment: "sandbox", bundleId: "io.kulo.app", tokenGeneration: 1,
        updatedAt: 1, locale: "en", liveActivities: {}, e2ee: { alg: "A256GCM", ...store.getDeviceE2eeMetadata(deviceId) },
      } } });
    }
    const first = registration();
    await registerKey(first);
    const published = await service.flushNow();
    expect(published.vaultRevision).toBe(initialRevision + 1);
    expect(published.vaultCount).toBe(2);
    expect(published.requiredCapabilities).toContain("push-v2");
    await peer.syncForHandover(published.generation);
    for (const file of CLUSTER_PUSH_FILES) {
      expect(fs.readFileSync(path.join(peer.replicaDir, file))).toEqual(fs.readFileSync(path.join(source, file)));
    }
    expect(fs.existsSync(path.join(peer.replicaDir, pushCache))).toBe(false);
    expect(await replicaVault().get(deviceRef)).toEqual(storedKey(first));
    expect(await replicaVault().get(channelRef)).toEqual(channel);
    expect(fs.readFileSync(replicaVault().filePath).equals(fs.readFileSync(primaryVault.filePath))).toBe(false);

    requests.length = 0;
    const rotated = registration("new-kid", 2);
    await registerKey(rotated);
    fs.unlinkSync(path.join(source, "push-privacy-state.json"));
    const latest = await service.flushNow();
    expect(latest.vaultRevision).toBe(published.vaultRevision + 1);
    await peer.syncForHandover(latest.generation);
    expect(requests).toContain("/api/cluster/sync/vault");
    expect(await replicaVault().get(deviceRef)).toEqual(storedKey(rotated));
    await peer.stop();
    for (const name of [...CLUSTER_PUSH_FILES, pushCache, "cache/other-feature.json"]) writeJson(destination, name, { hostLocal: true });
    await applyReplicaForPromotion(standby, {
      nodeId: "standby", targetEpoch: 2, reason: "handover", primaryIdentityPublicKey: primaryKeys.ed25519PublicKey, keyStore: standbyKeyStore,
    });
    for (const name of CLUSTER_PUSH_FILES.filter(file => file !== "push-privacy-state.json")) {
      expect(fs.readFileSync(path.join(destination, name))).toEqual(fs.readFileSync(path.join(source, name)));
    }
    expect(fs.existsSync(path.join(destination, "push-privacy-state.json"))).toBe(false);
    expect(fs.existsSync(path.join(destination, pushCache))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(destination, "cache/other-feature.json"), "utf8"))).toEqual({ hostLocal: true });
    const promotedVault = new LocalConnectionVault({ stateDir: destination, keyStore: standbyKeyStore });
    expect(await promotedVault.get(channelRef)).toEqual(channel);
    const promoted = relay(promotedVault).store;
    await promoted.ready;
    expect(promoted.enabled).toBe(true);
    expect(promoted.getDevicePushKey(deviceId)?.pushKeyB64Url === rotated.pushKeyB64Url).toBe(true);
  });
});

describe("push capabilities and trusted execution", () => {
  it("advertises push-v2 only for agents configured as warm standbys", () => {
    expect(PUSH_V2_SYNC_CAPABILITY).toBe("push-v2");
    const state = { rootDir: root, activeStreams: [], browserAvailable: false, computerCapabilities: [] };
    for (const warmStandbyCapable of [true, false, undefined]) {
      const { capabilities } = buildPiEnvRegistration({ envId: "test-agent", warmStandbyCapable }, state);
      expect(capabilities?.filter(cap => cap === PUSH_V2_SYNC_CAPABILITY)).toEqual(warmStandbyCapable ? ["push-v2"] : []);
    }
    const custom = buildPiEnvRegistration({ envId: "test-agent", capabilities: ["push-v2"] }, state);
    expect(custom.capabilities).not.toContain("push-v2");
  });

  it.each([...newPushFiles, pushCache])("refuses a trusted Worker with %s as its workspace", relative => {
    const target = path.join(root, relative);
    const protectedPaths = buildCoreStateProtectedPaths({ stateDir: root });
    expect(KULO_CORE_STATE_SENSITIVE_NAMES).toContain(relative);
    expect(protectedPaths).toContain(target);
    expect(() => createTrustedWorkerSession({
      workspaceDir: target, controlRoot: path.join(root, "control"), coreProtectedPaths: protectedPaths,
    })).toThrow(/protected Kulo core state path/);
    expect(fs.existsSync(target)).toBe(false);
  });
});
