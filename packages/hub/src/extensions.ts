import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, ROOT_CONVERSATION_ID, type Harness, type JsonObject, type TaskId } from "@earendil-works/pi-durable";
import { redactSecrets, type ExtensionJob, type ExtensionOperationRequest, type ExtensionRecord, type ExtensionWorkspaceSnapshot } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { asRecord, compact } from "./core/validation.js";
import { assertAllowedKeys, cloneDoc as clone, isIdent, kset, matchCommandReceipt, own, parseUrlNoAuth, safeInt, sha256, vals } from "./capability-helpers.js";
import {
  BILLION_CONTEXT_ADAPTER_VERSION as AVER, BILLION_CONTEXT_KERNEL_VERSION as KVER,
  BILLION_CONTEXT_PACKAGE_SOURCE as SRC, ExtensionPackageError, inspectAvailableBillionContextPackage,
  installBillionContextPackage, loadAvailableBillionContextPackage, loadBillionContextPackage,
  removeBillionContextPackage, type ExtensionPackageInfo, type LoadedBillionContextPackage,
} from "./extension-packages.js";
import { readWebResponseText, serviceApiFetch } from "./web-content.js";

export * from "./extension-packages.js";

const FOLDER = "billion-context", NOT_INSTALLED = "请先安装 Billion Context。", BAD_REQ = "invalid_extension_request";
const BUILTIN_REPOS = kset("ranxianglei/billion-context ranxianglei/billion-context-pi ranxianglei/acp-kernel");
const BUILTIN_PKGS = kset("billion-context billion-context-pi acp-kernel");
const NPM_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const ROUTE_REASONS: Record<ExtensionSourceRoute, string> = {
  builtin: "已有受管适配包。",
  chord: "项目采用 Chord 插件入口，需要验证它使用的宿主 API 和权限。",
  mcp: "项目提供 MCP 接口，可参考官方 pi-mcp 接入，需要验证服务启动和工具权限。",
  "coding-agent": "项目使用 Coding Agent ExtensionAPI，需要核对兼容层支持的事件和恢复语义。",
  library: "项目是普通代码包，需要封装受管插件入口并验证生命周期。",
  unknown: "尚未从公开元数据确认可装载入口，需要进一步检查项目接口。",
};
const REQ_KEYS = kset("id operation expectedRevision commandId clientId");
const OP_STATUS = { install: "installing", enable: "starting", stop: "stopping", remove: "removing" } as const;
const ACTIVE = new Set<ExtensionJob["status"]>(["queued", "running"]);

export type ExtensionSourceRoute = "builtin" | "chord" | "mcp" | "coding-agent" | "library" | "unknown";
export interface ExtensionSourceAnalysis {
  sourceUrl: string; name: string; route: ExtensionSourceRoute; compatibility: "ready" | "needs_adapter";
  installable: boolean; extensionId?: string; version?: string; description?: string; license?: string; reasons: string[];
}
export class ExtensionSourceError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "ExtensionSourceError";
  }
}
export class ExtensionError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "ExtensionError";
  }
}

function srcErr(status: number, code: string, msg: string): never {
  throw new ExtensionSourceError(status, code, msg);
}
function invalidSrc(): never {
  srcErr(400, "invalid_extension_source", "请提供不含凭据的 GitHub 仓库或 npm 包链接。");
}
const boundStr = (v: unknown, lim = 1000) => (typeof v === "string" && v.trim() ? v.trim().slice(0, lim) : undefined);

function parseExtSource(raw: string): { kind: "github" | "npm"; url: string; name: string; owner?: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048 || /[\x00-\x20\x7f\\]/.test(raw.trim())) invalidSrc();
  const val = raw.trim();
  if (val.startsWith("npm:")) {
    const name = val.slice(4);
    return NPM_RE.test(name) ? { kind: "npm", name, url: `https://www.npmjs.com/package/${name}` } : invalidSrc();
  }
  const url = parseUrlNoAuth(val, invalidSrc, { httpsOnly: true, allowPort: false });
  const parts = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  if (url.hostname === "github.com" && parts.length >= 2 && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(parts[0]!) && /^[a-zA-Z0-9_.-]{1,150}$/.test(parts[1]!)) {
    const owner = parts[0]!, name = parts[1]!.replace(/\.git$/, "");
    if (!name || name === "." || name === ".." || (parts.length > 2 && parts[2] !== "tree" && parts[2] !== "blob")) invalidSrc();
    return { kind: "github", owner, name, url: `https://github.com/${owner}/${name}` };
  }
  if ((url.hostname === "npmjs.com" || url.hostname === "www.npmjs.com") && parts.shift() === "package") {
    const name = parts.join("/");
    if (NPM_RE.test(name)) return { kind: "npm", name, url: `https://www.npmjs.com/package/${name}` };
  }
  invalidSrc();
}

async function fetchMetaJson(url: string, opts: { signal?: AbortSignal; fetch?: typeof fetch }, optional = false) {
  const target = parseUrlNoAuth(url, invalidSrc, { httpsOnly: true, allowPort: false });
  if (target.hostname !== "api.github.com" && target.hostname !== "registry.npmjs.org") invalidSrc();
  const timeout = AbortSignal.timeout(20_000);
  const init: RequestInit = {
    method: "GET", signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    redirect: "error", credentials: "omit", headers: { Accept: "application/json", "User-Agent": "Kulo-Agent/0.3" },
  };
  const res = opts.fetch ? await opts.fetch(target, init) : await serviceApiFetch(target, init, { timeoutMs: 20_000, maxResponseBytes: 256_000 });
  if (res.status === 404 && optional && !res.redirected) {
    await res.body?.cancel();
    return undefined;
  }
  if (!res.ok || res.redirected) {
    await res.body?.cancel();
    srcErr(502, "extension_source_unavailable", "无法读取项目元数据，请检查来源或稍后重试。");
  }
  const text = await readWebResponseText(res, 256_000);
  const badMeta = (): never => srcErr(502, "extension_source_invalid", "项目元数据格式无效。");
  try {
    return asRecord(JSON.parse(text)) ?? badMeta();
  } catch (e) {
    if (e instanceof ExtensionSourceError) throw e;
    return badMeta();
  }
}

export async function analyzeExtensionSource(
  raw: string, opts: { signal?: AbortSignal; fetch?: typeof fetch; builtinVersion: string },
): Promise<ExtensionSourceAnalysis> {
  const src = parseExtSource(raw);
  if (src.kind === "github" ? BUILTIN_REPOS.has(`${src.owner}/${src.name}`.toLowerCase()) : BUILTIN_PKGS.has(src.name)) {
    return {
      sourceUrl: src.url, name: "Billion Context 上下文压缩", route: "builtin", compatibility: "ready",
      installable: true, extensionId: FOLDER, version: opts.builtinVersion,
      reasons: [
        "使用已验证的 Kulo 内置内核适配包，保留 Pi Durable 会话和压缩提交机制。",
        "出厂默认预装并保持关闭，可在“其他”中直接启用。",
      ],
    };
  }
  let manifest: Record<string, unknown> | undefined, meta: Record<string, unknown> | undefined;
  try {
    if (src.kind === "npm") {
      meta = manifest = await fetchMetaJson(`https://registry.npmjs.org/${encodeURIComponent(src.name)}/latest`, opts);
    } else {
      const repo = `https://api.github.com/repos/${src.owner}/${src.name}`;
      meta = await fetchMetaJson(repo, opts);
      const entry = await fetchMetaJson(`${repo}/contents/package.json`, opts, true);
      if (entry?.encoding === "base64" && typeof entry.content === "string") {
        try {
          manifest = asRecord(JSON.parse(Buffer.from(entry.content, "base64").toString("utf8")));
        } catch {
          srcErr(502, "extension_source_invalid", "项目 package.json 格式无效。");
        }
      }
    }
  } catch (e) {
    if (e instanceof ExtensionSourceError || opts.signal?.aborted) throw e;
    srcErr(502, "extension_source_unavailable", "项目分析未完成，请检查来源或稍后重试。");
  }
  const description = boundStr(manifest?.description ?? meta?.description);
  const deps = { ...asRecord(manifest?.dependencies), ...asRecord(manifest?.peerDependencies) };
  const route: ExtensionSourceRoute = !manifest
    ? (/\bmodel context protocol\b|\bmcp\s+server\b/i.test(description ?? "") ? "mcp" : "unknown")
    : asRecord(manifest.chord) ? "chord"
    : asRecord(manifest.pi)?.extensions !== undefined ? "coding-agent"
    : Object.keys(deps).some((k) => k.includes("modelcontextprotocol")) || /\bmcp\s+server\b/i.test(description ?? "") ? "mcp" : "library";
  return compact({
    sourceUrl: src.url, name: boundStr(manifest?.name ?? meta?.name, 160) ?? src.name,
    route, compatibility: "needs_adapter" as const, installable: false,
    version: boundStr(manifest?.version, 80), description,
    license: boundStr(manifest?.license ?? asRecord(meta?.license)?.spdx_id, 160),
    reasons: [
      ROUTE_REASONS[route], ...(meta?.archived === true ? ["上游仓库已归档，需要先评估维护来源。"] : []),
      "当前未登记已验证的 Kulo 适配包，不执行仓库脚本或安装。",
    ],
  });
}

interface StoredJob { view: ExtensionJob; fingerprint: string; expectedRevision: number }
interface ExtensionsState {
  revision: number; items: Record<string, ExtensionRecord>; jobs: Record<string, StoredJob>; removed?: Record<string, boolean>;
}
const initRec = (): ExtensionRecord => ({
  id: FOLDER, name: "Billion Context 上下文压缩", sourceUrl: SRC, packageName: "acp-kernel",
  availableVersion: KVER, adapterVersion: AVER, enabled: false, status: "not_installed", revision: 1, updatedAt: 0,
});
export const ExtensionsDoc = defineDoc<ExtensionsState & JsonObject>({
  kind: "kulo.extensions", version: 1, scope: "session",
  initial: () => ({ revision: 1, items: { [FOLDER]: initRec() }, jobs: {} }) as unknown as ExtensionsState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

function extFail(status: number, code: string, msg: string): never {
  throw new ExtensionError(status, code, msg);
}
const extIdent = (raw: unknown, label: string) => (isIdent(raw) ? raw : extFail(400, BAD_REQ, `${label}无效。`));
const pubErr = (e: unknown) => redactSecrets(
  e instanceof ExtensionError || e instanceof ExtensionPackageError ? e.message : "扩展操作未完成，请检查安装和上下文状态后重试。",
).slice(0, 600);

export interface ExtensionPackageInspectOptions { includeBundled?: boolean }
export interface ExtensionPackageExecutor {
  inspect(options?: ExtensionPackageInspectOptions): Promise<ExtensionPackageInfo | null>;
  install(signal: AbortSignal): Promise<ExtensionPackageInfo>;
  remove(): Promise<void>;
  load?(options?: ExtensionPackageInspectOptions): Promise<LoadedBillionContextPackage>;
}
export interface KuloExtensionsOptions {
  harness: Harness; operationTask: ReturnType<typeof createExtensionsExtension>["operationTask"];
  stateDir: string; compaction: { enable(): Promise<void>; stop(): Promise<void> };
  packages?: ExtensionPackageExecutor; onChange?: () => void; now?: () => number;
}
type TxArg = Parameters<Parameters<Harness["commit"]>[0]>[0];
const isAbortedTask = async (tx: TxArg, job: StoredJob) =>
  job.view.taskId !== undefined && Boolean((await tx.task(job.view.taskId as TaskId))?.abortRequested);
function bumpItem(doc: ExtensionsState, item: ExtensionRecord, patch: Partial<ExtensionRecord>, now: number) {
  Object.assign(item, patch, { revision: item.revision + 1, updatedAt: now });
  doc.revision++;
}

export class KuloExtensions {
  readonly #o: KuloExtensionsOptions;
  readonly #pkgs: ExtensionPackageExecutor;
  readonly #ctrls = new Map<string, AbortController>();
  readonly #runs = new Map<string, Promise<void>>();
  readonly #q = new SerialQueue();
  #closed = false;

  constructor(options: KuloExtensionsOptions) {
    this.#o = options;
    this.#pkgs = options.packages ?? {
      inspect: (o) => inspectAvailableBillionContextPackage(options.stateDir, o),
      install: (signal) => installBillionContextPackage({ stateDir: options.stateDir, signal }),
      remove: () => removeBillionContextPackage(options.stateDir),
      load: (o) => loadAvailableBillionContextPackage(options.stateDir, o),
    };
  }
  #now = () => this.#o.now?.() ?? Date.now();
  #snap = () => this.#o.harness.snapshot(ExtensionsDoc, BG);
  #commit = <T>(fn: (doc: ExtensionsState, tx: TxArg) => T | Promise<T>) =>
    this.#o.harness.commit(async (tx) => fn(await tx.doc(ExtensionsDoc), tx), BG);
  async #commitChanged<T>(fn: (doc: ExtensionsState, tx: TxArg) => T | Promise<T>): Promise<T> {
    const r = await this.#commit(fn);
    this.#o.onChange?.();
    return r;
  }

  async loadPackage(): Promise<LoadedBillionContextPackage | null> {
    const includeBundled = !own((await this.#snap())?.removed, FOLDER);
    if (!await this.#pkgs.inspect({ includeBundled })) return null;
    return this.#pkgs.load ? this.#pkgs.load({ includeBundled }) : loadBillionContextPackage(this.#o.stateDir);
  }
  async snapshot(_clientId?: string): Promise<ExtensionWorkspaceSnapshot> {
    const s = await this.#snap();
    return {
      revision: s?.revision ?? 1, items: clone(vals(s?.items ?? { [FOLDER]: initRec() })),
      jobs: clone(vals(s?.jobs).map((j) => j.view).sort((a, b) => a.createdAt - b.createdAt).slice(-40)),
    };
  }
  analyze(source: string) {
    return analyzeExtensionSource(source, { builtinVersion: KVER });
  }

  async initialize(): Promise<void> {
    await this.#commit(() => {});
    const state = (await this.#snap())!;
    const pending = vals(state.jobs).find((j) => ACTIVE.has(j.view.status));
    if (pending) {
      if (pending.view.operation === "stop" || pending.view.operation === "remove") await this.#o.compaction.stop();
      return;
    }
    try {
      const info = await this.#pkgs.inspect({ includeBundled: !own(state.removed, FOLDER) });
      if (state.items[FOLDER]!.enabled) {
        if (!info) extFail(409, "extension_package_missing", "已启用的上下文压缩包缺失，请重新安装。");
        await this.#o.compaction.enable();
      }
      await this.#commitChanged((doc) => {
        const item = doc.items[FOLDER]!;
        const next: ExtensionRecord = compact({
          ...clone(item), sourceUrl: info?.sourceUrl ?? SRC, installedVersion: info?.version,
          adapterVersion: info?.adapterVersion ?? AVER, enabled: Boolean(info && item.enabled),
          status: (info ? (item.enabled ? "running" : "stopped") : "not_installed") as ExtensionRecord["status"], error: undefined,
        });
        if (JSON.stringify({ ...item, updatedAt: 0 }) !== JSON.stringify({ ...next, updatedAt: 0 })) {
          doc.items[FOLDER] = next;
          bumpItem(doc, next, {}, this.#now());
        }
      });
    } catch (e) {
      await this.#o.compaction.stop();
      await this.#commitChanged((doc) => bumpItem(doc, doc.items[FOLDER]!, { enabled: false, status: "error", error: pubErr(e) }, this.#now()));
    }
  }

  async request(raw: ExtensionOperationRequest): Promise<ExtensionWorkspaceSnapshot> {
    assertAllowedKeys(raw, REQ_KEYS, () => extFail(400, BAD_REQ, "扩展操作字段无效。"));
    const id = extIdent(raw.id, "扩展"), commandId = extIdent(raw.commandId, "操作标识"), clientId = extIdent(raw.clientId ?? "settings-page", "客户端");
    if (id !== FOLDER) extFail(404, "extension_not_supported", "此项目尚未登记已验证的 Kulo 适配包，请先分析来源。");
    if (!(raw.operation in OP_STATUS) || !safeInt(raw.expectedRevision, 1)) extFail(400, BAD_REQ, "扩展操作或版本无效。");
    const fp = sha256(JSON.stringify([id, raw.operation, raw.expectedRevision, clientId]));
    await this.#q.run(async () => {
      if (this.#closed) extFail(409, "extension_manager_closed", "中枢正在关闭，请稍后重试。");
      await this.#commitChanged(async (doc, tx) => {
        if (matchCommandReceipt(doc.jobs, commandId, fp, () => extFail(409, "extension_command_conflict", "操作标识已经用于其他扩展操作。"))) return;
        const item = doc.items[id]!;
        if (item.revision !== raw.expectedRevision) extFail(409, "extension_revision_conflict", "扩展状态已更新，请刷新后重试。");
        if (vals(doc.jobs).some((j) => ACTIVE.has(j.view.status))) extFail(409, "extension_busy", "扩展正在处理另一项操作。");
        if (raw.operation === "enable" && !item.installedVersion) extFail(409, "extension_not_installed", NOT_INSTALLED);
        if (raw.operation === "install" && item.enabled) extFail(409, "extension_running", "请先停止扩展再安装。");
        const now = this.#now();
        delete item.error;
        bumpItem(doc, item, { status: OP_STATUS[raw.operation] }, now);
        doc.jobs[commandId] = {
          fingerprint: fp, expectedRevision: item.revision,
          view: { id: commandId, extensionId: id, clientId, operation: raw.operation, status: "queued", stage: "等待执行", createdAt: now, updatedAt: now },
        };
        doc.jobs[commandId]!.view.taskId = Number(await tx.createTask(this.#o.operationTask, { jobId: commandId }, {
          conversationId: ROOT_CONVERSATION_ID, ownership: { kind: "conversation" }, background: true,
        }));
      });
    });
    this.#o.harness.resume();
    return this.snapshot(clientId);
  }

  #stage = (id: string, stage: string) => this.#commitChanged((doc) => {
    const j = doc.jobs[id]!;
    if (!ACTIVE.has(j.view.status)) return;
    Object.assign(j.view, { status: "running", stage, updatedAt: this.#now() });
    doc.revision++;
  });

  #finishError = (jobId: string, status: "failed" | "cancelled", stage: string, errMsg: string, checkAbort: boolean) =>
    this.#commitChanged(async (doc, tx) => {
      const cur = own(doc.jobs, jobId);
      if (!cur || !ACTIVE.has(cur.view.status) || (checkAbort && await isAbortedTask(tx, cur))) return;
      const now = this.#now(), item = doc.items[cur.view.extensionId]!;
      Object.assign(cur.view, { status, stage, updatedAt: now, ...(status === "failed" ? { error: errMsg } : {}) });
      if (item.revision === cur.expectedRevision) {
        bumpItem(doc, item, { ...(status === "cancelled" && cur.view.operation !== "install" ? { enabled: false } : {}), status: "error", error: errMsg }, now);
      } else doc.revision++;
    });

  async execute(jobId: string, signal?: AbortSignal): Promise<void> {
    const existing = this.#runs.get(jobId);
    if (existing) return existing;
    const run = this.#execute(jobId, signal).finally(() => this.#runs.delete(jobId));
    this.#runs.set(jobId, run);
    return run;
  }

  async #execute(jobId: string, signal?: AbortSignal) {
    const snap = await this.#snap(), stored = own(snap?.jobs, jobId);
    if (!stored || !ACTIVE.has(stored.view.status)) return;
    const includeBundled = !own(snap?.removed, stored.view.extensionId), job = clone(stored);
    const ctrl = new AbortController(), op = job.view.operation;
    this.#ctrls.set(jobId, ctrl);
    const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    const step = async (s: string) => {
      await this.#stage(jobId, s);
      combined.throwIfAborted();
    };
    try {
      combined.throwIfAborted();
      let info: ExtensionPackageInfo | null = null;
      if (op === "install") {
        await step("安装并验证上下文压缩内核");
        info = await this.#pkgs.inspect({ includeBundled }) ?? await this.#pkgs.install(combined);
      } else if (op === "enable") {
        await this.#stage(jobId, "接入主会话压缩");
        info = await this.#pkgs.inspect({ includeBundled }) ?? extFail(409, "extension_not_installed", "上下文压缩包缺失，请重新安装。");
        combined.throwIfAborted();
        await this.#o.compaction.enable();
      } else {
        await step("保存上下文并停止扩展");
        await this.#o.compaction.stop();
        await this.#commitChanged((doc) => {
          const cur = doc.jobs[jobId]!, item = doc.items[job.view.extensionId]!;
          if (ACTIVE.has(cur.view.status) && item.revision === job.expectedRevision && item.enabled) {
            item.enabled = false;
            item.updatedAt = this.#now();
            doc.revision++;
          }
        });
        if (op === "remove") {
          await step("删除受管程序并保留会话历史");
          await this.#pkgs.remove();
        } else info = await this.#pkgs.inspect({ includeBundled });
      }
      combined.throwIfAborted();
      await this.#commitChanged(async (doc, tx) => {
        const cur = doc.jobs[jobId]!, item = doc.items[job.view.extensionId]!;
        if (!ACTIVE.has(cur.view.status) || await isAbortedTask(tx, cur)) return;
        if (item.revision !== job.expectedRevision) extFail(409, "extension_revision_conflict", "扩展状态已变化，操作结果未覆盖新设置。");
        if (op === "remove") {
          if (!doc.removed) doc.removed = {};
          doc.removed[job.view.extensionId] = true;
        } else if (op === "install" && doc.removed) delete doc.removed[job.view.extensionId];
        const enabled = op === "enable", now = this.#now();
        if (!info) delete item.installedVersion;
        delete item.error;
        bumpItem(doc, item, {
          enabled, status: info ? (enabled ? "running" : "stopped") : "not_installed",
          ...(info ? { installedVersion: info.version, adapterVersion: info.adapterVersion, sourceUrl: info.sourceUrl } : {}),
        }, now);
        Object.assign(cur.view, { status: "completed", stage: "已完成", updatedAt: now });
        delete cur.view.error;
      });
    } catch (e) {
      if (combined.aborted) throw e;
      const msg = pubErr(e);
      await this.#finishError(jobId, "failed", "未完成", msg, true);
      extFail(409, "extension_operation_failed", msg);
    } finally {
      this.#ctrls.delete(jobId);
    }
  }

  async cancel(jobId: string): Promise<void> {
    this.#ctrls.get(jobId)?.abort();
    await this.#runs.get(jobId)?.catch(() => {});
    const before = own((await this.#snap())?.jobs, jobId);
    if (!before || !ACTIVE.has(before.view.status)) return;
    if (before.view.operation !== "install") await this.#o.compaction.stop();
    await this.#finishError(jobId, "cancelled", "已取消", "操作已取消，请检查安装状态后重试。", false);
  }
  close(): void {
    this.#closed = true;
  }
}

export function createExtensionsExtension(get: () => KuloExtensions) {
  const operationTask = defineTask<{ jobId: string }, { phase: "run" }, null>({
    name: "kulo.extension-operation", version: 1, initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, rt, c) => {
        let outcome: { status: "completed"; result: null } | { status: "failed"; error: { message: string } } = { status: "completed", result: null };
        try {
          await get().execute(task.input.jobId, rt.signal);
        } catch (e) {
          rt.signal.throwIfAborted();
          outcome = { status: "failed", error: { message: pubErr(e) } };
        }
        await rt.commit(() => ({ status: "terminal", outcome }), c);
      },
    },
    abort: async (task, rt, c) => {
      await get().cancel(task.input.jobId);
      await rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c);
    },
  });
  return Object.assign(defineExtension({ name: "kulo-extensions", tasks: [operationTask] }), { operationTask });
}
