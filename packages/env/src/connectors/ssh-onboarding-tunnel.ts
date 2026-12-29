import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import net, { type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isValidLocalSshAlias, isValidSpkiSha256, type ConnectorCallResult as Result } from "@kulo/protocol";
import type { AgentTransportTarget } from "../agent-transport.js";
import { INSTALL_STAGE_MARKER } from "../peer-installer.js";
import { createPinnedHttpsAgent } from "../pinned-tls.js";
import { failed } from "./cli-runner.js";

type HubEndpoint = { host: string; port: number; pin?: string };
interface TunnelOptions {
  id: string; remotePort: number; command: string; target: AgentTransportTarget;
  args: string[]; env: NodeJS.ProcessEnv; signal: AbortSignal; lifetime: AbortSignal;
}
interface Tunnel {
  close: () => void;
  alias: string;
  stage?: string;
  reported?: string;
  lease?: NodeJS.Timeout;
  waiter?: (r: Result) => void;
}
const closed = () => failed("ssh_tunnel_closed", "SSH 隧道已断开。");
const cancelled = () => failed("connection_cancelled", "SSH 操作已取消。");
const validPort = (p: number) => Number.isInteger(p) && p > 0 && p <= 65_535;
const READY = "KULO-TUNNEL-READY";

// The only upstream is the active paired Env transport. No URL comes from the SSH request.
function endpoint(target: AgentTransportTarget): HubEndpoint | undefined {
  let u: URL;
  try { u = new URL(target.wsUrl); } catch { return; }
  const port = Number(u.port || (u.protocol === "wss:" ? 443 : 80));
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/ws/env" || !validPort(port)) return;
  if (u.protocol === "wss:" && isValidSpkiSha256(target.spkiSHA256)) {
    return { host: u.hostname, port, pin: target.spkiSHA256 };
  }
  if (u.protocol !== "ws:") return;
  if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return { host: "127.0.0.1", port };
  if (u.hostname === "[::1]") return { host: "::1", port };
}

export const isSshOnboardingTarget = (target: AgentTransportTarget): boolean => !!endpoint(target);

// Keep HTTP and subsequent WebSocket upgrades byte-for-byte intact. Never pipe
// any bytes (including pairing headers) before checking the paired Hub's pin.
function connectHub(client: Socket, { host, port, pin }: HubEndpoint) {
  const agent = pin ? createPinnedHttpsAgent(pin, { timeoutMs: 10_000 }) : undefined;
  let upstream: Duplex | undefined;
  const stop = () => client.destroy();
  client.on("error", stop).once("close", () => { agent?.destroy(); upstream?.destroy(); });
  client.setTimeout(180_000, stop);
  const attach = (s: Duplex) => {
    if (client.destroyed) { s.destroy(); return; }
    upstream = s;
    // A clean FIN lets pipe flush pending installer bytes before closing the client.
    s.on("error", stop).once("close", () => { if (!s.readableEnded) stop(); });
    client.pipe(s).pipe(client);
  };
  if (agent) agent.createConnection({ host, port }, (err, s) => err ? stop() : attach(s));
  else attach(net.connect({ host, port }));
}

function terminate(child: ChildProcessWithoutNullStreams) {
  child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 1_000).unref();
  child.once("close", () => clearTimeout(timer));
  child.kill();
}

/** A paired transport owns each tunnel. A lost close RPC cannot keep it alive indefinitely. */
export class SshOnboardingTunnels {
  readonly #active = new Map<string, Tunnel>();

  close(id: string): void { this.#active.get(id)?.close(); }

  // Reuse the outstanding lease check to send only the installer's stage, never its output.
  progressSink(id: string, alias: string) {
    const tunnel = this.#active.get(id);
    if (!tunnel?.lease || tunnel.alias !== alias) return;
    let partial = "";
    return (chunk: string) => {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop()!.slice(-128);
      for (const line of lines) {
        if (!line.startsWith(INSTALL_STAGE_MARKER)) continue;
        const stage = line.slice(INSTALL_STAGE_MARKER.length).trim();
        if (!["downloading-peer", "installing-deps", "pairing"].includes(stage) || stage === tunnel.reported) continue;
        tunnel.reported = stage;
        if (tunnel.waiter) tunnel.waiter({ ok: true, data: { active: true, stage } });
        else tunnel.stage = stage;
      }
    };
  }

  async wait(id: string, signal: AbortSignal): Promise<Result> {
    if (signal.aborted) return cancelled();
    const tunnel = this.#active.get(id);
    if (!tunnel?.lease) return closed();
    if (tunnel.waiter) return failed("ssh_tunnel_busy", "正在等待 SSH 隧道状态。");
    tunnel.lease.refresh();
    if (tunnel.stage) {
      const stage = tunnel.stage;
      tunnel.stage = undefined;
      return { ok: true, data: { active: true, stage } };
    }
    return new Promise((resolve) => {
      const finish = (r: Result) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        tunnel.waiter = undefined;
        resolve(r);
      };
      const abort = () => finish(cancelled());
      const timer = setTimeout(() => finish({ ok: true, data: { active: true } }), 45_000).unref();
      tunnel.waiter = finish;
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  async open(o: TunnelOptions): Promise<Result> {
    const hub = endpoint(o.target);
    if (!hub) return failed("connection_device_unsupported", "当前设备未通过受信任的地址连接 Hub。");
    if (o.signal.aborted || o.lifetime.aborted) return cancelled();
    if (!validPort(o.remotePort) || o.args.at(-2) !== "--" || !isValidLocalSshAlias(o.args.at(-1))) {
      return failed("invalid_request", "SSH 隧道参数无效。");
    }
    if (this.#active.has(o.id) || this.#active.size >= 32) return failed("ssh_tunnel_busy", "无法重复建立隧道或已达连接上限。");
    return new Promise((resolve) => {
      const clients = new Set<Socket>();
      let child: ChildProcessWithoutNullStreams | undefined;
      const tunnel: Tunnel = { alias: o.args.at(-1)!, close: () => finish(closed()) };
      const active = () => this.#active.get(o.id) === tunnel;
      const server = net.createServer({ allowHalfOpen: true }, (s) => {
        if (!active() || !tunnel.lease || clients.size >= 64) return s.destroy();
        clients.add(s);
        s.once("close", () => clients.delete(s));
        connectHub(s, hub);
      });
      const abort = () => finish(cancelled());
      const timeout = setTimeout(() => finish(failed("connection_cancelled", "SSH 隧道建立超时。")), 45_000).unref();
      const releaseOpen = () => {
        clearTimeout(timeout);
        o.signal.removeEventListener("abort", abort);
      };
      const finish = (reason: Result) => {
        if (!active()) return;
        this.#active.delete(o.id);
        releaseOpen();
        o.lifetime.removeEventListener("abort", tunnel.close);
        clearTimeout(tunnel.lease);
        if (server.listening) server.close();
        for (const s of clients) s.destroy();
        if (child) terminate(child);
        if (!tunnel.lease) resolve(reason);
        tunnel.waiter?.(closed());
      };
      const bindFailure = () => finish(failed("connection_execution_failed", "无法在来源设备上建立本地转发。"));
      const spawnFailure = () => finish(failed("connection_program_unavailable", "无法启动 SSH 客户端。"));
      this.#active.set(o.id, tunnel);
      o.signal.addEventListener("abort", abort, { once: true });
      o.lifetime.addEventListener("abort", tunnel.close, { once: true });
      server.on("error", bindFailure).listen(0, "127.0.0.1", () => {
        if (!active()) { server.close(); return; }
        const addr = server.address();
        if (!addr || typeof addr === "string") return bindFailure();
        const args = [
          ...o.args.slice(0, -2), "-a", "-x", "-o", "ClearAllForwardings=no", "-o", "ExitOnForwardFailure=yes",
          "-R", `127.0.0.1:${o.remotePort}:127.0.0.1:${addr.port}`, ...o.args.slice(-2), o.command,
        ];
        try {
          child = spawn("ssh", args, { env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        } catch { return spawnFailure(); }
        let stdout = "", stderr = "";
        child.stdin.on("error", tunnel.close);
        child.once("error", spawnFailure);
        child.stderr.on("data", (b: Buffer) => { stderr = (stderr + b.toString("utf8")).slice(-4096); });
        child.stdout.on("data", (b: Buffer) => {
          if (!active() || tunnel.lease) return;
          stdout = (stdout + b.toString("utf8")).slice(-2048);
          if (!stdout.includes(READY)) return;
          releaseOpen();
          tunnel.lease = setTimeout(tunnel.close, 90_000).unref();
          resolve({ ok: true });
        });
        child.once("close", code => {
          child = undefined;
          finish(code === 255 ? { ok: false, code: "ssh_exit", data: { exitCode: code, stderr } } : closed());
        });
      });
    });
  }
}
