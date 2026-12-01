import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClusterHubEndpoint, DevicePeerConfig } from "@kulo/protocol";
import {
  createPeerEndpointSelector, EndpointCooldownTracker, selectBestEndpoint, type PeerRouteTarget,
} from "../packages/env/src/endpoint-selector.js";

const { pinnedFetch } = vi.hoisted(() => ({ pinnedFetch: vi.fn() }));
vi.mock("../packages/env/src/pinned-tls.js", () => ({ pinnedFetch }));

const pin = "a".repeat(64);
const lan: PeerRouteTarget = { route: "lan", origin: "http://192.168.1.12:7788" };
const direct: PeerRouteTarget = { route: "public", origin: "https://203.0.113.4:7790", spkiSHA256: pin };
const relay: PeerRouteTarget = { route: "relay", origin: "https://relay.example:7790", relayNodeId: "gateway", spkiSHA256: pin };
const tail: PeerRouteTarget = { route: "tailscale", origin: "http://100.90.80.70:7788" };

function profile(hubUrl: string, extra: Partial<DevicePeerConfig> = {}): DevicePeerConfig {
  return { version: 1, deviceId: "peer", name: "Peer", hubUrl, rootDir: "/work",
    clientToken: "test-client", envToken: "test-env", ...extra };
}

function hub(nodeId: string, urls: string[], extra: Partial<ClusterHubEndpoint> = {}): ClusterHubEndpoint {
  return { nodeId, name: nodeId, role: "primary", priority: 0, online: true, urls, ...extra };
}

function topology(...hubs: ClusterHubEndpoint[]): NonNullable<DevicePeerConfig["cluster"]> {
  const primaryNodeId = hubs[0]!.nodeId;
  return { version: 1, hubId: "group", primaryNodeId, preferredPrimaryNodeId: primaryNodeId, epoch: 1, updatedAt: 0, hubs };
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it("launches only nonempty tiers at fixed 150 ms intervals, including after fast HTTP failures", async () => {
  const starts: Array<[string, number]> = [];
  const cooldown = new EndpointCooldownTracker(Date.now);
  const otherLan = { ...lan, origin: "http://10.12.34.56" };
  const result = selectBestEndpoint([tail, relay, direct, lan, otherLan], { cooldown, probe: async (target) => {
    starts.push([target.origin, Date.now()]);
    if (target.route === "tailscale") return "ready";
    throw Object.assign(new Error("HTTP error"), { status: target.route === "public" ? 403 : 401 });
  } });
  await vi.advanceTimersByTimeAsync(149);
  expect(starts).toEqual([[lan.origin, 0], [otherLan.origin, 0]]);
  await vi.advanceTimersByTimeAsync(301);
  expect(starts).toEqual([[lan.origin, 0], [otherLan.origin, 0], [direct.origin, 150], [relay.origin, 300], [tail.origin, 450]]);
  await expect(result).resolves.toMatchObject({ target: tail, value: "ready" });
  expect(cooldown.isCoolingDown(direct.origin)).toBe(true);
  expect(cooldown.isCoolingDown(relay.origin)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("skips empty tiers and cancels slow siblings without cooling them or aborting the winner", async () => {
  const cooldown = new EndpointCooldownTracker();
  const signals = new Map<string, AbortSignal>();
  const result = selectBestEndpoint([tail, lan], { cooldown, probe: async (target, signal) => {
    signals.set(target.origin, signal);
    if (target.origin === lan.origin) await untilAborted(signal);
  } });
  await vi.advanceTimersByTimeAsync(149);
  expect([...signals.keys()]).toEqual([lan.origin]);
  await vi.advanceTimersByTimeAsync(1);
  expect((await result).target.origin).toBe(tail.origin);
  expect(signals.get(lan.origin)?.aborted).toBe(true);
  expect(signals.get(tail.origin)?.aborted).toBe(false);
  expect(cooldown.isCoolingDown(lan.origin)).toBe(false);
  expect((await selectBestEndpoint([tail, lan], { cooldown, probe: async () => "next" })).target.origin).toBe(lan.origin);
  expect(vi.getTimerCount()).toBe(0);
});

it("places every cooling origin in a final wave and launches all of them immediately when nothing is fresh", async () => {
  let time = 1_000;
  const cooldown = new EndpointCooldownTracker(() => time);
  cooldown.recordFailure(lan.origin);
  cooldown.recordFailure(relay.origin);
  const starts: string[] = [];
  const selected = selectBestEndpoint([lan, relay, tail], { cooldown, probe: async (target) => {
    starts.push(target.origin);
    if (target.route !== "relay") throw new Error("offline");
  } });
  await vi.advanceTimersByTimeAsync(149);
  expect(starts).toEqual([tail.origin]);
  await vi.advanceTimersByTimeAsync(1);
  expect((await selected).target.origin).toBe(relay.origin);
  expect(starts).toEqual([tail.origin, lan.origin, relay.origin]);
  expect(cooldown.isCoolingDown(relay.origin)).toBe(false);
  cooldown.recordFailure(relay.origin);
  starts.length = 0;
  const fallback = selectBestEndpoint([tail, relay, lan], { cooldown, probe: async (target) => {
    starts.push(target.origin);
    if (target.route !== "tailscale") throw new Error("offline");
  } });
  expect(starts).toEqual([lan.origin, relay.origin, tail.origin]);
  expect((await fallback).target.origin).toBe(tail.origin);
  time += 29_999;
  expect(cooldown.isCoolingDown(lan.origin)).toBe(true);
  time++;
  expect(cooldown.isCoolingDown(lan.origin)).toBe(false);
});

it("shares failure state by origin within one network and discards late replies from retired generations", async () => {
  const cooldown = new EndpointCooldownTracker();
  const otherPin = "b".repeat(64);
  const failed = await selectBestEndpoint([direct], { cooldown, probe: async () => { throw new Error("network down"); } }).catch((e) => e);
  expect(failed.message).toBe("network down");
  const observed: string[] = [];
  const second = selectBestEndpoint([{ ...direct, nodeId: "next-primary", spkiSHA256: otherPin }, tail], { cooldown,
    probe: async (target) => { observed.push(target.origin); } });
  expect((await second).target.origin).toBe(tail.origin);
  expect(observed).toEqual([tail.origin]);

  let lateFailure!: (reason: Error) => void;
  let branch!: AbortSignal;
  const stale = selectBestEndpoint([lan, direct], { cooldown, probe: (_target, signal) => {
    branch = signal;
    return new Promise<void>((_, reject) => { lateFailure = reject; });
  } });
  const cancelled = expect(stale).rejects.toMatchObject({ name: "AbortError" });
  cooldown.bumpNetworkGeneration();
  expect(branch.aborted).toBe(true);
  expect(cooldown.networkGeneration).toBe(1);
  await cancelled;
  lateFailure(new Error("old network"));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(cooldown.isCoolingDown(lan.origin)).toBe(false);
  expect(cooldown.isCoolingDown(direct.origin)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("records a timed-out candidate even when its probe ignores the signal, and keeps external cancellation out of cooldown", async () => {
  const cooldown = new EndpointCooldownTracker();
  const timeout = selectBestEndpoint([lan], { cooldown, timeoutMs: 40, probe: () => new Promise(() => {}) });
  const error = expect(timeout).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(40);
  await error;
  expect(cooldown.isCoolingDown(lan.origin)).toBe(true);
  const stop = new AbortController();
  const probe = vi.fn((_target: PeerRouteTarget, signal: AbortSignal) => untilAborted(signal));
  const cancelled = expect(selectBestEndpoint([direct, tail], { cooldown, probe, signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
  stop.abort();
  await cancelled;
  await vi.advanceTimersByTimeAsync(200);
  expect(probe).toHaveBeenCalledOnce();
  expect(cooldown.isCoolingDown(direct.origin)).toBe(false);
  expect(cooldown.isCoolingDown(tail.origin)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("filters self relay duplicates and public routes without valid pinned HTTPS before any probe", async () => {
  const publicIpOverLan = { route: "lan" as const, origin: "http://[::ffff:808:808]" };
  const targets: PeerRouteTarget[] = [
    { ...relay, route: "lan", relayNodeId: undefined }, { ...relay, relayNodeId: "self" },
    { ...direct, origin: "http://203.0.113.4", spkiSHA256: pin }, { ...direct, spkiSHA256: undefined },
    { ...relay, origin: "https://other.example", spkiSHA256: "short" }, publicIpOverLan,
    { ...publicIpOverLan, origin: "https://[2606:4700::1111]" }, { ...lan, origin: "file:///tmp" },
  ];
  const probe = vi.fn(async (target: PeerRouteTarget) => target.origin);
  await expect(selectBestEndpoint(targets, { selfDeviceId: "self", probe })).rejects.toThrow("没有可探测");
  expect(probe).not.toHaveBeenCalled();
  expect((await selectBestEndpoint([...targets, tail], { selfDeviceId: "self", probe })).target.origin).toBe(tail.origin);
  expect(probe).toHaveBeenCalledOnce();
});

it("recognizes legacy Tailscale and public IPs, and gives an unambiguous safe route directly to WS registration", async () => {
  const group = topology(hub("primary", [tail.origin, "http://8.8.8.8", "https://[2606:4700::1111]"]));
  const config = profile(tail.origin, { cluster: group });
  const probe = vi.fn(async () => {});
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(tail.origin) }, { probe });
  expect(selector.currentPrimaryUrls()).toEqual([tail.origin]);
  await expect(selector.selectPrimaryRoute()).resolves.toMatchObject({ route: "tailscale", nodeId: "primary", origin: tail.origin });
  expect(probe).not.toHaveBeenCalled();
  expect(selector.primaryTargetForOrigin("https://[2606:4700::1111]", pin)).toMatchObject({ nodeId: "primary", spkiSHA256: pin });
  expect(selector.primaryTargetForOrigin("https://unadvertised.example", pin)).toBeUndefined();
  config.hubSpkiSHA256 = pin;
  expect(selector.eligibleTarget("https://[2606:4700::1111]")).toMatchObject({ route: "public", spkiSHA256: pin });
  expect(selector.eligibleTarget("http://8.8.8.8", "primary", pin)).toBeUndefined();
  await expect(selector.selectPrimaryRoute()).resolves.toMatchObject({ route: "public" });
  expect(probe).toHaveBeenCalledOnce();
});

it("uses the active node and its pin at a shared relay while the saved topology still names the previous primary", async () => {
  const nextPin = "c".repeat(64);
  const old = hub("old", [relay.origin, lan.origin], { spkiSHA256: pin, endpoints: [relay, lan] });
  const next = hub("next", [relay.origin, tail.origin], { role: "standby", spkiSHA256: nextPin, endpoints: [relay, tail] });
  const config = profile(relay.origin, { hubEndpoints: [relay, lan], hubSpkiSHA256: pin, cluster: topology(old, next) });
  const probe = vi.fn(async () => {});
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(relay.origin), activeNodeId: "next" }, { probe });
  expect(selector.currentPrimaryUrls()).toEqual([relay.origin, tail.origin]);
  expect(selector.eligibleTarget(relay.origin)).toMatchObject({ nodeId: "next", spkiSHA256: nextPin });
  expect((await selector.selectPrimaryRoute()).spkiSHA256).toBe(nextPin);
  expect(await selector.probeBetterRoute()).toBeUndefined();
  expect(probe).toHaveBeenCalledOnce();
});

it("recovers the paired control origin and pin when only legacy connector candidates describe the alternative to self-relay", async () => {
  const self = { ...relay, relayNodeId: "peer" };
  const primary = hub("primary", [self.origin], { mobile: { spkiSHA256: pin, candidates: [self, direct] } });
  const config = profile(self.origin, { cluster: topology(primary) });
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(self.origin) });
  expect(selector.currentPrimaryUrls()).toEqual([direct.origin]);
  expect(await selector.selectPrimaryRoute()).toMatchObject({ origin: direct.origin, spkiSHA256: pin, nodeId: "primary" });
  expect(selector.relayControlTarget()).toEqual({ origin: direct.origin, spkiSHA256: pin });
});

it("silently probes only strictly better tiers, waiting out known failures until the network changes", async () => {
  const config = profile(relay.origin, { hubSpkiSHA256: pin, hubEndpoints: [lan, direct, relay, tail] });
  let fail = true;
  const origins: string[] = [];
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(relay.origin) }, { now: Date.now, probe: async (target) => {
    origins.push(target.origin);
    if (fail) throw new Error("not reachable");
  } });
  const first = selector.probeBetterRoute();
  await vi.advanceTimersByTimeAsync(150);
  expect(await first).toBeUndefined();
  expect(origins).toEqual([lan.origin, direct.origin]);
  fail = false;
  expect(await selector.probeBetterRoute()).toBeUndefined();
  expect(origins).toEqual([lan.origin, direct.origin]);
  selector.networkChanged();
  expect((await selector.probeBetterRoute())?.origin).toBe(lan.origin);
  expect(origins).toEqual([lan.origin, direct.origin, lan.origin]);
});

it.each([
  ["lan", lan.origin, pin, false],
  ["lan", "https://192.168.1.12", undefined, false],
  ["lan", "https://192.168.1.12", pin, true],
  ["tailscale", tail.origin, pin, false],
  ["tailscale", "https://desktop.home.ts.net", undefined, false],
  ["tailscale", "https://desktop.home.ts.net", pin, true],
  ["public", direct.origin, pin, true],
  ["relay", relay.origin, pin, true],
] as const)("probes %s %s with its configured transport (pin %s)", async (route, origin, fingerprint, pinned) => {
  const status = () => Response.json({ version: 1, nodeId: "primary", hubId: "group", active: true, epoch: 1 });
  const plainFetch = vi.fn(async () => status());
  vi.stubGlobal("fetch", plainFetch);
  pinnedFetch.mockImplementation(async () => status());
  const target = { route, origin, ...(route === "relay" ? { relayNodeId: "gateway" } : {}) };
  const config = profile(origin, { hubSpkiSHA256: fingerprint, cluster: topology(hub("primary", [origin], { endpoints: [target] })) });
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(origin) });
  expect(await selector.isPrimaryCurrentlyReachable()).toBe(true);
  const statusUrl = new URL("/api/cluster/node/status", origin);
  const init = expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) });
  if (pinned) {
    expect(pinnedFetch).toHaveBeenCalledExactlyOnceWith(statusUrl, init, {
      expectedSpkiSHA256: fingerprint, nodeId: "primary", signal: expect.any(AbortSignal),
    });
    expect(plainFetch).not.toHaveBeenCalled();
  } else {
    expect(plainFetch).toHaveBeenCalledExactlyOnceWith(statusUrl, init);
    expect(pinnedFetch).not.toHaveBeenCalled();
  }
});

it("keeps SPKI mismatch off the plain transport and treats it separately from network cooldown", async () => {
  const cooldown = new EndpointCooldownTracker();
  const mismatch = Object.assign(new Error("SPKI fingerprint mismatch"), { code: "kulo_spki_mismatch" });
  await expect(selectBestEndpoint([direct], { cooldown, probe: async () => { throw mismatch; } })).rejects.toBe(mismatch);
  expect(cooldown.isCoolingDown(direct.origin)).toBe(false);
  const plainFetch = vi.fn();
  vi.stubGlobal("fetch", plainFetch);
  pinnedFetch.mockRejectedValue(mismatch);
  const config = profile(direct.origin, { hubSpkiSHA256: pin, hubEndpoints: [direct] });
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(direct.origin) });
  expect(await selector.isPrimaryCurrentlyReachable()).toBe(false);
  expect(pinnedFetch).toHaveBeenCalledOnce();
  expect(plainFetch).not.toHaveBeenCalled();
});

it("checks the paired device and Hub identity when an older Hub only offers its authenticated device view", async () => {
  const config = profile(relay.origin, { hubId: "group", hubEndpoints: [relay, lan], hubSpkiSHA256: pin });
  let id = "group";
  const paths: string[] = [];
  const plainFetch = vi.fn(async (url: URL, init: RequestInit) => {
    paths.push(url.pathname);
    const headers = new Headers(init.headers);
    if (url.pathname === "/api/cluster/node/status") return new Response(null, { status: 404 });
    if (url.pathname === "/_kulo/cluster/status") {
      expect(headers.has("authorization")).toBe(false);
      return new Response(null, { status: 401 });
    }
    expect(headers.get("authorization")).toBe(`Bearer ${config.clientToken}`);
    return Response.json({ role: "joined", currentDeviceId: config.deviceId, hubId: id });
  });
  vi.stubGlobal("fetch", plainFetch);
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(relay.origin) });
  expect((await selector.probeBetterRoute())?.origin).toBe(lan.origin);
  expect(paths).toEqual(["/api/cluster/node/status", "/_kulo/cluster/status", "/api/devices"]);
  id = "other";
  expect(await selector.probeBetterRoute()).toBeUndefined();
});

it("still vetoes a second primary when a legacy paired device view omits the modern identity fields", async () => {
  const config = profile(lan.origin);
  const plainFetch = vi.fn(async (url: URL) => url.pathname === "/api/devices"
    ? Response.json({}) : new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", plainFetch);
  const selector = createPeerEndpointSelector({ config, activeHub: new URL(lan.origin) });
  expect(await selector.isPrimaryCurrentlyReachable()).toBe(true);
  expect(plainFetch).toHaveBeenCalledTimes(3);
});
