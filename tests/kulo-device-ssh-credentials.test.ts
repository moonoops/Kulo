import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import type { KuloHub } from "@kulo/hub";
import { invokeSshConfigConnector } from "../packages/env/src/connectors/ssh-config.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, writeFile } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

const ED_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const CONN_ID = "connection-11111111-2222-3333-4444-555555555555";
const OTHER_CONN_ID = "connection-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

afterEach(() => vi.restoreAllMocks());

describe("env ssh-config connector", () => {
  it("refuses Windows platforms cleanly", async () => {
    const priv = useTempDir("kulo-ssh-env-win-");
    const res = await invokeSshConfigConnector(priv, { driverId: "ssh-config", action: "discover" }, undefined, { platform: "win32" });
    expect(res).toMatchObject({ ok: false, code: "ssh_unsupported" });
  });

  it("discovers ~/.ssh/config + Includes with cycle guard and static fallback without reading keys", async () => {
    const home = useTempDir("kulo-ssh-home-");
    const priv = useTempDir("kulo-ssh-priv-");
    const sshDir = path.join(home, ".ssh");
    const confDir = path.join(sshDir, "config.d");
    writeFile(path.join(confDir, "10-prod.conf"), [
      "Include ../config",
      "Host prod-1 *.ignored !blocked",
      "  HostName 192.0.2.10",
      "  User deploy",
      "  Port 2222",
      "  ProxyJump bastion",
      "Match host prod-1",
      "  Port 9999",
    ].join("\n"));
    writeFile(path.join(sshDir, "config"), [
      "Include config.d/*.conf missing.conf",
      "Host dev-box",
      "  HostName 192.0.2.20",
      "  User alice",
      "  Port 46222",
      "  IdentityAgent /tmp/1p.sock",
      "Host *",
      "  ServerAliveInterval 30",
    ].join("\n"));

    const res = await invokeSshConfigConnector(
      priv,
      { driverId: "ssh-config", action: "discover" },
      undefined,
      { homeDir: home, useOpenSshResolve: false },
    );
    expect(res.ok).toBe(true);
    const hosts = (res.data as { hosts: P.LocalSshConfigHost[] }).hosts;
    expect(hosts.map((h) => h.alias)).toEqual(["prod-1", "dev-box"]);
    expect(hosts[0]).toMatchObject({ alias: "prod-1", hostname: "192.0.2.10", user: "deploy", port: 2222, hasProxy: true });
    expect(hosts[1]).toMatchObject({ alias: "dev-box", hostname: "192.0.2.20", user: "alice", port: 46222, hasIdentityAgent: true });
    expect(JSON.stringify(res)).not.toContain("PRIVATE KEY");
  });

  it("rejects scan on ProxyJump hosts, guards trust lines and symlinks, and clears trust files", async () => {
    const home = useTempDir("kulo-ssh-trust-home-");
    const priv = useTempDir("kulo-ssh-trust-priv-");
    writeFile(path.join(home, ".ssh", "config"), [
      "Host proxied",
      "  HostName 192.0.2.30",
      "  ProxyJump jump-host",
      "Host direct",
      "  HostName 192.0.2.40",
      "  Port 2222",
      "  User ops",
    ].join("\n"));

    const proxyScan = await invokeSshConfigConnector(
      priv,
      { driverId: "ssh-config", action: "scan", alias: "proxied" },
      undefined,
      { homeDir: home, useOpenSshResolve: false },
    );
    expect(proxyScan).toMatchObject({ ok: false, code: "connection_ssh_proxy_trust_manual" });

    const badTrust = await invokeSshConfigConnector(
      priv,
      { driverId: "ssh-config", action: "trust", connectionId: CONN_ID, alias: "direct", lines: [`192.0.2.99 ssh-ed25519 ${ED_KEY}`] },
      undefined,
      { homeDir: home, useOpenSshResolve: false },
    );
    expect(badTrust).toMatchObject({ ok: false, code: "invalid_request" });

    const okTrust = await invokeSshConfigConnector(
      priv,
      { driverId: "ssh-config", action: "trust", connectionId: CONN_ID, alias: "direct", lines: [`[192.0.2.40]:2222 ssh-ed25519 ${ED_KEY}`] },
      undefined,
      { homeDir: home, useOpenSshResolve: false },
    );
    expect(okTrust).toEqual({ ok: true, data: { trusted: true } });
    const knownHostsFile = path.join(priv, "connection-ssh", `${CONN_ID}.known-hosts`);
    expect(fs.existsSync(knownHostsFile)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(knownHostsFile).mode & 0o777).toBe(0o600);

    const cleared = await invokeSshConfigConnector(priv, { driverId: "ssh-config", action: "clear_trust", connectionId: CONN_ID }, undefined, { homeDir: home });
    expect(cleared).toEqual({ ok: true, data: { cleared: true } });
    expect(fs.existsSync(knownHostsFile)).toBe(false);

    if (process.platform !== "win32") {
      const target = path.join(priv, "outside.txt");
      writeFile(target, "keep");
      const symFile = path.join(priv, "connection-ssh", `${OTHER_CONN_ID}.known-hosts`);
      fs.symlinkSync(target, symFile);
      const symTrust = await invokeSshConfigConnector(
        priv,
        { driverId: "ssh-config", action: "trust", connectionId: OTHER_CONN_ID, alias: "direct", lines: [`[192.0.2.40]:2222 ssh-ed25519 ${ED_KEY}`] },
        undefined,
        { homeDir: home, useOpenSshResolve: false },
      );
      expect(symTrust).toMatchObject({ ok: false, code: "connection_storage_invalid" });
      expect(fs.readFileSync(target, "utf8")).toBe("keep");
    }
  });

  it("handles missing hosts and respects abort signal during probe/execute", async () => {
    const home = useTempDir("kulo-ssh-exec-home-");
    const priv = useTempDir("kulo-ssh-exec-priv-");
    writeFile(path.join(home, ".ssh", "config"), "Host box\n  HostName 192.0.2.50\n  User ops\n");
    const missing = await invokeSshConfigConnector(
      priv,
      { driverId: "ssh-config", action: "probe", connectionId: CONN_ID, alias: "nope" },
      undefined,
      { homeDir: home, useOpenSshResolve: false },
    );
    expect(missing).toMatchObject({ ok: false, code: "ssh_host_not_found" });

    const ac = new AbortController();
    ac.abort();
    const cancelled = await invokeSshConfigConnector(
      priv,
      { driverId: "ssh-config", action: "execute", connectionId: CONN_ID, alias: "box", command: "echo hi" },
      ac.signal,
      { homeDir: home, useOpenSshResolve: false },
    );
    expect(cancelled).toMatchObject({ ok: false, code: "connection_cancelled" });
  });
});

function setupPairedHub(hub: KuloHub) {
  const mk = (id: string, name: string, platform: NodeJS.Platform, opts?: Partial<P.EnvNodeDescriptor>) =>
    makeEnvDescriptor({
      id, name, kind: "reverse-ws", platform, executionKind: "pi-env", connectedAt: 100,
      capabilities: [P.DEVICE_CONNECTORS_CAPABILITY, P.DEVICE_SSH_CONFIG_CAPABILITY],
      ...opts,
    });
  const mac = mk(hub.envManager.localEnvId, "Hub Mac", "darwin", { kind: "local" });
  const linux = mk("peer-linux", "Linux Box", "linux");
  const win = mk("peer-win", "Windows Box", "win32", { capabilities: [P.DEVICE_CONNECTORS_CAPABILITY] });
  const legacy = mk("peer-legacy", "Legacy Mac", "darwin", { capabilities: [P.DEVICE_CONNECTORS_CAPABILITY] });
  const offline = mk("peer-offline", "Offline Mac", "darwin", { online: false });
  const envs = [mac, linux, win, legacy, offline];
  const controller = hub._rt.deviceController!;
  const baseView = controller.view();
  const peers: P.InterconnectedDevice[] = [linux, win, legacy, offline].map((e) => ({
    id: e.id, name: e.name, rootDir: e.rootDir, kind: "reverse-ws", deviceKind: "computer", status: e.online ? "online" : "offline",
  }));
  vi.spyOn(controller, "view").mockImplementation(() => ({ ...baseView, enabled: true, devices: peers }));
  vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => envs.map((e) => ({ ...e })));
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => envs.find((e) => e.id === id));
  const state = {
    probeMode: "untrusted" as "ok" | "untrusted" | "auth-fail" | "proxy-untrusted" | "mismatch",
    trustedLines: new Map<string, string[]>(),
    lastExec: undefined as { envId: string; alias: string; command: string } | undefined,
    clearedIds: [] as string[],
    secretToRedact: "SUPER_SECRET_TOKEN_XYZ",
  };
  const calls = vi.spyOn(hub.envManager, "callConnector").mockImplementation(async (envId, req) => {
    if (req.driverId !== "ssh-config") return { ok: false, code: "invalid_request" };
    if (req.action === "discover") {
      if (envId === linux.id) {
        return { ok: true, data: { hosts: [{ alias: "prod-web", hostname: "192.168.10.20", user: "deploy", port: 2222, hasIdentityAgent: true }] } };
      }
      return { ok: true, data: { hosts: [{ alias: "home-nas", hostname: "192.168.10.10", user: "root", port: 22 }] } };
    }
    if (req.action === "scan") {
      if (state.probeMode === "proxy-untrusted") {
        return { ok: false, code: "connection_ssh_proxy_trust_manual", error: "ProxyJump manual trust required" };
      }
      return {
        ok: true,
        data: {
          alias: req.alias, hostname: "192.168.10.20", port: 2222,
          fingerprint: "ssh-ed25519 SHA256:freshfp",
          lines: [`[192.168.10.20]:2222 ssh-ed25519 ${ED_KEY}`],
        },
      };
    }
    if (req.action === "trust") {
      state.trustedLines.set(req.connectionId, req.lines);
      state.probeMode = "ok";
      return { ok: true, data: { trusted: true } };
    }
    if (req.action === "clear_trust") {
      state.clearedIds.push(req.connectionId);
      state.trustedLines.delete(req.connectionId);
      return { ok: true, data: { cleared: true } };
    }
    if (req.action === "probe") {
      if (state.probeMode === "ok") return { ok: true, data: { exitCode: 0, stdout: "", stderr: "", output: "" } };
      if (state.probeMode === "auth-fail") {
        return { ok: true, data: { exitCode: 255, stdout: "", stderr: "Permission denied (publickey).", output: "Permission denied (publickey)." } };
      }
      if (state.probeMode === "mismatch") {
        return { ok: true, data: { exitCode: 255, stdout: "", stderr: "REMOTE HOST IDENTIFICATION HAS CHANGED!", output: "REMOTE HOST IDENTIFICATION HAS CHANGED!" } };
      }
      return { ok: true, data: { exitCode: 255, stdout: "", stderr: "Host key verification failed.", output: "Host key verification failed." } };
    }
    if (req.action === "execute") {
      state.lastExec = { envId, alias: req.alias, command: req.command };
      return { ok: true, data: { exitCode: 0, stdout: `ok ${state.secretToRedact}`, stderr: "", output: `ok ${state.secretToRedact}` } };
    }
    return { ok: false, code: "invalid_request" };
  });
  return { mac, linux, win, legacy, offline, envs, state, calls };
}

describe("hub multi-device ssh-config credentials & routes", () => {
  it("lists ssh hosts per device with unsupported states, enforces owner auth, and deduplicates saved hosts", async () => {
    const fx = await createHubFixture({ prefix: "kulo-ssh-cred-http-" });
    const { api } = await fx.startHttpServer();
    const env = setupPairedHub(fx.hub);
    const getHosts = (envId?: string, opts?: { token?: string | null; headers?: Record<string, string> }) =>
      api.get<P.DeviceSshConfigHostsResponse>(`/api/connections/ssh-hosts${envId ? `?envId=${encodeURIComponent(envId)}` : ""}`, opts);

    const linuxRes = await getHosts(env.linux.id);
    expect(linuxRes.status).toBe(200);
    expect(linuxRes.data).toMatchObject({
      envId: env.linux.id, deviceName: "Linux Box", sshSupported: true,
      hosts: [{ alias: "prod-web", hostname: "192.168.10.20", user: "deploy", port: 2222, hasIdentityAgent: true }],
    });

    expect((await getHosts(env.offline.id)).data).toMatchObject({ envId: env.offline.id, sshSupported: false, unsupportedReason: "offline", hosts: [] });
    expect((await getHosts(env.win.id)).data).toMatchObject({ envId: env.win.id, sshSupported: false, unsupportedReason: "windows", hosts: [] });
    expect((await getHosts(env.legacy.id)).data).toMatchObject({ envId: env.legacy.id, sshSupported: false, unsupportedReason: "upgrade_required", hosts: [] });

    // Reject unauthenticated (401) and cross-origin (403) requests.
    expect((await getHosts(env.linux.id, { token: null })).status).toBe(401);
    expect((await getHosts(env.linux.id, { headers: { Origin: "https://evil.example" } })).status).toBe(403);

    // Save device-config SSH credential without Vault secret.
    const saved = await api.post<{ connection: P.ConnectionRecordView }>("/api/connections", {
      kind: "ssh", category: "credential", name: "prod-web",
      sshDeviceId: env.linux.id, sshConfigHost: "prod-web",
      host: "192.168.10.20", port: 2222, username: "deploy",
    });
    expect(saved.status).toBe(201);
    expect(saved.data.connection).toMatchObject({
      kind: "ssh", status: "saved", hasCredential: false, secretFields: [],
      sshDeviceId: env.linux.id, sshConfigHost: "prod-web", deviceId: env.linux.id, deviceName: "Linux Box",
    });

    // Reject duplicate (sshDeviceId, sshConfigHost) and mixed Vault secrets.
    const dup = await api.post("/api/connections", {
      kind: "ssh", name: "prod-web-2", sshDeviceId: env.linux.id, sshConfigHost: "prod-web",
    });
    expect(dup.status).toBe(409);
    expect(dup.data).toMatchObject({ code: "connection_ssh_host_exists" });

    const mixed = await api.post("/api/connections", {
      kind: "ssh", name: "bad", sshDeviceId: env.mac.id, sshConfigHost: "home-nas", secrets: { password: "pw" },
    });
    expect(mixed.status).toBe(400);

    // Discovery now marks matchedConnectionId.
    const afterSave = await getHosts(env.linux.id);
    expect(afterSave.data.hosts[0]?.matchedConnectionId).toBe(saved.data.connection.id);
  });

  it("supports test -> auto-scan -> trust -> verify -> execute -> redaction -> edit -> delete cleanup", async () => {
    const fx = await createHubFixture({ prefix: "kulo-ssh-cred-flow-" });
    await fx.startHttpServer();
    const env = setupPairedHub(fx.hub);
    fx.hub.connectionManager.rememberSecrets([env.state.secretToRedact]);

    const saved = await fx.hub.connectionManager.save({
      kind: "ssh", category: "credential", name: "prod-web",
      sshDeviceId: env.linux.id, sshConfigHost: "prod-web",
      host: "192.168.10.20", port: 2222, username: "deploy",
    });
    expect(saved.status).toBe("saved");

    // 1. Untrusted probe auto-scans and prompts trust.
    env.state.probeMode = "untrusted";
    const firstTest = await fx.hub.connectionManager.test(saved.id);
    expect(firstTest).toMatchObject({ requiresTrust: true, fingerprint: "ssh-ed25519 SHA256:freshfp" });

    // 2. Trust writes known_hosts on the remote device.
    await fx.hub.connectionManager.trust(saved.id, "ssh-ed25519 SHA256:freshfp");
    expect(env.state.trustedLines.get(saved.id)).toEqual([`[192.168.10.20]:2222 ssh-ed25519 ${ED_KEY}`]);

    // 3. Re-test verifies.
    const verified = await fx.hub.connectionManager.test(saved.id);
    expect(verified.connection.status).toBe("verified");

    // 4. Editing name/sharing preserves verified status.
    const renamed = await fx.hub.connectionManager.save({
      id: saved.id, expectedRevision: verified.connection.revision,
      kind: "ssh", category: "credential", name: "Production Web",
      sshDeviceId: env.linux.id, sshConfigHost: "prod-web",
      host: "192.168.10.20", port: 2222, username: "deploy", allAgentsAvailable: true,
    });
    expect(renamed.status).toBe("verified");
    expect(renamed.name).toBe("Production Web");

    // 5. Execution routes to bound device and redacts secrets; read-only worker blocked.
    fx.hub.connectionManager.grant("ticket-1", 1, [saved.id]);
    await expect(
      fx.hub.connectionManager.use("ticket-1", 1, saved.id, { kind: "ssh", command: "uptime" }, { readOnly: true }),
    ).rejects.toMatchObject({ code: "connection_read_only" });

    const out = await fx.hub.connectionManager.use("ticket-1", 1, saved.id, { kind: "ssh", command: "uptime" });
    expect(out.kind).toBe("ssh");
    expect(out.exitCode).toBe(0);
    expect(out.output).not.toContain(env.state.secretToRedact);
    expect(env.state.lastExec).toEqual({ envId: env.linux.id, alias: "prod-web", command: "uptime" });

    // 6. Offline device blocks verified execution and test cleanly.
    env.linux.online = false;
    await expect(
      fx.hub.connectionManager.use("ticket-1", 1, saved.id, { kind: "ssh", command: "uptime" }),
    ).rejects.toMatchObject({ code: "connection_device_offline" });
    expect(await fx.hub.connectionManager.test(saved.id)).toMatchObject({ errorCode: "connection_device_offline" });

    // 7. Auth failure and ProxyJump manual trust errors.
    env.linux.online = true;
    env.state.probeMode = "auth-fail";
    expect(await fx.hub.connectionManager.test(saved.id)).toMatchObject({ errorCode: "connection_auth_failed" });
    env.state.probeMode = "proxy-untrusted";
    expect(await fx.hub.connectionManager.test(saved.id)).toMatchObject({ errorCode: "connection_ssh_proxy_trust_manual" });

    // 8. Remove triggers best-effort trust cleanup when device is online.
    await fx.hub.connectionManager.remove(saved.id, fx.hub.connectionManager.getConnectionRecord(saved.id)!.revision);
    await vi.waitFor(() => expect(env.state.clearedIds).toContain(saved.id));
  });

  it.skipIf(!hasWatchTestConnector)("blocks paired phone, tablet, and Watch from listing or saving device ssh-config credentials", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const env = setupPairedHub(f.hub);
    const tablet = await f.pairAndroid();
    for (const actor of [f.phone, tablet, f.watch]) {
      expect((await f.request(`/api/connections/ssh-hosts?envId=${encodeURIComponent(env.linux.id)}`, "GET", undefined, actor.clientToken)).status).toBe(403);
      expect((await f.request("/api/connections", "POST", {
        kind: "ssh", name: "blocked", sshDeviceId: env.linux.id, sshConfigHost: "prod-web",
      }, actor.clientToken)).status).toBe(403);
    }
  });
});
