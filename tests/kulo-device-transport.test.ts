import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { ConnectorTransports } from "../packages/hub/src/http/connector-transport.js";
import { MobilePresenceRegistry, MOBILE_PRESENCE_LEASE_MS } from "../packages/hub/src/mobile-presence.js";

function fixture() {
  let now = 1000000;
  const devices = {
    phone: { platform: "ios" }, other: { platform: "ios" }, android: { platform: "android" },
    watch: { platform: "watchos", companionDeviceId: "phone" },
  } as const;
  const reg = new MobilePresenceRegistry((id) => devices[id as keyof typeof devices], () => Object.keys(devices), () => now);
  return { reg, tick: (delta = 1) => now += delta };
}

describe("current device transport observations", () => {
  it.each(["lan", "tailscale", "public", "p2p", "relay"] as const)("keeps %s independent of client route hints", (transportRoute) => {
    const { reg, tick } = fixture();
    reg.observePresence("phone", { transportRoute: "public" });
    expect(reg.view("phone")?.transportRoute).toBeUndefined();
    tick();
    reg.observePresence("phone", { transportRoute: "lan" }, { transportRoute });
    expect(reg.view("phone")).toMatchObject({ online: true, transportRoute });
    tick(MOBILE_PRESENCE_LEASE_MS);
    expect(reg.view("phone")?.online).toBe(false);
    expect(reg.view("phone")?.transportRoute).toBeUndefined();
  });

  it("does not promote a legacy connector endpoint to an observed device path", () => {
    const { reg, tick } = fixture();
    const socket = reg.openConnection("watch", "foreground", undefined, { legacyRoute: "relay" });
    expect(reg.view("watch")?.connectionMode).toBe("direct-relay");
    expect(reg.view("watch")).not.toHaveProperty("legacyRoute");
    expect(reg.view("watch")).not.toHaveProperty("transportRoute");
    tick(); reg.recordActivity("watch", { legacyRoute: "tailscale" });
    expect(reg.view("watch")?.connectionMode).toBe("direct-lan");
    expect(reg.view("watch")).not.toHaveProperty("transportRoute");
    socket.close();
  });

  it("changes transport when a different authenticated channel becomes active or closes", () => {
    const { reg, tick } = fixture();
    const ws = reg.openConnection("android", "foreground", undefined, { transportRoute: "p2p", p2pPath: "turn" });
    expect(reg.view("android")).toMatchObject({ transportRoute: "p2p", p2pPath: "turn" });
    tick();
    reg.recordActivity("android", { transportRoute: "relay", relayNodeId: "vps" });
    expect(reg.view("android")).toMatchObject({ transportRoute: "relay", relayNodeId: "vps" });
    expect(reg.view("android")?.p2pPath).toBeUndefined();
    tick(); ws.activity();
    expect(reg.view("android")?.relayNodeId).toBeUndefined();
    ws.close();
    expect(reg.view("android")?.relayNodeId).toBe("vps");
    tick(); reg.recordActivity("android", {});
    expect(reg.view("android")?.transportRoute).toBeUndefined();
  });

  it("requires a real transfer from the bound phone and clears that hop on detach or expiry", () => {
    const { reg, tick } = fixture();
    const link = { watchDeviceId: "watch", reachable: true };
    reg.observePresence("phone", { watchLinkState: link }, "tailscale");
    expect(reg.view("watch")?.viaCompanion).toBeUndefined();
    expect(reg.view("watch")?.transportRoute).toBeUndefined();
    const active = { ...link, relayActive: true, deviceInfo: { model: "Watch7,5", release: "26.2" } };
    tick(); reg.observePresence("phone", { watchLinkState: active }, "tailscale");
    expect(reg.view("watch")).toMatchObject({ online: true, viaCompanion: true, deviceInfo: active.deviceInfo });
    tick(); reg.observePresence("watch", { detachedDirect: true }, { transportRoute: "p2p", p2pPath: "direct" });
    expect(reg.view("watch")?.viaCompanion).toBeUndefined();
    expect(reg.view("watch")).toMatchObject({ transportRoute: "p2p", p2pPath: "direct" });
    tick(); reg.observePresence("phone", { watchLinkState: active });
    expect(reg.view("watch")?.viaCompanion).toBe(true);
    tick(MOBILE_PRESENCE_LEASE_MS);
    expect(reg.view("watch")?.viaCompanion).toBeUndefined();
    expect(reg.view("watch")?.online).toBe(false);
  });

  it("rejects reports by another phone and malformed or unauthorized identity fields", () => {
    const { reg } = fixture();
    const state = { watchDeviceId: "watch", reachable: true, relayActive: true, deviceInfo: { model: "Watch7,5" } };
    expect(() => reg.observePresence("other", { watchLinkState: state })).toThrow();
    expect(() => reg.observePresence("phone", { deviceInfo: state.deviceInfo })).toThrow();
    for (const deviceInfo of [{ model: "bad\nvalue" }, { model: "\u202eFake" }, { ips: ["192.0.2.1"] }]) {
      expect(() => reg.observePresence("phone", { watchLinkState: { ...state, deviceInfo } })).toThrow();
    }
    expect(reg.view("watch")).toBeUndefined();
  });

  it("confirms an unresolved relay once, ignoring conflicts, closed sockets and superseded source tuples", () => {
    const tracker = new ConnectorTransports(), confirmed: string[] = [];
    const source = { address: "fd00::9", port: 41000 };
    const watch = (label: string) => {
      const ws = new EventEmitter() as WebSocket;
      tracker.watchRelay(ws, { "x-kulo-connector-route": "unknown", "x-kulo-connector-source-ip": source.address,
        "x-kulo-connector-source-port": String(source.port) }, (m) => confirmed.push(`${label}:${m.relayNodeId}`));
      return ws;
    };
    watch("closed").emit("close");
    tracker.confirmRelays([source], () => "gateway");
    const old = watch("old");
    watch("new");
    old.emit("close");
    tracker.confirmRelays([{ ...source, address: "fd00::8" }], () => "other");
    tracker.confirmRelays([source], () => undefined);
    expect(confirmed).toEqual([]);
    tracker.confirmRelays([source], () => "gateway");
    tracker.confirmRelays([source], () => "replacement");
    expect(confirmed).toEqual(["new:gateway"]);
  });

  it("only accepts P2P path evidence for P2P streams and ties forwarded sockets to their lifetimes", () => {
    const tracker = new ConnectorTransports();
    const read = (route: string, path?: string, turnPolicy?: string) => tracker.read({ "x-kulo-connector-route": route,
      "x-kulo-connector-source-ip": "127.0.0.1", "x-kulo-connector-source-port": "41000", "x-kulo-connector-p2p-path": path,
      ...(turnPolicy !== undefined ? { "x-kulo-connector-turn-policy": turnPolicy } : {}) }, () => undefined);
    expect(read("p2p", "turn")).toEqual({ transportRoute: "p2p", p2pPath: "turn" });
    expect(read("p2p", "turn", "normal")).toEqual({ transportRoute: "p2p", p2pPath: "turn", turnPolicyMode: "normal" });
    expect(read("p2p", "turn", "text_only")).toEqual({ transportRoute: "p2p", p2pPath: "turn", turnPolicyMode: "text_only" });
    expect(read("p2p", "turn", "invalid")).toEqual({ transportRoute: "p2p", p2pPath: "turn" });
    expect(read("p2p", "direct", "text_only")).toEqual({ transportRoute: "p2p", p2pPath: "direct" });
    expect(read("p2p", "direct")).toEqual({ transportRoute: "p2p", p2pPath: "direct" });
    expect(read("p2p", "other")).toEqual({ transportRoute: "p2p" });
    expect(read("lan", "direct")).toEqual({ transportRoute: "lan" });
    expect(read("loopback")).toEqual({});
    const socket = () => Object.assign(new EventEmitter(), { localPort: 41000 }) as Socket;
    const first = socket(), second = socket();
    tracker.track(first);
    expect(read("loopback")).toEqual({ transportRoute: "public" });
    tracker.track(second, "server");
    first.emit("close");
    expect(read("loopback")).toEqual({ transportRoute: "relay", relayNodeId: "server" });
    second.emit("close");
    expect(read("loopback")).toEqual({});
  });
});
