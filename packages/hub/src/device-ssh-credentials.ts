import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { ConnectionHostScan, SshOrHttpTestOutcome } from "./connection-execution.js";
import { classifySshScanFailure } from "./connection-ssh-auth.js";
import type { StoredConnection } from "./connection-fields.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { classifyLocalSshFailure } from "./ssh-config-discovery.js";

export interface DeviceSshHostDeps {
  em: Pick<EnvManager, "localEnvId" | "getEnvDescriptor" | "listEnvs" | "callConnector">;
  isClusterDeviceOnline: (envId: string) => boolean;
  listSshRecords: () => P.ConnectionRecordView[];
  assertHubOpen: () => void;
}

const sessionOf = (e: P.EnvNodeDescriptor) => JSON.stringify([e.id, e.connectedAt, e.identityPublicKey, e.clusterEpoch]);
const normalizeEnvId = (deps: DeviceSshHostDeps, raw?: string): string => {
  const id = raw?.trim();
  if (!id || id === "local") return deps.em.localEnvId;
  return id;
};

export interface ResolvedSshEnvStatus {
  envId: string;
  deviceName: string;
  env?: P.EnvNodeDescriptor;
  status?: "offline" | "unsupported";
  reason?: NonNullable<P.DeviceSshConfigHostsResponse["unsupportedReason"]>;
}

export function resolveSshEnvStatus(deps: DeviceSshHostDeps, rawEnvId?: string): ResolvedSshEnvStatus {
  const envId = normalizeEnvId(deps, rawEnvId);
  const env = deps.em.getEnvDescriptor(envId);
  const deviceName = env?.name || (envId === deps.em.localEnvId ? "Hub" : envId);
  if (!env || !env.online) return { envId, deviceName, env, status: "offline", reason: "offline" };
  if (env.kind !== "local" && !deps.isClusterDeviceOnline(env.id)) {
    return { envId: env.id, deviceName, env, status: "offline", reason: "offline" };
  }
  if (env.executionKind === "native-device" || (env.kind !== "local" && (env.kind !== "reverse-ws" || env.executionKind !== "pi-env"))) {
    return { envId: env.id, deviceName, env, status: "unsupported", reason: "unavailable" };
  }
  if (env.platform === "win32") return { envId: env.id, deviceName, env, status: "unsupported", reason: "windows" };
  if (env.kind !== "local" && !env.capabilities.includes(P.DEVICE_SSH_CONFIG_CAPABILITY)) {
    return { envId: env.id, deviceName, env, status: "unsupported", reason: "upgrade_required" };
  }
  return { envId: env.id, deviceName, env };
}

function assertSessionCurrent(deps: DeviceSshHostDeps, envId: string, expectedSession: string): P.EnvNodeDescriptor {
  deps.assertHubOpen();
  const st = resolveSshEnvStatus(deps, envId);
  if (!st.env || st.status) {
    throw new KuloHttpError(409, st.status === "offline" ? "connection_device_offline" : "connection_device_unsupported",
      st.status === "offline" ? "所在设备当前离线，请联网后重试。" : "所在设备暂不支持读取 ~/.ssh 配置，请更新该设备上的 Kulo。");
  }
  if (sessionOf(st.env) !== expectedSession) {
    throw new KuloHttpError(409, "connection_device_offline", "设备连接状态已变更，请重试。");
  }
  return st.env;
}

export async function discoverDeviceSshHosts(
  deps: DeviceSshHostDeps, requestedEnvId?: string, signal?: AbortSignal,
): Promise<P.DeviceSshConfigHostsResponse> {
  signal?.throwIfAborted();
  const st = resolveSshEnvStatus(deps, requestedEnvId);
  if (!st.env || st.status) {
    return { envId: st.envId, deviceName: st.deviceName, sshSupported: false, unsupportedReason: st.reason ?? "unavailable", hosts: [] };
  }
  const env = st.env;
  const expected = sessionOf(env);
  const res = await deps.em.callConnector(env.id, { driverId: "ssh-config", action: "discover" }, 12_000, signal);
  signal?.throwIfAborted();
  assertSessionCurrent(deps, env.id, expected);
  if (!res.ok || !isRecord(res.data) || !Array.isArray(res.data.hosts)) {
    if (res.code === "ssh_unsupported" || res.code === "ssh_config_unsupported") {
      return { envId: env.id, deviceName: env.name, sshSupported: false, unsupportedReason: res.code === "ssh_unsupported" ? "windows" : "upgrade_required", hosts: [] };
    }
    throw new KuloHttpError(502, res.code?.startsWith("connection_") ? res.code : "connection_execution_failed", res.error || "未能读取设备上的 ~/.ssh 配置。");
  }
  const sshConns = deps.listSshRecords().filter((c) => P.isDeviceConfigSsh(c) && normalizeEnvId(deps, c.sshDeviceId) === env.id);
  const hosts: P.LocalSshConfigHost[] = [];
  for (const raw of res.data.hosts.slice(0, 200)) {
    if (!isRecord(raw) || !P.isValidLocalSshAlias(raw.alias) || typeof raw.hostname !== "string" || typeof raw.port !== "number") continue;
    const matched = sshConns.find((c) => c.sshConfigHost === raw.alias);
    hosts.push(compact({
      alias: raw.alias,
      hostname: raw.hostname,
      port: raw.port,
      user: typeof raw.user === "string" ? raw.user : undefined,
      source: typeof raw.source === "string" ? raw.source : undefined,
      hasIdentityAgent: raw.hasIdentityAgent === true ? true : undefined,
      hasIdentityFile: raw.hasIdentityFile === true ? true : undefined,
      hasProxy: raw.hasProxy === true ? true : undefined,
      matchedConnectionId: matched?.id,
    }));
  }
  return { envId: env.id, deviceName: env.name, sshSupported: true, hosts };
}

function mapFailureCode(raw?: string): NonNullable<P.ConnectionTestResult["errorCode"]> {
  switch (raw) {
    case "connection_program_unavailable":
    case "connection_cancelled":
    case "connection_ssh_proxy_trust_manual":
    case "connection_host_scan_failed":
    case "connection_host_mismatch":
    case "connection_local_network_blocked":
    case "connection_auth_failed":
    case "connection_device_offline":
    case "connection_device_unsupported":
      return raw;
    case "env_offline":
    case "env_disconnected":
      return "connection_device_offline";
    case "ssh_config_unsupported":
    case "ssh_unsupported":
      return "connection_device_unsupported";
    case "timeout":
    case "cancelled":
      return "connection_cancelled";
    default:
      return "connection_execution_failed";
  }
}

export async function testDeviceSshConnection(
  deps: DeviceSshHostDeps, record: StoredConnection, opts: { rescan?: boolean; signal?: AbortSignal },
): Promise<SshOrHttpTestOutcome> {
  const st = resolveSshEnvStatus(deps, record.sshDeviceId);
  if (!st.env || st.status) {
    return st.status === "offline"
      ? { kind: "probe-err", errorCode: "connection_device_offline", message: "所在设备当前离线，请联网后重试。" }
      : { kind: "probe-err", errorCode: "connection_device_unsupported", message: "所在设备暂不支持读取 ~/.ssh 配置，请更新该设备上的 Kulo。" };
  }
  const env = st.env, expected = sessionOf(env), alias = record.sshConfigHost!;
  const runScan = async (): Promise<SshOrHttpTestOutcome> => {
    const scanRes = await deps.em.callConnector(env.id, { driverId: "ssh-config", action: "scan", alias }, 15_000, opts.signal);
    opts.signal?.throwIfAborted();
    assertSessionCurrent(deps, env.id, expected);
    if (!scanRes.ok || !isRecord(scanRes.data) || typeof scanRes.data.fingerprint !== "string" || !Array.isArray(scanRes.data.lines)) {
      if (scanRes.code === "connection_ssh_proxy_trust_manual") {
        return { kind: "probe-err", errorCode: "connection_ssh_proxy_trust_manual", message: scanRes.error || `主机「${alias}」配置了 ProxyJump/ProxyCommand，请先在该设备终端运行 ssh ${alias} 确认服务器指纹。` };
      }
      if (scanRes.code === "ssh_host_not_found") {
        return { kind: "probe-err", errorCode: "connection_execution_failed", message: scanRes.error || `在设备 ~/.ssh/config 中找不到主机「${alias}」。` };
      }
      const err = classifySshScanFailure({ error: { code: mapFailureCode(scanRes.code) }, host: record.host, platform: env.platform as NodeJS.Platform });
      return { kind: "scan-err", errorCode: err.code, message: err.message };
    }
    const lines = scanRes.data.lines.filter((l): l is string => typeof l === "string" && l.length > 0);
    if (!lines.length) {
      const err = classifySshScanFailure({ host: record.host, platform: env.platform as NodeJS.Platform });
      return { kind: "scan-err", errorCode: err.code, message: err.message };
    }
    return { kind: "scan-ok", scan: { fingerprint: scanRes.data.fingerprint, lines } };
  };

  if (opts.rescan) return runScan();

  const probeRes = await deps.em.callConnector(
    env.id, { driverId: "ssh-config", action: "probe", connectionId: record.id, alias, timeoutMs: 15_000 }, 20_000, opts.signal,
  );
  opts.signal?.throwIfAborted();
  assertSessionCurrent(deps, env.id, expected);
  if (!probeRes.ok || !isRecord(probeRes.data) || typeof probeRes.data.exitCode !== "number") {
    const code = mapFailureCode(probeRes.code);
    return { kind: "probe-err", errorCode: code, message: probeRes.error || "未能通过该设备的 SSH 配置发起连接。" };
  }
  const exitCode = probeRes.data.exitCode;
  if (exitCode === 0) return { kind: "probe-ok" };
  const stderr = typeof probeRes.data.stderr === "string" ? probeRes.data.stderr : "";
  const output = typeof probeRes.data.output === "string" ? probeRes.data.output : "";
  const diag = classifyLocalSshFailure({
    exitCode, stderr, output, host: typeof probeRes.data.host === "string" ? probeRes.data.host : record.host,
    platform: env.platform as NodeJS.Platform,
  });
  if (diag.code === "connection_host_untrusted") return runScan();
  return { kind: "probe-err", errorCode: diag.code, message: diag.message, hostMismatch: diag.hostMismatch };
}

export async function trustDeviceSshConnection(
  deps: DeviceSshHostDeps, record: StoredConnection, scan: ConnectionHostScan, signal?: AbortSignal,
): Promise<void> {
  const st = resolveSshEnvStatus(deps, record.sshDeviceId);
  if (!st.env || st.status) {
    throw new KuloHttpError(409, st.status === "offline" ? "connection_device_offline" : "connection_device_unsupported",
      st.status === "offline" ? "所在设备当前离线，请联网后重试。" : "所在设备暂不支持读取 ~/.ssh 配置，请更新该设备上的 Kulo。");
  }
  const env = st.env, expected = sessionOf(env);
  const res = await deps.em.callConnector(
    env.id, { driverId: "ssh-config", action: "trust", connectionId: record.id, alias: record.sshConfigHost!, lines: scan.lines }, 10_000, signal,
  );
  assertSessionCurrent(deps, env.id, expected);
  if (!res.ok) {
    throw new KuloHttpError(502, mapFailureCode(res.code), res.error || "未能将服务器指纹写入目标设备。");
  }
}

export async function clearDeviceSshTrust(deps: DeviceSshHostDeps, record: StoredConnection): Promise<void> {
  const st = resolveSshEnvStatus(deps, record.sshDeviceId);
  if (!st.env || st.status) return;
  await deps.em.callConnector(st.env.id, { driverId: "ssh-config", action: "clear_trust", connectionId: record.id }, 8_000).catch(() => undefined);
}

export async function executeDeviceSshConnection(
  deps: DeviceSshHostDeps, record: StoredConnection,
  op: Extract<P.ConnectionUseOperation, { kind: "ssh" }>,
  opts: { signal: AbortSignal; assertGrant: () => void },
): Promise<P.ConnectionUseResult> {
  const st = resolveSshEnvStatus(deps, record.sshDeviceId);
  if (!st.env || st.status) {
    throw new KuloHttpError(409, st.status === "offline" ? "connection_device_offline" : "connection_device_unsupported",
      st.status === "offline" ? "所在设备当前离线，请联网后重试。" : "所在设备暂不支持读取 ~/.ssh 配置，请更新该设备上的 Kulo。");
  }
  const env = st.env, expected = sessionOf(env);
  opts.assertGrant();
  const timeoutMs = op.timeoutMs ?? 30_000;
  const res = await deps.em.callConnector(
    env.id,
    { driverId: "ssh-config", action: "execute", connectionId: record.id, alias: record.sshConfigHost!, command: op.command, timeoutMs },
    timeoutMs + 15_000,
    opts.signal,
  );
  opts.assertGrant();
  assertSessionCurrent(deps, env.id, expected);
  if (!res.ok || !isRecord(res.data) || typeof res.data.exitCode !== "number" || typeof res.data.output !== "string") {
    throw new KuloHttpError(res.code === "env_offline" ? 409 : 502, mapFailureCode(res.code), res.error || "SSH 命令执行失败。");
  }
  return { kind: "ssh", output: res.data.output, exitCode: res.data.exitCode };
}
