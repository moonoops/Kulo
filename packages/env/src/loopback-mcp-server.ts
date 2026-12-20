import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import {
  ANDROID_ACTIONS, EXTERNAL_AGENT_MCP_TOOL_NAMES, MAIN_BRAIN_MCP_TOOL_NAMES, isExactModelId, redactSensitiveText,
  type ExternalAgentMcpToolName, type MainBrainMcpToolName,
} from "@kulo/protocol";
import { CTRL_RE, errMsg, FORBIDDEN, isObj } from "./external-agent-rpc.js";
import { closeServer, listenServer, readBoundedBody, safeTokenEqual, tryJson } from "./platform-fs.js";
export { readBoundedBody, safeTokenEqual } from "./platform-fs.js";

const BODY_LIMIT = 256 * 1024;
const RESULT_LIMIT = 128 * 1024;

interface SchemaField {
  type: string; description?: string; minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number; minItems?: number; maxItems?: number; enum?: readonly string[];
  items?: SchemaField; properties?: Record<string, SchemaField>;
  required?: readonly string[]; additionalProperties?: boolean;
}
interface McpToolDef<N extends string = string> {
  readonly name: N; readonly description: string; readonly inputSchema: SchemaField;
  readonly annotations: { readonly readOnlyHint: boolean; readonly openWorldHint: false };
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
  port: number; close(): Promise<void>;
}

async function startLoopbackMcp<N extends string>(cfg: {
  serverName: N; label: string; instructions: string; tools: readonly McpToolDef[];
  validateArgs: (name: string, args: unknown) => args is Record<string, unknown>;
  invoke: (name: string, args: Record<string, unknown>, callId?: string) => Promise<unknown>;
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
    const badFetchSite = req.headers["sec-fetch-site"] === "cross-site";
    if (req.headers.host !== host || req.url !== "/mcp" || badOrigin || badFetchSite) return send(res, 403);
    if (!safeTokenEqual(req.headers.authorization, bearer)) return send(res, 401);
    if (req.method === "HEAD") return send(res, 200);
    if (req.method === "OPTIONS") {
      res.setHeader("Allow", "HEAD, OPTIONS, POST, DELETE");
      return send(res, 204);
    }
    if (req.method === "DELETE") return send(res, 204);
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
    const args = isObj(params) ? (params.arguments === undefined ? {} : params.arguments) : undefined;
    if (!isObj(params) || typeof params.name !== "string" || !allowed.has(params.name) || !cfg.validateArgs(params.name, args)) {
      return fail(-32602, `Invalid ${cfg.label} tool or arguments`);
    }
    try {
      const callId = id == null ? undefined : createHash("sha256").update(JSON.stringify([typeof id, id])).digest("hex");
      const serialized = JSON.stringify(await cfg.invoke(params.name, args, callId));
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

const browserStepSchema = O({
  action: E(["click", "fill", "type", "scroll", "wait", "back", "forward", "get-url", "get-text", "snapshot"]),
  ref: S(64), text: S(20_000, 0), direction: E(DIRS), amount: I(1, 4000),
  timeout_ms: I(100, 15_000), mode: E(SNAP_MODES),
}, ["action"]);

const makeBrowserTool = () => T("kulo_browser", "Operate shared browser session (`status`/`open`/`snapshot`/`get-url`/`get-text`/`click`/`fill`/`type`/`scroll`/`wait`/`back`/`forward`/`batch`/`close`/`handoff`).", O({
  action: E(["status", "open", "snapshot", "get-url", "get-text", "click", "fill", "type", "scroll", "wait", "back", "forward", "batch", "close", "handoff"]),
  profile_ref: S(64), url: S(4096), ref: S(64), text: S(20_000, 0), direction: E(DIRS),
  amount: I(1, 4000), timeout_ms: I(100, 15_000), snapshot: B(), snapshot_mode: E(SNAP_MODES),
  steps: A(browserStepSchema, 5), reason: S(400),
}, ["action"]), false);

const makeDesktopTool = () => T("kulo_desktop", "Operate desktop application accessibility tree (`status`/`snapshot`/`click`/`type`/`set-value`/`scroll`/`wait`/`close`/`handoff`).", O({
  action: E(["status", "snapshot", "click", "type", "set-value", "scroll", "wait", "close", "handoff"]),
  app: S(256), ref: S(128), text: S(20_000, 0), direction: E(DIRS), amount: I(1, 20), timeout_ms: I(200, 15_000), reason: S(400),
}, ["action"]), false);

const makeAndroidTool = () => T("kulo_android", "Inspect or control paired Android device (`list_devices` or any Android action).", O({
  action: E(["list_devices", ...ANDROID_ACTIONS]),
  device_id: S(100), args_json: S(65_536), stage_for_user: B(),
  ref: S(200), text: S(16_000, 0), package_name: S(256), url: S(4096),
  direction: E(DIRS), query: S(1000), image: B(), marks: B(), reason: S(500),
}, ["action"]), false);

const makeSkillTool = (actions: readonly string[]) => T("kulo_skill", "List, read, materialize, or manage Kulo skills.", O({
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
  if (act === "click") return nonBlank(step.ref);
  if (act === "fill" || act === "type") return nonBlank(step.ref) && typeof step.text === "string";
  if (act === "scroll") return nonBlank(step.direction);
  if (act === "wait") return nonBlank(step.ref) !== nonBlank(step.text);
  return true;
}

function validateSharedToolSemantics(name: string, value: Record<string, unknown>): boolean {
  if (name === "kulo_browser") {
    const act = value.action;
    if (act === "open") return isHttpUrl(value.url);
    if (act === "click") return nonBlank(value.ref);
    if (act === "fill" || act === "type") return nonBlank(value.ref) && typeof value.text === "string";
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
  hasConnections?: boolean; memoryEnabled?: boolean; memoryMode?: "hindsight" | "builtin";
  browserPoolEnabled?: boolean; desktopEnabled?: boolean; androidAvailable?: boolean;
  enabledTools?: readonly string[];
}
export interface ExternalAgentMcpInvocation extends ExternalAgentMcpScope { name: string; args: Record<string, unknown> }
export interface ExternalAgentMcpOptions extends ExternalAgentMcpScope {
  handler: (inv: ExternalAgentMcpInvocation) => Promise<unknown>; redact?: (t: string) => string;
}
export type ExternalAgentMcpServer = LoopbackMcpServer<string>;

type ExtGroup = "core" | "collab" | "bmem" | "mem" | "conn" | "browser" | "desktop" | "android" | "skill" | "web" | "living";
const EXT_SPEC_MAP: { [K in ExternalAgentMcpToolName]: readonly [ExtGroup, McpToolDef<K>] } = {
  kulo_task_context: ["core", T("kulo_task_context", "Read task metadata and workspace paths.", O({}), true)],
  kulo_task_report: ["core", T("kulo_task_report", "Report progress, blocked question, or final results/files.", O({
    state: E(["progress", "blocked", "ready", "failed"]), summary: S(4000), deliverable: S(60_000), question: S(2000),
    files: A(O({ path: S(4096), name: S(180), mime_type: S(120), caption: S(500) }, ["path"])),
    proposed_facts: A(O({ title: S(240), content: S(8000), category: S(64) }, ["content"]), 16),
  }, ["state", "summary"]), false)],
  kulo_agents: ["collab", T("kulo_agents", "List eligible collaboration agents.", O({}), true)],
  kulo_request_collaboration: ["collab", T("kulo_request_collaboration", "Dispatch child task to eligible agent.", O({
    request_id: S(120), agent_id: S(120), goal: S(16_000), acceptance: S(4000),
  }, ["request_id", "agent_id", "goal"]), false)],
  kulo_child_task: ["collab", T("kulo_child_task", "Read child task state and result.", O({ task_id: S(120) }, ["task_id"]), true)],
  kulo_collab_call: ["collab", T("kulo_collab_call", "Call a peer or specialist agent for bounded synchronous or async collaboration.", O({
    request_id: S(120), agent_id: S(120), goal: S(16_000), acceptance: S(4000),
    mode: E(["sync_wait", "async_report"]), timeout_ms: I(1000, 300_000),
  }, ["request_id", "agent_id", "goal"]), false)],
  kulo_memory_recall: ["bmem", T("kulo_memory_recall", "Recall shared project memory.", O({ query: S(3000), budget: E(["low", "mid", "high"]), max_tokens: I(100, 4000) }, ["query"]), true)],
  kulo_memory_search_pages: ["mem", T("kulo_memory_search_pages", "Search Knowledge Pages.", O({ query: S(2000) }, ["query"]), true)],
  kulo_memory_read_page: ["mem", T("kulo_memory_read_page", "Read Knowledge Page by ID.", O({ page_id: S(240) }, ["page_id"]), true)],
  kulo_memory_ingest: ["bmem", T("kulo_memory_ingest", "Retain verified project facts.", O({ title: S(240), content: S(24_000) }, ["title", "content"]), false)],
  kulo_memory_reflect: ["mem", T("kulo_memory_reflect", "Synthesize rationale from memory.", O({ query: S(2000), budget: E(["low", "mid", "high"]) }, ["query"]), true)],
  kulo_connections: ["conn", T("kulo_connections", "List authorized connections.", O({}), true)],
  kulo_connection_use: ["conn", T("kulo_connection_use", "Run authorized connection action.", O({
    connection_id: S(256), operation: E(["ssh", "http", "app", "mcp", "information"]),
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
    if (g === "collab") return Boolean(o.allowSubagents);
    if (g === "bmem") return allowSet ? o.memoryEnabled !== false : Boolean(o.memoryEnabled);
    if (g === "mem") return (allowSet ? o.memoryEnabled !== false : Boolean(o.memoryEnabled)) && o.memoryMode !== "builtin";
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
    hasAny("kulo_agents", "kulo_request_collaboration", "kulo_child_task", "kulo_collab_call") ? "Use kulo_agents/kulo_request_collaboration/kulo_child_task/kulo_collab_call when needed." : "",
    hasAny("kulo_memory_recall", "kulo_memory_ingest") ? "Use kulo_memory_* for shared project memory." : "",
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
      if (name === "kulo_collab_call") return nonBlank(args.request_id) && nonBlank(args.agent_id) && nonBlank(args.goal);
      return true;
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
  kulo_memory: T("kulo_memory", "Recall facts by query or UTC after/before (YYYY-MM-DD). Limit to 3-4 searches. Retain proposes one fact (2-120 chars, no secrets). Do not report pending_review as saved. For authorized quotes use history_search (query up to 256 chars, personal or project scope, nextCursor), then history_read by ref. Preserve citation, verify dates/counts and disclose gaps.", O({
    action: E(["recall", "retain", "history_search", "history_read"]), query: S(3000, 0), content: S(16_000), budget: E(["low", "mid", "high"]),
    after: S(64), before: S(64), limit: I(1, 20), scope: E(["global", "project", "topic", "conversation", "personal"]),
    mode: E(["phrase", "keywords"]), ref: S(40), cursor: S(1024), offset: I(0, Number.MAX_SAFE_INTEGER), max_chars: I(1, 6000),
  }, ["action"]), false),
  kulo_dispatch: T("kulo_dispatch", "Delegate to an external specialist. For exact models use agent + model_id from kulo_tasks environment. Prefer default workspace_mode, inline_wait_ms up to 24000. If background_running, inform the user and end the turn. Do not poll. Await Kulo relay.", O({
    goal: S(16_000), target_device: S(120), target_scope: E(["hub_local", "sender_device"]),
    project_id: S(120), agent: S(200), model_id: S(256), task_kind: E(["coding", "debugging", "review", "architecture", "design", "research", "writing", "general"]),
    read_only: B(), workspace_dir: S(4096), workspace_mode: E(["staged", "direct", "read_only"]),
    inline_wait_ms: I(0, 24_000), scope: S(4000),
    acceptance: S(4000), attachments: A(S(200)), execute_at: S(64), repeat_every_seconds: I(1, 31_536_000), preference_ids: A(S(128), 16),
  }, ["goal"]), false),
  kulo_tasks: T("kulo_tasks", "Inspect, steer or stop tasks, review staged changes and approvals. Environment lists devices, projects and agents. Ready means finished. Check pending diffs before reporting applied.", O({
    action: E(["status", "inspect", "steer", "stop", "diff", "apply", "approve_permission", "decide_host_action", "environment"]),
    task_id: S(120), reason: S(500), text: S(8000), interrupt: B(),
    file_path: S(4096), paths: A(S(4096), 256), allow_conflicts: B(), ask_user: B(), command_id: S(200),
    permission_id: S(200), run_epoch: I(1, 10_000), mode: E(["decide", "ask_user"]), choice_id: S(200),
    request_id: S(200), decision: E(["approve", "deny", "ask_user"]),
  }, ["action"]), false),
  kulo_messages: T("kulo_messages", "Read notification digests/events, Feishu/Lark direct bridge, Spark Mail, or propose L2 reply/draft cards.", O({
    action: E([
      "digests", "event_read", "lark_status", "lark_sync", "lark_chats", "lark_read", "lark_search",
      "lark_propose_reply", "spark_status", "spark_emails", "spark_search", "spark_thread", "spark_events",
      "spark_propose_draft",
    ]),
    query: S(500), app: S(120), hours: I(1, 336), limit: I(1, 50), event_ids: A(S(160), 10),
    profile: S(120), chat_id: S(160), text: S(4000), title: S(120),
    env_id: S(120), thread_id: S(200), folder: S(120), unread: B(),
    from: S(200), to: S(200), subject: S(240), body: S(8000),
  }, ["action"]), false),
  kulo_schedule: T("kulo_schedule", "Manage recurring check-ins, watch rules and quiet hours. For checkin_skip/checkin_move pass plan_version=version, expected_at=nextRunAt, next_at (move only, epoch ms). Set sources for required connectors, preference_ids for confirmed dependencies. Use delivery=always for promised reports, lark_changes only for change-only Lark monitoring.", O({
    action: E([
      "checkin_list", "checkin_create", "checkin_update", "checkin_pause", "checkin_resume", "checkin_delete", "checkin_skip", "checkin_move",
      "watch_list", "watch_create", "watch_update", "watch_pause", "watch_resume", "watch_delete", "set_quiet_hours",
    ]),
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
    quiet_timezone: S(128), allow_watch_rules: B(),
  }, ["action"]), false),
  kulo_life: T("kulo_life", "Query or update Apple Health, Home Assistant smart home controls, and agent expression.", O({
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
  kulo_connections: T("kulo_connections", "List saved connections, invoke authorized actions, decide worker requests, grant access, or update metadata.", O({
    action: E(["list", "use", "decide", "grant", "describe"]),
    connection_id: S(256), operation: E(["ssh", "http", "app", "mcp", "information"]),
    command: S(32_000), timeout_ms: I(1000, 600_000), path: S(4096), method: E(HTTP_METHODS),
    body: S(64_000, 0), content_type: S(256), sub_action: S(64), params_json: S(65_536),
    request_id: S(120), decision: E(["approve", "reject"]),
    ticket_id: S(120), connection_ids: A(S(256), 32),
    expected_revision: I(1, 1_000_000_000), category: E(["credential", "information"]),
    name: S(120), type_label: S(120), instructions: S(8000),
  }, []), false),
  kulo_web: makeWebTool(),
  kulo_present: T("kulo_present", "Present rich UI cards, inline diagrams, media assets, spoken TTS, or image/video generation.", O({
    action: E(["ui_show", "ui_update", "diagram", "publish_asset", "inspect_asset", "synthesize_speech", "generate_image", "generate_video", "media_status"]),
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
// Leave repetitive string length hints off the model-facing copy. The full schema remains
// authoritative for every call. Keep text budgets, enums, required keys and nested shapes.
function advertisedSchema(field: SchemaField, name?: string): SchemaField {
  const out = { ...field };
  if (out.type === "string") {
    delete out.minLength;
    if (out.maxLength !== undefined && out.maxLength <= 256 && name !== "ref") delete out.maxLength;
  }
  if (out.items) out.items = advertisedSchema(out.items);
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, f]) => [k, advertisedSchema(f, k)]));
  return out;
}
const mainValidators = new Map<string, SchemaField>(MAIN_BRAIN_MCP_TOOL_NAMES.map(n => [n, MAIN_BRAIN_SPEC_MAP[n].inputSchema]));
export const MAIN_BRAIN_MCP_TOOLS: readonly McpToolDef<MainBrainMcpToolName>[] =
  MAIN_BRAIN_MCP_TOOL_NAMES.map(name => ({ ...MAIN_BRAIN_SPEC_MAP[name], inputSchema: advertisedSchema(MAIN_BRAIN_SPEC_MAP[name].inputSchema) }));

export function validateMainBrainToolArguments(name: string, value: unknown): value is Record<string, unknown> {
  const schema = mainValidators.get(name);
  if (!schema || !isObj(value) || !validBySchema(value, schema, true)) return false;
  if (name === "kulo_memory") {
    if (value.action === "history_read") return typeof value.ref === "string" && /^[a-f0-9]{40}$/.test(value.ref)
      && Object.keys(value).every(k => ["action", "ref", "offset", "max_chars"].includes(k));
    if (value.ref !== undefined || value.offset !== undefined || value.max_chars !== undefined) return false;
    if (value.action === "history_search") return typeof value.query === "string" && nonBlank(value.query) && value.query.length <= 256;
    if (value.cursor !== undefined || value.mode !== undefined) return false;
    if (value.action === "retain") return nonBlank(value.content);
    return nonBlank(value.query) || (value.action === "recall" && (nonBlank(value.after) || nonBlank(value.before)));
  }
  if (name === "kulo_dispatch") {
    return nonBlank(value.goal) && (value.repeat_every_seconds === undefined || nonBlank(value.execute_at))
      && (value.model_id === undefined || (nonBlank(value.agent) && isExactModelId(value.model_id)))
      && !(value.read_only === true && value.workspace_mode !== undefined && value.workspace_mode !== "read_only");
  }
  if (name === "kulo_tasks") {
    const act = value.action;
    if (act === "status" || act === "environment") return true;
    if (act === "inspect" || act === "stop" || act === "diff" || act === "apply") return nonBlank(value.task_id);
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
    if (value.operation === "information") return value.sub_action === undefined || value.sub_action === "read";
    return nonBlank(value.sub_action);
  }
  if (name === "kulo_present") {
    const act = value.action;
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
    validateArgs: (name, args): args is Record<string, unknown> =>
      enabledNames.has(name) && validateMainBrainToolArguments(name, args),
    invoke: (name, args, callId) => o.handler({
      ...(callId && { callId }), scopeKind: "main", runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd,
      allowSubagents: false, conversationId: o.conversationId, turnToken: o.turnToken,
      name: name as MainBrainMcpToolName, args,
    }),
  });
}
