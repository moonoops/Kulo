import http from "node:http";
import { randomBytes } from "node:crypto";
import {
  EXTERNAL_AGENT_MCP_TOOL_NAMES, MAIN_BRAIN_MCP_TOOL_NAMES, redactSensitiveText,
  type ExternalAgentMcpToolName, type MainBrainMcpToolName,
} from "@kulo/protocol";
import { errMsg, isObj } from "./external-agent-rpc.js";
import { closeServer, listenServer, readBoundedBody, safeTokenEqual, tryJson } from "./platform-fs.js";
export { readBoundedBody, safeTokenEqual } from "./platform-fs.js";

const BODY_LIMIT = 256 * 1024;
const RESULT_LIMIT = 128 * 1024;

interface SchemaField {
  type: string; description?: string; minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number; maxItems?: number; enum?: readonly string[];
  items?: SchemaField; properties?: Record<string, SchemaField>;
  required?: readonly string[]; additionalProperties?: boolean;
}
interface McpToolDef<N extends string = string> {
  readonly name: N; readonly description: string; readonly inputSchema: SchemaField;
  readonly annotations: { readonly readOnlyHint: boolean; readonly openWorldHint: false };
}

const S = (maxLength: number, minLength = 1): SchemaField => ({ type: "string", minLength, maxLength });
const I = (minimum: number, maximum: number): SchemaField => ({ type: "integer", minimum, maximum });
const E = (values: readonly string[]): SchemaField => ({ type: "string", enum: values });
const O = (properties: Record<string, SchemaField>, required: readonly string[] = []): SchemaField =>
  ({ type: "object", properties, required, additionalProperties: false });
const A = (items: SchemaField, maxItems = 16): SchemaField => ({ type: "array", maxItems, items });
const T = <N extends string>(name: N, description: string, inputSchema: SchemaField, readOnlyHint: boolean): McpToolDef<N> =>
  ({ name, description, inputSchema, annotations: { readOnlyHint, openWorldHint: false } });

function validBySchema(v: unknown, f: SchemaField, noNull: boolean): boolean {
  if (f.type === "string") {
    return typeof v === "string" && (!noNull || !v.includes("\0")) &&
      v.length >= (f.minLength ?? 0) && v.length <= (f.maxLength ?? 65_536) && (!f.enum || f.enum.includes(v));
  }
  if (f.type === "integer") {
    return typeof v === "number" && Number.isSafeInteger(v) &&
      v >= (f.minimum ?? Number.MIN_SAFE_INTEGER) && v <= (f.maximum ?? Number.MAX_SAFE_INTEGER);
  }
  if (f.type === "boolean") return typeof v === "boolean";
  if (f.type === "array" && f.items) return Array.isArray(v) && v.length <= (f.maxItems ?? 16) && v.every((x) => validBySchema(x, f.items!, noNull));
  if (f.type === "object" && f.properties) {
    return isObj(v) && (f.required ?? []).every((k) => Object.hasOwn(v, k)) &&
      Object.entries(v).every(([k, val]) => Object.hasOwn(f.properties!, k) && validBySchema(val, f.properties![k]!, noNull));
  }
  return false;
}

export interface LoopbackMcpServer<N extends string = string> {
  server: { name: N; url: string; headers: Array<{ name: string; value: string }> };
  port: number; close(): Promise<void>;
}

async function startLoopbackMcp<N extends string>(cfg: {
  serverName: N; label: string; instructions: string; tools: readonly McpToolDef[];
  validateArgs: (name: string, args: unknown) => args is Record<string, unknown>;
  invoke: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  redact?: (text: string) => string; requestTimeoutMs: number;
}): Promise<LoopbackMcpServer<N>> {
  const bearer = Buffer.from(`Bearer ${randomBytes(32).toString("base64url")}`);
  const allowed = new Set(cfg.tools.map((t) => t.name));
  let closed = false;
  let port = 0;
  let closing: Promise<void> | undefined;
  const redact = (v: string) => redactSensitiveText(cfg.redact?.(v) ?? v);
  const send = (res: http.ServerResponse, status: number, body?: unknown) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      "Content-Type": "application/json", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", ...(status >= 400 && { Connection: "close" }),
    }).end(body === undefined ? undefined : JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const host = `127.0.0.1:${port}`;
    if (closed) return send(res, 503);
    const badOrigin = req.headers.origin !== undefined && req.headers.origin !== `http://${host}`;
    if (req.headers.host !== host || req.url !== "/mcp" || badOrigin) return send(res, 403);
    if (!safeTokenEqual(req.headers.authorization, bearer)) return send(res, 401);
    if (req.method === "DELETE") return send(res, 204);
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, DELETE");
      return send(res, 405);
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return send(res, 415);
    if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT) return send(res, 413);
    let raw: Buffer;
    try {
      raw = await readBoundedBody(req, BODY_LIMIT);
    } catch (e) {
      return send(res, (e as { code?: string })?.code === "BODY_LIMIT" ? 413 : 400);
    }
    if (closed) return send(res, 503);
    const msg = tryJson(raw.toString("utf8"));
    if (msg === undefined) return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } });
    if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string" ||
      (msg.id !== undefined && typeof msg.id !== "string" && typeof msg.id !== "number" && msg.id !== null)) {
      return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
    }
    if (msg.id === undefined) return send(res, 202);
    const id = msg.id;
    const reply = (result: unknown) => send(res, 200, { jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => send(res, 200, { jsonrpc: "2.0", id, error: { code, message } });
    if (msg.method === "initialize") {
      const ver = isObj(msg.params) ? msg.params.protocolVersion : undefined;
      return reply({
        protocolVersion: ver === "2025-06-18" ? "2025-06-18" : "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: cfg.serverName, version: "1.0.0" }, instructions: cfg.instructions,
      });
    }
    if (msg.method === "ping") return reply({});
    if (msg.method === "tools/list") return reply({ tools: cfg.tools });
    if (msg.method !== "tools/call") return fail(-32601, "Method not found");
    const params = msg.params;
    const args = isObj(params) ? (params.arguments ?? {}) : undefined;
    if (!isObj(params) || typeof params.name !== "string" || !allowed.has(params.name) || !cfg.validateArgs(params.name, args)) {
      return fail(-32602, `Invalid ${cfg.label} tool or arguments`);
    }
    try {
      const serialized = JSON.stringify(await cfg.invoke(params.name, args));
      if (serialized === undefined || Buffer.byteLength(serialized) > RESULT_LIMIT) {
        throw new Error(`${cfg.label} result unbounded`);
      }
      reply({ content: [{ type: "text", text: redact(serialized) }] });
    } catch (e) {
      const msg = redact(errMsg(e, `${cfg.label} tool failed`)).slice(0, 2000);
      reply({ isError: true, content: [{ type: "text", text: msg }] });
    }
  });

  server.requestTimeout = cfg.requestTimeoutMs;
  server.headersTimeout = 10_000;
  await listenServer(server, { port: 0, host: "127.0.0.1" });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error(`Unable to bind ${cfg.label} MCP`);
  }
  port = addr.port;
  return {
    server: { name: cfg.serverName, url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: "Authorization", value: bearer.toString() }] },
    port,
    close: () => {
      if (!closing) {
        closed = true;
        closing = closeServer(server);
        server.closeAllConnections();
      }
      return closing;
    },
  };
}

const validBaseScope = (o: { runId: string; taskId: string; runEpoch: number; cwd: string }) =>
  Boolean(o.runId && o.taskId && Number.isSafeInteger(o.runEpoch) && o.runEpoch >= 1 && o.cwd);

export interface ExternalAgentMcpScope {
  runId: string; taskId: string; runEpoch: number; cwd: string; allowSubagents: boolean;
  hasConnections?: boolean; memoryEnabled?: boolean; memoryMode?: "hindsight" | "builtin";
}
export interface ExternalAgentMcpInvocation extends ExternalAgentMcpScope { name: string; args: Record<string, unknown> }
export interface ExternalAgentMcpOptions extends ExternalAgentMcpScope {
  handler: (inv: ExternalAgentMcpInvocation) => Promise<unknown>; redact?: (t: string) => string;
}
export type ExternalAgentMcpServer = LoopbackMcpServer<string>;

const EXT_SPECS: ReadonlyArray<readonly ["core" | "collab" | "bmem" | "mem" | "conn", McpToolDef<ExternalAgentMcpToolName>]> = [
  ["core", T("kulo_task_context", "Read task metadata and workspace paths.", O({}), true)],
  ["core", T("kulo_task_report", "Report progress, blocked question, or final results/files.", O({
    state: E(["progress", "blocked", "ready", "failed"]), summary: S(4000), deliverable: S(60_000), question: S(2000),
    files: A(O({ path: S(4096), name: S(180), mime_type: S(120), caption: S(500) }, ["path"])),
  }, ["state", "summary"]), false)],
  ["collab", T("kulo_agents", "List eligible collaboration agents.", O({}), true)],
  ["collab", T("kulo_request_collaboration", "Dispatch child task to eligible agent.", O({
    request_id: S(120), agent_id: S(120), goal: S(16_000), acceptance: S(4000),
  }, ["request_id", "agent_id", "goal"]), false)],
  ["collab", T("kulo_child_task", "Read child task state and result.", O({ task_id: S(120) }, ["task_id"]), true)],
  ["bmem", T("kulo_memory_recall", "Recall shared project memory.", O({ query: S(3000), budget: E(["low", "mid", "high"]), max_tokens: I(100, 4000) }, ["query"]), true)],
  ["mem", T("kulo_memory_search_pages", "Search Knowledge Pages.", O({ query: S(2000) }, ["query"]), true)],
  ["mem", T("kulo_memory_read_page", "Read Knowledge Page by ID.", O({ page_id: S(240) }, ["page_id"]), true)],
  ["bmem", T("kulo_memory_ingest", "Retain verified project facts.", O({ title: S(240), content: S(24_000) }, ["title", "content"]), false)],
  ["mem", T("kulo_memory_reflect", "Synthesize rationale from memory.", O({ query: S(2000), budget: E(["low", "mid", "high"]) }, ["query"]), true)],
  ["conn", T("kulo_connections", "List authorized connections.", O({}), true)],
  ["conn", T("kulo_connection_use", "Run authorized connection action.", O({
    connection_id: S(256), operation: E(["ssh", "http", "app", "mcp", "information"]),
    command: S(32_000), timeout_ms: I(1000, 120_000), path: S(4096),
    method: E(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
    body: S(64_000, 0), content_type: S(256), action: S(64), params_json: S(65_536),
  }, ["connection_id", "operation"]), false)],
];
export const EXTERNAL_AGENT_MCP_TOOLS: readonly McpToolDef<ExternalAgentMcpToolName>[] = EXT_SPECS.map(([, d]) => d);
export const EXTERNAL_AGENT_MCP_DEFINED_TOOL_NAMES: readonly ExternalAgentMcpToolName[] = EXTERNAL_AGENT_MCP_TOOLS.map((t) => t.name);
void (EXTERNAL_AGENT_MCP_TOOL_NAMES satisfies readonly ExternalAgentMcpToolName[]);

export function startExternalAgentMcp(o: ExternalAgentMcpOptions): Promise<ExternalAgentMcpServer> {
  if (!validBaseScope(o)) return Promise.reject(new Error("Invalid external agent MCP scope"));
  const tools = EXT_SPECS.filter(([g]) =>
    g === "core" || (g === "collab" && Boolean(o.allowSubagents)) ||
    (g === "bmem" && Boolean(o.memoryEnabled)) ||
    (g === "mem" && Boolean(o.memoryEnabled) && o.memoryMode !== "builtin") ||
    (g === "conn" && Boolean(o.hasConnections)),
  ).map(([, d]) => d);
  const byName = new Map(tools.map((d) => [d.name as string, d]));
  const instructions = [
    "Use kulo_task_context and kulo_task_report for task metadata and reports.",
    o.allowSubagents ? "Use kulo_agents/kulo_request_collaboration/kulo_child_task when needed." : "",
    o.memoryEnabled ? "Use kulo_memory_* for shared project memory." : "",
    o.hasConnections ? "Use kulo_connections/kulo_connection_use for external connections." : "",
  ].filter(Boolean).join(" ");
  return startLoopbackMcp({
    serverName: "kulo-task", label: "task", instructions, tools, redact: o.redact, requestTimeoutMs: 30_000,
    validateArgs: (name, args): args is Record<string, unknown> => {
      const def = byName.get(name);
      return Boolean(def && validBySchema(args, def.inputSchema, false));
    },
    invoke: (name, args) => o.handler({
      runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd, allowSubagents: o.allowSubagents, name, args,
    }),
  });
}

export const MAIN_BRAIN_MCP_SERVER_NAME = "kulo-brain" as const;
export interface MainBrainMcpScope {
  runId: string; taskId: string; runEpoch: number; cwd: string; conversationId: number; turnToken: string;
}
export interface MainBrainMcpInvocation extends MainBrainMcpScope {
  scopeKind: "main"; allowSubagents: false; name: MainBrainMcpToolName; args: Record<string, unknown>;
}
export interface MainBrainMcpOptions extends MainBrainMcpScope {
  handler: (inv: MainBrainMcpInvocation) => Promise<unknown>; redact?: (t: string) => string;
}
export type MainBrainMcpServer = LoopbackMcpServer<typeof MAIN_BRAIN_MCP_SERVER_NAME>;

export const MAIN_BRAIN_MCP_TOOLS: readonly McpToolDef<MainBrainMcpToolName>[] = [
  T("kulo_memory", "Recall/retain personal memory or search conversation history.", O({
    action: E(["recall", "retain", "history_search"]), query: S(3000), content: S(16_000), budget: E(["low", "mid", "high"]),
  }, ["action"]), false),
  T("kulo_dispatch", "Dispatch device/code/file/terminal task to an agent (supports delayed/repeating schedules).", O({
    goal: S(16_000), target_device: S(120), target_scope: E(["hub_local", "sender_device"]),
    project_id: S(120), agent: S(120), read_only: { type: "boolean" }, scope: S(4000),
    acceptance: S(4000), attachments: A(S(200)), execute_at: S(64), repeat_every_seconds: I(1, 31_536_000),
  }, ["goal"]), false),
  T("kulo_tasks", "Inspect, steer, stop background tasks, or decide pending external permissions and host actions.", O({
    action: E(["status", "inspect", "steer", "stop", "approve_permission", "decide_host_action"]),
    task_id: S(120), reason: S(500), text: S(8000), interrupt: { type: "boolean" },
    permission_id: S(200), run_epoch: I(1, 10_000), mode: E(["decide", "ask_user"]), choice_id: S(200),
    request_id: S(200), decision: E(["approve", "deny", "ask_user"]),
  }, ["action"]), false),
  T("kulo_messages", "Read notification digests/events, Feishu/Lark direct bridge, Spark Mail, or propose L2 reply/draft cards.", O({
    action: E([
      "digests", "event_read", "lark_status", "lark_sync", "lark_chats", "lark_read", "lark_search",
      "lark_propose_reply", "spark_status", "spark_emails", "spark_search", "spark_thread", "spark_events",
      "spark_propose_draft",
    ]),
    query: S(500), app: S(120), hours: I(1, 336), limit: I(1, 50), event_ids: A(S(160), 10),
    profile: S(120), chat_id: S(160), text: S(4000), title: S(120),
    env_id: S(120), thread_id: S(200), folder: S(120), unread: { type: "boolean" },
    from: S(200), to: S(200), subject: S(240), body: S(8000),
  }, ["action"]), false),
  T("kulo_schedule", "Manage native recurring check-ins (daily/weekly/interval/cron), watch rules, and quiet hours.", O({
    action: E([
      "checkin_list", "checkin_create", "checkin_update", "checkin_pause", "checkin_resume", "checkin_delete",
      "watch_list", "watch_create", "watch_update", "watch_pause", "watch_resume", "watch_delete", "set_quiet_hours",
    ]),
    checkin_id: S(120), domain: E(["general", "health"]), current_topic_only: { type: "boolean" },
    title: S(120), instruction: S(1000), enabled: { type: "boolean" },
    schedule_kind: E(["daily", "weekly", "interval", "cron"]), hour: I(0, 23), minute: I(0, 59),
    timezone: S(128), days_of_week: A(I(0, 6), 7), every_seconds: I(1800, 2_592_000), cron_expr: S(120),
    rule_id: S(120), label: S(120), mode: E(["once", "continuous"]),
    apps: A(S(120)), senders: A(S(120)), keywords: A(S(120)), chat_ids: A(S(160)),
    condition: S(500), bind_current_topic: { type: "boolean" }, expires_in_hours: I(0, 2160),
    quiet_enabled: { type: "boolean" }, quiet_start: S(16), quiet_end: S(16),
    quiet_timezone: S(128), allow_watch_rules: { type: "boolean" },
  }, ["action"]), false),
];
void (MAIN_BRAIN_MCP_TOOL_NAMES satisfies readonly MainBrainMcpToolName[]);

const nonBlank = (v: unknown) => typeof v === "string" && v.trim().length > 0;
export function validateMainBrainToolArguments(name: string, value: unknown): value is Record<string, unknown> {
  const def = MAIN_BRAIN_MCP_TOOLS.find((t) => t.name === name);
  if (!def || !isObj(value) || !validBySchema(value, def.inputSchema, true)) return false;
  if (name === "kulo_memory") return value.action === "retain" ? nonBlank(value.content) : nonBlank(value.query);
  if (name === "kulo_dispatch") return nonBlank(value.goal) && (value.repeat_every_seconds === undefined || nonBlank(value.execute_at));
  if (name === "kulo_tasks") {
    const act = value.action;
    if (act === "status") return true;
    if (act === "inspect" || act === "stop") return nonBlank(value.task_id);
    if (act === "steer") return nonBlank(value.task_id) && nonBlank(value.text);
    if (act === "approve_permission") {
      return nonBlank(value.task_id) && nonBlank(value.permission_id) && typeof value.run_epoch === "number" &&
        (value.mode === "ask_user" || nonBlank(value.choice_id));
    }
    return act === "decide_host_action" && nonBlank(value.request_id) && nonBlank(value.decision);
  }
  if (name === "kulo_messages") {
    const act = value.action;
    if (act === "event_read") return Array.isArray(value.event_ids) && value.event_ids.length > 0;
    if (act === "lark_read") return nonBlank(value.chat_id);
    if (act === "lark_propose_reply") return nonBlank(value.chat_id) && nonBlank(value.text);
    if (act === "spark_thread") return nonBlank(value.thread_id);
    if (act === "spark_propose_draft") return nonBlank(value.body);
    return true;
  }
  if (name === "kulo_schedule") {
    const act = value.action;
    if (act === "checkin_create") return nonBlank(value.title) && nonBlank(value.instruction) && nonBlank(value.schedule_kind);
    if (act === "checkin_update" || act === "checkin_pause" || act === "checkin_resume" || act === "checkin_delete") return nonBlank(value.checkin_id);
    if (act === "watch_update" || act === "watch_pause" || act === "watch_resume" || act === "watch_delete") return nonBlank(value.rule_id);
    return true;
  }
  return false;
}

export function startMainBrainMcp(o: MainBrainMcpOptions): Promise<MainBrainMcpServer> {
  if (!validBaseScope(o) || !Number.isSafeInteger(o.conversationId) || o.conversationId < 0 || !o.turnToken) {
    return Promise.reject(new Error("Invalid main-brain MCP scope"));
  }
  return startLoopbackMcp({
    serverName: MAIN_BRAIN_MCP_SERVER_NAME, label: "main-brain",
    instructions: "Kulo main-brain controls: kulo_memory, kulo_dispatch, kulo_tasks, kulo_messages, kulo_schedule.",
    tools: MAIN_BRAIN_MCP_TOOLS, redact: o.redact, requestTimeoutMs: 45_000,
    validateArgs: validateMainBrainToolArguments,
    invoke: (name, args) => o.handler({
      scopeKind: "main", runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd,
      allowSubagents: false, conversationId: o.conversationId, turnToken: o.turnToken,
      name: name as MainBrainMcpToolName, args,
    }),
  });
}
