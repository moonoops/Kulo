import type { LookupAddress } from "node:dns";
import fs from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as envMod from "@kulo/env";
import {
  classifyIpAddress, CONNECTION_ROUTE_PRIORITY, DEFAULT_PUBLIC_ACCESS_PORT, extractDeviceJoinMatches,
  formatDeviceChatInvitation, formatDeviceInstallerInstructions, isConnectionRoute,
  isDisallowedPublicPort, isPeerConnectionEndpoint, isValidSpkiSha256, mayContainDeviceInvitation,
  normalizeNodePublicAccessConfig, parseDeviceJoinInput, parseStandaloneDeviceInvitation,
  PUBLIC_RELAY_CAPABILITY, redactDeviceInvitationText, SENSITIVE_TEXT_REDACTION,
  validateNodePublicAccessConfig, validatePublicHost, WARM_STANDBY_CAPABILITY,
  type DeviceInvitation, type DeviceSystemInfo, type EnvPublicProbeResult,
  type HubPublicProbeRequest, type HubRelayConfigDirective, type MobileConnectionMetadata,
  type NodePublicAccessConfig,
} from "@kulo/protocol";
import { buildLocalHubUrls } from "../packages/hub/src/device-cluster-state.js";
import { buildUrlsFromIps } from "../packages/hub/src/device-helpers.js";
import { DeviceInterconnectionManager, type DeviceState, type StoredDevice } from "../packages/hub/src/devices.js";
import {
  authenticateHttpPrincipal, resolveHttpRequestOrigin, resolveHubRequestAuthority, type HubAuthorityDevices,
} from "../packages/hub/src/http/authority.js";
import { handleConnectionEntryRoutes } from "../packages/hub/src/http/connection-entry-routes.js";
import type { HubHttpRouteContext } from "../packages/hub/src/http/context.js";
import {
  handleDevicesAndClusterRoutes, type DevicesClusterRoutesDeps,
} from "../packages/hub/src/http/devices-cluster-routes.js";
import { handlePublicAccessRoutes } from "../packages/hub/src/http/public-access-routes.js";
import type { MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { MobilePairingValidationError, parseMobileMetadata } from "../packages/hub/src/mobile-pairing.js";
import { standbyEndpoints } from "../packages/hub/src/public-endpoint-candidates.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import { DeviceJoinStaging } from "../packages/hub/src/tools-devices.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const origin = "https://hub.example:7790";
const hubUrl = "http://192.168.1.10:7788";
const epHubUrl = "http://192.168.42.2:7788";
const pin = "a".repeat(64);
const peers = ["desktop", "phone", "ssh"];
const authDevs: HubAuthorityDevices = {
  enabled: true, localNodeId: "host",
  authenticateClient: (t) => peers.find((id) => `${id}-client` === t),
  isLocalPrincipal: (id) => id === "host", isActivePairedPrincipal: (id) => peers.includes(id),
  isMobilePrincipal: (id) => id === "phone", isSshPrincipal: (id) => id === "ssh",
};
const baseInfo: DeviceSystemInfo = {
  hostname: "hub", platform: "linux", arch: "x64", release: "t", cpu: "t", memoryBytes: 1, ips: ["192.168.42.2"],
};
const relayCand = { route: "relay", origin: "https://relay.example:7790", relayNodeId: "relay-1", relayNodeName: "Relay One", priority: 12 } as const;
const sampleMeta: MobileConnectionMetadata = {
  hubName: "Hub", spkiSHA256: pin,
  candidates: [
    { route: "lan", origin: "https://192.168.1.10:7789" }, { route: "public", origin, priority: 0 }, relayCand,
    { route: "tailscale", origin: "https://100.64.0.2:7789" }, { route: "relay", origin: "https://other-relay.example" },
  ],
};
const baseCfg = { enabled: true, port: 7790, customHost: "hub.example", allowRelay: false };
const localCfg: NodePublicAccessConfig = { enabled: true, customHost: "home.example", port: 7790 };
const relayCfg: NodePublicAccessConfig = { enabled: true, allowRelay: true, customHost: "relay.example", port: 7791, externalPort: 443 };
const pubIp: LookupAddress = { address: "203.0.113.8", family: 4 };
const peerRec = (id: string): StoredDevice => ({
  id, name: id, kind: "reverse-ws", rootDir: "~/Kulo", envToken: `${id}-env`, clientToken: `${id}-client`, pairedAt: 1,
});
const remotePeer = { ...peerRec("desktop"), publicAccess: { ...baseCfg, customHost: "relay.example", allowRelay: true }, mobileSpkiSHA256: "b".repeat(64) };
const phoneRec = { ...peerRec("phone"), mobile: { invitationId: "00000000-0000-4000-8000-000000000001", installationHash: pin } };

const makeReq = (tok?: string, headers?: IncomingHttpHeaders, method = "GET"): IncomingMessage => ({
  method, socket: { remoteAddress: "127.0.0.1" },
  headers: {
    origin, host: "127.0.0.1:7788", "x-forwarded-proto": "https",
    "x-kulo-external-host": new URL(origin).host, ...(tok && { authorization: `Bearer ${tok}` }), ...headers,
  },
} as IncomingMessage);

const connAuth = (bearer: string, headers?: IncomingHttpHeaders, isMobileConnector = true) =>
  resolveHubRequestAuthority({
    req: makeReq(bearer, headers, "POST"), parsedUrl: new URL(origin), devices: authDevs,
    hubAdminToken: ADMIN, isMobileConnector, requestOrigin: (r) => resolveHttpRequestOrigin(r, isMobileConnector),
  });

const probeReply = (req: HubPublicProbeRequest, res: Pick<EnvPublicProbeResult, "ok" | "error" | "proofHmac"> = { ok: false, error: "No route" }): EnvPublicProbeResult => ({
  requestId: req.requestId, origin: req.origin, configRevision: req.configRevision, addressFamily: "ipv4", resolvedIp: pubIp.address, ...res,
});

function stateEnv(fields: Record<string, unknown> = {}) {
  const dir = useTempDir("kulo-pub-auth-", { realpath: false });
  const file = path.join(dir, "devices.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, hubId: "hub-id", enabled: true, devices: [], ...fields }));
  vi.spyOn(envMod, "collectDeviceSystemInfo").mockReturnValue({ ...baseInfo, ips: [] });
  const env = new envMod.EnvManager({ enableLocal: false });
  registerCleanup(() => env.close());
  return { dir, env, open: () => new DeviceInterconnectionManager(dir, env), read: (): DeviceState => JSON.parse(fs.readFileSync(file, "utf8")) };
}

function makeEndpointEnv(mode: "routes" | "external" | "lan" | "none" = "external") {
  const isRoutes = mode === "routes";
  const dir = useTempDir("kulo-pub-ep-", { realpath: false });
  vi.spyOn(envMod, "collectDeviceSystemInfo").mockReturnValue(isRoutes ? { ...baseInfo, ips: [] } : baseInfo);
  if (isRoutes) {
    fs.writeFileSync(path.join(dir, "devices.json"), JSON.stringify({
      version: 1, hubId: "hub-id", enabled: true, localPublicAccess: baseCfg, devices: [remotePeer, phoneRec],
    }));
  }
  const env = new envMod.EnvManager({ enableLocal: false });
  const devs = new DeviceInterconnectionManager(dir, env, !isRoutes);
  const url = isRoutes ? hubUrl : epHubUrl;
  let deviceId = "";
  let peer = makeEnvDescriptor({ id: "none", name: "Probe", kind: "reverse-ws", rootDir: "/work", capabilities: [PUBLIC_RELAY_CAPABILITY] });
  if (!isRoutes) {
    devs.setLocalPublicAccess(localCfg);
    const { inviteToken } = devs.createInvitation({ name: "Probe", hubUrl: url });
    const pInfo = { ...baseInfo, hostname: "peer", ips: [mode === "external" ? "10.12.0.9" : "192.168.42.9"] };
    deviceId = devs.pair({ inviteToken, info: pInfo }).deviceId;
    peer = makeEnvDescriptor({
      id: deviceId, name: "Probe", kind: "reverse-ws", rootDir: "/work", info: pInfo,
      capabilities: [PUBLIC_RELAY_CAPABILITY], publicIps: mode === "external" ? [pubIp.address] : [],
    });
    vi.spyOn(env, "listEnvs").mockReturnValue(mode === "none" ? [] : [peer]);
  }
  const reqProbe = vi.spyOn(env, "requestPublicProbe").mockImplementation(async (_id, req) => probeReply(req));
  const sendCfg = vi.spyOn(env, "sendRelayConfig").mockReturnValue(true);
  const status: MobileConnectorStatus = isRoutes
    ? { hubId: devs.hubId, spkiSHA256: pin, candidates: [{ route: "lan", origin: "https://192.168.1.10:7789" }], tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false } }
    : {
      hubId: devs.hubId, spkiSHA256: "ab".repeat(32), boundPort: 41443,
      candidates: [{ route: "lan", origin: "https://192.168.42.2:41443" }, { route: "tailscale", origin: "https://[fd7a:115c:a1e0::7]:8443" }],
      tailscale: { mode: "embedded", state: "Running", loginAvailable: false },
    };
  const statusFn = vi.fn(async () => status);
  const lookup = vi.fn<NonNullable<envMod.PublicProbeTransport["lookup"]>>().mockResolvedValue([pubIp]);
  const fetchPinned = vi.fn<typeof envMod.pinnedFetch>().mockRejectedValue(new Error("No route"));
  const getSshHost = vi.fn<(id: string) => string | undefined>();
  const ingress = { setLocalHubTarget: vi.fn(async () => {}), stop: vi.fn(async () => {}), clearLocalHubTarget: vi.fn(), releaseIdleListener: vi.fn(async () => {}) };
  const openSvc = (m: DeviceInterconnectionManager) => new PublicEndpointsService({
    devices: m, env, getDeviceView: () => m.view(7788, url), getLocalPublicIps: () => [],
    getSshConnectionHost: getSshHost, getClusterTopology: () => m.buildClusterTopology(7788, url),
    connector: { status: statusFn, activeListenPort: status.boundPort }, ingress, lookup, fetchPinned,
  });
  const svc = openSvc(devs);
  registerCleanup(() => svc.close());
  registerCleanup(() => env.close());
  const reopenDevs = () => new DeviceInterconnectionManager(dir, env);
  const reopen = () => {
    const s = openSvc(reopenDevs());
    registerCleanup(() => s.close());
    return s;
  };
  const buildMeta = vi.fn((cur: MobileConnectorStatus) => {
    const snap = svc.buildMobileMetadata(cur);
    return { ...snap, candidates: [...snap.candidates, relayCand] };
  });
  const discRelays = vi.fn(() => [{ deviceId: "candidate", name: "Candidate", detectedPublicIps: ["203.0.113.8"], defaultPort: 7790 }]);
  const reqConn = vi.fn();
  const deps = {
    devices: devs, getActualPort: () => 7788, mobileConnector: { status: statusFn }, requireMobileConnector: reqConn,
    publicEndpoints: {
      getNodeStatus: svc.getNodeStatus.bind(svc), routeForOrigin: svc.routeForOrigin.bind(svc),
      buildMobileMetadata: buildMeta, discoverableRelays: discRelays,
    },
  };
  async function call<T = object>(pathname: string, body?: Record<string, unknown>, who = "desktop") {
    const req = makeReq(`${who}-client`, undefined, body ? "POST" : "GET");
    const parsedUrl = new URL(pathname, origin);
    const requestOrigin = (m: IncomingMessage) => resolveHttpRequestOrigin(m, true);
    const authority = resolveHubRequestAuthority({ req, parsedUrl, devices: authDevs, requestOrigin, isMobileConnector: true, hubAdminToken: ADMIN });
    const sendJson = vi.fn<HubHttpRouteContext["sendJson"]>();
    const ctx = {
      req, res: {}, pathname, parsedUrl, authority, requestOrigin, sendJson,
      currentDevice: () => authority.principalId, hub: { connectionManager: { redact: (n: string) => n } },
      readJsonBody: async () => body, readJsonObject: async () => body,
    };
    expect(await handleDevicesAndClusterRoutes(ctx as unknown as HubHttpRouteContext, deps as unknown as DevicesClusterRoutesDeps)).toBe(true);
    const [, code, payload] = sendJson.mock.lastCall!;
    return { code, payload: payload as T };
  }
  const verify = (id = devs.localNodeId, force = false) => svc.verifyNodePublicAccess(id, force ? { force: true } : undefined);
  const nodeSt = (id = devs.localNodeId) => svc.getNodeStatus(id);
  const meta = (s: MobileConnectorStatus | NonNullable<typeof devs.savedMobileConnectorTransport> = status) => svc.buildMobileMetadata(s);
  return {
    svc, devs, env, localId: devs.localNodeId, deviceId, peer, status, statusFn,
    reqProbe, sendCfg, lookup, fetchPinned, getSshHost, reopen, reopenDevs,
    call, buildMeta, discRelays, reqConn, verify, nodeSt, meta,
  };
}

// 1. Public addresses, route ranking, ports, endpoints & pinned invitations
describe("public addresses, routes, ports & pinned invitations", () => {
  it("ranks routes, classifies strict/CGNAT IP literals, and validates public hosts", () => {
    expect(CONNECTION_ROUTE_PRIORITY).toEqual({ lan: 0, public: 1, p2p: 2, relay: 3, tailscale: 4 });
    for (const r of Object.keys(CONNECTION_ROUTE_PRIORITY)) expect(isConnectionRoute(r)).toBe(true);
    for (const r of ["vpn", "PUBLIC", "toString", "__proto__", null]) expect(isConnectionRoute(r)).toBe(false);

    const ipGroups = {
      "non-shareable": [
        "", "host.example", "1.2.3", "10.0.0.256", "001.2.3.4", "[8.8.8.8]", "0127.0.0.1", "0.42.0.1",
        "127.255.0.1", "169.254.0.1", "198.18.0.0", "198.19.255.255", "224.0.0.0", "239.255.255.255",
        "240.0.0.0", "255.255.255.255", "::", "::1", "fe80::1%eth0", "febf::1", "ff02::1", "64:ff9b::808:808",
        "2001:0DB8:ffff::1", "::ffff:127.0.0.1", "::ffff:a9fe:0001", "::ffff:010.0.0.1", "1::2::3", "2001:db9::1%",
      ],
      lan: [
        "10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.1.2",
        "fc00::1", "FDFF::1%en0", "fd7a:115c:a1e1::1", "[::FFFF:192.168.1.2]", "0:0:0:0:0:ffff:ac1f:ffff",
      ],
      tailscale: ["fd7a:115c:a1e0::1", "[FD7A:115C:A1E0:1234::1]"],
      public: [
        "8.8.8.8", "192.0.2.1", "198.51.100.8", "203.0.113.9", "100.63.255.255", "100.128.0.0", "172.32.0.0",
        "198.17.255.255", "198.20.0.0", "2001:db9::1", "2606:4700::1111%en0", "::ffff:203.0.113.9", "::ffff:cb00:7109",
      ],
    };
    for (const [route, list] of Object.entries(ipGroups)) {
      for (const a of list) expect(classifyIpAddress(a), a).toBe(route);
    }
    const ts = new Set(["100.64.0.0", "100.127.255.255", "10.0.0.1"]);
    expect([
      classifyIpAddress("100.64.0.0"), classifyIpAddress("100.64.0.1", ts),
      classifyIpAddress("::ffff:6440:0000", ts), classifyIpAddress("100.127.255.255", [...ts]),
      classifyIpAddress("10.0.0.1", ts),
    ]).toEqual(["non-shareable", "non-shareable", "tailscale", "tailscale", "lan"]);

    for (const [val, host, kind] of [
      ["203.0.113.7", "203.0.113.7", "ipv4"], ["[2606:4700:0:0::1111]", "2606:4700::1111", "ipv6"],
      ["::ffff:cb00:7107", "203.0.113.7", "ipv4"], ["EXAMPLE.COM.", "example.com", "domain"],
      ["BÜCHER.example", "xn--bcher-kva.example", "domain"],
    ]) expect(validatePublicHost(val)).toEqual({ ok: true, host, kind });

    const badHosts = [
      "localhost", "printer", "printer.lan", "node.local", "box.internal", "home.arpa", "box.home.arpa.",
      "api.localhost", "192.168.0.1", "100.64.0.1", "fd7a:115c:a1e0::1", "[::ffff:127.0.0.1]", "x..example",
      "-x.example", "bad_.example", "x.example..", "a".repeat(64) + ".example", Array(5).fill("a".repeat(51)).join("."),
      "127.1", "0x7f.0.0.1", "0xcb007107", "203.0.113.007", "3405803783", "203.0.113.7.", "x.example:443",
      "https://x.example", "[2606:4700::1111]:443", "x.example/a", "x.example\\a", "x.example#x", "x.example?x",
      "u@x.example", "x%2eexample", " x.example", "x.example\n", "x.\u0000example", 443, null,
    ];
    for (const h of badHosts) {
      expect(validatePublicHost(h), String(h)).toMatchObject({ ok: false, error: expect.any(String) });
    }
  });

  it("enforces public port ranges, config normalization, and 5-route peer endpoints", () => {
    for (let p = 0; p < 1024; p++) expect(isDisallowedPublicPort(p), String(p)).toBe(p !== 443);
    for (const p of [
      1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665,
      6666, 6667, 6668, 6669, 6679, 6697, 10080, -1, 65536, 7790.1, NaN, Infinity, "7790",
    ]) expect(isDisallowedPublicPort(p), String(p)).toBe(true);
    for (const p of [1024, 1721, 6664, 6670, 7790, 10081, 65535]) {
      expect(isDisallowedPublicPort(p), String(p)).toBe(false);
    }

    expect([DEFAULT_PUBLIC_ACCESS_PORT, normalizeNodePublicAccessConfig()])
      .toEqual([7790, { enabled: false, port: 7790 }]);
    const inp = { enabled: true, port: 7790, externalPort: 443, customHost: "REMOTE.EXAMPLE.", allowRelay: false };
    const norm = { ...inp, customHost: "remote.example" };
    expect(validateNodePublicAccessConfig(inp)).toEqual({ ok: true, config: norm });
    expect(normalizeNodePublicAccessConfig(inp)).toEqual(norm);
    const badCfgs = [
      null, [], { enabled: 1 }, { port: "7790" }, { port: 6000 },
      { externalPort: 10080 }, { customHost: "localhost" }, { allowRelay: "yes" },
    ];
    for (const bad of badCfgs) {
      expect(validateNodePublicAccessConfig(bad)).toMatchObject({ ok: false });
      expect(() => normalizeNodePublicAccessConfig(bad)).toThrow();
    }

    for (const ep of [
      { route: "public", origin }, { route: "public", origin, tlsPinned: true },
      { route: "p2p", origin: "https://p2p.kulo.internal", tlsPinned: true },
      { route: "relay", origin, relayNodeId: "relay-1", relayNodeName: "中继", priority: 0 },
      { route: "lan", origin: "http://192.168.1.2:7788" }, { route: "tailscale", origin: "https://[fd7a:115c:a1e0::1]" },
    ]) expect(isPeerConnectionEndpoint(ep)).toBe(true);
    for (const ep of [
      { route: "relay", origin }, { route: "relay", origin, relayNodeId: "bad id" },
      { route: "public", origin: "http://hub.example" }, { route: "p2p", origin: "http://p2p.kulo.internal" },
      { route: "relay", origin: "http://hub.example", relayNodeId: "relay-1" },
      { route: "public", origin: "https://127.0.0.1" }, { route: "public", origin: "https://hub.example:6000" },
      { route: "lan", origin: origin + "/path" }, { route: "lan", origin: "https://u@hub.example" },
      { route: "public", origin, tlsPinned: 1 }, { route: "public", origin, priority: -1 }, { route: "unknown", origin },
    ]) expect(isPeerConnectionEndpoint(ep)).toBe(false);
  });

  it("round-trips and redacts pinned KULO-JOIN/2 invitations, installers, and malformed pins", () => {
    const spki = "0123456789abcdef".repeat(4);
    const v1 = { hubUrl: origin, hubId: "hub-1", hubName: '工作室 "一号"', inviteToken: "synthetic-public-join-example" };
    const v2 = { ...v1, spkiSHA256: spki };
    const wire = `KULO-JOIN/2 ${v1.hubUrl} ${v1.inviteToken} ${v1.hubId} ${spki} ${JSON.stringify(v1.hubName)}`;
    expect([isValidSpkiSha256(spki), formatDeviceChatInvitation(v2)]).toEqual([true, wire]);
    expect([parseStandaloneDeviceInvitation(wire), parseDeviceJoinInput(wire)]).toEqual([v2, v2]);
    const unpinned = formatDeviceChatInvitation(v1);
    expect([unpinned.startsWith("KULO-JOIN/1 "), parseStandaloneDeviceInvitation(unpinned)]).toEqual([true, v1]);

    const creds = { hubUrl: v1.hubUrl, inviteToken: v1.inviteToken, spkiSHA256: spki };
    for (const t of Object.values(formatDeviceInstallerInstructions(creds))) {
      expect([parseStandaloneDeviceInvitation(t), parseDeviceJoinInput(t)]).toEqual([creds, creds]);
      expect(mayContainDeviceInvitation(JSON.stringify({ t }))).toBe(true);
      expect(redactDeviceInvitationText(t)).toBe(t.replaceAll(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    }
    for (const t of [
      `${v1.hubUrl} ${v1.inviteToken} ${spki}`,
      `peer.mjs install --hub '${v1.hubUrl}' --invite '${v1.inviteToken}' --spki '${spki}'`,
    ]) {
      expect(parseDeviceJoinInput(t)).toEqual(creds);
      expect(redactDeviceInvitationText(t)).toBe(t.replace(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    }
    const quoted = `> ${wire}\n${v1.inviteToken}`;
    const [m] = extractDeviceJoinMatches(quoted);
    expect(m && quoted.slice(m.tokenStart, m.tokenEnd)).toBe(v1.inviteToken);
    expect(redactDeviceInvitationText(quoted)).toBe(quoted.replaceAll(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    for (const bad of [spki.toUpperCase(), spki.slice(1), spki + "0", "z".repeat(64)]) {
      const mal = wire.replace(spki, bad);
      expect(isValidSpkiSha256(bad)).toBe(false);
      expect(() => formatDeviceChatInvitation({ ...v1, spkiSHA256: bad })).toThrow();
      expect(parseStandaloneDeviceInvitation(mal)).toBeUndefined();
      expect(redactDeviceInvitationText(mal)).toBe(mal.replace(v1.inviteToken, SENSITIVE_TEXT_REDACTION));
    }
  });
});

// 2. Public connector authority, entry routes & candidates
describe("public connector authority, entry routes & candidates", () => {
  it("authenticates paired Bearer only on connector and rejects proxy/cross-origin/admin escalations", () => {
    const auth = (bearer?: string, query?: string, viaMobileConnector = true) => {
      const u = new URL(origin);
      if (query) u.searchParams.set("token", query);
      return authenticateHttpPrincipal(makeReq(bearer), u, ADMIN, authDevs, { viaMobileConnector });
    };
    const anon = { principalId: undefined, authSource: undefined };
    expect([auth(ADMIN), auth(undefined, ADMIN), auth(undefined, "desktop-client")]).toEqual([anon, anon, anon]);
    expect([
      auth("desktop-client", ADMIN),
      auth(ADMIN, undefined, false),
      auth(undefined, "desktop-client", false),
    ]).toEqual([
      { principalId: "desktop", authSource: "bearer" },
      { principalId: "host", authSource: "bearer" },
      { principalId: "desktop", authSource: "query" },
    ]);

    const denied = { hasOwnerHubControl: false, canManagePublicAccess: false, isHubLocalDisplay: false };
    for (const [tok, hdrs, mc, extra] of [
      ["desktop-client", { "x-real-ip": "192.0.2.5" }, true, { isVerifiedMobileConnector: false }],
      ["desktop-client", {}, false, { isVerifiedMobileConnector: false, isSameOrigin: false }],
      ["desktop-client", { origin: "http://hub.example:7790" }, true, { isSameOrigin: false }],
      ["desktop-client", { "x-kulo-external-host": "hub.example:7790/path" }, true, { isSameOrigin: false }],
      [ADMIN, { "x-forwarded-proto": undefined }, true, { principalId: undefined }],
    ] as const) expect(connAuth(tok, hdrs, mc)).toMatchObject({ ...denied, ...extra });
  });

  it.each([
    { peer: "desktop", owner: true, publicAccess: true },
    { peer: "phone", owner: false, publicAccess: false },
    { peer: "ssh", owner: true, publicAccess: false },
  ])("resolves same-origin $peer controls through a verified connector", ({ peer, owner, publicAccess }) => {
    expect(connAuth(`${peer}-client`)).toMatchObject({
      principalId: peer, isVerifiedMobileConnector: true, isHubLocalDisplay: false,
      isTrustedPairedPeer: owner, hasOwnerHubControl: owner,
      canManageDevices: true, canManagePublicAccess: publicAccess,
    });
  });

  function callEntry(pathname: string, o: { pending?: boolean; connector?: boolean; hubId?: string; method?: string } = {}) {
    const res = { writeHead: vi.fn<(s: number, h: OutgoingHttpHeaders) => void>(), end: vi.fn<(b?: string) => void>() };
    const stream = vi.fn((_f: string, target: ServerResponse, hdrs: OutgoingHttpHeaders) => {
      target.writeHead(200, hdrs);
      target.end();
    });
    const req = makeReq(undefined, { "x-kulo-hub-id": o.hubId }, o.method ?? "GET");
    const handled = handleConnectionEntryRoutes(req, res as unknown as ServerResponse, pathname, {
      viaMobileConnector: o.connector ?? true,
      devices: { enabled: true, hubId: "hub-id", hasPendingComputerInvitations: () => o.pending ?? false },
      streamStaticFile: stream,
    });
    return { handled, status: res.writeHead.mock.lastCall?.[0], body: res.end.mock.lastCall?.[0], file: stream.mock.lastCall?.[0] };
  }

  it.each(["/connect", "/api/connect"])("gates installers and peer bundle under %s on a pending invitation", (prefix) => {
    const origExists = fs.existsSync;
    const bundle = path.join("env", "dist", "peer.mjs");
    vi.spyOn(fs, "existsSync").mockImplementation((f) => (typeof f === "string" && f.endsWith(bundle)) || origExists(f));
    for (const asset of ["install.sh", "install.ps1", "peer.mjs"]) {
      const p = `${prefix}/${asset}`;
      expect(callEntry(p)).toMatchObject({ handled: true, status: 404, body: "Not Found", file: undefined });
      const served = callEntry(p, { pending: true });
      expect(served).toMatchObject({ handled: true, status: 200 });
      if (asset === "peer.mjs") expect(served.file).toMatch(/[/\\]env[/\\]dist[/\\]peer\.mjs$/);
      else expect(new Set(served.body?.match(/(?:\/api)?\/connect\/peer\.mjs/g))).toEqual(new Set([`${prefix}/peer.mjs`]));
    }
    expect(callEntry(`${prefix}/install.sh`, { connector: false }).status).toBe(200);
  });

  it("hides health/internal/foreign-hub routes on connector, validates candidates, and strips public plaintext IPs", () => {
    for (const [p, method] of [["/api/health", "GET"], ["/api/internal/memory-llm", "POST"], ["/api/internal/memory-llm/call", "POST"]] as const) {
      expect(callEntry(p, { method })).toMatchObject({ handled: true, status: 404, body: "Not Found" });
      expect(callEntry(p, { method, connector: false })).toMatchObject({ handled: false, status: undefined });
    }
    expect(callEntry("/api/mobile/info", { hubId: "different" })).toMatchObject({ handled: true, status: 404, body: "Not Found" });
    for (const hubId of [undefined, "hub-id"]) expect(callEntry("/api/mobile/info", { hubId })).toMatchObject({ handled: false, status: undefined });

    const stg = new DeviceJoinStaging();
    const tok = "synthetic-staged-device-invitation";
    stg.stage(origin, tok);
    const sealed = stg.sealText(`KULO-JOIN/2 ${origin} ${tok} hub-id ${pin} "Hub"`);
    expect(sealed.text).not.toContain(tok);
    expect(stg.resolve(sealed.joinRef!)).toMatchObject({ hubUrl: origin, inviteToken: tok, hubId: "hub-id", spkiSHA256: pin });

    expect(parseMobileMetadata(sampleMeta)).toEqual(sampleMeta);
    for (const fields of [
      { route: "other" }, { origin: "http://relay.example" }, { relayNodeId: "bad id" },
      { relayNodeName: "relay\nname" }, { priority: -1 }, { priority: 1.5 },
    ]) expect(() => parseMobileMetadata({ ...sampleMeta, candidates: [{ ...relayCand, ...fields }] }), JSON.stringify(fields)).toThrow(MobilePairingValidationError);

    const ips = ["8.8.8.8", "203.0.113.10", "2606:4700::1111", "192.168.1.10", "100.64.0.2", "fd7a:115c:a1e0::1"];
    const exp = [hubUrl, "http://100.64.0.2:7788", "http://[fd7a:115c:a1e0::1]:7788"];
    const sec = "https://[2606:4700::1111]:7790";
    expect(buildUrlsFromIps(ips, 7788)).toEqual(exp);
    expect(buildLocalHubUrls(ips, 7788, "http://203.0.113.10:7788")).toEqual(exp);
    expect(buildLocalHubUrls(ips, 7788, sec)).toEqual([sec, ...exp]);
  });
});

// 3. Public connection HTTP routes & device state
describe("public connection HTTP routes & device state", () => {
  const invPath = "/api/devices/invitations";

  it.each([
    { route: "direct", sub: "HTTPS://HUB.Example.:7790/", exp: origin, reqPin: undefined },
    { route: "relay", sub: "https://RELAY.example:7790/", exp: relayCand.origin, reqPin: true },
  ])("issues KULO-JOIN/2 and pinned installers for $route origin on cold start", async ({ sub, exp, reqPin }) => {
    const { call, svc, devs } = makeEndpointEnv("routes");
    expect(svc.routeForOrigin(exp)).toBeUndefined();
    const { code, payload } = await call<DeviceInvitation>(invPath, {
      hubUrl: sub, requirePinned: reqPin, spkiSHA256: remotePeer.mobileSpkiSHA256,
    });
    expect([code, payload.joinInstruction?.startsWith("KULO-JOIN/2 ")]).toEqual([201, true]);
    const inst = parseDeviceJoinInput(payload.joinInstruction!);
    expect(inst).toMatchObject({ hubUrl: exp, spkiSHA256: pin, hubId: devs.hubId });
    for (const t of [payload.command, payload.windowsCommand, payload.agentInstructions]) {
      const { hubUrl: u, spkiSHA256, inviteToken } = parseDeviceJoinInput(t);
      expect([inviteToken === inst.inviteToken, u, spkiSHA256]).toEqual([true, exp, pin]);
    }
    expect(devs.hasPendingComputerInvitations()).toBe(true);
  });

  it("handles offline installers, unavailable/unpinned rejections, chat invitations, and relay discovery isolation", async () => {
    for (const url of [hubUrl, "https://proxy.example"]) {
      const r = makeEndpointEnv("routes");
      r.statusFn.mockRejectedValue(new Error("connector unavailable"));
      const { payload: p } = await r.call<DeviceInvitation>(invPath, {
        hubUrl: url, spkiSHA256: remotePeer.mobileSpkiSHA256,
      });
      expect([p.joinInstruction, p.command.startsWith("curl -fsSL "), p.windowsCommand.includes("Invoke-WebRequest")])
        .toEqual([undefined, true, true]);
      expect([parseDeviceJoinInput(p.command).spkiSHA256, r.statusFn.mock.calls.length]).toEqual([undefined, 0]);
    }

    const r1 = makeEndpointEnv("routes");
    const issue = vi.spyOn(r1.devs, "createInvitation");
    r1.buildMeta.mockReturnValueOnce({ ...r1.meta(), candidates: [] });
    await expect(r1.call(invPath, { hubUrl: origin })).rejects.toMatchObject({ code: "device_address_unavailable" });
    r1.statusFn.mockResolvedValueOnce({ ...r1.status, spkiSHA256: "" });
    await expect(r1.call(invPath, { hubUrl: origin })).rejects.toMatchObject({ code: "connector_invalid_status" });
    r1.statusFn.mockRejectedValueOnce(new Error("connector unavailable"));
    await expect(r1.call(invPath, { hubUrl: relayCand.origin })).rejects.toThrow("connector unavailable");
    expect([issue.mock.calls.length, r1.devs.hasPendingComputerInvitations()]).toEqual([0, false]);

    const r2 = makeEndpointEnv("routes");
    expect(r2.nodeSt().effectiveOrigin).toBe(origin);
    r2.devs.setLocalPublicAccess(undefined, true);
    for (const url of [origin, "https://unknown.example", hubUrl]) {
      await expect(r2.call(invPath, { hubUrl: url, requirePinned: true, spkiSHA256: pin }))
        .rejects.toMatchObject({ code: "device_address_unavailable" });
    }
    expect([r2.statusFn.mock.calls.length, r2.devs.hasPendingComputerInvitations()]).toEqual([0, false]);

    const r3 = makeEndpointEnv("routes");
    vi.spyOn(r3.devs, "localHubUrls").mockReturnValue([origin]);
    const chat = await r3.call<{ instruction: string }>("/api/devices/chat-invitations", {
      hubId: r3.devs.hubId, enable: false,
    });
    expect(chat.payload.instruction.startsWith("KULO-JOIN/2 ")).toBe(true);
    expect(parseDeviceJoinInput(chat.payload.instruction))
      .toMatchObject({ hubUrl: origin, spkiSHA256: pin, hubId: r3.devs.hubId });

    const r4 = makeEndpointEnv("routes");
    const desktop = await r4.call("/api/mobile/connection");
    expect(desktop.payload).toMatchObject({
      discoverableRelays: [{ deviceId: "candidate", detectedPublicIps: ["203.0.113.8"] }],
    });
    const phone = await r4.call("/api/mobile/connection", undefined, "phone");
    expect(phone.payload).toMatchObject({ deviceId: "phone", spkiSHA256: pin });
    expect(phone.payload).not.toHaveProperty("discoverableRelays");
    expect((await r4.call("/api/mobile/connection", undefined, "ssh")).payload).not.toHaveProperty("discoverableRelays");
    await expect(r4.call("/api/mobile/connection", undefined, "anonymous")).rejects.toMatchObject({ status: 403 });
    expect([r4.reqConn.mock.calls.length, r4.discRelays.mock.calls.length]).toEqual([1, 1]);
  });

  it("tracks computer invitations, migrates standalone config/pin, preserves standby HTTPS, and gates relay capability", () => {
    const emptyInfo = { ...baseInfo, ips: [] };
    const m1 = stateEnv().open();
    expect([m1.isLocalPublicAccessEnabled(), m1.hasPublicOrRelayAccessConfigured()]).toEqual([false, false]);
    m1.createMobileInvitation({ ...sampleMeta, candidates: sampleMeta.candidates.slice(0, 1) });
    expect(m1.hasPendingComputerInvitations()).toBe(false);
    const first = m1.createInvitation({ hubUrl });
    expect(m1.hasPendingComputerInvitations()).toBe(true);
    m1.pair({ inviteToken: first.inviteToken, info: emptyInfo });
    expect(m1.hasPendingComputerInvitations()).toBe(false);
    const second = m1.createInvitation({ hubUrl });
    vi.spyOn(Date, "now").mockReturnValue(second.invitation.expiresAt);
    expect(m1.hasPendingComputerInvitations()).toBe(false);

    const f2 = stateEnv({ localPublicAccess: { ...baseCfg, customHost: "HUB.Example" }, devices: [remotePeer] });
    const m2 = f2.open();
    m2.recordLocalMobileSpkiSHA256(pin);
    expect(f2.read()).toMatchObject({ localPublicAccess: baseCfg, mobileSpkiSHA256: pin });
    expect(m2.isLocalPublicAccessEnabled()).toBe(true);
    m2.ensureClusterBootstrap({ nodeId: "host", standbyPublicKey: "s".repeat(32), identityPublicKey: "i".repeat(32) });
    const re2 = f2.open();
    const st2 = f2.read();
    expect([re2.isLocalPublicAccessEnabled(), re2.hasPublicOrRelayAccessConfigured()]).toEqual([true, true]);
    expect([st2.localPublicAccess, st2.mobileSpkiSHA256]).toEqual([undefined, undefined]);
    expect(st2.devices.find((d) => d.id === "host")).toMatchObject({ publicAccess: baseCfg, mobileSpkiSHA256: pin });
    expect(st2.devices.find((d) => d.id === remotePeer.id)).toMatchObject(remotePeer);

    const m3 = stateEnv({ devices: [remotePeer] }).open();
    expect([
      m3.isLocalPublicAccessEnabled(),
      m3.hasPublicOrRelayAccessConfigured(),
      stateEnv({ devices: [remotePeer], revokedIds: [remotePeer.id] }).open().hasPublicOrRelayAccessConfigured(),
      stateEnv({ devices: [{ ...remotePeer, pairedAt: undefined }] }).open().hasPublicOrRelayAccessConfigured(),
    ]).toEqual([false, true, false, false]);

    const f4 = stateEnv({ devices: [{ ...remotePeer, standby: true, urls: ["http://192.168.1.99:7788", origin] }] });
    const m4 = f4.open();
    vi.spyOn(f4.env, "listEnvs").mockReturnValue([makeEnvDescriptor({
      id: remotePeer.id, name: remotePeer.name, kind: remotePeer.kind, rootDir: remotePeer.rootDir,
      listenPort: 7788, info: { ...baseInfo, ips: ["203.0.113.10", "192.168.1.10"] }, capabilities: [],
    })]);
    expect(m4.buildClusterTopology(7788, hubUrl).hubs.find((h) => h.nodeId === remotePeer.id))
      .toMatchObject({ urls: [hubUrl, origin], spkiSHA256: remotePeer.mobileSpkiSHA256 });
    expect(f4.read().devices.find((d) => d.id === remotePeer.id)?.urls).toEqual([hubUrl, origin]);

    const f5 = stateEnv({ devices: [remotePeer, phoneRec] });
    const m5 = f5.open();
    const desk = makeEnvDescriptor({
      id: remotePeer.id, name: remotePeer.name, kind: remotePeer.kind,
      rootDir: remotePeer.rootDir, capabilities: ["fs"],
    });
    const phone = { ...desk, id: phoneRec.id, platform: "android", capabilities: [PUBLIC_RELAY_CAPABILITY] };
    const native = { ...phone, id: "unpaired", executionKind: "native-device" as const };
    const list = vi.spyOn(f5.env, "listEnvs").mockReturnValue([desk, phone, native]);
    const caps = () => Object.fromEntries(m5.view(7788, hubUrl).devices.map((d) => [d.id, d.publicRelayCapable]));
    expect(caps()).toMatchObject({ desktop: false, phone: false, unpaired: false });
    list.mockReturnValue([{ ...desk, capabilities: ["fs", PUBLIC_RELAY_CAPABILITY] }, phone, native]);
    expect(caps()).toMatchObject({ desktop: true, phone: false, unpaired: false });
  });

  it.each([
    ["local config", { localPublicAccess: { ...baseCfg, port: 0 } }],
    ["local fingerprint", { mobileSpkiSHA256: "A".repeat(64) }],
    ["peer config", { devices: [{ ...remotePeer, publicAccess: { ...baseCfg, allowRelay: "true" } }] }],
    ["peer fingerprint", { devices: [{ ...remotePeer, mobileSpkiSHA256: "b".repeat(63) }] }],
  ] as const)("rejects invalid %s on devices.json load", (_label, fields) => {
    expect(stateEnv(fields).open).toThrow(/devices\.json/);
  });
});

// 4. PublicEndpointsService probing, revisions, standby pins, leases & conflict rollback
describe("PublicEndpointsService lifecycle, probing, DNS vetting & leases", () => {
  function holdProbe(probe: ReturnType<typeof makeEndpointEnv>["reqProbe"]) {
    const started = Promise.withResolvers<HubPublicProbeRequest>();
    const response = Promise.withResolvers<EnvPublicProbeResult>();
    probe.mockImplementationOnce((_id, req) => {
      started.resolve(req);
      return response.promise;
    });
    return { started: started.promise, finish: response.resolve };
  }

  it("maintains monotonic endpointRevision across clock rollback and route/config/verify updates", async () => {
    vi.useFakeTimers();
    const { svc, devs, status, reopen, reopenDevs, meta } = makeEndpointEnv("none");
    expect(devs.savedMobileConnectorTransport).toBeUndefined();
    const first = meta();
    const writes = vi.fn();
    devs.setOnWrite(writes);
    expect([meta(), writes.mock.calls.length]).toEqual([first, 0]);

    devs.setLocalPublicAccess({ ...localCfg, port: 7792, externalPort: localCfg.port });
    const reconf = meta();
    expect(reconf.candidates).toEqual(first.candidates);
    expect(reconf.endpointRevision).toBeGreaterThan(first.endpointRevision);
    await svc.close();
    vi.setSystemTime(first.endpointRevision - 60_000);
    const restarted = reopen();
    const cached = reopenDevs().savedMobileConnectorTransport!;
    expect(cached).toEqual({
      spkiSHA256: status.spkiSHA256,
      candidates: first.candidates.filter((c) => c.route === "lan" || c.route === "tailscale"),
    });
    expect(restarted.buildMobileMetadata(cached)).toEqual(reconf);
    expect((await restarted.verifyNodePublicAccess("local")).state).toBe("unverified_local");
    const checked = restarted.buildMobileMetadata(status);
    expect(checked.candidates).toEqual(first.candidates);
    expect(checked.endpointRevision).toBeGreaterThan(reconf.endpointRevision);

    status.candidates = [...status.candidates, { route: "lan", origin: "https://192.168.42.3:43219" }];
    const moved = restarted.buildMobileMetadata(status);
    expect(moved.endpointRevision).toBeGreaterThan(checked.endpointRevision);
    status.candidates.reverse();
    expect(restarted.buildMobileMetadata(status)).toEqual(moved);
  });

  it("builds standby endpoints, persists/rotates standby pins, and discovers public offline SSH relays", () => {
    const cands = standbyEndpoints(
      relayCfg, [pubIp.address],
      ["http://192.168.1.2:7788", "http://100.64.5.2:7788", "https://192.168.1.2:41611"],
      [{ route: "tailscale", origin: "https://100.64.5.2:8443" }],
    );
    expect(cands).toEqual([
      { route: "lan", origin: "https://192.168.1.2:41611", priority: 0, tlsPinned: true },
      { route: "public", origin: "https://relay.example", priority: 1, tlsPinned: true },
      { route: "tailscale", origin: "https://100.64.5.2:8443", priority: 4, tlsPinned: true },
    ]);
    expect(standbyEndpoints({ ...relayCfg, enabled: false }, [], ["http://192.168.1.2:7788"])).toEqual([]);
    const many = standbyEndpoints(
      relayCfg, [], Array.from({ length: 80 }, (_, i) => `https://10.0.0.${i + 1}:41443`), cands,
    );
    expect([many.length, new Set(many.map((c) => c.route))]).toEqual([64, new Set(["lan", "public", "tailscale"])]);

    const f1 = makeEndpointEnv("external");
    f1.peer.capabilities.push(WARM_STANDBY_CAPABILITY);
    f1.peer.standbyPublicKey = "p".repeat(32);
    f1.peer.listenPort = 7788;
    vi.spyOn(f1.env, "getEnvDescriptor").mockImplementation((id) => (id === f1.deviceId ? f1.peer : undefined));
    f1.devs.setDeviceStandby(f1.deviceId, true, {
      nodeId: "primary", standbyPublicKey: "s".repeat(32),
      identityPublicKey: "i".repeat(32), listenPort: 7788, origin: epHubUrl,
    });
    f1.devs.setDevicePublicAccess(f1.deviceId, { ...relayCfg, allowRelay: false });
    const init = f1.meta();
    expect(init.clusterHubs.some((h) => h.nodeId === f1.deviceId)).toBe(false);
    const [p1, p2] = ["c".repeat(64), "d".repeat(64)];
    for (const exp of [p1, p2]) {
      f1.devs.observeRegisteredEnv({ ...f1.peer, mobileSpkiSHA256: exp });
      expect(f1.reopenDevs().getStandbyRecord(f1.deviceId)?.mobileSpkiSHA256).toBe(exp);
    }
    f1.devs.observeRegisteredEnv({ ...f1.peer, mobileSpkiSHA256: "invalid" });
    const after = f1.meta();
    expect(after.endpointRevision).toBeGreaterThan(init.endpointRevision);
    expect(after.clusterHubs.find((h) => h.nodeId === f1.deviceId)).toEqual({
      nodeId: f1.deviceId, name: f1.peer.name, role: "standby", priority: 1, spkiSHA256: p2,
      candidates: [{ route: "public", origin: "https://relay.example", priority: 1, tlsPinned: true }],
    });
    expect(after.candidates.some((c) => c.origin === "https://relay.example")).toBe(false);

    const f2 = makeEndpointEnv("lan");
    f2.peer.online = false;
    const connId = "connection-11111111-2222-3333-4444-555555555555";
    f2.devs.recordSsh({ deviceId: f2.deviceId, connectionId: connId, remotePort: 12000, remoteNodePath: "/bin/node" });
    for (const h of ["edge", "192.168.42.9"]) {
      f2.getSshHost.mockReturnValue(h);
      expect(f2.svc.discoverableRelays()).toEqual([]);
    }
    f2.getSshHost.mockReturnValue("ssh.example.org");
    expect(f2.svc.discoverableRelays()).toMatchObject([{ deviceId: f2.deviceId, sshHost: "ssh.example.org" }]);
    expect(f2.getSshHost).toHaveBeenLastCalledWith(connId);
    f2.devs.setDevicePublicAccess(f2.deviceId, relayCfg);
    expect(f2.svc.discoverableRelays()).toEqual([]);
  });

  it("handles /23 LAN prefix, probe coalescing/backoff, stale proof rejection, and auth traffic evidence", async () => {
    vi.useFakeTimers();
    const fLan = makeEndpointEnv("lan");
    fLan.peer.info = { ...baseInfo, ips: ["192.168.43.9"] };
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      en0: [{
        address: "192.168.42.2", netmask: "255.255.254.0", cidr: "192.168.42.2/23",
        family: "IPv4", internal: false, mac: "00:00:00:00:00:00",
      }],
    });
    expect((await fLan.verify()).state).toBe("unverified_local");

    const fB = makeEndpointEnv("external");
    const d1 = holdProbe(fB.reqProbe);
    const pA = fB.verify();
    const req1 = await d1.started;
    const pB = fB.verify(fB.localId, true);
    d1.finish(probeReply(req1));
    expect((await Promise.all([pA, pB])).map((r) => r.state)).toEqual(["unreachable", "unreachable"]);
    expect(fB.reqProbe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999);
    await fB.verify();
    expect(fB.reqProbe).toHaveBeenCalledTimes(1);
    await fB.verify(fB.localId, true);
    expect(fB.reqProbe).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await fB.verify();
    expect(fB.reqProbe).toHaveBeenCalledTimes(3);

    const fS = makeEndpointEnv("external");
    const d2 = holdProbe(fS.reqProbe);
    const prev = fS.verify();
    const req2 = await d2.started;
    const proof = fS.svc.computeProbeProof(req2.probeNonce, req2.origin);
    expect(proof).toEqual(expect.any(String));
    fS.devs.setLocalPublicAccess({ ...localCfg, customHost: "new-home.example", externalPort: 8444 });
    const cur = await fS.verify();
    expect(cur).toMatchObject({ state: "unreachable", effectiveOrigin: "https://new-home.example:8444" });
    expect(cur.configRevision).toBeGreaterThan(req2.configRevision);
    d2.finish(probeReply(req2, { ok: true, proofHmac: proof }));
    await prev;
    expect(fS.nodeSt()).toMatchObject({
      state: cur.state, effectiveOrigin: cur.effectiveOrigin, configRevision: cur.configRevision,
    });

    const fA = makeEndpointEnv("lan");
    expect((await fA.verify()).state).toBe("unverified_local");
    fA.svc.noteExternalAuthenticatedTraffic("other.example:7790");
    expect(fA.nodeSt().state).toBe("unverified_local");
    const d3 = holdProbe(fA.reqProbe);
    const pend = fA.verify(fA.localId, true);
    const req3 = await d3.started;
    fA.svc.noteExternalAuthenticatedTraffic("home.example:7790");
    expect(fA.nodeSt().state).toBe("ready");
    d3.finish(probeReply(req3));
    await pend;
    expect(fA.nodeSt().state).toBe("ready");
  });

  it.each(["none", "lan"] as const)("retains explicit Hub address without external vantage (%s)", async (vantage) => {
    const f = makeEndpointEnv(vantage);
    expect(await f.verify()).toMatchObject({ state: "unverified_local" });
    expect(f.reqProbe).toHaveBeenCalledTimes(vantage === "lan" ? 1 : 0);
    expect(f.meta().candidates).toContainEqual(
      expect.objectContaining({ route: "public", origin: "https://home.example:7790" }),
    );
  });

  it.each([
    ["matching Hub and proof", "ready"], ["another Hub ID", "unreachable"],
    ["HMAC for another nonce", "unreachable"], ["HMAC for another origin", "unreachable"],
  ] as const)("vets relay DNS answers and HTTP probe proof (%s)", async (mode, expected) => {
    const f = makeEndpointEnv("external");
    f.devs.setDevicePublicAccess(f.deviceId, relayCfg);
    if (mode === "matching Hub and proof") {
      for (const ans of [[], [pubIp, { address: "10.0.0.7", family: 4 }]]) {
        f.lookup.mockResolvedValueOnce(ans);
        expect((await f.verify(f.deviceId, true)).state).toBe("unreachable");
        expect(f.fetchPinned).not.toHaveBeenCalled();
      }
      f.lookup.mockClear();
    }
    f.lookup.mockResolvedValue([pubIp, { address: "203.0.113.9", family: 4 }]);
    let signed: string | undefined;
    f.fetchPinned.mockImplementation(async (url, init) => {
      const target = new URL(url);
      const nonce = new Headers(init?.headers).get("X-Kulo-Probe-Nonce")!;
      signed = f.svc.computeProbeProof(
        mode === "HMAC for another nonce" ? "previous-challenge" : nonce,
        mode === "HMAC for another origin" ? "https://other.example" : target.origin,
      );
      const hubId = mode === "another Hub ID" ? "other-hub" : f.devs.hubId;
      return Response.json({ version: 2, hubId }, { headers: { "X-Kulo-Probe-Proof": signed ?? "" } });
    });
    expect((await f.verify(f.deviceId, true)).state).toBe(expected);
    expect(signed).toMatch(/^[a-f0-9]{64}$/);
    expect(f.lookup).toHaveBeenCalledExactlyOnceWith("relay.example", { all: true, verbatim: true });
    const [url, init, policy] = f.fetchPinned.mock.calls[0]!;
    expect([new URL(url).href, init?.redirect, policy.expectedSpkiSHA256])
      .toEqual(["https://relay.example/api/mobile/info", "error", f.status.spkiSHA256]);
    const sel = vi.fn();
    policy.lookup!("relay.example", { all: true }, sel);
    expect(sel).toHaveBeenCalledExactlyOnceWith(null, [pubIp]);
  });

  it("renews relay leases cleanly on timer and clears timers on close", async () => {
    vi.useFakeTimers();
    const f = makeEndpointEnv("external");
    f.devs.setDevicePublicAccess(f.deviceId, relayCfg);
    f.status.candidates.push({ route: "public", origin: "https://edge.example:7790" });
    await f.svc.syncAllRelays(f.status);
    const [target, first] = f.sendCfg.mock.lastCall!;
    expect(target).toBe(f.deviceId);
    expect(first).toMatchObject({
      enabled: true, listenPort: 7791, leaseExpiresAt: Date.now() + 300_000,
      expectedSpkiSHA256: f.status.spkiSHA256,
    });
    expect(first.directTargets).toHaveLength(2);
    expect(first.directTargets).toEqual(expect.arrayContaining([
      { transport: "lan", host: "192.168.42.2", port: 41443 },
      { transport: "tailscale", host: "fd7a:115c:a1e0::7", port: 8443 },
    ]));
    f.sendCfg.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.sendCfg).toHaveBeenCalledWith(f.deviceId, { ...first, leaseExpiresAt: Date.now() + 300_000 });
    f.sendCfg.mockClear();
    await f.svc.close();
    await vi.advanceTimersByTimeAsync(600_000);
    expect([f.sendCfg.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0]);
  });

  it("rolls back late relay port conflicts and ignores superseded conflicts", async () => {
    const f = makeEndpointEnv("lan");
    vi.spyOn(f.env, "getEnvDescriptor").mockImplementation((id) => (id === f.deviceId ? f.peer : undefined));
    f.fetchPinned.mockImplementation(async (url, init) => {
      const nonce = new Headers(init?.headers).get("x-kulo-probe-nonce")!;
      const proof = f.svc.computeProbeProof(nonce, new URL(url).origin)!;
      return Response.json({ hubId: f.devs.hubId }, { headers: { "x-kulo-probe-proof": proof } });
    });
    const [origPort, delayedPort, nextPort] = [7791, 7792, 7793];
    let lastDelayed!: HubRelayConfigDirective;
    const conflict = (d: HubRelayConfigDirective) => f.svc.onRelayStatus(f.deviceId, {
      state: "error", activeConnections: 0, configRevision: d.configRevision, errorCode: "public_port_in_use",
    });
    f.sendCfg.mockImplementation((_id, d) => {
      if (d.listenPort === delayedPort) lastDelayed = d;
      else queueMicrotask(() => f.svc.onRelayStatus(f.deviceId, {
        state: "listening", activeConnections: 0, listenPort: d.listenPort, configRevision: d.configRevision,
      }));
      return true;
    });
    const pathname = `/api/devices/${f.deviceId}/public-access`;
    const put = async (port: number) => {
      const sendJson = vi.fn();
      const ctx = {
        req: { method: "PUT" }, res: {}, pathname, parsedUrl: new URL(pathname, epHubUrl),
        authority: { canManagePublicAccess: true }, sendJson,
        readJsonObject: async () => ({ ...relayCfg, port, externalPort: port }),
      } as unknown as HubHttpRouteContext;
      await handlePublicAccessRoutes(ctx, {
        devices: f.devs, publicEndpoints: f.svc, getActualPort: () => 7788,
        mobileConnector: { localListenPort: f.status.boundPort }, disconnectRelay: vi.fn(),
        deviceView: () => f.devs.view(7788, epHubUrl),
      });
      expect(sendJson.mock.calls[0]?.[1]).toBe(200);
    };
    const expectRelay = (port: number) => {
      expect(f.reopenDevs().getNodePublicAccess(f.deviceId)).toEqual({ ...relayCfg, port, externalPort: port });
      expect(f.meta().candidates.filter((c) => c.route === "relay").map((c) => c.origin))
        .toEqual([`https://relay.example:${port}`]);
    };
    await put(origPort);
    await put(delayedPort);
    conflict(lastDelayed);
    await vi.waitFor(() => expectRelay(origPort));
    await f.svc.syncAllRelays(f.status);
    expect(f.sendCfg.mock.lastCall?.[1].listenPort).toBe(origPort);

    await put(delayedPort);
    const superseded = lastDelayed;
    await put(nextPort);
    conflict(superseded);
    expectRelay(nextPort);
    await f.svc.syncAllRelays(f.status);
    expect(f.sendCfg.mock.lastCall?.[1].listenPort).toBe(nextPort);
  });
});
