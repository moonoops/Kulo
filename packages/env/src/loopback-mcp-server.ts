import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import {
  ANDROID_ACTIONS, androidMcpCallId, EXTERNAL_AGENT_MCP_TOOL_NAMES, MAIN_BRAIN_MCP_TOOL_NAMES, WORKSPACE_WATCH_DESCRIPTION, MAX_ASSISTANT_HISTORY_HOURS, parseHistoryCitationRef, redactSensitiveText,
  CUSTOMIZATION_TOOL_DESCRIPTION, WEB_CUSTOMIZATION_ACTIONS, type ExternalAgentMcpToolName, type MainBrainMcpToolName,
} from "@kulo/protocol";
import { CTRL_RE, errMsg, FORBIDDEN, isObj, RunawayTrajectory } from "./external-agent-rpc.js";
import { closeServer, listenServer, readBoundedBody, safeTokenEqual, tryJson } from "./platform-fs.js";
export { readBoundedBody, safeTokenEqual } from "./platform-fs.js";

const BODY_LIMIT = 256 * 1024;
const RESULT_LIMIT = 128 * 1024;

interface SchemaField {
  type: string; description?: string; minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number; minItems?: number; maxItems?: number; enum?: readonly string[];
  items?: SchemaField; properties?: Record<string, SchemaField>;
  required?: readonly string[]; additionalProperties?: boolean;
  if?: { properties: { action: { const: string } } };
  then?: { required: string[]; properties: { query: { pattern: string } } };
}
interface McpToolDef<N extends string = string> {
  readonly name: N; readonly description: string; readonly inputSchema: SchemaField;
  readonly annotations: { readonly readOnlyHint?: boolean; readonly openWorldHint: false };
}

const S = (maxLength: number, minLength = 1): SchemaField => ({ type: "string", minLength, maxLength });
const I = (minimum: number, maximum: number): SchemaField => ({ type: "integer", minimum, maximum });
const B = (): SchemaField => ({ type: "boolean" });
const E = (values: readonly string[]): SchemaField => ({ type: "string", enum: values });
const O = (properties: Record<string, SchemaField>, required: readonly string[] = []): SchemaField =>
  ({ type: "object", properties, required, additionalProperties: false });
const A = (items: SchemaField, maxItems = 16, minItems = 0): SchemaField =>
  ({ type: "array", ...(minItems > 0 ? { minItems } : {}), maxItems, items });
const T = <N extends string>(name: N, description: string, inputSchema: SchemaField, readOnlyHint: boolean): McpToolDef<N> =>
  ({ name, description, inputSchema, annotations: { readOnlyHint, openWorldHint: false } });

function validBySchema(v: unknown, f: SchemaField, noNull: boolean): boolean {
  if (f.type === "string") {
    return typeof v === "string" && (!noNull || !v.includes("\0")) &&
      v.length >= (f.minLength ?? 0) && v.length <= (f.maxLength ?? 65_536) && (!f.enum || f.enum.includes(v));
  }
  if (f.type === "integer" || f.type === "number") {
    return typeof v === "number" && (f.type === "integer" ? Number.isSafeInteger(v) : Number.isFinite(v)) &&
      v >= (f.minimum ?? Number.MIN_SAFE_INTEGER) && v <= (f.maximum ?? Number.MAX_SAFE_INTEGER);
  }
  if (f.type === "boolean") return typeof v === "boolean";
  if (f.type === "array" && f.items) {
    return Array.isArray(v) && v.length >= (f.minItems ?? 0) && v.length <= (f.maxItems ?? 16) &&
      v.every((x) => validBySchema(x, f.items!, noNull));
  }
  if (f.type === "object" && f.properties) {
    return isObj(v) && (f.required ?? []).every((k) => Object.hasOwn(v, k)) &&
      Object.entries(v).every(([k, val]) => !FORBIDDEN.has(k) && Object.hasOwn(f.properties!, k) && validBySchema(val, f.properties![k]!, noNull));
  }
  return false;
}

function hasForbiddenKeys(v: unknown): boolean {
  for (const stack: unknown[] = [v]; stack.length;) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    for (const [k, val] of Object.entries(node)) {
      if (FORBIDDEN.has(k)) return true;
      if (val && typeof val === "object") stack.push(val);
    }
  }
  return false;
}

export interface LoopbackMcpServer<N extends string = string> {
  server: { name: N; url: string; headers: Array<{ name: string; value: string }> };
  queueRunawayReminder(message: string): void;
  port: number; close(): Promise<void>;
}

async function startLoopbackMcp<N extends string>(cfg: {
  serverName: N; label: string; instructions: string; tools: readonly McpToolDef[];
  normalizeArgs?: (name: string, args: unknown) => unknown;
  invalidArgsHint?: (name: string, args: unknown) => string | undefined;
  validateArgs: (name: string, args: unknown) => args is Record<string, unknown>;
  invoke: (name: string, args: Record<string, unknown>, callId?: string) => Promise<unknown>;
  redact?: (text: string) => string; requestTimeoutMs: number;
}): Promise<LoopbackMcpServer<N>> {
  const bearer = Buffer.from(`Bearer ${randomBytes(32).toString("base64url")}`);
  const allowed = new Set(cfg.tools.map((t) => t.name));
  // Each loopback listener belongs to one execution epoch. Native driver
  // notifications may describe the same call, so never count them here too.
  const trajectory = new RunawayTrajectory();
  // A run can host multiple MCP clients, each using its own HTTP socket pool.
  const sessions = new Set<string>();
  // Clients that do not echo headers can only use a single unambiguous run.
  // Closing or multiplexing it never maps late requests to another session.
  let anonymous: string | undefined = randomBytes(16).toString("hex");
  let usedAnonymously = false;
  const hasAndroid = allowed.has("kulo_android");
  let nativeReminder: string | undefined;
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
    const badFetchSite = req.headers["sec-fetch-site"] === "cross-site";
    if (req.headers.host !== host || req.url !== "/mcp" || badOrigin || badFetchSite) return send(res, 403);
    if (!safeTokenEqual(req.headers.authorization, bearer)) return send(res, 401);
    const session = req.headers["mcp-session-id"];
    if (hasAndroid && session !== undefined && (typeof session !== "string" || !sessions.has(session))) return send(res, 404);
    if (req.method === "HEAD") return send(res, 200);
    if (req.method === "OPTIONS") {
      res.setHeader("Allow", "HEAD, OPTIONS, POST, DELETE");
      return send(res, 204);
    }
    if (req.method === "DELETE") {
      if (hasAndroid) {
        if (typeof session === "string") sessions.delete(session);
        else if (anonymous && usedAnonymously) sessions.delete(anonymous);
        else if (sessions.size) return send(res, 400);
        anonymous = undefined;
      }
      return send(res, 204);
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "HEAD, OPTIONS, POST, DELETE");
      return send(res, 405);
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return send(res, 415);
    const rawContentLen = req.headers["content-length"];
    if (rawContentLen !== undefined) {
      if (typeof rawContentLen !== "string" || !/^\d+$/.test(rawContentLen)) return send(res, 400);
      if (Number(rawContentLen) > BODY_LIMIT) return send(res, 413);
    }
    let raw: Buffer;
    try {
      raw = await readBoundedBody(req, BODY_LIMIT);
    } catch (e) {
      return send(res, (e as { code?: string })?.code === "BODY_LIMIT" ? 413 : 400);
    }
    if (closed) return send(res, 503);
    const msg = tryJson(raw.toString("utf8"));
    if (msg === undefined) return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } });
    const validId = msg !== null && typeof msg === "object" && "id" in msg
      ? (msg as { id: unknown }).id === undefined
        || (msg as { id: unknown }).id === null
        || (typeof (msg as { id: unknown }).id === "number" && Number.isFinite((msg as { id: unknown }).id))
        || (typeof (msg as { id: unknown }).id === "string" && (msg as { id: string }).id.length <= 256 && !CTRL_RE.test((msg as { id: string }).id))
      : true;
    if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !msg.method || msg.method.length > 128 ||
      CTRL_RE.test(msg.method) || (msg.params !== undefined && !isObj(msg.params)) || !validId || hasForbiddenKeys(msg)) {
      return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
    }
    if (msg.id === undefined) return send(res, 202);
    const id = msg.id;
    const reply = (result: unknown) => send(res, 200, { jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string, data?: unknown) => send(res, 200, { jsonrpc: "2.0", id, error: { code, message, data } });
    if (msg.method === "initialize") {
      if (hasAndroid) {
        if (sessions.size >= 64) return send(res, 429);
        const issued = randomBytes(32).toString("hex");
        sessions.add(issued);
        res.setHeader("Mcp-Session-Id", issued);
        anonymous = sessions.size === 1 ? issued : undefined;
        usedAnonymously = false;
      }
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
    if (!isObj(params) || typeof params.name !== "string" || !allowed.has(params.name)) {
      return fail(-32602, `Invalid ${cfg.label} tool or arguments`);
    }
    const name = params.name;
    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    const args = cfg.normalizeArgs ? cfg.normalizeArgs(name, rawArgs) : rawArgs;
    const valid = cfg.validateArgs(name, args);
    if (valid && name === "kulo_android") {
      if (typeof session === "string" && !sessions.has(session)) return send(res, 404);
      if (!session && !anonymous) {
        return fail(-32600, "无法确认手机操作所属的会话。请携带初始化返回的 Mcp-Session-Id，或重新启动独立的单客户端运行。");
      }
      if (session) anonymous = undefined;
      else usedAnonymously = true;
    }
    const guardBlock = (message: string, code?: string) => ({
      type: "text", text: JSON.stringify({ source: "runaway_guard", code, message }),
    });
    const prepared = trajectory.prepare(name, args);
    if (trajectory.isPreparedBlocked(prepared)) {
      return reply({ isError: true, content: [guardBlock("该动作反复失败。请改换方案、请求协助或报告失败。", "runaway_action_blocked")] });
    }
    if (!valid) {
      const data = { code: "invalid_arguments", tool: name, side_effect: false };
      trajectory.recordPrepared(prepared, { result: data, failed: true });
      const hint = cfg.invalidArgsHint?.(name, args);
      const text = [hint ?? `Invalid ${name} arguments. Check required fields and omit unused options.`, trajectory.takeReminder()].filter(Boolean).join("\n");
      if (hint) return reply({ isError: true, structuredContent: data, content: [{ type: "text", text }] });
      return fail(-32602, text, data);
    }
    const respond = (text: string, result: unknown, failed: boolean, isError = false) => {
      trajectory.recordPrepared(prepared, { result, failed });
      // Append after Hub execution and archival. Guard text is never returned
      // to the Hub as evidence, a report, or a user-authored message.
      const reminder = trajectory.takeReminder() ?? nativeReminder;
      nativeReminder = undefined;
      reply({ ...(isError && { isError }), content: [{ type: "text", text }, ...(reminder ? [guardBlock(reminder)] : [])] });
    };
    try {
      const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const rpc = digest([typeof id, id]);
      const callId = id == null ? undefined : name === "kulo_android" ? androidMcpCallId(digest([session ?? anonymous, rpc]), rpc) : rpc;
      const result = await cfg.invoke(name, args, callId);
      const serialized = JSON.stringify(result);
      if (serialized === undefined || Buffer.byteLength(serialized) > RESULT_LIMIT) {
        throw new Error(`${cfg.label} result unbounded`);
      }
      const failed = isObj(result) && (result.ok === false || result.isError === true || result.status === "failed" || result.status === "error");
      respond(redact(serialized), result, failed);
    } catch (e) {
      const msg = redact(errMsg(e, `${cfg.label} tool failed`)).slice(0, 2000);
      respond(msg, msg, true, true);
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
    queueRunawayReminder: message => { if (!closed) nativeReminder = message; },
    port,
    close: () => {
      if (!closing) {
        closed = true;
        nativeReminder = undefined;
        closing = closeServer(server);
        server.closeAllConnections();
      }
      return closing;
    },
  };
}

const DIRS = ["up", "down", "left", "right"] as const;
const SNAP_MODES = ["interactive", "compact"] as const;
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
const nonBlank = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const isHttpUrl = (v: unknown): boolean => {
  if (typeof v !== "string" || CTRL_RE.test(v)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
};
const isJsonObjectString = (v: unknown): boolean => {
  if (typeof v !== "string") return false;
  const parsed = tryJson(v);
  if (!isObj(parsed)) return false;
  for (const stack: unknown[] = [parsed]; stack.length;) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    for (const [k, val] of Object.entries(node)) {
      if (FORBIDDEN.has(k)) return false;
      if (val && typeof val === "object") stack.push(val);
    }
  }
  return true;
};

const readAllFields = {
  rootRef: S(64), rowRole: E(["row", "listitem", "article"]), limit: I(1, 300), cursor: S(32),
  fields: A(O({ key: S(64), role: S(48), value: E(["text", "href", "label"]) }, ["key", "value"]), 16, 1),
};
const browserStepSchema = O({
  ...readAllFields,
  action: E(["click", "fill", "type", "set-value", "read_all", "scroll", "wait", "back", "forward", "get-url", "get-text", "snapshot"]),
  ref: S(64), text: S(20_000, 0), direction: E(DIRS), amount: I(1, 4000),
  timeout_ms: I(100, 15_000), mode: E(SNAP_MODES),
}, ["action"]);

const makeBrowserTool = () => T("kulo_browser", "Shared browser.", O({
  action: E(["status", "open", "snapshot", "get-url", "get-text", "click", "fill", "type", "set-value", "read_all", "scroll", "wait", "back", "forward", "batch", "close", "handoff"]),
  ...readAllFields, profile_ref: S(64), url: S(4096), ref: S(64), text: S(20_000, 0), direction: E(DIRS),
  amount: I(1, 4000), timeout_ms: I(100, 15_000), snapshot: B(), snapshot_mode: E(SNAP_MODES),
  steps: A(browserStepSchema, 5), reason: S(400),
}, ["action"]), false);

const makeDesktopTool = () => T("kulo_desktop", "Desktop accessibility.", O({
  action: E(["status", "snapshot", "click", "type", "set-value", "scroll", "wait", "close", "handoff"]),
  app: S(256), ref: S(128), text: S(20_000, 0), direction: E(DIRS), amount: I(1, 20), timeout_ms: I(200, 15_000), reason: S(400),
}, ["action"]), false);

const makeAndroidTool = () => T("kulo_android", "Inspect or control paired Android device (`list_devices` or any Android action).", O({
  action: E(["list_devices", ...ANDROID_ACTIONS]),
  device_id: S(100), args_json: S(65_536), stage_for_user: B(),
  ref: S(200), text: S(16_000, 0), package_name: S(256), url: S(4096),
  direction: E(DIRS), query: S(1000), image: B(), marks: B(), reason: S(500),
}, ["action"]), false);

const makeSkillTool = (actions: readonly string[]) => T("kulo_skill", "Kulo skills.", O({
  action: E(actions), id: S(160), resource: S(512), version: S(64), source: S(2048),
  audiences: A(E(["settings", "chat", "worker"]), 3), scope: E(["global", "project"]),
}, ["action"]), false);

const makeWebTool = () => T("kulo_web", "Search public web information or fetch an HTTP/HTTPS web page.", O({
  action: E(["search", "fetch"]), query: S(1000), url: S(4096), max_results: I(1, 10),
  include_domains: A(S(256), 20), exclude_domains: A(S(256), 20), time_range: E(["day", "week", "month", "year"]),
}, ["action"]), true);

function validBrowserStep(step: unknown): boolean {
  if (!isObj(step)) return false;
  const act = step.action;
  if (act === "read_all") return nonBlank(step.rowRole) && Array.isArray(step.fields) && step.fields.length > 0;
  if (act === "click") return nonBlank(step.ref);
  if (act === "fill" || act === "type" || act === "set-value") return nonBlank(step.ref) && typeof step.text === "string";
  if (act === "scroll") return nonBlank(step.direction);
  if (act === "wait") return nonBlank(step.ref) !== nonBlank(step.text);
  return true;
}

function validateSharedToolSemantics(name: string, value: Record<string, unknown>): boolean {
  if (name === "kulo_tool_output_read") {
    return nonBlank(value.archive_id) !== nonBlank(value.tool_call_id)
      && Number(value.end_line ?? Number.MAX_SAFE_INTEGER) >= Number(value.start_line ?? 1);
  }
  if (name === "kulo_browser") {
    const act = value.action;
    if (act === "open") return isHttpUrl(value.url);
    if (act === "read_all") return validBrowserStep(value);
    if (act === "click") return nonBlank(value.ref);
    if (act === "fill" || act === "type" || act === "set-value") return nonBlank(value.ref) && typeof value.text === "string";
    if (act === "scroll") return nonBlank(value.direction);
    if (act === "wait") return nonBlank(value.ref) !== nonBlank(value.text);
    if (act === "batch") return Array.isArray(value.steps) && value.steps.length >= 1 && value.steps.every(validBrowserStep);
    if (act === "handoff") return nonBlank(value.reason);
    return true;
  }
  if (name === "kulo_desktop") {
    const act = value.action;
    if (act === "status" || act === "close") return true;
    if (act === "handoff") return nonBlank(value.reason);
    if (!nonBlank(value.app)) return false;
    if (act === "snapshot") return true;
    if (act === "click") return nonBlank(value.ref);
    if (act === "type" || act === "set-value") return nonBlank(value.ref) && typeof value.text === "string";
    if (act === "scroll") return nonBlank(value.ref) && nonBlank(value.direction);
    return act === "wait" && nonBlank(value.text) && (value.text as string).length <= 500;
  }
  if (name === "kulo_android") return value.args_json === undefined || isJsonObjectString(value.args_json);
  if (name === "kulo_skill") {
    const act = value.action;
    if (act === "list") return true;
    if (act === "import") return nonBlank(value.source) || nonBlank(value.id);
    return nonBlank(value.id);
  }
  if (name === "kulo_web") return value.action === "search" ? nonBlank(value.query) : value.action === "fetch" && isHttpUrl(value.url);
  return true;
}

const validBaseScope = (o: { runId: string; taskId: string; runEpoch: number; cwd: string }) =>
  Boolean(o.runId && o.taskId && Number.isSafeInteger(o.runEpoch) && o.runEpoch >= 1 && o.cwd);

export interface ExternalAgentMcpScope {
  runId: string; taskId: string; runEpoch: number; cwd: string; allowSubagents: boolean;
  hasConnections?: boolean; memoryEnabled?: boolean; memoryMode?: "builtin";
  browserPoolEnabled?: boolean; desktopEnabled?: boolean; androidAvailable?: boolean;
  enabledTools?: readonly string[];
}
export interface ExternalAgentMcpInvocation extends ExternalAgentMcpScope { callId?: string; name: string; args: Record<string, unknown> }
export interface ExternalAgentMcpOptions extends ExternalAgentMcpScope {
  handler: (inv: ExternalAgentMcpInvocation) => Promise<unknown>; redact?: (t: string) => string;
}
export type ExternalAgentMcpServer = LoopbackMcpServer<string>;

type ExtGroup = "core" | "retired" | "children" | "bmem" | "conn" | "browser" | "desktop" | "android" | "skill" | "web" | "living" | "service";
const serviceTool = T("kulo_service", "Request a scoped service in the original thread. directory/list for options. Built-in plan management service: orchestrator/list or history(id), create with plan_json {title, schedule, steps:[{memberId,instruction,once?,optional?}], notify: failure or always, source?:{kind:lark,chatId}, target?:{kind:lark,documentId}, profile?}. Use daily or weekly with hour, minute, timezone, daysOfWeek. change takes {id,version,action,at?}. evolver/submit takes text only. Never approve or impersonate the user.", O({
  service: S(64), action: S(64), id: S(256), plan_json: S(30_000), text: S(4000),
}, ["service", "action"]), false);
// Keep wire names recognizable for older nodes, without offering a callable
// schema even if a stale run still asks to enable these tools.
const retired = <N extends ExternalAgentMcpToolName>(name: N) => ["retired", T(name, "Retired tool.", O({}), true)] as const;
const outputReadTool = T("kulo_tool_output_read", "archive_id|tool_call_id, cached lines 1-based inclusive.", O({
  archive_id: S(512), tool_call_id: S(512), start_line: I(1, Number.MAX_SAFE_INTEGER), end_line: I(1, Number.MAX_SAFE_INTEGER), max_bytes: I(1, 65536),
}), true);
const EXT_SPEC_MAP: { [K in ExternalAgentMcpToolName]: readonly [ExtGroup, McpToolDef<K>] } = {
  kulo_service: ["service", serviceTool],
  kulo_tool_output_read: ["core", outputReadTool],
  kulo_task_context: ["core", T("kulo_task_context", "Read task metadata and workspace paths.", O({}), true)],
  kulo_task_report: ["core", T("kulo_task_report", "For progress, quote a web fact in summary and deliverable, then continue. Ask when blocked. Submit final results/files.", O({
    state: E(["progress", "blocked", "ready", "failed"]), summary: S(4000), deliverable: S(60_000), question: S(2000),
    files: A(O({ path: S(4096), name: S(180), mime_type: S(120), caption: S(500) }, ["path"])),
    proposed_facts: A(O({ title: S(240), content: S(8000), category: S(64) }, ["content"]), 16),
  }, ["state", "summary"]), false)],
  kulo_agents: retired("kulo_agents"),
  kulo_request_collaboration: retired("kulo_request_collaboration"),
  kulo_child_task: ["children", T("kulo_child_task", "Read an existing child task's state and result.", O({ task_id: S(120) }, ["task_id"]), true)],
  kulo_collab_call: retired("kulo_collab_call"),
  kulo_memory_recall: ["bmem", T("kulo_memory_recall", "Recall shared memory for this working directory.", O({ query: S(3000), budget: E(["low", "mid", "high"]), max_tokens: I(100, 4000) }, ["query"]), true)],
  kulo_memory_ingest: retired("kulo_memory_ingest"),
  kulo_connections: ["conn", T("kulo_connections", "List authorized connections.", O({}), true)],
  kulo_connection_use: ["conn", T("kulo_connection_use", "Run authorized connection action.", O({
    connection_id: S(256), operation: E(["ssh", "http", "app", "mcp"]),
    command: S(32_000), timeout_ms: I(1000, 120_000), path: S(4096), method: E(HTTP_METHODS),
    body: S(64_000, 0), content_type: S(256), action: S(64), params_json: S(65_536),
  }, ["connection_id", "operation"]), false)],
  kulo_browser: ["browser", makeBrowserTool()],
  kulo_desktop: ["desktop", makeDesktopTool()],
  kulo_android: ["android", makeAndroidTool()],
  kulo_skill: ["skill", makeSkillTool(["list", "read", "materialize"])],
  kulo_web: ["web", makeWebTool()],
  kulo_living_summary: ["living", T("kulo_living_summary", "Read or update the rolling task living summary.", O({
    action: E(["read", "update", "append"]), summary: S(16_000),
    section: E(["progress", "decisions", "findings", "blockers", "handoff"]), ticket_id: S(120),
  }, ["action"]), false)],
};
const EXT_SPECS: ReadonlyArray<readonly [ExtGroup, McpToolDef<ExternalAgentMcpToolName>]> =
  EXTERNAL_AGENT_MCP_TOOL_NAMES.map((name) => EXT_SPEC_MAP[name]);
export const EXTERNAL_AGENT_MCP_TOOLS: readonly McpToolDef<ExternalAgentMcpToolName>[] = EXT_SPECS.map(([, d]) => d);
export const EXTERNAL_AGENT_MCP_DEFINED_TOOL_NAMES: readonly ExternalAgentMcpToolName[] = EXTERNAL_AGENT_MCP_TOOLS.map((t) => t.name);

export function startExternalAgentMcp(o: ExternalAgentMcpOptions): Promise<ExternalAgentMcpServer> {
  if (!validBaseScope(o)) return Promise.reject(new Error("Invalid external agent MCP scope"));
  const allowSet = o.enabledTools !== undefined ? new Set(o.enabledTools) : undefined;
  const tools = EXT_SPECS.filter(([g, d]) => {
    if (allowSet && !allowSet.has(d.name)) return false;
    if (g === "core") return true;
    if (g === "retired") return false;
    if (g === "children") return Boolean(allowSet) || o.allowSubagents;
    if (g === "bmem") return allowSet ? o.memoryEnabled !== false : Boolean(o.memoryEnabled);
    if (g === "conn") return allowSet ? o.hasConnections !== false : Boolean(o.hasConnections);
    if (g === "browser") return allowSet ? o.browserPoolEnabled !== false : Boolean(o.browserPoolEnabled);
    if (g === "desktop") return allowSet ? o.desktopEnabled !== false : Boolean(o.desktopEnabled);
    if (g === "android") return allowSet ? o.androidAvailable !== false : Boolean(o.androidAvailable);
    return Boolean(allowSet);
  }).map(([, d]) => d);
  const byName = new Map(tools.map((d) => [d.name as string, d]));
  const hasAny = (...names: string[]) => names.some((n) => byName.has(n));
  const instructions = [
    hasAny("kulo_task_context", "kulo_task_report") ? "Use kulo_task_context and kulo_task_report for task metadata and reports." : "",
    hasAny("kulo_child_task") ? "Only inspect previously linked children via kulo_child_task. No delegation." : "",
    hasAny("kulo_memory_recall") ? "Read shared memory for this working directory with kulo_memory_recall." : "",
    hasAny("kulo_connections", "kulo_connection_use") ? "Use kulo_connections/kulo_connection_use for external connections." : "",
    hasAny("kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill", "kulo_web", "kulo_living_summary")
      ? `Additional enabled tools: ${tools.filter((t) => ["kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill", "kulo_web", "kulo_living_summary"].includes(t.name)).map((t) => t.name).join(", ")}.` : "",
  ].filter(Boolean).join(" ");
  return startLoopbackMcp({
    serverName: "kulo-task", label: "task", instructions: instructions || "No task tools enabled.", tools, redact: o.redact, requestTimeoutMs: 30_000,
    validateArgs: (name, args): args is Record<string, unknown> => {
      const def = byName.get(name);
      if (!def || !isObj(args) || !validBySchema(args, def.inputSchema, true)) return false;
      if (!validateSharedToolSemantics(name, args)) return false;
      if (name === "kulo_living_summary") return args.action === "read" || nonBlank(args.summary);
      return true;
    },
    invoke: (name, args, callId) => o.handler({
      ...(callId && { callId }), runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd, allowSubagents: o.allowSubagents, name, args,
    }),
  });
}

export const MAIN_BRAIN_MCP_SERVER_NAME = "kulo-brain" as const;
export interface MainBrainMcpScope {
  runId: string; taskId: string; runEpoch: number; cwd: string; conversationId: number; turnToken: string;
}
export interface MainBrainMcpInvocation extends MainBrainMcpScope {
  callId?: string;
  scopeKind: "main"; allowSubagents: false; name: MainBrainMcpToolName; args: Record<string, unknown>;
}
export interface MainBrainMcpOptions extends MainBrainMcpScope {
  handler: (inv: MainBrainMcpInvocation) => Promise<unknown>; redact?: (t: string) => string;
  enabledTools?: readonly string[];
}
export type MainBrainMcpServer = LoopbackMcpServer<typeof MAIN_BRAIN_MCP_SERVER_NAME>;

const LIFE_ACTIONS = [
  "health_status", "health_summary", "health_trends", "health_sleep", "health_sleep_stages", "health_workouts",
  "health_workout_detail", "health_timeseries", "health_profile_get", "health_baselines", "health_digest",
  "health_training_logs", "health_profile_update", "health_log_training", "health_update_training",
  "health_fuse_workout", "health_sync_training",
  "ha_status", "ha_entities", "ha_call_service", "ha_propose_action", "ha_list_automations",
  "ha_get_automation", "ha_get_traces", "ha_get_history", "ha_propose_automation",
  "ha_propose_delete_automation", "ha_restore_automation", "ha_announce", "expression_set",
] as const;

const MAIN_BRAIN_SPEC_MAP: { [K in MainBrainMcpToolName]: McpToolDef<K> } = {
  kulo_service: serviceTool,
  kulo_tool_output_read: outputReadTool,
  kulo_batch_read: T("kulo_batch_read", "JS return. sources:[] math only. Default: await tools.kulo_tool_output_read(args). 8/5s.", O({
    code: S(16384), sources: A(E(["kulo_tool_output_read"]), 1),
  }, ["code"]), true),
  kulo_customization: T("kulo_customization", CUSTOMIZATION_TOOL_DESCRIPTION, O({
    action: E(WEB_CUSTOMIZATION_ACTIONS), request: S(BODY_LIMIT),
  }, ["action"]), false),
  kulo_evolve: T("kulo_evolve", "observe(days 1-365, include_delivery_replies only on explicit request for comments on delivered files) requests one read-only Kulo sample in Evolver DM. Diagnose triage, feedback(1 digest ID), propose experiment/schedule. User decides in original chat.", O({
    action: E(["observe", "diagnose", "feedback", "experiment", "schedule", "review", "rollback", "status"]),
    id: S(255), app_id: S(255), digest_ids: A(S(255)), days: I(1, 3650), include_delivery_replies: B(),
    candidate_instructions: { ...S(1200), description: "Only for a single experiment. Exact proposed sorter guidance, no private examples. Omit to generate after approval." },
    expected_rule_ids: A(S(255), 128), expected_notify: B(), max_calls: I(4, 34), timeout_seconds: I(5, 600),
    max_total_calls: I(4, Number.MAX_SAFE_INTEGER),
    max_cost_usd: { type: "number", minimum: 0, description: "Hard spending limit. If unavailable, stop; do not remove this limit." },
    schedule_kind: E(["daily", "weekly", "interval", "cron"]), hour: I(0, 23), minute: I(0, 59),
    timezone: S(128), days_of_week: A(I(0, 6), 7, 1), every_seconds: I(1800, 30 * 86400), cron_expr: S(120),
  }, ["action"]), false),
  kulo_memory: T("kulo_memory", "Set action. history_recent(limit?) once/chat,history_search(query,cursor?),history_read(ref),recall(query|date range),retain(content,no secrets/health). Max 3-4 calls.", O({
    action: E(["recall", "retain", "history_recent", "history_search", "history_read"]),
    query: { ...S(3000, 0), description: "Nonblank for search." },
    content: S(16_000), budget: E(["low", "mid", "high"]),
    after: S(64), before: S(64), limit: I(1, 20), scope: E(["global", "project", "topic", "conversation", "personal"]),
    mode: E(["phrase", "keywords"]), sort: E(["relevance", "chronological"]), role: E(["user", "assistant"]),
    ref: S(64), cursor: S(1024), offset: I(0, Number.MAX_SAFE_INTEGER), max_chars: I(1, 6000),
  }, ["action"]), false),
  kulo_dispatch: T("kulo_dispatch", "Kulo-only member_id+assignment_versions. Default now. Keep task_id. End on background_running.", O({
    goal: S(16_000), target_device: S(120), target_scope: E(["hub_local", "sender_device"]),
    project_id: S(120), member_id: S(200), assignment_versions: A(I(1, Number.MAX_SAFE_INTEGER), 64),
    task_kind: E(["coding", "debugging", "review", "architecture", "design", "research", "writing", "general"]),
    read_only: B(), workspace_mode: E(["staged", "direct", "read_only"]),
    inline_wait_ms: I(0, 24_000), scope: S(4000),
    acceptance: S(4000), attachments: A(S(200)), execute_at: S(64), repeat_every_seconds: I(1, 31_536_000), preference_ids: A(S(128), 16),
  }, ["goal"]), false),
  kulo_watch: T("kulo_watch", WORKSPACE_WATCH_DESCRIPTION, O({
    action: E(["watch", "cancel"]), ref: S(256), after: I(0, Number.MAX_SAFE_INTEGER), note: S(500),
  }, ["action", "ref"]), false),
  kulo_tasks: T("kulo_tasks", "conversation: reply status. transfer(mode=supervisor|owner,member_id?), approve_permission(run_epoch,permission_id,mode,choice_id).", O({
    action: E(["status", "conversation", "inspect", "steer", "stop", "diff", "apply", "approve_permission", "decide_host_action", "environment", "members", "transfer"]), limit: I(1, 20),
    task_id: S(120), member_id: S(120), reason: S(500), text: S(8000), interrupt: B(),
    file_path: S(4096), paths: A(S(4096), 256), allow_conflicts: B(), ask_user: B(), command_id: S(200),
    permission_id: S(200), run_epoch: I(1, 10_000), mode: E(["decide", "ask_user", "supervisor", "owner"]), choice_id: S(200),
    request_id: S(200), decision: E(["approve", "deny", "ask_user"]),
  }, ["action"]), false),
  kulo_messages: T("kulo_messages", "Digests/events/Lark(336h)/Spark. Propose L2 replies.", O({
    action: E([
      "digests", "event_read", "lark_status", "lark_sync", "lark_chats", "lark_read", "lark_search",
      "lark_propose_reply", "spark_status", "spark_emails", "spark_search", "spark_thread", "spark_events",
      "spark_propose_draft",
    ]),
    query: S(500), app: S(120), hours: I(1, MAX_ASSISTANT_HISTORY_HOURS), limit: I(1, 50), event_ids: A(S(160), 10),
    profile: S(120), chat_id: S(160), reply_to_message_id: S(200), text: S(4000), title: S(120),
    env_id: S(120), thread_id: S(200), folder: S(120), unread: B(),
    from: S(200), to: S(200), subject: S(240), body: S(8000),
  }, ["action"]), false),
  kulo_schedule: T("kulo_schedule", "skip/move(plan_version,expected_at,next_at ms), plan_*(id|plan_json), prefs_write(content|backup_id,summary,directory_revision,expected_sha256).", O({
    action: E([
      "checkin_list", "checkin_create", "checkin_update", "checkin_pause", "checkin_resume", "checkin_delete", "checkin_skip", "checkin_move",
      "watch_list", "watch_create", "watch_update", "watch_pause", "watch_resume", "watch_delete", "set_quiet_hours",
      "plan_list", "plan_history", "plan_create", "plan_change", "plan_pause_until", "prefs_read", "prefs_write",
    ]),
    id: S(256), plan_json: S(30_000),
    content: S(16_000, 0), summary: S(256), directory_revision: I(0, Number.MAX_SAFE_INTEGER), expected_sha256: S(128), backup_id: S(256),
    expected_preferences_revision: I(0, Number.MAX_SAFE_INTEGER),
    plan_version: I(1, Number.MAX_SAFE_INTEGER), expected_at: I(1, Number.MAX_SAFE_INTEGER), next_at: I(1, Number.MAX_SAFE_INTEGER),
    checkin_id: S(120), domain: E(["general", "health"]), current_topic_only: B(), delivery: E(["always", "lark_changes"]),
    sources: A(E(["lark", "spark", "home-assistant", "macos-notifications"]), 4), preference_ids: A(S(128), 16),
    title: S(120), instruction: S(1000), enabled: B(),
    schedule_kind: E(["daily", "weekly", "interval", "cron"]), hour: I(0, 23), minute: I(0, 59),
    timezone: S(128), days_of_week: A(I(0, 6), 7), every_seconds: I(1800, 2_592_000), cron_expr: S(120),
    rule_id: S(120), label: S(120), mode: E(["once", "continuous"]),
    apps: A(S(120)), senders: A(S(120)), keywords: A(S(120)), chat_ids: A(S(160)),
    condition: S(500), bind_current_topic: B(), expires_in_hours: I(0, 2160),
    quiet_enabled: B(), quiet_start: S(16), quiet_end: S(16),
    quiet_timezone: S(128), quiet_mode: E(["smart", "strict"]), expected_revision: I(0, Number.MAX_SAFE_INTEGER),
  }, ["action"]), false),
  kulo_life: T("kulo_life", "Apple Health, HA, expression.", O({
    action: E(LIFE_ACTIONS), date: S(16), from_date: S(16), to_date: S(16), days: I(1, 365),
    metric: S(64), activity_type: S(128), workout_id: S(128), limit: I(1, 50),
    domain: S(64), service: S(64), entity_id: S(256), entity_ids: A(S(256), 32), area: S(120),
    query: S(500), hours: I(1, 336), text: S(4000), speaker_entity_id: S(256),
    config_id: S(128), backup_id: S(128), title: S(200), preview: S(500),
    face: E(["idle", "thinking", "working", "happy", "waiting", "error", "auto"]),
    idempotency_key: S(128), params_json: S(65_536),
  }, ["action"]), false),
  kulo_browser: makeBrowserTool(),
  kulo_desktop: makeDesktopTool(),
  kulo_android: makeAndroidTool(),
  kulo_skill: makeSkillTool(["list", "read", "materialize", "import", "enable", "disable", "update", "rollback", "remove"]),
  kulo_connections: T("kulo_connections", "Connections.", O({
    action: E(["list", "use", "decide", "grant", "describe"]),
    connection_id: S(256), operation: E(["ssh", "http", "app", "mcp"]),
    command: S(32_000), timeout_ms: I(1000, 600_000), path: S(4096), method: E(HTTP_METHODS),
    body: S(64_000, 0), content_type: S(256), sub_action: S(64), params_json: S(65_536),
    request_id: S(120), decision: E(["approve", "reject"]),
    ticket_id: S(120), connection_ids: A(S(256), 32),
    expected_revision: I(1, 1_000_000_000), category: E(["credential"]),
    name: S(120), type_label: S(120), instructions: S(8000),
  }, []), false),
  kulo_web: makeWebTool(),
  kulo_present: T("kulo_present", "publish_asset(asset_id), report_progress(text,evidence).", O({
    action: E(["ui_show", "ui_update", "diagram", "publish_asset", "inspect_asset", "synthesize_speech", "generate_image", "generate_video", "media_status", "report_progress"]),
    evidence: S(480),
    title: S(240), card_id: S(128), revision: I(1, 1_000_000_000), spec_json: S(65_536),
    actions: A(O({ id: S(64), label: S(120), kind: E(["submit", "cancel"]), fields_json: S(16_384) }, ["id", "label", "kind"]), 12),
    svg: S(120_000), fallback_text: S(8000), caption: S(500), motion: E(["none", "reveal", "step"]),
    allow_geometry_warnings: B(), asset_id: S(200), ticket_id: S(120), path: S(4096),
    name: S(240), mime_type: S(120), offset: I(0, 10_000_000), limit: I(1, 24_000),
    text: S(16_000), operation_id: S(128), prompt: S(16_000), capability_id: S(128),
    job_id: S(128), aspect_ratio: S(32), format: E(["png", "jpeg", "webp", "gif", "svg", "mp4"]),
    duration_seconds: I(1, 60), count: I(1, 10),
  }, ["action"]), false),
};
// Only compact the model-facing copy. Keep types, enums, required keys, nested shapes,
// array/page limits and common text budgets. mainValidators retains every bound.
function advertisedSchema(field: SchemaField, name?: string): SchemaField {
  const out = { ...field };
  if (out.type === "string") {
    if (name !== "execute_at") delete out.minLength;
    if (!["code", "content", "ref", "text"].includes(name ?? "")) delete out.maxLength;
  }
  if (name !== "repeat_every_seconds" && (out.minimum === 0 || out.minimum === 1)) delete out.minimum;
  if (out.required?.length === 0) delete out.required;
  if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
  if (out.items) out.items = advertisedSchema(out.items);
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, f]) => [k, advertisedSchema(f, k)]));
  return out;
}
const mainValidators = new Map<string, SchemaField>(MAIN_BRAIN_MCP_TOOL_NAMES.map(n => [n, MAIN_BRAIN_SPEC_MAP[n].inputSchema]));
export const MAIN_BRAIN_MCP_TOOLS: readonly McpToolDef<MainBrainMcpToolName>[] =
  MAIN_BRAIN_MCP_TOOL_NAMES.map(name => {
    const tool = MAIN_BRAIN_SPEC_MAP[name], inputSchema = advertisedSchema(tool.inputSchema);
    if (name === "kulo_memory") {
      // Some clients keep only flat properties, so also describe the requirement on query.
      inputSchema.properties!.limit = tool.inputSchema.properties!.limit!;
      inputSchema.if = { properties: { action: { const: "history_search" } } };
      inputSchema.then = { required: ["query"], properties: { query: { pattern: "\\S" } } };
    }
    // MCP defaults readOnlyHint to false. Keep explicit read-only annotations and the closed-world hint.
    const annotations = tool.annotations.readOnlyHint ? tool.annotations : { openWorldHint: false as const };
    return { ...tool, inputSchema, annotations };
  });

/** Use the same first-page and size conventions for ACP permission checks and MCP dispatch. */
export function normalizeMainBrainMemoryArgs(name: string, args: unknown): unknown {
  if (name !== "kulo_memory" || !isObj(args) || args.action !== "history_search") return args;
  const page = { ...args };
  if (page.cursor === "") delete page.cursor;
  if (typeof page.limit === "number" && Number.isSafeInteger(page.limit) && page.limit > 20) page.limit = 20;
  return page;
}

// An ACP denial ends some clients' turns. A recognized read-only input mistake can
// instead receive a local error. Never forward these requests or discard their filters.
const readMistakeSchema = O({
  action: E(["recall", "history_search"]), query: S(3000, 0), query_text: S(1024), scope: MAIN_BRAIN_SPEC_MAP.kulo_memory.inputSchema.properties!.scope!,
  after: S(64), before: S(64), date: S(64), since: S(64), until: S(64), limit: I(1, 20),
  role: E(["user", "assistant"]), budget: E(["low", "mid", "high"]),
  sort: E(["relevance", "chronological", "newest"]), sort_by: S(32), offset: I(0, Number.MAX_SAFE_INTEGER),
  mode: E(["phrase", "keywords"]), cursor: S(1024),
}, ["action"]);
const readLimitMistake = O({
  action: E(["history_read"]), ref: S(64), offset: I(0, Number.MAX_SAFE_INTEGER),
  limit: I(1, 6000), length: I(1, 6000), maxChars: I(1, 6000),
}, ["action", "ref"]);
const readRefMistake = O({
  action: E(["history_read"]), id: S(64), source_ref: S(64), offset: I(0, Number.MAX_SAFE_INTEGER), max_chars: I(1, 6000),
}, ["action"]);
export function memoryReadInputHint(name: string, args: unknown): string | undefined {
  if (name !== "kulo_memory" || !isObj(args)) return;
  if (Object.keys(args).length === 0) {
    return 'No memory was read or written. Set action explicitly. If history is enabled, use {"action":"history_recent"} for a recap of this chat or action=history_search with query for a topic. Otherwise answer from context. Do not repeat earlier work.';
  }
  if (args.action === undefined && nonBlank(args.query)
    && Object.keys(args).every(k => ["query", "limit", "sort", "after", "before"].includes(k))
    && [args.after, args.before].every(x => x === undefined || (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)))
    && validateMainBrainToolArguments(name, { ...args, action: "history_search" })) {
    return "No search was run. Supply action=history_search for original messages, or action=recall for summaries.";
  }
  if (args.action === "history_read" && validBySchema(args, readRefMistake, true)
    && (args.id === undefined) !== (args.source_ref === undefined) && parseHistoryCitationRef(args.id ?? args.source_ref)) {
    return "No history was read. Send the exact source identifier as ref, with optional offset and max_chars.";
  }
  if (args.action === "history_read" && parseHistoryCitationRef(args.ref) && validBySchema(args, readLimitMistake, true)
    && ["limit", "length", "maxChars"].filter(k => Object.hasOwn(args, k)).length === 1) {
    return "No history was read. Retry history_read with the exact ref, optional offset and max_chars (1–6000) only.";
  }
  if (!validBySchema(args, readMistakeSchema, true)) return;
  if (args.query_text !== undefined) {
    if (args.action !== "history_search" || !nonBlank(args.query_text)) return;
    return "No search was run. Send a single query field for the search text. Omit query_text.";
  }
  if (args.offset !== undefined) {
    if (args.action !== "history_search") return;
    return "No search was run. Repeat the same history_search with cursor=nextCursor from the previous result, without offset.";
  }
  if (args.sort === "newest" || args.sort_by !== undefined) {
    if (args.action !== "history_search") return;
    return "No search was run. Use only sort=relevance or sort=chronological (oldest first). Omit sort_by.";
  }
  if (args.date !== undefined || args.since !== undefined || args.until !== undefined) {
    return "No search was run. Use after and before (YYYY-MM-DD) for dates. For one day set both to that day.";
  }
  if (args.action === "history_search" && !nonBlank(args.query)) {
    return "No search was run. history_search requires a nonempty query. For an explicit recap of this chat use history_recent with only limit. For capability questions answer without a lookup.";
  }
}

export function mainBrainReadInputHint(name: string, args: unknown): string | undefined {
  if (name === "kulo_tasks" && isObj(args) && (args.action === "inspect" || args.action === "diff")
    && (args.task_id === undefined || (typeof args.task_id === "string" && !args.task_id.trim()))
    && Object.keys(args).every(k => ["action", "task_id", "file_path"].includes(k))
    && validBySchema({ ...args, task_id: "_" }, mainValidators.get(name)!, true)) {
    return "No task was read. Copy task_id from the dispatch receipt or kulo_tasks(action='status') and retry this lookup. Do not repeat the work.";
  }
  return memoryReadInputHint(name, args);
}

function mainBrainInvalidInputHint(name: string, args: unknown): string | undefined {
  if (isObj(args) && name === "kulo_tasks" && typeof args.action === "string" && ["steer", "stop", "apply", "approve_permission", "transfer"].includes(args.action) && !nonBlank(args.task_id)) {
    return "No action taken. This operation requires the exact task_id from the current event, dispatch receipt or kulo_tasks(action='status').";
  }
  if (isObj(args) && name === "kulo_dispatch" && Object.hasOwn(args, "workspace_dir")) {
    return "No action taken. Use project_id for an authorized directory. Never pass a raw path.";
  }
  if (isObj(args) && name === "kulo_dispatch" && ["agent", "role", "model_id", "model_override", "provider_override"].some(k => Object.hasOwn(args, k))) {
    return "No action taken. Use your own configured model. Only Kulo may select a member_id from kulo_tasks(action='members'). If unavailable, explain why and stop.";
  }
  return mainBrainReadInputHint(name, args);
}

export function validateMainBrainToolArguments(name: string, value: unknown): value is Record<string, unknown> {
  const schema = mainValidators.get(name);
  if (!schema || !isObj(value) || !validBySchema(value, schema, true)) return false;
  if (name === "kulo_batch_read") return nonBlank(value.code) && Buffer.byteLength(String(value.code)) <= 16384;
  if (name === "kulo_evolve" && value.include_delivery_replies !== undefined && value.action !== "observe") return false;
  if (name === "kulo_memory") {
    if (value.action === "history_recent") return Object.keys(value).every(k => k === "action" || k === "limit");
    if (value.action === "history_read") return !!parseHistoryCitationRef(value.ref)
      && Object.keys(value).every(k => ["action", "ref", "offset", "max_chars"].includes(k));
    if (value.ref !== undefined || value.offset !== undefined || value.max_chars !== undefined) return false;
    if (value.action === "history_search") {
      const maxLen = value.mode === "phrase" ? 256 : 1024;
      return typeof value.query === "string" && nonBlank(value.query) && value.query.length <= maxLen;
    }
    if (value.cursor !== undefined || value.mode !== undefined || value.sort !== undefined || value.role !== undefined) return false;
    if (value.action === "retain") return nonBlank(value.content);
    return nonBlank(value.query) || (value.action === "recall" && (nonBlank(value.after) || nonBlank(value.before)));
  }
  if (name === "kulo_dispatch") {
    return nonBlank(value.goal) && (value.repeat_every_seconds === undefined || nonBlank(value.execute_at))
      && (value.member_id === undefined || nonBlank(value.member_id))
      && !(value.read_only === true && value.workspace_mode !== undefined && value.workspace_mode !== "read_only");
  }
  if (name === "kulo_tasks") {
    const act = value.action;
    if (act === "conversation") return Object.keys(value).every(k => k === "action" || k === "limit");
    if (value.limit !== undefined) return false;
    if (act === "status" || act === "environment" || act === "members") return true;
    if (act === "inspect" || act === "stop" || act === "diff" || act === "apply") return nonBlank(value.task_id);
    if (act === "steer") return nonBlank(value.task_id) && nonBlank(value.text);
    if (act === "transfer") {
      return nonBlank(value.task_id) && (value.mode === "supervisor" || value.mode === "owner")
        && (value.member_id === undefined || nonBlank(value.member_id));
    }
    if (act === "approve_permission") {
      return nonBlank(value.task_id) && nonBlank(value.permission_id) && typeof value.run_epoch === "number"
        && (value.mode === undefined || value.mode === "decide" || value.mode === "ask_user")
        && (value.mode === "ask_user" || nonBlank(value.choice_id));
    }
    return act === "decide_host_action" && nonBlank(value.request_id) && nonBlank(value.decision);
  }
  if (name === "kulo_messages") {
    const act = value.action;
    if (act !== "digests" && typeof value.hours === "number" && value.hours > 336) return false;
    if (act === "event_read") return Array.isArray(value.event_ids) && value.event_ids.length > 0;
    if (act === "lark_read") return nonBlank(value.chat_id);
    if (act === "lark_propose_reply") {
      return nonBlank(value.chat_id) && nonBlank(value.text)
        && (value.reply_to_message_id === undefined || nonBlank(value.reply_to_message_id));
    }
    if (act === "spark_thread") return nonBlank(value.thread_id);
    if (act === "spark_propose_draft") return nonBlank(value.body);
    return true;
  }
  if (name === "kulo_schedule") {
    const act = value.action;
    if (act === "prefs_read") return Object.keys(value).every((k) => k === "action");
    if (act === "prefs_write") {
      return nonBlank(value.summary)
        && typeof value.directory_revision === "number"
        && nonBlank(value.expected_sha256)
        && ((typeof value.content === "string" && value.backup_id === undefined)
          || (nonBlank(value.backup_id) && value.content === undefined));
    }
    if (
      value.content !== undefined || value.summary !== undefined || value.directory_revision !== undefined
      || value.expected_sha256 !== undefined || value.backup_id !== undefined || value.expected_preferences_revision !== undefined
    ) {
      return false;
    }
    if (typeof act === "string" && act.startsWith("plan_")) {
      if (value.plan_version !== undefined || value.checkin_id !== undefined || value.rule_id !== undefined) return false;
      if (act === "plan_list") return value.id === undefined && value.plan_json === undefined;
      if (act === "plan_history") return nonBlank(value.id) && value.plan_json === undefined;
      return (act === "plan_create" || act === "plan_change" || act === "plan_pause_until")
        && value.id === undefined && isJsonObjectString(value.plan_json);
    }
    if (value.id !== undefined || value.plan_json !== undefined) return false;
    if (act === "checkin_create") return nonBlank(value.title) && nonBlank(value.instruction) && nonBlank(value.schedule_kind);
    if (act === "checkin_skip" || act === "checkin_move") return nonBlank(value.checkin_id) && value.plan_version !== undefined &&
      value.expected_at !== undefined && (act === "checkin_move") === (value.next_at !== undefined);
    if (act === "checkin_update" || act === "checkin_pause" || act === "checkin_resume" || act === "checkin_delete") return nonBlank(value.checkin_id);
    if (act === "watch_update" || act === "watch_pause" || act === "watch_resume" || act === "watch_delete") return nonBlank(value.rule_id);
    return true;
  }
  if (name === "kulo_life") {
    if (value.params_json !== undefined && !isJsonObjectString(value.params_json)) return false;
    const act = value.action;
    if (act === "health_workout_detail") return nonBlank(value.workout_id);
    if (act === "ha_get_automation" || act === "ha_get_traces" || act === "ha_propose_delete_automation") return nonBlank(value.config_id);
    if (act === "ha_get_history") return Array.isArray(value.entity_ids) && value.entity_ids.length > 0;
    if (act === "ha_announce") return nonBlank(value.text);
    if (act === "ha_call_service" || act === "ha_propose_action") return nonBlank(value.domain) && nonBlank(value.service);
    if (act === "ha_propose_automation" || act === "health_profile_update" || act === "health_log_training" || act === "health_update_training") {
      return nonBlank(value.params_json);
    }
    if (act === "expression_set") return nonBlank(value.face);
    return true;
  }
  if (name === "kulo_connections") {
    const act = value.action ?? "list";
    if (act === "list") return true;
    if (act === "decide") return nonBlank(value.request_id) && (value.decision === "approve" || value.decision === "reject");
    if (act === "grant") return nonBlank(value.ticket_id) && Array.isArray(value.connection_ids) && value.connection_ids.length > 0;
    if (act === "describe") return nonBlank(value.connection_id) && typeof value.expected_revision === "number";
    if (act !== "use" || !nonBlank(value.connection_id) || !nonBlank(value.operation)) return false;
    if (value.params_json !== undefined && !isJsonObjectString(value.params_json)) return false;
    if (value.operation === "ssh") return nonBlank(value.command);
    if (value.operation === "http") return nonBlank(value.path);
    return nonBlank(value.sub_action);
  }
  if (name === "kulo_present") {
    const act = value.action;
    if (act === "report_progress") return nonBlank(value.text) && (value.text as string).length <= 240
      && nonBlank(value.evidence) && Object.keys(value).every(k => ["action", "text", "evidence"].includes(k));
    if (act === "ui_show") return nonBlank(value.title) && isJsonObjectString(value.spec_json);
    if (act === "ui_update") return nonBlank(value.card_id) && typeof value.revision === "number" && nonBlank(value.title) && isJsonObjectString(value.spec_json);
    if (act === "diagram") return nonBlank(value.title) && nonBlank(value.svg) && nonBlank(value.fallback_text);
    if (act === "publish_asset" || act === "inspect_asset") return nonBlank(value.asset_id) || nonBlank(value.path);
    if (act === "synthesize_speech") return nonBlank(value.text);
    if (act === "generate_image" || act === "generate_video") return nonBlank(value.operation_id) && nonBlank(value.prompt);
    return act === "media_status";
  }
  return validateSharedToolSemantics(name, value);
}

export function startMainBrainMcp(o: MainBrainMcpOptions): Promise<MainBrainMcpServer> {
  if (!validBaseScope(o) || !Number.isSafeInteger(o.conversationId) || o.conversationId < 0 || !o.turnToken) {
    return Promise.reject(new Error("Invalid main-brain MCP scope"));
  }
  const allowSet = o.enabledTools !== undefined ? new Set(o.enabledTools) : undefined;
  const tools = allowSet ? MAIN_BRAIN_MCP_TOOLS.filter((t) => allowSet.has(t.name)) : MAIN_BRAIN_MCP_TOOLS;
  const enabledNames = new Set<string>(tools.map((t) => t.name));
  return startLoopbackMcp({
    serverName: MAIN_BRAIN_MCP_SERVER_NAME, label: "main-brain",
    instructions: tools.length
      ? `Kulo main-brain controls: ${tools.map((t) => t.name).join(", ")}.`
      : "Kulo main-brain controls: none enabled.",
    tools, redact: o.redact, requestTimeoutMs: 90_000,
    normalizeArgs: normalizeMainBrainMemoryArgs, invalidArgsHint: mainBrainInvalidInputHint,
    validateArgs: (name, args): args is Record<string, unknown> =>
      enabledNames.has(name) && validateMainBrainToolArguments(name, args),
    invoke: (name, args, callId) => o.handler({
      ...(callId && { callId }), scopeKind: "main", runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd,
      allowSubagents: false, conversationId: o.conversationId, turnToken: o.turnToken,
      name: name as MainBrainMcpToolName, args,
    }),
  });
}
