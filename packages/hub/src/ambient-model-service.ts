import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { Api, Model, Models, UserMessage } from "@earendil-works/pi-ai";
import * as P from "@kulo/protocol";
import { preserveWindowsCoreEnv } from "@kulo/env";
import type { AssistantBackgroundModelPersisted } from "./assistant-state.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "./core/validation.js";
import { buildAugmentedHostPath, findHostExecutable as findExecutable } from "./host-path.js";
import { BackgroundInferenceDiagnostics, type InferenceDiagnostic, type InferenceDiagnosticOptions } from "./background-inference-diagnostics.js";
import { modelTimedOut, readAmbientStream, waitForInference } from "./ambient-inference.js";
import { loopbackHealthCheck, loopbackJsonPost } from "./ambient-loopback.js";
import { modelFetch } from "./http-transport.js";
import { completeInstalledModel, resolveInstalled, type InstalledModelHost } from "./installed-model.js";
import { findProviderConnection, KULO_GATEWAY_PROVIDER_ID, QWEN_CHAT_TEMPLATE_THINKING_RE } from "./provider-connections.js";
import { isLoopbackBaseUrl } from "./local-model-endpoint.js";
import { resolveModelThinkingSelection } from "./models.js";
import { directBudget, directResult, installedBudget, installedResult, localResult } from "./background-completion.js";
import { isGoogleThinkingApi, resolveZeroToolThinkingLevel, suppressGoogleThoughtSummaries } from "./zero-tool-thinking.js";

export { loopbackJsonPost };

const GIB = 1024 ** 3;
const NON_CHAT_RE = /(?:^|[/-])(?:text-embedding|gemini-embedding|embedding-\d|embed-|bge-(?:large|base|small|m3|reranker)|jina-(?:embeddings|reranker)|rerank-|text-moderation|omni-moderation)/i;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"] as const;
const VALID_IMG_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

interface AmbientModelConfigSlice {
  gatewayDisabled?: boolean; gatewayModels?: P.CustomModelConfig[]; customProviders?: P.CustomProviderConfig[];
  subscriptionModels?: Record<string, P.CustomModelConfig[]>; defaultProvider?: string; defaultModel?: string;
}
export interface CompleteZeroToolMultimodalJsonImage { data: string; mimeType: "image/jpeg" | "image/png" | "image/webp"; }
type Observed<T> = T & { trace: InferenceDiagnostic; signal: AbortSignal };
interface ZeroToolOptions extends InferenceDiagnosticOptions {
  purpose?: P.ExternalModelCompletionPurpose;
  thinkingLevel?: P.ThinkingEffort;
  onModelResolved?: (version: string) => void;
  beforeSend?: () => Promise<void>;
  onWireSend?: () => Promise<void>;
  onUsage?: (tokens?: number, costUSD?: number) => void;
  systemPrompt: string;
  maxTokens?: number; preferMainModel?: boolean; allowCloudFallback?: boolean;
}
export interface CompleteZeroToolMultimodalJsonInput extends ZeroToolOptions {
  userText?: string; images?: CompleteZeroToolMultimodalJsonImage[];
}
type BackgroundTextInput = Omit<ZeroToolOptions, "preferMainModel"> & { userContent: string; localOnly?: boolean };
type LocalContent = string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
type BackgroundUsage = {
  provider: string; model: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number;
};
type MainModelSelection = { provider: string; modelId: string } | undefined;
export interface AmbientModelServiceHost {
  installed?: InstalledModelHost;
  orchestrator?: () => Promise<P.TopicAssistant | undefined>;
  stateDir: string; models: Models; defaultModel(): MainModelSelection | Promise<MainModelSelection>;
  modelConfig?: () => AmbientModelConfigSlice; persistedConfig(): Promise<AssistantBackgroundModelPersisted>;
  saveConfig(next: AssistantBackgroundModelPersisted): Promise<void>; redact(text: string): string; onStatusChanged?: () => void;
  onUsage?: (usage: BackgroundUsage) => void | Promise<void>;
  onNeedsConsent?: () => void;
  commandRunner?: (cmd: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  hardwareProbe?: () => { hostName: string; platform: string; arch: string; cpu: string; memoryBytes: number; diskFreeBytes: number; detectedRuntimes: string[] };
}
interface ManagedOwnerRecord { pid: number; fingerprint: string; engine: P.AmbientLocalEngine; modelId: string; port: number; mode: "managed" | "borrowed"; }

const codedError = (code: string, status?: number, msg = code) => Object.assign(new Error(msg), status === undefined ? { code } : { code, status });
const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
function localUsage(data: unknown) {
  const usage = asRecord(data);
  const prompt = count(usage?.prompt_tokens);
  const cacheRead = Math.min(count(asRecord(usage?.prompt_tokens_details)?.cached_tokens) ?? 0, prompt ?? 0);
  return { input: prompt === undefined ? undefined : prompt - cacheRead, output: count(usage?.completion_tokens),
    cacheRead, totalTokens: count(usage?.total_tokens) };
}
const defaultPort = (engine: P.AmbientLocalEngine | undefined) => (engine === "omlx" ? 18_741 : 11_434);
const isLocalMode = (mode: unknown): boolean => mode === "local-managed" || mode === "local";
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

export class AmbientModelService {
  readonly #h: AmbientModelServiceHost;
  readonly #diagnostics: BackgroundInferenceDiagnostics;
  readonly #lifetime = new AbortController();
  #starting?: Promise<void>;
  readonly #secureDir: string;
  readonly #tokenPath: string;
  readonly #ownerPath: string;
  #child: ChildProcess | null = null;
  #running = false;
  #endpoint?: string;
  #bearerToken?: string;
  #lastError?: string;
  #requestError?: { revision: number; message: string };
  #requests = new AbortController();
  #job?: P.AssistantBackgroundModelJob;
  #closed = false;
  #opSeq = 0;
  #execAbort: AbortController | null = null;

  constructor(host: AmbientModelServiceHost) {
    this.#h = host;
    this.#diagnostics = new BackgroundInferenceDiagnostics(host.stateDir);
    this.#secureDir = path.join(path.resolve(host.stateDir), ".secure");
    this.#tokenPath = path.join(this.#secureDir, "ambient-runtime-token");
    this.#ownerPath = path.join(this.#secureDir, "ambient-runtime-owner.json");
  }

  async start() {
    if (this.#closed || this.#running || this.#starting) return;
    this.#cleanupOrphanProcess();
    const mySeq = ++this.#opSeq;
    // Hub startup is concurrent with recovered jobs. Let only local inference
    // join the full readiness check, including the initial health probe.
    const starting = this.#startManaged(mySeq);
    this.#starting = starting;
    try {
      await starting;
    } catch (err) {
      if (this.#closed || mySeq !== this.#opSeq) return;
      this.#lastError = this.#h.redact(err instanceof Error ? err.message : "本机模型启动失败");
      this.#h.onStatusChanged?.();
    } finally {
      if (this.#starting === starting) this.#starting = undefined;
    }
  }

  async #startManaged(mySeq: number) {
    const cfg = await this.#h.persistedConfig();
    if (this.#closed || mySeq !== this.#opSeq || !isLocalMode(cfg.mode) || !cfg.engine || !cfg.modelId) return;
    this.#lastError = undefined;
    this.#bearerToken = this.#ensureBearerToken();
    const port = cfg.port ?? defaultPort(cfg.engine);
    if (await loopbackHealthCheck(port, this.#bearerToken)) {
      if (this.#closed || mySeq !== this.#opSeq) return;
      this.#running = true; this.#endpoint = `http://127.0.0.1:${port}`;
    } else if (!this.#closed && mySeq === this.#opSeq) {
      await this.#spawnManagedProcess(cfg.engine, cfg.modelId, port, mySeq, this.#lifetime.signal);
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
        recommendedMode: "kulo-provider",
        reason: `本机可用内存（${ram}GB）或剩余磁盘空间偏紧，建议选用较便宜的在线模型或局域网模型，避免常驻本机模型拖慢系统。`,
      };
    }
    if (ramGiB >= 16 && diskGiB >= 10) {
      return local("ollama", ramGiB >= 30 ? "qwen3:8b" : "qwen3:4b", ramGiB >= 30 ? 5.5 : 3,
        `本机为 ${hw.platform}/${hw.arch}（${ram}GB 内存），推荐使用 Ollama 常驻轻量模型跑后台摘要。`);
    }
    return { ...hw, recommendedMode: "kulo-provider", reason: "当前宿主机资源有限，建议选用较便宜的在线模型或局域网模型进行后台处理。" };
  }

  async #resolveProviderModel(providerId?: string, modelId?: string): Promise<{ model: Model<Api> } | { reason: string }> {
    const pid = readNonEmptyString(providerId), mid = readNonEmptyString(modelId);
    if (!pid || !mid) return { reason: "请选择有效的供应商与对话模型。" };
    if (!P.isConversationModel({ id: mid }) || NON_CHAT_RE.test(mid)) return { reason: "仅支持选择对话文本模型作为潜意识模型。" };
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
    if (!model || model.provider !== pid || model.id !== mid) return { reason: "所选模型不可用或尚未注册。" };
    if (typeof this.#h.models.checkAuth === "function") {
      const auth = await this.#h.models.checkAuth(pid).catch(() => undefined);
      if (!auth) return { reason: "所选供应商尚未认证或密钥已失效。" };
      if (isBuiltin && auth.type !== "oauth") return { reason: "内置供应商需通过 OAuth 订阅登录后使用。" };
    }
    return { model };
  }

  async #resolveMainModel() {
    const main = await this.#h.defaultModel();
    if (!main) return undefined;
    const res = await this.#resolveProviderModel(main.provider, main.modelId);
    return "model" in res ? res.model : undefined;
  }

  async #resolveActiveModel(cfg: AssistantBackgroundModelPersisted, preferMain: boolean) {
    if (preferMain) return this.#resolveMainModel();
    if (cfg.mode !== "kulo-provider") return undefined;
    const res = await this.#resolveProviderModel(cfg.providerId, cfg.modelId);
    return "model" in res ? res.model : undefined;
  }

  requireInstalled(brain: P.MainBrainConfig, purpose?: P.ExternalModelCompletionPurpose) {
    const { destination, key } = resolveInstalled(this.#h.installed, brain, purpose);
    return { destination, key };
  }

  async #backgroundPi(cfg: AssistantBackgroundModelPersisted) {
    const mb = (await this.#h.orchestrator?.())?.mainBrain;
    if (!mb || mb.provider !== "acp:pi" || mb.clientId !== cfg.clientId || mb.modelId !== cfg.modelId ||
      !cfg.bindingKey || cfg.consent !== "granted" || this.requireInstalled(mb).key !== cfg.bindingKey) {
      throw codedError("assistant_model_unavailable");
    }
    return mb;
  }

  get deploying() { return this.#job?.status === "queued" || this.#job?.status === "running"; }

  async status(): Promise<P.AssistantBackgroundModelStatus> {
    const cfg = await this.#h.persistedConfig();
    const job = this.#job ? { ...this.#job } : undefined;
    if (!isLocalMode(cfg.mode) && cfg.mode !== "kulo-provider") {
      return compact({ mode: "off" as const, running: false, revision: cfg.revision, job,
        engine: cfg.engine, modelId: cfg.engine ? cfg.modelId : undefined });
    }
    let error = this.#requestError?.revision === cfg.revision ? this.#requestError.message : undefined;
    if (cfg.mode === "kulo-provider" && cfg.providerId === "acp:pi") {
      try { await this.#backgroundPi(cfg); }
      catch (e) {
        if (asRecord(e)?.code !== "assistant_model_unavailable") throw e;
        error = "已选 Pi 不可用，请检查设备、客户端版本与型号。";
      }
    } else if (cfg.mode === "kulo-provider") {
      const res = await this.#resolveProviderModel(cfg.providerId, cfg.modelId);
      if ("reason" in res) error = `已选潜意识模型不可用。${res.reason}`;
    } else {
      error = this.#lastError ?? error;
    }
    return compact({
      mode: cfg.mode === "kulo-provider" ? ("kulo-provider" as const) : ("local-managed" as const), engine: cfg.engine, modelId: cfg.modelId, providerId: cfg.providerId, clientId: cfg.clientId,
      running: !error && (cfg.mode === "kulo-provider" || this.#running),
      endpoint: isLocalMode(cfg.mode) ? this.#endpoint : undefined, error,
      job, revision: cfg.revision,
    });
  }

  #resetRequests() {
    this.#requests.abort(codedError("assistant_model_disabled"));
    this.#requests = new AbortController();
    this.#requestError = undefined;
  }

  async bindingChanged() {
    ++this.#opSeq;
    this.#resetRequests();
    this.#execAbort?.abort();
    if (!isLocalMode((await this.#h.persistedConfig()).mode)) await this.#stopManagedProcess();
    this.#h.onStatusChanged?.();
  }

  #checkRevision(expected: number | undefined, current: AssistantBackgroundModelPersisted) {
    if (expected !== undefined && expected !== current.revision) {
      throw codedError("background_model_changed", 409, "推理设置已变更，请刷新后重试。");
    }
  }

  async configure(input: { mode: "off" | "kulo-provider" | "cancel-deployment"; providerId?: string; modelId?: string; onlyIfProviderId?: string; expectedRevision?: number }) {
    const pid = readNonEmptyString(input.providerId), mid = readNonEmptyString(input.modelId), job = this.#job;
    // A different device can switch accounts while the removal dialog is open.
    if (input.mode === "off" && input.onlyIfProviderId !== undefined) {
      const seq = this.#opSeq, current = await this.#h.persistedConfig();
      if (seq !== this.#opSeq || current.mode !== "kulo-provider" || current.providerId !== input.onlyIfProviderId) return this.status();
    }
    if (input.expectedRevision !== undefined) this.#checkRevision(input.expectedRevision, await this.#h.persistedConfig());
    if (input.mode === "cancel-deployment" && (!this.deploying || this.#job !== job)) {
      throw codedError("background_model_changed", 409, "部署已结束，请刷新后重试。");
    }
    if (input.mode === "kulo-provider") {
      if (P.isMainBrainProviderId(pid)) throw codedError("assistant_model_unavailable", 400, "请在 Kulo 的潜意识模型设置中确认客户端与授权。");
      const res = await this.#resolveProviderModel(pid, mid);
      if ("reason" in res) throw Object.assign(new Error(res.reason), { status: 400 });
    }
    const mySeq = ++this.#opSeq;
    this.#execAbort?.abort(); this.#execAbort = null;
    if (this.deploying) this.#job = undefined;
    await this.#stopManagedProcess();
    if (input.mode === "cancel-deployment") { this.#h.onStatusChanged?.(); return this.status(); }
    if (this.#closed || mySeq !== this.#opSeq) return this.status();
    const prev = await this.#h.persistedConfig();
    if (this.#closed || mySeq !== this.#opSeq) return this.status();
    this.#checkRevision(input.expectedRevision, prev);
    this.#lastError = undefined;
    const keepEngine = input.mode === "off" ? prev.engine : undefined;
    await this.#h.saveConfig(compact({
      mode: input.mode, providerId: input.mode === "kulo-provider" ? pid || undefined : undefined,
      engine: keepEngine, modelId: input.mode === "kulo-provider" ? mid || undefined : keepEngine ? prev.modelId : undefined,
      revision: prev.revision + 1,
    }));
    this.#resetRequests();
    this.#h.onStatusChanged?.();
    return this.status();
  }

  async deployLocalManaged(input: { engine: P.AmbientLocalEngine; modelId: string; expectedRevision?: number }) {
    if (input.expectedRevision !== undefined) this.#checkRevision(input.expectedRevision, await this.#h.persistedConfig());
    if (this.#closed) throw new Error("Ambient model service is closed");
    if (this.deploying) {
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
      this.#checkRevision(input.expectedRevision, prev);
      await this.#h.saveConfig({ mode: "local-managed", engine: input.engine, modelId: input.modelId, port, revision: prev.revision + 1 });
      this.#resetRequests();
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
    if (!preferMain && cfg.mode === "kulo-provider" && cfg.providerId === "acp:pi") return true;
    const m = await this.#resolveActiveModel(cfg, preferMain);
    return Boolean(m && !isLoopbackBaseUrl(m.baseUrl));
  }

  // Only public inference entry points create observations. Internal delegation
  // (e.g. Orchestrator selecting Pi) stays within the same attempt.
  async #observe<T extends ZeroToolOptions>(input: T, fn: (observed: Observed<T>) => Promise<string>) {
    const lifetime = this.#lifetime.signal;
    const signal = AbortSignal.any(input.signal ? [lifetime, input.signal] : [lifetime]);
    const trace = this.#diagnostics.start({
      signal, diagnosticPurpose: input.diagnosticPurpose ?? input.purpose,
      diagnosticRequestId: input.diagnosticRequestId, diagnosticResult: input.diagnosticResult, onDiagnostic: input.onDiagnostic,
    });
    try {
      const text = await waitForInference(signal, () => fn({ ...input, signal, trace }));
      trace.success(text);
      return text;
    } catch (error) {
      trace.failure(error);
      throw error;
    }
  }

  async completeDedicatedBackgroundJson(input: BackgroundTextInput & { throwOnFailure?: boolean }) {
    try {
      return await this.completeZeroToolJson({ ...input, preferMainModel: false, maxTokens: input.maxTokens ?? 800 });
    } catch (error) {
      if (input.throwOnFailure) throw error;
      if (this.#closed || input.signal?.aborted || modelTimedOut(error) || isRecord(error) && typeof error.code === "string"
        && /^(assistant_model_|ambient_cloud_fallback_disallowed)/.test(error.code)) return undefined;
      throw error;
    }
  }

  async #recordUsage(provider: string, model: string, usage?: Omit<BackgroundUsage, "provider" | "model">) {
    if (!this.#h.onUsage) return;
    const tokens = compact({
      input: count(usage?.input), output: count(usage?.output), cacheRead: count(usage?.cacheRead),
      cacheWrite: count(usage?.cacheWrite), totalTokens: count(usage?.totalTokens),
    });
    await this.#h.onUsage(Object.values(tokens).some(Boolean) ? { provider, model, ...tokens } : { provider, model });
  }

  async #completeLocal(
    cfg: AssistantBackgroundModelPersisted, systemPrompt: string, userContent: LocalContent,
    maxTokens: number, signal: AbortSignal, trace: InferenceDiagnostic, usage?: ZeroToolOptions["onUsage"], onWireSend?: ZeroToolOptions["onWireSend"],
  ) {
    if (!cfg.modelId || !this.#running || !this.#endpoint || this.#closed) throw codedError("assistant_model_unavailable");
    signal.throwIfAborted();
    await onWireSend?.();
    signal.throwIfAborted();
    const disableThinking = cfg.engine === "omlx" || QWEN_CHAT_TEMPLATE_THINKING_RE.test(cfg.modelId);
    trace.budget(maxTokens, maxTokens, maxTokens);
    trace.dispatched();
    const res = await loopbackJsonPost(cfg.port ?? defaultPort(cfg.engine), "/v1/chat/completions", {
      model: cfg.modelId, messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userContent }],
      temperature: 0.1, max_tokens: maxTokens,
      ...(disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    }, { bearerToken: this.#bearerToken, signal, onFirstResponse: () => trace.firstResponse() });
    signal.throwIfAborted();
    if (res.status < 200 || res.status >= 300) throw codedError("assistant_model_request_failed", res.status);
    let body: { choices?: Array<{ message?: { content?: unknown } }>; usage?: unknown };
    try { body = JSON.parse(res.body); }
    catch { throw codedError("assistant_model_invalid_response"); }
    const reported = localUsage(body?.usage);
    await this.#recordUsage("local-managed", cfg.modelId, reported);
    usage?.(reported.totalTokens, 0);
    return this.#h.redact(localResult(body, trace, reported));
  }

  async #complete(
    input: Observed<ZeroToolOptions & { localOnly?: boolean }>, content: UserMessage["content"], localContent: LocalContent,
    foregroundHealth?: { canUseCloud(): boolean },
  ) {
    if (this.#closed) throw codedError("ambient_model_closed");
    const main = input.preferMainModel === true;
    const lifetime = this.#requests.signal;
    const signal = main ? input.signal : AbortSignal.any([lifetime, input.signal]);
    const cfg = await this.#h.persistedConfig();
    signal.throwIfAborted();
    const local = !main && isLocalMode(cfg.mode);
    if (input.localOnly && !local) throw codedError("assistant_model_disabled");
    if (!main && !local && cfg.mode !== "kulo-provider") {
      if (!cfg.consent && !cfg.engine && !input.localOnly) this.#h.onNeedsConsent?.();
      throw codedError("assistant_model_disabled");
    }
    if (!main && cfg.modelId) input.trace.model(local ? "local-managed" : cfg.providerId ?? "", cfg.modelId);
    const maxTokens = input.maxTokens ?? (local ? 800 : 1_200);
    const pi = !main && cfg.mode === "kulo-provider" && cfg.providerId === "acp:pi" ? await this.#backgroundPi(cfg) : undefined;
    const model = pi ? undefined : await this.#resolveActiveModel(cfg, main);
    // A separately configured background destination must not inherit a different model's effort.
    const agent = !main && model && await this.#h.orchestrator?.();
    const thinkingLevel = agent && agent.defaultProvider === model?.provider && agent.defaultModel === model?.id
      ? agent.thinkingLevel : undefined;
    signal.throwIfAborted();
    if (!local && !model && !pi) throw codedError("assistant_model_unavailable");
    if (model && Array.isArray(content) && content.some((part) => part.type === "image") && !model.input?.includes("image")) {
      throw codedError("assistant_vision_model_unavailable", undefined, "当前模型不支持视觉图片识别");
    }
    let callerHookAborted = false;
    const checkDestination = async () => {
      if (!main) {
        const now = await this.#h.persistedConfig();
        if (now.revision !== cfg.revision || now.mode !== cfg.mode || now.modelId !== cfg.modelId || now.providerId !== cfg.providerId ||
            now.clientId !== cfg.clientId || now.bindingKey !== cfg.bindingKey) {
          throw codedError("assistant_model_disabled");
        }
      }
    };
    const beforeSend = async () => {
      if (input.beforeSend) {
        try { await input.beforeSend(); } catch (err) { callerHookAborted = true; throw err; }
      }
      await checkDestination();
      signal.throwIfAborted();
    };
    const onWireSend = input.onWireSend
      ? async () => {
        try { await input.onWireSend!(); } catch (err) { callerHookAborted = true; throw err; }
      }
      : undefined;
    try {
      if (pi) {
        const userContent = typeof content === "string" ? content : content.filter(p => p.type === "text").map(p => p.text).join("\n");
        const images = typeof content === "string" ? undefined : content.filter(p => p.type === "image").map(({ data, mimeType }) => ({ data, mimeType }));
        const text = await this.#completeInstalled(pi, cfg.bindingKey!, {
          ...input, userContent, maxTokens, signal, beforeSend, onWireSend, images: images?.length ? images : undefined,
        }, foregroundHealth);
        await checkDestination();
        if (!lifetime.aborted) this.#requestError = undefined;
        return text;
      }
      if (local) {
        const startup = this.#starting;
        if (startup && !this.#running) {
          try { await waitForInference(signal, () => startup); }
          catch (error) {
            signal.throwIfAborted();
            if (modelTimedOut(error)) throw error;
            throw codedError("assistant_model_unavailable");
          }
        }
        await beforeSend();
      }
      input.onModelResolved?.(local ? `local-managed/${cfg.modelId}` : `${model!.provider}/${model!.id}`);
      const text = local
        ? await this.#completeLocal(cfg, input.systemPrompt, localContent, maxTokens, signal, input.trace, input.onUsage, onWireSend)
        : await this.#completeModel(model!, { ...input, signal, beforeSend, onWireSend, thinkingLevel }, content, maxTokens, foregroundHealth);
      await checkDestination();
      if (!main && !lifetime.aborted) this.#requestError = undefined;
      signal.throwIfAborted();
      return text;
    } catch (error) {
      if (callerHookAborted || main || input.signal.aborted || this.#closed || modelTimedOut(error)) throw error;
      if (lifetime.aborted) throw codedError("assistant_model_disabled");
      const code = asRecord(error)?.code;
      if (code === "assistant_model_disabled" || code === "assistant_model_input_length" || code === "assistant_model_output_length"
        || code === "ambient_cloud_fallback_disallowed" || code === "assistant_model_invalid_response"
        || code === "assistant_multimodal_invalid_response" || code === "assistant_model_unavailable") throw error;
      input.trace.failure(error);
      this.#requestError = { revision: cfg.revision, message: "潜意识模型请求失败，请检查连接和可用额度。" };
      throw codedError(code === "assistant_model_thinking_configuration" ? code : "assistant_model_request_failed");
    }
  }

  async completeZeroToolJson(input: BackgroundTextInput & { preferMainModel?: boolean }) {
    return this.#observe(input, observed => {
      const text = this.#h.redact(input.userContent);
      return this.#complete(observed, text, text);
    });
  }

  async requireDirect(provider: string, modelId: string) {
    const res = await this.#resolveProviderModel(provider, modelId);
    if ("reason" in res) throw codedError("assistant_model_unavailable", 409, res.reason);
    return res.model;
  }

  async completeInstalled(brain: P.MainBrainConfig, key: string,
    input: BackgroundTextInput & { images?: { data: string; mimeType: string }[] }, health?: { canUseCloud(): boolean }) {
    return this.#observe(input, observed => this.#completeInstalled(brain, key, observed, health));
  }

  async #completeInstalled(brain: P.MainBrainConfig, key: string,
    input: Observed<BackgroundTextInput & { images?: { data: string; mimeType: string }[] }>, health?: { canUseCloud(): boolean }) {
    input.trace.model(brain.provider, brain.modelId, brain.thinkingLevel);
    if (this.#closed) throw codedError("ambient_model_closed");
    if (input.localOnly || input.allowCloudFallback === false) throw codedError("ambient_cloud_fallback_disallowed");
    const maxTokens = installedBudget(brain, input);
    await input.beforeSend?.();
    input.signal.throwIfAborted();
    if (health && !health.canUseCloud()) throw codedError("ambient_cloud_fallback_disallowed");
    if (!key || this.requireInstalled(brain, input.purpose).key !== key) throw codedError("assistant_model_unavailable", 409);
    await input.onWireSend?.();
    input.signal.throwIfAborted();
    input.onModelResolved?.(`${brain.provider}/${brain.modelId}`);
    input.trace.dispatched();
    const result = await completeInstalledModel(this.#h.installed, brain, key, {
      systemPrompt: input.systemPrompt, userContent: this.#h.redact(input.userContent),
      maxTokens, images: input.images, purpose: input.purpose,
    }, input.signal).catch((error: unknown) => {
      const first = count(asRecord(error)?.firstResponseMs);
      if (first !== undefined) input.trace.firstResponse(first);
      throw error;
    });
    if (result.firstResponseMs !== undefined || !result.failure) input.trace.firstResponse(result.firstResponseMs);
    if (!result.failure || result.tokens !== undefined || result.costUSD !== undefined) {
      input.onUsage?.(result.tokens, result.costUSD);
      await this.#recordUsage(brain.provider, result.modelId, { totalTokens: result.tokens });
    }
    input.signal.throwIfAborted();
    return this.#h.redact(installedResult(result, input.trace));
  }

  /** A bounded text-only step. Never creates an Agent session or opens tools. */
  async completeBoundText(provider: string, modelId: string, input: BackgroundTextInput) {
    return this.#observe(input, async observed => {
      observed.trace.model(provider, modelId, input.thinkingLevel);
      const model = await this.requireDirect(provider, modelId);
      if (input.localOnly && !isLoopbackBaseUrl(model.baseUrl)) throw codedError("ambient_cloud_fallback_disallowed");
      observed.signal.throwIfAborted();
      await input.beforeSend?.();
      observed.signal.throwIfAborted();
      input.onModelResolved?.(`${model.provider}/${model.id}`);
      return this.#completeModel(model, observed, this.#h.redact(input.userContent), input.maxTokens ?? 1200);
    });
  }

  async completeZeroToolMultimodalJson(
    input: CompleteZeroToolMultimodalJsonInput, foregroundHealth?: { canUseCloud(): boolean },
  ) {
    return this.#observe(input, observed => this.#multimodal(observed, foregroundHealth));
  }

  async #multimodal(input: Observed<CompleteZeroToolMultimodalJsonInput>, foregroundHealth?: { canUseCloud(): boolean }) {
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
    return this.#complete({ ...input, maxTokens: Math.max(1, Math.trunc(input.maxTokens ?? 4_096)) }, parts, openAiParts, foregroundHealth);
  }

  async #completeModel(
    model: Model<Api>, input: Observed<CompleteZeroToolMultimodalJsonInput>, content: UserMessage["content"], baseTokens: number,
    foregroundHealth?: { canUseCloud(): boolean },
  ) {
    if (this.#closed) throw codedError("ambient_model_closed");
    input.signal.throwIfAborted();
    const deny = () => codedError("ambient_cloud_fallback_disallowed");
    const checkAllowed = (target: Model<Api>) => {
      if (isLoopbackBaseUrl(target.baseUrl)) return;
      if (input.allowCloudFallback === false) throw deny();
      if (foregroundHealth && !foregroundHealth.canUseCloud()) throw deny();
    };
    checkAllowed(model);
    const config = this.#h.modelConfig?.();
    const selection = input.thinkingLevel === undefined ? undefined : resolveModelThinkingSelection(
      this.#h.models, model.provider, model.id, input.thinkingLevel, { ...config, customProviders: config?.customProviders ?? [] });
    if (selection && selection.model.modelId !== model.id) {
      // The chat resolver encodes custom effort mappings in a virtual model reference.
      const mapped = this.#h.models.getModel(model.provider, selection.model.modelId);
      if (!mapped || mapped.id !== model.id || mapped.provider !== model.provider || mapped.baseUrl !== model.baseUrl) {
        throw codedError("assistant_model_thinking_configuration");
      }
      model = mapped;
    }
    const effort = selection?.thinkingLevel ?? resolveZeroToolThinkingLevel(model, this.#h.models);
    input.trace.model(model.provider, model.id, effort);
    const needsHeadroom = effort !== "off"
      || (Boolean(model.reasoning) && model.api !== "anthropic-messages" && (!input.onUsage || input.purpose === "backstage_review"));
    const maxTokens = directBudget(model, input.systemPrompt, content, baseTokens, needsHeadroom, input.trace, effort, input.purpose);
    let wireDispatched = false, hookError: unknown, status: number | undefined, connectTimeout = false;
    const runWireHooks = async (resolved: Model<Api>, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (hookError !== undefined) throw hookError;
      if (wireDispatched) return;
      wireDispatched = true;
      try {
        if (input.beforeSend) {
          if (resolved.provider !== model.provider || resolved.id !== model.id || resolved.baseUrl !== model.baseUrl) {
            throw codedError("assistant_model_unavailable");
          }
          await input.beforeSend();
        }
        if (input.preferMainModel) {
          // The user may have changed or disconnected the account while the SDK prepared the request.
          const current = await this.#resolveMainModel();
          if (!current || current.provider !== model.provider || current.id !== model.id || current.baseUrl !== model.baseUrl ||
            resolved.provider !== model.provider || resolved.id !== model.id) throw codedError("assistant_model_unavailable");
        }
        signal.throwIfAborted();
        checkAllowed(resolved);
        await input.onWireSend?.();
        signal.throwIfAborted();
        input.trace.dispatched();
      } catch (err) {
        hookError = err;
        throw err;
      }
    };
    // Bedrock owns its signed HTTP transport and rejects a custom fetch.
    const requestFetch = (signal: AbortSignal): typeof modelFetch => async (target, init) => {
      await runWireHooks(model, signal);
      connectTimeout = false;
      status = undefined;
      try {
        const response = await modelFetch(target, init);
        status = response.status;
        return response;
      } catch (error) {
        connectTimeout = asRecord(asRecord(error)?.cause)?.code === "UND_ERR_CONNECT_TIMEOUT";
        throw error;
      }
    };
    const msg = await readAmbientStream(input.signal, input.trace, signal => this.#h.models.streamSimple(model, {
      systemPrompt: input.systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }],
    }, {
      signal, websocketConnectTimeoutMs: P.MODEL_TIMEOUTS.connectMs, timeoutMs: P.MODEL_TIMEOUTS.totalMs,
      ...(model.api !== "bedrock-converse-stream" ? { fetch: requestFetch(signal) } : {}),
      maxTokens, maxRetries: 0,
      cacheRetention: "none", disableNativeTools: true,
      ...(effort !== "off" ? { reasoning: effort } : {}),
      onPayload: async (payload: unknown, resolved: Model<Api> = model) => {
        await runWireHooks(resolved, signal);
        if (isGoogleThinkingApi(model.api)) return suppressGoogleThoughtSummaries(model.api, payload);
        if (
          effort === "off"
          && resolved.api === "openai-completions"
          && isLoopbackBaseUrl(resolved.baseUrl)
          && QWEN_CHAT_TEMPLATE_THINKING_RE.test(resolved.id)
          && isRecord(payload)
        ) {
          const prevKwargs = isRecord(payload.chat_template_kwargs) ? payload.chat_template_kwargs : {};
          return { ...payload, chat_template_kwargs: { ...prevKwargs, enable_thinking: false } };
        }
        return undefined;
      },
      onResponse: async (response: unknown, resolved: Model<Api> = model) => {
        await runWireHooks(resolved, signal);
        status = count(asRecord(response)?.status) ?? status;
      },
    } as Parameters<Models["streamSimple"]>[2]));
    if (hookError !== undefined) throw hookError;
    input.trace.usage(msg.usage?.totalTokens, undefined, {
      stop: msg.stopReason === "stop" || msg.stopReason === "length" ? msg.stopReason : "other",
      outputTokens: msg.usage?.output, hasText: msg.content.some(p => p.type === "text" && !!p.text.trim()),
    });
    const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
    // Preserve reported partial usage. Ignore empty counters on preflight failures.
    if (!input.preferMainModel && (!failed || msg.usage?.totalTokens || msg.usage?.input || msg.usage?.output ||
      msg.usage?.cacheRead || msg.usage?.cacheWrite || msg.usage?.cost?.total)) {
      input.onUsage?.(count(msg.usage?.totalTokens), msg.usage?.cost?.total);
      await this.#recordUsage(model.provider, model.id, msg.usage);
    }
    if (failed) {
      if (connectTimeout) throw codedError("connect_timeout");
      throw codedError(/thinking ?(?:budget|level)/i.test(msg.errorMessage ?? "")
        ? "assistant_model_thinking_configuration" : "assistant_model_request_failed", status);
    }
    return this.#h.redact(directResult(msg, Array.isArray(content)));
  }

  async completeZeroToolVisionJson(input: InferenceDiagnosticOptions & { systemPrompt: string; userText: string; imageBase64: string; mimeType: "image/jpeg" | "image/png" | "image/webp"; maxTokens?: number }) {
    try {
      return await this.completeZeroToolMultimodalJson({
        ...input, diagnosticPurpose: input.diagnosticPurpose ?? "vision",
        images: [{ data: input.imageBase64, mimeType: input.mimeType }], maxTokens: input.maxTokens ?? 400, signal: input.signal,
      });
    } catch (e) {
      if (e && typeof e === "object" && (e as { code?: unknown }).code === "assistant_multimodal_invalid_response") throw new Error("assistant_vision_invalid_response");
      throw e;
    }
  }

  async close() {
    this.#lifetime.abort(codedError("ambient_model_closed"));
    this.#requests.abort(codedError("ambient_model_closed"));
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
      const timer = setTimeout(() => child.kill("SIGKILL"), P.MODEL_TIMEOUTS.coldStartMs); timer.unref();
      child.stdout.on("data", (c: Buffer) => { if (out.length < 64) out.push(c); });
      child.stderr.on("data", (c: Buffer) => { if (err.length < 64) err.push(c); });
      child.once("error", (e) => finish({ ok: false, stdout: "", stderr: e.message }));
      child.once("close", (code) => finish({ ok: code === 0, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    });
  }

  async #spawnManagedProcess(engine: P.AmbientLocalEngine, modelId: string, port: number, opSeq: number, signal?: AbortSignal) {
    const stale = () => this.#closed || opSeq !== this.#opSeq || Boolean(signal?.aborted);
    if (stale()) return;
    const deadline = Date.now() + P.MODEL_TIMEOUTS.coldStartMs;
    const timeout = () => codedError("cold_start_timeout", undefined, `${engine} 启动超时，请检查端口 ${port} 或本机日志`);
    this.#bearerToken = this.#ensureBearerToken();
    const exe = findExecutable(engine);
    if (!exe) throw new Error(`未找到可执行程序 ${engine}`);
    if (engine === "ollama") {
      const pull = await this.#execCommand(exe, ["pull", modelId], signal);
      if (stale()) return;
      if (Date.now() >= deadline) throw timeout();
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
    const exited = () => { if (this.#child === child) { this.#child = null; this.#running = false; this.#h.onStatusChanged?.(); } };
    child.once("error", exited).once("exit", exited);
    while (Date.now() < deadline && !stale() && this.#child === child) {
      if (await loopbackHealthCheck(port, this.#bearerToken, deadline - Date.now()) && Date.now() < deadline) {
        if (stale() || this.#child !== child) {
          if (this.#child === child) await this.#stopManagedProcess();
          return;
        }
        this.#running = true; this.#endpoint = `http://127.0.0.1:${port}`;
        return;
      }
      if (Date.now() < deadline) await new Promise((r) => setTimeout(r, Math.min(400, deadline - Date.now())));
    }
    if (stale()) return;
    if (this.#child !== child) throw new Error(`${engine} 启动后已退出，请检查本机日志`);
    await this.#stopManagedProcess();
    throw timeout();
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
