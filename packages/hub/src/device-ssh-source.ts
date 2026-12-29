import { createHash, randomUUID } from "node:crypto";
import { INSTALL_STAGE_MARKER } from "@kulo/env";
import * as P from "@kulo/protocol";
import { computeSshKnownHostsFingerprint, type SshCaptureOptions } from "./connection-ssh-auth.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { discoverDeviceSshHosts, resolveSshEnvStatus, type DeviceSshHostDeps } from "./device-ssh-credentials.js";
import { classifyLocalSshFailure, type LocalSshScanResult } from "./ssh-config-discovery.js";

type SourceSession = { deviceId: string; session: string };
export type PeerSshTarget = SourceSession & { kind: "peer"; alias: string; connectionId: string };
export interface PeerSshTunnel {
  id: string; close(): void; closed: Promise<Error>; signal: AbortSignal;
  onStdoutLine?: (line: string) => void;
}

const offline = () => new KuloHttpError(409, "connection_device_offline", "SSH 来源设备已离线或连接已变化，请重新连接后重试。");
const unsupported = () => new KuloHttpError(409, "connection_device_unsupported", "请更新来源设备上的 Kulo，并确认已通过安全连接互联。");
const invalid = () => new KuloHttpError(502, "device_ssh_invalid_response", "SSH 来源设备返回的数据无效。");
const trustExpired = () => new KuloHttpError(409, "device_ssh_trust_expired", "服务器指纹确认已过期或不匹配，请重新扫描。");
const disconnected = () => new KuloHttpError(502, "device_ssh_tunnel_closed", "SSH 反向隧道已断开。");

export function sshSourceId(value: unknown): string | undefined {
  if (value === undefined) return;
  if (!P.isValidSshSourceDeviceId(value)) throw new KuloHttpError(400, "device_ssh_invalid_source", "SSH 来源设备标识无效。");
  return value;
}

function sshError(stderr: string) {
  const { code, message } = classifyLocalSshFailure({ exitCode: 255, stderr });
  return new KuloHttpError(409, code, message.replaceAll("本机", "来源设备"));
}

function check(result: P.ConnectorCallResult) {
  if (result.ok) return result.data;
  switch (result.code) {
    case "env_offline": case "env_disconnected": throw offline();
    case "connection_device_unsupported": case "ssh_config_unsupported": case "ssh_unsupported": case "connectors_unsupported": throw unsupported();
    case "timeout": case "cancelled": case "connection_cancelled":
      throw new KuloHttpError(408, "connection_cancelled", "SSH 操作已取消或超时。");
    case "ssh_host_not_found":
      throw new KuloHttpError(404, "device_ssh_local_host_not_found", "来源设备上的 SSH 主机已不存在，请刷新主机列表。");
    case "connection_ssh_proxy_trust_manual":
      throw new KuloHttpError(409, "device_ssh_proxy_trust_manual", "此主机通过代理连接，请先在来源设备的终端核对服务器指纹。");
    case "ssh_tunnel_closed": throw disconnected();
    case "ssh_exit":
      if (isRecord(result.data) && typeof result.data.stderr === "string") throw sshError(result.data.stderr);
      throw invalid();
    default:
      throw new KuloHttpError(502, "device_ssh_source_failed", result.error?.slice(0, 350) || "来源设备的 SSH 操作失败。");
  }
}

/** An alias and its SSH trust stay on the same paired execution device for the whole operation. */
export class PeerSshOnboarding {
  readonly #scans = new Map<string, { scan: LocalSshScanResult; lines: string[]; session: string; expires: number }>();
  constructor(private readonly deps: DeviceSshHostDeps) {}

  #status(deviceId: string) {
    this.deps.assertHubOpen();
    if (!sshSourceId(deviceId) || deviceId === this.deps.em.localEnvId) throw unsupported();
    const st = resolveSshEnvStatus(this.deps, deviceId);
    if (st.status || !st.env) return st;
    if (st.env.id !== deviceId || st.env.kind !== "reverse-ws" || !st.env.capabilities.includes(P.DEVICE_CONNECTORS_CAPABILITY)
      || !st.env.capabilities.includes(P.DEVICE_SSH_ONBOARDING_CAPABILITY)) {
      return { ...st, status: "unsupported" as const, reason: "upgrade_required" as const };
    }
    return st;
  }

  #session(deviceId: string): string {
    const st = this.#status(deviceId), env = st.env;
    if (st.status === "offline" || !env) throw offline();
    if (st.status) throw unsupported();
    return JSON.stringify([env.id, env.connectedAt, env.identityPublicKey, env.clusterEpoch]);
  }

  target(deviceId: string, alias: string): PeerSshTarget {
    if (!P.isValidLocalSshAlias(alias)) throw new KuloHttpError(400, "device_ssh_invalid_host", "SSH 主机名无效。");
    const session = this.#session(deviceId);
    // Namespace the connector's known-hosts file separately from user-saved connections.
    const connectionId = "connection-" + createHash("sha256").update(JSON.stringify(["ssh-onboarding", deviceId, alias])).digest("hex");
    return { kind: "peer", deviceId, alias, session, connectionId };
  }

  #assert(s: SourceSession) {
    if (s.session !== this.#session(s.deviceId)) throw offline();
  }

  async #call(s: SourceSession, request: P.ConnectorCallRequest, timeoutMs: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.#assert(s);
    const result = await this.deps.em.callConnector(s.deviceId, request, timeoutMs, signal);
    signal?.throwIfAborted();
    this.#assert(s);
    return check(result);
  }

  async list(deviceId: string, signal?: AbortSignal): Promise<P.DeviceSshConfigHostsResponse> {
    const st = this.#status(deviceId);
    if (st.status) return { envId: deviceId, deviceName: st.deviceName, sshSupported: false, unsupportedReason: st.reason, hosts: [] };
    return discoverDeviceSshHosts(this.deps, deviceId, signal);
  }

  async scan(deviceId: string, alias: string, signal?: AbortSignal): Promise<LocalSshScanResult> {
    const t = this.target(deviceId, alias);
    this.#scans.delete(t.connectionId);
    const d = await this.#call(t, { driverId: "ssh-config", action: "scan", alias }, 15_000, signal);
    if (!isRecord(d) || d.alias !== alias || typeof d.hostname !== "string" || !d.hostname || /[\s\x00-\x1f\x7f]/.test(d.hostname)
      || typeof d.port !== "number" || !Number.isInteger(d.port) || d.port < 1 || d.port > 65535
      || !Array.isArray(d.lines) || !d.lines.length || d.lines.length > 16
      || !d.lines.every(l => typeof l === "string" && l.length <= 4096 && !/[\r\n\0]/.test(l))) throw invalid();
    const host = d.port === 22 ? d.hostname : `[${d.hostname}]:${d.port}`;
    const fingerprint = computeSshKnownHostsFingerprint(d.lines.join("\n"), host);
    if (!fingerprint || fingerprint !== d.fingerprint) throw invalid();
    const scan = { alias, hostname: d.hostname, port: d.port, fingerprint };
    if (this.#scans.size >= 64) this.#scans.delete(this.#scans.keys().next().value!);
    this.#scans.set(t.connectionId, { scan, lines: d.lines, session: t.session, expires: Date.now() + 600_000 });
    return scan;
  }

  async trust(deviceId: string, alias: string, fingerprint: string, signal?: AbortSignal) {
    const t = this.target(deviceId, alias), pending = this.#scans.get(t.connectionId);
    if (!pending || pending.session !== t.session || pending.expires <= Date.now() || pending.scan.fingerprint !== fingerprint) throw trustExpired();
    this.#scans.delete(t.connectionId);
    const data = await this.#call(t, { driverId: "ssh-config", action: "trust", connectionId: t.connectionId, alias, lines: pending.lines }, 12_000, signal);
    if (!isRecord(data) || data.trusted !== true) throw invalid();
    return pending.scan;
  }

  async run(t: PeerSshTarget, command: string, opts: SshCaptureOptions, tunnel?: PeerSshTunnel) {
    const { timeoutMs, input, keepStdinOpen } = opts;
    const signal = tunnel && opts.signal ? AbortSignal.any([tunnel.signal, opts.signal]) : tunnel?.signal ?? opts.signal;
    if (tunnel) tunnel.onStdoutLine = opts.onStdoutLine;
    const data = await this.#call(t, compact({
      driverId: "ssh-onboarding" as const, action: "run" as const, alias: t.alias, connectionId: t.connectionId,
      command, timeoutMs, input, keepStdinOpen, tunnelId: tunnel?.id,
    }), timeoutMs + 10_000, signal).finally(() => { if (tunnel) tunnel.onStdoutLine = undefined; });
    if (!isRecord(data) || typeof data.exitCode !== "number" || !Number.isInteger(data.exitCode)
      || typeof data.stdout !== "string" || typeof data.stderr !== "string") throw invalid();
    if (data.exitCode === 255) throw sshError(data.stderr);
    if (!tunnel && opts.onStdoutLine) for (const line of data.stdout.split(/\r?\n/)) opts.onStdoutLine(line);
    return { exitCode: data.exitCode, stdout: data.stdout, stderr: data.stderr };
  }

  async open(t: PeerSshTarget, remotePort: number, command: string, signal?: AbortSignal): Promise<PeerSshTunnel> {
    const id = randomUUID(), watch = new AbortController();
    const close = (reason?: Error) => {
      if (watch.signal.aborted) return;
      watch.abort(reason);
      // Socket loss also closes all tunnels on the Env. Never address a replacement session.
      try { this.#assert(t); } catch (e) { if (e instanceof KuloHttpError) return; throw e; }
      void this.deps.em.callConnector(t.deviceId, { driverId: "ssh-onboarding", action: "close", id }, 8_000)
        .catch(() => console.warn("[KuloSSH] 未收到来源设备的隧道关闭确认。"));
    };
    try {
      await this.#call(t, {
        driverId: "ssh-onboarding", action: "open", alias: t.alias, connectionId: t.connectionId, remotePort, command, id,
      }, 55_000, signal);
    } catch (e) { close(); throw e; }
    const monitor = async () => {
      try {
        while (!watch.signal.aborted) {
          const state = await this.#call(t, { driverId: "ssh-onboarding", action: "wait", id }, 60_000, watch.signal);
          if (!isRecord(state) || state.active !== true) throw disconnected();
          if (typeof state.stage === "string") tunnel.onStdoutLine?.(INSTALL_STAGE_MARKER + state.stage);
        }
        return disconnected();
      } catch (e) {
        const error = e instanceof Error ? e : disconnected();
        close(error);
        return error;
      }
    };
    const tunnel: PeerSshTunnel = { id, close, closed: monitor(), signal: watch.signal };
    return tunnel;
  }
}
