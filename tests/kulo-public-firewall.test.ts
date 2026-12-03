import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { KULO_RELAY_SUBPROTOCOL, type PublicFirewallStatus, type EnvRelayStatusReport } from "@kulo/protocol";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PublicFirewallManager,
  PublicIngressManager,
  RelayServer,
  hasPreexistingUfwPublicTcpAllow,
  parseUfwNumberedStatus,
  type FirewallCommandResult,
  type FirewallCommandRunner,
  type PublicFirewallController,
} from "../packages/env/src/index.js";
import { BridgeRelayControl } from "../packages/env/src/bridge-relay.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-fw-test-"));
  tmpDirs.push(dir);
  return dir;
}

interface MockUfwRule {
  to: string;
  action: string;
  from: string;
  comment?: string;
}

function createMockUfw(initialRules: MockUfwRule[], active = true) {
  const rules: MockUfwRule[] = [...initialRules];
  const calls: Array<{ file: string; args: readonly string[] }> = [];

  const renderStatus = (): string => {
    if (!active) return "Status: inactive\n";
    const lines = [
      "Status: active",
      "",
      "     To                         Action      From",
      "     --                         ------      ----",
    ];
    rules.forEach((rule, idx) => {
      const num = String(idx + 1).padStart(2, " ");
      const comment = rule.comment ? ` # ${rule.comment}` : "";
      lines.push(`[${num}] ${rule.to.padEnd(26)} ${rule.action.padEnd(11)} ${rule.from}${comment}`);
    });
    return `${lines.join("\n")}\n`;
  };

  const runCommand: FirewallCommandRunner = async (file, args): Promise<FirewallCommandResult> => {
    calls.push({ file, args });
    if (args[0] === "status" && args[1] === "numbered") {
      return { exitCode: 0, stdout: renderStatus(), stderr: "" };
    }
    if (args[0] === "allow" && args[1] && args[2] === "comment" && args[3]) {
      const target = args[1];
      const comment = args[3];
      rules.push({ to: target, action: "ALLOW IN", from: "Anywhere", comment });
      rules.push({ to: `${target} (v6)`, action: "ALLOW IN", from: "Anywhere (v6)", comment });
      return { exitCode: 0, stdout: "Rule added\nRule added (v6)\n", stderr: "" };
    }
    if (args[0] === "--force" && args[1] === "delete" && args[2]) {
      const idx = Number(args[2]) - 1;
      if (idx < 0 || idx >= rules.length) {
        return { exitCode: 1, stdout: "", stderr: "ERROR: Invalid rule number" };
      }
      rules.splice(idx, 1);
      return { exitCode: 0, stdout: "Rule deleted\n", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `Unsupported mock ufw command: ${args.join(" ")}` };
  };

  return { rules, calls, runCommand };
}

describe("UFW output parser", () => {
  it("parses real numbered UFW rules including v6, interfaces, ranges, and comments", () => {
    const sample = `Status: active

     To                         Action      From
     --                         ------      ----
[ 1] Anywhere on tailscale0     ALLOW IN    Anywhere                   # Tailscale all internal services
[ 2] 41641/udp                  ALLOW IN    Anywhere                   # Tailscale WireGuard
[ 3] 443/tcp                    ALLOW IN    Anywhere                   # Nginx L4 PROXY protocol
[ 4] 47790:47800/tcp            ALLOW IN    Anywhere (log)
[ 5] 48000/tcp                  ALLOW IN    10.0.0.0/8
[ 6] 48001/tcp                  DENY IN     Anywhere
[ 7] 48002/tcp                  ALLOW OUT   Anywhere (out)
[ 8] 47898/tcp                  ALLOW       Anywhere                   # kulo-public-ingress-demo
[ 9] 47898/tcp (v6)             ALLOW IN    Anywhere (v6)              # kulo-public-ingress-demo
[10] Anywhere (v6) on tailscale0 ALLOW IN   Anywhere (v6)              # Tailscale all internal services
`;
    const parsed = parseUfwNumberedStatus(sample);
    expect(parsed?.active).toBe(true);
    expect(parsed?.rules).toHaveLength(10);
    expect(parsed?.rules[0]).toMatchObject({ index: 1, iface: "tailscale0", target: "Anywhere", ipv6: false });
    expect(parsed?.rules[7]).toMatchObject({ index: 8, direction: "IN", ownedPort: 47898, comment: "kulo-public-ingress-demo" });
    expect(parsed?.rules[8]).toMatchObject({ index: 9, ipv6: true, ownedPort: 47898, comment: "kulo-public-ingress-demo" });

    // Preexisting detection checks global IPv4 inbound ALLOW/LIMIT rules not owned by Kulo.
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 443, "kulo-public-ingress-demo")).toBe(true);
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 47795, "kulo-public-ingress-demo")).toBe(true);
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 41641, "kulo-public-ingress-demo")).toBe(false); // UDP only
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 48000, "kulo-public-ingress-demo")).toBe(false); // LAN restricted
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 48001, "kulo-public-ingress-demo")).toBe(false); // DENY
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 48002, "kulo-public-ingress-demo")).toBe(false); // OUT
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 47898, "kulo-public-ingress-demo")).toBe(false); // Kulo-owned
    expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, 7790, "kulo-public-ingress-demo")).toBe(false); // tailscale0 only
  });
});

describe("PublicFirewallManager (UFW)", () => {
  const baseUserRules: MockUfwRule[] = [
    { to: "Anywhere on tailscale0", action: "ALLOW IN", from: "Anywhere", comment: "Tailscale all internal services" },
    { to: "443/tcp", action: "ALLOW IN", from: "Anywhere", comment: "Nginx" },
  ];

  it("opens a port, switches ports without breaking order, and cleans up on disable while preserving user rules", async () => {
    const ufw = createMockUfw(baseUserRules);
    const manager = new PublicFirewallManager({
      instanceTag: "test",
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/sbin/ufw",
      runCommand: ufw.runCommand,
    });

    // Open 47798
    const open = await manager.sync(47798);
    expect(open).toEqual({ state: "managed", backend: "ufw", port: 47798 });
    expect(ufw.rules.filter((r) => r.comment === manager.tag).map((r) => r.to)).toEqual(["47798/tcp", "47798/tcp (v6)"]);

    // Idempotent sync on same port
    const callsBeforeRepeat = ufw.calls.length;
    const repeat = await manager.sync(47798);
    expect(repeat).toEqual({ state: "managed", backend: "ufw", port: 47798 });
    expect(ufw.calls.slice(callsBeforeRepeat).map((c) => c.args[0])).toEqual(["status"]);

    // Switch 47798 -> 48888: adds 48888 FIRST, refreshes numbered list, then deletes 47798 in descending index order
    const callsBeforeSwitch = ufw.calls.length;
    const switched = await manager.sync(48888);
    expect(switched).toEqual({ state: "managed", backend: "ufw", port: 48888 });
    const switchOps = ufw.calls.slice(callsBeforeSwitch).map((c) => c.args.join(" "));
    expect(switchOps[0]).toBe("status numbered");
    expect(switchOps[1]).toBe(`allow 48888/tcp comment ${manager.tag}`);
    expect(switchOps[2]).toBe("status numbered");
    expect(switchOps[3]).toBe("--force delete 4");
    expect(switchOps[4]).toBe("--force delete 3");
    expect(ufw.rules.filter((r) => r.comment === manager.tag).map((r) => r.to)).toEqual(["48888/tcp", "48888/tcp (v6)"]);

    // Disable -> removes Kulo rules, preserves user rules
    const closed = await manager.sync(null);
    expect(closed).toEqual({ state: "noop", backend: "ufw" });
    expect(ufw.rules).toEqual(baseUserRules);
  });

  it("treats preexisting user-allowed ports as preexisting and never deletes them", async () => {
    const ufw = createMockUfw(baseUserRules);
    const manager = new PublicFirewallManager({
      instanceTag: "test",
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/sbin/ufw",
      runCommand: ufw.runCommand,
    });

    await manager.sync(47798);
    // Switch to 443 (already allowed by user's Nginx rule): cleans up 47798 and does not duplicate 443
    const on443 = await manager.sync(443);
    expect(on443).toEqual({ state: "preexisting", backend: "ufw", port: 443 });
    expect(ufw.rules).toEqual(baseUserRules);

    // Disabling does NOT touch user's 443 rule
    const off = await manager.sync(null);
    expect(off).toEqual({ state: "noop", backend: "ufw" });
    expect(ufw.rules).toEqual(baseUserRules);
  });

  it("reconciles orphaned rules after crash using deterministic stateDir tag without touching other instances", async () => {
    const stateDirA = makeTmpDir();
    const stateDirB = makeTmpDir();
    const ufw = createMockUfw(baseUserRules);

    const instA1 = new PublicFirewallManager({
      stateDir: stateDirA,
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/sbin/ufw",
      runCommand: ufw.runCommand,
    });
    const instB = new PublicFirewallManager({
      stateDir: stateDirB,
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/sbin/ufw",
      runCommand: ufw.runCommand,
    });

    await instA1.sync(47798);
    await instB.sync(47799);

    // Simulate crash of instA1 and fresh startup of instA2 with public access disabled
    const instA2 = new PublicFirewallManager({
      stateDir: stateDirA,
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/sbin/ufw",
      runCommand: ufw.runCommand,
    });
    await instA2.sync(null);

    expect(ufw.rules.filter((r) => r.comment === instA1.tag)).toHaveLength(0);
    expect(ufw.rules.filter((r) => r.comment === instB.tag).map((r) => r.to)).toEqual(["47799/tcp", "47799/tcp (v6)"]);
  });

  it("returns noop when ufw is inactive, manual_required when non-root, and unsupported off Linux", async () => {
    const inactiveUfw = createMockUfw([], false);
    const onInactive = new PublicFirewallManager({
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/sbin/ufw",
      runCommand: inactiveUfw.runCommand,
    });
    expect(await onInactive.sync(47798)).toEqual({ state: "noop" });

    const runSpy = vi.fn();
    const nonRoot = new PublicFirewallManager({
      platform: "linux",
      getuid: () => 1000,
      existsSync: (p) => p === "/usr/sbin/ufw",
      runCommand: runSpy,
    });
    expect(await nonRoot.sync(47798)).toMatchObject({ state: "manual_required", backend: "ufw", port: 47798 });
    expect(await nonRoot.sync(null)).toEqual({ state: "noop" });
    expect(runSpy).not.toHaveBeenCalled();

    const onMac = new PublicFirewallManager({
      platform: "darwin",
      getuid: () => 501,
      existsSync: () => true,
      runCommand: runSpy,
    });
    expect(await onMac.sync(47798)).toEqual({ state: "unsupported" });
    expect(runSpy).not.toHaveBeenCalled();
  });
});

describe("PublicFirewallManager (firewalld)", () => {
  function createMockFirewalld(runtimeInitial: number[], permanentInitial: number[] = []) {
    const runtime = new Set(runtimeInitial);
    const permanent = new Set(permanentInitial);
    const runCommand: FirewallCommandRunner = async (_file, args): Promise<FirewallCommandResult> => {
      if (args[0] === "--state") return { exitCode: 0, stdout: "running\n", stderr: "" };
      if (args[0] === "--permanent" && args[1]?.startsWith("--query-port=")) {
        const port = Number(args[1].slice("--query-port=".length).replace("/tcp", ""));
        return { exitCode: permanent.has(port) ? 0 : 1, stdout: permanent.has(port) ? "yes\n" : "no\n", stderr: "" };
      }
      if (args[0]?.startsWith("--query-port=")) {
        const port = Number(args[0].slice("--query-port=".length).replace("/tcp", ""));
        return { exitCode: runtime.has(port) ? 0 : 1, stdout: runtime.has(port) ? "yes\n" : "no\n", stderr: "" };
      }
      if (args[0]?.startsWith("--add-port=")) {
        const port = Number(args[0].slice("--add-port=".length).replace("/tcp", ""));
        runtime.add(port);
        return { exitCode: 0, stdout: "success\n", stderr: "" };
      }
      if (args[0]?.startsWith("--remove-port=")) {
        const port = Number(args[0].slice("--remove-port=".length).replace("/tcp", ""));
        if (!runtime.has(port)) return { exitCode: 11, stdout: "", stderr: "Warning: NOT_ENABLED" };
        runtime.delete(port);
        return { exitCode: 0, stdout: "success\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unsupported" };
    };
    return { runtime, permanent, runCommand };
  }

  it("manages runtime ports, respects preexisting and permanent rules, and cleans up persisted ports after crash", async () => {
    const stateDir = makeTmpDir();
    const fwd = createMockFirewalld([443], [443]);

    const mgr1 = new PublicFirewallManager({
      stateDir,
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/bin/firewall-cmd" || fs.existsSync(p),
      runCommand: fwd.runCommand,
    });

    // Preexisting port 443 is untouched
    expect(await mgr1.sync(443)).toEqual({ state: "preexisting", backend: "firewalld", port: 443 });

    // Open 47798
    expect(await mgr1.sync(47798)).toEqual({ state: "managed", backend: "firewalld", port: 47798 });
    expect(fwd.runtime.has(47798)).toBe(true);

    // Switch 47798 -> 48888
    expect(await mgr1.sync(48888)).toEqual({ state: "managed", backend: "firewalld", port: 48888 });
    expect(fwd.runtime.has(48888)).toBe(true);
    expect(fwd.runtime.has(47798)).toBe(false);

    // Simulate crash & restart -> mgr2 reads persisted public-firewall.json and closes 48888 on sync(null)
    const mgr2 = new PublicFirewallManager({
      stateDir,
      platform: "linux",
      getuid: () => 0,
      existsSync: (p) => p === "/usr/bin/firewall-cmd" || fs.existsSync(p),
      runCommand: fwd.runCommand,
    });
    expect(await mgr2.sync(null)).toEqual({ state: "noop", backend: "firewalld" });
    expect(fwd.runtime.has(48888)).toBe(false);
    expect(fwd.runtime.has(443)).toBe(true);

    // If user later makes a Kulo-opened port permanent, Kulo stops tracking it without removing it
    expect(await mgr2.sync(49999)).toEqual({ state: "managed", backend: "firewalld", port: 49999 });
    fwd.permanent.add(49999);
    expect(await mgr2.sync(null)).toEqual({ state: "noop", backend: "firewalld" });
    expect(fwd.runtime.has(49999)).toBe(true);
  });
});

describe("PublicIngressManager & Hub firewall integration", () => {
  it("syncs firewall on bind, port switch, standby promotion handoff, and stop", async () => {
    const synced: Array<number | null> = [];
    const firewall: PublicFirewallController = {
      async sync(port: number | null): Promise<PublicFirewallStatus> {
        synced.push(port);
        return port === null ? { state: "noop", backend: "ufw" } : { state: "managed", backend: "ufw", port };
      },
    };
    const ingress = new PublicIngressManager({ firewall });
    try {
      const handlerA = vi.fn();
      await ingress.setRelayHandler(handlerA, { listenPort: 0 });
      const portA = ingress.listenPort!;
      expect(portA).toBeGreaterThan(0);
      expect(synced).toEqual([portA]);
      expect(ingress.firewallStatus).toEqual({ state: "managed", backend: "ufw", port: portA });

      // Promotion retains listener and firewall on the same port without closing it
      const retired = vi.fn();
      ingress.retainRelayForPromotion(handlerA, retired);
      await ingress.stopAccepting(handlerA);
      expect(ingress.isListening()).toBe(true);
      expect(synced).toEqual([portA]);

      await ingress.setLocalHubTarget({ port: 12345, listenPort: portA, expectedSpkiSHA256: "a".repeat(64), skipVerify: true });
      expect(synced).toEqual([portA]);

      // Switch to a new distinct port
      const nextPort = await new Promise<number>((resolve, reject) => {
        const probeServer = net.createServer();
        probeServer.once("error", reject).listen({ host: "0.0.0.0", port: 0 }, () => {
          const addr = probeServer.address();
          const chosen = addr && typeof addr !== "string" ? addr.port : 0;
          probeServer.close(() => resolve(chosen));
        });
      });
      await ingress.setLocalHubTarget({ port: 12345, listenPort: nextPort, expectedSpkiSHA256: "a".repeat(64), skipVerify: true });
      const portB = ingress.listenPort!;
      expect(portB).toBe(nextPort);
      expect(portB).not.toBe(portA);
      expect(synced).toEqual([portA, portB]);

      // Stop closes the listener and releases the firewall rule
      await ingress.stop();
      expect(synced).toEqual([portA, portB, null]);
      expect(ingress.firewallStatus).toEqual({ state: "noop", backend: "ufw" });
    } finally {
      await ingress.stop();
    }
  });

  it("does not fail listener binding when firewall sync throws and retries on next configure", async () => {
    let fail = true;
    const firewall: PublicFirewallController = {
      async sync(port: number | null): Promise<PublicFirewallStatus> {
        if (fail) throw new Error("ufw busy");
        return port === null ? { state: "noop", backend: "ufw" } : { state: "managed", backend: "ufw", port };
      },
    };
    const ingress = new PublicIngressManager({ firewall });
    try {
      await ingress.setRelayHandler(vi.fn(), { listenPort: 0 });
      const port = ingress.listenPort!;
      expect(ingress.isListening()).toBe(true);
      expect(ingress.firewallStatus).toEqual({ state: "error", port, error: "ufw busy" });

      fail = false;
      await ingress.setRelayHandler(vi.fn(), { listenPort: port });
      expect(ingress.firewallStatus).toEqual({ state: "managed", backend: "ufw", port });
    } finally {
      await ingress.stop();
    }
  });

  it("does not emit a premature stopped status for the next revision while firewall sync runs during a port switch", async () => {
    let releaseSecondSync!: () => void;
    let syncCount = 0;
    const firewall: PublicFirewallController = {
      async sync(port: number | null): Promise<PublicFirewallStatus> {
        syncCount++;
        if (syncCount === 2 && port !== null) {
          await new Promise<void>((resolve) => { releaseSecondSync = resolve; });
        }
        return port === null ? { state: "noop", backend: "ufw" } : { state: "managed", backend: "ufw", port };
      },
    };
    const wsServer = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      handleProtocols: (protocols) => (protocols.has(KULO_RELAY_SUBPROTOCOL) ? KULO_RELAY_SUBPROTOCOL : false),
    });
    await new Promise<void>((resolve) => wsServer.once("listening", resolve));
    const wsAddr = wsServer.address();
    const wsPort = wsAddr && typeof wsAddr !== "string" ? wsAddr.port : 0;

    const ingress = new PublicIngressManager({ firewall });
    const reports: EnvRelayStatusReport[] = [];
    const relay = new RelayServer({
      publicIngress: ingress,
      getWsRelayTarget: () => ({ url: `ws://127.0.0.1:${wsPort}/ws/relay`, deviceId: "relay-1", envToken: "tok" }),
      onStatusChange: (report) => reports.push(report),
    });

    const reserveFreePort = () => new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject).listen({ host: "0.0.0.0", port: 0 }, () => {
        const addr = srv.address();
        const port = addr && typeof addr !== "string" ? addr.port : 0;
        srv.close(() => resolve(port));
      });
    });

    try {
      const portA = await reserveFreePort();
      const portB = await reserveFreePort();
      const baseDirective = {
        enabled: true,
        hubId: "hub-1",
        expectedSpkiSHA256: "a".repeat(64),
        leaseExpiresAt: Date.now() + 60_000,
        directTargets: [],
        wsRelayPath: "/ws/relay" as const,
        maxConnections: 16,
        maxPerIpConnections: 8,
      };
      await relay.applyConfig({ ...baseDirective, configRevision: 1, listenPort: portA });
      await vi.waitFor(() => expect(reports.some((r) => r.configRevision === 1 && r.backhaulMode === "ws-relay")).toBe(true));

      // Start switching from portA -> portB while firewall sync is pending
      const switching = relay.applyConfig({ ...baseDirective, configRevision: 2, listenPort: portB });
      await vi.waitFor(() => expect(releaseSecondSync).toBeTypeOf("function"));

      // Connect and immediately drop a client socket on portA during the firewall sync window
      await new Promise<void>((resolve) => {
        const sock = net.connect({ host: "127.0.0.1", port: portA }, () => {
          sock.write(Buffer.from([0x16, 0x03, 0x03, 0x00, 0x08, 0x01]));
          setTimeout(() => { sock.destroy(); resolve(); }, 20);
        });
        sock.once("error", () => resolve());
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      releaseSecondSync();
      await switching;

      const rev2Reports = reports.filter((r) => r.configRevision === 2);
      expect(rev2Reports.some((r) => r.state === "stopped")).toBe(false);
      expect(rev2Reports[0]).toMatchObject({
        configRevision: 2,
        state: "listening",
        listenPort: portB,
        firewall: { state: "managed", backend: "ufw", port: portB },
      });
    } finally {
      await relay.close();
      await ingress.stop();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    }
  });

  it("validates firewall status across BridgeRelayControl and enriches unreachable hints in PublicEndpointsService", async () => {
    const reports: EnvRelayStatusReport[] = [];
    const ws = Object.assign(new EventEmitter(), { close: vi.fn(), send: vi.fn() }) as unknown as import("ws").WebSocket;
    const bridge = new BridgeRelayControl(
      (id) => (id === "relay-1" ? ws : undefined),
      (_id, status) => reports.push(status),
    );

    const validReport: EnvRelayStatusReport = {
      configRevision: 2,
      state: "listening",
      listenPort: 47798,
      activeConnections: 0,
      firewall: { state: "manual_required", backend: "ufw", port: 47798, error: "需要 root 权限" },
    };
    bridge.receive("relay-1", ws, { type: "env.relay_status", ...validReport });
    expect(reports).toEqual([validReport]);

    // Malformed firewall payload is rejected
    bridge.receive("relay-1", ws, {
      type: "env.relay_status",
      configRevision: 3,
      state: "listening",
      activeConnections: 0,
      firewall: { state: "bogus" } as unknown as PublicFirewallStatus,
    });
    expect(ws.close).toHaveBeenCalledWith(4002, "Invalid relay status");

    // PublicEndpointsService propagates firewall metadata and enriches timeout error on manual_required
    let directiveRev = 0;
    const device = {
      id: "relay-1",
      name: "VPS",
      kind: "reverse-ws" as const,
      deviceKind: "computer" as const,
      status: "online" as const,
      rootDir: "/var/lib/kulo",
      publicRelayCapable: true,
      publicAccess: { enabled: true, port: 47798, allowRelay: true },
    };
    const service = new PublicEndpointsService({
      devices: {
        enabled: true,
        hubId: "hub-1",
        localNodeId: "local",
        clusterEpoch: 1,
        primaryNodeId: "local",
        preferredPrimaryNodeId: "local",
        recordLocalMobileSpkiSHA256: vi.fn(),
        publishMobileEndpointRevision: vi.fn(() => 1),
        isActivePairedPrincipal: () => true,
      },
      env: {
        listEnvs: () => [{ id: "relay-1", kind: "reverse-ws", online: true, rootDir: "/var/lib/kulo", capabilities: ["public-relay-v1"], publicIps: ["178.157.51.173"] } as never],
        sendRelayConfig: (_id, directive) => { directiveRev = directive.configRevision; return true; },
        requestPublicProbe: vi.fn(),
      },
      connector: {
        status: async () => ({ spkiSHA256: "a".repeat(64), candidates: [], boundPort: 49807 }) as never,
        activeListenPort: 49807,
      },
      ingress: {
        setLocalHubTarget: vi.fn(),
        clearLocalHubTarget: vi.fn(),
        releaseIdleListener: vi.fn(),
      },
      getDeviceView: () => ({
        enabled: true,
        role: "hub",
        hubId: "hub-1",
        hubName: "MacMini",
        hubUrls: [],
        devices: [device],
      }) as never,
      lookup: async () => [{ address: "178.157.51.173", family: 4 }],
      fetchPinned: async () => { throw new Error("Public endpoint probe timed out"); },
    });

    try {
      await service.syncRelayNode("relay-1");
      service.onRelayStatus("relay-1", {
        configRevision: directiveRev,
        state: "listening",
        listenPort: 47798,
        activeConnections: 0,
        firewall: { state: "manual_required", backend: "ufw", port: 47798 },
      });
      const verified = await service.verifyNodePublicAccess("relay-1", { force: true });
      expect(verified.state).toBe("unreachable");
      expect(verified.firewall).toEqual({ state: "manual_required", backend: "ufw", port: 47798 });
      expect(verified.error).toContain("Public endpoint probe timed out");
      expect(verified.error).toContain("ufw");
      expect(verified.error).toContain("47798/tcp");
    } finally {
      await service.close();
    }
  });
});
