import { MCP_TEXT_MAX_BYTES, parseHistoryCitationRef } from "@kulo/protocol";
import { CTRL_RE, isObj } from "./external-agent-rpc.js";
import { E, I, O, S, validBySchema, type SchemaField } from "./mcp-input-schema.js";

export interface InputCorrection { code: string; text: string }
type Validator = (name: string, args: unknown) => boolean;
export const memoryScopeField = E(["global", "project", "topic", "conversation", "personal"]);
const nonBlank = (v: unknown) => typeof v === "string" && v.trim().length > 0;

// Corrections are local results. No input values are copied into messages or diagnostic codes.
// A candidate passed to validate below is only a shape check, never a replacement invocation.
const readMistakeSchema = O({
  action: E(["recall", "history_search"]), query: S(3000, 0), query_text: S(1024), scope: memoryScopeField,
  after: S(64), before: S(64), date: S(64), since: S(64), until: S(64), limit: I(1, 20),
  role: E(["user", "assistant"]), budget: E(["low", "mid", "high"]),
  sort: E(["relevance", "chronological", "newest"]), sort_by: S(32), offset: I(0, Number.MAX_SAFE_INTEGER),
  mode: E(["phrase", "keywords"]), cursor: S(1024),
}, ["action"]);
const readLimitMistake = O({
  action: E(["history_read"]), ref: S(64), offset: I(0, Number.MAX_SAFE_INTEGER),
  limit: I(1, MCP_TEXT_MAX_BYTES), length: I(1, MCP_TEXT_MAX_BYTES), maxChars: I(1, MCP_TEXT_MAX_BYTES),
}, ["action", "ref"]);
const readRefMistake = O({
  action: E(["history_read"]), id: S(64), source_ref: S(64), offset: I(0, Number.MAX_SAFE_INTEGER), max_chars: I(1, MCP_TEXT_MAX_BYTES),
}, ["action"]);

function memoryReadInputHint(args: Record<string, unknown>, validate: Validator): InputCorrection | undefined {
  if (args.action === undefined && nonBlank(args.query)
    && Object.keys(args).every(k => ["query", "limit", "sort", "after", "before"].includes(k))
    && [args.after, args.before].every(x => x === undefined || (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)))
    && validate("kulo_memory", { ...args, action: "history_search" })) {
    return { code: "memory_query_missing_action", text: "No search was run. Supply action=history_search for original messages, or action=recall for summaries." };
  }
  if (args.scope === "conversation" && (args.action === "history_recent" || args.action === "history_read")) {
    const { scope: _, ...lookup } = args;
    if (!validate("kulo_memory", lookup)) return;
    return args.action === "history_recent"
      ? { code: "history_recent_scope", text: "No history was read. history_recent already uses this chat. Only limit (1–20) is optional. Omit scope and retry this lookup." }
      : { code: "history_read_scope", text: "No history was read. For history_read use the exact ref and optional offset and max_chars. Omit scope." };
  }
  if (args.action === "history_read" && validBySchema(args, readRefMistake, true)
    && (args.id === undefined) !== (args.source_ref === undefined) && parseHistoryCitationRef(args.id ?? args.source_ref)) {
    return { code: "history_read_ref", text: "No history was read. Send the exact source identifier as ref, with optional offset and max_chars." };
  }
  if (args.action === "history_read" && parseHistoryCitationRef(args.ref) && validBySchema(args, readLimitMistake, true)
    && ["limit", "length", "maxChars"].filter(k => Object.hasOwn(args, k)).length === 1) {
    return { code: "history_read_max_chars", text: "No history was read. Retry history_read with the exact ref, optional offset and max_chars only. Omit max_chars for a full page." };
  }
  if (!validBySchema(args, readMistakeSchema, true)) return;
  if (args.query_text !== undefined) {
    if (args.action !== "history_search" || !nonBlank(args.query_text)) return;
    return { code: "history_search_query_text", text: "No search was run. Send a single query field for the search text. Omit query_text." };
  }
  if (args.offset !== undefined) {
    if (args.action !== "history_search") return;
    return { code: "history_search_offset", text: "No search was run. Repeat the same history_search with cursor=nextCursor from the previous result, without offset." };
  }
  if (args.sort === "newest" || args.sort_by !== undefined) {
    if (args.action !== "history_search") return;
    return { code: "history_search_sort", text: "No search was run. Use only sort=relevance or sort=chronological (oldest first). Omit sort_by." };
  }
  if (args.date !== undefined || args.since !== undefined || args.until !== undefined) {
    return { code: "memory_date_range", text: "No search was run. Use after and before (YYYY-MM-DD) for dates. For one day set both to that day." };
  }
  if (args.action === "history_search" && !nonBlank(args.query)) {
    return { code: "history_search_missing_query", text: "No search was run. history_search requires a nonempty query. For an explicit recap of this chat use history_recent with only limit. For capability questions answer without a lookup." };
  }
}

function outputReadHint(args: Record<string, unknown>, schema: SchemaField): InputCorrection | undefined {
  const { file_path = args.path, path: _, ...input } = args;
  if (!validBySchema(input, schema, true) || Number(input.end_line ?? Number.MAX_SAFE_INTEGER) < Number(input.start_line ?? 1)) return;
  const hasArchive = Object.hasOwn(input, "archive_id"), hasCall = Object.hasOwn(input, "tool_call_id");
  if ((hasArchive && !nonBlank(input.archive_id)) || (hasCall && !nonBlank(input.tool_call_id))) return;
  if (Object.hasOwn(args, "file_path") || Object.hasOwn(args, "path")) {
    if (hasArchive || hasCall || typeof file_path !== "string" || !file_path.trim() || file_path.length > 4096 || CTRL_RE.test(file_path)) return;
    return {
      code: "file_path_instead_of_id",
      text: "No file or output was read. Use exactly one archive_id or tool_call_id from a Kulo receipt. File paths are unsupported. Without an ID, use the available results or explain the gap. Do not repeat the operation.",
    };
  }
  if (hasArchive && hasCall) return {
    code: "multiple_output_ids",
    text: "No output was read. Send either archive_id or tool_call_id from the receipt. Use just one and keep the requested range.",
  };
  if (!hasArchive && !hasCall) return {
    code: "missing_output_id",
    text: "No output was read. Supply one archive_id or tool_call_id from a Kulo receipt. If unavailable, explain the gap. Do not rerun the operation.",
  };
}

// Some clients end a turn on ACP denial. These exact mistakes qualify for a local
// error through the verified one-shot wrapper. The original args still fail validation.
export function localInputCorrection(
  name: string, args: unknown, schema: SchemaField | undefined, validate: Validator,
): InputCorrection | undefined {
  if (!schema || !isObj(args)) return;
  const keys = Object.keys(args);
  if (!keys.length && schema.required?.includes("action")) {
    if (name === "kulo_memory") return {
      code: "memory_missing_action",
      text: 'No memory was read or written. Set action explicitly. If history is enabled, use {"action":"history_recent"} for a recap of this chat or action=history_search with query for a topic. Otherwise answer from context. Do not repeat earlier work.',
    };
    return { code: "missing_action", text: "No action taken. Set action to one of the tool's listed actions and supply its required fields." };
  }
  if ((name === "kulo_memory" && args.action === "history_recent" || name === "kulo_tasks" && args.action === "conversation")
    && keys.every(k => k === "action" || k === "limit") && typeof args.limit === "number"
    && !validBySchema(args.limit, schema.properties!.limit!, true)) {
    return { code: "invalid_limit", text: "No messages were read. Use an integer limit from 1 to 20 or omit limit for the default." };
  }
  if (name === "kulo_memory") return memoryReadInputHint(args, validate);
  if (name === "kulo_life" && args.action === "status" && keys.length === 1) {
    return { code: "ambiguous_status", text: "No data was read. kulo_life needs a specific action. Use health_status for Apple Health only if requested. Home Assistant is unavailable on this tool. Otherwise skip this lookup." };
  }
  if (name === "kulo_dispatch") {
    const { acceptance, assignment, ...rest } = args;
    if ((acceptance !== undefined || assignment !== undefined) && validate(name, rest)) {
      return { code: "own_handoff", text: "No task was dispatched. Omit separate acceptance and assignment. Use {} to preserve the original request and its requirements. Add context_summary only for missing background." };
    }
    const { task, ...options } = args;
    if (!keys.every(k => k === "task" || k === "scope" || k === "target_device")
      || !validate(name, { ...options, goal: task })) return;
    return { code: "task_instead_of_goal", text: "No task was dispatched. Use {} for the current request, context_summary for necessary background, goal only for non-chat triggers. Preserve scope and target_device." };
  }
  if (name === "kulo_tool_output_read") return outputReadHint(args, schema);
  if (name !== "kulo_tasks") return;
  if ((args.action === "list" || (args.action === "status" && args.limit !== undefined))
    && keys.every(k => k === "action" || k === "limit")
    && (args.limit === undefined || validBySchema(args.limit, schema.properties!.limit!, true))) {
    return { code: args.action === "list" ? "list_instead_of_status" : "status_limit",
      text: 'No task was read. List tasks with kulo_tasks({"action":"status"}). Omit limit. Use task_id only for a specific task.' };
  }
  if ((args.action === "inspect" || args.action === "diff")
    && (args.task_id === undefined || (typeof args.task_id === "string" && !args.task_id.trim()))
    && keys.every(k => ["action", "task_id", "file_path"].includes(k))
    && validate(name, { ...args, task_id: "_" })) {
    return { code: "lookup_missing_task_id", text: "No task was read. Copy task_id from the dispatch receipt or kulo_tasks(action='status') and retry this lookup. Do not repeat the work." };
  }
}

// These extra explanations are only for clients already at the tool endpoint.
// They must never authorize a write, a delegation override or a workspace change at ACP preflight.
export function endpointInputCorrection(name: string, args: unknown): InputCorrection | undefined {
  if (isObj(args) && name === "kulo_tasks" && typeof args.action === "string" && ["steer", "stop", "apply", "approve_permission", "transfer"].includes(args.action) && !nonBlank(args.task_id)) {
    return { code: "change_missing_task_id", text: "No action taken. This operation requires the exact task_id from the current event, dispatch receipt or kulo_tasks(action='status')." };
  }
  if (isObj(args) && name === "kulo_dispatch" && Object.hasOwn(args, "workspace_dir")) {
    return { code: "dispatch_workspace_dir", text: "No action taken. Use project_id for an authorized directory. Never pass a raw path." };
  }
  if (isObj(args) && name === "kulo_dispatch" && ["agent", "role", "model_id", "model_override", "provider_override", "member_id", "assignment_versions"].some(k => Object.hasOwn(args, k))) {
    return { code: "dispatch_model_override", text: "No action taken. Only your own execution is available here. Keep any explicit user requirements. If they cannot be met, explain and stop." };
  }
}
