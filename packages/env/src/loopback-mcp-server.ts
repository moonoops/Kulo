import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  EXTERNAL_AGENT_MCP_TOOL_NAMES, MAIN_BRAIN_MCP_TOOL_NAMES, redactSensitiveText,
  type ExternalAgentMcpToolName, type MainBrainMcpToolName,
} from "@kulo/protocol";
import { errMsg, isObj } from "./external-agent-rpc.js";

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

export function safeTokenEqual(actual: unknown, expected: Buffer | string): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(actual), b = Buffer.isBuffer(expected) ? expected : Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function readBoundedBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((bytes += data.length) > limit) {
      req.resume();
      throw Object.assign(new Error("Payload too large"), { code: "BODY_LIMIT" });
    }
    chunks.push(data);
  }
  return Buffer.concat(chunks);
}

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
  let closed = false, port = 0, closing: Promise<void> | undefined;
  const redact = (v: string) => redactSensitiveText(cfg.redact?.(v) ?? v);
  const send = (res: http.ServerResponse, status: number, body?: unknown) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      "Content-Type": "application/json", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", ...(status >= 400 ? { Connection: "close" } : {}),
    });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const host = `127.0.0.1:${port}`;
    if (closed) return send(res, 503);
    if (req.headers.host !== host || req.url !== "/mcp" || (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)) return send(res, 403);
    if (!safeTokenEqual(req.headers.authorization, bearer)) return send(res, 401);
    if (req.method === "DELETE") return send(res, 204);
    if (req.method !== "POST") { res.setHeader("Allow", "POST, DELETE"); return send(res, 405); }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return send(res, 415);
    if (Number(req.headers["content-length"] ?? 0) > BODY_LIMIT) return send(res, 413);

    let raw: Buffer;
    try { raw = await readBoundedBody(req, BODY_LIMIT); }
    catch (e) { return send(res, (e as { code?: string })?.code === "BODY_LIMIT" ? 413 : 400); }
    if (closed) return send(res, 503);

    let msg: unknown;
    try { msg = JSON.parse(raw.toString("utf8")); }
    catch { return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }); }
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

    const params = msg.params, args = isObj(params) ? (params.arguments ?? {}) : undefined;
    if (!isObj(params) || typeof params.name !== "string" || !allowed.has(params.name) || !cfg.validateArgs(params.name, args)) {
      return fail(-32602, `Invalid ${cfg.label} tool or arguments`);
    }
    try {
      const serialized = JSON.stringify(await cfg.invoke(params.name, args));
      if (serialized === undefined || Buffer.byteLength(serialized) > RESULT_LIMIT) throw new Error(`${cfg.label} result unbounded`);
      reply({ content: [{ type: "text", text: redact(serialized) }] });
    } catch (e) {
      reply({ isError: true, content: [{ type: "text", text: redact(errMsg(e, `${cfg.label} tool failed`)).slice(0, 2000) }] });
    }
  });

  server.requestTimeout = cfg.requestTimeoutMs; server.headersTimeout = 10_000;
  await new Promise<void>((ok, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", rej); ok(); });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") { server.close(); throw new Error(`Unable to bind ${cfg.label} MCP`); }
  port = addr.port;
  return {
    server: { name: cfg.serverName, url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: "Authorization", value: bearer.toString() }] },
    port,
    close: () => (closing ??= (closed = true, new Promise<void>((ok, rej) => {
      server.close((e) => (e ? rej(e) : ok()));
      server.closeAllConnections();
    }))),
  };
}

const validBaseScope = (o: { runId: string; taskId: string; runEpoch: number; cwd: string }) =>
  Boolean(o.runId && o.taskId && Number.isSafeInteger(o.runEpoch) && o.runEpoch >= 1 && o.cwd);

// --- External Agent Task MCP Manifest ---

export interface ExternalAgentMcpScope {
  runId: string; taskId: string; runEpoch: number; cwd: string; allowSubagents: boolean;
  hasConnections?: boolean; memoryEnabled?: boolean; memoryMode?: "hindsight" | "builtin";
}
export interface ExternalAgentMcpInvocation extends ExternalAgentMcpScope { name: string; args: Record<string, unknown>; }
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
    validateArgs: (name, args): args is Record<string, unknown> => Boolean(byName.get(name) && validBySchema(args, byName.get(name)!.inputSchema, false)),
    invoke: (name, args) => o.handler({ runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd, allowSubagents: o.allowSubagents, name, args }),
  });
}

// --- Main Brain MCP Manifest ---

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
  T("kulo_dispatch", "Dispatch device/code/file/terminal task to an agent.", O({
    goal: S(16_000), target_device: S(120), project_id: S(120), agent: S(120),
    read_only: { type: "boolean" }, scope: S(4000), acceptance: S(4000), attachments: A(S(200)),
  }, ["goal"]), false),
  T("kulo_tasks", "Inspect or stop background tasks.", O({ action: E(["status", "stop"]), task_id: S(120) }, ["action"]), false),
];
export const MAIN_BRAIN_MCP_DEFINED_TOOL_NAMES: readonly MainBrainMcpToolName[] = MAIN_BRAIN_MCP_TOOLS.map((t) => t.name);
void (MAIN_BRAIN_MCP_TOOL_NAMES satisfies readonly MainBrainMcpToolName[]);

const nonBlank = (v: unknown) => typeof v === "string" && v.trim().length > 0;

export function validateMainBrainToolArguments(name: string, value: unknown): value is Record<string, unknown> {
  const def = MAIN_BRAIN_MCP_TOOLS.find((t) => t.name === name);
  if (!def || !isObj(value) || !validBySchema(value, def.inputSchema, true)) return false;
  if (name === "kulo_memory") return value.action === "retain" ? nonBlank(value.content) : nonBlank(value.query);
  if (name === "kulo_dispatch") return nonBlank(value.goal);
  return name !== "kulo_tasks" || value.action !== "stop" || nonBlank(value.task_id);
}

export function startMainBrainMcp(o: MainBrainMcpOptions): Promise<MainBrainMcpServer> {
  if (!validBaseScope(o) || !Number.isSafeInteger(o.conversationId) || o.conversationId < 0 || !o.turnToken) {
    return Promise.reject(new Error("Invalid main-brain MCP scope"));
  }
  return startLoopbackMcp({
    serverName: MAIN_BRAIN_MCP_SERVER_NAME, label: "main-brain",
    instructions: "Kulo main-brain controls: kulo_memory, kulo_dispatch, kulo_tasks.",
    tools: MAIN_BRAIN_MCP_TOOLS, redact: o.redact, requestTimeoutMs: 45_000,
    validateArgs: validateMainBrainToolArguments,
    invoke: (name, args) => o.handler({
      scopeKind: "main", runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd,
      allowSubagents: false, conversationId: o.conversationId, turnToken: o.turnToken,
      name: name as MainBrainMcpToolName, args,
    }),
  });
}
