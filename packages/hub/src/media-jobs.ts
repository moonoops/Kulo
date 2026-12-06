import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import {
  getImageModelProfile, mergeImageGenerationParameters, normalizeImageGenerationParameters,
  type BrowserRequest, type BrowserResult, type CapabilityRecord, type ChatAttachment,
  type MediaConnectionView, type MediaJob, type MediaJobRequest, type MediaJobSource,
  type MediaKind, type MediaOutputFormat,
} from "@kulo/protocol";
import { CapabilityError } from "./capabilities.js";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import {
  MEDIA_OUTPUT_MIMES, MediaAdapterError, customImageRequest, decodeMediaBase64,
  downloadImageOutput, generateImage, imageParameters, validateImageParameters,
  type ImageOutput, type MediaInput,
} from "./media-adapters.js";
import { KuloUploadStore, MAX_MESSAGE_UPLOAD_BYTES, MAX_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES } from "./uploads.js";

export interface MediaCapabilities {
  resolve(id: string | undefined, kind: MediaKind, format?: MediaOutputFormat, request?: Partial<MediaJobRequest>): Promise<{ capability: CapabilityRecord; connection: MediaConnectionView; selectionReason?: string }>;
  connection(id: string): Promise<MediaConnectionView>;
  apiKey(connectionId: string, expectedOrigin?: string): Promise<string>;
  markGenerated?(id: string, expectedRevision: number): Promise<void>;
}

export interface MediaJobsOptions {
  harness: Harness; capabilities: MediaCapabilities; uploads: KuloUploadStore;
  browser: (envId: string, request: BrowserRequest) => Promise<BrowserResult>;
  validateSource?: (source: MediaJobSource, job?: MediaJob) => void | Promise<void>;
  validateInput?: (assetId: string, source: MediaJobSource) => void | Promise<void>;
  onChanged?: () => void | Promise<void>; onCreated?: (job: MediaJob) => void | Promise<void>;
  onCompleted?: (job: MediaJob) => void | Promise<void>; onSettled?: (job: MediaJob) => void | Promise<void>;
  fetcher?: typeof fetch; pollIntervalMs?: number;
}

interface OutputReceipt { name: string; mimeType: string; file?: string; url?: string }
interface StoredMediaJob extends MediaJob {
  fingerprint: string; connection: MediaConnectionView; submitted?: boolean;
  outputs?: OutputReceipt[]; settledVersion?: number; notifiedSettledVersion?: number; originalRunEpoch?: number;
}
export interface MediaJobsState { jobs: Record<string, StoredMediaJob>; operations: Record<string, string> }

export const KuloMediaJobsDoc = defineDoc<MediaJobsState & JsonObject>({
  kind: "kulo.media-jobs", version: 1, scope: "session",
  initial: () => ({ jobs: {}, operations: {} }) as MediaJobsState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

export class MediaJobError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "MediaJobError";
  }
}
function check(cond: unknown, status: number, code: string, message: string): asserts cond {
  if (!cond) throw new MediaJobError(status, code, message);
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const ctx = BACKGROUND_CONTEXT;
const own = <T>(rec: Readonly<Record<string, T>> | undefined, key: string): T | undefined => (rec && Object.hasOwn(rec, key) ? rec[key] : undefined);
const ACTIVE = new Set<MediaJob["status"]>(["queued", "submitting", "running", "collecting"]);
const SETTLED = new Set<MediaJob["status"]>(["failed", "stopped", "needs_user", "needs_reconciliation"]);
const FLOW_DEFAULTS = new Set(["auto", "default", "flow", "flowauto", "flowdefault", "默认", "网页默认", "flow默认", "flow网页默认"]);
const FLOW_MISSING = "原 Flow 浏览器连接已移除，请通过右侧对话恢复原设备和会话后，继续取回本作业。";
const FLOW_CHANGED = "Flow 浏览器连接已改变，请恢复原设备和会话后继续取回本作业。";
const flowLabel = (v: string) => v.toLowerCase().replace(/[\s-]+/g, "");
const intIn = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const strMax = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max;

function publicJob(value: StoredMediaJob): MediaJob {
  const { fingerprint: _f, connection: _c, submitted: _s, outputs: _o, settledVersion: _sv, notifiedSettledVersion: _nv, originalRunEpoch: _oe, ...job } = clone(value);
  return job;
}

const opKey = (req: MediaJobRequest): string => JSON.stringify([
  req.source.setupClientId ? `setup:${req.source.setupClientId}` : req.source.ticketId ? `ticket:${req.source.ticketId}` : `conversation:${req.source.conversationId}`,
  req.operationId,
]);

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, i]) => [k, canonicalize(i)]));
}

function fingerprint(req: MediaJobRequest): string {
  const s = req.source;
  const source = s.setupClientId ? { setupClientId: s.setupClientId, topicId: s.topicId }
    : s.ticketId ? { ticketId: s.ticketId, topicId: s.topicId, projectId: s.projectId }
    : { conversationId: s.conversationId, topicId: s.topicId, projectId: s.projectId };
  return createHash("sha256").update(JSON.stringify(compact({
    capabilityId: req.capabilityId ?? null, kind: req.kind, prompt: req.prompt.trim(),
    inputAssetIds: req.inputAssetIds ?? [], format: req.format ?? null, aspectRatio: req.aspectRatio ?? null,
    quality: req.quality ?? null, durationSeconds: req.durationSeconds ?? null, count: req.count ?? 1, source,
    parameters: req.parameters !== undefined ? canonicalize(req.parameters) : undefined,
    intent: req.intent, preference: req.preference, setupClientId: s.setupClientId,
  }))).digest("hex");
}

const safeError = (err: unknown) =>
  err instanceof MediaAdapterError || err instanceof MediaJobError || err instanceof CapabilityError ? err.message : "媒体执行失败，请检查连接后继续原作业。";
const sameConn = (a: MediaConnectionView, b: MediaConnectionView) =>
  a.id === b.id && a.adapter === b.adapter && a.baseUrl === b.baseUrl && a.origin === b.origin &&
  a.browserEnvId === b.browserEnvId && a.profileRef === b.profileRef && JSON.stringify(a.customAdapter ?? null) === JSON.stringify(b.customAdapter ?? null);
const sameTicket = (a: MediaJobSource, b: MediaJobSource) =>
  a.ticketId === b.ticketId && a.topicId === b.topicId && a.projectId === b.projectId && a.envId === b.envId;

export class KuloMediaJobs {
  readonly #o: MediaJobsOptions;
  readonly #queue = new SerialQueue();
  readonly #work = new Map<string, Promise<void>>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #controllers = new Map<string, AbortController>();
  #started = false;
  #closed = false;

  constructor(options: MediaJobsOptions) { this.#o = options; }

  #snap() { return this.#o.harness.snapshot(KuloMediaJobsDoc, ctx); }
  async #isStopped(id: string) { return this.#closed || (await this.#stored(id)).status === "stopped"; }
  async #stored(id: string): Promise<StoredMediaJob> {
    const value = own((await this.#snap())?.jobs, id);
    check(value, 404, "media_job_not_found", "媒体作业不存在。");
    return clone(value);
  }

  async #change(id: string, update: (value: StoredMediaJob) => void): Promise<StoredMediaJob> {
    const result = await this.#o.harness.commit(async (tx) => {
      const job = own((await tx.doc(KuloMediaJobsDoc)).jobs, id);
      check(job, 404, "media_job_not_found", "媒体作业不存在。");
      const prev = job.status;
      update(job);
      if (job.status !== prev && SETTLED.has(job.status)) job.settledVersion = (job.settledVersion ?? 0) + 1;
      job.updatedAt = Date.now();
      return clone(job);
    }, ctx);
    await this.#o.onChanged?.();
    return result;
  }

  async #assertResolved(job: StoredMediaJob, checkConnId = false) {
    const res = await this.#o.capabilities.resolve(job.capabilityId, job.kind, job.format);
    check(sameConn(job.connection, res.connection) && res.capability.modelId === job.modelId && (!checkConnId || res.capability.connectionId === job.connectionId),
      409, "media_connection_changed", "生成连接或模型已改变，请核对原作业。");
    return res;
  }

  #flow(conn: MediaConnectionView, jobId: string, action: BrowserRequest["action"], extra: Record<string, unknown> = {}) {
    return this.#o.browser(conn.browserEnvId!, { action, profileRef: conn.profileRef!, jobId, ...extra } as BrowserRequest);
  }

  async #loadConn(job: StoredMediaJob, missingMsg = FLOW_MISSING, changedMsg = FLOW_CHANGED): Promise<MediaConnectionView> {
    let conn: MediaConnectionView;
    try { conn = await this.#o.capabilities.connection(job.connectionId); }
    catch (err) {
      if (err instanceof CapabilityError && err.code === "connection_not_found") throw new MediaJobError(409, "media_connection_unavailable", missingMsg);
      throw err;
    }
    check(sameConn(conn, job.connection), 409, "media_connection_changed", changedMsg);
    return conn;
  }

  async start(): Promise<void> {
    if (this.#started && !this.#closed) return;
    this.#closed = false;
    this.#started = true;
    for (const r of Object.values((await this.#snap())?.jobs ?? {})) {
      if (r.status === "submitting") {
        await this.#change(r.id, (j) => {
          j.status = "needs_reconciliation";
          j.error = "提交期间连接中断，请核实原作业后继续，不能直接重复生成。";
        });
        if (this.#o.onSettled) this.#kick(r.id);
      } else if (ACTIVE.has(r.status) || (r.status === "completed" && !r.deliveredAt) || (this.#o.onSettled && SETTLED.has(r.status) && r.settledVersion !== r.notifiedSettledVersion)) {
        this.#kick(r.id);
      }
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
    for (const c of this.#controllers.values()) c.abort();
    await Promise.allSettled([...this.#work.values()]);
    await this.#queue.drain();
  }

  async drain(): Promise<void> { while (this.#work.size) await Promise.all([...this.#work.values()]); }
  async get(id: string): Promise<MediaJob> { return publicJob(await this.#stored(id)); }
  async recoveryConnection(id: string): Promise<MediaConnectionView> { return clone((await this.#stored(id)).connection); }
  async list(source?: { conversationId?: number; ticketId?: string }): Promise<MediaJob[]> {
    return Object.values((await this.#snap())?.jobs ?? {})
      .filter((j) => !source || ((source.conversationId === undefined || j.source.conversationId === source.conversationId) && (source.ticketId === undefined || j.source.ticketId === source.ticketId)))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map(publicJob);
  }

  async create(input: MediaJobRequest): Promise<MediaJob> {
    const req = clone(input);
    this.#validateRequest(req);
    return this.#queue.run(async () => {
      const state = await this.#snap();
      const key = opKey(req);
      const hash = fingerprint(req);
      const legacyKey = req.source.setupClientId ? JSON.stringify([`conversation:${req.source.conversationId}`, req.operationId]) : undefined;
      const prevId = own(state?.operations, key) ?? (legacyKey ? own(state?.operations, legacyKey) : undefined);
      if (prevId) {
        const prev = own(state?.jobs, prevId);
        check(prev && (prev.fingerprint === hash || (Boolean(legacyKey) && prev.source.setupClientId === req.source.setupClientId && prev.prompt === req.prompt.trim())),
          409, "media_operation_conflict", "此生成意图已用于不同请求，请查询原作业；新版本需使用新意图。");
        return publicJob(prev);
      }
      await this.#o.validateSource?.(req.source);
      const desiredFormat = req.format ?? req.parameters?.format ?? (req.intent === "animate" ? "gif" : req.intent === "vector" ? "svg" : undefined);
      const { capability, connection, selectionReason } = await this.#o.capabilities.resolve(req.capabilityId, req.kind, desiredFormat, req);
      check(req.source.setupClientId || capability.allowTaskGeneration, 403, "media_task_generation_not_allowed", "尚未允许此能力按需生成，请通过右侧对话授权后继续。");
      const profile = capability.imageProfile ?? getImageModelProfile(connection.adapter, capability.modelId);
      const explicit = imageParameters({
        adapter: connection.adapter, modelId: capability.modelId, format: req.format ?? capability.formats[0]!,
        aspectRatio: req.aspectRatio, quality: req.quality, count: req.count ?? 1, parameters: req.parameters, imageProfile: profile,
      });
      if (!req.format && !req.parameters?.format) delete explicit.format;
      if (req.count === undefined && req.parameters?.count === undefined) delete explicit.count;
      const parameters = req.kind === "image" ? mergeImageGenerationParameters(capability.defaults, { ...explicit, ...compact({ format: desiredFormat }) }) : undefined;
      const count = parameters?.count ?? req.count ?? 1;
      const format = desiredFormat ?? parameters?.format ?? capability.formats[0];
      check(count <= capability.maxOutputs, 400, "media_output_limit", `此能力每次最多生成 ${capability.maxOutputs} 个结果。`);
      check(!req.inputAssetIds?.length || capability.supportsEdit, 400, "media_edit_unsupported", "此能力不支持参考素材或编辑。");
      check(format && capability.formats.includes(format), 400, "media_format_unsupported", "此能力不支持请求的输出格式。");
      check(req.kind !== "video" || count === 1, 400, "media_output_limit", "每个视频作业只生成一个结果。");
      check(!req.inputAssetIds?.length || !profile || req.inputAssetIds.length <= profile.maxReferences, 400, "media_reference_limit", `此模型最多支持${profile?.maxReferences}张参考图。`);
      if (parameters && profile) {
        parameters.format = format;
        parameters.count = count;
        try { Object.assign(parameters, normalizeImageGenerationParameters(parameters, profile, connection.adapter)); }
        catch (cause) {
          throw new MediaJobError(400, parameters.quality && !profile.qualities?.includes(parameters.quality) ? "invalid_quality" : "invalid_image_parameters", cause instanceof Error ? cause.message : "图像参数无效。");
        }
      }
      for (const id of req.inputAssetIds ?? []) await this.#input(id, req.source, connection.adapter === "flow-browser");
      const now = Date.now();
      const record: StoredMediaJob = compact({
        id: `media_${randomUUID().replaceAll("-", "")}`, operationId: req.operationId, capabilityId: capability.id,
        capabilityRevision: capability.revision, connectionId: connection.id, adapter: connection.adapter, modelId: capability.modelId,
        kind: req.kind, prompt: req.prompt.trim(), inputAssetIds: req.inputAssetIds ?? [], format, count, source: req.source,
        status: "queued" as const, assets: [], parameters, imageProfile: profile ? clone(profile) : undefined, intent: req.intent,
        preference: req.preference, selectionReason, aspectRatio: req.aspectRatio, quality: parameters?.quality,
        durationSeconds: req.durationSeconds, createdAt: now, updatedAt: now, fingerprint: hash, connection: clone(connection),
      });
      validateImageParameters(record);
      await this.#o.harness.commit(async (tx) => {
        const doc = await tx.doc(KuloMediaJobsDoc);
        doc.jobs[record.id] = record;
        doc.operations[key] = record.id;
      }, ctx);
      const created = publicJob(record);
      await this.#o.onCreated?.(created);
      await this.#o.onChanged?.();
      if (this.#started && !this.#closed) this.#kick(record.id);
      return created;
    });
  }

  #validateRequest(req: MediaJobRequest): void {
    const fmt = req.format ?? req.parameters?.format;
    const okBase = strMax(req.operationId, 180) && !/[\x00-\x1f\x7f]/.test(req.operationId) && strMax(req.prompt, 32_000) &&
      (req.kind === "image" || req.kind === "video") && req.source && Number.isSafeInteger(req.source.conversationId) &&
      req.source.conversationId >= 1 && typeof req.source.topicId === "string" && req.source.topicId.length > 0 && req.source.topicId.length <= 180;
    check(okBase, 400, "invalid_media_request", "生成请求缺少有效意图、内容或来源。");
    check(req.inputAssetIds === undefined || (Array.isArray(req.inputAssetIds) && req.inputAssetIds.length <= 16 &&
      req.inputAssetIds.every((id) => typeof id === "string") && new Set(req.inputAssetIds).size === req.inputAssetIds.length),
      400, "invalid_media_references", "参考资源无效、重复或数量超过限制。");
    check(req.intent !== "edit" || req.inputAssetIds?.length, 400, "media_edit_reference_required", "编辑图片需要参考图。");
    check(!(req.intent === "animate" && fmt !== undefined && fmt !== "gif") && !(req.intent === "vector" && fmt !== undefined && fmt !== "svg"), 400, "media_intent_format_mismatch", "生成用途与图片格式不一致。");
    check(req.count === undefined || intIn(req.count, 1, 10), 400, "invalid_media_count", "生成数量必须为 1 到 10。");
    check(req.source.setupClientId === undefined || (strMax(req.source.setupClientId, 180) && this.#o.validateSource), 403, "media_setup_scope_invalid", "试生成需要有效的设置窗口。");
    check((req.intent === undefined || ["generate", "edit", "animate", "vector"].includes(req.intent)) &&
      (req.preference === undefined || ["balanced", "speed", "quality", "cost"].includes(req.preference)), 400, "invalid_media_intent", "图像用途或偏好无效。");
    check(req.parameters === undefined || (req.parameters && typeof req.parameters === "object" && !Array.isArray(req.parameters) && JSON.stringify(req.parameters).length <= 16_000),
      400, "invalid_media_parameters", "图像参数无效或过长。");
    check(req.kind !== "video" || (req.aspectRatio === undefined && req.quality === undefined && req.parameters === undefined && req.intent === undefined && req.preference === undefined),
      400, "media_video_parameters_unsupported", "当前 Flow 视频生成仅支持网页默认画幅和质量，尚未提交。");
    check(req.durationSeconds === undefined || (req.kind === "video" && intIn(req.durationSeconds, 1, 60)),
      400, "invalid_media_duration", "视频时长必须为 1 到 60 秒，并符合当前网页模型的限制。");
  }

  async #input(id: string, source: MediaJobSource, allowVideo = false): Promise<MediaInput> {
    await this.#o.validateInput?.(id, source);
    const loaded = this.#o.uploads.getUpload(id);
    const scopes = new Set([`conversation:${source.conversationId}`, `topic:${source.topicId}`, ...(source.ticketId ? [`ticket:${source.ticketId}`] : [])]);
    check(loaded && !loaded.record.internalOnly && (this.#o.validateInput || this.#o.uploads.canReadUpload(id, `agent:${source.conversationId}`, (s) => scopes.has(s))),
      403, "media_reference_forbidden", "没有权限读取此参考资源。");
    check(loaded.record.kind === "image" || (allowVideo && loaded.record.kind === "video"), 400, "media_reference_type", "参考资源需要可用图片或此能力支持的视频。");
    return { id, name: loaded.record.name, mimeType: loaded.record.mimeType, bytes: this.#o.uploads.readUploadBytes(loaded) };
  }

  async resume(id: string, currentSource?: MediaJobSource): Promise<MediaJob> {
    const job = await this.#stored(id);
    check(job.status !== "stopped" && job.status !== "failed", 409, "media_job_terminal", "该作业已停止或失败；再次生成需明确创建新意图。");
    check(job.status !== "needs_reconciliation" || job.adapter === "flow-browser" || (job.adapter === "custom-image" && job.remoteId && job.connection.customAdapter?.poll),
      409, "media_submission_unknown", "原图片提交结果尚未确认，不能自动重新生成。");
    const source = currentSource ? clone(currentSource) : undefined;
    if (source) {
      check(source.topicId === job.source.topicId && (!source.ticketId || source.ticketId === job.source.ticketId), 403, "media_job_forbidden", "不能使用其他会话或工单的执行资格继续此作业。");
      if (source.ticketId) {
        check(sameTicket(source, job.source) && Number.isSafeInteger(source.runEpoch) && Number(source.runEpoch) >= 1, 403, "media_resume_scope_mismatch", "所属执行位置或资格已改变，不能自动转移原生成作业。");
        check(this.#o.validateSource, 403, "media_resume_scope_unverified", "无法核验当前工单执行资格，未继续生成。");
        await this.#o.validateSource(source);
      } else {
        await this.#o.validateSource?.(source);
        check(!job.source.ticketId || job.submitted || job.outputs, 403, "media_worker_resume_required", "请由所属工单的当前 Worker 继续此未提交作业。");
      }
    }
    await this.#change(id, (v) => {
      check(v.status !== "stopped" && v.status !== "failed", 409, "media_job_terminal", "该作业已经结束，不能继续。");
      if (v.status === "completed") return;
      if (source?.ticketId) {
        check(sameTicket(v.source, source) && (v.source.runEpoch === undefined || v.source.runEpoch <= source.runEpoch!), 409, "media_resume_scope_changed", "工单执行资格已被更新，请重新读取原作业。");
        v.originalRunEpoch ??= v.source.runEpoch;
        v.source.runEpoch = source.runEpoch;
      }
      v.status = v.outputs ? "collecting" : v.submitted ? "running" : "queued";
      delete v.error;
    });
    if (this.#started && !this.#closed) this.#kick(id);
    return this.get(id);
  }

  async stop(id: string): Promise<MediaJob> {
    const job = await this.#stored(id);
    if (job.status === "completed" || job.status === "stopped") return publicJob(job);
    await this.#change(id, (v) => {
      if (v.status === "completed" || v.status === "stopped") return;
      v.status = "stopped";
      v.error = v.submitted ? "已停止 Kulo 后续处理；外部已提交的生成可能仍在进行。" : "已停止，未继续提交。";
      delete v.nextPollAt;
    });
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
    this.#controllers.get(id)?.abort();
    if (job.adapter === "flow-browser" && job.connection.browserEnvId && job.connection.profileRef) await this.#flow(job.connection, id, "stop").catch(() => {});
    await this.#notifySettled(await this.#stored(id));
    return this.get(id);
  }

  async markDelivered(id: string): Promise<void> {
    await this.#change(id, (job) => {
      check(job.status === "completed", 409, "media_not_complete", "媒体尚未完成。");
      job.deliveredAt ??= Date.now();
      delete job.error;
    });
  }

  #kick(id: string): void {
    if (this.#closed || this.#work.has(id)) return;
    const work = Promise.resolve().then(() => this.#run(id));
    this.#work.set(id, work);
    void work.finally(() => this.#work.delete(id)).catch(() => undefined);
  }

  #later(id: string, delay?: number): void {
    if (this.#closed || this.#timers.has(id)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(id);
      this.#kick(id);
    }, delay ?? this.#o.pollIntervalMs ?? 5000);
    timer.unref?.();
    this.#timers.set(id, timer);
  }

  async #run(id: string): Promise<void> {
    if (this.#closed) return;
    const controller = new AbortController();
    this.#controllers.set(id, controller);
    try {
      let job = await this.#stored(id);
      if (job.status === "queued") await this.#submit(job, controller.signal);
      else if (job.status === "running") await this.#poll(job, controller.signal);
      job = await this.#stored(id);
      if (job.status === "collecting") {
        await this.#collect(job, controller.signal);
        job = await this.#stored(id);
      }
      if (job.status === "completed" || job.status === "stopped") fs.rmSync(this.#stagePath(job.id), { recursive: true, force: true });
      if (job.status === "completed" && !job.deliveredAt && this.#o.onCompleted) {
        try { await this.#o.onCompleted(publicJob(job)); }
        catch {
          await this.#change(id, (v) => { v.error = "产物已保存，结果投递失败，等待重试。"; });
          this.#later(id);
        }
      }
      if (SETTLED.has(job.status)) await this.#notifySettled(job);
      if (job.status === "running") {
        this.#later(id, job.adapter === "custom-image" ? Math.max(1000, (job.nextPollAt ?? Date.now() + 5000) - Date.now()) : undefined);
      }
    } catch (error) {
      if (this.#closed) return;
      const cur = await this.#stored(id);
      if (cur.status === "stopped") return;
      const changed = await this.#change(id, (job) => {
        job.error = safeError(error);
        const connUser =
          (error instanceof MediaJobError && (error.code === "media_connection_unavailable" || error.code === "media_connection_changed")) ||
          (error instanceof CapabilityError && (error.code === "media_credential_missing" || error.code === "connection_not_found"));
        job.status = error instanceof MediaJobError && error.code === "media_source_revoked" ? "stopped"
          : connUser || cur.status === "collecting" ? "needs_user"
          : error instanceof MediaAdapterError && error.uncertain ? "needs_reconciliation"
          : cur.submitted ? "failed" : "needs_user";
      });
      await this.#notifySettled(changed);
    } finally { this.#controllers.delete(id); }
  }

  async #storeOutputs(jobId: string, outputs: ImageOutput[]): Promise<void> {
    const receipts = outputs.map((o, i): OutputReceipt => {
      if ("url" in o) return { name: o.name, mimeType: o.mimeType, url: o.url };
      const file = `${i}.bin`;
      fs.writeFileSync(path.join(this.#stageDir(jobId), file), o.bytes, { mode: 0o600 });
      return { name: o.name, mimeType: o.mimeType, file };
    });
    await this.#change(jobId, (v) => {
      v.outputs = receipts;
      if (v.status !== "stopped") v.status = "collecting";
    });
  }

  async #runCustom(job: StoredMediaJob, connection: MediaConnectionView, apiKey: string, extra: { inputs?: MediaInput[]; remoteId?: string; signal?: AbortSignal }): Promise<void> {
    const res = await customImageRequest({ job, connection, apiKey, fetcher: this.#o.fetcher, ...extra });
    if (res.status === "running") {
      await this.#change(job.id, (v) => {
        if (!extra.remoteId) v.remoteId = res.remoteId;
        v.nextPollAt = res.nextPollAt;
        if (extra.remoteId) delete v.error;
        else if (v.status !== "stopped") v.status = "running";
      });
    } else await this.#storeOutputs(job.id, res.outputs);
  }

  async #submit(job: StoredMediaJob, signal: AbortSignal): Promise<void> {
    const { connection } = await this.#assertResolved(job, true);
    const inputs: MediaInput[] = [];
    let total = 0;
    for (const id of job.inputAssetIds) {
      const asset = await this.#input(id, job.source, job.adapter === "flow-browser");
      check((total += asset.bytes.length) <= MAX_MESSAGE_UPLOAD_BYTES, 400, "media_references_too_large", "参考素材总大小超过限制。");
      inputs.push(asset);
    }
    if (job.adapter === "flow-browser") {
      check(connection.browserEnvId && connection.profileRef, 409, "media_browser_missing", "Flow 浏览器连接尚未完成。");
      for (const a of inputs) {
        for (let off = 0; off < a.bytes.length; off += 256 * 1024) {
          const chunk = a.bytes.subarray(off, Math.min(off + 256 * 1024, a.bytes.length));
          await this.#flow(connection, job.id, "upload", { assetId: a.id, name: a.name, mimeType: a.mimeType, data: chunk.toString("base64"), offset: off, final: off + chunk.length === a.bytes.length });
        }
      }
      if (await this.#isStopped(job.id)) return;
      const intent = { prompt: job.prompt, modelId: job.modelId, durationSeconds: job.durationSeconds, referenceIds: job.inputAssetIds };
      let prepared: BrowserResult;
      try { prepared = await this.#flow(connection, job.id, "prepare", intent); }
      catch { throw new MediaJobError(409, "media_browser_prepare_failed", "Flow 准备中断，尚未批准生成；处理后可继续原作业。"); }
      const current = await this.#stored(job.id);
      if (current.status === "stopped" || this.#closed) return;
      check(prepared.jobId === job.id && prepared.profileRef === connection.profileRef, 409, "media_browser_prepare_mismatch", "Flow 准备结果与原作业或会话不一致，未批准生成。");
      if (prepared.submitted === true) {
        await this.#change(job.id, (v) => { if (v.status !== "stopped") v.submitted = true; });
        throw new MediaAdapterError("submission_unknown", "Flow 准备结果显示作业已提交，请核实原作业，不能再次批准。", true);
      }
      this.#validatePrepared(current, prepared);
      if (!(await this.#claimSubmission(current)) || signal.aborted || this.#closed) return;
      let result: BrowserResult;
      try { result = await this.#flow(connection, job.id, "submit", intent); }
      catch { throw new MediaAdapterError("submission_unknown", "Flow 提交中断，请先核实原作业，不能重复点击生成。", true); }
      await this.#browserResult(job.id, result, true);
      return;
    }
    const apiKey = await this.#o.capabilities.apiKey(connection.id, connection.origin);
    const current = await this.#stored(job.id);
    if (current.status === "stopped" || this.#closed || !(await this.#claimSubmission(current))) return;
    if (job.adapter === "custom-image") await this.#runCustom(job, connection, apiKey, { inputs, signal });
    else await this.#storeOutputs(job.id, await generateImage({ job, connection, apiKey, inputs, signal, fetcher: this.#o.fetcher }));
  }

  #validatePrepared(job: StoredMediaJob, r: BrowserResult): void {
    const q = r.quote;
    check(r.status !== "needs_login", 409, "media_browser_login_required", "Flow 需要在浏览器所在设备完成登录，尚未批准生成。");
    check(r.status === "ready" && r.prepared === true, 409, "media_browser_not_prepared", "Flow 尚未准备好原生生成确认卡；处理后可继续原作业。");
    check(q && Number.isFinite(q.credits) && q.credits >= 0 && q.credits <= Number.MAX_SAFE_INTEGER && q.outputs === 1 && q.outputs === job.count &&
      (q.durationSeconds === undefined || intIn(q.durationSeconds, 1, 60)) && (q.modelId === undefined || strMax(q.modelId, 240)),
      409, "media_browser_invalid_quote", "Flow 原生确认卡未提供有效点数和单个结果，未批准生成。");
    check(job.durationSeconds === undefined || q.durationSeconds === job.durationSeconds, 409, "media_browser_quote_duration_mismatch", "Flow 原生确认卡无法核对请求的视频时长，未批准生成。");
    check(FLOW_DEFAULTS.has(flowLabel(job.modelId)) || (q.modelId && flowLabel(q.modelId) === flowLabel(job.modelId)), 409, "media_browser_quote_model_mismatch", "Flow 原生确认卡无法核对请求的模型，未批准生成。");
  }

  async #claimSubmission(job: StoredMediaJob): Promise<boolean> {
    const { capability } = await this.#assertResolved(job);
    check(job.source.setupClientId || capability.allowTaskGeneration, 403, "media_task_generation_not_allowed", "尚未允许此能力按需生成，请通过右侧对话授权后继续。");
    check(job.count <= capability.maxOutputs, 409, "media_output_limit", "生成数量上限已改变，原作业尚未提交。");
    await this.#o.validateSource?.(job.source, publicJob(job));
    let accepted = false;
    await this.#change(job.id, (v) => {
      if (v.status !== "queued" || this.#closed) return;
      v.status = "submitting";
      v.submitted = true;
      accepted = true;
    });
    return accepted;
  }

  async #notifySettled(job: StoredMediaJob): Promise<void> {
    if (!this.#o.onSettled || !SETTLED.has(job.status) || job.settledVersion === job.notifiedSettledVersion) return;
    try {
      await this.#o.onSettled(publicJob(job));
      await this.#change(job.id, (c) => { if (c.status === job.status && c.settledVersion === job.settledVersion) c.notifiedSettledVersion = job.settledVersion; });
    } catch { this.#later(job.id); }
  }

  async #browserResult(id: string, r: BrowserResult, submitting = false): Promise<void> {
    if (r.jobId !== undefined && r.jobId !== id) throw new MediaAdapterError("browser_job_mismatch", "浏览器返回了其他作业的结果。", true);
    await this.#change(id, (job) => {
      if (job.status === "stopped") return;
      if (r.profileRef !== job.connection.profileRef) throw new MediaAdapterError("browser_profile_mismatch", "浏览器返回了其他连接的结果。", true);
      if (r.remoteId) job.remoteId = r.remoteId;
      if (r.remoteUrl) {
        const u = new URL(r.remoteUrl);
        if ((u.origin === "https://labs.google" || u.origin === "https://flow.google.com") && !u.username && !u.password && !u.search && !u.hash) job.remoteUrl = u.toString();
      }
      if (r.status === "completed") job.status = "collecting";
      else if (r.status === "running") { job.status = "running"; delete job.error; }
      else if (r.status === "needs_login") { job.status = "needs_user"; job.error = "Flow 需要在浏览器所在设备完成登录。"; if (submitting) delete job.submitted; }
      else if (r.status === "stopped") { job.status = "stopped"; job.error = "浏览器已停止后续处理。"; }
      else if (r.submitted === false) { job.status = "needs_user"; delete job.submitted; job.error = "Flow 页面需要处理，尚未提交生成；处理后可继续原作业。"; }
      else { job.status = "needs_reconciliation"; job.error = "Flow 作业结果需要在原浏览器页面核实。"; }
    });
  }

  async #poll(job: StoredMediaJob, signal?: AbortSignal): Promise<void> {
    if (job.adapter === "custom-image" && job.remoteId && job.connection.customAdapter?.poll) {
      const connection = await this.#loadConn(job, "原图像接口已移除。", "原图像接口已改变，请恢复原配置后继续取回作业。");
      const apiKey = await this.#o.capabilities.apiKey(connection.id, connection.origin);
      try { await this.#runCustom(job, connection, apiKey, { remoteId: job.remoteId, signal }); }
      catch (cause) {
        if (cause instanceof MediaAdapterError && cause.code === "custom_poll_failed") {
          await this.#change(job.id, (v) => {
            v.error = cause.message;
            v.nextPollAt = Date.now() + (connection.customAdapter?.poll?.intervalMs ?? 5000);
          });
          return;
        }
        if (cause instanceof MediaAdapterError && cause.code === "custom_poll_auth") throw new MediaJobError(409, "media_connection_unavailable", "原图像作业需要重新连接授权，未重复生成。");
        throw cause;
      }
      return;
    }
    if (job.adapter !== "flow-browser") throw new MediaAdapterError("submission_unknown", "图片生成状态未知，需要核实原请求。", true);
    const conn = await this.#loadConn(job);
    let res: BrowserResult;
    try { res = await this.#flow(conn, job.id, "poll"); }
    catch {
      await this.#change(job.id, (v) => { if (v.status !== "stopped") v.error = "暂时无法查询浏览器，等待设备连接恢复。"; });
      return;
    }
    await this.#browserResult(job.id, res);
  }

  #stagePath(id: string): string {
    check(/^media_[a-f0-9]{32}$/.test(id), 400, "invalid_media_id", "媒体作业标识无效。");
    return path.join(this.#o.uploads.dir, ".media-jobs", id);
  }
  #stageDir(id: string): string {
    const dir = this.#stagePath(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async #collect(job: StoredMediaJob, signal: AbortSignal): Promise<void> {
    const artifacts: Array<{ name: string; mimeType: string; stream: AsyncIterable<Uint8Array> }> = [];
    if (job.adapter === "flow-browser") {
      const conn = await this.#loadConn(job);
      const res = await this.#flow(conn, job.id, "download");
      const file = res.file;
      if (res.profileRef !== conn.profileRef || (res.jobId !== undefined && res.jobId !== job.id) || !file ||
        !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_VIDEO_UPLOAD_BYTES || file.mimeType !== "video/mp4") {
        throw new MediaAdapterError("invalid_browser_download", "Flow 尚未提供可取回的 MP4 产物。", true);
      }
      const readChunk = (offset: number, length: number) => this.#flow(conn, job.id, "read", { offset, length });
      artifacts.push({
        name: file.name, mimeType: file.mimeType,
        stream: (async function* () {
          for (let offset = 0; offset < file.size;) {
            check(!signal.aborted, 499, "media_cancelled", "产物取回已停止。");
            const length = Math.min(256 * 1024, file.size - offset);
            const next = await readChunk(offset, length);
            if (next.profileRef !== conn.profileRef || (next.jobId !== undefined && next.jobId !== job.id) || (next.offset !== undefined && next.offset !== offset)) {
              throw new MediaAdapterError("invalid_browser_download", "浏览器下载位置不匹配。", true);
            }
            const bytes = decodeMediaBase64(next.data, length);
            if (bytes.length > length) throw new MediaAdapterError("invalid_browser_download", "浏览器返回的下载数据超过请求范围。", true);
            offset += bytes.length;
            yield bytes;
          }
        })(),
      });
    } else {
      if (!job.outputs?.length) throw new MediaAdapterError("missing_receipt", "缺少已生成结果的取回记录，不能重新提交。", true);
      for (const rec of job.outputs) {
        const bytes = rec.file && /^\d+\.bin$/.test(rec.file)
          ? fs.readFileSync(path.join(this.#stageDir(job.id), rec.file))
          : rec.url && job.connection.origin
            ? await downloadImageOutput(rec.url, job.connection.origin, signal, this.#o.fetcher, job.connection.customAdapter?.outputOrigins)
            : (() => { throw new MediaAdapterError("missing_receipt", "已生成结果的取回记录无效。", true); })();
        if (bytes.length > MAX_UPLOAD_BYTES) throw new MediaAdapterError("result_too_large", "生成图片超过资源大小限制。", true);
        artifacts.push({ name: rec.name, mimeType: rec.mimeType, stream: (async function* () { yield bytes; })() });
      }
    }
    const assets: ChatAttachment[] = [];
    const convScope = `conversation:${job.source.conversationId}`;
    for (const [index, artifact] of artifacts.entries()) {
      if (await this.#isStopped(job.id)) return;
      const att = await this.#o.uploads.saveUploadStream({
        ...artifact, ownerId: `agent:${job.source.conversationId}`, signal, idempotencyKey: `media-job:${job.id}:${index}`,
      });
      if (att.mimeType !== MEDIA_OUTPUT_MIMES[job.format] || (job.kind === "video" && att.kind !== "video") || (job.kind === "image" && att.kind !== "image" && att.mimeType !== "image/svg+xml")) {
        throw new MediaAdapterError("result_type_mismatch", "生成结果文件类型与请求不一致。", true);
      }
      this.#o.uploads.bindAttachments([att], convScope, `agent:${job.source.conversationId}`, (s) => s === convScope);
      assets.push(att);
    }
    await this.#o.capabilities.markGenerated?.(job.capabilityId, job.capabilityRevision);
    await this.#change(job.id, (v) => {
      if (v.status === "stopped") return;
      v.assets = assets;
      v.status = "completed";
      delete v.outputs;
      delete v.error;
      delete v.nextPollAt;
    });
  }
}
