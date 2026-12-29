import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { LocalExecutionEnv, RemoteExecutionEnv, localDaemon, type LocalExecutionEnvOptions, type RemoteExecutionEnvOptions } from "@earendil-works/pi-env";
import { canonicalExecutionPath, protectAgentWrites, type WorkerSandbox } from "./isolation.js";
import { ensurePrivateDir, isWithinCanonicalDir, safeChmodSync } from "./platform-fs.js";
import { errMsg, omitUndefined } from "./rpc-channel.js";
import { cleanSupervisedExecution, processFingerprint, supervisedCommand, type SupervisorEnvPolicy } from "./worker-supervisor.js";

export const KULO_INTERNAL_SECRET_ENV_RE =
  /^(?:KULO_APNS_PROXY_URL$|KULO_.*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|PEER.*CONFIG))/i;

export const DEVICE_CONNECTIONS_FILE = "device-connections.json";
export const KULO_CORE_STATE_SENSITIVE_NAMES: readonly string[] = [
  ...["kulo", "memory", "assistant", "health", "conversation-history", "authorized-history", "tool-archive"]
    .flatMap((n) => [`${n}.sqlite`, `${n}.sqlite-wal`, `${n}.sqlite-shm`, `${n}.sqlite-journal`]),
  "memory.sqlite.failover-paused", "memory.sqlite.redaction-pending", "health.sqlite.failover-paused", "health.sqlite.redaction-pending", "apns-config.json", "apns-devices.json",
  "push-relay.json", "push-channels.json", "push-privacy-state.json", "apns-runtime-state.json",
  "cache/apns-runtime-state.json", "cache/push-runtime-state.json", "cache/health-import",
  "credentials.json", "connection-vault.json", "devices.json", "connections.json", DEVICE_CONNECTIONS_FILE, "runtime-token", "vault-envelope.enc", ".secure",
];

const SENTINEL_START = "__KULO_PATH_START__", SENTINEL_END = "__KULO_PATH_END__";
const SYSTEM_STUBS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
const SAFE_MCP_EXACT = new Set((
  "HOME KULO_HOST_HOME USER LOGNAME SHELL LANG TERM TMPDIR TEMP TMP PATH PATHEXT SSH_AUTH_SOCK DOCKER_HOST DOCKER_CONTEXT " +
  "DOCKER_CERT_PATH DOCKER_TLS_VERIFY HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR " +
  "REQUESTS_CA_BUNDLE CURL_CA_BUNDLE GOPATH GOROOT CARGO_HOME RUSTUP_HOME PYENV_ROOT NVM_DIR FNM_DIR PNPM_HOME VOLTA_HOME " +
  "VIRTUAL_ENV SYSTEMROOT WINDIR COMSPEC APPDATA LOCALAPPDATA USERPROFILE PROGRAMFILES PROGRAMFILES(X86) DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS"
).split(" "));
const SAFE_MCP_PREFIX = /^(?:LC_|XDG_|UV_|CONDA_)/i;
const POSIX_HOME_TOOLS = [
  ".local/bin", ".bun/bin", ".cargo/bin", ".volta/bin", ".npm-global/bin", "Library/pnpm", ".local/share/pnpm",
  ".asdf/shims", ".local/share/mise/shims", ".nodenv/shims", ".pyenv/shims", ".proto/shims", "go/bin",
  ".grok/bin", ".opencode/bin", ".cursor/bin", ".kiro/bin", ".gemini/antigravity/bin",
  ".gemini/antigravity-cli/bin", "Library/Application Support/Antigravity/bin",
];

let cachedLoginShellPath: string[] | undefined;
let loginShellPathPromise: Promise<string[]> | undefined;

export const isValidAbsolutePathSegment = (seg: string): boolean =>
  seg.length > 0 && path.isAbsolute(seg) && !/[\x00-\x1f\x7f]/.test(seg);

function dedupeValidPaths(dirs: Iterable<string>, ci = false): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of dirs) {
    const seg = raw.trim();
    if (!isValidAbsolutePathSegment(seg)) continue;
    const key = ci ? seg.toLowerCase() : seg;
    if (!seen.has(key)) { seen.add(key); out.push(seg); }
  }
  return out;
}

export function parseLoginShellPathOutput(stdout: string, delimiter = path.delimiter): string[] {
  const s = stdout.lastIndexOf(SENTINEL_START), e = s >= 0 ? stdout.indexOf(SENTINEL_END, s + SENTINEL_START.length) : -1;
  return e < 0 ? [] : dedupeValidPaths(stdout.slice(s + SENTINEL_START.length, e).split(delimiter));
}

export async function resolveLoginShellPath(options?: { shell?: string; timeoutMs?: number }): Promise<string[]> {
  if (process.platform === "win32") return [];
  const shell = options?.shell ?? (process.env.SHELL && path.isAbsolute(process.env.SHELL)
    ? process.env.SHELL : fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh");
  return new Promise<string[]>((resolve) => {
    let stdout = "", settled = false;
    const finish = (p: string[]) => { if (!settled) { settled = true; clearTimeout(timer); resolve(p); } };
    const child = spawn(shell, ["-lc", `printf '%s%s%s' '${SENTINEL_START}' "$PATH" '${SENTINEL_END}'`], {
      env: { HOME: os.homedir(), USER: process.env.USER ?? "", TERM: "dumb", PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    const killSafe = () => { try { child.kill(); } catch { /* ignore */ } };
    const timer = setTimeout(() => { killSafe(); finish([]); }, options?.timeoutMs ?? 2500).unref();
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
      if (stdout.length > 64_000) { killSafe(); finish(parseLoginShellPathOutput(stdout)); }
    });
    child.once("error", () => finish([]));
    child.once("exit", (code) => finish(code === 0 ? parseLoginShellPathOutput(stdout) : []));
  });
}

export function primeLoginShellPath(): Promise<string[]> {
  if (cachedLoginShellPath !== undefined) return Promise.resolve(cachedLoginShellPath);
  if (process.platform === "win32" || process.env.KULO_DISABLE_LOGIN_SHELL_PATH === "1" || process.env.VITEST) {
    return Promise.resolve((cachedLoginShellPath = []));
  }
  return (loginShellPathPromise ??= resolveLoginShellPath().then(
    (p) => (cachedLoginShellPath = p), () => (cachedLoginShellPath = []),
  ));
}

function listVersionedDirs(parent: string, suffix: string[]): string[] {
  try {
    return fs.readdirSync(parent).sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }))
      .map((e) => path.join(parent, e, ...suffix)).filter((d) => isValidAbsolutePathSegment(d) && fs.existsSync(d));
  } catch { return []; }
}

function wellKnownUserToolDirs(): string[] {
  const home = os.homedir();
  const list = process.platform === "win32"
    ? [".local/bin", ".bun/bin", ".cargo/bin", "AppData/Local/pnpm"].map((r) => path.join(home, r))
    : [
        "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin",
        ...POSIX_HOME_TOOLS.map((r) => path.join(home, r)),
        ...listVersionedDirs(path.join(home, ".nvm/versions/node"), ["bin"]),
        ...["Library/Application Support/fnm/node-versions", ".fnm/node-versions", ".local/share/fnm/node-versions"]
          .flatMap((r) => listVersionedDirs(path.join(home, r), ["installation", "bin"])),
      ];
  return list.filter((d) => isValidAbsolutePathSegment(d) && fs.existsSync(d));
}

export function augmentedNativePath(
  basePath = process.env.PATH ?? "", loginShellDirs: readonly string[] = cachedLoginShellPath ?? [],
): string {
  const nonStub: string[] = [], stubs: string[] = [];
  for (const raw of basePath.split(path.delimiter)) {
    const seg = raw.trim();
    if (isValidAbsolutePathSegment(seg)) (SYSTEM_STUBS.has(seg) ? stubs : nonStub).push(seg);
  }
  return dedupeValidPaths(
    [...loginShellDirs, ...nonStub, ...wellKnownUserToolDirs(), ...stubs],
    process.platform === "win32",
  ).join(path.delimiter);
}

const readEnv = (env: NodeJS.ProcessEnv, key: string, win32: boolean): string | undefined =>
  win32 ? Object.entries(env).find(([k, v]) => k.toUpperCase() === key.toUpperCase() && v !== undefined)?.[1] : env[key];
function setEnv(env: NodeJS.ProcessEnv, key: string, value: string, win32: boolean): void {
  if (win32) for (const k of Object.keys(env)) if (k.toUpperCase() === key.toUpperCase() && k !== key) delete env[k];
  env[key] = value;
}

export const isBlockedInternalEnvName = (name: string, blockedUpper?: ReadonlySet<string>): boolean =>
  KULO_INTERNAL_SECRET_ENV_RE.test(name) || Boolean(blockedUpper?.has(name.toUpperCase()));

export function stripBlockedEnv(
  env: NodeJS.ProcessEnv, blockedEnvNames?: Iterable<string>, platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const blocked = new Set([...(blockedEnvNames ?? [])].map((n) => n.trim().toUpperCase()).filter(Boolean));
  const win32 = platform === "win32", result: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !isBlockedInternalEnvName(k, blocked)) setEnv(result, k, v, win32);
  }
  return result;
}

export interface BuildTrustedHostEnvOptions {
  sourceEnv?: NodeJS.ProcessEnv; extraEnv?: Record<string, string | undefined>; blockedEnvNames?: Iterable<string>;
  nonInteractiveSudo?: boolean; loginShellDirs?: readonly string[]; platform?: NodeJS.Platform; homeDir?: string; tmpDir?: string;
}

function composeEnv(opts: BuildTrustedHostEnvOptions & { mode: "trusted" | "mcp" }): Record<string, string> {
  const platform = opts.platform ?? process.platform, win32 = platform === "win32", source = opts.sourceEnv ?? process.env;
  const stripSsh = opts.mode === "trusted" && Boolean(readEnv(source, "KULO_DESKTOP_DATA_DIR", win32));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || (opts.mode === "mcp" && !SAFE_MCP_EXACT.has(k.toUpperCase()) && !SAFE_MCP_PREFIX.test(k))) continue;
    if (!stripSsh || !/^(?:SSH_CLIENT|SSH_CONNECTION|SSH_TTY)$/i.test(k)) setEnv(env, k, v, win32);
  }
  const ref = opts.mode === "trusted" ? env : source;
  const home = opts.homeDir || readEnv(ref, "HOME", win32) || os.homedir(), tmp = opts.tmpDir || readEnv(ref, "TMPDIR", win32) || os.tmpdir();
  setEnv(env, "HOME", home, win32); setEnv(env, "KULO_HOST_HOME", home, win32); setEnv(env, "TMPDIR", tmp, win32);
  if (!readEnv(env, "LANG", win32)) setEnv(env, "LANG", "en_US.UTF-8", win32);
  setEnv(env, win32 ? "Path" : "PATH", augmentedNativePath(readEnv(ref, "PATH", win32) ?? "", opts.loginShellDirs ?? cachedLoginShellPath ?? []), win32);
  if (opts.mode === "trusted") {
    if (!win32) {
      env.SHELL ||= fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
      if (!env.USER) { try { env.USER = os.userInfo().username; } catch { /* ignore */ } }
      if (opts.nonInteractiveSudo) env.SUDO_ASKPASS ||= "/usr/bin/false";
    } else { if (!readEnv(env, "TEMP", true)) setEnv(env, "TEMP", tmp, true); if (!readEnv(env, "TMP", true)) setEnv(env, "TMP", tmp, true); }
  }
  for (const [k, v] of Object.entries(opts.extraEnv ?? {})) if (v !== undefined) setEnv(env, k, v, win32);
  return stripBlockedEnv(env, opts.blockedEnvNames, platform);
}

export const buildTrustedHostEnv = (options?: BuildTrustedHostEnvOptions): Record<string, string> => composeEnv({ ...options, mode: "trusted" });
export const buildSafeMcpDiscoveryEnv = (options?: {
  sourceEnv?: NodeJS.ProcessEnv; extraEnv?: Record<string, string | undefined>; blockedEnvNames?: Iterable<string>; platform?: NodeJS.Platform;
}): Record<string, string> => composeEnv({ ...options, mode: "mcp" });

export class TrustedLocalExecutionEnv extends LocalExecutionEnv {
  readonly #getBlocked?: () => Iterable<string>;
  readonly #nonInteractiveSudo: boolean;
  constructor(options: LocalExecutionEnvOptions & { getBlockedEnvNames?: () => Iterable<string>; nonInteractiveSudo?: boolean }) {
    super(options); this.#getBlocked = options.getBlockedEnvNames; this.#nonInteractiveSudo = options.nonInteractiveSudo !== false;
  }
  override exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    const blocked = this.#getBlocked?.();
    const env = options?.inheritEnv === false ? stripBlockedEnv(options.env ?? {}, blocked)
      : buildTrustedHostEnv({ sourceEnv: process.env, extraEnv: options?.env, blockedEnvNames: blocked, nonInteractiveSudo: this.#nonInteractiveSudo });
    return super.exec(command, { ...options, inheritEnv: false, env }, context);
  }
}

// The supervisor filters inherited variables at launch. Values supplied on
// individual tool calls arrive later, over the daemon connection.
export class TrustedDaemonExecutionEnv extends RemoteExecutionEnv {
  constructor(options: RemoteExecutionEnvOptions, private blocked: () => Iterable<string>) { super(options); }
  override exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context) {
    const filtered = options?.env ? { ...options, env: stripBlockedEnv(options.env, this.blocked()) } : options;
    return super.exec(command, filtered, context);
  }
}

export function buildCoreStateProtectedPaths(opts: {
  stateDir?: string; identityDir?: string; extraProtectedPaths?: readonly string[]; controlDirs?: readonly string[];
}): string[] {
  const out = new Set<string>();
  const add = (v?: string) => { if (v?.trim()) try { out.add(canonicalExecutionPath(v)); } catch { out.add(path.resolve(v)); } };
  if (opts.stateDir?.trim()) for (const n of KULO_CORE_STATE_SENSITIVE_NAMES) add(path.join(opts.stateDir.trim(), n));
  for (const v of [opts.identityDir, ...(opts.extraProtectedPaths ?? []), ...(opts.controlDirs ?? [])]) add(v);
  return [...out];
}

export interface TrustedWorkerSessionOptions {
  workspaceDir: string; scratchDir?: string; projectId?: string; executionKey?: string;
  controlRoot: string; coreProtectedPaths?: readonly string[]; blockedEnvNames?: Iterable<string>;
}

export function createTrustedWorkerSession(options: TrustedWorkerSessionOptions): WorkerSandbox {
  const workspaceDir = canonicalExecutionPath(options.workspaceDir), controlRoot = canonicalExecutionPath(options.controlRoot);
  if (path.parse(workspaceDir).root === workspaceDir) throw new Error("Refusing to run trusted Worker directly at filesystem root");
  ensurePrivateDir(controlRoot);
  if (isWithinCanonicalDir(workspaceDir, controlRoot)) throw new Error("Refusing to run trusted Worker inside Kulo control directory");
  for (const core of options.coreProtectedPaths ?? []) {
    try {
      if (isWithinCanonicalDir(workspaceDir, canonicalExecutionPath(core))) {
        throw new Error(`Refusing to run trusted Worker inside protected Kulo core state path '${core}'`);
      }
    } catch (err) { if (err instanceof Error && err.message.startsWith("Refusing to run trusted Worker")) throw err; }
  }
  fs.mkdirSync(workspaceDir, { recursive: true });
  const scratchDir = options.scratchDir ? canonicalExecutionPath(options.scratchDir) : undefined;
  if (scratchDir) fs.mkdirSync(scratchDir, { recursive: true });

  const controlDir = fs.mkdtempSync(path.join(controlRoot, "kulo-worker-control-"));
  try { safeChmodSync(controlDir, 0o700); } catch { /* ignore */ }
  fs.writeFileSync(path.join(controlDir, "owner.json"), JSON.stringify(omitUndefined({
    ownerPid: process.pid, ownerIdentity: processFingerprint(process.pid), workspaceDir, scratchDir,
    projectId: options.projectId, executionKey: options.executionKey, temporaryDir: controlDir,
    cleanupModel: process.platform === "win32" ? "windows-job" : "process-group",
  })), { mode: 0o600 });

  const envPolicy: SupervisorEnvPolicy = {
    mode: "trusted", blockedEnvNames: ["KULO_APNS_PROXY_URL", ...(options.blockedEnvNames ?? [])],
    extraPath: augmentedNativePath(process.env.PATH ?? "", cachedLoginShellPath ?? []),
    nonInteractiveSudo: true, stripDesktopSsh: Boolean(process.env.KULO_DESKTOP_DATA_DIR), realHome: os.homedir(), realTmpDir: os.tmpdir(),
  };
  const daemon = protectAgentWrites([localDaemon()], [...(options.coreProtectedPaths ?? []), controlRoot]);
  const command = supervisedCommand(daemon, controlDir, undefined, { envPolicy, windowsJobObject: process.platform === "win32" });
  let cleanupPromise: Promise<boolean> | undefined;
  const cleanup = () => (cleanupPromise ??= cleanSupervisedExecution(controlDir).then((pending) => {
    if (!pending) fs.rmSync(controlDir, { recursive: true, force: true });
    return pending;
  }).catch((err: unknown) => { cleanupPromise = undefined; throw err; }));
  return {
    workspaceDir, temporaryDir: controlDir, controlDir, port: 0, command, cleanup,
    close: () => { void cleanup().catch((e: unknown) => console.error("[KuloEnv:trusted-cleanup]", errMsg(e, "Trusted Worker cleanup failed"))); },
  };
}
