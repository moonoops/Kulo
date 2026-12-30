import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPeerEndpointSelector, type PeerRouteTarget } from "../packages/env/src/endpoint-selector.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";

const relay: PeerRouteTarget = { route: "relay", origin: "https://gateway.example", relayNodeId: "gw", priority: 3 };
const tail: PeerRouteTarget = { route: "tailscale", origin: "https://100.66.1.2:7789", priority: 4 };
const second = { ...relay, origin: "https://second.example", relayNodeId: "other" };
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function setup(active = relay, routes = [relay, tail]) {
  const config = makePeerConfig({ hubUrl: active.origin, deviceId: "peer", hubSpkiSHA256: "a".repeat(64), hubEndpoints: routes });
  const peer = { activeHub: new URL(active.origin), config };
  const times = new Map<string, number | Error>([[relay.origin, 1400], [tail.origin, 200]]);
  const starts: [string, number][] = [];
  const selector = createPeerEndpointSelector(peer, { now: Date.now, probe: (target, signal) => {
    starts.push([target.origin, Date.now()]);
    const ms = times.get(target.origin);
    if (ms === undefined || ms instanceof Error) return Promise.reject(ms ?? new Error("down"));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  } });
  const check = async (wait = 60_000) => {
    await tick(wait);
    const pending = selector.probeBetterRoute();
    await tick(5_100);
    return (await pending)?.origin;
  };
  return { selector, times, starts, check, peer };
}

describe("latency-aware remote route selection", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => vi.useRealTimers());

  it.each([relay, tail])("races both paths at the same time and keeps the faster $route", async (fast) => {
    const { selector, starts, times, check } = setup(fast);
    times.set(relay.origin, 230);
    times.set(tail.origin, 230);
    times.set(fast.origin, 140);
    const first = selector.selectPrimaryRoute();
    await tick(400);
    expect((await first).origin).toBe(fast.origin);
    expect(starts).toEqual([[relay.origin, 0], [tail.origin, 0]]);
    for (let i = 0; i < 4; i++) expect(await check()).toBeUndefined();
    expect(starts).toHaveLength(10);
  });

  it.each([[relay, tail], [tail, relay]])("requires three significant wins against $route before moving", async (active, alt) => {
    const { times, check } = setup(active);
    times.set(active.origin, 1500);
    times.set(alt.origin, 200);
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    times.set(alt.origin, 1200); // 300 ms, but only 20% better
    expect(await check()).toBeUndefined();
    times.set(active.origin, 100);
    times.set(alt.origin, 60); // 40% better, but only 40 ms
    for (let i = 0; i < 3; i++) expect(await check()).toBeUndefined();
    times.set(active.origin, 200);
    times.set(alt.origin, 150);
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    expect(await check()).toBe(alt.origin);
  });

  it("does not combine different winners, failed samples, stale measurements or network generations", async () => {
    const { times, check, selector } = setup(tail, [tail, relay, second]);
    times.set(tail.origin, 900);
    times.set(relay.origin, 100);
    times.set(second.origin, 150);
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    times.set(relay.origin, 300);
    expect(await check()).toBeUndefined();
    times.set(second.origin, new Error("down"));
    times.set(relay.origin, new Error("down"));
    expect(await check()).toBeUndefined();
    times.set(second.origin, 150);
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    expect(await check(180_000)).toBeUndefined();
    expect(await check()).toBeUndefined();
    await tick(60_000);
    const pending = selector.probeBetterRoute();
    await tick(200);
    selector.networkChanged();
    await tick(1_000);
    expect(await pending).toBeUndefined();
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    expect(await check()).toBe(second.origin);
  });

  it("protects a newly installed path but allows immediate reconnect on failure", async () => {
    const { times, selector, check, starts } = setup();
    expect(await check(0)).toBeUndefined();
    expect(starts).toHaveLength(0);
    selector.cooldown.recordFailure(relay.origin);
    const pending = selector.selectPrimaryRoute();
    await tick(400);
    expect((await pending).origin).toBe(tail.origin);
    times.set(tail.origin, new Error("down"));
    selector.networkChanged();
    const fallback = selector.selectPrimaryRoute();
    await tick(1600);
    expect((await fallback).origin).toBe(relay.origin);
  });

  it("recovers after sustained baseline timeouts but never treats an identity error as a speed advantage", async () => {
    const { times, check } = setup();
    times.set(relay.origin, Object.assign(new Error("identity"), { code: "kulo_hub_identity_mismatch" }));
    for (let i = 0; i < 3; i++) expect(await check()).toBeUndefined();
    times.set(relay.origin, 8_000);
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    expect(await check()).toBe(tail.origin);
  });

  it("does not count bursts or reuse measurements after a new registration", async () => {
    const { selector, check, starts } = setup();
    expect(await check()).toBeUndefined();
    expect(await check(0)).toBeUndefined();
    expect(starts).toHaveLength(2);
    expect(await check()).toBeUndefined();
    selector.routeInstalled();
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    expect(await check()).toBe(tail.origin);
  });

  it.each(["pin", "relay", "withdrawal"])("discards a pending win after a %s change", async (change) => {
    const { selector, peer, check } = setup();
    expect(await check()).toBeUndefined();
    expect(await check()).toBeUndefined();
    await tick(60_000);
    const pending = selector.probeBetterRoute();
    await tick(400); // Tailscale has already replied. The relay is still in flight.
    if (change === "pin") peer.config.hubSpkiSHA256 = "b".repeat(64);
    if (change === "relay") peer.config.hubEndpoints = [{ ...relay, relayNodeId: "different" }, tail];
    if (change === "withdrawal") peer.config.hubEndpoints = [relay];
    await tick(1_500);
    expect(await pending).toBeUndefined();
    peer.config.hubSpkiSHA256 = "a".repeat(64);
    peer.config.hubEndpoints = [relay, tail];
    expect(await check()).toBeUndefined();
  });

  it("does not start a new plaintext route comparison from a pinned relay or probe a self relay", async () => {
    for (const { check, starts } of [setup(relay, [relay, { ...tail, origin: "http://100.66.1.2" }]),
      setup(tail, [tail, { ...relay, relayNodeId: "peer" }])]) {
      expect(await check()).toBeUndefined();
      expect(starts).toEqual([]);
    }
  });
});
