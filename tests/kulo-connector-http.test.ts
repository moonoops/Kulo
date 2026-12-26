import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import type { KuloHub } from "@kulo/hub";
import { fingerprint } from "../packages/env/src/connectors/cli-runner.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

const base = "/api/connections", discoverPath = base + "/discover", bindPath = base + "/bind";
const path = (record: P.ConnectionRecordView) => base + "/" + encodeURIComponent(record.id);
const removePath = (record: P.ConnectionRecordView) => path(record) + "?expectedRevision=" + record.revision;
type Discovery = { candidates: P.ConnectionCandidate[] };
type Saved = { connection: P.ConnectionRecordView };
const privateFingerprint = "ab".repeat(32), pairedFingerprint = "cd".repeat(32);
const publicOnly = (value: unknown) => {
  const text = JSON.stringify(value);
  expect(text).not.toMatch(/accountFingerprint|identityPublicKey|credentialRef/);
  expect(text).not.toContain(privateFingerprint);
  expect(text).not.toContain(pairedFingerprint);
};
afterEach(() => vi.restoreAllMocks());

// Keep the HTTP server, authentication, discovery tokens, serial queue and durable connection manager real.
// Only the machines and their application responses are virtual.
function pairedEnvs(hub: KuloHub) {
  const env = (id: string, name: string, platform: NodeJS.Platform, kind: P.EnvNodeDescriptor["kind"] = "reverse-ws") =>
    makeEnvDescriptor({ id, name, kind, platform, executionKind: "pi-env", connectedAt: 100, capabilities: [P.DEVICE_CONNECTORS_CAPABILITY] });
  const mac = env(hub.envManager.localEnvId, "Studio", "darwin", "local");
  const pc = env("paired-pc", "Studio", "win32");
  const old = { ...env("old-env", "Old", "linux"), capabilities: [] };
  const offline = { ...env("offline", "Offline", "darwin"), online: false };
  const unpaired = env("unpaired", "Not in the cluster", "linux");
  const envs = [mac, pc, old, offline, unpaired];
  const controller = hub._rt.deviceController!;
  const view = controller.view();
  const peers: P.InterconnectedDevice[] = [pc, old, offline].map(e => ({
    id: e.id, name: e.name, rootDir: e.rootDir, kind: "reverse-ws", deviceKind: "computer", status: e.online ? "online" : "offline",
  }));
  vi.spyOn(controller, "view").mockImplementation(() => ({ ...view, enabled: true, devices: peers }));
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => envs.map(e => ({ ...e })));
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => envs.find(e => e.id === id));
  const accounts = new Map<string, P.DeviceConnectorCandidate[]>([
    [mac.id, [{ driverId: "gh", ready: true, accountLabel: "Personal", accountFingerprint: privateFingerprint },
      { driverId: "mail", ready: false }, { driverId: "lark-cli", profile: "default", ready: true, accountLabel: "Personal", accountFingerprint: privateFingerprint }]],
    [pc.id, [{ driverId: "gh", ready: true, accountLabel: "Office", accountFingerprint: pairedFingerprint },
      { driverId: "lark-cli", profile: "default", ready: true, accountLabel: "Office", accountFingerprint: pairedFingerprint },
      { driverId: "mail", ready: true }]],
  ]);
  const calls = vi.spyOn(hub.envManager, "callConnector").mockImplementation(async (id, req) => {
    if (req.action === "discover" && req.driverId === "device") return { ok: true, data: structuredClone(accounts.get(id) ?? []) };
    if (req.driverId === "mail" && req.action === "probe" && id === mac.id) return { ok: true, data: { username: "Mail account" } };
    return { ok: false, code: "invalid_request" };
  });
  return { mac, pc, peers, envs, accounts, calls };
}

async function fixture() {
  const fx = await createHubFixture({ prefix: "kulo-connector-http-" });
  const { api } = await fx.startHttpServer();
  const machines = pairedEnvs(fx.hub);
  const discover = async () => {
    const result = await api.get<Discovery>(discoverPath);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    publicOnly(result.data);
    return result.data.candidates;
  };
  const list = async () => {
    const result = await api.get<P.ConnectionWorkspaceSnapshot>(base);
    expect(result.status).toBe(200);
    publicOnly(result.data);
    return result.data.connections;
  };
  const bind = async (candidate: P.ConnectionCandidate, extra: Omit<P.ConnectionBindRequest, "candidateId"> = {}) => {
    const result = await api.post<Saved>(bindPath, { candidateId: candidate.id, ...extra });
    expect(result.status).toBe(201);
    publicOnly(result.data);
    return result.data.connection;
  };
  const gh = (rows: P.ConnectionCandidate[], deviceId = machines.pc.id) => rows.find(r => r.driverId === "gh" && r.deviceId === deviceId)!;
  return { ...fx, ...machines, api, discover, list, bind, gh };
}

describe("device connector HTTP contract", () => {
  it("keeps a Linux host, a PC and two Macs independent across renames and reconnects", async () => {
    const { api, peers, envs, accounts, calls, discover, list, bind, mac, pc } = await fixture();
    for (const [id, platform] of [["hub-linux", "linux"], ["mac-mini", "darwin"]] as const) {
      const node = makeEnvDescriptor({ id, name: "Studio", platform, kind: "reverse-ws", connectedAt: 90, capabilities: [P.DEVICE_CONNECTORS_CAPABILITY] });
      envs.push(node);
      peers.push({ id, name: node.name, rootDir: node.rootDir, kind: "reverse-ws", status: "online", deviceKind: "computer" });
      accounts.set(id, [{ driverId: "gh", ready: true, accountLabel: "Office", accountFingerprint: pairedFingerprint }]);
    }
    const candidates = (await discover()).filter(c => c.driverId === "gh");
    const ids = [mac.id, pc.id, "hub-linux", "mac-mini"];
    expect(calls.mock.calls.map(([id]) => id)).toEqual(ids);
    expect(candidates.map(c => c.deviceId)).toEqual(ids);
    expect(calls.mock.calls.every(([, req]) => req.action === "discover")).toBe(true);
    const saved = await Promise.all(candidates.map(c => bind(c, { remark: "工作" })));
    const linux = saved[2]!, mini = saved[3]!;
    expect(new Set(saved.map(r => r.id)).size).toBe(4);
    expect((await api.patch(path(linux), { expectedRevision: 1, allAgentsAvailable: true })).status).toBe(200);
    envs.find(d => d.id === linux.deviceId)!.name = "Linux build host";
    pc.online = false;
    expect((await api.del(removePath(mini))).status).toBe(200);
    const current = await list();
    expect(current).toHaveLength(3);
    expect(current.find(c => c.id === linux.id)).toMatchObject({ deviceId: linux.deviceId, deviceName: "Linux build host", allAgentsAvailable: true });
    expect(current.find(c => c.deviceId === pc.id)).toMatchObject({ deviceStatus: "offline", allAgentsAvailable: false });
    expect(current.find(c => c.deviceId === mac.id)?.allAgentsAvailable).toBe(false);
    pc.online = true;
    pc.connectedAt++;
    expect((await list()).find(c => c.deviceId === pc.id)?.deviceStatus).toBeUndefined();
    expect((await discover()).filter(c => c.driverId === "gh").map(c => c.deviceId)).toEqual([mini.deviceId]);
  });

  it("keeps discovery read-only, distinguishes two accounts on same-name computers, and changes only the selected binding", async () => {
    const { api, calls, mac, pc, discover, list, bind, gh, hub } = await fixture();
    const rows = await discover();
    expect(calls.mock.calls.map(([id, req]) => [id, req])).toEqual([mac, pc].map(e => [e.id, { driverId: "device", action: "discover" }]));
    expect(rows.filter(c => c.driverId === "lark-cli").map(c => [c.deviceId, c.deviceName, c.profile, c.accountLabel])).toEqual([
      [mac.id, "Studio", "default", "Personal"], [pc.id, "Studio", "default", "Office"],
    ]);
    expect(rows.filter(c => c.driverId === "mail")).toEqual([expect.objectContaining({ deviceId: mac.id, ready: false })]);
    expect(new Set(rows.map(c => c.id)).size).toBe(rows.length);
    for (const row of rows) expect(row.expiresAt).toBeGreaterThan(Date.now());
    expect(await list()).toEqual([]);
    const office = await bind(gh(rows), { remark: "  工作  " });
    expect(office).toMatchObject({ revision: 1, kind: "connector", transport: "cli", driverId: "gh", deviceId: pc.id,
      accountLabel: "Office", remark: "工作", allAgentsAvailable: false });
    expect(calls.mock.calls.at(-1)?.slice(0, 2)).toEqual([pc.id, { driverId: "device", action: "discover", driverIds: ["gh"] }]);
    expect(hub.connectionManager.listDeviceConnections().find(c => c.id === office.id)?.accountFingerprint === pairedFingerprint).toBe(true);
    const next = await discover();
    expect(gh(next)).toBeUndefined();
    const personal = await bind(gh(next, mac.id), { allAgentsAvailable: true });
    expect(personal.id).not.toBe(office.id);
    expect(personal).toMatchObject({ deviceId: mac.id, accountLabel: "Personal", allAgentsAvailable: true });
    const shared = await api.patch<Saved>(path(office), { expectedRevision: office.revision, allAgentsAvailable: true });
    expect(shared.status).toBe(200);
    publicOnly(shared.data);
    expect(shared.data.connection).toMatchObject({ revision: 2, remark: "工作", allAgentsAvailable: true });
    const cleared = await api.patch<Saved>(path(office), { expectedRevision: 2, remark: "" });
    expect(cleared.status).toBe(200);
    expect(cleared.data.connection.remark).toBeUndefined();
    expect(cleared.data.connection.allAgentsAvailable).toBe(true);
    const noChange = await api.patch<Saved>(path(office), { expectedRevision: 3, allAgentsAvailable: true });
    expect(noChange.data.connection.revision).toBe(3);
    expect((await api.del(removePath(office))).status).toBe(409);
    expect((await api.del(path(office))).status).toBe(409);
    expect((await api.del(removePath(cleared.data.connection))).status).toBe(200);
    expect(await list()).toEqual([personal]);
    expect(gh(await discover())).toMatchObject({ deviceId: pc.id, accountLabel: "Office" });
  });

  it("restores the bound device, remark and visibility after restart without restoring unused candidates", async () => {
    const first = await fixture();
    const rows = await first.discover();
    const office = await first.bind(first.gh(rows), { remark: "Office PC", allAgentsAvailable: true });
    const stale = first.gh(rows, first.mac.id);
    const { stateDir, identityDir, localEnvRoot } = first;
    await first.close();
    const next = await createHubFixture({ config: { stateDir, identityDir, localEnvRoot } });
    const { api } = await next.startHttpServer();
    const { calls } = pairedEnvs(next.hub);
    const view = await api.get<P.ConnectionWorkspaceSnapshot>(base);
    expect(view.status).toBe(200);
    publicOnly(view.data);
    expect(view.data.connections).toEqual([office]);
    expect((await api.post(bindPath, { candidateId: stale.id })).status).toBe(409);
    expect(calls).not.toHaveBeenCalled();
  });

  it("starts synchronization for the chosen Feishu account only and disconnects two default profiles independently", async () => {
    const { hub, api, accounts, calls, mac, pc, discover, bind, list } = await fixture();
    const openId = (id: string) => id === pc.id ? "ou_office" : "ou_personal";
    const identity = (id: string) => fingerprint(["cli_app", openId(id)]);
    for (const [id, rows] of accounts) rows.find(r => r.driverId === "lark-cli")!.accountFingerprint = identity(id);
    const invoke = calls.getMockImplementation()!;
    calls.mockImplementation(async (id, req, ...args) => {
      if (req.driverId !== "lark-cli") return invoke(id, req, ...args);
      if (req.accountFingerprint !== identity(id) || req.profile !== "default") return { ok: false, code: "account_changed" };
      const response = req.args[0] === "auth"
        ? { appId: "cli_app", identities: { user: { openId: openId(id), userName: "Account", available: true, tokenStatus: "valid", scope: "search:message" } } }
        : { ok: true, identity: "user", data: req.args[0] === "im" ? { messages: [] } : { items: [] } };
      return { ok: true, data: { ok: true, stdout: JSON.stringify(response), stderr: "" } };
    });
    const rows = await discover();
    const add = (deviceId: string) => bind(rows.find(c => c.driverId === "lark-cli" && c.deviceId === deviceId)!);
    const syncing = async () => {
      calls.mockClear();
      await hub.larkConnector.syncNow();
      return new Set(calls.mock.calls.flatMap(([id, req]) => req.driverId === "lark-cli" && req.args[0] !== "auth" ? [id] : []));
    };
    const office = await add(pc.id);
    await hub.larkConnector.syncNow();
    expect(calls.mock.calls.some(([id, req]) => req.driverId === "lark-cli" && id !== pc.id)).toBe(false);
    expect(await syncing()).toEqual(new Set([pc.id]));
    const personal = await add(mac.id);
    await hub.larkConnector.syncNow();
    expect(await syncing()).toEqual(new Set([pc.id, mac.id]));
    expect((await api.del(removePath(office))).status).toBe(200);
    expect(await list()).toEqual([personal]);
    await hub.larkConnector.syncNow();
    expect(await syncing()).toEqual(new Set([mac.id]));
    expect((await api.del(removePath(personal))).status).toBe(200);
    expect(await syncing()).toEqual(new Set());
    expect((await hub.larkConnector.status()).enabled).toBe(false);
  });

  it("rejects forged fields, cross-origin mutation, and replay without touching other devices", async () => {
    const { api, discover, bind, list, gh, calls } = await fixture();
    expect((await api.get(discoverPath, { token: null })).status).toBe(401);
    const cross = { headers: { origin: "https://untrusted.invalid" } };
    expect((await api.get(discoverPath, cross)).status).toBe(403);
    expect(calls).not.toHaveBeenCalled();
    const candidate = gh(await discover());
    calls.mockClear();
    const body = { candidateId: candidate.id };
    expect((await api.post(bindPath, body, cross)).status).toBe(403);
    expect((await api.post(bindPath, { candidateId: randomUUID() })).data).toMatchObject({ code: "connection_candidate_expired" });
    for (const extra of [{ accountFingerprint: privateFingerprint }, { deviceId: "local" }, { driverId: "mail" }, { profile: "other" }]) {
      const r = await api.post(bindPath, { ...body, ...extra });
      expect(r.status).toBe(400);
      publicOnly(r.data);
    }
    expect(calls).not.toHaveBeenCalled();
    const record = await bind(candidate);
    expect((await api.post(bindPath, body)).status).toBe(409);
    const patch = { expectedRevision: record.revision, remark: "new" };
    expect((await api.patch(path(record), patch, cross)).status).toBe(403);
    expect((await api.del(removePath(record), undefined, cross)).status).toBe(403);
    for (const extra of [{ driverId: "messages" }, { allAgentsAvailable: 1 }, { remark: 1 }, { remark: "x".repeat(121) }]) {
      expect((await api.patch(path(record), { ...patch, ...extra })).status).toBe(400);
    }
    expect((await api.patch(path(record), { remark: "overwrite" })).status).toBe(409);
    expect(await list()).toEqual([record]);
  });

  it.each(["expired", "account", "reconnected", "lost peer", "offline", "signed out"])("rejects a candidate after %s", async change => {
    const { api, pc, peers, accounts, discover, list, gh } = await fixture();
    const candidate = gh(await discover());
    const account = accounts.get(pc.id)![0]!;
    if (change === "account") account.accountFingerprint = privateFingerprint;
    if (change === "reconnected") pc.connectedAt++;
    if (change === "offline") pc.online = false;
    if (change === "lost peer") peers.length = 0;
    if (change === "signed out") account.ready = false;
    const clock = change === "expired" ? vi.spyOn(Date, "now").mockReturnValue(candidate.expiresAt! + 1) : undefined;
    try {
      const response = await api.post(bindPath, { candidateId: candidate.id });
      expect(response.status).toBe(409);
      expect(response.data).toMatchObject({ code: change === "signed out" ? "connection_auth_required" : "connection_candidate_expired" });
      publicOnly(response.data);
    } finally { clock?.mockRestore(); }
    expect(await list()).toEqual([]);
  });

  it("serializes duplicate binds from different discovery calls and concurrent edits against the same version", async () => {
    const { api, discover, gh, list } = await fixture();
    const [one, two] = await Promise.all([discover(), discover()]);
    const add = (rows: P.ConnectionCandidate[]) => api.post<Saved>(bindPath, { candidateId: gh(rows).id });
    const results = await Promise.all([add(one), add(two)]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const [record] = await list();
    const edit = (remark: string) => api.patch<Saved>(path(record!), { expectedRevision: record!.revision, remark });
    const edits = await Promise.all([edit("A"), edit("B")]);
    expect(edits.map(r => r.status).sort()).toEqual([200, 409]);
    const accepted = edits.find(r => r.ok)!.data.connection;
    expect(accepted.revision).toBe(2);
    expect(await list()).toEqual([accepted]);
    expect((await api.del(removePath(record!))).status).toBe(409);
    expect(await list()).toEqual([accepted]);
  });

  it("scopes discovery to the requesting computer and leaves the original candidate usable after an unauthorized bind", async () => {
    const { hub, startHttpServer } = await createHubFixture({ config: { envTokens: { fixture: randomUUID() } } });
    const { api } = await startHttpServer();
    const invite = await api.post<P.DeviceInvitation>("/api/devices/invitations", { name: "Second desktop", hubUrl: "http://192.0.2.1:7788" });
    expect(invite.status).toBe(201);
    const { inviteToken } = P.parseDeviceJoinInput(invite.data.command);
    const peer = await api.post<P.DevicePeerConfig>("/api/devices/pair", {
      inviteToken, info: { hostname: "second", platform: "linux", arch: "arm64", release: "test", cpu: "test", memoryBytes: 1, ips: [] },
    }, { token: null });
    expect(peer.status).toBe(200);
    const other = { token: peer.data.clientToken };
    const { pc, calls } = pairedEnvs(hub);
    const scan = await api.get<Discovery>(discoverPath, other);
    expect(scan.status).toBe(200);
    const candidate = scan.data.candidates.find(c => c.driverId === "gh" && c.deviceId === pc.id)!;
    const body = { candidateId: candidate.id };
    calls.mockClear();
    expect((await api.post(bindPath, body)).data).toMatchObject({ code: "connection_candidate_expired" });
    expect(calls).not.toHaveBeenCalled();
    const bound = await api.post<Saved>(bindPath, body, other);
    expect(bound.status).toBe(201);
    expect(bound.data.connection).toMatchObject({ deviceId: pc.id, accountLabel: "Office" });
    expect((await api.del(removePath(bound.data.connection), undefined, other)).status).toBe(200);
  });

  it("rechecks the paired device session when reconnect races an in-flight bind", async () => {
    const { api, pc, discover, gh, list, calls, accounts } = await fixture();
    const candidate = gh(await discover());
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    calls.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return { ok: true, data: structuredClone(accounts.get(pc.id)) };
    });
    const pending = api.post(bindPath, { candidateId: candidate.id });
    await started.promise;
    pc.connectedAt++;
    release.resolve();
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.data).toMatchObject({ code: "connection_candidate_expired" });
    expect(await list()).toEqual([]);
  });

  it("degrades one failed device scan to partial discovery and keeps device error details private", async () => {
    const { discover, mac, pc, calls } = await fixture();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = calls.getMockImplementation()!;
    calls.mockImplementation(async (id, ...args) => id === mac.id
      ? { ok: false, code: "timeout", error: "PRIVATE_FAILURE_MARKER" } : before(id, ...args));
    const rows = await discover();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(c => c.deviceId === pc.id)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_FAILURE_MARKER");
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_FAILURE_MARKER");
  });

  it("prompts the selected Mac for native permission only after the user chooses Mail", async () => {
    const { mac, discover, bind, calls } = await fixture();
    const mail = (await discover()).find(c => c.driverId === "mail")!;
    expect(calls.mock.calls.every(([, req]) => req.action === "discover")).toBe(true);
    const saved = await bind(mail);
    expect(saved).toMatchObject({ driverId: "mail", transport: "native", deviceId: mac.id, accountLabel: "Mail account", allAgentsAvailable: false });
    expect(calls.mock.calls.at(-1)?.slice(0, 2)).toEqual([mac.id, { driverId: "mail", action: "probe", requestPermission: true }]);
  });

  it.skipIf(!hasWatchTestConnector)("does not let a paired legacy phone, tablet or Watch mutate a connector using credential routes", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const { pc } = pairedEnvs(f.hub);
    const scan = await f.admin(discoverPath);
    expect(scan.status).toBe(200);
    const candidate = ((await scan.json()) as Discovery).candidates.find(c => c.deviceId === pc.id && c.driverId === "gh")!;
    const result = await f.admin(bindPath, "POST", { candidateId: candidate.id });
    expect(result.status).toBe(201);
    const { connection } = await result.json() as Saved;
    const tablet = await f.pairAndroid();
    for (const actor of [f.phone, tablet, f.watch]) {
      const request = (url: string, method: string, body?: unknown) => f.request(url, method, body, actor.clientToken);
      expect((await request(discoverPath, "GET")).status).toBe(403);
      expect((await request(bindPath, "POST", { candidateId: candidate.id })).status).toBe(403);
      expect((await request(base, "POST", { id: connection.id, expectedRevision: 1, kind: "account", name: "Overwrite" })).status).toBe(403);
      expect((await request(path(connection), "PATCH", { expectedRevision: 1, allAgentsAvailable: true })).status).toBe(403);
      expect((await request(path(connection), "DELETE")).status).toBe(403);
      expect((await request(removePath(connection), "DELETE")).status).toBe(403);
    }
    expect(f.hub.connectionManager.getConnectionRecord(connection.id)).toEqual(connection);
  });
});
