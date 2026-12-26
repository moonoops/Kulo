import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ConnectionSecrets, ConnectionTestErrorCode } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { isRecord } from "./core/validation.js";
import { isLocalNetworkHost } from "./net-policy.js";

export { isLocalNetworkHost };

export const MAX_SSH_CAPTURE_OUTPUT = 128_000;
const MAX_SSH_LINE_BUFFER = 4_096;
export const SSH_HOST_KEY_ALGORITHMS = "ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)";
export const SSH_KEYSCAN_LINE = new RegExp(`^[^\\s#]+\\s+(${SSH_HOST_KEY_ALGORITHMS})\\s+([A-Za-z0-9+/=]+)\\s*$`);

export interface SshFailureClassification { code: ConnectionTestErrorCode; message: string; hostMismatch?: boolean }
export interface SshCaptureOptions {
  signal?: AbortSignal; timeoutMs: number; environment?: NodeJS.ProcessEnv; input?: string;
  rawInput?: boolean; keepStdinOpen?: boolean; onStdoutLine?: (line: string) => void;
}
export interface SshCaptureResult { stdout: string; stderr: string; output: string; exitCode: number }
export interface PrepareSshAuthOptions {
  host: string; port?: number; username: string; secrets: ConnectionSecrets; knownHostsPath: string;
  timeoutMs: number; forwardingMode: "none" | "reverse-tunnel"; reverseForward?: { remotePort: number; hubPort: number };
  disablePty?: boolean; serverAliveIntervalSec?: number; serverAliveCountMax?: number;
  platform?: NodeJS.Platform; signal?: AbortSignal;
}
export interface PreparedSshAuthSession { environment: NodeJS.ProcessEnv; args: string[]; cleanup: () => Promise<void> }

function fail(msg: string, code = "connection_execution_failed", status = 400): never {
  throw new KuloHttpError(status, code, msg);
}
function check(cond: unknown, msg: string, code = "connection_execution_failed", status = 400): asserts cond {
  if (!cond) fail(msg, code, status);
}
const errorCodeOf = (err: unknown): string | undefined => (isRecord(err) && typeof err.code === "string" ? err.code : undefined);
export const normalizeSshPrivateKey = (raw: string): string => `${raw.replace(/\r\n?/g, "\n").trim()}\n`;

export function formatSshHostFingerprints(keys: ReadonlyArray<{ algorithm: string; data: string }>): string {
  const unique = [...new Map(keys.map((k) => [`${k.algorithm} ${k.data}`, k])).values()];
  return unique
    .map((k) => `${k.algorithm} SHA256:${createHash("sha256").update(Buffer.from(k.data, "base64")).digest("base64").replace(/=+$/, "")}`)
    .sort()
    .join("\n");
}

export function computeSshKnownHostsFingerprint(content: string, expectedAlias: string): string | undefined {
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return undefined;
  const keys: Array<{ algorithm: string; data: string }> = [];
  for (const line of lines) {
    const m = line.startsWith(`${expectedAlias} `) ? SSH_KEYSCAN_LINE.exec(line) : null;
    if (!m) return undefined;
    keys.push({ algorithm: m[1]!, data: m[2]! });
  }
  return formatSshHostFingerprints(keys);
}

const mkDiag = (code: ConnectionTestErrorCode, message: string, hostMismatch?: boolean): SshFailureClassification =>
  hostMismatch ? { code, message, hostMismatch } : { code, message };

const SSH_CODE_MAP: Record<string, SshFailureClassification> = {
  connection_key_invalid: mkDiag("connection_key_invalid", "SSH 私钥或私钥口令无效。"),
  connection_program_unavailable: mkDiag("connection_program_unavailable", "本机未能启动连接程序，请检查 SSH 依赖。"),
  connection_cancelled: mkDiag("connection_cancelled", "连接操作已取消或超时。"),
  connection_local_network_blocked: mkDiag("connection_local_network_blocked", "无法访问局域网主机，请检查 macOS「本地网络」权限或网络连接。"),
  connection_host_mismatch: mkDiag("connection_host_mismatch", "服务器指纹已变更或校验未通过，请重新核对服务器指纹。", true),
};
const SSH_DIAG_RULES: ReadonlyArray<[RegExp, SshFailureClassification]> = [
  [/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|Offending .* key in/i, SSH_CODE_MAP.connection_host_mismatch!],
  [/Could not resolve hostname|nodename nor servname provided|Temporary failure in name resolution|Name or service not known/i, mkDiag("connection_execution_failed", "无法解析 SSH 主机名，请检查服务器地址和网络。")],
  [/Connection refused/i, mkDiag("connection_execution_failed", "目标主机拒绝连接，请检查 SSH 服务与端口。")],
  [/Connection timed out|Operation timed out/i, mkDiag("connection_cancelled", "SSH 连接超时，请检查地址、端口和网络。")],
  [/remote port forwarding failed/i, mkDiag("connection_execution_failed", "远端转发端口正被旧会话占用，请稍候或等待自动重连。")],
];

export function classifySshScanFailure(input: { error?: unknown; host?: string; platform?: NodeJS.Platform }): SshFailureClassification {
  const code = errorCodeOf(input.error);
  if (code === "connection_program_unavailable" || code === "connection_cancelled") return SSH_CODE_MAP[code]!;
  if (code === "connection_local_network_blocked" || ((input.platform ?? process.platform) === "darwin" && input.host && isLocalNetworkHost(input.host))) {
    return mkDiag("connection_local_network_blocked", "未能读取服务器指纹，请检查地址、端口、网络及 macOS 本地网络权限。");
  }
  return mkDiag("connection_host_scan_failed", "未能读取服务器指纹，请检查地址、端口和网络。");
}

export function classifySshExecutionFailure(input: {
  error?: unknown; exitCode?: number; stderr?: string; output?: string; host?: string;
  authMethod?: "password" | "private-key"; platform?: NodeJS.Platform;
}): SshFailureClassification {
  const code = errorCodeOf(input.error);
  if (code && SSH_CODE_MAP[code]) return SSH_CODE_MAP[code]!;
  const fallback = mkDiag("connection_execution_failed", "连接测试未通过，请检查地址、网络和凭据。");
  if (input.exitCode !== undefined && input.exitCode !== 255) return fallback;
  const diag = input.stderr ?? input.output ?? "";
  if (/No route to host|Operation not permitted/i.test(diag) && (input.platform ?? process.platform) === "darwin" && input.host && isLocalNetworkHost(input.host)) {
    return SSH_CODE_MAP.connection_local_network_blocked!;
  }
  for (const [pattern, classified] of SSH_DIAG_RULES) if (pattern.test(diag)) return classified;
  const denied = /Permission denied(?:\s*\(([^)]+)\))?|Authentication failed/i.exec(diag);
  if (!denied) return fallback;
  const methods = denied[1]?.toLowerCase().split(",").map((m) => m.trim());
  const noPass = input.authMethod === "password" && methods?.length && !methods.includes("password");
  return mkDiag("connection_auth_failed", noPass ? "目标服务器未开启 SSH 密码登录，请改用 SSH 私钥或开启密码认证。" : "SSH 认证未通过，请检查用户名、密码或私钥。");
}

export const sshConnectionAlias = (host: string, port = 22): string =>
  `kulo-connection-${createHash("sha256").update(`${host}:${port}`).digest("hex").slice(0, 24)}`;
export function sshConfigPath(label: string, filePath: string): string {
  check(filePath && !/["\x00-\x1f\x7f]/.test(filePath), `${label}无效。`, "connection_storage_invalid");
  return `"${filePath.replaceAll("%", "%%")}"`;
}
export const safeSshProcessEnv = (): NodeJS.ProcessEnv => ({
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C", LANG: "C",
  ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
});

export function captureSshProcess(binary: string, args: string[], options: SshCaptureOptions): Promise<SshCaptureResult> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: options.environment ?? safeSshProcessEnv(), windowsHide: true,
      stdio: [options.input !== undefined || options.keepStdinOpen ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", output = "", settled = false, stopped = false, lineBuf = "";
    let graceTimer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined;
    const decoder = options.onStdoutLine ? new StringDecoder("utf8") : undefined;
    const tail = (cur: string, chunk: string) => (cur + chunk).slice(-MAX_SSH_CAPTURE_OUTPUT);
    const terminate = () => {
      child.kill("SIGTERM");
      (killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000)).unref();
    };
    const stop = () => {
      if (stopped || settled) return;
      stopped = true;
      if (options.keepStdinOpen && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
        (graceTimer = setTimeout(terminate, 2_500)).unref();
        return;
      }
      terminate();
    };
    const timer = setTimeout(stop, options.timeoutMs);
    timer.unref();
    options.signal?.addEventListener("abort", stop, { once: true });
    const finish = () => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", stop);
    };
    child.stdout?.on("data", (data: Buffer) => {
      const text = data.toString("utf8");
      stdout = tail(stdout, text);
      output = tail(output, text);
      if (options.onStdoutLine && decoder) {
        const parts = (lineBuf + decoder.write(data)).split(/\r?\n/);
        lineBuf = (parts.pop() ?? "").slice(-MAX_SSH_LINE_BUFFER);
        for (const line of parts) options.onStdoutLine(line);
      }
    });
    child.stderr?.on("data", (data: Buffer) => {
      const text = data.toString("utf8");
      stderr = tail(stderr, text);
      output = tail(output, text);
    });
    child.once("error", () => {
      if (settled) return;
      settled = true;
      finish();
      reject(new KuloHttpError(503, "connection_program_unavailable", SSH_CODE_MAP.connection_program_unavailable!.message));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      finish();
      if (options.onStdoutLine && decoder) {
        const rest = (lineBuf + decoder.end()).trim();
        lineBuf = "";
        if (rest) options.onStdoutLine(rest);
      }
      if (stopped || options.signal?.aborted) reject(new KuloHttpError(409, "connection_cancelled", SSH_CODE_MAP.connection_cancelled!.message));
      else resolve({ stdout, stderr, output, exitCode: code ?? 1 });
    });
    if (options.input !== undefined) {
      child.stdin?.on("error", () => {});
      const payload = options.rawInput || options.input.endsWith("\n") ? options.input : `${options.input}\n`;
      if (options.keepStdinOpen) child.stdin?.write(payload); else child.stdin?.end(payload);
    }
    if (options.signal?.aborted) stop();
  });
}

const ASKPASS_SOURCE = `#!/usr/bin/env node
const net = require('node:net');
const socket = net.createConnection(process.env.KULO_CONNECTION_ASKPASS_SOCKET);
let result = '';
socket.setTimeout(5000, () => { socket.destroy(); process.exit(1); });
socket.once('connect', () => socket.write(JSON.stringify({token:process.env.KULO_CONNECTION_ASKPASS_TOKEN,prompt:process.argv[2] || ''}) + '\\n'));
socket.on('data', chunk => { result += chunk; if (result.length > 131072) {socket.destroy();process.exit(1);} });
socket.on('end', () => { process.stdout.write(result); });
socket.on('error', () => process.exit(1));
`;
const SSH_HARDENED_OPTS = [
  "LogLevel=ERROR", "BatchMode=no", "StrictHostKeyChecking=yes", "GlobalKnownHostsFile=/dev/null",
  "IdentitiesOnly=yes", "ForwardAgent=no", "ForwardX11=no", "ControlMaster=no", "ControlPath=none",
  "PermitLocalCommand=no", "NumberOfPasswordPrompts=1", "ConnectTimeout=10", "KbdInteractiveAuthentication=no",
];
const validPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65_535;
const stopAgent = (child: ChildProcess): Promise<void> =>
  (child.exitCode !== null && child.exitCode !== undefined) || child.signalCode ? Promise.resolve()
    : new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 1_000);
      timer.unref();
      child.once("close", () => { clearTimeout(timer); resolve(); });
      child.kill("SIGTERM");
    });

/** Prepares an isolated askpass Unix socket + optional temporary ssh-agent; self-cleans on any setup failure. */
export async function prepareSshAuthSession(options: PrepareSshAuthOptions): Promise<PreparedSshAuthSession> {
  check(options.host && options.username, "SSH 连接资料不完整。");
  check(options.secrets.password || options.secrets.privateKey, "此连接缺少 SSH 登录凭据。");
  check((options.platform ?? process.platform) !== "win32", "此环境暂不支持安全的 SSH 凭据注入。", "connection_ssh_platform_unavailable");
  const port = options.port ?? 22;
  check(validPort(port), "SSH 端口无效。");
  check(
    options.forwardingMode !== "reverse-tunnel"
      || (options.reverseForward && validPort(options.reverseForward.remotePort) && validPort(options.reverseForward.hubPort)),
    "SSH 转发端口无效。",
  );
  check(fs.existsSync(options.knownHostsPath) && !fs.lstatSync(options.knownHostsPath).isSymbolicLink(), "请先在「连接与凭据」中确认服务器指纹。", "connection_host_untrusted", 409);
  const knownHostsOption = sshConfigPath("SSH 已知主机路径", options.knownHostsPath);
  const control = fs.mkdtempSync(path.join(process.platform === "darwin" ? "/private/tmp" : "/tmp", "kulo-connection-"));
  fs.chmodSync(control, 0o700);
  const socketPath = path.join(control, "a.sock"), scriptPath = path.join(control, "askpass.cjs"), executablePath = path.join(control, "askpass");
  const token = randomBytes(32).toString("hex");

  let agent: ChildProcess | undefined, serverListening = false, cleaned = false, requests = 0;
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
    let input = "";
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("data", (part) => {
      if ((input += part).length > 8_192) return void socket.destroy();
      if (!input.includes("\n")) return;
      try {
        const req = JSON.parse(input.slice(0, input.indexOf("\n"))) as { token?: unknown; prompt?: unknown };
        const value = req.token === token && typeof req.prompt === "string" && ++requests <= 3
          ? (/passphrase/i.test(req.prompt) ? options.secrets.passphrase : options.secrets.password) : undefined;
        if (!value || /[\r\n]/.test(value)) return void socket.destroy();
        socket.end(`${value}\n`);
      } catch { socket.destroy(); }
    });
  });

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    for (const s of activeSockets) s.destroy();
    activeSockets.clear();
    try { if (agent) await stopAgent(agent); }
    finally {
      if (serverListening) await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(control, { recursive: true, force: true });
    }
  };

  try {
    options.signal?.throwIfAborted();
    fs.writeFileSync(scriptPath, ASKPASS_SOURCE, { mode: 0o600, flag: "wx" });
    fs.writeFileSync(executablePath, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${scriptPath.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700, flag: "wx" });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        serverListening = true;
        try { fs.chmodSync(socketPath, 0o600); server.removeListener("error", reject); resolve(); }
        catch { reject(new Error("无法创建安全认证通道。")); }
      });
    });

    const environment: NodeJS.ProcessEnv = {
      ...safeSshProcessEnv(), SSH_ASKPASS: executablePath, SSH_ASKPASS_REQUIRE: "force", DISPLAY: "kulo:0",
      KULO_CONNECTION_ASKPASS_SOCKET: socketPath, KULO_CONNECTION_ASKPASS_TOKEN: token,
    };
    let identityArgs = ["-o", "IdentityAgent=none", "-o", "PubkeyAuthentication=no"];
    if (options.secrets.privateKey) {
      const agentSocket = path.join(control, "agent.sock");
      check(!/[\s"%\x00-\x1f\x7f]/.test(agentSocket), "SSH 认证通道路径无效。", "connection_storage_invalid");
      const keyTtl = String(Math.ceil(options.timeoutMs / 1000) + 15);
      agent = spawn("ssh-agent", ["-D", "-a", agentSocket, "-t", keyTtl], { env: safeSshProcessEnv(), stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      let agentError = false;
      agent.once("error", () => { agentError = true; });
      agent.stderr?.resume();
      for (let i = 0; i < 100 && !fs.existsSync(agentSocket) && !agentError; i++) {
        options.signal?.throwIfAborted();
        if (agent.exitCode !== null && agent.exitCode !== undefined) break;
        await new Promise<void>((r) => setTimeout(r, 20));
      }
      check(fs.existsSync(agentSocket) && !agentError, "无法启动本机安全 SSH 认证服务。", "connection_agent_unavailable", 503);
      fs.chmodSync(agentSocket, 0o600);
      environment.SSH_AUTH_SOCK = agentSocket;
      const added = await captureSshProcess("ssh-add", ["-t", keyTtl, "-"], { environment, input: normalizeSshPrivateKey(options.secrets.privateKey), timeoutMs: 10_000, signal: options.signal });
      check(added.exitCode === 0, SSH_CODE_MAP.connection_key_invalid!.message, "connection_key_invalid");
      const ids = await captureSshProcess("ssh-add", ["-L"], { environment, timeoutMs: 5_000, signal: options.signal });
      const pubKeys = ids.stdout.trim().split(/\r?\n/);
      check(ids.exitCode === 0 && pubKeys.length === 1 && new RegExp(`^(?:${SSH_HOST_KEY_ALGORITHMS}) [A-Za-z0-9+/=]+(?: .*)?$`).test(pubKeys[0]!), "SSH 身份加载失败。", "connection_key_invalid");
      const publicFile = path.join(control, "identity.pub");
      fs.writeFileSync(publicFile, `${pubKeys[0]!.split(" ").slice(0, 2).join(" ")}\n`, { mode: 0o600, flag: "wx" });
      identityArgs = ["-o", `IdentityAgent=${agentSocket}`, "-i", publicFile];
    }

    const fwdArgs = options.forwardingMode === "reverse-tunnel"
      ? ["-o", "ClearAllForwardings=no", "-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${options.reverseForward!.remotePort}:127.0.0.1:${options.reverseForward!.hubPort}`]
      : ["-o", "ClearAllForwardings=yes"];
    const args = [
      "-F", "/dev/null", ...(options.disablePty ? ["-T"] : []), ...(options.forwardingMode === "reverse-tunnel" ? ["-a", "-x"] : []),
      ...SSH_HARDENED_OPTS.flatMap((o) => ["-o", o]),
      "-o", `UserKnownHostsFile=${knownHostsOption}`, "-o", `HostKeyAlias=${sshConnectionAlias(options.host, port)}`,
      ...identityArgs, ...fwdArgs,
      "-o", `ServerAliveInterval=${options.serverAliveIntervalSec ?? 10}`, "-o", `ServerAliveCountMax=${options.serverAliveCountMax ?? 2}`,
      "-o", options.secrets.privateKey ? "PreferredAuthentications=publickey" : "PreferredAuthentications=password",
      "-p", String(port), "-l", options.username, "--", options.host,
    ];
    return { environment, args, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
