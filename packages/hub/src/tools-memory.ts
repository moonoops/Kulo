/** Pi-Durable Tool Bindings for Built-in Dual-Bank Memory and Memory Forget. */
import type { defineTool } from "@earendil-works/pi-durable";
import type { BuiltinMemoryCategory, BuiltinMemoryScopeKind, MemoryBank } from "@kulo/protocol";
import { formatMemoryDate, parseMemoryDateBound } from "./builtin-memory-entries.js";
import type { BuiltinMemoryRecallHit } from "./builtin-memory-store.js";
import { defineJsonTool, optEnum, optNum, optStr, reqStr, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { MemoryCallerContext } from "./memory-helpers.js";
import type { MemoryForgetOutcome } from "./personality.js";
import { SettingsAssistantDoc } from "./settings-assistant.js";
import { isMainOrchestratorConversation, type SettingsAssistantState } from "./settings-doc.js";
import { KuloStateDoc, resolveTicketExecutionScope, type KuloDurableState } from "./state.js";
import { isScopedWorkspace, workspaceTopic } from "./workspace-context.js";
import { isMemberMemoryRequest } from "./workspace-memory-language.js";
import { workspaceMemoryReceipt } from "./workspace-memory-state.js";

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

async function resolveCaller(api: ToolExecApi, context: ToolExecCtx, write: boolean): Promise<MemoryCallerContext> {
  const [state, settings] = await Promise.all([api.snapshot(KuloStateDoc, context), api.snapshot(SettingsAssistantDoc, context)]);
  const cid = Number(api.conversationId);
  if (isScopedWorkspace(state, cid)) throw new Error("当前成员不能访问个人记忆库。");
  if (resolveTicketExecutionScope(state, cid)?.ticket.memberExecution) throw new Error("本任务只能使用已提供的授权上下文。");
  if (write && (workspaceMemoryReceipt(state, cid) || isMemberMemoryRequest(workspaceTopic(state, cid)?.lastMessagePreview ?? ""))) {
    throw new Error("本次仅处理指定成员的笔记，不能修改个人记忆库。");
  }
  return memoryCallerFromState(state, api.conversationId, api.callId, settings);
}

const SHARED_UNBOUND_MSG = "当前会话没有固定的工作目录。如需在授权范围内跨目录检索共享记忆，请传入 scope='global'。";
const bankParamFor = (b: MemoryBank) => optEnum(b === "shared" ? (["shared"] as const) : (["private", "shared"] as const));
const catchErr = (fb: string) => (e: unknown) => toolErrorResult(e instanceof Error ? e.message : fb);

export function createMemoryForgetTool(
  forgetMemory: (term: string, reason: string | undefined, caller: MemoryCallerContext, signal?: AbortSignal) => Promise<MemoryForgetOutcome>,
) {
  return defineJsonTool({
    name: "kulo_memory_forget", deferred: true, replay: "safe", outputLimits: { maxBytes: 4_000, maxLines: 80 },
    description: "Permanently forget a personal fact (hide matching lines in assistant context, preserve user files and invalidate private memories). 关键词：忘掉 别再记住 清除记忆 遗忘黑名单 删除个人偏好",
    parameters: toolObj({ term: reqStr(), reason: optStr() }),
    catchError: catchErr("遗忘记忆失败。"),
    execute: async (args, api, ctx) => forgetMemory(args.term, args.reason, await resolveCaller(api, ctx, true), ctx.abortSignal),
  });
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
    limit?: number; afterMs?: number; beforeMs?: number; includeDefaults?: boolean;
  }) => Promise<BuiltinMemoryRecallHit[]>;
}

export { parseMemoryDateBound } from "./builtin-memory-entries.js";

export function createBuiltinMemoryTools(options: { port: BuiltinMemoryToolPort; defaultBank: MemoryBank }) {
  const bankParam = bankParamFor(options.defaultBank);
  const scopeParam = optEnum(["global", "project", "topic"] as const);
  const guard = () => (options.port.isEffectiveActive() ? undefined : "内置记忆当前未启用。");
  const resolveAccess = async (api: ToolExecApi, ctx: ToolExecCtx, reqBank: MemoryBank | undefined, write: boolean) => {
    const caller = await resolveCaller(api, ctx, write);
    const bank: MemoryBank = caller.role === "worker" ? "shared" : (reqBank ?? options.defaultBank);
    if (caller.role === "worker" && bank !== "shared") throw new Error(write ? "Worker 禁止写入个人私有记忆库。" : "Worker 禁止读取个人私有记忆库。");
    if (write && caller.role === "router" && bank !== "private") throw new Error("主脑不能写入工作目录的共享记忆库。");
    if (bank === "shared" && !options.port.isSharedEffectiveActive()) throw new Error(write ? "当前任务未获授权写入工作目录的共享记忆库。" : "当前未启用工作目录的共享记忆。");
    if (caller.role === "worker" && !caller.projectId) throw new Error(write ? "当前任务未获授权写入工作目录的共享记忆库。" : "未关联工作目录的任务不能访问共享记忆库。");
    return { caller, bank };
  };
  return [
    defineJsonTool({
      name: "kulo_memory_retain", replay: "safe", outputLimits: { maxBytes: 2_000, maxLines: 40 }, guard,
      description: "Save one concise fact to built-in long-term memory (no secrets or private health details). 关键词：记住 保存记忆 写入长期记忆",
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
          caller, bank, query, scope: args.scope, afterMs, beforeMs, includeDefaults: true,
          limit: args.limit !== undefined ? Math.min(20, Math.max(1, Math.trunc(args.limit))) : undefined,
        }));
        return {
          bank,
          results: hits.map((h) => ({
            id: h.id, date: formatMemoryDate(h),
            scope: h.scopeKind, category: h.category, text: h.content,
          })),
        };
      },
    }),
  ];
}
