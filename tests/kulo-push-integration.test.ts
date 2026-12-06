import { createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, verifyAndDecryptClusterEnvelope } from "@kulo/env";
import {
  ApnsPushConfigViewSchema, DEFAULT_PUSH_RELAY_CONFIG, KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
  PushE2eeInnerPayloadSchema, PushRelaySendRequestSchema, notificationCollapseId,
  type MobilePushE2eeRegistration, type MobilePushRegisterRequest, type MobilePushRelayRegistration, type PushRelaySendRequest,
} from "@kulo/protocol";
import { buildPiEnvRegistration, PUSH_V2_SYNC_CAPABILITY } from "../packages/env/src/agent-transport.js";
import { buildCoreStateProtectedPaths, createTrustedWorkerSession, KULO_CORE_STATE_SENSITIVE_NAMES } from "../packages/env/src/trusted-execution.js";
import { buildRelayOuterApnsPayload } from "../packages/hub/src/apns-e2ee.js";
import type { ApnsRelaySendInput, ApnsRelaySendResult } from "../packages/hub/src/apns-relay-sender.js";
import { ApnsRelayStore, apnsDeviceVaultRef, resolvePushRelayOrigin } from "../packages/hub/src/apns-relay-store.js";
import { createApnsRuntime, type ApnsRuntimeOptions, type PushAlertInput } from "../packages/hub/src/apns-runtime.js";
import { applyReplicaForPromotion, resolveClusterPaths } from "../packages/hub/src/cluster-lifecycle.js";
import {
  APNS_HEALTH_MANIFEST_RESOURCE, manifestEnvelopeResource, readApnsDevicesVersion, requiredSnapshotCapabilities,
} from "../packages/hub/src/cluster-sync-extras.js";
import {
  clearStalePromotionFiles, CLUSTER_APNS_HEALTH_CAPABILITY, CLUSTER_PUSH_FILES, CLUSTER_PUSH_V2_CAPABILITY,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES, verifyStagedManifestBuiltinMemory,
} from "../packages/hub/src/cluster-sync-paths.js";
import { ClusterSyncService, ensureLocalClusterKeys, readReplicaState, StandbyReplicator } from "../packages/hub/src/cluster-sync.js";
import {
  ConnectionVaultError, createStandbyVaultNamespace, isOptionalPushVaultRef, LocalConnectionVault,
  type ConnectionVaultKeyStore,
} from "../packages/hub/src/connection-vault.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { handleApnsRoutes } from "../packages/hub/src/http/apns-routes.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { PushChannelsRuntime, type PushChannelOutboundRequester } from "../packages/hub/src/push-channels-runtime.js";
import { PushChannelsStore } from "../packages/hub/src/push-channels-store.js";
import { PushCoordinator, type PushCoordinatorOptions } from "../packages/hub/src/push-coordinator.js";
import { PushPrivacyTracker } from "../packages/hub/src/push-privacy.js";
import { SecureCredentialStore } from "../packages/hub/src/secure-provider-credentials.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const epoch = 1_800_000_000_000;
const dayMs = 86_400_000;
const hubId = "integration-private-hub";
const relayOrig = "https://relay.example.test";
const mobiles = ["phone", "watch", "tablet"] as const;
type Mob = (typeof mobiles)[number];
const mobIdx = (d: Mob) => mobiles.indexOf(d) + 1;
const apnsTok = (b: number) => Buffer.alloc(32, b).toString("hex");
const devId = "paired-phone";
const retId = "paired-tablet";
const devRef = "apns:device:paired-phone";
const chRef = "push-channel:paired-channel";
const relFile = "push-relay.json";
const devFile = "apns-devices.json";
const v2Files = [relFile, "push-channels.json", "push-privacy-state.json"];
const pushCache = "cache/push-runtime-state.json";
const badTok: ApnsRelaySendResult = { ok: false, status: 400, reason: "BadDeviceToken" };
const okSend: ApnsRelaySendResult = { ok: true, status: 200 };
const v2 = { protocolVersion: 2 as const };

beforeEach(() => {
  stubEnv({
    KULO_APNS_KEY_ID: undefined, KULO_APNS_TEAM_ID: undefined, KULO_APNS_BUNDLE_ID: undefined,
    KULO_APNS_PRIVATE_KEY_PEM: undefined, KULO_APNS_PRIVATE_KEY_PATH: undefined, KULO_APNS_PROXY_URL: undefined,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const mkGrant = (d: Mob, gen = 1, exp = epoch + 90 * dayMs): MobilePushRelayRegistration => ({
  origin: relayOrig, grantGeneration: gen, expiresAt: exp,
  relayToken: "kpr1.fixture." + createHash("sha384").update(`grant/${d}/${gen}`).digest("base64url"),
});
const mkKey = (d: Mob, kv = 1, b = mobIdx(d) * 16 + kv): MobilePushE2eeRegistration => ({
  kid: "k-" + b, keyVersion: kv, pushKeyB64Url: createHash("sha256").update(`key/${b}`).digest("base64url"),
});
const natReg = (d: Mob, p: Partial<MobilePushRegisterRequest> = {}): MobilePushRegisterRequest => ({
  apnsToken: apnsTok(mobIdx(d)), bundleId: d === "watch" ? "io.kulo.app.watchkitapp" : "io.kulo.app",
  environment: "sandbox", locale: "en", ...p,
});
const relReg = (d: Mob, p: Partial<MobilePushRegisterRequest> = {}): MobilePushRegisterRequest =>
  natReg(d, { pushRelay: mkGrant(d), e2ee: mkKey(d), ...p });
const randKey = (kid = "first-kid", keyVersion = 1): MobilePushE2eeRegistration => ({
  alg: "A256GCM", kid, keyVersion, pushKeyB64Url: randomBytes(32).toString("base64url"),
});
const storedKey = (k: MobilePushE2eeRegistration) => ({ pushKeySecret: k.pushKeyB64Url, kid: k.kid, keyVersion: String(k.keyVersion) });
const readJson = (dir: string, rel: string) => JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
const writeJson = (dir: string, rel: string, data: unknown) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
};
function openPayload(req: PushRelaySendRequest, key: MobilePushE2eeRegistration) {
  if (!req.enc) throw new Error("Expected encrypted relay payload");
  const sealed = Buffer.from(req.enc.ct, "base64url");
  const dec = createDecipheriv("aes-256-gcm", Buffer.from(key.pushKeyB64Url, "base64url"), Buffer.from(req.enc.iv, "base64url"));
  dec.setAAD(Buffer.from(["kulo.push.e2ee.v1", req.enc.kid, String(req.enc.kv), req.notificationId, req.collapseIdHash].join("\0")));
  dec.setAuthTag(sealed.subarray(-16));
  return PushE2eeInnerPayloadSchema.parse(JSON.parse(Buffer.concat([dec.update(sealed.subarray(0, -16)), dec.final()]).toString("utf8")));
}
const blindId = (kind: "hub" | "blocked", rawId: string, key: MobilePushE2eeRegistration) => {
  const k = hkdfSync("sha256", Buffer.from(key.pushKeyB64Url, "base64url"), "kulo.push.id.v1", "collapse", 32);
  return `${kind}.h.${createHmac("sha256", Buffer.from(k)).update(`${kind}\0${rawId}`).digest("hex").slice(0, 48)}`;
};
const mkTk = (id: string, status: "running" | "blocked" | "failed", t: number) => ({
  id, title: id, role: "worker", roleLabel: "Worker", status,
  envId: "local", workspaceDir: "/work", createdAt: t, updatedAt: t,
});

class MemKeyStore implements ConnectionVaultKeyStore {
  private keys = new Map<string, Buffer>();
  locked = false;
  errorCode: ConnectionVaultError["code"] | undefined;
  constructor(private seed?: string) {}
  async checkAvailability() {
    if (this.errorCode) throw new ConnectionVaultError(this.errorCode);
    if (this.locked) throw new ConnectionVaultError("connection_vault_locked");
  }
  async getOrCreateKey(ns: string, create = true) {
    await this.checkAvailability();
    if (this.seed) return createHash("sha256").update(this.seed).update(ns).digest();
    if (create && !this.keys.has(ns)) this.keys.set(ns, randomBytes(32));
    const k = this.keys.get(ns);
    if (!k) throw new ConnectionVaultError("connection_vault_key_missing");
    return Buffer.from(k);
  }
}

function vaultFix(stateDir = useTempDir("kulo-push-vault-")) {
  const ks = new MemKeyStore();
  const reopen = () => new LocalConnectionVault({ stateDir, keyStore: ks });
  const vault = reopen();
  let cur = vault;
  const lv = {
    ready: () => cur.ready(), entries: () => cur.entries(), storedRefs: () => cur.storedRefs(),
    get: (r: string) => cur.get(r), set: (r: string, f: Record<string, string>) => cur.set(r, f), delete: (r: string) => cur.delete(r),
  } satisfies NonNullable<ApnsRuntimeOptions["connectionManager"]["localVault"]>;
  const lock = () => {
    ks.locked = true;
    cur = reopen();
  };
  const unlock = () => { ks.locked = false; };
  return { stateDir, ks, reopen, vault, lv, lock, unlock };
}

function relayFix(
  vault: LocalConnectionVault,
  opts: Partial<Pick<ConstructorParameters<typeof ApnsRelayStore>[0], "env" | "relayOrigin" | "now" | "onPersist">> = {},
) {
  const rememberSecrets = vi.fn<(vs: readonly string[]) => void>();
  const onPersist = vi.fn(opts.onPersist ?? (() => {}));
  const store = new ApnsRelayStore({
    stateDir: path.dirname(vault.filePath), connectionManager: { localVault: vault, rememberSecrets }, env: {}, ...opts, onPersist,
  });
  return { store, onPersist, rememberSecrets };
}

type NativeOpts = {
  stateDir?: string; locked?: boolean; on?: boolean; devs?: Mob[]; preview?: "none" | "title" | "full";
  localVault?: ApnsRuntimeOptions["connectionManager"]["localVault"]; relayStore?: ApnsRelayStore; extraMobs?: string[];
};

async function nativeFix(opts: NativeOpts = {}) {
  const stateDir = opts.stateDir ?? useTempDir("kulo-push-int-");
  const clock = { now: epoch };
  const ks = new MemKeyStore(stateDir);
  ks.locked = opts.locked === true;
  const vault = new LocalConnectionVault({ stateDir, keyStore: ks });
  const known = new Set<string>();
  const cm = {
    localVault: opts.localVault ?? vault,
    rememberSecrets: (vs: readonly string[]) => vs.filter(Boolean).forEach((v) => known.add(v)),
    redact: (s: string) => [...known].reduce((t, v) => t.replaceAll(v, "[redacted]"), s),
  };
  const relayStore = opts.relayStore ?? new ApnsRelayStore({ stateDir, relayOrigin: relayOrig, connectionManager: cm, now: () => clock.now });
  const privacy = new PushPrivacyTracker({ stateDir, now: () => clock.now });
  const allMobs = [...mobiles, ...(opts.extraMobs ?? [])];
  const mobId = (id: string) => {
    if (id === "watch") return { platform: "watchos" as const, companionDeviceId: "phone" };
    return allMobs.includes(id) ? { platform: "ios" as const } : undefined;
  };
  const presence = new MobilePresenceRegistry(mobId, () => allMobs, () => clock.now);
  const devices = {
    enabled: true, localNodeId: "host", isLocalPrincipal: (id: string) => id === "host", isSshPrincipal: () => false,
    isMobilePrincipal: (id: string) => !!mobId(id), isActivePairedPrincipal: (id: string) => !!mobId(id),
    authenticateClient: (b: string | undefined) => allMobs.find((id) => b === id + "-test-client"),
    mobileIdentity: mobId, mobilePresence: presence, listMobileDeviceIds: () => allMobs,
  };
  const relay = { rotate: vi.fn(), close: vi.fn(), send: vi.fn(async (_i: ApnsRelaySendInput): Promise<ApnsRelaySendResult> => okSend) };
  const runtime = createApnsRuntime({
    stateDir, hubId, devices, connectionManager: cm, relayStore, privacy, relaySender: relay, now: () => clock.now,
    getCurrentTicketBoard: () => ({ tickets: [] }), listTopics: async () => [], isHandoverBarrierActive: () => false,
    getSettings: () => ({ blocks: { presentation: { value: { agentName: "Kulo" } } } }),
  });
  registerCleanup(() => runtime.close());
  await runtime.ready;
  const testReqs = new Map<string, number>();
  async function req(actor: Mob | "host", route: string, method = "GET", data: Record<string, unknown> = {}, useV2 = false) {
    const socket = new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
    const url = new URL("/api/mobile/push/" + route, "https://hub.example.test");
    const r = new http.IncomingMessage(socket);
    r.method = method;
    const tok = actor === "host" ? HUB_TEST_ADMIN_TOKEN : actor + "-test-client";
    r.headers = { host: url.host, authorization: "Bearer " + tok, ...(useV2 ? { "x-kulo-push-protocol": "2" } : {}) };
    const res = new http.ServerResponse(r);
    const authority = resolveHubRequestAuthority({
      req: r, parsedUrl: url, hubAdminToken: HUB_TEST_ADMIN_TOKEN,
      devices, isMobileConnector: actor !== "host", requestOrigin: () => url.origin,
    });
    try {
      let reply: { status: number; body: Record<string, unknown> } | undefined;
      const handled = await handleApnsRoutes({
        req: r, res, authority, parsedUrl: url, pathname: url.pathname, readJsonObject: async () => data,
        sendJson: (_res, status, body) => { reply = { status, body: JSON.parse(JSON.stringify(body)) }; },
      }, { runtime, mobileTestRequests: testReqs, requireMobileConnector: () => { expect(authority.isVerifiedMobileConnector).toBe(true); } });
      expect(handled).toBe(true);
      expect(res.getHeader("cache-control")).toContain("no-store");
      return reply!;
    } catch (e) {
      if (e instanceof Error && "status" in e && typeof e.status === "number" && "code" in e) {
        return { status: e.status, body: { code: e.code } as Record<string, unknown> };
      }
      throw e;
    } finally {
      socket.destroy();
    }
  }
  async function ok(actor: Mob | "host", route: string, method = "GET", data: Record<string, unknown> = {}, useV2 = false) {
    const r = await req(actor, route, method, data, useV2);
    expect(r.status, String(r.body.code ?? route)).toBe(200);
    return r.body;
  }
  const cfg = async (c?: Record<string, unknown>) => ApnsPushConfigViewSchema.parse(await ok("host", "config", c ? "PUT" : "GET", c));
  const reg = (id: Mob, d = relReg(id)) => ok(id, "register", "POST", d);
  const st = (id: Mob = "phone", useV2 = true) => ok(id, "status", "GET", {}, useV2);
  let seq = 0;
  const dispatch = (ov: Partial<PushAlertInput> = {}) => {
    const eventId = "private-notice-" + ++seq;
    return runtime.dispatchAlert({
      eventId, category: "reply_completed", createdAt: clock.now, collapseId: notificationCollapseId("hub", eventId),
      destination: { kind: "topic", hubId, topicId: "private-topic" }, ...ov,
    });
  };
  const hold = () => {
    const sent = Promise.withResolvers<void>();
    const res = Promise.withResolvers<ApnsRelaySendResult>();
    relay.send.mockImplementationOnce(() => {
      sent.resolve();
      return res.promise;
    });
    return { sent: sent.promise, resolve: res.resolve };
  };
  const wires = () => relay.send.mock.calls.map(([i]) => {
    expect(i.relayOrigin).toBe(relayOrig);
    return PushRelaySendRequestSchema.parse(i.request);
  });
  if (opts.on || opts.preview) await cfg({ ...(opts.on && { pushRelayEnabled: true }), ...(opts.preview && { contentPreview: opts.preview }) });
  for (const id of opts.devs ?? []) await reg(id);
  return {
    runtime, store: runtime.store, stateDir, clock, ks, devices, cm, vault,
    privacy, relayStore, presence, relay, req, ok, cfg, reg, st, dispatch, hold, wires,
  };
}

describe("native push registration, policy, and ApnsRelayStore", () => {
  it("negotiates v1/v2 wire shapes, Watch alias, independent relay phones, owner delete, and strict store versions", async () => {
    const f = await nativeFix();
    expect(await f.reg("phone", natReg("phone"))).toEqual({
      registered: true, deviceId: "phone", environment: "sandbox", apnsConfigured: false, apnsReady: false,
      bundleIdMatches: true, liveActivitySupported: false, tokenGeneration: expect.any(Number), updatedAt: epoch,
    });
    const legSt = await f.st("phone", false);
    expect(legSt).toEqual({
      apnsConfigured: false, apnsReady: false, sandboxReady: false, productionReady: false, deviceRegistered: true,
      environment: "sandbox", bundleIdMatches: true, hasPushToStartToken: false, activeLiveActivityCount: 0, contentPreview: "title",
    });
    expect(legSt).not.toHaveProperty("directReady");
    const { apnsToken: token, ...watch } = natReg("watch");
    expect(await f.ok("watch", "register", "POST", { ...watch, token })).toMatchObject({ registered: true, deviceId: "watch" });
    const file = path.join(f.stateDir, devFile);
    expect(readJson(f.stateDir, devFile).version).toBe(1);
    expect((await f.req("phone", "register", "POST", { ...natReg("phone"), extraField: true })).status).toBe(400);
    const onCfg = await f.cfg({ pushRelayEnabled: true, contentPreview: "full" });
    expect(onCfg).toMatchObject({ pushRelayEnabled: true, contentPreview: "full", relayPolicy: { enabled: true, origin: relayOrig } });
    const plain = await f.ok("phone", "register", "POST", natReg("phone"), true);
    expect(plain).toMatchObject({
      activeRoute: "none", directReady: false, e2eeStatus: "missing",
      relayPolicy: { enabled: true, origin: relayOrig },
    });
    const conf = await f.reg("phone");
    expect(conf).toMatchObject({
      activeRoute: "pushRelay", directReady: false, e2eeStatus: "ready",
      e2ee: { kid: mkKey("phone").kid, keyVersion: 1 },
    });
    expect(await f.st("phone", false)).toEqual({ ...legSt, contentPreview: "full" });
    expect(await f.st("phone", true)).toMatchObject({ activeRoute: "pushRelay", e2eeStatus: "ready" });
    const wReg = await f.ok("watch", "register", "POST", { ...watch, token, pushRelay: mkGrant("watch"), e2ee: mkKey("watch") });
    expect(wReg).toMatchObject({ activeRoute: "pushRelay", e2ee: { kid: mkKey("watch").kid } });
    expect([readJson(f.stateDir, devFile).version, fs.statSync(file).mode & 0o777]).toEqual([2, 0o600]);
    const apnsCfg = readJson(f.stateDir, "apns-config.json");
    expect(apnsCfg).toMatchObject({ version: 1, contentPreview: "full" });
    expect(apnsCfg).not.toHaveProperty("pushRelayEnabled");
    expect(readJson(f.stateDir, relFile)).toMatchObject({ version: 1, enabled: true });
    expect(JSON.stringify(conf).includes(mkKey("phone").pushKeyB64Url)).toBe(false);
    expect(fs.readFileSync(file, "utf8").includes(mkKey("phone").pushKeyB64Url)).toBe(false);

    const p2 = await nativeFix({ on: true, devs: ["phone", "tablet"] });
    await p2.runtime.reloadFromDisk();
    const view = await p2.cfg();
    const recs = readJson(p2.stateDir, devFile).devices;
    expect(recs.phone.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(recs.tablet.tokenHash).not.toBe(recs.phone.tokenHash);
    for (const d of ["phone", "tablet"] as const) {
      const entry = view.registeredDevices.find((x) => x.deviceId === d);
      expect(entry).toMatchObject({
        tokenPrefix: apnsTok(mobIdx(d)).slice(0, 8) + "…",
        route: "pushRelay", e2eeStatus: "ready", e2eeKeyId: mkKey(d).kid,
      });
      expect(JSON.stringify(view).includes(mkGrant(d).relayToken) || JSON.stringify(view).includes(mkKey(d).pushKeyB64Url)).toBe(false);
    }
    expect((await p2.req("tablet", "devices/phone", "DELETE")).status).toBe(403);
    expect(await p2.req("host", "devices/%2F", "DELETE")).toMatchObject({ status: 400, body: { code: "invalid_apns_request" } });
    const rem = ApnsPushConfigViewSchema.parse(await p2.ok("host", "devices/%70hone", "DELETE"));
    expect(rem.registeredDevices.map((d) => d.deviceId)).toEqual(["tablet"]);
    expect(await p2.vault.get(apnsDeviceVaultRef("phone"))).toBeUndefined();
    expect(await p2.vault.get(apnsDeviceVaultRef("tablet"))).toMatchObject({ kid: mkKey("tablet").kid });
    await p2.runtime.reloadFromDisk();
    expect((await p2.st("phone", false)).deviceRegistered).toBe(false);
    expect(await p2.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(p2.wires().map((r) => r.relayToken)).toEqual([mkGrant("tablet").relayToken]);

    const s3 = await nativeFix({ on: true });
    const leg = await s3.store.registerDevice("phone", natReg("phone"), { protocolVersion: 1 });
    expect(["activeRoute" in leg, "relayPolicy" in leg]).toEqual([false, false]);
    await expect(s3.store.registerDevice("phone", relReg("phone"))).rejects.toMatchObject({ status: 400 });
    await expect(s3.store.registerDevice("phone", relReg("phone"), { protocolVersion: 1 })).rejects.toMatchObject({ status: 400 });
    expect(await s3.vault.get(apnsDeviceVaultRef("phone"))).toBeUndefined();
    const v2Reg = await s3.store.registerDevice("phone", relReg("phone"), v2);
    expect(v2Reg).toMatchObject({ registered: true, activeRoute: "pushRelay", directReady: false, e2ee: { kid: mkKey("phone").kid } });
    expect(s3.store.getStatus("phone", { protocolVersion: 1 })).not.toHaveProperty("activeRoute");
    expect(s3.store.getStatus("phone", { ...v2, activeRoute: "none" })).toMatchObject({ activeRoute: "none", directReady: false });
    expect(s3.store.getConfigView(true, undefined, () => "pending").registeredDevices[0]?.route).toBe("pending");
  });

  it("resets E2EE cleanly, rejects stale/conflicting registrations atomically, and rolls back on disk failure", async () => {
    const f = await nativeFix({ on: true });
    expect(await f.reg("phone", natReg("phone", { e2ee: mkKey("phone") })))
      .toMatchObject({ e2eeStatus: "ready", e2ee: { kid: mkKey("phone").kid } });
    expect(readJson(f.stateDir, devFile).version).toBe(2);
    const clear = () => f.reg("phone", natReg("phone", { resetE2ee: true }));
    const reset = await clear();
    expect(reset).toMatchObject({ e2eeStatus: "missing", activeRoute: "none" });
    expect(reset).not.toHaveProperty("e2ee");
    expect(await f.vault.get(apnsDeviceVaultRef("phone"))).toBeUndefined();
    expect(readJson(f.stateDir, devFile).version).toBe(1);
    for (const k of ["e2ee", "tokenHash", "tokenPrefix", "resetE2ee"]) expect(readJson(f.stateDir, devFile).devices.phone).not.toHaveProperty(k);
    await f.runtime.reloadFromDisk();
    expect(await f.st("phone")).toMatchObject({ e2eeStatus: "missing", deviceRegistered: true });
    await f.reg("phone");
    expect(await clear()).toMatchObject({ activeRoute: "pushRelay", e2eeStatus: "missing" });
    expect(readJson(f.stateDir, devFile).version).toBe(2);
    await f.dispatch();
    expect(f.wires()[0]?.relayToken === mkGrant("phone").relayToken).toBe(true);
    expect(f.wires()[0]).not.toHaveProperty("enc");

    const f2 = await nativeFix({ on: true, devs: ["phone"] });
    const k2 = mkKey("phone", 2);
    const g2 = mkGrant("phone", 2);
    const rot = relReg("phone", { e2ee: k2, pushRelay: g2 });
    for (let i = 0; i < 2; i++) {
      expect(await f2.reg("phone", rot)).toMatchObject({ e2ee: { kid: k2.kid, keyVersion: 2 }, activeRoute: "pushRelay" });
    }
    const regPath = path.join(f2.stateDir, devFile);
    const prior = fs.readFileSync(regPath);
    const g3 = mkGrant("phone", 3);
    const bads = [
      [k2, mkGrant("phone", 1), 409, "stale_relay_grant"],
      [mkKey("phone"), g3, 409, "stale_e2ee_key_version"],
      [mkKey("phone", 2, 95), g3, 409, "e2ee_key_conflict"],
      [mkKey("phone", 3), { ...g3, origin: "https://other.example.test" }, 400, "invalid_push_relay_origin"],
    ] as const;
    for (const [e2ee, pushRelay, status, code] of bads) {
      expect(await f2.req("phone", "register", "POST", { ...rot, e2ee, pushRelay })).toMatchObject({ status, body: { code } });
      expect(fs.readFileSync(regPath).equals(prior)).toBe(true);
      expect(await f2.vault.get(apnsDeviceVaultRef("phone"))).toMatchObject({ kid: k2.kid, keyVersion: "2" });
    }
    await f2.dispatch();
    expect(openPayload(f2.wires()[0]!, k2)).toMatchObject({ kind: "reply_completed" });
    expect(() => openPayload(f2.wires()[0]!, mkKey("phone"))).toThrow();
    const rKey = mkKey("phone", 1, 97);
    const rRes = await f2.reg("phone", { ...rot, pushRelay: mkGrant("phone", 1), e2ee: rKey, resetE2ee: true });
    expect(rRes).toMatchObject({ e2ee: { kid: rKey.kid, keyVersion: 1 } });
    await f2.runtime.reloadFromDisk();
    await f2.dispatch();
    expect(openPayload(f2.wires().at(-1)!, rKey)).toMatchObject({ kind: "reply_completed" });

    const rb = await nativeFix({ on: true, devs: ["phone"] });
    const p = path.join(rb.stateDir, devFile);
    const saved = p + ".saved";
    fs.renameSync(p, saved);
    fs.mkdirSync(p);
    try {
      const attempt = rb.req("phone", "register", "POST", relReg("phone", { e2ee: mkKey("phone", 2), pushRelay: mkGrant("phone", 2) }));
      const code = await attempt.then(
        (r) => r.status,
        (e: NodeJS.ErrnoException) => (["EISDIR", "ENOTDIR", "EPERM", "EACCES"].includes(e.code ?? "") ? 500 : Promise.reject(e)),
      );
      expect(code).toBeGreaterThanOrEqual(500);
    } finally {
      fs.rmdirSync(p);
      fs.renameSync(saved, p);
    }
    expect(await rb.vault.get(apnsDeviceVaultRef("phone"))).toMatchObject({ kid: mkKey("phone").kid, keyVersion: "1" });
    await rb.runtime.reloadFromDisk();
    await rb.dispatch();
    expect(openPayload(rb.wires()[0]!, mkKey("phone"))).toMatchObject({ kind: "reply_completed" });
  });

  it("enforces ApnsRelayStore origins, atomic policy, defensive copies, concurrency, vault lock, and symlinks", async () => {
    const vf = vaultFix();
    const r0 = relayFix(vf.vault).store;
    await r0.ready;
    expect(r0.getConfig()).toEqual(DEFAULT_PUSH_RELAY_CONFIG);
    expect([r0.enabled, KULO_OFFICIAL_PUSH_RELAY_ORIGIN, r0.relayOrigin])
      .toEqual([false, "https://push-relay.kulo.dev", KULO_OFFICIAL_PUSH_RELAY_ORIGIN]);
    expect(fs.existsSync(path.join(vf.stateDir, relFile))).toBe(false);
    expect(resolvePushRelayOrigin({ env: { KULO_PUSH_RELAY_ORIGIN: "https://custom.example:8443" } })).toBe("https://custom.example:8443");
    const badOrigs = [
      "broken", "http://custom.example", "https://custom.example:0", "https://user@custom.example",
      "https://custom.example/private", "https://custom.example?token=v", "https://custom.example#f",
    ];
    for (const bad of badOrigs) expect(resolvePushRelayOrigin({ env: { KULO_PUSH_RELAY_ORIGIN: bad } })).toBe(KULO_OFFICIAL_PUSH_RELAY_ORIGIN);
    expect(() => resolvePushRelayOrigin({ env: {}, relayOrigin: "http://configured.example" }))
      .toThrow(expect.objectContaining({ code: "invalid_push_relay_origin", status: 400 }));
    const ov = relayFix(vf.vault, {
      env: { KULO_PUSH_RELAY_ORIGIN: "https://custom.example:8443" },
      relayOrigin: "https://configured.example",
    }).store;
    await ov.ready;
    await ov.setEnabled(true);
    expect(ov.getRelayPolicy()).toEqual({ enabled: true, origin: "https://configured.example" });

    const af = vaultFix();
    const k1 = randKey();
    await af.vault.set(devRef, storedKey(k1));
    af.ks.locked = true;
    const ar = relayFix(af.reopen(), { now: () => 100 });
    const as = ar.store;
    await as.ready;
    expect([as.vaultAvailable, as.vaultError, as.getDevicePushKey(devId)]).toEqual([false, "connection_vault_locked", undefined]);
    expect([as.getDeviceE2eeStatus(devId), as.getDeviceE2eeStatus("never")]).toEqual(["locked", "missing"]);
    for (const w of [() => as.saveDevicePushKey(devId, randKey("r", 2)), () => as.deleteDeviceKey(devId), () => as.clearAllDeviceKeys()]) {
      await expect(w()).rejects.toMatchObject({ code: "connection_vault_locked" });
    }
    await as.setEnabled(true);
    const pPath = path.join(af.stateDir, relFile);
    const origDoc = { version: 1, enabled: true, updatedAt: 100 };
    expect([readJson(af.stateDir, relFile), await as.setEnabled(true)]).toEqual([origDoc, origDoc]);
    const fd = fs.openSync(pPath, "r");
    try {
      await as.setEnabled(false);
      expect(JSON.parse(fs.readFileSync(fd, "utf8"))).toEqual(origDoc);
    } finally {
      fs.closeSync(fd);
    }
    expect(readJson(af.stateDir, relFile).updatedAt).toBeGreaterThan(origDoc.updatedAt);
    expect(fs.statSync(pPath).mode & 0o777).toBe(0o600);
    expect(ar.onPersist.mock.calls).toEqual([[{ vaultChanged: false }], [{ vaultChanged: false }]]);
    af.ks.locked = false;
    await as.reloadFromDisk();
    expect([as.vaultAvailable, as.getDeviceE2eeStatus(devId)]).toEqual([true, "ready"]);
    expect(as.getDevicePushKey(devId)?.pushKeyB64Url === k1.pushKeyB64Url).toBe(true);
    expect(ar.rememberSecrets.mock.calls.flatMap(([vs]) => vs)).toContain(k1.pushKeyB64Url);

    const cf = vaultFix();
    await cf.vault.set(chRef, { tokenSecret: randomUUID() });
    await cf.vault.set("apns:auth-key", { privateKey: randomUUID() });
    const cs = relayFix(cf.vault).store;
    await cs.ready;
    expect(apnsDeviceVaultRef(devId)).toBe(devRef);
    const f1 = randKey();
    const f2 = randKey("next", 2);
    const writeSpy = vi.spyOn(cf.vault, "set");
    const conc = await Promise.allSettled([f1, f2, f2, f1].map((k) => cs.saveDevicePushKey(devId, k)));
    expect(conc.map((x) => x.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "rejected"]);
    expect(conc[3]).toMatchObject({ reason: { code: "stale_e2ee_key_version", status: 409 } });
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(cf.vault.filePath, "utf8").includes(f2.pushKeyB64Url)).toBe(false);
    const copy = cs.getDevicePushKey(devId)!;
    copy.pushKey.fill(0);
    copy.kid = "mutated";
    expect(cs.getDeviceE2eeMetadata(devId)).toEqual({ kid: f2.kid, keyVersion: 2 });
    expect(Buffer.from(cs.getDevicePushKey(devId)!.pushKey).toString("base64url") === f2.pushKeyB64Url).toBe(true);
    for (const bad of [{ ...f2, kid: "other" }, randKey(f2.kid, 2)]) {
      await expect(cs.saveDevicePushKey(devId, bad)).rejects.toMatchObject({ status: 409, code: "e2ee_key_conflict" });
    }
    await cs.saveDevicePushKey(devId, f1, { resetE2ee: true });
    await cs.saveDevicePushKey("watch", randKey());
    expect([await cs.deleteDeviceKey("watch"), await cs.deleteDeviceKey("watch")]).toEqual([true, false]);
    expect([await cs.clearAllDeviceKeys(), await cs.clearAllDeviceKeys()]).toEqual([true, false]);
    expect((await cf.vault.refs()).sort()).toEqual(["apns:auth-key", chRef].sort());

    const noV = new ApnsRelayStore({ stateDir: useTempDir("kulo-push-nov-"), env: {}, connectionManager: { rememberSecrets: vi.fn() } });
    await noV.ready;
    for (const id of ["", "with/slash", "with space", "x".repeat(200)]) {
      expect(() => apnsDeviceVaultRef(id)).toThrow(expect.objectContaining({ code: "invalid_device_id", status: 400 }));
    }
    await expect(noV.saveDevicePushKey(devId, randKey())).rejects.toMatchObject({ code: "connection_vault_unavailable", status: 503 });

    const sf = vaultFix();
    const sPath = path.join(sf.stateDir, relFile);
    fs.writeFileSync(sPath, "{broken");
    await expect(relayFix(sf.vault).store.ready).rejects.toMatchObject({ status: 500, code: "push_relay_state_invalid" });
    expect(fs.readFileSync(sPath, "utf8")).toBe("{broken");
    writeJson(sf.stateDir, "sep.json", { version: 1, enabled: true });
    fs.unlinkSync(sPath);
    fs.symlinkSync(path.join(sf.stateDir, "sep.json"), sPath);
    await expect(relayFix(sf.vault).store.ready).rejects.toMatchObject({ status: 500, code: "push_relay_state_invalid" });
    expect(fs.lstatSync(sPath).isSymbolicLink()).toBe(true);
  });

  it.each(["missing", "unreadable"])("drops cached keys when vault locks with %s storedRefs index", async (idx) => {
    const vf = vaultFix();
    const k = randKey();
    await vf.vault.set(devRef, storedKey(k));
    const lv = {
      ready: () => vf.vault.ready(), entries: () => vf.vault.entries(),
      get: vf.vault.get.bind(vf.vault), set: vf.vault.set.bind(vf.vault), delete: vf.vault.delete.bind(vf.vault),
      ...(idx === "unreadable" && { storedRefs: async () => { throw new ConnectionVaultError("connection_vault_io"); } }),
    };
    const s = new ApnsRelayStore({ stateDir: vf.stateDir, env: {}, connectionManager: { localVault: lv, rememberSecrets: vi.fn() } });
    await s.ready;
    expect(s.getDeviceE2eeStatus(devId)).toBe("ready");
    vi.spyOn(vf.vault, "entries").mockRejectedValueOnce(new ConnectionVaultError("connection_vault_locked"));
    await s.reloadFromDisk();
    expect([s.vaultError, s.getDevicePushKey(devId), s.getDeviceE2eeMetadata(devId), s.listDeviceKeyIds()])
      .toEqual(["connection_vault_locked", undefined, undefined, []]);
    for (const id of [devId, "unknown"]) expect(s.getDeviceE2eeStatus(id)).toBe("locked");
    await s.reloadFromDisk();
    expect(s.getDevicePushKey(devId)?.pushKeyB64Url === k.pushKeyB64Url).toBe(true);
    expect(s.getDeviceE2eeStatus("unknown")).toBe("missing");
  });
});

describe("per-device E2EE delivery, lock degradation, and receipt fencing", () => {
  it("blinds IDs, authenticates Watch E2EE+AAD, preserves health privacy, and encrypts read cursors", async () => {
    const f = await nativeFix({ on: true, preview: "full", devs: ["phone", "watch"] });
    const dsp = vi.spyOn(f.runtime, "dispatchAlert");
    const pk = mkKey("phone");
    const fireNotif = async (id: string, kind: "reply_completed" | "attention_required", dedupeKey?: string) => {
      f.runtime.handleNotification({ id, kind, topicId: "root", dedupeKey, createdAt: f.clock.now });
      expect(await dsp.mock.results.at(-1)!.value).toMatchObject({ deliveredCount: 1 });
      return f.wires().at(-1)!.collapseIdHash;
    };
    expect([await fireNotif("reply.1", "reply_completed"), await fireNotif("review.1", "attention_required")])
      .toEqual([blindId("hub", "reply.1", pk), blindId("hub", "review.1", pk)]);
    const dk = "release." + "同一事件".repeat(16);
    const dkCid = await fireNotif("review.2", "attention_required", dk);
    f.clock.now += 300_001;
    expect([await fireNotif("review.3", "attention_required", dk), dkCid]).toEqual([dkCid, blindId("hub", dk, pk)]);
    await f.dispatch({ eventId: "legacy-notice", collapseId: "blocked.other-kind" });
    expect(f.wires().at(-1)!.collapseIdHash).toBe(blindId("hub", "legacy-notice", pk));

    f.relay.send.mockClear();
    f.presence.report("watch", { detachedDirect: true, transportRoute: "public" });
    const ticketId = "private-ticket-identifier";
    const dst = { kind: "task" as const, hubId, ticketId };
    const sens = { title: "Private release review", subtitle: "Review subgroup", summary: "Reply to the private review" };
    const al = {
      ...sens, category: "ticket_attention" as const, destination: dst,
      collapseId: notificationCollapseId("blocked", ticketId), urgent: true,
    };
    await f.dispatch(al);
    await f.dispatch(al);
    expect(f.wires()).toHaveLength(4);
    const ids = new Set<string>();
    for (const d of ["watch", "phone"] as const) {
      const k = mkKey(d);
      const expCid = blindId("blocked", ticketId, k);
      for (const w of f.wires().filter((r) => r.relayToken === mkGrant(d).relayToken)) {
        expect(w).toMatchObject({
          pushType: "e2ee_alert", category: "KULO_TICKET_ATTENTION", urgent: true, collapseIdHash: expCid, enc: { kid: k.kid, kv: 1 },
        });
        const outer = buildRelayOuterApnsPayload(w, w.enc);
        expect(outer.aps).toMatchObject({ "mutable-content": 1 });
        expect(Buffer.byteLength(JSON.stringify(outer))).toBeLessThanOrEqual(4096);
        const hidden = [ticketId, hubId, "private-notice-", al.collapseId, ...Object.values(sens), natReg(d).apnsToken, k.pushKeyB64Url];
        for (const raw of hidden) expect(JSON.stringify(w).includes(raw)).toBe(false);
        expect(openPayload(w, k)).toMatchObject({ kind: "ticket_attention", hubId, t: sens.title, st: sens.subtitle, b: sens.summary, dst });
        expect(() => openPayload(w, mkKey(d === "watch" ? "phone" : "watch"))).toThrow();
        expect(() => openPayload({ ...w, notificationId: randomUUID() }, k)).toThrow();
        expect(() => openPayload({ ...w, collapseIdHash: blindId("blocked", "other-ticket", k) }, k)).toThrow();
        ids.add(w.notificationId);
      }
    }
    expect(ids.size).toBe(4);

    const p = await nativeFix({ on: true, preview: "full" });
    await p.reg("phone", natReg("phone"));
    await p.reg("watch");
    p.privacy.markTopicPrivate("private-topic");
    p.runtime.close();
    const re = await nativeFix({ stateDir: p.stateDir });
    expect(await re.dispatch({ summary: "Unlabelled value 53.8", subtitle: "Private result 53.8" })).toMatchObject({ deliveredCount: 1 });
    const [w0] = re.wires();
    expect(w0?.relayToken === mkGrant("watch").relayToken).toBe(true);
    const inner = openPayload(w0!, mkKey("watch"));
    expect(inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });
    expect(JSON.stringify(inner)).not.toContain("53.8");

    const c = await nativeFix({ on: true, devs: ["phone", "watch", "tablet"] });
    const read = c.presence.report("phone", { topicReadAt: { "private-read-cursor": c.clock.now } });
    await c.runtime.onTopicsRead("phone", read.advancedTopicIds);
    const [hint] = c.wires();
    expect(hint).toMatchObject({ pushType: "e2ee_background", relayToken: mkGrant("watch").relayToken });
    expect(openPayload(hint!, mkKey("watch"))).toEqual({ kind: "sync_hint", clearedTopicId: "private-read-cursor" });
    expect(() => openPayload(hint!, mkKey("phone"))).toThrow();
    expect(JSON.stringify(hint)).not.toContain("private-read-cursor");
    await c.dispatch({ destination: { kind: "topic", hubId, topicId: "private-read-cursor" } });
    expect(c.wires()[1]).toMatchObject({ pushType: "e2ee_alert", relayToken: mkGrant("tablet").relayToken });
  });

  it("degrades to unlinkable generic alerts while locked and sends actionable renewals at 14d boundary and after unlock", async () => {
    const pre = await nativeFix({ on: true, preview: "full", devs: ["phone"] });
    pre.runtime.close();
    const f = await nativeFix({ stateDir: pre.stateDir, locked: true });
    expect(await f.cfg({ pushRelayEnabled: false })).toMatchObject({ pushRelayEnabled: false, vaultAvailable: false });
    expect(await f.cfg({ contentPreview: "none" })).toMatchObject({ contentPreview: "none", pushRelayEnabled: false });
    const on = await f.cfg({ pushRelayEnabled: true, contentPreview: "full" });
    expect(on).toMatchObject({ pushRelayEnabled: true, contentPreview: "full", vaultAvailable: false });
    expect(await f.st("phone")).toMatchObject({ activeRoute: "pushRelay", directReady: false, e2eeStatus: "locked" });
    for (let i = 0; i < 2; i++) {
      expect(await f.dispatch({ title: "Hidden lock title", summary: "Hidden lock body" })).toMatchObject({ status: "delivered" });
    }
    const locked = f.wires();
    const hidden = ["Hidden lock", "private-topic", hubId, "private-notice-", mkKey("phone").pushKeyB64Url];
    for (const w of locked) {
      expect(w).toMatchObject({ pushType: "e2ee_alert", collapseIdHash: expect.stringMatching(/^hub\.h\.[a-f0-9]{48}$/) });
      expect(w).not.toHaveProperty("enc");
      expect(buildRelayOuterApnsPayload(w).aps).toMatchObject({
        "mutable-content": 0, alert: { title: "Kulo", body: "You have a new notification." },
      });
      for (const s of hidden) expect(JSON.stringify(w).includes(s)).toBe(false);
    }
    expect(locked[0]!.notificationId).not.toBe(locked[1]!.notificationId);
    expect(locked[0]!.collapseIdHash).not.toBe(locked[1]!.collapseIdHash);
    const lReg = relReg("phone", { pushRelay: mkGrant("phone", 2), e2ee: mkKey("phone", 2) });
    expect(await f.req("phone", "register", "POST", lReg)).toMatchObject({ status: 503, body: { code: "connection_vault_locked" } });
    expect(await f.req("host", "devices/phone", "DELETE")).toMatchObject({ status: 503, body: { code: "connection_vault_locked" } });
    f.ks.locked = false;
    await f.runtime.reloadFromDisk();
    expect(await f.st("phone")).toMatchObject({ activeRoute: "pushRelay", e2eeStatus: "ready", e2ee: { kid: mkKey("phone").kid } });
    await f.dispatch();
    expect(openPayload(f.wires().at(-1)!, mkKey("phone"))).toMatchObject({ kind: "reply_completed" });

    const r = await nativeFix({ on: true });
    const expAt = epoch + 14 * dayMs + 1;
    await r.reg("phone", relReg("phone", { pushRelay: mkGrant("phone", 1, expAt) }));
    const bgs = () => r.wires().filter((w) => w.pushType === "e2ee_background");
    await r.dispatch();
    await r.runtime.renewExpiringDevices();
    expect(bgs()).toHaveLength(0);
    r.clock.now++;
    await r.dispatch();
    await vi.waitFor(() => expect(bgs()).toHaveLength(1));
    r.clock.now += 1_000;
    await r.dispatch();
    await r.runtime.renewExpiringDevices();
    expect(bgs()).toHaveLength(1);
    expect(openPayload(bgs()[0]!, mkKey("phone"))).toEqual({ kind: "sync_hint", renewRelayToken: true });
    expect(buildRelayOuterApnsPayload(bgs()[0]!, bgs()[0]!.enc).aps).toEqual({ "content-available": 1 });
    expect(JSON.stringify(bgs()[0])).not.toContain("renewRelayToken");
    r.clock.now += dayMs;
    await r.runtime.renewExpiringDevices();
    expect(bgs()).toHaveLength(2);
    r.clock.now = expAt;
    await r.runtime.renewExpiringDevices();
    expect(await r.dispatch()).toMatchObject({ status: "no_ready_device", attemptedCount: 0 });
    expect(bgs()).toHaveLength(2);

    const lr = await nativeFix({ on: true });
    await lr.reg("phone", relReg("phone", { pushRelay: mkGrant("phone", 1, epoch + 3_600_000) }));
    lr.runtime.close();
    const l2 = await nativeFix({ stateDir: lr.stateDir, locked: true });
    await l2.runtime.renewExpiringDevices();
    expect(l2.relay.send).not.toHaveBeenCalled();
    await l2.dispatch();
    await l2.runtime.renewExpiringDevices();
    expect(l2.wires().map((w) => w.pushType)).toEqual(["e2ee_alert"]);
    l2.clock.now += 60_000;
    l2.ks.locked = false;
    await l2.runtime.reloadFromDisk();
    await l2.runtime.renewExpiringDevices();
    expect(l2.wires().map((w) => w.pushType)).toEqual(["e2ee_alert", "e2ee_background"]);
    expect(openPayload(l2.wires()[1]!, mkKey("phone"))).toEqual({ kind: "sync_hint", renewRelayToken: true });
  });

  it.each([
    [401, "invalid_relay_token"], [401, "relay_token_expired"],
    [401, "relay_token_revoked"], [403, "sandbox_disabled"],
  ] as const)("invalidates phone grant on %i %s so Watch receives next alert", async (status, reason) => {
    const f = await nativeFix({ on: true });
    const g = mkGrant("phone", 1, epoch + 60 * dayMs);
    const k = mkKey("phone", reason === "relay_token_revoked" ? 2 : 1);
    await f.reg("phone", relReg("phone", { pushRelay: g }));
    await f.reg("watch");
    const rec = f.hold();
    const pending = f.dispatch();
    await rec.sent;
    if (reason === "relay_token_expired") f.clock.now = g.expiresAt;
    else await f.reg("phone", relReg("phone", { pushRelay: g, e2ee: k }));
    rec.resolve({ ok: false, status, reason });
    expect(await pending).toMatchObject({ status: "all_failed", failedCount: 1 });
    expect(await f.st("phone")).toMatchObject({
      activeRoute: "none", deviceRegistered: true, lastErrorCode: reason,
      lastErrorAt: f.clock.now, e2eeStatus: "ready", e2ee: { kid: k.kid },
    });
    expect(f.runtime.getDeviceRouteLabel("phone")).toBe("pending");
    expect(await f.dispatch()).toMatchObject({ deliveredCount: 1 });
    expect(f.wires()[1]!.relayToken === mkGrant("watch").relayToken).toBe(true);
  });

  it("handles BadDeviceToken resets/concurrency, queued 401 behind registration, and current 410 clears", async () => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const unc = [
      badTok, { ok: false, status: 401, reason: "invalid_relay_token" },
      { ok: false, status: 403, reason: "sandbox_disabled" }, { ok: false, status: 410, reason: "Unregistered" },
    ].map((r) => ({ ...r, uncertain: true }));
    const resets: ApnsRelaySendResult[] = [
      okSend, { ok: false, status: 401, reason: "other_failure" }, { ok: false, status: 403, reason: "InvalidProviderToken" }, ...unc,
    ];
    for (const r of resets) {
      f.relay.send.mockResolvedValueOnce(badTok).mockResolvedValueOnce(r);
      await f.dispatch();
      expect(f.store.getDeviceState("phone")).toMatchObject({ consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
      await f.dispatch();
      expect(f.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(0);
    }
    const both = Promise.withResolvers<void>();
    const rec = Promise.withResolvers<ApnsRelaySendResult>();
    let n = 0;
    f.relay.send.mockImplementation(() => {
      if (++n === 2) both.resolve();
      return rec.promise;
    });
    const send2 = Promise.all([f.dispatch(), f.dispatch()]);
    await both.promise;
    rec.resolve(badTok);
    expect((await send2).map((s) => s.status)).toEqual(["all_failed", "all_failed"]);
    expect(await f.st("phone")).toMatchObject({
      activeRoute: "none", deviceRegistered: true, e2eeStatus: "ready", lastErrorCode: "BadDeviceToken",
    });

    const q = await nativeFix({ on: true, devs: ["phone"] });
    const busy = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const origSave = q.relayStore.saveDevicePushKey.bind(q.relayStore);
    const origClear = q.store.clearDevicePushRelay.bind(q.store);
    vi.spyOn(q.relayStore, "saveDevicePushKey").mockImplementationOnce(async (...a) => {
      busy.resolve();
      await resume.promise;
      return origSave(...a);
    });
    const regP = q.reg("phone");
    await busy.promise;
    vi.spyOn(q.store, "clearDevicePushRelay").mockImplementationOnce((...a) => {
      queued.resolve();
      return origClear(...a);
    });
    q.relay.send.mockResolvedValueOnce({ ok: false, status: 401, reason: "relay_token_revoked" });
    const sendP = q.dispatch();
    await queued.promise;
    resume.resolve();
    await Promise.all([regP, sendP]);
    expect(await q.st("phone")).toMatchObject({ activeRoute: "none", lastErrorCode: "relay_token_revoked" });

    for (const c of [{ reason: "Unregistered", ts: epoch }, { reason: "Unregistered", ts: undefined }, { reason: "ExpiredToken", ts: epoch }]) {
      const f4 = await nativeFix({ on: true, devs: ["phone"] });
      if (c.reason === "ExpiredToken") {
        const w = f4.store.updateDeviceState.bind(f4.store);
        vi.spyOn(f4.store, "updateDeviceState").mockImplementation((id, s) => {
          if (s.lastErrorAt !== undefined) throw new Error("read-only diagnostics");
          return w(id, s);
        });
      }
      f4.relay.send.mockResolvedValueOnce({ ok: false, status: 410, reason: c.reason, ...(c.ts !== undefined && { timestamp: c.ts }) });
      expect(await f4.dispatch()).toMatchObject({ status: "all_failed", failedCount: 1 });
      expect(await f4.st("phone")).toMatchObject({ activeRoute: "none", deviceRegistered: true, e2eeStatus: "ready" });
      expect(await f4.dispatch()).toMatchObject({ status: "no_ready_device", attemptedCount: 0 });
      expect(await f4.reg("phone", relReg("phone", { pushRelay: mkGrant("phone", 2) }))).toMatchObject({ activeRoute: "pushRelay" });
      await f4.dispatch();
      expect(f4.wires().at(-1)!.relayToken === mkGrant("phone", 2).relayToken).toBe(true);
    }
  });

  it.each([
    badTok, okSend, { ok: false, status: 401, reason: "relay_token_revoked" },
    { ok: false, status: 410, reason: "Unregistered", timestamp: epoch + dayMs },
  ])("preserves same-token extension after delayed $status", async (oldRec) => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const g = mkGrant("phone");
    f.relay.send.mockResolvedValueOnce(badTok);
    const rec = f.hold();
    await f.dispatch();
    const pend = f.dispatch();
    await rec.sent;
    const ext = oldRec.status === 401 ? { grantGeneration: 2 } : { expiresAt: g.expiresAt + dayMs };
    await f.reg("phone", relReg("phone", { pushRelay: { ...g, ...ext } }));
    expect(f.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(0);
    f.relay.send.mockResolvedValueOnce(badTok);
    await f.dispatch();
    rec.resolve(oldRec);
    await pend;
    expect(f.runtime.getDeviceRouteLabel("phone")).toBe("pushRelay");
    expect(f.store.getDeviceState("phone")).toMatchObject({ consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
  });

  it.each(["before", "after"] as const)("fences grant renewal %s old 410 commit", async (when) => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const orig = f.store.clearDevicePushRelay.bind(f.store);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(f.store, "clearDevicePushRelay").mockImplementationOnce(async (...a) => {
      const rm = when === "after" ? await orig(...a) : undefined;
      paused.resolve();
      await resume.promise;
      return rm ?? orig(...a);
    });
    f.relay.send.mockResolvedValueOnce({ ok: false, status: 410, reason: "Unregistered", timestamp: epoch + dayMs });
    const pend = f.dispatch();
    await paused.promise;
    await f.reg("phone", relReg("phone", { pushRelay: { ...mkGrant("phone"), grantGeneration: 2 } }));
    f.relay.send.mockResolvedValueOnce(badTok);
    await f.dispatch();
    resume.resolve();
    await pend;
    expect(f.runtime.getDeviceRouteLabel("phone")).toBe("pushRelay");
    expect(f.store.getDeviceState("phone")).toMatchObject({ consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
  });

  it.each([
    { cause: "older timestamp", reg: false, gen: 1, ts: epoch - 1 },
    { cause: "newer confirmation", reg: true, gen: 1, ts: epoch },
    { cause: "replacement grant", reg: true, gen: 2, ts: epoch + 10 },
    { cause: "newer confirmation no ts", reg: true, gen: 1, ts: undefined },
  ])("retains relay binding after delayed 410 ($cause)", async ({ reg, gen, ts }) => {
    const f = await nativeFix({ on: true, devs: ["phone"] });
    const rec = f.hold();
    const pend = f.dispatch();
    await rec.sent;
    f.clock.now += 10;
    const g = mkGrant("phone", gen);
    if (reg) await f.reg("phone", relReg("phone", { pushRelay: g }));
    rec.resolve({ ok: false, status: 410, reason: "Unregistered", ...(ts !== undefined && { timestamp: ts }) });
    await pend;
    expect(await f.st("phone")).toMatchObject({ activeRoute: "pushRelay", deviceRegistered: true });
    expect(await f.dispatch()).toMatchObject({ status: "delivered" });
    expect(f.wires().at(-1)!.relayToken === g.relayToken).toBe(true);
  });
});

async function arbFix(softMs?: number, opts: NativeOpts = {}) {
  const f = await nativeFix(opts);
  const now = () => f.clock.now;
  let handover = false;
  const chStore = new PushChannelsStore({ stateDir: f.stateDir, connectionManager: f.cm, now });
  const request = vi.fn<PushChannelOutboundRequester>(async () => ({ ok: true, status: 200, bodyText: "" }));
  const chRt = new PushChannelsRuntime({
    store: chStore, requester: request, privacy: f.privacy, now,
    getGlobalContentPreview: () => f.store.getContentPreview(), getHubName: () => "Studio",
    redact: f.cm.redact, isHandoverBarrierActive: () => handover,
  });
  registerCleanup(() => chRt.close());
  await chRt.ready;
  for (const triggerMode of ["always_offline", "fallback_when_no_apns"] as const) {
    await chStore.createChannel({ type: "webhook", url: "https://receiver.test/" + triggerMode, triggerMode });
  }
  const unsubscribe = vi.fn();
  let events!: Parameters<PushCoordinatorOptions["subscribe"]>[0];
  const coord = new PushCoordinator({
    apnsRuntime: f.runtime, channelsRuntime: chRt, privacyTracker: f.privacy, now, fallbackSoftTimeoutMs: softMs,
    subscribe: (fn) => {
      events = fn;
      return unsubscribe;
    },
    isHandoverBarrierActive: () => handover, broadcastPushConfigUpdated: vi.fn(),
  });
  registerCleanup(() => coord.close());
  const fire = (eventId: string, extra: Partial<PushAlertInput> = {}) => coord.dispatchAlert({
    eventId, collapseId: notificationCollapseId("hub", eventId), createdAt: now(), category: "reply_completed",
    destination: { kind: "topic", hubId, topicId: "build" }, title: "Build", summary: "Build is ready", ...extra,
  });
  const modes = () => request.mock.calls.map(([r]) => new URL(r.url).pathname.slice(1));
  return { ...f, coord, events, request, unsubscribe, fire, setHandover: () => { handover = true; }, modes };
}

describe("Hub alert arbitration", () => {
  const par = "always_offline";
  const fbk = "fallback_when_no_apns";

  it.each(["no registration", "no route", "interconnection disabled"])("sends both modes immediately with %s", async (sc) => {
    const h = await arbFix();
    if (sc !== "no registration") await h.reg("phone", sc === "interconnection disabled" ? relReg("phone") : natReg("phone"));
    if (sc === "interconnection disabled") {
      await h.cfg({ pushRelayEnabled: true });
      h.devices.enabled = false;
    }
    vi.useFakeTimers();
    expect(await h.fire("no-ready")).toMatchObject({ status: "no_ready_device", attemptedCount: 0 });
    expect(h.modes().sort()).toEqual([par, fbk].sort());
    expect(h.relay.send).not.toHaveBeenCalled();
  });

  it("suppresses fallback/parallel properly, preserves receipts on diagnostic errors, and keeps root privacy across restart", async () => {
    const h = await arbFix(undefined, { on: true, devs: ["phone"] });
    expect(await h.fire("ok", { dedupeKey: "r.42" })).toMatchObject({ status: "delivered" });
    expect(await h.fire("rep", { dedupeKey: "r.42" })).toMatchObject({ reason: "duplicate" });
    expect(await h.fire("ok")).toMatchObject({ reason: "duplicate" });
    expect(h.modes()).toEqual([par]);
    await h.reg("phone", natReg("phone", { mutedCategories: ["reply_completed"] }));
    expect(await h.fire("muted")).toMatchObject({ status: "suppressed", reason: "muted" });
    await h.reg("phone", natReg("phone", { mutedCategories: [] }));
    h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
    expect(await h.fire("read")).toMatchObject({ status: "suppressed", reason: "read" });
    expect(await h.fire("exp", { createdAt: h.clock.now - 300_001 })).toMatchObject({ reason: "expired" });
    expect(h.modes()).toEqual([par, par, par]);

    const fg = await arbFix(undefined, { on: true, devs: ["phone"] });
    fg.presence.report("tablet", { presence: "foreground" });
    expect(await fg.fire("fg")).toMatchObject({ reason: "foreground" });
    expect(await fg.fire("urg", { breakthrough: true })).toMatchObject({ status: "delivered" });
    expect([fg.modes(), fg.relay.send.mock.calls.length]).toEqual([[], 1]);

    const unc = await arbFix(undefined, { on: true, devs: ["phone"] });
    unc.relay.send.mockResolvedValueOnce({ ok: false, reason: "RelayRequestTimeout", uncertain: true });
    expect(await unc.fire("lost")).toMatchObject({ status: "unknown", unknownCount: 1 });
    expect(unc.modes()).toEqual([par]);

    const r410 = await arbFix(undefined, { on: true, devs: ["phone"] });
    const rec4 = r410.hold();
    const send4 = r410.fire("rm-read");
    await rec4.sent;
    r410.presence.report("phone", { topicReadAt: { build: r410.clock.now } });
    rec4.resolve({ ok: false, status: 410, reason: "Unregistered", timestamp: r410.clock.now });
    expect(await send4).toMatchObject({ status: "all_failed", failedCount: 1 });
    expect([r410.store.getDevice("phone")?.pushRelay, r410.modes()]).toEqual([undefined, [par]]);

    const diag = await arbFix(undefined, { on: true, devs: ["phone"] });
    const origW = diag.store.updateDeviceState.bind(diag.store);
    vi.spyOn(diag.store, "updateDeviceState").mockImplementation((id, s) => {
      if (s.lastSuccessAt !== undefined || s.lastErrorAt !== undefined) throw new Error("diag unavailable");
      return origW(id, s);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await diag.fire("recv")).toMatchObject({ status: "delivered", deliveredCount: 1 });
    diag.relay.send.mockResolvedValue({ ok: false, reason: "RelayRequestTimeout", uncertain: true });
    expect(await diag.fire("unconf")).toMatchObject({ status: "unknown", unknownCount: 1 });
    expect([diag.modes(), warn.mock.calls.length]).toEqual([[par, par], 2]);

    const pr = await arbFix(undefined, { preview: "full" });
    const dsp = vi.spyOn(pr.coord, "dispatchAlert");
    const live = { activeTools: [], busy: false, queuedCount: 0 };
    const tool = { id: 10, role: "assistant" as const, text: "Rec", toolCalls: [{ name: "kulo_health_write", id: "c", argsSummary: "" }] };
    pr.events.onTopics([{ id: "root", title: "Health", conversationId: 1, createdAt: pr.clock.now, updatedAt: pr.clock.now }]);
    pr.events.onTopicView("root", [tool], live);
    pr.events.onNotification({ id: "priv-1", kind: "assistant_alert", topicId: "root", summary: "Value 55.6", createdAt: pr.clock.now });
    pr.events.onTopicView("root", [tool, { id: 11, role: "user", text: "Review the build" }], live);
    pr.events.onNotification({ id: "pub-2", kind: "reply_completed", topicId: "root", summary: "Build completed", createdAt: pr.clock.now });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    const bodies = pr.request.mock.calls.map(([r]) => JSON.parse(r.body));
    expect(bodies.filter((b) => b.event === "assistant_alert").map((b) => b.contentPreview)).toEqual(["none", "none"]);
    expect(JSON.stringify(bodies)).not.toContain("55.6");
    expect(bodies.filter((b) => b.event === "reply_completed").map((b) => b.body)).toEqual(["Build completed", "Build completed"]);
    expect(pr.privacy.isTopicPrivate("root")).toBe(false);

    const rs = await arbFix();
    rs.presence.report("phone", { presence: "foreground" });
    const ongoing = mkTk("older-task", "running", rs.clock.now);
    rs.events.onTicketDelta({ upsert: [ongoing], removed: [] });
    rs.events.onTopics([{
      id: "measurements", title: "hr_recovery_1m_bpm", conversationId: 2, createdAt: rs.clock.now, updatedAt: rs.clock.now,
    }]);
    rs.events.onTopicView("root", [{
      id: 1, role: "assistant", text: "", toolCalls: [{ name: "kulo_health_write", id: "h", argsSummary: "" }],
    }], live);
    rs.events.onTicketDelta({ upsert: [{ ...ongoing, status: "blocked" }, { ...ongoing, id: "previous-turn" }], removed: [] });
    rs.events.onTopicView("root", [{ id: 2, role: "user", text: "Review the release" }], live);
    const restored = new PushPrivacyTracker({ stateDir: rs.stateDir });
    expect([
      restored.isTopicPrivate("measurements"), restored.isTicketPrivate("previous-turn"),
      restored.isTicketPrivate("older-task"), restored.isTopicPrivate("root"),
    ]).toEqual([true, true, false, false]);
    expect(rs.request).not.toHaveBeenCalled();
  });

  it.each(["offline", "foreground", "read", "handover", "expired"] as const)("rechecks once after definitive failure when %s", async (state) => {
    const h = await arbFix(undefined, { on: true, devs: ["phone"] });
    const rec = h.hold();
    const send = h.fire("retry");
    await rec.sent;
    if (state === "foreground") h.presence.report("phone", { presence: "foreground" });
    if (state === "read") h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
    if (state === "handover") h.setHandover();
    if (state === "expired") h.clock.now += 300_001;
    rec.resolve({ ok: false, status: 403, reason: "RelayRejected" });
    expect(await send).toMatchObject({ status: "all_failed", attemptedCount: 1, failedCount: 1 });
    expect(h.modes()).toEqual(state === "offline" ? [par, fbk] : [par]);
  });

  it.each(["all pending", "already delivered", "already unknown", "became foreground", "became read", "closed"] as const)(
    "handles fallback deadline (%s) and late final failure", async (state) => {
      const twoDevs = state === "already delivered" || state === "already unknown";
      const h = await arbFix(25, { on: true, devs: twoDevs ? ["phone", "tablet"] : ["phone"] });
      const started = Promise.withResolvers<void>();
      const last = Promise.withResolvers<ApnsRelaySendResult>();
      h.relay.send.mockImplementation((inp) => {
        if (inp.request.relayToken === mkGrant("phone").relayToken) {
          started.resolve();
          return last.promise;
        }
        return Promise.resolve(state === "already delivered" ? okSend : { ok: false, reason: "RelayConnectionClosed", uncertain: true });
      });
      vi.useFakeTimers();
      const send = h.fire("slow");
      await started.promise;
      await vi.advanceTimersByTimeAsync(24);
      expect(h.modes()).toEqual([par]);
      if (state === "became foreground") h.presence.report("phone", { presence: "foreground" });
      if (state === "became read") h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
      if (state === "closed") h.coord.close();
      await vi.advanceTimersByTimeAsync(1);
      const exp = state === "all pending" ? [par, fbk] : [par];
      expect(h.modes()).toEqual(exp);
      last.resolve({ ok: false, status: 503, reason: "RelayRejected" });
      await send;
      expect(h.modes()).toEqual(exp);
      if (state === "closed") expect(h.unsubscribe).toHaveBeenCalledOnce();
    },
  );

  it("publishes task transitions and proactive topics once and keeps read hints native", async () => {
    const h = await arbFix(undefined, { on: true, devs: ["phone", "watch"] });
    await h.reg("tablet", relReg("tablet", { environment: "production" }));
    const dsp = vi.spyOn(h.coord, "dispatchAlert");
    const topic = {
      id: "initiative", origin: "proactive" as const, title: "Check in",
      conversationId: 9, createdAt: h.clock.now, updatedAt: h.clock.now,
    };
    h.events.onTopics([topic]);
    h.events.onTopics([topic]);
    const tk = mkTk("ship".repeat(24), "blocked", h.clock.now);
    h.events.onTicketDelta({ upsert: [tk], removed: [] });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    await h.ok("phone", "live-activity", "POST", { ticketId: tk.id, activityId: "ind", pushToken: apnsTok(18), environment: "sandbox" });
    h.events.onTicketDelta({ upsert: [{ ...tk, status: "running", updatedAt: ++h.clock.now }], removed: [] });
    h.events.onTicketDelta({ upsert: [{ ...tk, status: "blocked", updatedAt: ++h.clock.now }], removed: [] });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    h.events.onTicketDelta({ upsert: [{ ...tk, status: "failed", updatedAt: ++h.clock.now }], removed: [] });
    await Promise.all(dsp.mock.results.map((r) => r.value));
    const rep = h.presence.report("phone", { topicReadAt: { initiative: h.clock.now } });
    await h.runtime.onTopicsRead("phone", rep.advancedTopicIds);
    const cats = ["proactive_topic", "ticket_attention", "ticket_attention", "ticket_failed"];
    expect(dsp.mock.calls.map(([i]) => i.category)).toEqual(cats);
    expect(h.request.mock.calls.map(([r]) => JSON.parse(r.body).event)).toEqual(cats);
    const k = mkKey("tablet");
    const blk = blindId("blocked", tk.id, k);
    const tabIds = h.wires()
      .filter((w) => w.pushType === "e2ee_alert" && w.relayToken === mkGrant("tablet").relayToken)
      .map((w) => w.collapseIdHash)
      .sort();
    expect(tabIds)
      .toEqual([blindId("hub", "proactive." + topic.id, k), blk, blk, blindId("hub", `failed.${tk.id}.${h.clock.now}`, k)].sort());
    expect(h.wires().some((w) => w.pushType === "e2ee_background" && w.relayToken === mkGrant("watch").relayToken)).toBe(true);
  });
});

function connStores(vault: LocalConnectionVault) {
  const stateDir = path.dirname(vault.filePath);
  const connections = new KuloConnections({ stateDir, vault });
  registerCleanup(() => connections.closeAsync());
  return { connections, providers: new SecureCredentialStore({ vault, legacyPath: path.join(stateDir, "credentials.json") }) };
}

async function pairedRt(stateDir: string, localVault: ApnsRuntimeOptions["connectionManager"]["localVault"], relayStore?: ApnsRelayStore) {
  const f = await nativeFix({ stateDir, localVault, relayStore, extraMobs: [devId, retId] });
  const device = { apnsToken: randomBytes(32).toString("hex"), bundleId: "io.kulo.app", environment: "sandbox" as const };
  return { ...f, device };
}

async function provThrows(p: SecureCredentialStore, err: { code: string }, key = "kulo-gateway", withInit = false) {
  const ops = [...(withInit ? [() => p.initialize()] : []), () => p.read(key), () => p.list(), () => p.secrets()];
  for (const op of ops) await expect(op()).rejects.toMatchObject(err);
}

describe("vault transitions, optional push startup, and secret redaction", () => {
  it.each([false, true])("collects orphaned key from deferred locked unpair (reRegister=%s)", async (reReg) => {
    const { stateDir, vault, lv, lock, unlock } = vaultFix();
    const { runtime, store, device } = await pairedRt(stateDir, lv);
    await store.saveConfig({ pushRelayEnabled: true });
    const k = randKey();
    const rk = randKey("tablet");
    await store.registerDevice(retId, { ...device, apnsToken: randomBytes(32).toString("hex"), e2ee: rk }, v2);
    await store.registerDevice(devId, { ...device, e2ee: k, tokenGeneration: 1 }, v2);
    await store.registerDevice(devId, { ...device, tokenGeneration: 2 }, v2);
    const rows = () => readJson(stateDir, devFile).devices;
    const enc = fs.readFileSync(vault.filePath);
    lock();
    await expect(store.removeDevice(devId)).rejects.toMatchObject({ code: "connection_vault_locked" });
    expect(rows()[devId].e2ee.kid).toBe(k.kid);
    const rmKey = store.relayStore.deleteDeviceKey.bind(store.relayStore);
    vi.spyOn(store.relayStore, "deleteDeviceKey").mockImplementationOnce((id) => {
      expect(rows()[id]).toBeUndefined();
      return rmKey(id);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runtime.onDeviceRemoved(devId);
    expect([rows()[devId], store.getDevice(devId)]).toEqual([undefined, undefined]);
    expect(warn.mock.calls).toEqual([["APNs device key cleanup deferred until vault unlock."]]);
    expect(fs.readFileSync(vault.filePath).equals(enc)).toBe(true);
    expect(await vault.storedRefs()).toContain(devRef);
    const rep = { ...device, apnsToken: randomBytes(32).toString("hex") };
    if (reReg) await store.registerDevice(devId, rep, v2);
    unlock();
    await runtime.reloadFromDisk();
    expect(await vault.get(devRef)).toBeUndefined();
    expect(await vault.get(apnsDeviceVaultRef(retId))).toEqual(storedKey(rk));
    expect(store.getDevice(devId)?.apnsToken).toBe(reReg ? rep.apnsToken : undefined);
    if (reReg) {
      await expect(store.registerDevice(devId, { ...rep, e2ee: randKey("new-kid", 1) }, v2))
        .resolves.toMatchObject({ e2eeStatus: "ready" });
    }
  });

  it.each(["grantGeneration", "relayToken", "expiresAt"] as const)("clears stale delivery state when relay %s changes", async (field) => {
    const vf = vaultFix();
    const { store, device } = await pairedRt(vf.stateDir, vf.vault);
    const rt = () => "kpr1.test." + randomBytes(32).toString("base64url");
    const g = { relayToken: rt(), grantGeneration: 1, expiresAt: Date.now() + dayMs, origin: store.relayStore.relayOrigin };
    const renewed = { ...g, [field]: { grantGeneration: 2, relayToken: rt(), expiresAt: g.expiresAt + dayMs }[field] };
    const reg = (pushRelay: typeof g) => store.registerDevice(devId, { ...device, pushRelay }, v2);
    const init = await reg(g);
    const fail = {
      pendingBadgeCount: 7, consecutiveBadTokenErrors: 1,
      badTokenRoute: "pushRelay" as const, lastErrorCode: "BadDeviceToken", lastErrorAt: 100,
    };
    store.updateDeviceState(devId, fail);
    await reg(g);
    await store.reloadFromDisk();
    expect(store.getDeviceState(devId)).toMatchObject(fail);
    expect((await reg(renewed)).tokenGeneration).toBe(init.tokenGeneration);
    const cleared = await store.clearDevicePushRelay(devId, g.relayToken, renewed.expiresAt, {
      expectedGrant: g, receiptState: { lastErrorCode: "Unregistered" },
    });
    expect(cleared).toBe(false);
    const chk = () => {
      const s = store.getDeviceState(devId);
      expect(s).toMatchObject({ pendingBadgeCount: 7, consecutiveBadTokenErrors: 0 });
      expect([s.lastErrorAt, s.lastErrorCode, s.badTokenRoute]).toEqual([undefined, undefined, undefined]);
      expect(store.getDevice(devId)?.pushRelay).toEqual(renewed);
    };
    chk();
    const cache = fs.readFileSync(path.join(vf.stateDir, "cache", "apns-runtime-state.json"), "utf8");
    expect(cache.includes("BadDeviceToken") || cache.includes(renewed.relayToken)).toBe(false);
    await store.reloadFromDisk();
    chk();
  });

  it.each(["shared", "injected"])("reloads %s relay keys on owner GET after vault error and handles explicit reset/legacy config", async (mode) => {
    const { stateDir, lv, lock, unlock } = vaultFix();
    const inj = mode === "injected";
    const dv = vaultFix(path.join(stateDir, "direct")).vault;
    const direct = inj ? { ready: dv.ready.bind(dv), get: dv.get.bind(dv), set: dv.set.bind(dv), delete: dv.delete.bind(dv) } : lv;
    const rs = inj ? new ApnsRelayStore({ stateDir, connectionManager: { localVault: lv, rememberSecrets: vi.fn() } }) : undefined;
    const f = await pairedRt(stateDir, direct, rs);
    const k = randKey();
    await f.store.registerDevice(devId, { ...f.device, e2ee: k }, v2);
    lock();
    await expect(f.store.registerDevice(devId, { ...f.device, e2ee: randKey("r", 2) }, v2))
      .rejects.toMatchObject({ code: "connection_vault_locked" });
    expect(f.store.getConfigView(true)).toMatchObject({
      vaultAvailable: false, vaultError: "connection_vault_locked", registeredDevices: [{ deviceId: devId, e2eeStatus: "locked" }],
    });
    unlock();
    const reload = vi.spyOn(f.runtime, "reloadFromDisk");
    expect(await f.ok("host", "config")).toMatchObject({
      vaultAvailable: true, registeredDevices: [expect.objectContaining({ deviceId: devId, e2eeStatus: "ready", e2eeKeyId: k.kid })],
    });
    expect(reload).toHaveBeenCalledOnce();
    if (inj) return;

    const r2 = vaultFix();
    const pr = await pairedRt(r2.stateDir, r2.lv);
    await pr.store.registerDevice(devId, { ...pr.device, e2ee: randKey() }, v2);
    r2.lock();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await pr.store.removeDevice(devId, { allowDeferredVaultCleanup: true });
    r2.unlock();
    const next = randKey("rep", 1);
    await expect(pr.store.registerDevice(devId, { ...pr.device, e2ee: next }, v2)).rejects.toMatchObject({ code: "e2ee_key_conflict" });
    await expect(pr.store.registerDevice(devId, { ...pr.device, e2ee: next, resetE2ee: true }, v2))
      .resolves.toMatchObject({ e2eeStatus: "ready", e2ee: { kid: next.kid } });
    await pr.store.reloadFromDisk();
    expect(await r2.vault.get(devRef)).toEqual(storedKey(next));

    const lDir = useTempDir("kulo-push-leg-");
    writeJson(lDir, "apns-config.json", {
      version: 1, enabled: true, keyId: "A123456789", teamId: "B123456789", bundleId: "io.kulo.app",
      keyScope: "both", contentPreview: "full", keyFingerprint: "0123456789ab",
      proxyUrl: "https://proxy.example.test", hasProxyAuth: false, updatedAt: 1000,
    });
    stubEnv({ KULO_APNS_KEY_ID: "A123456789", KULO_APNS_TEAM_ID: "B123456789", KULO_APNS_PRIVATE_KEY_PEM: "ignored" });
    const lRt = await pairedRt(lDir, vaultFix(lDir).vault);
    expect(lRt.store.getConfigView(true)).toMatchObject({ contentPreview: "full", pushRelayEnabled: false, vaultAvailable: true });
    await lRt.store.saveConfig({ pushRelayEnabled: true, contentPreview: "none" });
    const rew = readJson(lDir, "apns-config.json");
    expect(rew).toMatchObject({ version: 1, contentPreview: "none" });
    expect(["keyId" in rew, "proxyUrl" in rew]).toEqual([false, false]);
  });

  it("validates optional push refs, locked startup tolerance/fail-closed rules, archived redaction, and vault secret redaction", async () => {
    const optRefs = ["apns:auth-key", devRef, "apns:device:watch", "apns:device:", chRef, "push-channel:", "push-channel:webhook-1"];
    for (const r of optRefs) expect(isOptionalPushVaultRef(r), r).toBe(true);
    const reqRefs = [
      "", "apns", "apns:auth-key-backup", "apns:device", "push-channel",
      "push-channels:one", "health:one", "provider:one", "durable-secret:one", "connection:one",
    ];
    for (const r of reqRefs) expect(isOptionalPushVaultRef(r), r).toBe(false);
    const apiCred = () => ({ type: "api_key" as const, key: randomUUID() });

    for (const refs of [[devRef], [chRef], [devRef, chRef]]) {
      const vf = vaultFix();
      for (const r of refs) await vf.vault.set(r, r === devRef ? storedKey(randKey()) : { tokenSecret: randomUUID() });
      const before = fs.readFileSync(vf.vault.filePath);
      vf.ks.locked = true;
      const { connections, providers } = connStores(vf.reopen());
      await connections.initialize();
      await providers.initialize();
      expect([await providers.read("p"), await providers.list(), await providers.secrets()]).toEqual([undefined, [], []]);
      const cred = apiCred();
      const upd = vi.fn(async () => cred);
      await expect(providers.modify("p", upd)).rejects.toMatchObject({ code: "connection_vault_locked" });
      await expect(providers.delete("p")).rejects.toMatchObject({ code: "connection_vault_locked" });
      expect([upd.mock.calls.length, fs.readFileSync(vf.vault.filePath).equals(before)]).toEqual([0, true]);
      vf.ks.locked = false;
      await providers.modify("p", upd);
      expect(await providers.read("p")).toEqual(cred);
      expect(await providers.secrets()).toContain(cred.key);
      await providers.delete("p");
      expect(await vf.vault.refs()).toEqual(refs);
    }

    for (const code of ["connection_vault_locked", "connection_vault_unavailable", "connection_vault_key_missing"] as const) {
      const vf = vaultFix();
      await vf.vault.set("apns:auth-key", { privateKey: randomUUID() });
      vf.ks.errorCode = code;
      const { providers } = connStores(vf.reopen());
      expect([await providers.read("kulo-gateway"), await providers.list(), await providers.secrets()]).toEqual([undefined, [], []]);
      await expect(providers.modify("kulo-gateway", async () => apiCred())).rejects.toMatchObject({ code });
      await expect(providers.delete("kulo-gateway")).rejects.toMatchObject({ code });
      vf.ks.errorCode = undefined;
      await connStores(vf.reopen()).providers.modify("fix-prov", async () => apiCred());
      vf.ks.errorCode = code;
      await provThrows(providers, { code });
      vf.ks.errorCode = undefined;
      expect((await providers.read("fix-prov"))?.type).toBe("api_key");
    }

    for (const code of ["connection_vault_corrupt", "connection_vault_io", "connection_vault_busy"] as const) {
      const vf = vaultFix();
      await vf.vault.set("apns:auth-key", { privateKey: randomUUID() });
      vf.ks.errorCode = code;
      await provThrows(connStores(vf.reopen()).providers, { code });
    }

    const arch = vaultFix();
    const archived = randomUUID();
    writeJson(arch.stateDir, "credentials.json.12.123.tmp", { old: { type: "api_key", key: archived } });
    const ap = connStores(arch.vault).providers;
    await ap.initialize();
    await arch.vault.replaceAllEntries([{ ref: "apns:auth-key", fields: { privateKey: randomUUID() } }]);
    vi.spyOn(arch.vault, "entries").mockRejectedValueOnce(new ConnectionVaultError("connection_vault_locked"));
    expect(await ap.secrets()).toEqual([archived]);

    const failCases = [
      [devRef, "provider"], [devRef, "durable"], [devRef, "malformed"],
      ["apns:auth-key", "durable"], ["apns:auth-key", "malformed"],
    ] as const;
    for (const [ref, kind] of failCases) {
      const vf = vaultFix();
      await vf.vault.set(ref, ref === devRef ? storedKey(randKey()) : { privateKey: randomUUID() });
      if (kind === "provider") await connStores(vf.vault).providers.modify("tp", async () => apiCred());
      else if (kind === "durable") await vf.vault.set("durable-secret:another", { value: randomUUID() });
      else {
        const doc = JSON.parse(fs.readFileSync(vf.vault.filePath, "utf8"));
        delete doc.entries[ref].tag;
        fs.writeFileSync(vf.vault.filePath, JSON.stringify(doc));
      }
      const bytes = fs.readFileSync(vf.vault.filePath);
      vf.ks.locked = true;
      const { connections, providers } = connStores(vf.reopen());
      await expect(connections.initialize()).rejects.toMatchObject({ code: "connection_vault_unavailable", status: 503 });
      await provThrows(providers, { code: kind === "malformed" ? "connection_vault_corrupt" : "connection_vault_locked" }, "tp", true);
      expect(fs.readFileSync(vf.vault.filePath).equals(bytes)).toBe(true);
    }

    const rf = vaultFix();
    const mkSec = (names: string[]) => Object.fromEntries(names.map((n) => [n, randomUUID()]));
    const dSec = mkSec(["pushKey", "pushKeySecret", "push_key", "push-key-secret"]);
    const cSec = mkSec([
      "deviceKey", "deviceKeySecret", "device_key", "device-key-secret",
      "barkEncryptKey", "barkEncryptKeySecret", "bark_encrypt_key", "bark-encrypt-key-secret",
      "basicPassword", "basicPasswordSecret", "basic_password", "basic-password-secret",
      "signingSecret", "signing_secret", "signing-secret",
      "authHeader", "authHeaderSecret", "auth_header", "auth-header-secret",
      "tokenSecret", "token_secret", "token-secret",
    ]);
    await rf.vault.set(devRef, { ...dSec, kid: "phone-metadata", keyVersion: "12345" });
    await rf.vault.set(chRef, { ...cSec, basicUser: "public-username", endpointUrlSecret: "https://api.day.app" });
    await rf.vault.set("push-channel:bare-ntfy", { endpoint_url_secret: "https://ntfy.sh" });
    const urls = [
      ["endpointUrlSecret", "https://example.invalid/private-topic"],
      ["endpoint_url_secret", "https://example.invalid?chosen=synthetic"],
      ["endpoint-url-secret", "https://receiver:synthetic@example.invalid"],
    ] as const;
    for (const [i, [k, u]] of urls.entries()) await rf.vault.set("push-channel:u-" + i, { [k]: u });
    const { connections } = connStores(rf.reopen());
    await connections.initialize();
    for (const v of [...Object.values(dSec), ...Object.values(cSec), ...urls.map(([, u]) => u)]) {
      expect(connections.containsKnownSecret(v)).toBe(true);
      expect(connections.redact("text " + v).includes(v)).toBe(false);
    }
    const pub = "https://api.day.app https://ntfy.sh https://example.invalid phone-metadata 12345 public-username";
    expect([connections.containsKnownSecret(pub), connections.redact(pub)]).toEqual([false, pub]);
  });
});

async function replFix({ overlapIdentity = false } = {}) {
  const root = useTempDir("kulo-push-repl-");
  const primary = resolveClusterPaths(path.join(root, "primary"));
  const standby = resolveClusterPaths(path.join(root, "standby"));
  const { ks: pKs, vault: pVault } = vaultFix(primary.hubStateDir);
  const sKs = new MemKeyStore();
  const [pKeys, sKeys] = await Promise.all([
    ensureLocalClusterKeys({ ...primary, keyStore: pKs }),
    ensureLocalClusterKeys({ ...standby, keyStore: sKs }),
  ]);
  const cHubId = randomUUID();
  const syncTok = randomUUID();
  const service = new ClusterSyncService({
    stateDir: primary.hubStateDir, getHubId: () => cHubId, getClusterEpoch: () => 1,
    getPrimaryNodeId: () => "primary", hasRemoteStandbys: () => true,
    getEffectiveIdentityDir: () => (overlapIdentity ? primary.hubStateDir : path.join(primary.hubStateDir, "identity")),
    readVaultEntries: () => pVault.entries(), getSenderKeys: () => pKeys,
    resolveStandbyPublicKey: (id) => (id === "standby" ? sKeys.x25519PublicKey : undefined), notifySyncAvailable: () => {},
  });
  registerCleanup(() => service.close());
  const peer = new StandbyReplicator({
    ...standby, hubId: cHubId, nodeId: "standby", syncToken: syncTok, keyStore: sKs,
    getPrimaryUrl: () => "https://primary.invalid", getPrimaryNodeId: () => "primary", getClusterEpoch: () => 1,
    getPrimaryIdentityPublicKey: () => pKeys.ed25519PublicKey, getNodeKeys: async () => sKeys,
  });
  registerCleanup(() => peer.stop());
  const requests: string[] = [];
  const guard = new ClusterNonceGuard();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const u = new URL(String(input));
    const auth = guard.verifyAndConsume({
      headerValue: new Headers(init?.headers).get(CLUSTER_AUTH_HEADER) ?? undefined, method: init?.method ?? "GET",
      pathWithQuery: u.pathname + u.search, body: typeof init?.body === "string" ? init.body : undefined,
      resolveSecret: (id) => (id === "standby" ? syncTok : undefined),
    });
    if (!auth.ok) throw new Error("Invalid cluster request: " + auth.reason);
    requests.push(u.pathname);
    const gen = Number(u.searchParams.get("generation"));
    if (u.pathname === "/api/cluster/sync/manifest") return Response.json(await service.serveManifest(auth.nodeId, auth.nonce));
    if (u.pathname === "/api/cluster/sync/vault") return Response.json(await service.serveVault(auth.nodeId, auth.nonce, gen));
    if (u.pathname === "/api/cluster/sync/sqlite-pages") {
      return Response.json(await service.serveSqlitePages(auth.nodeId, auth.nonce, JSON.parse(String(init?.body))));
    }
    if (u.pathname === "/api/cluster/sync/file") {
      return Response.json(await service.serveFile(auth.nodeId, auth.nonce, {
        generation: gen, relPath: u.searchParams.get("path")!, offset: Number(u.searchParams.get("offset")),
        ...(u.searchParams.has("length") && { length: Number(u.searchParams.get("length")) }),
      }));
    }
    throw new Error("Unexpected route: " + u.pathname);
  });
  const repVault = () => new LocalConnectionVault({
    stateDir: peer.replicaDir, keyStore: sKs, namespaceOverride: createStandbyVaultNamespace(standby.dataDir),
  });
  return { root, primary, pKeys, pVault, standby, sKeys, sKs, cHubId, syncTok, service, peer, requests, repVault };
}

function simPreV2() {
  const sup = new Set([...SUPPORTED_STANDBY_SYNC_CAPABILITIES].filter((c) => c !== "push-v2"));
  return vi.spyOn(SUPPORTED_STANDBY_SYNC_CAPABILITIES, "has").mockImplementation((c) => sup.has(c));
}

describe("push snapshot inventory, encrypted replication, standby promotion, and trusted worker guards", () => {
  it("computes snapshot capabilities, rejects pre-push-v2 staging/symlinks, clears stale files, and guards trusted workers", () => {
    const root = useTempDir("kulo-push-inv-");
    const file = path.join(root, devFile);
    const inv = { sqlite: [], files: [{ path: devFile }] };
    for (const version of [1, 2]) {
      writeJson(root, devFile, { devices: {}, version });
      expect(readApnsDevicesVersion(file)).toBe(version);
      const exp = [CLUSTER_APNS_HEALTH_CAPABILITY, ...(version === 2 ? ["push-v2"] : [])];
      expect(requiredSnapshotCapabilities({ ...inv, apnsDevicesVersion: version })).toEqual(exp);
      expect(requiredSnapshotCapabilities({ ...inv, readApnsDevicesVersion: () => version })).toEqual(exp);
      expect(requiredSnapshotCapabilities({ ...inv, filesDir: root })).toEqual(exp);
      expect(manifestEnvelopeResource(inv)).toBe(APNS_HEALTH_MANIFEST_RESOURCE);
    }
    expect(requiredSnapshotCapabilities({ sqlite: [], files: [], filesDir: root })).toEqual([]);
    expect(manifestEnvelopeResource({ sqlite: [], files: [] })).toBe("manifest");
    expect([CLUSTER_PUSH_V2_CAPABILITY, APNS_HEALTH_MANIFEST_RESOURCE, PUSH_V2_SYNC_CAPABILITY])
      .toEqual(["push-v2", "manifest:apns-health-v1", "push-v2"]);
    expect([...CLUSTER_PUSH_FILES].sort()).toEqual(["apns-config.json", devFile, ...v2Files].sort());

    const fullInv = { ...inv, filesDir: root };
    const reader = vi.fn(() => 1);
    expect(requiredSnapshotCapabilities({ ...fullInv, apnsDevicesVersion: 2, readApnsDevicesVersion: reader })).toContain("push-v2");
    expect(reader).not.toHaveBeenCalled();
    expect(requiredSnapshotCapabilities({ ...fullInv, readApnsDevicesVersion: reader })).not.toContain("push-v2");
    expect(requiredSnapshotCapabilities({ ...fullInv, readApnsDevicesVersion: () => undefined })).toContain("push-v2");
    for (const v of [{}, { version: "2" }, { version: 1.5 }]) {
      writeJson(root, devFile, v);
      expect(requiredSnapshotCapabilities(fullInv)).not.toContain("push-v2");
    }
    fs.writeFileSync(file, "{");
    expect(readApnsDevicesVersion(file)).toBeUndefined();
    fs.unlinkSync(file);
    expect(readApnsDevicesVersion(file)).toBeUndefined();
    writeJson(root, "other.json", { version: 2 });
    fs.symlinkSync(path.join(root, "other.json"), file);
    expect(readApnsDevicesVersion(file)).toBeUndefined();
    fs.unlinkSync(file);

    const spy = simPreV2();
    for (const n of v2Files) {
      writeJson(root, n, { version: 1 });
      expect(() => verifyStagedManifestBuiltinMemory(root, {})).toThrow("当前备用主机不支持同步能力：push-v2");
      fs.unlinkSync(path.join(root, n));
    }
    spy.mockRestore();

    for (const n of [...CLUSTER_PUSH_FILES, pushCache, "cache/keep.json"]) writeJson(root, n, {});
    clearStalePromotionFiles(root);
    for (const n of CLUSTER_PUSH_FILES) expect(fs.existsSync(path.join(root, n))).toBe(false);
    expect(fs.readdirSync(path.join(root, "cache"))).toEqual(["keep.json"]);

    const st = { rootDir: root, activeStreams: [], browserAvailable: false, computerCapabilities: [] };
    for (const warm of [true, false, undefined]) {
      const caps = buildPiEnvRegistration({ envId: "a", warmStandbyCapable: warm }, st).capabilities;
      expect(caps?.filter((c) => c === PUSH_V2_SYNC_CAPABILITY)).toEqual(warm ? ["push-v2"] : []);
    }
    expect(buildPiEnvRegistration({ envId: "a", capabilities: ["push-v2"] }, st).capabilities).not.toContain("push-v2");

    const prot = buildCoreStateProtectedPaths({ stateDir: root });
    for (const rel of [...v2Files, pushCache]) {
      const target = path.join(root, rel);
      expect(KULO_CORE_STATE_SENSITIVE_NAMES).toContain(rel);
      expect(prot).toContain(target);
      const mkSess = () => createTrustedWorkerSession({
        workspaceDir: target, controlRoot: path.join(root, "control"), coreProtectedPaths: prot,
      });
      expect(mkSess).toThrow(/protected Kulo core state path/);
      expect(fs.existsSync(target)).toBe(false);
    }
  });

  it.each([
    { file: "apns-config.json", version: 1, needs: false },
    { file: devFile, version: 1, needs: false },
    { file: devFile, version: 2, needs: true },
    ...v2Files.map((file) => ({ file, version: 1, needs: true })),
  ])("negotiates $file v$version with pre-push-v2 standby", async ({ file, version, needs }) => {
    const { primary, pKeys, standby, sKeys, service, peer, requests, cHubId } = await replFix();
    writeJson(primary.hubStateDir, file, file === devFile ? { version, tokenGeneration: 0, devices: {} } : { version });
    const pub = await service.flushNow();
    const nonce = randomUUID();
    const envelope = await service.serveManifest("standby", nonce);
    const open = (resId: string) => verifyAndDecryptClusterEnvelope({
      envelope, expectedHubId: cHubId, expectedMinEpoch: 1, expectedRequestNonce: nonce, expectedTargetNodeId: "standby",
      expectedSenderIdentityPublicKey: pKeys.ed25519PublicKey, recipientX25519PrivateDerB64: sKeys.x25519PrivateDerB64, expectedResourceId: resId,
    });
    const manifest = JSON.parse(open(APNS_HEALTH_MANIFEST_RESOURCE).toString("utf8"));
    expect(manifest).toEqual(pub);
    expect(() => open("manifest:push-v2")).toThrow();
    expect(manifest.requiredCapabilities).toEqual([CLUSTER_APNS_HEALTH_CAPABILITY, ...(needs ? ["push-v2"] : [])]);
    simPreV2();
    if (needs) {
      expect(await peer.triggerSync()).toBeNull();
      expect(peer.status).toMatchObject({ state: "error", error: expect.stringContaining("push-v2"), syncedGeneration: 0 });
      expect(requests).toEqual(["/api/cluster/sync/manifest"]);
      expect([fs.existsSync(path.join(standby.standbyDir, "staging")), fs.existsSync(peer.replicaDir)]).toEqual([false, false]);
    } else {
      const state = await peer.syncForHandover(pub.generation);
      expect(state.generation).toBe(pub.generation);
      expect(fs.readFileSync(path.join(peer.replicaDir, file))).toEqual(fs.readFileSync(path.join(primary.hubStateDir, file)));
    }
  });

  it("rejects mismatched staged v2 bytes, excludes overlapping identity push files, and re-encrypts vault across promotion", async () => {
    const m = await replFix();
    const spy = simPreV2();
    writeJson(m.primary.hubStateDir, devFile, { version: 1, tokenGeneration: 1, devices: {} });
    const st = await m.peer.syncForHandover((await m.service.flushNow()).generation);
    const repDev = path.join(m.peer.replicaDir, devFile);
    const before = fs.readFileSync(repDev);
    writeJson(m.primary.hubStateDir, devFile, { version: 2, tokenGeneration: 2, devices: {} });
    const next = await m.service.flushNow();
    expect(next.requiredCapabilities).toContain("push-v2");
    next.requiredCapabilities = [CLUSTER_APNS_HEALTH_CAPABILITY];
    m.requests.length = 0;
    expect(await m.peer.triggerSync()).toBeNull();
    expect(m.requests).toContain("/api/cluster/sync/file");
    expect(m.peer.status).toMatchObject({ state: "error", error: expect.stringContaining("push-v2"), syncedGeneration: st.generation });
    expect([fs.readFileSync(repDev).equals(before), readReplicaState(m.peer.replicaDir)]).toEqual([true, st]);
    expect(fs.readdirSync(path.join(m.standby.standbyDir, "staging"))).toEqual([]);
    spy.mockRestore();
    vi.restoreAllMocks();

    const ov = await replFix({ overlapIdentity: true });
    for (const file of CLUSTER_PUSH_FILES) writeJson(ov.primary.hubStateDir, file, { version: 1 });
    writeJson(ov.primary.hubStateDir, pushCache, { localFailure: true });
    fs.writeFileSync(path.join(ov.primary.hubStateDir, "relationship.md"), "portable identity");
    const paths = (await ov.service.flushNow()).files.map((f) => f.path);
    expect(paths).toContain("identity/relationship.md");
    for (const f of CLUSTER_PUSH_FILES) expect([paths.includes(f), paths.includes("identity/" + f)]).toEqual([true, false]);
    expect(paths.some((f) => f.includes("push-runtime-state.json"))).toBe(false);
    vi.restoreAllMocks();

    const r = await replFix();
    const src = r.primary.hubStateDir;
    const dstDir = r.standby.hubStateDir;
    const db = new DatabaseSync(path.join(src, "kulo.sqlite"));
    try {
      db.exec("CREATE TABLE example(id INTEGER PRIMARY KEY)");
    } finally {
      db.close();
    }
    writeJson(src, "devices.json", {
      version: 1, enabled: true, hubId: r.cHubId, localNodeId: "primary", primaryNodeId: "primary", clusterEpoch: 1,
      devices: [{ id: "primary", keys: r.pKeys }, { id: "standby", keys: r.sKeys }].map(({ id, keys }) => ({
        id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1, standby: true,
        envToken: randomUUID(), clientToken: randomUUID(), syncToken: id === "standby" ? r.syncTok : randomUUID(),
        identityPublicKey: keys.ed25519PublicKey, standbyPublicKey: keys.x25519PublicKey,
      })),
    });
    writeJson(src, "apns-config.json", { version: 1, enabled: false, keyScope: "both", bundleId: "io.kulo.app", contentPreview: "title" });
    writeJson(src, "push-privacy-state.json", { version: 1, privateTopicIds: ["private-topic"], privateTicketIds: [] });
    writeJson(src, "push-channels.json", {
      version: 1, channels: [{ id: "paired-channel", type: "ntfy", endpointSummary: "https://notify.example" }],
    });
    writeJson(src, pushCache, { localFailure: true });
    const ch = { endpointUrlSecret: "https://notify.example/" + randomUUID(), tokenSecret: randomUUID() };
    await r.pVault.set(chRef, ch);
    r.service.markDirty("vault");
    const { store } = relayFix(r.pVault, { onPersist: ({ vaultChanged }) => r.service.markDirty(vaultChanged ? "vault" : "files") });
    await store.ready;
    const initRev = r.service.currentVaultRevision;
    await store.setEnabled(true);
    expect(r.service.currentVaultRevision).toBe(initRev);
    const tok = randomBytes(32).toString("hex");
    const regKey = async (k: MobilePushE2eeRegistration) => {
      await store.saveDevicePushKey(devId, k);
      writeJson(src, devFile, {
        version: 2, tokenGeneration: 1,
        devices: {
          [devId]: {
            deviceId: devId, apnsToken: tok, environment: "sandbox", bundleId: "io.kulo.app",
            tokenGeneration: 1, updatedAt: 1, locale: "en", liveActivities: {},
            e2ee: { alg: "A256GCM", ...store.getDeviceE2eeMetadata(devId) },
          },
        },
      });
    };
    const k1 = randKey();
    await regKey(k1);
    const pub = await r.service.flushNow();
    expect([pub.vaultRevision, pub.vaultCount]).toEqual([initRev + 1, 2]);
    expect(pub.requiredCapabilities).toContain("push-v2");
    await r.peer.syncForHandover(pub.generation);
    for (const f of CLUSTER_PUSH_FILES) expect(fs.readFileSync(path.join(r.peer.replicaDir, f))).toEqual(fs.readFileSync(path.join(src, f)));
    expect(fs.existsSync(path.join(r.peer.replicaDir, pushCache))).toBe(false);
    expect([await r.repVault().get(devRef), await r.repVault().get(chRef)]).toEqual([storedKey(k1), ch]);
    expect(fs.readFileSync(r.repVault().filePath).equals(fs.readFileSync(r.pVault.filePath))).toBe(false);

    r.requests.length = 0;
    const k2 = randKey("new-kid", 2);
    await regKey(k2);
    fs.unlinkSync(path.join(src, "push-privacy-state.json"));
    const latest = await r.service.flushNow();
    expect(latest.vaultRevision).toBe(pub.vaultRevision + 1);
    await r.peer.syncForHandover(latest.generation);
    expect(r.requests).toContain("/api/cluster/sync/vault");
    expect(await r.repVault().get(devRef)).toEqual(storedKey(k2));
    await r.peer.stop();
    for (const n of [...CLUSTER_PUSH_FILES, pushCache, "cache/other-feature.json"]) writeJson(dstDir, n, { hostLocal: true });
    await applyReplicaForPromotion(r.standby, {
      nodeId: "standby", targetEpoch: 2, reason: "handover",
      primaryIdentityPublicKey: r.pKeys.ed25519PublicKey, keyStore: r.sKs,
    });
    for (const n of CLUSTER_PUSH_FILES.filter((f) => f !== "push-privacy-state.json")) {
      expect(fs.readFileSync(path.join(dstDir, n))).toEqual(fs.readFileSync(path.join(src, n)));
    }
    expect([fs.existsSync(path.join(dstDir, "push-privacy-state.json")), fs.existsSync(path.join(dstDir, pushCache))]).toEqual([false, false]);
    expect(readJson(dstDir, "cache/other-feature.json")).toEqual({ hostLocal: true });
    const promVault = new LocalConnectionVault({ stateDir: dstDir, keyStore: r.sKs });
    expect(await promVault.get(chRef)).toEqual(ch);
    const prom = relayFix(promVault).store;
    await prom.ready;
    expect([prom.enabled, prom.getDevicePushKey(devId)?.pushKeyB64Url === k2.pushKeyB64Url]).toEqual([true, true]);
  });
});
