import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ExecutionTrustMode, ProjectDirectoryGrant, ProjectDirectoryListing } from "@kulo/protocol";
import { canonicalDefaultProtectedPaths, canonicalExecutionPath as canon, isApplicationPrivatePath as isPriv } from "./isolation.js";
import { isWithinCanonicalDir as within, writePrivateJsonAtomic } from "./platform-fs.js";
import { dropShadowCheckpoints } from "./shadow-checkpoints.js";

interface StoredGrant extends ProjectDirectoryGrant { operationId: string; revoked?: boolean }
interface GrantState { version: 1; grants: Record<string, StoredGrant>; operations: Record<string, ProjectDirectoryGrant> }
export interface AuthorizeDirectoryInput { projectId: string; path: string; create?: boolean; operationId: string; revision?: number }

const UNAVAIL = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
class ProtectedDirError extends Error {}
export class ProjectDirectoryUnavailableError extends Error { readonly code = "project_directory_unavailable"; }

const checkId = (v: string, k: string) => { if (typeof v !== "string" || !/^[a-zA-Z0-9:_.-]{1,200}$/.test(v) || RESERVED.has(v)) throw new Error(`Invalid ${k}`); };
const isUnavail = (e: unknown) => UNAVAIL.has((e as NodeJS.ErrnoException).code ?? "");
const dirOp = <T>(fn: () => T): T => {
  try { return fn(); }
  catch (e) { if (isUnavail(e)) throw new ProjectDirectoryUnavailableError(e instanceof Error ? e.message : "Working directory unavailable"); throw e; }
};
function absDir(v: string) {
  if (typeof v !== "string" || v.length > 8192 || /[\x00-\x1f\x7f]/.test(v) || !path.isAbsolute(v)) throw new Error("Working directory path must be absolute");
  return dirOp(() => canon(v));
}
function dirId(dir: string) {
  const st = dirOp(() => fs.statSync(dir, { bigint: true }));
  if (!st.isDirectory()) throw new ProjectDirectoryUnavailableError("Path is not a directory");
  return createHash("sha256").update(`${process.platform}:${st.dev}:${st.ino}:${process.platform === "win32" ? dir.toLowerCase() : dir}`).digest("hex");
}

export class ProjectDirectoryRegistry {
  readonly filePath: string; readonly scratchRoot: string; readonly privateDirectory: string;
  readonly #deviceId: string; readonly #getProt: () => readonly string[];
  readonly #getCore?: () => readonly string[]; readonly #getTrust?: () => ExecutionTrustMode;
  #state: GrantState = { version: 1, grants: {}, operations: {} };

  constructor(o: {
    deviceId: string; filePath: string; scratchRoot: string; getProtectedPaths?: () => readonly string[];
    getCoreProtectedPaths?: () => readonly string[]; getExecutionTrustMode?: () => ExecutionTrustMode;
  }) {
    this.filePath = path.resolve(o.filePath); this.privateDirectory = path.dirname(this.filePath);
    this.#deviceId = o.deviceId; this.scratchRoot = canon(o.scratchRoot);
    if (isPriv(this.privateDirectory) || isPriv(this.scratchRoot)) throw new ProtectedDirError("Overlaps protected application data");
    this.#getProt = o.getProtectedPaths ?? (() => []); this.#getCore = o.getCoreProtectedPaths; this.#getTrust = o.getExecutionTrustMode;
    if (!fs.existsSync(this.filePath)) return;
    const st = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as GrantState;
    if (st.version !== 1 || !st.grants || !st.operations || Array.isArray(st.grants) || Array.isArray(st.operations)) throw new Error("Invalid grant registry");
    for (const g of Object.values(st.grants)) {
      checkId(g.projectId, "directory grant ID");
      if (typeof g.workspaceDir !== "string" || !path.isAbsolute(g.workspaceDir) || !Number.isSafeInteger(g.revision) || g.revision < 1) throw new Error("Invalid persisted grant");
    }
    this.#state = st;
  }

  checkpointProtectedPaths(projectId: string) {
    const others = Object.values(this.#state.grants).filter(g => g.projectId !== projectId).map(g => g.workspaceDir);
    return [...this.protectedPaths(), ...others];
  }
  checkpointsEnabled() { return this.#getTrust?.() === "trusted"; }
  isCurrentGrant(grant: ProjectDirectoryGrant) {
    const current = this.#state.grants[grant.projectId];
    return Boolean(current && !current.revoked && current.revision === grant.revision && current.directoryId === grant.directoryId);
  }
  coreProtectedPaths(): readonly string[] { return this.#getCore?.() ?? []; }
  protectedPaths(): string[] {
    return this.#getTrust?.() === "trusted"
      ? [this.privateDirectory, ...this.coreProtectedPaths()].map(canon)
      : [...canonicalDefaultProtectedPaths(), ...[this.privateDirectory, ...this.#getProt()].map(canon)];
  }
  #activeGrants = () => Object.values(this.#state.grants).filter((g) => !g.revoked);
  #checkAllowed(dir: string, granting: boolean, prot = this.protectedPaths()) {
    if (granting && (dir === path.parse(dir).root || dir === canon(os.homedir()))) throw new Error("Cannot select filesystem or home root");
    if (this.#getTrust?.() !== "trusted" && isPriv(dir)) throw new ProtectedDirError("Overlaps protected application data");
    const root = path.dirname(this.scratchRoot);
    if (prot.some((e) => within(dir, e) && !(e !== root && within(root, e) && within(dir, root)))) {
      throw new ProtectedDirError("Overlaps protected device data");
    }
  }
  #grant = (projectId: string, workspaceDir: string, directoryId: string, revision: number): ProjectDirectoryGrant =>
    ({ projectId, workspaceDir, directoryId, revision, scratchRoot: this.scratchRoot, platform: process.platform });
  #commit(fn: () => void) {
    const prev = structuredClone(this.#state); fn();
    try { writePrivateJsonAtomic(this.filePath, this.#state, { pretty: false, fsync: false }); }
    catch (e) { this.#state = prev; throw e; }
  }

  list(directory?: string): ProjectDirectoryListing {
    const cur = absDir(directory ?? os.homedir()), prot = this.protectedPaths();
    this.#checkAllowed(cur, false, prot);
    if (!fs.statSync(cur).isDirectory()) throw new Error("Path is not a directory");
    const entries: ProjectDirectoryListing["entries"] = [];
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const cand = path.join(cur, e.name);
      try {
        const real = absDir(cand); this.#checkAllowed(real, false, prot);
        if (fs.statSync(real).isDirectory()) entries.push({ name: e.name, path: cand });
      } catch (err) { if (!(err instanceof ProtectedDirError || err instanceof ProjectDirectoryUnavailableError || isUnavail(err))) throw err; }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const parent = path.dirname(cur);
    return { deviceId: this.#deviceId, path: cur, parentPath: parent === cur ? null : parent, entries };
  }

  authorize(i: AuthorizeDirectoryInput): ProjectDirectoryGrant {
    checkId(i.projectId, "directory grant ID"); checkId(i.operationId, "operation ID");
    const dir = absDir(i.path), { grants, operations } = this.#state;
    this.#checkAllowed(dir, true);
    const rec = operations[i.operationId];
    if (rec) {
      const cur = grants[i.projectId];
      if (rec.projectId !== i.projectId || rec.workspaceDir !== dir || cur?.revoked || cur?.revision !== rec.revision) throw new Error("Operation is stale");
      this.validate(i.projectId, dir, rec.revision);
      return { ...rec };
    }
    if (!fs.existsSync(dir)) {
      if (!i.create) throw new ProjectDirectoryUnavailableError("Directory does not exist");
      dirOp(() => fs.mkdirSync(dir, { recursive: true }));
    }
    const real = dirOp(() => fs.realpathSync(dir)); this.#checkAllowed(real, true);
    const directoryId = dirId(real);
    if (this.#activeGrants().some((g) => g.projectId !== i.projectId && (g.directoryId === directoryId || g.workspaceDir === real))) throw new Error("Directory already associated");
    const prev = grants[i.projectId], rev = i.revision ?? (prev?.revision ?? 0) + 1;
    const sameRev = Boolean(prev && !prev.revoked && rev === prev.revision && prev.workspaceDir === real);
    if (sameRev && prev!.directoryId !== directoryId) throw new ProjectDirectoryUnavailableError("Directory identity changed");
    if (!sameRev && (!Number.isSafeInteger(rev) || rev < 1 || (prev && rev <= prev.revision))) throw new Error("Grant revision must increase");
    const grant = this.#grant(i.projectId, real, directoryId, rev);
    this.#commit(() => { if (!sameRev) this.#state.grants[i.projectId] = { ...grant, operationId: i.operationId }; this.#state.operations[i.operationId] = grant; });
    if (prev && !sameRev) dropShadowCheckpoints(this, prev);
    return { ...grant };
  }

  validate(projectId: string, cwd: string, revision?: number): ProjectDirectoryGrant {
    const g = this.#state.grants[projectId];
    if (!g || g.revoked) throw new Error("Project directory unauthorized or revoked");
    if (revision !== undefined && g.revision !== revision) throw new Error("Grant is stale");
    const real = absDir(cwd); this.#checkAllowed(real, true);
    if (!within(real, g.workspaceDir)) throw new Error("Execution scope changed");
    if (dirId(g.workspaceDir) !== g.directoryId) throw new ProjectDirectoryUnavailableError("Directory identity changed");
    return this.#grant(projectId, g.workspaceDir, g.directoryId, g.revision);
  }
  validateScratch(dir: string) {
    const real = absDir(dir);
    if (isPriv(real)) throw new ProtectedDirError("Scratch overlaps protected data");
    if (!within(real, this.scratchRoot)) throw new Error("Path outside managed scratch directory");
  }
  assertUnregistered(dir: string) {
    const real = absDir(dir);
    if (this.#activeGrants().some((g) => within(real, g.workspaceDir) || within(g.workspaceDir, real))) {
      throw new Error("Requires explicit project authorization");
    }
  }
  // A plain Env root can contain projects. Entering one, or projecting its
  // contents as a skill, still requires its own verified grant after revocation.
  assertNoOtherProject(candidate: string, authorizedProject?: string, recursive = false): void {
    const real = absDir(candidate);
    for (const g of Object.values(this.#state.grants)) {
      if (g.projectId === authorizedProject) continue;
      if (within(real, g.workspaceDir) || (recursive && within(g.workspaceDir, real))) {
        throw new Error("Requires explicit project authorization");
      }
    }
  }
  revoke(projectId: string) {
    checkId(projectId, "directory grant ID");
    const g = this.#state.grants[projectId];
    if (g && !g.revoked) this.#commit(() => { g.revoked = true; });
    if (g) dropShadowCheckpoints(this, g);
  }
}
