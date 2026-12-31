import { EventEmitter } from "node:events";
import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { ConnectorTransports } from "../packages/hub/src/http/connector-transport.js";
import { formatPublicProbeError, PublicEndpointsService, RelayHubBridge } from "../packages/hub/src/public-endpoints.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { buildClusterDeviceViews } from "../packages/hub/src/device-cluster-state.js";
import { createMockHttpsServer } from "./helpers/net-ws-harness.js";
import { createSelfSignedTlsMaterial } from "./helpers/push-harness.js";
import { registerCleanup, waitFor } from "./helpers/temp-env.js";

const nic = (address: string, prefix?: number): NetworkInterfaceInfo => ({
  address, cidr: prefix === undefined ? null : `${address}/${prefix}`,
  family: address.includes(":") ? "IPv6" : "IPv4", internal: false,
} as NetworkInterfaceInfo);

describe("Topology IPv4/IPv6 family observation across all device links", () => {
  it("classifies IPv4, ::ffff:-mapped IPv4, and native IPv6 accurately via ipFamilyOf and observeDirectEnvSocket", () => {
    expect(P.ipFamilyOf("192.168.1.10")).toBe("ipv4");
    expect(P.ipFamilyOf("::ffff:192.168.1.10")).toBe("ipv4");
    expect(P.ipFamilyOf("::ffff:10.0.0.5")).toBe("ipv4");
    expect(P.ipFamilyOf("3fff:1::1")).toBe("ipv6");
    expect(P.ipFamilyOf("[fd7a:115c:a1e0::1]")).toBe("ipv6");
    expect(P.ipFamilyOf("fe80::1%en0")).toBe("ipv6");
    expect(P.ipFamilyOf("not-an-ip")).toBeUndefined();

    const interfaces = {
      en0: [nic("192.168.3.145", 24), nic("fd12:1111::4", 64)],
      tailscale0: [nic("100.80.8.2", 32), nic("fd7a:115c:a1e0::4", 128)],
    };
    expect(E.observeDirectEnvSocket({ localAddress: "::ffff:192.168.3.145", remoteAddress: "::ffff:192.168.3.150" }, interfaces, "darwin"))
      .toEqual({ transportRoute: "lan", ipFamily: "ipv4" });
    expect(E.observeDirectEnvSocket({ localAddress: "fd12:1111::4", remoteAddress: "fd12:1111::9" }, interfaces, "darwin"))
      .toEqual({ transportRoute: "lan", ipFamily: "ipv6" });
    expect(E.observeDirectEnvSocket({ localAddress: "100.80.8.2", remoteAddress: "100.90.9.9" }, interfaces, "darwin"))
      .toEqual({ transportRoute: "tailscale", ipFamily: "ipv4" });
    expect(E.observeDirectEnvSocket({ localAddress: "fd7a:115c:a1e0::4", remoteAddress: "fd7a:115c:a1e0::8" }, interfaces, "darwin"))
      .toEqual({ transportRoute: "tailscale", ipFamily: "ipv6" });
    expect(E.observeDirectEnvSocket({ localAddress: "3fff:1::1", remoteAddress: "3fff:1::2" }, interfaces, "darwin"))
      .toEqual({ ipFamily: "ipv6" });
    // Loopback (e.g. reverse SSH tunnel) MUST NOT invent a fake IP family from 127.0.0.1/::1
    expect(E.observeDirectEnvSocket({ localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" }, interfaces, "darwin")).toEqual({});
    expect(E.observeDirectEnvSocket({ localAddress: "::1", remoteAddress: "::ffff:127.0.0.1" }, interfaces, "darwin")).toEqual({});
  });

  it("reads IPv4/IPv6 on LAN, Tailscale, Public, P2P, and dual-hop Relay (client->relay & relay->hub) in ConnectorTransports", () => {
    const transports = new ConnectorTransports();
    const noRelay = () => undefined;

    // LAN IPv4 (including ::ffff: mapped) & IPv6
    expect(transports.read({ "x-kulo-connector-route": "lan", "x-kulo-connector-source-ip": "::ffff:192.168.1.50", "x-kulo-connector-source-port": "50000" }, noRelay))
      .toEqual({ transportRoute: "lan", ipFamily: "ipv4" });
    expect(transports.read({ "x-kulo-connector-route": "lan", "x-kulo-connector-source-ip": "fd12::50", "x-kulo-connector-source-port": "50001" }, noRelay))
      .toEqual({ transportRoute: "lan", ipFamily: "ipv6" });

    // Tailscale IPv4 & IPv6
    expect(transports.read({ "x-kulo-connector-route": "tailscale", "x-kulo-connector-source-ip": "100.64.1.9", "x-kulo-connector-source-port": "50002" }, noRelay))
      .toEqual({ transportRoute: "tailscale", ipFamily: "ipv4" });
    expect(transports.read({ "x-kulo-connector-route": "tailscale", "x-kulo-connector-source-ip": "fd7a:115c:a1e0::9", "x-kulo-connector-source-port": "50003" }, noRelay))
      .toEqual({ transportRoute: "tailscale", ipFamily: "ipv6" });

    // P2P direct & TURN with explicit X-Kulo-Connector-Ip-Family
    expect(transports.read({ "x-kulo-connector-route": "p2p", "x-kulo-connector-p2p-path": "direct", "x-kulo-connector-ip-family": "ipv6" }, noRelay))
      .toEqual({ transportRoute: "p2p", p2pPath: "direct", ipFamily: "ipv6" });
    expect(transports.read({ "x-kulo-connector-route": "p2p", "x-kulo-connector-p2p-path": "turn", "x-kulo-connector-turn-policy": "normal", "x-kulo-connector-ip-family": "ipv4" }, noRelay))
      .toEqual({ transportRoute: "p2p", p2pPath: "turn", turnPolicyMode: "normal", ipFamily: "ipv4" });

    // Public ingress tracked socket (client connected over IPv6)
    const pubSock = Object.assign(new EventEmitter(), { localPort: 45100, destroyed: false });
    transports.track(pubSock as never, undefined, "ipv6");
    expect(transports.read({ "x-kulo-connector-route": "loopback", "x-kulo-connector-source-ip": "127.0.0.1", "x-kulo-connector-source-port": "45100" }, noRelay))
      .toEqual({ transportRoute: "public", ipFamily: "ipv6" });

    // WS-relay tracked socket (client IPv6 -> relay -> hub IPv4)
    const relaySock = Object.assign(new EventEmitter(), { localPort: 45101, destroyed: false });
    transports.track(relaySock as never, "relay-cn", "ipv6", "ipv4");
    expect(transports.read({ "x-kulo-connector-route": "loopback", "x-kulo-connector-source-ip": "127.0.0.1", "x-kulo-connector-source-port": "45101" }, noRelay))
      .toEqual({ transportRoute: "relay", relayNodeId: "relay-cn", ipFamily: "ipv6", relayIpFamily: "ipv4" });

    // Direct-TCP relay immediate match + late confirmRelays match
    const directMatcher = (ip: string, port: number) =>
      ip === "100.64.1.5" && port === 41234 ? { relayNodeId: "relay-us", ipFamily: "ipv6" as const, relayIpFamily: "ipv4" as const } : undefined;
    expect(transports.read({ "x-kulo-connector-route": "tailscale", "x-kulo-connector-source-ip": "100.64.1.5", "x-kulo-connector-source-port": "41234" }, directMatcher))
      .toEqual({ transportRoute: "relay", relayNodeId: "relay-us", ipFamily: "ipv6", relayIpFamily: "ipv4" });

    const ws = new EventEmitter() as unknown as WebSocket;
    let confirmed: unknown;
    transports.watchRelay(ws, { "x-kulo-connector-route": "tailscale", "x-kulo-connector-source-ip": "100.64.1.5", "x-kulo-connector-source-port": "41234" }, (m) => { confirmed = m; });
    transports.confirmRelays([{ address: "100.64.1.5", port: 41234, clientIpFamily: "ipv6", backhaulIpFamily: "ipv4" }], directMatcher);
    expect(confirmed).toEqual({ relayNodeId: "relay-us", ipFamily: "ipv6", relayIpFamily: "ipv4" });
  });

  it("propagates clientIpFamily & relayIpFamily over real WS-relay (/ws/relay) and surfaces cleanly in DeviceInterconnectionView", async () => {
    const { key, cert, spkiSHA256 } = createSelfSignedTlsMaterial();
    const hub = await createMockHttpsServer({ key, cert }, () => ({ body: "ws-relay-ok" }));
    const forwarded: Array<{ id: string; meta?: { ipFamily?: P.IpFamily; relayIpFamily?: P.IpFamily } }> = [];
    const bridge = new RelayHubBridge({
      devices: { enabled: true, authenticateEnv: (tok) => (tok === "relay-tok" ? "relay-1" : undefined), isRevoked: () => false },
      isRelayAllowed: () => true,
      getLocalConnectorPort: () => hub.port,
      getRelayBackhaulIpFamily: () => "ipv4",
      onRelayForward: (_s, id, meta) => forwarded.push({ id, meta }),
    });
    const bridgeSrv = await createMockHttpsServer({ key, cert }, () => ({ status: 404 }));
    bridgeSrv.server.on("upgrade", (req, sock, head) => bridge.handleUpgrade(req, sock, head));
    registerCleanup(() => bridge.close());

    const ingress = new E.PublicIngressManager({ firewall: false });
    const relay = new E.RelayServer({
      publicIngress: ingress,
      getWsRelayTarget: () => ({ url: `wss://127.0.0.1:${bridgeSrv.port}/ws/relay`, deviceId: "relay-1", envToken: "relay-tok", spkiSHA256 }),
      onStatusChange: () => {},
    });
    registerCleanup(async () => { await relay.close(); await ingress.stop(); });

    await relay.applyConfig({
      enabled: true, configRevision: 1, listenPort: 0, hubId: "hub-1", expectedSpkiSHA256: spkiSHA256,
      leaseExpiresAt: Date.now() + 60_000, directTargets: [], wsRelayPath: "/ws/relay", maxConnections: 16, maxPerIpConnections: 8,
    });
    await waitFor(() => bridge.isRelayConnected("relay-1"));

    // Dial over IPv6 loopback (or IPv4 if ::1 unavailable) to verify exact hop-1 + hop-2 propagation
    const res = await E.pinnedFetch(`https://127.0.0.1:${ingress.listenPort}/`, {}, { expectedSpkiSHA256: spkiSHA256 });
    expect(await res.text()).toBe("ws-relay-ok");
    await waitFor(() => forwarded.length === 1);
    expect(forwarded[0]).toEqual({ id: "relay-1", meta: { ipFamily: "ipv4", relayIpFamily: "ipv4" } });

    // Verify MobilePresenceRegistry & buildClusterDeviceViews surface ipFamily/relayIpFamily (and omit on Watch viaCompanion)
    const now = 10_000;
    const presence = new MobilePresenceRegistry(
      (id) => id === "iphone" ? { platform: "ios" } : id === "watch" ? { platform: "watchos", companionDeviceId: "iphone" } : undefined,
      () => ["iphone", "watch"],
      () => now,
    );
    presence.openConnection("iphone", "foreground", "root", {
      transportRoute: "relay", relayNodeId: "relay-1", ipFamily: "ipv6", relayIpFamily: "ipv4",
    });
    presence.observePresence("iphone", {
      watchLinkState: { watchDeviceId: "watch", reachable: true, paired: true, appInstalled: true, relayActive: true, updatedAt: now },
    });

    const devices = buildClusterDeviceViews(
      {
        version: 1, hubId: "hub-1", enabled: true, localNodeId: "hub-1",
        devices: [
          { id: "iphone", name: "iPhone", kind: "reverse-ws", rootDir: "", envToken: "e1", clientToken: "c1", pairedAt: 1, mobile: { installationId: "i1", invitationId: "inv1", platform: "ios" } },
          { id: "watch", name: "Watch", kind: "reverse-ws", rootDir: "", envToken: "e2", clientToken: "c2", pairedAt: 1, companionDeviceId: "iphone", mobile: { installationId: "w1", invitationId: "inv2", platform: "watchos" } },
        ],
      },
      [],
      { id: "hub-1", name: "Hub", rootDir: "/tmp" },
      "hub-1",
      new Map(),
      presence,
    );
    const phoneView = devices.find((d) => d.id === "iphone")!;
    const watchView = devices.find((d) => d.id === "watch")!;
    expect(phoneView).toMatchObject({ transportRoute: "relay", relayNodeId: "relay-1", ipFamily: "ipv6", relayIpFamily: "ipv4" });
    expect(watchView.viaCompanion).toBe(true);
    expect(watchView.ipFamily).toBeUndefined();
    expect(watchView.relayIpFamily).toBeUndefined();
  });
});

describe("Hub default-on public IPv6 direct access & IPv6 probe false-unreachable fix", () => {
  const mkService = (opts: {
    localPublicAccess?: P.NodePublicAccessConfig;
    localPublicIps: string[];
    envs?: P.EnvNodeDescriptor[];
    requestPublicProbe?: (id: string, q: P.HubPublicProbeRequest) => Promise<P.EnvPublicProbeResult>;
    setLocalHubTarget?: () => Promise<void>;
  }) => {
    let localCfg = opts.localPublicAccess;
    const localDev = (): P.InterconnectedDevice => ({
      id: "hub-1", name: "MacMini", kind: "local", deviceKind: "computer", status: "online", rootDir: "/tmp",
      ...(localCfg ? { publicAccess: localCfg } : {}),
    });
    const probeSpy = vi.fn(opts.requestPublicProbe ?? (async () => ({ requestId: "", configRevision: 0, origin: "", ok: false, error: "unexpected" })));
    const bindSpy = vi.fn(opts.setLocalHubTarget ?? (async () => {}));
    const svc = new PublicEndpointsService({
      autoEnableIpv6: true,
      getLocalPublicIps: () => opts.localPublicIps,
      devices: {
        enabled: true, hubId: "hub-1", localNodeId: "hub-1", clusterEpoch: 1, primaryNodeId: "hub-1", preferredPrimaryNodeId: "hub-1",
        recordLocalMobileSpkiSHA256: () => {}, publishMobileEndpointRevision: () => 1, isActivePairedPrincipal: () => true,
      },
      env: {
        listEnvs: () => opts.envs ?? [],
        sendRelayConfig: () => true,
        requestPublicProbe: probeSpy,
      },
      connector: {
        status: async () => ({
          hubId: "hub-1", spkiSHA256: "a".repeat(64), boundPort: 7789,
          candidates: [{ route: "lan", origin: "https://192.168.1.5:7789" }],
          tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
        }),
        activeListenPort: 7789,
      },
      ingress: { setLocalHubTarget: bindSpy, clearLocalHubTarget: () => {}, releaseIdleListener: async () => {} },
      getDeviceView: () => ({ enabled: true, role: "hub", hubId: "hub-1", hubName: "MacMini", currentDeviceId: "hub-1", hubUrls: [], devices: [localDev()] }),
    });
    registerCleanup(() => svc.close());
    return { svc, probeSpy, bindSpy, setLocalCfg: (c: P.NodePublicAccessConfig | undefined) => { localCfg = c; } };
  };

  it("auto-enables public IPv6 ONLY on port 7790 when localPublicAccess is unset, respects opt-out, and fails softly on port conflict", async () => {
    const f = mkService({ localPublicIps: ["3fff:1:2:3::10", "198.51.100.20"] });
    expect(f.svc.isLocalAutoIpv6Eligible()).toBe(true);
    expect(f.svc.getNodeStatus("local")).toMatchObject({
      state: "starting", autoIpv6: true, effectiveOrigin: "https://[3fff:1:2:3::10]:7790",
    });

    await f.svc.syncLocalPublicIngress();
    expect(f.bindSpy).toHaveBeenCalledTimes(1);

    // Publishes ONLY IPv6 origin, NEVER auto-publishes IPv4!
    const meta = await f.svc.buildMobileMetadata();
    const pubCands = meta.candidates.filter((c) => c.route === "public").map((c) => c.origin);
    expect(pubCands).toEqual(["https://[3fff:1:2:3::10]:7790"]);

    // Explicit opt-out persists disabled and never auto-re-enables
    f.setLocalCfg({ enabled: false, port: 7790, allowRelay: false });
    expect(f.svc.isLocalAutoIpv6Eligible()).toBe(false);
    expect(f.svc.getNodeStatus("local")).toMatchObject({ state: "disabled" });
    expect(f.svc.getNodeStatus("local").autoIpv6).toBeUndefined();

    // Soft failure when port 7790 is occupied during auto-default startup (does NOT throw!)
    const busy = mkService({
      localPublicIps: ["3fff:1::10"],
      setLocalHubTarget: async () => { throw Object.assign(new Error("Port in use"), { code: "public_port_in_use" }); },
    });
    await expect(busy.svc.syncLocalPublicIngress()).resolves.toBeUndefined();
    expect(busy.svc.getNodeStatus("local")).toMatchObject({ state: "unreachable", errorCode: "public_port_in_use", autoIpv6: true });
  });

  it("does not mark Hub IPv6 unreachable when only IPv4-only probers exist or prober fails with Local (:::0) EHOSTUNREACH, and formats OS errors clearly", async () => {
    const ipv4OnlyPeer: P.EnvNodeDescriptor = {
      id: "relay-v4", name: "relay-v4", kind: "reverse-ws", online: true, platform: "linux", arch: "x64", rootDir: "/tmp",
      executionKind: "pi-env", capabilities: [P.PUBLIC_RELAY_CAPABILITY], connectedAt: 1, lastSeenAt: 1,
      publicIps: ["203.0.113.44"], // IPv4 only!
    };
    const f1 = mkService({
      localPublicIps: ["3fff:1:2:3:4:5:6:7"],
      envs: [ipv4OnlyPeer],
    });
    const st1 = await f1.svc.verifyNodePublicAccess("local", { force: true });
    expect(st1.state).toBe("unverified_local");
    expect(st1.error).not.toContain("EHOSTUNREACH");
    expect(st1.error).not.toContain("Local (:::0)");
    expect(f1.probeSpy).not.toHaveBeenCalled();

    // IPv6 origin MUST NOT be excluded so IPv6 mobile clients can still attempt direct IPv6!
    const meta1 = await f1.svc.buildMobileMetadata();
    expect(meta1.candidates.some((c) => c.route === "public" && c.origin === "https://[3fff:1:2:3:4:5:6:7]:7790")).toBe(true);

    // First authenticated IPv6 request promotes unverified_local -> ready!
    f1.svc.noteExternalAuthenticatedTraffic("[3fff:1:2:3:4:5:6:7]:7790");
    expect(f1.svc.getNodeStatus("local").state).toBe("ready");

    // When an IPv6-capable peer exists alongside an IPv4-only peer, prioritize the IPv6-capable peer
    const ipv6Peer: P.EnvNodeDescriptor = {
      id: "lax-v6", name: "lax-v6", kind: "reverse-ws", online: true, platform: "linux", arch: "x64", rootDir: "/tmp",
      executionKind: "pi-env", capabilities: [P.PUBLIC_RELAY_CAPABILITY], connectedAt: 1, lastSeenAt: 1,
      publicIps: ["2606:4700::88", "203.0.113.88"],
    };
    const f2 = mkService({
      localPublicIps: ["3fff:1:2:3::1"],
      envs: [ipv4OnlyPeer, ipv6Peer],
      requestPublicProbe: async (_id, q) => ({
        requestId: q.requestId, configRevision: q.configRevision, origin: q.origin, ok: false,
        error: "connect EHOSTUNREACH 3fff:1:2:3::1:7790 - Local (:::0)",
      }),
    });
    const st2 = await f2.svc.verifyNodePublicAccess("local", { force: true });
    expect(f2.probeSpy).toHaveBeenCalledWith("lax-v6", expect.anything());
    // Local (:::0) indicates the prober lacks IPv6 outbound route -> unverified_local, never excluded!
    expect(st2.state).toBe("unverified_local");
    expect(st2.error).not.toContain("Local (:::0)");

    // Friendly OS error formatting
    expect(formatPublicProbeError("connect EHOSTUNREACH 3fff::1:7790", { isIpv6: true })).toContain("路由器防火墙");
    expect(formatPublicProbeError("connect ETIMEDOUT 3fff::1:7790", { isIpv6: true })).toContain("超时");
    expect(formatPublicProbeError("connect ECONNREFUSED 3fff::1:7790", { isIpv6: true })).toContain("连接被拒绝");
  });
});
