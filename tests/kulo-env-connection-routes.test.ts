import { once } from "node:events";
import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { classifyDirectEnvSocket, EnvManager } from "@kulo/env";
import { PUBLIC_RELAY_CAPABILITY, STREAM_RESUME_CAPABILITY, type DeviceInterconnectionView, type DeviceTransport } from "@kulo/protocol";
import { makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { startHttpWsPair, stubMockMobileConnector } from "./helpers/push-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const nic = (address: string, prefix?: number): NetworkInterfaceInfo => ({
  address, cidr: prefix === undefined ? null : `${address}/${prefix}`,
  family: address.includes(":") ? "IPv6" : "IPv4", internal: false,
} as NetworkInterfaceInfo);

describe("actual Env transport", () => {
  it("requires the accepted socket's physical interface and exact prefix for direct LAN", () => {
    const interfaces = {
      en0: [nic("192.168.3.145", 25), nic("fd12:1111::4", 64)],
      en1: [nic("10.0.0.3")], tun0: [nic("192.168.10.4", 24)],
    };
    const route = (localAddress: string, remoteAddress: string) =>
      classifyDirectEnvSocket({ localAddress, remoteAddress }, interfaces, "darwin");
    expect(route("192.168.3.145", "192.168.3.150")).toBe("lan");
    expect(route("::ffff:192.168.3.145", "::ffff:192.168.3.150")).toBe("lan");
    expect(route("fd12:1111::4", "fd12:1111::9")).toBe("lan");
    expect(route("fd12:1111::4", "fd12:1111:1::9")).toBeUndefined();
    expect(route("192.168.3.145", "192.168.3.55")).toBeUndefined();
    expect(route("192.168.3.145", "127.0.0.1")).toBeUndefined();
    expect(route("192.168.3.145", "203.0.113.50")).toBeUndefined();
    expect(route("127.0.0.1", "127.0.0.1")).toBeUndefined();
    expect(route("10.0.0.3", "10.0.0.4")).toBeUndefined();
    expect(route("192.168.10.4", "192.168.10.5")).toBeUndefined();
  });

  it("distinguishes a Tailscale interface from unrelated CGNAT, LAN and VPN addresses", () => {
    const interfaces = {
      en0: [nic("100.64.4.2", 24)], utun9: [nic("100.64.1.3", 32)],
      utun2: [nic("100.64.8.2", 32), nic("fd7a:115c:a1e0::4", 128)],
      tailscale0: [nic("100.80.8.2", 32)],
    };
    const route = (localAddress: string, remoteAddress = "100.90.9.9") =>
      classifyDirectEnvSocket({ localAddress, remoteAddress }, interfaces, "darwin");
    expect(route("100.64.4.2")).toBeUndefined();
    expect(route("100.64.1.3")).toBeUndefined();
    expect(route("100.64.8.2", "10.1.2.3")).toBeUndefined();
    expect(route("100.64.8.2")).toBe("tailscale");
    expect(route("100.80.8.2")).toBe("tailscale");
    expect(route("fd7a:115c:a1e0::4", "fd7a:115c:a1e0::8")).toBe("tailscale");
  });

  it("binds only observed transport to the current authenticated socket and clears it across reconnects", async () => {
    const manager = new EnvManager({ enableLocal: false, envTokens: { desktop: "fixture" } });
    await manager.start();
    registerCleanup(() => manager.close());
    let observed: DeviceTransport | undefined, confirm: (id: string) => void;
    const { url } = await startHttpWsPair(() => {}, (ws) => { confirm = manager.handleEnvWebSocket(ws, observed); });
    const register = async (evidence?: DeviceTransport, beforeRegister?: string) => {
      observed = evidence;
      const client = await connectWsClient(url);
      if (beforeRegister) confirm(beforeRegister);
      client.send({
        type: "env.register", envId: "desktop", token: "fixture", name: "desktop", rootDir: "/tmp",
        platform: "linux", arch: "x64", capabilities: [STREAM_RESUME_CAPABILITY],
        transportRoute: "relay", relayNodeId: "forged", p2pPath: "direct",
      });
      await client.waitForJson((m) => m.type === "hub.registered");
      return client;
    };
    const descriptor = () => manager.getEnvDescriptor("desktop")!;
    const first = await register({ transportRoute: "relay", relayNodeId: "gateway" });
    expect(descriptor()).toMatchObject({ transportRoute: "relay", relayNodeId: "gateway" });
    expect(descriptor()).not.toHaveProperty("p2pPath");
    const second = await register({ transportRoute: "p2p", p2pPath: "turn" });
    await first.close();
    expect(manager.listEnvs()[0]).toMatchObject({ transportRoute: "p2p", p2pPath: "turn" });
    expect(descriptor()).not.toHaveProperty("relayNodeId");
    second.ws.terminate();
    await waitFor(() => !descriptor().transportRoute);
    expect(descriptor()).not.toHaveProperty("p2pPath");
    const last = await register();
    expect(descriptor().online).toBe(true);
    expect(descriptor()).not.toHaveProperty("transportRoute");
    expect(descriptor()).not.toHaveProperty("relayNodeId");
    const oldConfirm = confirm!;
    const replacement = await register(undefined, "current-gateway");
    oldConfirm("late-gateway");
    expect(descriptor()).toMatchObject({ transportRoute: "relay", relayNodeId: "current-gateway" });
    await replacement.close();
    await last.close();
  });

  it("projects authenticated connector evidence into the devices API, ignoring a forged header or SSH loopback", async () => {
    const stateDir = useTempDir(), desktop = makePairedPeer("desktop", "desktop"), ssh = makePairedPeer("ssh", "ssh");
    writeDevicesJson(stateDir, [desktop, ssh], [], "fixture-hub");
    const connector = stubMockMobileConnector({
      hubId: "fixture-hub", spkiSHA256: "b".repeat(64), candidates: [{ route: "lan", origin: "https://10.0.0.5:7789" }],
      tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
    });
    registerCleanup(() => { for (const spy of connector.spies) spy.mockRestore(); });
    const fixture = await createHubFixture({ http: true, config: { stateDir } });
    const row = async (id: string) => (await fixture.api!.get<DeviceInterconnectionView>("/api/devices")).data.devices.find((d) => d.id === id)!;
    const connect = async (peer: typeof desktop, headers: Record<string, string>) => {
      const client = await connectWsClient(fixture.server!.envWsUrl, { headers });
      client.send({ type: "env.register", envId: peer.id, token: peer.envToken, name: peer.name, rootDir: "/tmp",
        platform: "linux", arch: "x64", capabilities: ["fs"], transportRoute: "lan", relayNodeId: "forged" });
      await client.waitForJson((m) => m.type === "hub.registered");
      return client;
    };
    const route = { "x-kulo-connector-route": "p2p", "x-kulo-connector-p2p-path": "direct" };
    const trusted = { "x-kulo-connector": connector.getToken(), "x-forwarded-proto": "https" };
    await connect(ssh, route);
    expect((await row(ssh.id)).transportRoute).toBeUndefined();
    const client = await connect(desktop, { ...trusted, ...route });
    expect(await row(desktop.id)).toMatchObject({ status: "online", transportRoute: "p2p", p2pPath: "direct" });
    await client.close();
    await waitFor(async () => (await row(desktop.id)).status === "offline");
    expect(await row(desktop.id)).not.toHaveProperty("transportRoute");
    await connect(desktop, { ...trusted, "x-kulo-connector-route": "tailscale" });
    expect(await row(desktop.id)).toMatchObject({ status: "online", transportRoute: "tailscale" });
    expect(await row(desktop.id)).not.toHaveProperty("p2pPath");
  });

  it("matches a late relay report to the live desktop socket without exposing its Tailscale backhaul as direct", async () => {
    const stateDir = useTempDir(), desktop = makePairedPeer("laptop", "desktop");
    const relay = makePairedPeer("gateway", "desktop", {
      publicAccess: { enabled: true, allowRelay: true, port: 7790, customHost: "relay.example" },
    });
    writeDevicesJson(stateDir, [desktop, relay], [], "fixture-hub");
    const connector = stubMockMobileConnector({
      hubId: "fixture-hub", spkiSHA256: "b".repeat(64), candidates: [{ route: "tailscale", origin: "https://100.64.1.3:7789" }],
      tailscale: { mode: "unavailable", state: "Stopped", loginAvailable: false },
    });
    registerCleanup(() => { for (const spy of connector.spies) spy.mockRestore(); });
    const f = await createHubFixture({ http: true, config: { stateDir } });
    const row = async () => (await f.api!.get<DeviceInterconnectionView>("/api/devices")).data.devices.find((d) => d.id === desktop.id)!;
    const connect = async (peer: typeof desktop, headers?: Record<string, string>) => {
      const c = await connectWsClient(f.server!.envWsUrl, { headers });
      c.send({ type: "env.register", envId: peer.id, token: peer.envToken, name: peer.name, rootDir: "/tmp",
        platform: "linux", arch: "x64", capabilities: peer === relay ? [PUBLIC_RELAY_CAPABILITY] : ["fs"] });
      await c.waitForJson((m) => m.type === "hub.registered");
      return c;
    };
    const gateway = await connect(relay);
    const { configRevision } = await gateway.waitForJson<{ configRevision: number }>((m) => m.type === "hub.relay_config" && m.enabled === true);
    const address = "100.64.1.5", port = 41234;
    const headers = { "x-kulo-connector": connector.getToken(), "x-forwarded-proto": "https", "x-kulo-external-host": "relay.example:7790",
      "x-kulo-connector-route": "tailscale", "x-kulo-connector-source-ip": address, "x-kulo-connector-source-port": String(port) };
    const report = async (sourcePort: number, revision = configRevision) => {
      gateway.send({ type: "env.relay_status", configRevision: revision, state: "listening",
        listenPort: 7790, activeConnections: 1, backhaulMode: "direct-tcp", directForwards: [{ address, port: sourcePort }] });
      // A pong on this same control channel fences the preceding status frame.
      const pong = once(gateway.ws, "pong");
      gateway.ws.ping();
      await pong;
    };
    const first = await connect(desktop, headers);
    await report(port + 1);
    await report(port, configRevision - 1);
    const waiting = await row();
    expect(waiting.status).toBe("online");
    expect(waiting).not.toHaveProperty("transportRoute");
    await report(port);
    expect(await row()).toMatchObject({ status: "online", transportRoute: "relay", relayNodeId: relay.id });
    await first.close();
    await connect(desktop, { ...headers, "x-kulo-external-host": "100.64.1.3:7789", "x-kulo-connector-source-port": String(port + 2) });
    expect(await row()).toMatchObject({ status: "online", transportRoute: "tailscale" });
    expect(await row()).not.toHaveProperty("relayNodeId");
  });
});
