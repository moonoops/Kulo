import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { EnvManager, KuloEnvAgent, PublicIngressManager, readPeerConfig, RelayMux, startDevicePeer } from "@kulo/env";
import { PUBLIC_RELAY_CAPABILITY, type HubRelayConfigDirective } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { connectWsClient, createEnvWsHost, listenServer } from "./helpers/net-ws-harness.js";
import { getFreePort, startHttpWsPair } from "./helpers/push-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const id = "test-ssh-node";
const oldKey = "test-old-peer-credential";
const newKey = "test-new-host-credential";
const config = (listenPort: number): HubRelayConfigDirective => ({
  enabled: true, configRevision: 1, listenPort, hubId: "test-hub", expectedSpkiSHA256: "a".repeat(64),
  directTargets: [], wsRelayPath: "/ws/relay", leaseExpiresAt: Date.now() + 60_000,
  maxConnections: 8, maxPerIpConnections: 4,
});
const wait = (fn: () => void) => vi.waitFor(fn, { timeout: 5_000, interval: 15 });

describe("SSH standby connection handoff", () => {
  it("retains the old socket across work and failed persistence; rotates only on grant", async () => {
    const { manager, connect, url } = await createEnvWsHost({ [id]: oldKey });
    const old = await connect(id, oldKey, [PUBLIC_RELAY_CAPABILITY]);
    const rejected = async (token: string) => {
      const other = await connectWsClient(url);
      const closed = once(other.ws, "close");
      other.send({ type: "env.register", envId: id, token });
      expect((await closed)[0]).toBe(4001);
    };
    await rejected(newKey);
    const grant = vi.fn(() => undefined);
    const retire = () => manager.tryRetireSshPeer(id, newKey, grant);
    const project = manager.listProjectDirectories(id);
    const msg = await old.waitForJson((m) => m.type === "hub.project_request");
    if (msg.type !== "hub.project_request") throw new Error("Missing project request");
    expect(retire()).toBe(false);
    old.send({ type: "env.project_result", requestId: msg.requestId, result: { deviceId: id, entries: [] } });
    await expect(project).resolves.toMatchObject({ entries: [] });
    expect(grant).not.toHaveBeenCalled();
    const relay = config(7889);
    expect(manager.sendRelayConfig(id, relay)).toBe(true);
    const report = (activeConnections: number, configRevision = 1) =>
      old.send({ type: "env.relay_status", listenPort: relay.listenPort, configRevision, state: "listening", activeConnections, backhaulMode: "direct-tcp" });
    report(1);
    await wait(() => expect(manager.getRelayStatus(id)?.activeConnections).toBe(1));
    expect(retire()).toBe(false);
    report(0);
    await wait(() => expect(manager.getRelayStatus(id)?.activeConnections).toBe(0));
    manager.sendRelayConfig(id, { ...relay, configRevision: 2 });
    report(1);
    await old.waitForJson((m) => m.type === "hub.relay_config" && m.configRevision === 2);
    expect(manager.getRelayStatus(id)).toBeUndefined();
    expect(retire()).toBe(false);
    report(0, 2);
    await wait(() => expect(manager.getRelayStatus(id)?.configRevision).toBe(2));
    expect(() => manager.tryRetireSshPeer(id, oldKey, grant)).toThrow(/new standby credential/);
    expect(() => manager.tryRetireSshPeer(id, newKey, () => {
      expect(manager.sendRelayConfig(id, relay)).toBe(false);
      throw new Error("grant failed");
    })).toThrow("grant failed");
    expect(manager.getConnectionState(id)).toBe("online");
    expect(manager.getRelayStatus(id)?.activeConnections).toBe(0);
    await rejected(newKey);
    const closed = once(old.ws, "close");
    expect(retire()).toBe(true);
    expect((await closed)[0]).toBe(4010);
    expect(manager.getConnectionState(id)).toBe("offline");
    expect(manager.getRelayStatus(id)).toBeUndefined();
    await rejected(oldKey);
    await connect(id, newKey, [PUBLIC_RELAY_CAPABILITY]);
    expect(manager.getRelayStatus(id)).toBeUndefined();
    expect(grant).toHaveBeenCalledTimes(1);
    manager.setDeviceCredential(id, oldKey);
    await connect(id, oldKey);
    expect(manager.getConnectionState(id)).toBe("online");
  });

  it.each(["busy", "late"])("drains a %s forwarded client and reuses the configured port after 4010", async (scenario) => {
    const manager = new EnvManager({ enableLocal: false });
    manager.setDeviceCredential(id, oldKey);
    await manager.start();
    registerCleanup(() => manager.close());
    const port = await getFreePort();
    const relay = config(port);
    const echo = net.createServer((s) => s.pipe(s));
    const echoPort = await listenServer(echo);
    const { url } = await startHttpWsPair((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ items: [] }));
    }, (ws, req) => {
      if (req.url === "/ws/env") return void manager.handleEnvWebSocket(ws);
      if (req.url !== "/ws/relay") return ws.terminate();
      const mux = new RelayMux(ws, () => ({ socket: net.connect(echoPort, "127.0.0.1"), release: () => {} }));
      ws.once("close", () => mux.close());
    });
    const cfg = makePeerConfig({
      hubUrl: url, rootDir: useTempDir(), deviceId: id, envToken: oldKey,
      publicAccess: { enabled: true, allowRelay: true, port },
    });
    const retired = vi.fn();
    const originalIngress = new PublicIngressManager({ firewall: false });
    registerCleanup(() => originalIngress.stop());
    async function start(mode: "peer-bundle" | "headless-runtime", envToken: string) {
      const configPath = path.join(useTempDir(), "connection.json");
      const peer = await startDevicePeer({ ...cfg, envToken }, {
        updateMode: mode, onStandbyRetired: retired, configPath,
        publicIngress: mode === "peer-bundle" && scenario === "late" ? originalIngress : undefined,
      });
      registerCleanup(() => peer.close());
      await peer.ready;
      expect(manager.sendRelayConfig(id, relay)).toBe(true);
      await wait(() => expect(manager.getRelayStatus(id)).toMatchObject({ state: "listening", listenPort: port, backhaulMode: "ws-relay" }));
      return configPath;
    }
    const legacy = await start("peer-bundle", oldKey);
    async function echoBytes(socket: net.Socket, bytes: Buffer) {
      const next = once(socket, "data");
      socket.write(bytes);
      expect((await next)[0]).toEqual(bytes);
    }
    const forward = async () => {
      const socket = net.connect(port, "127.0.0.1");
      registerCleanup(() => socket.destroy());
      await once(socket, "connect");
      await echoBytes(socket, Buffer.from([0x16, 0x03, 0x03, 0x00, 0x08, 0x01]));
      return socket;
    };
    const retire = () => manager.tryRetireSshPeer(id, newKey, () => undefined);
    if (scenario === "busy") {
      const first = await forward();
      await wait(() => expect(manager.getRelayStatus(id)?.activeConnections).toBe(1));
      expect(retire()).toBe(false);
      await echoBytes(first, Buffer.from("still connected"));
      first.end();
      await wait(() => expect(manager.getRelayStatus(id)?.activeConnections).toBe(0));
      expect(retire()).toBe(true);
    } else {
      // Simulate a connection arriving after the Hub's last idle observation.
      const lag = vi.spyOn(KuloEnvAgent.prototype, "sendRelayStatus").mockImplementation(() => {});
      registerCleanup(() => lag.mockRestore());
      const first = await forward();
      expect(retire()).toBe(true);
      await wait(() => expect(originalIngress.isListening()).toBe(false));
      expect(retired).not.toHaveBeenCalled();
      await echoBytes(first, Buffer.from("finishing during drain"));
      first.end();
      lag.mockRestore();
    }
    await wait(() => expect(retired).toHaveBeenCalledWith());
    expect(readPeerConfig(legacy)?.publicAccess).toEqual(cfg.publicAccess);
    await start("headless-runtime", newKey);
    const second = await forward();
    await echoBytes(second, Buffer.from("same port"));
    second.end();
    expect(retired).toHaveBeenCalledTimes(1);
  });
});
