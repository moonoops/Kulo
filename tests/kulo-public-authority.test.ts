import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http, { type IncomingMessage } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import * as E from "@kulo/env";
import { type FirewallCommandResult, type FirewallCommandRunner, PublicFirewallManager, hasPreexistingUfwPublicTcpAllow, parseUfwNumberedStatus } from "../packages/env/src/public-firewall.js";
import { RelayServer } from "../packages/env/src/relay-server.js";
import { DeviceJoinStaging } from "../packages/hub/src/tools-devices.js";
import * as P from "@kulo/protocol";
import { BridgeRelayControl } from "../packages/env/src/bridge-ws.js";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "../packages/hub/node_modules/undici/index.js";
import { buildLocalHubUrls } from "../packages/hub/src/device-cluster-state.js";
import { buildUrlsFromIps } from "../packages/hub/src/device-helpers.js";
import { DeviceInterconnectionManager, type DeviceState } from "../packages/hub/src/devices.js";
import { proxyFetch, retainEnvironmentProxy } from "../packages/hub/src/http-transport.js";
import { authenticateHttpPrincipal, resolveHttpRequestOrigin, resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { handleConnectionEntryRoutes } from "../packages/hub/src/http/devices-cluster-routes.js";
import { handleDevicesAndClusterRoutes } from "../packages/hub/src/http/devices-cluster-routes.js";
import { handlePublicAccessRoutes } from "../packages/hub/src/http/public-access-routes.js";
import type { MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { MobilePairingValidationError, parseMobileMetadata } from "../packages/hub/src/mobile-pairing.js";
import { standbyEndpoints } from "../packages/hub/src/public-endpoint-candidates.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createMockHttpServer, listenServer, wsUpgradeStatus } from "./helpers/net-ws-harness.js";
import { createDeferred, createGate, readJson, registerCleanup, stubEnv, useTempDir, writeJson } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const eq = (a: unknown, b: unknown, m?: string) => expect(a, m).toEqual(b);
const is = (a: unknown, b: unknown, m?: string) => expect(a, m).toBe(b);
const has = (a: unknown, b: object, m?: string) => expect(a, m).toMatchObject(b);
const calls = (f: { mock: { calls: unknown[] } }) => f.mock.calls.length;
const adv = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const origin = "https://hub.example:7790";
const hubUrl = "http://192.168.1.10:7788";
const epUrl = "http://192.168.42.2:7788";
const pin = "a".repeat(64);
const peers = ["desktop", "phone", "ssh"];
const authDevs = {
  enabled: true, localNodeId: "host",
  authenticateClient: (t?: string) => peers.find((id) => `${id}-client` === t),
  isLocalPrincipal: (id: string) => id === "host",
  isActivePairedPrincipal: (id: string) => peers.includes(id),
  isMobilePrincipal: (id: string) => id === "phone",
  isSshPrincipal: (id: string) => id === "ssh",
};
const baseInfo = { hostname: "hub", platform: "linux", arch: "x64", release: "t", cpu: "t", memoryBytes: 1, ips: ["192.168.42.2"] };
const relayCand = { route: "relay", origin: "https://relay.example:7790", relayNodeId: "relay-1", relayNodeName: "Relay One", priority: 12 } as const;
const sampleMeta = {
  hubName: "Hub", spkiSHA256: pin,
  candidates: [
    { route: "lan" as const, origin: "https://192.168.1.10:7789" },
    { route: "public" as const, origin, priority: 0 },
    relayCand,
    { route: "tailscale" as const, origin: "https://100.64.0.2:7789" },
    { route: "relay" as const, origin: "https://other-relay.example" },
  ],
};
const baseCfg = { enabled: true, port: 7790, customHost: "hub.example", allowRelay: false };
const localCfg: P.NodePublicAccessConfig = { enabled: true, customHost: "home.example", port: 7790 };
const relayCfg: P.NodePublicAccessConfig = { enabled: true, allowRelay: true, customHost: "relay.example", port: 7791, externalPort: 443 };
const pubIp = { address: "203.0.113.8", family: 4 as const };
const peerRec = (id: string) => ({ id, name: id, kind: "reverse-ws" as const, rootDir: "~/Kulo", envToken: `${id}-env`, clientToken: `${id}-client`, pairedAt: 1 });
const remotePeer = { ...peerRec("desktop"), publicAccess: { ...baseCfg, customHost: "relay.example", allowRelay: true }, mobileSpkiSHA256: "b".repeat(64) };
const phoneRec = { ...peerRec("phone"), mobile: { invitationId: "00000000-0000-4000-8000-000000000001", installationHash: pin } };
const peerEnv = (over: Parameters<typeof makeEnvDescriptor>[0] = {}) =>
  makeEnvDescriptor({ id: remotePeer.id, name: remotePeer.name, kind: remotePeer.kind, rootDir: remotePeer.rootDir, ...over });
const makeReq = (tok?: string, headers?: http.IncomingHttpHeaders, method = "GET") => ({
  method, socket: { remoteAddress: "127.0.0.1" },
  headers: { origin, host: "127.0.0.1:7788", "x-forwarded-proto": "https", "x-kulo-external-host": "hub.example:7790", ...(tok && { authorization: `Bearer ${tok}` }), ...headers },
} as IncomingMessage);
const resolveAuth = (req: IncomingMessage, parsedUrl = new URL(origin), mc = true) =>
  resolveHubRequestAuthority({ req, parsedUrl, devices: authDevs, hubAdminToken: ADMIN, isMobileConnector: mc, requestOrigin: (r) => resolveHttpRequestOrigin(r, mc) });
const probeReply = (req: P.HubPublicProbeRequest, res: Partial<P.EnvPublicProbeResult> = { error: "No route" }) => ({
  requestId: req.requestId, origin: req.origin, configRevision: req.configRevision, addressFamily: "ipv4" as const, resolvedIp: pubIp.address, ok: false, ...res,
});

function stateEnv(fields: Record<string, unknown> = {}) {
  const dir = useTempDir("kulo-pub-auth-", { realpath: false });
  const file = path.join(dir, "devices.json");
  writeJson(file, { version: 1, hubId: "hub-id", enabled: true, devices: [], ...fields });
  vi.spyOn(E, "collectDeviceSystemInfo").mockReturnValue({ ...baseInfo, ips: [] });
  const env = new E.EnvManager({ enableLocal: false });
  registerCleanup(() => env.close());
  return { env, open: () => new DeviceInterconnectionManager(dir, env), read: (): DeviceState => readJson(file) };
}

function ep(mode: "routes" | "external" | "lan" | "none" = "external") {
  const isR = mode === "routes";
  const dir = useTempDir("kulo-pub-ep-", { realpath: false });
  vi.spyOn(E, "collectDeviceSystemInfo").mockReturnValue(isR ? { ...baseInfo, ips: [] } : baseInfo);
  if (isR) writeJson(path.join(dir, "devices.json"), { version: 1, hubId: "hub-id", enabled: true, localPublicAccess: baseCfg, devices: [remotePeer, phoneRec] });
  const env = new E.EnvManager({ enableLocal: false });
  const devs = new DeviceInterconnectionManager(dir, env, !isR);
  const url = isR ? hubUrl : epUrl;
  let deviceId = "";
  let peer = makeEnvDescriptor({ id: "none", name: "Probe", kind: "reverse-ws", rootDir: "/work", capabilities: [P.PUBLIC_RELAY_CAPABILITY] });
  const listEnvs = vi.spyOn(env, "listEnvs");
  if (!isR) {
    devs.setLocalPublicAccess(localCfg);
    const info = { ...baseInfo, hostname: "peer", ips: [mode === "external" ? "10.12.0.9" : "192.168.42.9"] };
    deviceId = devs.pair({ inviteToken: devs.createInvitation({ name: "Probe", hubUrl: url }).inviteToken, info }).deviceId;
    peer = makeEnvDescriptor({ id: deviceId, name: "Probe", kind: "reverse-ws", rootDir: "/work", info, capabilities: [P.PUBLIC_RELAY_CAPABILITY], publicIps: mode === "external" ? [pubIp.address] : [] });
    listEnvs.mockReturnValue(mode === "none" ? [] : [peer]);
  }
  const reqProbe = vi.spyOn(env, "requestPublicProbe").mockImplementation(async (_id, req) => probeReply(req));
  const sendCfg = vi.spyOn(env, "sendRelayConfig").mockReturnValue(true);
  const status: MobileConnectorStatus = isR
    ? { hubId: devs.hubId, spkiSHA256: pin, candidates: [{ route: "lan", origin: "https://192.168.1.10:7789" }], tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false } }
    : { hubId: devs.hubId, spkiSHA256: "ab".repeat(32), boundPort: 41443, candidates: [{ route: "lan", origin: "https://192.168.42.2:41443" }, { route: "tailscale", origin: "https://[fd7a:115c:a1e0::7]:8443" }], tailscale: { mode: "embedded", state: "Running", loginAvailable: false } };
  const statusFn = vi.fn(async () => status);
  const lookup = vi.fn<NonNullable<E.PublicProbeTransport["lookup"]>>().mockResolvedValue([pubIp]);
  const fetchPinned = vi.fn<typeof E.pinnedFetch>().mockRejectedValue(new Error("No route"));
  const getSshHost = vi.fn<(id: string) => string | undefined>();
  const noop = vi.fn(async () => {});
  const ingress = { setLocalHubTarget: noop, stop: noop, clearLocalHubTarget: noop, releaseIdleListener: noop };
  const openSvc = (m: DeviceInterconnectionManager) => {
    const s = new PublicEndpointsService({
      devices: m, env, getDeviceView: () => m.view(7788, url), getLocalPublicIps: () => [],
      getSshConnectionHost: getSshHost, getClusterTopology: () => m.buildClusterTopology(7788, url),
      connector: { status: statusFn, activeListenPort: status.boundPort }, ingress, lookup, fetchPinned,
    });
    registerCleanup(() => s.close());
    return s;
  };
  const svc = openSvc(devs);
  registerCleanup(() => env.close());
  const reopenDevs = () => new DeviceInterconnectionManager(dir, env);
  const buildMeta = vi.fn((cur: MobileConnectorStatus) => ({ ...svc.buildMobileMetadata(cur), candidates: [...svc.buildMobileMetadata(cur).candidates, relayCand] }));
  const discRelays = vi.fn(() => [{ deviceId: "candidate", name: "Candidate", detectedPublicIps: [pubIp.address], defaultPort: 7790 }]);
  const reqConn = vi.fn();
  const deps = {
    devices: devs, getActualPort: () => 7788, mobileConnector: { status: statusFn }, requireMobileConnector: reqConn,
    publicEndpoints: { getNodeStatus: svc.getNodeStatus.bind(svc), routeForOrigin: svc.routeForOrigin.bind(svc), buildMobileMetadata: buildMeta, discoverableRelays: discRelays },
  };
  async function call<T = any>(pathname: string, body?: Record<string, unknown>, who = "desktop") {
    const req = makeReq(`${who}-client`, undefined, body ? "POST" : "GET");
    const parsedUrl = new URL(pathname, origin);
    const authority = resolveAuth(req, parsedUrl, true);
    const sendJson = vi.fn();
    const json = async () => body;
    const ctx = { req, res: {}, pathname, parsedUrl, authority, sendJson, requestOrigin: (m: IncomingMessage) => resolveHttpRequestOrigin(m, true), currentDevice: () => authority.principalId, hub: { connectionManager: { redact: (n: string) => n } }, readJsonBody: json, readJsonObject: json };
    is(await handleDevicesAndClusterRoutes(ctx as never, deps as never), true);
    return { code: sendJson.mock.lastCall![1] as number, payload: sendJson.mock.lastCall![2] as T };
  }
  const mockProof = () => fetchPinned.mockImplementation(async (u, init) => {
    const proof = svc.computeProbeProof(new Headers(init?.headers).get("x-kulo-probe-nonce")!, new URL(u).origin)!;
    return Response.json({ hubId: devs.hubId }, { headers: { "x-kulo-probe-proof": proof } });
  });
  return {
    svc, devs, env, listEnvs, localId: devs.localNodeId, deviceId, peer, status, statusFn, reqProbe, sendCfg,
    lookup, fetchPinned, getSshHost, reopenDevs, reopen: () => openSvc(reopenDevs()), call, buildMeta, discRelays, reqConn, mockProof,
    setPub: (cfg: P.NodePublicAccessConfig) => devs.setDevicePublicAccess(deviceId, cfg),
    onSt: (st: P.EnvRelayStatusReport) => svc.onRelayStatus(deviceId, st),
    listen: (extra: Partial<P.EnvRelayStatusReport> = {}) => {
      const { configRevision, listenPort } = sendCfg.mock.lastCall![1];
      svc.onRelayStatus(deviceId, { configRevision, listenPort, state: "listening", activeConnections: 0, ...extra });
    },
    verify: (id = devs.localNodeId, force = false) => svc.verifyNodePublicAccess(id, force ? { force: true } : undefined),
    nodeSt: (id = devs.localNodeId) => svc.getNodeStatus(id),
    meta: (s: MobileConnectorStatus | NonNullable<typeof devs.savedMobileConnectorTransport> = status) => svc.buildMobileMetadata(s),
  };
}

// 1. Public addresses, route ranking, ports, endpoints & pinned invitations
describe("public addresses, routes, ports & invites", () => {
  it("ranks routes, classifies IPs & validates hosts", () => {
    eq(P.CONNECTION_ROUTE_PRIORITY, { lan: 0, public: 1, p2p: 2, relay: 3, tailscale: 4 });
    for (const r of Object.keys(P.CONNECTION_ROUTE_PRIORITY)) is(P.isConnectionRoute(r), true);
    for (const r of ["vpn", "PUBLIC", "toString", "__proto__", null]) is(P.isConnectionRoute(r), false);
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
      for (const a of list) is(P.classifyIpAddress(a), route, a);
    }
    const ts = new Set(["100.64.0.0", "100.127.255.255", "10.0.0.1"]);
    const cls = P.classifyIpAddress;
    eq(
      [cls("100.64.0.0"), cls("100.64.0.1", ts), cls("::ffff:6440:0000", ts), cls("100.127.255.255", [...ts]), cls("10.0.0.1", ts)],
      ["non-shareable", "non-shareable", "tailscale", "tailscale", "lan"],
    );
    for (const [val, host, kind] of [
      ["203.0.113.7", "203.0.113.7", "ipv4"],
      ["[2606:4700:0:0::1111]", "2606:4700::1111", "ipv6"],
      ["::ffff:cb00:7107", "203.0.113.7", "ipv4"],
      ["EXAMPLE.COM.", "example.com", "domain"],
      ["BÜCHER.example", "xn--bcher-kva.example", "domain"],
    ]) eq(P.validatePublicHost(val), { ok: true, host, kind });
    for (const h of [
      "localhost", "printer", "printer.lan", "node.local", "box.internal", "home.arpa", "box.home.arpa.",
      "api.localhost", "192.168.0.1", "100.64.0.1", "fd7a:115c:a1e0::1", "[::ffff:127.0.0.1]", "x..example",
      "-x.example", "bad_.example", "x.example..", "a".repeat(64) + ".example", Array(5).fill("a".repeat(51)).join("."),
      "127.1", "0x7f.0.0.1", "0xcb007107", "203.0.113.007", "3405803783", "203.0.113.7.", "x.example:443",
      "https://x.example", "[2606:4700::1111]:443", "x.example/a", "x.example\\a", "x.example#x", "x.example?x",
      "u@x.example", "x%2eexample", " x.example", "x.example\n", "x.\u0000example", 443, null,
    ]) has(P.validatePublicHost(h), { ok: false, error: expect.any(String) }, String(h));
  });

  it("enforces ports, config & 5-route endpoints", () => {
    for (let p = 0; p < 1024; p++) is(P.isDisallowedPublicPort(p), p !== 443, String(p));
    for (const p of [
      1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
      6667, 6668, 6669, 6679, 6697, 10080, -1, 65536, 7790.1, NaN, Infinity, "7790",
    ]) is(P.isDisallowedPublicPort(p), true, String(p));
    for (const p of [1024, 1721, 6664, 6670, 7790, 10081, 65535]) is(P.isDisallowedPublicPort(p), false);
    eq([P.DEFAULT_PUBLIC_ACCESS_PORT, P.normalizeNodePublicAccessConfig()], [7790, { enabled: false, port: 7790 }]);
    const inp = { enabled: true, port: 7790, externalPort: 443, customHost: "REMOTE.EXAMPLE.", allowRelay: false };
    const norm = { ...inp, customHost: "remote.example" };
    eq([P.validateNodePublicAccessConfig(inp), P.normalizeNodePublicAccessConfig(inp)], [{ ok: true, config: norm }, norm]);
    for (const bad of [
      null, [], { enabled: 1 }, { port: "7790" }, { port: 6000 }, { externalPort: 10080 }, { customHost: "localhost" }, { allowRelay: "yes" },
    ]) {
      has(P.validateNodePublicAccessConfig(bad), { ok: false });
      expect(() => P.normalizeNodePublicAccessConfig(bad)).toThrow();
    }
    const pe = (route: string, o = origin, extra = {}) => ({ route, origin: o, ...extra });
    for (const ok of [
      pe("public"), pe("public", origin, { tlsPinned: true }), pe("p2p", "https://p2p.kulo.internal", { tlsPinned: true }),
      pe("relay", origin, { relayNodeId: "relay-1", relayNodeName: "中继", priority: 0 }),
      pe("lan", "http://192.168.1.2:7788"), pe("tailscale", "https://[fd7a:115c:a1e0::1]"),
    ]) is(P.isPeerConnectionEndpoint(ok), true);
    for (const bad of [
      pe("relay"), pe("relay", origin, { relayNodeId: "bad id" }), pe("public", "http://hub.example"),
      pe("p2p", "http://p2p.kulo.internal"), pe("relay", "http://hub.example", { relayNodeId: "relay-1" }),
      pe("public", "https://127.0.0.1"), pe("public", "https://hub.example:6000"), pe("lan", origin + "/path"),
      pe("lan", "https://u@hub.example"), pe("public", origin, { tlsPinned: 1 }), pe("public", origin, { priority: -1 }), pe("unknown"),
    ]) is(P.isPeerConnectionEndpoint(bad), false);
  });

  it("round-trips KULO-JOIN/2, redacts tokens & bounds QR", () => {
    const spki = "0123456789abcdef".repeat(4);
    const tok = "synthetic-public-join-example";
    const v1 = { hubUrl: origin, hubId: "hub-1", hubName: '工作室 "一号"', inviteToken: tok };
    const v2 = { ...v1, spkiSHA256: spki };
    const wire = `KULO-JOIN/2 ${origin} ${tok} ${v1.hubId} ${spki} ${JSON.stringify(v1.hubName)}`;
    const chkRed = (s: string) => is(P.redactDeviceInvitationText(s), s.replaceAll(tok, P.SENSITIVE_TEXT_REDACTION));
    eq([P.isValidSpkiSha256(spki), P.formatDeviceChatInvitation(v2)], [true, wire]);
    eq([P.parseStandaloneDeviceInvitation(wire), P.parseDeviceJoinInput(wire)], [v2, v2]);
    const v1Wire = P.formatDeviceChatInvitation(v1);
    eq([v1Wire.startsWith("KULO-JOIN/1 "), P.parseStandaloneDeviceInvitation(v1Wire)], [true, v1]);
    const creds = { hubUrl: origin, inviteToken: tok, spkiSHA256: spki };
    for (const t of Object.values(P.formatDeviceInstallerInstructions(creds))) {
      eq([P.parseStandaloneDeviceInvitation(t), P.parseDeviceJoinInput(t), P.mayContainDeviceInvitation(JSON.stringify({ t }))], [creds, creds, true]);
      chkRed(t);
    }
    for (const t of [`${origin} ${tok} ${spki}`, `peer.mjs install --hub '${origin}' --invite '${tok}' --spki '${spki}'`]) {
      eq(P.parseDeviceJoinInput(t), creds);
      chkRed(t);
    }
    const quoted = `> ${wire}\n${tok}`;
    const [m] = P.extractDeviceJoinMatches(quoted);
    is(m && quoted.slice(m.tokenStart, m.tokenEnd), tok);
    chkRed(quoted);
    for (const bad of [spki.toUpperCase(), spki.slice(1), spki + "0", "z".repeat(64)]) {
      const mal = wire.replace(spki, bad);
      eq([P.isValidSpkiSha256(bad), P.parseStandaloneDeviceInvitation(mal)], [false, undefined]);
      expect(() => P.formatDeviceChatInvitation({ ...v1, spkiSHA256: bad })).toThrow();
      chkRed(mal);
    }

    const dom = (p: string) => [p.padEnd(63, "a"), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
    for (const ext of ["public", "relay"] as const) {
      const cands: P.MobileConnectionCandidate[] = Array.from({ length: 40 }, (_, i) => ({ route: "lan", origin: `https://${dom("lan" + i)}:7789` }));
      const out: P.MobileConnectionCandidate = { route: ext, origin: `https://${dom("z")}:7790`, ...(ext === "relay" && { relayNodeId: "r", relayNodeName: "中".repeat(100) }) };
      cands.push(out);
      is(cands.every((c) => new URL(c.origin).hostname.length === 253), true);
      const st = stateEnv();
      const mgr = st.open();
      const qrPin = randomBytes(32).toString("hex");
      const inv = mgr.createMobileInvitation({ version: 2, hubName: "家".repeat(256), spkiSHA256: qrPin, candidates: cands }, "hub-snapshot");
      expect(Buffer.byteLength(inv.qrValue, "utf8")).toBeLessThanOrEqual(2100);
      const u = new URL(inv.qrValue);
      is(u.protocol, "kulo:");
      const dec = JSON.parse(Buffer.from(u.searchParams.get("data")!, "base64url").toString("utf8")) as P.MobileInvitationData;
      expect(Buffer.byteLength(dec.hubName, "utf8")).toBeLessThanOrEqual(64);
      expect(dec.hubName).toMatch(/^家+$/u);
      has(dec, { version: 2, hubId: mgr.hubId, invitationId: inv.id, deviceId: inv.deviceId, spkiSHA256: qrPin });
      expect(dec.candidates).toContainEqual(expect.objectContaining({ route: ext, origin: out.origin }));
      expect(dec.candidates.length).toBeLessThan(cands.length);
      eq(st.open().pairMobile({
        invitationId: dec.invitationId, invitationToken: dec.invitationToken,
        installationId: randomUUID(), attemptId: randomUUID(), deviceName: "Phone", info: { ...baseInfo, platform: "android" },
      }).candidates, cands);
    }
  });
});

// 2. Public connector authority, entry routes & candidates
describe("connector authority, entry routes & candidates", () => {
  it("authenticates paired Bearer & resolves controls", () => {
    const auth = (bearer?: string, query?: string, viaMobileConnector = true) => {
      const u = new URL(origin);
      if (query) u.searchParams.set("token", query);
      return authenticateHttpPrincipal(makeReq(bearer), u, ADMIN, authDevs, { viaMobileConnector });
    };
    const connAuth = (bearer: string, headers?: http.IncomingHttpHeaders, mc = true) =>
      resolveAuth(makeReq(bearer, headers, "POST"), new URL(origin), mc);
    const anon = { principalId: undefined, authSource: undefined };
    eq([auth(ADMIN), auth(undefined, ADMIN), auth(undefined, "desktop-client")], [anon, anon, anon]);
    eq(
      [auth("desktop-client", ADMIN), auth(ADMIN, undefined, false), auth(undefined, "desktop-client", false)],
      [{ principalId: "desktop", authSource: "bearer" }, { principalId: "host", authSource: "bearer" }, { principalId: "desktop", authSource: "query" }],
    );
    const denied = { hasOwnerHubControl: false, canManagePublicAccess: false, isHubLocalDisplay: false };
    for (const [tok, hdrs, mc, extra] of [
      ["desktop-client", { "x-real-ip": "192.0.2.5" }, true, { isVerifiedMobileConnector: false }],
      ["desktop-client", {}, false, { isVerifiedMobileConnector: false, isSameOrigin: false }],
      ["desktop-client", { origin: "http://hub.example:7790" }, true, { isSameOrigin: false }],
      ["desktop-client", { "x-kulo-external-host": "hub.example:7790/path" }, true, { isSameOrigin: false }],
      [ADMIN, { "x-forwarded-proto": undefined }, true, { principalId: undefined }],
    ] as const) has(connAuth(tok, hdrs, mc), { ...denied, ...extra });
    for (const [peer, owner, pub] of [["desktop", true, true], ["phone", false, false], ["ssh", true, false]] as const) {
      has(connAuth(`${peer}-client`), {
        principalId: peer, isVerifiedMobileConnector: true, isHubLocalDisplay: false,
        isTrustedPairedPeer: owner, hasOwnerHubControl: owner, canManageDevices: true, canManagePublicAccess: pub,
      });
    }
  });

  it("gates entry routes, validates metadata & strips IPs", () => {
    const entry = (pathname: string, o: { pending?: boolean; connector?: boolean; hubId?: string; method?: string } = {}) => {
      const res = { writeHead: vi.fn(), end: vi.fn() };
      const stream = vi.fn((_f: string, t: http.ServerResponse, h: http.OutgoingHttpHeaders) => {
        t.writeHead(200, h);
        t.end();
      });
      const handled = handleConnectionEntryRoutes(makeReq(undefined, { "x-kulo-hub-id": o.hubId }, o.method ?? "GET"), res as never, pathname, {
        viaMobileConnector: o.connector ?? true, streamStaticFile: stream,
        devices: { enabled: true, hubId: "hub-id", hasPendingComputerInvitations: () => o.pending ?? false },
      });
      return { handled, status: res.writeHead.mock.lastCall?.[0], body: res.end.mock.lastCall?.[0], file: stream.mock.lastCall?.[0] };
    };
    const [nf, pass] = [{ handled: true, status: 404, body: "Not Found" }, { handled: false, status: undefined }];
    const origExists = fs.existsSync;
    const bundle = path.join("env", "dist", "peer.mjs");
    vi.spyOn(fs, "existsSync").mockImplementation((f) => (typeof f === "string" && f.endsWith(bundle)) || origExists(f));
    for (const prefix of ["/connect", "/api/connect"]) {
      for (const asset of ["install.sh", "install.ps1", "peer.mjs"]) {
        const p = `${prefix}/${asset}`;
        has(entry(p), { ...nf, file: undefined });
        const served = entry(p, { pending: true });
        has(served, { handled: true, status: 200 });
        if (asset === "peer.mjs") expect(served.file).toMatch(/[/\\]env[/\\]dist[/\\]peer\.mjs$/);
        else eq(new Set(served.body?.match(/(?:\/api)?\/connect\/peer\.mjs/g)), new Set([`${prefix}/peer.mjs`]));
      }
      is(entry(`${prefix}/install.sh`, { connector: false }).status, 200);
    }
    for (const [p, method] of [["/api/health", "GET"], ["/api/internal/memory-llm", "POST"], ["/api/internal/memory-llm/call", "POST"]] as const) {
      has(entry(p, { method }), nf);
      has(entry(p, { method, connector: false }), pass);
    }
    has(entry("/api/mobile/info", { hubId: "different" }), nf);
    for (const hubId of [undefined, "hub-id"]) has(entry("/api/mobile/info", { hubId }), pass);

    const stg = new DeviceJoinStaging();
    const tok = "synthetic-staged-device-invitation";
    stg.stage(origin, tok);
    const sealed = stg.sealText(`KULO-JOIN/2 ${origin} ${tok} hub-id ${pin} "Hub"`);
    expect(sealed.text).not.toContain(tok);
    has(stg.resolve(sealed.joinRef!)!, { hubUrl: origin, inviteToken: tok, hubId: "hub-id", spkiSHA256: pin });
    eq(parseMobileMetadata(sampleMeta), sampleMeta);
    for (const fields of [
      { route: "other" }, { origin: "http://relay.example" }, { relayNodeId: "bad id" },
      { relayNodeName: "relay\nname" }, { priority: -1 }, { priority: 1.5 },
    ]) expect(() => parseMobileMetadata({ ...sampleMeta, candidates: [{ ...relayCand, ...fields }] })).toThrow(MobilePairingValidationError);
    const ips = ["8.8.8.8", "203.0.113.10", "2606:4700::1111", "192.168.1.10", "100.64.0.2", "fd7a:115c:a1e0::1"];
    const exp = [hubUrl, "http://100.64.0.2:7788", "http://[fd7a:115c:a1e0::1]:7788"];
    const sec = "https://[2606:4700::1111]:7790";
    eq([buildUrlsFromIps(ips, 7788), buildLocalHubUrls(ips, 7788, "http://203.0.113.10:7788"), buildLocalHubUrls(ips, 7788, sec)], [exp, exp, [sec, ...exp]]);
  });
});

// 3. Public connection HTTP routes & device state
describe("connection HTTP routes & device state", () => {
  const invPath = "/api/devices/invitations";
  const routes = () => ep("routes");
  const rej = (r: ReturnType<typeof ep>, body: Record<string, unknown>, code: string) =>
    expect(r.call(invPath, body)).rejects.toMatchObject({ code });

  it("issues pinned/offline installers, chat invites & relays", async () => {
    for (const [sub, exp, reqPin] of [["HTTPS://HUB.Example.:7790/", origin, undefined], ["https://RELAY.example:7790/", relayCand.origin, true]] as const) {
      const { call, svc, devs } = routes();
      is(svc.routeForOrigin(exp), undefined);
      const { code, payload } = await call<P.DeviceInvitation>(invPath, { hubUrl: sub, requirePinned: reqPin, spkiSHA256: remotePeer.mobileSpkiSHA256 });
      eq([code, payload.joinInstruction?.startsWith("KULO-JOIN/2 "), devs.hasPendingComputerInvitations()], [201, true, true]);
      const inst = P.parseDeviceJoinInput(payload.joinInstruction!);
      has(inst, { hubUrl: exp, spkiSHA256: pin, hubId: devs.hubId });
      for (const t of [payload.command, payload.windowsCommand, payload.agentInstructions]) {
        const p = P.parseDeviceJoinInput(t);
        eq([p.inviteToken === inst.inviteToken, p.hubUrl, p.spkiSHA256], [true, exp, pin]);
      }
    }
    for (const url of [hubUrl, "https://proxy.example"]) {
      const r = routes();
      r.statusFn.mockRejectedValue(new Error("connector unavailable"));
      const { payload: p } = await r.call<P.DeviceInvitation>(invPath, { hubUrl: url, spkiSHA256: remotePeer.mobileSpkiSHA256 });
      eq([p.joinInstruction, p.command.startsWith("curl -fsSL "), p.windowsCommand.includes("Invoke-WebRequest")], [undefined, true, true]);
      eq([P.parseDeviceJoinInput(p.command).spkiSHA256, calls(r.statusFn)], [undefined, 0]);
    }
    const r1 = routes();
    const issue = vi.spyOn(r1.devs, "createInvitation");
    r1.buildMeta.mockReturnValueOnce({ ...r1.meta(), candidates: [] });
    await rej(r1, { hubUrl: origin }, "device_address_unavailable");
    r1.statusFn.mockResolvedValueOnce({ ...r1.status, spkiSHA256: "" });
    await rej(r1, { hubUrl: origin }, "connector_invalid_status");
    r1.statusFn.mockRejectedValueOnce(new Error("connector unavailable"));
    await expect(r1.call(invPath, { hubUrl: relayCand.origin })).rejects.toThrow("connector unavailable");
    eq([calls(issue), r1.devs.hasPendingComputerInvitations()], [0, false]);

    const r2 = routes();
    is(r2.nodeSt().effectiveOrigin, origin);
    r2.devs.setLocalPublicAccess(undefined, true);
    for (const url of [origin, "https://unknown.example", hubUrl]) {
      await rej(r2, { hubUrl: url, requirePinned: true, spkiSHA256: pin }, "device_address_unavailable");
    }
    eq([calls(r2.statusFn), r2.devs.hasPendingComputerInvitations()], [0, false]);

    const r3 = routes();
    vi.spyOn(r3.devs, "localHubUrls").mockReturnValue([origin]);
    const chat = await r3.call("/api/devices/chat-invitations", { hubId: r3.devs.hubId, enable: false });
    is(chat.payload.instruction.startsWith("KULO-JOIN/2 "), true);
    has(P.parseDeviceJoinInput(chat.payload.instruction), { hubUrl: origin, spkiSHA256: pin, hubId: r3.devs.hubId });

    const r4 = routes();
    const conn = (who?: string) => r4.call("/api/mobile/connection", undefined, who);
    has((await conn()).payload, { discoverableRelays: [{ deviceId: "candidate", detectedPublicIps: [pubIp.address] }] });
    const phone = await conn("phone");
    has(phone.payload, { deviceId: "phone", spkiSHA256: pin });
    expect(phone.payload).not.toHaveProperty("discoverableRelays");
    expect((await conn("ssh")).payload).not.toHaveProperty("discoverableRelays");
    await expect(conn("anonymous")).rejects.toMatchObject({ status: 403 });
    eq([calls(r4.reqConn), calls(r4.discRelays)], [1, 1]);
  });

  it("tracks invites, migrates config/pin & validates state", () => {
    const open = (f?: Record<string, unknown>) => stateEnv(f).open();
    const pend = (m: DeviceInterconnectionManager) => m.hasPendingComputerInvitations();
    const hasPub = (m: DeviceInterconnectionManager) => m.hasPublicOrRelayAccessConfigured();
    const m1 = open();
    eq([m1.isLocalPublicAccessEnabled(), hasPub(m1)], [false, false]);
    m1.createMobileInvitation({ ...sampleMeta, candidates: sampleMeta.candidates.slice(0, 1) });
    is(pend(m1), false);
    const first = m1.createInvitation({ hubUrl });
    is(pend(m1), true);
    m1.pair({ inviteToken: first.inviteToken, info: { ...baseInfo, ips: [] } });
    is(pend(m1), false);
    vi.spyOn(Date, "now").mockReturnValue(m1.createInvitation({ hubUrl }).invitation.expiresAt);
    is(pend(m1), false);

    const f2 = stateEnv({ localPublicAccess: { ...baseCfg, customHost: "HUB.Example" }, devices: [remotePeer] });
    const m2 = f2.open();
    m2.recordLocalMobileSpkiSHA256(pin);
    has(f2.read(), { localPublicAccess: baseCfg, mobileSpkiSHA256: pin });
    is(m2.isLocalPublicAccessEnabled(), true);
    m2.ensureClusterBootstrap({ nodeId: "host", standbyPublicKey: "s".repeat(32), identityPublicKey: "i".repeat(32) });
    const st2 = f2.read();
    eq([f2.open().isLocalPublicAccessEnabled(), hasPub(f2.open()), st2.localPublicAccess, st2.mobileSpkiSHA256], [true, true, undefined, undefined]);
    has(st2.devices.find((d) => d.id === "host")!, { publicAccess: baseCfg, mobileSpkiSHA256: pin });
    has(st2.devices.find((d) => d.id === remotePeer.id)!, remotePeer);

    const m3 = open({ devices: [remotePeer] });
    eq([
      m3.isLocalPublicAccessEnabled(), hasPub(m3),
      hasPub(open({ devices: [remotePeer], revokedIds: [remotePeer.id] })),
      hasPub(open({ devices: [{ ...remotePeer, pairedAt: undefined }] })),
    ], [false, true, false, false]);

    const f4 = stateEnv({ devices: [{ ...remotePeer, standby: true, urls: ["http://192.168.1.99:7788", origin] }] });
    vi.spyOn(f4.env, "listEnvs").mockReturnValue([peerEnv({ listenPort: 7788, info: { ...baseInfo, ips: ["203.0.113.10", "192.168.1.10"] }, capabilities: [] })]);
    has(f4.open().buildClusterTopology(7788, hubUrl).hubs.find((h) => h.nodeId === remotePeer.id)!, { urls: [hubUrl, origin], spkiSHA256: remotePeer.mobileSpkiSHA256 });
    eq(f4.read().devices.find((d) => d.id === remotePeer.id)?.urls, [hubUrl, origin]);

    const f5 = stateEnv({ devices: [remotePeer, phoneRec] });
    const m5 = f5.open();
    const desk = peerEnv({ capabilities: ["fs"] });
    const phone = { ...desk, id: phoneRec.id, platform: "android", capabilities: [P.PUBLIC_RELAY_CAPABILITY] };
    const native = { ...phone, id: "unpaired", executionKind: "native-device" as const };
    const list = vi.spyOn(f5.env, "listEnvs").mockReturnValue([desk, phone, native]);
    const caps = () => Object.fromEntries(m5.view(7788, hubUrl).devices.map((d) => [d.id, d.publicRelayCapable]));
    has(caps(), { desktop: false, phone: false, unpaired: false });
    list.mockReturnValue([{ ...desk, capabilities: ["fs", P.PUBLIC_RELAY_CAPABILITY] }, phone, native]);
    has(caps(), { desktop: true, phone: false, unpaired: false });

    for (const bad of [
      { localPublicAccess: { ...baseCfg, port: 0 } }, { mobileSpkiSHA256: "A".repeat(64) },
      { devices: [{ ...remotePeer, publicAccess: { ...baseCfg, allowRelay: "true" } }] },
      { devices: [{ ...remotePeer, mobileSpkiSHA256: "b".repeat(63) }] },
    ]) expect(stateEnv(bad).open).toThrow(/devices\.json/);
  });
});

// 4. PublicEndpointsService probing, revisions, standby pins, leases & conflicts
describe("PublicEndpointsService lifecycle, probing & leases", () => {
  function holdProbe(probe: ReturnType<typeof ep>["reqProbe"]) {
    const [started, response] = [createDeferred<P.HubPublicProbeRequest>(), createDeferred<P.EnvPublicProbeResult>()];
    probe.mockImplementationOnce((_id, req) => {
      started.resolve(req);
      return response.promise;
    });
    return { started: started.promise, finish: response.resolve };
  }

  it("keeps monotonic endpointRevision across clock rollback", async () => {
    vi.useFakeTimers();
    const { svc, devs, status, reopen, reopenDevs, meta } = ep("none");
    is(devs.savedMobileConnectorTransport, undefined);
    const first = meta();
    const writes = vi.fn();
    devs.setOnWrite(writes);
    eq([meta(), calls(writes)], [first, 0]);
    devs.setLocalPublicAccess({ ...localCfg, port: 7792, externalPort: localCfg.port });
    const reconf = meta();
    eq([reconf.candidates, reconf.endpointRevision > first.endpointRevision], [first.candidates, true]);
    await svc.close();
    vi.setSystemTime(first.endpointRevision - 60_000);
    const r = reopen();
    const rMeta = (s: Parameters<typeof r.buildMobileMetadata>[0] = status) => r.buildMobileMetadata(s);
    const cached = reopenDevs().savedMobileConnectorTransport!;
    eq(cached, { spkiSHA256: status.spkiSHA256, candidates: first.candidates.filter((c) => c.route === "lan" || c.route === "tailscale") });
    eq([rMeta(cached), (await r.verifyNodePublicAccess("local")).state], [reconf, "unverified_local"]);
    const checked = rMeta();
    eq([checked.candidates, checked.endpointRevision > reconf.endpointRevision], [first.candidates, true]);
    status.candidates = [...status.candidates, { route: "lan", origin: "https://192.168.42.3:43219" }];
    const moved = rMeta();
    expect(moved.endpointRevision).toBeGreaterThan(checked.endpointRevision);
    status.candidates.reverse();
    eq(rMeta(), moved);
  });

  it("handles standby pins, SSH relays, reconnects & hints", async () => {
    const cands = standbyEndpoints(
      relayCfg, [pubIp.address], ["http://192.168.1.2:7788", "http://100.64.5.2:7788", "https://192.168.1.2:41611"],
      [{ route: "tailscale", origin: "https://100.64.5.2:8443" }],
    );
    eq(cands, [
      { route: "lan", origin: "https://192.168.1.2:41611", priority: 0, tlsPinned: true },
      { route: "public", origin: "https://relay.example", priority: 1, tlsPinned: true },
      { route: "tailscale", origin: "https://100.64.5.2:8443", priority: 4, tlsPinned: true },
    ]);
    eq(standbyEndpoints({ ...relayCfg, enabled: false }, [], ["http://192.168.1.2:7788"]), []);
    const many = standbyEndpoints(relayCfg, [], Array.from({ length: 80 }, (_, i) => `https://10.0.0.${i + 1}:41443`), cands);
    eq([many.length, new Set(many.map((c) => c.route))], [64, new Set(["lan", "public", "tailscale"])]);

    const { deviceId: id1, devs: d1, env: e1, peer: p1, meta: m1, reopenDevs: ro1, setPub: sp1 } = ep();
    p1.capabilities.push(P.WARM_STANDBY_CAPABILITY);
    Object.assign(p1, { standbyPublicKey: "p".repeat(32), listenPort: 7788 });
    vi.spyOn(e1, "getEnvDescriptor").mockImplementation((id) => (id === id1 ? p1 : undefined));
    d1.setDeviceStandby(id1, true, { nodeId: "primary", standbyPublicKey: "s".repeat(32), identityPublicKey: "i".repeat(32), listenPort: 7788, origin: epUrl });
    sp1({ ...relayCfg, allowRelay: false });
    const init = m1();
    is(init.clusterHubs.some((h) => h.nodeId === id1), false);
    const [k1, k2] = ["c".repeat(64), "d".repeat(64)];
    for (const exp of [k1, k2]) {
      d1.observeRegisteredEnv({ ...p1, mobileSpkiSHA256: exp });
      is(ro1().getStandbyRecord(id1)?.mobileSpkiSHA256, exp);
    }
    d1.observeRegisteredEnv({ ...p1, mobileSpkiSHA256: "invalid" });
    const after = m1();
    eq([after.endpointRevision > init.endpointRevision, after.candidates.some((c) => c.origin === "https://relay.example")], [true, false]);
    eq(after.clusterHubs.find((h) => h.nodeId === id1), {
      nodeId: id1, name: p1.name, role: "standby", priority: 1, spkiSHA256: k2,
      candidates: [{ route: "public", origin: "https://relay.example", priority: 1, tlsPinned: true }],
    });

    const f2 = ep("lan");
    f2.peer.online = false;
    const connId = "connection-11111111-2222-3333-4444-555555555555";
    f2.devs.recordSsh({ deviceId: f2.deviceId, connectionId: connId, remotePort: 12000, remoteNodePath: "/bin/node" });
    for (const h of ["edge", "192.168.42.9"]) {
      f2.getSshHost.mockReturnValue(h);
      eq(f2.svc.discoverableRelays(), []);
    }
    f2.getSshHost.mockReturnValue("ssh.example.org");
    has(f2.svc.discoverableRelays(), [{ deviceId: f2.deviceId, sshHost: "ssh.example.org" }]);
    expect(f2.getSshHost).toHaveBeenLastCalledWith(connId);
    f2.setPub(relayCfg);
    eq(f2.svc.discoverableRelays(), []);

    const f3 = ep();
    f3.setPub({ enabled: true, port: 47798, allowRelay: true });
    f3.fetchPinned.mockRejectedValue(new Error("Public endpoint probe timed out"));
    await f3.svc.syncRelayNode(f3.deviceId);
    const firewall = { state: "manual_required" as const, backend: "ufw" as const, port: 47798 };
    f3.listen({ firewall });
    const fwRes = await f3.verify(f3.deviceId, true);
    has(fwRes, { state: "unreachable", firewall });
    for (const s of ["Public endpoint probe timed out", "ufw", "47798/tcp"]) expect(fwRes.error).toContain(s);

    const f4 = ep();
    f4.setPub(relayCfg);
    f4.mockProof();
    const isAdv = () => f4.meta().candidates.some((c) => c.relayNodeId === f4.deviceId);
    await f4.svc.syncRelayNode(f4.deviceId);
    f4.listen();
    await vi.waitFor(() => is(f4.nodeSt(f4.deviceId).state, "ready"));
    is(isAdv(), true);
    f4.listEnvs.mockReturnValue([]);
    has(f4.nodeSt(f4.deviceId), { state: "unreachable", errorCode: "peer_offline", error: "节点当前离线。" });
    f4.listEnvs.mockReturnValue([f4.peer]);
    is(isAdv(), false);
    await f4.svc.onPeerRegistered(f4.deviceId);
    eq([calls(f4.sendCfg), f4.nodeSt(f4.deviceId).state, isAdv()], [2, "starting", false]);
    f4.listen();
    await vi.waitFor(() => is(f4.nodeSt(f4.deviceId).state, "ready"));
    is(isAdv(), true);
  });

  it("handles /23 LAN, backoff, stale proof & auth traffic", async () => {
    vi.useFakeTimers();
    for (const vantage of ["none", "lan"] as const) {
      const f = ep(vantage);
      eq([(await f.verify()).state, calls(f.reqProbe)], ["unverified_local", vantage === "lan" ? 1 : 0]);
      expect(f.meta().candidates).toContainEqual(expect.objectContaining({ route: "public", origin: "https://home.example:7790" }));
    }
    const fLan = ep("lan");
    fLan.peer.info = { ...baseInfo, ips: ["192.168.43.9"] };
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      en0: [{ address: "192.168.42.2", netmask: "255.255.254.0", cidr: "192.168.42.2/23", family: "IPv4", internal: false, mac: "00:00:00:00:00:00" }],
    });
    is((await fLan.verify()).state, "unverified_local");

    const fB = ep();
    const d1 = holdProbe(fB.reqProbe);
    const pA = fB.verify();
    const req1 = await d1.started;
    const pB = fB.verify(fB.localId, true);
    d1.finish(probeReply(req1));
    eq([(await Promise.all([pA, pB])).map((r) => r.state), calls(fB.reqProbe)], [["unreachable", "unreachable"], 1]);
    await adv(9_999);
    await fB.verify();
    is(calls(fB.reqProbe), 1);
    await fB.verify(fB.localId, true);
    is(calls(fB.reqProbe), 2);
    await adv(10_000);
    await fB.verify();
    is(calls(fB.reqProbe), 3);

    const fS = ep();
    const d2 = holdProbe(fS.reqProbe);
    const prev = fS.verify();
    const req2 = await d2.started;
    const proof = fS.svc.computeProbeProof(req2.probeNonce, req2.origin);
    eq(proof, expect.any(String));
    fS.devs.setLocalPublicAccess({ ...localCfg, customHost: "new-home.example", externalPort: 8444 });
    const cur = await fS.verify();
    has(cur, { state: "unreachable", effectiveOrigin: "https://new-home.example:8444" });
    expect(cur.configRevision).toBeGreaterThan(req2.configRevision);
    d2.finish(probeReply(req2, { ok: true, proofHmac: proof }));
    await prev;
    has(fS.nodeSt(), { state: cur.state, effectiveOrigin: cur.effectiveOrigin, configRevision: cur.configRevision });

    const fA = ep("lan");
    is((await fA.verify()).state, "unverified_local");
    fA.svc.noteExternalAuthenticatedTraffic("other.example:7790");
    is(fA.nodeSt().state, "unverified_local");
    const d3 = holdProbe(fA.reqProbe);
    const pend = fA.verify(fA.localId, true);
    const req3 = await d3.started;
    fA.svc.noteExternalAuthenticatedTraffic("home.example:7790");
    is(fA.nodeSt().state, "ready");
    d3.finish(probeReply(req3));
    await pend;
    is(fA.nodeSt().state, "ready");
  });

  it("vets relay DNS, proofs, lease timers & port rollback", async () => {
    for (const [mode, expected] of [["ok", "ready"], ["hub", "unreachable"], ["nonce", "unreachable"], ["origin", "unreachable"]] as const) {
      const f = ep();
      f.setPub(relayCfg);
      if (mode === "ok") {
        for (const ans of [[], [pubIp, { address: "10.0.0.7", family: 4 as const }]]) {
          f.lookup.mockResolvedValueOnce(ans);
          eq([(await f.verify(f.deviceId, true)).state, calls(f.fetchPinned)], ["unreachable", 0]);
        }
        f.lookup.mockClear();
      }
      f.lookup.mockResolvedValue([pubIp, { address: "203.0.113.9", family: 4 }]);
      let signed: string | undefined;
      f.fetchPinned.mockImplementation(async (url, init) => {
        const nonce = new Headers(init?.headers).get("X-Kulo-Probe-Nonce")!;
        signed = f.svc.computeProbeProof(mode === "nonce" ? "previous-challenge" : nonce, mode === "origin" ? "https://other.example" : new URL(url).origin);
        return Response.json({ version: 2, hubId: mode === "hub" ? "other-hub" : f.devs.hubId }, { headers: { "X-Kulo-Probe-Proof": signed ?? "" } });
      });
      is((await f.verify(f.deviceId, true)).state, expected);
      expect(signed).toMatch(/^[a-f0-9]{64}$/);
      expect(f.lookup).toHaveBeenCalledExactlyOnceWith("relay.example", { all: true, verbatim: true });
      const [url, init, policy] = f.fetchPinned.mock.calls[0]!;
      eq([new URL(url).href, init?.redirect, policy.expectedSpkiSHA256], ["https://relay.example/api/mobile/info", "error", f.status.spkiSHA256]);
      const sel = vi.fn();
      policy.lookup!("relay.example", { all: true }, sel);
      expect(sel).toHaveBeenCalledExactlyOnceWith(null, [pubIp]);
    }

    vi.useFakeTimers();
    const fL = ep();
    fL.setPub(relayCfg);
    fL.status.candidates.push({ route: "public", origin: "https://edge.example:7790" });
    await fL.svc.syncAllRelays(fL.status);
    const [target, first] = fL.sendCfg.mock.lastCall!;
    is(target, fL.deviceId);
    has(first, { enabled: true, listenPort: 7791, leaseExpiresAt: Date.now() + 300_000, expectedSpkiSHA256: fL.status.spkiSHA256 });
    expect(first.directTargets).toHaveLength(2);
    eq(first.directTargets, expect.arrayContaining([
      { transport: "lan", host: "192.168.42.2", port: 41443 },
      { transport: "tailscale", host: "fd7a:115c:a1e0::7", port: 8443 },
    ]));
    fL.sendCfg.mockClear();
    await adv(120_000);
    expect(fL.sendCfg).toHaveBeenCalledWith(fL.deviceId, { ...first, leaseExpiresAt: Date.now() + 300_000 });
    fL.sendCfg.mockClear();
    await fL.svc.close();
    await adv(600_000);
    eq([calls(fL.sendCfg), vi.getTimerCount()], [0, 0]);
    vi.useRealTimers();

    const f = ep("lan");
    vi.spyOn(f.env, "getEnvDescriptor").mockImplementation((id) => (id === f.deviceId ? f.peer : undefined));
    f.mockProof();
    const [origPort, delayedPort, nextPort] = [7791, 7792, 7793];
    let lastDelayed!: P.HubRelayConfigDirective;
    const conflict = (d: P.HubRelayConfigDirective) =>
      f.onSt({ state: "error", activeConnections: 0, configRevision: d.configRevision, errorCode: "public_port_in_use" });
    f.sendCfg.mockImplementation((_id, d) => {
      if (d.listenPort === delayedPort) lastDelayed = d;
      else queueMicrotask(() => f.onSt({ state: "listening", activeConnections: 0, listenPort: d.listenPort, configRevision: d.configRevision }));
      return true;
    });
    const pathname = `/api/devices/${f.deviceId}/public-access`;
    const put = async (port: number) => {
      const sendJson = vi.fn();
      await handlePublicAccessRoutes({
        req: { method: "PUT" }, res: {}, pathname, parsedUrl: new URL(pathname, epUrl),
        authority: { canManagePublicAccess: true }, sendJson, readJsonObject: async () => ({ ...relayCfg, port, externalPort: port }),
      } as never, {
        devices: f.devs, publicEndpoints: f.svc, getActualPort: () => 7788,
        mobileConnector: { localListenPort: f.status.boundPort }, disconnectRelay: vi.fn(), deviceView: () => f.devs.view(7788, epUrl),
      });
      is(sendJson.mock.calls[0]?.[1], 200);
    };
    const expectRelay = (port: number) => {
      eq(f.reopenDevs().getNodePublicAccess(f.deviceId), { ...relayCfg, port, externalPort: port });
      eq(f.meta().candidates.filter((c) => c.route === "relay").map((c) => c.origin), [`https://relay.example:${port}`]);
    };
    await put(origPort);
    await put(delayedPort);
    conflict(lastDelayed);
    await vi.waitFor(() => expectRelay(origPort));
    await f.svc.syncAllRelays(f.status);
    is(f.sendCfg.mock.lastCall?.[1].listenPort, origPort);
    await put(delayedPort);
    const superseded = lastDelayed;
    await put(nextPort);
    conflict(superseded);
    expectRelay(nextPort);
    await f.svc.syncAllRelays(f.status);
    is(f.sendCfg.mock.lastCall?.[1].listenPort, nextPort);
  });
});

// 5. Public firewall managers, ingress sync & BridgeRelayControl
describe("UFW/firewalld, PublicIngressManager & BridgeRelay", () => {
  type Rule = [to: string, from: string, comment?: string];
  const cmd = (stdout = "", exitCode = 0, stderr = ""): FirewallCommandResult => ({ exitCode, stdout, stderr });
  const fw = (backend: "ufw" | "firewalld", port: number | null, state = port === null ? "noop" : "managed") =>
    ({ state, backend, ...(port !== null && { port }) }) as P.PublicFirewallStatus;
  const uw = (p: number | null, s?: string) => fw("ufw", p, s);
  const fd = (p: number | null, s?: string) => fw("firewalld", p, s);
  const baseRules: Rule[] = [["Anywhere on tailscale0", "Anywhere", "ts"], ["443/tcp", "Anywhere", "ngx"]];
  const mkUfw = (runCommand: FirewallCommandRunner, extra: Partial<ConstructorParameters<typeof PublicFirewallManager>[0]> = {}) =>
    new PublicFirewallManager({ platform: "linux", getuid: () => 0, existsSync: (p) => p === "/usr/sbin/ufw", runCommand, ...extra });

  async function freePort() {
    const srv = net.createServer();
    const port = await listenServer(srv, 0, "0.0.0.0", false);
    await new Promise<void>((r) => srv.close(() => r()));
    return port;
  }

  function mockUfw(initial: Rule[], active = true) {
    const rules: Rule[] = [...initial];
    const log: string[][] = [];
    const render = () => !active ? "Status: inactive\n" : ["Status: active", ...rules.map(([to, from, c], i) => `[${i + 1}] ${to} ALLOW IN ${from}${c ? ` # ${c}` : ""}`)].join("\n");
    const runCommand: FirewallCommandRunner = async (_f, args) => {
      log.push([...args]);
      const [c, a1, a2, a3] = args;
      if (c === "status" && a1 === "numbered") return cmd(render());
      if (c === "allow" && a1 && a2 === "comment" && a3) {
        rules.push([a1, "Anywhere", a3], [`${a1} (v6)`, "Anywhere (v6)", a3]);
        return cmd();
      }
      if (c === "--force" && a1 === "delete" && a2) {
        const idx = Number(a2) - 1;
        if (idx < 0 || idx >= rules.length) return cmd("", 1, "bad index");
        rules.splice(idx, 1);
        return cmd();
      }
      return cmd("", 1);
    };
    return { rules, log, runCommand };
  }

  function mockFirewalld(rtInit: number[], permInit: number[] = []) {
    const [runtime, permanent] = [new Set(rtInit), new Set(permInit)];
    const portOf = (s: string) => Number(s.split("=")[1]!.replace("/tcp", ""));
    const runCommand: FirewallCommandRunner = async (_f, [a0, a1]) => {
      if (a0 === "--state") return cmd("running\n");
      if (a0 === "--permanent" && a1?.startsWith("--query-port=")) return cmd("", permanent.has(portOf(a1)) ? 0 : 1);
      if (a0?.startsWith("--query-port=")) return cmd("", runtime.has(portOf(a0)) ? 0 : 1);
      if (a0?.startsWith("--add-port=")) {
        runtime.add(portOf(a0));
        return cmd();
      }
      if (a0?.startsWith("--remove-port=")) return runtime.delete(portOf(a0)) ? cmd() : cmd("", 11);
      return cmd("", 1);
    };
    return { runtime, permanent, runCommand };
  }

  it("parses UFW rules & manages UFW/firewalld lifecycles", async () => {
    const rows = [
      "Anywhere on tailscale0 ALLOW IN Anywhere # ts", "41641/udp ALLOW IN Anywhere # wg",
      "443/tcp ALLOW IN Anywhere # ngx", "47790:47800/tcp ALLOW IN Anywhere (log)",
      "48000/tcp ALLOW IN 10.0.0.0/8", "48001/tcp DENY IN Anywhere", "48002/tcp ALLOW OUT Anywhere (out)",
      "47898/tcp ALLOW Anywhere # kulo-public-ingress-demo", "47898/tcp (v6) ALLOW IN Anywhere (v6) # kulo-public-ingress-demo",
      "Anywhere (v6) on tailscale0 ALLOW IN Anywhere (v6) # ts",
    ];
    const parsed = parseUfwNumberedStatus(["Status: active", "", "To Action From", "-- ------ ----", ...rows.map((r, i) => `[${String(i + 1).padStart(2)}] ${r}`), ""].join("\n"));
    eq([parsed?.active, parsed?.rules.length], [true, 10]);
    has(parsed!.rules[0]!, { index: 1, iface: "tailscale0", target: "Anywhere", ipv6: false });
    has(parsed!.rules[7]!, { index: 8, direction: "IN", ownedPort: 47898, comment: "kulo-public-ingress-demo" });
    has(parsed!.rules[8]!, { index: 9, ipv6: true, ownedPort: 47898, comment: "kulo-public-ingress-demo" });
    for (const [p, ok] of [[443, true], [47795, true], [41641, false], [48000, false], [48001, false], [48002, false], [47898, false], [7790, false]] as const) {
      is(hasPreexistingUfwPublicTcpAllow(parsed!.rules, p, "kulo-public-ingress-demo"), ok, String(p));
    }

    const ufw = mockUfw(baseRules);
    const mgr = mkUfw(ufw.runCommand, { instanceTag: "test" });
    const owned = (u = ufw, t = mgr.tag) => u.rules.filter((r) => r[2] === t).map((r) => r[0]);
    eq([await mgr.sync(47798), owned()], [uw(47798), ["47798/tcp", "47798/tcp (v6)"]]);
    const nRep = ufw.log.length;
    eq([await mgr.sync(47798), ufw.log.slice(nRep).map((a) => a[0])], [uw(47798), ["status"]]);
    const nSw = ufw.log.length;
    eq(await mgr.sync(48888), uw(48888));
    eq(ufw.log.slice(nSw).map((a) => a.join(" ")), ["status numbered", `allow 48888/tcp comment ${mgr.tag}`, "status numbered", "--force delete 4", "--force delete 3"]);
    eq([owned(), await mgr.sync(443), ufw.rules], [["48888/tcp", "48888/tcp (v6)"], uw(443, "preexisting"), baseRules]);
    eq([await mgr.sync(null), ufw.rules], [uw(null), baseRules]);

    const [dirA, dirB] = [useTempDir("kulo-fw-a-"), useTempDir("kulo-fw-b-")];
    const iso = mockUfw(baseRules);
    const [instA, instB] = [mkUfw(iso.runCommand, { stateDir: dirA }), mkUfw(iso.runCommand, { stateDir: dirB })];
    await instA.sync(47798);
    await instB.sync(47799);
    await mkUfw(iso.runCommand, { stateDir: dirA }).sync(null);
    eq([owned(iso, instA.tag), owned(iso, instB.tag)], [[], ["47799/tcp", "47799/tcp (v6)"]]);

    const spy = vi.fn();
    eq(await mkUfw(mockUfw([], false).runCommand).sync(47798), { state: "noop" });
    has(await mkUfw(spy, { getuid: () => 1000 }).sync(47798), uw(47798, "manual_required"));
    eq(
      [await mkUfw(spy, { getuid: () => 1000 }).sync(null), await mkUfw(spy, { platform: "darwin", getuid: () => 501, existsSync: () => true }).sync(47798), calls(spy)],
      [{ state: "noop" }, { state: "unsupported" }, 0],
    );

    const stateDir = useTempDir("kulo-fw-fd-");
    const fwd = mockFirewalld([443], [443]);
    const mkFd = () => new PublicFirewallManager({
      stateDir, platform: "linux", getuid: () => 0, existsSync: (p) => p === "/usr/bin/firewall-cmd" || fs.existsSync(p), runCommand: fwd.runCommand,
    });
    const m1 = mkFd();
    eq([await m1.sync(443), await m1.sync(47798), await m1.sync(48888)], [fd(443, "preexisting"), fd(47798), fd(48888)]);
    eq([fwd.runtime.has(48888), fwd.runtime.has(47798)], [true, false]);
    const m2 = mkFd();
    eq([await m2.sync(null), fwd.runtime.has(48888), fwd.runtime.has(443)], [fd(null), false, true]);
    eq(await m2.sync(49999), fd(49999));
    fwd.permanent.add(49999);
    eq([await m2.sync(null), fwd.runtime.has(49999)], [fd(null), true]);
  });

  it("syncs ingress firewall & validates BridgeRelayControl", async () => {
    const synced: Array<number | null> = [];
    const mkIng = (sync: (p: number | null) => Promise<P.PublicFirewallStatus>) => {
      const ing = new E.PublicIngressManager({ firewall: { sync } });
      registerCleanup(() => ing.stop());
      return ing;
    };
    const ingress = mkIng(async (p) => {
      synced.push(p);
      return uw(p);
    });
    const setLocal = (listenPort: number) => ingress.setLocalHubTarget({ port: 12345, listenPort, expectedSpkiSHA256: pin, skipVerify: true });
    const hA = vi.fn();
    await ingress.setRelayHandler(hA, { listenPort: 0 });
    const pA = ingress.listenPort!;
    eq([pA > 0, synced, ingress.firewallStatus], [true, [pA], uw(pA)]);
    ingress.retainRelayForPromotion(hA, vi.fn());
    await ingress.stopAccepting(hA);
    eq([ingress.isListening(), synced], [true, [pA]]);
    await setLocal(pA);
    eq(synced, [pA]);
    const pB = await freePort();
    await setLocal(pB);
    eq([ingress.listenPort, ingress.listenPort !== pA, synced], [pB, true, [pA, pB]]);
    await ingress.stop();
    eq([synced, ingress.firewallStatus], [[pA, pB, null], uw(null)]);

    let fail = true;
    const ing2 = mkIng(async (p) => {
      if (fail) throw new Error("ufw busy");
      return uw(p);
    });
    await ing2.setRelayHandler(vi.fn(), { listenPort: 0 });
    const p2 = ing2.listenPort!;
    eq([ing2.isListening(), ing2.firewallStatus], [true, { state: "error", port: p2, error: "ufw busy" }]);
    fail = false;
    await ing2.setRelayHandler(vi.fn(), { listenPort: p2 });
    eq(ing2.firewallStatus, uw(p2));

    const gate = createGate();
    let syncs = 0;
    const ing3 = mkIng(async (port) => {
      if (++syncs === 2 && port !== null) await gate.promise;
      return uw(port);
    });
    const wsSrv = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: (ps) => (ps.has(P.KULO_RELAY_SUBPROTOCOL) ? P.KULO_RELAY_SUBPROTOCOL : false) });
    await once(wsSrv, "listening");
    registerCleanup(() => new Promise<void>((r) => wsSrv.close(() => r())));
    const reports: P.EnvRelayStatusReport[] = [];
    const relay = new RelayServer({
      publicIngress: ing3, onStatusChange: (r) => reports.push(r),
      getWsRelayTarget: () => ({ url: `ws://127.0.0.1:${(wsSrv.address() as net.AddressInfo).port}/ws/relay`, deviceId: "relay-1", envToken: "tok" }),
    });
    registerCleanup(() => relay.close());
    const [portA, portB] = [await freePort(), await freePort()];
    const base = { enabled: true, hubId: "hub-1", expectedSpkiSHA256: pin, leaseExpiresAt: Date.now() + 60_000, directTargets: [], wsRelayPath: "/ws/relay" as const, maxConnections: 16, maxPerIpConnections: 8 };
    await relay.applyConfig({ ...base, configRevision: 1, listenPort: portA });
    await vi.waitFor(() => is(reports.some((r) => r.configRevision === 1 && r.backhaulMode === "ws-relay"), true));
    const switching = relay.applyConfig({ ...base, configRevision: 2, listenPort: portB });
    await vi.waitFor(() => is(syncs, 2));
    await new Promise<void>((res) => {
      const sock = net.connect(portA, "127.0.0.1", () => {
        sock.write(Buffer.from([0x16, 0x03, 0x03, 0x00, 0x08, 0x01]));
        setTimeout(() => {
          sock.destroy();
          res();
        }, 20);
      });
      sock.once("error", () => res());
    });
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    await switching;
    const rev2 = reports.filter((r) => r.configRevision === 2);
    is(rev2.some((r) => r.state === "stopped"), false);
    has(rev2[0]!, { configRevision: 2, state: "listening", listenPort: portB, firewall: uw(portB) });

    const brReports: P.EnvRelayStatusReport[] = [];
    const ws = Object.assign(new EventEmitter(), { close: vi.fn(), send: vi.fn() }) as unknown as WebSocket;
    const bridge = new BridgeRelayControl((id) => (id === "relay-1" ? ws : undefined), (_id, st) => brReports.push(st));
    const stBase = { type: "env.relay_status" as const, state: "listening" as const, activeConnections: 0 };
    const valid: P.EnvRelayStatusReport = {
      configRevision: 2, state: "listening", listenPort: 47798, activeConnections: 0,
      firewall: { state: "manual_required", backend: "ufw", port: 47798, error: "需要 root 权限" },
    };
    bridge.receive("relay-1", ws, { ...stBase, ...valid });
    eq(brReports, [valid]);
    bridge.receive("relay-1", ws, { ...stBase, configRevision: 3, firewall: { state: "bogus" } as never });
    expect(ws.close).toHaveBeenCalledWith(4002, "Invalid relay status");
  });
});

// 6. HTTP proxy transport, route gates & Hub management auth
describe("HTTP proxy transport & Hub management auth", () => {
  const NODE_TOKEN = "kulo-env-node-only-test-token";
  const listenUrl = async (s: http.Server) => `http://127.0.0.1:${await listenServer(s)}`;
  const useProxy = (proxy: string, noProxy = "") => {
    stubEnv({ http_proxy: "", https_proxy: "", all_proxy: "", ALL_PROXY: "", no_proxy: "", HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: noProxy });
    const release = retainEnvironmentProxy();
    registerCleanup(release);
    return release;
  };
  const openAuthHub = (authToken = ADMIN, nodeToken = NODE_TOKEN, httpServer = true) => {
    stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "" });
    return createHubFixture({
      prefix: "kulo-http-auth-", authToken, http: httpServer,
      config: { enableLocalEnv: false, envTokens: { "test-node": nodeToken }, workerEnvIds: ["test-node"] },
    });
  };

  it("handles proxy JSON/SSE/CONNECT, NO_PROXY & leases", async () => {
    const jsonMock = await createMockHttpServer({ "POST /probe": { ok: true } });
    const relJson = useProxy("");
    const jsonRes = await proxyFetch(`${jsonMock.url}/probe`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"test":"vertex"}' });
    eq([await jsonRes.json(), jsonMock.requests[0]?.text], [{ ok: true }, '{"test":"vertex"}']);
    await relJson();

    let finish!: () => void;
    const sseOrigin = await listenUrl(http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      finish = () => res.end("data: last\n\n");
    }));
    let proxyReqs = 0;
    const proxy = http.createServer((req, res) => {
      proxyReqs++;
      const up = http.request(req.url!, { method: req.method, headers: req.headers }, (u) => {
        res.writeHead(u.statusCode!, u.headers);
        u.pipe(res);
      });
      up.on("error", () => res.writeHead(502).end());
      req.pipe(up);
    });
    proxy.on("connect", (req, sock, head) => {
      proxyReqs++;
      const t = new URL(`http://${req.url}`);
      const up = net.connect(Number(t.port), t.hostname, () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        sock.pipe(up).pipe(sock);
      });
      up.on("error", () => sock.destroy());
      sock.on("error", () => up.destroy()).on("close", () => up.destroy());
    });
    const relSse = useProxy(await listenUrl(proxy));
    const dec = new TextDecoder();
    const streams = [() => proxyFetch(`${sseOrigin}/events`), () => fetch(`${sseOrigin}/native-sdk`, { method: "POST", body: "{}", signal: AbortSignal.timeout(2_000) })];
    for (let i = 0; i < streams.length; i++) {
      const reader = (await streams[i]!()).body!.getReader();
      eq([dec.decode((await reader.read()).value).includes("first"), proxyReqs], [true, i + 1]);
      finish();
      expect(dec.decode((await reader.read()).value)).toContain("last");
      await reader.cancel();
    }
    await relSse();

    const dest = await createMockHttpServer({ "*": "ok" });
    let status = 302;
    const redir = await createMockHttpServer({ "*": () => ({ status, headers: { location: dest.url } }) });
    const relNoProxy = useProxy("http://127.0.0.1:1", "127.0.0.1");
    await expect(proxyFetch(redir.url, { headers: { Authorization: "Bearer fixture-only" } })).rejects.toThrow();
    is(dest.requests.length, 0);
    await relNoProxy();

    for (const code of [301, 302, 303, 307, 308]) {
      for (const withProxy of [false, true]) {
        status = code;
        dest.requests.length = 0;
        const rel = useProxy(withProxy ? "http://127.0.0.1:1" : "", "127.0.0.1");
        const req = new Request(redir.url, { method: "POST", body: "{}", headers: { "x-goog-api-key": "synthetic-google-key" } });
        await expect(fetch(req), `${code}/${withProxy}`).rejects.toThrow();
        eq([dest.requests.length, await (await fetch(redir.url)).text(), dest.requests.length], [0, "ok", 1]);
        await rel();
      }
    }

    const previous = getGlobalDispatcher();
    let count = 0;
    const existing = new Agent().compose((d) => (o, h) => {
      count++;
      return d(o, h);
    });
    setGlobalDispatcher(existing);
    registerCleanup(async () => {
      setGlobalDispatcher(previous);
      await existing.destroy();
    });
    const rel = useProxy("");
    is(await (await fetch(dest.url)).text(), "ok");
    await rel();
    eq([getGlobalDispatcher() === existing, await (await fetch(dest.url)).text(), count], [true, "ok", 2]);
    setGlobalDispatcher(previous);

    const first = useProxy("http://127.0.0.1:1");
    const active = getGlobalDispatcher();
    const second = retainEnvironmentProxy();
    expect(active).not.toBe(previous);
    await first();
    is(getGlobalDispatcher(), active);
    await second();
    is(getGlobalDispatcher(), previous);
  });

  it("enforces HTTP/WS auth, health, origins & handover", async () => {
    for (const [admin, node, err] of [
      ["", NODE_TOKEN, "KULO_AUTH_TOKEN"], ["   ", NODE_TOKEN, "KULO_AUTH_TOKEN"],
      ["invalid token", NODE_TOKEN, "KULO_AUTH_TOKEN"], [ADMIN, ADMIN, "不能与 Hub 管理密钥相同"],
    ] as const) await expect((await openAuthHub(admin, node, false)).startHttpServer()).rejects.toThrow(err);
    const f = await openAuthHub();
    const api = f.api!;
    const rev = f.hub.getSettingsView().globalRevision;
    for (const p of ["/api/projects", "/api/capabilities", "/api/topics", "/api/settings", "/api/voice", "/api/assistant", "/api/connections"]) {
      is((await api.get(p, { token: null })).status, 401, p);
    }
    const sensitive: Array<["GET" | "POST", string]> = [
      ["GET", "/api/settings"], ["GET", "/api/identity/file?file=identity-agreement.md"],
      ["POST", "/api/settings/memory"], ["POST", "/api/topics"],
    ];
    for (const auth of [undefined, `Bearer ${NODE_TOKEN}`, ADMIN]) {
      for (const [method, p] of sensitive) {
        const res = await fetch(`${f.server!.url}${p}`, { method, headers: auth ? { Authorization: auth } : undefined, ...(method === "POST" ? { body: "{}" } : {}) });
        eq([res.status, await res.json()], [401, { error: "Unauthorized" }], `${method} ${p}`);
      }
    }
    is((await fetch(`${f.server!.url}/api/settings?token=${NODE_TOKEN}`)).status, 401);
    eq([f.hub.getSettingsView().globalRevision, (await api.get<{ globalRevision: number }>("/api/settings")).data.globalRevision, f.server!.url.includes(ADMIN)], [rev, rev, false]);

    const wsUrl = f.server!.clientWsUrl;
    eq(await Promise.all([
      wsUpgradeStatus(wsUrl), wsUpgradeStatus(wsUrl, { Authorization: `Bearer ${NODE_TOKEN}` }),
      wsUpgradeStatus(`${wsUrl}?token=${NODE_TOKEN}`), wsUpgradeStatus(wsUrl, { Authorization: `Bearer ${ADMIN}` }),
    ]), [401, 401, 401, 101]);

    const health = await api.get<{ ok: boolean; version: string }>("/api/health", { token: null });
    eq([health.status, Object.keys(health.data).sort(), health.data.ok], [200, ["ok", "version"], true]);
    is((await api.get("/api/settings/model-configuration?clientId=win-1")).status, 200);
    const prep = await api.post<{ error?: string }>("/api/settings/model-configuration/prepare", {});
    eq([prep.status, prep.data.error?.includes("Unknown settings block")], [400, false]);

    const postErr = async (p: string, body: Record<string, unknown>, st: number, code: string, headers?: Record<string, string>) => {
      const res = await api.post<{ code?: string }>(p, body, headers ? { headers } : undefined);
      eq([res.status, res.data.code], [st, code], p);
    };
    for (const [p, body, code] of [
      ["/api/connections/permission-settings", { kind: "automation" }, "connection_permission_settings_origin_required"],
      ["/api/connections/oauth/fake-session/cancel", {}, "connection_origin_required"],
    ] as const) await postErr(p, body, 403, code, { "sec-fetch-site": "cross-site" });
    f.hub.beginHandoverBarrier(30_000);
    registerCleanup(() => f.hub.releaseHandoverBarrier());
    for (const p of ["/api/projects", "/api/topics", "/api/topics/root/compact", "/api/settings/presentation", "/api/assistant/configure", "/api/connections", "/api/skills/import"]) {
      await postErr(p, {}, 503, "cluster_handover_in_progress");
    }
  });
});
