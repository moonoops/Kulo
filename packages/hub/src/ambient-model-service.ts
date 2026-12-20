import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { Api, Model, Models, UserMessage } from "@earendil-works/pi-ai";
import * as P from "@kulo/protocol";
import { preserveWindowsCoreEnv } from "@kulo/env";
import type { AssistantBackgroundModelPersisted } from "./assistant-state.js";
import type { StoredAssistantEvent } from "./assistant-ledger.js";
import {
  admitBackgroundEvent, backgroundFetch, changeCloudGrant, checkBackgroundBatch, cloudStatus, cloudTarget, matchesSorterRequest,
  reserveBackgroundCall, type BackgroundBatch, type BackgroundCloudHost,
} from "./background-cloud-access.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { buildAugmentedHostPath, findHostExecutable as findExecutable } from "./host-path.js";
import { findProviderConnection, KULO_GATEWAY_PROVIDER_ID } from "./provider-connections.js";
import { isOnDeviceModelEndpoint } from "./local-model-endpoint.js";
import { ZERO_TOOL_THINKING_HEADROOM_TOKENS, isGoogleThinkingApi, resolveZeroToolThinkingLevel, suppressGoogleThoughtSummaries } from "./zero-tool-thinking.js";

const GIB = 1024 ** 3;
const NON_CHAT_RE = /(?:^|[/-])(?:text-embedding|gemini-embedding|embedding-\d|embed-|bge-(?:large|base|small|m3|reranker)|jina-(?:embeddings|reranker)|rerank-|text-moderation|omni-moderation)/i;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"] as const;
const VALID_IMG_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

interface AmbientModelConfigSlice {
  gatewayDisabled?: boolean; gatewayModels?: P.CustomModelConfig[]; customProviders?: P.CustomProviderConfig[];
  subscriptionModels?: Record<string, P.CustomModelConfig[]>; defaultProvider?: string; defaultModel?: string;
}
export interface CompleteZeroToolMultimodalJsonImage { data: string; mimeType: "image/jpeg" | "image/png" | "image/webp"; }
export interface CompleteZeroToolMultimodalJsonInput {
  systemPrompt: string; userText?: string; images?: CompleteZeroToolMultimodalJsonImage[];
  maxTokens?: number; signal?: AbortSignal; preferMainModel?: boolean; allowCloudFallback?: boolean;
}
export interface AmbientModelServiceHost {
  stateDir: string; models: Models; defaultModel(): { provider: string; modelId: string };
  cloud?: BackgroundCloudHost;
  modelConfig?: () => AmbientModelConfigSlice; persistedConfig(): Promise<AssistantBackgroundModelPersisted>;
  saveConfig(next: AssistantBackgroundModelPersisted): Promise<void>; redact(text: string): string; onStatusChanged?: () => void;
  commandRunner?: (cmd: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  hardwareProbe?: () => { hostName: string; platform: string; arch: string; cpu: string; memoryBytes: number; diskFreeBytes: number; detectedRuntimes: string[] };
}
interface ManagedOwnerRecord { pid: number; fingerprint: string; engine: P.AmbientLocalEngine; modelId: string; port: number; mode: "managed" | "borrowed"; }

const codedError = (code: string, status?: number, msg = code) => Object.assign(new Error(msg), status === undefined ? { code } : { code, status });
const defaultPort = (engine: P.AmbientLocalEngine | undefined) => (engine === "omlx" ? 18_741 : 11_434);
const killProcessGroup = (pid: number) => { try { process.kill(process.platform !== "win32" ? -pid : pid, "SIGTERM"); } catch {} };

export function normalizeMultimodalImage(image: unknown): CompleteZeroToolMultimodalJsonImage & { byteLength: number } {
  if (!image || typeof image !== "object") throw codedError("invalid_multimodal_image", 400);
  const { data, mimeType } = image as { data?: unknown; mimeType?: unknown };
  if (typeof mimeType !== "string" || !VALID_IMG_MIMES.has(mimeType)) throw codedError("invalid_multimodal_mime", 400);
  if (typeof data !== "string") throw codedError("invalid_multimodal_image", 400);
  const clean = data.replace(/[\t-\r ]+/g, "");
  if (clean.length > 5_700_000) throw codedError("multimodal_image_too_large", 413);
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw codedError("invalid_multimodal_image", 400);
  const byteLength = Buffer.from(clean, "base64").byteLength;
  if (!byteLength) throw codedError("invalid_multimodal_image", 400);
  if (byteLength > 4 * 1024 * 1024) throw codedError("multimodal_image_too_large", 413);
  return { data: clean, mimeType: mimeType as CompleteZeroToolMultimodalJsonImage["mimeType"], byteLength };
}

function readProcessStartFingerprint(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === "win32") return String(pid);
  const res = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  const text = res.status === 0 ? res.stdout.trim() : "";
  return text ? `${pid}:${text}` : undefined;
}

function cleanRuntimeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = preserveWindowsCoreEnv({
    PATH: buildAugmentedHostPath(), HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8", ...extra,
  });
  for (const k of PROXY_ENV_KEYS) if (process.env[k]) env[k] = process.env[k];
  return env;
}

function loopbackRequest(
  port: number, reqPath: string, method: "GET" | "POST",
  opts: { body?: unknown; bearerToken?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), "utf8") : undefined;
    const headers: Record<string, string> = {
      ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
      ...(opts.bearerToken ? { authorization: `Bearer ${opts.bearerToken}` } : {}),
    };
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, timeout: opts.timeoutMs ?? 18_000, headers }, (res) => {
      if (method === "GET") { res.resume(); return resolve({ status: res.statusCode ?? 0, body: "" }); }
      const chunks: Buffer[] = []; let total = 0;
      res.on("data", (c: Buffer) => { if ((total += c.length) > 256 * 1024) req.destroy(new Error("local_model_response_too_large")); else chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    const onAbort = () => req.destroy(new Error("local_model_aborted"));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => req.destroy(new Error("local_model_timeout")));
    req.on("error", (err) => { opts.signal?.removeEventListener("abort", onAbort); reject(err); });
    req.on("close", () => opts.signal?.removeEventListener("abort", onAbort));
    req.end(payload);
  });
}

export const loopbackJsonPost = (port: number, reqPath: string, body: unknown, opts: { bearerToken?: string; timeoutMs?: number; signal?: AbortSignal } = {}) =>
  loopbackRequest(port, reqPath, "POST", { ...opts, body });

const loopbackHealthCheck = (port: number, bearerToken?: string) =>
  loopbackRequest(port, "/v1/models", "GET", { bearerToken, timeoutMs: 1_500 }).then((r) => r.status >= 200 && r.status < 400).catch(() => false);

export class AmbientModelService {
  readonly #h: AmbientModelServiceHost;
  readonly #secureDir: string;
  readonly #tokenPath: string;
  readonly #ownerPath: string;
  #child: ChildProcess | null = null;
  #running = false;
  #endpoint?: string;
  #bearerToken?: string;
  #lastError?: string;
  #job?: P.AssistantBackgroundModelJob;
  #closed = false;
  #opSeq = 0;
  #execAbort: AbortController | null = null;

  constructor(host: AmbientModelServiceHost) {
    this.#h = host;
    this.#secureDir = path.join(path.resolve(host.stateDir), ".secure");
    this.#tokenPath = path.join(this.#secureDir, "ambient-runtime-token");
    this.#ownerPath = path.join(this.#secureDir, "ambient-runtime-owner.json");
  }

  async start() {
    this.#cleanupOrphanProcess();
    const mySeq = ++this.#opSeq;
    const cfg = await this.#h.persistedConfig();
    if (this.#closed || mySeq !== this.#opSeq || cfg.mode !== "local-managed" || !cfg.engine || !cfg.modelId) return;
    this.#bearerToken = this.#ensureBearerToken();
    const port = cfg.port ?? defaultPort(cfg.engine);
    if (await loopbackHealthCheck(port, this.#bearerToken)) {
      if (this.#closed || mySeq !== this.#opSeq) return;
      this.#running = true; this.#endpoint = `http://127.0.0.1:${port}`;
    } else if (!this.#closed && mySeq === this.#opSeq) {
      void this.#spawnManagedProcess(cfg.engine, cfg.modelId, port, mySeq).catch((err) => {
        if (this.#closed || mySeq !== this.#opSeq) return;
        this.#lastError = this.#h.redact(err instanceof Error ? err.message : "本机模型启动失败");
        this.#h.onStatusChanged?.();
      });
    }
  }

  advise(): P.AssistantBackgroundModelAdvice {
    const hw = this.#h.hardwareProbe?.() ?? {
      hostName: os.hostname() || "Local Mac", platform: process.platform, arch: process.arch,
      cpu: os.cpus()[0]?.model ?? "Unknown CPU", memoryBytes: os.totalmem(),
      diskFreeBytes: (() => { try { const s = fs.statfsSync(this.#h.stateDir); return Number(s.bavail) * Number(s.bsize); } catch { return 0; } })(),
      detectedRuntimes: (["omlx", "ollama", "llama-server", "lms"] as const).filter((n) => Boolean(findExecutable(n))),
    };
    const ramGiB = hw.memoryBytes / GIB; const diskGiB = hw.diskFreeBytes / GIB; const ram = Math.round(ramGiB);
    const local = (recommendedEngine: P.AmbientLocalEngine, recommendedModelId: string, estimatedRamGb: number, reason: string): P.AssistantBackgroundModelAdvice =>
      ({ ...hw, recommendedMode: "local-managed", recommendedEngine, recommendedModelId, estimatedRamGb, reason });
    if (hw.platform === "darwin" && hw.arch === "arm64") {
      if (ramGiB >= 30 && diskGiB >= 12) {
        return local("omlx", "mlx-community/Qwen3-8B-4bit", 5.5,
          `本机为 ${ram}GB 统一内存 Apple Silicon，推荐使用原生 oMLX（支持 SSD 分页前缀缓存）运行 Qwen3-8B-4bit，常驻约占 5.5GB 内存，零 API 费用且私密消息不出机。`);
      }
      if (ramGiB >= 15 && diskGiB >= 8) {
        return local("omlx", "mlx-community/Qwen3-4B-Instruct-2507-4bit", 3,
          `本机为 ${ram}GB 统一内存 Apple Silicon，推荐使用原生 oMLX 运行轻量 Qwen3-4B-4bit，常驻仅占约 3GB 内存，后台摘要低延迟且不抢占主力工作内存。`);
      }
      return {
        ...hw,
        recommendedMode: "auto",
        reason: `本机内存（${ram}GB）或剩余磁盘空间偏紧，建议使用本机规则，暂缓需要模型的分析。`,
      };
    }
    if (ramGiB >= 16 && diskGiB >= 10) {
      return local("ollama", ramGiB >= 30 ? "qwen3:8b" : "qwen3:4b", ramGiB >= 30 ? 5.5 : 3,
        `本机为 ${hw.platform}/${hw.arch}（${ram}GB 内存），推荐使用 Ollama 常驻轻量模型跑后台摘要。`);
    }
    return { ...hw, recommendedMode: "auto", reason: "当前宿主机资源有限，建议使用本机规则，暂缓需要模型的分析。" };
  }

  async #resolveProviderModel(providerId?: string, modelId?: string, background = false): Promise<{ model: Model<Api> } | { reason: string }> {
    const pid = providerId?.trim() ?? ""; const mid = modelId?.trim() ?? "";
    if (!pid || !mid) return { reason: "请选择有效的供应商与对话模型。" };
    if (!P.isConversationModel({ id: mid }) || NON_CHAT_RE.test(mid)) return { reason: "仅支持选择对话文本模型作为后台处理模型。" };
    const mc = this.#h.modelConfig?.();
    let isBuiltin = false;
    if (mc) {
      if (pid === KULO_GATEWAY_PROVIDER_ID && mc.gatewayDisabled) return { reason: "默认兼容网关已禁用。" };
      const conn = findProviderConnection(mc, pid);
      const entry = conn?.models.find((m) => m.id === mid);
      if (entry && !P.isConversationModel(entry)) return { reason: "所选模型不是对话文本模型。" };
      if (conn?.kind === "gateway" && !entry && !(mc.defaultProvider === KULO_GATEWAY_PROVIDER_ID && mc.defaultModel === mid)) return { reason: "所选模型未在兼容网关中配置。" };
      if (conn?.kind === "custom" && !entry) return { reason: "所选模型未在该供应商中配置。" };
      if (conn?.kind !== "gateway" && conn?.kind !== "custom") isBuiltin = true;
    }
    const model = this.#h.models.getModel(pid, mid);
    if (!model) return { reason: "所选后台模型不可用或尚未注册。" };
    // Do not refresh or inspect credentials for an ineligible background destination.
    if (background && !isOnDeviceModelEndpoint(model.baseUrl)) return { model };
    if (typeof this.#h.models.checkAuth === "function") {
      const auth = await this.#h.models.checkAuth(pid).catch(() => undefined);
      if (!auth) return { reason: "所选供应商尚未认证或密钥已失效。" };
      if (isBuiltin && auth.type !== "oauth") return { reason: "内置供应商需通过 OAuth 订阅登录后使用。" };
    }
    return { model };
  }

  async #resolveActiveModel(cfg: AssistantBackgroundModelPersisted, preferMain: boolean) {
    if (!preferMain && cfg.mode === "kulo-provider" && cfg.providerId && cfg.modelId) {
      const res = await this.#resolveProviderModel(cfg.providerId, cfg.modelId, true);
      if ("model" in res) return res.model;
    }
    const fb = this.#h.defaultModel();
    return this.#h.models.getModel(fb.provider, fb.modelId);
  }

  async status(): Promise<P.AssistantBackgroundModelStatus> {
    const cfg = await this.#h.persistedConfig();
    let cloud: P.AssistantBackgroundModelStatus["cloud"];
    let running = cfg.mode === "local-managed" ? this.#running : true;
    let error = cfg.mode === "local-managed" ? this.#lastError : undefined;
    if (cfg.mode === "kulo-provider") {
      const selected = await this.#resolveProviderModel(cfg.providerId, cfg.modelId, true);
      running = "model" in selected && isOnDeviceModelEndpoint(selected.model.baseUrl);
      const host = this.#h.cloud, doc = await host?.snapshot();
      if (host && doc && doc.backgroundModel.revision === cfg.revision) {
        cloud = cloudStatus(doc, cloudTarget("model" in selected ? selected.model : undefined), host.capped());
        running ||= Boolean(cloud?.grant?.active);
      }
      if (!running) error = "reason" in selected ? "已选后台模型不可用，继续使用本机规则。"
        : cloud?.grant ? "当前云端授权或预算不可用，继续使用本机规则。" : "未授权后台外发，继续使用本机规则。";
    } else if (cfg.mode === "auto") {
      running = isOnDeviceModelEndpoint((await this.#resolveActiveModel(cfg, false))?.baseUrl);
    }
    return compact({
      mode: cfg.mode, engine: cfg.engine, modelId: cfg.modelId, providerId: cfg.providerId, running,
      endpoint: cfg.mode === "local-managed" ? this.#endpoint : undefined, error,
      job: this.#job ? { ...this.#job } : undefined, revision: cfg.revision, cloud,
    });
  }

  async configureCloudAccess(input: Record<string, unknown>) {
    const host = this.#h.cloud;
    if (!host || this.#closed) throw codedError("background_config_unavailable", 409);
    const cfg = await this.#h.persistedConfig();
    const selected = input.action === "authorize_cloud" ? await this.#resolveProviderModel(cfg.providerId, cfg.modelId, true) : undefined;
    await host.commit((doc) => changeCloudGrant(doc, input, selected && "model" in selected ? selected.model : undefined));
    this.#h.onStatusChanged?.();
    return this.status();
  }

  async captureEventAccess(event: StoredAssistantEvent) {
    const host = this.#h.cloud;
    if (!host || this.#closed || host.capped()) return;
    const doc = await host.snapshot(), cfg = doc?.backgroundModel;
    if (!doc || !cfg?.cloudGrant || cfg.mode !== "kulo-provider" || !cfg.providerId || !cfg.modelId) return;
    return admitBackgroundEvent(doc, event, cloudTarget(this.#h.models.getModel(cfg.providerId, cfg.modelId)));
  }

  async configureAutoOrProvider(input: { mode: "auto" | "kulo-provider"; providerId?: string; modelId?: string }) {
    const pid = input.providerId?.trim(); const mid = input.modelId?.trim();
    if (input.mode === "kulo-provider") {
      const res = await this.#resolveProviderModel(pid, mid);
      if ("reason" in res) throw Object.assign(new Error(res.reason), { status: 400 });
    }
    const mySeq = ++this.#opSeq;
    this.#execAbort?.abort(); this.#execAbort = null;
    if (this.#job?.status === "queued" || this.#job?.status === "running") {
      this.#job = { ...this.#job, status: "failed", error: "已取消本地模型部署", updatedAt: Date.now() };
    }
    await this.#stopManagedProcess();
    if (this.#closed || mySeq !== this.#opSeq) return this.status();
    const prev = await this.#h.persistedConfig();
    if (this.#closed || mySeq !== this.#opSeq) return this.status();
    this.#lastError = undefined;
    await this.#h.saveConfig(compact({
      mode: input.mode, providerId: input.mode === "kulo-provider" ? pid || undefined : undefined,
      modelId: input.mode === "kulo-provider" ? mid || undefined : undefined, revision: prev.revision + 1,
    }));
    this.#h.onStatusChanged?.();
    return this.status();
  }

  async deployLocalManaged(input: { engine: P.AmbientLocalEngine; modelId: string }) {
    if (this.#closed) throw new Error("Ambient model service is closed");
    if (this.#job?.status === "running" || this.#job?.status === "queued") {
      throw Object.assign(new Error("本机模型正在配置中，请等待完成或先取消当前部署。"), { status: 409 });
    }
    const mySeq = ++this.#opSeq;
    const abort = new AbortController();
    this.#execAbort = abort;
    const preempted = () => this.#closed || mySeq !== this.#opSeq || abort.signal.aborted;
    const job: P.AssistantBackgroundModelJob = {
      id: `amb-${randomUUID()}`,
      operation: "deploy",
      status: "running",
      progress: `正在检查 ${input.engine} 运行时…`,
      updatedAt: Date.now(),
    };
    const notify = (progress: string, status?: P.AssistantBackgroundModelJob["status"]) => {
      if (status) job.status = status;
      job.progress = progress;
      job.updatedAt = Date.now();
      this.#h.onStatusChanged?.();
    };
    this.#job = job;
    this.#lastError = undefined;
    this.#h.onStatusChanged?.();
    try {
      await this.#stopManagedProcess();
      if (preempted()) return this.status();
      if (!findExecutable(input.engine)) {
        notify(`未检测到 ${input.engine}，尝试安装…`);
        const cmd = input.engine === "omlx"
          ? (findExecutable("brew") ? ["brew", "install", "omlx"] : findExecutable("uv") ? ["uv", "tool", "install", "omlx"] : null)
          : (findExecutable("brew") ? ["brew", "install", "ollama"] : null);
        if (!cmd) throw new Error(`未找到 ${input.engine}，且本机缺少自动安装器（brew/uv）。请先手动安装 ${input.engine} 后重试。`);
        const res = await this.#execCommand(cmd[0]!, cmd.slice(1), abort.signal);
        if (preempted()) { await this.#stopManagedProcess(); return this.status(); }
        if (!res.ok) throw new Error(`安装 ${input.engine} 失败：${this.#h.redact(res.stderr || res.stdout).slice(0, 240)}`);
      }
      const port = defaultPort(input.engine);
      notify(`正在拉起 ${input.engine} 并加载 ${input.modelId}…`);
      await this.#spawnManagedProcess(input.engine, input.modelId, port, mySeq, abort.signal);
      if (preempted()) { await this.#stopManagedProcess(); return this.status(); }
      const prev = await this.#h.persistedConfig();
      if (preempted()) { await this.#stopManagedProcess(); return this.status(); }
      await this.#h.saveConfig({ mode: "local-managed", engine: input.engine, modelId: input.modelId, port, revision: prev.revision + 1 });
      notify("本机加速已就绪", "completed");
      return this.status();
    } catch (error) {
      if (preempted()) { await this.#stopManagedProcess(); return this.status(); }
      const msg = this.#h.redact(error instanceof Error ? error.message : "本机模型部署失败").slice(0, 300);
      this.#lastError = msg; job.status = "failed"; job.error = msg; job.updatedAt = Date.now();
      this.#h.onStatusChanged?.();
      throw error;
    } finally { if (this.#execAbort === abort) this.#execAbort = null; }
  }

  async willUseCloudModel(preferMain = false) {
    const cfg = await this.#h.persistedConfig();
    if (!preferMain && cfg.mode === "local-managed" && cfg.modelId && this.#running && this.#endpoint) return false;
    const m = await this.#resolveActiveModel(cfg, preferMain);
    return !isOnDeviceModelEndpoint(m?.baseUrl);
  }

  async completeDedicatedBackgroundJson(input: { systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal; localOnly?: boolean }) {
    if (this.#closed) return undefined;
    const cfg = await this.#h.persistedConfig();
    if (input.localOnly && cfg.mode !== "local-managed") return undefined;
    if (cfg.mode === "local-managed") return this.#completeLocal(cfg, input.systemPrompt, this.#h.redact(input.userContent), input.maxTokens ?? 800, input.signal);
    if (cfg.mode === "kulo-provider") {
      const m = await this.#resolveActiveModel(cfg, false);
      if (!m) return undefined;
      try { return await this.#completeModel(m, input, input.userContent, input.maxTokens ?? 800); } catch { return undefined; }
    }
    return undefined;
  }

  async #completeLocal(
    cfg: AssistantBackgroundModelPersisted, systemPrompt: string,
    userContent: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>,
    maxTokens: number, signal?: AbortSignal,
  ) {
    if (!cfg.modelId || !this.#running || !this.#endpoint || this.#closed) return undefined;
    signal?.throwIfAborted();
    try {
      const res = await loopbackJsonPost(cfg.port ?? defaultPort(cfg.engine), "/v1/chat/completions", {
        model: cfg.modelId, messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userContent }],
        temperature: 0.1, max_tokens: maxTokens,
      }, { bearerToken: this.#bearerToken, timeoutMs: 18_000, signal });
      if (res.status >= 200 && res.status < 300) {
        const content = (JSON.parse(res.body) as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
        if (typeof content === "string" && content.trim()) return this.#h.redact(content);
      }
    } catch {}
    return undefined;
  }

  async completeZeroToolJson(input: { systemPrompt: string; userContent: string; maxTokens?: number; signal?: AbortSignal; preferMainModel?: boolean; allowCloudFallback?: boolean }, batch?: BackgroundBatch) {
    const cfg = await this.#h.persistedConfig();
    if (!input.preferMainModel && cfg.mode === "local-managed") {
      const local = await this.#completeLocal(cfg, input.systemPrompt, this.#h.redact(input.userContent), input.maxTokens ?? 800, input.signal);
      if (local) return local;
    }
    const model = await this.#resolveActiveModel(cfg, Boolean(input.preferMainModel));
    if (!model) throw new Error("assistant_model_unavailable");
    return this.#completeModel(model, input, input.userContent, input.maxTokens ?? 1_200, undefined, batch);
  }

  async completeZeroToolMultimodalJson(
    input: CompleteZeroToolMultimodalJsonInput, foregroundHealth?: { canUseCloud(): boolean },
  ) {
    if (this.#closed) throw new Error("ambient_model_closed");
    const images = input.images ?? [];
    if (input.userText != null && typeof input.userText !== "string") throw codedError("invalid_multimodal_input", 400);
    const userText = input.userText?.trim() ?? "";
    if (!Array.isArray(images) || (!images.length && !userText)) throw codedError("invalid_multimodal_input", 400);
    if (images.length > 5) throw codedError("multimodal_image_limit_exceeded", 413);
    const parts: Exclude<UserMessage["content"], string> = [];
    const openAiParts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
    if (userText.length) {
      const redacted = this.#h.redact(input.userText!);
      parts.push({ type: "text", text: redacted }); openAiParts.push({ type: "text", text: redacted });
    }
    for (const img of images) {
      const { data, mimeType } = normalizeMultimodalImage(img);
      parts.push({ type: "image", data, mimeType }); openAiParts.push({ type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } });
    }
    const cfg = await this.#h.persistedConfig();
    const baseTokens = Math.max(1, Math.trunc(input.maxTokens ?? 4_096));
    if (!input.preferMainModel && cfg.mode === "local-managed") {
      const local = await this.#completeLocal(cfg, input.systemPrompt, openAiParts, baseTokens, input.signal);
      if (local) return local;
    }
    const canImage = (m: Model<Api>) => Array.isArray(m.input) && m.input.includes("image");
    let model = await this.#resolveActiveModel(cfg, Boolean(input.preferMainModel));
    if (images.length > 0 && !input.preferMainModel && model && !canImage(model)) model = await this.#resolveActiveModel(cfg, true);
    if (!model) throw codedError("assistant_model_unavailable");
    if (images.length > 0 && !canImage(model)) throw codedError("assistant_vision_model_unavailable", undefined, "当前模型不支持视觉图片识别");
    input.signal?.throwIfAborted();
    return this.#completeModel(model, input, parts, baseTokens, foregroundHealth);
  }

  async #completeModel(
    model: Model<Api>, input: CompleteZeroToolMultimodalJsonInput, content: UserMessage["content"], baseTokens: number,
    foregroundHealth?: { canUseCloud(): boolean }, batch?: BackgroundBatch,
  ) {
    if (this.#closed) throw codedError("ambient_model_closed");
    input.signal?.throwIfAborted();
    const deny = () => codedError("ambient_cloud_fallback_disallowed");
    const local = isOnDeviceModelEndpoint(model.baseUrl);
    const foreground = input.preferMainModel === true && input.allowCloudFallback === true ? foregroundHealth : undefined;
    const host = this.#h.cloud;
    const current = () => cloudTarget(this.#h.models.getModel(model.provider, model.id))?.id;
    if (!local && !foreground) {
      if (!host || !batch || input.preferMainModel || host.capped() || !matchesSorterRequest(batch, input.systemPrompt, content)) throw deny();
      const doc = await host.snapshot();
      if (!doc || !checkBackgroundBatch(doc, batch, model)) throw deny();
      const selected = await this.#resolveProviderModel(model.provider, model.id);
      input.signal?.throwIfAborted();
      if ("reason" in selected || cloudTarget(selected.model)?.id !== batch.permit.targetId || this.#closed) throw deny();
      if (!await host.commit((state) => !host.capped() && !this.#closed && !input.signal?.aborted &&
        current() === batch.permit.targetId && reserveBackgroundCall(state, batch, model))) throw deny();
      if (host.capped() || this.#closed || current() !== batch.permit.targetId) throw deny();
    } else if (!local && !foreground?.canUseCloud()) {
      throw deny();
    }
    input.signal?.throwIfAborted();
    const minThinking = resolveZeroToolThinkingLevel(model, this.#h.models);
    const needsHeadroom = minThinking !== "off" || (Boolean(model.reasoning) && model.api !== "anthropic-messages");
    const targetTokens = baseTokens + (needsHeadroom ? ZERO_TOOL_THINKING_HEADROOM_TOKENS : 0);
    const userContent = typeof content === "string" ? this.#h.redact(content) : content;
    const recheck = async (resolved = model) => {
      const doc = await host?.snapshot();
      input.signal?.throwIfAborted();
      if (!host || !batch || !doc || host.capped() || this.#closed || current() !== batch.permit.targetId ||
        !checkBackgroundBatch(doc, batch, resolved, true)) throw deny();
    };
    const msg = await this.#h.models.completeSimple(model, {
      systemPrompt: input.systemPrompt, messages: [{ role: "user", content: userContent, timestamp: Date.now() }],
    }, {
      signal: input.signal, maxTokens: model.maxTokens > 0 ? Math.min(targetTokens, model.maxTokens) : targetTokens,
      cacheRetention: "none", disableNativeTools: true,
      ...(minThinking !== "off" ? { reasoning: minThinking } : {}),
      ...(!local && !foreground ? { maxRetries: 0, transport: "sse", fetch: backgroundFetch(model, recheck) } : {}),
      onPayload: (payload: unknown, resolved: Model<Api> = model) => {
        const prepare = () => isGoogleThinkingApi(model.api) ? suppressGoogleThoughtSummaries(model.api, payload) : undefined;
        input.signal?.throwIfAborted();
        if (local) {
          if (!isOnDeviceModelEndpoint(resolved.baseUrl)) throw deny();
        } else if (foreground) {
          if (!foreground.canUseCloud()) throw deny();
        } else return recheck(resolved).then(prepare);
        return prepare();
      },
    } as Parameters<Models["completeSimple"]>[2]);
    if (msg.stopReason !== "stop" || msg.content.some((p) => p.type === "toolCall")) {
      throw Array.isArray(content) ? codedError("assistant_multimodal_invalid_response") : new Error("assistant_model_invalid_response");
    }
    return this.#h.redact(msg.content.filter((p) => p.type === "text").map((p) => p.text).join("\n"));
  }

  async completeZeroToolVisionJson(input: { systemPrompt: string; userText: string; imageBase64: string; mimeType: "image/jpeg" | "image/png" | "image/webp"; maxTokens?: number; signal?: AbortSignal }) {
    try {
      return await this.completeZeroToolMultimodalJson({
        systemPrompt: input.systemPrompt, userText: input.userText,
        images: [{ data: input.imageBase64, mimeType: input.mimeType }], maxTokens: input.maxTokens ?? 400, signal: input.signal,
      });
    } catch (e) {
      if (e && typeof e === "object" && (e as { code?: unknown }).code === "assistant_multimodal_invalid_response") throw new Error("assistant_vision_invalid_response");
      throw e;
    }
  }

  async close() {
    this.#closed = true; ++this.#opSeq; this.#execAbort?.abort(); this.#execAbort = null;
    await this.#stopManagedProcess();
  }

  #ensureBearerToken(): string {
    fs.mkdirSync(this.#secureDir, { recursive: true, mode: 0o700 });
    try { const ex = fs.existsSync(this.#tokenPath) ? fs.readFileSync(this.#tokenPath, "utf8").trim() : ""; if (ex.length >= 32) return ex; } catch {}
    const token = randomBytes(32).toString("hex");
    fs.writeFileSync(this.#tokenPath, token, { mode: 0o600 });
    return token;
  }

  #execCommand(command: string, args: string[], signal?: AbortSignal): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const env = cleanRuntimeEnv();
    if (signal?.aborted) return Promise.resolve({ ok: false, stdout: "", stderr: "aborted" });
    if (this.#h.commandRunner) return this.#h.commandRunner(command, args, env, signal);
    return new Promise((resolve) => {
      const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const out: Buffer[] = []; const err: Buffer[] = []; let settled = false;
      const finish = (res: { ok: boolean; stdout: string; stderr: string }) => {
        if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(res);
      };
      const onAbort = () => {
        try { child.kill("SIGTERM"); } catch {}
        setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1_000).unref();
        finish({ ok: false, stdout: Buffer.concat(out).toString("utf8"), stderr: "aborted" });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => child.kill("SIGKILL"), 300_000); timer.unref();
      child.stdout.on("data", (c: Buffer) => { if (out.length < 64) out.push(c); });
      child.stderr.on("data", (c: Buffer) => { if (err.length < 64) err.push(c); });
      child.once("error", (e) => finish({ ok: false, stdout: "", stderr: e.message }));
      child.once("close", (code) => finish({ ok: code === 0, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    });
  }

  async #spawnManagedProcess(engine: P.AmbientLocalEngine, modelId: string, port: number, opSeq: number, signal?: AbortSignal) {
    const stale = () => this.#closed || opSeq !== this.#opSeq || Boolean(signal?.aborted);
    if (stale()) return;
    this.#bearerToken = this.#ensureBearerToken();
    const exe = findExecutable(engine);
    if (!exe) throw new Error(`未找到可执行程序 ${engine}`);
    if (engine === "ollama") {
      const pull = await this.#execCommand(exe, ["pull", modelId], signal);
      if (stale()) return;
      if (!pull.ok) throw new Error(`拉取模型 ${modelId} 失败：${pull.stderr.slice(0, 200)}`);
    }
    if (stale()) return;
    const args = engine === "omlx" ? ["serve", "--host", "127.0.0.1", "--port", String(port), "--api-key", this.#bearerToken, "--no-proxy", "localhost,127.0.0.1"] : ["serve"];
    const env = cleanRuntimeEnv(engine === "ollama" ? { OLLAMA_HOST: `127.0.0.1:${port}`, OLLAMA_ORIGINS: "http://127.0.0.1" } : { OMLX_API_KEY: this.#bearerToken });
    const child = spawn(exe, args, { env, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
    child.unref(); this.#child = child;
    if (child.pid) {
      try {
        writeJsonFileAtomic(this.#ownerPath, {
          pid: child.pid,
          fingerprint: readProcessStartFingerprint(child.pid) ?? String(child.pid),
          engine,
          modelId,
          port,
          mode: "managed",
        } satisfies ManagedOwnerRecord, { mode: 0o600, dirMode: 0o700 });
      } catch {}
    }
    child.once("exit", () => { if (this.#child === child) { this.#child = null; this.#running = false; this.#h.onStatusChanged?.(); } });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !stale()) {
      if (await loopbackHealthCheck(port, this.#bearerToken)) {
        if (stale()) { await this.#stopManagedProcess(); return; }
        this.#running = true; this.#endpoint = `http://127.0.0.1:${port}`;
        return;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    await this.#stopManagedProcess();
    if (!stale()) throw new Error(`${engine} 启动超时，请检查端口 ${port} 或本机日志`);
  }

  #cleanupOrphanProcess() {
    try {
      const saved = readJsonFile<Partial<ManagedOwnerRecord>>(this.#ownerPath);
      if (!saved) return;
      if (saved.mode === "managed" && Number.isSafeInteger(saved.pid) && typeof saved.fingerprint === "string" && readProcessStartFingerprint(saved.pid!) === saved.fingerprint) {
        killProcessGroup(saved.pid!);
      }
      fs.rmSync(this.#ownerPath, { force: true });
    } catch {}
  }

  async #stopManagedProcess() {
    this.#running = false; this.#endpoint = undefined;
    const child = this.#child; this.#child = null;
    if (child?.pid) killProcessGroup(child.pid);
    this.#cleanupOrphanProcess();
  }
}
