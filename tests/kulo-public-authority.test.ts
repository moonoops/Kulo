import fs from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as envModule from "@kulo/env";
import { PUBLIC_RELAY_CAPABILITY, parseDeviceJoinInput, type DeviceInvitation, type DeviceSystemInfo, type EnvNodeDescriptor, type MobileConnectionMetadata } from "@kulo/protocol";
import { buildLocalHubUrls } from "../packages/hub/src/device-cluster-state.js";
import { buildUrlsFromIps } from "../packages/hub/src/device-helpers.js";
import { DeviceInterconnectionManager, type DeviceState, type StoredDevice } from "../packages/hub/src/devices.js";
import { authenticateHttpPrincipal, resolveHttpRequestOrigin, resolveHubRequestAuthority, type HubAuthorityDevices } from "../packages/hub/src/http/authority.js";
import { handleConnectionEntryRoutes } from "../packages/hub/src/http/connection-entry-routes.js";
import type { HubHttpRouteContext } from "../packages/hub/src/http/context.js";
import { handleDevicesAndClusterRoutes, type DevicesClusterRoutesDeps } from "../packages/hub/src/http/devices-cluster-routes.js";
import type { MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { MobilePairingValidationError, parseMobileMetadata } from "../packages/hub/src/mobile-pairing.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import { DeviceJoinStaging } from "../packages/hub/src/tools-devices.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

const origin = "https://hub.example:7790";
const hubUrl = "http://192.168.1.10:7788";
const pin = "a".repeat(64);
const peers = ["desktop", "phone", "ssh"];
const devices: HubAuthorityDevices = {
  enabled: true, localNodeId: "host",
  authenticateClient: (token) => peers.find((id) => `${id}-client` === token),
  isLocalPrincipal: (id) => id === "host", isActivePairedPrincipal: (id) => peers.includes(id),
  isMobilePrincipal: (id) => id === "phone", isSshPrincipal: (id) => id === "ssh",
};

function request(token?: string, headers?: IncomingHttpHeaders, method = "GET"): IncomingMessage {
  return {
    method, socket: { remoteAddress: "127.0.0.1" },
    headers: { origin, host: "127.0.0.1:7788", "x-forwarded-proto": "https", "x-kulo-external-host": new URL(origin).host,
      ...(token && { authorization: `Bearer ${token}` }), ...headers },
  } as IncomingMessage;
}

function connectorAuthority(bearer: string, headers?: IncomingHttpHeaders, isMobileConnector = true) {
  return resolveHubRequestAuthority({
    req: request(bearer, headers, "POST"), parsedUrl: new URL(origin), devices, hubAdminToken: HUB_TEST_ADMIN_TOKEN,
    isMobileConnector, requestOrigin: (req) => resolveHttpRequestOrigin(req, isMobileConnector),
  });
}

describe("public connector authority", () => {
  it("authenticates paired Bearer credentials and ignores every query credential on the connector", () => {
    const authenticate = (bearer?: string, query?: string, viaMobileConnector = true) => {
      const parsedUrl = new URL(origin);
      if (query) parsedUrl.searchParams.set("token", query);
      return authenticateHttpPrincipal(request(bearer), parsedUrl, HUB_TEST_ADMIN_TOKEN, devices, { viaMobileConnector });
    };
    const anonymous = { principalId: undefined, authSource: undefined };
    expect(authenticate(HUB_TEST_ADMIN_TOKEN)).toEqual(anonymous);
    expect(authenticate(undefined, HUB_TEST_ADMIN_TOKEN)).toEqual(anonymous);
    expect(authenticate(undefined, "desktop-client")).toEqual(anonymous);
    expect(authenticate("desktop-client", HUB_TEST_ADMIN_TOKEN)).toEqual({ principalId: "desktop", authSource: "bearer" });
    expect(authenticate(HUB_TEST_ADMIN_TOKEN, undefined, false)).toEqual({ principalId: "host", authSource: "bearer" });
    expect(authenticate(undefined, "desktop-client", false)).toEqual({ principalId: "desktop", authSource: "query" });
  });

  it.each([
    { peer: "desktop", owner: true, publicAccess: true },
    { peer: "phone", owner: false, publicAccess: false },
    { peer: "ssh", owner: true, publicAccess: false },
  ])("resolves same-origin $peer controls through a verified connector", ({ peer, owner, publicAccess }) => {
    expect(connectorAuthority(`${peer}-client`)).toMatchObject({
      principalId: peer, isVerifiedMobileConnector: true, isHubLocalDisplay: false, isTrustedPairedPeer: owner,
      hasOwnerHubControl: owner, canManageDevices: true, canManagePublicAccess: publicAccess,
    });
  });

  it("rejects extra forwarding headers, unverified hops, cross-origin control and the Hub admin token", () => {
    const denied = { hasOwnerHubControl: false, canManagePublicAccess: false, isHubLocalDisplay: false };
    expect(connectorAuthority("desktop-client", { "x-real-ip": "192.0.2.5" })).toMatchObject({ ...denied, isVerifiedMobileConnector: false });
    expect(connectorAuthority("desktop-client", {}, false)).toMatchObject({ ...denied, isVerifiedMobileConnector: false, isSameOrigin: false });
    expect(connectorAuthority("desktop-client", { origin: "http://hub.example:7790" })).toMatchObject({ ...denied, isSameOrigin: false });
    expect(connectorAuthority("desktop-client", { "x-kulo-external-host": "hub.example:7790/path" })).toMatchObject({ ...denied, isSameOrigin: false });
    expect(connectorAuthority(HUB_TEST_ADMIN_TOKEN, { "x-forwarded-proto": undefined })).toMatchObject({ ...denied, principalId: undefined });
  });
});

function entry(pathname: string, { pending = false, connector = true, hubId, method = "GET" }:
  { pending?: boolean; connector?: boolean; hubId?: string; method?: string } = {}) {
  const req = request(undefined, { "x-kulo-hub-id": hubId }, method);
  const res = { writeHead: vi.fn<(status: number, headers: OutgoingHttpHeaders) => void>(), end: vi.fn<(body?: string) => void>() };
  const streamStaticFile = vi.fn((_file: string, target: ServerResponse, headers: OutgoingHttpHeaders) => {
    target.writeHead(200, headers);
    target.end();
  });
  const handled = handleConnectionEntryRoutes(req, res as unknown as ServerResponse, pathname, {
    viaMobileConnector: connector, devices: { enabled: true, hubId: "hub-id", hasPendingComputerInvitations: () => pending }, streamStaticFile,
  });
  return { handled, status: res.writeHead.mock.lastCall?.[0], body: res.end.mock.lastCall?.[0], file: streamStaticFile.mock.lastCall?.[0] };
}

describe("connection entry routes", () => {
  it.each(["/connect", "/api/connect"])("gates both installers and the peer bundle under %s on a computer invitation", (prefix) => {
    const existsSync = fs.existsSync;
    const bundle = path.join("env", "dist", "peer.mjs");
    vi.spyOn(fs, "existsSync").mockImplementation((file) => (typeof file === "string" && file.endsWith(bundle)) || existsSync(file));
    for (const asset of ["install.sh", "install.ps1", "peer.mjs"]) {
      const pathname = `${prefix}/${asset}`;
      expect(entry(pathname)).toMatchObject({ handled: true, status: 404, body: "Not Found", file: undefined });
      const served = entry(pathname, { pending: true });
      expect(served).toMatchObject({ handled: true, status: 200 });
      if (asset === "peer.mjs") expect(served.file).toMatch(/[/\\]env[/\\]dist[/\\]peer\.mjs$/);
      else expect(new Set(served.body?.match(/(?:\/api)?\/connect\/peer\.mjs/g))).toEqual(new Set([`${prefix}/peer.mjs`]));
    }
    expect(entry(`${prefix}/install.sh`, { connector: false }).status).toBe(200);
  });

  it("hides health and internal model routes on the connector and delegates normal listener traffic", () => {
    for (const [pathname, method] of [["/api/health", "GET"], ["/api/internal/memory-llm", "POST"], ["/api/internal/memory-llm/call", "POST"]] as const) {
      expect(entry(pathname, { method })).toMatchObject({ handled: true, status: 404, body: "Not Found" });
      expect(entry(pathname, { method, connector: false })).toMatchObject({ handled: false, status: undefined });
    }
  });

  it("hides mobile info for a different Hub and delegates matching or absent Hub IDs", () => {
    expect(entry("/api/mobile/info", { hubId: "different" })).toMatchObject({ handled: true, status: 404, body: "Not Found" });
    for (const hubId of [undefined, "hub-id"]) expect(entry("/api/mobile/info", { hubId })).toMatchObject({ handled: false, status: undefined });
  });
});

const relay = { route: "relay", origin: "https://relay.example:7790", relayNodeId: "relay-1", relayNodeName: "Relay One", priority: 12 } as const;
const metadata: MobileConnectionMetadata = {
  hubName: "Hub", spkiSHA256: pin,
  candidates: [
    { route: "lan", origin: "https://192.168.1.10:7789" }, { route: "public", origin, priority: 0 }, relay,
    { route: "tailscale", origin: "https://100.64.0.2:7789" }, { route: "relay", origin: "https://other-relay.example" },
  ],
};

describe("public connection candidates", () => {
  it("retains the Hub ID and TLS pin when sealing and resolving a KULO-JOIN/2 invitation", () => {
    const staging = new DeviceJoinStaging();
    const token = "synthetic-staged-device-invitation";
    staging.stage(origin, token);
    const sealed = staging.sealText(`KULO-JOIN/2 ${origin} ${token} hub-id ${pin} "Hub"`);
    expect(sealed.text).not.toContain(token);
    expect(staging.resolve(sealed.joinRef!)).toMatchObject({ hubUrl: origin, inviteToken: token, hubId: "hub-id", spkiSHA256: pin });
  });

  it("preserves four mobile routes and optional relay fields", () => {
    expect(parseMobileMetadata(metadata)).toEqual(metadata);
  });

  it("rejects malformed mobile route, origin, relay identity, name and priority", () => {
    for (const fields of [{ route: "other" }, { origin: "http://relay.example" }, { relayNodeId: "bad id" },
      { relayNodeName: "relay\nname" }, { priority: -1 }, { priority: 1.5 }]) {
      expect(() => parseMobileMetadata({ ...metadata, candidates: [{ ...relay, ...fields }] }), JSON.stringify(fields)).toThrow(MobilePairingValidationError);
    }
  });

  it("excludes public IPs from plaintext URLs, including a request origin on a public interface", () => {
    const ips = ["8.8.8.8", "203.0.113.10", "2606:4700::1111", "192.168.1.10", "100.64.0.2", "fd7a:115c:a1e0::1"];
    const expected = [hubUrl, "http://100.64.0.2:7788", "http://[fd7a:115c:a1e0::1]:7788"];
    expect(buildUrlsFromIps(ips, 7788)).toEqual(expected);
    expect(buildLocalHubUrls(ips, 7788, "http://203.0.113.10:7788")).toEqual(expected);
    const secureOrigin = "https://[2606:4700::1111]:7790";
    expect(buildLocalHubUrls(ips, 7788, secureOrigin)).toEqual([secureOrigin, ...expected]);
  });
});

const dirs: string[] = [];
const info: DeviceSystemInfo = { hostname: "test", platform: "linux", arch: "x64", release: "test", cpu: "test", memoryBytes: 1, ips: [] };
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(fields: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-public-authority-"));
  dirs.push(dir);
  const file = path.join(dir, "devices.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, hubId: "hub-id", enabled: true, devices: [], ...fields }));
  vi.spyOn(envModule, "collectDeviceSystemInfo").mockReturnValue(info);
  const env = new envModule.EnvManager({ enableLocal: false });
  const open = () => new DeviceInterconnectionManager(dir, env);
  const read = (): DeviceState => JSON.parse(fs.readFileSync(file, "utf8"));
  return { open, read, env };
}

function peerRecord(id: string): StoredDevice {
  return { id, name: id, kind: "reverse-ws", rootDir: "~/Kulo", envToken: `${id}-env`, clientToken: `${id}-client`, pairedAt: 1 };
}

const config = { enabled: true, port: 7790, customHost: "hub.example", allowRelay: false };
const remote = { ...peerRecord("desktop"), publicAccess: { ...config, customHost: "relay.example", allowRelay: true }, mobileSpkiSHA256: "b".repeat(64) };

function connectionRoutes() {
  const phone = { ...peerRecord("phone"), mobile: { invitationId: "00000000-0000-4000-8000-000000000001", installationHash: pin } };
  const state = fixture({ localPublicAccess: config, devices: [remote, phone] });
  const manager = state.open();
  const transport: MobileConnectorStatus = {
    hubId: manager.hubId, spkiSHA256: pin, candidates: [{ route: "lan", origin: "https://192.168.1.10:7789" }],
    tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
  };
  const status = vi.fn(async () => transport);
  const service = new PublicEndpointsService({
    devices: manager, env: state.env, connector: { status, activeListenPort: undefined },
    getDeviceView: () => manager.view(7788, hubUrl), getLocalPublicIps: () => [],
    ingress: { setLocalHubTarget: vi.fn(), clearLocalHubTarget: vi.fn(), releaseIdleListener: vi.fn() },
  });
  const buildMobileMetadata = vi.fn((current: MobileConnectorStatus) => {
    const snapshot = service.buildMobileMetadata(current);
    return { ...snapshot, candidates: [...snapshot.candidates, relay] };
  });
  const discoverableRelays = vi.fn(() => [{ deviceId: "candidate", name: "Candidate", detectedPublicIps: ["203.0.113.8"], defaultPort: 7790 }]);
  const requireMobileConnector = vi.fn();
  const deps = {
    devices: manager, getActualPort: () => 7788, mobileConnector: { status }, requireMobileConnector,
    publicEndpoints: { getNodeStatus: service.getNodeStatus.bind(service), routeForOrigin: service.routeForOrigin.bind(service),
      buildMobileMetadata, discoverableRelays },
  };
  async function call<T = object>(pathname: string, body?: Record<string, unknown>, peer = "desktop") {
    const req = request(`${peer}-client`, undefined, body ? "POST" : "GET");
    const parsedUrl = new URL(pathname, origin);
    const requestOrigin = (message: IncomingMessage) => resolveHttpRequestOrigin(message, true);
    const authority = resolveHubRequestAuthority({ req, parsedUrl, devices, requestOrigin, isMobileConnector: true, hubAdminToken: HUB_TEST_ADMIN_TOKEN });
    const sendJson = vi.fn<HubHttpRouteContext["sendJson"]>();
    const ctx = { req, res: {}, pathname, parsedUrl, authority, requestOrigin, sendJson, currentDevice: () => authority.principalId,
      hub: { connectionManager: { redact: (name: string) => name } }, readJsonBody: async () => body, readJsonObject: async () => body };
    expect(await handleDevicesAndClusterRoutes(ctx as unknown as HubHttpRouteContext, deps as unknown as DevicesClusterRoutesDeps)).toBe(true);
    const [, code, payload] = sendJson.mock.lastCall!;
    return { code, payload: payload as T };
  }
  return { call, manager, service, status, transport, buildMobileMetadata, discoverableRelays, requireMobileConnector };
}

describe("public connection HTTP routes", () => {
  const invitations = "/api/devices/invitations";

  it.each([
    { route: "direct", submitted: "HTTPS://HUB.Example.:7790/", expected: origin, requirePinned: undefined },
    { route: "relay", submitted: "https://RELAY.example:7790/", expected: relay.origin, requirePinned: true },
  ])("issues a KULO-JOIN/2 invitation and pinned installers for a configured $route origin on cold start", async ({ submitted, expected, requirePinned }) => {
    const { call, service, manager } = connectionRoutes();
    expect(service.routeForOrigin(expected)).toBeUndefined();
    const { code, payload } = await call<DeviceInvitation>(invitations, { hubUrl: submitted, requirePinned, spkiSHA256: remote.mobileSpkiSHA256 });
    expect(code).toBe(201);
    expect(payload.joinInstruction?.startsWith("KULO-JOIN/2 ")).toBe(true);
    const installed = parseDeviceJoinInput(payload.joinInstruction!);
    expect(installed).toMatchObject({ hubUrl: expected, spkiSHA256: pin, hubId: manager.hubId });
    for (const text of [payload.command, payload.windowsCommand, payload.agentInstructions]) {
      const { hubUrl: parsedUrl, spkiSHA256, inviteToken } = parseDeviceJoinInput(text);
      expect(inviteToken === installed.inviteToken).toBe(true);
      expect({ parsedUrl, spkiSHA256 }).toEqual({ parsedUrl: expected, spkiSHA256: pin });
    }
    expect(manager.hasPendingComputerInvitations()).toBe(true);
  });

  it.each([hubUrl, "https://proxy.example"])("preserves the existing installer for %s even with an offline connector", async (url) => {
    const { call, status } = connectionRoutes();
    status.mockRejectedValue(new Error("connector unavailable"));
    const { payload } = await call<DeviceInvitation>(invitations, { hubUrl: url, spkiSHA256: remote.mobileSpkiSHA256 });
    expect(payload.joinInstruction).toBeUndefined();
    expect(payload.command.startsWith("curl -fsSL ")).toBe(true);
    expect(payload.windowsCommand.includes("Invoke-WebRequest")).toBe(true);
    expect(parseDeviceJoinInput(payload.command).spkiSHA256).toBeUndefined();
    expect(status).not.toHaveBeenCalled();
  });

  it("refuses unavailable configured origins, missing pins and connector failures before creating an invitation", async () => {
    const { call, status, transport, buildMobileMetadata, service, manager } = connectionRoutes();
    const issue = vi.spyOn(manager, "createInvitation");
    buildMobileMetadata.mockReturnValueOnce({ ...service.buildMobileMetadata(transport), candidates: [] });
    await expect(call(invitations, { hubUrl: origin })).rejects.toMatchObject({ code: "device_address_unavailable" });
    status.mockResolvedValueOnce({ ...transport, spkiSHA256: "" });
    await expect(call(invitations, { hubUrl: origin })).rejects.toMatchObject({ code: "connector_invalid_status" });
    status.mockRejectedValueOnce(new Error("connector unavailable"));
    await expect(call(invitations, { hubUrl: relay.origin })).rejects.toThrow("connector unavailable");
    expect(issue).not.toHaveBeenCalled();
    expect(manager.hasPendingComputerInvitations()).toBe(false);
  });

  it("rejects a formerly advertised, unknown or plaintext address selected with required pinning", async () => {
    const { call, status, service, manager } = connectionRoutes();
    expect(service.getNodeStatus(manager.localNodeId).effectiveOrigin).toBe(origin);
    manager.setLocalPublicAccess(undefined, true);
    for (const url of [origin, "https://unknown.example", hubUrl]) {
      await expect(call(invitations, { hubUrl: url, requirePinned: true, spkiSHA256: pin })).rejects.toMatchObject({ code: "device_address_unavailable" });
    }
    expect(status).not.toHaveBeenCalled();
    expect(manager.hasPendingComputerInvitations()).toBe(false);
  });

  it("uses the same trusted pin when the chat invitation selects a public address", async () => {
    const { call, manager } = connectionRoutes();
    vi.spyOn(manager, "localHubUrls").mockReturnValue([origin]);
    const { payload } = await call<{ instruction: string }>("/api/devices/chat-invitations", { hubId: manager.hubId, enable: false });
    expect(payload.instruction.startsWith("KULO-JOIN/2 ")).toBe(true);
    const { hubUrl: target, spkiSHA256, hubId } = parseDeviceJoinInput(payload.instruction);
    expect({ target, spkiSHA256, hubId }).toEqual({ target: origin, spkiSHA256: pin, hubId: manager.hubId });
  });

  it("returns relay discovery only to a public-access manager and keeps phone, SSH and unauthenticated callers isolated", async () => {
    const { call, requireMobileConnector, discoverableRelays } = connectionRoutes();
    const route = "/api/mobile/connection";
    const desktop = await call(route);
    expect(desktop.payload).toMatchObject({ discoverableRelays: [{ deviceId: "candidate", detectedPublicIps: ["203.0.113.8"] }] });
    const phone = await call(route, undefined, "phone");
    expect(phone.payload).toMatchObject({ deviceId: "phone", spkiSHA256: pin });
    expect(phone.payload).not.toHaveProperty("discoverableRelays");
    expect(requireMobileConnector).toHaveBeenCalledOnce();
    const ssh = await call(route, undefined, "ssh");
    expect(ssh.payload).not.toHaveProperty("discoverableRelays");
    await expect(call(route, undefined, "anonymous")).rejects.toMatchObject({ status: 403 });
    expect(discoverableRelays).toHaveBeenCalledOnce();
  });
});

describe("public access device state", () => {
  it("counts only active, unclaimed computer invitations", () => {
    const manager = fixture().open();
    expect(manager.isLocalPublicAccessEnabled()).toBe(false);
    expect(manager.hasPublicOrRelayAccessConfigured()).toBe(false);
    manager.createMobileInvitation({ ...metadata, candidates: metadata.candidates.slice(0, 1) });
    expect(manager.hasPendingComputerInvitations()).toBe(false);
    const first = manager.createInvitation({ hubUrl });
    expect(manager.hasPendingComputerInvitations()).toBe(true);
    manager.pair({ inviteToken: first.inviteToken, info });
    expect(manager.hasPendingComputerInvitations()).toBe(false);
    const second = manager.createInvitation({ hubUrl });
    vi.spyOn(Date, "now").mockReturnValue(second.invitation.expiresAt);
    expect(manager.hasPendingComputerInvitations()).toBe(false);
  });

  it("moves standalone config and fingerprint to the local cluster record and keeps the peer's own values on restart", () => {
    const f = fixture({ localPublicAccess: { ...config, customHost: "HUB.Example" }, devices: [remote] });
    const manager = f.open();
    manager.recordLocalMobileSpkiSHA256(pin);
    expect(f.read()).toMatchObject({ localPublicAccess: config, mobileSpkiSHA256: pin });
    expect(manager.isLocalPublicAccessEnabled()).toBe(true);
    manager.ensureClusterBootstrap({ nodeId: "host", standbyPublicKey: "s".repeat(32), identityPublicKey: "i".repeat(32) });
    const reopened = f.open();
    expect(reopened.isLocalPublicAccessEnabled()).toBe(true);
    expect(reopened.hasPublicOrRelayAccessConfigured()).toBe(true);
    const state = f.read();
    expect(state.localPublicAccess).toBeUndefined();
    expect(state.mobileSpkiSHA256).toBeUndefined();
    expect(state.devices.find((device) => device.id === "host")).toMatchObject({ publicAccess: config, mobileSpkiSHA256: pin });
    expect(state.devices.find((device) => device.id === remote.id)).toMatchObject(remote);
  });

  it("counts remote-only config separately and excludes revoked and unpaired records", () => {
    const manager = fixture({ devices: [remote] }).open();
    expect(manager.isLocalPublicAccessEnabled()).toBe(false);
    expect(manager.hasPublicOrRelayAccessConfigured()).toBe(true);
    const revoked = fixture({ devices: [remote], revokedIds: [remote.id] }).open();
    expect(revoked.hasPublicOrRelayAccessConfigured()).toBe(false);
    const pending = fixture({ devices: [{ ...remote, pairedAt: undefined }] }).open();
    expect(pending.hasPublicOrRelayAccessConfigured()).toBe(false);
  });

  it("keeps a standby's explicit HTTPS endpoint and pin when a heartbeat replaces its LAN addresses", () => {
    const f = fixture({ devices: [{ ...remote, standby: true, urls: ["http://192.168.1.99:7788", origin] }] });
    const manager = f.open();
    vi.spyOn(f.env, "listEnvs").mockReturnValue([{
      id: remote.id, name: remote.name, kind: remote.kind, rootDir: remote.rootDir, online: true, listenPort: 7788,
      info: { ...info, ips: ["203.0.113.10", "192.168.1.10"] }, platform: "linux", arch: "x64",
      capabilities: [], connectedAt: 1, lastSeenAt: 2,
    }]);
    const expectedUrls = [hubUrl, origin];
    expect(manager.buildClusterTopology(7788, hubUrl).hubs.find((hub) => hub.nodeId === remote.id))
      .toMatchObject({ urls: expectedUrls, spkiSHA256: remote.mobileSpkiSHA256 });
    expect(f.read().devices.find((device) => device.id === remote.id)?.urls).toEqual(expectedUrls);
  });

  it.each([
    ["local config", { localPublicAccess: { ...config, port: 0 } }],
    ["local fingerprint", { mobileSpkiSHA256: "A".repeat(64) }],
    ["peer config", { devices: [{ ...remote, publicAccess: { ...config, allowRelay: "true" } }] }],
    ["peer fingerprint", { devices: [{ ...remote, mobileSpkiSHA256: "b".repeat(63) }] }],
  ] as const)("rejects invalid %s on load", (_, fields) => {
    expect(fixture(fields).open).toThrow(/devices\.json/);
  });

  it("recognizes a computer upgrade and excludes paired phones even when they announce the relay capability", () => {
    const phone = { ...peerRecord("phone"), mobile: { invitationId: "00000000-0000-4000-8000-000000000001", installationHash: pin } };
    const f = fixture({ devices: [remote, phone] });
    const manager = f.open();
    const deskEnv: EnvNodeDescriptor = { id: remote.id, name: remote.name, kind: remote.kind, rootDir: remote.rootDir,
      online: true, platform: "linux", arch: "x64", capabilities: ["fs"], connectedAt: 1, lastSeenAt: 2 };
    const phoneEnv: EnvNodeDescriptor = { ...deskEnv, id: phone.id, platform: "android", capabilities: [PUBLIC_RELAY_CAPABILITY] };
    const nativeEnv: EnvNodeDescriptor = { ...phoneEnv, id: "unpaired", executionKind: "native-device" };
    const list = vi.spyOn(f.env, "listEnvs").mockReturnValue([deskEnv, phoneEnv, nativeEnv]);
    const capabilities = () => Object.fromEntries(manager.view(7788, hubUrl).devices.map((device) => [device.id, device.publicRelayCapable]));
    expect(capabilities()).toMatchObject({ desktop: false, phone: false, unpaired: false });
    list.mockReturnValue([{ ...deskEnv, capabilities: [...deskEnv.capabilities, PUBLIC_RELAY_CAPABILITY] }, phoneEnv, nativeEnv]);
    expect(capabilities()).toMatchObject({ desktop: true, phone: false, unpaired: false });
  });
});
