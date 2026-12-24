import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { cleanSupervisedExecution, processFingerprint, supervisedCommand } from "./worker-supervisor.js";
import { canonicalDefaultProtectedPaths, canonicalExecutionPath as canon, isApplicationPrivatePath } from "./isolation.js";
import { isWithinCanonicalDir as within } from "./platform-fs.js";
import {
  acpFileText, asObj, asStr, cleanupPipe, CTRL_RE, errCode, errMsg, ExternalAgentRpc, nativeAgentPipe, resolveCancelOutcome,
  sha256, waitUntil, type ExternalAgentPipe, type ExternalAgentPipeFactory, type RpcValue,
} from "./external-agent-rpc.js";
import {
  isBlockedCustomAcpExecutableName, isBundledClaudeSdkExecutable, isSupportedExternalAgentKind, KULO_VERSION,
  mainBrainPostureForKind, normalizeExternalContextUsage, resolveExternalModelEffortPolicy, validateCustomAcpArgs,
  type AgentCapabilityHints, type ExecutionTrustMode, type ExternalAgentBinding, type ExternalAgentCapabilities,
  type ExternalAgentContextUsage, type ExternalAgentInputAttachment, type ExternalAgentKind, type ExternalAgentModelInfo,
  type ExternalAgentQuotaProbeResult, type ExternalModelRequirement, type ExternalWorkspaceMode, type MainBrainPosture,
  type ExternalAgentAnswer, type ExternalAgentClarification, type ExternalAgentTokenUsage,
} from "@kulo/protocol";
import {
  ACP_ACTIVITY_KINDS, ACP_FLAVORS, acpClientCapabilities, acpReadableSkillSubdirs, extractModelsFromAcpInitialize, extractModelsFromAcpModelState,
  getAcpFlavor, isSensitiveCredentialFilename, sortEffortTokens,
} from "./external-agent-acp.js";
import { acpTokenUsage } from "./external-agent-usage.js";
import { filterNativeAgentEnvironment, type NativeAgentEnvOptions } from "./external-agent-env.js";
import { resolveCrossPlatformSpawn } from "./platform-process.js";
import { buildAcpCapabilityHints, type DriverEvidence } from "./external-agent-evidence.js";
export { buildAcpCapabilityHints };
import { buildAcpPromptBlocks, prependKuloInstructions } from "./external-agent-validation.js";
import { buildThreePlaneTurnPrompt, isAcpCompactionNotification, type InstructionDeltaTracker, type ThreePlaneTurnPromptOptions } from "./main-brain-turn-context.js";
import {
  augmentedNativePath, isValidAbsolutePathSegment, KULO_CORE_STATE_SENSITIVE_NAMES,
  parseLoginShellPathOutput, primeLoginShellPath, resolveLoginShellPath, stripBlockedEnv,
} from "./trusted-execution.js";
import {
  formatAcpTransportError, resolveWarmAcpArgs, type WarmPoolKey, type WarmSessionPool, type WarmTurnLease,
} from "./warm-session-pool.js";
export { augmentedNativePath, parseLoginShellPathOutput, primeLoginShellPath, resolveLoginShellPath };
export { connectCodex, probeCodexQuota } from "./external-agent-codex.js";
export { connectPi, detectPiAuthenticated, PI_CAPABILITY_HINTS } from "./external-agent-pi.js";

type Kind = ExternalAgentKind;
type Model = ExternalAgentModelInfo;
export interface ExternalDriverContext {
  binding: ExternalAgentBinding; executable: string; cwd: string;
  workspaceMode?: ExternalWorkspaceMode; scratchNotesDir?: string; inputsDir?: string;
  overlapsProtected?: (p: string) => boolean; readOnly: boolean; prompt: string;
  developerInstructions?: string; attachments?: ExternalAgentInputAttachment[];
  modelId?: string; thinkingLevel?: string; serviceTier?: string; sessionId?: string;
  modelRequirement?: ExternalModelRequirement; accountRefDir?: string;
  connectionCheck?: boolean;
  runEpoch?: number; timeoutMs: number;
  servers: Array<{ name: string; url: string; headers?: Array<{ name: string; value: string }> }>;
  pipe: ExternalAgentPipeFactory;
  event(type: "message" | "thought" | "tool" | "permission" | "state" | "error", text: string): void;
  activity?(label?: string): void; quota?(snapshot: ExternalAgentQuotaProbeResult): void;
  contextUsage?(u: ExternalAgentContextUsage, s: { envId: string; sessionId: string; runEpoch: number }): void;
  tokenUsage?(u: ExternalAgentTokenUsage, sessionId: string): void;
  sessionMode?(mode: string, s: { envId: string; sessionId: string; runEpoch: number }): void;
  observe?(evidence: DriverEvidence): void;
  session(id: string): void; submitted(confirmedModelId?: string): void;
  clarification?(request: ExternalAgentClarification): Promise<ExternalAgentAnswer[] | undefined>;
  complete(state: "completed" | "failed" | "cancelled" | "uncertain", error?: string): void;
  permission(id: string, title: string, choices: Array<{ id: string; label: string; kind?: string }>, toolName?: string, detail?: AcpPermissionDetail): Promise<string>;
  controlRoot?: string; projectId?: string; trustMode?: ExecutionTrustMode; blockedEnvNames?: Iterable<string>;
  assertWorkspace?: (target?: string) => void;
  registerCleanup?: (cleanup: () => Promise<boolean>) => void;
  noLocalClient?: boolean; requireHttpMcp?: boolean; extraArgs?: string[]; systemPromptMetaAppend?: string;
  onAvailableCommands?: (names: string[]) => void; waitForAvailableCommandsMs?: number;
  onAcpSelection?: (sessionOrUpdate: RpcValue) => void;
  warmPool?: WarmSessionPool; prewarmOnly?: boolean; warmPosture?: MainBrainPosture;
  warmIsolationKey?: string; warmEnv?: Record<string, string>; warmPipeFactory?: ExternalAgentPipeFactory;
  /** Re-deliver changed instruction sections on resumed turns when the agent ignores `systemPrompt`. */
  instructionTracker?: InstructionDeltaTracker;
  threePlaneTurn?: ThreePlaneTurnPromptOptions;
  compacted?: () => void;
}
/** Structured ACP `toolCall` fields forwarded with a permission request (all optional, untrusted). */
export interface AcpPermissionDetail { toolKind?: string; locations?: string[]; rawInput?: unknown }
export interface ExternalDriver {
  cancel(): Promise<void>; steer?(p: string, a?: ExternalAgentInputAttachment[]): Promise<boolean>;
  close(): void; cleanup?(): Promise<boolean>;
}

export const headersMap = (s: { headers?: Array<{ name: string; value: string }> }): Record<string, string> =>
  Object.fromEntries((s.headers ?? []).map((h) => [h.name, h.value]));
export const externalCapabilities = (kind: Kind): ExternalAgentCapabilities => {
  const s = isSupportedExternalAgentKind(kind);
  return { resume: s, cancel: s, models: s, permissions: s, collaboration: s, terminalEvidence: kind === "grok-bot" ? "observed" : s ? "native" : "none" };
};
export const kindBinary: Partial<Record<Kind, string>> = {
  codex: "codex", "claude-code": "claude", pi: "pi",
  ...Object.fromEntries(Object.values(ACP_FLAVORS).filter((f): f is NonNullable<typeof f> => Boolean(f)).map((f) => [f.kind, f.binary])),
};

const SHIM_RELS = [".volta/bin", ".asdf/shims", ".local/share/mise/shims", ".nodenv/shims", ".pyenv/shims", ".proto/shims"];
const CORE_DIR_RE = /(?:^|\/)(?:\.kulo-state|\.secure|cache\/health-import)(?:\/|$)/;
const CORE_FILE_RE = /(?:^|\/)(?:connection\.json|node-identity\.json|cluster-(?:membership|transition|sync-meta)\.json|sync-key\.enc|(?:kulo|assistant|memory)\.sqlite\.(?:failover-paused|redaction-pending))$/;
const USERNOTED_RE = /\/Library\/Group Containers\/group\.com\.apple\.usernoted(?:\/|$)/;
const NOTIF_RE = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/0\/com\.apple\.notificationcenter(?:\/|$)/;
const GIT_CTL_RE = /(?:^|\/)\.git\/(?:hooks(?:\/|$)|config$)/;
const CORE_SENSITIVE = new Set<string>(KULO_CORE_STATE_SENSITIVE_NAMES);
const CODEX_APP_RELS = [
  "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "Codex.app/Contents/Resources/codex", "Codex.app/Contents/Resources/bin/codex",
];
const ACP_BLOCKED_MSG = "Custom ACP executable cannot be a generic shell, script runtime, or package runner";

function extractAcpPermissionDetail(call: RpcValue): AcpPermissionDetail | undefined {
  const toolKind = asStr(call.kind).trim().slice(0, 64) || undefined;
  const rawLocs: string[] = [];
  for (const loc of Array.isArray(call.locations) ? call.locations : []) {
    const p = typeof loc === "string" ? loc : asStr(asObj(loc).path);
    if (p.trim()) rawLocs.push(p.trim().slice(0, 4096));
  }
  for (const item of Array.isArray(call.content) ? call.content : []) {
    const o = asObj(item);
    if (asStr(o.type) === "diff" && asStr(o.path).trim()) rawLocs.push(asStr(o.path).trim().slice(0, 4096));
  }
  const locations = [...new Set(rawLocs)].slice(0, 16);
  const rawInput = call.rawInput !== undefined ? call.rawInput : call.raw_input;
  return toolKind || locations.length || rawInput !== undefined
    ? { ...(toolKind ? { toolKind } : {}), ...(locations.length ? { locations } : {}), ...(rawInput !== undefined ? { rawInput } : {}) }
    : undefined;
}

const isShimPath = (fp: string, home: string) => SHIM_RELS.some((rel) => {
  const r = path.relative(path.join(home, ...rel.split("/")), path.resolve(fp));
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
});

function mapExecErrno(err: unknown): Error {
  const c = (err as NodeJS.ErrnoException).code;
  if (c === "ENOENT" || c === "ENOTDIR") return new Error("Agent executable was not found on this device");
  return new Error(c === "EACCES" || c === "EPERM" ? "Agent executable is not executable" : "Agent executable is unavailable");
}

function verifyCandidate(value: string, kind: Kind, explicit: boolean, home: string): string | undefined {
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

export function resolveExternalExecutable(kind: Kind, requested?: string): string | undefined {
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

export function approvedAgentEnv(kind: Kind): Record<string, string> {
  const keys = kind === "codex" ? ["OPENAI_API_KEY"]
    : kind === "claude-code" ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]
      : (getAcpFlavor(kind)?.approvedEnvKeys ?? []);
  return Object.fromEntries(keys.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
}
export function nativeAgentEnvironment(kind?: Kind, options?: NativeAgentEnvOptions): NodeJS.ProcessEnv {
  const filtered = filterNativeAgentEnvironment(process.env, kind, options);
  filtered.PATH = augmentedNativePath(process.env.PATH ?? "");
  return stripBlockedEnv(filtered);
}

export function managedNativeProcess(o: { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; controlRoot: string; projectId?: string }) {
  fs.mkdirSync(o.controlRoot, { recursive: true, mode: 0o700 });
  const control = fs.mkdtempSync(path.join(o.controlRoot, "kulo-worker-control-"));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-worker-native-"));
  fs.writeFileSync(path.join(control, "owner.json"), JSON.stringify({
    ownerPid: process.pid, ownerIdentity: processFingerprint(process.pid),
    workspaceDir: o.cwd, projectId: o.projectId, temporaryDir: tmpDir, cleanupModel: "process-group",
  }), { mode: 0o600 });
  const env = stripBlockedEnv(o.env), spec = resolveCrossPlatformSpawn(o.executable, o.args, { env });
  const cmd = supervisedCommand([spec.command, ...spec.args], control, undefined, { windowsVerbatimArguments: spec.windowsVerbatimArguments });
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
  controlRoot: string; projectId?: string; kind?: Kind; trustMode?: ExecutionTrustMode; blockedEnvNames?: Iterable<string>;
}): ExternalAgentPipeFactory {
  return async (spec) => {
    const m = managedNativeProcess({
      executable: spec.executable, args: spec.args, cwd: spec.cwd, controlRoot: o.controlRoot, projectId: o.projectId,
      env: { ...nativeAgentEnvironment(o.kind, { trustMode: o.trustMode, blockedEnvNames: o.blockedEnvNames }), ...spec.env },
    });
    m.child.stdout.on("data", spec.onStdout); m.child.stderr.on("data", spec.onStderr);
    return nativeAgentPipe(m);
  };
}

export async function attachDriverPipe(
  ctx: ExternalDriverContext, args: string[], readOnly: boolean, rpc: ExternalAgentRpc,
  onStderrText?: (text: string) => void,
): Promise<ExternalAgentPipe> {
  ctx.assertWorkspace?.();
  const pipe = await ctx.pipe({
    executable: ctx.executable, args, cwd: ctx.cwd, env: ctx.warmEnv ?? {}, isolated: false, readOnly,
    runtimePaths: externalRuntimePaths(ctx.executable),
    onStdout: (d) => rpc.accept(d),
    onStderr: (d) => {
      const txt = Buffer.from(d).toString("utf8");
      if (onStderrText) onStderrText(txt);
      else ctx.event("error", txt);
    },
  });
  rpc.attach(pipe);
  return pipe;
}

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

export function isProtectedAcpPath(target: string, includeGit: boolean, currentKind?: Kind, trustMode?: ExecutionTrustMode): boolean {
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

function createAcpLocalClient(ctx: ExternalDriverContext) {
  type Status = { exitCode: number | null; signal: string | null };
  type Term = { child: ChildProcessWithoutNullStreams; output: Buffer; limit: number; truncated: boolean; status?: Status; exited: Promise<Status>; cleanup: () => Promise<boolean> };
  const terms = new Map<string, Term>();
  const chk = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
  const getTerm = (p: RpcValue) => { const t = terms.get(asStr(p.terminalId)); chk(t, "Unknown ACP terminal"); return t!; };
  const inDir = (t: string, r: string) => within(t, resolveAcpPath(r));
  const checkedPath = (raw: unknown, write: boolean): string => {
    chk(typeof raw === "string" && path.isAbsolute(raw), "ACP file path must be absolute");
    const t = resolveAcpPath(raw as string);
    ctx.assertWorkspace?.(t);
    chk(!(isProtectedAcpPath(t, write, ctx.binding.kind, ctx.trustMode) || ctx.overlapsProtected?.(t)), "ACP file access denied for protected path");
    return t;
  };
  return {
    async request(method: string, p: RpcValue): Promise<unknown> {
      if (method === "fs/read_text_file") {
        const content = acpFileText(await fs.promises.readFile(checkedPath(p.path, false)));
        if (p.line === undefined && p.limit === undefined) return { content };
        chk(p.line === undefined || (Number.isSafeInteger(p.line) && Number(p.line) >= 1), "Invalid ACP line");
        chk(p.limit === undefined || (Number.isSafeInteger(p.limit) && Number(p.limit) >= 0), "Invalid ACP limit");
        const start = Number(p.line ?? 1) - 1;
        return { content: content.split("\n").slice(start, p.limit === undefined ? undefined : start + Number(p.limit)).join("\n") };
      }
      if (method === "fs/write_text_file") {
        chk(typeof p.content === "string", "Invalid ACP file write");
        const target = checkedPath(p.path, true), inNotes = Boolean(ctx.scratchNotesDir && inDir(target, ctx.scratchNotesDir));
        if (ctx.readOnly || ctx.workspaceMode === "read_only") chk(inNotes, "Read-only task cannot write outside scratch notes");
        else if (ctx.workspaceMode === "staged") chk(inDir(target, ctx.cwd) || inNotes, "Staged task cannot write outside staged workspace");
        const content = acpFileText(p.content as string);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        ctx.assertWorkspace?.(target);
        await fs.promises.writeFile(target, content, "utf8");
        return {};
      }
      if (method === "terminal/create") {
        chk(!(ctx.readOnly || ctx.workspaceMode === "read_only"), "Read-only task cannot spawn terminals");
        chk(typeof p.command === "string" && p.command && (p.args === undefined || (Array.isArray(p.args) && p.args.every((v) => typeof v === "string"))), "Invalid ACP terminal command");
        chk(ctx.controlRoot, "ACP terminal supervision unavailable");
        const env: NodeJS.ProcessEnv = { ...nativeAgentEnvironment(ctx.binding.kind, { terminal: true, trustMode: ctx.trustMode, blockedEnvNames: ctx.blockedEnvNames }) };
        for (const item of Array.isArray(p.env) ? p.env : []) {
          const v = asObj(item); chk(typeof v.name === "string" && typeof v.value === "string", "Invalid ACP terminal env");
          env[v.name as string] = v.value as string;
        }
        const limit = p.outputByteLimit === undefined ? 1024 * 1024 : Number(p.outputByteLimit);
        chk(Number.isSafeInteger(limit) && limit >= 0, "Invalid ACP output byte limit");
        const cwd = typeof p.cwd === "string" ? (ctx.assertWorkspace ? resolveAcpPath(p.cwd) : p.cwd) : ctx.cwd;
        ctx.assertWorkspace?.(cwd);
        const managed = managedNativeProcess({
          executable: p.command as string, args: (p.args ?? []) as string[],
          cwd, env, controlRoot: ctx.controlRoot!, projectId: ctx.projectId,
        });
        const term: Term = { ...managed, output: Buffer.alloc(0), limit, truncated: false, exited: Promise.resolve({ exitCode: null, signal: null }) };
        const append = (d: Buffer) => {
          const out = Buffer.concat([term.output, d]);
          term.truncated ||= out.length > limit;
          term.output = out.subarray(Math.max(0, out.length - limit));
        };
        term.child.stdout.on("data", append);
        term.child.stderr.on("data", append);
        term.exited = new Promise((ok, rej) => {
          term.child.once("close", (exitCode, signal) => { term.status = { exitCode, signal }; ok(term.status); });
          term.child.once("error", rej);
        });
        void term.exited.catch(() => {});
        const terminalId = randomUUID();
        terms.set(terminalId, term);
        ctx.registerCleanup?.(managed.cleanup);
        return { terminalId };
      }
      if (method === "terminal/output") {
        ctx.assertWorkspace?.();
        const t = getTerm(p);
        return { output: t.output.toString("utf8"), truncated: t.truncated, ...(t.status ? { exitStatus: t.status } : {}) };
      }
      if (method === "terminal/wait_for_exit") return getTerm(p).exited;
      if (method === "terminal/kill") { getTerm(p).child.kill(); return {}; }
      if (method === "terminal/release") {
        const t = getTerm(p);
        chk(await t.cleanup(), "ACP terminal cleanup is pending");
        terms.delete(asStr(p.terminalId));
        return {};
      }
      throw new Error(`Unsupported ACP method: ${method}`);
    },
    async close() { await Promise.all([...terms].map(async ([id, t]) => { if (await t.cleanup()) terms.delete(id); })); return terms.size === 0; },
  };
}

const isThoughtCfg = (r: RpcValue) => r.category === "thought_level" || r.category === "thinking" || /^(?:thought_level|thinking|thinking_level|reasoning_effort|effort|effortLevel)$/i.test(asStr(r.id));
function flattenOpts(items: unknown, out: RpcValue[] = []): RpcValue[] {
  for (const i of Array.isArray(items) ? items : []) { const r = asObj(i); if (typeof r.value === "string") out.push(r); else flattenOpts(r.options, out); }
  return out;
}
const modeFromCfg = (opts: unknown) => {
  for (const o of Array.isArray(opts) ? opts : []) { const r = asObj(o); if (r.category === "mode" || r.id === "mode") { const v = asStr(r.currentValue).trim(); if (v) return v; } }
};
const modeFromSession = (s: RpcValue) => modeFromCfg(s.configOptions) || asStr(asObj(s.modes).currentModeId).trim() || undefined;
const firstNum = (...vals: unknown[]) => vals.find((v): v is number => typeof v === "number" && Number.isFinite(v));

export function modelsFromConfig(session: RpcValue, opts?: { hadThoughtConfig?: boolean }): {
  models: Model[]; configId?: string; thoughtConfigId?: string; currentModelId?: string; currentModeId?: string;
  effortModelIds?: Record<string, Record<string, string>>;
} {
  const rawModels: Array<{ id: string; name: string }> = [], efforts: string[] = [];
  let configId: string | undefined, thoughtConfigId: string | undefined, currentModel: string | undefined;
  for (const opt of Array.isArray(session.configOptions) ? session.configOptions : []) {
    const r = asObj(opt);
    if (!configId && (r.category === "model" || r.id === "model")) {
      configId = asStr(r.id) || undefined; currentModel = asStr(r.currentValue) || undefined;
      for (const m of flattenOpts(r.options)) rawModels.push({ id: asStr(m.value), name: asStr(m.name) || asStr(m.value) });
    }
    if (!thoughtConfigId && isThoughtCfg(r)) {
      thoughtConfigId = asStr(r.id) || undefined;
      for (const e of flattenOpts(r.options)) { const v = asStr(e.value); if (v && !efforts.includes(v)) efforts.push(v); }
    }
  }
  const st = extractModelsFromAcpModelState(asObj(session.models), rawModels.length ? rawModels.map((m) => m.id) : undefined);
  currentModel ||= st.currentModelId;
  const byId = new Map(st.models.map((m) => [m.id, m])), src = rawModels.length ? rawModels : st.models.map(({ id, name }) => ({ id, name }));
  const shared = efforts.length ? sortEffortTokens(efforts) : [], perModel = st.models.some((m) => m.effortCapability === "supported" || m.effortCapability === "unsupported");
  const models: Model[] = src.map((item) => {
    const fm = byId.get(item.id), def = currentModel === item.id ? { isDefault: true } : {};
    if (perModel && fm) {
      if (fm.effortCapability === "unsupported") return { ...item, effortCapability: "unsupported", ...def };
      if (fm.efforts?.length) return { ...item, efforts: [...fm.efforts], effortCapability: "supported", ...def };
    }
    if (shared.length) return { ...item, efforts: [...shared], effortCapability: "supported", ...def };
    const unsup = (thoughtConfigId !== undefined && !shared.length) || (opts?.hadThoughtConfig && currentModel === item.id);
    return { ...item, effortCapability: unsup ? "unsupported" : "unknown", ...def };
  });
  return {
    models, configId, thoughtConfigId, currentModelId: currentModel, currentModeId: modeFromSession(session),
    ...(st.effortModelIds ? { effortModelIds: st.effortModelIds } : {}),
  };
}

function extractXaiComplete(method: string, params: RpcValue) {
  let src: RpcValue | undefined, sid = asStr(params.sessionId) || undefined;
  if (method === "x.ai/session/prompt_complete" || method === "_x.ai/session/prompt_complete") src = params;
  else if (method === "x.ai/session/update" || method === "_x.ai/session/update") {
    const u = asObj(params.update), k = asStr(u.sessionUpdate) || asStr(u.type);
    if (k === "prompt_complete" || k === "turn_complete") { src = u; sid ||= asStr(u.sessionId) || undefined; }
  }
  if (!src) return undefined;
  return {
    sessionId: sid, promptId: asStr(src.promptId) || asStr(src.requestId) || undefined,
    stopReason: asStr(src.stopReason) || "end_turn", error: asStr(asObj(src.error).message) || (typeof src.error === "string" ? src.error : undefined),
  };
}

export async function connectAcp(
  ctx: ExternalDriverContext, probe = false,
): Promise<{ driver: ExternalDriver; models: Model[]; capabilityHints?: AgentCapabilityHints }> {
  const flavor = getAcpFlavor(ctx.binding.kind), readOnly = Boolean(ctx.readOnly || ctx.workspaceMode === "read_only");
  let launchArgs: string[];
  if (ctx.binding.kind === "acp") {
    const v = ctx.binding.acpArgs !== undefined ? validateCustomAcpArgs(ctx.binding.acpArgs) : { ok: true as const, value: [] };
    if (!v.ok) throw new Error(v.error);
    launchArgs = v.value;
  } else {
    const baseArgs = flavor
      ? [...(probe ? (flavor.probeArgs ?? flavor.acpArgs) : readOnly ? (flavor.readOnlyArgs ?? flavor.acpArgs) : flavor.acpArgs)]
      : ["acp", "--process-per-session"];
    launchArgs = ctx.warmPool ? resolveWarmAcpArgs(ctx.binding.kind, baseArgs, true) : baseArgs;
  }
  if (ctx.extraArgs?.length) launchArgs.push(...ctx.extraArgs);
  const posture = ctx.warmPosture ?? mainBrainPostureForKind(ctx.binding.kind);
  const warmKey: WarmPoolKey | undefined = ctx.warmPool ? {
    kind: ctx.binding.kind,
    posture,
    executable: ctx.executable,
    isolationKey: ctx.warmIsolationKey ?? `${ctx.cwd}\0${readOnly ? "ro" : "rw"}\0${ctx.noLocalClient ? "nolocal" : "local"}\0${launchArgs.join("\0")}`,
  } : undefined;

  if (ctx.prewarmOnly && ctx.warmPool && warmKey) {
    const pre = await ctx.warmPool.prewarm({
      key: warmKey, args: launchArgs, cwd: ctx.cwd, env: ctx.warmEnv ?? {}, readOnly,
      noLocalClient: Boolean(ctx.noLocalClient), runtimePaths: externalRuntimePaths(ctx.executable),
      pipeFactory: ctx.warmPipeFactory ?? ctx.pipe,
      initializeMeta: flavor?.initializeMeta, initializeTimeoutMs: flavor?.initializeTimeoutMs ?? 30_000,
      cancelMeta: flavor?.cancelMeta,
    });
    return {
      driver: { cancel: async () => {}, close: () => {}, cleanup: async () => true },
      models: pre.initModels.models,
      capabilityHints: buildAcpCapabilityHints(ctx.binding.kind, pre.agentCapabilities, posture),
    };
  }

  const isResuming = Boolean(ctx.sessionId), runEpoch = ctx.runEpoch ?? 0;
  let sessionId = ctx.sessionId, activeGen = 0, activePromptId: string | undefined, lastMode: string | undefined;
  let submitted = false, closed = false, cancelReq = false, permCancel = false, sawOut = false, settled = false, supportsImage = false, supportsAudio = false, sawCmds = false, setupSucceeded = false;
  let settleFn: ((reason: string, err?: string) => void) | undefined, replayKick: (() => void) | undefined;
  let stderrTail = "";
  const tools = new Map<string, string>(), bufCfg = new Map<string, unknown[]>();
  const bufUsage = new Map<string, ExternalAgentContextUsage>(), bufMode = new Map<string, string>();
  const waiters = new Set<() => void>(), wakeAll = () => { for (const w of [...waiters]) w(); };

  const emitUsage = (u: ExternalAgentContextUsage, sid: string) => {
    if (!closed && sid) ctx.contextUsage?.(u, { envId: ctx.binding.envId, sessionId: sid, runEpoch });
  };
  const emitMode = (raw: string, sid: string) => {
    if (closed || !sid) return;
    const clean = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 128);
    if (!clean || clean === lastMode) return;
    lastMode = clean; ctx.sessionMode?.(clean, { envId: ctx.binding.envId, sessionId: sid, runEpoch });
    if (!probe && /^(?:auto|bypass|bypass[_-]?permissions|yolo|full[_-]?auto|dangerously)/i.test(clean)) ctx.event("state", `Session mode: ${clean}`);
  };
  const route = <T>(val: T | undefined, nSid: string, buf: Map<string, T>, emit: (v: T, sid: string) => void) => {
    if (!val) return;
    if (sessionId) { if (nSid === sessionId) emit(val, sessionId); } else if (nSid) buf.set(nSid, val);
  };

  const local = ctx.noLocalClient ? undefined : createAcpLocalClient(ctx);
  const handleRequest = async (method: string, params: RpcValue, id: string | number): Promise<unknown> => {
    if (params.sessionId !== sessionId) throw new Error("Stale ACP session");
    if (method !== "session/request_permission") {
      if (ctx.noLocalClient || !local) throw Object.assign(new Error(`Local ACP method disabled: ${method}`), { code: -32601 });
      return local.request(method, params);
    }
    if (!submitted || closed || cancelReq) return { outcome: { outcome: "cancelled" } };
    const call = asObj(params.toolCall), callName = asStr(call.name).trim() || undefined;
    const opts = (Array.isArray(params.options) ? params.options : []).map(asObj).filter((v) => typeof v.optionId === "string");
    const choices = opts.map((v) => ({ id: asStr(v.optionId), label: asStr(v.name) || asStr(v.kind), ...(asStr(v.kind) ? { kind: asStr(v.kind).slice(0, 64) } : {}) }));
    if (!choices.length) return { outcome: { outcome: "cancelled" } };
    const choice = await ctx.permission(`acp:${sha256(String(id))}`, asStr(call.title) || callName || tools.get(asStr(call.toolCallId)) || "Permission", choices, callName, extractAcpPermissionDetail(call));
    const opt = opts.find((v) => v.optionId === choice);
    if (!opt) { if (!closed && !cancelReq) permCancel = true; return { outcome: { outcome: "cancelled" } }; }
    if (/reject|deny|cancel/i.test(asStr(opt.kind))) permCancel = true;
    return { outcome: { outcome: "selected", optionId: choice } };
  };
  const handleNotification = (method: string, params: RpcValue) => {
    if (closed) return;
    if (flavor?.xaiPromptCompletionFallback && submitted && !settled) {
      const done = extractXaiComplete(method, params);
      if (done && (!done.sessionId || done.sessionId === sessionId) && (!done.promptId || !activePromptId || done.promptId === activePromptId)) {
        settleFn?.(done.stopReason ?? "end_turn", done.error); return;
      }
    }
    if (method !== "session/update") return;
    const u = asObj(params.update), kind = asStr(u.sessionUpdate), nSid = asStr(params.sessionId);
    if (isAcpCompactionNotification(kind, u, submitted) && (!sessionId || nSid === sessionId)) ctx.compacted?.();
    if (kind === "usage_update") {
      const used = firstNum(u.used, u.usedTokens, u.contextTokens, u.tokens);
      if (used !== undefined) {
        const usage = normalizeExternalContextUsage({
          usedTokens: used, contextWindow: firstNum(u.size, u.contextWindow, u.window, u.limit, u.maxTokens), updatedAt: Date.now(),
        });
        route(usage, nSid, bufUsage, emitUsage);
      }
    } else if (kind === "current_mode_update") {
      route(asStr(u.currentModeId).trim() || asStr(u.modeId).trim() || asStr(u.mode).trim() || undefined, nSid, bufMode, emitMode);
    } else if (kind === "config_option_update" && Array.isArray(u.configOptions)) {
      if (submitted && nSid === sessionId) ctx.onAcpSelection?.(u);
      route(modeFromCfg(u.configOptions), nSid, bufMode, emitMode);
    } else if (kind === "available_commands_update" && Array.isArray(u.availableCommands) && (!sessionId || nSid === sessionId)) {
      sawCmds = true;
      ctx.onAvailableCommands?.(u.availableCommands.map((c) => asStr(asObj(c).name)).filter(Boolean));
      wakeAll();
    }
    if (!submitted) {
      if (replayKick && (!sessionId || nSid === sessionId)) replayKick();
      if (kind === "config_option_update" && Array.isArray(u.configOptions)) {
        bufCfg.set(nSid || "__pending__", u.configOptions);
        if (!sessionId || nSid === sessionId) wakeAll();
      }
      return;
    }
    if (nSid !== sessionId) return;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const isMsg = kind === "agent_message_chunk";
      if (!isMsg) ctx.activity?.("Thinking...");
      for (const b of Array.isArray(u.content) ? u.content : [u.content]) {
        const i = asObj(b), c = i.type === "text" ? asStr(i.text) : "";
        if (isMsg && i.type === "text") { if (c) sawOut = true; ctx.event("message", c); }
        else if (!isMsg && c) ctx.event("thought", c);
      }
    } else if (kind === "token_usage") {
      if (u.model != null) ctx.onAcpSelection?.(u);
      const reported = acpTokenUsage(u, ctx.modelId);
      if (reported && !settled) ctx.tokenUsage?.(reported, nSid);
    } else if (ACP_ACTIVITY_KINDS.has(kind)) ctx.activity?.("Working...");
    else if (kind === "tool_call" || kind === "tool_call_update") {
      sawOut = true;
      const id = asStr(u.toolCallId);
      if (u.title) tools.set(id, asStr(u.title));
      ctx.event("tool", asStr(u.title) || tools.get(id) || "Tool update");
    }
  };

  let lease: WarmTurnLease | undefined;
  let warmClosePromise: Promise<void> | undefined;
  let pipe: ExternalAgentPipe | undefined;
  let rpc: ExternalAgentRpc;
  const handleFailed = (err: Error) => {
    if (!closed && submitted && !settled) {
      settled = true;
      ctx.complete("uncertain", formatAcpTransportError(ctx.binding.kind, err, lease?.stderrTail() ?? stderrTail).message);
      driver.close();
    }
  };

  if (ctx.warmPool && warmKey) {
    lease = await ctx.warmPool.acquireTurn({
      key: warmKey, args: launchArgs, cwd: ctx.cwd, env: ctx.warmEnv ?? {}, readOnly,
      noLocalClient: Boolean(ctx.noLocalClient), runtimePaths: externalRuntimePaths(ctx.executable),
      pipeFactory: ctx.warmPipeFactory ?? ctx.pipe,
      initializeMeta: flavor?.initializeMeta, initializeTimeoutMs: flavor?.initializeTimeoutMs ?? 30_000,
      sessionId, cancelMeta: flavor?.cancelMeta,
    }, {
      onRequest: handleRequest, onNotification: handleNotification,
      onStderr: (txt) => ctx.event("error", txt), onFailed: handleFailed,
    });
    rpc = lease.rpc;
  } else {
    rpc = new ExternalAgentRpc({ request: handleRequest, notification: handleNotification, failed: handleFailed });
    pipe = await attachDriverPipe(ctx, launchArgs, readOnly, rpc, (txt) => {
      stderrTail = (stderrTail + txt).slice(-4096);
      ctx.event("error", txt);
    });
  }

  const sendPrompt = (promptText: string, attachments?: readonly ExternalAgentInputAttachment[]): boolean => {
    if (closed || settled || cancelReq || !submitted || !sessionId) return false;
    ctx.assertWorkspace?.();
    const gen = ++activeGen;
    const prompt = buildAcpPromptBlocks({
      promptText, supportsImage, supportsAudio, attachments, expectedInputsDir: ctx.inputsDir,
      overlapsProtected: ctx.overlapsProtected, onSkip: (r) => ctx.event("state", r),
    });
    if (prompt.some((p) => p.type === "image")) ctx.observe?.({ sentImages: true });
    const params: RpcValue = { sessionId, prompt };
    if (flavor?.xaiPromptCompletionFallback) {
      activePromptId = `kulo-xai-prompt-${randomUUID()}`;
      params._meta = { promptId: activePromptId, requestId: activePromptId };
    }
    void rpc.call("session/prompt", params, ctx.timeoutMs).then(
      (res) => { if (gen === activeGen) settleFn?.(asStr(res.stopReason)); },
      (err) => {
        if (gen === activeGen && !settled) {
          settled = true;
          ctx.complete("uncertain", formatAcpTransportError(ctx.binding.kind, err, lease?.stderrTail() ?? stderrTail).message);
          driver.close();
        }
      },
    );
    return true;
  };
  const driver: ExternalDriver = {
    cancel: async () => {
      cancelReq = true;
      if (lease) { await lease.cancel(sessionId); return; }
      if (sessionId) rpc.notify("session/cancel", { sessionId, ...(flavor?.cancelMeta ? { _meta: flavor.cancelMeta } : {}) });
    },
    steer: async (p, a) => sendPrompt(p, a),
    close: () => {
      if (closed) return;
      closed = true;
      if (lease) {
        if (settled || (probe && setupSucceeded)) {
          if (flavor?.closeSessionOnWarmRelease && sessionId) {
            const activeLease = lease;
            warmClosePromise = rpc.call("session/close", { sessionId }, 2_000).then(
              () => { activeLease.release(); },
              () => { activeLease.abortAndEvict(); },
            );
          } else {
            lease.release();
          }
        } else {
          lease.abortAndEvict();
        }
        return;
      }
      try { if (sessionId) rpc.notify("session/close", { sessionId }); } catch { /* ignore */ } finally { rpc.close(); }
    },
    cleanup: async () => {
      await warmClosePromise?.catch(() => {});
      const p = local ? await local.close() : true;
      if (lease) return p;
      return (pipe ? await cleanupPipe(pipe) : true) && p;
    },
  };
  const resolveThinking = (models: Model[], cur?: string) => {
    const req = ctx.thinkingLevel?.trim();
    if (!req || req === "auto") return undefined;
    const tid = ctx.modelId || cur || models.find((m) => m.isDefault)?.id;
    const pol = resolveExternalModelEffortPolicy(tid ? models.find((m) => m.id === tid) : undefined, ctx.binding.kind, models);
    return pol.capability === "unsupported" || (pol.capability === "supported" && !pol.efforts.includes(req)) ? undefined : req;
  };

  try {
    const init = lease
      ? lease.initResult
      : await rpc.call("initialize", {
        protocolVersion: 1, clientInfo: { name: "kulo", version: KULO_VERSION },
        clientCapabilities: acpClientCapabilities(ctx.noLocalClient),
        ...(flavor?.initializeMeta ? { _meta: flavor.initializeMeta } : {}),
      }, flavor?.initializeTimeoutMs ?? 30_000);
    const initModels = lease ? lease.initModels : extractModelsFromAcpInitialize(init);
    const caps = lease ? lease.agentCapabilities : asObj(init.agentCapabilities), sessCaps = asObj(caps.sessionCapabilities);
    supportsImage = Boolean(asObj(caps.promptCapabilities).image); supportsAudio = Boolean(asObj(caps.promptCapabilities).audio);
    const capabilityHints = buildAcpCapabilityHints(ctx.binding.kind, caps, posture);
    if (ctx.prewarmOnly) {
      setupSucceeded = true;
      return { driver, models: initModels.models, capabilityHints };
    }
    if (probe && flavor?.probeInitializeOnly && initModels.models.length) {
      if (ctx.modelId && !initModels.models.some((m) => m.id === ctx.modelId)) throw new Error("Selected model is not advertised");
      setupSucceeded = true;
      return { driver, models: initModels.models, capabilityHints };
    }
    const canHttpMcp = Boolean(asObj(caps.mcpCapabilities).http || flavor?.supportsHttpMcpWithoutCap);
    const mcpServers = canHttpMcp ? ctx.servers.map((s) => ({ type: "http", name: s.name, url: s.url, headers: s.headers ?? [] })) : [];
    const noHttpMcp = ctx.servers.length > 0 && !mcpServers.length;
    if (!probe && ctx.requireHttpMcp && noHttpMcp) {
      throw new Error(`${ctx.binding.kind} ACP client does not advertise HTTP MCP support; cannot mount Kulo main-brain tools`);
    }
    if (noHttpMcp) ctx.event("state", "Client does not advertise HTTP MCP; continuing with native tools");
    const baseParams: RpcValue = {
      cwd: ctx.cwd, mcpServers,
      ...(sessCaps.systemPrompt && ctx.developerInstructions?.trim() ? { systemPrompt: { mode: "append", text: ctx.developerInstructions.trim() } } : {}),
      ...(ctx.systemPromptMetaAppend?.trim() ? { _meta: { antigravity: { systemPrompt: { append: ctx.systemPromptMetaAppend.trim() } } } } : {}),
    };

    let session: RpcValue;
    if (lease) await lease.beginHandshake(sessionId);
    try {
      ctx.assertWorkspace?.();
      if (sessionId) {
        const canResume = Boolean(sessCaps.resume);
        if (!caps.loadSession && !canResume) throw new Error("Agent does not support native session resume");
        if (!canResume && flavor?.sessionLoadReplayIdleReadiness) {
          let idle: NodeJS.Timeout | undefined;
          const p = rpc.call("session/load", { sessionId, ...baseParams });
          session = await new Promise<RpcValue>((ok, rej) => {
            let done = false;
            const fin = (v: RpcValue | Error) => { if (done) return; done = true; replayKick = undefined; if (idle) clearTimeout(idle); if (v instanceof Error) rej(v); else ok(v); };
            replayKick = () => { if (idle) clearTimeout(idle); idle = setTimeout(() => fin({ sessionId }), 1_200); idle.unref(); };
            void p.then(fin, (e: unknown) => fin(e instanceof Error ? e : new Error("ACP session/load failed")));
          });
        } else session = await rpc.call(canResume ? "session/resume" : "session/load", { sessionId, ...baseParams });
      } else session = await rpc.call("session/new", baseParams);

      sessionId = asStr(session.sessionId) || sessionId;
      if (!sessionId) throw new Error("Agent returned no native session ID");
      if (lease) lease.bindSession(sessionId);
    } finally {
      lease?.endHandshake();
    }
    ctx.session(sessionId);
    const mergeCfg = () => { const b = bufCfg.get(sessionId!) ?? bufCfg.get("__pending__"); if (b && (!Array.isArray(session.configOptions) || !session.configOptions.length)) session = { ...session, configOptions: b }; };
    mergeCfg();
    const initMode = bufMode.get(sessionId) ?? modeFromSession(session); bufMode.clear();
    if (!lastMode && initMode) emitMode(initMode, sessionId);
    const preUsage = bufUsage.get(sessionId); bufUsage.clear();
    if (preUsage) emitUsage(preUsage, sessionId);
    let parsed = modelsFromConfig(session);
    if ((probe || Boolean(ctx.modelId || ctx.thinkingLevel)) && !parsed.models.length && !initModels.models.length && (flavor?.modelAdvertisementGraceMs ?? 0) > 0) {
      await waitUntil(waiters, flavor!.modelAdvertisementGraceMs!, () => { mergeCfg(); parsed = modelsFromConfig(session); return parsed.models.length > 0; });
    }
    let models = parsed.models.length ? parsed.models : initModels.models, curModel = parsed.currentModelId ?? initModels.currentModelId;
    let effortModelIds = parsed.effortModelIds, observed = parsed.currentModelId;
    const { configId, thoughtConfigId } = parsed;
    const useSetModel = flavor?.preferSetSessionModel || (!configId && (ctx.modelId || (ctx.thinkingLevel && !thoughtConfigId)));
    if (ctx.modelId && ((useSetModel ? models.length > 0 : true) && (!models.some((m) => m.id === ctx.modelId) || (!useSetModel && !configId)))) {
      throw new Error("Selected model is not advertised");
    }
    if (useSetModel) {
      const effModel = ctx.modelId || curModel || models.find((m) => m.isDefault)?.id;
      const effThink = flavor?.ignoresSetModelReasoningEffort ? undefined : resolveThinking(models, curModel);
      const variantId = effModel && effThink ? effortModelIds?.[effModel]?.[effThink.toLowerCase()] : undefined;
      const needsModelSwitch = Boolean(ctx.modelId && (!curModel || ctx.modelId !== curModel));
      if ((needsModelSwitch || Boolean(effThink)) && effModel) {
        observed = undefined;
        await rpc.call("session/set_model", {
          sessionId, modelId: variantId ?? effModel,
          ...(effThink && !variantId ? { _meta: { reasoningEffort: effThink } } : {}),
        });
      } else if (ctx.modelId && !effModel) {
        throw new Error("Selected model is not advertised");
      }
    } else {
      if (ctx.modelId && configId) {
        observed = undefined;
        const upd = await rpc.call("session/set_config_option", { sessionId, configId, value: ctx.modelId });
        if (Array.isArray(upd.configOptions)) {
          session = { ...session, configOptions: upd.configOptions };
          const ref = modelsFromConfig(session, { hadThoughtConfig: Boolean(thoughtConfigId) });
          observed = modelsFromConfig({ configOptions: upd.configOptions }).currentModelId;
          if (ref.models.length) models = ref.models; if (ref.currentModelId) curModel = ref.currentModelId;
          if (ref.currentModeId) emitMode(ref.currentModeId, sessionId);
          if (ref.effortModelIds) effortModelIds = ref.effortModelIds;
        }
      }
      const effThink = resolveThinking(models, curModel);
      if (effThink) {
        const opt = (Array.isArray(session.configOptions) ? session.configOptions : []).map(asObj).find(isThoughtCfg);
        if (opt && flattenOpts(opt.options).some((v) => v.value === effThink)) {
          const updated = await rpc.call("session/set_config_option", { sessionId, configId: opt.id, value: effThink });
          if (ctx.onAcpSelection) session = updated;
        } else {
          const baseModel = ctx.modelId || curModel || models.find((m) => m.isDefault)?.id;
          const variantId = baseModel ? effortModelIds?.[baseModel]?.[effThink.toLowerCase()] : undefined;
          if (variantId) {
            observed = undefined;
            await rpc.call("session/set_model", { sessionId, modelId: variantId });
          } else if (baseModel && !thoughtConfigId && !opt && !flavor?.ignoresSetModelReasoningEffort) {
            try {
              await rpc.call("session/set_model", { sessionId, modelId: baseModel, _meta: { reasoningEffort: effThink } });
            } catch (err) {
              if (errCode(err) !== -32601) throw err;
            }
          }
        }
      }
    }
    if (!probe && !isResuming && (ctx.waitForAvailableCommandsMs ?? 0) > 0 && !sawCmds) {
      await waitUntil(waiters, ctx.waitForAvailableCommandsMs!, () => sawCmds || closed);
      if (!sawCmds) throw new Error("main_brain_isolation_failed: missing available_commands_update");
    }
    if (!probe) {
      submitted = true;
      ctx.onAcpSelection?.(session);
      ctx.observe?.({ modelId: observed, version: asObj(init.agentInfo).version });
      ctx.submitted();
      settleFn = (reason: string, err?: string) => {
        if (settled) return;
        settled = true;
        if (reason === "cancelled") {
          ctx.complete(...resolveCancelOutcome(
            cancelReq, permCancel, sawOut, cancelReq || permCancel ? undefined : err,
            "External agent spontaneously cancelled mid-turn without an explicit cancel request",
            "External agent cancelled without an explicit cancel request",
          ));
        } else if (reason === "end_turn") ctx.complete("completed");
        else if (["max_tokens", "max_turn_requests", "refusal"].includes(reason)) {
          ctx.event("state", `Stopped early: ${reason}`);
          ctx.complete("completed", err || `Stopped early (${reason})`);
        } else ctx.complete(cancelReq ? "uncertain" : "failed", err || `Unexpected stop reason: ${reason || "missing"}`);
        driver.close();
      };
      let promptText = ctx.prompt;
      let instrPlan: { commit(): void } | undefined;
      if (ctx.threePlaneTurn) {
        promptText = buildThreePlaneTurnPrompt({ ...ctx.threePlaneTurn, reanchor: ctx.threePlaneTurn.reanchor || !isResuming, nativeSystemDelivered: ctx.threePlaneTurn.nativeSystemDelivered || Boolean(sessCaps.systemPrompt), prompt: ctx.prompt });
      } else if (!sessCaps.systemPrompt) {
        if (ctx.instructionTracker && sessionId) {
          const plan = ctx.instructionTracker.plan({
            sessionId, resuming: isResuming, instructions: ctx.developerInstructions, prompt: ctx.prompt,
          });
          promptText = plan.text;
          instrPlan = plan;
        } else if (!isResuming) {
          promptText = prependKuloInstructions(ctx.developerInstructions, ctx.prompt);
        }
      }
      if (noHttpMcp) promptText += "\n\nNote: kulo-task HTTP MCP tools are unavailable; deliver findings directly in your final response.";
      if (sendPrompt(promptText, ctx.attachments)) instrPlan?.commit();
    }
    setupSucceeded = true;
    return { driver, models, capabilityHints };
  } catch (err) {
    driver.close();
    throw formatAcpTransportError(ctx.binding.kind, err, lease?.stderrTail() ?? stderrTail);
  }
}
