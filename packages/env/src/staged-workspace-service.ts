import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  redactSensitiveText, type StagedWorkspaceApplyResult, type StagedWorkspaceDiffDetail, type StagedWorkspacePrepareResult,
} from "@kulo/protocol";
import { canonicalExecutionPath } from "./isolation.js";
import { isWithinCanonicalDir, writePrivateJsonAtomic } from "./platform-fs.js";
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

function assertValidTaskId(taskId: string): string {
  if (typeof taskId !== "string" || !/^[A-Za-z0-9:_.-]{1,200}$/.test(taskId) || ["__proto__", "constructor", "prototype"].includes(taskId)) {
    throw new Error("Invalid staged workspace task ID");
  }
  return taskId;
}

export class StagedWorkspaceService {
  readonly rootDir: string;
  readonly #options: StagedWorkspaceServiceOptions;
  readonly #records = new Map<string, StoredBuiltInStagedTask>();
  #loaded = false;

  constructor(options: StagedWorkspaceServiceOptions) {
    this.#options = options;
    this.rootDir = options.rootDir ?? path.join(options.projectRegistry.privateDirectory, "staged-workspaces");
  }

  #redact(value: string): string {
    return redactSensitiveText(this.#options.redact ? this.#options.redact(value) : value);
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!fs.existsSync(this.rootDir)) return;
    for (const file of fs.readdirSync(this.rootDir)) {
      if (!file.startsWith("staged-") || !file.endsWith(".json")) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(this.rootDir, file), "utf8")) as StoredBuiltInStagedTask;
        if (p?.version === 1 && typeof p.taskId === "string" && typeof p.projectId === "string" &&
            typeof p.sourceDir === "string" && typeof p.stagedDir === "string" && p.baseline && typeof p.baseline === "object") {
          this.#records.set(p.taskId, p);
        }
      } catch { /* ignore corrupted stale record files */ }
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
      this.#options.projectRegistry.validateScratch(record.stagedDir);
      fs.rmSync(record.stagedDir, { recursive: true, force: true });
    }
    record.discardedAt = Date.now();
    this.#persist(record);
  }

  prepare(input: { taskId: string; projectId: string; sourceDir: string; directoryId?: string; grantRevision?: number; fresh?: boolean }): StagedWorkspacePrepareResult {
    const prior = this.#lookup(input.taskId);
    const grant = this.#options.projectRegistry.validate(input.projectId, input.sourceDir, input.grantRevision);
    if (input.directoryId && grant.directoryId !== input.directoryId) throw new Error("Project directory identity changed before staged workspace preparation");
    if (!input.fresh && prior && !prior.appliedAt && !prior.discardedAt &&
        prior.projectId === input.projectId && prior.sourceDir === grant.workspaceDir && fs.existsSync(prior.stagedDir)) {
      this.#options.projectRegistry.validateScratch(prior.stagedDir);
      return { stagedCwd: canonicalExecutionPath(prior.stagedDir), reused: true };
    }
    const stagedDir = path.join(this.#options.projectRegistry.scratchRoot, "staged", input.taskId.replace(/[^A-Za-z0-9._-]/g, "_"));
    const warnings: string[] = [];
    const baseline = cloneStagedWorkspace(grant.workspaceDir, stagedDir, {
      onWarning: (msg) => warnings.push(msg), maxNonCowBytes: this.#options.maxNonCowBytes,
      maxNonCowFiles: this.#options.maxNonCowFiles, forceNonCow: this.#options.forceNonCow,
    });
    this.#options.projectRegistry.validateScratch(stagedDir);
    const canonicalStagedDir = canonicalExecutionPath(stagedDir);
    const record: StoredBuiltInStagedTask = {
      version: 1, taskId: input.taskId, projectId: input.projectId, sourceDir: grant.workspaceDir,
      stagedDir: canonicalStagedDir, baseline, createdAt: Date.now(),
    };
    this.#records.set(input.taskId, record);
    this.#persist(record);
    return { stagedCwd: canonicalStagedDir, reused: false, ...(warnings.length ? { warnings } : {}) };
  }

  validateStagedCwd(taskId: string, projectId: string, candidateCwd: string, grantRevision?: number): { stagedDir: string; sourceDir: string } {
    const record = this.#lookup(taskId);
    if (!record || record.projectId !== projectId || record.appliedAt || record.discardedAt) {
      throw new Error("Staged workspace for this task is missing, applied, or discarded");
    }
    const grant = this.#options.projectRegistry.validate(projectId, record.sourceDir, grantRevision);
    if (grant.workspaceDir !== record.sourceDir) throw new Error("Project workspace binding changed; staged copy is stale");
    this.#options.projectRegistry.validateScratch(record.stagedDir);
    if (!fs.existsSync(record.stagedDir)) throw new Error("Staged workspace directory is no longer available on disk");
    const stagedDir = canonicalExecutionPath(record.stagedDir);
    if (!isWithinCanonicalDir(canonicalExecutionPath(candidateCwd), stagedDir)) {
      throw new Error("Worker execution path is outside the task's authorized staged workspace");
    }
    return { stagedDir, sourceDir: record.sourceDir };
  }

  diff(taskId: string, filePath?: string): StagedWorkspaceDiffDetail {
    const record = this.#lookup(taskId);
    if (!record) throw new Error("No staged workspace is recorded for this task");
    if (record.appliedAt) throw new Error("Staged workspace changes were already merged");
    if (record.discardedAt) throw new Error("Staged workspace was already discarded");
    if (!fs.existsSync(record.stagedDir)) throw new Error("Staged workspace directory is no longer available");
    const detail = computeStagedDiff({
      sourceDir: record.sourceDir, stagedDir: record.stagedDir, baseline: record.baseline,
      filePath, maxPreviewBytes: filePath ? 128 * 1024 : 24 * 1024,
    });
    return { ...detail, unifiedPreview: this.#redact(detail.unifiedPreview).slice(0, 24 * 1024), diff: this.#redact(detail.diff).slice(0, 128 * 1024) };
  }

  apply(input: { taskId: string; projectId: string; directoryId?: string; grantRevision?: number; paths?: string[]; allowConflicts?: boolean }): StagedWorkspaceApplyResult {
    const record = this.#lookup(input.taskId);
    if (!record || record.projectId !== input.projectId) throw new Error("No staged workspace is recorded for this task");
    if (record.appliedAt) return { appliedAdded: [], appliedModified: [], appliedDeleted: [], cleanedUp: true };
    if (record.discardedAt) throw new Error("Staged workspace was already discarded");
    const grant = this.#options.projectRegistry.validate(input.projectId, record.sourceDir, input.grantRevision);
    if (input.directoryId && grant.directoryId !== input.directoryId) throw new Error("Project directory identity changed before staged merge");
    if (!fs.existsSync(record.stagedDir)) throw new Error("Staged workspace directory is no longer available");
    const applied = applyStagedChanges({
      sourceDir: record.sourceDir, stagedDir: record.stagedDir, baseline: record.baseline,
      paths: input.paths, allowConflicts: input.allowConflicts,
    });
    if (applied.cleanedUp) record.appliedAt = Date.now();
    this.#persist(record);
    return applied;
  }

  discard(taskId: string, projectId?: string): { discarded: boolean } {
    const record = this.#lookup(taskId);
    if (!record) return { discarded: false };
    if (projectId && record.projectId !== projectId) throw new Error("Staged workspace belongs to another project");
    this.#markDiscarded(record);
    return { discarded: true };
  }

  discardProject(projectId: string): void {
    this.#ensureLoaded();
    for (const record of this.#records.values()) {
      if (record.projectId !== projectId || record.appliedAt || record.discardedAt) continue;
      try { this.#markDiscarded(record); } catch { /* best-effort cleanup */ }
    }
  }
}
