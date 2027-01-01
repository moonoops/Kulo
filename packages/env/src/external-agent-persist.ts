import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as P from "@kulo/protocol";
import { canonicalExecutionPath as canon } from "./isolation.js";
import { atomicReplaceFile, ensurePrivateDir as privDir, hasForbiddenPosixPermissions, isOwnerMismatch, isWithinCanonicalDir as within, writePrivateJsonAtomic } from "./platform-fs.js";
import { isValidQuotaProbeResult } from "./external-agent-quota.js";
import { CTRL_RE, defined, ignore, isObj, isSafeId, relUnder, sha256, trim, tryOr } from "./external-agent-rpc.js";
import { isValidExternalContextUsage } from "./external-agent-validation.js";
import { computeStagedDiff, SAFE_HOST_GIT_ARGS, safeHostGitEnv, type WorkspaceManifest } from "./staged-workspace.js";

export type ProposedFactRecord = { title?: string; content: string; category?: string };
type Report = P.ExternalAgentPendingReport & { proposedFacts?: ProposedFactRecord[] };
type Run = P.ExternalAgentRun;
const SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTHORIZATION)/i;
const RO_IGNORED = new Set(".git .kulo-env node_modules .DS_Store dist coverage target .next .nuxt .turbo .parcel-cache .vite .pytest_cache .mypy_cache .ruff_cache __pycache__ .venv".split(" "));
const rp = (p: string) => tryOr(() => fs.realpathSync(p), path.resolve(p));
export const TERMINAL_STATES = new Set<Run["state"]>(["completed", "failed", "cancelled", "uncertain"]);
export const isTermState = (s: Run["state"]): boolean => TERMINAL_STATES.has(s);
export const safeSeg = (id: string): string => id.replace(/[^A-Za-z0-9._-]/g, "_");
export type RoSnap = { kind: "git" | "stat"; entries: Map<string, string> } | { kind: "skipped" };
export interface StoredStagedTask {
  version: 1; taskId: string; projectId?: string; sourceDir: string; stagedDir: string;
  scratchNotesDir: string; workspaceMode: P.ExternalWorkspaceMode; baseline: WorkspaceManifest; appliedAt?: number;
}
export interface StoredRun {
  shadowWriter?: P.ProjectDirectoryGrant;
  evidence?: import("./external-agent-evidence.js").RunEvidence;
  version: 1; managedProcesses?: boolean; fingerprint: string; cwd: string; executionCwd?: string;
  workspaceMode?: P.ExternalWorkspaceMode; scratchNotesDir?: string; executable: string; projectId?: string;
  directoryId?: string; grantRevision?: number; readOnly: boolean; pendingReports?: Report[]; run: Run;
}

type RunEvent = Run["events"][number];
export type StreamDeltaPatch = Omit<P.ExternalAgentStreamDelta, "envId" | "runId" | "taskId" | "runEpoch" | "sequence">;

export function buildStreamDelta(envId: string, run: Run, sequence: number, patch: StreamDeltaPatch): P.ExternalAgentStreamDelta {
  return defined({ envId, runId: run.id, taskId: run.taskId, runEpoch: run.runEpoch, workspaceEpoch: run.workspaceEpoch, sequence, ...patch });
}

export function appendRunEvent(
  live: { stored: StoredRun; evBytes: number[]; evBytesTotal: number },
  type: RunEvent["type"], val: string, redact: (v: string) => string,
): RunEvent | undefined {
  const { stored } = live;
  const { run } = stored;
  if (isTermState(run.state)) return;
  const text = redact(val).slice(0, 16_000);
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
  run.phase = inferPhase(type, text, run.permissions.length > 0, run.phase);
  if (type === "tool") recordTouchedFiles(run, text, stored.executionCwd ?? stored.cwd);
  return ev;
}

export function buildEventDelta(run: Run, event: RunEvent): StreamDeltaPatch {
  return {
    event, state: run.state,
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    ...(event.type === "message" ? { textDelta: event.text } : {}),
    ...(event.type === "thought" ? { thinkingDelta: event.text } : {}),
  };
}

export function buildFinishDelta(run: Run, event: RunEvent): StreamDeltaPatch {
  return {
    event, state: run.state,
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    ...(run.contextUsage ? { contextUsage: run.contextUsage } : {}),
    ...(run.compacted ? { compacted: true } : {}),
    ...(run.tokenUsage ? { tokenUsage: run.tokenUsage } : {}),
    ...(run.error ? { error: run.error } : {}),
  };
}

export function snapshotRun(st: StoredRun, after?: number, compact?: boolean): P.ExternalAgentRun {
  const events = st.run.events.filter((e) => after === undefined || e.sequence > after);
  if (compact) {
    const { latestQuota: _, ...rest } = st.run;
    return structuredClone({ ...rest, text: st.run.text.slice(-1600), events: events.slice(-15) });
  }
  if (st.pendingReports?.length) return structuredClone({ ...st.run, state: isTermState(st.run.state) ? "running" : st.run.state, pendingReports: st.pendingReports, events });
  return structuredClone({ ...st.run, events });
}

export class EnvSecretCache {
  #vals: string[] = [];
  #ok = false;
  invalidate(): void { this.#ok = false; }
  get(): readonly string[] {
    if (this.#ok) return this.#vals;
    this.#ok = true;
    queueMicrotask(() => { this.#ok = false; });
    const seen = new Set<string>();
    for (const [k, v] of Object.entries(process.env)) if (v && v.length >= 4 && SECRET_KEY_RE.test(k)) seen.add(v);
    return (this.#vals = [...seen]);
  }
}

export function redactWithKnownSecrets(val: string, eph: Iterable<string>, envSec: readonly string[]): string {
  let safe = P.redactSensitiveText(val);
  for (const s of eph) if (s && safe.includes(s)) safe = safe.replaceAll(s, "[REDACTED]");
  for (const s of envSec) if (safe.includes(s)) safe = safe.replaceAll(s, "[REDACTED]");
  return safe;
}
interface Slot<T> { readonly id: string; timer?: NodeJS.Timeout; pending?: T; busy: boolean; chain: Promise<void>; }
/** Per-runId serialized atomic receipt persister with debounced streaming coalescing. */
export class RunReceiptPersister<T extends { fingerprint: string; run: { id: string } }> {
  readonly #slots = new Map<string, Slot<T>>();
  constructor(private readonly root: string, private readonly hash: (v: string) => string, private readonly onErr: (e: Error) => void) {}
  #file(id: string): string { return path.join(this.root, `${this.hash(id)}.json`); }
  #clear(s: Slot<T>): void {
    clearTimeout(s.timer);
    s.timer = undefined;
  }
  // Publish the first receipt to durable storage before the driver or its tools
  // can execute. A failed write must never leave a phantom in-memory admission.
  admit(st: T): void {
    if (this.#slots.has(st.run.id)) throw new Error("Task receipt already pending");
    writePrivateJsonAtomic(this.#file(st.run.id), st, { pretty: false, fsync: true });
  }
  writeSyncIfIdle(st: T): void {
    if (st.fingerprint === "probe") return;
    const s = this.#slots.get(st.run.id);
    if (s?.busy) return void this.flush(st);
    if (s) {
      clearTimeout(s.timer);
      this.#slots.delete(st.run.id);
    }
    writePrivateJsonAtomic(this.#file(st.run.id), st, { pretty: false, fsync: false });
  }
  // An ACK must be durable before removing any bytes it refers to. Drain an older
  // in-flight write and commit the current receipt without yielding in between.
  async commitUpdate(st: T, prepare: () => T | undefined): Promise<void> {
    const id = st.run.id;
    while (this.#slots.get(id)?.busy) await this.whenIdle(id);
    const next = prepare();
    if (!next) return;
    writePrivateJsonAtomic(this.#file(id), next, { pretty: false, fsync: true });
    const slot = this.#slots.get(id);
    if (slot) { this.#clear(slot); this.#slots.delete(id); }
    Object.assign(st, next);
  }
  schedule(st: T, ms = 250): void { void this.#enqueue(st, ms); }
  flush(st: T): Promise<void> { return this.#enqueue(st); }
  whenIdle(id: string): Promise<void> { return this.#slots.get(id)?.chain ?? Promise.resolve(); }
  async flushAll(): Promise<void> {
    while (this.#slots.size > 0) {
      const chains: Array<Promise<void>> = [];
      for (const s of [...this.#slots.values()]) {
        this.#clear(s);
        if (s.pending || s.busy) chains.push(s.pending ? this.#kick(s) : s.chain);
        else this.#slots.delete(s.id);
      }
      if (chains.length) await Promise.allSettled(chains);
    }
  }
  #enqueue(st: T, ms?: number): Promise<void> {
    if (st.fingerprint === "probe") return Promise.resolve();
    const id = st.run.id;
    const s = this.#slots.get(id) ?? { id, busy: false, chain: Promise.resolve() };
    this.#slots.set(id, s);
    s.pending = st;
    if (ms === undefined) {
      this.#clear(s);
      return this.#kick(s);
    }
    if (!s.timer && !s.busy) {
      s.timer = setTimeout(() => {
        s.timer = undefined;
        void this.#kick(s);
      }, ms).unref();
    }
    return s.chain;
  }
  #kick(s: Slot<T>): Promise<void> {
    if (s.busy || !s.pending) return s.chain;
    s.busy = true;
    const file = this.#file(s.id);
    return (s.chain = s.chain.catch(() => {}).then(async () => {
      try {
        while (s.pending) {
          const target = s.pending;
          s.pending = undefined;
          const tmp = `${file}.${randomUUID()}.tmp`;
          try {
            await fs.promises.writeFile(tmp, JSON.stringify(target), { mode: 0o600 });
            await atomicReplaceFile(tmp, file);
          } catch (err) {
            await fs.promises.unlink(tmp).catch(() => {});
            this.onErr(err instanceof Error ? err : new Error("Receipt persistence failed"));
          }
        }
      } finally {
        s.busy = false;
        if (!s.timer && !s.pending) this.#slots.delete(s.id);
      }
    }));
  }
}

export function loadStoredReceipts(
  root: string, runs: Map<string, StoredRun>, staged: Map<string, StoredStagedTask>, persister: RunReceiptPersister<StoredRun>,
): void {
  const rd = (n: string) => JSON.parse(fs.readFileSync(path.join(root, n), "utf8"));
  for (const name of fs.readdirSync(root)) {
    if (/^staged-[a-f0-9]{64}\.json$/.test(name)) {
      const s = rd(name) as StoredStagedTask;
      if (s.version === 1 && isSafeId(s.taskId) && path.isAbsolute(s.sourceDir) && path.isAbsolute(s.stagedDir)) staged.set(s.taskId, s);
      continue;
    }
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const st = rd(name) as StoredRun;
    const { run } = st;
    if (st.version !== 1 || !isSafeId(run?.id) || !isSafeId(run.taskId) || typeof st.fingerprint !== "string" || !path.isAbsolute(st.cwd)) throw new Error("Invalid receipt");
    let dirty = false;
    const fix = (c: boolean, fn: () => void) => {
      if (!c) return;
      fn();
      dirty = true;
    };
    fix(!Array.isArray(run.permissions) || run.permissions.length > 0, () => { run.permissions = []; });
    fix(run.clarifications !== undefined, () => { delete run.clarifications; });
    fix(run.latestQuota !== undefined && !isValidQuotaProbeResult(run.latestQuota), () => { delete run.latestQuota; });
    fix(run.contextUsage !== undefined && !isValidExternalContextUsage(run.contextUsage), () => { delete run.contextUsage; });
    fix(run.tokenUsage !== undefined && !P.isExternalAgentTokenUsage(run.tokenUsage), () => { delete run.tokenUsage; });
    fix(run.confirmedModelId !== undefined && (run.kind !== "codex" || !P.isExactModelId(run.confirmedModelId)), () => { delete run.confirmedModelId; });
    fix(run.activeSessionMode !== undefined && (typeof run.activeSessionMode !== "string" || !run.activeSessionMode.trim() || run.activeSessionMode.length > 128), () => { delete run.activeSessionMode; });
    fix(!isTermState(run.state), () => Object.assign(run, { state: "uncertain", uncertainReason: "env_restart", quiescent: false, error: "Env restarted before terminal result" }));
    runs.set(run.id, st);
    if (dirty) persister.writeSyncIfIdle(st);
  }
}
const isIgnoredRo = (rel: string, scratch?: string) => {
  if (scratch && (rel === scratch || rel.startsWith(`${scratch}/`))) return true;
  const p = rel.split("/");
  return p.some((s) => RO_IGNORED.has(s)) || [".tsbuildinfo", ".pyc", ".pyo"].some((x) => (p.at(-1) ?? "").endsWith(x));
};
export function captureRoSnapshot(cwd: string, scratchDir?: string): RoSnap {
  const scratchRel = scratchDir ? tryOr(() => relUnder(rp(cwd), rp(scratchDir))?.split(path.sep).join("/"), undefined) : undefined;
  const entries = new Map<string, string>();
  if (fs.existsSync(path.join(cwd, ".git"))) {
    const res = spawnSync("git", [...SAFE_HOST_GIT_ARGS, "-C", cwd, "status", "--porcelain=v1", "-uall"], {
      encoding: "utf8", env: safeHostGitEnv(), timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
    });
    if (!res.error && res.status === 0) {
      for (const line of res.stdout.split(/\r?\n/)) {
        if (line.length < 4) continue;
        const raw = line.slice(3).trim();
        const ren = raw.lastIndexOf(" -> ");
        const rel = (ren >= 0 ? raw.slice(ren + 4) : raw).replace(/^"(.*)"$/, "$1").replace(/\\/g, "/");
        if (rel && !isIgnoredRo(rel, scratchRel)) entries.set(rel, line.slice(0, 2));
      }
      return { kind: "git", entries };
    }
  }
  let exceeded = false;
  const walk = (dir: string, relDir: string) => {
    for (const name of tryOr(() => fs.readdirSync(dir), [])) {
      if (exceeded) return;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (isIgnoredRo(rel, scratchRel)) continue;
      const full = path.join(dir, name);
      const st = tryOr(() => fs.lstatSync(full), undefined);
      if (!st) continue;
      if (st.isDirectory() && !st.isSymbolicLink()) walk(full, rel);
      else if (st.isFile() || st.isSymbolicLink()) {
        if (entries.size >= 10_000) return void (exceeded = true);
        entries.set(rel, st.isSymbolicLink() ? `symlink:${fs.readlinkSync(full)}` : `${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    }
  };
  walk(cwd, "");
  return exceeded ? { kind: "skipped" } : { kind: "stat", entries };
}
export function recordFinishWorkspaceDiff(st: StoredRun, staged: StoredStagedTask | undefined, roBefore: RoSnap | undefined, redact: (v: string) => string): void {
  const { run } = st;
  const extraIgnoredPaths = st.scratchNotesDir ? [st.scratchNotesDir] : undefined;
  const setRo = (m: string[], discardedFromClone: boolean) => {
    if (m.length) run.readOnlyViolation = { mutatedPaths: m.slice(0, 50), totalCount: m.length, discardedFromClone };
  };
  const sDiff = (maxPreviewBytes: number) =>
    computeStagedDiff({ sourceDir: staged!.sourceDir, stagedDir: staged!.stagedDir, baseline: staged!.baseline, maxPreviewBytes, extraIgnoredPaths });
  ignore(() => {
    if (st.workspaceMode === "staged" && staged && !staged.appliedAt && fs.existsSync(staged.stagedDir)) {
      const { diff: _d, filteredPath: _f, autoExecPaths: _a, ...sum } = sDiff(24 * 1024);
      run.stagedDiff = { ...sum, unifiedPreview: redact(sum.unifiedPreview).slice(0, 24 * 1024) };
    } else if (st.workspaceMode === "read_only" && st.executionCwd && st.executionCwd !== st.cwd && staged && fs.existsSync(staged.stagedDir)) {
      const d = sDiff(4096);
      setRo([...new Set([...d.added, ...d.modified, ...d.deleted, ...(d.emptyDirsAdded ?? []), ...(d.emptyDirsDeleted ?? [])])].sort(), true);
    } else if (st.readOnly && roBefore && roBefore.kind !== "skipped") {
      const a = captureRoSnapshot(st.cwd, st.scratchNotesDir);
      if (a.kind === roBefore.kind) setRo([...new Set([...roBefore.entries.keys(), ...a.entries.keys()])].filter((k) => roBefore.entries.get(k) !== a.entries.get(k)).sort(), false);
    }
  });
}
type ReportFile = P.ExternalAgentPendingReportFile;
const validReportFile = (file: ReportFile) => Number.isSafeInteger(file?.size) && file.size > 0 &&
  file.size <= P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256) &&
  typeof file.originalPath === "string" && file.originalPath.length > 0 && file.originalPath.length <= 4096;
const reportFilename = (id: string, index: number, source: string) =>
  `${id}-${index}-${safeSeg(path.basename(source)).slice(0, 80) || "file"}`;
class InvalidReportFile extends Error {
  constructor() { super("Offline report file unavailable"); }
}

function outboxDirectory(root: string, runId: string, create = false) {
  const bucket = sha256(runId);
  const outbox = path.join(root, "outbox"), dir = path.join(outbox, bucket);
  for (const item of [root, outbox, dir]) {
    if (create && !fs.existsSync(item)) privDir(item);
    const stat = fs.lstatSync(item);
    if (!stat.isDirectory() || stat.isSymbolicLink() || isOwnerMismatch(stat) ||
        hasForbiddenPosixPermissions(stat, 0o022)) throw new InvalidReportFile();
  }
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(root), "outbox", bucket)) throw new InvalidReportFile();
  return dir;
}

function sameSnapshot(a: fs.Stats | undefined, b: fs.Stats) {
  return a?.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs &&
    b.isFile() && b.nlink === 1 && !isOwnerMismatch(b) && !hasForbiddenPosixPermissions(b);
}

// Verify restored snapshots once per unchanged file identity, without retaining their bytes.
const verified = new WeakMap<ReportFile, fs.Stats>();
function withReportFile<T>(
  root: string, runId: string, id: string, index: number, file: ReportFile, consume: (fd: number) => T,
): { value: T; target: string } {
  if (!/^outbox-[a-f0-9]{20}$/.test(id) || !Number.isSafeInteger(index) || index < 0 || index >= 16 ||
      !validReportFile(file)) throw new InvalidReportFile();
  const dir = outboxDirectory(root, runId);
  const name = reportFilename(id, index, file.originalPath);
  const target = path.join(dir, name);
  if (target !== file.snapshotPath) throw new InvalidReportFile();
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.size !== file.size || stat.isSymbolicLink() ||
      fs.realpathSync(target) !== path.join(fs.realpathSync(dir), name)) throw new InvalidReportFile();
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!sameSnapshot(stat, fs.fstatSync(fd))) throw new InvalidReportFile();
    if (!sameSnapshot(verified.get(file), stat)) {
      const hash = createHash("sha256");
      const buf = Buffer.alloc(Math.min(file.size, P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES));
      for (let pos = 0; pos < file.size;) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, file.size - pos), pos);
        if (!n) throw new InvalidReportFile();
        hash.update(buf.subarray(0, n));
        pos += n;
      }
      if (hash.digest("hex") !== file.sha256) throw new InvalidReportFile();
    }
    const value = consume(fd);
    if (!sameSnapshot(stat, fs.fstatSync(fd)) || !sameSnapshot(stat, fs.lstatSync(target)) ||
        dir !== outboxDirectory(root, runId)) throw new InvalidReportFile();
    verified.set(file, stat);
    return { value, target };
  } finally { fs.closeSync(fd); }
}

export function readPendingReportFile(
  st: StoredRun, root: string, req: Extract<P.ExternalAgentRequest, { operation: "read_report_file" }>,
): Extract<P.ExternalAgentResponse, { type: "report_file" }> {
  const { runId, taskId, runEpoch, reportId, fileIndex, offset } = req;
  if (st.run.id !== runId || st.run.taskId !== taskId || st.run.runEpoch !== runEpoch ||
      !Array.isArray(st.pendingReports) || st.pendingReports.length > 16) throw new InvalidReportFile();
  const matches = st.pendingReports.filter(r => r?.reportId === reportId);
  const files = matches[0]?.files;
  if (matches.length !== 1 || !Array.isArray(files) || files.length > 16 || !files.every(validReportFile) ||
      files.reduce((n, f) => n + f.size, 0) > 50 * 1024 * 1024) throw new InvalidReportFile();
  const file = files[fileIndex];
  if (!file || !Number.isSafeInteger(offset) || offset < 0 || offset >= file.size) throw new InvalidReportFile();
  try {
    const { value } = withReportFile(root, runId, reportId, fileIndex, file, fd => {
      const size = Math.min(P.EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES, file.size - offset);
      const bytes = Buffer.alloc(size);
      if (fs.readSync(fd, bytes, 0, size, offset) !== size) throw new InvalidReportFile();
      return bytes.toString("base64");
    });
    return { type: "report_file", offset, data: value };
  } catch { throw new InvalidReportFile(); }
}

export async function ackPendingReports(
  st: StoredRun, root: string, ackIds: readonly string[], persister: RunReceiptPersister<StoredRun>,
): Promise<void> {
  const ack = new Set(ackIds);
  const removed: Report[] = [];
  await persister.commitUpdate(st, () => {
    if (!st.pendingReports?.length) return;
    const keep = st.pendingReports.filter(p => {
      if (!ack.has(p.reportId)) return true;
      removed.push(p);
      return false;
    });
    if (removed.length) return { ...st, pendingReports: keep.length ? keep : undefined };
  });
  for (const report of removed) {
    for (const [index, file] of (report.files ?? []).entries()) {
      try {
        const { target } = withReportFile(root, st.run.id, report.reportId, index, file, () => undefined);
        fs.unlinkSync(target);
      } catch (err) {
        if (!(err instanceof InvalidReportFile) && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
  }
}
export function inferPhase(type: Run["events"][number]["type"], text: string, hasPerms: boolean, cur?: P.WorkerExecutionPhase): P.WorkerExecutionPhase {
  if (hasPerms || type === "permission") return "waiting_permission";
  if (type === "message") return "responding";
  if (type !== "tool") return cur ?? "starting";
  if (/\b(test|vitest|jest|pytest|lint|eslint|build|typecheck|tsc|cargo\s+test|go\s+test|npm\s+test|pnpm\s+(?:test|build|typecheck|lint))\b/i.test(text)) return "verifying";
  return /\b(write|edit|patch|apply_patch|replace|create_file|write_file|delete_file|write_to_file|multi_replace|sed\s+-i|mv\s+|rm\s+)\b/i.test(text) ? "editing" : "investigating";
}
export function recordTouchedFiles(run: Run, text: string, cwd: string): void {
  const seen = new Set(run.touchedFiles ?? []);
  const norm = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const m of text.matchAll(/(?:^|[\s"'`(])((?:\/[^\s"'`),;:]+)|(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,12}))/g)) {
    const raw = m[1]?.trim().replace(/[.,;:]+$/, "");
    if (!raw || raw.includes("://") || raw.startsWith("//")) continue;
    const c = norm && raw.startsWith(`${norm}/`) ? raw.slice(norm.length + 1) : raw.startsWith("/") ? "" : raw;
    if (!c || c.length > 240 || c.startsWith("..") || c.startsWith(".git/") || seen.has(c)) continue;
    if (seen.size >= 25) break;
    seen.add(c);
  }
  if (seen.size) run.touchedFiles = [...seen];
}
export function detectMacApp(bundle: string): { installed: boolean; version?: string } {
  if (process.platform !== "darwin") return { installed: false };
  for (const b of [path.join("/Applications", bundle), path.join(os.homedir(), "Applications", bundle)]) {
    if (!tryOr(() => fs.statSync(b).isDirectory(), false)) continue;
    const v = tryOr(() => fs.readFileSync(path.join(b, "Contents", "Info.plist"), "utf8").match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,64})<\/string>/)?.[1]?.trim(), undefined);
    return defined({ installed: true, version: v && !CTRL_RE.test(v) ? v : undefined });
  }
  return { installed: false };
}
export function buildOfflineReport(
  st: StoredRun, root: string, raw: Record<string, unknown>, overlapsProtected: (c: string) => boolean, redact: (v: string) => string,
): { entry: Report; result: Record<string, unknown> } {
  if ((st.pendingReports?.length ?? 0) >= 16) throw new Error("Outbox full");
  const state = String(raw.state);
  if (!["progress", "blocked", "ready", "failed"].includes(state)) throw new Error("Invalid report state");
  const field = (v: unknown, max: number, req = false): string | undefined => {
    if (v === undefined && !req) return undefined;
    if (typeof v !== "string" || !v.trim() || v.length > max || v.includes("\0")) throw new Error(v === undefined ? "Missing field" : "Invalid field");
    return v.trim();
  };
  const sum = field(raw.summary, 4000, true)!;
  const publicText = field(raw.public_text, 4000);
  if (state !== "ready" && publicText) throw new Error("Only a final ready report may select public content");
  const deliv = field(raw.deliverable, 60_000);
  const q = field(raw.question, 2000);
  const reportId = `outbox-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const files: P.ExternalAgentPendingReportFile[] = [];
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files) || raw.files.length > 16) throw new Error("Invalid report files");
    const lexBase = path.resolve(st.executionCwd ?? st.cwd);
    const base = canon(lexBase);
    const lexScratch = st.scratchNotesDir ? path.resolve(st.scratchNotesDir) : undefined;
    const scratch = lexScratch ? canon(lexScratch) : undefined;
    const dir = outboxDirectory(root, st.run.id, true);
    let total = 0;
    for (const [i, item] of raw.files.entries()) {
      if (!isObj(item) || item.public !== undefined && typeof item.public !== "boolean" ||
          item.public && state !== "ready") throw new Error("Invalid file entry");
      const rawP = field(item.path, 4096, true)!;
      if (CTRL_RE.test(rawP) || rawP.replace(/\\/g, "/").split("/").includes("..")) throw new Error(`Invalid snapshot file: ${rawP}`);
      const abs = path.isAbsolute(rawP) ? path.resolve(rawP) : path.resolve(lexBase, rawP);
      const matched = within(abs, lexBase) ? { lexRoot: lexBase, canonRoot: base }
        : within(abs, base) ? { lexRoot: base, canonRoot: base }
        : lexScratch && within(abs, lexScratch) ? { lexRoot: lexScratch, canonRoot: scratch! }
        : scratch && within(abs, scratch) ? { lexRoot: scratch, canonRoot: scratch } : undefined;
      if (!matched || abs === matched.lexRoot) throw new Error(`File escapes workspace: ${rawP}`);
      const relSegs = path.relative(matched.lexRoot, abs).split(path.sep);
      const relParts = path.relative(matched.lexRoot, abs).split(/[\\/]/);
      if (!relParts.length || relParts.some((s) => !s || P.isSensitiveDeliverableFilename(s)) || P.hasDisallowedHiddenPathSegment(relParts)) {
        throw new Error(`Disallowed snapshot file: ${rawP}`);
      }
      let cur = matched.lexRoot;
      for (let k = 0; k < relSegs.length; k++) {
        cur = path.join(cur, relSegs[k]!);
        const stSeg = fs.lstatSync(cur);
        if (stSeg.isSymbolicLink() || (k < relSegs.length - 1 ? !stSeg.isDirectory() : !stSeg.isFile())) {
          throw new Error(`Invalid snapshot file: ${rawP}`);
        }
      }
      const c = canon(abs);
      if (!within(c, matched.canonRoot) || c === matched.canonRoot || overlapsProtected(c)) throw new Error(`File escapes workspace: ${rawP}`);
      const canonParts = path.relative(matched.canonRoot, c).split(/[\\/]/);
      if (!canonParts.length || canonParts.some((s) => !s || P.isSensitiveDeliverableFilename(s)) || P.hasDisallowedHiddenPathSegment(canonParts)) {
        throw new Error(`Disallowed snapshot file: ${rawP}`);
      }
      const fd = fs.openSync(c, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      try {
        const ls = fs.fstatSync(fd);
        if (!ls.isFile() || ls.size <= 0 || ls.size > P.EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES || (total += ls.size) > 50 * 1024 * 1024) throw new Error(`Invalid snapshot file: ${rawP}`);
        bytes = Buffer.alloc(ls.size);
        const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
        const after = fs.fstatSync(fd);
        if (read !== ls.size || after.size !== ls.size || after.ctimeMs !== ls.ctimeMs || after.mtimeMs !== ls.mtimeMs) {
          throw new Error("Offline report source changed");
        }
      } finally { fs.closeSync(fd); }
      const snap = path.join(dir, reportFilename(reportId, i, rawP));
      fs.writeFileSync(snap, bytes, { mode: 0o600, flag: "wx" });
      files.push(defined({
        public: item.public === true || undefined, originalPath: rawP, snapshotPath: snap, size: bytes.byteLength, sha256: sha256(bytes),
        name: trim(item.name, 180), mimeType: trim(item.mime_type, 120), caption: trim(item.caption, 500),
      }));
    }
  }
  let proposedFacts: ProposedFactRecord[] | undefined;
  const rawFacts = raw.proposed_facts ?? raw.proposedFacts;
  if (rawFacts !== undefined) {
    if (!Array.isArray(rawFacts) || rawFacts.length > 16) throw new Error("Invalid report proposed_facts");
    proposedFacts = rawFacts.map((item) => {
      if (!isObj(item)) throw new Error("Invalid proposed_fact entry");
      const content = field(item.content, 8000, true)!;
      const title = field(item.title, 240);
      const category = field(item.category, 64);
      return defined({
        content: redact(content),
        title: title ? redact(title) : undefined,
        category: category ? redact(category) : undefined,
      });
    });
  }
  return {
    entry: defined({
      reportId, state: state as Report["state"], summary: redact(sum), at: Date.now(),
      publicText: publicText ? redact(publicText) : undefined,
      deliverable: deliv ? redact(deliv) : undefined, question: q ? redact(q) : undefined, files: files.length ? files : undefined,
      proposedFacts: proposedFacts?.length ? proposedFacts : undefined,
    }),
    result: defined({
      recorded: true as const, queuedOffline: true as const, reportId, pendingNativeCompletion: true as const,
      instruction: ["ready", "blocked", "failed"].includes(state) ? "Report queued. End your turn immediately. No further text needed. Do not make further edits." : undefined,
    }),
  };
}
