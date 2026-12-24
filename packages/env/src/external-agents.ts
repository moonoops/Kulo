import { checkRunAdmission, waitForMainBrainSession } from "./external-agent-admission.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { ensurePrivateDir as privDir, isWithinCanonicalDir as within, writePrivateJsonAtomic } from "./platform-fs.js";
import { cleanupRecordedExecutions, hasOrphanedExecution } from "./worker-supervisor.js";
import { ProjectDirectoryRegistry } from "./project-directories.js";
import { acpCapabilityHints, getAcpFlavor, isAcpAuthRequiredError, probeGrokQuota, type GrokQuotaCliRunner } from "./external-agent-acp.js";
import * as D from "./external-agent-drivers.js";
import { connectGrok, detectGrok } from "./external-agent-grok.js";
import * as C from "./external-agent-claude.js";
import {
  startExternalAgentMcp, type ExternalAgentMcpInvocation, type ExternalAgentMcpOptions, type ExternalAgentMcpServer,
  type MainBrainMcpInvocation, type MainBrainMcpServer,
} from "./loopback-mcp-server.js";
import {
  cleanupHermesGatewaysForEnv, ensureMainBrainIsolationDirs, launchMainBrainAcpTurn,
  prepareMainBrainAcpLaunchConfig, resolveMainBrainPosture, resolveMainBrainWorkspace,
} from "./main-brain-acp-host.js";
import * as Q from "./external-agent-quota.js";
import * as R from "./external-agent-rpc.js";
import { isExternalAgentRequest, isExternalAgentResponse } from "./external-agent-validation.js";
import { applyStagedChanges, cloneStagedWorkspace, computeStagedDiff } from "./staged-workspace.js";
import * as S from "./external-agent-persist.js";
import * as Evidence from "./external-agent-evidence.js";
import { answerInput, inputHandlers, type LiveInputs } from "./external-agent-input.js";
import { prepareAgentSkillLaunch, workerExtraArgsForSkillLaunch } from "./skill-projector.js";
import { WarmSessionPool } from "./warm-session-pool.js";

export { isExternalAgentRequest, isExternalAgentResponse };
export type { ClaudeAuthStatusProbe } from "./external-agent-claude.js";
export const EXTERNAL_AGENT_NODE_CAPABILITIES = [
  "external-agents", P.EXTERNAL_AGENT_QUOTA_CAPABILITY, P.EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY, P.EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY,
  P.EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY, P.EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY,
  P.EXTERNAL_AGENT_CLARIFICATION_CAPABILITY, P.EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY,
] as const;
export type ExternalAgentToolPayload = ExternalAgentMcpInvocation | MainBrainMcpInvocation;
export type ExternalAgentToolHandler = (inv: ExternalAgentToolPayload & { envId: string }) => Promise<unknown>;
export type MainBrainToolHandler = (inv: MainBrainMcpInvocation & { envId: string }) => Promise<unknown>;
type RunReq = Extract<P.ExternalAgentRequest, { operation: "run" }>;
interface LiveRun extends LiveInputs {
  sentImages?: boolean; requestedStop?: boolean; resumedSession?: string;
  stored: S.StoredRun; deadline?: number; lastHb?: number; driver?: D.ExternalDriver;
  mcp?: ExternalAgentMcpServer | MainBrainMcpServer; submitted: boolean; launched?: boolean;
  launchDone?: boolean; launchPromise?: Promise<void>; launchCtl?: AbortController; pendingPipes: number;
  roBefore?: S.RoSnap; cleanups?: Array<() => Promise<boolean>>;
  termW?: Set<() => void>; drvW?: Set<() => void>; timer?: NodeJS.Timeout;
  evBytes: number[]; evBytesTotal: number; deltaSeq: number; settling?: Promise<boolean>;
}
const isTerm = S.isTermState;
const rmTree = (p: string) => fs.rmSync(p, { recursive: true, force: true });
const runCleanups = (cs?: Array<() => Promise<boolean>>) =>
  cs?.length ? Promise.all(cs.map((c) => c().catch(() => false))).then((r) => r.every(Boolean)) : Promise.resolve(false);
const emptyDet = (kind: P.ExternalAgentKind, error?: string): P.ExternalAgentDetection =>
  R.defined({ kind, installed: false, authenticated: null, models: [], capabilities: D.externalCapabilities(kind), error });

export interface ExternalAgentServiceOptions {
  envId: string; rootDir: string; projectRegistry: ProjectDirectoryRegistry;
  getExecutionTrustMode?: () => P.ExecutionTrustMode; getBlockedEnvNames?: () => Iterable<string>;
  toolHandler?: ExternalAgentToolHandler; mainBrainToolHandler?: MainBrainToolHandler;
  onStreamDelta?: (delta: P.ExternalAgentStreamDelta) => void;
  pipeFactory?: R.ExternalAgentPipeFactory;
  claudeAuthStatus?: (executable: string, signal?: AbortSignal) => Promise<C.ClaudeAuthStatusProbe>;
  claudeQuotaProbe?: typeof C.probeClaudeQuota; grokQuotaRunner?: GrokQuotaCliRunner;
}

export class ExternalAgentService {
  readonly rootDir: string;
  readonly #o: ExternalAgentServiceOptions;
  readonly #reg: ProjectDirectoryRegistry;
  readonly #ctl: string;
  readonly #runs = new Map<string, S.StoredRun>();
  readonly #staged = new Map<string, S.StoredStagedTask>();
  readonly #live = new Map<string, LiveRun>();
  readonly #mbRuns = new Set<string>();
  readonly #quotas = new Set<AbortController>();
  readonly #eph = new Set<string>();
  readonly #sec = new S.EnvSecretCache();
  readonly #p: S.RunReceiptPersister<S.StoredRun>;
  readonly #warmPool = new WarmSessionPool();
  readonly #hermesHomes = new Set<string>();
  readonly #bg = new Set<Promise<unknown>>();
  readonly #s = {
    closed: false, bgErr: undefined as Error | undefined, recovery: undefined as Promise<void> | undefined,
    handler: undefined as ExternalAgentToolHandler | undefined, mbHandler: undefined as MainBrainToolHandler | undefined,
    deltaHandler: undefined as ((delta: P.ExternalAgentStreamDelta) => void) | undefined,
  };
  readonly #redact = (v: string): string => S.redactWithKnownSecrets(v, this.#eph, this.#sec.get());
  readonly #overlaps = (cand: string): boolean => {
    const root = canon(this.#o.rootDir);
    return this.#reg.protectedPaths().map(canon).some((p) => within(cand, p) && !(p !== root && within(root, p) && within(cand, root)));
  };
  get hasActiveRuns(): boolean { return [...this.#live.values()].some(({ stored }) => !isTerm(stored.run.state)); }
  setToolHandler(h: ExternalAgentToolHandler | undefined): void { this.#s.handler = h; }
  setMainBrainToolHandler(h: MainBrainToolHandler | undefined): void { this.#s.mbHandler = h; }
  setStreamDeltaHandler(h: ((delta: P.ExternalAgentStreamDelta) => void) | undefined): void { this.#s.deltaHandler = h; }

  constructor(o: ExternalAgentServiceOptions) {
    this.#o = o;
    this.#reg = o.projectRegistry;
    this.#ctl = path.join(this.#reg.privateDirectory, "external-executions");
    this.#s.handler = o.toolHandler;
    this.#s.mbHandler = o.mainBrainToolHandler;
    this.rootDir = privDir(path.join(this.#reg.privateDirectory, "external-agents"));
    this.#p = new S.RunReceiptPersister(this.rootDir, R.sha256, (e) => { this.#s.bgErr = e; });
    void D.primeLoginShellPath();
    S.loadStoredReceipts(this.rootDir, this.#runs, this.#staged, this.#p);
  }

  async recover(): Promise<void> {
    return (this.#s.recovery ??= (async () => {
      for (const st of this.#runs.values()) {
        if (!st.managedProcesses || st.run.quiescent === true) continue;
        let pending = false;
        for (const dir of new Set([st.cwd, ...(st.executionCwd ? [st.executionCwd] : [])])) {
          if ((await cleanupRecordedExecutions(this.#ctl, { workspaceDir: dir })) || hasOrphanedExecution(this.#ctl, dir)) pending = true;
        }
        if (!pending) {
          st.run.quiescent = true;
          if (st.workspaceMode === "read_only" && st.executionCwd && st.executionCwd !== st.cwd && fs.existsSync(st.executionCwd)) {
            R.ignore(() => rmTree(st.executionCwd!));
          }
          await this.#p.flush(st);
        }
      }
    })());
  }

  async request(req: P.ExternalAgentRequest, sig?: AbortSignal): Promise<P.ExternalAgentResponse> {
    await this.recover();
    this.#sec.invalidate();
    if (this.#s.closed) throw new Error("Runtime closed");
    if (!isExternalAgentRequest(req)) throw new Error("Invalid external agent request");
    if (sig?.aborted) throw new Error("Request aborted");
    if ((req.operation === "run" || req.operation === "prewarm" || req.operation === "probe")
      && req.binding.kind === "hermes" && process.env.HERMES_HOME?.trim()) {
      this.#hermesHomes.add(process.env.HERMES_HOME.trim());
    }
    if (req.operation === "detect") return { type: "detection", detection: await this.#detect(req.kind, req.executable) };
    if (req.operation === "probe") return { type: "detection", detection: await this.#probe(req.binding, req.modelId) };
    if (req.operation === "prewarm") {
      if (!req.binding.executable || (req.binding.kind === "claude-code" && P.isBundledClaudeSdkExecutable(req.binding.executable))) await D.primeLoginShellPath();
      return { type: "detection", detection: await this.#prewarm(req, sig) };
    }
    if (req.operation === "quota") return { type: "quota", quota: await this.#quota(req.binding, sig) };
    if (req.operation === "run") {
      if (!req.binding.executable || (req.binding.kind === "claude-code" && P.isBundledClaudeSdkExecutable(req.binding.executable))) await D.primeLoginShellPath();
      if (req.sessionId && !this.#runs.has(req.requestId) && req.binding.envId === this.#o.envId) await waitForMainBrainSession(req, this.#live.values(), live =>
        live.stored.cwd === this.#mainBrainCwd(req) && live.stored.executable === D.resolveExternalExecutable(req.binding.kind, req.binding.executable) && this.#settle(live));
      if (this.#s.closed) throw new Error("Runtime closed");
      if (sig?.aborted) throw new Error("Request aborted");
      return { type: "run", run: this.#start(req) };
    }
    if (req.operation === "diff") return { type: "diff", diff: this.#diff(req.taskId, req.filePath) };
    if (req.operation === "apply") return { type: "apply", applied: this.#apply(req) };
    const st = this.#runs.get(req.runId);
    if (!st) throw new Error("Run not found");
    const live = this.#live.get(req.runId);
    const { run } = st;
    if (req.operation === "answer") {
      if (st.projectId) this.#reg.validate(st.projectId, st.cwd, st.grantRevision);
      answerInput(live, run, req);
      if (!req.cancel) Evidence.markObserved(st, "clarification");
      await this.#p.flush(st);
    } else if (req.operation === "respond") {
      const p = live?.perms.get(req.permissionId);
      if (!p || !p.choices.has(req.choiceId)) throw new Error("Permission is no longer active");
      if (st.projectId) this.#reg.validate(st.projectId, st.cwd, st.grantRevision);
      live!.perms.delete(req.permissionId);
      p.resolve(req.choiceId);
      Evidence.markObserved(st, "approval");
      run.permissions = run.permissions.filter((x) => x.id !== req.permissionId);
      if (!run.permissions.length && !run.clarifications?.length && !isTerm(run.state)) Object.assign(run, { state: "running", phase: "investigating" });
      await this.#p.flush(st);
    } else if (req.operation === "steer") {
      if (!live || isTerm(run.state)) throw new Error("Run is no longer active");
      if (!live.driver) {
        await R.waitUntil((live.drvW ??= new Set()), 10_000, () => Boolean(live.driver) || isTerm(run.state), sig);
        if (sig?.aborted) throw new Error("Request aborted");
      }
      if (isTerm(run.state) || !live.driver?.steer || !(await live.driver.steer(req.prompt, req.attachments))) throw new Error("Run is no longer active");
      this.#event(live, "state", "Steered active run");
    } else if (req.operation === "cancel") {
      if (live?.driver && !isTerm(run.state)) {
        try {
          live.requestedStop = true;
          await live.driver.cancel();
        } catch (err) {
          if (!isTerm(run.state)) this.#finish(live, "uncertain", R.errMsg(err, "Cancellation failed"), "disconnect");
        }
        this.#event(live, "state", "Cancellation requested");
        await R.waitUntil((live.termW ??= new Set()), 1_500, () => isTerm(run.state));
        if (!isTerm(run.state)) {
          live.driver.close();
          this.#finish(live, "cancelled", "Cancellation timed out; terminated unresponsive agent");
        }
        await this.#settle(live);
      } else if (live && !live.submitted && !isTerm(run.state)) {
        this.#finish(live, "cancelled", "Cancelled before submission");
        await this.#settle(live);
      } else if (!isTerm(run.state)) throw new Error("Session not cancellable yet");
    } else if (req.operation === "close") {
      if (live) {
        live.launchCtl?.abort();
        live.driver?.close();
        this.#finish(live, "uncertain", "Connection closed", "closed");
        await this.#settle(live);
      }
      if (run.quiescent === true) await this.#p.whenIdle(run.id);
      if (req.discardStaged && run.quiescent === true) {
        const s = this.#staged.get(run.taskId);
        if (s && !s.appliedAt && fs.existsSync(s.stagedDir)) rmTree(s.stagedDir);
        const tableRoot = run.taskId.startsWith("agent-setup-") ? canon(path.join(this.#o.rootDir, "table")) : "";
        const runCwd = tableRoot ? canon(st.cwd) : "";
        if (runCwd && runCwd !== tableRoot && within(runCwd, tableRoot) && fs.existsSync(runCwd)) R.ignore(() => rmTree(runCwd));
      }
    } else if (req.operation === "inspect") {
      if (S.ackPendingReports(st, req.ackReportIds)) await this.#p.flush(st);
      if (live && isTerm(run.state) && run.quiescent !== true && !live.settling && run.kind !== "grok-bot") await this.#settle(live);
      if (run.quiescent === true) await this.#p.whenIdle(run.id);
    }
    return { type: "run", run: this.#snapshot(st, req.operation === "inspect" ? req.afterSequence : undefined, req.operation === "inspect" ? req.compact : undefined) };
  }

  #bindingEnv(v: P.ExternalAgentBinding): void { if (v.envId !== this.#o.envId) throw new Error("Binding belongs to another device"); }
  #pipeFactory(kind: P.ExternalAgentKind, projectId?: string, trustMode?: P.ExecutionTrustMode, blocked?: Iterable<string>): R.ExternalAgentPipeFactory {
    return this.#o.pipeFactory ?? D.createExternalPipeFactory({
      controlRoot: this.#ctl, projectId, kind, trustMode: trustMode ?? this.#o.getExecutionTrustMode?.() ?? "sandboxed",
      blockedEnvNames: blocked ?? this.#o.getBlockedEnvNames?.(),
    });
  }
  #workspace(req: RunReq, expected?: string): string {
    const actual = canon(req.cwd);
    if (expected && (expected !== actual || !fs.existsSync(actual))) throw new Error("Workspace changed");
    if (req.projectId) {
      const g = this.#reg.validate(req.projectId, actual, req.grantRevision);
      if (req.directoryId && g.directoryId !== req.directoryId) throw new Error("Directory grant changed");
    } else {
      if (!within(actual, canon(this.#o.rootDir))) throw new Error("Workspace requires a current project directory grant");
      this.#reg.assertUnregistered(actual);
    }
    if (actual === path.parse(actual).root || actual === canon(os.homedir()) || this.#overlaps(actual)) throw new Error("Workspace overlaps protected data");
    if (!fs.existsSync(actual)) fs.mkdirSync(actual, { recursive: true, mode: 0o700 });
    if (canon(req.cwd) !== actual || !fs.statSync(actual).isDirectory()) throw new Error("Workspace changed");
    if (req.projectId) this.#reg.validate(req.projectId, actual, req.grantRevision);
    return actual;
  }
  #persistStaged(s: S.StoredStagedTask): void { writePrivateJsonAtomic(path.join(this.rootDir, `staged-${R.sha256(s.taskId)}.json`), s, { pretty: false, fsync: false }); }
  #stagedEntry(taskId: string): S.StoredStagedTask {
    const s = this.#staged.get(taskId);
    if (!s || s.workspaceMode !== "staged") throw new Error("No staged workspace");
    return s;
  }
  #diff(taskId: string, filePath?: string) {
    const s = this.#stagedEntry(taskId);
    if (s.appliedAt) throw new Error("Staged changes already merged");
    if (!fs.existsSync(s.stagedDir)) throw new Error("Staged workspace unavailable");
    const d = computeStagedDiff({ sourceDir: s.sourceDir, stagedDir: s.stagedDir, baseline: s.baseline, maxPreviewBytes: 128 * 1024, filePath });
    return { ...d, unifiedPreview: this.#redact(d.unifiedPreview).slice(0, 24 * 1024), diff: this.#redact(d.diff).slice(0, 128 * 1024) };
  }
  #apply(req: Extract<P.ExternalAgentRequest, { operation: "apply" }>) {
    const s = this.#stagedEntry(req.taskId);
    if (s.appliedAt) return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
    if ([...this.#runs.values()].some((i) => i.run.taskId === req.taskId && i.run.quiescent !== true)) throw new Error("Wait for run to finish");
    const g = this.#reg.validate(req.projectId, s.sourceDir, req.grantRevision);
    if (req.directoryId && g.directoryId !== req.directoryId) throw new Error("Project directory changed");
    if (!fs.existsSync(s.stagedDir)) throw new Error("Staged workspace unavailable");
    const res = applyStagedChanges({ sourceDir: s.sourceDir, stagedDir: s.stagedDir, baseline: s.baseline, paths: req.paths, allowConflicts: req.allowConflicts, expectedDigest: req.expectedDigest });
    if (res.cleanedUp) s.appliedAt = Date.now();
    this.#persistStaged(s);
    return res;
  }
  #prepareWs(req: RunReq, src: string): { executionCwd: string; scratchNotesDir?: string; workspaceMode?: P.ExternalWorkspaceMode } {
    const mode = req.workspaceMode;
    if (req.runEpoch <= 0) return { executionCwd: src };
    const scratch = path.join(this.#reg.scratchRoot, S.safeSeg(req.taskId));
    const notes = path.join(scratch, "notes");
    fs.mkdirSync(notes, { recursive: true, mode: 0o700 });
    this.#reg.validateScratch(notes);
    if (!req.projectId || !mode || mode === "direct" || req.binding.kind === "grok-bot") return { executionCwd: src, scratchNotesDir: notes, workspaceMode: mode };
    const stagedDir = path.join(scratch, "staged");
    const prior = this.#staged.get(req.taskId);
    if (prior && !prior.appliedAt && prior.sourceDir === src && prior.workspaceMode === mode && fs.existsSync(stagedDir)) {
      this.#reg.validateScratch(stagedDir);
      return { executionCwd: stagedDir, scratchNotesDir: notes, workspaceMode: mode };
    }
    const baseline = cloneStagedWorkspace(src, stagedDir);
    this.#reg.validateScratch(stagedDir);
    const rec: S.StoredStagedTask = { version: 1, taskId: req.taskId, projectId: req.projectId, sourceDir: src, stagedDir, scratchNotesDir: notes, workspaceMode: mode, baseline };
    this.#staged.set(req.taskId, rec);
    this.#persistStaged(rec);
    return { executionCwd: stagedDir, scratchNotesDir: notes, workspaceMode: mode };
  }
  #conflicts(entry: S.StoredRun, cwd: string, req: RunReq): boolean {
    if (this.#mbRuns.has(entry.run.id) || entry.run.taskId.startsWith("main-brain-conv-")) return false;
    if (!within(cwd, entry.cwd) && !within(entry.cwd, cwd)) return false;
    const reqIso = Boolean(req.projectId) && req.workspaceMode === "read_only" && req.runEpoch > 0;
    const entIso = entry.workspaceMode === "read_only" && Boolean(entry.executionCwd) && entry.executionCwd !== entry.cwd;
    return !(reqIso && entIso && entry.run.taskId !== req.taskId);
  }
  #mkLive(stored: S.StoredRun, ms?: number, roBefore?: S.RoSnap): LiveRun {
    return R.defined({ stored, deadline: ms ? Date.now() + ms : undefined, submitted: false, pendingPipes: 0, launchCtl: new AbortController(), roBefore, perms: new Map(), questions: new Map(), evBytes: [], evBytesTotal: 0, deltaSeq: 0 });
  }
  #connectDriver(kind: P.ExternalAgentKind, ctx: D.ExternalDriverContext, probe: boolean) {
    return kind === "codex" ? D.connectCodex(ctx, probe)
      : kind === "claude-code" ? C.connectClaude(ctx, probe)
        : kind === "pi" ? D.connectPi(ctx, probe, { stateDir: this.rootDir })
          : D.connectAcp(ctx, probe);
  }

  #mainBrainCwd(req: RunReq) {
    const posture = resolveMainBrainPosture(req.binding.kind, req.mainBrain!.posture);
    return resolveMainBrainWorkspace(req, posture, this.#reg) ?? ensureMainBrainIsolationDirs(this.rootDir, req.mainBrain!.agentName).workspaceDir;
  }
  #start(req: RunReq): P.ExternalAgentRun {
    const { binding, taskId, runEpoch, requestId, projectId, directoryId, grantRevision, readOnly, timeoutMs, sessionId } = req;
    this.#bindingEnv(binding);
    const isMb = req.mainBrain?.mode === "main_brain";
    if (req.workspaceMode === "staged" && (isMb || !projectId || runEpoch < 1 || binding.kind === "grok-bot")) {
      throw new Error("Staged workspace requires a project and supported ticket execution");
    }
    let cwd = "", startupErr: Error | undefined;
    if (isMb) {
      try { cwd = this.#mainBrainCwd(req); }
      catch (e) {
        cwd = path.join(this.rootDir, "main-brain-workspace");
        startupErr = e instanceof Error ? e : new Error("Main-brain isolation failed");
      }
    } else cwd = this.#workspace(req);
    const existing = this.#runs.get(requestId);
    let executable = existing?.executable ?? "";
    if (!existing && !startupErr) {
      try {
        executable = D.resolveExternalExecutable(binding.kind, binding.executable) ?? "";
      } catch (e) {
        executable = binding.executable ?? "";
        startupErr = new Error(`Local ${binding.kind} client could not start: ${R.errMsg(e, "Agent executable unavailable")}. No task was submitted.`);
      }
    }
    const fp = checkRunAdmission(req, this.#runs, cwd, executable);
    if (existing) return this.#snapshot(existing);
    const runs = [...this.#runs.values()];
    if (!isMb && runs.some((s) => s.run.quiescent !== true && this.#conflicts(s, cwd, req))) throw new Error("Previous execution cleanup is pending for this workspace");
    if (!isMb && [...this.#live.values()].some((l) => !isTerm(l.stored.run.state) && this.#conflicts(l.stored, cwd, req))) throw new Error("Another task owns write access");
    if (sessionId && !startupErr) {
      const previous = runs.filter((i) => i.run.sessionId === sessionId && i.run.kind === binding.kind);
      if ((!isMb || binding.kind === "codex" || projectId || previous.some((i) => i.projectId)) && !previous.some((i) =>
        Evidence.matchesChatThread(i, req, executable) && i.run.taskId === taskId && i.run.quiescent === true && isTerm(i.run.state) && i.cwd === cwd && i.executable === executable &&
        i.projectId === projectId && i.directoryId === directoryId && i.grantRevision === grantRevision)) {
        throw new Error("Native session does not belong to this task and workspace");
      }
    }
    const prep = startupErr || isMb ? { executionCwd: cwd } : this.#prepareWs(req, cwd);
    const roSnap = !startupErr && !isMb && readOnly && prep.executionCwd === cwd ? S.captureRoSnapshot(cwd, prep.scratchNotesDir) : undefined;
    const stored: S.StoredRun = {
      version: 1, managedProcesses: binding.kind !== "grok-bot", fingerprint: fp, cwd, executionCwd: prep.executionCwd,
      workspaceMode: prep.workspaceMode, scratchNotesDir: prep.scratchNotesDir, executable, projectId, directoryId, grantRevision, readOnly,
      run: R.defined({
        id: requestId, taskId, runEpoch, kind: binding.kind, sessionId: startupErr ? undefined : sessionId,
        state: "starting" as const, phase: "starting" as const, text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
        stagedCwd: prep.executionCwd !== cwd ? prep.executionCwd : undefined, scratchNotesDir: prep.scratchNotesDir,
      }),
    };
    stored.evidence = Evidence.initialEvidence(req, executable);
    this.#p.admit(stored);
    const live = this.#mkLive(stored, timeoutMs, roSnap);
    live.resumedSession = sessionId;
    if (isMb) {
      this.#mbRuns.add(requestId);
      while (this.#mbRuns.size > 512) this.#mbRuns.delete(this.#mbRuns.values().next().value!);
    }
    this.#runs.set(requestId, stored);
    this.#live.set(requestId, live);
    if (startupErr) {
      this.#finish(live, "failed", startupErr.message);
      return this.#snapshot(stored);
    }
    live.timer = setTimeout(() => {
      live.driver?.close();
      this.#finish(live, "uncertain", "Deadline expired", "timeout");
    }, timeoutMs).unref();
    live.launchPromise = this.#launch(live, req).catch(async (err: unknown) => {
      const hasCleanups = Boolean(live.cleanups?.length);
      const cleanupOk = hasCleanups ? await runCleanups(live.cleanups) : live.pendingPipes === 0;
      const safe = !live.submitted && (cleanupOk || (err as { externalAgentQuiescent?: boolean })?.externalAgentQuiescent === true);
      if (live.mcp) await live.mcp.close().catch(() => {});
      this.#finish(live, live.submitted ? "uncertain" : "failed", R.errMsg(err, "Startup failed"), live.submitted ? "disconnect" : undefined);
      if (safe) {
        stored.run.quiescent = true;
        await this.#p.flush(stored);
        this.#live.delete(requestId);
      }
    }).finally(() => { live.launchDone = true; });
    this.#track(live.launchPromise);
    return this.#snapshot(stored);
  }

  #addMcpSecrets(mcp: ExternalAgentMcpServer | MainBrainMcpServer): void {
    for (const h of mcp.server.headers) {
      this.#eph.add(h.value);
      if (h.value.startsWith("Bearer ")) this.#eph.add(h.value.slice(7));
    }
  }

  async #launch(live: LiveRun, req: RunReq): Promise<void> {
    const { stored } = live;
    const { run } = stored;
    const kind = req.binding.kind;
    if (kind === "dots" || kind === "muse" || kind === "gemini-agent") throw new Error(`${kind} runs via Hub Personal Bridge`);
    if (kind !== "grok-bot" && !stored.executable) throw new Error("Local agent executable unavailable");
    const expired = () => this.#s.closed || this.#live.get(run.id) !== live || isTerm(run.state);
    let driver: D.ExternalDriver;
    if (req.mainBrain?.mode === "main_brain") {
      live.launched = true;
      const trustMode = this.#o.getExecutionTrustMode?.() ?? "sandboxed";
      const blockedEnvNames = this.#o.getBlockedEnvNames?.();
      const rawWarmFactory = this.#pipeFactory(kind, req.projectId, trustMode, blockedEnvNames);
      const launched = await launchMainBrainAcpTurn({
        ...this.#context(live, req), permission: undefined, stateDir: this.rootDir, request: req, redact: this.#redact,
        projectRegistry: this.#reg, warmPool: this.#warmPool,
        warmPipeFactory: async (spec) => {
          if (expired() || live.launchCtl?.signal.aborted) {
            throw Object.assign(new Error("Scope expired during launch"), { externalAgentQuiescent: true });
          }
          live.pendingPipes += 1;
          try {
            const p = await rawWarmFactory(spec);
            if (expired() || live.launchCtl?.signal.aborted) {
              p.close();
              throw Object.assign(new Error("Scope expired during launch"), { externalAgentQuiescent: await R.cleanupPipe(p).catch(() => false) });
            }
            return p;
          } finally {
            live.pendingPipes = Math.max(0, live.pendingPipes - 1);
          }
        },
        toolHandler: async (inv) => {
          if (expired() || (kind === "codex" && !live.submitted)) throw new Error("Main-brain turn expired");
          const fn = this.#s.mbHandler ?? this.#s.handler;
          if (!fn) throw new Error("Main-brain handler unavailable");
          const result = await fn({ ...inv, envId: this.#o.envId });
          if (inv.name === "kulo_dispatch" && R.asObj(result).ticket) Evidence.markObserved(stored, "delegation");
          return result;
        },
      });
      live.mcp = launched.mcp;
      this.#addMcpSecrets(launched.mcp);
      driver = launched.driver;
    } else {
      if (kind !== "grok-bot" && (req.taskTools || req.allowSubagents || req.hasConnections || req.memoryEnabled || req.enabledMcpTools?.length || req.browserPoolEnabled || req.desktopEnabled || req.androidAvailable) && this.#s.handler && req.runEpoch >= 1) {
        const extMcpOpts: ExternalAgentMcpOptions = R.defined({
          runId: run.id, taskId: req.taskId, runEpoch: req.runEpoch, cwd: stored.cwd,
          allowSubagents: Boolean(req.allowSubagents), hasConnections: Boolean(req.hasConnections),
          memoryEnabled: Boolean(req.memoryEnabled), memoryMode: req.memoryMode, redact: this.#redact,
          enabledTools: req.enabledMcpTools, browserPoolEnabled: req.browserPoolEnabled,
          desktopEnabled: req.desktopEnabled, androidAvailable: req.androidAvailable,
          handler: async (inv: ExternalAgentMcpInvocation) => {
            if (expired() || (req.modelRequirement && !live.submitted)) throw new Error("Collaboration scope expired");
            this.#workspace(req, stored.cwd);
            try {
              return await this.#s.handler!({ ...inv, envId: this.#o.envId });
            } catch (err) {
              if (inv.name !== "kulo_task_report" || !/Hub is offline|Hub disconnected|not sent|timed out/i.test(R.errMsg(err, String(err)))) throw err;
              const { entry, result } = S.buildOfflineReport(stored, this.rootDir, inv.args, this.#overlaps, this.#redact);
              stored.pendingReports = [...(stored.pendingReports ?? []), entry];
              await this.#p.flush(stored);
              return result;
            }
          },
        });
        live.mcp = await startExternalAgentMcp(extMcpOpts);
        this.#addMcpSecrets(live.mcp);
      }
      if (isTerm(run.state)) return void (await live.mcp?.close());
      const ctx = this.#context(live, req);
      live.launched = true;
      driver = kind === "grok-bot" ? await connectGrok(ctx) : (await this.#connectDriver(kind, ctx, false)).driver;
    }
    live.driver = driver;
    R.wakeAll(live.drvW, true);
    if (isTerm(run.state)) {
      driver.close();
      await this.#settle(live);
    }
  }

  #context(live: LiveRun, req: RunReq): D.ExternalDriverContext {
    const { stored } = live;
    const { run } = stored;
    const { binding, projectId, readOnly, developerInstructions, attachments, modelId, thinkingLevel, serviceTier, sessionId, runEpoch, timeoutMs } = req;
    const trustMode = this.#o.getExecutionTrustMode?.() ?? "sandboxed";
    const blockedEnvNames = [...(this.#o.getBlockedEnvNames?.() ?? [])];
    const isProbe = stored.fingerprint === "probe";
    const assertWorkspace = !isProbe && projectId && !req.mainBrain ? () => { this.#workspace(req, stored.cwd); } : undefined;
    assertWorkspace?.();
    if (!isProbe && !req.mainBrain) for (const bundle of req.skillBundlePaths ?? []) this.#reg.assertNoOtherProject(bundle, projectId, true);
    const skillCfg = !isProbe && req.mainBrain?.mode !== "main_brain" && req.skillBundlePaths?.length
      ? prepareAgentSkillLaunch({
        stateDir: this.rootDir, kind: binding.kind, workspaceDir: stored.executionCwd ?? stored.cwd,
        skillBundlePaths: req.skillBundlePaths,
      })
      : undefined;
    const workerExtraArgs = workerExtraArgsForSkillLaunch(binding.kind, skillCfg);
    const mergedDevInstructions = [
      developerInstructions?.trim(),
      !isProbe && req.livingSummary?.trim() ? `# Living Summary\n${req.livingSummary.trim()}` : undefined,
      skillCfg?.indexPrompt ? `${skillCfg.indexPrompt}${skillCfg.nativeSkillDirs.length ? `\nNative skill dirs: ${skillCfg.nativeSkillDirs.join(", ")}` : ""}` : undefined,
    ].filter(Boolean).join("\n\n") || undefined;
    const roNote = !mergedDevInstructions && readOnly && !/Workspace Mode:\s*read_only|Read-only mode:/i.test(req.prompt)
      ? "Read-only mode: inspect and analyze only; never modify files or perform write operations." : "";
    return {
      binding, executable: stored.executable, cwd: stored.executionCwd ?? stored.cwd,
      workspaceMode: stored.workspaceMode, scratchNotesDir: stored.scratchNotesDir, controlRoot: this.#ctl,
      projectId, assertWorkspace, readOnly, trustMode, blockedEnvNames, prompt: [req.prompt, roNote].filter(Boolean).join("\n\n"),
      ...(workerExtraArgs?.length ? { extraArgs: workerExtraArgs } : {}),
      developerInstructions: mergedDevInstructions, attachments, inputsDir: path.join(this.#reg.scratchRoot, S.safeSeg(req.taskId), "inputs"),
      overlapsProtected: this.#overlaps, modelId, thinkingLevel, serviceTier, sessionId, runEpoch, timeoutMs,
      modelRequirement: req.modelRequirement, accountRefDir: this.rootDir,
      connectionCheck: req.taskId.startsWith("agent-setup-") && req.requestId === req.taskId + ":verify",
      servers: live.mcp ? [live.mcp.server] : [],
      pipe: async (spec) => {
        if (isTerm(run.state) || this.#s.closed || live.launchCtl?.signal.aborted) {
          throw Object.assign(new Error("Scope expired during launch"), { externalAgentQuiescent: true });
        }
        live.pendingPipes += 1;
        let pipe: R.ExternalAgentPipe;
        try {
          pipe = await this.#pipeFactory(binding.kind, projectId, trustMode, blockedEnvNames)(spec);
        } finally {
          live.pendingPipes = Math.max(0, live.pendingPipes - 1);
        }
        const cleanup = () => {
          pipe.close();
          return R.cleanupPipe(pipe);
        };
        (live.cleanups ??= []).push(cleanup);
        if (isTerm(run.state) || this.#s.closed || live.launchCtl?.signal.aborted) throw Object.assign(new Error("Scope expired during launch"), { externalAgentQuiescent: await cleanup() });
        return pipe;
      },
      registerCleanup: (c) => { (live.cleanups ??= []).push(c); },
      event: (t, v) => this.#event(live, t, v),
      activity: (l) => {
        if (isTerm(run.state) || Date.now() - (live.lastHb ?? 0) < 10_000) return;
        live.lastHb = Date.now();
        this.#event(live, "state", l || "Working...");
      },
      quota: (snap) => {
        if (stored.fingerprint === "probe" || snap.kind !== run.kind) return;
        const m = Q.mergeQuotaProbeResults(run.latestQuota, snap);
        if (!Q.isValidQuotaProbeResult(m)) return;
        run.latestQuota = m;
        void this.#p.flush(stored);
      },
      contextUsage: (u, s) => this.#setScoped(live, s, "contextUsage", P.normalizeExternalContextUsage(u)),
      tokenUsage: (u, sessionId) => this.#setScoped(live, { envId: binding.envId, sessionId, runEpoch }, "tokenUsage", P.addExternalAgentTokenUsage(run.tokenUsage, u)),
      sessionMode: (m, s) => this.#setScoped(live, s, "activeSessionMode", R.stripCtrl(this.#redact(m), 128) || undefined),
      compacted: () => { if (!isTerm(run.state) && !run.compacted) { run.compacted = true; this.#emitDelta(live, { compacted: true }); void this.#p.flush(stored); } },
      session: (sid) => {
        if (typeof sid !== "string" || !sid || sid.length > 512) throw new Error("Invalid session ID");
        run.sessionId = sid;
        this.#emitDelta(live, { state: run.state, sessionId: sid });
        void this.#p.flush(stored);
      },
      observe: (ev) => {
        Evidence.recordNativeIdentity(stored, ev);
        if (ev.sentImages) live.sentImages = true;
      },
      submitted: (confirmedModelId) => {
        if (isTerm(run.state) || Date.now() >= (live.deadline ?? Infinity)) throw new Error("Run expired");
        if (req.modelRequirement && req.modelRequirement.modelId !== confirmedModelId) throw new Error("Exact model not confirmed");
        // This wire field is reserved for Codex's exact-model verification.
        if (run.kind === "codex" && confirmedModelId) run.confirmedModelId = confirmedModelId;
        live.submitted = true;
        run.state = "running";
        if (!run.phase || run.phase === "starting") run.phase = "investigating";
        this.#event(live, "state", "Task accepted");
      },
      complete: (st, err) => {
        if (st === "cancelled" && live.requestedStop && !isTerm(run.state)) Evidence.markObserved(stored, "stop");
        this.#finish(live, st, err, st === "uncertain" ? "disconnect" : undefined);
      },
      ...inputHandlers(live, run, assertWorkspace, this.#redact, (type, text) => this.#event(live, type, text)),
    };
  }

  #emitDelta(
    live: LiveRun,
    patch: Omit<P.ExternalAgentStreamDelta, "envId" | "runId" | "taskId" | "runEpoch" | "sequence">,
  ): void {
    const { stored } = live;
    if (stored.fingerprint === "probe" || (!this.#o.onStreamDelta && !this.#s.deltaHandler)) return;
    const { run } = stored;
    const delta: P.ExternalAgentStreamDelta = {
      envId: this.#o.envId, runId: run.id, taskId: run.taskId, runEpoch: run.runEpoch,
      sequence: ++live.deltaSeq, ...patch,
    };
    if (this.#o.onStreamDelta) R.ignore(() => this.#o.onStreamDelta!(delta));
    if (this.#s.deltaHandler) R.ignore(() => this.#s.deltaHandler!(delta));
  }
  #setScoped<K extends "contextUsage" | "tokenUsage" | "activeSessionMode">(
    live: LiveRun, sc: { envId: string; sessionId: string; runEpoch: number }, key: K, val: P.ExternalAgentRun[K] | undefined,
  ): void {
    const { stored } = live;
    const { run } = stored;
    if (val && stored.fingerprint !== "probe" && !isTerm(run.state) && this.#live.get(run.id) === live &&
      sc.envId === this.#o.envId && sc.runEpoch === run.runEpoch && run.sessionId && sc.sessionId === run.sessionId) run[key] = val;
  }
  #event(live: LiveRun, type: P.ExternalAgentRun["events"][number]["type"], val: string): void {
    const { stored } = live;
    const { run } = stored;
    if (isTerm(run.state)) return;
    const text = this.#redact(val).slice(0, 16_000);
    if (!text) return;
    const ev = { sequence: run.nextSequence++, at: Date.now(), type, text };
    const bytes = Buffer.byteLength(JSON.stringify(ev), "utf8");
    run.events.push(ev);
    live.evBytes.push(bytes);
    live.evBytesTotal += bytes;
    while (run.events.length > 400 || (run.events.length > 0 && 2 + live.evBytesTotal + (run.events.length - 1) > 512_000)) {
      run.events.shift();
      live.evBytesTotal -= live.evBytes.shift() ?? 0;
    }
    if (type === "message") run.text = (run.text + text).slice(-256_000);
    if (type === "thought") run.streamingThinking = ((run.streamingThinking ?? "") + text).slice(-128_000);
    run.phase = S.inferPhase(type, text, run.permissions.length > 0, run.phase);
    if (type === "tool") S.recordTouchedFiles(run, text, stored.executionCwd ?? stored.cwd);
    this.#emitDelta(live, {
      event: ev, state: run.state,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      ...(type === "message" ? { textDelta: text } : {}),
      ...(type === "thought" ? { thinkingDelta: text } : {}),
    });
    if (type === "message" || type === "thought") this.#p.schedule(stored);
    else void this.#p.flush(stored);
  }
  #finish(live: LiveRun, state: "completed" | "failed" | "cancelled" | "uncertain", error?: string, reason?: P.ExternalAgentUncertainReason): void {
    const { stored } = live;
    const { run } = stored;
    if (isTerm(run.state)) return;
    live.launchCtl?.abort();
    run.state = state;
    if (state === "uncertain" && reason) run.uncertainReason = reason;
    run.quiescent = !live.launched;
    R.wakeAll(live.termW, true);
    R.wakeAll(live.drvW, true);
    run.error = error ? this.#redact(error).slice(0, 4000) : undefined;
    Evidence.recordCompletion(stored, !!live.resumedSession && live.resumedSession === run.sessionId, !!live.sentImages);
    run.permissions = [];
    for (const p of live.perms.values()) p.resolve("");
    live.perms.clear();
    delete run.clarifications;
    for (const resolve of live.questions.values()) resolve(undefined);
    live.questions.clear();
    clearTimeout(live.timer);
    S.recordFinishWorkspaceDiff(stored, this.#staged.get(run.taskId), live.roBefore, this.#redact);
    const finEv = { sequence: run.nextSequence++, at: Date.now(), type: state === "failed" || state === "uncertain" ? "error" : "state", text: run.error ?? state } as const;
    run.events.push(finEv);
    this.#emitDelta(live, {
      event: finEv, state: run.state,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      ...(run.contextUsage ? { contextUsage: run.contextUsage } : {}), ...(run.compacted ? { compacted: true } : {}),
      ...(run.tokenUsage ? { tokenUsage: run.tokenUsage } : {}),
      ...(run.error ? { error: run.error } : {}),
    });
    if (!live.launched) this.#p.writeSyncIfIdle(stored);
    else void this.#p.flush(stored);
    if (run.quiescent) this.#live.delete(run.id);
    else this.#track(this.#settle(live));
    if (live.mcp) this.#track(live.mcp.close());
  }
  async #settle(live: LiveRun): Promise<boolean> {
    const { stored } = live;
    const { run } = stored;
    if (run.quiescent === true) return this.#p.whenIdle(run.id).then(() => true);
    if (!isTerm(run.state)) return false;
    return (live.settling ??= (async () => {
      live.launchCtl?.abort();
      live.driver?.close();
      if (!live.driver && live.cleanups?.length) await runCleanups(live.cleanups);
      if (!live.driver && !live.launchDone && live.launchPromise) {
        await Promise.race([live.launchPromise.catch(() => {}), new Promise<void>((r) => { setTimeout(r, 500).unref(); })]);
      }
      live.driver?.close();
      const ok = live.driver
        ? (await live.driver.cleanup?.().catch(() => false) ?? false)
        : (live.cleanups?.length ? await runCleanups(live.cleanups) : Boolean(live.launchDone && live.pendingPipes === 0));
      const q = ok && run.kind !== "grok-bot";
      if (q && stored.workspaceMode === "read_only" && stored.executionCwd && stored.executionCwd !== stored.cwd) rmTree(stored.executionCwd);
      run.quiescent = q;
      await this.#p.flush(stored);
      if (q) this.#live.delete(run.id);
      return q;
    })().finally(() => { live.settling = undefined; }));
  }
  #track(t: Promise<unknown>): void {
    const p = t.catch((e: unknown) => { this.#s.bgErr = e instanceof Error ? e : new Error("Cleanup failed"); }).finally(() => this.#bg.delete(p));
    this.#bg.add(p);
  }
  #snapshot(st: S.StoredRun, after?: number, compact?: boolean): P.ExternalAgentRun {
    const events = st.run.events.filter((e) => after === undefined || e.sequence > after);
    if (compact) {
      const { latestQuota: _, ...rest } = st.run;
      return structuredClone({ ...rest, text: st.run.text.slice(-1600), events: events.slice(-15) });
    }
    if (st.pendingReports?.length) return structuredClone({ ...st.run, state: isTerm(st.run.state) ? "running" : st.run.state, pendingReports: st.pendingReports, events });
    return structuredClone({ ...st.run, events });
  }

  #resolveExe(kind: P.ExternalAgentKind, req?: string): { exe?: string; err?: string } {
    try {
      const exe = D.resolveExternalExecutable(kind, req);
      return exe ? { exe } : { err: kind === "acp" ? "Custom ACP requires absolute path" : "Local client executable was not found" };
    } catch (e) {
      return { err: this.#redact(R.errMsg(e, "Executable unavailable")) };
    }
  }
  async #detect(kind: P.ExternalAgentKind, requested?: string): Promise<P.ExternalAgentDetection> {
    await D.primeLoginShellPath();
    const base = emptyDet(kind);
    if (P.isPersonalExternalAgentKind(kind)) {
      if (kind !== "grok-bot") return { ...base, error: "Reserved local adapter" };
      const app = S.detectMacApp("Grok Bot.app");
      return R.defined({ ...base, desktopAppInstalled: app.installed || undefined, version: app.version, error: "Experimental: specify local CDP endpoint and Bot ID" });
    }
    const { exe, err } = this.#resolveExe(kind, requested);
    if (!exe) return { ...base, error: err };
    const flavor = getAcpFlavor(kind);
    const rawVersion = await R.readExternalVersion(exe, D.augmentedNativePath(process.env.PATH ?? ""), flavor?.versionArgs);
    const version = rawVersion ? this.#redact(rawVersion).slice(0, 200) : undefined;
    let authenticated: boolean | null = null;
    if (kind === "claude-code") {
      const s = await C.detectClaudeAuthStatus(exe, undefined, this.#o.getBlockedEnvNames?.());
      authenticated = s.loggedIn === true ? true : s.loggedIn === false ? (C.hasClaudeExtAuth() ? null : false) : null;
    } else if (kind === "pi") authenticated = D.detectPiAuthenticated();
    else if (flavor?.detectAuth) authenticated = await flavor.detectAuth(exe, D.augmentedNativePath(process.env.PATH ?? ""));
    const capabilityHints = kind === "claude-code" || kind === "codex"
      ? { nativeWebSearch: true, imageInput: true, nativeBrowser: false, posture: "isolated_brain" as const }
      : kind === "pi" ? D.PI_CAPABILITY_HINTS : acpCapabilityHints(kind);
    return R.defined({ ...base, installed: true, executable: exe, version, authenticated, capabilityHints });
  }

  async #probe(val: P.ExternalAgentBinding, modelId?: string): Promise<P.ExternalAgentDetection> {
    this.#bindingEnv(val);
    if (val.kind === "grok-bot") return detectGrok(val);
    if (val.kind === "acp" && val.acpArgs !== undefined) {
      const v = P.validateCustomAcpArgs(val.acpArgs);
      if (!v.ok) return emptyDet(val.kind, v.error);
    }
    const det = await this.#detect(val.kind, val.executable);
    if (!det.installed || det.authenticated === false) return det;
    const cwd = privDir(path.join(this.#o.rootDir, "external-agent-check"));
    const req: RunReq = {
      operation: "run", binding: val, taskId: `probe:${randomUUID()}`, runEpoch: 0,
      requestId: `probe:${randomUUID()}`, prompt: "", cwd, readOnly: true, allowSubagents: false, timeoutMs: 30_000, modelId,
    };
    this.#workspace(req);
    const live = this.#mkLive({
      version: 1, fingerprint: "probe", cwd, executable: det.executable!, readOnly: true,
      run: { id: req.requestId, taskId: req.taskId, runEpoch: 0, kind: val.kind, state: "starting", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false },
    });
    let driver: D.ExternalDriver | undefined;
    try {
      const res = await this.#connectDriver(val.kind, this.#context(live, req), true);
      driver = res.driver;
      det.models = res.models;
      if ("accountRef" in res && P.isExternalAccountRef(res.accountRef)) det.accountRef = res.accountRef;
      if ("authenticated" in res && typeof res.authenticated === "boolean") det.authenticated = res.authenticated;
      if ("capabilityHints" in res && res.capabilityHints) Evidence.setWireHints(det, res.capabilityHints);
    } catch (err) {
      if (val.kind !== "codex" && val.kind !== "claude-code" && isAcpAuthRequiredError(err)) det.authenticated = false;
      else det.error = this.#redact(R.errMsg(err, "Protocol probe failed"));
    } finally {
      driver?.close();
      if (live.cleanups?.length && !(await runCleanups(live.cleanups))) det.error ??= "Local protocol process cleanup is pending";
      if (det.error) delete det.accountRef;
      Evidence.attachMatchingHistory(det, val, this.#runs.values());
      if (val.kind === "codex" && det.authenticated === true && det.accountRef && det.version && det.models.some((m) => P.isExactModelId(m.id))) {
        det.capabilities.mainBrain = true;
      }
    }
    return det;
  }

  async #prewarm(
    req: Extract<P.ExternalAgentRequest, { operation: "prewarm" }>, sig?: AbortSignal,
  ): Promise<P.ExternalAgentDetection> {
    this.#bindingEnv(req.binding);
    await D.primeLoginShellPath();
    const { kind } = req.binding;
    if (req.mainBrain) resolveMainBrainWorkspace(req, resolveMainBrainPosture(kind, req.mainBrain.posture), this.#reg);
    const base = emptyDet(kind);
    if (P.isPersonalExternalAgentKind(kind)) {
      return { ...base, error: kind === "grok-bot" ? "Experimental: specify local CDP endpoint and Bot ID" : "Reserved local adapter" };
    }
    const { exe, err } = this.#resolveExe(kind, req.binding.executable);
    if (!exe) return { ...base, error: err };
    if (kind === "codex" || kind === "claude-code" || kind === "pi" || getAcpFlavor(kind)?.disableWarmPoolWithMcp) return this.#detect(kind, exe);
    if (sig?.aborted) throw new Error("Request aborted");
    const isMb = req.mainBrain?.mode === "main_brain";
    const trustMode = this.#o.getExecutionTrustMode?.() ?? "sandboxed";
    const blockedEnvNames = [...(this.#o.getBlockedEnvNames?.() ?? [])];
    const prep = isMb
      ? prepareMainBrainAcpLaunchConfig({
        stateDir: this.rootDir, kind, agentName: req.mainBrain!.agentName, posture: req.mainBrain!.posture,
        cwd: req.cwd, skillBundlePaths: req.skillBundlePaths, projectRegistry: this.#reg,
      })
      : undefined;
    const cwd = prep?.cwd ?? privDir(path.join(this.#o.rootDir, "external-agent-check"));
    const det: P.ExternalAgentDetection = R.defined({
      ...base, installed: true, executable: exe, capabilityHints: acpCapabilityHints(kind),
    });
    try {
      const res = await D.connectAcp({
        binding: req.binding, executable: exe, cwd,
        readOnly: prep ? prep.readOnly : true,
        noLocalClient: prep ? prep.noLocalClient : false,
        extraArgs: prep?.extraArgs,
        warmEnv: prep?.warmEnv,
        warmPosture: prep?.posture,
        warmIsolationKey: prep?.warmIsolationKey,
        warmPool: this.#warmPool,
        warmPipeFactory: this.#pipeFactory(kind, undefined, trustMode, blockedEnvNames),
        prewarmOnly: true,
        prompt: "", modelId: req.modelId, thinkingLevel: req.thinkingLevel, timeoutMs: 30_000, servers: [],
        pipe: this.#pipeFactory(kind, undefined, trustMode, blockedEnvNames),
        event: () => {}, session: () => {}, submitted: () => {}, complete: () => {},
        permission: async () => "",
      }, false);
      det.models = res.models;
      if (res.capabilityHints) Evidence.setWireHints(det, res.capabilityHints);
    } catch (e) {
      if (isAcpAuthRequiredError(e)) det.authenticated = false;
      else det.error = this.#redact(R.errMsg(e, "Prewarm failed"));
    }
    return det;
  }

  async #quota(val: P.ExternalAgentBinding, extSig?: AbortSignal): Promise<P.ExternalAgentQuotaProbeResult> {
    this.#bindingEnv(val);
    await D.primeLoginShellPath();
    if (!P.isQuotaSupportedExternalAgentKind(val.kind)) return Q.quotaStatus(val.kind, "unsupported");
    const { exe, err } = this.#resolveExe(val.kind, val.executable);
    if (!exe) return Q.quotaStatus(val.kind, "unavailable", err ? Q.sanitizeQuotaError(err, this.#redact) : undefined);
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (extSig?.aborted) ctl.abort();
    else extSig?.addEventListener("abort", onAbort, { once: true });
    this.#quotas.add(ctl);
    const cwd = privDir(path.join(this.#o.rootDir, "external-agent-quota"));
    const runProbe = (async () =>
      val.kind === "codex"
        ? D.probeCodexQuota({ executable: exe, cwd, controlRoot: this.#ctl, pipeFactory: this.#o.pipeFactory, signal: ctl.signal, redact: this.#redact })
        : val.kind === "claude-code"
          ? C.probeClaudeQuotaWithAuth({
            executable: exe, cwd, controlRoot: this.#ctl, signal: ctl.signal, redact: this.#redact,
            blockedEnvNames: this.#o.getBlockedEnvNames?.(), authStatus: this.#o.claudeAuthStatus, quotaProbe: this.#o.claudeQuotaProbe,
          })
          : probeGrokQuota({
            executable: exe, cwd, pathEnv: D.augmentedNativePath(process.env.PATH ?? ""), pipeFactory: this.#pipeFactory("grok"),
            runtimePaths: D.externalRuntimePaths(exe), runner: this.#o.grokQuotaRunner, signal: ctl.signal, redact: this.#redact,
          })
    )().finally(() => {
      extSig?.removeEventListener("abort", onAbort);
      this.#quotas.delete(ctl);
    });
    this.#track(runProbe.then(() => undefined, () => undefined));
    const res = await runProbe;
    return Q.isValidQuotaProbeResult(res) ? res : Q.quotaStatus(val.kind, "unavailable", "Quota snapshot failed validation");
  }

  stopProject(projectId: string): Promise<boolean> { return this.#stopMatching((s) => s.projectId === projectId, "Project grant revoked"); }
  stopWorkspace(cwd: string): Promise<boolean> {
    const actual = canon(cwd);
    return this.#stopMatching((s) => within(s.cwd, actual) || within(actual, s.cwd), "Workspace cleanup requested");
  }
  async #stopMatching(match: (s: S.StoredRun) => boolean, msg: string): Promise<boolean> {
    let pending = false;
    for (const live of [...this.#live.values()]) {
      if (!match(live.stored)) continue;
      if (!live.driver) await runCleanups(live.cleanups);
      live.driver?.close();
      this.#finish(live, "uncertain", msg, "closed");
      if (!(await this.#settle(live))) pending = true;
    }
    return pending || [...this.#runs.values()].some((i) => i.run.quiescent !== true && match(i));
  }
  async close(): Promise<void> {
    this.#s.closed = true;
    for (const c of this.#quotas) c.abort();
    await this.#stopMatching(() => true, "Env runtime stopped");
    await this.#warmPool.closeAll();
    while (this.#bg.size) await Promise.allSettled([...this.#bg]);
    await cleanupHermesGatewaysForEnv(this.rootDir, this.#hermesHomes).catch(() => {});
    await this.#p.flushAll();
    if (this.#s.bgErr) throw this.#s.bgErr;
  }
}
