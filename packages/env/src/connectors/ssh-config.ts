import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidLocalSshAlias, type ConnectorCallResult, type DeviceConnectorCall, type LocalSshConfigHost } from "@kulo/protocol";
import { failed } from "./cli-runner.js";
import type { AgentTransportTarget } from "../agent-transport.js";
import { isSshOnboardingTarget, type SshOnboardingTunnels } from "./ssh-onboarding-tunnel.js";

const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_INCLUDE_DEPTH = 5;
const MAX_INCLUDE_FILES = 64;
const MAX_DISCOVERED_HOSTS = 200;
const MAX_KNOWN_HOSTS_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 128_000;
const RESOLVE_CONCURRENCY = 8;
const DEFAULT_KNOWN_HOSTS = ["~/.ssh/known_hosts", "~/.ssh/known_hosts2"] as const;
const CONN_ID_RE = /^connection-[a-f0-9-]{16,64}$/;
const SSH_HOST_KEY_ALGORITHMS = "ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)";
const SSH_KEYSCAN_LINE = new RegExp(`^[^\\s#]+\\s+(${SSH_HOST_KEY_ALGORITHMS})\\s+([A-Za-z0-9+/=]+)\\s*$`);
const SSH_HARDENED_OPTS = [
  "LogLevel=ERROR", "BatchMode=yes", "StrictHostKeyChecking=yes",
  "ForwardAgent=no", "ForwardX11=no", "ControlMaster=no", "ControlPath=none",
  "PermitLocalCommand=no", "Tunnel=no",
  "ConnectTimeout=15", "ServerAliveInterval=10", "ServerAliveCountMax=2",
] as const;

export interface SshConfigConnectorOptions {
  homeDir?: string;
  sshConfigPath?: string;
  platform?: NodeJS.Platform;
  useOpenSshResolve?: boolean;
}

type SshConfigRequest = Extract<DeviceConnectorCall, { driverId: "ssh-config" }>;
type OnboardingRequest = Extract<DeviceConnectorCall, { driverId: "ssh-onboarding" }>;
export interface SshOnboardingContext {
  tunnels: Pick<SshOnboardingTunnels, "open" | "wait" | "close" | "progressSink">;
  target: AgentTransportTarget;
  lifetime: AbortSignal;
}
interface StaticHostEntry {
  alias: string; source: string; hostname?: string; user?: string; port?: number;
  identityFiles: string[]; identityAgent?: string; proxyJump?: string; proxyCommand?: string;
}
interface ResolvedHost extends LocalSshConfigHost { knownHostsFiles?: string[] }
interface ProcResult { exitCode: number; stdout: string; stderr: string; output: string }

const validPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65_535;
const stripBrackets = (h: string) => (h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h);
const canonicalKnownHostEntry = (hostname: string, port: number) => {
  const bare = stripBrackets(hostname);
  return port === 22 ? bare : `[${bare}]:${port}`;
};
const quoteKnownHostPath = (filePath: string) => `"${filePath.replaceAll("%", "%%")}"`;

function expandHomePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function displaySourcePath(absPath: string, homeDir: string): string {
  const rel = path.relative(homeDir, absPath);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.replaceAll(path.sep, "/")}` : absPath;
}

function tokenizeSshConfigLine(line: string): string[] {
  const out: string[] = [];
  let cur = "", quote: '"' | "'" | null = null, hasToken = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "#") break;
    if (ch === '"' || ch === "'") { quote = ch; hasToken = true; continue; }
    if (ch === " " || ch === "\t" || ch === "\r") {
      if (hasToken) { out.push(cur); cur = ""; hasToken = false; }
      continue;
    }
    if (ch === "=" && out.length === 0 && hasToken) { out.push(cur); cur = ""; hasToken = false; continue; }
    cur += ch; hasToken = true;
  }
  if (hasToken) out.push(cur);
  return out;
}

function expandIncludePattern(pattern: string, sshDir: string, homeDir: string): string[] {
  const expanded = expandHomePath(pattern, homeDir);
  const abs = path.isAbsolute(expanded) ? expanded : path.join(sshDir, expanded);
  if (!/[*?]/.test(abs)) return fs.existsSync(abs) ? [abs] : [];
  const parsed = path.parse(abs);
  let frontier = [parsed.root];
  for (const seg of abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean)) {
    const next: string[] = [];
    if (!/[*?]/.test(seg)) {
      for (const dir of frontier) {
        const cand = path.join(dir, seg);
        if (fs.existsSync(cand)) next.push(cand);
      }
    } else {
      const re = new RegExp(`^${seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`);
      for (const dir of frontier) {
        let entries: string[];
        try { entries = fs.readdirSync(dir).sort(); } catch { continue; }
        for (const name of entries) {
          if (name.startsWith(".") && !seg.startsWith(".")) continue;
          if (re.test(name)) next.push(path.join(dir, name));
        }
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return frontier;
}

function parseSshConfigEntries(opts: { homeDir?: string; sshConfigPath?: string }): StaticHostEntry[] {
  const homeDir = opts.homeDir ?? os.homedir();
  const sshDir = path.join(homeDir, ".ssh");
  const entryPath = opts.sshConfigPath ?? path.join(sshDir, "config");
  const seenFiles = new Set<string>();
  const byAlias = new Map<string, StaticHostEntry>();
  const ordered: StaticHostEntry[] = [];

  const readSafe = (filePath: string, depth: number) => {
    if (depth > MAX_INCLUDE_DEPTH || seenFiles.size >= MAX_INCLUDE_FILES || ordered.length >= MAX_DISCOVERED_HOSTS) return;
    let real: string;
    try {
      real = fs.realpathSync(filePath);
      const st = fs.statSync(real);
      if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return;
    } catch { return; }
    if (seenFiles.has(real)) return;
    seenFiles.add(real);
    let content: string;
    try { content = fs.readFileSync(real, "utf8"); } catch { return; }
    const source = displaySourcePath(filePath, homeDir);
    let targets: StaticHostEntry[] = [];
    for (const rawLine of content.split(/\r?\n/)) {
      const tokens = tokenizeSshConfigLine(rawLine);
      if (tokens.length < 2) continue;
      const kw = tokens[0]!.toLowerCase(), args = tokens.slice(1);
      if (kw === "include") {
        for (const pat of args) for (const inc of expandIncludePattern(pat, sshDir, homeDir)) readSafe(inc, depth + 1);
        continue;
      }
      if (kw === "match") { targets = []; continue; }
      if (kw === "host") {
        targets = [];
        for (const pat of args) {
          if (/[*?!]/.test(pat) || !isValidLocalSshAlias(pat)) continue;
          let entry = byAlias.get(pat);
          if (!entry) {
            if (ordered.length >= MAX_DISCOVERED_HOSTS) break;
            entry = { alias: pat, source, identityFiles: [] };
            byAlias.set(pat, entry);
            ordered.push(entry);
          }
          targets.push(entry);
        }
        continue;
      }
      if (!targets.length) continue;
      const val = args.join(" ");
      for (const target of targets) {
        if (kw === "hostname" && !target.hostname) target.hostname = args[0];
        else if (kw === "user" && !target.user) target.user = args[0];
        else if (kw === "port" && target.port === undefined) { const p = Number(args[0]); if (validPort(p)) target.port = p; }
        else if (kw === "identityfile" && args[0]) target.identityFiles.push(args[0]);
        else if (kw === "identityagent" && !target.identityAgent) target.identityAgent = val;
        else if (kw === "proxyjump" && !target.proxyJump) target.proxyJump = val;
        else if (kw === "proxycommand" && !target.proxyCommand) target.proxyCommand = val;
      }
    }
  };
  readSafe(entryPath, 0);
  return ordered;
}

function sshEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
    LC_ALL: "C", LANG: "C", HOME: homeDir,
  };
  for (const k of ["USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR"] as const) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return env;
}

function explicitConfigPath(homeDir: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  try {
    const passwdHome = os.userInfo().homedir;
    if (passwdHome && path.resolve(homeDir) === path.resolve(passwdHome)) return undefined;
  } catch { /* fall through */ }
  return path.join(homeDir, ".ssh", "config");
}

function buildResolvedFlags(
  homeDir: string, identityFiles: readonly string[], identityAgent?: string, proxyJump?: string, proxyCommand?: string,
) {
  const hasIdentityAgent = Boolean((identityAgent && identityAgent.toLowerCase() !== "none") || (!identityAgent && process.env.SSH_AUTH_SOCK));
  const hasIdentityFile = identityFiles.some((f) => { try { return fs.existsSync(expandHomePath(f, homeDir)); } catch { return false; } });
  const hasProxy = Boolean((proxyJump && proxyJump.toLowerCase() !== "none") || (proxyCommand && proxyCommand.toLowerCase() !== "none"));
  return {
    ...(hasIdentityAgent ? { hasIdentityAgent: true } : {}),
    ...(hasIdentityFile ? { hasIdentityFile: true } : {}),
    ...(hasProxy ? { hasProxy: true } : {}),
  };
}

function parseSshGOutput(alias: string, stdout: string, source: string, homeDir: string): ResolvedHost {
  let hostname = alias, user: string | undefined, port = 22;
  let identityAgent: string | undefined, proxyJump: string | undefined, proxyCommand: string | undefined;
  let knownHostsFiles: string[] | undefined;
  const identityFiles: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf(" ");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).toLowerCase(), val = line.slice(idx + 1).trim();
    if (!val) continue;
    if (key === "hostname") hostname = val;
    else if (key === "user") user = val;
    else if (key === "port") { const p = Number(val); if (validPort(p)) port = p; }
    else if (key === "identityagent") identityAgent = val;
    else if (key === "identityfile") identityFiles.push(val);
    else if (key === "proxyjump") proxyJump = val;
    else if (key === "proxycommand") proxyCommand = val;
    else if (key === "userknownhostsfile") knownHostsFiles = tokenizeSshConfigLine(`k ${val}`).slice(1);
  }
  return {
    alias, hostname, port, source, ...(user ? { user } : {}),
    ...buildResolvedFlags(homeDir, identityFiles, identityAgent, proxyJump, proxyCommand),
    ...(knownHostsFiles?.length ? { knownHostsFiles } : {}),
  };
}

function fallbackStaticHost(entry: StaticHostEntry, homeDir: string): ResolvedHost {
  return {
    alias: entry.alias, hostname: entry.hostname || entry.alias, port: entry.port ?? 22, source: entry.source,
    ...(entry.user ? { user: entry.user } : {}),
    ...buildResolvedFlags(homeDir, entry.identityFiles, entry.identityAgent, entry.proxyJump, entry.proxyCommand),
  };
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function captureProcess(binary: string, args: string[], opts: {
  env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; input?: string; keepStdinOpen?: boolean;
  onOutput?: (chunk: string) => void;
}): Promise<ProcResult> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: opts.env, stdio: [opts.input !== undefined || opts.keepStdinOpen ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true,
    });
    let stdout = "", stderr = "", output = "", settled = false, stopped = false, inputFailed = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined;
    const tail = (cur: string, chunk: string) => (cur + chunk).slice(-MAX_OUTPUT_BYTES);
    const terminate = () => {
      child.kill("SIGTERM");
      (killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000)).unref();
    };
    const stop = () => {
      if (stopped || settled) return;
      stopped = true;
      if (opts.keepStdinOpen && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        // The installer watches EOF to stop its subprocess tree before SSH exits.
        child.stdin.end();
        (graceTimer = setTimeout(terminate, 2_500)).unref();
      } else terminate();
    };
    const timer = setTimeout(stop, opts.timeoutMs);
    timer.unref();
    opts.signal?.addEventListener("abort", stop, { once: true });
    const finish = () => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", stop);
    };
    child.stdout?.on("data", (d: Buffer) => {
      const t = d.toString("utf8");
      stdout = tail(stdout, t); output = tail(output, t);
      opts.onOutput?.(t);
    });
    child.stderr?.on("data", (d: Buffer) => { const t = d.toString("utf8"); stderr = tail(stderr, t); output = tail(output, t); });
    child.once("error", (err) => {
      if (settled) return;
      settled = true; finish();
      const enoent = (err as NodeJS.ErrnoException)?.code === "ENOENT";
      reject(codedError(enoent ? "connection_program_unavailable" : "connection_execution_failed",
        enoent ? "未能启动 SSH 客户端，请先安装 OpenSSH。" : "启动 SSH 客户端失败。"));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true; finish();
      if (stopped || opts.signal?.aborted) reject(codedError("connection_cancelled", "SSH 操作已取消或超时。"));
      else if (inputFailed && code === 0) reject(codedError("connection_execution_failed", "未能向 SSH 客户端写入配对参数。"));
      else resolve({ exitCode: code ?? 1, stdout, stderr, output });
    });
    // Preserve SSH exit codes when the server closes its input before authentication.
    child.stdin?.on("error", () => { inputFailed = true; });
    if (opts.signal?.aborted) stop();
    else if (opts.input !== undefined) {
      if (opts.keepStdinOpen) child.stdin?.write(opts.input);
      else child.stdin?.end(opts.input);
    }
  });
}

async function resolveEntry(entry: StaticHostEntry, opts: SshConfigConnectorOptions, signal?: AbortSignal, tunnel = false): Promise<ResolvedHost> {
  const homeDir = opts.homeDir ?? os.homedir();
  if (opts.useOpenSshResolve === false && !tunnel) return fallbackStaticHost(entry, homeDir);
  const cfgPath = explicitConfigPath(homeDir, opts.sshConfigPath);
  const args = ["-G", ...(cfgPath ? ["-F", cfgPath] : []), ...(tunnel ? ["-o", "ClearAllForwardings=no"] : []), "--", entry.alias];
  try {
    const res = await captureProcess("ssh", args, { env: sshEnv(homeDir), timeoutMs: 3_000, signal });
    if (tunnel) {
      // The requested reverse tunnel cannot use ClearAllForwardings=yes. Reject inherited forwards.
      if (res.exitCode !== 0 || !/^hostname \S/m.test(res.stdout) || res.stdout.length >= MAX_OUTPUT_BYTES) {
        throw codedError("connection_execution_failed", "未能核对该主机的 SSH 转发配置。");
      }
      if (/^(?:(?:local|remote|dynamic)forward\s|tunnel\s+(?!(?:false|no)\s*$))/im.test(res.stdout)) {
        throw codedError("connection_ssh_forwarding_conflict", "此 SSH 主机已配置其他端口转发，请改用不含转发的主机配置。");
      }
    }
    if (res.exitCode === 0 && res.stdout.includes("hostname ")) return parseSshGOutput(entry.alias, res.stdout, entry.source, homeDir);
  } catch (err) {
    if (tunnel || signal?.aborted) throw err;
  }
  return fallbackStaticHost(entry, homeDir);
}

async function resolveHostByAlias(alias: string, opts: SshConfigConnectorOptions, signal?: AbortSignal, tunnel = false): Promise<ResolvedHost | undefined> {
  if (!isValidLocalSshAlias(alias)) return undefined;
  const entry = parseSshConfigEntries(opts).find((e) => e.alias === alias);
  return entry ? resolveEntry(entry, opts, signal, tunnel) : undefined;
}

function formatFingerprints(keys: ReadonlyArray<{ algorithm: string; data: string }>): string {
  const unique = [...new Map(keys.map((k) => [`${k.algorithm} ${k.data}`, k])).values()];
  return unique
    .map((k) => `${k.algorithm} SHA256:${createHash("sha256").update(Buffer.from(k.data, "base64")).digest("base64").replace(/=+$/, "")}`)
    .sort()
    .join("\n");
}

function trustDir(privateDir: string): string {
  return path.join(privateDir, "connection-ssh");
}

function trustFile(privateDir: string, connectionId: string): string {
  if (!CONN_ID_RE.test(connectionId)) throw codedError("invalid_request", "连接标识无效。");
  return path.join(trustDir(privateDir), `${connectionId}.known-hosts`);
}

function readExistingTrustPath(privateDir: string, connectionId: string): string | undefined {
  const dir = trustDir(privateDir);
  const file = trustFile(privateDir, connectionId);
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return undefined;
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || !st.size || st.size > MAX_KNOWN_HOSTS_BYTES) return undefined;
    return file;
  } catch {
    return undefined;
  }
}

function writeTrustFile(privateDir: string, connectionId: string, lines: readonly string[]): void {
  const dir = trustDir(privateDir);
  const file = trustFile(privateDir, connectionId);
  if (fs.existsSync(dir)) {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw codedError("connection_storage_invalid", "SSH 已知主机目录无效。");
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
    throw codedError("connection_storage_invalid", "SSH 已知主机文件无效。");
  }
  const content = `${lines.join("\n")}\n`;
  if (Buffer.byteLength(content, "utf8") > MAX_KNOWN_HOSTS_BYTES) {
    throw codedError("connection_storage_invalid", "SSH 已知主机文件过大。");
  }
  const tmp = path.join(dir, `.${connectionId}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function isSafeKnownHostPath(filePath: string): boolean {
  return Boolean(filePath && !/["\x00-\x1f\x7f]/.test(filePath));
}

function toPublicHost(host: ResolvedHost): LocalSshConfigHost {
  const { knownHostsFiles: _, ...pub } = host;
  return pub;
}

export async function invokeSshConfigConnector(
  privateDir: string, request: SshConfigRequest | OnboardingRequest, signal?: AbortSignal, opts: SshConfigConnectorOptions = {},
  onboarding?: SshOnboardingContext,
): Promise<ConnectorCallResult> {
  if ((opts.platform ?? process.platform) === "win32") {
    return failed("ssh_unsupported", "当前系统暂不支持读取 ~/.ssh 配置。");
  }
  if (request.driverId === "ssh-onboarding") {
    if (!onboarding || !signal || !isSshOnboardingTarget(onboarding.target)) {
      return failed("connection_device_unsupported", "请通过已配对的安全连接发起 SSH 接入。");
    }
    if (signal.aborted || onboarding.lifetime.aborted) return failed("connection_cancelled", "SSH 操作已取消。");
    signal = AbortSignal.any([signal, onboarding.lifetime]);
    if (request.action === "wait") return onboarding.tunnels.wait(request.id, signal);
    if (request.action === "close") {
      onboarding.tunnels.close(request.id);
      return { ok: true };
    }
  }
  const homeDir = opts.homeDir ?? os.homedir();
  const cfgPath = explicitConfigPath(homeDir, opts.sshConfigPath);
  const env = sshEnv(homeDir);
  try {
    if (request.action === "discover") {
      const entries = parseSshConfigEntries(opts);
      const results = new Array<ResolvedHost>(entries.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < entries.length) {
          signal?.throwIfAborted();
          const idx = cursor++;
          results[idx] = await resolveEntry(entries[idx]!, opts, signal);
        }
      };
      await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, entries.length) }, worker));
      return { ok: true, data: { hosts: results.map(toPublicHost) } };
    }
    if (request.action === "clear_trust") {
      const file = trustFile(privateDir, request.connectionId);
      const dir = trustDir(privateDir);
      if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) return failed("connection_storage_invalid", "SSH 已知主机目录无效。");
      if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) return failed("connection_storage_invalid", "SSH 已知主机文件无效。");
      fs.rmSync(file, { force: true });
      return { ok: true, data: { cleared: true } };
    }
    const host = await resolveHostByAlias(request.alias, opts, signal, request.action === "open");
    if (!host) return failed("ssh_host_not_found", `在 ~/.ssh/config 中找不到主机「${request.alias}」。`);

    if (request.action === "scan") {
      if (host.hasProxy) {
        return failed("connection_ssh_proxy_trust_manual", `主机「${host.alias}」配置了 ProxyJump/ProxyCommand，请先在终端运行 ssh ${host.alias} 确认服务器指纹。`);
      }
      const target = stripBrackets(host.hostname);
      if (!target || target.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(target)) {
        return failed("invalid_request", "SSH 配置中的主机地址无效。");
      }
      const scanRes = await captureProcess("ssh-keyscan", ["-T", "5", "-p", String(host.port), "--", target], { env, timeoutMs: 10_000, signal });
      const keys = scanRes.stdout.split(/\r?\n/).flatMap((line) => {
        const m = SSH_KEYSCAN_LINE.exec(line);
        return m ? [{ algorithm: m[1]!, data: m[2]! }] : [];
      });
      if (!keys.length) return failed("connection_host_scan_failed", "未能读取服务器指纹，请检查地址、端口和网络。");
      const unique = [...new Map(keys.map((k) => [`${k.algorithm} ${k.data}`, k])).values()];
      const hostEntry = canonicalKnownHostEntry(target, host.port);
      const lines = unique.map((k) => `${hostEntry} ${k.algorithm} ${k.data}`);
      return { ok: true, data: { alias: host.alias, hostname: target, port: host.port, fingerprint: formatFingerprints(unique), lines } };
    }

    if (request.action === "trust") {
      const hostEntry = canonicalKnownHostEntry(host.hostname, host.port);
      const invalid = request.lines.some((line) => !line.startsWith(`${hostEntry} `) || !SSH_KEYSCAN_LINE.test(line));
      if (invalid) return failed("invalid_request", "服务器指纹条目与主机不匹配。");
      writeTrustFile(privateDir, request.connectionId, request.lines);
      return { ok: true, data: { trusted: true } };
    }

    const extraKnownHosts = readExistingTrustPath(privateDir, request.connectionId);
    const knownHostsArgs: string[] = [];
    if (extraKnownHosts) {
      const files = [extraKnownHosts, ...(host.knownHostsFiles?.length ? host.knownHostsFiles : DEFAULT_KNOWN_HOSTS)];
      if (!files.every(isSafeKnownHostPath)) return failed("connection_storage_invalid", "SSH 已知主机路径无效。");
      knownHostsArgs.push("-o", `UserKnownHostsFile=${files.map(quoteKnownHostPath).join(" ")}`);
    }
    const args = [
      ...(cfgPath ? ["-F", cfgPath] : []),
      "-T",
      ...SSH_HARDENED_OPTS.flatMap((o) => ["-o", o]),
      ...knownHostsArgs,
      ...(request.action === "open" ? [] : ["-o", "ClearAllForwardings=yes"]),
      "--", request.alias,
    ];
    if (request.action === "open") {
      return await onboarding!.tunnels.open({
        id: request.id, remotePort: request.remotePort, command: request.command, args, env,
        target: onboarding!.target, lifetime: onboarding!.lifetime, signal: signal!,
      });
    }
    const timeoutMs = request.timeoutMs ?? (request.action === "probe" ? 15_000 : 30_000);
    const remoteCmd = request.action === "probe" ? "exit 0" : request.command;
    const tunnelId = request.action === "run" && request.tunnelId;
    const onOutput = tunnelId ? onboarding?.tunnels.progressSink(tunnelId, request.alias) : undefined;
    if (tunnelId && !onOutput) return failed("ssh_tunnel_closed", "SSH 隧道已断开。");
    const execRes = await captureProcess("ssh", [...args, remoteCmd], {
      env, timeoutMs, signal, onOutput,
      ...(request.action === "run" ? { input: request.input, keepStdinOpen: request.keepStdinOpen } : {}),
    });
    if (request.action === "run") {
      const { exitCode, stdout, stderr } = execRes;
      return { ok: true, data: { exitCode, stdout, stderr } };
    }
    return {
      ok: true,
      data: {
        exitCode: execRes.exitCode, stdout: execRes.stdout, stderr: execRes.stderr, output: execRes.output,
        host: host.hostname, port: host.port, ...(host.user ? { user: host.user } : {}),
      },
    };
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    const message = err instanceof Error ? err.message : "SSH 操作失败。";
    if (signal?.aborted) return failed("connection_cancelled", "SSH 操作已取消。");
    return failed(typeof code === "string" ? code : "connection_execution_failed", message);
  }
}
