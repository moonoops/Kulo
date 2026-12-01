import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  ApnsPushConfigViewSchema, MOBILE_HUB_CAPABILITIES, MobilePushRegisterRequestSchema,
  type ApnsPushConfigView, type ApnsTestPushResponse, type HubToClientMessage, type MobileInvitation,
  type MobileInvitationData, type MobilePairingProfile, type MobilePushRegisterResponse, type MobilePushStatusView,
} from "@kulo/protocol";
import { openTestHub } from "./helpers/secure-hub.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import { startKuloHubServer } from "../packages/hub/src/server.js";
import { ApnsSender } from "../packages/hub/src/apns-sender.js";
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
const keyId = "A123456789", teamId = "B123456789", bundleId = "io.kulo.app";
const credentials = () => ({
  keyId, teamId, bundleId, enabled: true,
  privateKeyPem: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

beforeEach(() => {
  for (const key of ["KEY_ID", "TEAM_ID", "BUNDLE_ID", "PRIVATE_KEY_PEM", "PRIVATE_KEY_PATH", "PROXY_URL"]) {
    vi.stubEnv("KULO_APNS_" + key, undefined);
  }
});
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
  // Exercise the real upstream auth check with its per-instance connector credential.
  // The native binary has its own TLS integration suite and is optional in worktrees.
  let connectorToken = "";
  const status: MobileConnectorStatus = { hubId, spkiSHA256: "a".repeat(64),
    candidates: [{ route: "lan", origin: "https://192.0.2.10:7789" }],
    tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false } };
  vi.spyOn(MobileConnector.prototype, "ensure").mockResolvedValue(status);
  vi.spyOn(MobileConnector.prototype, "status").mockImplementation(async function(this: MobileConnector) {
    connectorToken = this.token;
    return status;
  });
  const delivered = vi.spyOn(ApnsSender.prototype, "send").mockImplementation(async () => ({ ok: true, status: 200, apnsId: randomUUID() }));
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
    for (const method of ["GET", "PUT", "DELETE"]) {
      const body = method === "PUT" ? { enabled: false } : undefined;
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
    await json(f.push("config", "PUT", { privateKeyPem: "x".repeat(32 * 1024) }), 413);
    await json(f.push("config", "POST", {}), 405);
  });

  it("validates PKCS#8 P-256 keys, redacts proxy credentials, and returns only the public configuration", async () => {
    const f = await fixture();
    expect(await json(f.push("config"))).toMatchObject({ configured: false, ready: false, contentPreview: "title", keyScope: "both" });
    const body = credentials();
    const wrongKey = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey;
    const rsaKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    for (const privateKeyPem of ["invalid", wrongKey.export({ format: "pem", type: "pkcs8" }), rsaKey.export({ format: "pem", type: "pkcs8" }),
      wrongKey.export({ format: "pem", type: "sec1" })]) {
      expect(await json(f.push("config", "PUT", { ...body, privateKeyPem }), 400)).toMatchObject({ code: "invalid_apns_credentials" });
    }
    await json(f.push("config", "PUT", { ...body, keyId: "abc" }), 400);
    expect(await json(f.push("config", "PUT", { ...body, proxyUrl: "socks5://localhost" }), 400)).toMatchObject({ code: "apns_proxy_scheme_unsupported" });
    const password = randomBytes(24).toString("hex");
    const proxyUrl = "http://test-user:" + password + "@proxy.example.test:3128";
    const saved = ApnsPushConfigViewSchema.parse(await json(f.push("config", "PUT", {
      ...body, privateKeyPem: body.privateKeyPem.replaceAll("\n", "\r\n"), proxyUrl, keyScope: "sandbox",
    })));
    expect(saved).toMatchObject({ configured: true, enabled: true, ready: true, sandboxReady: true, productionReady: false,
      source: "vault", keyScope: "sandbox", hasPrivateKey: true, hasProxyAuth: true, proxyUrl: "http://proxy.example.test:3128" });
    expect(saved.keyFingerprint).toMatch(/^[0-9a-f]{12}$/);
    const fields = await f.hub.connectionManager.localVault!.get("apns:auth-key");
    expect(fields?.privateKey.trim() === body.privateKeyPem.trim()).toBe(true);
    const configPath = path.join(f.stateDir, "apns-config.json");
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    for (const value of [body.privateKeyPem.trim(), ...body.privateKeyPem.trim().split("\n").slice(1, -1), password]) {
      expect(f.hub.connectionManager.redact(value).includes(value)).toBe(false);
      for (const text of [fs.readFileSync(configPath, "utf8"), fs.readFileSync(f.hub.connectionManager.localVault!.filePath, "utf8"), JSON.stringify(saved)]) {
        expect(text.includes(value)).toBe(false);
      }
    }
    const edited = await json<ApnsPushConfigView>(f.push("config", "PUT", { contentPreview: "full", keyScope: "production" }));
    expect(edited).toMatchObject({ keyFingerprint: saved.keyFingerprint, hasProxyAuth: true, sandboxReady: false, productionReady: true });
    expect(await json(f.push("config", "DELETE"))).toMatchObject({ configured: false, enabled: false, hasPrivateKey: false, hasProxyAuth: false });
    expect((await f.hub.connectionManager.localVault!.get("apns:auth-key")) === undefined).toBe(true);
  });

  it("keeps registrations scoped to the authenticated device, evicts old activities and purges removed phones", async () => {
    const f = await fixture();
    const a = await f.pair("iPhone"), b = await f.pair("iPad");
    expect(await json(f.mobile(a, "register", "POST", registration))).toMatchObject({ registered: true, deviceId: a.deviceId, apnsConfigured: false });
    await json(f.push("config", "PUT", credentials()));
    expect(await json(f.mobile(a, "status"))).toMatchObject({ apnsConfigured: true, apnsReady: true, deviceRegistered: true });
    expect(await json(f.mobile(b, "status"))).toMatchObject({ deviceRegistered: false });
    const same = await json<MobilePushRegisterResponse>(f.mobile(b, "register", "POST", registration));
    expect(same.deviceId).toBe(b.deviceId);
    expect(await json(f.mobile(a, "status"))).toMatchObject({ deviceRegistered: false });
    await json(f.mobile(a, "register", "POST", { ...registration, environment: "production" }));
    const storePath = path.join(f.stateDir, "apns-devices.json");
    expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
    const pushToken = randomBytes(32).toString("hex");
    for (let i = 0; i < 9; i++) {
      await json(f.mobile(b, "live-activity", "POST", { ticketId: "ticket-" + i, activityId: "activity-" + i, pushToken, environment: "sandbox" }));
    }
    const status = await json<MobilePushStatusView>(f.mobile(b, "status"));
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
    expect(summary).toMatchObject({ deviceName: "iPad", tokenPrefix: registration.apnsToken.slice(0, 8) + "…", activeLiveActivityCount: 7 });
    for (const secret of [registration.apnsToken, registration.pushToStartToken!, pushToken]) {
      expect(JSON.stringify([status, view]).includes(secret)).toBe(false);
    }
    await json(f.request("/api/devices/" + b.deviceId, "DELETE", { force: true }));
    expect(Object.keys(JSON.parse(fs.readFileSync(storePath, "utf8")).devices)).toEqual([a.deviceId]);
    await json(f.mobile(b, "status"), 401);
    await json(f.mobile(a, "register", "DELETE"));
    expect(await json(f.mobile(a, "status"))).toMatchObject({ deviceRegistered: false, activeLiveActivityCount: 0, hasPushToStartToken: false });
    await json(f.mobile(a, "register", "POST", registration));
    expect((await json<ApnsPushConfigView>(f.push("config", "DELETE"))).registeredDevices).toHaveLength(1);
    expect((await json<ApnsPushConfigView>(f.push("config?clearDevices=true", "DELETE"))).registeredDevices).toHaveLength(0);
  });

  it("binds Watch pushes to the authenticated pairing and exact configured Watch app topic", async () => {
    const f = await fixture();
    const phone = await f.pair("iPhone");
    const watch = await f.pair("Apple Watch", phone);
    const baseBundle = "io.kulo.test";
    const watchBundle = baseBundle + ".watchkitapp";
    await json(f.push("config", "PUT", { ...credentials(), bundleId: baseBundle }));
    const phoneRequest = { environment: "sandbox", bundleId: baseBundle, apnsToken: randomBytes(32).toString("hex") };
    await json(f.mobile(phone, "register", "POST", phoneRequest));
    const watchRequest = { environment: "sandbox", bundleId: watchBundle, token: randomBytes(32).toString("hex") };
    expect(await json(f.mobile(watch, "register", "POST", watchRequest))).toMatchObject({ deviceId: watch.deviceId, bundleIdMatches: true, apnsReady: true });
    const saved = JSON.parse(fs.readFileSync(path.join(f.stateDir, "apns-devices.json"), "utf8")).devices;
    expect(saved[watch.deviceId]).toMatchObject({ platform: "watchos", companionDeviceId: phone.deviceId, bundleId: watchBundle });
    for (const [peer, request] of [
      [phone, watchRequest], [phone, { ...phoneRequest, platform: "watchos" }],
      [phone, { ...phoneRequest, companionDeviceId: watch.deviceId }], [watch, { ...watchRequest, platform: "ios" }],
      [watch, { ...watchRequest, companionDeviceId: randomUUID() }], [watch, { ...watchRequest, bundleId: baseBundle }],
    ] as const) {
      expect(await json(f.mobile(peer, "register", "POST", request), 403)).toMatchObject({ code: "apns_device_identity_mismatch" });
    }
    await json(f.mobile(watch, "register", "POST", { ...watchRequest, apnsToken: watchRequest.token }), 400);
    expect(await json(f.mobile(watch, "register", "POST", { ...watchRequest, bundleId: watchBundle + ".other" })))
      .toMatchObject({ bundleIdMatches: false, apnsReady: false });
    expect(await json(f.mobile(watch, "register", "POST", { ...watchRequest, platform: "watchos", companionDeviceId: phone.deviceId })))
      .toMatchObject({ bundleIdMatches: true, apnsReady: true });
    await json(f.mobile(watch, "test", "POST", {}));
    expect(f.delivered.mock.calls.map(([, request]) => request.bundleId)).toEqual([watchBundle]);
    expect(await json(f.mobile(phone, "status"))).toMatchObject({ deviceRegistered: true, apnsReady: true });
    f.delivered.mockClear();
    const readAt = Date.now() - 10;
    for (const [source, cursor] of [[phone, readAt], [phone, readAt], [watch, readAt + 1]] as const) {
      const response = await f.request("/api/mobile/presence", "POST", { topicReadAt: { design: cursor } }, source.clientToken, f.connectorHeaders());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ topicReadAt: { design: cursor } });
    }
    expect(f.delivered.mock.calls.map(([, request]) => request.bundleId)).toEqual([watchBundle, baseBundle]);
    for (const [, { payload }] of f.delivered.mock.calls) {
      expect(payload).toMatchObject({ aps: { "content-available": 1 }, kulo: { hubId: f.hubId, kind: "sync_hint", clearedTopicId: "design" } });
    }
  });

  it("allows owners to test all devices and limits each phone to a single self-directed test in ten seconds", async () => {
    const f = await fixture();
    const a = await f.pair("Phone"), b = await f.pair("Tablet");
    await json(f.mobile(a, "register", "POST", registration));
    await json(f.mobile(b, "register", "POST", { ...registration, apnsToken: randomBytes(32).toString("hex") }));
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect(await json(f.mobile(a, "test", "POST", {}), 409)).toMatchObject({ code: "apns_not_configured" });
    expect(await json(f.push("test", "POST", {}), 409)).toMatchObject({ code: "apns_not_configured" });
    await json(f.push("config", "PUT", credentials()));
    await json(f.mobile(a, "test", "POST", {}), 429);
    now += 10_000;
    const first = await json<ApnsTestPushResponse>(f.mobile(a, "test", "POST", { deviceId: b.deviceId }));
    expect(first.results.map(v => v.deviceId)).toEqual([a.deviceId]);
    expect(f.delivered.mock.calls.length).toBe(1);
    expect(f.delivered.mock.calls[0]![1].token === registration.apnsToken).toBe(true);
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
        await handleApnsRoutes({ req, res, authority, parsedUrl, pathname: parsedUrl.pathname, readJsonObject: async () => ({ enabled: false }),
          sendJson: (_, status, payload) => { expect(status).toBe(200); view = payload; } },
        { runtime, requireMobileConnector: () => { throw new Error("Unexpected mobile authorization"); }, mobileTestRequests: new Map() });
        return view;
      } finally { socket.destroy(); }
    }
    expect(await through(new Socket(), "GET")).toMatchObject({ canManageApnsCredentials: false });
    for (const method of ["PUT", "DELETE"]) {
      await expect(through(new Socket(), method)).rejects.toMatchObject({ status: 403, code: "apns_secure_transport_required" });
      expect(await through(new TLSSocket(new Socket(), { isServer: true }), method)).toMatchObject({ canManageApnsCredentials: true });
    }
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
  it("recovers a locked APNs-only vault on the first config GET after unlock", async () => {
    const stateDir = tempDir();
    const savedVault = testVault(stateDir);
    const store = new ApnsStore({ stateDir, env: {}, devices: { isMobilePrincipal: () => false },
      connectionManager: { localVault: savedVault, rememberSecrets: () => {} } });
    await store.ready;
    await store.saveConfig(credentials());
    expect(await savedVault.refs()).toEqual(["apns:auth-key"]);

    let locked = true;
    const vault = testVault(stateDir, () => locked ? "connection_vault_locked" : undefined);
    expect(await vault.storedRefs()).toEqual(["apns:auth-key"]);
    await expect(vault.refs()).rejects.toMatchObject({ code: "connection_vault_locked" });
    const hub = await openTestHub({ connectionVault: vault, config: { stateDir, identityDir: path.join(stateDir, "identity"),
      authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false, memory: { ...resolveHubConfig({ stateDir }).memory, enabled: false } } });
    cleanups.push(() => hub.close());
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
    cleanups.push(() => server.close());
    const config = () => json<ApnsPushConfigView>(fetch(server.url + "/api/mobile/push/config", {
      headers: { authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN },
    }));
    expect(await config()).toMatchObject({ source: "vault", configured: true, ready: false,
      vaultAvailable: false, vaultError: "connection_vault_locked" });

    locked = false;
    expect(await config()).toMatchObject({ source: "vault", ready: true, vaultAvailable: true,
      keyFingerprint: store.getConfigView(true).keyFingerprint });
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

  it("loads a regular headless key, registers redaction, rejects symlinks and enforces persisted disable on reload", async () => {
    const stateDir = tempDir(), keyPath = path.join(stateDir, "headless.p8");
    const key = credentials();
    fs.writeFileSync(keyPath, key.privateKeyPem, { mode: 0o600 });
    const env = { KULO_APNS_PRIVATE_KEY_PATH: keyPath, KULO_APNS_KEY_ID: key.keyId, KULO_APNS_TEAM_ID: key.teamId,
      KULO_APNS_PROXY_URL: "http://proxy-user:secret-value@proxy.example.test:3128" };
    const remember = vi.fn<(values: readonly string[]) => void>();
    const persist = vi.fn<() => void>();
    const options = { stateDir, env, devices: { isMobilePrincipal: () => true },
      connectionManager: { localVault: testVault(stateDir), rememberSecrets: remember }, onPersist: persist };
    const store = new ApnsStore(options);
    await store.ready;
    expect(store.getConfigView(false)).toMatchObject({ source: "env", ready: true, enabled: true, keyScope: "both", hasProxyAuth: true });
    expect(remember.mock.calls.flatMap(([values]) => values).includes(key.privateKeyPem.trim())).toBe(true);
    expect(persist).not.toHaveBeenCalled();
    const generation = store.credentialGeneration;
    fs.symlinkSync(keyPath, path.join(stateDir, "linked.p8"));
    env.KULO_APNS_PRIVATE_KEY_PATH = path.join(stateDir, "linked.p8");
    await store.reloadFromDisk();
    expect(store.credentialGeneration).toBeGreaterThan(generation);
    expect(store.getConfigView(false)).toMatchObject({ ready: false, lastConfigError: "invalid_apns_credentials" });
    env.KULO_APNS_PRIVATE_KEY_PATH = keyPath;
    fs.writeFileSync(keyPath, " ".repeat(8193), { mode: 0o600 });
    await store.reloadFromDisk();
    expect(store.getConfigView(false)).toMatchObject({ ready: false });
    fs.writeFileSync(keyPath, key.privateKeyPem, { mode: 0o600 });
    await store.reloadFromDisk();
    expect(store.getConfigView(false)).toMatchObject({ ready: true });
    await store.clearConfig();
    expect(persist).toHaveBeenCalledTimes(1);
    const restarted = new ApnsStore(options);
    await restarted.ready;
    expect(restarted.getConfigView(false)).toMatchObject({ configured: false, enabled: false, ready: false, source: "none" });
  });

  it("reconciles unknown devices and reports a locked key after promotion without falling back to env credentials", async () => {
    const stateDir = tempDir(), localVault = testVault(stateDir);
    const paired = new Set(["a", "b"]), onPersist = vi.fn();
    const key = credentials();
    const options = { stateDir, connectionManager: { localVault, rememberSecrets: vi.fn() }, onPersist,
      devices: { isMobilePrincipal: (id: string) => paired.has(id) },
      env: { KULO_APNS_KEY_ID: key.keyId, KULO_APNS_TEAM_ID: key.teamId, KULO_APNS_PRIVATE_KEY_PEM: key.privateKeyPem.replaceAll("\n", "\\n") } };
    const store = new ApnsStore(options);
    await store.ready;
    expect(store.getConfigView(false)).toMatchObject({ source: "env", ready: true });
    await store.saveConfig(key);
    const a = store.registerDevice("a", registration);
    store.registerDevice("b", { ...registration, apnsToken: randomBytes(32).toString("hex") });
    onPersist.mockClear();
    store.updateDeviceState("a", { pendingBadgeCount: 3, consecutiveBadTokenErrors: 1, lastSuccessAt: Date.now() });
    const cache = path.join(stateDir, "cache", "apns-runtime-state.json");
    expect(fs.statSync(cache).mode & 0o777).toBe(0o600);
    expect(onPersist).not.toHaveBeenCalled();
    const replica = fs.readFileSync(path.join(stateDir, "apns-devices.json"), "utf8");
    expect(replica).not.toMatch(/pendingBadgeCount|consecutiveBadTokenErrors|lastSuccessAt/);
    paired.delete("b");
    const rotated = credentials();
    const promoted = new ApnsStore(options);
    await promoted.ready;
    expect(promoted.listDevices().map(d => d.deviceId)).toEqual(["a"]);
    const oldCredentialGeneration = store.credentialGeneration;
    await promoted.saveConfig(rotated);
    await store.reloadFromDisk();
    expect(store.credentialGeneration).toBeGreaterThan(oldCredentialGeneration);
    expect(store.getConfigView(true).keyFingerprint).toBe(promoted.getConfigView(true).keyFingerprint);
    expect(store.getDevice("a")?.tokenGeneration).toBe(a.tokenGeneration);
    expect(store.getDeviceState("a").pendingBadgeCount).toBe(3);
    vi.spyOn(localVault, "ready").mockResolvedValue({ available: false, error: "locked" });
    vi.spyOn(localVault, "get").mockRejectedValue(new ConnectionVaultError("connection_vault_locked"));
    await store.reloadFromDisk();
    expect(store.getCredentials()).toBeUndefined();
    expect(store.getConfigView(false)).toMatchObject({ source: "vault", vaultAvailable: false, ready: false, vaultError: "connection_vault_locked" });
  });
});
