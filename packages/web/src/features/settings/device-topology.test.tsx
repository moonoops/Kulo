import type { ClusterFailoverCandidate, DeviceInterconnectionView, DeviceSystemInfo, InterconnectedDevice } from "@kulo/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { makeDevice, makeDeviceView } from "../../../test/helpers/fixtures";

const dom = createDomHarness();
const { click, mount, named, q, qa } = dom;
let DeviceTopology: typeof import("./device-topology").DeviceTopology;
let model: typeof import("./device-topology-model");
beforeAll(async () => {
  await dom.setup();
  ({ DeviceTopology } = await import("./device-topology"));
  model = await import("./device-topology-model");
});
afterEach(async () => dom.cleanup());
afterAll(() => dom.teardown());

const info: DeviceSystemInfo = { platform: "darwin", model: "MacBook Pro", formFactor: "laptop", osVersion: "macOS 26.2", release: "25.2.0",
  hostname: "", arch: "arm64", cpu: "Apple M5", memoryBytes: 16 * 1024 ** 3, ips: ["192.0.2.7", "2001:db8::1", "192.0.2.7"] };
const host = makeDevice({ id: "host", name: "Host", info, clusterRole: "primary" });
const peer = (id: string, props: Partial<InterconnectedDevice> = {}) => makeDevice({ name: id, id, kind: "reverse-ws", ...props });
const standby = peer("Mini", { clusterRole: "standby", transportRoute: "lan", syncStatus: { state: "synced", syncedGeneration: 4, syncedAt: 1771234000000 } });
const relay = peer("VPS", { kind: "ssh", transportRoute: "public", publicRelayCapable: true });
const phone = peer("iPhone", { deviceKind: "ios", transportRoute: "tailscale" });
const watch = peer("Watch", { deviceKind: "watchos", companionDeviceId: phone.id, viaCompanion: true, lastSeenAt: 1771234000000,
  info: { platform: "watchOS", cpu: "Watch7,5", model: "Watch7,5", release: "26.2", arch: "", hostname: "", memoryBytes: 0, ips: [] } });
const show = (view: DeviceInterconnectionView, onAction = vi.fn(), onPromote = vi.fn()) =>
  mount(<DeviceTopology view={view} busy={false} onAction={onAction} onPromote={onPromote} failover={view.failoverOffer} />);
const details = () => named("设备详情", '[role="region"]');
const edges = () => qa(".kulo-topology-edge").map((e) => e.textContent);

describe("device topology", () => {
  it("shows one compact inspector and preserves IP grouping, deduplication, copying and hostname-independent model", async () => {
    await show(makeDeviceView([host], { enabled: false }));
    expect(qa('[role="listitem"]')).toHaveLength(0);
    expect(details().textContent).toContain("MacBook Pro");
    expect(details().textContent).toContain("macOS 26.2");
    expect(details().textContent).not.toContain("25.2.0");
    expect(details().textContent).toContain("16 GB");
    expect(qa(".kulo-device-specs dt", details()).map((e) => e.textContent)[0]).toBe("最后在线");
    expect(qa('[aria-label="常用 IP 地址"]', details())).toHaveLength(0);
    const ipBtn = named("查看Host的全部 2 个 IP 地址");
    expect(ipBtn.textContent).toContain("192.0.2.7");
    expect(ipBtn.textContent).toContain("+1");
    await click("查看Host的全部 2 个 IP 地址");
    expect(q('[role="dialog"]').textContent).toContain("IPv6");
    await click("复制 192.0.2.7");
    expect(dom.clipboardWrites).toEqual(["192.0.2.7"]);
    await show(makeDeviceView([{ ...host, info: { ...info, ips: ["198.51.100.42"] } }], { enabled: false }));
    expect(details().textContent).toContain("198.51.100.42");
    await click("复制 198.51.100.42");
    expect(dom.clipboardWrites).toEqual(["192.0.2.7", "198.51.100.42"]);
  });

  it("keeps the selected Watch across reroutes, detaches and expiry, without inferring via pairing", async () => {
    const devices = [host, phone, watch, standby];
    await show(makeDeviceView(devices));
    expect(edges()).toEqual(["局域网直连已完成", "Tailscale", "经 iPhone 中继"]);
    expect(qa('[role="listitem"]')).toHaveLength(4);
    await click("查看Watch详情");
    expect(details().textContent).toContain("watchOS 26.2");
    expect(details().textContent).toContain("Apple Watch Ultra 2 (49mm)");
    expect(q('[title="Watch7,5"]', details()).textContent).toContain("Ultra 2");
    expect(details().textContent).not.toContain("处理器");
    const fullTimeRe = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC[+-]\d{2}:\d{2}$/;
    const nowMs = Date.now();
    expect(model.deviceTime(nowMs)).toMatch(fullTimeRe);
    expect(model.deviceTime(watch.lastSeenAt)).toMatch(fullTimeRe);
    expect(model.deviceTime(nowMs, true)).toMatch(/^\d{2}:\d{2}$/);
    expect(details().textContent).toContain(model.deviceTime(watch.lastSeenAt));
    expect(qa("ol li", details()).map((e) => e.textContent)).toEqual(["Host", "iPhone", "Watch"]);
    expect(qa('.kulo-topology-branch[data-active="true"]')).toHaveLength(2);
    const direct = { ...watch, viaCompanion: undefined, connectionMode: "companion-relay" as const, transportRoute: "p2p" as const, p2pPath: "direct" as const };
    await show(makeDeviceView([host, phone, direct]));
    expect(edges()).toEqual(["Tailscale", "P2P 直连"]);
    expect(details().textContent).toContain("关联 iPhone");
    expect(qa("ol", details())).toHaveLength(0);

    // Watch online solely via nearby companion link (no direct route and no recent relayActive transfer)
    // must nest under its online iPhone instead of dangling directly under Hub with "路径未知".
    const nearbyCompanionOnly = { ...watch, viaCompanion: undefined, connectionMode: "companion-relay" as const, transportRoute: undefined, ipFamily: "ipv4" as const };
    await show(makeDeviceView([host, { ...phone, ipFamily: "ipv4" as const }, nearbyCompanionOnly]));
    expect(edges()).toEqual(["TailscaleIPv4", "经 iPhone 中继"]);
    await click("查看Watch详情");
    expect(details().textContent).toContain("经 iPhone 中继");
    expect(details().textContent).not.toContain("路径未知");
    expect(qa("ol li", details()).map((li) => [li.querySelector("span")?.textContent, li.querySelector(".kulo-topology-ip-badge")?.textContent ?? null])).toEqual([
      ["Host", null],
      ["iPhone", "IPv4"],
      ["Watch", null],
    ]);

    await show(makeDeviceView([host, phone, { ...direct, status: "offline" }]));
    expect(edges()).toEqual(["Tailscale", "已断开"]);
    expect(details().textContent).toContain("离线");
    expect(details().textContent).not.toContain("P2P");
    await show(makeDeviceView([host, phone]));
    expect(details().textContent).toContain("MacBook Pro");
  });

  it("distinguishes a real relay hop, TURN, unknown P2P, unreported paths and pending devices", async () => {
    const relayedPhone = { ...phone, transportRoute: "relay" as const, relayNodeId: relay.id };
    const view = makeDeviceView([host, watch, relayedPhone, relay, peer("T", { transportRoute: "p2p", p2pPath: "turn" }),
      peer("Q", { transportRoute: "p2p" }), peer("X", { info, connectionMode: "direct-lan" }), peer("P", { status: "pending" })]);
    await show(view);
    expect(edges()).toEqual(["公网直连", "公网中继", "经 iPhone 中继", "TURN 中继", "P2P", "路径未知", "等待接入"]);
    await click("查看Watch详情");
    expect(qa("ol li", details()).map((e) => e.textContent)).toEqual(["Host", "VPS", "iPhone", "Watch"]);
    await show(makeDeviceView([host, relayedPhone, { ...relay, status: "offline" }]));
    await click("查看iPhone详情");
    expect(qa("ol", details())).toHaveLength(0);
    expect(details().textContent).not.toContain("VPS");
    expect(model.systemName(peer("Pad", { info: { ...info, platform: "ios", formFactor: "tablet", release: "26.1", osVersion: undefined } }))).toBe("iPadOS 26.1");
    expect(model.systemName(peer("Legacy", { info: { ...info, osVersion: undefined } }))).toBe("macOS");
  });

  it("uses exact identifiers only and avoids presenting a remote browser as the host", () => {
    const ios = (code: string) => ({ ...phone, info: { ...info, platform: "ios", model: code } });
    expect(model.hardwareModel(ios("iPhone17,1"))?.label).toBe("iPhone 16 Pro");
    expect(model.hardwareModel(ios("iPhone100,1"))?.label).toBe("iPhone100,1");
    expect(model.hardwareModel(ios("iPad14,9"))?.label).toBe("iPad Air 11-inch (M2)");
    expect(model.hardwareModel(ios("Watch7,5"))?.label).toBe("Watch7,5");
    expect(model.hardwareModel({ ...host, name: "iPhone17,1", info: undefined })).toBeUndefined();
    expect(model.nodeRole(host, makeDeviceView([host], { currentDeviceKnown: false }))).toBe("主机");
  });

  it("preserves standby roles, synchronization, role changes and ability to promote after host failure", async () => {
    const action = vi.fn(), promote = vi.fn();
    await show(makeDeviceView([host, standby, phone]), action);
    expect(named(standby.name, '[role="listitem"]').textContent).toContain("备用主机");
    await click("查看Mini详情");
    expect(details().textContent).toContain("已完成");
    expect(details().textContent).toContain(model.deviceTime(standby.syncStatus!.syncedAt));
    await click("Mini操作");
    await click("切换为主机", '[role="menuitem"]');
    expect(action).toHaveBeenCalledWith(standby, "handover");
    const candidate: ClusterFailoverCandidate = { nodeId: standby.id, name: standby.name, urls: [], reachable: true, canPromote: true, isSelf: true };
    await show(makeDeviceView([{ ...host, status: "offline" }, standby], { role: "joined", currentDeviceId: standby.id,
      hubError: "主机离线", failoverOffer: { offlinePrimaryName: host.name, offlinePrimaryNodeId: host.id, offlineSince: 1, candidates: [candidate] } }), action, promote);
    expect(edges()).toEqual(["主机不可达"]);
    await click("切为主机");
    expect(promote).toHaveBeenCalledWith(candidate);
    await show(makeDeviceView([host, standby, phone], { enabled: false, canManageHub: false, canManagePublicAccess: false, canManageStandby: false }));
    expect(qa(".kulo-topology-lines")).toHaveLength(0);
    expect(qa('[role="listitem"]')).toHaveLength(2);
    expect(qa("button", details())).toHaveLength(0);
  });

  it("keeps standby sync on its own branch while it also relays a phone", async () => {
    const current = { ...standby, transportRoute: "tailscale" as const, publicRelayCapable: true };
    const relayed = { ...phone, transportRoute: "relay" as const, relayNodeId: current.id };
    const render = (syncStatus: InterconnectedDevice["syncStatus"]) => show(makeDeviceView(
      [host, { ...current, syncStatus }, relayed, watch, peer("Other", { transportRoute: "lan" })],
      { currentDeviceId: current.id },
    ));
    await render({ state: "pending" });
    expect(edges()).toEqual(["Tailscale同步中", "公网中继", "经 iPhone 中继", "局域网直连"]);
    expect(qa(".kulo-topology-branch[data-sync]")).toHaveLength(1);
    expect(qa(".kulo-topology-lines path").filter((p) => (p.getAttribute("d")?.match(/M/g)?.length ?? 0) > 1)).toHaveLength(1);
    const increment = { state: "syncing", syncedGeneration: 4, syncedAt: 1771234000000, latestGeneration: 5, pendingUploadFiles: 3 } as const;
    for (const status of [{ ...increment, canPromote: true }, increment, { ...increment, state: "synced" as const }]) {
      await render(status);
      expect(edges()[0]).toBe("Tailscale已完成");
      expect(details().textContent).toContain("已完成");
      expect(details().textContent).not.toContain("同步中");
    }
    await render({ ...increment, canPromote: false });
    expect(edges()[0]).toBe("Tailscale同步中");
    await render({ ...increment, state: "synced", canPromote: false });
    expect(edges()[0]).not.toContain("已完成");
    await render({ state: "syncing", syncedGeneration: 0 });
    expect(edges()[0]).toBe("Tailscale同步中");
    await render({ ...increment, canPromote: true, state: "error", error: "无法连接主机" });
    expect(edges()[0]).toBe("Tailscale失败");
    expect(q('[role="alert"]', details()).textContent).toBe("无法连接主机");
    await render({ ...increment, vaultPending: true });
    expect(edges()[0]).toBe("Tailscale失败");
    await show(makeDeviceView([host, { ...current, status: "offline" }], { currentDeviceId: current.id }));
    expect(edges()).toEqual(["已断开"]);
    expect(details().textContent).toContain("上次同步");
    expect(details().textContent).not.toContain("已完成");
  });

  it("shows Kulo version and upgrade controls for computers only, never mobile or watch", async () => {
    const action = vi.fn();
    const olderPeer = peer("Worker", { kuloVersion: "0.1.9", updateMode: "peer-bundle", remoteUpdateCapable: true });
    const offlinePeer = peer("OfflineBox", { status: "offline", kuloVersion: "0.1.8", updateMode: "peer-bundle", remoteUpdateCapable: true });
    const updatingPeer = peer("BusyBox", {
      kuloVersion: "0.1.9", updateMode: "headless-runtime", remoteUpdateCapable: true,
      updateStatus: { state: "downloading", targetVersion: "0.2.1", downloadedBytes: 50, totalBytes: 100, updatedAt: Date.now() },
    });
    const android = peer("Pixel", { deviceKind: "android", kuloVersion: "0.1.0", remoteUpdateCapable: true });
    const view = makeDeviceView(
      [
        { ...host, kuloVersion: "0.2.0", updateMode: "desktop", remoteUpdateCapable: true },
        olderPeer, offlinePeer, updatingPeer, phone, watch, android,
      ],
      { hubVersion: "0.2.0", latestRelease: { version: "0.2.1", checkedAt: Date.now() } },
    );

    await show(view, action);
    // Primary computer shows version and upgrade button to latestRelease.
    expect(details().textContent).toContain("Kulo 版本");
    expect(details().textContent).toContain("v0.2.0");
    await click("升级至 v0.2.1");
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ id: "host" }), "update");

    // Older peer-bundle node shows sync button to hubVersion.
    await click("查看Worker详情");
    expect(details().textContent).toContain("v0.1.9");
    await click("同步至 v0.2.0");
    expect(action).toHaveBeenCalledWith(olderPeer, "update");

    // Updating node shows real progress text and no duplicate button.
    await click("查看BusyBox详情");
    expect(details().textContent).toContain("正在下载 v0.2.1 (50%)");

    // Offline computer keeps persisted version with no upgrade button.
    await click("查看OfflineBox详情");
    expect(details().textContent).toContain("v0.1.8");
    expect(details().textContent).not.toContain("同步至");
    expect(details().textContent).not.toContain("升级至");

    // Mobile & Watch must never show Kulo version or upgrade controls.
    for (const dev of [phone, watch, android]) {
      await click(`查看${dev.name}详情`);
      expect(details().textContent).not.toContain("Kulo 版本");
      expect(details().textContent).not.toContain("升级至");
      expect(details().textContent).not.toContain("同步至");
      await click(`${dev.name}操作`);
      expect(qa('[role="menuitem"]').map((m) => m.textContent).join(" ")).not.toContain("升级");
      await click(`${dev.name}操作`);
    }
  });

  it("renders IPv4/IPv6 badges on every live connecting segment and hop path, omitting non-IP and offline links", async () => {
    const v6Relay = { ...relay, ipFamily: "ipv6" as const };
    const v4RelayedPhone = { ...phone, transportRoute: "relay" as const, relayNodeId: v6Relay.id, ipFamily: "ipv4" as const, relayIpFamily: "ipv6" as const };
    const v4Standby = { ...standby, ipFamily: "ipv4" as const };
    const v6Direct = peer("MacBook", { transportRoute: "public", ipFamily: "ipv6" });
    const offlineStale = peer("Offline", { status: "offline", transportRoute: "public", ipFamily: "ipv6" });
    await show(makeDeviceView([host, v4Standby, v6Relay, v4RelayedPhone, watch, v6Direct, offlineStale]));

    const edgeNodes = qa(".kulo-topology-edge");
    const badgeOf = (edge: Element) => edge.querySelector(".kulo-topology-ip-badge")?.textContent ?? null;
    expect(edgeNodes.map(badgeOf)).toEqual(["IPv4", "IPv6", "IPv4", null, "IPv6", null]);
    expect(qa('.kulo-topology-ip-badge[data-family="ipv6"]')).toHaveLength(2);
    expect(qa('.kulo-topology-ip-badge[data-family="ipv4"]')).toHaveLength(2);

    await click("查看Watch详情");
    const hopItems = qa("ol li", details());
    expect(hopItems.map((li) => [li.querySelector("span")?.textContent, li.querySelector(".kulo-topology-ip-badge")?.textContent ?? null])).toEqual([
      ["Host", null],
      ["VPS", "IPv6"],
      ["iPhone", "IPv4"],
      ["Watch", null],
    ]);

    await click("查看MacBook详情");
    expect(details().textContent).toContain("公网直连 · IPv6");

    // Fallback: if relay itself omits ipFamily, Hub<->Relay segment uses child's observed relayIpFamily.
    const relayNoFam = { ...relay, ipFamily: undefined };
    await show(makeDeviceView([host, relayNoFam, v4RelayedPhone]));
    expect(qa(".kulo-topology-edge").map(badgeOf)).toEqual(["IPv6", "IPv4"]);
  });

  it("distinguishes public relay, voice edge relay, and combined relay badges in device details", async () => {
    const relayOnly = peer("RelayCN", {
      publicRelayCapable: true, voiceEdgeCapable: true,
      publicAccess: { enabled: true, port: 7790, allowRelay: true, allowVoiceEdge: false },
      publicAccessStatus: { state: "ready" },
    });
    const voiceOnly = peer("EdgeUS", {
      publicRelayCapable: false, voiceEdgeCapable: true,
      publicAccess: { enabled: true, port: 7790, allowRelay: false, allowVoiceEdge: true },
      publicAccessStatus: { state: "ready" },
    });
    const both = peer("DualSG", {
      publicRelayCapable: true, voiceEdgeCapable: true,
      publicAccess: { enabled: true, port: 7790, allowRelay: true, allowVoiceEdge: true },
      publicAccessStatus: { state: "ready" },
    });
    await show(makeDeviceView([host, relayOnly, voiceOnly, both]));

    for (const [dev, expected] of [[relayOnly, "公网中继"], [voiceOnly, "音视频中继"], [both, "公网 + 音视频中继"]] as const) {
      await click(`查看${dev.name}详情`);
      expect(named(expected, '[data-slot="chip"]', details()).classList.contains("chip--success")).toBe(true);
    }
    await click("查看EdgeUS详情");
    await click("EdgeUS操作");
    expect(qa('[role="menuitem"]').map((m) => m.textContent)).toContain("公网中继设置");

    // Primary Hub autoIpv6 default-on displays calm chips and sanitized diagnostics without raw EHOSTUNREACH.
    const autoHostUnverified = {
      ...host,
      publicAccess: undefined,
      publicAccessStatus: { state: "unverified_local" as const, autoIpv6: true, effectiveOrigin: "https://[3fff:1::1]:7790" },
    };
    await show(makeDeviceView([autoHostUnverified]));
    expect(named("IPv6 待实测", '[data-slot="chip"]', details()).classList.contains("chip--default")).toBe(true);

    const autoHostBlocked = {
      ...host,
      publicAccess: undefined,
      publicAccessStatus: {
        state: "unreachable" as const,
        autoIpv6: true,
        error: "connect EHOSTUNREACH 3fff:1::1:7790 - Local (:::0)",
      },
    };
    await show(makeDeviceView([autoHostBlocked]));
    expect(named("IPv6 暂不可达", '[data-slot="chip"]', details()).classList.contains("chip--warning")).toBe(true);
    expect(details().textContent).not.toContain("EHOSTUNREACH");
    expect(qa('[role="alert"]', details())).toHaveLength(0);
  });
});
