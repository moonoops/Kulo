import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateClusterNodeKeyMaterial, standbyProof, STANDBY_READY, type StandbyProbe } from "@kulo/env";
import { KULO_VERSION, PUBLIC_RELAY_CAPABILITY, WARM_STANDBY_CAPABILITY } from "@kulo/protocol";
import { KuloHttpError } from "../packages/hub/src/core/errors.js";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import * as launcher from "../packages/hub/src/standby-launch.js";
import { StandbyUpgrades } from "../packages/hub/src/standby-upgrade.js";
import { makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { connectWsClient, createEnvWsHost, type WsTestClient } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const id = "linux-server", requester = "paired-desktop", rootDir = "/workspace";
const access = { enabled: true, port: 18720, allowRelay: true, customHost: "relay.example.org" };
const artifactSha256 = "a".repeat(64), pin = "b".repeat(64), listenPort = 23777;
const direct = { route: "tailscale" as const, origin: "https://100.99.88.1:7789", tlsPinned: true };
const info = { hostname: id, platform: "linux", arch: "x64", cpu: "", memoryBytes: 0, release: "24", ips: ["100.99.88.2"] };
const denied = { code: "standby_upgrade_denied" };
type Deps = ConstructorParameters<typeof StandbyUpgrades>[0];
type Launch = Parameters<NonNullable<ReturnType<Deps["ssh"]>>["launchStandby"]>[0];
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function fixture() {
  const dir = useTempDir("standby-upgrade-flow-");
  const sshRecord = { deviceId: id, remotePort: 20120, remoteNodePath: "/usr/bin/node", sshConfigHost: "server" };
  const old = makePairedPeer(id, "ssh", { publicAccess: access, ssh: sshRecord, rootDir, info });
  writeDevicesJson(dir, [old, makePairedPeer(requester, "desktop"), makePairedPeer("phone", "ios")]);
  const { manager: env, url } = await createEnvWsHost({});
  const primary = generateClusterNodeKeyMaterial(), keys = generateClusterNodeKeyMaterial();
  const candidate = { listenPort, identityPublicKey: keys.ed25519PublicKey, standbyPublicKey: keys.x25519PublicKey };
  const boot = { listenPort: 7788, nodeId: "primary", origin: "http://127.0.0.1:7788",
    identityPublicKey: primary.ed25519PublicKey, standbyPublicKey: primary.x25519PublicKey };
  const ssh = { launchStandby: vi.fn(async (_req: Launch) => {}), remove: vi.fn(), restore: vi.fn() };
  const guardTasks = vi.fn(async (_id: string) => {});
  const updates = { isUpdating: vi.fn(() => false), standbyRelease: vi.fn(async () => artifactSha256) };
  const activated = vi.fn(async () => {}), refresh = vi.fn();
  const body = Buffer.from("standby test bundle");
  vi.spyOn(launcher, "standbyBundle").mockReturnValue({ body, sha256: "e".repeat(64) });
  const open = () => {
    const devices = new DeviceInterconnectionManager(dir, env);
    const upgrades = new StandbyUpgrades({
      devices, env, stateDir: dir, updates, guardTasks, activated, refresh, ssh: () => ssh, boot: async () => boot,
      routes: () => ({ hubSpkiSHA256: pin, hubEndpoints: [direct, { route: "relay", origin: "https://relay.example.org:18720", relayNodeId: id }] }),
      canChange: () => true,
    });
    registerCleanup(() => { upgrades.close(); devices.flushObservations(); });
    return { upgrades, devices };
  };
  const { upgrades, devices } = open();
  const view = () => upgrades.view(devices.view(boot.listenPort, boot.origin).devices.find(d => d.id === id)!);
  const register = async (token: string, archive?: string) => {
    const client = await connectWsClient(url);
    client.send({
      type: "env.register", envId: id, token, name: id, rootDir, info, platform: info.platform, arch: info.arch,
      kuloVersion: KULO_VERSION,
      ...(archive ? {
        ...candidate, capabilities: [PUBLIC_RELAY_CAPABILITY, WARM_STANDBY_CAPABILITY], updateMode: "headless-runtime",
        headlessReceipt: { archiveSha256: archive, runtimeSha256: "f".repeat(64) },
      } : { capabilities: [PUBLIC_RELAY_CAPABILITY], updateMode: "peer-bundle" }),
    });
    await client.waitForJson(m => m.type === "hub.registered", 3_000);
    return client;
  };
  const report = async (sock: WsTestClient, activeConnections = 0, port = access.port) => {
    expect(env.sendRelayConfig(id, {
      enabled: true, configRevision: 1, listenPort: port, hubId: devices.hubId, expectedSpkiSHA256: pin,
      directTargets: [], wsRelayPath: "/ws/relay", leaseExpiresAt: Date.now() + 600_000,
      maxConnections: 8, maxPerIpConnections: 4,
    })).toBe(true);
    sock.send({ type: "env.relay_status", configRevision: 1, state: "listening", activeConnections, listenPort: port, backhaulMode: "ws-relay" });
    await vi.waitFor(() => expect(env.getRelayStatus(id)).toMatchObject({ activeConnections, listenPort: port }), { interval: 10 });
  };
  const oldSocket = await register(old.envToken);
  await report(oldSocket);
  const start = async () => {
    const n = ssh.launchStandby.mock.calls.length;
    upgrades.start(id, requester);
    await vi.waitFor(() => expect(ssh.launchStandby).toHaveBeenCalledTimes(n + 1), { interval: 10 });
    const launch = ssh.launchStandby.mock.calls[n]![0];
    const { operationId, control, downloadTicket } = launch;
    const command = (action: string, extra: Record<string, unknown> = {}, tls = true, service = upgrades) =>
      service.control(id, { operationId, control, action, ...extra }, tls);
    const download = () => upgrades.bundle(id, { operationId, downloadTicket });
    expect(download().equals(body)).toBe(true);
    expect(download).toThrow(expect.objectContaining(denied));
    await command("downloading", {}, false);
    return { launch, command };
  };
  const ready = async (fault?: "tamper" | "unreachable") => {
    const { launch, command } = await start();
    await expect(command("issue")).rejects.toMatchObject(denied);
    await command("verifying", {}, false);
    const installed = await command("installed", {}, false);
    expect(installed.hubEndpoints).toEqual([direct]);
    await expect(command("issue", {}, false)).rejects.toMatchObject(denied);
    const offer = await command("issue");
    const probe: StandbyProbe = {
      ...candidate, deviceId: id, operationId: launch.operationId, probeNonce: offer.probeNonce!,
      hubId: devices.hubId, artifactSha256,
    };
    const probeKey = offer.probeKey!;
    const proof = standbyProof(probeKey, probe, offer.challenge!, "candidate");
    const called = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers), challenge = headers.get("x-kulo-standby-challenge")!;
      if (String(url) !== "http://100.99.88.2:" + listenPort + STANDBY_READY ||
          headers.has("authorization") || headers.get("x-kulo-standby-proof") !== standbyProof(probeKey, probe, challenge, "challenge")) {
        throw new Error("Invalid Hub callback");
      }
      return new Response(null, { status: 204, headers: {
        "x-kulo-standby-proof": fault === "unreachable" ? "" : standbyProof(probeKey, probe, challenge, "answer"),
      } });
    });
    const result = command("ready", { ...probe, proof, listenPort: fault === "tamper" ? listenPort + 1 : listenPort });
    if (fault) {
      await expect(result).rejects.toMatchObject({ code: fault === "tamper" ? "standby_proof_invalid" : "standby_unreachable" });
      expect(called).toHaveBeenCalledTimes(fault === "tamper" ? 0 : 1);
      return { command, launch, ticket: "" };
    }
    const { ticket } = await result;
    expect(called).toHaveBeenCalledOnce();
    expect(Boolean(ticket && ticket !== launch.downloadTicket)).toBe(true);
    for (const secret of [launch.control, launch.downloadTicket, probeKey, ticket!, old.envToken, old.clientToken]) {
      expect(readFileSync(join(dir, "standby-upgrades.json"), "utf8").includes(secret)).toBe(false);
      expect(JSON.stringify(view()).includes(secret)).toBe(false);
    }
    return { command, launch, ticket: ticket! };
  };
  return { start, ready, open, upgrades, devices, env, view, oldSocket, old, register, report, ssh, updates, guardTasks, activated, sshRecord };
}

describe("SSH Linux standby upgrade transaction", () => {
  it("waits for work and relay clients, then requires the signed runtime receipt and the same public port before commit", async () => {
    const f = await fixture();
    expect(f.view().standbyUpgradeCapable).toBe(true);
    const { command, ticket, launch } = await f.ready();
    const redeem = () => command("redeem", { ticket });
    f.guardTasks.mockRejectedValueOnce(new KuloHttpError(409, "remote_tasks_running", "busy"));
    expect((await redeem()).decision).toBe("pending");
    await f.report(f.oldSocket, 1);
    expect((await redeem()).decision).toBe("pending");
    expect(f.env.getConnectionState(id)).toBe("online");
    expect(f.view().standbyUpgrade?.phase).toBe("waiting");
    expect(f.devices.getStandbyRecord(id)).toBeUndefined();
    await f.report(f.oldSocket);
    const retired = once(f.oldSocket.ws, "close");
    const grant = await redeem();
    expect((await retired)[0]).toBe(4010);
    expect(grant.decision).toBe("granted");
    const cfg = grant.config!;
    expect(cfg.clientToken === f.old.clientToken && cfg.envToken !== f.old.envToken).toBe(true);
    expect(cfg.publicAccess).toEqual(access);
    expect(cfg.rootDir).toBe(rootDir);
    expect(cfg.standby?.enabled).toBe(true);
    expect(f.activated).toHaveBeenCalledOnce();
    expect(f.devices.getSshStandbyOperation(id)).toBe(launch.operationId);
    await expect(redeem()).rejects.toMatchObject(denied);
    expect(() => f.upgrades.cancel(id, launch.operationId)).toThrow();
    const wrong = await f.register(cfg.envToken, "c".repeat(64));
    await f.report(wrong);
    expect((await command("confirm")).decision).toBe("granted");
    const next = await f.register(cfg.envToken, artifactSha256);
    expect((await command("confirm")).decision).toBe("granted");
    await f.report(next, 0, access.port + 1);
    expect((await command("confirm")).decision).toBe("granted");
    expect(f.ssh.remove).not.toHaveBeenCalled();
    await f.report(next);
    const cleanup = vi.spyOn(f.devices, "finalizeSshStandby").mockImplementationOnce(() => { throw new Error("disk busy"); });
    await expect(command("confirm")).rejects.toThrow("disk busy");
    expect(f.ssh.remove).not.toHaveBeenCalled();
    expect((await command("confirm")).decision).toBe("commit");
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(f.ssh.remove).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.view().standbyUpgrade).toBeUndefined();
    expect(f.devices.getNodePublicAccess(id)).toEqual(access);
    expect(f.devices.isSshPrincipal(id)).toBe(true);
    expect(f.devices.getSshStandbyOperation(id)).toBeUndefined();
    f.upgrades.close();
    const resumed = f.open();
    expect((await command("status", {}, true, resumed.upgrades)).decision).toBe("commit");
    expect(resumed.devices.authenticateEnv(cfg.envToken)).toBe(id);
    expect(resumed.devices.getNodePublicAccess(id)).toEqual(access);
    expect(resumed.devices.getSshRecord(id)).toBeUndefined();
    expect(resumed.devices.hasPairedComputers()).toBe(true);
  });

  it.each(["tamper", "unreachable"] as const)("keeps the SSH relay alive when the independent probe fails (%s)", async fault => {
    const f = await fixture();
    await f.ready(fault);
    expect(f.view().standbyUpgrade?.phase).toBe("failed");
    expect(f.devices.getSshRecord(id)).toEqual(f.sshRecord);
    expect(f.env.getConnectionState(id)).toBe("online");
    expect(f.env.getRelayStatus(id)?.listenPort).toBe(access.port);
    expect(f.ssh.remove).not.toHaveBeenCalled();
  });

  it("rejects SSH, mobile and unpaired requesters, concurrent updates, stale attempts and replayed tickets", async () => {
    const f = await fixture();
    for (const who of [id, "phone", "unknown"]) expect(() => f.upgrades.start(id, who)).toThrow(expect.objectContaining(denied));
    f.updates.isUpdating.mockReturnValueOnce(true);
    expect(() => f.upgrades.start(id, requester)).toThrow();
    const first = await f.start();
    expect(() => f.upgrades.start(id, requester)).toThrow();
    expect(() => f.upgrades.cancel(id, "stale")).toThrow();
    f.upgrades.cancel(id, first.launch.operationId);
    expect((await first.command("status")).decision).toBe("rollback");
    expect(f.view().standbyUpgrade?.phase).toBe("cancelled");
    await first.command("restored", {}, false);
    const second = await f.start();
    expect(second.launch.operationId).not.toBe(first.launch.operationId);
    await expect(first.command("installed")).rejects.toMatchObject(denied);
    expect(f.devices.getStandbyRecord(id)).toBeUndefined();
    expect(f.env.getRelayStatus(id)?.listenPort).toBe(access.port);
  });

  it("rechecks the initiating computer's authority after the probe and before the durable grant", async () => {
    const f = await fixture();
    const { ticket, command } = await f.ready();
    f.devices.remove(requester);
    expect((await command("redeem", { ticket })).decision).toBe("rollback");
    expect(f.devices.getSshRecord(id)).toEqual(f.sshRecord);
    expect(f.env.getConnectionState(id)).toBe("online");
  });

  it("keeps SSH intact if the signed release cannot be selected and allows a fresh attempt", async () => {
    const f = await fixture();
    f.updates.standbyRelease.mockRejectedValueOnce(new KuloHttpError(409, "update_unconfigured", "Missing release"));
    f.upgrades.start(id, requester);
    await vi.waitFor(() => expect(f.view().standbyUpgrade).toMatchObject({ phase: "failed", error: "Missing release" }), { interval: 10 });
    expect(f.ssh.launchStandby).not.toHaveBeenCalled();
    expect(f.devices.getSshRecord(id)).toEqual(f.sshRecord);
    await f.start();
    expect(f.env.getRelayStatus(id)?.listenPort).toBe(access.port);
  });

  it("does not retire the relay if cancellation arrives while checking active work", async () => {
    const f = await fixture();
    const { ticket, command, launch } = await f.ready();
    f.guardTasks.mockImplementationOnce(async () => f.upgrades.cancel(id, launch.operationId));
    await expect(command("redeem", { ticket })).rejects.toMatchObject(denied);
    expect((await command("status")).decision).toBe("rollback");
    expect(f.view().standbyUpgrade?.phase).toBe("cancelled");
    expect(f.devices.getStandbyRecord(id)).toBeUndefined();
    expect(f.env.getRelayStatus(id)?.listenPort).toBe(access.port);
    expect(f.activated).not.toHaveBeenCalled();
  });

  it("starts the short proof window after installation and rolls back only the recorded operation on timeout", async () => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { command, launch } = await f.start();
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect((await command("installed", {}, false)).decision).toBe("pending");
    expect((await command("issue")).probeNonce).toBeTruthy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await command("status")).decision).toBe("rollback");
    expect(f.view().standbyUpgrade?.phase).toBe("failed");
    expect(() => f.upgrades.start(id, requester)).toThrow(expect.objectContaining({ code: "standby_recovering" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(() => f.upgrades.start(id, requester)).toThrow(expect.objectContaining({ code: "standby_recovering" }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.ssh.launchStandby).toHaveBeenCalledTimes(2);
    const cleanup = f.ssh.launchStandby.mock.calls[1]![0];
    expect(cleanup.rollback).toBe(true);
    expect(cleanup.operationId).toBe(launch.operationId);
    const recovery = { control: cleanup.control, operationId: launch.operationId };
    await expect(f.upgrades.control(id, { ...recovery, action: "issue" }, true)).rejects.toMatchObject(denied);
    expect((await f.upgrades.control(id, { ...recovery, action: "status" }, false)).decision).toBe("rollback");
    expect((await command("restored", {}, false)).decision).toBe("rollback");
    expect(f.devices.getSshRecord(id)).toEqual(f.sshRecord);
    // Renew the 10-minute lease over the original WebSocket after advancing the clock.
    await f.report(f.oldSocket);
    f.upgrades.close();
  });

  it("resumes cleanup once SSH reconnects, without replacing the original monitor or restarting installation", async () => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { command, launch } = await f.start();
    f.ssh.launchStandby.mockRejectedValueOnce(new KuloHttpError(409, "device_offline", "offline"));
    f.upgrades.cancel(id, launch.operationId);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(f.ssh.launchStandby).toHaveBeenCalledTimes(2);
    expect((await command("status")).decision).toBe("rollback");
    await vi.advanceTimersByTimeAsync(25_000);
    expect(f.ssh.launchStandby).toHaveBeenCalledTimes(3);
    expect(f.ssh.launchStandby.mock.calls.slice(1).every(([arg]) => arg.rollback && arg.operationId === launch.operationId)).toBe(true);
    await command("restored", {}, false);
    expect(f.env.getConnectionState(id)).toBe("online");
    f.upgrades.close();
  });

  it.each(["restart", "activation-error"] as const)("restores SSH with current relay settings on %s before final confirmation", async reason => {
    const f = await fixture();
    const { ticket, command } = await f.ready();
    const cfg = (await command("redeem", { ticket })).config!;
    await f.register(cfg.envToken, artifactSha256);
    const changed = { ...access, port: access.port + 7 };
    f.devices.setDevicePublicAccess(id, changed);
    if (reason === "restart") f.upgrades.close();
    else expect((await command("failed", { failure: "activation" })).decision).toBe("rollback");
    const { devices, upgrades } = f.open();
    expect((await command("status", {}, true, upgrades)).decision).toBe("rollback");
    expect(devices.authenticateEnv(f.old.envToken)).toBe(id);
    expect(devices.authenticateEnv(cfg.envToken)).toBeUndefined();
    expect(devices.getSshRecord(id)).toEqual(f.sshRecord);
    expect(devices.getNodePublicAccess(id)).toEqual(changed);
    expect(devices.getStandbyRecord(id)).toBeUndefined();
    await f.register(f.old.envToken);
    expect(f.env.getConnectionState(id)).toBe("online");
    expect(f.ssh.remove).not.toHaveBeenCalled();
    expect(f.ssh.launchStandby).toHaveBeenCalledOnce();
  });
});
