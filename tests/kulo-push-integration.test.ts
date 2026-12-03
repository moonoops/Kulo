import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createDecipheriv, createHash, createHmac, generateKeyPairSync, hkdfSync, randomUUID } from "node:crypto";
import { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApnsPushConfigViewSchema, PushE2eeInnerPayloadSchema, PushRelaySendRequestSchema, notificationCollapseId,
  type MobilePushE2eeRegistration, type MobilePushRegisterRequest, type MobilePushRelayRegistration, type PushRelaySendRequest,
} from "@kulo/protocol";
import { createApnsRuntime, type PushAlertInput } from "../packages/hub/src/apns-runtime.js";
import type { ApnsCredentials, ApnsSendRequest, ApnsSendResult } from "../packages/hub/src/apns-sender.js";
import type { ApnsRelaySendInput, ApnsRelaySendResult } from "../packages/hub/src/apns-relay-sender.js";
import { ApnsRelayStore, apnsDeviceVaultRef } from "../packages/hub/src/apns-relay-store.js";
import { buildRelayOuterApnsPayload } from "../packages/hub/src/apns-e2ee.js";
import { ConnectionVaultError, LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { handleApnsRoutes } from "../packages/hub/src/http/apns-routes.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { PushPrivacyTracker } from "../packages/hub/src/push-privacy.js";
import { PushChannelsRuntime, type PushChannelOutboundRequester } from "../packages/hub/src/push-channels-runtime.js";
import { PushChannelsStore } from "../packages/hub/src/push-channels-store.js";
import { PushCoordinator, type PushCoordinatorOptions } from "../packages/hub/src/push-coordinator.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

const nativeEpoch = 1_800_000_000_000;
const dayMs = 86_400_000;
const nativeHubId = "integration-private-hub";
const relayOrigin = "https://relay.example.test";
const nativeCleanups: Array<() => void> = [];
beforeEach(() => {
  for (const name of ["KEY_ID", "TEAM_ID", "BUNDLE_ID", "PRIVATE_KEY_PEM", "PRIVATE_KEY_PATH", "PROXY_URL"]) {
    vi.stubEnv("KULO_APNS_" + name, undefined);
  }
});
afterEach(() => {
  try { for (const cleanup of nativeCleanups.splice(0).reverse()) cleanup(); }
  finally { vi.unstubAllEnvs(); }
});

const mobileNames = ["phone", "watch", "tablet"] as const;
type TestMobile = typeof mobileNames[number];
const mobileNumber = (device: TestMobile) => mobileNames.indexOf(device) + 1;
const apnsToken = (byte: number) => Buffer.alloc(32, byte).toString("hex");
function testGrant(device: TestMobile, generation = 1, expiresAt = nativeEpoch + 90 * dayMs): MobilePushRelayRegistration {
  const sealed = createHash("sha384").update("fixture relay grant/" + device + "/" + generation).digest("base64url");
  return { origin: relayOrigin, relayToken: "kpr1.fixture." + sealed, expiresAt, grantGeneration: generation };
}
function testKey(device: TestMobile, keyVersion = 1, byte = mobileNumber(device) * 16 + keyVersion): MobilePushE2eeRegistration {
  const pushKeyB64Url = createHash("sha256").update("fixture encryption key/" + byte).digest("base64url");
  return { kid: "k-" + byte, keyVersion, pushKeyB64Url };
}
function nativeRegistration(device: TestMobile, patch: Partial<MobilePushRegisterRequest> = {}): MobilePushRegisterRequest {
  return { apnsToken: apnsToken(mobileNumber(device)), bundleId: device === "watch" ? "io.kulo.app.watchkitapp" : "io.kulo.app",
    environment: "sandbox", locale: "en", ...patch };
}
function relayRegistration(device: TestMobile, patch: Partial<MobilePushRegisterRequest> = {}): MobilePushRegisterRequest {
  return nativeRegistration(device, { pushRelay: testGrant(device), e2ee: testKey(device), ...patch });
}
function nativeCredentials() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { enabled: true, keyId: "A123456789", teamId: "T123456789", bundleId: "io.kulo.app",
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

// Reproduce what an independent mobile receiver knows, including the exact NUL-separated AAD.
function openRelayPayload(request: PushRelaySendRequest, key: MobilePushE2eeRegistration) {
  const { enc } = request;
  if (!enc) throw new Error("Expected an encrypted relay payload");
  const sealed = Buffer.from(enc.ct, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key.pushKeyB64Url, "base64url"), Buffer.from(enc.iv, "base64url"));
  decipher.setAAD(Buffer.from(["kulo.push.e2ee.v1", enc.kid, String(enc.kv), request.notificationId, request.collapseIdHash].join("\0")));
  decipher.setAuthTag(sealed.subarray(-16));
  const json = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString("utf8");
  return PushE2eeInnerPayloadSchema.parse(JSON.parse(json));
}
function expectedBlindId(kind: "hub" | "blocked", rawId: string, key: MobilePushE2eeRegistration) {
  const idKey = hkdfSync("sha256", Buffer.from(key.pushKeyB64Url, "base64url"), "kulo.push.id.v1", "collapse", 32);
  return kind + ".h." + createHmac("sha256", Buffer.from(idKey)).update(kind + "\0" + rawId).digest("hex").slice(0, 48);
}

async function nativeHarness(options: { stateDir?: string; locked?: boolean } = {}) {
  const stateDir = options.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "kulo-integrated-push-"));
  if (!options.stateDir) nativeCleanups.push(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const clock = { now: nativeEpoch };
  const keyStore = { locked: options.locked === true,
    async checkAvailability() { if (this.locked) throw new ConnectionVaultError("connection_vault_locked"); },
    async getOrCreateKey(namespace: string) { await this.checkAvailability(); return createHash("sha256").update(namespace).digest(); },
  };
  const vault = new LocalConnectionVault({ stateDir, keyStore });
  const knownSecrets = new Set<string>();
  const connectionManager = {
    localVault: vault, rememberSecrets: (values: readonly string[]) => values.filter(Boolean).forEach(value => knownSecrets.add(value)),
    redact: (value: string) => [...knownSecrets].reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value),
  };
  const relayStore = new ApnsRelayStore({ stateDir, relayOrigin, connectionManager, now: () => clock.now });
  const privacy = new PushPrivacyTracker({ stateDir, now: () => clock.now });
  const mobileIdentity = (id: string) => id === "watch" ? { platform: "watchos" as const, companionDeviceId: "phone" }
    : (id === "phone" || id === "tablet") ? { platform: "ios" as const } : undefined;
  const presence = new MobilePresenceRegistry(mobileIdentity, () => mobileNames, () => clock.now);
  const devices = {
    enabled: true, localNodeId: "host", isLocalPrincipal: (id: string) => id === "host", isSshPrincipal: () => false,
    isMobilePrincipal: (id: string) => !!mobileIdentity(id), isActivePairedPrincipal: (id: string) => !!mobileIdentity(id),
    authenticateClient: (bearer: string | undefined) => mobileNames.find(id => bearer === id + "-test-client"),
    mobileIdentity, mobilePresence: presence, listMobileDeviceIds: () => mobileNames,
  };
  const direct = { rotate: vi.fn(), close: vi.fn(),
    send: vi.fn(async (_credentials: ApnsCredentials, _request: ApnsSendRequest): Promise<ApnsSendResult> => ({ ok: true, status: 200 })) };
  const relay = { rotate: vi.fn(), close: vi.fn(),
    send: vi.fn(async (_input: ApnsRelaySendInput): Promise<ApnsRelaySendResult> => ({ ok: true, status: 200 })) };
  const runtime = createApnsRuntime({ stateDir, hubId: nativeHubId, devices, connectionManager, relayStore, privacy,
    sender: direct, relaySender: relay, now: () => clock.now,
    getCurrentTicketBoard: () => ({ tickets: [] }), listTopics: async () => [],
    getSettings: () => ({ blocks: { presentation: { value: { agentName: "Kulo" } } } }), isHandoverBarrierActive: () => false });
  nativeCleanups.push(() => runtime.close());
  await runtime.ready;
  const mobileTestRequests = new Map<string, number>();
  async function request(actor: TestMobile | "host", route: string, method = "GET", data: Record<string, unknown> = {}, v2 = false) {
    const socket = new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
    const url = new URL("/api/mobile/push/" + route, "https://hub.example.test");
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.headers = { host: url.host, authorization: "Bearer " + (actor === "host" ? HUB_TEST_ADMIN_TOKEN : actor + "-test-client"),
      ...(v2 ? { "x-kulo-push-protocol": "2" } : {}) };
    const res = new http.ServerResponse(req);
    const authority = resolveHubRequestAuthority({ req, parsedUrl: url, hubAdminToken: HUB_TEST_ADMIN_TOKEN,
      devices, isMobileConnector: actor !== "host", requestOrigin: () => url.origin });
    try {
      let reply: { status: number; body: Record<string, unknown> } | undefined;
      const handled = await handleApnsRoutes({ req, res, authority, parsedUrl: url, pathname: url.pathname,
        readJsonObject: async () => data, sendJson: (_res, status, body) => { reply = { status, body: JSON.parse(JSON.stringify(body)) }; } },
      { runtime, mobileTestRequests, requireMobileConnector: () => { expect(authority.isVerifiedMobileConnector).toBe(true); } });
      expect(handled).toBe(true);
      expect(res.getHeader("cache-control")).toContain("no-store");
      if (!reply) throw new Error("Push route completed without a reply");
      return reply;
    } catch (error) {
      if (error instanceof Error && "status" in error && typeof error.status === "number" && "code" in error) {
        return { status: error.status, body: { code: error.code } as Record<string, unknown> };
      }
      throw error;
    } finally { socket.destroy(); }
  }
  async function success(actor: TestMobile | "host", route: string, method = "GET", data: Record<string, unknown> = {}, v2 = false) {
    const reply = await request(actor, route, method, data, v2);
    expect(reply.status, String(reply.body.code ?? route)).toBe(200);
    return reply.body;
  }
  const config = async (changes?: Record<string, unknown>) =>
    ApnsPushConfigViewSchema.parse(await success("host", "config", changes ? "PUT" : "GET", changes));
  const register = (id: TestMobile, data = relayRegistration(id)) => success(id, "register", "POST", data);
  let sequence = 0;
  const dispatch = (overrides: Partial<PushAlertInput> = {}) => {
    const eventId = "private-notice-" + ++sequence;
    return runtime.dispatchAlert({ eventId, category: "reply_completed", createdAt: clock.now, collapseId: notificationCollapseId("hub", eventId),
      destination: { kind: "topic", hubId: nativeHubId, topicId: "private-topic" }, ...overrides });
  };
  const relayRequests = () => relay.send.mock.calls.map(([input]) => {
    expect(input.relayOrigin).toBe(relayOrigin);
    return PushRelaySendRequestSchema.parse(input.request);
  });
  return { runtime, stateDir, clock, keyStore, devices, connectionManager, vault, privacy, relayStore, presence, direct, relay,
    request, success, register, config, dispatch, relayRequests };
}

describe("native push registration and policy", () => {
  it("reports a ready developer route before the App has to contact the relay for its first registration", async () => {
    const f = await nativeHarness();
    await f.config({ ...nativeCredentials(), pushRelayEnabled: true });
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({
      deviceRegistered: false, activeRoute: "none", directReady: true, apnsReady: true, relayPolicy: { enabled: true },
    });
    const legacy = await f.success("phone", "status");
    expect(legacy.apnsReady).toBe(false);
    expect(legacy).not.toHaveProperty("directReady");
  });

  it("preserves the original v1 wire shape, accepts the Watch token alias and negotiates v2 by header or body", async () => {
    const f = await nativeHarness();
    const registered = await f.register("phone", nativeRegistration("phone"));
    expect(registered).toEqual({ registered: true, deviceId: "phone", environment: "sandbox", apnsConfigured: false, apnsReady: false,
      bundleIdMatches: true, liveActivitySupported: false, tokenGeneration: expect.any(Number), updatedAt: nativeEpoch });
    const legacyStatus = await f.success("phone", "status");
    expect(legacyStatus).toEqual({ apnsConfigured: false, apnsReady: false, sandboxReady: false, productionReady: false,
      deviceRegistered: true, environment: "sandbox", bundleIdMatches: true, hasPushToStartToken: false, activeLiveActivityCount: 0, contentPreview: "title" });
    const { apnsToken: token, ...watch } = nativeRegistration("watch");
    expect(await f.success("watch", "register", "POST", { ...watch, token })).toMatchObject({ registered: true, deviceId: "watch" });
    const file = path.join(f.stateDir, "apns-devices.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe(1);
    expect((await f.request("phone", "register", "POST", { ...nativeRegistration("phone"), extraField: true })).status).toBe(400);
    expect(await f.config({ pushRelayEnabled: true, contentPreview: "full" })).toMatchObject({
      pushRelayEnabled: true, configured: false, contentPreview: "full" });
    expect(await f.success("phone", "register", "POST", nativeRegistration("phone"), true)).toMatchObject({
      activeRoute: "none", directReady: false, e2eeStatus: "missing", relayPolicy: { enabled: true, origin: relayOrigin } });
    const confirmed = await f.register("phone");
    expect(confirmed).toMatchObject({ activeRoute: "pushRelay", directReady: false, e2eeStatus: "ready",
      e2ee: { kid: testKey("phone").kid, keyVersion: 1 } });
    expect(await f.success("phone", "status")).toEqual({ ...legacyStatus, contentPreview: "full" });
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "pushRelay", e2eeStatus: "ready" });
    expect(await f.success("watch", "register", "POST", { ...watch, token, pushRelay: testGrant("watch"), e2ee: testKey("watch") }))
      .toMatchObject({ activeRoute: "pushRelay", e2ee: { kid: testKey("watch").kid } });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe(2);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const directSettings = JSON.parse(fs.readFileSync(path.join(f.stateDir, "apns-config.json"), "utf8"));
    expect(directSettings).toMatchObject({ version: 1, contentPreview: "full" });
    expect(directSettings).not.toHaveProperty("pushRelayEnabled");
    expect(JSON.parse(fs.readFileSync(path.join(f.stateDir, "push-relay.json"), "utf8"))).toMatchObject({ version: 1, enabled: true });
    expect(JSON.stringify(confirmed).includes(testKey("phone").pushKeyB64Url)).toBe(false);
    expect(fs.readFileSync(file, "utf8").includes(testKey("phone").pushKeyB64Url)).toBe(false);
  });

  it("keeps relay-only phones with the same build independent across reload and owner deletion", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    for (const id of ["phone", "tablet"] as const) await f.register(id);
    await f.runtime.reloadFromDisk();
    const view = await f.config();
    const records = JSON.parse(fs.readFileSync(path.join(f.stateDir, "apns-devices.json"), "utf8")).devices;
    expect(view.registeredDevices.map(d => d.deviceId).sort()).toEqual(["phone", "tablet"]);
    expect(records.phone.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(records.tablet.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(records.phone.tokenHash).not.toBe(records.tablet.tokenHash);
    for (const device of ["phone", "tablet"] as const) {
      const key = testKey(device);
      expect(view.registeredDevices.find(d => d.deviceId === device)).toMatchObject({
        tokenPrefix: apnsToken(mobileNumber(device)).slice(0, 8) + "…", route: "pushRelay", e2eeStatus: "ready", e2eeKeyId: key.kid });
      expect(JSON.stringify(view).includes(testGrant(device).relayToken)).toBe(false);
      expect(JSON.stringify(view).includes(key.pushKeyB64Url)).toBe(false);
    }
    expect((await f.request("tablet", "devices/phone", "DELETE")).status).toBe(403);
    expect((await f.request("host", "devices/%2F", "DELETE"))).toMatchObject({ status: 400, body: { code: "invalid_apns_request" } });
    const removed = ApnsPushConfigViewSchema.parse(await f.success("host", "devices/%70hone", "DELETE"));
    expect(removed.registeredDevices.map(d => d.deviceId)).toEqual(["tablet"]);
    expect(await f.vault.get(apnsDeviceVaultRef("phone"))).toBeUndefined();
    expect(await f.vault.get(apnsDeviceVaultRef("tablet"))).toMatchObject({ kid: testKey("tablet").kid });
    await f.runtime.reloadFromDisk();
    expect((await f.success("phone", "status")).deviceRegistered).toBe(false);
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(f.relayRequests().map(r => r.relayToken)).toEqual([testGrant("tablet").relayToken]);
  });

  it("respects explicit v1 and v2 options for store callers and keeps the default registration strict", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    const store = f.runtime.store;
    const base = nativeRegistration("phone");
    const legacy = await store.registerDevice("phone", base, { protocolVersion: 1 });
    expect(legacy).not.toHaveProperty("activeRoute");
    expect(legacy).not.toHaveProperty("relayPolicy");
    for (const register of [
      () => store.registerDevice("phone", relayRegistration("phone")),
      () => store.registerDevice("phone", relayRegistration("phone"), { protocolVersion: 1 }),
    ]) await expect(register()).rejects.toMatchObject({ status: 400 });
    expect(await f.vault.get(apnsDeviceVaultRef("phone"))).toBeUndefined();
    expect(await store.registerDevice("phone", relayRegistration("phone"), { protocolVersion: 2 })).toMatchObject({
      registered: true, activeRoute: "pushRelay", directReady: false, e2ee: { kid: testKey("phone").kid } });
    expect(store.getStatus("phone", { protocolVersion: 1 })).not.toHaveProperty("activeRoute");
    expect(store.getStatus("phone", { protocolVersion: 2 })).toMatchObject({ activeRoute: "pushRelay", e2eeStatus: "ready" });
    expect(store.getStatus("phone", { protocolVersion: 2, activeRoute: "none" })).toMatchObject({ activeRoute: "none", directReady: false });
    expect(store.getConfigView(true, undefined, () => "pending").registeredDevices[0]?.route).toBe("pending");
  });

  it("clears a key without replacement, returns a key-only registry to v1, and preserves an independent relay grant", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    const file = path.join(f.stateDir, "apns-devices.json");
    const record = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const keyOnly = nativeRegistration("phone", { e2ee: testKey("phone") });
    expect(await f.register("phone", keyOnly)).toMatchObject({ e2eeStatus: "ready", e2ee: { kid: testKey("phone").kid } });
    expect(record().version).toBe(2);
    const clear = () => f.register("phone", nativeRegistration("phone", { resetE2ee: true }));
    const reset = await clear();
    expect(reset).toMatchObject({ e2eeStatus: "missing", activeRoute: "none" });
    expect(reset).not.toHaveProperty("e2ee");
    expect(await f.vault.get(apnsDeviceVaultRef("phone"))).toBeUndefined();
    expect(record().version).toBe(1);
    for (const field of ["e2ee", "tokenHash", "tokenPrefix", "resetE2ee"]) expect(record().devices.phone).not.toHaveProperty(field);
    await f.runtime.reloadFromDisk();
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ e2eeStatus: "missing", deviceRegistered: true });
    await f.register("phone");
    expect(await clear()).toMatchObject({ activeRoute: "pushRelay", e2eeStatus: "missing" });
    expect(await f.vault.get(apnsDeviceVaultRef("phone"))).toBeUndefined();
    expect(record().version).toBe(2);
    await f.dispatch();
    const [wire] = f.relayRequests();
    expect(wire?.relayToken === testGrant("phone").relayToken).toBe(true);
    expect(wire).not.toHaveProperty("enc");
  });

  it("echoes only committed key versions, rejects conflicting/stale registrations atomically and accepts explicit reinstall reset", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    const key = testKey("phone", 2);
    const grant = testGrant("phone", 2);
    const rotated = relayRegistration("phone", { e2ee: key, pushRelay: grant });
    const expected = { e2ee: { kid: key.kid, keyVersion: 2 }, activeRoute: "pushRelay" };
    expect(await f.register("phone", rotated)).toMatchObject(expected);
    expect(await f.register("phone", rotated)).toMatchObject(expected);
    const registry = path.join(f.stateDir, "apns-devices.json");
    const prior = fs.readFileSync(registry);
    const nextGrant = testGrant("phone", 3);
    for (const [e2ee, pushRelay, status, code] of [
      [key, testGrant("phone", 1), 409, "stale_relay_grant"],
      [testKey("phone"), nextGrant, 409, "stale_e2ee_key_version"],
      [testKey("phone", 2, 95), nextGrant, 409, "e2ee_key_conflict"],
      [testKey("phone", 3), { ...nextGrant, origin: "https://other.example.test" }, 400, "invalid_push_relay_origin"],
    ] as const) {
      expect(await f.request("phone", "register", "POST", { ...rotated, e2ee, pushRelay })).toMatchObject({ status, body: { code } });
      expect(fs.readFileSync(registry).equals(prior)).toBe(true);
      expect(await f.vault.get(apnsDeviceVaultRef("phone"))).toMatchObject({ kid: key.kid, keyVersion: "2" });
    }
    expect(await f.dispatch()).toMatchObject({ status: "delivered" });
    const current = f.relayRequests()[0]!;
    expect(current.relayToken === grant.relayToken).toBe(true);
    expect(openRelayPayload(current, key)).toMatchObject({ kind: "reply_completed" });
    expect(() => openRelayPayload(current, testKey("phone"))).toThrow();
    const reset = testKey("phone", 1, 97);
    expect(await f.register("phone", { ...rotated, pushRelay: testGrant("phone", 1), e2ee: reset, resetE2ee: true }))
      .toMatchObject({ e2ee: { kid: reset.kid, keyVersion: 1 } });
    await f.runtime.reloadFromDisk();
    await f.dispatch();
    expect(openRelayPayload(f.relayRequests().at(-1)!, reset)).toMatchObject({ kind: "reply_completed" });
  });

  it("rolls back a device key when the device registry cannot be atomically replaced", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    const registry = path.join(f.stateDir, "apns-devices.json");
    const saved = registry + ".saved";
    fs.renameSync(registry, saved);
    fs.mkdirSync(registry);
    try {
      const attempt = f.request("phone", "register", "POST", relayRegistration("phone", {
        e2ee: testKey("phone", 2), pushRelay: testGrant("phone", 2) }));
      const status = await attempt.then(reply => reply.status, (error: NodeJS.ErrnoException) => {
        if (["EISDIR", "ENOTDIR", "EPERM", "EACCES"].includes(error.code ?? "")) return 500;
        throw error;
      });
      expect(status).toBeGreaterThanOrEqual(500);
    } finally {
      fs.rmdirSync(registry);
      fs.renameSync(saved, registry);
    }
    expect(await f.vault.get(apnsDeviceVaultRef("phone"))).toMatchObject({ kid: testKey("phone").kid, keyVersion: "1" });
    await f.runtime.reloadFromDisk();
    await f.dispatch();
    const current = f.relayRequests()[0]!;
    expect(current.relayToken === testGrant("phone").relayToken).toBe(true);
    expect(openRelayPayload(current, testKey("phone"))).toMatchObject({ kind: "reply_completed" });
  });
});

type NativeRoute = "direct" | "pushRelay";
const badToken = { ok: false, status: 400, reason: "BadDeviceToken" };
describe("per-device native push delivery", () => {
  it.each<[NativeRoute, NativeRoute]>([
    ["direct", "direct"], ["direct", "pushRelay"], ["pushRelay", "direct"], ["pushRelay", "pushRelay"],
  ])("arbitrates S1–S4 with the phone on %s and the Watch on %s", async (phoneRoute, watchRoute) => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true, ...(phoneRoute === "direct" || watchRoute === "direct" ? { ...nativeCredentials(), keyScope: "sandbox" } : {}) });
    for (const [id, route] of [["phone", phoneRoute], ["watch", watchRoute]] as const) {
      expect(await f.register(id, relayRegistration(id, { environment: route === "direct" ? "sandbox" : "production" })))
        .toMatchObject({ activeRoute: route });
    }
    function recipients() {
      const deliveries = [
        ...f.direct.send.mock.calls.map(([, input]) => ["direct", input.token]),
        ...f.relayRequests().map(input => [input.pushType, input.relayToken]),
      ];
      f.direct.send.mockClear();
      f.relay.send.mockClear();
      return deliveries.sort();
    }
    function recipient(id: TestMobile, route: NativeRoute) {
      return route === "direct" ? ["direct", apnsToken(mobileNumber(id))] : ["e2ee_alert", testGrant(id).relayToken];
    }
    const phone = recipient("phone", phoneRoute);
    const watch = recipient("watch", watchRoute);
    f.presence.report("phone", { presence: "foreground" });
    expect(await f.dispatch()).toMatchObject({ status: "suppressed", reason: "foreground", attemptedCount: 0 });
    expect(recipients()).toEqual([]);
    f.presence.report("phone", { presence: "background", watchLinkState: { watchDeviceId: "watch", reachable: true } });
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(recipients()).toEqual([phone]);
    // Neither a suspended phone nor a lost companion heartbeat proves the Watch is independently connected.
    f.clock.now += 120_001;
    expect(f.presence.isOnline("phone")).toBe(false);
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(recipients()).toEqual([phone]);
    f.presence.report("watch", { presence: "background", detachedDirect: true, transportRoute: "public" });
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 2 });
    expect(recipients()).toEqual([phone, watch].sort());
    f.presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true } });
    await f.dispatch();
    expect(recipients()).toEqual([phone]);
  });

  it("blinds individual root notifications and their original dedupe keys independently of their topic", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    const dispatch = vi.spyOn(f.runtime, "dispatchAlert"), key = testKey("phone");
    async function notification(id: string, kind: "reply_completed" | "attention_required", dedupeKey?: string) {
      f.runtime.handleNotification({ id, kind, topicId: "root", dedupeKey, createdAt: f.clock.now });
      expect(await dispatch.mock.results.at(-1)!.value).toMatchObject({ deliveredCount: 1 });
      return f.relayRequests().at(-1)!.collapseIdHash;
    }
    const reply = await notification("reply.1", "reply_completed"), attention = await notification("review.1", "attention_required");
    expect([reply, attention]).toEqual([expectedBlindId("hub", "reply.1", key), expectedBlindId("hub", "review.1", key)]);
    expect(attention).not.toBe(reply);
    const dedupeKey = "release." + "同一事件".repeat(16); // The direct APNs header hashes this long key.
    const first = await notification("review.2", "attention_required", dedupeKey);
    f.clock.now += 300_001;
    expect(await notification("review.3", "attention_required", dedupeKey)).toBe(first);
    expect(first).toBe(expectedBlindId("hub", dedupeKey, key));
    await f.dispatch({ eventId: "legacy-notice", collapseId: "blocked.other-kind" });
    expect(f.relayRequests().at(-1)!.collapseIdHash).toBe(expectedBlindId("hub", "legacy-notice", key));
    await f.config({ ...nativeCredentials(), keyScope: "production" });
    await f.register("tablet", nativeRegistration("tablet", { environment: "production" }));
    await f.runtime.sendTestPush({});
    const payload = f.direct.send.mock.calls[0]![1].payload;
    if (!("kulo" in payload) || payload.kulo.kind === "sync_hint") throw new Error("Expected a direct test alert");
    expect(f.relayRequests().at(-1)!.collapseIdHash).toBe(expectedBlindId("hub", payload.kulo.notificationId, key));
  });

  it("authenticates a detached Watch alert with its own key and per-device blinded ticket ID", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true, contentPreview: "full" });
    await f.register("phone");
    await f.register("watch");
    f.presence.report("watch", { detachedDirect: true, transportRoute: "public" });
    const ticketId = "private-ticket-identifier";
    const dst = { kind: "task" as const, hubId: nativeHubId, ticketId };
    const sensitive = { title: "Private release review", subtitle: "Review subgroup", summary: "Reply to the private review" };
    const alert = { ...sensitive, category: "ticket_attention" as const, destination: dst,
      collapseId: notificationCollapseId("blocked", ticketId), urgent: true };
    await f.dispatch(alert);
    await f.dispatch(alert);
    expect(f.relayRequests()).toHaveLength(4);
    const outerIds = new Set<string>();
    for (const device of ["watch", "phone"] as const) {
      const key = testKey(device);
      const requests = f.relayRequests().filter(r => r.relayToken === testGrant(device).relayToken);
      expect(requests).toHaveLength(2);
      const expected = expectedBlindId("blocked", ticketId, key);
      for (const wire of requests) {
        expect(wire).toMatchObject({ pushType: "e2ee_alert", category: "KULO_TICKET_ATTENTION", urgent: true,
          collapseIdHash: expected, enc: { kid: key.kid, kv: 1 } });
        const outer = buildRelayOuterApnsPayload(wire, wire.enc);
        expect(outer.aps).toMatchObject({ "mutable-content": 1 });
        expect(outer.kulo).toMatchObject({ id: wire.notificationId, cid: expected });
        expect(Buffer.byteLength(JSON.stringify(outer))).toBeLessThanOrEqual(4096);
        for (const raw of [ticketId, nativeHubId, "private-notice-", alert.collapseId, ...Object.values(sensitive),
          nativeRegistration(device).apnsToken, key.pushKeyB64Url]) {
          expect(JSON.stringify(wire).includes(raw)).toBe(false);
        }
        expect(openRelayPayload(wire, key)).toMatchObject({ kind: "ticket_attention", hubId: nativeHubId,
          t: sensitive.title, st: sensitive.subtitle, b: sensitive.summary, dst });
        expect(() => openRelayPayload(wire, testKey(device === "watch" ? "phone" : "watch"))).toThrow();
        expect(() => openRelayPayload({ ...wire, notificationId: randomUUID() }, key)).toThrow();
        expect(() => openRelayPayload({ ...wire, collapseIdHash: expectedBlindId("blocked", "other-ticket", key) }, key)).toThrow();
        outerIds.add(wire.notificationId);
      }
    }
    expect(outerIds.size).toBe(4);
    expect(f.direct.send).not.toHaveBeenCalled();
  });

  it("uses the Watch when the companion has no route and keeps persisted health provenance out of the decrypted text", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true, contentPreview: "full" });
    await f.register("phone", nativeRegistration("phone"));
    await f.register("watch");
    f.privacy.markTopicPrivate("private-topic");
    f.runtime.close();
    const reopened = await nativeHarness({ stateDir: f.stateDir });
    expect(await reopened.dispatch({ summary: "Unlabelled value 53.8", subtitle: "Private result 53.8" })).toMatchObject({ deliveredCount: 1 });
    const [wire] = reopened.relayRequests();
    expect(wire?.relayToken === testGrant("watch").relayToken).toBe(true);
    const inner = openRelayPayload(wire!, testKey("watch"));
    expect(inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });
    expect(JSON.stringify(inner)).not.toContain("53.8");
  });

  it("continues encrypted-push policy and global preview edits while the credential vault is locked, using only generic alerts", async () => {
    const before = await nativeHarness();
    await before.config({ ...nativeCredentials(), pushRelayEnabled: true, contentPreview: "full" });
    await before.register("phone");
    before.runtime.close();
    const f = await nativeHarness({ stateDir: before.stateDir, locked: true });
    expect(await f.config({ pushRelayEnabled: false })).toMatchObject({ pushRelayEnabled: false, vaultAvailable: false });
    expect(await f.config({ contentPreview: "none" })).toMatchObject({ contentPreview: "none", pushRelayEnabled: false });
    expect(await f.config({ pushRelayEnabled: true, contentPreview: "full" })).toMatchObject({
      pushRelayEnabled: true, contentPreview: "full", ready: false, hasPrivateKey: true, vaultAvailable: false });
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "pushRelay", directReady: false, e2eeStatus: "locked" });
    for (let index = 0; index < 2; index++) {
      expect(await f.dispatch({ title: "Hidden lock title", summary: "Hidden lock body" })).toMatchObject({ status: "delivered" });
    }
    const locked = f.relayRequests();
    expect(locked).toHaveLength(2);
    expect(f.direct.send).not.toHaveBeenCalled();
    for (const wire of locked) {
      expect(wire).toMatchObject({ pushType: "e2ee_alert", collapseIdHash: expect.stringMatching(/^hub\.h\.[a-f0-9]{48}$/) });
      expect(wire).not.toHaveProperty("enc");
      expect(buildRelayOuterApnsPayload(wire).aps).toMatchObject({ "mutable-content": 0,
        alert: { title: "Kulo", body: "You have a new notification." } });
      for (const value of ["Hidden lock", "private-topic", nativeHubId, "private-notice-", testKey("phone").pushKeyB64Url]) {
        expect(JSON.stringify(wire).includes(value)).toBe(false);
      }
    }
    expect(locked[0]!.notificationId).not.toBe(locked[1]!.notificationId);
    expect(locked[0]!.collapseIdHash).not.toBe(locked[1]!.collapseIdHash);
    const attempted = relayRegistration("phone", { pushRelay: testGrant("phone", 2), e2ee: testKey("phone", 2) });
    expect(await f.request("phone", "register", "POST", attempted)).toMatchObject({ status: 503, body: { code: "connection_vault_locked" } });
    expect(await f.request("host", "devices/phone", "DELETE")).toMatchObject({ status: 503, body: { code: "connection_vault_locked" } });
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ deviceRegistered: true, activeRoute: "pushRelay" });
    f.keyStore.locked = false;
    await f.runtime.reloadFromDisk();
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "direct", directReady: true, e2eeStatus: "ready",
      e2ee: { kid: testKey("phone").kid } });
    await f.config({ enabled: false });
    await f.dispatch();
    const recovered = f.relayRequests().at(-1)!;
    expect(recovered.relayToken === testGrant("phone").relayToken).toBe(true);
    expect(openRelayPayload(recovered, testKey("phone"))).toMatchObject({ kind: "reply_completed" });
  });

  it.each(["TopicDisallowed", "DeviceTokenNotForTopic"])("downgrades a %s once per direct binding until its token or credentials change", async reason => {
    const f = await nativeHarness();
    await f.config({ ...nativeCredentials(), pushRelayEnabled: true });
    await f.register("phone");
    const reject = () => f.direct.send.mockResolvedValueOnce({ ok: false, status: 400, reason });
    reject();
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(f.direct.send).toHaveBeenCalledTimes(1);
    expect(f.relay.send).toHaveBeenCalledTimes(1);
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "pushRelay", directReady: false });
    expect((await f.config()).registeredDevices[0]?.route).toBe("pushRelay");
    await f.config({ contentPreview: "none" });
    expect(await f.dispatch()).toMatchObject({ status: "delivered" });
    expect(f.direct.send).toHaveBeenCalledTimes(1);
    expect(f.relay.send).toHaveBeenCalledTimes(2);
    await f.register("phone", relayRegistration("phone", { apnsToken: apnsToken(190), pushRelay: testGrant("phone", 2) }));
    expect(await f.dispatch()).toMatchObject({ status: "delivered" });
    expect(f.direct.send).toHaveBeenCalledTimes(2);
    expect(f.relay.send).toHaveBeenCalledTimes(2);
    reject();
    await f.dispatch();
    await f.dispatch();
    expect(f.direct.send).toHaveBeenCalledTimes(3);
    expect(f.relay.send).toHaveBeenCalledTimes(4);
    await f.config(nativeCredentials());
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "direct", directReady: true });
    await f.dispatch();
    expect(f.direct.send).toHaveBeenCalledTimes(4);
    expect(f.relay.send).toHaveBeenCalledTimes(4);
  });

  it.each([
    { status: 403, reason: "InvalidProviderToken", configError: "InvalidProviderToken" },
    { status: 403, reason: "ExpiredProviderToken", configError: "ExpiredProviderToken" },
    { status: 403, reason: "MissingProviderToken", configError: "MissingProviderToken" },
    { status: undefined, reason: "ProviderCircuitOpen", configError: undefined },
  ])("falls back from direct to ready pushRelay on $reason and restores direct after credentials update or cooldown", async ({ status, reason, configError }) => {
    const f = await nativeHarness();
    await f.config({ ...nativeCredentials(), pushRelayEnabled: true });
    await f.register("phone");
    f.direct.send.mockResolvedValueOnce({ ok: false, ...(status !== undefined ? { status } : {}), reason });
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(f.direct.send).toHaveBeenCalledTimes(1);
    expect(f.relay.send).toHaveBeenCalledTimes(1);
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "pushRelay", directReady: false });
    expect((await f.config()).registeredDevices[0]?.route).toBe("pushRelay");
    expect((await f.config()).lastConfigError).toBe(configError);
    await f.config({ contentPreview: "none" });
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(f.direct.send).toHaveBeenCalledTimes(1);
    expect(f.relay.send).toHaveBeenCalledTimes(2);
    f.clock.now += 60_001;
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(f.direct.send).toHaveBeenCalledTimes(2);
    expect(f.relay.send).toHaveBeenCalledTimes(2);
    expect((await f.config()).lastConfigError).toBeUndefined();
    f.direct.send.mockResolvedValueOnce({ ok: false, ...(status !== undefined ? { status } : {}), reason });
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(f.relay.send).toHaveBeenCalledTimes(3);
    await f.config(nativeCredentials());
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "direct", directReady: true });
    expect(await f.dispatch()).toMatchObject({ status: "delivered", deliveredCount: 1 });
    expect(f.direct.send).toHaveBeenCalledTimes(4);
    expect(f.relay.send).toHaveBeenCalledTimes(3);
  });

  it("does not fall back on direct InvalidProviderToken when pushRelay is disabled or ungranted", async () => {
    const f = await nativeHarness();
    await f.config(nativeCredentials());
    await f.register("phone", nativeRegistration("phone"));
    f.direct.send.mockResolvedValueOnce({ ok: false, status: 403, reason: "InvalidProviderToken" });
    expect(await f.dispatch()).toMatchObject({ status: "all_failed", failedCount: 1 });
    expect(f.relay.send).not.toHaveBeenCalled();
    expect((await f.config()).lastConfigError).toBe("InvalidProviderToken");
  });

  it.each([
    [401, "invalid_relay_token"],
    [401, "relay_token_expired"],
    [401, "relay_token_revoked"],
    [403, "sandbox_disabled"],
  ] as const)(
    "invalidates the phone grant on %i %s so the mirrored Watch receives the next alert", async (status, reason) => {
      const f = await nativeHarness(), grant = testGrant("phone", 1, nativeEpoch + 60 * dayMs);
      const key = testKey("phone", reason === "relay_token_revoked" ? 2 : 1);
      await f.config({ pushRelayEnabled: true });
      await f.register("phone", relayRegistration("phone", { pushRelay: grant }));
      await f.register("watch");
      const sent = Promise.withResolvers<void>(), receipt = Promise.withResolvers<ApnsRelaySendResult>();
      f.relay.send.mockImplementationOnce(() => { sent.resolve(); return receipt.promise; });
      const pending = f.dispatch();
      await sent.promise;
      if (reason === "relay_token_expired") f.clock.now = grant.expiresAt;
      else await f.register("phone", relayRegistration("phone", { pushRelay: grant, e2ee: key }));
      receipt.resolve({ ok: false, status, reason });
      expect(await pending).toMatchObject({ status: "all_failed", failedCount: 1 });
      expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({
        activeRoute: "none", deviceRegistered: true, lastErrorCode: reason, lastErrorAt: f.clock.now, e2eeStatus: "ready", e2ee: { kid: key.kid } });
      expect(f.runtime.store.getDevice("phone")?.pushRelay).toBeUndefined();
      expect(f.runtime.getDeviceRouteLabel("phone")).toBe("pending");
      expect(await f.dispatch()).toMatchObject({ deliveredCount: 1 });
      expect(f.relayRequests().map(r => r.relayToken === testGrant("phone").relayToken)).toEqual([true, false]);
      expect(f.relayRequests()[1]!.relayToken === testGrant("watch").relayToken).toBe(true);
    });

  it("keeps the direct route and its delivery diagnostics when a previous relay request returns 401", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    f.relay.send.mockImplementationOnce(async () => {
      await f.config(nativeCredentials());
      expect(await f.dispatch()).toMatchObject({ deliveredCount: 1 });
      return { ok: false, status: 401, reason: "invalid_relay_token" };
    });
    expect(await f.dispatch()).toMatchObject({ failedCount: 1 });
    expect(f.runtime.getDeviceRouteLabel("phone")).toBe("direct");
    expect(f.runtime.store.getDeviceState("phone")).toMatchObject({ lastSuccessAt: f.clock.now, lastErrorCode: undefined });
  });

  it("counts consecutive definitive relay bad-token replies and clears only the grant after two concurrent failures", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    for (const interruption of [{ ok: true, status: 200 }, { ok: false, status: 401, reason: "other_failure" },
      { ok: false, status: 403, reason: "InvalidProviderToken" },
      ...[badToken, { ok: false, status: 401, reason: "invalid_relay_token" }, { ok: false, status: 403, reason: "sandbox_disabled" },
        { ok: false, status: 410, reason: "Unregistered" }]
        .map(receipt => ({ ...receipt, uncertain: true }))]) {
      f.relay.send.mockResolvedValueOnce(badToken).mockResolvedValueOnce(interruption);
      await f.dispatch();
      expect(f.runtime.store.getDeviceState("phone")).toMatchObject({ consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
      await f.dispatch();
      expect(f.runtime.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(0);
      expect(f.runtime.getDeviceRouteLabel("phone")).toBe("pushRelay");
    }
    const bothSent = Promise.withResolvers<void>(), receipt = Promise.withResolvers<ApnsRelaySendResult>();
    let writes = 0;
    f.relay.send.mockImplementation(() => { if (++writes === 2) bothSent.resolve(); return receipt.promise; });
    const sending = Promise.all([f.dispatch(), f.dispatch()]);
    await bothSent.promise;
    receipt.resolve(badToken);
    expect((await sending).map(summary => summary.status)).toEqual(["all_failed", "all_failed"]);
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({
      activeRoute: "none", deviceRegistered: true, e2eeStatus: "ready", lastErrorCode: "BadDeviceToken" });
  });

  it.each(["direct", "pushRelay"] as const)("starts the bad-token streak over when switching away from %s", async first => {
    const f = await nativeHarness();
    await f.config({ ...nativeCredentials(), keyScope: "sandbox", pushRelayEnabled: true, enabled: first === "direct" });
    await f.register("phone");
    f.direct.send.mockResolvedValue(badToken);
    f.relay.send.mockResolvedValue(badToken);
    await f.dispatch();
    await f.config({ enabled: first !== "direct" });
    await f.dispatch();
    expect(f.direct.send).toHaveBeenCalledOnce();
    expect(f.relay.send).toHaveBeenCalledOnce();
    expect(f.runtime.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(1);
    expect(f.runtime.store.getDevice("phone")?.pushRelay).toBeDefined();
  });

  it.each([badToken, { ok: true, status: 200 }, { ok: false, status: 401, reason: "relay_token_revoked" },
    { ok: false, status: 410, reason: "Unregistered", timestamp: nativeEpoch + dayMs }])(
    "preserves a same-token extension and its new diagnostics after a delayed $status", async oldReceipt => {
      const f = await nativeHarness(), grant = testGrant("phone");
      await f.config({ pushRelayEnabled: true });
      await f.register("phone");
      const sent = Promise.withResolvers<void>(), receipt = Promise.withResolvers<ApnsRelaySendResult>();
      f.relay.send.mockResolvedValueOnce(badToken).mockImplementationOnce(() => { sent.resolve(); return receipt.promise; });
      await f.dispatch();
      const pending = f.dispatch();
      await sent.promise;
      const extension = oldReceipt.status === 401 ? { grantGeneration: 2 } : { expiresAt: grant.expiresAt + dayMs };
      await f.register("phone", relayRegistration("phone", { pushRelay: { ...grant, ...extension } }));
      expect(f.runtime.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(0);
      f.relay.send.mockResolvedValueOnce(badToken);
      await f.dispatch();
      receipt.resolve(oldReceipt);
      await pending;
      expect(f.runtime.getDeviceRouteLabel("phone")).toBe("pushRelay");
      expect(f.runtime.store.getDeviceState("phone")).toMatchObject({ consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
    });

  it.each(["before", "after"] as const)("fences a grant renewal %s the old 410 removal commits", async when => {
    const f = await nativeHarness(), store = f.runtime.store;
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    const remove = store.clearDevicePushRelay.bind(store), grant = testGrant("phone");
    const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    vi.spyOn(store, "clearDevicePushRelay").mockImplementationOnce(async (...args) => {
      const removed = when === "after" ? await remove(...args) : undefined;
      paused.resolve();
      await resume.promise;
      return removed ?? remove(...args);
    });
    f.relay.send.mockResolvedValueOnce({ ok: false, status: 410, reason: "Unregistered", timestamp: nativeEpoch + dayMs });
    const pending = f.dispatch();
    await paused.promise;
    await f.register("phone", relayRegistration("phone", { pushRelay: { ...grant, grantGeneration: 2 } }));
    f.relay.send.mockResolvedValueOnce(badToken);
    await f.dispatch();
    resume.resolve();
    await pending;
    expect(f.runtime.getDeviceRouteLabel("phone")).toBe("pushRelay");
    expect(store.getDeviceState("phone")).toMatchObject({ consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken" });
  });

  it("preserves the definitive 401 diagnostic when grant removal is queued behind registration of the identical grant", async () => {
    const f = await nativeHarness(), store = f.runtime.store;
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    const busy = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), queued = Promise.withResolvers<void>();
    const save = f.relayStore.saveDevicePushKey.bind(f.relayStore), remove = store.clearDevicePushRelay.bind(store);
    vi.spyOn(f.relayStore, "saveDevicePushKey").mockImplementationOnce(async (...args) => {
      busy.resolve(); await resume.promise; return save(...args);
    });
    const registration = f.register("phone");
    await busy.promise;
    vi.spyOn(store, "clearDevicePushRelay").mockImplementationOnce((...args) => { queued.resolve(); return remove(...args); });
    f.relay.send.mockResolvedValueOnce({ ok: false, status: 401, reason: "relay_token_revoked" });
    const sending = f.dispatch();
    await queued.promise;
    resume.resolve();
    await Promise.all([registration, sending]);
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "none", lastErrorCode: "relay_token_revoked" });
  });

  it.each([
    { cause: "an older timestamp", register: false, generation: 1, timestamp: nativeEpoch - 1 },
    { cause: "a newer confirmation", register: true, generation: 1, timestamp: nativeEpoch },
    { cause: "a replacement grant", register: true, generation: 2, timestamp: nativeEpoch + 10 },
    { cause: "a newer confirmation and no timestamp", register: true, generation: 1, timestamp: undefined },
  ])("retains its relay binding after a delayed 410 with $cause", async ({ register, generation, timestamp }) => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<ApnsRelaySendResult>();
    f.relay.send.mockImplementationOnce(async () => { started.resolve(); return response.promise; });
    const pending = f.dispatch();
    await Promise.race([started.promise, pending.then(() => { throw new Error("Expected an in-flight relay request"); })]);
    f.clock.now += 10;
    const grant = testGrant("phone", generation);
    if (register) await f.register("phone", relayRegistration("phone", { pushRelay: grant }));
    response.resolve({ ok: false, status: 410, reason: "Unregistered", ...(timestamp !== undefined && { timestamp }) });
    await pending;
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "pushRelay", deviceRegistered: true });
    expect(await f.dispatch()).toMatchObject({ status: "delivered" });
    expect(f.relayRequests().at(-1)!.relayToken === grant.relayToken).toBe(true);
  });

  it.each([
    { reason: "Unregistered", timestamp: nativeEpoch }, { reason: "Unregistered", timestamp: undefined },
    { reason: "ExpiredToken", timestamp: nativeEpoch },
  ])("clears only the matched relay grant for a current 410 $reason with timestamp $timestamp", async ({ reason, timestamp }) => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    await f.register("phone");
    if (reason === "ExpiredToken") {
      const write = f.runtime.store.updateDeviceState.bind(f.runtime.store);
      vi.spyOn(f.runtime.store, "updateDeviceState").mockImplementation((id, state) => {
        if (state.lastErrorAt !== undefined) throw new Error("read-only diagnostics");
        return write(id, state);
      });
    }
    f.relay.send.mockResolvedValueOnce({ ok: false, status: 410, reason, ...(timestamp !== undefined && { timestamp }) });
    expect(await f.dispatch()).toMatchObject({ status: "all_failed", failedCount: 1 });
    expect(await f.success("phone", "status", "GET", {}, true)).toMatchObject({ activeRoute: "none", deviceRegistered: true, e2eeStatus: "ready" });
    expect(await f.dispatch()).toMatchObject({ status: "no_ready_device", attemptedCount: 0 });
    expect(f.relay.send).toHaveBeenCalledTimes(1);
    await f.config(nativeCredentials());
    await f.dispatch();
    expect(f.direct.send.mock.calls[0]?.[1].token === nativeRegistration("phone").apnsToken).toBe(true);
    await f.config({ enabled: false });
    expect(await f.register("phone", relayRegistration("phone", { pushRelay: testGrant("phone", 2) }))).toMatchObject({ activeRoute: "pushRelay" });
    await f.dispatch();
    expect(f.relayRequests().at(-1)!.relayToken === testGrant("phone", 2).relayToken).toBe(true);
  });

  it("sends a throttled encrypted renewal hint at the inclusive 14-day boundary", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    const expiresAt = nativeEpoch + 14 * dayMs + 1;
    await f.register("phone", relayRegistration("phone", { pushRelay: testGrant("phone", 1, expiresAt) }));
    const background = () => f.relayRequests().filter(request => request.pushType === "e2ee_background");
    await f.dispatch();
    await f.runtime.renewExpiringDevices();
    expect(background()).toHaveLength(0);
    f.clock.now++;
    await f.dispatch();
    await vi.waitFor(() => expect(background()).toHaveLength(1));
    f.clock.now += 1_000;
    await f.dispatch();
    await f.runtime.renewExpiringDevices();
    expect(background()).toHaveLength(1);
    const hint = background()[0]!;
    expect(openRelayPayload(hint, testKey("phone"))).toEqual({ kind: "sync_hint", renewRelayToken: true });
    expect(buildRelayOuterApnsPayload(hint, hint.enc).aps).toEqual({ "content-available": 1 });
    expect(JSON.stringify(hint)).not.toContain("renewRelayToken");
    f.clock.now += dayMs;
    await f.runtime.renewExpiringDevices();
    expect(background()).toHaveLength(2);
    expect(openRelayPayload(background()[1]!, testKey("phone"))).toEqual({ kind: "sync_hint", renewRelayToken: true });
    f.clock.now = expiresAt;
    await f.runtime.renewExpiringDevices();
    expect(await f.dispatch()).toMatchObject({ status: "no_ready_device", attemptedCount: 0 });
    expect(background()).toHaveLength(2);
    expect(f.relayRequests().filter(r => r.pushType === "e2ee_alert")).toHaveLength(3);
  });

  it("encrypts companion read cursors with the receiving device key and suppresses the group's already-read alert", async () => {
    const f = await nativeHarness();
    await f.config({ pushRelayEnabled: true });
    for (const id of mobileNames) await f.register(id);
    const topicId = "private-read-cursor";
    const read = f.presence.report("phone", { topicReadAt: { [topicId]: f.clock.now } });
    await f.runtime.onTopicsRead("phone", read.advancedTopicIds);
    const hints = f.relayRequests();
    expect(hints).toHaveLength(1);
    const hint = hints[0]!;
    expect(hint).toMatchObject({ pushType: "e2ee_background", relayToken: testGrant("watch").relayToken });
    expect(openRelayPayload(hint, testKey("watch"))).toEqual({ kind: "sync_hint", clearedTopicId: topicId });
    expect(() => openRelayPayload(hint, testKey("phone"))).toThrow();
    expect(JSON.stringify(hint)).not.toContain(topicId);
    const repeated = f.presence.report("phone", { topicReadAt: { [topicId]: f.clock.now } });
    await f.runtime.onTopicsRead("phone", repeated.advancedTopicIds);
    expect(await f.dispatch({ destination: { kind: "topic", hubId: nativeHubId, topicId } })).toMatchObject({ deliveredCount: 1 });
    const sent = f.relayRequests();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ pushType: "e2ee_alert", relayToken: testGrant("tablet").relayToken });
  });

  it("sends an actionable renewal after unlock when the grant expires sooner than the throttle interval", async () => {
    const initial = await nativeHarness();
    await initial.config({ pushRelayEnabled: true });
    const grant = testGrant("phone", 1, nativeEpoch + 3_600_000);
    await initial.register("phone", relayRegistration("phone", { pushRelay: grant }));
    initial.runtime.close();
    const f = await nativeHarness({ stateDir: initial.stateDir, locked: true });
    await f.runtime.renewExpiringDevices();
    expect(f.relay.send).not.toHaveBeenCalled();
    await f.dispatch();
    await f.runtime.renewExpiringDevices();
    expect(f.relayRequests().map(wire => wire.pushType)).toEqual(["e2ee_alert"]);
    f.clock.now += 60_000;
    f.keyStore.locked = false;
    await f.runtime.reloadFromDisk();
    await f.runtime.renewExpiringDevices();
    const sent = f.relayRequests();
    expect(sent.map(wire => wire.pushType)).toEqual(["e2ee_alert", "e2ee_background"]);
    expect(openRelayPayload(sent[1]!, testKey("phone"))).toEqual({ kind: "sync_hint", renewRelayToken: true });
  });
});

async function arbitrationHarness(fallbackSoftTimeoutMs?: number) {
  const f = await nativeHarness();
  const now = () => f.clock.now;
  let handover = false;
  const store = new PushChannelsStore({ stateDir: f.stateDir, connectionManager: f.connectionManager, now });
  const request = vi.fn<PushChannelOutboundRequester>(async () => ({ ok: true, status: 200, bodyText: "" }));
  const channelsRuntime = new PushChannelsRuntime({ store, requester: request, privacy: f.privacy, now,
    getGlobalContentPreview: () => f.runtime.store.getContentPreview(), getHubName: () => "Studio",
    redact: f.connectionManager.redact, isHandoverBarrierActive: () => handover });
  nativeCleanups.push(() => channelsRuntime.close());
  await channelsRuntime.ready;
  for (const triggerMode of ["always_offline", "fallback_when_no_apns"] as const) {
    await store.createChannel({ type: "webhook", url: "https://receiver.test/" + triggerMode, triggerMode });
  }
  const unsubscribe = vi.fn();
  let events!: Parameters<PushCoordinatorOptions["subscribe"]>[0];
  const coordinator = new PushCoordinator({ apnsRuntime: f.runtime, channelsRuntime, privacyTracker: f.privacy,
    subscribe: handler => { events = handler; return unsubscribe; }, now, fallbackSoftTimeoutMs,
    isHandoverBarrierActive: () => handover, broadcastPushConfigUpdated: vi.fn() });
  nativeCleanups.push(() => coordinator.close());
  const fire = (eventId: string, extra: Partial<PushAlertInput> = {}) => coordinator.dispatchAlert({
    eventId, collapseId: notificationCollapseId("hub", eventId), createdAt: now(), category: "reply_completed",
    destination: { kind: "topic", hubId: nativeHubId, topicId: "build" }, title: "Build", summary: "Build is ready", ...extra,
  });
  return { ...f, channelsRuntime, coordinator, events, request, unsubscribe, fire,
    setHandover: () => { handover = true; },
    modes: () => request.mock.calls.map(([req]) => new URL(req.url).pathname.slice(1)) };
}

describe("Hub alert arbitration", () => {
  const parallel = "always_offline", fallback = "fallback_when_no_apns";

  it.each(["no registration", "no route", "interconnection disabled"])("sends both external modes immediately with %s", async scenario => {
    const h = await arbitrationHarness();
    if (scenario !== "no registration") await h.register("phone", nativeRegistration("phone"));
    if (scenario === "interconnection disabled") {
      await h.config(nativeCredentials());
      h.devices.enabled = false;
    }
    vi.useFakeTimers();
    try {
      expect(await h.fire("no-ready")).toMatchObject({ status: "no_ready_device", attemptedCount: 0 });
      expect(h.modes().sort()).toEqual([parallel, fallback].sort());
      expect(h.direct.send).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("keeps fallback silent after delivery, muting, read, expiration, or duplicate publication", async () => {
    const h = await arbitrationHarness();
    await h.config({ pushRelayEnabled: true });
    await h.register("phone");
    expect(await h.fire("successful", { dedupeKey: "release.42" })).toMatchObject({ status: "delivered" });
    expect(await h.fire("replayed", { dedupeKey: "release.42" })).toMatchObject({ reason: "duplicate" });
    expect(await h.fire("successful")).toMatchObject({ reason: "duplicate" });
    expect(h.modes()).toEqual([parallel]);
    await h.register("phone", nativeRegistration("phone", { mutedCategories: ["reply_completed"] }));
    expect(await h.fire("muted")).toMatchObject({ status: "suppressed", reason: "muted" });
    await h.register("phone", nativeRegistration("phone", { mutedCategories: [] }));
    h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
    expect(await h.fire("read")).toMatchObject({ status: "suppressed", reason: "read" });
    expect(await h.fire("expired", { createdAt: h.clock.now - 300_001 })).toMatchObject({ reason: "expired" });
    expect(h.modes()).toEqual([parallel, parallel, parallel]);
    expect(h.relay.send).toHaveBeenCalledTimes(1);
  });

  it("also suppresses parallel channels for an active mobile without a push registration", async () => {
    const h = await arbitrationHarness();
    await h.config(nativeCredentials());
    await h.register("phone", nativeRegistration("phone"));
    h.presence.report("tablet", { presence: "foreground" });
    expect(await h.fire("foreground")).toMatchObject({ reason: "foreground" });
    expect(h.modes()).toEqual([]);
    expect(h.direct.send).not.toHaveBeenCalled();
    expect(await h.fire("urgent", { breakthrough: true })).toMatchObject({ status: "delivered" });
    expect(h.modes()).toEqual([]);
    expect(h.direct.send).toHaveBeenCalledTimes(1);
  });

  it.each(["offline", "foreground", "read", "handover", "expired"] as const)(
    "rechecks eligibility once after a definitive failure when the client becomes %s", async state => {
      const h = await arbitrationHarness();
      await h.config({ pushRelayEnabled: true });
      await h.register("phone");
      const started = Promise.withResolvers<void>(), reply = Promise.withResolvers<ApnsRelaySendResult>();
      h.relay.send.mockImplementationOnce(() => { started.resolve(); return reply.promise; });
      const sending = h.fire("retry");
      await started.promise;
      if (state === "foreground") h.presence.report("phone", { presence: "foreground" });
      if (state === "read") h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
      if (state === "handover") h.setHandover();
      if (state === "expired") h.clock.now += 300_001;
      reply.resolve({ ok: false, status: 403, reason: "RelayRejected" });
      expect(await sending).toMatchObject({ status: "all_failed", attemptedCount: 1, failedCount: 1 });
      expect(h.modes()).toEqual(state === "offline" ? [parallel, fallback] : [parallel]);
    });

  it("does not compensate an uncertain receipt after a relay write", async () => {
    const h = await arbitrationHarness();
    await h.config({ pushRelayEnabled: true });
    await h.register("phone");
    h.relay.send.mockResolvedValueOnce({ ok: false, reason: "RelayRequestTimeout", uncertain: true });
    expect(await h.fire("lost-receipt")).toMatchObject({ status: "unknown", unknownCount: 1 });
    expect(h.modes()).toEqual([parallel]);
  });

  it("rechecks the actual recipient's read cursor even after a 410 removed its registration", async () => {
    const h = await arbitrationHarness();
    await h.config(nativeCredentials());
    await h.register("phone", nativeRegistration("phone"));
    const started = Promise.withResolvers<void>(), receipt = Promise.withResolvers<ApnsSendResult>();
    h.direct.send.mockImplementationOnce(() => { started.resolve(); return receipt.promise; });
    const sending = h.fire("removed-while-reading");
    await started.promise;
    h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
    receipt.resolve({ ok: false, status: 410, reason: "Unregistered", timestamp: h.clock.now });
    expect(await sending).toMatchObject({ status: "all_failed", failedCount: 1 });
    expect(h.runtime.store.getDevice("phone")).toBeUndefined();
    expect(h.modes()).toEqual([parallel]);
  });

  it.each(["direct", "pushRelay"] as const)("preserves the %s delivery receipt when diagnostics cannot be written", async route => {
    const h = await arbitrationHarness();
    await h.config(route === "direct" ? nativeCredentials() : { pushRelayEnabled: true });
    await h.register("phone", route === "direct" ? nativeRegistration("phone") : relayRegistration("phone"));
    const write = h.runtime.store.updateDeviceState.bind(h.runtime.store);
    vi.spyOn(h.runtime.store, "updateDeviceState").mockImplementation((id, state) => {
      if (state.lastSuccessAt !== undefined || state.lastErrorAt !== undefined) throw new Error("diagnostic storage unavailable");
      return write(id, state);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await h.fire("received")).toMatchObject({ status: "delivered", deliveredCount: 1 });
      h.direct.send.mockResolvedValue({ ok: false, reason: "ApnsRequestTimeout" });
      h.relay.send.mockResolvedValue({ ok: false, reason: "RelayRequestTimeout", uncertain: true });
      expect(await h.fire("unconfirmed")).toMatchObject({ status: "unknown", unknownCount: 1 });
      expect(h.modes()).toEqual([parallel, parallel]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); }
  });

  it.each(["all pending", "already delivered", "already unknown", "became foreground", "became read", "closed"] as const)(
    "handles the fallback deadline with %s and a late final failure", async state => {
      const h = await arbitrationHarness(25);
      await h.config({ pushRelayEnabled: true });
      await h.register("phone");
      if (state === "already delivered" || state === "already unknown") await h.register("tablet");
      const started = Promise.withResolvers<void>(), last = Promise.withResolvers<ApnsRelaySendResult>();
      h.relay.send.mockImplementation(input => {
        if (input.request.relayToken === testGrant("phone").relayToken) { started.resolve(); return last.promise; }
        return Promise.resolve(state === "already delivered" ? { ok: true, status: 200 }
          : { ok: false, reason: "RelayConnectionClosed", uncertain: true });
      });
      vi.useFakeTimers();
      try {
        const sending = h.fire("slow");
        await started.promise;
        await vi.advanceTimersByTimeAsync(24);
        expect(h.modes()).toEqual([parallel]);
        if (state === "became foreground") h.presence.report("phone", { presence: "foreground" });
        if (state === "became read") h.presence.report("phone", { topicReadAt: { build: h.clock.now } });
        if (state === "closed") h.coordinator.close();
        await vi.advanceTimersByTimeAsync(1);
        const expected = state === "all pending" ? [parallel, fallback] : [parallel];
        expect(h.modes()).toEqual(expected);
        last.resolve({ ok: false, status: 503, reason: "RelayRejected" });
        await sending;
        expect(h.modes()).toEqual(expected);
        if (state === "closed") expect(h.unsubscribe).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); }
    });

  it("publishes task transitions and proactive topics once and keeps activity updates and read hints native", async () => {
    const h = await arbitrationHarness();
    await h.config({ ...nativeCredentials(), keyScope: "sandbox", pushRelayEnabled: true });
    await h.register("phone", nativeRegistration("phone", { supportsLiveActivities: true, pushToStartToken: apnsToken(17) }));
    await h.register("watch", nativeRegistration("watch"));
    await h.register("tablet", relayRegistration("tablet", { environment: "production" }));
    const dispatch = vi.spyOn(h.coordinator, "dispatchAlert");
    const topic = { id: "initiative", origin: "proactive" as const, title: "Check in", conversationId: 9,
      createdAt: h.clock.now, updatedAt: h.clock.now };
    h.events.onTopics([topic]);
    h.events.onTopics([topic]);
    const ticket = { id: "ship".repeat(24), title: "Ship", role: "worker", roleLabel: "Worker", status: "blocked" as const,
      envId: "local", workspaceDir: "/work", createdAt: h.clock.now, updatedAt: h.clock.now };
    h.events.onTicketDelta({ upsert: [ticket], removed: [] });
    await Promise.all(dispatch.mock.results.map(result => result.value));
    expect(h.direct.send.mock.calls.some(([, req]) => "event" in req.payload.aps && req.payload.aps.event === "start")).toBe(true);
    await h.success("phone", "live-activity", "POST", { ticketId: ticket.id, activityId: "indicator",
      pushToken: apnsToken(18), environment: "sandbox" });
    h.events.onTicketDelta({ upsert: [{ ...ticket, status: "running", updatedAt: ++h.clock.now }], removed: [] });
    h.events.onTicketDelta({ upsert: [{ ...ticket, status: "blocked", updatedAt: ++h.clock.now }], removed: [] });
    await Promise.all(dispatch.mock.results.map(result => result.value));
    h.events.onTicketDelta({ upsert: [{ ...ticket, status: "failed", updatedAt: ++h.clock.now }], removed: [] });
    await Promise.all(dispatch.mock.results.map(result => result.value));
    const report = h.presence.report("phone", { topicReadAt: { initiative: h.clock.now } });
    await h.runtime.onTopicsRead("phone", report.advancedTopicIds);
    const categories = ["proactive_topic", "ticket_attention", "ticket_attention", "ticket_failed"];
    expect(dispatch.mock.calls.map(([input]) => input.category)).toEqual(categories);
    expect(h.request.mock.calls.map(([req]) => JSON.parse(req.body).event)).toEqual(categories);
    const key = testKey("tablet"), blocked = expectedBlindId("blocked", ticket.id, key);
    expect(h.relayRequests().filter(wire => wire.pushType === "e2ee_alert").map(wire => wire.collapseIdHash).sort())
      .toEqual([expectedBlindId("hub", "proactive." + topic.id, key), blocked, blocked,
        expectedBlindId("hub", "failed." + ticket.id + "." + h.clock.now, key)].sort());
    expect(h.direct.send.mock.calls.some(([, req]) => "kulo" in req.payload && req.payload.kulo.kind === "sync_hint")).toBe(true);
  });

  it("captures private root publications before asynchronous fallback and restores full previews on the next turn", async () => {
    const h = await arbitrationHarness();
    await h.config({ contentPreview: "full" });
    const dispatch = vi.spyOn(h.coordinator, "dispatchAlert");
    const live = { activeTools: [], busy: false, queuedCount: 0 };
    const tool = { id: 10, role: "assistant" as const, text: "Recorded", toolCalls: [{ name: "kulo_health_write", id: "c", argsSummary: "" }] };
    h.events.onTopics([{ id: "root", title: "Health", conversationId: 1, createdAt: h.clock.now, updatedAt: h.clock.now }]);
    h.events.onTopicView("root", [tool], live);
    h.events.onNotification({ id: "private-first", kind: "assistant_alert", topicId: "root", summary: "Value 55.6", createdAt: h.clock.now });
    h.events.onTopicView("root", [tool, { id: 11, role: "user", text: "Review the build" }], live);
    h.events.onNotification({ id: "public-second", kind: "reply_completed", topicId: "root", summary: "Build completed", createdAt: h.clock.now });
    await Promise.all(dispatch.mock.results.map(result => result.value));
    const bodies = h.request.mock.calls.map(([req]) => JSON.parse(req.body));
    expect(bodies.filter(body => body.event === "assistant_alert").map(body => body.contentPreview)).toEqual(["none", "none"]);
    expect(JSON.stringify(bodies)).not.toContain("55.6");
    expect(bodies.filter(body => body.event === "reply_completed").map(body => body.body)).toEqual(["Build completed", "Build completed"]);
    expect(h.privacy.isTopicPrivate("root")).toBe(false);
  });

  it("retains named health topics and running tickets from a private root turn across restart", async () => {
    const h = await arbitrationHarness();
    h.presence.report("phone", { presence: "foreground" });
    const live = { activeTools: [], busy: false, queuedCount: 0 };
    const ongoing = { id: "older-task", title: "Review", role: "worker", roleLabel: "Worker", status: "running" as const,
      envId: "local", workspaceDir: "/work", createdAt: h.clock.now, updatedAt: h.clock.now };
    h.events.onTicketDelta({ upsert: [ongoing], removed: [] });
    h.events.onTopics([{ id: "measurements", title: "hr_recovery_1m_bpm", conversationId: 2, createdAt: h.clock.now, updatedAt: h.clock.now }]);
    h.events.onTopicView("root", [{ id: 1, role: "assistant", text: "", toolCalls: [{ name: "kulo_health_write", id: "h", argsSummary: "" }] }], live);
    h.events.onTicketDelta({ upsert: [{ ...ongoing, status: "blocked" }, { ...ongoing, id: "previous-turn" }], removed: [] });
    h.events.onTopicView("root", [{ id: 2, role: "user", text: "Review the release" }], live);
    const restored = new PushPrivacyTracker({ stateDir: h.stateDir });
    expect(restored.isTopicPrivate("measurements")).toBe(true);
    expect(restored.isTicketPrivate("previous-turn")).toBe(true);
    expect(restored.isTicketPrivate("older-task")).toBe(false);
    expect(restored.isTopicPrivate("root")).toBe(false);
    expect(h.request).not.toHaveBeenCalled();
  });
});
