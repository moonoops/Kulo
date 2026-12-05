import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  ApnsPushConfigViewSchema, KULO_OFFICIAL_PUSH_RELAY_ORIGIN, MOBILE_HUB_CAPABILITIES,
  MobilePushRegisterRequestSchema, PushE2eeInnerPayloadSchema,
  type ApnsPushConfigView, type ApnsTestPushResponse, type HubToClientMessage, type MobileInvitation,
  type MobileInvitationData, type MobilePairingProfile, type MobilePushE2eeRegistration,
  type MobilePushRegisterResponse, type MobilePushRelayRegistration, type MobilePushStatusView,
  type PushRelaySendRequest,
} from "@kulo/protocol";
import { openTestHub } from "./helpers/secure-hub.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { startKuloHubServer } from "../packages/hub/src/server.js";
import { ApnsRelaySender } from "../packages/hub/src/apns-relay-sender.js";
import { ApnsStore } from "../packages/hub/src/apns-store.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { ConnectionVaultError } from "../packages/hub/src/connection-vault-errors.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { SecureCredentialStore } from "../packages/hub/src/secure-provider-credentials.js";
import { MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { handleApnsRoutes } from "../packages/hub/src/http/apns-routes.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";

const registration = MobilePushRegisterRequestSchema.parse(JSON.parse(
  fs.readFileSync(new URL("../packages/protocol/fixtures/apns-register.json", import.meta.url), "utf8"),
));
const cleanups: Array<() => void | Promise<void>> = [];

function relayGrant(tag: string, grantGeneration = 1, expiresAt = Date.now() + 90 * 86_400_000): MobilePushRelayRegistration {
  return {
    origin: KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
    relayToken: "kpr1.routes." + createHash("sha384").update(tag + "/" + grantGeneration).digest("base64url"),
    grantGeneration,
    expiresAt,
  };
}
function relayKey(tag: string, keyVersion = 1): MobilePushE2eeRegistration {
  return {
    kid: "kid-" + tag + "-" + keyVersion,
    keyVersion,
    pushKeyB64Url: createHash("sha256").update("push-key/" + tag + "/" + keyVersion).digest("base64url"),
  };
}
function openInner(request: PushRelaySendRequest, key: MobilePushE2eeRegistration) {
  const enc = request.enc!;
  const sealed = Buffer.from(enc.ct, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key.pushKeyB64Url, "base64url"), Buffer.from(enc.iv, "base64url"));
  decipher.setAAD(Buffer.from(["kulo.push.e2ee.v1", enc.kid, String(enc.kv), request.notificationId, request.collapseIdHash].join("\0")));
  decipher.setAuthTag(sealed.subarray(-16));
  return PushE2eeInnerPayloadSchema.parse(JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString("utf8")));
}

afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-apns-routes-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function testVault(stateDir: string, getError: () => ConnectionVaultError["code"] | undefined = () => undefined) {
  function checkKeyStore() {
    const error = getError();
    if (error) throw new ConnectionVaultError(error);
  }
  return new LocalConnectionVault({ stateDir, keyStore: {
    async getOrCreateKey(namespace) { checkKeyStore(); return createHash("sha256").update(namespace).update(stateDir).digest(); },
    async checkAvailability() { checkKeyStore(); },
  } });
}

async function json<T = Record<string, unknown>>(pending: Promise<Response>, expected = 200): Promise<T> {
  const res = await pending;
  expect(res.headers.get("cache-control")).toContain("no-store");
  const data = await res.json() as T & { code?: string };
  expect(res.status, data.code).toBe(expected);
  return data;
}

async function fixture() {
  const stateDir = tempDir();
  const hubId = randomUUID();
  const clientTokens = { desktop: randomUUID(), ssh: randomUUID() };
  fs.writeFileSync(path.join(stateDir, "devices.json"), JSON.stringify({
    version: 1, enabled: true, hubId, devices: Object.entries(clientTokens).map(([id, clientToken]) => ({
      id, name: id, kind: id === "ssh" ? "ssh" : "reverse-ws", rootDir: "", pairedAt: Date.now(), clientToken, envToken: randomUUID(),
    })),
  }), { mode: 0o600 });
  let connectorToken = "";
  const status: MobileConnectorStatus = { hubId, spkiSHA256: "a".repeat(64),
    candidates: [{ route: "lan", origin: "https://192.0.2.10:7789" }],
    tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false } };
  vi.spyOn(MobileConnector.prototype, "ensure").mockResolvedValue(status);
  vi.spyOn(MobileConnector.prototype, "status").mockImplementation(async function(this: MobileConnector) {
    connectorToken = this.token;
    return status;
  });
  const delivered = vi.spyOn(ApnsRelaySender.prototype, "send").mockImplementation(async () => ({ ok: true, status: 200, apnsId: randomUUID() }));
  const hub = await openTestHub({ config: { stateDir, identityDir: path.join(stateDir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN,
    enableLocalEnv: false, memory: { enabled: false } } });
  cleanups.push(() => hub.close());
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  cleanups.push(() => server.close());
  function request(route: string, method = "GET", body?: unknown, token = HUB_TEST_ADMIN_TOKEN, headers: Record<string, string> = {}) {
    return fetch(server.url + route, { method, headers: {
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers,
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  const connectorHeaders = () => ({ "x-kulo-connector": connectorToken, "x-forwarded-proto": "https" });
  const push = (route: string, method = "GET", body?: unknown, token = HUB_TEST_ADMIN_TOKEN, headers?: Record<string, string>) =>
    request("/api/mobile/push/" + route, method, body, token, headers);
  async function pair(name: string, companion?: MobilePairingProfile) {
    const invitation = await json<MobileInvitation>(companion
      ? request("/api/mobile/invitations", "POST", { targetPlatform: "watchos", deviceNameHint: name }, companion.clientToken, connectorHeaders())
      : request("/api/mobile/invitations", "POST", { name }), 201);
    const data = JSON.parse(Buffer.from(new URL(invitation.qrValue).searchParams.get("data")!, "base64url").toString()) as MobileInvitationData;
    return json<MobilePairingProfile>(request("/api/mobile/pair", "POST", {
      invitationId: data.invitationId, invitationToken: data.invitationToken, installationId: randomUUID(), attemptId: randomUUID(),
      deviceName: name, info: { hostname: name, platform: companion ? "watchos" : "ios", arch: "arm64", release: "18", cpu: "", memoryBytes: 0, ips: [] },
    }, "", connectorHeaders()));
  }
  const mobile = (phone: MobilePairingProfile, route: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    push(route, method, body, phone.clientToken, { ...connectorHeaders(), ...headers });
  return { stateDir, hub, hubId, server, request, push, mobile, pair, connectorHeaders, clientTokens, delivered };
}

describe("APNs HTTP routes", () => {
  it("checks authentication before channel trust and rejects query, SSH, cross-site and forwarded credentials", async () => {
    const f = await fixture();
    const phone = await f.pair("Phone");
    for (const token of ["", randomUUID(), phone.envToken]) {
      await json(f.push("status", "GET", undefined, token), 401);
      await json(f.push("register", "POST", registration, token, { "x-real-ip": "192.0.2.2" }), 401);
    }
    expect(await json(f.push("register", "POST", registration, phone.clientToken), 403)).toMatchObject({ code: "mobile_tls_required" });
    await json(f.push("status?token=" + phone.clientToken, "GET", undefined, "", f.connectorHeaders()), 403);
    await json(f.mobile(phone, "status?token=unused"), 403);
    await json(f.mobile(phone, "status", "GET", undefined, { "x-real-ip": "192.0.2.5" }), 403);
    await json(f.mobile(phone, "register", "POST", registration, { "sec-fetch-site": "cross-site" }), 403);
    await json(f.mobile(phone, "test", "POST", {}, { origin: "https://example.test" }), 403);
    for (const method of ["GET", "PUT"]) {
      const body = method === "PUT" ? { pushRelayEnabled: false } : undefined;
      expect(await json(f.mobile(phone, "config", method, body), 403)).toMatchObject({ code: "device_owner_control_required" });
      expect(await json(f.push("config", method, body, f.clientTokens.ssh), 403)).toMatchObject({ code: "device_owner_control_required" });
      await json(f.push("config?token=" + HUB_TEST_ADMIN_TOKEN, method, body, ""), 403);
      await json(f.push("config?token=unused", method, body), 403);
    }
    for (const [route, method, body] of [
      ["status", "GET"], ["test", "POST", {}], ["register", "POST", registration], ["register", "DELETE"],
      ["live-activity", "POST", {}], ["live-activity/ticket", "DELETE"],
    ] as const) {
      await json(f.push(route, method, body, f.clientTokens.ssh, f.connectorHeaders()), 403);
    }
    expect(await json(f.push("config", "GET", undefined, f.clientTokens.desktop))).toMatchObject({ canManageApnsCredentials: true });
    await json(f.push("config", "GET", undefined, HUB_TEST_ADMIN_TOKEN, { "x-forwarded-proto": "https" }), 403);
    await json(f.push("status", "GET", undefined, f.clientTokens.desktop, f.connectorHeaders()), 403);
    await json(f.mobile(phone, "register", "POST", { ...registration, deviceId: "other" }), 400);
    await json(f.mobile(phone, "register", "POST", { ...registration, apnsToken: "short" }), 400);
    await json(f.mobile(phone, "register", "POST", { ...registration, appVersion: "x".repeat(16 * 1024) }), 413);
    await json(f.push("config", "PUT", { contentPreview: "x".repeat(16 * 1024) }), 413);
    await json(f.push("config", "POST", {}), 405);
    await json(f.push("config", "DELETE"), 405);
  });

  it("saves official relay toggle and preview mode, and rejects legacy direct APNs credential fields", async () => {
    const f = await fixture();
    expect(await json(f.push("config"))).toMatchObject({
      canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true,
      pushRelayEnabled: false, relayPolicy: { enabled: false }, registeredDevices: [],
    });
    for (const bad of [
      { enabled: true },
      { keyId: "A123456789", teamId: "B123456789" },
      { privateKeyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" },
      { proxyUrl: "http://proxy.example.test:3128" },
      { contentPreview: "invalid" },
    ]) {
      expect(await json(f.push("config", "PUT", bad), 400)).toMatchObject({ code: "invalid_apns_request" });
    }
    const saved = ApnsPushConfigViewSchema.parse(await json(f.push("config", "PUT", { pushRelayEnabled: true, contentPreview: "full" })));
    expect(saved).toMatchObject({
      pushRelayEnabled: true,
      relayPolicy: { enabled: true, origin: KULO_OFFICIAL_PUSH_RELAY_ORIGIN },
      contentPreview: "full",
      vaultAvailable: true,
    });
    const configPath = path.join(f.stateDir, "apns-config.json");
    const relayPath = path.join(f.stateDir, "push-relay.json");
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(relayPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({ version: 1, contentPreview: "full" });
    expect(JSON.parse(fs.readFileSync(relayPath, "utf8"))).toMatchObject({ version: 1, enabled: true });
    const disabled = ApnsPushConfigViewSchema.parse(await json(f.push("config", "PUT", { pushRelayEnabled: false })));
    expect(disabled).toMatchObject({ pushRelayEnabled: false, relayPolicy: { enabled: false }, contentPreview: "full" });
  });

  it("keeps registrations scoped to the authenticated device, evicts old activities and purges removed phones", async () => {
    const f = await fixture();
    const a = await f.pair("iPhone"), b = await f.pair("iPad");
    await json(f.push("config", "PUT", { pushRelayEnabled: true }));
    const grantA = relayGrant("iphone"), keyA = relayKey("iphone");
    const grantB = relayGrant("ipad"), keyB = relayKey("ipad");
    expect(await json(f.mobile(a, "register", "POST", { ...registration, pushRelay: grantA, e2ee: keyA }, { "x-kulo-push-protocol": "2" })))
      .toMatchObject({ registered: true, deviceId: a.deviceId, apnsConfigured: false, apnsReady: true, activeRoute: "pushRelay" });
    expect(await json(f.mobile(a, "status", "GET", undefined, { "x-kulo-push-protocol": "2" })))
      .toMatchObject({ apnsConfigured: false, apnsReady: true, directReady: false, activeRoute: "pushRelay", deviceRegistered: true });
    expect(await json(f.mobile(b, "status", "GET", undefined, { "x-kulo-push-protocol": "2" }))).toMatchObject({ deviceRegistered: false });
    const same = await json<MobilePushRegisterResponse>(f.mobile(b, "register", "POST", { ...registration, pushRelay: grantB, e2ee: keyB }, { "x-kulo-push-protocol": "2" }));
    expect(same.deviceId).toBe(b.deviceId);
    expect(await json(f.mobile(a, "status"))).toMatchObject({ deviceRegistered: false });
    await json(f.mobile(a, "register", "POST", { ...registration, environment: "production", pushRelay: grantA, e2ee: keyA }, { "x-kulo-push-protocol": "2" }));
    const storePath = path.join(f.stateDir, "apns-devices.json");
    expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
    const pushToken = randomBytes(32).toString("hex");
    for (let i = 0; i < 9; i++) {
      await json(f.mobile(b, "live-activity", "POST", { ticketId: "ticket-" + i, activityId: "activity-" + i, pushToken, environment: "sandbox" }));
    }
    const status = await json<MobilePushStatusView>(f.mobile(b, "status", "GET", undefined, { "x-kulo-push-protocol": "2" }));
    expect(status).toMatchObject({ activeLiveActivityCount: 8, hasPushToStartToken: true, deviceRegistered: true });
    expect(JSON.parse(fs.readFileSync(storePath, "utf8")).devices[b.deviceId].liveActivities).not.toHaveProperty("ticket-0");
    await json(f.mobile(a, "live-activity/ticket-8", "DELETE"));
    expect(await json(f.mobile(b, "status"))).toMatchObject({ activeLiveActivityCount: 8 });
    await json(f.mobile(b, "live-activity/ticket%2D8", "DELETE"));
    await json(f.mobile(b, "live-activity/%2F", "DELETE"), 400);
    expect(await json(f.mobile(b, "status"))).toMatchObject({ activeLiveActivityCount: 7 });
    const view = ApnsPushConfigViewSchema.parse(await json(f.push("config")));
    expect(view.registeredDevices.map(d => d.deviceId).sort()).toEqual([a.deviceId, b.deviceId].sort());
    const summary = view.registeredDevices.find(d => d.deviceId === b.deviceId);
    expect(summary).toMatchObject({ deviceName: "iPad", tokenPrefix: registration.apnsToken.slice(0, 8) + "…", activeLiveActivityCount: 7, route: "pushRelay", e2eeStatus: "ready" });
    for (const secret of [registration.apnsToken, registration.pushToStartToken!, pushToken, grantA.relayToken, grantB.relayToken, keyA.pushKeyB64Url, keyB.pushKeyB64Url]) {
      expect(JSON.stringify([status, view]).includes(secret)).toBe(false);
    }
    await json(f.request("/api/devices/" + b.deviceId, "DELETE", { force: true }));
    expect(Object.keys(JSON.parse(fs.readFileSync(storePath, "utf8")).devices)).toEqual([a.deviceId]);
    await json(f.mobile(b, "status"), 401);
    await json(f.mobile(a, "register", "DELETE"));
    expect(await json(f.mobile(a, "status"))).toMatchObject({ deviceRegistered: false, activeLiveActivityCount: 0, hasPushToStartToken: false });
  });

  it("binds Watch pushes to the authenticated pairing and routes Watch test and read sync hints via official relay", async () => {
    const f = await fixture();
    const phone = await f.pair("iPhone");
    const watch = await f.pair("Apple Watch", phone);
    const baseBundle = "io.kulo.app";
    const watchBundle = baseBundle + ".watchkitapp";
    await json(f.push("config", "PUT", { pushRelayEnabled: true }));
    const phoneGrant = relayGrant("watch-phone"), phoneKey = relayKey("watch-phone");
    const watchGrant = relayGrant("watch-device"), watchKey = relayKey("watch-device");
    const phoneRequest = { environment: "sandbox", bundleId: baseBundle, apnsToken: randomBytes(32).toString("hex"), pushRelay: phoneGrant, e2ee: phoneKey };
    await json(f.mobile(phone, "register", "POST", phoneRequest, { "x-kulo-push-protocol": "2" }));
    const watchRequest = { environment: "sandbox", bundleId: watchBundle, token: randomBytes(32).toString("hex"), pushRelay: watchGrant, e2ee: watchKey };
    expect(await json(f.mobile(watch, "register", "POST", watchRequest, { "x-kulo-push-protocol": "2" })))
      .toMatchObject({ deviceId: watch.deviceId, bundleIdMatches: true, apnsReady: true, activeRoute: "pushRelay" });
    const saved = JSON.parse(fs.readFileSync(path.join(f.stateDir, "apns-devices.json"), "utf8")).devices;
    expect(saved[watch.deviceId]).toMatchObject({ platform: "watchos", companionDeviceId: phone.deviceId, bundleId: watchBundle });
    for (const [peer, request] of [
      [phone, watchRequest], [phone, { ...phoneRequest, platform: "watchos" }],
      [phone, { ...phoneRequest, companionDeviceId: watch.deviceId }], [watch, { ...watchRequest, platform: "ios" }],
      [watch, { ...watchRequest, companionDeviceId: randomUUID() }], [watch, { ...watchRequest, bundleId: baseBundle }],
    ] as const) {
      expect(await json(f.mobile(peer, "register", "POST", request, { "x-kulo-push-protocol": "2" }), 403)).toMatchObject({ code: "apns_device_identity_mismatch" });
    }
    await json(f.mobile(watch, "register", "POST", { ...watchRequest, apnsToken: watchRequest.token }, { "x-kulo-push-protocol": "2" }), 400);
    expect(await json(f.mobile(watch, "register", "POST", { ...watchRequest, platform: "watchos", companionDeviceId: phone.deviceId }, { "x-kulo-push-protocol": "2" })))
      .toMatchObject({ bundleIdMatches: true, apnsReady: true, activeRoute: "pushRelay" });
    await json(f.mobile(watch, "test", "POST", {}));
    expect(f.delivered.mock.calls.map(([input]) => input.request.relayToken)).toEqual([watchGrant.relayToken]);
    expect(await json(f.mobile(phone, "status", "GET", undefined, { "x-kulo-push-protocol": "2" }))).toMatchObject({ deviceRegistered: true, apnsReady: true, activeRoute: "pushRelay" });
    f.delivered.mockClear();
    const readAt = Date.now() - 10;
    for (const [source, cursor] of [[phone, readAt], [phone, readAt], [watch, readAt + 1]] as const) {
      const response = await f.request("/api/mobile/presence", "POST", { topicReadAt: { design: cursor } }, source.clientToken, f.connectorHeaders());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ topicReadAt: { design: cursor } });
    }
    await vi.waitFor(() => {
      expect(f.delivered.mock.calls.map(([input]) => input.request.relayToken)).toEqual([watchGrant.relayToken, phoneGrant.relayToken]);
    });
    expect(openInner(f.delivered.mock.calls[0]![0].request, watchKey)).toEqual({ kind: "sync_hint", clearedTopicId: "design" });
    expect(openInner(f.delivered.mock.calls[1]![0].request, phoneKey)).toEqual({ kind: "sync_hint", clearedTopicId: "design" });
  });

  it("allows owners to test all devices and limits each phone to a single self-directed test in ten seconds", async () => {
    const f = await fixture();
    const a = await f.pair("Phone"), b = await f.pair("Tablet");
    const grantA = relayGrant("test-a"), keyA = relayKey("test-a");
    const grantB = relayGrant("test-b"), keyB = relayKey("test-b");
    await json(f.mobile(a, "register", "POST", { ...registration, pushRelay: grantA, e2ee: keyA }, { "x-kulo-push-protocol": "2" }));
    await json(f.mobile(b, "register", "POST", { ...registration, apnsToken: randomBytes(32).toString("hex"), pushRelay: grantB, e2ee: keyB }, { "x-kulo-push-protocol": "2" }));
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect(await json(f.mobile(a, "test", "POST", {}), 409)).toMatchObject({ code: "apns_not_configured" });
    expect(await json(f.push("test", "POST", {}), 409)).toMatchObject({ code: "apns_not_configured" });
    await json(f.push("config", "PUT", { pushRelayEnabled: true }));
    await json(f.mobile(a, "test", "POST", {}), 429);
    now += 10_000;
    const first = await json<ApnsTestPushResponse>(f.mobile(a, "test", "POST", { deviceId: b.deviceId }));
    expect(first.results.map(v => v.deviceId)).toEqual([a.deviceId]);
    expect(f.delivered.mock.calls.length).toBe(1);
    expect(f.delivered.mock.calls[0]![0].request.relayToken === grantA.relayToken).toBe(true);
    expect(await json(f.mobile(a, "test", "POST", {}), 429)).toMatchObject({ code: "push_test_rate_limited" });
    await json(f.mobile(b, "test", "POST", {}));
    const owner = await json<ApnsTestPushResponse>(f.push("test", "POST", {}));
    expect(owner.results.map(v => v.deviceId).sort()).toEqual([a.deviceId, b.deviceId].sort());
    now += 10_000;
    await json(f.mobile(a, "test", "POST", {}));
  });

  it("requires a direct loopback socket or encrypted TLS even for an authenticated owner", async () => {
    const stateDir = tempDir();
    const devices = { enabled: true, localNodeId: "host", authenticateClient: () => undefined,
      isLocalPrincipal: (id: string) => id === "host", isActivePairedPrincipal: () => false,
      isMobilePrincipal: () => false, isSshPrincipal: () => false };
    const store = new ApnsStore({ stateDir, devices, connectionManager: { localVault: testVault(stateDir), rememberSecrets: () => {} } });
    const runtime = { store, ready: store.ready, reloadFromDisk: () => store.reloadFromDisk(),
      isDeviceOnline: () => false, isDeviceActivelyForeground: () => false,
      sendTestPush: async () => ({ results: [] }) };
    async function through(socket: Socket, method: string) {
      Object.defineProperty(socket, "remoteAddress", { value: "192.0.2.2" });
      try {
        const parsedUrl = new URL("https://hub.test/api/mobile/push/config");
        const req = new http.IncomingMessage(socket);
        req.method = method;
        req.headers = { host: parsedUrl.host, authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN };
        const res = new http.ServerResponse(req);
        const authority = resolveHubRequestAuthority({ req, parsedUrl, hubAdminToken: HUB_TEST_ADMIN_TOKEN, devices,
          requestOrigin: () => parsedUrl.origin });
        expect(authority.hasOwnerHubControl).toBe(true);
        let view: unknown;
        await handleApnsRoutes({ req, res, authority, parsedUrl, pathname: parsedUrl.pathname, readJsonObject: async () => ({ pushRelayEnabled: false }),
          sendJson: (_, status, payload) => { expect(status).toBe(200); view = payload; } },
        { runtime, requireMobileConnector: () => { throw new Error("Unexpected mobile authorization"); }, mobileTestRequests: new Map() });
        return view;
      } finally { socket.destroy(); }
    }
    expect(await through(new Socket(), "GET")).toMatchObject({ canManageApnsCredentials: false });
    await expect(through(new Socket(), "PUT")).rejects.toMatchObject({ status: 403, code: "apns_secure_transport_required" });
    expect(await through(new TLSSocket(new Socket(), { isServer: true }), "PUT")).toMatchObject({ canManageApnsCredentials: true });
  });

  it("fast-paths mobile presence while the first snapshot and handover are pending and preserves badges on reconnect", async () => {
    const f = await fixture();
    const phone = await f.pair("iPhone");
    await json(f.mobile(phone, "register", "POST", registration));
    expect(await json(f.request("/api/mobile/info", "GET", undefined, "", f.connectorHeaders()))).toMatchObject({
      supportsPresence: true, capabilities: [...MOBILE_HUB_CAPABILITIES],
    });
    const views = vi.spyOn(ApnsStore.prototype, "getConfigView");
    const view = () => json<ApnsPushConfigView>(f.push("config"));
    await view();
    const store = views.mock.instances.at(-1)!;
    const badge = () => store.getDeviceState(phone.deviceId).pendingBadgeCount;
    const state = async () => (await view()).registeredDevices[0];
    store.updateDeviceState(phone.deviceId, { pendingBadgeCount: 7 });
    const socket = async (query = "") => {
      const url = new URL("/ws/client" + query, f.server.url);
      url.protocol = "ws:";
      const ws = new WebSocket(url, { headers: { ...f.connectorHeaders(), authorization: "Bearer " + phone.clientToken } });
      const frames: HubToClientMessage[] = [];
      ws.on("message", raw => frames.push(JSON.parse(raw.toString()) as HubToClientMessage));
      await once(ws, "open");
      cleanups.push(() => ws.terminate());
      return { ws, frames };
    };
    for (const query of ["", "?presence=unknown", "?presence=foreground"]) {
      const { ws } = await socket(query);
      expect(await state()).toMatchObject({ online: true, foreground: query === "?presence=foreground" });
      expect(badge()).toBe(7);
      const closed = once(ws, "close");
      ws.close(); await closed;
    }
    const original = f.hub.getFullClientSnapshot.bind(f.hub);
    const gate = Promise.withResolvers<void>();
    vi.spyOn(f.hub, "getFullClientSnapshot").mockImplementationOnce(async (...args) => { await gate.promise; return original(...args); });
    const { ws, frames } = await socket("?presence=background");
    const presence = async (requestId: string, fields: Record<string, unknown>, error = false) => {
      ws.send(JSON.stringify({ type: "client.presence", requestId, ...fields }));
      await vi.waitFor(() => expect(frames.find(m => "requestId" in m && m.requestId === requestId)).toMatchObject({
        type: error ? "hub.error" : "hub.ack", action: "client.presence", requestId, ...(error ? { code: "invalid_presence" } : {}),
      }), { timeout: 3000, interval: 10 });
    };
    f.hub.beginHandoverBarrier(10_000);
    try {
      await presence("invalid", { state: "away" }, true);
      await presence("invalid-seq", { state: "foreground", seq: -1 }, true);
      await presence("invalid-topic", { state: "foreground", activeTopicId: {} }, true);
      expect(badge()).toBe(7);
      await presence("background", { state: "background", seq: 3 });
      await presence("stale", { state: "foreground", seq: 2 });
      expect(badge()).toBe(7);
      await presence("accepted", { state: "foreground", activeTopicId: "root", seq: 4 });
      expect(await state()).toMatchObject({ online: true, foreground: true });
      expect(badge()).toBe(0);
      expect(frames.some(m => m.type === "hub.snapshot")).toBe(false);
    } finally { f.hub.releaseHandoverBarrier(); gate.resolve(); }
    await vi.waitFor(() => expect(frames.find(m => m.type === "hub.snapshot")).toMatchObject({
      supportsPresence: true, capabilities: [...MOBILE_HUB_CAPABILITIES],
    }));
  });
});

describe("APNs configuration persistence", () => {
  it("recovers a locked push-only vault on the first config GET after unlock", async () => {
    const stateDir = tempDir();
    const savedVault = testVault(stateDir);
    const store = new ApnsStore({ stateDir, env: {}, devices: { isMobilePrincipal: (id) => id === "phone" },
      connectionManager: { localVault: savedVault, rememberSecrets: () => {} } });
    await store.ready;
    await store.saveConfig({ pushRelayEnabled: true });
    const key = relayKey("locked-phone");
    await store.registerDevice("phone", { ...registration, pushRelay: relayGrant("locked-phone"), e2ee: key }, { protocolVersion: 2 });
    expect(await savedVault.refs()).toEqual(["apns:device:phone"]);

    let locked = true;
    const vault = testVault(stateDir, () => locked ? "connection_vault_locked" : undefined);
    expect(await vault.storedRefs()).toEqual(["apns:device:phone"]);
    await expect(vault.refs()).rejects.toMatchObject({ code: "connection_vault_locked" });
    const hub = await openTestHub({ connectionVault: vault, config: { stateDir, identityDir: path.join(stateDir, "identity"),
      authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false, memory: { ...resolveHubConfig({ stateDir }).memory, enabled: false } } });
    cleanups.push(() => hub.close());
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
    cleanups.push(() => server.close());
    const config = () => json<ApnsPushConfigView>(fetch(server.url + "/api/mobile/push/config", {
      headers: { authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN },
    }));
    expect(await config()).toMatchObject({ pushRelayEnabled: true, vaultAvailable: false, vaultError: "connection_vault_locked" });

    locked = false;
    expect(await config()).toMatchObject({ pushRelayEnabled: true, vaultAvailable: true });
  });

  it.each(["another secret", "a malformed entry"])("fails closed at startup with %s in the locked vault", async (condition) => {
    const stateDir = tempDir(), savedVault = testVault(stateDir);
    await savedVault.set("apns:auth-key", { privateKey: randomUUID() });
    if (condition === "another secret") {
      await savedVault.set("durable-secret:test", { value: randomUUID() });
    } else {
      const document = JSON.parse(fs.readFileSync(savedVault.filePath, "utf8"));
      delete document.entries["apns:auth-key"].tag;
      fs.writeFileSync(savedVault.filePath, JSON.stringify(document));
    }
    const vault = testVault(stateDir, () => "connection_vault_locked");
    const connections = new KuloConnections({ stateDir, vault });
    cleanups.push(() => connections.close());
    await expect(connections.initialize()).rejects.toMatchObject({ code: "connection_vault_unavailable", status: 503 });
    const providers = new SecureCredentialStore({ vault, legacyPath: path.join(stateDir, "credentials.json") });
    await expect(providers.initialize()).rejects.toMatchObject({
      code: condition === "another secret" ? "connection_vault_locked" : "connection_vault_corrupt",
    });
  });

  async function expectProviderReadsToFail(providers: SecureCredentialStore, code: ConnectionVaultError["code"]) {
    await expect(providers.read("kulo-gateway")).rejects.toMatchObject({ code });
    await expect(providers.list()).rejects.toMatchObject({ code });
    await expect(providers.secrets()).rejects.toMatchObject({ code });
  }

  it.each(["connection_vault_locked", "connection_vault_unavailable", "connection_vault_key_missing"] as const)(
    "tolerates %s only for reads while APNs owns the only vault entry", async (code) => {
      const stateDir = tempDir(), savedVault = testVault(stateDir), legacyPath = path.join(stateDir, "credentials.json");
      await savedVault.set("apns:auth-key", { privateKey: randomUUID() });
      let error: ConnectionVaultError["code"] | undefined = code;
      const providers = new SecureCredentialStore({ vault: testVault(stateDir, () => error), legacyPath });
      expect(await providers.read("kulo-gateway")).toBeUndefined();
      expect(await providers.list()).toEqual([]);
      expect(await providers.secrets()).toEqual([]);
      await expect(providers.modify("kulo-gateway", async () => ({ type: "api_key", key: randomUUID() }))).rejects.toMatchObject({ code });
      await expect(providers.delete("kulo-gateway")).rejects.toMatchObject({ code });

      const writer = new SecureCredentialStore({ vault: savedVault, legacyPath });
      await writer.modify("fixture-provider", async () => ({ type: "api_key", key: randomUUID() }));
      await expectProviderReadsToFail(providers, code);
      error = undefined;
      expect((await providers.read("fixture-provider"))?.type).toBe("api_key");
    },
  );

  it("retains archived redaction values when an APNs-only vault is locked", async () => {
    const stateDir = tempDir(), vault = testVault(stateDir), legacyPath = path.join(stateDir, "credentials.json");
    const archived = randomUUID();
    fs.writeFileSync(legacyPath + ".12.123.tmp", JSON.stringify({ old: { type: "api_key", key: archived } }));
    const providers = new SecureCredentialStore({ vault, legacyPath });
    await providers.initialize();
    await vault.replaceAllEntries([{ ref: "apns:auth-key", fields: { privateKey: randomUUID() } }]);
    vi.spyOn(vault, "entries").mockRejectedValueOnce(new ConnectionVaultError("connection_vault_locked"));
    expect(await providers.secrets()).toEqual([archived]);
  });

  it.each(["connection_vault_corrupt", "connection_vault_io", "connection_vault_busy"] as const)(
    "propagates %s from provider reads even when APNs owns the only vault entry", async (code) => {
      const stateDir = tempDir();
      await testVault(stateDir).set("apns:auth-key", { privateKey: randomUUID() });
      const vault = testVault(stateDir, () => code);
      const providers = new SecureCredentialStore({ vault, legacyPath: path.join(stateDir, "credentials.json") });
      await expectProviderReadsToFail(providers, code);
    },
  );

  it("drops stale delivery errors after promotion without replicating badge or cache writes", async () => {
    const primaryDir = tempDir(), standbyDir = tempDir();
    const options = (stateDir: string, onPersist: () => void) => ({ stateDir, onPersist, env: {},
      devices: { isMobilePrincipal: (id: string) => id === "phone" },
      connectionManager: { localVault: testVault(stateDir), rememberSecrets: () => {} } });
    const primary = new ApnsStore(options(primaryDir, vi.fn()));
    await primary.ready;
    primary.registerDevice("phone", registration);
    const replicateBinding = () => fs.copyFileSync(path.join(primaryDir, "apns-devices.json"), path.join(standbyDir, "apns-devices.json"));
    replicateBinding();
    const dirty = vi.fn();
    const standby = new ApnsStore(options(standbyDir, dirty));
    await standby.ready;
    standby.updateDeviceState("phone", { pendingBadgeCount: 5, consecutiveBadTokenErrors: 1,
      lastErrorCode: "BadDeviceToken", lastErrorAt: 123, lastSuccessAt: 122 });
    primary.registerDevice("phone", { ...registration, apnsToken: randomBytes(32).toString("hex"), tokenGeneration: 4 });
    replicateBinding();
    await standby.reloadFromDisk();
    const state = standby.getDeviceState("phone");
    expect(state).toMatchObject({ pendingBadgeCount: 5, consecutiveBadTokenErrors: 0 });
    expect([state.lastErrorAt, state.lastErrorCode, state.lastSuccessAt]).toEqual([undefined, undefined, undefined]);
    expect(dirty).not.toHaveBeenCalled();
  });

  it("ignores legacy direct APNs environment variables and preserves contentPreview from legacy apns-config.json", async () => {
    const stateDir = tempDir();
    fs.writeFileSync(path.join(stateDir, "apns-config.json"), JSON.stringify({
      version: 1, enabled: true, keyId: "A123456789", teamId: "B123456789",
      bundleId: "io.kulo.app", keyScope: "both", contentPreview: "full", keyFingerprint: "abcdef012345",
    }), { mode: 0o600 });
    const store = new ApnsStore({
      stateDir,
      env: { KULO_APNS_KEY_ID: "A123456789", KULO_APNS_TEAM_ID: "B123456789", KULO_APNS_PRIVATE_KEY_PEM: "ignored" },
      devices: { isMobilePrincipal: () => true },
      connectionManager: { localVault: testVault(stateDir), rememberSecrets: vi.fn() },
    });
    await store.ready;
    expect(store.getConfigView(true)).toMatchObject({ contentPreview: "full", pushRelayEnabled: false, vaultAvailable: true });
    await store.saveConfig({ pushRelayEnabled: true, contentPreview: "none" });
    expect(store.getConfigView(true)).toMatchObject({ contentPreview: "none", pushRelayEnabled: true });
  });

  it("reconciles unknown devices and reloads vault lock state cleanly after promotion", async () => {
    const stateDir = tempDir(), localVault = testVault(stateDir);
    const paired = new Set(["a", "b"]), onPersist = vi.fn();
    const options = { stateDir, connectionManager: { localVault, rememberSecrets: vi.fn() }, onPersist,
      devices: { isMobilePrincipal: (id: string) => paired.has(id) } };
    const store = new ApnsStore(options);
    await store.ready;
    await store.saveConfig({ pushRelayEnabled: true });
    const a = await store.registerDevice("a", { ...registration, pushRelay: relayGrant("a"), e2ee: relayKey("a") }, { protocolVersion: 2 });
    await store.registerDevice("b", { ...registration, apnsToken: randomBytes(32).toString("hex"), pushRelay: relayGrant("b"), e2ee: relayKey("b") }, { protocolVersion: 2 });
    onPersist.mockClear();
    store.updateDeviceState("a", { pendingBadgeCount: 3, consecutiveBadTokenErrors: 1, lastSuccessAt: Date.now() });
    const cache = path.join(stateDir, "cache", "apns-runtime-state.json");
    expect(fs.statSync(cache).mode & 0o777).toBe(0o600);
    expect(onPersist).not.toHaveBeenCalled();
    const replica = fs.readFileSync(path.join(stateDir, "apns-devices.json"), "utf8");
    expect(replica).not.toMatch(/pendingBadgeCount|consecutiveBadTokenErrors|lastSuccessAt/);
    paired.delete("b");
    const promoted = new ApnsStore(options);
    await promoted.ready;
    expect(promoted.listDevices().map(d => d.deviceId)).toEqual(["a"]);
    const oldGeneration = store.credentialGeneration;
    await store.reloadFromDisk();
    expect(store.credentialGeneration).toBeGreaterThan(oldGeneration);
    expect(store.getDevice("a")?.tokenGeneration).toBe(a.tokenGeneration);
    expect(store.getDeviceState("a").pendingBadgeCount).toBe(3);
    vi.spyOn(localVault, "ready").mockResolvedValue({ available: false, error: "connection_vault_locked" });
    await store.reloadFromDisk();
    expect(store.getConfigView(false)).toMatchObject({ vaultAvailable: false, vaultError: "connection_vault_locked" });
  });
});
