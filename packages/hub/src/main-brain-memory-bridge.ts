/**
 * Main Brain `kulo_memory` MCP bridge: argument parsing (keywords and/or UTC date window, `limit` <= 20, `scope`)
 * plus Built-in Memory and authorized conversation history adapters bound to the live conversation + topic/project identity.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { parseHistoryCitationRef, redactSensitiveText, type BuiltinMemoryScopeKind, type MemoryHistoryScope, type MemoryHistoryRead } from "@kulo/protocol";
import { formatMemoryDate, parseMemoryDateBound } from "./builtin-memory-entries.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { compact } from "./core/validation.js";
import { naturalHistorySearch } from "./history-relevance.js";
import { historyReadLimit } from "./history-read-page.js";
import { isSafeMemoryText, type MemoryCallerContext } from "./memory-helpers.js";
import type { MainBrainToolArgHelpers } from "./main-brain-tools.js";
import { KuloStateDoc } from "./state.js";
import { isScopedWorkspace } from "./workspace-context.js";
import { workspaceMemoryReceipt } from "./workspace-memory-state.js";
import { KuloHttpError } from "./core/errors.js";

export const MAIN_BRAIN_MEMORY_FIELDS = ["action", "query", "content", "budget", "after", "before", "limit", "scope", "cursor", "ref", "offset", "max_chars", "mode", "sort", "role"] as const;
/** Default recall sizes per budget (`limit` overrides; hard cap 20, matching the v0.1.15 orchestrator tool). */
export const MAIN_BRAIN_RECALL_LIMITS = { low: 5, mid: 10, high: 20, default: 10, max: 20 } as const;
export const MAIN_BRAIN_HISTORY_LIMITS = { default: 12, max: 20, maxQueryChars: 256, maxNaturalQueryChars: 1024 } as const;

export type MainBrainMemoryBudget = "low" | "mid" | "high";
export interface MainBrainMemoryCaller { conversationId: number; topicId: string }
export interface MainBrainMemoryRecallInput extends MainBrainMemoryCaller {
  query: string; budget?: MainBrainMemoryBudget; limit?: number; scope?: BuiltinMemoryScopeKind;
  after?: string; before?: string; afterMs?: number; beforeMs?: number;
}
export interface MainBrainMemoryRetainInput extends MainBrainMemoryCaller { content: string; scope?: BuiltinMemoryScopeKind }
export interface MainBrainHistorySearchOptions { scope?: MemoryHistoryScope; role?: "user" | "assistant"; mode?: "phrase" | "keywords"; sort?: "relevance" | "chronological"; afterMs?: number; beforeMs?: number; limit?: number; cursor?: string }
export interface MainBrainMemoryDeps {
  memoryRecall(input: MainBrainMemoryRecallInput): Promise<unknown>;
  memoryRetain(input: MainBrainMemoryRetainInput): Promise<unknown>;
  historySearch(convId: number, query: string, opts?: MainBrainHistorySearchOptions, turnEntries?: readonly number[]): Promise<unknown>;
  historyRecent?(convId: number, beforeEntryId: number, limit?: number): Promise<unknown>;
  historyRead?(convId: number, input: MemoryHistoryRead, inlineTextBytes?: number): Promise<unknown>;
  redact(t: string): string;
}

const memoryScope = (raw: string | undefined, h: MainBrainToolArgHelpers): BuiltinMemoryScopeKind | undefined => {
  if (raw === undefined) return undefined;
  if (raw === "global" || raw === "project" || raw === "topic") return raw;
  if (raw === "conversation") return "topic";
  return h.badArg("scope 仅支持 global、project、topic（conversation 等同 topic）。");
};
const dateBounds = (a: Record<string, unknown>, h: MainBrainToolArgHelpers) => {
  const after = h.optText(a.after, "after", 64), before = h.optText(a.before, "before", 64);
  const parse = (raw: string | undefined, edge: "start" | "end") => {
    if (raw === undefined) return undefined;
    try { return parseMemoryDateBound(raw, edge); } catch (err) { return h.badArg(err instanceof Error ? err.message : "日期无效。"); }
  };
  const afterMs = parse(after, "start"), beforeMs = parse(before, "end");
  if (afterMs !== undefined && beforeMs !== undefined && afterMs > beforeMs) h.badArg("after 不能晚于 before。");
  return { after, before, afterMs, beforeMs };
};

/** Validates `kulo_memory` arguments and routes to the bound engine; the caller applies redaction/size caps to the result. */
export async function dispatchMainBrainMemory(
  deps: MainBrainMemoryDeps, rawArgs: unknown, turn: MainBrainMemoryCaller & { inputEntryIds?: readonly number[] },
  h: MainBrainToolArgHelpers, onSecret: () => never, inlineTextBytes?: number,
): Promise<unknown> {
  const a = h.argsObj(rawArgs, MAIN_BRAIN_MEMORY_FIELDS);
  const caller: MainBrainMemoryCaller = { conversationId: turn.conversationId, topicId: turn.topicId };
  if (a.action === "history_recent") {
    if (Object.keys(a).some(k => k !== "action" && k !== "limit")) return h.badArg("history_recent 只支持 limit，范围为当前会话。");
    const limit = h.optInt(a.limit, "limit", 1, MAIN_BRAIN_HISTORY_LIMITS.max);
    if (!deps.historyRecent || !turn.inputEntryIds?.length) throw new KuloHttpError(403, "history_forbidden", "本轮不可读取近期消息。");
    return deps.historyRecent(caller.conversationId, Math.min(...turn.inputEntryIds), limit);
  }
  if (a.action === "history_read") {
    if (!deps.historyRead || Object.keys(a).some(k => !["action", "ref", "offset", "max_chars"].includes(k))) return h.badArg("请使用有效的原话引用。");
    const ref = parseHistoryCitationRef(a.ref);
    if (!ref) return h.badArg("原话引用无效。");
    return deps.historyRead(caller.conversationId, compact({
      ref, offset: h.optInt(a.offset, "offset", 0, Number.MAX_SAFE_INTEGER),
      limit: h.optInt(a.max_chars, "max_chars", 1, historyReadLimit(6000, inlineTextBytes)),
    }), inlineTextBytes);
  }
  if (a.ref !== undefined || a.offset !== undefined || a.max_chars !== undefined || ((a.cursor !== undefined || a.mode !== undefined || a.sort !== undefined || a.role !== undefined) && a.action !== "history_search")) {
    return h.badArg("引用或分页参数不适用于此操作。");
  }
  const scopeRaw = h.optText(a.scope, "scope", 32);
  if (a.action === "recall") {
    const blank = a.query === undefined || (typeof a.query === "string" && !a.query.trim() && !a.query.includes("\0"));
    const query = blank ? "" : h.reqText(a.query, "检索词", 3000);
    const { after, before, afterMs, beforeMs } = dateBounds(a, h);
    if (!query && afterMs === undefined && beforeMs === undefined) h.badArg("recall 需提供 query，或 after/before 日期范围（YYYY-MM-DD）。");
    const budget = a.budget === undefined ? undefined : String(a.budget);
    if (budget !== undefined && budget !== "low" && budget !== "mid" && budget !== "high") h.badArg("预算无效。");
    return deps.memoryRecall(compact({
      ...caller, query, budget: budget as MainBrainMemoryBudget | undefined, limit: h.optInt(a.limit, "limit", 1, MAIN_BRAIN_RECALL_LIMITS.max),
      scope: memoryScope(scopeRaw, h), after, before, afterMs, beforeMs,
    }));
  }
  if (a.action === "retain") {
    const content = h.reqText(a.content, "记忆内容", 16_000);
    if (deps.redact(content) !== content || redactSensitiveText(deps.redact(content)) !== content || !isSafeMemoryText(content)) onSecret();
    return deps.memoryRetain(compact({ ...caller, content, scope: memoryScope(scopeRaw, h) }));
  }
  if (a.action === "history_search") {
    const mode: MainBrainHistorySearchOptions["mode"] = a.mode === undefined ? undefined : a.mode === "keywords" || a.mode === "phrase" ? a.mode : h.badArg("请选择 phrase 或 keywords。");
    const sort: MainBrainHistorySearchOptions["sort"] = a.sort === undefined ? undefined : a.sort === "relevance" || a.sort === "chronological" ? a.sort : h.badArg("请选择 relevance 或 chronological。");
    const query = h.reqText(a.query, "检索词", mode === "phrase" ? MAIN_BRAIN_HISTORY_LIMITS.maxQueryChars : MAIN_BRAIN_HISTORY_LIMITS.maxNaturalQueryChars);
    const scope: MemoryHistoryScope | undefined = scopeRaw === undefined ? undefined : scopeRaw === "conversation" || scopeRaw === "topic" ? "conversation" as const
      : scopeRaw === "project" || scopeRaw === "personal" ? scopeRaw : h.badArg("请选择 conversation、personal 或 project 范围。");
    const { afterMs, beforeMs } = dateBounds(a, h);
    const role: MainBrainHistorySearchOptions["role"] = a.role === undefined || a.role === "user" || a.role === "assistant" ? a.role : h.badArg("请选择 user 或 assistant 发言。");
    const opts: MainBrainHistorySearchOptions = compact({ scope, role, afterMs, beforeMs, mode, sort, cursor: h.optText(a.cursor, "cursor", 1024), limit: h.optInt(a.limit, "limit", 1, MAIN_BRAIN_HISTORY_LIMITS.max) });
    // Only the authorized turn can supply this identity. It is not an MCP argument.
    if (turn.inputEntryIds?.length && !mode && naturalHistorySearch(query)) {
      return deps.historySearch(turn.conversationId, query, opts, turn.inputEntryIds);
    }
    return Object.keys(opts).length ? deps.historySearch(turn.conversationId, query, opts) : deps.historySearch(turn.conversationId, query);
  }
  return h.badArg("仅支持 recall/retain/history_recent/history_search/history_read。");
}

export interface MainBrainMemoryBridgeDeps {
  harness: Pick<Harness, "snapshot">;
  builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool" | "retainFromTool">;
  history: Pick<KuloConversationHistory, "search">;
  authorizedHistory?: Pick<BuiltinMemoryService["history"], "search" | "read" | "recent">;
}

/** Resolves the live Main Brain caller (real conversation id + topic project) for memory scoping and boosts. */
export async function resolveMainBrainMemoryCaller(
  harness: Pick<Harness, "snapshot">, c: MainBrainMemoryCaller, write = false,
): Promise<MemoryCallerContext> {
  const state = await harness.snapshot(KuloStateDoc, BG);
  if (isScopedWorkspace(state, c.conversationId) || (write && workspaceMemoryReceipt(state, c.conversationId))) {
    throw new KuloHttpError(403, "memory_forbidden", "当前对话不可使用全局记忆。");
  }
  const tid = state?.conversationToTopic?.[String(c.conversationId)] ?? (c.topicId || undefined);
  const projectId = (tid ? state?.topics?.[tid]?.projectId : undefined) || undefined;
  return compact({ role: "router" as const, conversationId: String(c.conversationId), projectId });
}

export function createMainBrainMemoryBridge(d: MainBrainMemoryBridgeDeps): Omit<MainBrainMemoryDeps, "redact"> {
  const bm = d.builtinMemory, memOff = { ok: false, message: "长期记忆服务未启用。" };
  return {
    memoryRecall: async (r) => {
      const limit = Math.min(MAIN_BRAIN_RECALL_LIMITS.max, r.limit ?? MAIN_BRAIN_RECALL_LIMITS[r.budget ?? "default"]);
      const window = r.after || r.before ? compact({ after: r.after, before: r.before }) : undefined;
      if (!bm.isEffectiveActive()) return memOff;
      const caller = await resolveMainBrainMemoryCaller(d.harness, r);
      let recallMeta: { totalMatched: number; truncated: boolean } | undefined;
      const hits = await bm.recallForTool(compact({
        caller, bank: "private" as const, query: r.query, scope: r.scope, limit, afterMs: r.afterMs, beforeMs: r.beforeMs, includeDefaults: true,
        onRecallMeta: (m: { totalMatched: number; truncated: boolean }) => { recallMeta = m; },
      }), BG);
      const truncated = Boolean(recallMeta?.truncated);
      const hint = truncated
        ? (limit < MAIN_BRAIN_RECALL_LIMITS.max
          ? `Showing ${hits.length} of ${recallMeta!.totalMatched} matches. Retry with limit=${MAIN_BRAIN_RECALL_LIMITS.max} and/or narrower after/before (YYYY-MM-DD) dates if the needed fact or latest update is missing.`
          : `Showing ${hits.length} of ${recallMeta!.totalMatched} matches. Retry with narrower after/before (YYYY-MM-DD) dates or more specific keywords if the needed fact or latest update is missing.`)
        : undefined;
      return compact({
        engine: "builtin", count: hits.length,
        totalMatched: truncated ? recallMeta!.totalMatched : undefined,
        truncated: truncated ? true : undefined,
        hint: !hits.length && !truncated && r.query
          ? "No matching summaries. Check original messages with history_search if needed. If already checked, answer known parts and mark gaps unknown. Do not try unrelated tools."
          : hint,
        window,
        results: hits.map((x) => compact({
          id: x.id, date: formatMemoryDate(x) || undefined, scope: x.scopeKind, category: x.category, text: x.content,
          sources: x.sourceCount > 1 ? x.sourceCount : undefined,
        })),
      });
    },
    memoryRetain: async (r) => {
      if (!bm.isEffectiveActive()) return memOff;
      const caller = await resolveMainBrainMemoryCaller(d.harness, r, true);
      const res = await bm.retainFromTool(compact({
        caller, bank: "private" as const, content: r.content, scope: r.scope, callId: `main-brain-${randomUUID()}`,
      }), BG);
      return { engine: "builtin", ...res };
    },
    historyRecent: async (convId, beforeEntryId, limit) => d.authorizedHistory?.recent(convId, beforeEntryId, limit) ?? memOff,
    historyRead: async (convId, input, inlineTextBytes) => d.authorizedHistory?.read(convId, input, BG, inlineTextBytes) ?? memOff,
    historySearch: async (convId, query, o, turnEntries) => {
      const limit = o?.limit ?? MAIN_BRAIN_HISTORY_LIMITS.default;
      if (d.authorizedHistory) {
        return d.authorizedHistory.search(convId, compact({
          query, scope: o?.scope, limit, cursor: o?.cursor, mode: o?.mode, sort: o?.sort, role: o?.role,
          after: o?.afterMs, before: o?.beforeMs === undefined ? undefined : o.beforeMs + 1,
        }), BG, turnEntries);
      }
      if (o?.scope === "personal") return memOff;
      const res = await d.history.search(convId, compact({
        query, scope: o?.scope ?? "conversation", limit, cursor: o?.cursor, mode: o?.mode, role: o?.role,
        after: o?.afterMs, before: o?.afterMs !== undefined && o?.beforeMs === o.afterMs ? o.beforeMs + 1 : o?.beforeMs,
      }), BG);
      const truncated = Boolean(res.nextCursor || (res as { truncated?: boolean }).truncated);
      const hint = truncated
        ? (limit < MAIN_BRAIN_HISTORY_LIMITS.max
          ? `Showing ${res.matches.length} matches (more exist). Retry with limit=${MAIN_BRAIN_HISTORY_LIMITS.max} and/or narrower after/before (YYYY-MM-DD) dates if the needed turn is missing.`
          : `Showing ${res.matches.length} matches (more exist). Retry with narrower after/before (YYYY-MM-DD) dates or a more specific query if the needed turn is missing.`)
        : undefined;
      const matches = res.matches.map((m) => compact({ ...m, date: formatMemoryDate({ createdAt: m.createdAt, updatedAt: m.createdAt }) || undefined }));
      if (o?.sort === "chronological" && matches.length > 1) {
        matches.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      }
      return {
        ...res,
        ...(truncated ? { truncated: true, hint } : {}),
        matches,
      };
    },
  };
}
