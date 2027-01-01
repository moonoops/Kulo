import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import {
  ARTIFACT_PREVIEW_DESCRIPTION, ARTIFACT_PREVIEW_ROOTS,
  isMcpTextBudget, mcpTextBudget, mcpReceipt, MCP_TEXT_MAX_BYTES,
  ANDROID_ACTIONS, androidMcpCallId, EXTERNAL_AGENT_MCP_TOOL_NAMES, isKuloMcpMultimodalResult, mcpWithoutImages,
  KULO_BROWSER_BATCH_STEP_SCHEMA, KULO_BROWSER_TOOL_DESCRIPTION, KULO_BROWSER_TOOL_SCHEMA,
  KULO_DESKTOP_TOOL_DESCRIPTION, KULO_DESKTOP_TOOL_SCHEMA,
  MAIN_BRAIN_MCP_TOOL_NAMES, WORKSPACE_WATCH_DESCRIPTION, MAX_ASSISTANT_HISTORY_HOURS,
  memberChatActionAllowed, normalizeComputerToolArgs, redactSensitiveText,
  CUSTOMIZATION_TOOL_DESCRIPTION, WEB_CUSTOMIZATION_ACTIONS, isBrowserBatchReadAction,
  type ExternalAgentMcpToolName, type KuloMcpImageBlock, type MainBrainMcpToolName,
} from "@kulo/protocol";
import { type McpDelivery, supportsLargeMcpReply } from "./mcp-delivery.js";
import { fitToolReply } from "./mcp-result.js";
import { CTRL_RE, errMsg, FORBIDDEN, isObj, RunawayTrajectory } from "./external-agent-rpc.js";
import { endpointInputCorrection, localInputCorrection, memoryScopeField, type InputCorrection } from "./main-brain-input-corrections.js";
import { actionIssue, argumentCorrection, mcpCallGuide, ordinaryArguments, type ToolContracts } from "./mcp-action-contract.js";
import { scopeTool, androidWrite, readOnlyWorkerContracts } from "./mcp-tool-scope.js";
import { mainContracts, workerContracts } from "./mcp-tool-contracts.js";
import { A, B, E, I, O, S, advertisedSchema, validBySchema, type SchemaField } from "./mcp-input-schema.js";
import { closeServer, listenServer, readBoundedBody, safeTokenEqual, tryJson } from "./platform-fs.js";
export { readBoundedBody, safeTokenEqual } from "./platform-fs.js";

const BODY_LIMIT = 256 * 1024;
const ACTIVE_LOOPBACK_MCP_PORTS = new Set<number>();
export function getActiveLoopbackMcpPorts(): ReadonlySet<number> { return ACTIVE_LOOPBACK_MCP_PORTS; }

interface McpToolDef<N extends string = string> {
  readonly name: N; readonly description: string; readonly inputSchema: SchemaField;
  readonly annotations: { readonly readOnlyHint?: boolean; readonly openWorldHint: false };
}

const T = <N extends string>(name: N, description: string, inputSchema: SchemaField, readOnlyHint: boolean): McpToolDef<N> =>
  ({ name, description, inputSchema, annotations: { readOnlyHint, openWorldHint: false } });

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
  readonly delivery?: McpDelivery;
  readonly enabledTools: readonly string[];
  validCall(name: string, args: unknown): boolean;
  queueRunawayReminder(message: string): void;
  callGuide(): string;
  localCorrection(name: string, args: unknown): boolean;
  grantedTaskCall(name: string, args: unknown): boolean;
  port: number; close(): Promise<void>;
}

type OnCorrection = (tool: string, code: string) => void;

async function startLoopbackMcp<N extends string>(cfg: {
  serverName: N; label: string; instructions: string; tools: readonly McpToolDef[];
  contracts: ToolContracts;
  coordinating?: boolean;
  delivery?: McpDelivery;
  acceptsImages?: () => boolean;
  denied?: (name: string, args: Record<string, unknown>) => boolean;
  validationSchema?: (name: string) => SchemaField | undefined;
  normalizeArgs?: (name: string, args: unknown) => unknown;
  invalidArgsHint?: (name: string, args: unknown) => InputCorrection | undefined;
  onCorrection?: OnCorrection;
  validateArgs: (name: string, args: unknown) => args is Record<string, unknown>;
  invoke: (name: string, args: Record<string, unknown>, callId: string | undefined, inlineTextBytes: number) => Promise<unknown>;
  redact?: (text: string) => string; requestTimeoutMs: number;
}): Promise<LoopbackMcpServer<N>> {
  const bearer = Buffer.from(`Bearer ${randomBytes(32).toString("base64url")}`);
  const { delivery } = cfg;
  const allowed = new Map(cfg.tools.map(t => [t.name, t]));
  const validCall = (name: string, args: unknown) => !closed && allowed.has(name) && ordinaryArguments(args)
    && !cfg.denied?.(name, args) && cfg.validateArgs(name, cfg.normalizeArgs?.(name, args) ?? args);
  const scoped = cfg.tools.map(tool => ({ ...tool, inputSchema: cfg.validationSchema?.(tool.name) ?? tool.inputSchema }));
  const instructions = [cfg.instructions, mcpCallGuide(cfg.serverName, scoped, cfg.contracts, allowed)].filter(Boolean).join("\n");
  const corrections = new Map<string, { code: string; count: number }>();
  // One listener per role and run epoch. Do not retain model text or user identifiers.
  const families = new Map<string, Set<string>>();
  function operationKey(tool: McpToolDef, args: Record<string, unknown>) {
    const fields = tool.inputSchema.properties!;
    const action = typeof args.action === "string" && fields.action?.enum?.includes(args.action) ? args.action : "";
    const ids = ["operation_id", "task_id", "member_id", "ref", "card_id", "asset_id", "thread_id", "archive_id", "tool_call_id"]
      .filter(k => fields[k] && typeof args[k] === "string").map(k => [k, args[k]]);
    return createHash("sha256").update(JSON.stringify([tool.name, action, ids])).digest("hex");
  }
  // Each loopback listener belongs to one execution epoch. Native driver
  // notifications may describe the same call, so never count them here too.
  const trajectory = new RunawayTrajectory();
  // A run can host multiple MCP clients, each using its own HTTP socket pool.
  const sessions = new Map<string, number>();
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
    if ((hasAndroid || delivery) && session !== undefined && (typeof session !== "string" || !sessions.has(session))) return send(res, 404);
    if (req.method === "HEAD") return send(res, 200);
    if (req.method === "OPTIONS") {
      res.setHeader("Allow", "HEAD, OPTIONS, POST, DELETE");
      return send(res, 204);
    }
    if (req.method === "DELETE") {
      if (typeof session === "string") sessions.delete(session);
      if (hasAndroid) {
        if (!session && anonymous && usedAnonymously) sessions.delete(anonymous);
        else if (!session && sessions.size) return send(res, 400);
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
      // Optional Kulo transport extension. Never take capacity from a tool
      // argument or share one client's declaration with another listener.
      const caps = isObj(msg.params) && msg.params.capabilities;
      const extra = isObj(caps) && caps.experimental;
      const hint = isObj(extra) && extra["io.kulo/inlineText"];
      const declared = isObj(hint) ? hint.maxBytes : undefined;
      if (hasAndroid || isMcpTextBudget(declared)) {
        if (sessions.size >= 64) return send(res, 429);
        const issued = randomBytes(32).toString("hex");
        sessions.set(issued, isMcpTextBudget(declared) ? mcpTextBudget(declared) : delivery ? MCP_TEXT_MAX_BYTES : mcpTextBudget());
        res.setHeader("Mcp-Session-Id", issued);
        anonymous = sessions.size === 1 ? issued : undefined;
        usedAnonymously = false;
      }
      const ver = isObj(msg.params) ? msg.params.protocolVersion : undefined;
      return reply({
        protocolVersion: ver === "2025-06-18" ? "2025-06-18" : "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: cfg.serverName, version: "1.0.0" }, instructions,
      });
    }
    if (msg.method === "ping") return reply({});
    if (msg.method === "tools/list") {
      const tools = delivery?.client === "claude-code" && delivery.enhanced
        ? cfg.tools.map(t => supportsLargeMcpReply(t.name) ? { ...t, _meta: { "anthropic/maxResultSizeChars": MCP_TEXT_MAX_BYTES } } : t)
        : cfg.tools;
      return reply({ tools });
    }
    if (msg.method !== "tools/call") return fail(-32601, "Method not found");
    const params = msg.params;
    if (!isObj(params) || typeof params.name !== "string" || !allowed.has(params.name)) {
      return fail(-32602, `Invalid ${cfg.label} tool or arguments`);
    }
    const name = params.name;
    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    const claim = delivery?.agyHook?.claim(name, rawArgs);
    // A negotiated smaller ceiling also applies when the only client omits
    // its session header. A missing ambiguous session never inherits a larger cap.
    const negotiated = typeof session === "string" ? sessions.get(session)
      : delivery && sessions.size ? (anonymous ? sessions.get(anonymous) : mcpTextBudget()) : undefined;
    const inlineTextBytes = delivery?.budget(negotiated, claim, name, !!nativeReminder) ?? mcpTextBudget(negotiated);
    const replyTool = (body: Parameters<typeof fitToolReply>[0], failed = false) => {
      if (closed) return send(res, 503);
      return reply(delivery && isObj(rawArgs)
        ? delivery.finish(name, rawArgs, claim, body, inlineTextBytes, failed)
        : fitToolReply(body, inlineTextBytes));
    };
    const args = cfg.normalizeArgs ? cfg.normalizeArgs(name, rawArgs) : rawArgs;
    if (isObj(args) && cfg.denied?.(name, args)) {
      return replyTool({ isError: true, structuredContent: { code: "unavailable_action", tool: name, side_effect: false },
        content: [{ type: "text", text: "This action is unavailable in this scope. No operation ran. Do not retry or bypass the restriction." }] });
    }
    const valid = cfg.validateArgs(name, args);
    if (!valid && !ordinaryArguments(args)) return fail(-32602, "Invalid tool argument object");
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
    const stop = (message: string) => replyTool({ isError: true,
      structuredContent: { code: "runaway_action_blocked", side_effect: false },
      content: [guardBlock(message, "runaway_action_blocked")] });
    const prepared = trajectory.prepare(name, args);
    if (trajectory.isPreparedBlocked(prepared)) {
      return stop("该动作反复失败。请改换方案、请求协助或报告失败。");
    }
    const def = allowed.get(name)!;
    const key = operationKey(def, args);
    if (!valid) {
      const data = { code: "invalid_arguments", tool: name, side_effect: false };
      trajectory.recordPrepared(prepared, { result: data, failed: true });
      const inputSchema = cfg.validationSchema?.(name) ?? def.inputSchema;
      const hint = argumentCorrection({ name, inputSchema }, args, cfg.contracts[name]!, cfg.invalidArgsHint?.(name, args), allowed.has("kulo_dispatch"));
      // Bound consecutive corrections per enabled tool, including changed typos or very large arguments.
      const prev = corrections.get(name);
      const count = prev?.code === hint.code ? prev.count + 1 : 1;
      corrections.set(name, { code: hint.code, count });
      if (count > 12) return stop("Stop retrying invalid inputs. Report the missing information.");
      const past = families.get(key) ?? new Set<string>();
      const errors = hint.issues.map(i => i.path.replace(/\[\d+\]/g, "[]") + ":" + i.kind);
      const changeMethod = errors.some((e, i) => past.has(e) && hint.issues[i]!.kind === "too_long");
      for (const error of errors) past.add(error);
      if (!families.has(key) && families.size >= 128) families.delete(families.keys().next().value!);
      families.set(key, past);
      const text = [
        changeMethod && "STOP rewriting this payload. Change method now or explain the limit and stop.",
        hint.text, trajectory.takeReminder(),
      ].filter(Boolean).join("\n");
      cfg.onCorrection?.(name, hint.code);
      return replyTool({ isError: true, structuredContent: { ...data, correction: hint.code, action: hint.action, issues: hint.issues,
        recovery: changeMethod ? "change_method" : "correct_input" }, content: [{ type: "text", text }] });
    }
    families.delete(key);
    corrections.delete(name);
    const queued = nativeReminder ? guardBlock(nativeReminder) : undefined;
    nativeReminder = undefined;
    const respond = (text: string, result: unknown, failed: boolean, isError = false, images?: readonly KuloMcpImageBlock[]) => {
      trajectory.recordPrepared(prepared, { result, failed });
      // Append after Hub execution and archival. Guard text is never returned
      // to the Hub as evidence, a report, or a user-authored message.
      const reminder = trajectory.takeReminder();
      replyTool({
        ...(isError && { isError }),
        content: [
          { type: "text", text },
          ...(images?.length ? images.map(({ mimeType, data }) => ({ type: "image" as const, mimeType, data })) : []),
          ...(queued ? [queued] : []),
          ...(reminder ? [guardBlock(reminder)] : []),
        ],
      }, failed);
    };
    const release = delivery?.reserve(inlineTextBytes);
    try {
      const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const rpc = digest([typeof id, id]);
      const callId = id == null ? undefined : name === "kulo_android" ? androidMcpCallId(digest([session ?? anonymous, rpc]), rpc) : rpc;
      const room = inlineTextBytes - (queued ? Buffer.byteLength(queued.text) + (delivery ? 1 : 0) : 0);
      const rawResult = await cfg.invoke(name, args, callId, room > 0 ? room : inlineTextBytes);
      const multimodal = isKuloMcpMultimodalResult(rawResult) ? rawResult : undefined;
      let result = multimodal ? multimodal.data : rawResult;
      let images = multimodal?.images;
      if ((name === "kulo_artifact" || name === "kulo_browser" || (name === "kulo_work" && args.action === "inspect"))
          && isObj(rawResult) && rawResult.__kuloMcpContent === "multimodal-v1"
          && (!multimodal || cfg.acceptsImages?.() === false)) {
        // A client can negotiate text-only support after the task mount was created.
        // Keep measured facts, never the base64 or labels for absent images.
        result = mcpWithoutImages(rawResult.data, !!multimodal);
        images = undefined;
      }
      let serialized = JSON.stringify(result);
      if (serialized === undefined) throw new Error("Result unavailable. Verify state before acting.");
      // Keep source offsets until the final, post-redaction page fit. Other
      // oversized values can be side-effect receipts and must never be retried.
      const page = isObj(result) && (result.contentProvided === true || result.transcriptProvided === true) && typeof result.text === "string";
      if (!page && Buffer.byteLength(serialized) > MCP_TEXT_MAX_BYTES) {
        const receipt = mcpReceipt(result);
        if (!receipt) throw new Error("Result too large. Verify state. Do not repeat the operation.");
        serialized = JSON.stringify(receipt);
      }
      const failed = isObj(result) && (result.ok === false || result.isError === true || result.status === "failed" || result.status === "error");
      respond(redact(serialized), result, failed, false, images);
    } catch (e) {
      const msg = redact(errMsg(e, `${cfg.label} tool failed`)).slice(0, 2000);
      respond(msg, msg, true, true);
    } finally { release?.(); }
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
  ACTIVE_LOOPBACK_MCP_PORTS.add(port);
  server.once("close", () => { ACTIVE_LOOPBACK_MCP_PORTS.delete(port); });
  return {
    server: { name: cfg.serverName, url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: "Authorization", value: bearer.toString() }] },
    delivery, enabledTools: [...allowed.keys()], validCall,
    callGuide: () => mcpCallGuide(cfg.serverName, scoped, cfg.contracts),
    // Only the task-specific loopback can attest to this capability. The
    // Hub checks the owner, assignment, epoch and any required approvals again.
    grantedTaskCall: (name, args) => {
      if (cfg.serverName !== TASK_MCP_SERVER_NAME || !isObj(args) || !validCall(name, args)) return false;
      if (name === "kulo_artifact") return args.action === "preview";
      if (!cfg.coordinating || !allowed.has("kulo_work")) return false;
      if (name === "kulo_work") return args.notice === undefined || args.action === "status" || args.action === "inspect";
      if (name === "kulo_task_context" || name === "kulo_context") return true;
      if (name === "kulo_skill") return args.action === "read" || args.action === "list";
      return name === "kulo_task_report" && !args.files && !args.proposed_facts;
    },
    localCorrection: (name, args) => {
      const def = allowed.get(name);
      if (closed || !def || !ordinaryArguments(args) || cfg.denied?.(name, args)) return false;
      // A correction can never confer authority over a different model, workspace, or native command.
      if (Object.keys(args).some(k => !Object.hasOwn(def.inputSchema.properties!, k)
        && /^(?:cmd|command|commandline|argv|script|agent|role|model_id|provider_override|model_override|workspace_dir|conversation_?id|turn_?token|servername|toolname)$/i.test(k))) return false;
      return !cfg.validateArgs(name, cfg.normalizeArgs?.(name, args) ?? args);
    },
    queueRunawayReminder: message => { if (!closed) nativeReminder = message; },
    port,
    close: () => {
      if (!closing) {
        closed = true;
        delivery?.close();
        nativeReminder = undefined;
        ACTIVE_LOOPBACK_MCP_PORTS.delete(port);
        closing = closeServer(server);
        server.closeAllConnections();
      }
      return closing;
    },
  };
}

const DIRS = ["up", "down", "left", "right"] as const;
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

const makeBrowserTool = () => T("kulo_browser", KULO_BROWSER_TOOL_DESCRIPTION, KULO_BROWSER_TOOL_SCHEMA, false);
const makeDesktopTool = () => T("kulo_desktop", KULO_DESKTOP_TOOL_DESCRIPTION, KULO_DESKTOP_TOOL_SCHEMA, false);

const makeAndroidTool = () => T("kulo_android", "list_devices, then device_id and action. ref=screen:id. Use args_json for extra fields such as screen for scroll.", O({
  action: E(["list_devices", ...ANDROID_ACTIONS]),
  device_id: S(100), args_json: S(65_536), stage_for_user: B(),
  ref: S(200), text: S(16_000, 0), command: S(4000), package_name: S(256), url: S(4096),
  direction: E(DIRS), query: S(1000), image: B(), marks: B(), reason: S(500),
}, ["action"]), false);

const makeSkillTool = (actions: readonly string[]) => T("kulo_skill", "list(), read(id), inspect(id). Use id, never name.", O({
  action: E(actions), id: S(160), resource: S(512), version: S(64), scope: E(["global", "project"]),
  ...(actions.includes("import") ? { source: S(2048), audiences: A(E(["settings", "chat", "worker"]), 3) } : {}),
}, ["action"]), false);

const fetchOnlyTool = <N extends string>(tool: McpToolDef<N>, restrict?: boolean): McpToolDef<N> =>
  !restrict || tool.name !== "kulo_web" ? tool : {
    ...tool, description: "Fetch an HTTP(S) URL. Use native search for queries.",
    inputSchema: O({ action: E(["fetch"]), url: S(4096) }, ["action", "url"]),
  };

const makeWebTool = () => T("kulo_web", "search(query) or fetch(url) over HTTP(S).", O({
  action: E(["search", "fetch"]), query: S(1000), url: S(4096), max_results: I(1, 10),
  include_domains: A(S(256), 20), exclude_domains: A(S(256), 20), time_range: E(["day", "week", "month", "year"]),
}, ["action"]), true);

const validBaseScope = (o: { runId: string; taskId: string; runEpoch: number; cwd: string }) =>
  Boolean(o.runId && o.taskId && Number.isSafeInteger(o.runEpoch) && o.runEpoch >= 1 && o.cwd);

export interface ExternalAgentMcpScope {
  runId: string; taskId: string; runEpoch: number; cwd: string; allowSubagents: boolean;
  hasConnections?: boolean; memoryEnabled?: boolean; memoryMode?: "builtin";
  browserPoolEnabled?: boolean; desktopEnabled?: boolean; androidAvailable?: boolean;
  enabledTools?: readonly string[];
}
export interface ExternalAgentMcpInvocation extends ExternalAgentMcpScope { callId?: string; inlineTextBytes?: number; name: string; args: Record<string, unknown> }
export interface ExternalAgentMcpOptions extends ExternalAgentMcpScope {
  delivery?: McpDelivery;
  kuloWebFetchOnly?: boolean;
  readOnly?: boolean;
  taskTools?: boolean;
  acceptsImages?: () => boolean;
  onCorrection?: OnCorrection;
  handler: (inv: ExternalAgentMcpInvocation) => Promise<unknown>; redact?: (t: string) => string;
}
export const TASK_MCP_SERVER_NAME = "kulo-task" as const;
export type ExternalAgentMcpServer = LoopbackMcpServer<typeof TASK_MCP_SERVER_NAME>;

type ExtGroup = "execution" | "core" | "retired" | "children" | "bmem" | "conn" | "browser" | "desktop" | "android" | "skill" | "web" | "living" | "service";
const serviceTool = T("kulo_service", "Request a scoped service in the original thread. directory/list for options. Built-in plan management service: orchestrator/list or history(id), create with plan_json {title, schedule, steps:[{memberId,instruction,once?,optional?}], notify: failure or always, source?:{kind:lark,chatId}, target?:{kind:lark,documentId}, profile?}. Use hour,minute,timezone for daily. Weekly adds daysOfWeek. change via plan_json {id,version(string),action,time? or at?}. evolver/submit takes text only. Never approve or impersonate the user.", O({
  service: S(64), action: S(64), id: S(256), plan_json: S(30_000), text: S(4000),
}, ["service", "action"]), false);
// Keep wire names recognizable for older nodes, without offering a callable
// schema even if a stale run still asks to enable these tools.
const retired = <N extends ExternalAgentMcpToolName>(name: N) => ["retired", T(name, "Retired tool.", O({}), true)] as const;
const outputReadTool = T("kulo_tool_output_read", "archive_id or tool_call_id, never a path. Omit max_bytes/end_line. Resume at start_line=next_line.", O({
  archive_id: S(512), tool_call_id: S(512), start_line: I(1, Number.MAX_SAFE_INTEGER), end_line: I(1, Number.MAX_SAFE_INTEGER), max_bytes: I(1, MCP_TEXT_MAX_BYTES),
}), true);
const EXT_SPEC_MAP: { [K in ExternalAgentMcpToolName]: readonly [ExtGroup, McpToolDef<K>] } = {
  kulo_artifact: ["execution", T("kulo_artifact", ARTIFACT_PREVIEW_DESCRIPTION, O({
    action: E(["preview"]), path: S(4096), root: E(ARTIFACT_PREVIEW_ROOTS),
    widths: { ...A(I(240, 1920), 3, 1), uniqueItems: true }, motion: B(),
  }, ["action", "path"]), true)],
  kulo_context_recall: ["execution", T("kulo_context_recall", "Recall authorized context for this assignment.", O({
    query: S(1024),
  }, ["query"]), true)],
  kulo_context: ["execution", T("kulo_context", "Read authorized context. recall(query), own history_search(query) or history_read(ref,offset?,limit?). Omit limit for a full page. Continue at nextOffset.", O({
    action: E(["recall", "history_search", "history_read"]), query: S(1024), ref: S(128), offset: I(0, Number.MAX_SAFE_INTEGER), limit: I(1, MCP_TEXT_MAX_BYTES),
  }, ["action"]), true)],
  kulo_work: ["execution", T("kulo_work", "delegate(member_id,goal), inspect(task_id), accept/revise(task_id,feedback). Use result_refs[].ref as inputs to prepare files or delegate accepted outputs. limit is a cap, offset=nextOffset. End turn on waiting=true.", O({
    action: E(["members", "delegate", "status", "inspect", "prepare", "accept", "revise", "deliver", "wait"]),
    delivery: E(["internal", "on_ready", "on_accept"]), task_id: S(160), member_id: S(200), goal: S(16000), scope: S(4000), acceptance: S(4000),
    review_ids: A(S(160), 64), notice: S(160),
    context_summary: S(16_000), attachments: A(S(200)), inputs: A(S(128), 16), assignment_versions: A(I(1, Number.MAX_SAFE_INTEGER), 64), feedback: S(4000),
    asset_id: S(200), offset: I(0, Number.MAX_SAFE_INTEGER), limit: I(1, MCP_TEXT_MAX_BYTES), read_only: B(),
  }, ["action"]), false)],
  kulo_service: ["service", serviceTool],
  kulo_tool_output_read: ["core", outputReadTool],
  kulo_task_context: ["core", T("kulo_task_context", "Read task metadata and workspace paths.", O({}), true)],
  kulo_task_report: ["core", T("kulo_task_report", "Give state and summary with key results, figures, checks run, untested scope, blockers and open decisions. For file-only results, files and summary suffice. Use deliverable for separate requested text, usage, sources or evidence. Report progress then continue. Add question if blocked. With ready submit files once. Only if instructed, include public_text or mark public files for Hub delivery.", O({
    state: E(["progress", "blocked", "ready", "failed"]), summary: S(4000), public_text: S(4000), deliverable: S(60_000), question: S(2000),
    files: A(O({ path: S(4096), public: B(), name: S(180), mime_type: S(120), caption: S(500) }, ["path"])),
    proposed_facts: A(O({ title: S(240), content: S(8000), category: S(64) }, ["content"]), 16),
  }, ["state", "summary"]), false)],
  kulo_agents: retired("kulo_agents"),
  kulo_request_collaboration: retired("kulo_request_collaboration"),
  kulo_child_task: ["children", T("kulo_child_task", "Read an existing child task's state and result.", O({ task_id: S(120) }, ["task_id"]), true)],
  kulo_collab_call: retired("kulo_collab_call"),
  kulo_memory_recall: ["bmem", T("kulo_memory_recall", "Recall shared memory for this working directory.", O({ query: S(3000), budget: E(["low", "mid", "high"]), max_tokens: I(100, 4000) }, ["query"]), true)],
  kulo_memory_ingest: retired("kulo_memory_ingest"),
  kulo_connections: ["conn", T("kulo_connections", "List authorized connections.", O({}), true)],
  kulo_connection_use: ["conn", T("kulo_connection_use", "Use command for ssh, path for http, action and params_json for app/mcp.", O({
    connection_id: S(120), operation: E(["ssh", "http", "app", "mcp"]),
    command: S(32_000), timeout_ms: I(1000, 120_000), path: S(4096), method: E(HTTP_METHODS),
    body: S(64_000, 0), content_type: S(256), action: S(64), params_json: S(65_536),
  }, ["connection_id", "operation"]), false)],
  kulo_browser: ["browser", makeBrowserTool()],
  kulo_desktop: ["desktop", makeDesktopTool()],
  kulo_android: ["android", makeAndroidTool()],
  kulo_skill: ["skill", makeSkillTool(["list", "read", "inspect", "materialize"])],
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
  const contracts = o.readOnly ? readOnlyWorkerContracts(workerContracts) : workerContracts;
  const tools = EXT_SPECS.filter(([g, d]) => {
    if (allowSet && !allowSet.has(d.name)) return false;
    if (d.name === "kulo_artifact") return !!allowSet && o.taskTools !== false && !o.readOnly;
    if (g === "core") return true;
    if (g === "retired") return false;
    if (g === "children") return Boolean(allowSet) || o.allowSubagents;
    if (g === "bmem") return allowSet ? o.memoryEnabled !== false : Boolean(o.memoryEnabled);
    if (g === "conn") return allowSet ? o.hasConnections !== false : Boolean(o.hasConnections);
    if (g === "browser") return allowSet ? o.browserPoolEnabled !== false : Boolean(o.browserPoolEnabled);
    if (g === "desktop") return allowSet ? o.desktopEnabled !== false : Boolean(o.desktopEnabled);
    if (g === "android") return allowSet ? o.androidAvailable !== false : Boolean(o.androidAvailable);
    return Boolean(allowSet);
  }).map(([, d]) => fetchOnlyTool(scopeTool(d, o.readOnly ? "readOnly" : "worker", contracts), o.kuloWebFetchOnly));
  const byName = new Map(tools.map((d) => [d.name as string, d]));
  const hasAny = (...names: string[]) => names.some((n) => byName.has(n));
  const instructions = [
    hasAny("kulo_task_context") ? "Use kulo_task_context for task metadata." : "",
    hasAny("kulo_task_report") ? "Use kulo_task_report for reports." : "",
    hasAny("kulo_child_task") ? "Use kulo_child_task only to inspect previously linked children." : "",
    hasAny("kulo_work") ? "Use kulo_work within this task. wait(review_ids?) wakes early on blockers or listed tasks. End the turn on waiting=true." : "",
    hasAny("kulo_memory_recall") ? "Read shared memory for this working directory with kulo_memory_recall." : "",
    hasAny("kulo_connections") ? "Use kulo_connections for authorized connections." : "",
    hasAny("kulo_connection_use") ? "Use kulo_connection_use for authorized operations." : "",
    hasAny("kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill", "kulo_web", "kulo_living_summary")
      ? `Additional enabled tools: ${tools.filter((t) => ["kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill", "kulo_web", "kulo_living_summary"].includes(t.name)).map((t) => t.name).join(", ")}.` : "",
  ].filter(Boolean).join(" ");
  return startLoopbackMcp({
    coordinating: !!o.readOnly && hasAny("kulo_work"), acceptsImages: o.acceptsImages,
    delivery: o.delivery, serverName: TASK_MCP_SERVER_NAME, label: "task", contracts, onCorrection: o.onCorrection, instructions: tools.length ? instructions : "No task tools enabled.", tools, redact: o.redact, requestTimeoutMs: 30_000,
    normalizeArgs: (name, args) =>
      isObj(args) && (name === "kulo_browser" || name === "kulo_desktop")
        ? normalizeComputerToolArgs(name === "kulo_browser" ? "browser" : "desktop", args) : args,
    denied: (name, args) => {
      const schema = byName.get(name)?.inputSchema;
      if (!schema) return true;
      const action = args.action;
      if (typeof action === "string" && schema.properties?.action?.enum && !schema.properties.action.enum.includes(action)
        && mainValidators.get(name)?.properties?.action?.enum?.includes(action)) return true;
      if (!o.readOnly) return false;
      if (name === "kulo_living_summary") return action === "update" || action === "append";
      if (name === "kulo_browser" && action === "tabs" && args.tab_op !== "list") return true;
      if (name === "kulo_browser" && action === "batch" && Array.isArray(args.steps)) {
        return args.steps.some(s => isObj(s) && typeof s.action === "string" &&
          KULO_BROWSER_BATCH_STEP_SCHEMA.properties!.action!.enum!.includes(s.action) && !isBrowserBatchReadAction(s.action));
      }
      if (name === "kulo_connection_use") return args.operation === "ssh" || typeof args.method === "string" && ["PUT", "POST", "PATCH", "DELETE"].includes(args.method);
      if (name === "kulo_android" && validBySchema(args, EXT_SPEC_MAP.kulo_android[1].inputSchema, true)) return androidWrite(args);
      return false;
    },
    validateArgs: (name, args): args is Record<string, unknown> => {
      const def = byName.get(name);
      if (!def || !isObj(args)) return false;
      return !actionIssue(contracts[name]!, args, def.inputSchema);
    },
    invoke: (name, args, callId, inlineTextBytes) => o.handler({
      inlineTextBytes,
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
  inlineTextBytes?: number;
  scopeKind: "main"; allowSubagents: false; name: MainBrainMcpToolName; args: Record<string, unknown>;
}
export interface MainBrainMcpOptions extends MainBrainMcpScope {
  delivery?: McpDelivery;
  kuloWebFetchOnly?: boolean;
  handler: (inv: MainBrainMcpInvocation) => Promise<unknown>; redact?: (t: string) => string;
  enabledTools?: readonly string[];
  scopedChat?: boolean;
  onCorrection?: OnCorrection;
}
export type MainBrainMcpServer = LoopbackMcpServer<typeof MAIN_BRAIN_MCP_SERVER_NAME>;

const LIFE_ACTIONS = [
  "health_status", "health_summary", "health_trends", "health_sleep", "health_sleep_stages", "health_workouts",
  "health_workout_detail", "health_timeseries", "health_profile_get", "health_baselines", "health_digest",
  "health_training_logs",
] as const;

const recentFields: readonly string[] = ["action", "limit"];
const MAIN_BRAIN_SPEC_MAP: { [K in MainBrainMcpToolName]: McpToolDef<K> } = {
  kulo_service: serviceTool,
  kulo_tool_output_read: outputReadTool,
  kulo_batch_read: T("kulo_batch_read", "JS return. sources:[] math, else await tools.kulo_tool_output_read(args).", O({
    code: S(16384), sources: A(E(["kulo_tool_output_read"]), 1),
  }, ["code"]), true),
  kulo_customization: T("kulo_customization", CUSTOMIZATION_TOOL_DESCRIPTION, O({
    action: E(WEB_CUSTOMIZATION_ACTIONS), request: S(BODY_LIMIT),
  }, ["action"]), false),
  kulo_evolve: T("kulo_evolve", "observe(days 1-365, include_delivery_replies only on explicit request for comments on delivered files) requests one read-only Kulo sample in Evolver DM. Diagnose triage, feedback(digest_ids:[id],expected_rule_ids, [] only for silence), propose experiment/schedule. User decides in original chat.", O({
    action: E(["observe", "diagnose", "feedback", "experiment", "schedule", "review", "rollback", "status"]),
    id: S(255), app_id: S(255), digest_ids: A(S(255)), days: I(1, 3650), include_delivery_replies: B(),
    candidate_instructions: { ...S(1200), description: "Only for a single experiment. Exact proposed sorter guidance, no private examples. Omit to generate after approval." },
    expected_rule_ids: A(S(255), 128), expected_notify: B(), max_calls: I(4, 34), timeout_seconds: I(5, 600),
    max_total_calls: I(4, Number.MAX_SAFE_INTEGER),
    max_cost_usd: { type: "number", minimum: 0, description: "Hard spending limit. If unavailable, stop; do not remove this limit." },
    schedule_kind: E(["daily", "weekly", "interval", "cron"]), hour: I(0, 23), minute: I(0, 59),
    timezone: S(128), days_of_week: A(I(0, 6), 7, 1), every_seconds: I(1800, 30 * 86400), cron_expr: S(120),
  }, ["action"]), false),
  kulo_memory: T("kulo_memory", "history_recent(limit?) no scope,history_search(query),history_read(ref,offset=nextOffset),recall(query|dates),retain(content,no secrets/health).", O({
    action: E(["recall", "retain", "history_recent", "history_search", "history_read"]),
    query: { ...S(3000, 0), description: "Nonblank for search." },
    content: S(16_000), budget: E(["low", "mid", "high"]),
    after: S(64), before: S(64), limit: I(1, 20), scope: memoryScopeField,
    mode: E(["phrase", "keywords"]), sort: E(["relevance", "chronological"]), role: E(["user", "assistant"]),
    ref: S(64), cursor: S(1024), offset: I(0, Number.MAX_SAFE_INTEGER), max_chars: I(1, MCP_TEXT_MAX_BYTES),
  }, ["action"]), false),
  kulo_dispatch: T("kulo_dispatch", "{} carries original request and attachments. context_summary for extra context. Visible user entry IDs only, never refs.", O({
    goal: S(16_000), target_device: S(120), target_scope: E(["hub_local", "sender_device"]),
    project_id: S(120), context_entry_ids: A(I(1, Number.MAX_SAFE_INTEGER), 16),
    task_kind: E(["coding", "debugging", "review", "architecture", "design", "research", "writing", "general"]),
    read_only: B(), workspace_mode: E(["staged", "direct", "read_only"]),
    inline_wait_ms: I(0, 24_000), scope: S(4000), notice: S(160),
    context_summary: S(16_000), attachments: A(S(200)), execute_at: S(64), repeat_every_seconds: I(1, 31_536_000), preference_ids: A(S(128), 16, 1),
  }), false),
  kulo_watch: T("kulo_watch", WORKSPACE_WATCH_DESCRIPTION, O({
    action: E(["watch", "cancel"]), ref: S(256), after: I(0, Number.MAX_SAFE_INTEGER), note: S(500),
  }, ["action", "ref"]), false),
  kulo_tasks: T("kulo_tasks", "status lists tasks. conversation reads replies. diff/apply(task_id) only for staged projects.", O({
    action: E(["status", "conversation", "inspect", "steer", "stop", "diff", "apply", "approve_permission", "decide_host_action", "environment", "members", "transfer"]), limit: I(1, 20),
    task_id: S(120), member_id: S(120), reason: S(500), text: S(8000), interrupt: B(),
    file_path: S(4096), paths: A(S(4096), 256), allow_conflicts: B(), ask_user: B(), command_id: S(200),
    permission_id: S(200), run_epoch: I(1, 10_000), mode: E(["decide", "ask_user", "supervisor", "owner"]), choice_id: S(200),
    request_id: S(200), decision: E(["approve", "deny", "ask_user"]),
  }, ["action"]), false),
  kulo_messages: T("kulo_messages", "Digests, Lark (168h), Spark. Proposals only.", O({
    action: E([
      "digests", "event_read", "lark_status", "lark_sync", "lark_chats", "lark_read", "lark_search",
      "lark_propose_reply", "spark_status", "spark_emails", "spark_search", "spark_thread", "spark_events",
      "spark_propose_draft",
    ]),
    query: S(500), app: S(120), hours: I(1, MAX_ASSISTANT_HISTORY_HOURS), limit: I(1, 50), event_ids: A(S(160), 10, 1),
    profile: S(120), chat_id: S(160), reply_to_message_id: S(200), text: S(4000), title: S(120),
    env_id: S(120), thread_id: S(200), folder: S(120), unread: B(),
    from: S(200), to: S(200), subject: S(240), body: S(8000),
  }, ["action"]), false),
  kulo_schedule: T("kulo_schedule", "Skip/move need checkin_id,plan_version,expected_at ms. Move adds next_at ms. prefs_write(content|backup_id).", O({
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
    sources: A(E(["lark", "spark", "home-assistant", "macos-notifications"]), 4, 1), preference_ids: A(S(128), 16, 1),
    title: S(120), instruction: S(1000), enabled: B(),
    schedule_kind: E(["daily", "weekly", "interval", "cron"]), hour: I(0, 23), minute: I(0, 59),
    timezone: S(128), days_of_week: A(I(0, 6), 7), every_seconds: I(1800, 2_592_000), cron_expr: S(120),
    rule_id: S(120), label: S(60), mode: E(["once", "continuous"]),
    apps: A(S(120)), senders: A(S(120)), keywords: A(S(120)), chat_ids: A(S(160)),
    condition: S(200), bind_current_topic: B(), expires_in_hours: I(1, 2160),
    quiet_enabled: B(), quiet_start: S(16), quiet_end: S(16),
    quiet_timezone: S(128), quiet_mode: E(["smart", "strict"]), expected_revision: I(0, Number.MAX_SAFE_INTEGER),
  }, ["action"]), false),
  kulo_life: T("kulo_life", "Apple Health queries only.", O({
    action: E(LIFE_ACTIONS), date: S(16), days: I(1, 365),
    metric: S(64), activity_type: S(128), workout_id: S(128), limit: I(1, 50),
  }, ["action"]), true),
  kulo_browser: makeBrowserTool(),
  kulo_desktop: makeDesktopTool(),
  kulo_android: makeAndroidTool(),
  kulo_skill: makeSkillTool(["list", "read", "inspect", "materialize", "import", "enable", "disable", "update", "rollback", "remove"]),
  kulo_connections: T("kulo_connections", "use(connection_id,operation) + command/path/sub_action.", O({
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
  kulo_present: T("kulo_present", "publish_asset(asset_id): check published. inspect_asset(asset_id|user_avatar|agent_avatar): offset=nextOffset. generate_*(operation_id,prompt).", O({
    action: E(["ui_show", "ui_update", "diagram", "publish_asset", "inspect_asset", "synthesize_speech", "generate_image", "generate_video", "media_status", "report_progress"]),
    evidence: S(480),
    title: S(240), card_id: S(128), revision: I(1, 1_000_000_000), spec_json: S(65_536),
    actions: A(O({ id: S(64), label: S(120), kind: E(["submit", "cancel"]), fields_json: S(16_384) }, ["id", "label", "kind"]), 12),
    svg: S(120_000), fallback_text: S(8000), caption: S(500), motion: E(["none", "reveal", "step"]),
    allow_geometry_warnings: B(), asset_id: S(200),
    name: S(240), mime_type: S(120), offset: I(0, Number.MAX_SAFE_INTEGER), limit: I(1, MCP_TEXT_MAX_BYTES),
    text: S(16_000), operation_id: S(128), prompt: S(16_000), capability_id: S(128),
    job_id: S(128), aspect_ratio: S(32), format: E(["png", "jpeg", "webp", "gif", "svg", "mp4"]),
    duration_seconds: I(1, 60), count: I(1, 10),
  }, ["action"]), false),
};
const mainValidators = new Map<string, SchemaField>(MAIN_BRAIN_MCP_TOOL_NAMES.map(n => [n, MAIN_BRAIN_SPEC_MAP[n].inputSchema]));
export const MAIN_BRAIN_MCP_TOOLS: readonly McpToolDef<MainBrainMcpToolName>[] =
  MAIN_BRAIN_MCP_TOOL_NAMES.map(name => {
    const tool = MAIN_BRAIN_SPEC_MAP[name], inputSchema = advertisedSchema(tool.inputSchema);
    if (name === "kulo_memory") {
      // Some clients keep only flat properties, so also describe the requirement on query.
      inputSchema.properties!.limit = tool.inputSchema.properties!.limit!;
      inputSchema.if = { properties: { action: { const: "history_search" } } };
      inputSchema.then = { required: ["query"], properties: { query: { pattern: "\\S" } } };
      inputSchema.else = { if: { properties: { action: { const: "history_recent" } } },
        then: { propertyNames: { enum: recentFields } } };
    }
    // MCP defaults readOnlyHint to false. Keep explicit read-only annotations and the closed-world hint.
    const annotations = tool.annotations.readOnlyHint ? tool.annotations : { openWorldHint: false as const };
    return { ...tool, inputSchema, annotations };
  });

/** Use the same first-page and size conventions for ACP permission checks and MCP dispatch. */
export function normalizeMainBrainMemoryArgs(name: string, args: unknown): unknown {
  if ((name === "kulo_browser" || name === "kulo_desktop") && isObj(args)) {
    return normalizeComputerToolArgs(name === "kulo_browser" ? "browser" : "desktop", args);
  }
  if (name !== "kulo_memory" || !isObj(args) || args.action !== "history_search") return args;
  const page = { ...args };
  if (page.cursor === "") delete page.cursor;
  if (typeof page.limit === "number" && Number.isSafeInteger(page.limit) && page.limit > 20) page.limit = 20;
  return page;
}

export function mainBrainLocalCorrection(name: string, args: unknown): InputCorrection | undefined {
  return localInputCorrection(name, args, mainValidators.get(name), validateMainBrainToolArguments);
}

export function validateMainBrainToolArguments(name: string, value: unknown): value is Record<string, unknown> {
  const schema = mainValidators.get(name);
  if (!schema || !isObj(value)) return false;
  return !actionIssue(mainContracts[name]!, value, schema);
}

export function startMainBrainMcp(o: MainBrainMcpOptions): Promise<MainBrainMcpServer> {
  if (!validBaseScope(o) || !Number.isSafeInteger(o.conversationId) || o.conversationId < 0 || !o.turnToken) {
    return Promise.reject(new Error("Invalid main-brain MCP scope"));
  }
  const allowSet = o.enabledTools !== undefined ? new Set(o.enabledTools) : undefined;
  const enabled = allowSet ? MAIN_BRAIN_MCP_TOOLS.filter((t) => allowSet.has(t.name)) : MAIN_BRAIN_MCP_TOOLS;
  const tools = enabled.map(t => fetchOnlyTool(o.scopedChat ? scopeTool(t, "member", mainContracts) : t, o.kuloWebFetchOnly));
  const schemas = new Map<string, SchemaField>(tools.map(t => {
    const raw = fetchOnlyTool(MAIN_BRAIN_SPEC_MAP[t.name], o.kuloWebFetchOnly);
    return [t.name, (o.scopedChat ? scopeTool(raw, "member", mainContracts) : raw).inputSchema];
  }));
  const enabledNames = new Set<string>(tools.map((t) => t.name));
  const instructions = [
    tools.length ? `Kulo main-brain controls: ${tools.map(t => t.name).join(", ")}.` : "Kulo main-brain controls: none enabled.",
    enabledNames.has("kulo_tasks") && "kulo_tasks supports transfer(task_id,mode=supervisor|owner,member_id?). For [KULO_EXTERNAL_PERMISSION] use approve_permission with the supplied task_id, run_epoch and permission_id. Only mode=decide requires choice_id. For [KULO_HOST_ACTION_REQUEST] use decide_host_action(request_id,decision).",
    enabledNames.has("kulo_life") && "kulo_life uses health_status for Apple Health.",
  ].filter(Boolean).join("\n");
  return startLoopbackMcp({
    delivery: o.delivery, serverName: MAIN_BRAIN_MCP_SERVER_NAME, label: "main-brain", instructions,
    tools, contracts: mainContracts, validationSchema: name => schemas.get(name), redact: o.redact, requestTimeoutMs: 90_000,
    normalizeArgs: normalizeMainBrainMemoryArgs, onCorrection: o.onCorrection,
    denied: (name, args) => typeof args.action === "string" && (
      (o.kuloWebFetchOnly && name === "kulo_web" && args.action !== "fetch") ||
      (name === "kulo_life" && /^(ha_|expression_set$|health_(?:profile_update|log_training|update_training|fuse_workout|sync_training)$)/.test(args.action)) ||
      (!!o.scopedChat && !!mainValidators.get(name)?.properties?.action?.enum?.includes(args.action)
        && !memberChatActionAllowed(name, args.action))
    ),
    invalidArgsHint: (name, args) => o.scopedChat && name === "kulo_memory" ? undefined : mainBrainLocalCorrection(name, args) ?? endpointInputCorrection(name, args),
    validateArgs: (name, args): args is Record<string, unknown> =>
      enabledNames.has(name) && (!o.kuloWebFetchOnly || name !== "kulo_web" || isObj(args) && args.action === "fetch")
      && validateMainBrainToolArguments(name, args) && (!o.scopedChat || memberChatActionAllowed(name, args.action)),
    invoke: (name, args, callId, inlineTextBytes) => o.handler({
      inlineTextBytes,
      ...(callId && { callId }), scopeKind: "main", runId: o.runId, taskId: o.taskId, runEpoch: o.runEpoch, cwd: o.cwd,
      allowSubagents: false, conversationId: o.conversationId, turnToken: o.turnToken,
      name: name as MainBrainMcpToolName, args,
    }),
  });
}
