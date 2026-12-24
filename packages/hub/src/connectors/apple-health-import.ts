import { randomBytes, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { PassThrough, type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldToHub } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import {
  APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2, APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2,
  type AppleHealthActivitySummaryInput, type AppleHealthBodySampleInputV2, type AppleHealthCharacteristicsInput,
  type AppleHealthDailyMetricInputV2, type AppleHealthImportJobStatus, type AppleHealthSleepSegmentInput,
  type AppleHealthTimeseriesSample, type AppleHealthWorkoutHrSeries, type AppleHealthWorkoutInputV2,
} from "@kulo/protocol";
import { SqliteDb } from "../core/sqlite-db.js";
import { isProtectedDatabase, registerDataKey } from "../core/protected-sqlite.js";
import { HealthCodeError, parseJsonVal, untilAborted } from "./apple-health-schema.js";

export interface AppleHealthImportLimits {
  maxUploadBytes: number; maxDecompressedBytes: number; ratioThresholdBytes: number; maxCompressionRatio: number;
  maxTokenBytes: number; maxTokens: number; maxAttributes: number; maxDepth: number; timeoutMs: number;
}
const DEFAULTS: AppleHealthImportLimits = {
  maxUploadBytes: 512 * 1024 * 1024, maxDecompressedBytes: 2 * 1024 * 1024 * 1024,
  ratioThresholdBytes: 10 * 1024 * 1024, maxCompressionRatio: 100,
  maxTokenBytes: 256 * 1024, maxTokens: 30_000_000, maxAttributes: 128, maxDepth: 64, timeoutMs: 5 * 60_000,
};
export type StagedHealthRow =
  | { domain: "daily"; row: AppleHealthDailyMetricInputV2 & { earliestSampleMs?: number } }
  | { domain: "sleep"; row: AppleHealthSleepSegmentInput } | { domain: "workouts"; row: AppleHealthWorkoutInputV2 }
  | { domain: "body"; row: AppleHealthBodySampleInputV2 } | { domain: "timeseries"; row: AppleHealthTimeseriesSample }
  | { domain: "workout_hr"; row: AppleHealthWorkoutHrSeries } | { domain: "activity_summary"; row: AppleHealthActivitySummaryInput }
  | { domain: "characteristics"; row: AppleHealthCharacteristicsInput };
type PublishCounts = Required<Pick<AppleHealthImportJobStatus, "importedDays" | "importedWorkouts" | "importedSleepNights">>;

const STAGED_DOMAINS = new Set<string>(["daily", "sleep", "workouts", "body", "timeseries", "workout_hr", "activity_summary", "characteristics"]);
export async function visitHealthImportRows(stagedPath: string, visit: (item: StagedHealthRow) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const staged = new SqliteDb({ filePath: stagedPath, readOnly: true, wal: false, foreignKeys: false, rejectSymlink: false });
  try {
    const scan = staged.prepare("SELECT domain, CASE WHEN (domain='workout_hr')=? THEN payload END AS payload FROM import_rows ORDER BY rowid");
    let hasCurves = false, processed = 0;
    for (const curvesOnly of [false, true]) {
      if (curvesOnly && !hasCurves) break;
      for (const item of scan.iterate(Number(curvesOnly))) {
        const domain = String(item.domain);
        if (!STAGED_DOMAINS.has(domain)) throw new Error("Unexpected Apple Health staging record.");
        const isCurve = domain === "workout_hr";
        if (isCurve) hasCurves = true;
        if (isCurve === curvesOnly) visit({ domain, row: parseJsonVal(item.payload) } as StagedHealthRow);
        if (++processed % 128 === 0) {
          await yieldToHub();
          signal?.throwIfAborted();
        }
      }
    }
    signal?.throwIfAborted();
  } finally { staged.close(); }
}

export function healthImportCounts(dates: ReadonlyMap<string, number>, nights: ReadonlySet<string>, floor: string): PublishCounts {
  let importedDays = 0, importedWorkouts = 0, importedSleepNights = 0;
  for (const [date, workouts] of dates) {
    if (date < floor) continue;
    importedDays++;
    importedWorkouts += workouts;
    if (nights.has(date)) importedSleepNights++;
  }
  return { importedDays, importedWorkouts, importedSleepNights };
}

interface ImportOptions {
  stateDir: string; identityDir?: string; getIdentityDir?: () => string;
  getClearState: () => { clearEpoch: number; clearedAt: number };
  publish: (stagedPath: string, clearEpoch: number, signal: AbortSignal) => Promise<PublishCounts>;
  limits?: Partial<AppleHealthImportLimits>;
}
export interface HealthImportWorkerInput {
  stagingKey?: Uint8Array;
  input: string; stagedPath: string; clearedAt: number; limits: AppleHealthImportLimits;
  metrics: typeof APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2; bodyMetrics: typeof APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2;
}
export type HealthImportWorkerMessage = { type: "progress"; count: number } | { type: "complete" } | { type: "error"; message: string };
export class AppleHealthImportError extends HealthCodeError {}

const impErr = (status: number, code: string, message: string) => new AppleHealthImportError(status, code, message);
const cancelled = () => impErr(409, "health_import_cancelled", "Apple Health import cancelled.");
const invalidPath = () => impErr(400, "invalid_health_import_path", "Choose a regular export file outside Hub state and identity directories.");
const isEnoent = (err: unknown) => (err as NodeJS.ErrnoException)?.code === "ENOENT";

async function checkDir(dir: string, create = false): Promise<boolean> {
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir).catch((e: unknown) => (!create && isEnoent(e) ? undefined : Promise.reject(e)));
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error("Unsafe Apple Health staging directory.");
  if (create) await chmod(dir, 0o700);
  return true;
}

async function openLocal(filePath: string, protectedRoots: string[]) {
  if (!filePath || filePath.includes("\0")) throw invalidPath();
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile()) throw invalidPath();
    const target = await realpath(filePath);
    for (const root of protectedRoots) {
      const canonical = await realpath(root).catch((e: unknown) => (isEnoent(e) ? path.resolve(root) : Promise.reject(e)));
      const rel = path.relative(canonical, target);
      if (rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) throw invalidPath();
    }
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw invalidPath();
      return file;
    } catch (err) {
      await file.close();
      throw err;
    }
  } catch { throw invalidPath(); }
}

async function stageStream(source: Readable, target: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (source.destroyed || source.readableAborted) throw impErr(400, "health_upload_interrupted", "The upload was interrupted.");
  let bytes = 0;
  const counter = new Transform({
    transform: (c: Buffer, _e, next) => next((bytes += c.length) > limit ? impErr(413, "health_import_too_large", "The export exceeds the input size limit.") : null, c),
  });
  const bridge = new PassThrough(), forward = (err: Error) => bridge.destroy(err);
  source.on("error", forward).pipe(bridge);
  try {
    await pipeline(bridge, counter, createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
    if (!bytes) throw impErr(400, "empty_health_export", "The export is empty.");
  } finally {
    source.unpipe(bridge);
    source.off("error", forward);
    if (!source.destroyed) source.resume();
  }
}

async function parseInWorker(data: HealthImportWorkerInput, signal: AbortSignal, progress: (count: number) => void) {
  signal.throwIfAborted();
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const worker = new Worker(new URL(`./apple-health-import-worker${ext}`, import.meta.url), { workerData: data, execArgv: [] });
  try {
    await untilAborted(new Promise<void>((resolve, reject) => {
      worker.on("message", (ev: HealthImportWorkerMessage) => {
        if (ev.type === "progress") progress(ev.count);
        else if (ev.type === "complete") resolve();
        else reject(impErr(400, "invalid_health_export", ev.message));
      });
      worker.once("error", () => reject(new Error("The Apple Health import worker failed.")));
      worker.once("exit", () => reject(new Error("The Apple Health import worker stopped.")));
    }), signal);
  } finally { await worker.terminate(); }
}

type Stager = (input: string, signal: AbortSignal) => Promise<void>;
export class AppleHealthImportManager {
  readonly #options: ImportOptions;
  readonly #limits: AppleHealthImportLimits;
  readonly #root: string;
  readonly #jobs = new Map<string, AppleHealthImportJobStatus>();
  #started?: Promise<void>;
  #active?: { id: string; controller: AbortController; done: Promise<void> };
  #latestId?: string;
  #closed = false;

  constructor(options: ImportOptions) {
    this.#options = options;
    this.#limits = { ...DEFAULTS, ...options.limits };
    this.#root = path.join(options.stateDir, "cache", "health-import");
  }
  start(): Promise<void> { return this.#started ??= this.#sweep(); }
  get(jobId: string): AppleHealthImportJobStatus | undefined {
    const j = this.#jobs.get(jobId);
    return j && { ...j };
  }
  latest(): AppleHealthImportJobStatus | undefined { return this.#latestId ? this.get(this.#latestId) : undefined; }
  upload(stream: Readable, filename = "") { return this.#submit(filename, (input, signal) => stageStream(stream, input, this.#limits.maxUploadBytes, signal)); }
  local(filePath: string) {
    return this.#submit(filePath, async (input, signal) => {
      const { stateDir, identityDir, getIdentityDir } = this.#options;
      const file = await openLocal(filePath, [stateDir, identityDir, getIdentityDir?.()].filter((d): d is string => Boolean(d)));
      const source = file.createReadStream({ autoClose: false });
      try { await stageStream(source, input, Math.max(this.#limits.maxDecompressedBytes, this.#limits.maxUploadBytes), signal); }
      finally {
        source.destroy();
        await file.close();
      }
    });
  }
  async #sweep() {
    for (const dir of [this.#options.stateDir, path.dirname(this.#root)]) if (!(await checkDir(dir))) return;
    await rm(this.#root, { recursive: true, force: true });
  }
  #submit(filename: string, stage: Stager): Promise<AppleHealthImportJobStatus> {
    if (this.#closed || this.#active) return Promise.reject(impErr(409, "health_import_unavailable", "Another import is active or the Hub is closing."));
    const clearState = this.#options.getClearState(), jobId = randomUUID(), now = Date.now();
    const job: AppleHealthImportJobStatus = { jobId, status: "queued", startedAt: now, updatedAt: now }, controller = new AbortController();
    this.#jobs.set(jobId, job);
    if (this.#jobs.size > 32) this.#jobs.delete(this.#jobs.keys().next().value!);
    this.#latestId = jobId;
    return new Promise<AppleHealthImportJobStatus>((accept, reject) => {
      this.#active = { id: jobId, controller, done: this.#run(job, filename, controller, clearState, stage, accept, reject) };
    });
  }
  async #run(
    job: AppleHealthImportJobStatus, filename: string, controller: AbortController,
    clearState: { clearEpoch: number; clearedAt: number }, stage: Stager,
    accept: (j: AppleHealthImportJobStatus) => void, reject: (e: Error) => void,
  ) {
    const dir = path.join(this.#root, job.jobId), { signal } = controller;
    const timer = setTimeout(() => controller.abort(impErr(408, "health_import_timeout", "The Apple Health import timed out.")), this.#limits.timeoutMs).unref();
    let outcome: AppleHealthImportJobStatus["status"] = "failed", failure: Error | undefined, created = false;
    try {
      await this.start();
      signal.throwIfAborted();
      for (const d of [this.#options.stateDir, path.dirname(this.#root), this.#root]) await checkDir(d, true);
      await mkdir(dir, { mode: 0o700 });
      created = true;
      let input = path.join(dir, /\.zip$/i.test(filename) ? "input.zip" : "input.xml");
      await stage(input, signal);
      const fh = await open(input), prefix = Buffer.alloc(4);
      try { await fh.read(prefix, 0, 4, 0); }
      finally { await fh.close(); }
      if (!input.endsWith(".zip") && prefix.readUInt16BE(0) === 0x504b) {
        await rename(input, (input = path.join(dir, "input.zip")));
      }
      signal.throwIfAborted();
      Object.assign(job, { status: "running", updatedAt: Date.now() });
      accept({ ...job });
      const stagedPath = path.join(dir, "staged.sqlite");
      // Never give the parser the Hub data key. Its temporary database is
      // readable only for the lifetime of this import.
      const stagingKey = isProtectedDatabase(path.join(this.#options.stateDir, "health.sqlite")) ? randomBytes(32) : undefined;
      const release = stagingKey && registerDataKey(dir, stagingKey);
      try {
        await parseInWorker({
          input, stagedPath, stagingKey, clearedAt: clearState.clearedAt, limits: this.#limits,
          metrics: APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2, bodyMetrics: APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2,
        }, signal, (count) => Object.assign(job, { progressRecords: count, updatedAt: Date.now() }));
        await rm(input);
        signal.throwIfAborted();
        Object.assign(job, await this.#options.publish(stagedPath, clearState.clearEpoch, signal));
      } finally { release?.(); stagingKey?.fill(0); }
      outcome = "succeeded";
    } catch (err) {
      const cause = signal.aborted ? signal.reason : err;
      failure = cause instanceof AppleHealthImportError ? cause
        : (cause as { body?: { error?: string } } | null)?.body?.error === "clear_epoch_mismatch" ? cancelled()
        : new Error("Could not complete the Apple Health import.");
      if (failure instanceof AppleHealthImportError && failure.code === "health_import_cancelled") outcome = "cancelled";
    } finally {
      clearTimeout(timer);
      if (created) {
        try { await rm(dir, { recursive: true, force: true }); }
        catch {
          outcome = "failed";
          failure = new Error("Could not remove Apple Health import staging.");
        }
      }
      job.status = outcome;
      job.updatedAt = job.finishedAt = Date.now();
      if (failure) {
        if (outcome === "failed") job.error = failure.message;
        reject(failure);
      }
      this.#active = undefined;
    }
  }
  async cancelAll(): Promise<void> {
    const active = this.#active;
    active?.controller.abort(cancelled());
    await active?.done;
    await this.start();
    await this.#sweep();
    const startedAt = active && this.#jobs.get(active.id)?.startedAt;
    this.#jobs.clear();
    this.#latestId = undefined;
    if (active) {
      const now = Date.now();
      this.#jobs.set(active.id, { jobId: active.id, status: "cancelled", startedAt: startedAt ?? now, updatedAt: now, finishedAt: now });
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    await this.cancelAll();
  }
}
