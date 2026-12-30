import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, createClusterAuthHeader, type EnvManager } from "@kulo/env";
import { PUBLIC_RELAY_CAPABILITY } from "@kulo/protocol";
import { createPeerClusterController } from "../packages/env/src/peer-cluster.js";
import { applyReplicaForPromotion, createStandbyHostBridge, resolveClusterPaths } from "../packages/hub/src/cluster-lifecycle.js";
import { DeviceInterconnectionManager, type DeviceState } from "../packages/hub/src/devices.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import { makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { createClusterSyncFixture } from "./helpers/push-harness.js";
import { readJson, useTempDir, withSqliteDb, writeJson } from "./helpers/temp-env.js";

const id = "linux-box", connectionId = "connection-11111111-1111-1111-1111-111111111111";
const origin = "http://localhost:7788", host = "relay.example.org";
const access = { enabled: true, port: 18720, allowRelay: true };
const boot = { nodeId: "mini", listenPort: 7788, origin, standbyPublicKey: "s".repeat(43), identityPublicKey: "i".repeat(43) };
const candidate = () => ({ standbyPublicKey: "k".repeat(43), identityPublicKey: "p".repeat(43), listenPort: 18302, envToken: randomUUID() });

function fixture(local = false) {
  const dir = useTempDir("ssh-standby-role-");
  const ssh = {
    deviceId: id, remotePort: 20427, remoteNodePath: "/usr/bin/node",
    ...(local ? { sshConfigHost: "linux", resolvedHost: host } : { connectionId }),
  };
  const old = makePairedPeer(id, "ssh", { publicAccess: access, ssh, rootDir: "/workspace" });
  const book = makePairedPeer("book", "desktop");
  const info = { ...old.info, platform: "linux", ips: ["192.168.11.14"] };
  const file = writeDevicesJson(dir, [{ ...old, info }, book]);
  const read = () => readJson<DeviceState>(file);
  const live = { id, name: id, online: true, kind: "reverse-ws", info, rootDir: "/workspace", listenPort: 17111, capabilities: [PUBLIC_RELAY_CAPABILITY] };
  const env = {
    setDeviceCredential: vi.fn(), setDeviceDisplayName: vi.fn(), setRemoteConnectionsEnabled: vi.fn(), setLocalEnvId: vi.fn(),
    getEnvDescriptor: (device: string) => device === id ? live : undefined, listEnvs: () => [live],
    sendStandbyWipe: vi.fn(), broadcastClusterTopology: vi.fn(), removeDevice: vi.fn(),
  };
  const open = () => new DeviceInterconnectionManager(dir, env as unknown as EnvManager);
  const authority = (devices: DeviceInterconnectionManager, cred: string) => resolveHubRequestAuthority({
    req: { method: "POST", headers: { authorization: "Bearer " + cred }, socket: { remoteAddress: "127.0.0.1" } } as IncomingMessage,
    hubAdminToken: "test-local-admin", devices, requestOrigin: () => origin, parsedUrl: new URL(origin),
  });
  return { open, read, old, book, env, ssh, file, authority, dir };
}

describe("SSH standby authority", () => {
  it("keeps the saved restriction when a clustered host changes transport or becomes primary", () => {
    const { read, file, open, old, book, authority } = fixture();
    const s = read();
    const rec = s.devices[0]!;
    rec.kind = "reverse-ws";
    delete rec.ssh;
    rec.clusterManagementRole = "headless-restricted";
    writeJson(file, s);
    expect(authority(open(), old.clientToken).canManageStandby).toBe(false);
    writeJson(file, { ...s, localNodeId: id, primaryNodeId: id });
    const promoted = open();
    expect(authority(promoted, "test-local-admin")).toMatchObject({
      hasOwnerHubControl: false, canManageStandby: false, canManagePublicAccess: false, isHubLocalDisplay: false,
    });
    expect(promoted.isPersonalClient(id)).toBe(false);
    expect(authority(promoted, book.clientToken)).toMatchObject({ hasOwnerHubControl: true, canManageStandby: true });
  });

  it("assigns the restriction on invitation and rejects generic standby grants and invalid cutovers", () => {
    const { open, read, old } = fixture();
    const m = open();
    const inv = m.createInvitation({ hubUrl: origin, kind: "ssh", allowLoopback: true });
    expect(read().devices.find(d => d.id === inv.invitation.deviceId)?.clusterManagementRole).toBe("headless-restricted");
    expect(read().devices.find(d => d.id === id)?.clusterManagementRole).toBe("headless-restricted");
    expect(() => m.setDeviceStandby(id, true, boot)).toThrow("SSH");
    for (const bad of [{ envToken: old.envToken }, { envToken: old.clientToken }, { identityPublicKey: "broken" }, { listenPort: 0 }]) {
      expect(() => m.upgradeSshStandby(id, randomUUID(), { ...candidate(), ...bad }, boot)).toThrow();
    }
    expect(() => m.upgradeSshStandby("book", randomUUID(), candidate(), boot)).toThrow();
    expect(() => m.upgradeSshStandby(id, randomUUID(), candidate(), { ...boot, nodeId: id })).toThrow();
    expect(read().localNodeId).toBeUndefined();
    expect(m.authenticateEnv(old.envToken)).toBe(id);
  });

  it("leaves both credentials and topology untouched on write failure, and rejects mismatched recovery records", () => {
    const { open, read, old, file } = fixture();
    const m = open(), op = randomUUID(), cand = candidate();
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    try { expect(() => m.upgradeSshStandby(id, op, cand, boot)).toThrow("disk unavailable"); }
    finally { rename.mockRestore(); }
    for (const manager of [m, open()]) {
      expect(manager.localNodeId).toBe("local");
      expect(manager.authenticateEnv(old.envToken)).toBe(id);
      expect(manager.authenticateEnv(cand.envToken)).toBeUndefined();
      expect(manager.hasRemoteStandbys()).toBe(false);
    }
    m.upgradeSshStandby(id, op, cand, boot);
    const state = read();
    state.devices.find(d => d.id === id)!.sshStandbyUpgrade!.previous.id = "book";
    writeJson(file, state);
    expect(open).toThrow("设备互联配置已损坏");
  });

  it.each([false, true])("keeps identity, source binding and NAT relay address after finalizing (local config=%s)", (local) => {
    const { open, read, old, env, file, authority } = fixture(local);
    const m = open(), op = randomUUID(), cand = candidate();
    const endpoints = new PublicEndpointsService({
      devices: m, env: env as unknown as EnvManager, connector: {} as never, ingress: {} as never,
      getDeviceView: () => m.view(boot.listenPort, origin),
      getSshConnectionHost: cid => cid === connectionId ? host : undefined,
      getLocalSshHost: deviceId => m.findSshResolvedHost(deviceId),
    });
    const before = endpoints.getNodeStatus(id);
    expect(before.effectiveOrigin).toBe("https://" + host + ":" + access.port);
    const { device, syncToken } = m.upgradeSshStandby(id, op, cand, boot);
    expect(device.id).toBe(old.id);
    expect(device.clientToken === old.clientToken).toBe(true);
    expect(device.rootDir).toBe("/workspace");
    expect(device.publicAccess).toEqual(access);
    expect(env.broadcastClusterTopology).not.toHaveBeenCalled();
    expect(m.getSshRecord(id)).toBeUndefined();
    expect(m.getSshStandbyOperation(id)).toBe(op);
    expect(m.authenticateRelayEnv(old.envToken)).toBe(id);
    expect(m.authenticateEnv(old.envToken)).toBeUndefined();
    expect(m.authenticateEnv(cand.envToken)).toBe(id);
    expect(m.authenticateRelayEnv(cand.envToken)).toBe(id);
    expect(m.resolveSyncSecret(id) === syncToken).toBe(true);
    expect(authority(m, old.clientToken)).toMatchObject({ canManageDevices: false, canManageStandby: false, hasOwnerHubControl: false });
    const topo = m.buildClusterTopology(boot.listenPort, origin);
    expect(topo.hubs.find(h => h.nodeId === id)?.urls).toEqual(["http://192.168.11.14:18302"]);
    const exposed = JSON.stringify([m.view(boot.listenPort, origin), topo]);
    for (const val of [cand.envToken, old.envToken, old.clientToken, op, syncToken]) expect(exposed.includes(val)).toBe(false);
    expect(endpoints.getNodeStatus(id)).toEqual(before);
    expect(m.finalizeSshStandby(id, randomUUID())).toBe(false);
    expect(m.finalizeSshStandby(id, op)).toBe(true);
    expect(endpoints.getNodeStatus(id)).toEqual(before);
    expect(m.authenticateRelayEnv(old.envToken)).toBeUndefined();
    expect(JSON.stringify(read()).includes(old.envToken)).toBe(false);
    const next = open();
    expect(next.getSshStandbyOperation(id)).toBeUndefined();
    expect(next.rollbackSshStandby(id, op)).toBe(false);
    expect(next.getStandbyRecord(id)?.clusterManagementRole).toBe("headless-restricted");
    expect(authority(next, old.clientToken).hasOwnerHubControl).toBe(false);
    const bound = [{ id, name: id }];
    if (local) {
      expect(next.findSshDevicesByLocalHost("linux")).toEqual(bound);
      expect(next.findSshResolvedHost(id)).toBe(host);
      writeJson(file, { ...read(), localNodeId: "book", primaryNodeId: "book" });
      expect(open().findSshDevicesByLocalHost("linux", "mini")).toEqual(bound);
    } else {
      expect(next.findSshDevicesByConnectionId(connectionId)).toEqual(bound);
      next.setDeviceStandby(id, false, boot);
      expect(next.findSshDevicesByConnectionId(connectionId)).toEqual(bound);
      expect(next.getNodePublicAccess(id)).toEqual(access);
      expect(authority(next, old.clientToken).hasOwnerHubControl).toBe(false);
      next.remove(id);
      expect(next.findSshDevicesByConnectionId(connectionId)).toEqual([]);
    }
  });

  it.each([false, true])("recovers rollback on restart without reviving an old operation (local config=%s)", local => {
    const { open, old, env, ssh } = fixture(local);
    const m = open(), op = randomUUID(), cand = candidate();
    m.upgradeSshStandby(id, op, cand, boot);
    const mid = open();
    expect(mid.listSshStandbyOperations()).toEqual([{ deviceId: id, operationId: op }]);
    expect(mid.getSshStandbyRollback(id, op)?.ssh).toEqual(ssh);
    expect(mid.getSshStandbyRollback(id, randomUUID())).toBeUndefined();
    expect(mid.rollbackSshStandby(id, randomUUID())).toBe(false);
    expect(() => mid.setDeviceStandby(id, false, boot)).toThrow("交接");
    mid.rename(id, "Renamed");
    const changed = { ...access, port: 18721 };
    mid.setDevicePublicAccess(id, changed);
    expect(mid.rollbackSshStandby(id, op)).toBe(true);
    expect(env.setDeviceCredential.mock.lastCall?.[1] === old.envToken).toBe(true);
    const restored = open();
    expect(restored.sshRecords).toEqual([ssh]);
    expect(restored.getStandbyRecord(id)).toBeUndefined();
    expect(restored.getNodePublicAccess(id)).toEqual(changed);
    expect(restored.authenticateEnv(old.envToken)).toBe(id);
    expect(restored.authenticateRelayEnv(cand.envToken)).toBeUndefined();
    expect(restored.view(boot.listenPort, origin).devices.find(d => d.id === id)?.name).toBe("Renamed");
    const op2 = randomUUID();
    restored.upgradeSshStandby(id, op2, candidate(), boot);
    expect(restored.rollbackSshStandby(id, op)).toBe(false);
    restored.remove(id);
    expect(restored.rollbackSshStandby(id, op2)).toBe(false);
    expect(restored.authenticateRelayEnv(old.envToken)).toBeUndefined();
  });

  it("omits rollback credentials from other replicas and only permits committed standby promotion", async () => {
    const { open, read, old } = fixture();
    const m = open(), op = randomUUID();
    let pub = "";
    const c = await createClusterSyncFixture({ hubId: m.hubId, serviceOverrides: {
      resolveStandbyPublicKey: target => target === id || target === "standby" ? pub : undefined,
    } });
    pub = c.sKeys.x25519PublicKey;
    const save = async () => {
      writeJson(path.join(c.primary.hubStateDir, "devices.json"), read());
      return (await c.service.flushNow()).generation;
    };
    withSqliteDb(path.join(c.primary.hubStateDir, "kulo.sqlite"), db => db.exec("CREATE TABLE example (id INTEGER PRIMARY KEY)"));
    try {
      const before = await save();
      const { syncToken } = m.upgradeSshStandby(id, op, candidate(), { ...boot, nodeId: "primary" });
      const mid = await save();
      await expect(c.service.serveFile(id, randomUUID(), { generation: before, relPath: "devices.json" })).rejects.toMatchObject({ status: 410 });
      await c.peer.syncForHandover(mid);
      const replicated = () => readJson<DeviceState>(c.peer.replicaDir, "devices.json");
      const staged = replicated();
      const target = staged.devices.find(d => d.id === id);
      expect(target).toMatchObject({ standby: false, publicAccess: access, clusterManagementRole: "headless-restricted" });
      for (const value of [old.envToken, op, syncToken]) expect(JSON.stringify(staged).includes(value)).toBe(false);
      await expect(applyReplicaForPromotion(c.standby, { nodeId: id, targetEpoch: 2, reason: "failover", keyStore: c.sKs })).rejects.toThrow("过期");
      m.finalizeSshStandby(id, op);
      await c.peer.syncForHandover(await save());
      expect(replicated().devices.find(d => d.id === id)?.standby).toBe(true);
    } finally { vi.restoreAllMocks(); }
  });

  it("keeps probes available but restricts offline promotion to a paired interactive computer", async () => {
    const { open, read, old, book, dir } = fixture();
    const m = open();
    m.upgradeSshStandby(id, randomUUID(), candidate(), boot);
    const paths = resolveClusterPaths(dir);
    const phone = makePairedPeer("phone", "ios"), ssh = makePairedPeer("legacy", "ssh");
    const replica = path.join(paths.standbyDir, "replica", "devices.json");
    const state = read();
    writeJson(replica, { ...state, devices: [...state.devices, phone, ssh] }, 0o600);
    const bridge = createStandbyHostBridge({ paths });
    const promote = vi.fn(async () => ({ receipt: { status: "switching" }, start: vi.fn() }));
    const ctrl = createPeerClusterController({
      st: { cfg: { ...old, deviceId: id, version: 1, hubUrl: origin, hubId: m.hubId }, hub: new URL(origin), act: { origin } as never, closed: false, prom: false, resumeUntil: 0 },
      standby: { ...bridge, canPromote: () => true }, roles: { canLeave: true, promote } as never,
      ep: { isPrimaryCurrentlyReachable: async () => false } as never, nonceGuard: new ClusterNonceGuard(), observed: new Map(),
      probeMs: 1000, offMs: 1000, minFails: 2, isRegistered: () => true, isStandby: () => true, isOnline: () => false, canUpgrade: () => false,
      curSync: () => ({ state: "synced" }), switchPrimary: vi.fn(), switchRouteOrigin: vi.fn(), probeConnection: vi.fn(),
    });
    const send = async (caller: typeof old, status = false) => {
      const method = status ? "GET" : "POST", url = status ? "/_kulo/cluster/status" : "/_kulo/cluster/promote";
      const body = status ? undefined : "{}";
      const { header } = createClusterAuthHeader({ secret: caller.clientToken, nodeId: caller.id, method, pathWithQuery: url, body });
      const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
        method, url, headers: { [CLUSTER_AUTH_HEADER]: header, "content-type": "application/json" },
      }) as unknown as IncomingMessage;
      let code = 0;
      const res = { writeHead: (v: number) => { code = v; return res; }, end: () => {}, once: () => res } as unknown as ServerResponse;
      await ctrl.handleRemoteCluster(req, res);
      return code;
    };
    await expect(ctrl.executeLocalPromotion({ reason: "failover" })).rejects.toMatchObject({ status: 403 });
    for (const device of [phone, ssh, old]) {
      expect(await send(device, true)).toBe(200);
      expect(await send(device)).toBe(403);
    }
    expect(promote).not.toHaveBeenCalled();
    expect(await send(book)).toBe(202);
    expect(promote).toHaveBeenCalledOnce();
    writeJson(replica, { ...read(), revokedIds: [book.id] });
    expect(bridge.canManageStandby?.(book.id)).toBe(false);
  });
});
