import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserRequest, BrowserResult } from "@kulo/protocol";
import {
  allSettledOk, check, decodeBase64Chunk, defined, enqueueKeyed, FLOW_ID_RE,
  readNoFollowText, rmTree, sha256Hex, SUPPORTED_PLATFORMS, withNoFollowFd,
} from "./computer-browser-host.js";
import { MainChromeFlowDriver } from "./flow-main-driver.js";
import { ensurePrivateDir, writePrivateJsonAtomic } from "./platform-fs.js";

const MAX_CHUNK = 1024 * 1024, MAX_FILE = 250 * 1024 * 1024, MAX_INPUT_TOTAL = 300 * 1024 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_STATUSES = new Set(["prepared", "submitting", "running", "completed", "needs_review", "stopped"]);
const INPUT_EXT: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp",
  "image/gif": ".gif", "video/mp4": ".mp4", "video/webm": ".webm",
};
const DIR_ERR = "Flow browser storage must be a private directory";
const UNAUTH = "Flow browser connection is no longer authorized";

const idOf = (v: unknown, label: string): string => { check(typeof v === "string" && FLOW_ID_RE.test(v) && v !== "constructor" && v !== "prototype", `Invalid Flow ${label}`); return v; };
const cp = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const isSub = (j: FlowJobState) => j.submittedAt !== undefined;
const canRetry = (j: FlowJobState) => j.status === "needs_review" && !isSub(j);
const validDur = (d?: number) => d === undefined || (Number.isFinite(d) && d > 0 && d <= 60);
const validModel = (m?: string) => m === undefined || (typeof m === "string" && m.length <= 200);

export interface FlowJobState {
  id: string; profileRef: string; fingerprint: string;
  status: "prepared" | "submitting" | "running" | "completed" | "needs_review" | "stopped";
  remoteUrl?: string; baselineUrls: string[]; mediaUrl?: string; submittedAt?: number; preparedAt?: number;
  quote?: NonNullable<BrowserResult["quote"]>; updatedAt: number; remoteMayBeRunning?: boolean;
  file?: { name: string; mimeType: string; size: number };
  uploads: Record<string, { name: string; mimeType: string; size: number; complete: boolean }>;
}
interface FlowState { version: 1; jobs: Record<string, FlowJobState> }
export interface FlowSubmitInput { job: FlowJobState; prompt: string; modelId?: string; durationSeconds?: number; referencePaths: string[] }
export interface FlowBrowserDriver {
  open?(): Promise<BrowserResult>; check(): Promise<BrowserResult>;
  prepare?(input: FlowSubmitInput, beforePrepare: (pageUrl: string, baselineUrls: string[]) => void): Promise<BrowserResult>;
  submit(input: FlowSubmitInput, beforeSubmit: (pageUrl: string, baselineUrls: string[]) => void): Promise<BrowserResult>;
  poll(job: FlowJobState): Promise<BrowserResult & { mediaUrl?: string }>;
  stop?(job: FlowJobState): Promise<BrowserResult>;
  download(job: FlowJobState, destination: string): Promise<{ name: string; mimeType: string; size: number } | null>;
  close(): Promise<void>;
}
export interface FlowBrowserServiceOptions {
  rootDir: string; platform?: NodeJS.Platform; executablePath?: string;
  driverFactory?: (connectionDirectory: string) => Promise<FlowBrowserDriver>; now?: () => number;
}

export function flowBrowserExecutable(platform: NodeJS.Platform = process.platform): string | undefined {
  const list = platform === "darwin" ? [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ] : platform === "linux" ? [
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/opt/google/chrome/chrome",
  ] : platform === "win32" ? [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
    .filter((v): v is string => Boolean(v))
    .map((r) => path.join(r, "Google", "Chrome", "Application", "chrome.exe")) : [];
  return list.find((f) => fs.existsSync(f));
}

/** Keeps Flow job state and connection output outside Worker RPC. */
export class FlowBrowserService {
  readonly rootDir: string;
  readonly available: boolean;
  readonly #opts: FlowBrowserServiceOptions;
  readonly #path: string;
  readonly #drv = new Map<string, Promise<FlowBrowserDriver>>();
  readonly #q = new Map<string, Promise<unknown>>();
  #st: FlowState = { version: 1, jobs: {} };
  #closed = false;
  #gen = 0;

  constructor(options: FlowBrowserServiceOptions) {
    this.#opts = options;
    this.rootDir = ensurePrivateDir(path.resolve(options.rootDir), { errorMessage: DIR_ERR });
    const plat = options.platform ?? process.platform;
    this.available = Boolean(options.driverFactory || (SUPPORTED_PLATFORMS.has(plat) && (options.executablePath || flowBrowserExecutable(plat))));
    this.#path = path.join(this.rootDir, "jobs.json");
    if (fs.existsSync(this.#path)) {
      const st = JSON.parse(readNoFollowText(this.#path, 8 * 1024 * 1024, "Flow state exceeds limit")) as FlowState;
      check(st.version === 1 && st.jobs && !Array.isArray(st.jobs), "Invalid Flow state");
      for (const [id, job] of Object.entries(st.jobs)) {
        idOf(id, "job ID"); idOf(job.profileRef, "profile");
        check(job.id === id && VALID_STATUSES.has(job.status) && Array.isArray(job.baselineUrls) && job.uploads && Number.isFinite(job.updatedAt), "Invalid Flow job");
      }
      this.#st = st;
    }
    this.#prune();
  }

  #now(): number { return this.#opts.now?.() ?? Date.now(); }
  #persist(): void { writePrivateJsonAtomic(this.#path, this.#st, { pretty: false, fsync: false, dirErrorMessage: DIR_ERR }); }
  #touch(j: FlowJobState): void { j.updatedAt = this.#now(); this.#persist(); }
  #file(p: string, id: string, name: string): string { return path.join(this.#dir(p, id), name); }
  #asset(p: string, jobId: string, id: string, mime: string): string { return this.#file(p, jobId, id + INPUT_EXT[mime]); }
  #rev(profileRef: string, message: string, extra?: Partial<BrowserResult>): BrowserResult { return { status: "needs_review", profileRef, message, ...extra }; }
  #meta(p: string, j: FlowJobState) { return { profileRef: p, jobId: j.id, submitted: isSub(j), ...defined({ remoteId: isSub(j) ? j.id : undefined }) }; }

  #dir(profileRef: string, jobId?: string): string {
    const target = path.join(this.rootDir, jobId ? "jobs" : "connections", profileRef, ...(jobId ? [jobId] : []));
    let cur = this.rootDir;
    for (const part of path.relative(this.rootDir, target).split(path.sep)) {
      cur = path.join(cur, part);
      if (!fs.existsSync(cur)) fs.mkdirSync(cur, { mode: 0o700 });
      const info = fs.lstatSync(cur); check(info.isDirectory() && !info.isSymbolicLink(), "Invalid Flow storage path");
    }
    return target;
  }

  #job(p: string, id: string): FlowJobState | undefined {
    const j = Object.hasOwn(this.#st.jobs, id) ? this.#st.jobs[id] : undefined;
    check(!j || j.profileRef === p, "Flow job belongs to a different browser connection");
    return j;
  }

  #createJob(profileRef: string, id: string, fingerprint = ""): FlowJobState {
    check(Object.keys(this.#st.jobs).length < 1000, "Flow job storage full");
    return (this.#st.jobs[id] = { id, profileRef, fingerprint, status: "prepared", baselineUrls: [], updatedAt: this.#now(), uploads: {} });
  }

  #prune(): void {
    let changed = false;
    for (const [id, j] of Object.entries(this.#st.jobs)) {
      if ((j.status === "completed" || j.status === "prepared") && this.#now() - j.updatedAt > RETENTION_MS) {
        rmTree(path.join(this.rootDir, "jobs", j.profileRef, id));
        delete this.#st.jobs[id]; changed = true;
      }
    }
    if (changed) this.#persist();
  }

  async #dropDriver(p: string): Promise<void> { const d = this.#drv.get(p); this.#drv.delete(p); if (d) await Promise.allSettled([d.then((v) => v.close())]); }

  async #driver(p: string, isActive: () => boolean = () => true): Promise<FlowBrowserDriver> {
    check(!this.#closed && isActive(), UNAUTH);
    let d = this.#drv.get(p);
    if (!d) {
      const dir = this.#dir(p), gen = this.#gen;
      d = (async () => {
        const created = await (this.#opts.driverFactory ? this.#opts.driverFactory(dir) : MainChromeFlowDriver.open(dir));
        if (gen !== this.#gen || this.#closed || !isActive()) { await created.close(); throw new Error(UNAUTH); }
        return created;
      })();
      this.#drv.set(p, d);
      try { await d; } catch { this.#drv.delete(p); throw new Error("Flow browser could not start"); }
    }
    return d;
  }

  async request(req: BrowserRequest, isActive: () => boolean = () => true): Promise<BrowserResult> {
    check(req && typeof req === "object", "Invalid Flow request");
    check(!("takeover" in req) || (req.action === "check" && typeof req.takeover === "boolean"), "Invalid Flow takeover");
    const profileRef = idOf(req.profileRef, "profile");
    check(this.available, "No supported Flow browser");
    check(!this.#closed, "Flow browser service is closed");
    return enqueueKeyed(this.#q, profileRef, async () => {
      try { check(!this.#closed && isActive(), UNAUTH); this.#prune(); return await this.#dispatch(req, isActive); }
      catch (err) { await this.#dropDriver(profileRef); throw err; }
    });
  }

  async #dispatch(req: BrowserRequest, isActive: () => boolean): Promise<BrowserResult> {
    const { profileRef: p, action } = req;
    if (action === "open") { const d = await this.#driver(p, isActive); return { ...(await (d.open ? d.open() : d.check())), profileRef: p }; }
    if (action === "check") return (await this.#reconcileStopped(p, isActive)) ?? { ...(await (await this.#driver(p, isActive)).check()), profileRef: p };
    check("jobId" in req, "Unknown Flow action");
    const jobId = idOf(req.jobId, "job ID");
    let job = this.#job(p, jobId);

    if (action === "upload") {
      const assetId = idOf(req.assetId, "asset ID");
      check(Object.hasOwn(INPUT_EXT, req.mimeType) && typeof req.name === "string" && req.name.length <= 255
        && !/[\x00-\x1f\\/]/.test(req.name) && typeof req.final === "boolean", "Invalid Flow reference");
      const bytes = Number.isSafeInteger(req.offset) && req.offset >= 0 ? decodeBase64Chunk(req.data, MAX_CHUNK) : null;
      check(bytes, "Invalid Flow upload chunk");
      job ??= this.#createJob(p, jobId);
      const retry = canRetry(job), up = Object.hasOwn(job.uploads, assetId) ? job.uploads[assetId] : undefined;
      check(job.status === "prepared" || retry, "Flow references cannot change after submission");
      check((!retry || up) && (!up || (up.name === req.name && up.mimeType === req.mimeType)), "Flow reference identity changed");
      const file = this.#asset(p, jobId, assetId, req.mimeType), info = fs.existsSync(file) ? fs.lstatSync(file) : undefined;
      check(!info || (!info.isSymbolicLink() && info.isFile()), "Invalid Flow reference storage");
      const size = info?.size ?? 0;
      const saveUp = (n: number) => { job!.uploads[assetId] = { name: req.name, mimeType: req.mimeType, size: n, complete: req.final }; this.#touch(job!); };
      check(!(up?.complete && req.final && req.offset + bytes.length !== size), "Flow reference content changed");
      let offset = size;
      if (size !== req.offset) {
        check(req.offset + bytes.length <= size && withNoFollowFd(file, fs.constants.O_RDONLY, (fd) => {
          const prev = Buffer.alloc(bytes.length); fs.readSync(fd, prev, 0, prev.length, req.offset); return prev.equals(bytes);
        }), "Flow upload offset mismatch");
        if (req.offset + bytes.length === size && (!up || up.size <= req.offset)) saveUp(size);
      } else {
        check(!up?.complete, "Flow reference already complete");
        const total = Object.values(job.uploads).reduce((s, f) => s + f.size, 0) + bytes.length;
        const limit = req.mimeType.startsWith("image/") ? 25 * 1024 * 1024 : MAX_FILE;
        check(size + bytes.length <= limit && total <= MAX_INPUT_TOTAL, "Flow references exceed size limit");
        withNoFollowFd(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, (fd) => fs.writeFileSync(fd, bytes), 0o600);
        saveUp((offset = size + bytes.length));
      }
      return { status: "ready", profileRef: p, jobId, submitted: false, offset };
    }

    if (action === "prepare" || action === "submit") {
      check(typeof req.prompt === "string" && req.prompt.trim() && req.prompt.length <= 32_000, "Invalid Flow prompt");
      check(validDur(req.durationSeconds), "Invalid Flow duration");
      check(validModel(req.modelId), "Invalid Flow model");
      const refs = req.referenceIds ?? [];
      check(Array.isArray(refs) && refs.length <= 6, "Too many Flow references");
      for (const id of refs) idOf(id, "asset ID");
      const fp = sha256Hex(JSON.stringify({ prompt: req.prompt.trim(), modelId: req.modelId ?? "", duration: req.durationSeconds ?? null, references: refs }));
      check(!job?.fingerprint || job.fingerprint === fp, "Flow job ID cannot be reused for another request");
      if (job && job.status !== "prepared" && !canRetry(job)) return this.#res(job);
      await this.#reconcileStopped(p, isActive);
      const busy = Object.values(this.#st.jobs).some((o) =>
        o.profileRef === p && o.id !== jobId && (o.status === "submitting" || o.status === "running" || o.remoteMayBeRunning));
      if (busy) return this.#rev(p, "存在未完成 Flow 生成，请先处理原任务。", { jobId, submitted: false });
      job ??= this.#createJob(p, jobId, fp); job.fingerprint = fp;
      const referencePaths = refs.map((id) => { check(job!.uploads[id]?.complete, "Flow reference incomplete"); return this.#asset(p, jobId, id, job!.uploads[id]!.mimeType); });
      this.#persist();
      try {
        const driver = await this.#driver(p, isActive);
        const input: FlowSubmitInput = { job: cp(job), prompt: req.prompt.trim(), modelId: req.modelId, durationSeconds: req.durationSeconds, referencePaths };
        const accepted = (r: BrowserResult) => this.#observeAcceptance(job!, r) ? { ...r, ...this.#res(job!), quote: job!.quote ? cp(job!.quote) : undefined } : undefined;
        if (action === "prepare") {
          if (!driver.prepare) return this.#rev(p, "请连接主 Chrome 后继续。", { jobId, submitted: false });
          const r = await driver.prepare(input, (url, base) => {
            check(isActive(), "Flow connection revoked");
            job!.preparedAt ??= this.#now(); job!.remoteUrl = url; job!.baselineUrls = base; this.#touch(job!);
          });
          const acc = accepted(r); if (acc) return acc;
          check(isActive(), UNAUTH);
          if (r.preparationSent === false && input.job.preparedAt === undefined && !isSub(job)) { delete job.preparedAt; delete job.quote; }
          const q = r.quote;
          const okQ = job.preparedAt !== undefined && r.status === "ready" && r.prepared
            && q && Number.isFinite(q.credits) && q.credits >= 0 && q.outputs === 1 && validDur(q.durationSeconds) && validModel(q.modelId);
          if (okQ) { job.quote = cp(q); job.status = "prepared"; } else { job.status = "needs_review"; delete job.quote; }
          this.#touch(job);
          return { ...r, ...this.#res(job), prepared: job.quote !== undefined, quote: job.quote ? cp(job.quote) : undefined, submitted: false };
        }
        const r = await driver.submit(input, (url, base) => {
          check(isActive(), UNAUTH);
          job!.status = "submitting"; job!.remoteUrl = url; job!.baselineUrls = base;
          job!.submittedAt = this.#now(); job!.remoteMayBeRunning = true; this.#touch(job!);
        });
        const acc = accepted(r); if (acc) return acc;
        job.status = r.status === "running" ? "running" : "needs_review";
        if (r.remoteUrl) job.remoteUrl = r.remoteUrl;
        this.#touch(job);
        return { ...r, ...this.#meta(p, job) };
      } catch {
        if (action === "prepare") delete job.quote;
        job.status = "needs_review"; this.#touch(job); await this.#dropDriver(p);
        return this.#rev(p, isSub(job) ? "提交未确认，请核对原任务。" : "请检查 Flow 页面。", this.#meta(p, job));
      }
    }

    check(job, "Flow job not found");
    if (action === "stop") {
      if (!isSub(job) && job.preparedAt !== undefined) job.remoteMayBeRunning = true;
      job.status = "stopped"; this.#touch(job);
      if (!isSub(job) && job.remoteMayBeRunning) { try { await this.#reconcileStoppedJob(job, await this.#driver(p, isActive)); } catch { /* reserved */ } }
      for (const [id, up] of Object.entries(job.uploads)) fs.rmSync(this.#asset(p, jobId, id, up.mimeType), { force: true });
      const msg = job.remoteMayBeRunning ? (!isSub(job) ? "已停止，原请求仍待核对。" : "已停止，网页生成可能仍在继续。") : "已停止。";
      return { ...this.#res(job), message: msg };
    }
    if (action === "read") {
      check(job.file && job.status === "completed", "Flow output not ready");
      check(Number.isSafeInteger(req.offset) && req.offset >= 0 && Number.isSafeInteger(req.length)
        && req.length >= 1 && req.length <= MAX_CHUNK && req.offset <= job.file.size, "Invalid Flow output range");
      const data = withNoFollowFd(this.#file(p, jobId, "output.mp4"), fs.constants.O_RDONLY, (fd) => {
        const size = fs.fstatSync(fd).size; check(size === job!.file!.size && size <= MAX_FILE, "Flow output changed");
        const buf = Buffer.alloc(Math.min(req.length, size - req.offset));
        fs.readSync(fd, buf, 0, buf.length, req.offset);
        return buf.toString("base64");
      });
      return { ...this.#res(job), data, offset: req.offset };
    }
    check(action === "poll" || action === "download", "Unknown Flow action");
    if (job.file || (job.status === "stopped" && action === "download") || !isSub(job)) return this.#res(job);
    const driver = await this.#driver(p, isActive), ins = await driver.poll(cp(job));
    if (ins.status === "completed" && ins.mediaUrl) { if (job.status !== "stopped") job.status = "completed"; job.mediaUrl = ins.mediaUrl; job.remoteMayBeRunning = false; }
    else if (job.status === "stopped" && ins.status === "stopped") job.remoteMayBeRunning = false;
    else if (ins.status === "running" && job.status !== "stopped") job.status = "running";
    else if (job.status !== "stopped") job.status = "needs_review";
    this.#touch(job);
    if (action === "download" && job.status === "completed") {
      const file = await driver.download(cp(job), this.#file(p, jobId, "output.mp4"));
      if (!file) return { ...this.#res(job), status: "needs_review", message: "未获取到安全视频内容；未重新生成。" };
      check(file.size >= 12 && file.size <= MAX_FILE, "Flow output exceeds size limit");
      job.file = file; this.#persist();
    }
    return { ...this.#res(job), ...defined({ message: ins.message }) };
  }

  #res(j: FlowJobState): BrowserResult {
    return {
      status: j.status === "prepared" ? "ready" : j.status === "submitting" || j.status === "needs_review" ? "needs_review" : j.status,
      ...(j.quote ? { prepared: true, quote: cp(j.quote) } : {}),
      profileRef: j.profileRef, jobId: j.id, submitted: isSub(j),
      remoteId: isSub(j) ? j.id : undefined, remoteUrl: j.remoteUrl, ...(j.file ? { file: cp(j.file) } : {}),
    };
  }
  #observeAcceptance(j: FlowJobState, r: BrowserResult): boolean {
    if (r.submitted !== true || isSub(j)) return false;
    j.submittedAt = this.#now(); j.remoteMayBeRunning = true;
    if (j.status !== "stopped") j.status = "running";
    j.remoteUrl ??= r.remoteUrl; this.#touch(j);
    return true;
  }
  async #reconcileStopped(p: string, isActive: () => boolean): Promise<BrowserResult | undefined> {
    const jobs = Object.values(this.#st.jobs).filter((j) => j.profileRef === p && j.status === "stopped" && j.remoteMayBeRunning);
    if (!jobs.length) return undefined;
    const d = await this.#driver(p, isActive);
    let pending = false;
    for (const j of jobs) { try { if (!(await this.#reconcileStoppedJob(j, d))) pending = true; } catch { pending = true; } }
    return pending ? this.#rev(p, "已停止的 Flow 请求仍待核对。") : undefined;
  }
  async #reconcileStoppedJob(j: FlowJobState, d: FlowBrowserDriver): Promise<boolean> {
    const sub = isSub(j), r = sub ? await d.poll(cp(j)) : j.preparedAt !== undefined ? await d.stop?.(cp(j)) : undefined;
    if (!r) return false;
    this.#observeAcceptance(j, r);
    const done = r.status === "stopped" || (sub && r.status === "completed" && "mediaUrl" in r && r.mediaUrl);
    if ((!sub && isSub(j)) || !done) return false;
    j.remoteMayBeRunning = false;
    if ("mediaUrl" in r && typeof r.mediaUrl === "string") j.mediaUrl = r.mediaUrl;
    this.#touch(j);
    return true;
  }
  async suspend(): Promise<void> {
    this.#gen++;
    const drivers = [...this.#drv.values()]; this.#drv.clear();
    check(await allSettledOk(drivers.map(async (d) => (await d).close())), "Flow connections could not detach");
  }
  async close(): Promise<void> { this.#closed = true; await this.suspend(); }
}
