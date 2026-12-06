import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { KULO_RELAY_SUBPROTOCOL, type EnvRelayStatusReport, type PublicFirewallStatus } from "@kulo/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasPreexistingUfwPublicTcpAllow, parseUfwNumberedStatus, PublicFirewallManager,
  PublicIngressManager, RelayServer, type FirewallCommandResult, type FirewallCommandRunner,
  type PublicFirewallController,
} from "../packages/env/src/index.js";
import { BridgeRelayControl } from "../packages/env/src/bridge-relay.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

interface UfwRule { to: string; action: string; from: string; comment?: string }

function mockUfw(initial: UfwRule[], active = true) {
  const rules = [...initial];
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const render = () => !active ? "Status: inactive\n" : [
    "Status: active", "", "     To                         Action      From", "     --                         ------      ----",
    ...rules.map((r, i) => `[${String(i + 1).padStart(2, " ")}] ${r.to.padEnd(26)} ${r.action.padEnd(11)} ${r.from}${r.comment ? ` # ${r.comment}` : ""}`), "",
  ].join("\n");
  const runCommand: FirewallCommandRunner = async (file, args): Promise<FirewallCommandResult> => {
    calls.push({ file, args });
    if (args[0] === "status" && args[1] === "numbered") return { exitCode: 0, stdout: render(), stderr: "" };
    if (args[0] === "allow" && args[1] && args[2] === "comment" && args[3]) {
      rules.push(
        { to: args[1], action: "ALLOW IN", from: "Anywhere", comment: args[3] },
        { to: `${args[1]} (v6)`, action: "ALLOW IN", from: "Anywhere (v6)", comment: args[3] },
      );
      return { exitCode: 0, stdout: "Rule added\nRule added (v6)\n", stderr: "" };
    }
    if (args[0] === "--force" && args[1] === "delete" && args[2]) {
      const idx = Number(args[2]) - 1;
      if (idx < 0 || idx >= rules.length) return { exitCode: 1, stdout: "", stderr: "ERROR: Invalid rule number" };
      rules.splice(idx, 1);
      return { exitCode: 0, stdout: "Rule deleted\n", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `Unsupported: ${args.join(" ")}` };
  };
  return { rules, calls, runCommand };
}

function mockFirewalld(rtInit: number[], permInit: number[] = []) {
  const runtime = new Set(rtInit);
  const permanent = new Set(permInit);
  const portOf = (arg: string, pfx: string) => Number(arg.slice(pfx.length).replace("/tcp", ""));
  const q = (set: Set<number>, arg: string) => {
    const ok = set.has(portOf(arg, "--query-port="));
    return { exitCode: ok ? 0 : 1, stdout: ok ? "yes\n" : "no\n", stderr: "" };
  };
  const runCommand: FirewallCommandRunner = async (_f, args): Promise<FirewallCommandResult> => {
    if (args[0] === "--state") return { exitCode: 0, stdout: "running\n", stderr: "" };
    if (args[0] === "--permanent" && args[1]?.startsWith("--query-port=")) return q(permanent, args[1]);
    if (args[0]?.startsWith("--query-port=")) return q(runtime, args[0]);
    if (args[0]?.startsWith("--add-port=")) {
      runtime.add(portOf(args[0], "--add-port="));
      return { exitCode: 0, stdout: "success\n", stderr: "" };
    }
    if (args[0]?.startsWith("--remove-port=")) {
      const p = portOf(args[0], "--remove-port=");
      if (!runtime.has(p)) return { exitCode: 11, stdout: "", stderr: "Warning: NOT_ENABLED" };
      runtime.delete(p);
      return { exitCode: 0, stdout: "success\n", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: "unsupported" };
  };
  return { runtime, permanent, runCommand };
}

const freePort = () => new Promise<number>((res, rej) => {
  const srv = net.createServer();
  srv.once("error", rej).listen({ host: "0.0.0.0", port: 0 }, () => {
    const a = srv.address();
    srv.close(() => res(a && typeof a !== "string" ? a.port : 0));
  });
});

const mkUfw = (runCommand: FirewallCommandRunner, extra: Partial<ConstructorParameters<typeof PublicFirewallManager>[0]> = {}) =>
  new PublicFirewallManager({ platform: "linux", getuid: () => 0, existsSync: (p) => p === "/usr/sbin/ufw", runCommand, ...extra });

const baseRules: UfwRule[] = [
  { to: "Anywhere on tailscale0", action: "ALLOW IN", from: "Anywhere", comment: "Tailscale all internal services" },
  { to: "443/tcp", action: "ALLOW IN", from: "Anywhere", comment: "Nginx" },
];

describe("UFW parser & PublicFirewallManager (UFW / firewalld)", () => {
  it("parses numbered UFW rules and detects preexisting public TCP allows", () => {
    const sample = [
      "Status: active", "", "     To                         Action      From", "     --                         ------      ----",
      "[ 1] Anywhere on tailscale0     ALLOW IN    Anywhere                   # Tailscale all internal services",
      "[ 2] 41641/udp                  ALLOW IN    Anywhere                   # Tailscale WireGuard",
      "[ 3] 443/tcp                    ALLOW IN    Anywhere                   # Nginx L4 PROXY protocol",
      "[ 4] 47790:47800/tcp            ALLOW IN    Anywhere (log)",
      "[ 5] 48000/tcp                  ALLOW IN    10.0.0.0/8",
      "[ 6] 48001/tcp                  DENY IN     Anywhere",
      "[ 7] 48002/tcp                  ALLOW OUT   Anywhere (out)",
      "[ 8] 47898/tcp                  ALLOW       Anywhere                   # kulo-public-ingress-demo",
      "[ 9] 47898/tcp (v6)             ALLOW IN    Anywhere (v6)              # kulo-public-ingress-demo",
      "[10] Anywhere (v6) on tailscale0 ALLOW IN   Anywhere (v6)              # Tailscale all internal services", "",
    ].join("\n");
    const parsed = parseUfwNumberedStatus(sample);
    expect([parsed?.active, parsed?.rules.length]).toEqual([true, 10]);
    expect(parsed?.rules[0]).toMatchObject({ index: 1, iface: "tailscale0", target: "Anywhere", ipv6: false });
    expect(parsed?.rules[7]).toMatchObject({ index: 8, direction: "IN", ownedPort: 47898, comment: "kulo-public-ingress-demo" });
    expect(parsed?.rules[8]).toMatchObject({ index: 9, ipv6: true, ownedPort: 47898, comment: "kulo-public-ingress-demo" });
    for (const [p, ok] of [[443, true], [47795, true], [41641, false], [48000, false], [48001, false], [48002, false], [47898, false], [7790, false]] as const) {
      expect(hasPreexistingUfwPublicTcpAllow(parsed!.rules, p, "kulo-public-ingress-demo"), String(p)).toBe(ok);
    }
  });

  it("manages UFW open, idempotent sync, ordered switch, preexisting preservation, crash isolation, and fallbacks", async () => {
    const ufw = mockUfw(baseRules);
    const mgr = mkUfw(ufw.runCommand, { instanceTag: "test" });
    const owned = (u = ufw, t = mgr.tag) => u.rules.filter((r) => r.comment === t).map((r) => r.to);
    expect(await mgr.sync(47798)).toEqual({ state: "managed", backend: "ufw", port: 47798 });
    expect(owned()).toEqual(["47798/tcp", "47798/tcp (v6)"]);
    const nRep = ufw.calls.length;
    expect(await mgr.sync(47798)).toEqual({ state: "managed", backend: "ufw", port: 47798 });
    expect(ufw.calls.slice(nRep).map((c) => c.args[0])).toEqual(["status"]);
    const nSw = ufw.calls.length;
    expect(await mgr.sync(48888)).toEqual({ state: "managed", backend: "ufw", port: 48888 });
    expect(ufw.calls.slice(nSw).map((c) => c.args.join(" "))).toEqual([
      "status numbered", `allow 48888/tcp comment ${mgr.tag}`, "status numbered", "--force delete 4", "--force delete 3",
    ]);
    expect(owned()).toEqual(["48888/tcp", "48888/tcp (v6)"]);
    expect([await mgr.sync(443), ufw.rules]).toEqual([{ state: "preexisting", backend: "ufw", port: 443 }, baseRules]);
    expect([await mgr.sync(null), ufw.rules]).toEqual([{ state: "noop", backend: "ufw" }, baseRules]);

    const [dirA, dirB] = [useTempDir("kulo-fw-a-"), useTempDir("kulo-fw-b-")];
    const iso = mockUfw(baseRules);
    const [instA, instB] = [mkUfw(iso.runCommand, { stateDir: dirA }), mkUfw(iso.runCommand, { stateDir: dirB })];
    await instA.sync(47798);
    await instB.sync(47799);
    await mkUfw(iso.runCommand, { stateDir: dirA }).sync(null);
    expect([owned(iso, instA.tag), owned(iso, instB.tag)]).toEqual([[], ["47799/tcp", "47799/tcp (v6)"]]);

    const spy = vi.fn();
    expect(await mkUfw(mockUfw([], false).runCommand).sync(47798)).toEqual({ state: "noop" });
    expect(await mkUfw(spy, { getuid: () => 1000 }).sync(47798)).toMatchObject({ state: "manual_required", backend: "ufw", port: 47798 });
    expect(await mkUfw(spy, { getuid: () => 1000 }).sync(null)).toEqual({ state: "noop" });
    expect(await mkUfw(spy, { platform: "darwin", getuid: () => 501, existsSync: () => true }).sync(47798)).toEqual({ state: "unsupported" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("manages firewalld runtime ports, respects preexisting/permanent rules, and cleans up persisted ports", async () => {
    const stateDir = useTempDir("kulo-fw-fd-");
    const fwd = mockFirewalld([443], [443]);
    const mkFd = () => new PublicFirewallManager({
      stateDir, platform: "linux", getuid: () => 0,
      existsSync: (p) => p === "/usr/bin/firewall-cmd" || fs.existsSync(p), runCommand: fwd.runCommand,
    });
    const m1 = mkFd();
    expect(await m1.sync(443)).toEqual({ state: "preexisting", backend: "firewalld", port: 443 });
    expect(await m1.sync(47798)).toEqual({ state: "managed", backend: "firewalld", port: 47798 });
    expect(await m1.sync(48888)).toEqual({ state: "managed", backend: "firewalld", port: 48888 });
    expect([fwd.runtime.has(48888), fwd.runtime.has(47798)]).toEqual([true, false]);
    const m2 = mkFd();
    expect(await m2.sync(null)).toEqual({ state: "noop", backend: "firewalld" });
    expect([fwd.runtime.has(48888), fwd.runtime.has(443)]).toEqual([false, true]);
    expect(await m2.sync(49999)).toEqual({ state: "managed", backend: "firewalld", port: 49999 });
    fwd.permanent.add(49999);
    expect([await m2.sync(null), fwd.runtime.has(49999)]).toEqual([{ state: "noop", backend: "firewalld" }, true]);
  });
});

describe("PublicIngressManager & Hub firewall integration", () => {
  const ufwStatus = (port: number | null) =>
    port === null ? { state: "noop" as const, backend: "ufw" as const } : { state: "managed" as const, backend: "ufw" as const, port };

  it("syncs firewall on bind, promotion handoff, port switch, stop, and recovers from errors", async () => {
    const synced: Array<number | null> = [];
    const ingress = new PublicIngressManager({
      firewall: {
        async sync(p) {
          synced.push(p);
          return ufwStatus(p);
        },
      },
    });
    registerCleanup(() => ingress.stop());
    const hA = vi.fn();
    await ingress.setRelayHandler(hA, { listenPort: 0 });
    const pA = ingress.listenPort!;
    expect(pA).toBeGreaterThan(0);
    expect([synced, ingress.firewallStatus]).toEqual([[pA], ufwStatus(pA)]);
    ingress.retainRelayForPromotion(hA, vi.fn());
    await ingress.stopAccepting(hA);
    expect([ingress.isListening(), synced]).toEqual([true, [pA]]);
    await ingress.setLocalHubTarget({ port: 12345, listenPort: pA, expectedSpkiSHA256: "a".repeat(64), skipVerify: true });
    expect(synced).toEqual([pA]);
    const pB = await freePort();
    await ingress.setLocalHubTarget({ port: 12345, listenPort: pB, expectedSpkiSHA256: "a".repeat(64), skipVerify: true });
    expect([ingress.listenPort, ingress.listenPort !== pA, synced]).toEqual([pB, true, [pA, pB]]);
    await ingress.stop();
    expect([synced, ingress.firewallStatus]).toEqual([[pA, pB, null], ufwStatus(null)]);

    let fail = true;
    const ing2 = new PublicIngressManager({
      firewall: {
        async sync(p) {
          if (fail) throw new Error("ufw busy");
          return ufwStatus(p);
        },
      },
    });
    registerCleanup(() => ing2.stop());
    await ing2.setRelayHandler(vi.fn(), { listenPort: 0 });
    const p2 = ing2.listenPort!;
    expect([ing2.isListening(), ing2.firewallStatus]).toEqual([true, { state: "error", port: p2, error: "ufw busy" }]);
    fail = false;
    await ing2.setRelayHandler(vi.fn(), { listenPort: p2 });
    expect(ing2.firewallStatus).toEqual(ufwStatus(p2));
  });

  it("avoids premature stopped status for next revision while firewall sync runs during port switch", async () => {
    let release!: () => void;
    let calls = 0;
    const firewall: PublicFirewallController = {
      async sync(port) {
        if (++calls === 2 && port !== null) {
          await new Promise<void>((r) => {
            release = r;
          });
        }
        return ufwStatus(port);
      },
    };
    const wsSrv = new WebSocketServer({
      host: "127.0.0.1", port: 0, handleProtocols: (ps) => (ps.has(KULO_RELAY_SUBPROTOCOL) ? KULO_RELAY_SUBPROTOCOL : false),
    });
    await new Promise<void>((r) => wsSrv.once("listening", r));
    registerCleanup(() => new Promise<void>((r) => wsSrv.close(() => r())));
    const ingress = new PublicIngressManager({ firewall });
    registerCleanup(() => ingress.stop());
    const reports: EnvRelayStatusReport[] = [];
    const relay = new RelayServer({
      publicIngress: ingress,
      getWsRelayTarget: () => ({ url: `ws://127.0.0.1:${(wsSrv.address() as net.AddressInfo).port}/ws/relay`, deviceId: "relay-1", envToken: "tok" }),
      onStatusChange: (r) => reports.push(r),
    });
    registerCleanup(() => relay.close());

    const [pA, pB] = [await freePort(), await freePort()];
    const base = {
      enabled: true, hubId: "hub-1", expectedSpkiSHA256: "a".repeat(64), leaseExpiresAt: Date.now() + 60_000,
      directTargets: [], wsRelayPath: "/ws/relay" as const, maxConnections: 16, maxPerIpConnections: 8,
    };
    await relay.applyConfig({ ...base, configRevision: 1, listenPort: pA });
    await vi.waitFor(() => expect(reports.some((r) => r.configRevision === 1 && r.backhaulMode === "ws-relay")).toBe(true));

    const switching = relay.applyConfig({ ...base, configRevision: 2, listenPort: pB });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await new Promise<void>((res) => {
      const sock = net.connect({ host: "127.0.0.1", port: pA }, () => {
        sock.write(Buffer.from([0x16, 0x03, 0x03, 0x00, 0x08, 0x01]));
        setTimeout(() => {
          sock.destroy();
          res();
        }, 20);
      });
      sock.once("error", () => res());
    });
    await new Promise((r) => setTimeout(r, 20));
    release();
    await switching;
    const rev2 = reports.filter((r) => r.configRevision === 2);
    expect(rev2.some((r) => r.state === "stopped")).toBe(false);
    expect(rev2[0]).toMatchObject({ configRevision: 2, state: "listening", listenPort: pB, firewall: ufwStatus(pB) });
  });

  it("validates firewall status in BridgeRelayControl and enriches manual_required hints in PublicEndpointsService", async () => {
    const reports: EnvRelayStatusReport[] = [];
    const ws = Object.assign(new EventEmitter(), { close: vi.fn(), send: vi.fn() }) as unknown as WebSocket;
    const bridge = new BridgeRelayControl((id) => (id === "relay-1" ? ws : undefined), (_id, st) => reports.push(st));
    const valid: EnvRelayStatusReport = {
      configRevision: 2, state: "listening", listenPort: 47798, activeConnections: 0,
      firewall: { state: "manual_required", backend: "ufw", port: 47798, error: "需要 root 权限" },
    };
    bridge.receive("relay-1", ws, { type: "env.relay_status", ...valid });
    expect(reports).toEqual([valid]);
    bridge.receive("relay-1", ws, {
      type: "env.relay_status", configRevision: 3, state: "listening", activeConnections: 0,
      firewall: { state: "bogus" } as unknown as PublicFirewallStatus,
    });
    expect(ws.close).toHaveBeenCalledWith(4002, "Invalid relay status");

    let rev = 0;
    const dev = {
      id: "relay-1", name: "VPS", kind: "reverse-ws", deviceKind: "computer", status: "online",
      rootDir: "/var/lib/kulo", publicRelayCapable: true, publicAccess: { enabled: true, port: 47798, allowRelay: true },
    };
    const svc = new PublicEndpointsService({
      devices: {
        enabled: true, hubId: "hub-1", localNodeId: "local", clusterEpoch: 1, primaryNodeId: "local",
        preferredPrimaryNodeId: "local", recordLocalMobileSpkiSHA256: vi.fn(), publishMobileEndpointRevision: vi.fn(() => 1), isActivePairedPrincipal: () => true,
      },
      env: {
        listEnvs: () => [makeEnvDescriptor({ id: "relay-1", kind: "reverse-ws", rootDir: "/var/lib/kulo", capabilities: ["public-relay-v1"], publicIps: ["178.157.51.173"] })],
        sendRelayConfig: (_id, d) => {
          rev = d.configRevision;
          return true;
        },
        requestPublicProbe: vi.fn(),
      },
      connector: { status: async () => ({ spkiSHA256: "a".repeat(64), candidates: [], boundPort: 49807 }) as never, activeListenPort: 49807 },
      ingress: { setLocalHubTarget: vi.fn(), clearLocalHubTarget: vi.fn(), releaseIdleListener: vi.fn() },
      getDeviceView: () => ({ enabled: true, role: "hub", hubId: "hub-1", hubName: "MacMini", hubUrls: [], devices: [dev] }) as never,
      lookup: async () => [{ address: "178.157.51.173", family: 4 }],
      fetchPinned: async () => { throw new Error("Public endpoint probe timed out"); },
    });
    registerCleanup(() => svc.close());
    await svc.syncRelayNode("relay-1");
    svc.onRelayStatus("relay-1", { configRevision: rev, state: "listening", listenPort: 47798, activeConnections: 0, firewall: { state: "manual_required", backend: "ufw", port: 47798 } });
    const res = await svc.verifyNodePublicAccess("relay-1", { force: true });
    expect(res).toMatchObject({ state: "unreachable", firewall: { state: "manual_required", backend: "ufw", port: 47798 } });
    for (const s of ["Public endpoint probe timed out", "ufw", "47798/tcp"]) expect(res.error).toContain(s);
  });
});
