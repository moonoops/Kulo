import { describe, expect, it } from "vitest";
import type { DeviceConnectionMode, EnvNodeDescriptor, MobileDevicePlatform } from "@kulo/protocol";
import { buildClusterDeviceViews, type DeviceState, type StoredDevice } from "../packages/hub/src/device-cluster-state.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";

function fixture() {
  const clock = { at: 1_800_000_000_000 };
  const devices = new Map<string, { platform: MobileDevicePlatform; companionDeviceId?: string }>([
    ["phone", { platform: "ios" }], ["other-phone", { platform: "ios" }], ["android", { platform: "android" }],
    ["watch", { platform: "watchos", companionDeviceId: "phone" }],
    ["other-watch", { platform: "watchos", companionDeviceId: "other-phone" }],
    ["solo", { platform: "watchos" }],
  ]);
  const presence = new MobilePresenceRegistry(id => devices.get(id), () => devices.keys(), () => clock.at);
  return { clock, devices, presence };
}

describe("authenticated mobile presence", () => {
  it("counts independent live streams and releases only the closed stream", () => {
    const { presence, clock } = fixture();
    const socket = presence.openConnection("watch", "foreground", "root", "lan");
    const events = presence.openConnection("watch", "background", undefined, "relay");
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: true, visibleTopicId: "root" });
    clock.at += 120_000;
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: false });
    socket.activity();
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: true, connectionMode: "direct-lan" });
    socket.close();
    socket.activity();
    expect(socket.setPresence("foreground", "stale")).toBe(false);
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: false, connectionMode: "direct-relay" });
    events.close();
    events.close();
    expect(presence.view("watch")).toMatchObject({ online: false, connectionMode: undefined, lastSeenAt: clock.at });
    const selecting = presence.openConnection("watch", "foreground", "unfinished choice");
    expect(presence.view("watch")).toMatchObject({ foreground: true, visibleTopicId: undefined });
    selecting.close();
    expect(() => presence.openConnection("desktop")).toThrowError(expect.objectContaining({ status: 403 }));
  });

  it("keeps a 120-second authenticated HTTP lease independent of connection lifetime", () => {
    const { presence, clock } = fixture();
    const events = presence.openConnection("solo");
    presence.recordActivity("solo", "tailscale");
    events.close();
    const start = clock.at;
    expect(presence.view("solo")).toMatchObject({ online: true, foreground: false, connectionMode: "direct-lan" });
    clock.at = start + 119_999;
    expect(presence.isOnline("solo")).toBe(true);
    clock.at++;
    expect(presence.isOnline("solo")).toBe(false);
    presence.recordActivity("solo");
    expect(presence.view("solo")).toMatchObject({ online: true, connectionMode: undefined, foreground: false });
    presence.recordActivity("unpaired", "public");
    expect(presence.view("unpaired")).toBeUndefined();
  });

  it("distinguishes a focused topic from background traffic and the watch's detached confirmation", () => {
    const { presence, clock } = fixture();
    presence.report("watch", { presence: "foreground", visibleTopicId: "a", detachedDirect: true, transportRoute: "relay" });
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: true, visibleTopicId: "a", connectionMode: "direct-relay" });
    clock.at += 14_999;
    presence.recordActivity("watch");
    expect(presence.isActivelyForeground("watch")).toBe(true);
    clock.at++;
    expect(presence.view("watch")).toMatchObject({ foreground: false, visibleTopicId: undefined });
    clock.at += 104_999;
    presence.recordActivity("watch", "lan");
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(true);
    expect(presence.view("watch")?.connectionMode).toBe("direct-relay");
    clock.at++;
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: false, connectionMode: "direct-lan" });
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    expect(presence.isWatchConfirmedDetached("watch", "other-phone")).toBe(false);
  });

  it("scopes sequence watermarks to their source and ignores stale/invalid foreground transitions", () => {
    const { presence, clock } = fixture();
    const ws = presence.openConnection("watch");
    expect(ws.setPresence("background", undefined, 9)).toBe(true);
    expect(ws.setPresence("foreground", "design", 8)).toBe(false);
    expect(presence.isActivelyForeground("watch")).toBe(false);
    expect(presence.setPresence("watch", "foreground", "design", 2)).toBe(true);
    presence.report("watch", { visibleTopicId: null });
    expect(presence.view("watch")).toMatchObject({ foreground: true, visibleTopicId: undefined });
    expect(presence.setPresence("watch", "background", undefined, 3)).toBe(true);
    expect(presence.setPresence("watch", "foreground", "design", 3)).toBe(false);
    expect(presence.isActivelyForeground("watch")).toBe(false);
    expect(ws.setPresence("foreground", "other", 10)).toBe(true);
    ws.close();
    expect(presence.isActivelyForeground("watch")).toBe(false);
    expect(() => presence.setPresence("watch", "hidden")).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    expect(() => presence.setPresence("watch", "foreground", "a/b")).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    expect(() => presence.setPresence("watch", "foreground", "a", -1)).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    clock.at += 120_000;
    expect(presence.setPresence("watch", "foreground", "new-session", 0)).toBe(true);
    expect(presence.view("watch")?.visibleTopicId).toBe("new-session");
  });

  it.each([
    ["lan", "direct-lan"], ["tailscale", "direct-lan"], ["public", "direct-public"], ["relay", "direct-relay"],
  ] as const)("maps %s to %s and prefers the route the client explicitly reported", (route, mode) => {
    const { presence } = fixture();
    presence.report("solo", { transportRoute: route }, "relay");
    presence.recordActivity("solo", "relay");
    expect(presence.view("solo")?.connectionMode).toBe(mode);
  });
});

describe("authoritative iPhone/Watch link reports", () => {
  it("accepts reachable reports only for the reporting iPhone's own Watch", () => {
    const { presence } = fixture();
    const report = { watchLinkState: { watchDeviceId: "watch", reachable: true }, topicReadAt: { project: 12 } };
    for (const id of ["other-phone", "android", "solo", "watch"]) {
      expect(() => presence.report(id, report)).toThrowError(expect.objectContaining({ status: 403 }));
      expect(presence.view(id)).toBeUndefined();
      expect(presence.readCursors(id)).toEqual({});
    }
    expect(() => presence.report("phone", { watchLinkState: { watchDeviceId: "solo", reachable: true } })).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() => presence.report("phone", { detachedDirect: true })).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() => presence.report("phone", { companionLink: { phoneReachable: true } })).toThrowError(expect.objectContaining({ status: 403 }));
    expect(() => presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: "yes" } })).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    expect(() => presence.report("watch", { detachedDirect: true, companionLink: { phoneReachable: true } })).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    expect(() => presence.report("watch", { companionDeviceId: "other-phone" })).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    presence.report("phone", report);
    expect(presence.view("watch")).toMatchObject({ online: true, foreground: false, connectionMode: "companion-relay" });
    expect(presence.isOnline("solo")).toBe(false);
    expect(presence.isOnline("other-watch")).toBe(false);
  });

  it("never treats a missing Watch app, an unpaired watch, or an unreachable watch as a detached confirmation", () => {
    const { presence, clock } = fixture();
    for (const flags of [{ paired: false }, { appInstalled: false }, { reachable: false }]) {
      presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true, paired: true, appInstalled: true } });
      expect(presence.isOnline("watch")).toBe(true);
      clock.at++;
      presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true, ...flags } });
      expect(presence.isOnline("watch")).toBe(false);
      expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
      clock.at++;
    }
  });

  it("ignores delayed and replayed snapshots and immediately honors a fresh relink from either side", () => {
    const { presence, clock } = fixture();
    const stamp = clock.at;
    const reachable = (updatedAt: number) => presence.report("phone", {
      watchLinkState: { watchDeviceId: "watch", reachable: true, paired: true, appInstalled: true, updatedAt },
    });
    reachable(stamp);
    clock.at += 200;
    presence.report("watch", { detachedDirect: true, transportRoute: "public", companionLink: { phoneReachable: false } });
    expect(presence.view("watch")?.connectionMode).toBe("direct-public");
    reachable(stamp);
    reachable(stamp + 100);
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(true);
    clock.at++;
    reachable(clock.at);
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    expect(presence.view("watch")?.connectionMode).toBe("companion-relay");
    presence.recordActivity("watch", "public");
    expect(presence.view("watch")?.connectionMode).toBe("companion-relay");
    clock.at++;
    presence.report("watch", { detachedDirect: true });
    presence.report("watch", { detachedDirect: false });
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    presence.report("watch", { detachedDirect: true });
    presence.report("watch", { companionLink: { phoneReachable: true } });
    expect(presence.view("watch")?.connectionMode).toBe("companion-relay");
    presence.report("watch", { detachedDirect: true });
    presence.report("phone", { detachedDirect: false });
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
  });

  it("expires phone observations on observation time, independent of subsequent phone traffic or replay", () => {
    const { presence, clock } = fixture();
    const report = (updatedAt: number) => presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true, updatedAt } });
    report(clock.at - 120_000);
    report(clock.at + 1_000_000);
    expect(presence.isOnline("watch")).toBe(false);
    const observedAt = clock.at - 119_900;
    report(observedAt);
    expect(presence.view("watch")).toMatchObject({ online: true, connectionMode: "companion-relay", lastSeenAt: observedAt });
    clock.at += 99;
    report(observedAt);
    presence.recordActivity("phone", "lan");
    expect(presence.isOnline("watch")).toBe(true);
    clock.at++;
    expect(presence.isOnline("watch")).toBe(false);
    expect(presence.isOnline("phone")).toBe(true);
    presence.reset();
    presence.report("watch", { detachedDirect: true, transportRoute: "relay" });
    report(observedAt);
    report(clock.at - 10);
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(true);
    expect(presence.view("watch")?.connectionMode).toBe("direct-relay");
  });

  it("requires a target when an iPhone has multiple watches", () => {
    const { presence, devices } = fixture();
    devices.set("second-watch", { platform: "watchos", companionDeviceId: "phone" });
    presence.report("watch", { detachedDirect: true });
    presence.report("second-watch", { detachedDirect: true });
    expect(() => presence.report("phone", { detachedDirect: false })).toThrowError(expect.objectContaining({ code: "mobile_companion_ambiguous" }));
    presence.report("phone", { detachedDirect: false, watchLinkState: { watchDeviceId: "watch", reachable: true } });
    expect(presence.isWatchConfirmedDetached("watch", "phone")).toBe(false);
    expect(presence.isWatchConfirmedDetached("second-watch", "phone")).toBe(true);
  });
});

describe("companion read cursors and revocation", () => {
  it("merges monotonic topic reads only within the authenticated group and notifies on actual changes", () => {
    const { presence, devices } = fixture();
    devices.set("second-watch", { platform: "watchos", companionDeviceId: "phone" });
    const first = presence.report("watch", { topicReadAt: { a: 10, b: 30 } });
    expect(first).toMatchObject({ ok: true, topicReadAt: { a: 10, b: 30 }, advancedTopicIds: ["a", "b"] });
    expect(first.readCursorDeviceIds.sort()).toEqual(["phone", "second-watch", "watch"]);
    const next = presence.report("phone", { topicReadAt: { a: 5, b: 31 } });
    expect(next).toMatchObject({ topicReadAt: { a: 10, b: 31 }, advancedTopicIds: ["b"] });
    expect(presence.report("second-watch", { topicReadAt: { a: 10, b: 29 } })).toMatchObject({ advancedTopicIds: [], readCursorDeviceIds: [] });
    next.topicReadAt.a = 1000;
    expect(presence.topicReadAt("phone", "a")).toBe(10);
    expect(presence.readCursors("second-watch")).toEqual({ a: 10, b: 31 });
    expect(presence.sharesCompanionGroup("watch", "second-watch")).toBe(true);
    expect(presence.sharesCompanionGroup("phone", "phone")).toBe(false);
    for (const id of ["other-phone", "other-watch", "android", "solo", "unknown"]) {
      expect(presence.readCursors(id)).toEqual({});
      expect(presence.sharesCompanionGroup("phone", id)).toBe(false);
    }
    expect(presence.report("solo", { topicReadAt: { a: 1 } }).readCursorDeviceIds).toEqual(["solo"]);
  });

  it("ignores future cursors on every retry while accepting valid reads and online state", () => {
    const { presence, clock } = fixture();
    const firstRead = clock.at - 100;
    const incorrectPhoneClock = clock.at + 86_400_000;
    presence.report("watch", { topicReadAt: { root: firstRead } });
    const result = presence.report("phone", {
      presence: "foreground", topicReadAt: { root: incorrectPhoneClock, other: clock.at },
    });
    expect(result.topicReadAt).toEqual({ root: firstRead, other: clock.at });
    expect(result.advancedTopicIds).toEqual(["other"]);
    expect(presence.isActivelyForeground("phone")).toBe(true);
    clock.at += 60_000;
    expect(presence.report("phone", { topicReadAt: { root: incorrectPhoneClock } })).toMatchObject({
      advancedTopicIds: [], readCursorDeviceIds: [],
    });
    expect(presence.topicReadAt("watch", "root")).toBe(firstRead);
    expect(presence.report("phone", { topicReadAt: { root: clock.at } }).advancedTopicIds).toEqual(["root"]);
  });

  it("bounds cumulative cursor storage and rejects invalid snapshots before mutating presence", () => {
    const { presence } = fixture();
    const initial = Object.fromEntries(Array.from({ length: 500 }, (_, n) => [`topic-${n}`, n + 2]));
    expect(() => presence.report("watch", { topicReadAt: { ...initial, another: 1 } })).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    expect(() => presence.report("watch", { topicReadAt: { "invalid/id": 20 } })).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    expect(() => presence.report("watch", { topicReadAt: { a: -5 } })).toThrowError(expect.objectContaining({ code: "invalid_presence" }));
    expect(presence.isOnline("watch")).toBe(false);
    presence.report("watch", { topicReadAt: initial });
    expect(presence.report("phone", { topicReadAt: { tooOld: 1 } }).advancedTopicIds).toEqual([]);
    const fresh = presence.report("phone", { topicReadAt: { recent: 1000 } });
    expect(Object.keys(fresh.topicReadAt)).toHaveLength(500);
    expect(fresh.topicReadAt["topic-0"]).toBeUndefined();
    expect(fresh.advancedTopicIds).toEqual(["recent"]);
  });

  it("cuts off removed identities and old stream handles across disable/enable", () => {
    const { presence, devices } = fixture();
    const stream = presence.openConnection("phone");
    presence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true }, topicReadAt: { a: 1 } });
    devices.delete("phone");
    presence.remove("phone");
    expect(presence.isOnline("watch")).toBe(false);
    expect(presence.readCursors("watch")).toEqual({});
    expect(stream.setPresence("foreground")).toBe(false);
    expect(() => presence.report("phone", { presence: "foreground" })).toThrowError(expect.objectContaining({ status: 403 }));
    const watchStream = presence.openConnection("watch", "foreground", "a");
    presence.report("watch", { topicReadAt: { a: 5 } });
    presence.reset();
    watchStream.activity();
    expect(watchStream.setPresence("foreground")).toBe(false);
    expect(presence.isOnline("watch")).toBe(false);
    expect(presence.readCursors("watch")).toEqual({});
  });
});

it("projects the independent Watch into the public device view and preserves Env-backed online status", () => {
  const { presence, clock } = fixture();
  function device(id: string, platform: MobileDevicePlatform): StoredDevice {
    return {
      id, name: id, pairedAt: 1, rootDir: "", kind: "reverse-ws", envToken: "test-env", clientToken: "test-client",
      mobile: { invitationId: id, installationHash: id, platform },
    };
  }
  const state: DeviceState = { version: 1, hubId: "hub", enabled: true, devices: [
    { ...device("watch", "watchos"), companionDeviceId: "phone", lastSeenAt: 10 }, device("phone", "ios"),
  ] };
  const env: EnvNodeDescriptor = { id: "phone", name: "phone", kind: "reverse-ws", executionKind: "native-device", online: true,
    platform: "ios", arch: "arm64", capabilities: [], rootDir: "", connectedAt: 2, lastSeenAt: 20 };
  const view = () => buildClusterDeviceViews(state, [env], { id: "local", name: "Hub", rootDir: "" }, "local", new Map(), presence);
  expect(view().find(d => d.id === "watch")).toMatchObject({ deviceKind: "watchos", status: "offline", companionDeviceId: "phone" });
  presence.report("watch", { detachedDirect: true, transportRoute: "public" });
  expect(view().find(d => d.id === "watch")).toMatchObject({ status: "online", lastSeenAt: clock.at, warmStandbyCapable: false,
    publicRelayCapable: false, connectionMode: "direct-public" satisfies DeviceConnectionMode });
  clock.at += 120_000;
  const expired = view();
  expect(expired.find(d => d.id === "watch")).not.toHaveProperty("connectionMode");
  expect(expired.find(d => d.id === "watch")?.status).toBe("offline");
  expect(expired.find(d => d.id === "phone")?.status).toBe("online");
});
