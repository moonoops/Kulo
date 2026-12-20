/**
 * Main Brain `kulo_memory` MCP bridge: argument parsing (keywords and/or UTC date window, `limit` <= 20, `scope`)
 * plus Builtin / Hindsight engine adapters bound to the live conversation + topic/project identity.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { redactSensitiveText, type BuiltinMemoryScopeKind, type HindsightMemoryConfig, type MemoryHistoryScope, type MemoryHistoryRead } from "@kulo/protocol";
import { formatMemoryDate, parseMemoryDateBound } from "./builtin-memory-entries.js";
import type { BuiltinMemoryService } from "./builtin-memory-service.js";
import type { KuloConversationHistory } from "./conversation-history.js";
import { compact } from "./core/validation.js";
import { executeHindsightTool, isSafeMemoryText, type MemoryCallerContext } from "./hindsight.js";
import type { MainBrainToolArgHelpers } from "./main-brain-tools.js";
import { findMatchingForgottenTerm, type ForgottenTermEntry } from "./personality.js";
import { KuloStateDoc } from "./state.js";

export const MAIN_BRAIN_MEMORY_FIELDS = ["action", "query", "content", "budget", "after", "before", "limit", "scope", "cursor", "ref", "offset", "max_chars", "mode"] as const;
/** Default recall sizes per budget (`limit` overrides; hard cap 20, matching the v0.1.15 orchestrator tool). */
export const MAIN_BRAIN_RECALL_LIMITS = { low: 5, mid: 10, high: 20, default: 10, max: 20 } as const;
export const MAIN_BRAIN_HISTORY_LIMITS = { default: 8, max: 20, maxQueryChars: 256 } as const;

export type MainBrainMemoryBudget = "low" | "mid" | "high";
export interface MainBrainMemoryCaller { conversationId: number; topicId: string }
export interface MainBrainMemoryRecallInput extends MainBrainMemoryCaller {
  query: string; budget?: MainBrainMemoryBudget; limit?: number; scope?: BuiltinMemoryScopeKind;
  after?: string; before?: string; afterMs?: number; beforeMs?: number;
}
export interface MainBrainMemoryRetainInput extends MainBrainMemoryCaller { content: string; scope?: BuiltinMemoryScopeKind }
export interface MainBrainHistorySearchOptions { scope?: MemoryHistoryScope; mode?: "phrase" | "keywords"; afterMs?: number; beforeMs?: number; limit?: number; cursor?: string }
export interface MainBrainMemoryDeps {
  memoryRecall(input: MainBrainMemoryRecallInput): Promise<unknown>;
  memoryRetain(input: MainBrainMemoryRetainInput): Promise<unknown>;
  historySearch(convId: number, query: string, opts?: MainBrainHistorySearchOptions): Promise<unknown>;
  historyRead?(convId: number, input: MemoryHistoryRead): Promise<unknown>;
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
  deps: MainBrainMemoryDeps, rawArgs: unknown, turn: MainBrainMemoryCaller, h: MainBrainToolArgHelpers, onSecret: () => never,
): Promise<unknown> {
  const a = h.argsObj(rawArgs, MAIN_BRAIN_MEMORY_FIELDS);
  const caller: MainBrainMemoryCaller = { conversationId: turn.conversationId, topicId: turn.topicId };
  if (a.action === "history_read") {
    if (!deps.historyRead || Object.keys(a).some(k => !["action", "ref", "offset", "max_chars"].includes(k))) return h.badArg("请使用有效的原话引用。");
    const ref = h.reqText(a.ref, "原话引用", 40);
    if (!/^[0-9a-f]{40}$/.test(ref)) return h.badArg("原话引用无效。");
    return deps.historyRead(caller.conversationId, compact({
      ref, offset: h.optInt(a.offset, "offset", 0, Number.MAX_SAFE_INTEGER), limit: h.optInt(a.max_chars, "max_chars", 1, 6000),
    }));
  }
  if (a.ref !== undefined || a.offset !== undefined || a.max_chars !== undefined || ((a.cursor !== undefined || a.mode !== undefined) && a.action !== "history_search")) {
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
    const query = h.reqText(a.query, "检索词", MAIN_BRAIN_HISTORY_LIMITS.maxQueryChars);
    const scope: MemoryHistoryScope | undefined = scopeRaw === undefined ? undefined : scopeRaw === "conversation" || scopeRaw === "topic" ? "conversation" as const
      : scopeRaw === "project" || scopeRaw === "personal" ? scopeRaw : h.badArg("请选择 conversation、personal 或 project 范围。");
    const { afterMs, beforeMs } = dateBounds(a, h);
    const mode: MainBrainHistorySearchOptions["mode"] = a.mode === undefined ? undefined : a.mode === "keywords" || a.mode === "phrase" ? a.mode : h.badArg("请选择 phrase 或 keywords。");
    const opts: MainBrainHistorySearchOptions = compact({ scope, afterMs, beforeMs, mode, cursor: h.optText(a.cursor, "cursor", 1024), limit: h.optInt(a.limit, "limit", 1, MAIN_BRAIN_HISTORY_LIMITS.max) });
    return Object.keys(opts).length ? deps.historySearch(turn.conversationId, query, opts) : deps.historySearch(turn.conversationId, query);
  }
  return h.badArg("仅支持 recall/retain/history_search/history_read。");
}

export interface MainBrainMemoryBridgeDeps {
  harness: Pick<Harness, "snapshot">;
  getEffectiveConfig: () => HindsightMemoryConfig;
  builtinMemory: Pick<BuiltinMemoryService, "isEffectiveActive" | "recallForTool" | "retainFromTool">;
  getForgottenTerms: (projectId?: string) => Promise<ForgottenTermEntry[]>;
  history: Pick<KuloConversationHistory, "search">;
  authorizedHistory?: Pick<BuiltinMemoryService["history"], "search" | "read">;
}

/** Resolves the live Main Brain caller (real conversation id + topic project) for memory scoping and boosts. */
export async function resolveMainBrainMemoryCaller(
  harness: Pick<Harness, "snapshot">, c: MainBrainMemoryCaller,
): Promise<MemoryCallerContext> {
  const state = await harness.snapshot(KuloStateDoc, BG).catch(() => undefined);
  const tid = state?.conversationToTopic?.[String(c.conversationId)] ?? (c.topicId || undefined);
  const projectId = (tid ? state?.topics?.[tid]?.projectId : undefined) || undefined;
  return compact({ role: "router" as const, conversationId: String(c.conversationId), projectId });
}

/** Resolves the live Main Brain caller for Hindsight (`session:root` on root topic, `session:<cid>` otherwise, plus `project:<pid>`). */
export async function resolveMainBrainHindsightCaller(
  harness: Pick<Harness, "snapshot">, c: MainBrainMemoryCaller,
): Promise<MemoryCallerContext> {
  const state = await harness.snapshot(KuloStateDoc, BG).catch(() => undefined);
  const tid = state?.conversationToTopic?.[String(c.conversationId)] ?? (c.topicId || undefined);
  const projectId = (tid ? state?.topics?.[tid]?.projectId : undefined) || undefined;
  return compact({ role: "router" as const, conversationId: tid === "root" ? "root" : String(c.conversationId), projectId });
}

export function createMainBrainMemoryBridge(d: MainBrainMemoryBridgeDeps): Omit<MainBrainMemoryDeps, "redact"> {
  const bm = d.builtinMemory, memOff = { ok: false, message: "长期记忆服务未启用。" };
  const resolveHindsightCaller = (c: MainBrainMemoryCaller) => resolveMainBrainHindsightCaller(d.harness, c);
  const runHs = async (
    toolName: "hindsight_recall" | "hindsight_retain", args: Record<string, unknown>, config: HindsightMemoryConfig, caller: MemoryCallerContext,
  ) => {
    const res = await executeHindsightTool({ toolName, args, bank: "private", config, caller });
    return compact({ engine: "hindsight", text: res.text, isError: res.isError ? true : undefined });
  };
  return {
    memoryRecall: async (r) => {
      const limit = Math.min(MAIN_BRAIN_RECALL_LIMITS.max, r.limit ?? MAIN_BRAIN_RECALL_LIMITS[r.budget ?? "default"]);
      const window = r.after || r.before ? compact({ after: r.after, before: r.before }) : undefined;
      const cfg = d.getEffectiveConfig();
      if (cfg.enabled) {
        const caller = await resolveHindsightCaller(r);
        const query = r.query || ["memories", r.after ? `from ${r.after}` : "", r.before ? `until ${r.before}` : ""].filter(Boolean).join(" ");
        const temporal = r.afterMs !== undefined || r.beforeMs !== undefined ? compact({
          start: r.afterMs !== undefined ? new Date(r.afterMs).toISOString() : undefined,
          end: r.beforeMs !== undefined ? new Date(r.beforeMs).toISOString() : undefined,
        }) : undefined;
        const budget = r.budget ?? (r.limit !== undefined ? (limit >= 15 ? "high" : limit >= 8 ? "mid" : "low") : undefined);
        const max_tokens = r.limit !== undefined ? Math.min(8000, Math.max(500, limit * 250)) : r.budget === "high" ? 4000 : undefined;
        return runHs("hindsight_recall", compact({
          query, budget, scope: r.scope === "topic" ? "session" : r.scope, temporal_window: temporal, max_tokens,
        }), cfg, caller);
      }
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
        hint,
        window,
        results: hits.map((x) => compact({
          id: x.id, date: formatMemoryDate(x) || undefined, scope: x.scopeKind, category: x.category, text: x.content,
          sources: x.sourceCount > 1 ? x.sourceCount : undefined,
        })),
      });
    },
    memoryRetain: async (r) => {
      const cfg = d.getEffectiveConfig();
      if (cfg.enabled) {
        const title = r.content.split(/\r?\n/, 1)[0]?.trim().slice(0, 80) || "个人记忆";
        const caller = await resolveHindsightCaller(r);
        const hit = findMatchingForgottenTerm(`${title}\n${r.content}`, await d.getForgottenTerms(caller.projectId));
        if (hit) return { engine: "hindsight", isError: true, text: `拒绝写入私有记忆：命中已遗忘词条「${hit.term}」。` };
        return runHs("hindsight_retain", { title, content: r.content }, cfg, caller);
      }
      if (!bm.isEffectiveActive()) return memOff;
      const caller = await resolveMainBrainMemoryCaller(d.harness, r);
      const res = await bm.retainFromTool(compact({
        caller, bank: "private" as const, content: r.content, scope: r.scope, callId: `main-brain-${randomUUID()}`,
      }), BG);
      return { engine: "builtin", ...res };
    },
    historyRead: async (convId, input) => d.authorizedHistory?.read(convId, input) ?? memOff,
    historySearch: async (convId, query, o) => {
      const limit = o?.limit ?? MAIN_BRAIN_HISTORY_LIMITS.default;
      if (d.authorizedHistory && (bm.isEffectiveActive() || o?.scope === "personal" || o?.scope === "project")) {
        return d.authorizedHistory.search(convId, compact({
          query, scope: o?.scope ?? "conversation", limit, cursor: o?.cursor, mode: o?.mode,
          after: o?.afterMs, before: o?.beforeMs === undefined ? undefined : o.beforeMs + 1,
        }));
      }
      if (o?.scope === "personal") return memOff;
      const res = await d.history.search(convId, compact({
        query, scope: o?.scope ?? "conversation", limit, cursor: o?.cursor, mode: o?.mode,
        after: o?.afterMs, before: o?.afterMs !== undefined && o?.beforeMs === o.afterMs ? o.beforeMs + 1 : o?.beforeMs,
      }), BG);
      const truncated = Boolean(res.nextCursor || (res as { truncated?: boolean }).truncated);
      const hint = truncated
        ? (limit < MAIN_BRAIN_HISTORY_LIMITS.max
          ? `Showing ${res.matches.length} matches (more exist). Retry with limit=${MAIN_BRAIN_HISTORY_LIMITS.max} and/or narrower after/before (YYYY-MM-DD) dates if the needed turn is missing.`
          : `Showing ${res.matches.length} matches (more exist). Retry with narrower after/before (YYYY-MM-DD) dates or a more specific query if the needed turn is missing.`)
        : undefined;
      return {
        ...res,
        ...(truncated ? { truncated: true, hint } : {}),
        matches: res.matches.map((m) => compact({ ...m, date: formatMemoryDate({ createdAt: m.createdAt, updatedAt: m.createdAt }) || undefined })),
      };
    },
  };
}
