import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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

export interface AppleHealthImportLimits {
  maxUploadBytes: number;
  maxDecompressedBytes: number;
  ratioThresholdBytes: number;
  maxCompressionRatio: number;
  maxTokenBytes: number;
  maxTokens: number;
  maxAttributes: number;
  maxDepth: number;
  timeoutMs: number;
}
const defaults: AppleHealthImportLimits = {
  maxUploadBytes: 512 * 1024 * 1024,
  maxDecompressedBytes: 2 * 1024 * 1024 * 1024,
  ratioThresholdBytes: 10 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxTokenBytes: 256 * 1024,
  maxTokens: 30_000_000,
  maxAttributes: 128,
  maxDepth: 64,
  timeoutMs: 5 * 60_000,
};

type PublishCounts = Required<Pick<AppleHealthImportJobStatus, "importedDays" | "importedWorkouts" | "importedSleepNights">>;

export type StagedHealthRow =
  | { domain: "daily"; row: AppleHealthDailyMetricInputV2 & { earliestSampleMs?: number } }
  | { domain: "sleep"; row: AppleHealthSleepSegmentInput }
  | { domain: "workouts"; row: AppleHealthWorkoutInputV2 }
  | { domain: "body"; row: AppleHealthBodySampleInputV2 }
  | { domain: "timeseries"; row: AppleHealthTimeseriesSample }
  | { domain: "workout_hr"; row: AppleHealthWorkoutHrSeries }
  | { domain: "activity_summary"; row: AppleHealthActivitySummaryInput }
  | { domain: "characteristics"; row: AppleHealthCharacteristicsInput };

const stagedDomains: ReadonlySet<string> = new Set([
  "daily", "sleep", "workouts", "body", "timeseries", "workout_hr", "activity_summary", "characteristics",
] satisfies StagedHealthRow["domain"][]);

export async function visitHealthImportRows(stagedPath: string, visit: (item: StagedHealthRow) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const staged = new DatabaseSync(stagedPath, { readOnly: true });
  try {
    // A curve may precede its workout in staging. A second streaming pass avoids sorting or buffering payloads.
    const scan = staged.prepare("SELECT domain, CASE WHEN (domain='workout_hr')=? THEN payload END AS payload FROM import_rows ORDER BY rowid");
    let hasCurves = false, processed = 0;
    for (const curvesOnly of [false, true]) {
      if (curvesOnly && !hasCurves) break;
      for (const item of scan.iterate(Number(curvesOnly))) {
        const domain = String(item.domain);
        if (!stagedDomains.has(domain)) throw new Error("Unexpected Apple Health staging record.");
        const curve = domain === "workout_hr";
        if (curve) hasCurves = true;
        if (curve === curvesOnly) {
          visit({ domain, row: JSON.parse(String(item.payload)) } as StagedHealthRow);
        }
        if (++processed % 128 === 0) { await yieldToHub(); signal?.throwIfAborted(); }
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
  stateDir: string;
  identityDir?: string;
  getIdentityDir?: () => string;
  getClearState: () => { clearEpoch: number; clearedAt: number };
  publish: (stagedPath: string, clearEpoch: number, signal: AbortSignal) => Promise<PublishCounts>;
  limits?: Partial<AppleHealthImportLimits>;
}
export interface HealthImportWorkerInput {
  input: string;
  stagedPath: string;
  clearedAt: number;
  limits: AppleHealthImportLimits;
  metrics: typeof APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2;
  bodyMetrics: typeof APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2;
}
export type HealthImportWorkerMessage =
  | { type: "progress"; count: number }
  | { type: "complete" }
  | { type: "error"; message: string };

export class AppleHealthImportError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const cancelled = () => new AppleHealthImportError(409, "health_import_cancelled", "Apple Health import cancelled.");
const tooLarge = () => new AppleHealthImportError(413, "health_import_too_large", "The export exceeds the input size limit.");
const invalidPath = () => new AppleHealthImportError(400, "invalid_health_import_path", "Choose a regular export file outside Hub state and identity directories.");

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function privateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory()) throw new Error("Unsafe Apple Health staging directory.");
  await chmod(directory, 0o700);
}

function within(root: string, target: string) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

async function openLocal(filePath: string, protectedRoots: string[]) {
  if (!filePath || filePath.includes("\0")) throw invalidPath();
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile()) throw invalidPath();
    const target = await realpath(filePath);
    for (const root of protectedRoots) {
      const canonicalRoot = await realpath(root).catch((error: unknown) => {
        if (isMissing(error)) return path.resolve(root);
        throw error;
      });
      if (within(canonicalRoot, target)) throw invalidPath();
    }
    // O_NONBLOCK also prevents a replaced FIFO from hanging between inspection and open.
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw invalidPath();
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  } catch {
    throw invalidPath();
  }
}

async function stageStream(source: Readable, target: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (source.destroyed || source.readableAborted) throw new AppleHealthImportError(400, "health_upload_interrupted", "The upload was interrupted.");
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      bytes += chunk.length;
      next(bytes > limit ? tooLarge() : null, chunk);
    },
  });
  // An oversized IncomingMessage must remain usable long enough to send HTTP 413.
  const bridge = new PassThrough();
  const forwardError = (error: Error) => bridge.destroy(error);
  source.on("error", forwardError);
  source.pipe(bridge);
  try {
    await pipeline(bridge, counter, createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
    if (!bytes) throw new AppleHealthImportError(400, "empty_health_export", "The export is empty.");
  } finally {
    source.unpipe(bridge);
    source.off("error", forwardError);
    if (!source.destroyed) source.resume();
  }
}

async function parseInWorker(data: HealthImportWorkerInput, signal: AbortSignal, progress: (count: number) => void) {
  signal.throwIfAborted();
  // Node >=22.20 strips worker TypeScript in a source checkout. Packaged Hubs run the compiled ESM sibling.
  const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const worker = new Worker(new URL("./apple-health-import-worker" + suffix, import.meta.url), { workerData: data, execArgv: [] });
  let onAbort: () => void = () => {};
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      worker.on("message", (event: HealthImportWorkerMessage) => {
        if (event.type === "progress") progress(event.count);
        else if (event.type === "complete") resolve();
        else reject(new AppleHealthImportError(400, "invalid_health_export", event.message));
      });
      worker.once("error", () => reject(new Error("The Apple Health import worker failed.")));
      worker.once("exit", () => reject(new Error("The Apple Health import worker stopped.")));
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    await worker.terminate();
  }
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
    this.#limits = { ...defaults, ...options.limits };
    this.#root = path.join(options.stateDir, "cache", "health-import");
  }

  start(): Promise<void> {
    return this.#started ??= this.#sweep();
  }

  async #sweep() {
    // Never traverse a substituted parent directory when removing plaintext staging.
    for (const directory of [this.#options.stateDir, path.dirname(this.#root)]) {
      const stat = await lstat(directory).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (!stat) return;
      if (!stat.isDirectory()) throw new Error("Unsafe Apple Health staging directory.");
    }
    await rm(this.#root, { recursive: true, force: true });
  }

  get(jobId: string): AppleHealthImportJobStatus | undefined {
    const job = this.#jobs.get(jobId);
    return job && { ...job };
  }
  latest(): AppleHealthImportJobStatus | undefined {
    return this.#latestId ? this.get(this.#latestId) : undefined;
  }

  upload(stream: Readable, filename = ""): Promise<AppleHealthImportJobStatus> {
    return this.#submit(filename, (input, signal) => stageStream(stream, input, this.#limits.maxUploadBytes, signal));
  }

  local(filePath: string): Promise<AppleHealthImportJobStatus> {
    return this.#submit(filePath, async (input, signal) => {
      const { stateDir, identityDir, getIdentityDir } = this.#options;
      const roots = [stateDir, identityDir, getIdentityDir?.()].filter((dir): dir is string => Boolean(dir));
      const file = await openLocal(filePath, roots);
      const source = file.createReadStream({ autoClose: false });
      try {
        await stageStream(source, input, Math.max(this.#limits.maxDecompressedBytes, this.#limits.maxUploadBytes), signal);
      } finally {
        source.destroy();
        await file.close();
      }
    });
  }

  async #submit(filename: string, stage: Stager): Promise<AppleHealthImportJobStatus> {
    if (this.#closed || this.#active) {
      throw new AppleHealthImportError(409, "health_import_unavailable", "Another import is active or the Hub is closing.");
    }
    const clearState = this.#options.getClearState();
    const jobId = randomUUID();
    const now = Date.now();
    const job: AppleHealthImportJobStatus = { jobId, status: "queued", startedAt: now, updatedAt: now };
    const controller = new AbortController();
    this.#jobs.set(jobId, job);
    if (this.#jobs.size > 32) this.#jobs.delete(this.#jobs.keys().next().value!);
    this.#latestId = jobId;
    let accept!: (job: AppleHealthImportJobStatus) => void;
    let reject!: (error: Error) => void;
    const admitted = new Promise<AppleHealthImportJobStatus>((ok, fail) => { accept = ok; reject = fail; });
    const done = this.#run(job, filename, controller, clearState, stage, accept, reject);
    this.#active = { id: jobId, controller, done };
    return admitted;
  }

  async #run(job: AppleHealthImportJobStatus, filename: string, controller: AbortController,
    clearState: { clearEpoch: number; clearedAt: number }, stage: Stager,
    accept: (job: AppleHealthImportJobStatus) => void, reject: (error: Error) => void) {
    const dir = path.join(this.#root, job.jobId);
    const signal = controller.signal;
    const timer = setTimeout(() => controller.abort(
      new AppleHealthImportError(408, "health_import_timeout", "The Apple Health import timed out."),
    ), this.#limits.timeoutMs);
    timer.unref();
    let outcome: AppleHealthImportJobStatus["status"] = "failed";
    let failure: Error | undefined;
    let created = false;
    try {
      await this.start();
      signal.throwIfAborted();
      await privateDirectory(this.#options.stateDir);
      await privateDirectory(path.dirname(this.#root));
      await privateDirectory(this.#root);
      await mkdir(dir, { mode: 0o700 });
      created = true;
      let input = path.join(dir, /\.zip$/i.test(filename) ? "input.zip" : "input.xml");
      await stage(input, signal);
      const file = await open(input);
      const prefix = Buffer.alloc(4);
      try { await file.read(prefix, 0, 4, 0); } finally { await file.close(); }
      if (!input.endsWith(".zip") && prefix.readUInt16BE(0) === 0x504b) {
        const zip = path.join(dir, "input.zip");
        await rename(input, zip);
        input = zip;
      }
      signal.throwIfAborted();
      job.status = "running";
      job.updatedAt = Date.now();
      accept({ ...job });
      const stagedPath = path.join(dir, "staged.sqlite");
      await parseInWorker({ input, stagedPath, clearedAt: clearState.clearedAt, limits: this.#limits,
        metrics: APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2, bodyMetrics: APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2 }, signal, (count) => {
        job.progressRecords = count;
        job.updatedAt = Date.now();
      });
      signal.throwIfAborted();
      Object.assign(job, await this.#options.publish(stagedPath, clearState.clearEpoch, signal));
      outcome = "succeeded";
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      if (cause instanceof AppleHealthImportError) failure = cause;
      else if ((cause as { body?: { error?: string } } | null)?.body?.error === "clear_epoch_mismatch") failure = cancelled();
      else failure = new Error("Could not complete the Apple Health import.");
      if (failure instanceof AppleHealthImportError && failure.code === "health_import_cancelled") outcome = "cancelled";
    } finally {
      clearTimeout(timer);
      if (created) {
        try { await rm(dir, { recursive: true, force: true }); }
        catch { outcome = "failed"; failure = new Error("Could not remove Apple Health import staging."); }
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
