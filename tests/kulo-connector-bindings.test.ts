import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { WebConnectionApplications, type ConnectionApplicationBackend } from "../packages/hub/src/connection-applications.js";
import { createTestVault, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createDeferred, createGate, registerCleanup, useTempDir } from "./helpers/temp-env.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const gh = (deviceId = "pc") => ({ driverId: "gh" as const, profile: "default", deviceId, accountFingerprint: hash(deviceId) });
const issue: P.ConnectionUseOperation = { kind: "app", action: "list_issues", params: { owner: "repo", repo: "fixture", limit: 1 } };
afterEach(() => vi.restoreAllMocks());

function fixture(applications?: ConnectionApplicationBackend) {
  const stateDir = useTempDir("kulo-binding-"), { vault } = createTestVault({ stateDir });
  const open = () => {
    const mgr = new KuloConnections({ stateDir, vault, applications });
    registerCleanup(() => mgr.closeAsync());
    return mgr;
  };
  return { open, mgr: open(), vault, file: join(stateDir, "connections.json"), bindings: join(stateDir, "device-connections.json") };
}

describe("persistent device and account identity", () => {
  it("allows duplicate labels, preserves legacy access defaults, and refuses identity edits", async () => {
    const { open, mgr, file, bindings } = fixture();
    const one = await mgr.registerDevice({ ...gh(), remark: "工作" });
    const two = await mgr.registerDevice({ ...gh("studio"), remark: "工作", allAgentsAvailable: true });
    await expect(mgr.registerDevice({ ...gh(), accountFingerprint: hash("different") })).rejects.toMatchObject({ code: "connection_application_exists" });
    await expect(mgr.save({ ...one, expectedRevision: 1, kind: "api-key" })).rejects.toThrow();
    await expect(mgr.describe({ id: one.id, expectedRevision: 1, name: "change" })).rejects.toThrow();
    await expect(mgr.prepare({ clientId: "test", connectionId: one.id })).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
    const doc = JSON.parse(readFileSync(bindings, "utf8"));
    expect(doc.version).toBe(2);
    if (process.platform !== "win32") expect(statSync(bindings).mode & 0o777).toBe(0o600);
    delete doc.records[one.id].allAgentsAvailable;
    writeFileSync(bindings, JSON.stringify(doc));
    const re = open();
    expect(re.getConnectionRecord(one.id)).toMatchObject({ allAgentsAvailable: false, remark: "工作" });
    expect(re.getConnectionRecord(two.id)).toMatchObject({ allAgentsAvailable: true, remark: "工作" });
    const updated = await re.updateAccess(two.id, { expectedRevision: 1, remark: "" });
    expect(updated.remark).toBeUndefined();
    expect(updated.allAgentsAvailable).toBe(true);
    expect(open().getConnectionRecord(two.id)?.remark).toBeUndefined();
    expect(re.listDeviceConnections()[1]?.accountFingerprint).toBe(gh("studio").accountFingerprint);
    const publicData = JSON.stringify(await re.snapshot());
    expect(publicData).not.toContain("accountFingerprint");
    expect(publicData).not.toContain(gh().accountFingerprint);
    expect(publicData).not.toContain("credentialRef");
    doc.records[one.id].driverId = "shell";
    writeFileSync(bindings, JSON.stringify(doc));
    expect(open).toThrow();
  });

  it("retains device identities through a v1 rewrite without restoring a disconnected device", async () => {
    const { open, mgr, file, bindings, vault } = fixture();
    const key = randomUUID();
    const old = await mgr.save({ kind: "api-key", name: "API", url: "https://example.test", secrets: { apiKey: key } });
    const device = await mgr.registerDevice({ ...gh(), remark: "Work", allAgentsAvailable: true });
    expect(readFileSync(bindings, "utf8")).not.toContain(key);
    const rewrite = () => {
      const { version, connections, inputs, imports, requests } = JSON.parse(readFileSync(file, "utf8"));
      expect(Object.keys(connections)).toEqual([old.id]);
      connections[old.id].name = "Edited by v1";
      writeFileSync(file, JSON.stringify({ version, connections, inputs, imports, requests }));
    };
    rewrite();
    const upgraded = open();
    expect(upgraded.getConnectionRecord(old.id)?.name).toBe("Edited by v1");
    expect((await vault.get("connection:" + old.id))?.apiKey === key).toBe(true);
    expect(upgraded.listDeviceConnections()).toMatchObject([{ id: device.id, deviceId: "pc", remark: "Work", allAgentsAvailable: true }]);
    await upgraded.remove(device.id, device.revision);
    rewrite();
    expect(existsSync(bindings)).toBe(false);
    expect(open().listDeviceConnections()).toEqual([]);
  });

  it("rejects duplicate ids across the two stores, invalid versions and redirected writes", async () => {
    const { open, mgr, file, bindings } = fixture();
    const old = await mgr.save({ kind: "api-key", name: "API", url: "https://example.test" });
    const device = await mgr.registerDevice(gh());
    const record = JSON.parse(readFileSync(bindings, "utf8")).records[device.id];
    writeFileSync(bindings, JSON.stringify({ version: 2, records: { [old.id]: { ...record, id: old.id } } }));
    expect(open).toThrow();
    writeFileSync(bindings, JSON.stringify({ version: 99, records: {} }));
    expect(open).toThrow();
    if (process.platform !== "win32") {
      const other = fixture();
      const before = readFileSync(file);
      symlinkSync(file, other.bindings);
      expect(other.open).toThrow("连接记录路径无效");
      await expect(other.mgr.registerDevice(gh())).rejects.toThrow("连接记录路径无效");
      expect(readFileSync(file)).toEqual(before);
    }
  });

  it("binds API accounts to provider IDs, even across display-name changes, and isolates credentials", async () => {
    const a = randomUUID(), b = randomUUID();
    const accounts = new Map([[a, { username: "same", accountFingerprint: hash("acct1") }], [b, { username: "same", accountFingerprint: hash("acct2") }]]);
    const execute = vi.fn<ConnectionApplicationBackend["execute"]>(async (_id, secrets) => ({ kind: "app", output: secrets.apiKey === b ? "second" : "first" }));
    const { mgr, vault, file, open } = fixture({ probe: async (_id, s) => accounts.get(s.apiKey!)!, execute });
    const add = (apiKey: string) => mgr.save({ name: "GitHub", kind: "app", appId: "github", secrets: { apiKey } });
    const first = await add(a), second = await add(b);
    accounts.get(a)!.username = "renamed";
    await expect(add(a)).rejects.toMatchObject({ code: "connection_application_exists" });
    expect(first.id).not.toBe(second.id);
    expect((await mgr.snapshot()).applications?.filter(a => a.id === "github").map(a => a.connectionId)).toEqual([first.id, second.id]);
    expect(readFileSync(file, "utf8")).not.toContain(a);
    expect(JSON.stringify(await mgr.snapshot())).not.toContain(hash("acct1"));
    await expect(mgr.updateAccess(first.id, { expectedRevision: 1, remark: a })).rejects.toThrow();
    const re = open();
    await re.initialize();
    re.grant("task", 1, [second.id, first.id]);
    expect((await re.use("task", 1, first.id, issue)).output).toBe("first");
    expect((await re.use("task", 1, second.id, issue)).output).toBe("second");
    accounts.get(a)!.accountFingerprint = hash("switched");
    await expect(re.use("task", 1, first.id, issue)).rejects.toMatchObject({ code: "connection_application_identity_changed" });
    expect(execute).toHaveBeenCalledTimes(2);
    expect((await re.test(first.id)).connection.status).toBe("error");
    expect(re.hasGrant("task", 1, second.id)).toBe(true);
    await re.remove(first.id);
    expect(await vault.get("connection:" + first.id)).toBeUndefined();
    expect((await vault.get("connection:" + second.id))?.apiKey === b).toBe(true);
  });

  it("compares the immutable service identity separately from the display name", async () => {
    let id = 42;
    const applications = new WebConnectionApplications({ fetch: async () => Response.json({ id, login: "org", handle: "designer" }) });
    const probe = () => applications.probe("github", { apiKey: "fixture-only" });
    const first = await probe();
    id++;
    expect(first.username).toBe("org");
    expect(first.accountFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(first.accountFingerprint).not.toBe((await probe()).accountFingerprint);
  });

  it("retains omitted access fields on legacy credential edits and refuses secret-bearing labels", async () => {
    const { mgr, file } = fixture();
    const key = randomUUID(), body = { kind: "api-key" as const, url: "https://example.test", name: "Legacy" };
    const old = await mgr.save({ ...body, remark: "办公室", allAgentsAvailable: true, secrets: { apiKey: key } });
    const edited = await mgr.save({ ...body, id: old.id, name: "Legacy edit", expectedRevision: 1 });
    expect(edited).toMatchObject({ id: old.id, remark: "办公室", allAgentsAvailable: true });
    await expect(mgr.save({ ...body, remark: key })).rejects.toThrow();
    await expect(mgr.registerDevice({ ...gh(), remark: key })).rejects.toThrow();
    expect(readFileSync(file, "utf8")).not.toContain(key);
    const changed = await mgr.save({ ...body, id: old.id, expectedRevision: 2, url: "https://elsewhere.invalid" });
    expect(changed).toMatchObject({ allAgentsAvailable: false, hasCredential: false });
  });
});

describe("bound device execution through the connection manager", () => {
  async function host() {
    const { hub } = await createHubFixture({ enableLocalEnv: false });
    const devices = ["pc", "studio"].map(id => makeEnvDescriptor({ id, kind: "reverse-ws", platform: "darwin", capabilities: [P.DEVICE_CONNECTORS_CAPABILITY] }));
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation(id => devices.find(d => d.id === id));
    const send = vi.spyOn(hub.envManager, "callConnector").mockResolvedValue({ ok: true, data: { issues: [] } });
    return { hub, cm: hub.connectionManager, send, devices };
  }
  it("cancels each device probe when discovery is dismissed without creating a binding", async () => {
    const { hub, cm, send, devices } = await host();
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue(devices);
    const controller = new AbortController(), cancelled = new Set<string>();
    send.mockImplementation((id, request, _, signal) => new Promise(resolve => {
      expect(request).toEqual({ driverId: "device", action: "discover" });
      signal?.addEventListener("abort", () => { cancelled.add(id); resolve({ ok: false, code: "cancelled" }); }, { once: true });
    }));
    const work = hub.deviceConnections.discover("owner", controller.signal);
    controller.abort();
    await expect(work).rejects.toMatchObject({ name: "AbortError" });
    expect([...cancelled]).toEqual(["pc", "studio"]);
    expect(cm.listDeviceConnections()).toEqual([]);
  });

  it("rechecks the initiating computer after native authorization and does not block access revocation", async () => {
    const { hub, cm, send, devices } = await host();
    vi.spyOn(hub.envManager, "listEnvs").mockReturnValue([devices[0]!]);
    const prior = await cm.registerDevice({ ...gh("studio"), allAgentsAvailable: true });
    const started = createDeferred(), ready = createGate();
    send.mockImplementation(async (_id, req) => {
      if (req.action === "discover") return { ok: true, data: [{ driverId: "mail", ready: false }] };
      started.resolve();
      await ready.promise;
      return { ok: true, data: { username: "fixture" } };
    });
    const [row] = await hub.deviceConnections.discover("owner");
    let trusted = true;
    const binding = hub.deviceConnections.bind("owner", { candidateId: row!.id }, () => {
      if (!trusted) throw new Error("owner disconnected");
    });
    await started.promise;
    const closed = await hub.deviceConnections.update(prior.id, { expectedRevision: 1, allAgentsAvailable: false });
    expect(closed.allAgentsAvailable).toBe(false);
    trusted = false;
    ready.resolve();
    await expect(binding).rejects.toThrow("owner disconnected");
    expect(cm.listDeviceConnections().map(r => r.id)).toEqual([prior.id]);
  });
  it("uses only the bound gh login, suppresses late results on revocation, and keeps sibling grants", async () => {
    const { cm, send, devices } = await host();
    const pc = await cm.registerDevice({ ...gh(), allAgentsAvailable: true }), mac = await cm.registerDevice(gh("studio"));
    cm.grant("t", 9, [pc.id, mac.id]);
    const invoke = () => cm.use("t", 9, pc.id, issue, { readOnly: true });
    await invoke();
    expect(send.mock.calls[0]).toMatchObject(["pc", { driverId: "gh", action: "list_issues", accountFingerprint: gh().accountFingerprint }, 25_000, expect.any(AbortSignal)]);
    const entered = createDeferred(), unblock = createGate();
    send.mockImplementationOnce(async () => { entered.resolve(); await unblock.promise; return { ok: true, data: "NEVER_RETURN_LATE_DATA" }; });
    const pending = invoke();
    await entered.promise;
    await cm.updateAccess(pc.id, { expectedRevision: 1, allAgentsAvailable: false });
    expect(send.mock.calls.at(-1)?.[3]?.aborted).toBe(true);
    unblock.resolve();
    await expect(pending).rejects.toMatchObject({ code: "connection_access_revoked" });
    expect(cm.hasGrant("t", 9, mac.id)).toBe(true);
    cm.grant("t2", 1, [pc.id]);
    devices[0]!.online = false;
    await expect(cm.use("t2", 1, pc.id, issue)).rejects.toThrow();
    expect(cm.getConnectionRecord(pc.id)?.deviceStatus).toBe("offline");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.every(([id]) => id === "pc")).toBe(true);
  });
  it("discards responses across socket replacement and never exposes device errors", async () => {
    const { cm, send, devices } = await host();
    const record = await cm.registerDevice(gh());
    cm.grant("t", 1, [record.id]);
    send.mockImplementationOnce(async () => { devices[0]!.connectedAt++; return { ok: true, data: "STALE" }; });
    await expect(cm.use("t", 1, record.id, issue)).rejects.toMatchObject({ code: "connection_candidate_expired" });
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    send.mockResolvedValueOnce({ ok: false, code: "account_changed", error: "PRIVATE_ERROR" });
    await expect(cm.use("t", 1, record.id, issue)).rejects.toMatchObject({ code: "connection_auth_required" });
    expect(cm.getConnectionRecord(record.id)?.deviceStatus).toBe("needs_auth");
    expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_ERROR");
    expect(JSON.stringify(await cm.snapshot())).not.toContain("PRIVATE_ERROR");
  });
  it("does not treat the note on an unverified native identity as permission to send", async () => {
    const { cm, send } = await host();
    const record = await cm.registerDevice({ ...gh(), driverId: "mail", remark: "已验证的工作账号" });
    const op = { kind: "app" as const, action: "mail.send", params: { to: ["x@example.test"], subject: "x", body: "x" } };
    cm.grant("t", 1, [record.id]);
    await expect(cm.use("t", 1, record.id, op, { readOnly: true })).rejects.toMatchObject({ code: "connection_read_only" });
    await expect(cm.use("t", 1, record.id, op)).rejects.toMatchObject({ code: "connection_auth_required" });
    await expect(cm.use("t", 1, record.id, { kind: "app", action: "messages.list" })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});
