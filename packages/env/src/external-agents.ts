import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY, EXTERNAL_AGENT_QUOTA_CAPABILITY, EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY,
  isBundledClaudeSdkExecutable, isPersonalExternalAgentKind, isQuotaSupportedExternalAgentKind,
  normalizeExternalContextUsage, validateCustomAcpArgs,
  type ExecutionTrustMode, type ExternalAgentBinding, type ExternalAgentDetection, type ExternalAgentKind,
  type ExternalAgentPendingReport, type ExternalAgentPendingReportFile, type ExternalAgentQuotaProbeResult,
  type ExternalAgentRequest, type ExternalAgentResponse, type ExternalAgentRun,
  type ExternalAgentUncertainReason, type ExternalWorkspaceMode, type WorkerExecutionPhase,
} from "@kulo/protocol";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { ensurePrivateDir as privDir, isWithinCanonicalDir as within, writePrivateJsonAtomic } from "./platform-fs.js";
import { cleanupRecordedExecutions, hasOrphanedExecution } from "./worker-supervisor.js";
import { ProjectDirectoryRegistry } from "./project-directories.js";
import { getAcpFlavor, isAcpAuthRequiredError, probeGrokQuota, type GrokQuotaCliRunner } from "./external-agent-acp.js";
import {
  augmentedNativePath, connectAcp, connectCodex, createExternalPipeFactory, externalCapabilities,
  externalRuntimePaths, nativeAgentEnvironment, primeLoginShellPath, probeCodexQuota,
  resolveExternalExecutable, type ExternalDriver, type ExternalDriverContext,
} from "./external-agent-drivers.js";
import { connectGrok, detectGrok } from "./external-agent-grok.js";
import { connectClaude, probeClaudeQuota } from "./external-agent-claude.js";
import { startExternalAgentMcp, type ExternalAgentMcpInvocation, type ExternalAgentMcpServer, type MainBrainMcpInvocation, type MainBrainMcpServer } from "./loopback-mcp-server.js";
import { ensureMainBrainIsolationDirs, launchMainBrainAcpTurn } from "./main-brain-acp-host.js";
import { isValidQuotaProbeResult, mergeQuotaProbeResults, quotaStatus, sanitizeQuotaError } from "./external-agent-quota.js";
import { cleanupPipe, CTRL_RE, errMsg, isObj, isSafeId, runBoundedProcess, sha256, waitUntil, type ExternalAgentPipeFactory } from "./external-agent-rpc.js";
import { isExternalAgentRequest, isExternalAgentResponse, isValidExternalContextUsage } from "./external-agent-validation.js";
import { preserveWindowsCoreEnv } from "./platform-process.js";
import { SAFE_HOST_GIT_ARGS, applyStagedChanges, cloneStagedWorkspace, computeStagedDiff, safeHostGitEnv, type WorkspaceManifest } from "./staged-workspace.js";
import { EnvSecretCache, RunReceiptPersister, redactWithKnownSecrets } from "./external-agent-persist.js";

export { isExternalAgentRequest, isExternalAgentResponse };
export const EXTERNAL_AGENT_NODE_CAPABILITIES = [
  "external-agents", EXTERNAL_AGENT_QUOTA_CAPABILITY, EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY, EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY,
] as const;
export type ExternalAgentToolPayload = ExternalAgentMcpInvocation | MainBrainMcpInvocation;
export type ExternalAgentToolHandler = (inv: ExternalAgentToolPayload & { envId: string }) => Promise<unknown>;
export type MainBrainToolHandler = (inv: MainBrainMcpInvocation & { envId: string }) => Promise<unknown>;
export interface ClaudeAuthStatusProbe { loggedIn: boolean | null; authMethod?: string; apiProvider?: string; }

type Kind = ExternalAgentKind; type Bind = ExternalAgentBinding; type Det = ExternalAgentDetection;
type Run = ExternalAgentRun; type Quota = ExternalAgentQuotaProbeResult; type Report = ExternalAgentPendingReport;
type RunRequest = Extract<ExternalAgentRequest, { operation: "run" }>;
type RoSnap = { kind: "git" | "stat"; entries: Map<string, string> } | { kind: "skipped" };

interface StoredStagedTask {
  version: 1; taskId: string; projectId?: string; sourceDir: string; stagedDir: string;
  scratchNotesDir: string; workspaceMode: ExternalWorkspaceMode; baseline: WorkspaceManifest; appliedAt?: number;
}
interface StoredRun {
  version: 1; managedProcesses?: boolean; fingerprint: string; cwd: string; executionCwd?: string;
  workspaceMode?: ExternalWorkspaceMode; scratchNotesDir?: string; executable: string; projectId?: string;
  directoryId?: string; grantRevision?: number; readOnly: boolean; pendingReports?: Report[]; run: Run;
}
interface LiveRun {
  stored: StoredRun; deadline?: number; lastHb?: number; driver?: ExternalDriver;
  mcp?: ExternalAgentMcpServer | MainBrainMcpServer; submitted: boolean; launched?: boolean;
  roBefore?: RoSnap; cleanups?: Array<() => Promise<boolean>>;
  termW?: Set<() => void>; drvW?: Set<() => void>; timer?: NodeJS.Timeout;
  perms: Map<string, { choices: Set<string>; resolve: (v: string) => void }>;
  evBytes: number[]; evBytesTotal: number; settling?: Promise<boolean>;
}

const RO_IGNORED = new Set(".git .kulo-env node_modules .DS_Store dist coverage target .next .nuxt .turbo .parcel-cache .vite .pytest_cache .mypy_cache .ruff_cache __pycache__ .venv".split(" "));
const CLAUDE_AUTH_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
const TERMINAL = new Set<Run["state"]>(["completed", "failed", "cancelled", "uncertain"]);
const isTerm = (s: Run["state"]) => TERMINAL.has(s);
const safeSeg = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "_");
const runCleanups = (cs?: Array<() => Promise<boolean>>) =>
  cs?.length ? Promise.all(cs.map((c) => c().catch(() => false))).then((r) => r.every(Boolean)) : Promise.resolve(false);
const isIgnoredRo = (rel: string, scratch?: string) => {
  if (scratch && (rel === scratch || rel.startsWith(`${scratch}/`))) return true;
  const p = rel.split("/");
  return p.some((s) => RO_IGNORED.has(s)) || [".tsbuildinfo", ".pyc", ".pyo"].some((x) => (p.at(-1) ?? "").endsWith(x));
};

function captureRoSnapshot(cwd: string, scratchDir?: string): RoSnap {
  let scratchRel: string | undefined;
  if (scratchDir) {
    try {
      const r = path.relative(fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd), fs.existsSync(scratchDir) ? fs.realpathSync(scratchDir) : path.resolve(scratchDir));
      if (r && r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)) scratchRel = r.split(path.sep).join("/");
    } catch { /* ignore */ }
  }
  const entries = new Map<string, string>();
  if (fs.existsSync(path.join(cwd, ".git"))) {
    const res = spawnSync("git", [...SAFE_HOST_GIT_ARGS, "-C", cwd, "status", "--porcelain=v1", "-uall"], { encoding: "utf8", env: safeHostGitEnv(), timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    if (!res.error && res.status === 0) {
      for (const line of res.stdout.split(/\r?\n/)) {
        if (line.length < 4) continue;
        let fp = line.slice(3).trim();
        const ren = fp.lastIndexOf(" -> "); if (ren >= 0) fp = fp.slice(ren + 4);
        if (fp.startsWith('"') && fp.endsWith('"')) fp = fp.slice(1, -1);
        const rel = fp.replace(/\\/g, "/");
        if (rel && !isIgnoredRo(rel, scratchRel)) entries.set(rel, line.slice(0, 2));
      }
      return { kind: "git", entries };
    }
  }
  let exceeded = false;
  const walk = (dir: string, relDir: string) => {
    let list: fs.Dirent[];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (exceeded) return;
      const rel = relDir ? `${relDir}/${e.name}` : e.name, full = path.join(dir, e.name);
      if (isIgnoredRo(rel, scratchRel)) continue;
      let st: fs.Stats; try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isDirectory() && !st.isSymbolicLink()) walk(full, rel);
      else if (st.isFile() || st.isSymbolicLink()) {
        if (entries.size >= 10_000) { exceeded = true; return; }
        entries.set(rel, st.isSymbolicLink() ? `symlink:${fs.readlinkSync(full)}` : `${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    }
  };
  walk(cwd, "");
  return exceeded ? { kind: "skipped" } : { kind: "stat", entries };
}

function inferPhase(type: Run["events"][number]["type"], text: string, hasPerms: boolean, cur?: WorkerExecutionPhase): WorkerExecutionPhase {
  if (hasPerms || type === "permission") return "waiting_permission";
  if (type === "message") return "responding";
  if (type !== "tool") return cur ?? "starting";
  if (/\b(test|vitest|jest|pytest|lint|eslint|build|typecheck|tsc|cargo\s+test|go\s+test|npm\s+test|pnpm\s+(?:test|build|typecheck|lint))\b/i.test(text)) return "verifying";
  return /\b(write|edit|patch|apply_patch|replace|create_file|write_file|delete_file|write_to_file|multi_replace|sed\s+-i|mv\s+|rm\s+)\b/i.test(text) ? "editing" : "investigating";
}

function recordTouchedFiles(run: Run, text: string, cwd: string): void {
  const existing = new Set(run.touchedFiles ?? []), normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const m of text.matchAll(/(?:^|[\s"'`(])((?:\/[^\s"'`),;:]+)|(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,12}))/g)) {
    const raw = m[1]?.trim();
    if (!raw || raw.includes("://") || raw.startsWith("//")) continue;
    let c = raw.replace(/[.,;:]+$/, "");
    if (normCwd && c.startsWith(`${normCwd}/`)) c = c.slice(normCwd.length + 1); else if (c.startsWith("/")) continue;
    if (!c || c.length > 240 || c.startsWith("..") || c.startsWith(".git/")) continue;
    if (!existing.has(c)) { if (existing.size >= 25) break; existing.add(c); }
  }
  if (existing.size) run.touchedFiles = [...existing];
}

function detectMacApp(bundle: string): { installed: boolean; version?: string } {
  if (process.platform !== "darwin") return { installed: false };
  for (const b of [path.join("/Applications", bundle), path.join(os.homedir(), "Applications", bundle)]) {
    try {
      if (!fs.statSync(b).isDirectory()) continue;
      let version: string | undefined;
      try { const v = fs.readFileSync(path.join(b, "Contents", "Info.plist"), "utf8").match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,64})<\/string>/)?.[1]?.trim(); if (v && !CTRL_RE.test(v)) version = v; } catch { /* ignore */ }
      return { installed: true, ...(version ? { version } : {}) };
    } catch { /* ignore */ }
  }
  return { installed: false };
}

function hasClaudeExtAuth(): boolean {
  if (CLAUDE_AUTH_KEYS.some((k) => Boolean(process.env[k]))) return true;
  try {
    const f = path.join(os.homedir(), ".claude", "settings.json");
    if (!fs.existsSync(f)) return false;
    const raw = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
    return (typeof raw.apiKeyHelper === "string" && raw.apiKeyHelper.trim().length > 0) || (isObj(raw.env) && CLAUDE_AUTH_KEYS.some((k) => Boolean((raw.env as Record<string, unknown>)[k])));
  } catch { return false; }
}

async function detectClaudeAuthStatus(exe: string, signal?: AbortSignal, blockedEnvNames?: Iterable<string>): Promise<ClaudeAuthStatusProbe> {
  try {
    const res = await runBoundedProcess({ executable: exe, args: ["auth", "status", "--json"], env: nativeAgentEnvironment("claude-code", { blockedEnvNames }), timeoutMs: 5_000, maxBytes: 32_000, signal, ignoreStderr: true });
    if (res.overflow) return { loggedIn: null };
    const p = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    if (typeof p.loggedIn !== "boolean") return { loggedIn: null };
    return {
      loggedIn: p.loggedIn,
      ...(typeof p.authMethod === "string" && p.authMethod.trim() ? { authMethod: p.authMethod.trim() } : {}),
      ...(typeof p.apiProvider === "string" && p.apiProvider.trim() ? { apiProvider: p.apiProvider.trim() } : {}),
    };
  } catch { return { loggedIn: null }; }
}

export interface ExternalAgentServiceOptions {
  envId: string; rootDir: string; projectRegistry: ProjectDirectoryRegistry;
  getExecutionTrustMode?: () => ExecutionTrustMode; getBlockedEnvNames?: () => Iterable<string>;
  toolHandler?: ExternalAgentToolHandler; mainBrainToolHandler?: MainBrainToolHandler;
  pipeFactory?: ExternalAgentPipeFactory;
  claudeAuthStatus?: (executable: string, signal?: AbortSignal) => Promise<ClaudeAuthStatusProbe>;
  claudeQuotaProbe?: typeof probeClaudeQuota; grokQuotaRunner?: GrokQuotaCliRunner;
}

export class ExternalAgentService {
  readonly rootDir: string;
  readonly #o: ExternalAgentServiceOptions; readonly #reg: ProjectDirectoryRegistry; readonly #ctl: string;
  readonly #runs = new Map<string, StoredRun>(); readonly #staged = new Map<string, StoredStagedTask>();
  readonly #live = new Map<string, LiveRun>(); readonly #quotas = new Set<AbortController>();
  readonly #eph = new Set<string>(); readonly #sec = new EnvSecretCache();
  readonly #p: RunReceiptPersister<StoredRun>; readonly #bg = new Set<Promise<unknown>>();
  #bgErr?: Error; #handler?: ExternalAgentToolHandler; #mbHandler?: MainBrainToolHandler;
  #closed = false; #recovery?: Promise<void>;

  get hasActiveRuns(): boolean { return [...this.#live.values()].some(({ stored }) => !isTerm(stored.run.state)); }

  constructor(o: ExternalAgentServiceOptions) {
    this.#o = o; this.#reg = o.projectRegistry; this.#ctl = path.join(this.#reg.privateDirectory, "external-executions");
    this.#handler = o.toolHandler; this.#mbHandler = o.mainBrainToolHandler;
    this.rootDir = privDir(path.join(this.#reg.privateDirectory, "external-agents"));
    this.#p = new RunReceiptPersister(this.rootDir, sha256, (e) => { this.#bgErr = e; });
    void primeLoginShellPath();
    const readJson = (n: string) => JSON.parse(fs.readFileSync(path.join(this.rootDir, n), "utf8"));
    for (const name of fs.readdirSync(this.rootDir)) {
      if (/^staged-[a-f0-9]{64}\.json$/.test(name)) {
        const s = readJson(name) as StoredStagedTask;
        if (s.version === 1 && isSafeId(s.taskId) && path.isAbsolute(s.sourceDir) && path.isAbsolute(s.stagedDir)) this.#staged.set(s.taskId, s);
        continue;
      }
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const st = readJson(name) as StoredRun, { run } = st;
      if (st.version !== 1 || !isSafeId(run?.id) || !isSafeId(run.taskId) || typeof st.fingerprint !== "string" || !path.isAbsolute(st.cwd)) throw new Error("Invalid receipt");
      let dirty = false;
      if (!Array.isArray(run.permissions) || run.permissions.length) { run.permissions = []; dirty = true; }
      if (run.latestQuota !== undefined && !isValidQuotaProbeResult(run.latestQuota)) { delete run.latestQuota; dirty = true; }
      if (run.contextUsage !== undefined && !isValidExternalContextUsage(run.contextUsage)) { delete run.contextUsage; dirty = true; }
      if (run.activeSessionMode !== undefined && (typeof run.activeSessionMode !== "string" || !run.activeSessionMode.trim() || run.activeSessionMode.length > 128)) { delete run.activeSessionMode; dirty = true; }
      if (!isTerm(run.state)) { run.state = "uncertain"; run.uncertainReason = "env_restart"; run.quiescent = false; run.error = "Env restarted before terminal result"; dirty = true; }
      this.#runs.set(run.id, st);
      if (dirty) this.#p.writeSyncIfIdle(st);
    }
  }

  async recover(): Promise<void> {
    return (this.#recovery ??= (async () => {
      for (const st of this.#runs.values()) {
        if (!st.managedProcesses || st.run.quiescent === true) continue;
        let pending = false;
        for (const dir of new Set([st.cwd, ...(st.executionCwd ? [st.executionCwd] : [])])) {
          if ((await cleanupRecordedExecutions(this.#ctl, { workspaceDir: dir })) || hasOrphanedExecution(this.#ctl, dir)) pending = true;
        }
        if (!pending) { st.run.quiescent = true; await this.#p.flush(st); }
      }
    })());
  }

  setToolHandler(h: ExternalAgentToolHandler | undefined): void { this.#handler = h; }
  setMainBrainToolHandler(h: MainBrainToolHandler | undefined): void { this.#mbHandler = h; }

  async request(req: ExternalAgentRequest, signal?: AbortSignal): Promise<ExternalAgentResponse> {
    await this.recover(); this.#sec.invalidate();
    if (this.#closed) throw new Error("Runtime closed");
    if (!isExternalAgentRequest(req)) throw new Error("Invalid external agent request");
    if (signal?.aborted) throw new Error("Request aborted");
    if (req.operation === "detect") return { type: "detection", detection: await this.#detect(req.kind, req.executable) };
    if (req.operation === "probe") { this.#bindingEnv(req.binding); return { type: "detection", detection: await this.#probe(req.binding, req.modelId) }; }
    if (req.operation === "quota") { this.#bindingEnv(req.binding); return { type: "quota", quota: await this.#quota(req.binding, signal) }; }
    if (req.operation === "run") {
      if (!req.binding.executable || (req.binding.kind === "claude-code" && isBundledClaudeSdkExecutable(req.binding.executable))) await primeLoginShellPath();
      return { type: "run", run: this.#start(req) };
    }
    if (req.operation === "diff") return { type: "diff", diff: this.#diff(req.taskId, req.filePath) };
    if (req.operation === "apply") return { type: "apply", applied: this.#apply(req) };

    const st = this.#runs.get(req.runId);
    if (!st) throw new Error("Run not found");
    const live = this.#live.get(req.runId), { run } = st;
    if (req.operation === "respond") {
      const p = live?.perms.get(req.permissionId);
      if (!p || !p.choices.has(req.choiceId)) throw new Error("Permission is no longer active");
      live!.perms.delete(req.permissionId); p.resolve(req.choiceId);
      run.permissions = run.permissions.filter((x) => x.id !== req.permissionId);
      if (!run.permissions.length && !isTerm(run.state)) { run.state = "running"; run.phase = "investigating"; }
      await this.#p.flush(st);
    } else if (req.operation === "steer") {
      if (!live || isTerm(run.state)) throw new Error("Run is no longer active");
      if (!live.driver) { await waitUntil((live.drvW ??= new Set()), 10_000, () => Boolean(live.driver) || isTerm(run.state), signal); if (signal?.aborted) throw new Error("Request aborted"); }
      if (isTerm(run.state) || !live.driver?.steer || !(await live.driver.steer(req.prompt, req.attachments))) throw new Error("Run is no longer active");
      this.#event(live, "state", "Steered active run");
    } else if (req.operation === "cancel") {
      if (live?.driver && !isTerm(run.state)) {
        await live.driver.cancel(); this.#event(live, "state", "Cancellation requested");
        await waitUntil((live.termW ??= new Set()), 2000, () => isTerm(run.state));
        if (isTerm(run.state)) await this.#settle(live);
      } else if (live && !live.submitted && !isTerm(run.state)) this.#finish(live, "cancelled", "Cancelled before submission");
      else if (!isTerm(run.state)) throw new Error("Session not cancellable yet");
    } else if (req.operation === "close") {
      if (live) { live.driver?.close(); this.#finish(live, "uncertain", "Connection closed", "closed"); await this.#settle(live); }
      if (req.discardStaged && run.quiescent === true) {
        const s = this.#staged.get(run.taskId);
        if (s && !s.appliedAt && fs.existsSync(s.stagedDir)) fs.rmSync(s.stagedDir, { recursive: true, force: true });
        if (run.taskId.startsWith("agent-setup-")) {
          const tableRoot = canon(path.join(this.#o.rootDir, "table")), runCwd = canon(st.cwd);
          if (runCwd !== tableRoot && within(runCwd, tableRoot) && fs.existsSync(runCwd)) try { fs.rmSync(runCwd, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    } else if (req.operation === "inspect") {
      if (req.ackReportIds?.length && st.pendingReports?.length) {
        const ack = new Set(req.ackReportIds), rem: Report[] = [];
        let changed = false;
        for (const p of st.pendingReports) {
          if (ack.has(p.reportId)) { changed = true; for (const f of p.files ?? []) try { fs.rmSync(f.snapshotPath, { force: true }); } catch { /* ignore */ } }
          else rem.push(p);
        }
        if (changed) { if (rem.length) st.pendingReports = rem; else delete st.pendingReports; await this.#p.flush(st); }
      }
      if (run.quiescent === true) await this.#p.whenIdle(run.id);
    }
    return { type: "run", run: this.#snapshot(st, req.operation === "inspect" ? req.afterSequence : undefined, req.operation === "inspect" ? req.compact : undefined) };
  }

  #bindingEnv(v: Bind): void { if (v.envId !== this.#o.envId) throw new Error("Binding belongs to another device"); }
  #overlapsProtected(cand: string): boolean {
    const root = canon(this.#o.rootDir);
    return this.#reg.protectedPaths().map(canon).some((p) => within(cand, p) && !(p !== root && within(root, p) && within(cand, root)));
  }

  #workspace(req: RunRequest): string {
    const actual = canon(req.cwd);
    if (req.projectId) {
      const g = this.#reg.validate(req.projectId, actual, req.grantRevision);
      if (req.directoryId && g.directoryId !== req.directoryId) throw new Error("Directory grant changed");
    } else {
      if (!within(actual, canon(this.#o.rootDir))) throw new Error("Workspace requires a current project directory grant");
      this.#reg.assertUnregistered(actual);
    }
    if (actual === path.parse(actual).root || actual === canon(os.homedir()) || this.#overlapsProtected(actual)) throw new Error("Workspace overlaps protected data");
    if (!fs.existsSync(actual)) fs.mkdirSync(actual, { recursive: true, mode: 0o700 });
    if (canon(req.cwd) !== actual || !fs.statSync(actual).isDirectory()) throw new Error("Workspace changed");
    if (req.projectId) this.#reg.validate(req.projectId, actual, req.grantRevision);
    return actual;
  }

  #persistStaged(s: StoredStagedTask): void { writePrivateJsonAtomic(path.join(this.rootDir, `staged-${sha256(s.taskId)}.json`), s, { pretty: false, fsync: false }); }
  #stagedEntry(taskId: string): StoredStagedTask { const s = this.#staged.get(taskId); if (!s || s.workspaceMode !== "staged") throw new Error("No staged workspace"); return s; }
  #runDiff(s: StoredStagedTask, maxPreviewBytes: number, filePath?: string, extraIgnoredPaths?: string[]) {
    return computeStagedDiff({ sourceDir: s.sourceDir, stagedDir: s.stagedDir, baseline: s.baseline, maxPreviewBytes, filePath, extraIgnoredPaths });
  }

  #diff(taskId: string, filePath?: string) {
    const s = this.#stagedEntry(taskId);
    if (s.appliedAt) throw new Error("Staged changes already merged");
    if (!fs.existsSync(s.stagedDir)) throw new Error("Staged workspace unavailable");
    const d = this.#runDiff(s, 128 * 1024, filePath);
    return { ...d, unifiedPreview: this.#redact(d.unifiedPreview).slice(0, 24 * 1024), diff: this.#redact(d.diff).slice(0, 128 * 1024) };
  }

  #apply(req: Extract<ExternalAgentRequest, { operation: "apply" }>) {
    const s = this.#stagedEntry(req.taskId);
    if (s.appliedAt) return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
    if ([...this.#runs.values()].some((i) => i.run.taskId === req.taskId && i.run.quiescent !== true)) throw new Error("Wait for run to finish");
    const g = this.#reg.validate(req.projectId, s.sourceDir, req.grantRevision);
    if (req.directoryId && g.directoryId !== req.directoryId) throw new Error("Project directory changed");
    if (!fs.existsSync(s.stagedDir)) throw new Error("Staged workspace unavailable");
    const res = applyStagedChanges({ sourceDir: s.sourceDir, stagedDir: s.stagedDir, baseline: s.baseline, paths: req.paths, allowConflicts: req.allowConflicts });
    if (res.cleanedUp) s.appliedAt = Date.now();
    this.#persistStaged(s);
    return res;
  }

  #prepareWorkspace(req: RunRequest, src: string): { executionCwd: string; scratchNotesDir?: string; workspaceMode?: ExternalWorkspaceMode } {
    const mode = req.workspaceMode;
    if (req.runEpoch <= 0) return { executionCwd: src };
    const scratch = path.join(this.#reg.scratchRoot, safeSeg(req.taskId)), notes = path.join(scratch, "notes");
    fs.mkdirSync(notes, { recursive: true, mode: 0o700 }); this.#reg.validateScratch(notes);
    if (!req.projectId || !mode || mode === "direct" || req.binding.kind === "grok-bot") return { executionCwd: src, scratchNotesDir: notes, workspaceMode: mode };
    const stagedDir = path.join(scratch, "staged"), prior = this.#staged.get(req.taskId);
    if (prior && !prior.appliedAt && prior.sourceDir === src && prior.workspaceMode === mode && fs.existsSync(stagedDir)) {
      this.#reg.validateScratch(stagedDir); return { executionCwd: stagedDir, scratchNotesDir: notes, workspaceMode: mode };
    }
    const baseline = cloneStagedWorkspace(src, stagedDir);
    this.#reg.validateScratch(stagedDir);
    const rec: StoredStagedTask = { version: 1, taskId: req.taskId, projectId: req.projectId, sourceDir: src, stagedDir, scratchNotesDir: notes, workspaceMode: mode, baseline };
    this.#staged.set(req.taskId, rec); this.#persistStaged(rec);
    return { executionCwd: stagedDir, scratchNotesDir: notes, workspaceMode: mode };
  }

  #conflicts(entry: StoredRun, cwd: string, req: RunRequest): boolean {
    if (!within(cwd, entry.cwd) && !within(entry.cwd, cwd)) return false;
    const reqIso = Boolean(req.projectId) && req.workspaceMode === "read_only" && req.runEpoch > 0;
    const entIso = entry.workspaceMode === "read_only" && Boolean(entry.executionCwd) && entry.executionCwd !== entry.cwd;
    return !(reqIso && entIso && entry.run.taskId !== req.taskId);
  }

  #mkLive(stored: StoredRun, timeoutMs?: number, roBefore?: RoSnap): LiveRun {
    return { stored, ...(timeoutMs ? { deadline: Date.now() + timeoutMs } : {}), submitted: false, roBefore, perms: new Map(), evBytes: [], evBytesTotal: 0 };
  }

  #connectDriver(kind: Kind, ctx: ExternalDriverContext, probe: boolean) {
    return kind === "codex" ? connectCodex(ctx, probe) : kind === "claude-code" ? connectClaude(ctx, probe) : connectAcp(ctx, probe);
  }

  #start(req: RunRequest): Run {
    this.#bindingEnv(req.binding);
    const isMb = req.mainBrain?.mode === "main_brain";
    let cwd = "", startupErr: Error | undefined;
    if (isMb) {
      try { cwd = ensureMainBrainIsolationDirs(this.rootDir, req.mainBrain!.agentName).workspaceDir; }
      catch (e) { cwd = path.join(this.rootDir, "main-brain-workspace"); startupErr = e instanceof Error ? e : new Error("Main-brain isolation failed"); }
    } else cwd = this.#workspace(req);
    const existing = this.#runs.get(req.requestId);
    let executable = existing?.executable ?? "";
    if (!existing && !startupErr) {
      try { executable = resolveExternalExecutable(req.binding.kind, req.binding.executable) ?? ""; }
      catch (e) { executable = req.binding.executable ?? ""; startupErr = new Error(`Local ${req.binding.kind} client could not start: ${errMsg(e, "Agent executable unavailable")}. No task was submitted.`); }
    }
    const fp = sha256(JSON.stringify({ ...req, binding: { ...req.binding, verifiedAt: undefined, capabilities: undefined }, cwd, executable }));
    if (existing) { if (existing.fingerprint !== fp) throw new Error("Request ID was reused with a different task"); return this.#snapshot(existing); }
    const runs = [...this.#runs.values()];
    if (runs.some((i) => i.run.taskId === req.taskId && i.run.runEpoch === req.runEpoch)) throw new Error("Task epoch already has a receipt");
    if (!isMb && runs.some((s) => s.run.quiescent !== true && this.#conflicts(s, cwd, req))) throw new Error("Previous execution cleanup is pending for this workspace");
    if (!isMb && [...this.#live.values()].some((l) => !isTerm(l.stored.run.state) && this.#conflicts(l.stored, cwd, req))) throw new Error("Another task owns write access");
      if (!isMb && req.sessionId && !startupErr && !runs.some((i) =>
        i.run.sessionId === req.sessionId && i.run.taskId === req.taskId && i.run.kind === req.binding.kind &&
        i.run.quiescent === true && i.projectId === req.projectId && i.directoryId === req.directoryId &&
        i.cwd === cwd && i.executable === executable && isTerm(i.run.state))) {
      throw new Error("Native session does not belong to this task and workspace");
    }

    const prep = startupErr || isMb ? { executionCwd: cwd } : this.#prepareWorkspace(req, cwd);
    const roSnap = !startupErr && !isMb && req.readOnly && prep.executionCwd === cwd ? captureRoSnapshot(cwd, prep.scratchNotesDir) : undefined;
    const stored: StoredRun = {
      version: 1, managedProcesses: req.binding.kind !== "grok-bot", fingerprint: fp, cwd, executionCwd: prep.executionCwd,
      workspaceMode: prep.workspaceMode, scratchNotesDir: prep.scratchNotesDir, executable, projectId: req.projectId,
      directoryId: req.directoryId, grantRevision: req.grantRevision, readOnly: req.readOnly,
      run: {
        id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
        sessionId: startupErr ? undefined : req.sessionId, state: "starting", phase: "starting",
        text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
        ...(prep.executionCwd !== cwd ? { stagedCwd: prep.executionCwd } : {}), ...(prep.scratchNotesDir ? { scratchNotesDir: prep.scratchNotesDir } : {}),
      },
    };
    const live = this.#mkLive(stored, req.timeoutMs, roSnap);
    this.#runs.set(stored.run.id, stored); this.#live.set(stored.run.id, live); this.#p.writeSyncIfIdle(stored);
    if (startupErr) { this.#finish(live, "failed", startupErr.message); return this.#snapshot(stored); }
    live.timer = setTimeout(() => { live.driver?.close(); this.#finish(live, "uncertain", "Deadline expired", "timeout"); }, req.timeoutMs);
    live.timer.unref();
    this.#track(this.#launch(live, req).catch(async (err: unknown) => {
      const safe = !live.submitted && ((await runCleanups(live.cleanups)) || (err as { externalAgentQuiescent?: boolean })?.externalAgentQuiescent === true);
      this.#finish(live, live.submitted ? "uncertain" : "failed", errMsg(err, "Startup failed"), live.submitted ? "disconnect" : undefined);
      if (safe) { stored.run.quiescent = true; await this.#p.flush(stored); this.#live.delete(stored.run.id); }
    }));
    return this.#snapshot(stored);
  }

  #addMcpSecrets(mcp: ExternalAgentMcpServer | MainBrainMcpServer): void {
    for (const h of mcp.server.headers) { this.#eph.add(h.value); if (h.value.startsWith("Bearer ")) this.#eph.add(h.value.slice(7)); }
  }

  async #launch(live: LiveRun, req: RunRequest): Promise<void> {
    const { stored, stored: { run } } = live, kind = req.binding.kind;
    if (kind === "dots" || kind === "muse") throw new Error(`${kind} is reserved`);
    if (kind !== "grok-bot" && !stored.executable) throw new Error("Local agent executable unavailable");
    const expired = () => this.#closed || this.#live.get(run.id) !== live || isTerm(run.state);

    let driver: ExternalDriver;
    if (req.mainBrain?.mode === "main_brain") {
      const ctx = this.#context(live, req); live.launched = true;
      const launched = await launchMainBrainAcpTurn({
        ...ctx, stateDir: this.rootDir, request: req, redact: (v) => this.#redact(v),
        toolHandler: async (inv) => {
          if (expired()) throw new Error("Main-brain turn expired");
          const fn = this.#mbHandler ?? this.#handler;
          if (!fn) throw new Error("Main-brain handler unavailable");
          return fn({ ...inv, envId: this.#o.envId });
        },
      });
      live.mcp = launched.mcp; this.#addMcpSecrets(launched.mcp); driver = launched.driver;
    } else {
      if (kind !== "grok-bot" && (req.taskTools || req.allowSubagents || req.hasConnections || req.memoryEnabled) && this.#handler && req.runEpoch >= 1) {
        live.mcp = await startExternalAgentMcp({
          runId: run.id, taskId: req.taskId, runEpoch: req.runEpoch, cwd: stored.cwd,
          allowSubagents: Boolean(req.allowSubagents), hasConnections: Boolean(req.hasConnections),
          memoryEnabled: Boolean(req.memoryEnabled), ...(req.memoryMode ? { memoryMode: req.memoryMode } : {}),
          redact: (v) => this.#redact(v),
          handler: async (inv) => {
            if (expired()) throw new Error("Collaboration scope expired");
            this.#workspace(req);
            try { return await this.#handler!({ ...inv, envId: this.#o.envId }); }
            catch (err) {
              if (inv.name === "kulo_task_report" && /Hub is offline|Hub disconnected|not sent|timed out/i.test(errMsg(err, String(err)))) return this.#recordOfflineReport(live, inv.args);
              throw err;
            }
          },
        });
        this.#addMcpSecrets(live.mcp);
      }
      if (isTerm(run.state)) { await live.mcp?.close(); return; }
      const ctx = this.#context(live, req); live.launched = true;
      driver = kind === "grok-bot" ? await connectGrok(ctx) : (await this.#connectDriver(kind, ctx, false)).driver;
    }
    live.driver = driver;
    for (const wake of live.drvW ?? []) wake(); live.drvW?.clear();
    if (isTerm(run.state)) { driver.close(); await this.#settle(live); }
  }

  #context(live: LiveRun, req: RunRequest): ExternalDriverContext {
    const { stored, stored: { run } } = live, cwd = stored.executionCwd ?? stored.cwd;
    const inputsDir = path.join(this.#reg.scratchRoot, safeSeg(req.taskId), "inputs");
    const trustMode = this.#o.getExecutionTrustMode?.() ?? "sandboxed", blockedEnvNames = [...(this.#o.getBlockedEnvNames?.() ?? [])];
    const roNote = !req.developerInstructions && req.readOnly && !/Workspace Mode:\s*read_only|Read-only mode:/i.test(req.prompt)
      ? "Read-only mode: inspect and analyze only; never modify files or perform write operations." : "";
    return {
      binding: req.binding, executable: stored.executable, cwd, workspaceMode: stored.workspaceMode,
      scratchNotesDir: stored.scratchNotesDir, controlRoot: this.#ctl, projectId: req.projectId, readOnly: req.readOnly,
      trustMode, blockedEnvNames, prompt: [req.prompt, roNote].filter(Boolean).join("\n\n"),
      developerInstructions: req.developerInstructions, attachments: req.attachments, inputsDir,
      overlapsProtected: (c) => this.#overlapsProtected(c), modelId: req.modelId, thinkingLevel: req.thinkingLevel,
      serviceTier: req.serviceTier, sessionId: req.sessionId, runEpoch: req.runEpoch, timeoutMs: req.timeoutMs,
      servers: live.mcp ? [live.mcp.server] : [],
      pipe: async (spec) => {
        const pipe = await (this.#o.pipeFactory ?? createExternalPipeFactory({
          controlRoot: this.#ctl, projectId: req.projectId, kind: req.binding.kind, trustMode, blockedEnvNames,
        }))(spec);
        const cleanup = () => { pipe.close(); return cleanupPipe(pipe); };
        (live.cleanups ??= []).push(cleanup);
        if (isTerm(run.state) || this.#closed) {
          throw Object.assign(new Error("Scope expired during launch"), { externalAgentQuiescent: await cleanup() });
        }
        return pipe;
      },
      registerCleanup: (c) => { (live.cleanups ??= []).push(c); },
      event: (t, v) => this.#event(live, t, v),
      activity: (l) => {
        if (!isTerm(run.state) && Date.now() - (live.lastHb ?? 0) >= 10_000) {
          live.lastHb = Date.now();
          this.#event(live, "state", l || "Working...");
        }
      },
      quota: (snap) => {
        if (stored.fingerprint === "probe" || snap.kind !== run.kind) return;
        const m = mergeQuotaProbeResults(run.latestQuota, snap);
        if (isValidQuotaProbeResult(m)) { run.latestQuota = m; void this.#p.flush(stored); }
      },
      contextUsage: (u, s) => this.#recordScoped(live, s, () => {
        const n = normalizeExternalContextUsage(u);
        if (n) run.contextUsage = n;
      }),
      sessionMode: (m, s) => this.#recordScoped(live, s, () => {
        const c = this.#redact(m).replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 128);
        if (c) run.activeSessionMode = c;
      }),
      session: (sid) => {
        if (typeof sid !== "string" || !sid || sid.length > 512) throw new Error("Invalid session ID");
        run.sessionId = sid;
        void this.#p.flush(stored);
      },
      submitted: () => {
        if (isTerm(run.state) || Date.now() >= (live.deadline ?? Infinity)) throw new Error("Run expired");
        live.submitted = true; run.state = "running";
        if (!run.phase || run.phase === "starting") run.phase = "investigating";
        this.#event(live, "state", "Task accepted");
      },
      complete: (st, err) => this.#finish(live, st, err, st === "uncertain" ? "disconnect" : undefined),
      permission: async (permId, title, choices) => {
        if (isTerm(run.state)) throw new Error("Permission scope expired");
        if (live.perms.has(permId)) throw new Error("Duplicate permission");
        return new Promise<string>((resolve) => {
          live.perms.set(permId, { choices: new Set(choices.map((c) => c.id)), resolve });
          run.state = "waiting"; run.phase = "waiting_permission";
          run.permissions.push({ id: permId, title: this.#redact(title).slice(0, 4000), choices: choices.map((c) => ({ id: c.id, label: this.#redact(c.label).slice(0, 500) })) });
          this.#event(live, "permission", title);
        });
      },
    };
  }

  #redact(v: string): string { return redactWithKnownSecrets(v, this.#eph, this.#sec.get()); }
  #recordScoped(live: LiveRun, scope: { envId: string; sessionId: string; runEpoch: number }, apply: () => void): void {
    const { stored, stored: { run } } = live;
    if (stored.fingerprint !== "probe" && !isTerm(run.state) && this.#live.get(run.id) === live &&
      scope.envId === this.#o.envId && scope.runEpoch === run.runEpoch && run.sessionId && scope.sessionId === run.sessionId) apply();
  }

  #event(live: LiveRun, type: Run["events"][number]["type"], value: string): void {
    const { stored, stored: { run } } = live;
    if (isTerm(run.state)) return;
    const text = this.#redact(value).slice(0, 16_000);
    if (!text) return;
    const ev = { sequence: run.nextSequence++, at: Date.now(), type, text }, bytes = Buffer.byteLength(JSON.stringify(ev), "utf8");
    run.events.push(ev); live.evBytes.push(bytes); live.evBytesTotal += bytes;
    while (run.events.length > 400 || (run.events.length > 0 && 2 + live.evBytesTotal + (run.events.length - 1) > 512_000)) {
      run.events.shift(); live.evBytesTotal -= live.evBytes.shift() ?? 0;
    }
    if (type === "message") run.text = (run.text + text).slice(-256_000);
    if (type === "thought") run.streamingThinking = ((run.streamingThinking ?? "") + text).slice(-128_000);
    run.phase = inferPhase(type, text, run.permissions.length > 0, run.phase);
    if (type === "tool") recordTouchedFiles(run, text, stored.executionCwd ?? stored.cwd);
    if (type === "message" || type === "thought") this.#p.schedule(stored); else void this.#p.flush(stored);
  }

  #finish(live: LiveRun, state: "completed" | "failed" | "cancelled" | "uncertain", error?: string, reason?: ExternalAgentUncertainReason): void {
    const { stored, stored: { run } } = live;
    if (isTerm(run.state)) return;
    run.state = state; if (state === "uncertain" && reason) run.uncertainReason = reason;
    run.quiescent = !live.launched;
    for (const w of [...(live.termW ?? []), ...(live.drvW ?? [])]) w();
    live.termW?.clear(); live.drvW?.clear();
    run.error = error ? this.#redact(error).slice(0, 4000) : undefined;
    run.permissions = []; for (const p of live.perms.values()) p.resolve(""); live.perms.clear();
    if (live.timer) clearTimeout(live.timer);

    const extraIgnored = stored.scratchNotesDir ? [stored.scratchNotesDir] : undefined, staged = this.#staged.get(run.taskId);
    const setRo = (m: string[], discardedFromClone: boolean) => { if (m.length) run.readOnlyViolation = { mutatedPaths: m.slice(0, 50), totalCount: m.length, discardedFromClone }; };
    if (stored.workspaceMode === "staged" && staged && !staged.appliedAt && fs.existsSync(staged.stagedDir)) {
      try {
        const { diff: _d, filteredPath: _f, autoExecPaths: _a, ...summary } = this.#runDiff(staged, 24 * 1024, undefined, extraIgnored);
        run.stagedDiff = { ...summary, unifiedPreview: this.#redact(summary.unifiedPreview).slice(0, 24 * 1024) };
      } catch { /* ignore */ }
    } else if (stored.workspaceMode === "read_only" && stored.executionCwd && stored.executionCwd !== stored.cwd && staged && fs.existsSync(staged.stagedDir)) {
      try {
        const d = this.#runDiff(staged, 4096, undefined, extraIgnored);
        setRo([...new Set([...d.added, ...d.modified, ...d.deleted, ...(d.emptyDirsAdded ?? []), ...(d.emptyDirsDeleted ?? [])])].sort(), true);
      } catch { /* ignore */ }
    } else if (stored.readOnly && live.roBefore && live.roBefore.kind !== "skipped") {
      try {
        const b = live.roBefore, a = captureRoSnapshot(stored.cwd, stored.scratchNotesDir);
        if (a.kind === b.kind) setRo([...new Set([...b.entries.keys(), ...a.entries.keys()])].filter((k) => b.entries.get(k) !== a.entries.get(k)).sort(), false);
      } catch { /* ignore */ }
    }
    run.events.push({ sequence: run.nextSequence++, at: Date.now(), type: state === "failed" || state === "uncertain" ? "error" : "state", text: run.error ?? state });
    if (!live.launched) this.#p.writeSyncIfIdle(stored); else void this.#p.flush(stored);
    if (run.quiescent) this.#live.delete(run.id); else this.#track(this.#settle(live));
    if (live.mcp) this.#track(live.mcp.close());
  }

  async #settle(live: LiveRun): Promise<boolean> {
    const { stored, stored: { run } } = live;
    if (run.quiescent === true) { await this.#p.whenIdle(run.id); return true; }
    if (!isTerm(run.state)) return false;
    return (live.settling ??= (async () => {
      const ok = !live.driver ? await runCleanups(live.cleanups) : (live.driver.close(), await live.driver.cleanup?.().catch(() => false) ?? false);
      const quiescent = ok && run.kind !== "grok-bot";
      if (quiescent && stored.workspaceMode === "read_only" && stored.executionCwd && stored.executionCwd !== stored.cwd) fs.rmSync(stored.executionCwd, { recursive: true, force: true });
      run.quiescent = quiescent; await this.#p.flush(stored);
      if (quiescent) this.#live.delete(run.id);
      return quiescent;
    })().finally(() => { live.settling = undefined; }));
  }

  #track(t: Promise<unknown>): void {
    this.#bg.add(t);
    void t.then(() => this.#bg.delete(t), (e: unknown) => { this.#bg.delete(t); this.#bgErr = e instanceof Error ? e : new Error("Cleanup failed"); });
  }

  async #recordOfflineReport(live: LiveRun, raw: Record<string, unknown>) {
    const { stored, stored: { run } } = live, existing = stored.pendingReports ?? [];
    if (existing.length >= 16) throw new Error("Outbox full");
    const state = String(raw.state);
    if (!["progress", "blocked", "ready", "failed"].includes(state)) throw new Error("Invalid report state");
    const field = (v: unknown, max: number, req: boolean) => {
      if (v === undefined) { if (req) throw new Error("Missing field"); return undefined; }
      if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) throw new Error("Invalid field");
      return v.trim();
    };
    const trimOpt = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
    const summaryRaw = field(raw.summary, 4000, true)!, deliverableRaw = field(raw.deliverable, 60_000, false), questionRaw = field(raw.question, 2000, false);
    const reportId = `outbox-${randomUUID().replace(/-/g, "").slice(0, 20)}`, files: ExternalAgentPendingReportFile[] = [];
    if (raw.files !== undefined) {
      if (!Array.isArray(raw.files) || raw.files.length > 16) throw new Error("Invalid report files");
      const base = canon(stored.executionCwd ?? stored.cwd), scratch = stored.scratchNotesDir ? canon(stored.scratchNotesDir) : undefined;
      const outboxDir = privDir(path.join(this.rootDir, "outbox", sha256(run.id)));
      let total = 0;
      for (const [idx, item] of raw.files.entries()) {
        if (!isObj(item)) throw new Error("Invalid file entry");
        const rawPath = field(item.path, 4096, true)!, c = canon(path.isAbsolute(rawPath) ? rawPath : path.resolve(base, rawPath));
        if (!(within(c, base) || Boolean(scratch && within(c, scratch))) || this.#overlapsProtected(c)) throw new Error(`File escapes workspace: ${rawPath}`);
        const st = fs.lstatSync(c);
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 25 * 1024 * 1024 || (total += st.size) > 50 * 1024 * 1024) {
          throw new Error(`Invalid snapshot file: ${rawPath}`);
        }
        const snapshotPath = path.join(outboxDir, `${reportId}-${idx}-${safeSeg(path.basename(c)).slice(0, 80) || "file"}`);
        const bytes = fs.readFileSync(c);
        fs.writeFileSync(snapshotPath, bytes, { mode: 0o600 });
        const name = trimOpt(item.name, 180), mimeType = trimOpt(item.mime_type, 120), caption = trimOpt(item.caption, 500);
        files.push({
          originalPath: rawPath, snapshotPath, size: bytes.byteLength, sha256: sha256(bytes),
          ...(name ? { name } : {}), ...(mimeType ? { mimeType } : {}), ...(caption ? { caption } : {}),
        });
      }
    }
    const entry: Report = {
      reportId, state: state as Report["state"], summary: this.#redact(summaryRaw), at: Date.now(),
      ...(deliverableRaw ? { deliverable: this.#redact(deliverableRaw) } : {}),
      ...(questionRaw ? { question: this.#redact(questionRaw) } : {}),
      ...(files.length ? { files } : {}),
    };
    stored.pendingReports = [...existing, entry]; await this.#p.flush(stored);
    return {
      recorded: true as const, queuedOffline: true as const, reportId, pendingNativeCompletion: true as const,
      ...(["ready", "blocked", "failed"].includes(state) ? { instruction: "Report recorded. End your turn immediately with one brief sentence." } : {}),
    };
  }

  #snapshot(st: StoredRun, after?: number, compact?: boolean): Run {
    const events = st.run.events.filter((e) => after === undefined || e.sequence > after);
    if (compact) { const { latestQuota: _, ...rest } = st.run; return structuredClone({ ...rest, text: st.run.text.slice(-1600), events: events.slice(-15) }); }
    if (st.pendingReports?.length) return structuredClone({ ...st.run, state: isTerm(st.run.state) ? "running" : st.run.state, pendingReports: st.pendingReports, events });
    return structuredClone({ ...st.run, events });
  }

  async #detect(kind: Kind, requested?: string): Promise<Det> {
    await primeLoginShellPath();
    const base = { kind, installed: false, authenticated: null as boolean | null, models: [], capabilities: externalCapabilities(kind) };
    if (isPersonalExternalAgentKind(kind)) {
      if (kind !== "grok-bot") return { ...base, error: "Reserved local adapter" };
      const app = detectMacApp("Grok Bot.app");
      return { ...base, ...(app.installed ? { desktopAppInstalled: true } : {}), ...(app.version ? { version: app.version } : {}), error: "Experimental: specify local CDP endpoint and Bot ID" };
    }
    let executable: string | undefined;
    try { executable = resolveExternalExecutable(kind, requested); } catch (e) { return { ...base, error: this.#redact(errMsg(e, "Executable unavailable")) }; }
    if (!executable) return { ...base, error: kind === "acp" ? "Custom ACP requires absolute path" : "Local client executable was not found" };
    const flavor = getAcpFlavor(kind);
    let version: string | undefined, authenticated: boolean | null = null;
    try {
      const r = await runBoundedProcess({
        executable, args: [...(flavor?.versionArgs ?? ["--version"])],
        env: preserveWindowsCoreEnv({ HOME: os.homedir(), PATH: augmentedNativePath(process.env.PATH ?? "") }), timeoutMs: 10_000,
      });
      if (!r.overflow && r.code === 0) version = this.#redact(r.output.trim()).slice(0, 200);
    } catch { /* ignore */ }
    if (kind === "claude-code") {
      const s = await detectClaudeAuthStatus(executable, undefined, this.#o.getBlockedEnvNames?.());
      authenticated = s.loggedIn === true ? true : s.loggedIn === false ? (hasClaudeExtAuth() ? null : false) : null;
    } else if (flavor?.detectAuth) authenticated = await flavor.detectAuth(executable, augmentedNativePath(process.env.PATH ?? ""));
    return { ...base, installed: true, executable, version, authenticated };
  }

  async #probe(value: Bind, modelId?: string): Promise<Det> {
    if (value.kind === "grok-bot") return detectGrok(value);
    if (value.kind === "acp" && value.acpArgs !== undefined) {
      const v = validateCustomAcpArgs(value.acpArgs);
      if (!v.ok) return { kind: value.kind, installed: false, authenticated: null, models: [], capabilities: externalCapabilities(value.kind), error: v.error };
    }
    const det = await this.#detect(value.kind, value.executable);
    if (!det.installed || det.authenticated === false) return det;
    const cwd = privDir(path.join(this.#o.rootDir, "external-agent-check"));
    const req: RunRequest = {
      operation: "run", binding: value, taskId: `probe:${randomUUID()}`, runEpoch: 0,
      requestId: `probe:${randomUUID()}`, prompt: "", cwd, readOnly: true, allowSubagents: false, timeoutMs: 30_000, modelId,
    };
    this.#workspace(req);
    const live = this.#mkLive({
      version: 1, fingerprint: "probe", cwd, executable: det.executable!, readOnly: true,
      run: {
        id: req.requestId, taskId: req.taskId, runEpoch: 0, kind: value.kind,
        state: "starting", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
      },
    });
    let driver: ExternalDriver | undefined;
    try {
      const res = await this.#connectDriver(value.kind, this.#context(live, req), true);
      driver = res.driver; det.models = res.models;
      if ("authenticated" in res && typeof res.authenticated === "boolean") det.authenticated = res.authenticated;
    } catch (err) {
      if (value.kind !== "codex" && value.kind !== "claude-code" && isAcpAuthRequiredError(err)) det.authenticated = false;
      else det.error = this.#redact(errMsg(err, "Protocol probe failed"));
    } finally {
      driver?.close();
      if (live.cleanups?.length && !(await runCleanups(live.cleanups))) det.error ??= "Local protocol process cleanup is pending";
    }
    return det;
  }

  async #quota(value: Bind, extSig?: AbortSignal): Promise<Quota> {
    await primeLoginShellPath();
    if (!isQuotaSupportedExternalAgentKind(value.kind)) return quotaStatus(value.kind, "unsupported");
    const redact = (v: string) => this.#redact(v);
    let exe: string | undefined;
    try { exe = resolveExternalExecutable(value.kind, value.executable); } catch (err) { return quotaStatus(value.kind, "unavailable", sanitizeQuotaError(errMsg(err, "Executable unavailable"), redact)); }
    if (!exe) return quotaStatus(value.kind, "unavailable", "Local client executable was not found");
    const ctl = new AbortController(), onAbort = () => ctl.abort();
    if (extSig?.aborted) ctl.abort(); else extSig?.addEventListener("abort", onAbort, { once: true });
    this.#quotas.add(ctl);
    const cwd = privDir(path.join(this.#o.rootDir, "external-agent-quota"));
    const runProbe = (async () => {
      if (value.kind === "codex") {
        return probeCodexQuota({ executable: exe!, cwd, controlRoot: this.#ctl, pipeFactory: this.#o.pipeFactory, signal: ctl.signal, redact });
      }
      if (value.kind === "claude-code") {
        const blocked = this.#o.getBlockedEnvNames?.();
        const auth = await (this.#o.claudeAuthStatus ?? ((e, s) => detectClaudeAuthStatus(e, s, blocked)))(exe!, ctl.signal);
        if (auth.loggedIn === false) return quotaStatus("claude-code", hasClaudeExtAuth() ? "api_key_billing" : "unauthenticated");
        if (auth.loggedIn === true && ((auth.apiProvider && auth.apiProvider !== "firstParty") || (auth.authMethod && auth.authMethod !== "claude.ai" && auth.authMethod !== "oauth"))) {
          return quotaStatus("claude-code", "api_key_billing");
        }
        return (this.#o.claudeQuotaProbe ?? probeClaudeQuota)({
          executable: exe!, cwd, controlRoot: this.#ctl, signal: ctl.signal, redact, blockedEnvNames: blocked,
        });
      }
      const pipeFactory = this.#o.pipeFactory ?? createExternalPipeFactory({
        controlRoot: this.#ctl, kind: "grok", trustMode: this.#o.getExecutionTrustMode?.() ?? "sandboxed", blockedEnvNames: this.#o.getBlockedEnvNames?.(),
      });
      return probeGrokQuota({
        executable: exe!, cwd, pathEnv: augmentedNativePath(process.env.PATH ?? ""), pipeFactory,
        runtimePaths: externalRuntimePaths(exe!), runner: this.#o.grokQuotaRunner, signal: ctl.signal, redact,
      });
    })().finally(() => { extSig?.removeEventListener("abort", onAbort); this.#quotas.delete(ctl); });
    this.#track(runProbe.then(() => undefined, () => undefined));
    const res = await runProbe;
    return isValidQuotaProbeResult(res) ? res : quotaStatus(value.kind, "unavailable", "Quota snapshot failed validation");
  }

  async stopProject(projectId: string): Promise<boolean> {
    return (await this.#stopMatching((i) => i.stored.projectId === projectId, "Project grant revoked")) ||
      [...this.#runs.values()].some((i) => i.projectId === projectId && i.run.quiescent !== true);
  }
  async stopWorkspace(cwd: string): Promise<boolean> {
    const actual = canon(cwd), hit = (d: string) => within(d, actual) || within(actual, d);
    return (await this.#stopMatching((i) => hit(i.stored.cwd), "Workspace cleanup requested")) ||
      [...this.#runs.values()].some((i) => i.run.quiescent !== true && hit(i.cwd));
  }
  async #stopMatching(match: (live: LiveRun) => boolean, msg: string): Promise<boolean> {
    let pending = false;
    for (const live of [...this.#live.values()]) {
      if (!match(live)) continue;
      if (!live.driver) await runCleanups(live.cleanups);
      live.driver?.close(); this.#finish(live, "uncertain", msg, "closed");
      if (!(await this.#settle(live))) pending = true;
    }
    return pending;
  }
  async close(): Promise<void> {
    this.#closed = true; for (const c of this.#quotas) c.abort();
    await this.#stopMatching(() => true, "Env runtime stopped");
    while (this.#bg.size) await Promise.allSettled([...this.#bg]);
    await this.#p.flushAll();
    if (this.#bgErr) throw this.#bgErr;
  }
}
