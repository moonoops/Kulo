import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  redactSensitiveText, type ExternalAgentRequest, type ExternalWorkspaceMode, type StagedWorkspaceApplyResult, type StagedWorkspaceDiffDetail, type StagedWorkspacePrepareResult,
} from "@kulo/protocol";
import { safeSeg, type StoredRun, type StoredStagedTask } from "./external-agent-persist.js";
import { sha256 } from "./external-agent-rpc.js";
import { canonicalExecutionPath } from "./isolation.js";
import { isWithinCanonicalDir, tryJson, trySync, writePrivateJsonAtomic } from "./platform-fs.js";
import type { ProjectDirectoryRegistry } from "./project-directories.js";
import { applyStagedChanges, cloneStagedWorkspace, computeStagedDiff, type WorkspaceManifest } from "./staged-workspace.js";

interface StoredBuiltInStagedTask {
  version: 1; taskId: string; projectId: string; sourceDir: string; stagedDir: string;
  baseline: WorkspaceManifest; createdAt: number; appliedAt?: number; discardedAt?: number;
}
export interface StagedWorkspaceServiceOptions {
  projectRegistry: ProjectDirectoryRegistry; rootDir?: string; redact?: (value: string) => string;
  maxNonCowBytes?: number; maxNonCowFiles?: number; forceNonCow?: boolean;
}

const hashId = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
const assertValidTaskId = (id: string): string => {
  if (typeof id !== "string" || !/^[A-Za-z0-9:_.-]{1,200}$/.test(id) || ["__proto__", "constructor", "prototype"].includes(id)) {
    throw new Error("Invalid staged workspace task ID");
  }
  return id;
};

export class StagedWorkspaceService {
  readonly rootDir: string;
  readonly #options: StagedWorkspaceServiceOptions;
  readonly #reg: ProjectDirectoryRegistry;
  readonly #records = new Map<string, StoredBuiltInStagedTask>();
  #loaded = false;

  constructor(options: StagedWorkspaceServiceOptions) {
    this.#options = options;
    this.#reg = options.projectRegistry;
    this.rootDir = options.rootDir ?? path.join(this.#reg.privateDirectory, "staged-workspaces");
  }

  #redact = (v: string) => redactSensitiveText(this.#options.redact ? this.#options.redact(v) : v);
  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!fs.existsSync(this.rootDir)) return;
    for (const file of fs.readdirSync(this.rootDir)) {
      if (!file.startsWith("staged-") || !file.endsWith(".json")) continue;
      const p = trySync(() => tryJson<StoredBuiltInStagedTask>(fs.readFileSync(path.join(this.rootDir, file), "utf8")));
      if (p?.version === 1 && typeof p.taskId === "string" && typeof p.projectId === "string" &&
          typeof p.sourceDir === "string" && typeof p.stagedDir === "string" && p.baseline && typeof p.baseline === "object") {
        this.#records.set(p.taskId, p);
      }
    }
  }
  #lookup(taskId: string): StoredBuiltInStagedTask | undefined {
    this.#ensureLoaded();
    return this.#records.get(assertValidTaskId(taskId));
  }
  #persist(record: StoredBuiltInStagedTask): void {
    writePrivateJsonAtomic(path.join(this.rootDir, `staged-${hashId(record.taskId)}.json`), record, { pretty: false, fsync: false });
  }
  #markDiscarded(record: StoredBuiltInStagedTask): void {
    if (fs.existsSync(record.stagedDir)) {
      this.#reg.validateScratch(record.stagedDir);
      fs.rmSync(record.stagedDir, { recursive: true, force: true });
    }
    record.discardedAt = Date.now();
    this.#persist(record);
  }
  #requireActive(taskId: string, projectId?: string, allowApplied = false): StoredBuiltInStagedTask {
    const r = this.#lookup(taskId);
    if (!r || (projectId !== undefined && r.projectId !== projectId)) throw new Error("No staged workspace is recorded for this task");
    if (!allowApplied && r.appliedAt) throw new Error("Staged workspace changes were already merged");
    if (r.discardedAt) throw new Error("Staged workspace was already discarded");
    return r;
  }

  prepare(input: { taskId: string; projectId: string; sourceDir: string; directoryId?: string; grantRevision?: number; fresh?: boolean }): StagedWorkspacePrepareResult {
    const prior = this.#lookup(input.taskId);
    const grant = this.#reg.validate(input.projectId, input.sourceDir, input.grantRevision);
    if (input.directoryId && grant.directoryId !== input.directoryId) throw new Error("Working directory identity changed before staged workspace preparation");
    if (!input.fresh && prior && !prior.appliedAt && !prior.discardedAt &&
        prior.projectId === input.projectId && prior.sourceDir === grant.workspaceDir && fs.existsSync(prior.stagedDir)) {
      this.#reg.validateScratch(prior.stagedDir);
      return { stagedCwd: canonicalExecutionPath(prior.stagedDir), reused: true };
    }
    const stagedDir = path.join(this.#reg.scratchRoot, "staged", input.taskId.replace(/[^A-Za-z0-9._-]/g, "_"));
    const warnings: string[] = [];
    const baseline = cloneStagedWorkspace(grant.workspaceDir, stagedDir, {
      onWarning: (msg) => warnings.push(msg), maxNonCowBytes: this.#options.maxNonCowBytes,
      maxNonCowFiles: this.#options.maxNonCowFiles, forceNonCow: this.#options.forceNonCow,
    });
    this.#reg.validateScratch(stagedDir);
    const canonicalStagedDir = canonicalExecutionPath(stagedDir);
    const record: StoredBuiltInStagedTask = {
      version: 1, taskId: input.taskId, projectId: input.projectId, sourceDir: grant.workspaceDir,
      stagedDir: canonicalStagedDir, baseline, createdAt: Date.now(),
    };
    this.#records.set(input.taskId, record);
    this.#persist(record);
    return { stagedCwd: canonicalStagedDir, reused: false, ...(warnings.length && { warnings }) };
  }

  validateStagedCwd(taskId: string, projectId: string, candidateCwd: string, grantRevision?: number): { stagedDir: string; sourceDir: string } {
    const r = this.#lookup(taskId);
    if (!r || r.projectId !== projectId || r.appliedAt || r.discardedAt) throw new Error("Staged workspace for this task is missing, applied, or discarded");
    const grant = this.#reg.validate(projectId, r.sourceDir, grantRevision);
    if (grant.workspaceDir !== r.sourceDir) throw new Error("The working directory changed. The staged copy is stale.");
    this.#reg.validateScratch(r.stagedDir);
    if (!fs.existsSync(r.stagedDir)) throw new Error("Staged workspace directory is no longer available on disk");
    const stagedDir = canonicalExecutionPath(r.stagedDir);
    if (!isWithinCanonicalDir(canonicalExecutionPath(candidateCwd), stagedDir)) {
      throw new Error("Worker execution path is outside the task's authorized staged workspace");
    }
    return { stagedDir, sourceDir: r.sourceDir };
  }

  diff(taskId: string, filePath?: string): StagedWorkspaceDiffDetail {
    const r = this.#requireActive(taskId);
    if (!fs.existsSync(r.stagedDir)) throw new Error("Staged workspace directory is no longer available");
    const detail = computeStagedDiff({
      sourceDir: r.sourceDir, stagedDir: r.stagedDir, baseline: r.baseline,
      filePath, maxPreviewBytes: filePath ? 128 * 1024 : 24 * 1024,
    });
    return { ...detail, unifiedPreview: this.#redact(detail.unifiedPreview).slice(0, 24 * 1024), diff: this.#redact(detail.diff).slice(0, 128 * 1024) };
  }

  apply(input: { expectedDigest?: string; taskId: string; projectId: string; directoryId?: string; grantRevision?: number; paths?: string[]; allowConflicts?: boolean }): StagedWorkspaceApplyResult {
    const r = this.#requireActive(input.taskId, input.projectId, true);
    if (r.appliedAt) return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
    const grant = this.#reg.validate(input.projectId, r.sourceDir, input.grantRevision);
    if (input.directoryId && grant.directoryId !== input.directoryId) throw new Error("Working directory identity changed before staged merge");
    if (!fs.existsSync(r.stagedDir)) throw new Error("Staged workspace directory is no longer available");
    const applied = applyStagedChanges({ sourceDir: r.sourceDir, stagedDir: r.stagedDir, baseline: r.baseline, paths: input.paths, allowConflicts: input.allowConflicts, expectedDigest: input.expectedDigest });
    if (applied.cleanedUp) r.appliedAt = Date.now();
    this.#persist(r);
    return applied;
  }

  discard(taskId: string, projectId?: string): { discarded: boolean } {
    const r = this.#lookup(taskId);
    if (!r) return { discarded: false };
    if (projectId && r.projectId !== projectId) throw new Error("Staged workspace belongs to another directory grant");
    this.#markDiscarded(r);
    return { discarded: true };
  }

  discardProject(projectId: string): void {
    this.#ensureLoaded();
    for (const r of this.#records.values()) if (r.projectId === projectId && !r.appliedAt && !r.discardedAt) trySync(() => this.#markDiscarded(r));
  }
}

// External runs use their own v1 receipts and full task hashes. The caller owns
// the recovered records and run lifecycle, separate from built-in workspaces.
function persistStaged(rootDir: string, s: StoredStagedTask): void {
  writePrivateJsonAtomic(path.join(rootDir, `staged-${sha256(s.taskId)}.json`), s, { pretty: false, fsync: false });
}

function stagedEntry(staged: ReadonlyMap<string, StoredStagedTask>, taskId: string): StoredStagedTask {
  const s = staged.get(taskId);
  if (!s || s.workspaceMode !== "staged") throw new Error("No staged workspace");
  return s;
}

export function diffExternalWorkspace(
  staged: ReadonlyMap<string, StoredStagedTask>, redact: (v: string) => string, taskId: string, filePath?: string,
) {
  const s = stagedEntry(staged, taskId);
  if (s.appliedAt) throw new Error("Staged changes already merged");
  if (!fs.existsSync(s.stagedDir)) throw new Error("Staged workspace unavailable");
  const d = computeStagedDiff({ sourceDir: s.sourceDir, stagedDir: s.stagedDir, baseline: s.baseline, maxPreviewBytes: 128 * 1024, filePath });
  return { ...d, unifiedPreview: redact(d.unifiedPreview).slice(0, 24 * 1024), diff: redact(d.diff).slice(0, 128 * 1024) };
}

export function applyExternalWorkspace(
  req: Extract<ExternalAgentRequest, { operation: "apply" }>, reg: ProjectDirectoryRegistry,
  rootDir: string, staged: ReadonlyMap<string, StoredStagedTask>, runs: Iterable<StoredRun>,
) {
  const s = stagedEntry(staged, req.taskId);
  if (s.appliedAt) return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
  if ([...runs].some((i) => i.run.taskId === req.taskId && i.run.quiescent !== true)) throw new Error("Wait for run to finish");
  const g = reg.validate(req.projectId, s.sourceDir, req.grantRevision);
  if (req.directoryId && g.directoryId !== req.directoryId) throw new Error("Working directory changed");
  if (!fs.existsSync(s.stagedDir)) throw new Error("Staged workspace unavailable");
  const res = applyStagedChanges({ sourceDir: s.sourceDir, stagedDir: s.stagedDir, baseline: s.baseline, paths: req.paths, allowConflicts: req.allowConflicts, expectedDigest: req.expectedDigest });
  if (res.cleanedUp) s.appliedAt = Date.now();
  persistStaged(rootDir, s);
  return res;
}

export function prepareExternalWorkspace(
  req: Extract<ExternalAgentRequest, { operation: "run" }>, src: string, reg: ProjectDirectoryRegistry,
  rootDir: string, staged: Map<string, StoredStagedTask>,
): { executionCwd: string; scratchNotesDir?: string; workspaceMode?: ExternalWorkspaceMode } {
  const mode = req.workspaceMode;
  if (req.runEpoch <= 0) return { executionCwd: src };
  const scratch = path.join(reg.scratchRoot, safeSeg(req.taskId));
  const notes = path.join(scratch, "notes");
  fs.mkdirSync(notes, { recursive: true, mode: 0o700 });
  reg.validateScratch(notes);
  if (!req.projectId || !mode || mode === "direct" || req.binding.kind === "grok-bot") return { executionCwd: src, scratchNotesDir: notes, workspaceMode: mode };
  const stagedDir = path.join(scratch, "staged");
  const prior = staged.get(req.taskId);
  if (prior && !prior.appliedAt && prior.sourceDir === src && prior.workspaceMode === mode && fs.existsSync(stagedDir)) {
    reg.validateScratch(stagedDir);
    return { executionCwd: stagedDir, scratchNotesDir: notes, workspaceMode: mode };
  }
  const baseline = cloneStagedWorkspace(src, stagedDir);
  reg.validateScratch(stagedDir);
  const rec: StoredStagedTask = { version: 1, taskId: req.taskId, projectId: req.projectId, sourceDir: src, stagedDir, scratchNotesDir: notes, workspaceMode: mode, baseline };
  staged.set(req.taskId, rec);
  persistStaged(rootDir, rec);
  return { executionCwd: stagedDir, scratchNotesDir: notes, workspaceMode: mode };
}
