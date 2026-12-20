import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionRecordView } from "@kulo/protocol";
import { isValidStoredDeviceSshRecord } from "../packages/hub/src/device-helpers.js";
import {
  DeviceSshConnector, isLocalConfigDeviceSshRecord, validateDeviceSshAddRequest,
  type LocalConfigDeviceSshRecord,
} from "../packages/hub/src/device-ssh.js";
import { createDeviceSshRuntime } from "../packages/hub/src/http/device-ssh-routes.js";
import { handleDevicesAndClusterRoutes } from "../packages/hub/src/http/devices-cluster-routes.js";
import type { KuloConnections } from "../packages/hub/src/connections.js";
import type { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import {
  LocalSshHostTrustStore, buildLocalSshArgs, classifyLocalSshFailure,
  discoverLocalSshHosts, localSshProcessEnv, parseSshConfigEntries, tokenizeSshConfigLine,
} from "../packages/hub/src/ssh-config-discovery.js";
import { registerCleanup, useTempDir, writeFile } from "./helpers/temp-env.js";

const mocks = vi.hoisted(() => ({ captureSsh: vi.fn(), spawn: vi.fn() }));
vi.mock("../packages/hub/src/connection-ssh-auth.js", async (orig) => ({
  ...(await orig<typeof import("../packages/hub/src/connection-ssh-auth.js")>()),
  captureSshProcess: mocks.captureSsh,
}));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

class FakeProc extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => {
    queueMicrotask(() => this.emit("close", 0));
    return true;
  });
}

const realAuth = () => vi.importActual<typeof import("../packages/hub/src/connection-ssh-auth.js")>("../packages/hub/src/connection-ssh-auth.js");
const realCp = () => vi.importActual<typeof import("node:child_process")>("node:child_process");
const ED_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("local ~/.ssh/config discovery, parsing, args, and trust store", () => {
  it("tokenizes lines, parses Include globs, skips wildcards/Match, and guards cycles", () => {
    expect(tokenizeSshConfigLine('IdentityAgent "~/Library/Group Containers/agent.sock" # comment')).toEqual([
      "IdentityAgent", "~/Library/Group Containers/agent.sock",
    ]);
    expect(tokenizeSshConfigLine("Port=46222")).toEqual(["Port", "46222"]);

    const home = useTempDir("kulo-ssh-home-");
    const sshDir = path.join(home, ".ssh");
    const confDir = path.join(sshDir, "config.d");
    const orbDir = path.join(home, ".orbstack", "ssh");
    writeFile(path.join(orbDir, "config"), "Host orb\n  HostName 127.0.0.1\n  Port 32222\n  ProxyCommand /usr/bin/true\n");
    writeFile(path.join(confDir, "10-prod.conf"), [
      "Include ../config", // cyclic include must terminate cleanly
      "Host web-1 web-2 *.staging !blocked",
      "  HostName 192.0.2.10",
      "  User deploy",
      "  Port 2222",
      "Match host web-1",
      "  Port 9999",
    ].join("\n"));
    writeFile(path.join(sshDir, "config"), [
      "Include ~/.orbstack/ssh/config",
      "Include config.d/*.conf missing.conf",
      "Host dev-box",
      "  HostName 192.0.2.20",
      "  User alice",
      "  Port 46222",
      "  IdentityAgent /tmp/1p.sock",
      "Host dev-box", // duplicate alias should merge without duplicating
      "  Port 1234",
      "Host *",
      "  ServerAliveInterval 30",
    ].join("\n"));

    const entries = parseSshConfigEntries({ homeDir: home });
    expect(entries.map((e) => e.alias)).toEqual(["orb", "web-1", "web-2", "dev-box"]);
    expect(entries[0]).toMatchObject({ alias: "orb", hostname: "127.0.0.1", port: 32222, source: "~/.orbstack/ssh/config" });
    expect(entries[1]).toMatchObject({ alias: "web-1", hostname: "192.0.2.10", user: "deploy", port: 2222 });
    expect(entries[3]).toMatchObject({ alias: "dev-box", hostname: "192.0.2.20", user: "alice", port: 46222, identityAgent: "/tmp/1p.sock" });
  });

  it("resolves hosts via OpenSSH ssh -G (including Host * defaults) and falls back statically", async () => {
    const home = useTempDir("kulo-ssh-resolve-");
    const cfg = path.join(home, ".ssh", "config");
    const keyFile = path.join(home, ".ssh", "id_demo.pub");
    writeFile(keyFile, `ssh-ed25519 ${ED_KEY} demo\n`);
    writeFile(cfg, [
      "Host alpha",
      "  HostName 192.0.2.30",
      "  User ops",
      "  Port 2200",
      `  IdentityFile ${keyFile}`,
      "Host *",
      "  IdentityAgent /tmp/agent.sock",
    ].join("\n"));

    const staticHosts = await discoverLocalSshHosts({ homeDir: home, sshConfigPath: cfg, useOpenSshResolve: false, platform: "darwin" });
    expect(staticHosts).toHaveLength(1);
    expect(staticHosts[0]).toMatchObject({ alias: "alpha", hostname: "192.0.2.30", user: "ops", port: 2200, hasIdentityFile: true });

    if (process.platform !== "win32") {
      const actual = await realAuth();
      const cp = await realCp();
      mocks.spawn.mockImplementation((...a: Parameters<typeof cp.spawn>) => cp.spawn(...a));
      mocks.captureSsh.mockImplementation((bin: string, args: string[], opts: Parameters<typeof actual.captureSshProcess>[2]) =>
        actual.captureSshProcess(bin, args, opts));
      const resolved = await discoverLocalSshHosts({ homeDir: home, platform: process.platform });
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({
        alias: "alpha", hostname: "192.0.2.30", user: "ops", port: 2200,
        hasIdentityAgent: true, hasIdentityFile: true,
      });
      expect(resolved[0]?.knownHostsFiles?.length).toBeGreaterThan(0);
    }
  });

  it("builds hardened local SSH args preserving custom known_hosts and quoting spaces/%", () => {
    const args = buildLocalSshArgs({
      alias: "dev-box",
      forwardingMode: "reverse-tunnel",
      reverseForward: { remotePort: 34567, hubPort: 7788 },
      disablePty: true,
      extraKnownHostsPath: "/Users/test/Application Support/Kulo 100%/local-ssh.known-hosts",
      baseKnownHostsFiles: ["~/.orbstack/ssh/known_hosts"],
    });
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("ControlMaster=no");
    expect(args).toContain("ControlPath=none");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("127.0.0.1:34567:127.0.0.1:7788");
    const khOpt = args.find((a) => a.startsWith("UserKnownHostsFile="));
    expect(khOpt).toBe('UserKnownHostsFile="/Users/test/Application Support/Kulo 100%%/local-ssh.known-hosts" "~/.orbstack/ssh/known_hosts"');
    expect(args.slice(-2)).toEqual(["--", "dev-box"]);

    expect(() => buildLocalSshArgs({ alias: "-oProxyCommand=evil", forwardingMode: "none" })).toThrow("无效的本机 SSH 主机名");
    const env = localSshProcessEnv("/tmp/custom-home");
    expect(env.HOME).toBe("/tmp/custom-home");
    expect(env.LC_ALL).toBe("C");
  });

  it("classifies untrusted vs mismatched host keys and auth failures distinctly", () => {
    expect(classifyLocalSshFailure({ exitCode: 255, stderr: "Host key verification failed.\n" }).code).toBe("connection_host_untrusted");
    expect(classifyLocalSshFailure({ exitCode: 255, stderr: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n" }).code).toBe("connection_host_mismatch");
    expect(classifyLocalSshFailure({ exitCode: 255, stderr: "Permission denied (publickey,password).\n" }).code).toBe("connection_auth_failed");
  });

  it("scans, validates, and atomically trusts local SSH host keys while blocking proxy hosts", async () => {
    const home = useTempDir("kulo-ssh-trust-home-");
    const state = useTempDir("kulo-ssh-trust-state-");
    const cfg = path.join(home, ".ssh", "config");
    writeFile(cfg, [
      "Host box1",
      "  HostName 192.0.2.40",
      "  User root",
      "  Port 46222",
      "Host jumped",
      "  HostName 192.0.2.41",
      "  ProxyJump box1",
    ].join("\n"));

    mocks.captureSsh.mockResolvedValueOnce({ stdout: `[192.0.2.40]:46222 ssh-ed25519 ${ED_KEY}\n`, stderr: "", output: "", exitCode: 0 });
    const store = new LocalSshHostTrustStore(state, { homeDir: home, sshConfigPath: cfg, useOpenSshResolve: false, platform: "darwin" });
    expect(store.knownHostsPathIfPresent()).toBeUndefined();

    const scanned = await store.scan("box1");
    expect(scanned).toMatchObject({ alias: "box1", hostname: "192.0.2.40", port: 46222 });
    expect(scanned.fingerprint).toMatch(/^ssh-ed25519 SHA256:/);

    expect(() => store.trust("box1", "ssh-ed25519 SHA256:wrong")).toThrow("不匹配");
    const trusted = store.trust("box1", scanned.fingerprint);
    expect(trusted.fingerprint).toBe(scanned.fingerprint);

    const khPath = store.knownHostsPathIfPresent();
    expect(khPath).toBeDefined();
    expect(fs.readFileSync(khPath!, "utf8")).toBe(`[192.0.2.40]:46222 ssh-ed25519 ${ED_KEY}\n`);
    expect(fs.statSync(khPath!).mode & 0o777).toBe(0o600);

    await expect(store.scan("jumped")).rejects.toMatchObject({ code: "device_ssh_proxy_trust_manual", status: 409 });
  });
});

describe("DeviceSshConnector & HTTP routes for local ~/.ssh/config hosts", () => {
  it("validates requests/records, onboards & restores a local SSH config host, and serves /local-hosts routes", async () => {
    expect(validateDeviceSshAddRequest({ sshConfigHost: " dev-box ", name: " Dev " })).toEqual({ sshConfigHost: "dev-box", name: "Dev" });
    expect(() => validateDeviceSshAddRequest({})).toThrow();
    expect(() => validateDeviceSshAddRequest({ connectionId: "connection-11111111-2222-3333-4444-555555555555", sshConfigHost: "dev-box" })).toThrow();

    const rec: LocalConfigDeviceSshRecord = {
      deviceId: "device-local-1", sshConfigHost: "dev-box", resolvedHost: "192.0.2.50", remotePort: 34123, remoteNodePath: "/usr/bin/node",
    };
    expect(isLocalConfigDeviceSshRecord(rec)).toBe(true);
    expect(isValidStoredDeviceSshRecord(rec)).toBe(true);

    const home = useTempDir("kulo-ssh-conn-home-");
    const state = useTempDir("kulo-ssh-conn-state-");
    const cfg = path.join(home, ".ssh", "config");
    writeFile(cfg, [
      "Host dev-box",
      "  HostName 192.0.2.50",
      "  User ubuntu",
      "  Port 2222",
      "Host already-box",
      "  HostName 192.0.2.51",
      "  User root",
    ].join("\n"));

    mocks.captureSsh.mockImplementation(async (_bin: string, args: string[]) => (
      (args.at(-1) ?? "").includes("KULO-NO-NODE")
        ? { stdout: 'KULO-PREPARE-JSON:{"port":34123,"nodePath":"/usr/bin/node","platform":"linux"}\n', stderr: "", output: "", exitCode: 0 }
        : { stdout: "ok\n", stderr: "", output: "ok\n", exitCode: 0 }
    ));
    mocks.spawn.mockImplementation(() => {
      const c = new FakeProc();
      queueMicrotask(() => c.stdout.write("KULO-TUNNEL-READY\n"));
      return c;
    });

    const createInvitation = vi.fn().mockResolvedValue({ deviceId: "device-ssh-local-1", inviteToken: "tok-local-1" });
    const onError = vi.fn();
    const connector = new DeviceSshConnector({
      hubPort: 7788, platform: "darwin", localHomeDir: home, localSshConfigPath: cfg,
      resolveLocalHost: async (alias) => (await discoverLocalSshHosts({ homeDir: home, sshConfigPath: cfg, useOpenSshResolve: false, platform: "darwin" })).find((h) => h.alias === alias),
      createInvitation, onError,
      credentials: { resolveVerified: vi.fn(), resolveForRestore: vi.fn() },
    });
    registerCleanup(() => connector.close());

    const added = await connector.add({ sshConfigHost: "dev-box" });
    expect(added).toEqual({
      deviceId: "device-ssh-local-1", sshConfigHost: "dev-box", resolvedHost: "192.0.2.50",
      remotePort: 34123, remoteNodePath: "/usr/bin/node",
    });
    expect(createInvitation).toHaveBeenCalledWith(expect.objectContaining({ name: "dev-box", kind: "ssh" }));

    await connector.restore([added, { ...rec, deviceId: "device-missing", sshConfigHost: "gone-box" }]);
    expect(onError).toHaveBeenCalledWith("device-missing", expect.stringContaining("gone-box"));

    // Verify HTTP routes: GET /api/devices/ssh/local-hosts + enrichment + 403 guard
    const savedConn: ConnectionRecordView = {
      id: "connection-11111111-2222-3333-4444-555555555555", name: "Saved Dev", kind: "ssh", category: "credential",
      host: "192.0.2.50", port: 2222, username: "ubuntu", status: "verified", hasCredential: true,
      secretFields: ["password"], hostFingerprint: "ssh-ed25519 SHA256:abc", revision: 1, createdAt: 1, updatedAt: 1,
    };
    const connections = {
      resolveSshForDevice: vi.fn(), setSshInUseGuard: vi.fn(), setOnSshChangedHook: vi.fn(),
      getConnectionRecord: vi.fn(() => savedConn), listSshConnectionRecords: vi.fn(() => [savedConn]), redact: (t: string) => t,
    } as unknown as KuloConnections;
    const devices = {
      enabled: true, localNodeId: "local", createInvitation: vi.fn(), setError: vi.fn(),
      findSshDevicesByConnectionId: vi.fn(() => []),
      findSshDevicesByLocalHost: vi.fn((alias: string) => (alias === "already-box" ? [{ id: "dev-2", name: "Already Box" }] : [])),
      remove: vi.fn(), recordSsh: vi.fn(), view: vi.fn(() => ({ devices: [] })),
    } as unknown as DeviceInterconnectionManager;

    const rt = createDeviceSshRuntime({
      stateDir: state, discoveryOpts: { homeDir: home, sshConfigPath: cfg, useOpenSshResolve: false, platform: "darwin" },
      connections, devices, hubPort: () => 7788, ensureEnabled: async () => {},
    });
    registerCleanup(() => rt.connector.close());

    const call = async (method: string, url: string, body?: unknown, canManage = true) => {
      const parsedUrl = new URL(`http://127.0.0.1:7788${url}`);
      const req = Object.assign(new EventEmitter(), { method, aborted: false, headers: {} });
      let statusCode: number | undefined;
      let rawBody: string | undefined;
      const res = Object.assign(new EventEmitter(), {
        destroyed: false, writableEnded: false, setHeader: vi.fn(),
        writeHead: (s: number) => { statusCode = s; },
        end: (b?: string) => { rawBody = b; res.writableEnded = true; },
      });
      const handled = await handleDevicesAndClusterRoutes(
        {
          req, res, parsedUrl, pathname: parsedUrl.pathname,
          readJsonBody: vi.fn().mockResolvedValue(body ?? {}),
          sendJson: (_r: unknown, s: number, p: unknown) => { statusCode = s; rawBody = JSON.stringify(p); },
          authority: { hasOwnerHubControl: canManage, canManageDevices: canManage },
        } as never,
        { devices, sshDevices: rt.connector, sshJobs: rt.jobs, localSshHosts: rt.localHosts } as never,
      );
      return { handled, status: statusCode, json: rawBody ? JSON.parse(rawBody) : undefined };
    };

    const listed = await call("GET", "/api/devices/ssh/local-hosts");
    expect(listed.handled).toBe(true);
    expect(listed.status).toBe(200);
    expect(listed.json.hosts).toEqual([
      expect.objectContaining({ alias: "dev-box", hostname: "192.0.2.50", user: "ubuntu", port: 2222, matchedConnectionId: savedConn.id }),
      expect.objectContaining({ alias: "already-box", hostname: "192.0.2.51", alreadyDeviceId: "dev-2", alreadyDeviceName: "Already Box" }),
    ]);

    await expect(call("GET", "/api/devices/ssh/local-hosts", undefined, false)).rejects.toMatchObject({ status: 403 });
  });
});
