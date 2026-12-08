/** Pi-Durable Tool Bindings for Hindsight Dual-Bank Memory, Built-in Memory, and Memory Setup. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTool, section, type Harness } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, type Properties } from "@earendil-works/pi-schema";
import type {
  BuiltinMemoryCategory, BuiltinMemoryScopeKind, HindsightMemoryConfig, MemoryBank,
  MemoryServiceJob, MemoryServicePrepareRequest, MemoryServiceSnapshot, ProviderCatalogItem,
} from "@kulo/protocol";
import type { BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import {
  defineJsonTool, jsonToolResult, optBool, optEnum, optNum, optStr, optStrArr,
  reqStr, strEnum, toolErrorResult, toolObj,
} from "./core/tool-helpers.js";
import { compact, isRecord } from "./core/validation.js";
import { executeHindsightTool, type MemoryCallerContext, type OfficialHindsightToolName } from "./hindsight.js";
import { findHostExecutable } from "./host-path.js";
import { findMatchingForgottenTerm, type ForgottenTermEntry, type MemoryForgetOutcome } from "./personality.js";
import type { KuloMemoryService } from "./memory-service.js";
import { MEMORY_SETUP_GUIDE } from "./prompts/surfaces.js";
import { SettingsAssistantDoc, type SettingsAssistant } from "./settings-assistant.js";
import { isActiveSettingsConversation, isMainOrchestratorApi, isMainOrchestratorConversation, type SettingsAssistantState } from "./settings-doc.js";
import { KuloStateDoc, resolveTicketExecutionScope, type KuloDurableState } from "./state.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

type ToolExecApi = Parameters<Parameters<typeof defineTool>[0]["execute"]>[1];
type ToolExecCtx = Parameters<Parameters<typeof defineTool>[0]["execute"]>[2];

export function memoryCallerFromState(
  state: Readonly<KuloDurableState> | undefined, conversationId: unknown,
  sourceId?: string, settingsDoc?: Readonly<SettingsAssistantState> | undefined,
): MemoryCallerContext {
  if (isMainOrchestratorConversation(conversationId, state, settingsDoc)) {
    const topicId = state?.conversationToTopic?.[String(conversationId)];
    return compact({
      role: "router" as const,
      conversationId: topicId === "root" ? "root" : String(conversationId),
      projectId: (topicId ? state?.topics?.[topicId]?.projectId : undefined) || undefined,
      sourceId: sourceId || undefined,
      isValidTicket: (ticketId: string) => Boolean(state?.tickets[ticketId]),
    });
  }
  const scope = resolveTicketExecutionScope(state, conversationId);
  return compact({
    role: "worker" as const, conversationId: String(conversationId), sourceId: sourceId || undefined,
    ticketId: scope?.ticket.status === "running" ? scope.ticket.id : undefined,
    runEpoch: scope?.ticket.status === "running" ? scope.ticket.runEpoch : undefined,
    projectId: scope?.ticket.projectId || undefined, workerRole: scope?.role || undefined,
  });
}

async function resolveCaller(api: ToolExecApi, context: ToolExecCtx): Promise<MemoryCallerContext> {
  const [state, settings] = await Promise.all([api.snapshot(KuloStateDoc, context), api.snapshot(SettingsAssistantDoc, context)]);
  return memoryCallerFromState(state, api.conversationId, api.callId, settings);
}

const hasUnassignedTag = (v: unknown): boolean => isRecord(v) && Array.isArray(v.tags) && v.tags.includes("project:unassigned");

function filterLegacyUnassignedSharedPayload(toolName: OfficialHindsightToolName, rawText: string): { isError?: boolean; text: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { return { text: rawText }; }
  if (!isRecord(parsed)) return { text: rawText };
  const key = toolName === "hindsight_recall" ? "results" : toolName === "hindsight_list_mental_models" ? "items" : "";
  if (key && Array.isArray(parsed[key])) {
    const filtered = parsed[key].filter((i) => !hasUnassignedTag(i));
    return filtered.length === parsed[key].length ? { text: rawText }
      : { text: JSON.stringify({ ...parsed, [key]: filtered }, null, key === "items" ? 2 : undefined) };
  }
  if (["hindsight_get_page", "hindsight_read_knowledge_page", "hindsight_get_mental_model"].includes(toolName) && hasUnassignedTag(parsed)) {
    return { isError: true, text: "已跳过历史未分组共享记忆条目。" };
  }
  return { text: rawText };
}

type HindsightSpecRow = readonly [
  name: OfficialHindsightToolName,
  description: string,
  params?: Properties,
  opts?: { eager?: boolean; mut?: boolean; maxBytes?: number; maxLines?: number; followUp?: readonly string[]; forcePrivate?: boolean },
];

const SHARED_UNBOUND_MSG = "当前为未分组对话，未绑定项目；如需跨项目检索共享记忆，请传入 scope='global'。";
const bankParamFor = (b: MemoryBank) => optEnum(b === "shared" ? (["shared"] as const) : (["private", "shared"] as const));
const catchErr = (fb: string) => (e: unknown) => toolErrorResult(e instanceof Error ? e.message : fb);
const BUDGET = optEnum(["low", "mid", "high"] as const);
const PAGE_ID = { page_id: reqStr() };

const SHARED_HINDSIGHT_SPECS: readonly HindsightSpecRow[] = [
  ["hindsight_retain", "Save facts/decisions to Hindsight (no secrets).",
    { content: reqStr(), title: optStr(), document_id: optStr(), tags: optStrArr() },
    { eager: true, maxBytes: 4_000, maxLines: 80, followUp: ["hindsight_get_operation"] }],
  ["hindsight_recall", "Recall historical facts from Hindsight.",
    {
      query: reqStr(), scope: optEnum(["global", "project", "ticket", "session"] as const),
      ticket_id: optStr(), budget: BUDGET, max_tokens: optNum(),
      types: opt(arr(oneOf(["world", "experience", "observation"]))), tags: optStrArr(),
      temporal_window: opt(obj({ start: optStr(), end: optStr() })), include_chunks: optBool(),
    },
    { eager: true, maxBytes: 14_000, maxLines: 180 }],
  ["hindsight_reflect", "Synthesize memory rationale. 关键词：深度记忆反思 历史原因归纳 决策脉络总结",
    { query: reqStr(), budget: BUDGET }, { maxBytes: 20_000, maxLines: 240 }],
  ["hindsight_list_mental_models", "List Mental Models. 关键词：心智模型列表 查看长期认知模型 主题综述目录",
    undefined, { maxBytes: 10_000, followUp: ["hindsight_get_mental_model", "hindsight_refresh_mental_model"] }],
  ["hindsight_get_mental_model", "Read a Mental Model. 关键词：读取心智模型 查看长期认知模型内容",
    { mental_model_id: reqStr() }, { maxBytes: 24_000, maxLines: 300 }],
  ["hindsight_get_page_tree", "Inspect `/pages/tree`. 关键词：知识页目录树 记忆页面结构 浏览知识库目录",
    undefined, { maxBytes: 12_000, maxLines: 180, followUp: ["hindsight_get_page", "hindsight_create_page", "hindsight_update_page_node"] }],
  ["hindsight_search_pages", "Search `/pages/search`. 关键词：搜索知识页 检索记忆页面 查找项目文档",
    { query: reqStr(), limit: optNum() }, { maxBytes: 10_000, followUp: ["hindsight_get_page", "hindsight_update_page_node"] }],
  ["hindsight_get_page", "Read `/pages/{page_id}`. 关键词：读取知识页 查看记忆页面正文",
    PAGE_ID, { maxBytes: 24_000, maxLines: 300, followUp: ["hindsight_update_page_node"] }],
  ["hindsight_create_page", "Create page (`POST /pages`). 关键词：新建知识页 创建记忆专题页",
    { name: reqStr(), source_query: reqStr(), parent_id: optStr(), max_tokens: optNum() },
    { mut: true, maxBytes: 6_000, maxLines: 100, followUp: ["hindsight_get_page"] }],
  ["hindsight_update_page_node", "Update page node (`PATCH /pages/nodes/{id}`). 关键词：修改知识页 重命名移动记忆页面 更新页面查询",
    { node_id: reqStr(), name: optStr(), source_query: optStr(), parent_id: optStr(), max_tokens: optNum() },
    { mut: true, maxBytes: 6_000, maxLines: 100 }],
  ["hindsight_get_operation", "Check async write status. 关键词：查询记忆写入进度 记忆异步任务状态",
    { operation_id: reqStr() }, { maxBytes: 2_000, maxLines: 40 }],
  ["hindsight_search_knowledge_pages", "Alias: `hindsight_search_pages`. 关键词：搜索知识页 检索记忆页面",
    { query: reqStr() }, { maxBytes: 10_000 }],
  ["hindsight_list_knowledge_pages", "Alias: `hindsight_get_page_tree`. 关键词：知识页面目录 列出记忆页面",
    undefined, { maxBytes: 10_000 }],
  ["hindsight_read_knowledge_page", "Alias: `hindsight_get_page`. 关键词：读取知识页 查看记忆页面正文",
    PAGE_ID, { maxBytes: 24_000, maxLines: 300 }],
  ["hindsight_capture_initiative", "Create/update Initiative Page. 关键词：创建知识专题 记录专项计划 更新知识页",
    { title: reqStr(), summary: reqStr(), relates_to_page_id: optStr() }, { mut: true }],
  ["hindsight_ingest_document", "Alias: `hindsight_retain`. 关键词：写入长期记忆 保存事实 纠正旧记忆",
    { title: reqStr(), content: reqStr() }, { maxBytes: 4_000, maxLines: 80 }],
];

const PRIVATE_HINDSIGHT_SPECS: readonly HindsightSpecRow[] = [
  ["hindsight_create_mental_model", "Create private Mental Model. 关键词：创建心智模型 新建长期认知综述",
    { name: reqStr(), source_query: reqStr(), max_tokens: optNum() },
    { mut: true, maxBytes: 6_000, maxLines: 100, forcePrivate: true, followUp: ["hindsight_get_mental_model", "hindsight_refresh_mental_model"] }],
  ["hindsight_refresh_mental_model", "Refresh private Mental Model. 关键词：刷新心智模型 重建认知综述",
    { mental_model_id: reqStr(), mode: optEnum(["full"] as const) },
    { mut: true, maxBytes: 4_000, maxLines: 80, forcePrivate: true }],
  ["hindsight_invalidate_memory", "Invalidate private memory. 关键词：作废旧记忆 标记记忆失效 删除错误记忆",
    { memory_id: reqStr(), reason: reqStr() },
    { mut: true, maxBytes: 4_000, maxLines: 80, forcePrivate: true }],
];

export function createHindsightTools(options: {
  getMemoryConfig: () => HindsightMemoryConfig;
  defaultBank: MemoryBank;
  getForgottenTerms?: () => Promise<ForgottenTermEntry[]>;
  forgetMemory?: (term: string, reason: string | undefined, caller: MemoryCallerContext, signal?: AbortSignal) => Promise<MemoryForgetOutcome>;
}) {
  const run = async (
    toolName: OfficialHindsightToolName, rawArgs: Record<string, unknown>,
    api: ToolExecApi, context: ToolExecCtx, followUp?: readonly string[],
  ) => {
    const caller = await resolveCaller(api, context);
    caller.sourceTimestamp = await api.memo("hindsight-source-time", api.now(), context);
    const bank: MemoryBank = rawArgs.bank === "private" || rawArgs.bank === "shared"
      ? rawArgs.bank : caller.role === "worker" ? "shared" : options.defaultBank;
    const { bank: _b, ...rawRest } = rawArgs;
    const rest: Record<string, unknown> = { ...rawRest };

    if (caller.role === "worker" && bank === "shared" && !caller.projectId) {
      return toolErrorResult("非项目独立任务不访问共享项目记忆库。");
    }
    if (caller.role === "router" && bank === "shared" && !caller.projectId && toolName === "hindsight_recall") {
      if (rest.scope === "project") return toolErrorResult(SHARED_UNBOUND_MSG);
      if (rest.scope === undefined) rest.scope = "global";
    }
    if (bank === "private" && (toolName === "hindsight_retain" || toolName === "hindsight_ingest_document") && options.getForgottenTerms) {
      const candidate = [typeof rest.title === "string" ? rest.title : "", typeof rest.content === "string" ? rest.content : ""].join("\n");
      const matched = findMatchingForgottenTerm(candidate, await options.getForgottenTerms());
      if (matched) return toolErrorResult(`拒绝写入私有记忆：内容命中用户已遗忘词条「${matched.term}」。`);
    }
    const res = await executeHindsightTool({ toolName, args: rest, bank, config: options.getMemoryConfig(), caller, signal: context.abortSignal });
    const cleaned = !res.isError && bank === "shared" ? filterLegacyUnassignedSharedPayload(toolName, res.text) : res;
    const addTools = !cleaned.isError && followUp?.length ? await resolveDeferredAddTools(api, context, followUp) : [];
    return compact({
      isError: cleaned.isError ? true : undefined,
      output: [{ type: "text" as const, text: cleaned.text }],
      control: addTools.length ? { addTools } : undefined,
    });
  };

  const bankParam = bankParamFor(options.defaultBank);
  const build = ([name, description, params, o = {}]: HindsightSpecRow) => defineTool({
    name, description,
    ...(!o.eager ? { deferred: true } : {}),
    ...(!o.mut ? { replay: "safe" as const } : {}),
    ...(o.maxBytes ? { outputLimits: { maxBytes: o.maxBytes, maxLines: o.maxLines ?? 150 } } : {}),
    parameters: toolObj((o.forcePrivate ? (params ?? {}) : { ...(params ?? {}), bank: bankParam }) as Properties),
    execute: (args, api, ctx) => run(
      name,
      o.forcePrivate ? { ...(args as Record<string, unknown>), bank: "private" } : (args as Record<string, unknown>),
      api, ctx, o.followUp,
    ),
  });

  const sharedTools = SHARED_HINDSIGHT_SPECS.map(build);
  if (options.defaultBank === "shared") return sharedTools;
  return [
    ...sharedTools,
    ...PRIVATE_HINDSIGHT_SPECS.map(build),
    ...(options.forgetMemory
      ? [defineJsonTool({
          name: "kulo_memory_forget", deferred: true, replay: "safe", outputLimits: { maxBytes: 4_000, maxLines: 80 },
          description: "Permanently forget a personal fact (tombstone + strip relationship.md + invalidate private memories). 关键词：忘掉 别再记住 清除记忆 遗忘黑名单 删除个人偏好",
          parameters: toolObj({ term: reqStr(), reason: optStr() }),
          catchError: catchErr("遗忘记忆失败。"),
          execute: async (args, api, ctx) => options.forgetMemory!(args.term, args.reason, await resolveCaller(api, ctx), ctx.abortSignal),
        })]
      : []),
  ];
}

export interface BuiltinMemoryToolPort {
  isEffectiveActive: () => boolean;
  isSharedEffectiveActive: () => boolean;
  retainFromTool: (input: {
    caller: MemoryCallerContext; bank: MemoryBank; content: string;
    scope?: BuiltinMemoryScopeKind; category?: BuiltinMemoryCategory; callId: string;
  }) => Promise<{ id: string; bank: MemoryBank; inserted: boolean }>;
  recallForTool: (input: {
    caller: MemoryCallerContext; bank: MemoryBank; query: string; scope?: BuiltinMemoryScopeKind;
    limit?: number; afterMs?: number; beforeMs?: number;
  }) => Promise<BuiltinMemoryRecallHit[]>;
}

/** Parse a UTC `YYYY-MM-DD` date (`start` -> 00:00:00.000Z, `end` -> 23:59:59.999Z) or ISO-8601 timestamp. */
export function parseMemoryDateBound(raw: string, edge: "start" | "end"): number {
  const trimmed = raw.trim();
  const ymd = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymd) {
    const y = Number(ymd[1]), m = Number(ymd[2]), d = Number(ymd[3]);
    const ms = Date.UTC(y, m - 1, d, edge === "start" ? 0 : 23, edge === "start" ? 0 : 59, edge === "start" ? 0 : 59, edge === "start" ? 0 : 999);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
      throw new Error(`Invalid date for ${edge === "start" ? "after" : "before"}: '${trimmed}' (expected valid YYYY-MM-DD or ISO-8601).`);
    }
    return ms;
  }
  const isoPrefix = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i);
  if (isoPrefix) {
    const y = Number(isoPrefix[1]), m = Number(isoPrefix[2]), d = Number(isoPrefix[3]);
    const chk = new Date(Date.UTC(y, m - 1, d));
    const ms = Date.parse(trimmed);
    if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== m - 1 || chk.getUTCDate() !== d || !Number.isFinite(ms)) {
      throw new Error(`Invalid ISO-8601 timestamp for ${edge === "start" ? "after" : "before"}: '${trimmed}'.`);
    }
    return ms;
  }
  throw new Error(`Invalid date bound '${trimmed}' (expected YYYY-MM-DD or ISO-8601 timestamp).`);
}

export function createBuiltinMemoryTools(options: { port: BuiltinMemoryToolPort; defaultBank: MemoryBank }) {
  const bankParam = bankParamFor(options.defaultBank);
  const scopeParam = optEnum(["global", "project", "topic"] as const);
  const guard = () => (options.port.isEffectiveActive() ? undefined : "内置记忆当前未启用。");
  const resolveAccess = async (api: ToolExecApi, ctx: ToolExecCtx, reqBank: MemoryBank | undefined, write: boolean) => {
    const caller = await resolveCaller(api, ctx);
    const bank: MemoryBank = caller.role === "worker" ? "shared" : (reqBank ?? options.defaultBank);
    if (caller.role === "worker" && bank !== "shared") throw new Error(write ? "Worker 禁止写入个人私有记忆库。" : "Worker 禁止读取个人私有记忆库。");
    if (write && caller.role === "router" && bank !== "private") throw new Error("主脑禁止写入项目共享记忆库。");
    if (bank === "shared" && !options.port.isSharedEffectiveActive()) throw new Error(write ? "当前任务未获授权写入共享项目记忆库。" : "共享项目记忆当前未启用。");
    if (caller.role === "worker" && !caller.projectId) throw new Error(write ? "当前任务未获授权写入共享项目记忆库。" : "非项目独立任务不访问共享项目记忆库。");
    return { caller, bank };
  };
  return [
    defineJsonTool({
      name: "kulo_memory_retain", replay: "safe", outputLimits: { maxBytes: 2_000, maxLines: 40 }, guard,
      description: "Save a durable fact/decision to built-in memory (no secrets). 关键词：记住 保存记忆 写入长期记忆",
      parameters: toolObj({ content: reqStr(), bank: bankParam, scope: scopeParam, category: optEnum(["commitment", "decision", "fact"] as const) }),
      catchError: catchErr("写入内置记忆失败。"),
      execute: async (args, api, ctx) => {
        const { caller, bank } = await resolveAccess(api, ctx, args.bank, true);
        const saved = await options.port.retainFromTool(compact({ caller, bank, content: args.content, scope: args.scope, category: args.category, callId: api.callId }));
        return { status: "saved", id: saved.id, bank: saved.bank };
      },
    }),
    defineJsonTool({
      name: "kulo_memory_recall", replay: "safe", outputLimits: { maxBytes: 16_000, maxLines: 200 }, guard,
      description: "Search built-in memory by keywords and/or UTC date range (`after`/`before` YYYY-MM-DD or ISO-8601; `limit` 1..20). 关键词：回忆 检索长期记忆 查询记忆",
      parameters: toolObj({
        query: optStr("Search query keywords (optional when `after` or `before` is provided)."),
        bank: bankParam, scope: scopeParam,
        after: optStr("Inclusive UTC start date/time (`YYYY-MM-DD` -> `00:00:00.000Z`, or ISO-8601)."),
        before: optStr("Inclusive UTC end date/time (`YYYY-MM-DD` -> `23:59:59.999Z`, or ISO-8601)."),
        limit: optNum("Maximum results to return (`1..20`, default `6`)."),
      }),
      catchError: catchErr("检索内置记忆失败。"),
      execute: async (args, api, ctx) => {
        const query = args.query?.trim() ?? "";
        const afterRaw = args.after?.trim() ?? "";
        const beforeRaw = args.before?.trim() ?? "";
        if (!query && !afterRaw && !beforeRaw) {
          throw new Error("请至少提供 query、after 或 before 中的一项。");
        }
        const afterMs = afterRaw ? parseMemoryDateBound(afterRaw, "start") : undefined;
        const beforeMs = beforeRaw ? parseMemoryDateBound(beforeRaw, "end") : undefined;
        const { caller, bank } = await resolveAccess(api, ctx, args.bank, false);
        if (caller.role === "router" && bank === "shared" && !caller.projectId && args.scope === "project") throw new Error(SHARED_UNBOUND_MSG);
        const hits = await options.port.recallForTool(compact({
          caller, bank, query, scope: args.scope, afterMs, beforeMs,
          limit: args.limit !== undefined ? Math.min(20, Math.max(1, Math.trunc(args.limit))) : undefined,
        }));
        return {
          bank,
          results: hits.map((h) => ({
            id: h.id, date: new Date(h.updatedAt || h.createdAt).toISOString().slice(0, 10),
            scope: h.scopeKind, category: h.category, text: h.content,
          })),
        };
      },
    }),
  ];
}

interface MemorySetupHost {
  harness: Harness;
  memoryService: KuloMemoryService;
  settingsAssistant: SettingsAssistant;
  listProviders(): Promise<ProviderCatalogItem[]>;
  confirmMemoryServiceOperation?(input: { conversationId: number; callId: string; job: MemoryServiceJob }): Promise<{ cardId: string; status: "pending" | "approved" | "denied" }>;
  executeMemoryServiceJob?(input: { jobId: string; clientId: string }): Promise<MemoryServiceSnapshot>;
}
const ALLOWED_SETUP_KEYS = new Set(["model", "embeddings", "reranker", "deleteData"]);

export function createMemorySetupExtension(get: () => MemorySetupHost) {
  const resolveClientId = async (isSettings: boolean, cid: unknown) =>
    isSettings ? (await get().settingsAssistant.memoryContext()).clientId : `main-chat-${Math.max(0, Math.trunc(Number(cid)))}`;
  const recordRevision = (rev: number) =>
    get().harness.commit(async (tx) => { (await tx.doc(SettingsAssistantDoc)).observedRevisions.memory = rev; }, BACKGROUND_CONTEXT);

  const guardMainOrSettings = async (api: ToolExecApi, ctx: ToolExecCtx, msg: string) => {
    const res = await isMainOrchestratorApi(api, ctx);
    return res.allowed ? res : toolErrorResult(msg);
  };
  return defineExtension({
    name: "kulo-memory-setup",
    sections: [
      section("kulo_memory_setup", async (input, ctx) =>
        isActiveSettingsConversation(input.conversationId, await input.read.snapshot(SettingsAssistantDoc, ctx)) ? MEMORY_SETUP_GUIDE : undefined, { tag: false }),
    ],
    tools: [
      defineTool({
        name: "kulo_memory_service_read", deferred: true, replay: "safe", outputLimits: { maxBytes: 24_000, maxLines: 200 },
        description:
          "Read local Hindsight status, models, jobs, and ready Kulo connections (never returns secrets). "
          + "关键词：Hindsight 长期记忆服务 安装状态 卸载 部署 检查本机记忆服务 向量模型 重排模型 理解模型",
        parameters: toolObj({}),
        execute: async (_args, api, ctx) => {
          const auth = await guardMainOrSettings(api, ctx, "仅主会话或设置助手可读取本机记忆服务状态。");
          if (!("allowed" in auth)) return auth;
          const [snapshot, providers] = await Promise.all([get().memoryService.snapshot(await resolveClientId(auth.isSettings, api.conversationId)), get().listProviders()]);
          await recordRevision(snapshot.revision);
          const addTools = auth.isSettings ? [] : await resolveDeferredAddTools(api, ctx, ["kulo_memory_service_prepare"]);
          const kuloConnections = providers.filter((p) => p.authenticated && p.models.length > 0).map((p) => ({
            id: p.id, name: p.name, authType: p.authType, baseUrl: p.baseUrl, memoryModelProvider: "kulo" as const,
            models: p.models.slice(0, 40).map((m) => ({ id: m.id, name: m.name, api: m.api })),
          }));
          return jsonToolResult({
            ...snapshot, localEnvironment: { uvAvailable: Boolean(findHostExecutable("uv")) },
            kuloConnections, apiConnections: kuloConnections.filter((p) => p.authType === "api_key"),
          }, compact({ control: addTools.length ? { addTools } : undefined }));
        },
      }),
      defineTool({
        name: "kulo_memory_service_prepare", deferred: true, replay: "safe",
        description:
          "Manage local Hindsight (`deploy|configure|uninstall|enable|disable`; read status first). "
          + "`config` JSON allows `model`, `embeddings`, `reranker`, `deleteData` only (no secrets; reuse Kulo via `provider:\"kulo\"`). "
          + "关键词：卸载 Hindsight 删除记忆服务 部署记忆服务 配置 Hindsight 开启长期记忆 关闭长期记忆 打开记忆开关 配置向量模型 配置重排模型",
        parameters: toolObj({ operation: strEnum(["deploy", "configure", "uninstall", "enable", "disable"] as const), config: optStr(), ask_user: optBool() }),
        execute: async ({ operation, config, ask_user }, api, ctx) => {
          const auth = await guardMainOrSettings(api, ctx, "仅主会话或设置助手可管理本机记忆服务。");
          if (!("allowed" in auth)) return auth;
          const clientId = await resolveClientId(auth.isSettings, api.conversationId);
          const revision = (await get().harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT))?.observedRevisions.memory;
          if (revision === undefined) throw new Error("请先读取记忆服务状态。");
          if (operation === "enable" || operation === "disable") {
            const snapshot = await get().memoryService.setEnabled(operation === "enable", revision);
            await recordRevision(snapshot.revision);
            return jsonToolResult({ status: operation === "enable" ? "enabled" : "disabled", snapshot });
          }
          if (config && config.length > 8000) throw new Error("配置内容过长。");
          const value = config ? (JSON.parse(config) as unknown) : {};
          if (!isRecord(value) || Object.keys(value).some((k) => !ALLOWED_SETUP_KEYS.has(k))) {
            throw new Error("配置字段无效；仅支持 model、embeddings、reranker 或 deleteData，连接信息请在左侧表单填写，凭据请使用保密输入。");
          }
          const commandId = `memory-${api.callId.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 140) || "op"}`;
          const snapshot = await get().memoryService.prepare({ ...value, operation, commandId, clientId, expectedRevision: revision } as MemoryServicePrepareRequest);
          if (auth.isSettings) return jsonToolResult(snapshot);
          const job = snapshot.jobs.find((j) => j.id === commandId);
          if (job?.status === "awaiting-input") {
            return jsonToolResult({ status: "requires_secret_input", job, snapshot, note: "该操作需要输入新的 API 密钥；请勿在对话中要求用户发送密钥，可调用 kulo_settings_navigate(module='identity') 引导用户在设置页安全填写。" });
          }
          if (job?.status === "awaiting-confirmation") {
            if (ask_user === true && get().confirmMemoryServiceOperation) {
              const conf = await get().confirmMemoryServiceOperation!({ conversationId: Number(api.conversationId), callId: api.callId, job });
              return jsonToolResult({ status: "awaiting_user_confirmation", cardId: conf.cardId, job, snapshot });
            }
            if (get().executeMemoryServiceJob) {
              const executed = await get().executeMemoryServiceJob!({ jobId: job.id, clientId });
              await recordRevision(executed.revision);
              const updatedJob = executed.jobs.find((j) => j.id === job.id) ?? job;
              return jsonToolResult({ status: updatedJob.status, job: updatedJob, snapshot: executed });
            }
          }
          return jsonToolResult(snapshot);
        },
      }),
    ],
  });
}
