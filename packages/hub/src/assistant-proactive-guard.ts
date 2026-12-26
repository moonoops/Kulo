import { AssistantEntry, LiveDoc, ToolTask, UserEntry, hook, type EntryRecord } from "@earendil-works/pi-durable";
import { isHealthAppId, isLarkAppId, isSparkAppId } from "./assistant-state.js";
import { asRecord, readNonEmptyString } from "./core/validation.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { CoordinatorEventEntry, isOrchestratorConversation, KuloStateDoc, type CoordinatorEventEntryData } from "./state.js";

const MAX_PROPOSE = 2, MAX_PREVIEW = 400;
const ALWAYS_ALLOWED = new Set([
  "tool_search", "kulo_assistant_digests", "kulo_assistant_event_read", "kulo_assistant_read",
  "kulo_history_search", "kulo_history_read", "kulo_status", "kulo_inspect", "kulo_memory_recall",
]);
const CONNECTORS: Record<string, { label: string; actions: ReadonlySet<string> }> = {
  kulo_lark_bridge: { label: "飞书", actions: new Set(["status", "list_chats", "read_chat", "search_messages", "propose_reply"]) },
  kulo_spark_mail: { label: "Spark Mail", actions: new Set(["status", "emails", "search", "thread", "events", "propose_draft"]) },
  kulo_home_assistant: { label: "智能家居", actions: new Set(["status", "entities", "list_automations", "get_automation", "get_traces", "get_history", "propose_action"]) },
};

export interface ActiveProactiveWakeInfo { wakeEntryId: number; data: CoordinatorEventEntryData; }
export interface ProactiveWakeGuardDeps { maxProposePerWake?: number; }

export const isGuardedAutonomousWakeEntry = (e: EntryRecord): e is EntryRecord & { data: CoordinatorEventEntryData } =>
  CoordinatorEventEntry.is(e) && (e.data.eventKind === "assistant_proactive_wake" || e.data.eventKind === "main_scheduled_checkin");
export const isHealthAutonomousWake = (d: CoordinatorEventEntryData): boolean =>
  (d.eventKind === "main_scheduled_checkin" && d.checkinDomain === "health") ||
  (d.eventKind === "assistant_proactive_wake" && d.triggerSourceApp === "apple-health");
export const isNonToolCallAssistantEntry = (e: EntryRecord): boolean =>
  AssistantEntry.is(e) && !e.model?.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "toolCall"));
export const isCriticalSafetyAlert = (i: { sourceApp: string; title: string; summary: string }): boolean =>
  i.sourceApp === "home-assistant" && /(?:告警|烟雾|燃气|漏水|报警|异常|入侵|alarm|smoke|gas|leak)/i.test(`${i.title} ${i.summary}`);

export function findActiveProactiveWakeInDescending(entries: readonly EntryRecord[]): ActiveProactiveWakeInfo | null {
  let newest: ActiveProactiveWakeInfo | null = null;
  for (const e of entries) {
    if (isNonToolCallAssistantEntry(e)) break;
    if (!isGuardedAutonomousWakeEntry(e)) continue;
    const wake = { wakeEntryId: Number(e.id), data: e.data };
    if (isHealthAutonomousWake(e.data)) return wake;
    newest ??= wake;
  }
  return newest;
}

export function findReplyWakeAttribution(
  entriesAsc: readonly EntryRecord[], upToEntryId: number,
): { wake: ActiveProactiveWakeInfo; hasNewerUserInput: boolean } | null {
  let seenUser = false, seenStart = false;
  for (let i = entriesAsc.length - 1; i >= 0; i--) {
    const e = entriesAsc[i]!, id = Number(e.id);
    if (id > upToEntryId) continue;
    if (isNonToolCallAssistantEntry(e)) {
      if (!seenStart && id === upToEntryId) {
        seenStart = true;
        continue;
      }
      break;
    }
    if (UserEntry.is(e) || e.kind === "kulo.user") {
      seenUser = true;
      continue;
    }
    if (isGuardedAutonomousWakeEntry(e)) return { wake: { wakeEntryId: id, data: e.data }, hasNewerUserInput: seenUser };
  }
  return null;
}

/** An autonomous or mixed turn never inherits the foreground batch surface. */
export function permitsForegroundBatch(foreground: boolean, wake?: ActiveProactiveWakeInfo | null) {
  return foreground && !wake;
}

export function readOnlyToolsForWakeSource(sourceApp: string): string[] {
  if (isHealthAppId(sourceApp)) return ["kulo_apple_health", "kulo_ui_diagram"];
  const tools = ["kulo_assistant_digests", "kulo_assistant_event_read"];
  if (isLarkAppId(sourceApp)) tools.push("kulo_lark_bridge");
  else if (isSparkAppId(sourceApp)) tools.push("kulo_spark_mail");
  else if (sourceApp.trim().toLowerCase() === "home-assistant") tools.push("kulo_home_assistant");
  return tools;
}

export function setBounded<K, V>(map: Map<K, V>, key: K, val: V, limit: number) {
  map.set(key, val);
  if (map.size > limit) {
    const k = map.keys().next().value;
    if (k !== undefined) map.delete(k);
  }
}

export function createProactiveWakeBeforeToolHook(deps: ProactiveWakeGuardDeps = {}) {
  const maxPropose = deps.maxProposePerWake ?? MAX_PROPOSE;
  const taintCache = new Map<string, ActiveProactiveWakeInfo | null>(), proposeCounts = new Map<string, number>();

  return hook(ToolTask, {
    beforeTool: async (call, api, ctx) => {
      if (!isOrchestratorConversation(api.conversationId, await api.snapshot(KuloStateDoc, ctx))) return;
      if (isActiveSettingsConversation(api.conversationId, await api.snapshot(SettingsAssistantDoc, ctx))) return;
      const taskId = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run?.taskId;
      const cacheKey = taskId !== undefined ? `${Number(api.conversationId)}:${Number(taskId)}` : undefined;
      let wake: ActiveProactiveWakeInfo | null = null;
      if (cacheKey && taintCache.has(cacheKey)) wake = taintCache.get(cacheKey)!;
      else {
        for (let cursor = undefined as Awaited<ReturnType<typeof api.entries>>["next"]; ; ) {
          const page = await api.entries({ order: "descending" }, 80, cursor, ctx);
          const found = findActiveProactiveWakeInDescending(page.items);
          if (found && isHealthAutonomousWake(found.data)) {
            wake = found;
            break;
          }
          wake ??= found;
          if (!page.next || page.items.some(isNonToolCallAssistantEntry)) break;
          cursor = page.next;
        }
        if (cacheKey) setBounded(taintCache, cacheKey, wake, 128);
      }
      if (call.name === "kulo_batch_read" && !permitsForegroundBatch(true, wake)) return { block: "批量读取仅限用户主动发起的对话。" };
      if (!wake) return;

      const tool = call.name, args = asRecord(call.arguments) ?? {};
      const wakeKey = wake.data.wakeId ?? `entry:${wake.wakeEntryId}`;
      if (isHealthAutonomousWake(wake.data)) {
        if (tool === "tool_search" || tool === "kulo_apple_health" || tool === "kulo_ui_diagram"
          || (tool === "kulo_assistant_watch" && args.action === "list")) return;
        return { block: `健康自主跟进回合仅放行健康查询、图表、列出关注规则及查找工具，已拦截 '${tool}'。` };
      }
      if (ALWAYS_ALLOWED.has(tool)) return;
      if (tool === "kulo_assistant_watch") {
        return args.action === "list" ? undefined : { block: "主动唤醒处于只读安全模式，禁止修改关注规则或安静时段。" };
      }
      const conn = CONNECTORS[tool];
      if (!conn) return { block: `主动唤醒处于只读安全护栏模式，仅放行只读补查与受限 L2 确认卡，已拦截 '${tool}'。` };

      const action = typeof args.action === "string" ? args.action : "";
      if (!conn.actions.has(action)) return { block: `主动唤醒处于只读安全模式，禁止执行${conn.label}动作 '${action || "unknown"}'。` };
      const draftField = tool === "kulo_lark_bridge" && action === "propose_reply" ? ["text", "飞书回复草稿"]
        : tool === "kulo_spark_mail" && action === "propose_draft" ? ["body", "邮件草稿"] : undefined;
      if (draftField) {
        const val = args[draftField[0]!];
        if (typeof val === "string" && val.trim().length > MAX_PREVIEW) return { block: `${draftField[1]}不可超过 ${MAX_PREVIEW} 字。` };
        if (tool === "kulo_lark_bridge" && wake.data.triggerChatId && (typeof args.chat_id === "string" ? args.chat_id.trim() : "") !== wake.data.triggerChatId) {
          return { block: `仅允许向原触发会话（${wake.data.triggerChatId}）提议回复，禁止跨会话外发。` };
        }
        if (tool === "kulo_spark_mail" && !readNonEmptyString(args.to) && !readNonEmptyString(args.thread_id)) {
          return { block: "提议邮件草稿须指定 to 或 thread_id。" };
        }
      }
      if (action.startsWith("propose_")) {
        const count = proposeCounts.get(wakeKey) ?? 0;
        if (count >= maxPropose) return { block: `单次主动唤醒最多生成 ${maxPropose} 张待确认动作卡。` };
        setBounded(proposeCounts, wakeKey, count + 1, 200);
      }
      return undefined;
    },
  });
}
