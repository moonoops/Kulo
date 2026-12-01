import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import { PUBLIC_RELAY_CAPABILITY, type DevicePeerConfig, type EnvToHubControlMessage, type HubPublicProbeRequest,
  type HubRelayConfigDirective, type HubToEnvControlMessage } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { probePublicEndpoint } from "../packages/env/src/agent-transport.js";
import { EnvManager } from "../packages/env/src/bridge.js";
import { createPeerEndpointSelector } from "../packages/env/src/endpoint-selector.js";
import type { PinnedTlsOptions } from "../packages/env/src/pinned-tls.js";

const { lookup, pinnedFetch } = vi.hoisted(() => ({ lookup: vi.fn(), pinnedFetch: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("../packages/env/src/pinned-tls.js", () => ({ pinnedFetch }));

const request: HubPublicProbeRequest = {
  requestId: "probe-1", configRevision: 2, hubId: "primary", origin: "https://edge.example:7790",
  probeNonce: "test-challenge", expectedSpkiSHA256: "ab".repeat(32), timeoutMs: 5_000,
};

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

it("keeps the original TLS hostname but dials only the public IP selected from the vetted DNS answer", async () => {
  const selected: LookupAddress = { address: "2606:4700::1111", family: 6 };
  lookup.mockResolvedValue([selected, { address: "203.0.113.7", family: 4 }]);
  pinnedFetch.mockImplementation(async (target: URL, init: RequestInit, policy: PinnedTlsOptions) => {
    expect(target.href).toBe("https://edge.example:7790/api/mobile/info");
    const headers = new Headers(init.headers);
    expect(headers.get("X-Kulo-Hub-Id")).toBe(request.hubId);
    expect(headers.get("X-Kulo-Probe-Nonce")).toBe(request.probeNonce);
    expect(policy.expectedSpkiSHA256).toBe(request.expectedSpkiSHA256);
    const dial = vi.fn();
    policy.lookup!("edge.example", {}, dial);
    expect(dial).toHaveBeenCalledWith(null, selected.address, selected.family);
    policy.lookup!("edge.example", { all: true }, dial);
    expect(dial).toHaveBeenLastCalledWith(null, [selected]);
    return Response.json({ hubId: request.hubId, proofHmac: "challenge-proof" });
  });
  expect(await probePublicEndpoint(request)).toMatchObject({
    requestId: request.requestId, configRevision: request.configRevision, origin: request.origin,
    ok: true, proofHmac: "challenge-proof", resolvedIp: selected.address, addressFamily: "ipv6", rttMs: expect.any(Number),
  });
  expect(lookup).toHaveBeenCalledExactlyOnceWith("edge.example", { all: true, verbatim: true });
});

it("rejects the complete DNS answer when even one address is private", async () => {
  lookup.mockResolvedValue([{ address: "203.0.113.7", family: 4 }, { address: "::ffff:127.0.0.1", family: 6 }]);
  expect(await probePublicEndpoint(request)).toMatchObject({ ok: false, error: expect.any(String) });
  expect(pinnedFetch).not.toHaveBeenCalled();
});

it("expires during DNS lookup and never dials when the resolver later returns", async () => {
  vi.useFakeTimers();
  let finish!: (rows: LookupAddress[]) => void;
  lookup.mockReturnValue(new Promise<LookupAddress[]>((resolve) => { finish = resolve; }));
  const probe = probePublicEndpoint(request);
  await vi.advanceTimersByTimeAsync(request.timeoutMs);
  expect(await probe).toMatchObject({ ok: false, error: expect.any(String) });
  finish([{ address: "203.0.113.7", family: 4 }]);
  await Promise.resolve();
  expect(pinnedFetch).not.toHaveBeenCalled();
});

it.each([{ hubId: "another", proofHmac: "challenge-proof" }, { hubId: "primary" }])(
  "rejects proof for another Hub or a missing challenge proof", async (body) => {
    lookup.mockResolvedValue([{ address: "203.0.113.7", family: 4 }]);
    pinnedFetch.mockResolvedValue(Response.json(body));
    expect(await probePublicEndpoint(request)).toMatchObject({ ok: false, error: expect.any(String) });
  },
);

it("excludes self-relay origins even when activeHub and legacy urls omit their relay metadata", () => {
  const self = "https://self.example:7790";
  const alternative = "https://other.example:7790";
  const selfRelay = { route: "relay" as const, origin: self, relayNodeId: "node" };
  const config: DevicePeerConfig = {
    version: 1, deviceId: "node", name: "Node", hubUrl: self, rootDir: "/workspace", clientToken: "", envToken: "",
    cluster: {
      version: 1, hubId: "group", primaryNodeId: "hub", preferredPrimaryNodeId: "hub", epoch: 1, updatedAt: 0,
      hubs: [{ nodeId: "hub", name: "Primary", role: "primary", priority: 1, online: true, urls: [self],
        mobile: { spkiSHA256: request.expectedSpkiSHA256, candidates: [selfRelay] } }],
    },
  };
  const endpoints = createPeerEndpointSelector({ config, activeHub: new URL(self) });
  expect(endpoints.relayControlTarget()).toBeUndefined();
  expect(endpoints.currentPrimaryUrls()).toEqual([]);
  config.hubEndpoints = [selfRelay, { route: "relay", origin: alternative, relayNodeId: "other" }];
  config.hubSpkiSHA256 = request.expectedSpkiSHA256;
  expect(endpoints.relayControlTarget()).toEqual({ origin: alternative, spkiSHA256: request.expectedSpkiSHA256 });
  expect(endpoints.currentPrimaryUrls()).toEqual([alternative]);
});

class MemoryEnvSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  readonly frames: HubToEnvControlMessage[] = [];
  send(data: string): void { this.frames.push(JSON.parse(data)); }
  close(code: number): void { this.readyState = 3; this.emit("close", code); }
  receive(message: EnvToHubControlMessage): void { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
}

function registerEnv(manager: EnvManager, envId: string, publicIps: string[] = []): MemoryEnvSocket {
  const ws = new MemoryEnvSocket();
  manager.handleEnvWebSocket(ws as unknown as WebSocket);
  ws.receive({ type: "env.register", envId, token: `test-${envId}`, name: envId, rootDir: "/work",
    platform: "linux", arch: "x64", capabilities: [PUBLIC_RELAY_CAPABILITY], publicIps });
  return ws;
}

it("registers relay metadata and binds probe replies to the authenticated Env, origin and revision", async () => {
  const manager = new EnvManager({ hubId: request.hubId, envTokens: { target: "test-target", other: "test-other" } });
  const relayConfig: HubRelayConfigDirective = {
    configRevision: request.configRevision, enabled: true, listenPort: 7790, hubId: request.hubId,
    expectedSpkiSHA256: request.expectedSpkiSHA256, leaseExpiresAt: Date.now() + 300_000,
    directTargets: [], wsRelayPath: "/ws/relay", maxConnections: 8, maxPerIpConnections: 2,
  };
  const hubEndpoints = [{ route: "relay" as const, origin: request.origin, relayNodeId: "target" }];
  const metadata = { hubSpkiSHA256: request.expectedSpkiSHA256, hubEndpoints, relayConfig };
  const onRelayStatus = vi.fn();
  manager.setClusterHandlers({ getRegistrationPayload: () => metadata, onRelayStatus });
  try {
    const publicIps = Array.from({ length: 129 }, (_, i) => `8.8.8.${i + 1}`);
    const target = registerEnv(manager, "target", publicIps);
    const other = registerEnv(manager, "other");
    expect(manager.getEnvDescriptor("target")?.publicIps).toEqual(publicIps);
    expect(target.frames[0]).toMatchObject({ type: "hub.registered", hubId: request.hubId, ...metadata });
    expect(manager.sendRelayConfig("target", relayConfig)).toBe(true);
    expect(target.frames.at(-1)).toEqual({ type: "hub.relay_config", ...relayConfig });
    const observed = { configRevision: 1, state: "listening" as const, activeConnections: 0 };
    target.receive({ type: "env.relay_status", ...observed });
    expect(onRelayStatus).toHaveBeenCalledExactlyOnceWith("target", observed);

    const probe = manager.requestPublicProbe("target", request);
    expect(target.frames.at(-1)).toEqual({ type: "hub.public_probe", ...request });
    const result = { requestId: request.requestId, configRevision: request.configRevision, origin: request.origin, ok: true, proofHmac: "proof" };
    const reply = { type: "env.public_probe_result" as const, ...result };
    other.receive({ ...reply, proofHmac: "wrong-peer" });
    target.receive({ ...reply, requestId: "other-id" });
    target.receive({ ...reply, configRevision: 99 });
    target.receive({ ...reply, origin: "https://other.example" });
    target.receive(reply);
    await expect(probe).resolves.toEqual(result);
  } finally { await manager.close(); }
});

it("expires probes at the requested timeout and rejects pending probes on replacement and disconnect", async () => {
  vi.useFakeTimers();
  const manager = new EnvManager({ envTokens: { target: "test-target" } });
  try {
    registerEnv(manager, "target");
    const expired = expect(manager.requestPublicProbe("target", { ...request, timeoutMs: 43 })).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(43);
    await expired;

    const replaced = expect(manager.requestPublicProbe("target", request)).rejects.toThrow(/replaced/i);
    const current = registerEnv(manager, "target");
    await replaced;
    const disconnected = expect(manager.requestPublicProbe("target", request)).rejects.toThrow(/disconnected/i);
    current.close(1000);
    await disconnected;
    expect(vi.getTimerCount()).toBe(0);
  } finally { await manager.close(); }
});
