import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { localDaemon } from "@earendil-works/pi-env";
import type { ExecutionTrustMode } from "@kulo/protocol";
import { supervisedCommand, cleanSupervisedExecution, processFingerprint } from "./worker-supervisor.js";
import { createWindowsBasicSandboxSetupCommand, createWindowsSandboxCommand, createWindowsSandboxSetupCommand, cleanupWindowsSandboxCommand } from "./isolation-windows.js";
import { createLinuxSandboxCommand, linuxManagedCommand, linuxSandboxAvailable } from "./isolation-linux.js";
import { isWithinCanonicalDir } from "./platform-fs.js";

declare const KULO_MACOS_CLEANUP_BINARY: string | undefined;
declare const KULO_MACOS_CLEANUP_SOURCE: string | undefined;

export interface WorkerExecutionOptions {
  scratchDir?: string; network?: WorkerNetworkPolicy; projectId?: string;
  grantRevision?: number; stagedTaskId?: string; readOnly?: boolean;
  executionMode?: ExecutionTrustMode; executionKey?: string;
}
export interface WorkerNetworkPolicy {
  localConnectPorts?: readonly number[]; localListenPorts?: readonly number[]; offline?: boolean;
}
export interface WorkerSandboxOptions extends WorkerExecutionOptions {
  workspaceDir: string; workspaceRoot?: string; protectedPaths?: readonly string[];
  writeDeniedPaths?: readonly string[]; controlRoot?: string; managedScratchRoot?: string;
  runtimePaths?: readonly string[];
}
export interface WorkerSandbox {
  command: readonly string[]; temporaryDir: string; controlDir?: string;
  workspaceDir: string; port: number; close(): void; cleanup(): Promise<boolean>;
}

const SENSITIVE_CONFIG_SUBDIRS =
  "gh gcloud rclone op 1Password sops hub configstore netlify vercel stripe doctl helm firebase aws azure codex claude anthropic openai kulo heroku tailscale fly railway supabase cloudflare wrangler docker kubernetes pip pypirc npm pnpm yarn cursor zed opencode github-copilot kiro grok hermes openclaw pi".split(" ");
const DEFAULT_PROTECTED_REL = [
  ".ssh", ".gnupg", ".kube", ".claude", ".codex", ".gemini", ".antigravity", ".agents", ".grok",
  ".cursor", ".opencode", ".local/share/opencode", ".kiro", ".copilot", ".hermes", ".openclaw", ".pi",
  ".config/Kulo", ".config/Kulo Dev",
  ".kulo", ".dsh", ".aws", ".azure", ".netrc", ".git-credentials",
  "AppData/Roaming/Kulo", "AppData/Roaming/Kulo Dev",
  "AppData/Roaming/Microsoft/Credentials", "AppData/Local/Microsoft/Credentials",
  "Library/Application Support/Kulo", "Library/Application Support/Kulo Dev",
  "Library/Keychains", "Library/Cookies", "Library/Group Containers/2BUA8C4S2C.com.1password",
];
const MACOS_APP_PROTECTED_REL = [
  "Library/Messages", "Library/SMS", "Library/Mail", "Library/Application Support/Mail",
  "Library/Containers/com.apple.iChat", "Library/Containers/com.apple.MobileSMS",
  "Library/Containers/com.apple.messages", "Library/Containers/com.apple.mail",
  "Library/Group Containers/group.com.apple.messages", "Library/Group Containers/group.com.apple.mail",
  "Library/Group Containers/com.apple.MailPersonaStorage", "Library/Group Containers/group.com.apple.usernoted",
];
const PRIVATE_APP_CONTAINER = /^(?:com\.apple\.(?:mail|MobileSMS|iChat|messages)(?:\.[^/\\]+)?|com\.apple\.share\.Mail\.compose)$/u;
const LEGACY_NOTIFICATION_CENTER_PATH = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/0\/com\.apple\.notificationcenter(?:\/|$)/u;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const SEATBELT_HEADER = [
  "(version 1)", "(allow default)", "(deny appleevent-send)",
  '(deny mach-lookup (global-name "com.apple.imagent") (global-name "com.apple.coreservices.appleevents"))',
];
const SEATBELT_PROC_INFO = [
  '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
  "(deny process-info*)", "(allow process-info* (target same-sandbox))",
];

let macHelperBinary: Buffer | undefined;
let macHelperProbed = false;
let windowsIsolationCapabilities: string[] | undefined;
const allocatedPorts = new Set<number>();

export function macSandboxCleanupAvailable(): boolean {
  if (macHelperBinary || (typeof KULO_MACOS_CLEANUP_BINARY === "string" && KULO_MACOS_CLEANUP_BINARY) || fs.existsSync(fileURLToPath(new URL("./macos-worker-cleanup", import.meta.url)))) {
    return true;
  }
  const dev = spawnSync("/usr/bin/xcode-select", ["--print-path"], { timeout: 2_000, stdio: "ignore" });
  return !dev.error && dev.status === 0;
}

/** Each execution gets a private copy, outside every Worker-writable directory. */
export function createMacSandboxCleanupCommand(controlDirectory: string, marker: string, negative: string): readonly string[] {
  const executable = path.join(controlDirectory, "macos-worker-cleanup");
  const built = fileURLToPath(new URL("./macos-worker-cleanup", import.meta.url));
  if (!macHelperBinary) {
    if (typeof KULO_MACOS_CLEANUP_BINARY === "string" && KULO_MACOS_CLEANUP_BINARY) macHelperBinary = Buffer.from(KULO_MACOS_CLEANUP_BINARY, "base64");
    else if (fs.existsSync(built)) macHelperBinary = fs.readFileSync(built);
    else {
      const source = typeof KULO_MACOS_CLEANUP_SOURCE === "string"
        ? KULO_MACOS_CLEANUP_SOURCE : fs.readFileSync(fileURLToPath(new URL("../native/macos-worker-cleanup.c", import.meta.url)), "utf8");
      const res = spawnSync("/usr/bin/clang", ["-x", "c", "-O2", "-Wall", "-Wextra", "-Werror", "-o", executable, "-"], { input: source, encoding: "utf8", timeout: 30_000, env: { PATH: "/usr/bin:/bin" } });
      if (res.error || res.status !== 0) throw new Error("macOS Worker cleanup requires its bundled native helper or Command Line Tools; unrestricted execution is disabled");
      macHelperBinary = fs.readFileSync(executable);
    }
  }
  fs.writeFileSync(executable, macHelperBinary, { mode: 0o500 });
  fs.chmodSync(executable, 0o500);
  if (!macHelperProbed) {
    const probe = spawnSync(executable, ["--probe"], { timeout: 5_000, stdio: "ignore" });
    if (probe.error || probe.status !== 0) throw new Error("macOS native sandbox membership checks are unavailable; Worker execution is disabled");
    macHelperProbed = true;
  }
  return [executable, "--cleanup", marker, negative];
}

export function canonicalExecutionPath(value: string): string {
  const tail: string[] = [];
  let current = path.resolve(value);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`Cannot resolve execution path '${value}'`);
    tail.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...tail);
}

const inside = (candidate: string, dir: string) => isWithinCanonicalDir(candidate, dir);
const uniqueCanon = (paths: readonly string[]) => [...new Set(paths.map(canonicalExecutionPath))];

export function nativeProtectedPaths(values: readonly string[]): string[] {
  return values.filter((v) => process.platform === "win32" ? /^(?:[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(v) : path.posix.isAbsolute(v));
}

function quoted(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("Invalid sandbox path");
  return JSON.stringify(value);
}

function allocateWorkerPort(): number {
  for (let attempt = 0; attempt < 20; attempt++) {
    const listener = net.createServer();
    listener.on("error", () => listener.close());
    listener.listen(0);
    const addr = listener.address();
    listener.close();
    if (!addr || typeof addr === "string") throw new Error("Cannot reserve a Worker development port");
    if (!allocatedPorts.has(addr.port)) { allocatedPorts.add(addr.port); return addr.port; }
  }
  throw new Error("Cannot allocate a unique Worker development port");
}

function normalizedPorts(values?: readonly number[]): number[] {
  const ports = [...new Set(values ?? [])];
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) {
    throw new Error("Worker network capabilities require explicit TCP ports from 1 to 65535");
  }
  return ports.sort((a, b) => a - b);
}

export function defaultProtectedPaths(homeDir = os.homedir()): string[] {
  return [
    ...DEFAULT_PROTECTED_REL.map((rel) => path.join(homeDir, rel)),
    ...SENSITIVE_CONFIG_SUBDIRS.map((sub) => path.join(homeDir, ".config", sub)),
    ...applicationProtectedPaths(homeDir),
  ];
}

/** Account access to these local stores is brokered, even inside an authorized project root. */
export function applicationProtectedPaths(homeDir = os.homedir()): string[] {
  return process.platform === "darwin" ? MACOS_APP_PROTECTED_REL.map((rel) => path.join(homeDir, rel)) : [];
}

interface CanonicalHomePaths {
  home: string; defaultProtected: readonly string[]; appProtected: readonly string[]; containers: string;
}

const canonicalHomeCache = new Map<string, CanonicalHomePaths>();
function getCanonicalHomePaths(homeDir = os.homedir()): CanonicalHomePaths {
  const cached = canonicalHomeCache.get(homeDir);
  if (cached) return cached;
  const entry: CanonicalHomePaths = {
    home: canonicalExecutionPath(homeDir),
    defaultProtected: uniqueCanon(nativeProtectedPaths(defaultProtectedPaths(homeDir))),
    appProtected: nativeProtectedPaths(applicationProtectedPaths(homeDir)).map(canonicalExecutionPath),
    containers: canonicalExecutionPath(path.join(homeDir, "Library/Containers")),
  };
  if (canonicalHomeCache.size >= 16) canonicalHomeCache.delete(canonicalHomeCache.keys().next().value!);
  canonicalHomeCache.set(homeDir, entry);
  return entry;
}

export const canonicalDefaultProtectedPaths = (homeDir = os.homedir()): readonly string[] =>
  getCanonicalHomePaths(homeDir).defaultProtected;

function isCanonicalApplicationPrivatePath(actual: string, homePaths: CanonicalHomePaths): boolean {
  if (process.platform !== "darwin") return false;
  if (LEGACY_NOTIFICATION_CENTER_PATH.test(actual) || homePaths.appProtected.some((e) => inside(actual, e))) return true;
  const rel = path.relative(homePaths.containers, actual);
  return !rel.startsWith("..") && !path.isAbsolute(rel) && PRIVATE_APP_CONTAINER.test(rel.split(path.sep)[0] ?? "");
}

export const isApplicationPrivatePath = (value: string): boolean =>
  process.platform === "darwin" && isCanonicalApplicationPrivatePath(canonicalExecutionPath(value), getCanonicalHomePaths());

const resolveProtected = (homePaths: CanonicalHomePaths, extra?: readonly string[]) =>
  [...new Set([...homePaths.defaultProtected, ...nativeProtectedPaths(extra ?? []).map(canonicalExecutionPath)])];

function applicationContainerFilter(homePaths = getCanonicalHomePaths()): string {
  const escaped = homePaths.containers.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(regex #${quoted(`^${escaped}/(com[.]apple[.](mail|MobileSMS|iChat|messages)([.][^/]*)?|com[.]apple[.]share[.]Mail[.]compose)(/|$)`)})`;
}

function buildWorkerExecutionPath(canonicalProtected: readonly string[], homeDir: string): string {
  const candidates = [
    ...(process.env.PATH ?? "").split(path.delimiter),
    ...["Library/pnpm", ".local/share/pnpm", ".local/bin", ".bun/bin", ".cargo/bin", ".volta/bin", ".pyenv/shims", "go/bin"].map((r) => path.join(homeDir, r)),
    "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const entry = raw.trim();
    if (!entry || !path.isAbsolute(entry) || /[\x00-\x1f\x7f:]/.test(entry)) continue;
    try {
      const resolved = canonicalExecutionPath(entry);
      if (!canonicalProtected.some((blocked) => inside(resolved, blocked))) seen.add(entry);
    } catch { /* skip unresolvable */ }
  }
  return [...seen].join(":");
}

export const workerExecutionPath = (protectedPaths: readonly string[]): string =>
  buildWorkerExecutionPath(protectedPaths.map(canonicalExecutionPath), os.homedir());

export function workerProxyEnvironment(): string[] {
  return PROXY_ENV_KEYS.flatMap((key) => {
    const value = process.env[key];
    return value && !/[\x00-\x1f\x7f@]/.test(value) ? [`${key}=${value}`] : [];
  });
}

function collectGitDirWriteDeniedTargets(gitDir: string, targets: Set<string>, depth = 0): void {
  for (const sub of ["hooks", "config", "config.worktree", path.join("info", "attributes")]) targets.add(path.join(gitDir, sub));
  if (depth >= 4) return;
  const modulesDir = path.join(gitDir, "modules");
  try { if (!fs.existsSync(modulesDir) || !fs.lstatSync(modulesDir).isDirectory()) return; } catch { return; }
  const walk = (dir: string, d: number) => {
    if (d > 4) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (["HEAD", "config", "hooks"].some((f) => fs.existsSync(path.join(child, f)))) collectGitDirWriteDeniedTargets(child, targets, d + 1);
      else walk(child, d + 1);
    }
  };
  walk(modulesDir, depth + 1);
}

/** Discover readable-but-write-denied Git control paths under a workspace directory. */
export function discoverGitWriteDeniedPaths(workspaceDir: string): string[] {
  const targets = new Set<string>();
  let dotGit: string, stat: fs.Stats;
  try {
    const canonical = canonicalExecutionPath(workspaceDir);
    dotGit = path.join(canonical, ".git");
    stat = fs.lstatSync(dotGit);
  } catch { return []; }
  if (stat.isDirectory()) collectGitDirWriteDeniedTargets(dotGit, targets);
  else if (stat.isFile()) {
    targets.add(dotGit);
    try {
      const match = fs.readFileSync(dotGit, "utf8").match(/^\s*gitdir:\s*(.+?)\s*$/m);
      if (match?.[1]) {
        const gitDir = canonicalExecutionPath(path.resolve(path.dirname(dotGit), match[1]));
        collectGitDirWriteDeniedTargets(gitDir, targets);
        const commonFile = path.join(gitDir, "commondir");
        if (fs.existsSync(commonFile) && fs.lstatSync(commonFile).isFile()) {
          const rel = fs.readFileSync(commonFile, "utf8").trim();
          if (rel) collectGitDirWriteDeniedTargets(canonicalExecutionPath(path.resolve(gitDir, rel)), targets);
        }
      }
    } catch { /* keep .git pointer file write-denied */ }
  }
  return [...targets];
}

function isExecutableRuntimeReadOnlyDir(
  candidate: string, protectedEntry: string, executable: string, writableSet: ReadonlySet<string>, homePaths: CanonicalHomePaths,
): boolean {
  return !writableSet.has(candidate)
    && !isCanonicalApplicationPrivatePath(protectedEntry, homePaths)
    && candidate !== protectedEntry
    && inside(executable, candidate)
    && inside(candidate, protectedEntry);
}

function validateSandboxPolicy(options: {
  visiblePaths: readonly string[]; writablePaths?: readonly string[]; protectedPaths: readonly string[]; writeDeniedPaths: readonly string[];
  executable: string; scopedRoots: readonly string[]; network?: WorkerNetworkPolicy; homePaths: CanonicalHomePaths;
}): void {
  normalizedPorts(options.network?.localConnectPorts);
  normalizedPorts(options.network?.localListenPorts);
  quoted(options.executable);
  const writableSet = new Set(options.writablePaths ?? options.visiblePaths);
  for (const entry of options.writeDeniedPaths) quoted(entry);
  for (const workspace of options.visiblePaths) {
    quoted(workspace);
    if (isCanonicalApplicationPrivatePath(workspace, options.homePaths)) throw new Error("Worker workspace overlaps protected application data");
    if (workspace === path.parse(workspace).root || workspace === options.homePaths.home) {
      throw new Error("Worker workspace must be a project directory, not the filesystem or home root");
    }
    if (options.protectedPaths.some((entry) =>
      inside(workspace, entry) &&
      !isExecutableRuntimeReadOnlyDir(workspace, entry, options.executable, writableSet, options.homePaths) &&
      (isCanonicalApplicationPrivatePath(entry, options.homePaths) ||
        !options.scopedRoots.some((root) => root !== entry && inside(root, entry) && inside(workspace, root))),
    )) throw new Error("Worker workspace overlaps protected Hub data");
  }
}

function collectAncestors(paths: readonly string[], predicate?: (ancestor: string) => boolean): Set<string> {
  const result = new Set<string>();
  for (const entry of paths) {
    for (let anc = path.dirname(entry); anc !== path.dirname(anc); anc = path.dirname(anc)) {
      if (!predicate || predicate(anc)) result.add(anc);
    }
  }
  return result;
}

export function managedWriteProtectionAvailable(): boolean {
  return process.platform === "darwin" ? fs.existsSync("/usr/bin/sandbox-exec")
    : process.platform === "linux" && linuxSandboxAvailable();
}

// Check at execution time so a managed host can still start, inspect its
// status and discuss/export proposals when isolation is unavailable.
export function requireManagedWriteProtection(): void {
  if (!managedWriteProtectionAvailable()) {
    throw new Error("本机无法隔离 Kulo 程序和设置的写入，未执行。仍可讨论和导出修改建议。");
  }
}

// Apply the same OS write boundary to direct tools, delegates and their
// children. Keep trusted reads and ordinary project work available.
export function protectAgentWrites(command: readonly string[], paths: readonly string[] = []): readonly string[] {
  if (!paths.length || !managedWriteProtectionAvailable()) return command;
  const managed = uniqueCanon(nativeProtectedPaths(paths));
  const roots = managed.filter(p => !managed.some(other => p !== other && inside(p, other)));
  if (process.platform === "linux") return linuxManagedCommand(command, roots);
  const profile = [
    "(version 1)", "(allow default)",
    ...roots.map(p => `(deny file-write* (subpath ${quoted(p)}))`),
    ...[...collectAncestors(roots)].map(p => `(deny file-write-unlink (literal ${quoted(p)}))`),
  ].join("\n");
  return ["/usr/bin/sandbox-exec", "-p", profile, ...command];
}

function seatbeltCommonTail(
  homePaths: CanonicalHomePaths,
  protectedAncestors: ReadonlySet<string>,
  sandboxIdentity?: { marker: string; negative: string },
  offline = false,
): string[] {
  return [
    ...(process.platform === "darwin" ? [
      `(deny file-read* file-write* ${applicationContainerFilter(homePaths)})`,
      '(deny file-read* file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/0/com[.]apple[.]notificationcenter(/|$)"))',
    ] : []),
    ...[...protectedAncestors].map((entry) => `(deny file-write-unlink (literal ${quoted(entry)}))`),
    '(deny file-read* file-write* (subpath "/System/Volumes/Data"))',
    ...(offline ? ["(deny network-outbound (remote ip))", '(allow network-outbound (remote ip "localhost:*"))'] : []),
    '(deny network-outbound (remote unix-socket (regex #"^/private/tmp/com[.]apple[.]launchd[.][^/]+/Listeners$")))',
    '(deny mach-lookup (global-name-regex #"^kulo[.](worker|customization|unowned)[.]"))',
    ...(sandboxIdentity ? [
      `(allow mach-lookup (global-name ${quoted(sandboxIdentity.marker)}))`,
      `(deny mach-lookup (global-name ${quoted(sandboxIdentity.negative)}))`,
    ] : []),
  ];
}

/** The profile covers the daemon's file operations as well as every child command. */
export function buildWorkerSandboxProfile(options: {
  writablePaths: readonly string[]; readOnlyPaths?: readonly string[]; executable: string;
  protectedPaths: readonly string[]; writeDeniedPaths?: readonly string[];
  workspaceRoot?: string; managedScratchRoot?: string; network?: WorkerNetworkPolicy;
  sandboxIdentity?: { marker: string; negative: string };
}): string {
  const homePaths = getCanonicalHomePaths();
  const writablePaths = uniqueCanon(options.writablePaths);
  const readOnlyPaths = uniqueCanon(options.readOnlyPaths ?? []);
  const visiblePaths = [...new Set([...writablePaths, ...readOnlyPaths])];
  const protectedPaths = resolveProtected(homePaths, options.protectedPaths);
  const writeDeniedPaths = uniqueCanon(nativeProtectedPaths(options.writeDeniedPaths ?? []));
  const scopedRoots = [options.workspaceRoot, options.managedScratchRoot].filter((r): r is string => Boolean(r)).map(canonicalExecutionPath);
  const executable = canonicalExecutionPath(options.executable);
  const writableSet = new Set(writablePaths);
  validateSandboxPolicy({ visiblePaths, writablePaths, protectedPaths, writeDeniedPaths, executable, scopedRoots, network: options.network, homePaths });

  const protectedAncestors = collectAncestors([...protectedPaths, ...writeDeniedPaths], (anc) => visiblePaths.some((r) => inside(anc, r)));
  const ancestorList = ["/", ...collectAncestors([...visiblePaths, executable])];
  return [
    ...SEATBELT_HEADER,
    "(deny signal)", "(allow signal (target same-sandbox))",
    ...SEATBELT_PROC_INFO,
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$") (subpath "/dev/fd"))',
    '(allow file-write-data (literal "/private/var/tmp"))',
    '(allow file-write-create (require-all (regex #"^/private/var/tmp/sh-thd-[0-9]+$") (vnode-type REGULAR-FILE)))',
    '(allow file-write-data file-write-unlink (regex #"^/private/var/tmp/sh-thd-[0-9]+$"))',
    ...writablePaths.map((e) => `(allow file-read* file-write* (subpath ${quoted(e)}))`),
    ...readOnlyPaths.map((e) => `(allow file-read* (subpath ${quoted(e)}))`),
    ...protectedPaths.flatMap((entry) => {
      const eligible = scopedRoots.length === 0 || isCanonicalApplicationPrivatePath(entry, homePaths)
        ? [] : scopedRoots.filter((root) => root !== entry && inside(root, entry));
      const notSub = (paths: readonly string[]) =>
        eligible.length ? paths.filter((p) => eligible.some((r) => inside(p, r))).map((p) => `(require-not (subpath ${quoted(p)}))`) : [];
      const execRoSub = readOnlyPaths
        .filter((p) => isExecutableRuntimeReadOnlyDir(p, entry, executable, writableSet, homePaths))
        .map((p) => `(require-not (subpath ${quoted(p)}))`);
      const taskEx = notSub(writablePaths);
      const readEx = [
        ...taskEx, ...notSub(readOnlyPaths), ...execRoSub,
        ...ancestorList.filter((anc) => inside(anc, entry)).map((anc) => `(require-not (literal ${quoted(anc)}))`),
        ...(inside(executable, entry) ? [`(require-not (literal ${quoted(executable)}))`] : []),
      ];
      const filter = (ex: string[]) => (ex.length ? `(require-all (subpath ${quoted(entry)}) ${ex.join(" ")})` : `(subpath ${quoted(entry)})`);
      return [`(deny file-read* ${filter(readEx)})`, `(deny file-write* ${filter(taskEx)})`];
    }),
    ...writeDeniedPaths.map((e) => `(deny file-write* (subpath ${quoted(e)}))`),
    // Directory readers need metadata to enumerate siblings. Deny dotenv contents and all writes.
    ...visiblePaths.map((e) => `(deny file-read-data file-write* (require-all (subpath ${quoted(e)}) (regex #"/[.]env([.][^/]*)?(/|$)")))`),
    ...seatbeltCommonTail(homePaths, protectedAncestors, options.sandboxIdentity, Boolean(options.network?.offline)),
  ].join("\n");
}

const HOST_MAINTENANCE_WRITE_DENIED_SUBPATHS = ["Library/LaunchAgents"] as const;
const HOST_MAINTENANCE_WRITE_DENIED_FILES = [
  ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".bashrc", ".bash_profile", ".profile",
] as const;

/** Credential-isolated Seatbelt profile for user-approved host maintenance. */
export function buildHostMaintenanceSandboxProfile(options: {
  protectedPaths: readonly string[]; sandboxIdentity?: { marker: string; negative: string };
}): string {
  const homePaths = getCanonicalHomePaths();
  const protectedPaths = resolveProtected(homePaths, options.protectedPaths);
  const deniedDirs = HOST_MAINTENANCE_WRITE_DENIED_SUBPATHS.map((rel) => canonicalExecutionPath(path.join(homePaths.home, rel)));
  const deniedFiles = HOST_MAINTENANCE_WRITE_DENIED_FILES.map((rel) => canonicalExecutionPath(path.join(homePaths.home, rel)));
  return [
    ...SEATBELT_HEADER, ...SEATBELT_PROC_INFO,
    ...protectedPaths.map((e) => `(deny file-read* file-write* (subpath ${quoted(e)}))`),
    ...deniedDirs.map((e) => `(deny file-write* (subpath ${quoted(e)}))`),
    ...deniedFiles.map((e) => `(deny file-write* (literal ${quoted(e)}))`),
    ...seatbeltCommonTail(homePaths, collectAncestors(protectedPaths), options.sandboxIdentity),
  ].join("\n");
}

export function createWorkerSandbox(options: WorkerSandboxOptions): WorkerSandbox {
  if ((process.platform === "darwin" && !fs.existsSync("/usr/bin/sandbox-exec")) || (process.platform === "linux" && !linuxSandboxAvailable()) || !["darwin", "linux", "win32"].includes(process.platform)) {
    throw new Error("Worker execution requires a configured native OS isolation backend; unrestricted host execution is disabled.");
  }
  const homePaths = getCanonicalHomePaths();
  const workspaceDir = canonicalExecutionPath(options.workspaceDir);
  const scratchDir = options.scratchDir ? canonicalExecutionPath(options.scratchDir) : undefined;
  const extraProtected = nativeProtectedPaths(options.protectedPaths ?? []).map(canonicalExecutionPath);
  if (process.platform === "darwin") extraProtected.push(canonicalExecutionPath(path.join(workspaceDir, ".env")));
  const canonicalProtected = [...new Set([...homePaths.defaultProtected, ...extraProtected])];
  const writeDeniedPaths = uniqueCanon(nativeProtectedPaths([...discoverGitWriteDeniedPaths(workspaceDir), ...(options.writeDeniedPaths ?? [])]));
  if (process.platform === "darwin" && !fs.existsSync(path.join(workspaceDir, ".git"))) {
    writeDeniedPaths.push(path.join(workspaceDir, ".git/hooks"));
  }
  const runtimePaths = uniqueCanon(options.runtimePaths ?? []);
  for (const dir of runtimePaths) {
    if (dir === path.parse(dir).root || dir === homePaths.home || canonicalProtected.some((e) => inside(dir, e))) {
      throw new Error("Agent runtime code cannot expose private account or application directories");
    }
  }
  const executable = canonicalExecutionPath(localDaemon());
  const projectWritable = options.readOnly ? [] : [workspaceDir];
  const projectReadOnly = [...(options.readOnly ? [workspaceDir] : []), ...runtimePaths];
  const workspaceRoot = options.workspaceRoot ? canonicalExecutionPath(options.workspaceRoot) : undefined;
  const managedScratchRoot = options.managedScratchRoot ? canonicalExecutionPath(options.managedScratchRoot) : undefined;
  const scopedRoots = [workspaceRoot, managedScratchRoot].filter((r): r is string => Boolean(r));
  validateSandboxPolicy({
    visiblePaths: [...new Set([...projectWritable, ...(scratchDir ? [scratchDir] : []), ...projectReadOnly])],
    protectedPaths: canonicalProtected, writeDeniedPaths, executable, scopedRoots, network: options.network, homePaths,
  });

  fs.mkdirSync(workspaceDir, { recursive: true });
  if (scratchDir) fs.mkdirSync(scratchDir, { recursive: true });
  const temporaryDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kulo-worker-")));
  const controlRoot = options.controlRoot ?? os.tmpdir();
  fs.mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
  const controlDir = fs.realpathSync(fs.mkdtempSync(path.join(controlRoot, "kulo-worker-control-")));
  fs.chmodSync(controlDir, 0o700);
  fs.writeFileSync(path.join(controlDir, "owner.json"), JSON.stringify({
    ownerPid: process.pid, ownerIdentity: processFingerprint(process.pid), workspaceDir, scratchDir,
    projectId: options.projectId, ...(options.executionKey ? { executionKey: options.executionKey } : {}),
    temporaryDir, cleanupModel: process.platform === "darwin" ? "macos-seatbelt" : "os-container",
  }), { mode: 0o600 });
  const homeDir = path.join(temporaryDir, "home"), tempDir = path.join(temporaryDir, "tmp");
  fs.mkdirSync(homeDir); fs.mkdirSync(tempDir);
  const port = allocateWorkerPort();
  let innerCommand: readonly string[] | undefined;
  const releaseResources = () => { allocatedPorts.delete(port); fs.rmSync(temporaryDir, { recursive: true, force: true }); fs.rmSync(controlDir, { recursive: true, force: true }); };
  try {
    const sandboxIdentity = process.platform === "darwin" ? { marker: `kulo.worker.${randomBytes(24).toString("hex")}`, negative: `kulo.unowned.${randomBytes(24).toString("hex")}` } : undefined;
    const sandboxCleanup = sandboxIdentity ? createMacSandboxCleanupCommand(controlDir, sandboxIdentity.marker, sandboxIdentity.negative) : undefined;
    const network: WorkerNetworkPolicy = { localConnectPorts: [...(options.network?.localConnectPorts ?? []), port], localListenPorts: [...(options.network?.localListenPorts ?? []), port], ...(options.network?.offline ? { offline: true } : {}) };
    const allProtected = [...canonicalProtected, controlDir];
    // Git's default templates copy sample hooks into a write-denied directory.
    // Keep this empty directory readable, but deny replacement and chmod too.
    const gitTemplate = path.join(temporaryDir, "git-template");
    if (process.platform === "darwin") {
      fs.mkdirSync(gitTemplate, { mode: 0o500 });
      writeDeniedPaths.push(gitTemplate);
    }
    const profile = buildWorkerSandboxProfile({
      writablePaths: [...projectWritable, ...(scratchDir ? [scratchDir] : []), temporaryDir], readOnlyPaths: projectReadOnly,
      executable, protectedPaths: [...extraProtected, controlDir], writeDeniedPaths, workspaceRoot, managedScratchRoot, network, sandboxIdentity,
    });
    if (process.platform === "win32") {
      const caps = workerIsolationCapabilities(), hasWfp = caps.includes("worker-wfp-network");
      if ((options.network?.offline || options.network?.localConnectPorts?.length) && !hasWfp) throw new Error("Strict network isolation on Windows requires WFP setup; initialize Windows WFP sandbox or target another isolated device.");
      if (!hasWfp && !caps.includes("worker-isolation-basic")) throw new Error("Worker execution requires a configured native OS isolation backend; unrestricted host execution is disabled.");
      const networkBackend = hasWfp ? "wfp" : "basic";
      innerCommand = createWindowsSandboxCommand({ ...options, workspaceDir, temporaryDir, executable, protectedPaths: allProtected, writeDeniedPaths, port, networkBackend, network: networkBackend === "basic" ? {} : network });
    } else if (process.platform === "linux") {
      innerCommand = createLinuxSandboxCommand({ ...options, workspaceDir, temporaryDir, controlDir, executable, protectedPaths: allProtected, writeDeniedPaths, port, network });
    } else {
      innerCommand = [
        "/usr/bin/env", "-i", `PATH=${buildWorkerExecutionPath(allProtected, os.homedir())}`, `HOME=${homeDir}`, `KULO_HOST_HOME=${os.homedir()}`,
        `TMPDIR=${tempDir}`, `GIT_TEMPLATE_DIR=${gitTemplate}`, `PORT=${port}`, "LANG=en_US.UTF-8", "SHELL=/bin/bash",
        ...(network.offline ? [] : workerProxyEnvironment()), "/usr/bin/sandbox-exec", "-p", profile, executable,
      ];
    }
    let cleanupPromise: Promise<boolean> | undefined;
    const cleanup = () => (cleanupPromise ??= cleanSupervisedExecution(controlDir).then((pending) => {
      if (!pending) { if (process.platform === "win32") cleanupWindowsSandboxCommand(innerCommand!); releaseResources(); }
      else cleanupPromise = undefined;
      return pending;
    }).catch((err: unknown) => { cleanupPromise = undefined; throw err; }));
    return {
      workspaceDir, temporaryDir, controlDir, port, command: supervisedCommand(innerCommand, controlDir, sandboxCleanup), cleanup,
      close: () => { void cleanup().catch((err: unknown) => console.error("[KuloEnv:cleanup]", err instanceof Error ? err.message : "Worker cleanup failed")); },
    };
  } catch (error) {
    releaseResources();
    if (process.platform === "win32" && innerCommand) cleanupWindowsSandboxCommand(innerCommand);
    throw error;
  }
}

export const hasWorkerBasicOrFullIsolation = (caps: readonly string[]): boolean =>
  !caps.includes("worker-isolation-unavailable") && (caps.includes("worker-isolation") || caps.includes("worker-isolation-basic"));

export const hasWorkerStrictNetworkIsolation = (caps: readonly string[]): boolean =>
  !caps.includes("worker-isolation-unavailable") && caps.includes("worker-isolation");

function probeWindowsSandboxCommand(command: readonly string[]): boolean {
  let ready = false;
  try {
    const res = spawnSync(command[0]!, command.slice(1), { encoding: "utf8", timeout: 15_000, windowsHide: true });
    ready = !res.error && res.status === 0;
  } finally {
    try { cleanupWindowsSandboxCommand(command); } catch { ready = false; }
  }
  return ready;
}

export function workerIsolationCapabilities(): string[] {
  if (process.platform === "darwin") return fs.existsSync("/usr/bin/sandbox-exec") && macSandboxCleanupAvailable() ? ["worker-isolation"] : ["worker-isolation-unavailable"];
  if (process.platform === "linux") return linuxSandboxAvailable() ? ["worker-isolation", "worker-http-network"] : ["worker-isolation-unavailable"];
  if (process.platform === "win32") {
    if (windowsIsolationCapabilities) return [...windowsIsolationCapabilities];
    windowsIsolationCapabilities = probeWindowsSandboxCommand(createWindowsSandboxSetupCommand())
      ? ["worker-isolation", "worker-wfp-network"]
      : probeWindowsSandboxCommand(createWindowsBasicSandboxSetupCommand())
        ? ["worker-isolation-basic", "worker-wfp-setup-required"]
        : ["worker-isolation-unavailable", "worker-wfp-setup-required"];
    return [...windowsIsolationCapabilities];
  }
  return ["worker-isolation-unavailable"];
}
