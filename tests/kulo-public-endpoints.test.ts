import type { LookupAddress } from "node:dns";
import { mkdtempSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import * as envModule from "@kulo/env";
import {
  PUBLIC_RELAY_CAPABILITY, WARM_STANDBY_CAPABILITY, type DeviceSystemInfo, type EnvNodeDescriptor, type EnvPublicProbeResult,
  type HubPublicProbeRequest, type HubRelayConfigDirective, type NodePublicAccessConfig,
} from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import type { HubHttpRouteContext } from "../packages/hub/src/http/context.js";
import { handlePublicAccessRoutes } from "../packages/hub/src/http/public-access-routes.js";
import type { MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { standbyEndpoints } from "../packages/hub/src/public-endpoint-candidates.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";

const hubUrl = "http://192.168.42.2:7788";
const localConfig: NodePublicAccessConfig = { enabled: true, customHost: "home.example", port: 7790 };
const relayConfig: NodePublicAccessConfig = { enabled: true, allowRelay: true, customHost: "relay.example", port: 7791, externalPort: 443 };
const publicIp: LookupAddress = { address: "203.0.113.8", family: 4 };
const info: DeviceSystemInfo = {
  hostname: "hub", platform: "linux", arch: "x64", release: "test", cpu: "test", memoryBytes: 1, ips: ["192.168.42.2"],
};
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function reply(
  request: HubPublicProbeRequest,
  result: Pick<EnvPublicProbeResult, "ok" | "error" | "proofHmac"> = { ok: false, error: "No route" },
): EnvPublicProbeResult {
  const { requestId, origin, configRevision } = request;
  return { requestId, origin, configRevision, addressFamily: "ipv4", resolvedIp: publicIp.address, ...result };
}

function fixture(vantage: "external" | "lan" | "none" = "external") {
  const dir = mkdtempSync(join(tmpdir(), "kulo-public-endpoints-"));
  vi.spyOn(envModule, "collectDeviceSystemInfo").mockReturnValue(info);
  const env = new envModule.EnvManager({ enableLocal: false });
  const devices = new DeviceInterconnectionManager(dir, env, true);
  devices.setLocalPublicAccess(localConfig);
  const { inviteToken } = devices.createInvitation({ name: "Probe", hubUrl });
  const peerInfo = { ...info, hostname: "peer", ips: [vantage === "external" ? "10.12.0.9" : "192.168.42.9"] };
  const { deviceId } = devices.pair({ inviteToken, info: peerInfo });
  const peer: EnvNodeDescriptor = {
    id: deviceId, name: "Probe", kind: "reverse-ws", rootDir: "/work", platform: "linux", arch: "x64",
    online: true, lastSeenAt: 1, connectedAt: 1, info: peerInfo, capabilities: [PUBLIC_RELAY_CAPABILITY],
    publicIps: vantage === "external" ? [publicIp.address] : [],
  };
  vi.spyOn(env, "listEnvs").mockReturnValue(vantage === "none" ? [] : [peer]);
  const requestProbe = vi.spyOn(env, "requestPublicProbe").mockImplementation(async (_id, request) => reply(request));
  const sendConfig = vi.spyOn(env, "sendRelayConfig").mockReturnValue(true);
  const status: MobileConnectorStatus = {
    hubId: devices.hubId, spkiSHA256: "ab".repeat(32), boundPort: 41443,
    candidates: [
      { route: "lan", origin: "https://192.168.42.2:41443" },
      { route: "tailscale", origin: "https://[fd7a:115c:a1e0::7]:8443" },
    ],
    tailscale: { mode: "embedded", state: "Running", loginAvailable: false },
  };
  const lookup = vi.fn<NonNullable<envModule.PublicProbeTransport["lookup"]>>().mockResolvedValue([publicIp]);
  const fetchPinned = vi.fn<typeof envModule.pinnedFetch>().mockRejectedValue(new Error("No route"));
  const getSshConnectionHost = vi.fn<(id: string) => string | undefined>();
  const ingress = {
    setLocalHubTarget: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    clearLocalHubTarget: vi.fn(), releaseIdleListener: vi.fn(async () => {}),
  };
  const open = (manager: DeviceInterconnectionManager) => new PublicEndpointsService({
    devices: manager, env, getDeviceView: () => manager.view(7788, hubUrl), getLocalPublicIps: () => [], getSshConnectionHost,
    getClusterTopology: () => manager.buildClusterTopology(7788, hubUrl),
    connector: { status: async () => status, activeListenPort: status.boundPort }, ingress, lookup, fetchPinned,
  });
  const service = open(devices);
  cleanup.push(async () => {
    try { await service.close(); await env.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const reopenDevices = () => new DeviceInterconnectionManager(dir, env);
  const reopen = () => open(reopenDevices());
  return { service, devices, localId: devices.localNodeId, deviceId, peer, status, requestProbe, sendConfig, lookup, fetchPinned,
    getSshConnectionHost, env, reopen, reopenDevices };
}

it("keeps a published revision through clock rollback and advances it for changes to configuration, verification or connector routes", async () => {
  vi.useFakeTimers();
  const { service, devices, status, reopen, reopenDevices } = fixture("none");
  expect(devices.savedMobileConnectorTransport).toBeUndefined();
  const first = service.buildMobileMetadata(status);
  const writes = vi.fn();
  devices.setOnWrite(writes);
  expect(service.buildMobileMetadata(status)).toEqual(first);
  expect(writes).not.toHaveBeenCalled();

  devices.setLocalPublicAccess({ ...localConfig, port: 7792, externalPort: localConfig.port });
  const reconfigured = service.buildMobileMetadata(status);
  expect(reconfigured.candidates).toEqual(first.candidates);
  expect(reconfigured.endpointRevision).toBeGreaterThan(first.endpointRevision);
  await service.close();
  vi.setSystemTime(first.endpointRevision - 60_000);
  const restarted = reopen();
  try {
    const cached = reopenDevices().savedMobileConnectorTransport!;
    expect(cached).toEqual({ spkiSHA256: status.spkiSHA256, candidates: first.candidates.filter(c => c.route === "lan" || c.route === "tailscale") });
    expect(restarted.buildMobileMetadata(cached)).toEqual(reconfigured);
    const verified = await restarted.verifyNodePublicAccess("local");
    expect(verified.state).toBe("unverified_local");
    const checked = restarted.buildMobileMetadata(status);
    expect(checked.candidates).toEqual(first.candidates);
    expect(checked.endpointRevision).toBeGreaterThan(reconfigured.endpointRevision);

    status.candidates = [...status.candidates, { route: "lan", origin: "https://192.168.42.3:43219" }];
    const moved = restarted.buildMobileMetadata(status);
    expect(moved.endpointRevision).toBeGreaterThan(checked.endpointRevision);
    status.candidates.reverse();
    expect(restarted.buildMobileMetadata(status)).toEqual(moved);
  } finally { await restarted.close(); }
});

it("uses the standby's mapped public port and explicit TLS origins without claiming its peer HTTP port", () => {
  const candidates = standbyEndpoints(relayConfig, [publicIp.address], [
    "http://192.168.1.2:7788", "http://100.64.5.2:7788", "https://192.168.1.2:41611",
  ], [{ route: "tailscale", origin: "https://100.64.5.2:8443" }]);
  expect(candidates).toEqual([
    { route: "lan", origin: "https://192.168.1.2:41611", priority: 0, tlsPinned: true },
    { route: "public", origin: "https://relay.example", priority: 1, tlsPinned: true },
    { route: "tailscale", origin: "https://100.64.5.2:8443", priority: 4, tlsPinned: true },
  ]);
  expect(standbyEndpoints({ ...relayConfig, enabled: false }, [], ["http://192.168.1.2:7788"])).toEqual([]);
  const many = standbyEndpoints(relayConfig, [], Array.from({ length: 80 }, (_, i) => `https://10.0.0.${i + 1}:41443`), candidates);
  expect(many).toHaveLength(64);
  expect(new Set(many.map(c => c.route))).toEqual(new Set(["lan", "public", "tailscale"]));
});

it("persists each registered standby's own pin before a metadata poll and accepts a replacement pin", () => {
  const { devices, env, peer, deviceId, status, service, reopenDevices } = fixture();
  peer.capabilities.push(WARM_STANDBY_CAPABILITY);
  peer.standbyPublicKey = "p".repeat(32);
  peer.listenPort = 7788;
  vi.spyOn(env, "getEnvDescriptor").mockImplementation(id => id === deviceId ? peer : undefined);
  devices.setDeviceStandby(deviceId, true, { nodeId: "primary", standbyPublicKey: "s".repeat(32),
    identityPublicKey: "i".repeat(32), listenPort: 7788, origin: hubUrl });
  devices.setDevicePublicAccess(deviceId, { ...relayConfig, allowRelay: false });
  const initial = service.buildMobileMetadata(status);
  expect(initial.clusterHubs.some(hub => hub.nodeId === deviceId)).toBe(false);
  const pin = "c".repeat(64), rotated = "d".repeat(64);
  for (const expected of [pin, rotated]) {
    devices.observeRegisteredEnv({ ...peer, mobileSpkiSHA256: expected });
    expect(reopenDevices().getStandbyRecord(deviceId)?.mobileSpkiSHA256).toBe(expected);
  }
  devices.observeRegisteredEnv({ ...peer, mobileSpkiSHA256: "invalid" });
  const after = service.buildMobileMetadata(status);
  expect(after.endpointRevision).toBeGreaterThan(initial.endpointRevision);
  expect(after.clusterHubs.find(hub => hub.nodeId === deviceId)).toEqual({
    nodeId: deviceId, name: peer.name, role: "standby", priority: 1, spkiSHA256: rotated,
    candidates: [{ route: "public", origin: "https://relay.example", priority: 1, tlsPinned: true }],
  });
  expect(after.candidates.some(candidate => candidate.origin === "https://relay.example")).toBe(false);
});

it("discovers a capable offline SSH node only when its configured hostname is public", () => {
  const { service, devices, deviceId, peer, getSshConnectionHost } = fixture("lan");
  peer.online = false;
  const connectionId = "connection-11111111-2222-3333-4444-555555555555";
  devices.recordSsh({ deviceId, connectionId, remotePort: 12000, remoteNodePath: "/bin/node" });
  for (const host of ["edge", "192.168.42.9"]) {
    getSshConnectionHost.mockReturnValue(host);
    expect(service.discoverableRelays()).toEqual([]);
  }
  getSshConnectionHost.mockReturnValue("ssh.example.org");
  expect(service.discoverableRelays()).toMatchObject([{ deviceId, sshHost: "ssh.example.org" }]);
  expect(getSshConnectionHost).toHaveBeenLastCalledWith(connectionId);
  devices.setDevicePublicAccess(deviceId, relayConfig);
  expect(service.discoverableRelays()).toEqual([]);
});

it("uses the Hub interface prefix when a same-LAN probe comes from the other half of a /23", async () => {
  const { service, localId, peer } = fixture("lan");
  peer.info = { ...info, ips: ["192.168.43.9"] };
  vi.spyOn(os, "networkInterfaces").mockReturnValue({ en0: [{
    address: "192.168.42.2", netmask: "255.255.254.0", cidr: "192.168.42.2/23", family: "IPv4",
    internal: false, mac: "00:00:00:00:00:00",
  }] });
  expect((await service.verifyNodePublicAccess(localId)).state).toBe("unverified_local");
});

function holdNextProbe(probe: ReturnType<typeof fixture>["requestProbe"]) {
  const started = Promise.withResolvers<HubPublicProbeRequest>();
  const response = Promise.withResolvers<EnvPublicProbeResult>();
  probe.mockImplementationOnce((_id, request) => { started.resolve(request); return response.promise; });
  return { started: started.promise, finish: response.resolve };
}

it("shares an in-flight check even when forced, backs off failures for ten seconds, and allows an explicit retry", async () => {
  vi.useFakeTimers();
  const { service, localId, requestProbe } = fixture();
  const delayed = holdNextProbe(requestProbe);
  const first = service.verifyNodePublicAccess(localId);
  const request = await delayed.started;
  const second = service.verifyNodePublicAccess(localId, { force: true });
  delayed.finish(reply(request));
  expect((await Promise.all([first, second])).map((result) => result.state)).toEqual(["unreachable", "unreachable"]);
  expect(requestProbe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(9_999);
  await service.verifyNodePublicAccess(localId);
  expect(requestProbe).toHaveBeenCalledTimes(1);
  await service.verifyNodePublicAccess(localId, { force: true });
  expect(requestProbe).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  await service.verifyNodePublicAccess(localId);
  expect(requestProbe).toHaveBeenCalledTimes(3);
});

it("ignores a valid proof for the old hostname after the replacement has been tested", async () => {
  const { service, devices, localId, requestProbe } = fixture();
  const delayed = holdNextProbe(requestProbe);
  const previous = service.verifyNodePublicAccess(localId);
  const request = await delayed.started;
  const proof = service.computeProbeProof(request.probeNonce, request.origin);
  expect(proof).toEqual(expect.any(String));
  devices.setLocalPublicAccess({ ...localConfig, customHost: "new-home.example", externalPort: 8444 });
  const current = await service.verifyNodePublicAccess(localId);
  expect(current).toMatchObject({ state: "unreachable", effectiveOrigin: "https://new-home.example:8444" });
  expect(current.configRevision).toBeGreaterThan(request.configRevision);
  delayed.finish(reply(request, { ok: true, proofHmac: proof }));
  await previous;
  expect(service.getNodeStatus(localId)).toMatchObject({
    state: current.state, effectiveOrigin: current.effectiveOrigin, configRevision: current.configRevision,
  });
});

it.each(["none", "lan"] as const)("retains the explicit Hub address without independent reachability evidence (vantage %s)", async (vantage) => {
  const { service, localId, requestProbe, status } = fixture(vantage);
  expect(await service.verifyNodePublicAccess(localId)).toMatchObject({ state: "unverified_local" });
  expect(requestProbe).toHaveBeenCalledTimes(vantage === "lan" ? 1 : 0);
  expect(service.buildMobileMetadata(status).candidates).toContainEqual(expect.objectContaining({
    route: "public", origin: "https://home.example:7790",
  }));
});

it("keeps authenticated traffic on the configured authority as evidence when an earlier check later fails", async () => {
  const { service, localId, requestProbe } = fixture("lan");
  expect((await service.verifyNodePublicAccess(localId)).state).toBe("unverified_local");
  service.noteExternalAuthenticatedTraffic("other.example:7790");
  expect(service.getNodeStatus(localId).state).toBe("unverified_local");
  const delayed = holdNextProbe(requestProbe);
  const pending = service.verifyNodePublicAccess(localId, { force: true });
  const request = await delayed.started;
  service.noteExternalAuthenticatedTraffic("home.example:7790");
  expect(service.getNodeStatus(localId).state).toBe("ready");
  delayed.finish(reply(request));
  await pending;
  expect(service.getNodeStatus(localId).state).toBe("ready");
});

it("rejects an empty or mixed DNS answer for a relay before opening a pinned connection", async () => {
  const { service, devices, deviceId, lookup, fetchPinned } = fixture();
  devices.setDevicePublicAccess(deviceId, relayConfig);
  for (const answer of [[], [publicIp, { address: "10.0.0.7", family: 4 }]]) {
    lookup.mockResolvedValueOnce(answer);
    expect((await service.verifyNodePublicAccess(deviceId, { force: true })).state).toBe("unreachable");
    expect(fetchPinned).not.toHaveBeenCalled();
  }
  expect(lookup).toHaveBeenCalledTimes(2);
});

it.each([
  ["matching Hub and proof", "ready"],
  ["another Hub ID", "unreachable"],
  ["HMAC for another nonce", "unreachable"],
  ["HMAC for another origin", "unreachable"],
] as const)("checks the relay's HTTP response header over the vetted IP (%s)", async (response, expected) => {
  const { service, devices, deviceId, fetchPinned, lookup, status } = fixture();
  devices.setDevicePublicAccess(deviceId, relayConfig);
  lookup.mockResolvedValue([publicIp, { address: "203.0.113.9", family: 4 }]);
  let signedProof: string | undefined;
  fetchPinned.mockImplementation(async (url, init) => {
    const target = new URL(url);
    const nonce = new Headers(init?.headers).get("X-Kulo-Probe-Nonce")!;
    signedProof = service.computeProbeProof(
      response === "HMAC for another nonce" ? "previous-challenge" : nonce,
      response === "HMAC for another origin" ? "https://other.example" : target.origin,
    );
    const hubId = response === "another Hub ID" ? "other-hub" : devices.hubId;
    return Response.json({ version: 2, hubId }, { headers: { "X-Kulo-Probe-Proof": signedProof ?? "" } });
  });
  expect((await service.verifyNodePublicAccess(deviceId)).state).toBe(expected);
  expect(signedProof).toMatch(/^[a-f0-9]{64}$/);
  expect(lookup).toHaveBeenCalledExactlyOnceWith("relay.example", { all: true, verbatim: true });
  expect(fetchPinned).toHaveBeenCalledTimes(1);
  const [url, init, policy] = fetchPinned.mock.calls[0]!;
  expect(new URL(url).href).toBe("https://relay.example/api/mobile/info");
  expect(init?.redirect).toBe("error");
  expect(policy.expectedSpkiSHA256).toBe(status.spkiSHA256);
  const selected = vi.fn();
  policy.lookup!("relay.example", { all: true }, selected);
  expect(selected).toHaveBeenCalledExactlyOnceWith(null, [publicIp]);
});

it("renews the relay lease using the advertised ports and leaves the last lease intact on Hub shutdown", async () => {
  vi.useFakeTimers();
  const { service, devices, deviceId, sendConfig, status } = fixture();
  devices.setDevicePublicAccess(deviceId, relayConfig);
  status.candidates.push({ route: "public", origin: "https://edge.example:7790" });
  await service.syncAllRelays(status);
  const [target, first] = sendConfig.mock.lastCall!;
  expect(target).toBe(deviceId);
  expect(first).toMatchObject({
    enabled: true, listenPort: 7791, leaseExpiresAt: Date.now() + 300_000, expectedSpkiSHA256: status.spkiSHA256,
  });
  expect(first.directTargets).toHaveLength(2);
  expect(first.directTargets).toEqual(expect.arrayContaining([
    { transport: "lan", host: "192.168.42.2", port: 41443 },
    { transport: "tailscale", host: "fd7a:115c:a1e0::7", port: 8443 },
  ]));
  sendConfig.mockClear();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(sendConfig).toHaveBeenCalledWith(deviceId, {
    ...first, leaseExpiresAt: Date.now() + 300_000,
  });
  sendConfig.mockClear();
  await service.close();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(sendConfig).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("restores a relay after a late port conflict and ignores reports superseded by a newer save", async () => {
  const { devices, service, status, env, peer, deviceId, sendConfig, fetchPinned, reopenDevices } = fixture("lan");
  vi.spyOn(env, "getEnvDescriptor").mockImplementation(id => id === deviceId ? peer : undefined);
  fetchPinned.mockImplementation(async (url, init) => {
    const nonce = new Headers(init?.headers).get("x-kulo-probe-nonce")!;
    const proof = service.computeProbeProof(nonce, new URL(url).origin)!;
    return Response.json({ hubId: devices.hubId }, { headers: { "x-kulo-probe-proof": proof } });
  });
  const original = 7791, delayed = 7792, replacement = 7793;
  let lastDelayed!: HubRelayConfigDirective;
  const reportConflict = (directive: HubRelayConfigDirective) => service.onRelayStatus(deviceId, {
    state: "error", activeConnections: 0, configRevision: directive.configRevision, errorCode: "public_port_in_use",
  });
  sendConfig.mockImplementation((_id, directive) => {
    if (directive.listenPort === delayed) lastDelayed = directive;
    else queueMicrotask(() => service.onRelayStatus(deviceId, { state: "listening", activeConnections: 0,
      listenPort: directive.listenPort, configRevision: directive.configRevision }));
    return true;
  });
  const pathname = `/api/devices/${deviceId}/public-access`;
  const put = async (port: number) => {
    const sendJson = vi.fn();
    const context = { req: { method: "PUT" }, res: {}, pathname, parsedUrl: new URL(pathname, hubUrl),
      authority: { canManagePublicAccess: true }, sendJson,
      readJsonObject: async () => ({ ...relayConfig, port, externalPort: port }) } as unknown as HubHttpRouteContext;
    await handlePublicAccessRoutes(context, { devices, publicEndpoints: service, getActualPort: () => 7788,
      mobileConnector: { localListenPort: status.boundPort }, disconnectRelay: vi.fn(), deviceView: () => devices.view(7788, hubUrl) });
    expect(sendJson.mock.calls[0]?.[1]).toBe(200);
  };
  const expectSavedRelay = (port: number) => {
    expect(reopenDevices().getNodePublicAccess(deviceId)).toEqual({ ...relayConfig, port, externalPort: port });
    expect(service.buildMobileMetadata(status).candidates.filter(c => c.route === "relay").map(c => c.origin))
      .toEqual([`https://relay.example:${port}`]);
  };

  await put(original);
  await put(delayed);
  reportConflict(lastDelayed);
  await vi.waitFor(() => expectSavedRelay(original));
  await service.syncAllRelays(status);
  expect(sendConfig.mock.lastCall?.[1].listenPort).toBe(original);

  await put(delayed);
  const superseded = lastDelayed;
  await put(replacement);
  reportConflict(superseded);
  expectSavedRelay(replacement);
  await service.syncAllRelays(status);
  expect(sendConfig.mock.lastCall?.[1].listenPort).toBe(replacement);
});
