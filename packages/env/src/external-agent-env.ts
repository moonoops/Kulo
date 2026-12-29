import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { isBlockedCustomAcpExecutableName, isBundledClaudeSdkExecutable, type ExecutionTrustMode, type ExternalAgentKind } from "@kulo/protocol";
import { ACP_FLAVORS, acpReadableSkillSubdirs, getAcpFlavor, isSensitiveCredentialFilename } from "./external-agent-acp.js";
import { CTRL_RE, nativeAgentPipe, type ExternalAgentPipeFactory } from "./external-agent-rpc.js";
import { canonicalDefaultProtectedPaths, canonicalExecutionPath as canon, isApplicationPrivatePath, protectAgentWrites } from "./isolation.js";
import { isWithinCanonicalDir as within } from "./platform-fs.js";
import { resolveCrossPlatformSpawn } from "./platform-process.js";
import {
  augmentedNativePath, isValidAbsolutePathSegment, KULO_CORE_STATE_SENSITIVE_NAMES, KULO_INTERNAL_SECRET_ENV_RE, stripBlockedEnv,
} from "./trusted-execution.js";
import { cleanSupervisedExecution, processFingerprint, supervisedCommand } from "./worker-supervisor.js";

export interface NativeAgentEnvOptions {
  terminal?: boolean; trustMode?: ExecutionTrustMode; blockedEnvNames?: Iterable<string>;
}

const HOST_SECRETS = new Set((
  "DATABASE_URL POSTGRES_URL POSTGRES_PASSWORD MYSQL_PASSWORD MONGODB_URI REDIS_URL REDIS_PASSWORD " +
  "SUPABASE_SERVICE_ROLE_KEY SUPABASE_JWT_SECRET SLACK_BOT_TOKEN SLACK_SIGNING_SECRET SLACK_APP_TOKEN " +
  "DISCORD_BOT_TOKEN TELEGRAM_BOT_TOKEN NPM_TOKEN NODE_AUTH_TOKEN PYPI_API_TOKEN TWINE_PASSWORD " +
  "CARGO_REGISTRY_TOKEN SENTRY_AUTH_TOKEN VERCEL_TOKEN CLOUDFLARE_API_TOKEN NETLIFY_AUTH_TOKEN " +
  "DIGITALOCEAN_ACCESS_TOKEN FLY_API_TOKEN RENDER_API_KEY SENDGRID_API_KEY RESEND_API_KEY " +
  "TWILIO_AUTH_TOKEN MAILGUN_API_KEY"
).split(" "));
const STRIPE_RE = /^STRIPE_(?:SECRET_KEY|WEBHOOK_SECRET|API_KEY|RESTRICTED_KEY)$/i;
const LLM_KEYS = new Set((
  "ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_FOUNDRY_API_KEY CLAUDE_CODE_OAUTH_TOKEN " +
  "OPENAI_API_KEY OPENAI_ADMIN_KEY CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY " +
  "GOOGLE_GENERATIVE_AI_API_KEY XAI_API_KEY DEEPSEEK_API_KEY OPENROUTER_API_KEY KIRO_API_KEY " +
  "GROQ_API_KEY MISTRAL_API_KEY COHERE_API_KEY TOGETHER_API_KEY FIREWORKS_API_KEY " +
  "PERPLEXITY_API_KEY MOONSHOT_API_KEY KIMI_API_KEY DASHSCOPE_API_KEY ZHIPU_API_KEY " +
  "MINIMAX_API_KEY VOLCENGINE_API_KEY ARK_API_KEY"
).split(" "));
const MULTI_VENDOR = new Set<ExternalAgentKind>(["opencode", "cursor", "acp", "hermes", "openclaw", "pi"]);
const STALE_SSH = new Set(["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"]);
const truthy = (v?: string) => Boolean(v && /^(?:1|true|yes|on)$/i.test(v.trim()));

function allowedLlmKey(u: string, kind: ExternalAgentKind): boolean {
  if (kind === "claude-code") return u.startsWith("ANTHROPIC_") || u.startsWith("CLAUDE_");
  if (kind === "codex") return u.startsWith("OPENAI_") || u.startsWith("CODEX_");
  if (kind === "copilot") return u.startsWith("COPILOT_");
  if (kind === "gemini-cli" || kind === "antigravity") return u === "GEMINI_API_KEY" || u === "GOOGLE_API_KEY";
  return (getAcpFlavor(kind)?.approvedEnvKeys ?? []).some((k) => k.toUpperCase() === u);
}

/** Pure Layer-1 environment filter for native external agent processes. */
export function filterNativeAgentEnvironment(
  env: NodeJS.ProcessEnv, kind?: ExternalAgentKind, opts?: NativeAgentEnvOptions,
): NodeJS.ProcessEnv {
  const allowAws = (kind === "claude-code" && truthy(env.CLAUDE_CODE_USE_BEDROCK)) || kind === "kiro";
  const allowGcp = (kind === "claude-code" && truthy(env.CLAUDE_CODE_USE_VERTEX)) || kind === "gemini-cli" || kind === "antigravity";
  const trusted = opts?.trustMode === "trusted", terminal = opts?.terminal === true;
  const isolate = (!terminal || trusted) && kind !== undefined && !MULTI_VENDOR.has(kind);
  const stripSsh = Boolean(env.KULO_DESKTOP_DATA_DIR);
  const blocked = new Set(
    [...(opts?.blockedEnvNames ?? [])].filter((n) => typeof n === "string" && n.trim()).map((n) => n.trim().toUpperCase()),
  );
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const u = name.toUpperCase();
    if (KULO_INTERNAL_SECRET_ENV_RE.test(name) || blocked.has(u) || (stripSsh && STALE_SSH.has(u))) continue;
    if (!trusted) {
      if (HOST_SECRETS.has(u) || STRIPE_RE.test(name)) continue;
      if ((u === "AWS_SECRET_ACCESS_KEY" || u === "AWS_SESSION_TOKEN") && !allowAws) continue;
      if (u === "GOOGLE_APPLICATION_CREDENTIALS" && !allowGcp) continue;
    }
    if (LLM_KEYS.has(u) && ((!trusted && terminal) || (isolate && !allowedLlmKey(u, kind)))) continue;
    out[name] = value;
  }
  return out;
}

export const kindBinary: Partial<Record<ExternalAgentKind, string>> = {
  codex: "codex", "claude-code": "claude", pi: "pi",
  ...Object.fromEntries(Object.values(ACP_FLAVORS).filter((f): f is NonNullable<typeof f> => Boolean(f)).map((f) => [f.kind, f.binary])),
};

const SHIM_RELS = [".volta/bin", ".asdf/shims", ".local/share/mise/shims", ".nodenv/shims", ".pyenv/shims", ".proto/shims"];
const CODEX_APP_RELS = [
  "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "Codex.app/Contents/Resources/codex", "Codex.app/Contents/Resources/bin/codex",
];
const ACP_BLOCKED_MSG = "Custom ACP executable cannot be a generic shell, script runtime, or package runner";

const isShimPath = (fp: string, home: string) => SHIM_RELS.some((rel) => {
  const r = path.relative(path.join(home, ...rel.split("/")), path.resolve(fp));
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
});

function mapExecErrno(err: unknown): Error {
  const c = (err as NodeJS.ErrnoException).code;
  if (c === "ENOENT" || c === "ENOTDIR") return new Error("Agent executable was not found on this device");
  return new Error(c === "EACCES" || c === "EPERM" ? "Agent executable is not executable" : "Agent executable is unavailable");
}

function verifyCandidate(value: string, kind: ExternalAgentKind, explicit: boolean, home: string): string | undefined {
  if (!path.isAbsolute(value) || CTRL_RE.test(value)) { if (explicit) throw new Error("Agent executable must be an absolute path"); return undefined; }
  if (kind === "acp" && isBlockedCustomAcpExecutableName(value)) throw new Error(ACP_BLOCKED_MSG);
  try {
    const actual = fs.realpathSync(value);
    if (!fs.statSync(actual).isFile()) { if (kind === "acp") throw new Error("Agent executable is unavailable"); return undefined; }
    fs.accessSync(actual, kind === "acp" || process.platform !== "win32" ? fs.constants.X_OK : fs.constants.F_OK);
    if (kind === "acp" && isBlockedCustomAcpExecutableName(actual)) throw new Error(ACP_BLOCKED_MSG);
    if (kind === "claude-code" && (isBundledClaudeSdkExecutable(value) || isBundledClaudeSdkExecutable(actual))) {
      if (explicit) throw new Error("Bundled Claude SDK executable cannot be configured as a native client");
      return undefined;
    }
    return isShimPath(value, home) ? path.resolve(value) : actual;
  } catch (err) {
    if (!explicit) return undefined;
    if (err instanceof Error && /Custom ACP executable|Agent executable|Bundled Claude SDK/.test(err.message)) throw err;
    throw mapExecErrno(err);
  }
}

export function resolveExternalExecutable(kind: ExternalAgentKind, requested?: string): string | undefined {
  const home = os.homedir();
  if (kind === "acp") return requested ? verifyCandidate(requested, "acp", true, home) : undefined;
  const binary = kindBinary[kind];
  if (!binary) return;
  const req = kind === "claude-code" && isBundledClaudeSdkExecutable(requested) ? undefined : requested;
  if (req) return verifyCandidate(req, kind, true, home);
  const flavor = getAcpFlavor(kind);
  const dirs = [...new Set([
    ...augmentedNativePath().split(path.delimiter).filter(isValidAbsolutePathSegment),
    ...(flavor?.extraToolDirs?.(home) ?? []).filter((d) => isValidAbsolutePathSegment(d) && fs.existsSync(d)),
  ])];
  const codexApps = CODEX_APP_RELS.flatMap((r) => [`/Applications/${r}`, path.join(home, "Applications", r)]);
  const claudeLocal = [path.join(home, ".claude", "local", "claude")];
  const extra = process.platform === "darwin"
    ? [...(kind === "codex" ? codexApps : kind === "claude-code" ? claudeLocal : []), ...(flavor?.macAppPaths?.(home) ?? [])]
    : (kind === "claude-code" ? claudeLocal : []);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const cand of [...dirs.flatMap((d) => exts.map((e) => path.join(d, `${binary}${e}`))), ...extra]) {
    const found = verifyCandidate(cand, kind, false, home);
    if (found) return found;
  }
}

export function externalRuntimePaths(executable: string): string[] {
  let resolved = executable;
  try { resolved = fs.realpathSync(executable); } catch { /* keep raw */ }
  const home = (() => { try { return fs.realpathSync(os.homedir()); } catch { return path.resolve(os.homedir()); } })();
  const roots = [executable, resolved];
  for (let cur = path.dirname(resolved), d = 0; d < 5 && cur !== path.dirname(cur) && cur !== home; d++, cur = path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, "package.json"))) { roots.push(cur); break; }
  }
  if (fs.existsSync(process.execPath)) roots.push(fs.realpathSync(process.execPath));
  return [...new Set(roots)];
}

export function approvedAgentEnv(kind: ExternalAgentKind): Record<string, string> {
  const keys = kind === "codex" ? ["OPENAI_API_KEY"]
    : kind === "claude-code" ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]
      : (getAcpFlavor(kind)?.approvedEnvKeys ?? []);
  return Object.fromEntries(keys.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
}
export function nativeAgentEnvironment(kind?: ExternalAgentKind, options?: NativeAgentEnvOptions): NodeJS.ProcessEnv {
  const filtered = filterNativeAgentEnvironment(process.env, kind, options);
  filtered.PATH = augmentedNativePath(process.env.PATH ?? "");
  return stripBlockedEnv(filtered);
}

export function managedNativeProcess(o: { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; controlRoot: string; projectId?: string; coreProtectedPaths?: readonly string[] }) {
  fs.mkdirSync(o.controlRoot, { recursive: true, mode: 0o700 });
  const control = fs.mkdtempSync(path.join(o.controlRoot, "kulo-worker-control-"));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-worker-native-"));
  fs.writeFileSync(path.join(control, "owner.json"), JSON.stringify({
    ownerPid: process.pid, ownerIdentity: processFingerprint(process.pid),
    workspaceDir: o.cwd, projectId: o.projectId, temporaryDir: tmpDir, cleanupModel: "process-group",
  }), { mode: 0o600 });
  const env = stripBlockedEnv(o.env), spec = resolveCrossPlatformSpawn(o.executable, o.args, { env });
  const executable = protectAgentWrites([spec.command, ...spec.args], [...(o.coreProtectedPaths ?? []), o.controlRoot]);
  const cmd = supervisedCommand(executable, control, undefined, { windowsVerbatimArguments: spec.windowsVerbatimArguments });
  const child = spawn(cmd[0]!, cmd.slice(1), { cwd: o.cwd, env, stdio: "pipe", windowsHide: true });
  let exitedDone = false, killTimer: NodeJS.Timeout | undefined;
  const destroyIo = () => {
    try { child.stdin.destroy(); } catch { /* ignore */ }
    try { child.stdout.destroy(); } catch { /* ignore */ }
    try { child.stderr.destroy(); } catch { /* ignore */ }
  };
  const exited = new Promise<void>((r) => {
    const fin = () => { if (exitedDone) return; exitedDone = true; if (killTimer) { clearTimeout(killTimer); killTimer = undefined; } r(); };
    child.once("exit", fin); child.once("error", fin);
  });
  const waitExit = (ms: number) => exitedDone ? Promise.resolve() : new Promise<void>((r) => {
    const t = setTimeout(r, ms); t.unref();
    void exited.then(() => { clearTimeout(t); r(); });
  });
  const close = () => {
    try { child.stdin.end(); } catch { /* ignore */ }
    if (exitedDone) return;
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (!exitedDone) { destroyIo(); try { child.kill("SIGKILL"); } catch { /* ignore */ } child.unref(); }
      }, 1_200);
      killTimer.unref();
    }
  };
  let cleaning: Promise<boolean> | undefined;
  const cleanup = () => (cleaning ??= (async () => {
    close();
    await waitExit(1_200);
    if (!exitedDone) { destroyIo(); try { child.kill("SIGKILL"); } catch { /* ignore */ } await waitExit(500); child.unref(); }
    destroyIo();
    const pending = await cleanSupervisedExecution(control);
    if (!pending) { fs.rmSync(control, { recursive: true, force: true }); fs.rmSync(tmpDir, { recursive: true, force: true }); }
    else cleaning = undefined;
    return !pending;
  })().catch(error => { cleaning = undefined; throw error; }));
  return { child, close, cleanup };
}

export function createExternalPipeFactory(o: {
  controlRoot: string; projectId?: string; coreProtectedPaths?: readonly string[]; kind?: ExternalAgentKind; trustMode?: ExecutionTrustMode; blockedEnvNames?: Iterable<string>;
}): ExternalAgentPipeFactory {
  return async (spec) => {
    const m = managedNativeProcess({
      executable: spec.executable, args: spec.args, cwd: spec.cwd, controlRoot: o.controlRoot, projectId: o.projectId, coreProtectedPaths: o.coreProtectedPaths,
      env: { ...nativeAgentEnvironment(o.kind, { trustMode: o.trustMode, blockedEnvNames: o.blockedEnvNames }), ...spec.env },
    });
    m.child.stdout.on("data", spec.onStdout); m.child.stderr.on("data", spec.onStderr);
    return nativeAgentPipe(m);
  };
}

const CORE_DIR_RE = /(?:^|\/)(?:\.kulo-state|\.secure|cache\/health-import)(?:\/|$)/;
const CORE_FILE_RE = /(?:^|\/)(?:connection\.json|node-identity\.json|cluster-(?:membership|transition|sync-meta)\.json|sync-key\.enc|(?:kulo|assistant|memory)\.sqlite\.(?:failover-paused|redaction-pending))$/;
const USERNOTED_RE = /\/Library\/Group Containers\/group\.com\.apple\.usernoted(?:\/|$)/;
const NOTIF_RE = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/0\/com\.apple\.notificationcenter(?:\/|$)/;
const GIT_CTL_RE = /(?:^|\/)\.git\/(?:hooks(?:\/|$)|config$)/;
const CORE_SENSITIVE = new Set<string>(KULO_CORE_STATE_SENSITIVE_NAMES);

export function resolveAcpPath(filePath: string, depth = 0): string {
  if (depth > 40) throw new Error("Too many symbolic link levels");
  const resolved = path.resolve(filePath), tail: string[] = [];
  for (let cur = resolved; ;) {
    try { const r = fs.realpathSync(cur); return tail.length ? path.join(r, ...tail.reverse()) : r; }
    catch {
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) {
          const lk = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
          return resolveAcpPath(tail.length ? path.join(lk, ...tail.reverse()) : lk, depth + 1);
        }
      } catch { /* non-existent */ }
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.basename(cur)); cur = parent;
    }
  }
}

export function isProtectedAcpPath(target: string, includeGit: boolean, currentKind?: ExternalAgentKind, trustMode?: ExecutionTrustMode): boolean {
  const norm = target.replace(/\\/g, "/");
  const core = process.platform === "darwin" || process.platform === "win32" ? norm.toLowerCase() : norm;
  if (CORE_DIR_RE.test(core) || CORE_SENSITIVE.has(path.posix.basename(core)) || CORE_FILE_RE.test(core)) return true;
  if (trustMode === "trusted") return false;
  if (USERNOTED_RE.test(norm) || NOTIF_RE.test(norm) || (includeGit && GIT_CTL_RE.test(norm))) return true;
  let c = target;
  if (path.isAbsolute(target)) {
    try { c = canon(target); } catch { /* keep raw */ }
    if (process.platform === "darwin" && isApplicationPrivatePath(c)) return true;
  }
  for (const entry of canonicalDefaultProtectedPaths()) {
    if (!within(c, entry)) continue;
    if (!includeGit && currentKind) {
      const home = os.homedir();
      const inOwn = acpReadableSkillSubdirs(currentKind).some((rel) => { try { return within(c, canon(path.join(home, rel))); } catch { return false; } });
      if (inOwn && !isSensitiveCredentialFilename(c)) return false;
    }
    return true;
  }
  return false;
}
