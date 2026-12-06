import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, ROOT_CONVERSATION_ID, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { CredentialStore } from "@earendil-works/pi-ai";
import type {
  HindsightMemoryConfig, HindsightProbeResult, HindsightServiceModel, KuloSettingsView,
  MemoryConnectionUpdateRequest, MemoryConnectionUpdateResult, MemoryServiceConnection,
  MemoryServiceJob, MemoryServicePrepareRequest, MemoryServiceSecretField,
  MemoryServiceSecretInput, MemoryServiceSnapshot,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { probeHindsightConnection, resolveHindsightSharedReadToken, resolveHindsightToken } from "./hindsight.js";
import {
  CTRL_RE, EMBEDDINGS_REMOTE_SPECS, HindsightServiceError, RERANKER_REMOTE_SPECS,
  originForHindsightEmbeddings, originForHindsightModel, originForHindsightReranker,
  parseHttpUrl, validateHindsightServicePayloads,
  type HindsightServiceCommand, type LocalHindsightStatus, type RemoteServiceProviderSpec,
} from "./hindsight-service.js";
import { KuloSettingsDoc, SettingsUpdateError, applySettingsBlockUpdate, type KuloDurableSettings } from "./settings.js";

type LocalStatus = Pick<LocalHindsightStatus, "installed" | "running" | "platform" | "deviceName" | "model" | "embeddings" | "reranker">
  & Partial<Pick<LocalHindsightStatus, "endpoint" | "version" | "dataDirectory" | "phase">>;
type LocalConnection = { endpoint: string; routerApiKey: string; workerApiKey: string; banks: { private: string; shared: string } };
export interface LocalMemoryExecutor {
  inspect(): Promise<LocalStatus>;
  deploy(input: HindsightServiceCommand): Promise<LocalConnection>;
  configure(input: HindsightServiceCommand): Promise<LocalConnection>;
  uninstall(input: { commandId: string; deleteData?: boolean; onProgress?: (stage: string) => void | Promise<void> }): Promise<LocalStatus>;
}

interface StoredJob {
  view: MemoryServiceJob; fingerprint: string; expectedRevision: number;
  credentialRefs: Partial<Record<MemoryServiceSecretField, string>>;
  uninstallEndpoint?: string | null; taskId?: number;
}
interface MemoryServiceState { jobs: Record<string, StoredJob>; inputs: Record<string, MemoryServiceSecretInput> }

export const MemoryServiceDoc = defineDoc<MemoryServiceState & JsonObject>({
  kind: "kulo.memory-service", version: 1, scope: "session",
  initial: () => ({ jobs: {}, inputs: {} }) as MemoryServiceState & JsonObject,
  checkpointWhen: (_v, _ops, i) => i.deltasSinceBase >= 32,
});

export class MemoryServiceError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "MemoryServiceError";
  }
}
function fail(status: number, code: string, msg: string): never { throw new MemoryServiceError(status, code, msg); }
function badReq(msg: string): never { fail(400, "invalid_memory_request", msg); }
function badConn(msg: string): never { fail(400, "invalid_memory_connection", msg); }
const cloneJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const own = <T>(m: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (m && Object.hasOwn(m, k) ? m[k] : undefined);
const ctx = BACKGROUND_CONTEXT;
const OPERATIONS = ["deploy", "configure", "connect", "disconnect", "uninstall", "check"] as const;
const SECRET_LABELS: Record<MemoryServiceSecretField, string> = {
  modelApiKey: "理解模型 API Key", embeddingsApiKey: "向量模型 API Key", rerankerApiKey: "重排模型 API Key",
  routerApiKey: "主脑记忆密钥", workerApiKey: "Worker 共享记忆密钥", sharedReadApiKey: "共享库只读密钥",
};
const OP_TITLES: Record<MemoryServicePrepareRequest["operation"], string> = {
  deploy: "在本机部署 Hindsight", configure: "配置本机 Hindsight", connect: "连接 Hindsight 服务",
  disconnect: "断开记忆连接", uninstall: "卸载本机 Hindsight", check: "检测记忆连接",
};
const BASE_DEFAULTS = {
  enabled: true, caCertPem: "", routerApiKeyEnv: "", workerApiKeyEnv: "",
  sharedReadApiKeyEnv: "", authFile: "", autoAttachTopLevelRouters: true,
} as const;
const modeSecretFields = (mode: MemoryServiceConnection["accessMode"]): MemoryServiceSecretField[] =>
  mode === "private-only" ? ["routerApiKey"]
  : mode === "scoped" ? ["routerApiKey", "workerApiKey", "sharedReadApiKey"] : ["routerApiKey", "workerApiKey"];

function assertKeys(raw: unknown, allowed: readonly string[], code: string, msg: string): Record<string, unknown> {
  if (!isRecord(raw) || Object.keys(raw).some((k) => !allowed.includes(k))) fail(400, code, msg);
  return raw;
}
function identifier(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(raw)) badReq(`${label}无效。`);
  return raw;
}
function endpoint(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 2048) fail(400, "invalid_memory_endpoint", "请输入有效的服务地址。");
  return parseHttpUrl(raw, (k) => fail(400, "invalid_memory_endpoint", k === "auth" ? "服务地址不能包含凭据、查询参数或片段。" : "请输入有效的服务地址。"));
}

const validators = validateHindsightServicePayloads({
  parseUrl: (raw) => endpoint(raw), parseId: identifier,
  makeError: (code, msg) => new MemoryServiceError(400, code, msg), strictKeys: true,
});

function parseConnection(raw: unknown, allowEmpty: boolean): MemoryServiceConnection {
  const v = assertKeys(raw, ["endpoint", "endpoints", "accessMode", "banks"], "invalid_memory_connection", isRecord(raw) ? "连接中不能包含密钥。" : "请输入记忆服务连接。");
  if (!["kulo", "scoped", "private-only"].includes(String(v.accessMode))) badConn("请选择接入方式。");
  if (v.endpoints !== undefined && (!Array.isArray(v.endpoints) || v.endpoints.length > 8)) badConn("备用地址最多 8 个。");
  const banks = isRecord(v.banks) ? v.banks : undefined;
  const priv = allowEmpty ? banks?.private : (banks?.private ?? "kulo-core");
  const shared = allowEmpty ? banks?.shared : (banks?.shared ?? "kulo-shared");
  const badStr = (s: unknown) => typeof s !== "string" || s.length > 2048 || CTRL_RE.test(s);
  if (allowEmpty) {
    if (!banks || Object.keys(banks).some((k) => k !== "private" && k !== "shared") || typeof priv !== "string" || typeof shared !== "string") badConn("请填写私有库与共享库名称。");
    if (badStr(v.endpoint)) badConn("记忆连接字段格式无效。");
  } else if (typeof priv !== "string" || typeof shared !== "string"
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(priv) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(shared)
    || priv.toLowerCase() === shared.toLowerCase()) {
    badConn("私有库与共享库名称必须有效且不同。");
  }
  const eps = (v.endpoints as unknown[] | undefined)?.map((u) => {
    if (badStr(u)) badConn("记忆连接字段格式无效。");
    return endpoint((u as string).trim());
  });
  const epStr = typeof v.endpoint === "string" ? v.endpoint.trim() : "";
  return {
    endpoint: allowEmpty && !epStr ? "" : endpoint(allowEmpty ? epStr : v.endpoint),
    accessMode: v.accessMode as MemoryServiceConnection["accessMode"],
    ...(eps !== undefined ? { endpoints: eps } : allowEmpty ? {} : { endpoints: [] }),
    banks: { private: priv as string, shared: shared as string },
  };
}

function secretOrigin(view: MemoryServiceJob, field: MemoryServiceSecretField): string {
  if (field === "modelApiKey") return originForHindsightModel(view.model!);
  if (field === "embeddingsApiKey") return originForHindsightEmbeddings(view.embeddings!);
  if (field === "rerankerApiKey") return originForHindsightReranker(view.reranker!);
  return new URL(view.connection!.endpoint).origin;
}

function setJobView(job: StoredJob, status: MemoryServiceJob["status"], stage: string, now: number, err?: string): void {
  Object.assign(job.view, { status, stage: stage.slice(0, 200), updatedAt: now });
  if (err === undefined) delete job.view.error;
  else job.view.error = err;
}
function rejectJob(state: MemoryServiceState, job: StoredJob, now: number): void {
  setJobView(job, "rejected", "已取消", now);
  for (const inp of Object.values(state.inputs)) if (inp.jobId === job.view.id && inp.status === "pending") inp.status = "cancelled";
}

export interface MemoryServiceOptions {
  harness: Harness;
  operationTask: ReturnType<typeof createMemoryServiceExtension>["operationTask"];
  local: LocalMemoryExecutor;
  credentials: CredentialStore;
  settings: () => KuloSettingsView;
  memory: () => HindsightMemoryConfig;
  applied: (settings: KuloDurableSettings) => Promise<void>;
  validateMemory?: (memory: HindsightMemoryConfig) => void;
  validateKuloModel?: (connectionId: string, modelId: string) => Promise<{ ok: boolean; error?: string }>;
  resolveModelCredential?: (model: HindsightServiceModel) => Promise<string | undefined>;
  resolveServiceCredential?: (connectionId: string, modelId: string, baseUrl: string) => Promise<string | undefined>;
  probe?: typeof probeHindsightConnection;
  now?: () => number;
}

export class KuloMemoryService {
  readonly #o: MemoryServiceOptions;
  readonly #q = new SerialQueue();

  constructor(options: MemoryServiceOptions) { this.#o = options; }
  #now = () => this.#o.now?.() ?? Date.now();
  #snapDoc = () => this.#o.harness.snapshot(MemoryServiceDoc, ctx);
  #commitDoc = <T>(fn: (doc: MemoryServiceState, tx: Tx) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(MemoryServiceDoc), tx), ctx);

  async #stored(id: string): Promise<StoredJob> {
    const val = own((await this.#snapDoc())?.jobs, id);
    if (!val) fail(404, "memory_job_not_found", "记忆配置操作不存在。");
    return cloneJson(val);
  }

  #assertReady(state: MemoryServiceState | undefined, expectedRev: number, actualRev: number | undefined, busyMsg = "记忆服务正在处理配置，请稍后重试。"): void {
    if (Object.values(state?.jobs ?? {}).some((j) => j.view.status === "running")) fail(409, "memory_service_busy", busyMsg);
    if (actualRev !== expectedRev) fail(409, "memory_revision_conflict", "记忆设置已更新，请刷新后重试。");
  }

  async #probeHealthy(cfg: HindsightMemoryConfig, fallbackMsg: string, opts?: { useDetail?: boolean; catchMsg?: string }): Promise<HindsightProbeResult> {
    let probe: HindsightProbeResult;
    try { probe = await (this.#o.probe ?? probeHindsightConnection)(cfg); }
    catch (err) {
      if (opts?.catchMsg) fail(409, "memory_probe_failed", opts.catchMsg);
      throw err;
    }
    if (!probe.healthy) fail(409, "memory_probe_failed", (opts?.useDetail ? probe.endpoints.find((e) => e.detail)?.detail : undefined) ?? fallbackMsg);
    return probe;
  }

  async #commitSettings(expectedRev: number, payload: unknown, validate = false): Promise<void> {
    const saved = await this.#o.harness.commit(async (tx) => {
      const s = await tx.doc(KuloSettingsDoc);
      applySettingsBlockUpdate(s, "memory", expectedRev, payload);
      if (validate) this.#o.validateMemory?.(s.memory);
      return cloneJson(s) as KuloDurableSettings;
    }, ctx);
    await this.#o.applied(saved);
  }

  #resolveRemoteCred<T extends { provider: string; model?: string; baseUrl?: string; connectionId?: string }>(
    item: T | undefined, specs: Partial<Record<string, RemoteServiceProviderSpec>>,
  ): Promise<string | undefined> {
    const spec = item ? specs[item.provider] : undefined;
    return item && spec && item.connectionId
      ? (this.#o.resolveServiceCredential?.(item.connectionId, item.model ?? "", item.baseUrl ?? spec.defaultUrl) ?? Promise.resolve(undefined))
      : Promise.resolve(undefined);
  }

  async snapshot(clientId?: string): Promise<MemoryServiceSnapshot> {
    if (clientId) identifier(clientId, "客户端");
    const [local, doc] = await Promise.all([this.#o.local.inspect(), this.#snapDoc()]);
    const settings = this.#o.settings();
    return compact({
      revision: settings.blocks.memory.revision,
      deviceName: local.deviceName, platform: local.platform, installed: local.installed, running: local.running,
      endpoint: local.endpoint || undefined, version: local.version || undefined,
      model: local.model ? validators.model(local.model) : undefined,
      embeddings: local.embeddings ? validators.embeddings(local.embeddings) : undefined,
      reranker: local.reranker ? validators.reranker(local.reranker) : undefined,
      dataDirectory: local.dataDirectory || undefined, phase: local.phase || undefined,
      connection: cloneJson(settings.blocks.memory.value),
      jobs: clientId
        ? Object.values(doc?.jobs ?? {}).filter((j) => j.view.clientId === clientId)
            .map((j) => cloneJson(j.view)).sort((a, b) => a.createdAt - b.createdAt).slice(-30)
        : [],
      inputs: clientId
        ? Object.values(doc?.inputs ?? {}).filter((i) => i.clientId === clientId)
            .map((i) => ({ ...cloneJson(i), status: i.status === "pending" && i.expiresAt <= this.#now() ? ("expired" as const) : i.status }))
            .slice(-40)
        : [],
    });
  }

  async updateConnection(raw: MemoryConnectionUpdateRequest, probeOnly = false): Promise<MemoryConnectionUpdateResult> {
    if (typeof probeOnly !== "boolean") badReq("连接检查选项无效。");
    assertKeys(raw, [
      "expectedRevision", "enabled", "connection", "routerApiKey", "workerApiKey", "sharedReadApiKey",
      "clearRouterApiKey", "clearWorkerApiKey", "clearSharedReadApiKey", "caCertPem",
    ], "invalid_memory_request", "记忆连接设置无效。");
    if (!Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 1 || typeof raw.enabled !== "boolean") badReq("记忆连接设置无效。");
    for (const k of ["routerApiKey", "workerApiKey", "sharedReadApiKey", "caCertPem"] as const) {
      if (raw[k] !== undefined && (typeof raw[k] !== "string" || raw[k]!.length > (k === "caCertPem" ? 131_072 : 8192))) badReq("记忆连接字段格式无效。");
    }
    for (const k of ["clearRouterApiKey", "clearWorkerApiKey", "clearSharedReadApiKey"] as const) {
      if (raw[k] !== undefined && typeof raw[k] !== "boolean") badReq("清除凭据选项无效。");
    }
    const conn = parseConnection(raw.connection, true);
    try {
      return await this.#q.run(async () => {
        const [state, current] = await Promise.all([this.#snapDoc(), this.#o.harness.snapshot(KuloSettingsDoc, ctx)]);
        this.#assertReady(state, raw.expectedRevision, current?.revisions.memory);
        const copy = cloneJson(current!) as KuloDurableSettings;
        const { routerApiKey: _r, workerApiKey: _w, sharedReadApiKey: _sr, ...prev } = copy.memory;
        const clears = conn.accessMode === "private-only" ? { clearWorkerApiKey: true, clearSharedReadApiKey: true }
          : conn.accessMode === "kulo" ? { clearSharedReadApiKey: true } : {};
        const payload = {
          ...prev, ...conn, endpoints: conn.endpoints ?? prev.endpoints, enabled: raw.enabled,
          ...compact({
            caCertPem: raw.caCertPem, routerApiKey: raw.routerApiKey, workerApiKey: raw.workerApiKey,
            sharedReadApiKey: raw.sharedReadApiKey, clearRouterApiKey: raw.clearRouterApiKey,
            clearWorkerApiKey: raw.clearWorkerApiKey, clearSharedReadApiKey: raw.clearSharedReadApiKey,
          }),
          ...clears,
        };
        applySettingsBlockUpdate(copy, "memory", raw.expectedRevision, payload);
        const checking = probeOnly ? { ...copy.memory, enabled: true } : copy.memory;
        this.#o.validateMemory?.(checking);
        const probe = probeOnly || raw.enabled
          ? await this.#probeHealthy(checking, "连接未通过检查，原设置已保留。", { catchMsg: "连接检查未完成，原设置已保留。" }) : undefined;
        if (!probeOnly) await this.#commitSettings(raw.expectedRevision, payload, true);
        return compact({ settings: cloneJson(this.#o.settings()), service: await this.snapshot(), probe });
      });
    } catch (err) {
      if (err instanceof MemoryServiceError) throw err;
      if (err instanceof SettingsUpdateError) {
        throw new MemoryServiceError(err.status, err.status === 409 ? "memory_revision_conflict" : "invalid_memory_connection", err.message);
      }
      fail(500, "memory_connection_failed", "连接配置未完成，请刷新后重试。");
    }
  }

  async #updateMemoryFlag(field: "enabled" | "knowledgeGuidanceEnabled", value: boolean, expectedRev: number, invalidMsg: string, probeTrue: boolean): Promise<MemoryServiceSnapshot> {
    if (typeof value !== "boolean" || !Number.isSafeInteger(expectedRev)) badReq(invalidMsg);
    await this.#q.run(async () => {
      this.#assertReady(await this.#snapDoc(), expectedRev, this.#o.settings().blocks.memory.revision);
      const candidate = { ...this.#o.memory(), [field]: value };
      this.#o.validateMemory?.(candidate);
      if (probeTrue && value) await this.#probeHealthy(candidate, "连接未通过检查，未启用长期记忆。");
      await this.#commitSettings(expectedRev, candidate);
    });
    return this.snapshot();
  }

  setEnabled = (enabled: boolean, expectedRevision: number) =>
    this.#updateMemoryFlag("enabled", enabled, expectedRevision, "启用设置无效。", true);
  setKnowledgeGuidanceEnabled = (enabled: boolean, expectedRevision: number) =>
    this.#updateMemoryFlag("knowledgeGuidanceEnabled", enabled, expectedRevision, "知识整理指引设置无效。", false);

  async prepare(raw: MemoryServicePrepareRequest): Promise<MemoryServiceSnapshot> {
    assertKeys(raw, [
      "commandId", "clientId", "expectedRevision", "operation", "model", "embeddings", "reranker", "connection", "deleteData",
    ], "invalid_memory_request", "配置请求无效，凭据请使用保密输入。");
    const id = identifier(raw.commandId, "操作标识"), clientId = identifier(raw.clientId, "客户端");
    if (!OPERATIONS.includes(raw.operation) || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 1
      || (raw.deleteData !== undefined && typeof raw.deleteData !== "boolean")) badReq("配置请求无效。");
    const norm = compact({
      operation: raw.operation, clientId, expectedRevision: raw.expectedRevision,
      model: raw.model ? validators.model(raw.model) : undefined,
      embeddings: raw.embeddings ? validators.embeddings(raw.embeddings) : undefined,
      reranker: raw.reranker ? validators.reranker(raw.reranker) : undefined,
      connection: raw.connection ? parseConnection(raw.connection, false) : undefined,
      deleteData: raw.deleteData,
    });
    const fingerprint = createHash("sha256").update(JSON.stringify(norm)).digest("hex");
    const superseded: StoredJob[] = [];

    await this.#q.run(async () => {
      const state = await this.#snapDoc(), prior = own(state?.jobs, id);
      if (prior) {
        if (prior.fingerprint !== fingerprint || prior.view.clientId !== clientId) fail(409, "memory_command_conflict", "操作标识已经用于其他配置。");
        return;
      }
      this.#assertReady(state, raw.expectedRevision, this.#o.settings().blocks.memory.revision, "记忆服务正在处理另一项操作。");
      const local = await this.#o.local.inspect(), isCfg = raw.operation === "configure";
      if ((isCfg && !local.installed) || (raw.operation === "uninstall" && !local.installed && !(local.phase && local.phase !== "absent"))) {
        fail(409, "memory_not_managed", isCfg && local.phase === "failed" ? "上次本机部署未完成，请重新部署 Hindsight。" : "未发现由 Kulo 管理的本机安装。");
      }

      const model = norm.model ?? (isCfg && local.model ? validators.model(local.model) : undefined);
      const embeddings = norm.embeddings ?? (isCfg && local.embeddings ? validators.embeddings(local.embeddings) : undefined);
      const reranker = norm.reranker ?? (isCfg && local.reranker ? validators.reranker(local.reranker) : undefined);
      if ((raw.operation === "deploy" || isCfg) && !model) fail(400, "invalid_memory_model", "请先选择记忆理解模型。");
      if (raw.operation === "connect" && !norm.connection) badConn("请输入记忆服务连接。");

      const required: MemoryServiceSecretField[] = [];
      const sameOrigin = <T extends { provider: string }>(a: T | undefined, b: T | undefined, fn: (v: T) => string) =>
        Boolean(isCfg && a && b && a.provider === b.provider && fn(a) === fn(b));
      if (model) {
        if (model.provider === "kulo") {
          const check = await this.#o.validateKuloModel?.(model.connectionId!, model.model);
          if (check && !check.ok) fail(409, "memory_model_unavailable", check.error || "所选 Kulo 模型连接尚未就绪，请先在「模型」设置完成配置。");
        } else if (model.provider !== "ollama" && !(model.connectionId && await this.#o.resolveModelCredential?.(model))
          && !sameOrigin(local.model, model, originForHindsightModel)) required.push("modelApiKey");
      }
      for (const [field, cur, prev, specs, orig] of [
        ["embeddingsApiKey", embeddings, local.embeddings, EMBEDDINGS_REMOTE_SPECS, originForHindsightEmbeddings],
        ["rerankerApiKey", reranker, local.reranker, RERANKER_REMOTE_SPECS, originForHindsightReranker],
      ] as const) {
        if (cur && specs[cur.provider as never] && !(await this.#resolveRemoteCred(cur, specs)) && !sameOrigin(prev as any, cur as any, orig as any)) {
          required.push(field);
        }
      }
      if (norm.connection) {
        for (const f of modeSecretFields(norm.connection.accessMode)) if (!this.#existingSecret(f, norm.connection)) required.push(f);
      }

      const changes = [
        local.deviceName,
        ...(model ? [
          `理解模型：${model.provider === "kulo" ? model.connectionId : model.provider} / ${model.model}`,
          model.provider === "ollama" ? "本机存储与本地模型" : "本机存储 · 记忆材料发送至所选模型服务",
        ] : []),
        ...(embeddings ? [`向量模型：${embeddings.provider}${embeddings.model ? ` / ${embeddings.model}` : ""}`] : []),
        ...(reranker ? [`重排模型：${reranker.provider === "rrf" ? "关闭重排（RRF）" : `${reranker.provider}${reranker.model ? ` / ${reranker.model}` : ""}`}`] : []),
        ...(norm.connection ? [
          norm.connection.endpoint,
          norm.connection.accessMode === "private-only" ? "仅主脑私有记忆，Worker 共享记忆关闭" : "验证主脑与 Worker 权限后启用",
        ] : []),
        ...(raw.operation === "deploy" ? ["安装服务、准备检索模型并设置自动启动", "小样本验证后保存并启用"] : []),
        ...(raw.operation === "uninstall" ? [raw.deleteData ? "同时删除此安装的记忆数据" : "保留记忆数据"] : []),
      ];
      const now = this.#now();
      const view: MemoryServiceJob = compact({
        id, clientId, operation: raw.operation,
        status: required.length ? ("awaiting-input" as const) : ("awaiting-confirmation" as const),
        stage: required.length ? "等待保密输入" : "等待确认",
        title: OP_TITLES[raw.operation], changes, deviceName: local.deviceName, createdAt: now, updatedAt: now,
        model, embeddings, reranker, connection: norm.connection, deleteData: raw.deleteData,
      });

      await this.#commitDoc((doc) => {
        for (const ex of Object.values(doc.jobs)) {
          if (ex.view.clientId === clientId && ex.view.id !== id && ["awaiting-input", "awaiting-confirmation", "failed"].includes(ex.view.status)) {
            superseded.push(cloneJson(ex));
            rejectJob(doc, ex, now);
          }
        }
        doc.jobs[id] = { view, fingerprint, expectedRevision: raw.expectedRevision, credentialRefs: {} };
        for (const field of required) {
          const inputId = `memory-input-${randomUUID()}`;
          doc.inputs[inputId] = { id: inputId, jobId: id, clientId, field, label: SECRET_LABELS[field], status: "pending", expiresAt: now + 900_000 };
        }
      });
    });
    for (const old of superseded) await this.#cleanup(old);
    if (raw.operation === "check") await this.decide(id, clientId, "confirm");
    return this.snapshot(clientId);
  }

  #existingSecret(field: MemoryServiceSecretField, conn: MemoryServiceConnection): string | undefined {
    const cur = this.#o.memory(), origs = (arr: string[]) => JSON.stringify(arr.map((u) => new URL(u).origin).sort());
    if (origs([conn.endpoint, ...(conn.endpoints ?? [])]) !== origs([cur.endpoint, ...cur.endpoints])) return undefined;
    if (field === "routerApiKey") return resolveHindsightToken(cur, "router");
    if (field === "workerApiKey") return resolveHindsightToken(cur, "worker");
    return field === "sharedReadApiKey" ? resolveHindsightSharedReadToken(cur) : undefined;
  }

  async submitInput(idRaw: string, clientRaw: string, values: { secret?: string; cancel?: boolean }): Promise<MemoryServiceSnapshot> {
    const id = identifier(idRaw, "输入请求"), clientId = identifier(clientRaw, "客户端");
    assertKeys(values, ["secret", "cancel"], "invalid_memory_input", "保密输入无效。");
    if (values.cancel !== undefined && typeof values.cancel !== "boolean") fail(400, "invalid_memory_input", "保密输入无效。");
    let cancelledJob: StoredJob | undefined;
    await this.#q.run(async () => {
      const req = own((await this.#snapDoc())?.inputs, id);
      if (!req || req.clientId !== clientId) fail(403, "memory_input_forbidden", "无法使用此保密输入。");
      if (req.status === "completed") return;
      if (req.status !== "pending" || req.expiresAt <= this.#now()) fail(409, "memory_input_expired", "保密输入已过期，请重新发起配置。");
      const job = await this.#stored(req.jobId);
      if (job.view.status !== "awaiting-input" || job.expectedRevision !== this.#o.settings().blocks.memory.revision) {
        fail(409, "memory_input_stale", "配置已更新，请重新发起保密输入。");
      }
      if (values.cancel) {
        cancelledJob = job;
        await this.#commitDoc((doc) => rejectJob(doc, doc.jobs[req.jobId]!, this.#now()));
        return;
      }
      const trimmed = typeof values.secret === "string" ? values.secret.trim() : "";
      if (!trimmed || values.secret!.length > 8192 || /[\x00-\x20\x7f]/.test(trimmed)) fail(400, "invalid_memory_secret", "请输入有效的密钥。");
      if (!["modelApiKey", "embeddingsApiKey", "rerankerApiKey"].includes(req.field) && trimmed.length < 32) {
        fail(400, "invalid_memory_secret", "记忆密钥至少 32 位。");
      }
      const ref = `memory-service:${job.view.id}:${req.field}`;
      await this.#o.credentials.modify(ref, async () => ({
        type: "api_key", key: trimmed, env: { KULO_MEMORY_ORIGIN: secretOrigin(job.view, req.field) },
      }));
      await this.#commitDoc((doc) => {
        doc.jobs[req.jobId]!.credentialRefs[req.field] = ref;
        doc.inputs[id]!.status = "completed";
        if (!Object.values(doc.inputs).some((v) => v.jobId === req.jobId && v.status === "pending")) {
          doc.jobs[req.jobId]!.view.status = "awaiting-confirmation";
          doc.jobs[req.jobId]!.view.stage = "等待确认";
        }
      });
    });
    if (cancelledJob) await this.#cleanup(cancelledJob);
    return this.snapshot(clientId);
  }

  async decide(idRaw: string, clientRaw: string, decision: "confirm" | "reject"): Promise<MemoryServiceSnapshot> {
    const id = identifier(idRaw, "操作标识"), clientId = identifier(clientRaw, "客户端");
    if (decision !== "confirm" && decision !== "reject") fail(400, "invalid_memory_decision", "操作决定无效。");
    let rejectedJob: StoredJob | undefined;
    await this.#q.run(async () => {
      const current = await this.#stored(id);
      if (current.view.clientId !== clientId) fail(403, "memory_job_forbidden", "请在发起操作的窗口确认。");
      if (["running", "succeeded", "rejected"].includes(current.view.status)) return;
      if (decision === "confirm" && current.view.status !== "awaiting-confirmation" && current.view.status !== "failed") {
        fail(409, "memory_not_confirmable", "请先完成配置输入。");
      }
      await this.#commitDoc(async (state, tx) => {
        const job = state.jobs[id]!;
        if (decision === "reject") {
          rejectJob(state, job, this.#now());
          return;
        }
        if ((await tx.doc(KuloSettingsDoc)).revisions.memory !== job.expectedRevision) fail(409, "memory_revision_conflict", "记忆设置已更新，请重新准备配置。");
        if (Object.values(state.jobs).some((o) => o.view.id !== id && o.view.status === "running")) fail(409, "memory_service_busy", "记忆服务正在处理另一项操作。");
        setJobView(job, "running", "准备执行", this.#now());
        job.taskId = Number(await tx.createTask(this.#o.operationTask, { jobId: id }, { conversationId: ROOT_CONVERSATION_ID, ownership: { kind: "conversation" }, background: true }));
      });
      if (decision === "reject") rejectedJob = current;
    });
    if (rejectedJob) await this.#cleanup(rejectedJob);
    this.#o.harness.resume();
    return this.snapshot(clientId);
  }

  async #secret(job: StoredJob, field: MemoryServiceSecretField): Promise<string | undefined> {
    const ref = job.credentialRefs[field];
    if (ref) {
      const cred = await this.#o.credentials.read(ref);
      if (cred?.type !== "api_key" || cred.env?.KULO_MEMORY_ORIGIN !== secretOrigin(job.view, field)) {
        fail(409, "memory_credential_stale", "凭据与当前服务不匹配，请重新配置。");
      }
      return cred.key;
    }
    if (field === "modelApiKey") return job.view.model && job.view.model.provider !== "kulo" && job.view.model.connectionId ? this.#o.resolveModelCredential?.(job.view.model) : undefined;
    if (field === "embeddingsApiKey") return this.#resolveRemoteCred(job.view.embeddings, EMBEDDINGS_REMOTE_SPECS);
    if (field === "rerankerApiKey") return this.#resolveRemoteCred(job.view.reranker, RERANKER_REMOTE_SPECS);
    return job.view.connection ? this.#existingSecret(field, job.view.connection) : undefined;
  }

  #stage = (id: string, stage: string) =>
    this.#commitDoc((doc) => setJobView(doc.jobs[id]!, doc.jobs[id]!.view.status, stage, this.#now()));

  async #finish(job: StoredJob, config?: HindsightMemoryConfig, probe?: MemoryServiceJob["probe"]): Promise<void> {
    if (config) this.#o.validateMemory?.(config);
    const saved = await this.#commitDoc(async (doc, tx) => {
      const cur = doc.jobs[job.view.id]!;
      if (cur.view.status === "succeeded") return undefined;
      const settings = await tx.doc(KuloSettingsDoc);
      if (config) {
        applySettingsBlockUpdate(settings, "memory", cur.expectedRevision, {
          ...config,
          ...(config.routerApiKeyDisabled ? { clearRouterApiKey: true } : {}),
          ...(config.workerApiKeyDisabled ? { clearWorkerApiKey: true } : {}),
          ...(config.sharedReadApiKeyDisabled ? { clearSharedReadApiKey: true } : {}),
        });
      }
      setJobView(cur, "succeeded", "已完成", this.#now());
      if (probe) cur.view.probe = cloneJson(probe);
      return config ? (cloneJson(settings) as KuloDurableSettings) : undefined;
    });
    if (saved) await this.#o.applied(saved);
    await this.#cleanup(job);
  }

  async #cleanup(job: StoredJob): Promise<void> {
    for (const ref of Object.values(job.credentialRefs)) if (ref) await this.#o.credentials.delete(ref);
  }

  #disconnectedConfig(): HindsightMemoryConfig {
    const { routerApiKey: _r, workerApiKey: _w, sharedReadApiKey: _s, ...rest } = this.#o.memory();
    return { ...rest, enabled: false, routerApiKeyDisabled: true, workerApiKeyDisabled: true, sharedReadApiKeyDisabled: true };
  }

  async execute(id: string): Promise<void> {
    const job = await this.#stored(id);
    if (job.view.status !== "running") return;
    try {
      const settings = await this.#o.harness.snapshot(KuloSettingsDoc, ctx);
      if (settings?.revisions.memory !== job.expectedRevision) fail(409, "memory_revision_conflict", "记忆设置已变化，未切换连接。");
      const onProgress = (stage: string) => this.#stage(id, stage), op = job.view.operation;
      if (op === "check" || op === "disconnect") {
        await (op === "check"
          ? this.#stage(id, "检测连接与权限").then(async () =>
              this.#finish(job, undefined, await this.#probeHealthy({ ...this.#o.memory(), enabled: true }, "记忆连接未通过检查。", { useDetail: true })))
          : this.#finish(job, this.#disconnectedConfig()));
        return;
      }
      if (op === "uninstall") {
        const local = job.uninstallEndpoint === undefined ? await this.#o.local.inspect() : undefined;
        const removal = await this.#commitDoc(async (doc, tx) => {
          const s = await tx.doc(KuloSettingsDoc), cur = doc.jobs[id]!;
          if (s.revisions.memory !== cur.expectedRevision) fail(409, "memory_revision_conflict", "记忆设置已变化，未切换连接。");
          if (cur.uninstallEndpoint === undefined) cur.uninstallEndpoint = local?.endpoint === s.memory.endpoint ? s.memory.endpoint : null;
          const affects = cur.uninstallEndpoint === s.memory.endpoint, paused = affects && s.memory.enabled;
          if (paused) applySettingsBlockUpdate(s, "memory", cur.expectedRevision, { ...s.memory, enabled: false });
          cur.expectedRevision = s.revisions.memory;
          return { affects, paused, settings: cloneJson(s) as KuloDurableSettings };
        });
        if (removal.paused) await this.#o.applied(removal.settings);
        await this.#o.local.uninstall({ commandId: id, deleteData: job.view.deleteData, onProgress });
        await this.#finish(job, removal.affects ? this.#disconnectedConfig() : undefined);
        return;
      }

      const candidate: HindsightMemoryConfig = op === "connect"
        ? {
            ...BASE_DEFAULTS, endpoint: job.view.connection!.endpoint, endpoints: job.view.connection!.endpoints ?? [],
            accessMode: job.view.connection!.accessMode, banks: job.view.connection!.banks,
            routerApiKey: await this.#secret(job, "routerApiKey"),
            ...(job.view.connection!.accessMode !== "private-only" ? { workerApiKey: await this.#secret(job, "workerApiKey") } : { workerApiKeyDisabled: true }),
            ...(job.view.connection!.accessMode === "scoped" ? { sharedReadApiKey: await this.#secret(job, "sharedReadApiKey") } : { sharedReadApiKeyDisabled: true }),
          }
        : await (async () => {
            const input: HindsightServiceCommand = compact({
              commandId: id, model: job.view.model!, embeddings: job.view.embeddings, reranker: job.view.reranker,
              apiKey: await this.#secret(job, "modelApiKey"), embeddingsApiKey: await this.#secret(job, "embeddingsApiKey"),
              rerankerApiKey: await this.#secret(job, "rerankerApiKey"), onProgress,
            });
            const local = op === "deploy" ? await this.#o.local.deploy(input) : await this.#o.local.configure(input);
            return {
              ...BASE_DEFAULTS, endpoint: local.endpoint, endpoints: [], accessMode: "kulo" as const, banks: local.banks,
              routerApiKey: local.routerApiKey, workerApiKey: local.workerApiKey, sharedReadApiKeyDisabled: true,
            };
          })();
      await this.#stage(id, "验证连接与权限");
      this.#o.validateMemory?.(candidate);
      await this.#finish(job, candidate, await this.#probeHealthy(candidate, "连接或权限验证失败，原设置已保留。", { useDetail: true }));
    } catch (err) {
      await this.#commitDoc((doc) => {
        const val = doc.jobs[id]!;
        if (val.view.status === "succeeded") return;
        setJobView(
          val, "failed", "未完成", this.#now(),
          err instanceof MemoryServiceError || err instanceof HindsightServiceError ? err.message : "服务操作未完成，请检查本机服务后重试。",
        );
      });
    }
  }
}

export function createMemoryServiceExtension(get: () => KuloMemoryService) {
  const operationTask = defineTask<{ jobId: string }, { phase: "run" }, null>({
    name: "kulo.memory-service-operation", version: 1, initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, runtime, context) => {
        await get().execute(task.input.jobId);
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      },
    },
    abort: async (_t, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
  return Object.assign(defineExtension({ name: "kulo-memory-service", tasks: [operationTask] }), { operationTask });
}
