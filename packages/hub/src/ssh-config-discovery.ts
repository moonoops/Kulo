import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidLocalSshAlias, type LocalSshConfigHost } from "@kulo/protocol";
import {
  SSH_KEYSCAN_LINE, captureSshProcess, classifySshExecutionFailure, classifySshScanFailure,
  formatSshHostFingerprints, sshConfigPath, type SshFailureClassification,
} from "./connection-ssh-auth.js";
import { KuloHttpError } from "./core/errors.js";
import { writeFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { stripBrackets } from "./net-policy.js";

const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_INCLUDE_DEPTH = 5;
const MAX_INCLUDE_FILES = 64;
const MAX_DISCOVERED_HOSTS = 200;
const MAX_KNOWN_HOSTS_BYTES = 256 * 1024;
const RESOLVE_CONCURRENCY = 8;
const SCAN_TTL_MS = 10 * 60_000;
const DEFAULT_KNOWN_HOSTS = ["~/.ssh/known_hosts", "~/.ssh/known_hosts2"] as const;

export interface LocalSshDiscoveryOptions {
  homeDir?: string;
  sshConfigPath?: string;
  platform?: NodeJS.Platform;
  useOpenSshResolve?: boolean;
  signal?: AbortSignal;
}

export interface ResolvedLocalSshHost extends LocalSshConfigHost {
  knownHostsFiles?: string[];
}

export interface LocalSshScanResult {
  alias: string;
  hostname: string;
  port: number;
  fingerprint: string;
}

export interface BuildLocalSshArgsOptions {
  alias: string;
  forwardingMode: "none" | "reverse-tunnel";
  reverseForward?: { remotePort: number; hubPort: number };
  disablePty?: boolean;
  connectTimeoutSec?: number;
  serverAliveIntervalSec?: number;
  serverAliveCountMax?: number;
  extraKnownHostsPath?: string;
  baseKnownHostsFiles?: readonly string[];
  sshConfigPath?: string;
}

interface StaticHostEntry {
  alias: string;
  source: string;
  hostname?: string;
  user?: string;
  port?: number;
  identityFiles: string[];
  identityAgent?: string;
  proxyJump?: string;
  proxyCommand?: string;
}

function fail(msg: string, code = "device_ssh_error", status = 400): never {
  throw new KuloHttpError(status, code, msg);
}

const validPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65_535;

export function expandHomePath(raw: string, homeDir = os.homedir()): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function displaySourcePath(absPath: string, homeDir: string): string {
  const rel = path.relative(homeDir, absPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return `~/${rel.replaceAll(path.sep, "/")}`;
  return absPath;
}

/** Splits an OpenSSH config line into tokens, respecting quotes and stripping comments. */
export function tokenizeSshConfigLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "#") break;
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      if (hasToken) {
        out.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "=" && out.length === 0 && hasToken) {
      out.push(cur);
      cur = "";
      hasToken = false;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) out.push(cur);
  return out;
}

function globSegmentToRegExp(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${escaped}$`);
}

function expandIncludePattern(pattern: string, sshDir: string, homeDir: string): string[] {
  const expanded = expandHomePath(pattern, homeDir);
  const abs = path.isAbsolute(expanded) ? expanded : path.join(sshDir, expanded);
  if (!/[*?]/.test(abs)) return fs.existsSync(abs) ? [abs] : [];
  const parsed = path.parse(abs);
  const segments = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let frontier = [parsed.root];
  for (const seg of segments) {
    const next: string[] = [];
    if (!/[*?]/.test(seg)) {
      for (const dir of frontier) {
        const candidate = path.join(dir, seg);
        if (fs.existsSync(candidate)) next.push(candidate);
      }
    } else {
      const re = globSegmentToRegExp(seg);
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

function isConcreteAlias(token: string): boolean {
  return !/[*?!]/.test(token) && isValidLocalSshAlias(token);
}

/** Parses ~/.ssh/config and its Include files into ordered, deduplicated concrete Host entries. */
export function parseSshConfigEntries(opts: { homeDir?: string; sshConfigPath?: string } = {}): StaticHostEntry[] {
  const homeDir = opts.homeDir ?? os.homedir();
  const sshDir = path.join(homeDir, ".ssh");
  const entryPath = opts.sshConfigPath ?? path.join(sshDir, "config");
  const seenFiles = new Set<string>();
  const entriesByAlias = new Map<string, StaticHostEntry>();
  const ordered: StaticHostEntry[] = [];

  const readFileSafe = (filePath: string, depth: number) => {
    if (depth > MAX_INCLUDE_DEPTH || seenFiles.size >= MAX_INCLUDE_FILES || ordered.length >= MAX_DISCOVERED_HOSTS) return;
    let real: string;
    try {
      real = fs.realpathSync(filePath);
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return;
    } catch { return; }
    if (seenFiles.has(real)) return;
    seenFiles.add(real);
    let content: string;
    try { content = fs.readFileSync(real, "utf8"); } catch { return; }

    const source = displaySourcePath(filePath, homeDir);
    let activeTargets: StaticHostEntry[] = [];

    for (const rawLine of content.split(/\r?\n/)) {
      const tokens = tokenizeSshConfigLine(rawLine);
      if (tokens.length < 2) continue;
      const keyword = tokens[0]!.toLowerCase();
      const args = tokens.slice(1);
      if (keyword === "include") {
        for (const pat of args) {
          for (const inc of expandIncludePattern(pat, sshDir, homeDir)) readFileSafe(inc, depth + 1);
        }
        continue;
      }
      if (keyword === "match") {
        activeTargets = [];
        continue;
      }
      if (keyword === "host") {
        activeTargets = [];
        for (const pattern of args) {
          if (!isConcreteAlias(pattern)) continue;
          let entry = entriesByAlias.get(pattern);
          if (!entry) {
            if (ordered.length >= MAX_DISCOVERED_HOSTS) break;
            entry = { alias: pattern, source, identityFiles: [] };
            entriesByAlias.set(pattern, entry);
            ordered.push(entry);
          }
          activeTargets.push(entry);
        }
        continue;
      }
      if (!activeTargets.length) continue;
      const val = args.join(" ");
      for (const target of activeTargets) {
        if (keyword === "hostname" && !target.hostname) target.hostname = args[0];
        else if (keyword === "user" && !target.user) target.user = args[0];
        else if (keyword === "port" && target.port === undefined) {
          const p = Number(args[0]);
          if (validPort(p)) target.port = p;
        } else if (keyword === "identityfile" && args[0]) target.identityFiles.push(args[0]);
        else if (keyword === "identityagent" && !target.identityAgent) target.identityAgent = val;
        else if (keyword === "proxyjump" && !target.proxyJump) target.proxyJump = val;
        else if (keyword === "proxycommand" && !target.proxyCommand) target.proxyCommand = val;
      }
    }
  };

  readFileSafe(entryPath, 0);
  return ordered;
}

/** Clean minimal environment for local OpenSSH invocation without leaking hub secrets. */
export function localSshProcessEnv(homeDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
    LC_ALL: "C",
    LANG: "C",
  };
  const home = homeDir ?? process.env.HOME ?? os.homedir();
  if (home) env.HOME = home;
  if (process.env.USER) env.USER = process.env.USER;
  if (process.env.LOGNAME) env.LOGNAME = process.env.LOGNAME;
  if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

function parseSshGOutput(alias: string, stdout: string, source: string, homeDir: string): ResolvedLocalSshHost {
  let hostname = alias;
  let user: string | undefined;
  let port = 22;
  let identityAgent: string | undefined;
  let proxyJump: string | undefined;
  let proxyCommand: string | undefined;
  const identityFiles: string[] = [];
  let knownHostsFiles: string[] | undefined;

  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf(" ");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!val) continue;
    if (key === "hostname") hostname = val;
    else if (key === "user") user = val;
    else if (key === "port") {
      const p = Number(val);
      if (validPort(p)) port = p;
    } else if (key === "identityagent") identityAgent = val;
    else if (key === "identityfile") identityFiles.push(val);
    else if (key === "proxyjump") proxyJump = val;
    else if (key === "proxycommand") proxyCommand = val;
    else if (key === "userknownhostsfile") knownHostsFiles = tokenizeSshConfigLine(`k ${val}`).slice(1);
  }

  const hasIdentityAgent = Boolean(
    (identityAgent && identityAgent.toLowerCase() !== "none")
      || (!identityAgent && process.env.SSH_AUTH_SOCK),
  );
  const hasIdentityFile = identityFiles.some((f) => {
    try { return fs.existsSync(expandHomePath(f, homeDir)); } catch { return false; }
  });
  const hasProxy = Boolean(
    (proxyJump && proxyJump.toLowerCase() !== "none")
      || (proxyCommand && proxyCommand.toLowerCase() !== "none"),
  );
  return compact({
    alias,
    hostname,
    user,
    port,
    source,
    hasIdentityAgent: hasIdentityAgent || undefined,
    hasIdentityFile: hasIdentityFile || undefined,
    hasProxy: hasProxy || undefined,
    knownHostsFiles: knownHostsFiles?.length ? knownHostsFiles : undefined,
  });
}

function fallbackStaticHost(entry: StaticHostEntry, homeDir: string): ResolvedLocalSshHost {
  const hasIdentityAgent = Boolean(
    (entry.identityAgent && entry.identityAgent.toLowerCase() !== "none")
      || (!entry.identityAgent && process.env.SSH_AUTH_SOCK),
  );
  const hasIdentityFile = entry.identityFiles.some((f) => {
    try { return fs.existsSync(expandHomePath(f, homeDir)); } catch { return false; }
  });
  const hasProxy = Boolean(
    (entry.proxyJump && entry.proxyJump.toLowerCase() !== "none")
      || (entry.proxyCommand && entry.proxyCommand.toLowerCase() !== "none"),
  );
  return compact({
    alias: entry.alias,
    hostname: entry.hostname || entry.alias,
    user: entry.user,
    port: entry.port ?? 22,
    source: entry.source,
    hasIdentityAgent: hasIdentityAgent || undefined,
    hasIdentityFile: hasIdentityFile || undefined,
    hasProxy: hasProxy || undefined,
  });
}

/** Returns an explicit `-F` config path when provided or when HOME differs from passwd pw_dir. */
export function resolveExplicitSshConfigPath(homeDir?: string, explicitPath?: string): string | undefined {
  if (explicitPath) return explicitPath;
  const effectiveHome = homeDir ?? os.homedir();
  try {
    const passwdHome = os.userInfo().homedir;
    if (passwdHome && path.resolve(effectiveHome) === path.resolve(passwdHome)) return undefined;
  } catch {
    // Fallback to explicit config path when passwd entry is unavailable.
  }
  return path.join(effectiveHome, ".ssh", "config");
}

async function resolveEntry(entry: StaticHostEntry, opts: LocalSshDiscoveryOptions): Promise<ResolvedLocalSshHost> {
  const homeDir = opts.homeDir ?? os.homedir();
  if (opts.useOpenSshResolve === false) return fallbackStaticHost(entry, homeDir);
  const cfgPath = resolveExplicitSshConfigPath(homeDir, opts.sshConfigPath);
  const args = ["-G", ...(cfgPath ? ["-F", cfgPath] : []), "--", entry.alias];
  try {
    const res = await captureSshProcess("ssh", args, {
      timeoutMs: 3_000,
      environment: localSshProcessEnv(homeDir),
      signal: opts.signal,
    });
    if (res.exitCode === 0 && res.stdout.includes("hostname ")) {
      return parseSshGOutput(entry.alias, res.stdout, entry.source, homeDir);
    }
  } catch (err) {
    if (opts.signal?.aborted) throw err;
  }
  return fallbackStaticHost(entry, homeDir);
}

/** Discovers concrete SSH host aliases from ~/.ssh/config (+ Includes) and resolves them with `ssh -G`. */
export async function discoverLocalSshHosts(opts: LocalSshDiscoveryOptions = {}): Promise<ResolvedLocalSshHost[]> {
  if ((opts.platform ?? process.platform) === "win32") return [];
  const entries = parseSshConfigEntries(opts);
  if (!entries.length) return [];
  const results = new Array<ResolvedLocalSshHost>(entries.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      opts.signal?.throwIfAborted();
      const idx = cursor++;
      results[idx] = await resolveEntry(entries[idx]!, opts);
    }
  };
  await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, entries.length) }, worker));
  return results;
}

export async function resolveLocalSshHost(alias: string, opts: LocalSshDiscoveryOptions = {}): Promise<ResolvedLocalSshHost | undefined> {
  if (!isValidLocalSshAlias(alias)) return undefined;
  const entry = parseSshConfigEntries(opts).find((e) => e.alias === alias);
  if (!entry) return undefined;
  return resolveEntry(entry, opts);
}

export function toPublicLocalSshHost(host: ResolvedLocalSshHost): LocalSshConfigHost {
  const { knownHostsFiles: _, ...pub } = host;
  return pub;
}

const LOCAL_SSH_HARDENED_OPTS = [
  "LogLevel=ERROR",
  "BatchMode=yes",
  "StrictHostKeyChecking=yes",
  "ForwardAgent=no",
  "ForwardX11=no",
  "ControlMaster=no",
  "ControlPath=none",
  "PermitLocalCommand=no",
] as const;

export function buildLocalSshArgs(options: BuildLocalSshArgsOptions): string[] {
  if (!isValidLocalSshAlias(options.alias)) fail("无效的本机 SSH 主机名。", "device_ssh_invalid_host");
  if (
    options.forwardingMode === "reverse-tunnel"
    && (!options.reverseForward || !validPort(options.reverseForward.remotePort) || !validPort(options.reverseForward.hubPort))
  ) {
    fail("SSH 转发端口无效。", "device_ssh_invalid_port");
  }
  const knownHostsArg: string[] = [];
  if (options.extraKnownHostsPath) {
    const files = [options.extraKnownHostsPath, ...(options.baseKnownHostsFiles?.length ? options.baseKnownHostsFiles : DEFAULT_KNOWN_HOSTS)];
    const formatted = files.map((f) => sshConfigPath("SSH 已知主机路径", f)).join(" ");
    knownHostsArg.push("-o", `UserKnownHostsFile=${formatted}`);
  }
  const fwdArgs = options.forwardingMode === "reverse-tunnel"
    ? ["-o", "ClearAllForwardings=no", "-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${options.reverseForward!.remotePort}:127.0.0.1:${options.reverseForward!.hubPort}`]
    : ["-o", "ClearAllForwardings=yes"];
  return [
    ...(options.sshConfigPath ? ["-F", options.sshConfigPath] : []),
    ...(options.disablePty ? ["-T"] : []),
    ...(options.forwardingMode === "reverse-tunnel" ? ["-a", "-x"] : []),
    ...LOCAL_SSH_HARDENED_OPTS.flatMap((o) => ["-o", o]),
    ...knownHostsArg,
    ...fwdArgs,
    "-o", `ConnectTimeout=${options.connectTimeoutSec ?? 25}`,
    "-o", `ServerAliveInterval=${options.serverAliveIntervalSec ?? 15}`,
    "-o", `ServerAliveCountMax=${options.serverAliveCountMax ?? 3}`,
    "--",
    options.alias,
  ];
}

export function classifyLocalSshFailure(input: {
  error?: unknown; exitCode?: number; stderr?: string; output?: string; host?: string; platform?: NodeJS.Platform;
}): Omit<SshFailureClassification, "code"> & { code: SshFailureClassification["code"] | "connection_host_untrusted" } {
  const diag = input.stderr ?? input.output ?? "";
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key in/i.test(diag)) {
    return { code: "connection_host_mismatch", message: "服务器指纹已变更，请在终端核对本机 known_hosts 后再连接。", hostMismatch: true };
  }
  if (/Host key verification failed/i.test(diag)) {
    return { code: "connection_host_untrusted", message: "首次连接此主机，请先确认并信任服务器指纹。" };
  }
  if (/Permission denied|Authentication failed/i.test(diag)) {
    return {
      code: "connection_auth_failed",
      message: "通过本机 SSH 配置免密登录失败，请检查本机密钥或 SSH Agent（如 1Password），或改用 SSH 凭据填写密码/私钥。",
    };
  }
  return classifySshExecutionFailure({ ...input, authMethod: "private-key" });
}

interface PendingLocalScan {
  alias: string;
  hostEntry: string;
  hostname: string;
  port: number;
  fingerprint: string;
  lines: string[];
  at: number;
}

const canonicalKnownHostEntry = (hostname: string, port: number): string => {
  const bare = stripBrackets(hostname);
  return port === 22 ? bare : `[${bare}]:${port}`;
};

/** Manages Kulo-verified known_hosts entries for ~/.ssh/config aliases without relaxing StrictHostKeyChecking. */
export class LocalSshHostTrustStore {
  readonly #dir: string;
  readonly #file: string;
  readonly #discoveryOpts: LocalSshDiscoveryOptions;
  readonly #scans = new Map<string, PendingLocalScan>();

  constructor(stateDir: string, discoveryOpts: LocalSshDiscoveryOptions = {}) {
    this.#dir = path.join(stateDir, "connection-runtime");
    this.#file = path.join(this.#dir, "local-ssh.known-hosts");
    this.#discoveryOpts = discoveryOpts;
  }

  knownHostsPathIfPresent(): string | undefined {
    try {
      const st = fs.lstatSync(this.#file);
      if (!st.isFile() || st.isSymbolicLink() || !st.size || st.size > MAX_KNOWN_HOSTS_BYTES) return undefined;
      return this.#file;
    } catch {
      return undefined;
    }
  }

  #pruneScans(now = Date.now()) {
    for (const [k, v] of this.#scans) if (now - v.at > SCAN_TTL_MS) this.#scans.delete(k);
    while (this.#scans.size > 64) this.#scans.delete(this.#scans.keys().next().value!);
  }

  async scan(alias: string, signal?: AbortSignal): Promise<LocalSshScanResult> {
    if (!isValidLocalSshAlias(alias)) fail("无效的本机 SSH 主机名。", "device_ssh_invalid_host");
    const host = await resolveLocalSshHost(alias, { ...this.#discoveryOpts, signal });
    if (!host) fail(`在本机 ~/.ssh/config 中找不到主机「${alias}」。`, "device_ssh_local_host_not_found", 404);
    if (host.hasProxy) {
      fail(`主机「${alias}」配置了 ProxyJump/ProxyCommand，请先在终端运行 ssh ${alias} 确认服务器指纹。`, "device_ssh_proxy_trust_manual", 409);
    }
    const target = stripBrackets(host.hostname);
    if (!target || target.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(target)) {
      fail("本机 SSH 配置中的主机地址无效。", "device_ssh_invalid_host");
    }
    const result = await captureSshProcess("ssh-keyscan", ["-T", "5", "-p", String(host.port), "--", target], {
      timeoutMs: 10_000,
      signal,
    });
    const keys = result.stdout.split(/\r?\n/).flatMap((line) => {
      const m = SSH_KEYSCAN_LINE.exec(line);
      return m ? [{ algorithm: m[1]!, data: m[2]! }] : [];
    });
    if (!keys.length) {
      const err = classifySshScanFailure({ host: target, platform: this.#discoveryOpts.platform });
      fail(err.message, err.code);
    }
    const unique = [...new Map(keys.map((k) => [`${k.algorithm} ${k.data}`, k])).values()];
    const hostEntry = canonicalKnownHostEntry(target, host.port);
    const fingerprint = formatSshHostFingerprints(unique);
    const lines = unique.map((k) => `${hostEntry} ${k.algorithm} ${k.data}`);
    this.#pruneScans();
    this.#scans.set(alias, { alias, hostEntry, hostname: target, port: host.port, fingerprint, lines, at: Date.now() });
    return { alias, hostname: target, port: host.port, fingerprint };
  }

  trust(alias: string, fingerprint: string): LocalSshScanResult {
    this.#pruneScans();
    const scan = this.#scans.get(alias);
    if (!scan || scan.fingerprint !== fingerprint) {
      fail("服务器指纹确认已过期或不匹配，请重新扫描。", "device_ssh_trust_expired", 409);
    }
    if (fs.existsSync(this.#dir) && (fs.lstatSync(this.#dir).isSymbolicLink() || !fs.statSync(this.#dir).isDirectory())) {
      fail("连接运行目录无效。", "connection_storage_invalid", 500);
    }
    fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.#dir, 0o700);
    let existing: string[] = [];
    if (fs.existsSync(this.#file)) {
      const st = fs.lstatSync(this.#file);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_KNOWN_HOSTS_BYTES) {
        fail("本机 SSH 已知主机文件无效。", "connection_storage_invalid", 500);
      }
      existing = fs.readFileSync(this.#file, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0 && !l.startsWith(`${scan.hostEntry} `));
    }
    const next = [...existing, ...scan.lines].join("\n") + "\n";
    if (Buffer.byteLength(next, "utf8") > MAX_KNOWN_HOSTS_BYTES) {
      fail("本机 SSH 已知主机文件超出大小限制。", "connection_storage_invalid", 400);
    }
    writeFileAtomic(this.#file, next, { mode: 0o600, fsync: false });
    this.#scans.delete(alias);
    return { alias: scan.alias, hostname: scan.hostname, port: scan.port, fingerprint: scan.fingerprint };
  }
}
