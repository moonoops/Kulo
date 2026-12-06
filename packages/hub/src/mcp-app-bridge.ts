import { randomBytes } from "node:crypto";
import {
  MCP_APP_MAX_CONCURRENT_CALLS_PER_VIEW, MCP_APP_MAX_HTML_BYTES, MCP_APP_PROTOCOL_VERSION,
  isValidMcpAppResourceUri, redactSensitiveText,
  type ConnectionRecordView, type ConnectionSecrets, type McpAppCreateViewRequest, type McpAppInlineMeta,
  type McpAppReadResourceRequest, type McpAppResourcePayload, type McpAppSandboxConfig,
  type McpAppToolCallRequest, type McpAppToolCallResponse, type McpAppViewSession, type McpAppViewToolResult,
} from "@kulo/protocol";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";
import type { McpAppToolResultCapture, McpConnectionPool } from "./mcp-connections.js";
import type { McpAppSandboxProxyServer } from "./mcp-app-sandbox-proxy.js";
import { isMcpAggregatorConnection } from "./mcp-presets.js";

const VIEW_TTL_MS = 15 * 60_000;
const CAPTURE_TTL_MS = 30 * 60_000;
const MAX_ACTIVE_VIEWS = 64;
const MAX_CAPTURED_RESULTS = 128;
const MAX_TOOL_ARGS_BYTES = 64 * 1024;
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/;
const UNSAFE_ARG_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export class McpAppError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "McpAppError";
  }
}
function fail(status: number, code: string, msg: string): never { throw new McpAppError(status, code, msg); }
function check(cond: unknown, status: number, code: string, msg: string): asserts cond { if (!cond) fail(status, code, msg); }

export interface McpAppBridgeConnectionsPort {
  getConnectionRecord(id: string): ConnectionRecordView | undefined;
  redact(text: string): string;
  withMcpAppPool<T>(
    connectionId: string, expectedRevision: number,
    work: (pool: McpConnectionPool, record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}
export interface McpAppBridgeOptions {
  connections: McpAppBridgeConnectionsPort;
  sandboxProxy?: Pick<McpAppSandboxProxyServer, "origin" | "url" | "allowHostOrigin">;
  viewTtlMs?: number; now?: () => number;
}
interface StoredToolCapture {
  resultRef: string; connectionId: string; connectionRevision: number; toolName: string;
  resourceUri: string; title?: string; viewResult: McpAppViewToolResult; createdAt: number;
}
interface ActiveViewEntry {
  viewId: string; sessionHandle: string; principalId: string; connectionId: string; connectionName: string;
  connectionRevision: number; resourceUri: string; toolName: string; title?: string;
  initialToolResult?: McpAppViewToolResult; inFlightCalls: number; controllers: Set<AbortController>;
  createdAt: number; expiresAt: number; closed: boolean;
}

function validateSafeToolArguments(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  check(isRecord(raw), 400, "mcp_app_invalid_arguments", "工具参数必须为 JSON 对象。");
  check(Buffer.byteLength(JSON.stringify(raw), "utf8") <= MAX_TOOL_ARGS_BYTES, 400, "mcp_app_invalid_arguments", "工具参数超过 64 KiB 限制。");
  for (const stack: unknown[] = [raw]; stack.length;) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
      check(!UNSAFE_ARG_KEYS.has(k), 400, "mcp_app_invalid_arguments", "工具参数包含禁止字段。");
      if (v && typeof v === "object") stack.push(v);
    }
  }
  return raw;
}

const isLiveMcpAppRecord = (live: ConnectionRecordView | undefined, expectedRevision: number): live is ConnectionRecordView => Boolean(
  live && live.kind === "mcp" && live.revision === expectedRevision && !live.mcpDisabled
  && live.mcpAppsEnabled === true && !isMcpAggregatorConnection(live)
  && !(live.mcpTransport === "http" && (live.mcpAuthMode ?? "oauth") === "oauth" && !live.mcpOAuthAuthorized),
);

function evictOldest<K, V>(map: Map<K, V>, max: number, onEvict?: (k: K, v: V) => void): void {
  while (map.size >= max) {
    const k = map.keys().next().value;
    if (k === undefined) break;
    if (onEvict) onEvict(k, map.get(k)!); else map.delete(k);
  }
}

/** Manages read-only inline MCP App View lifecycles, result snapshots, resource loading, and read-only tool proxying. */
export class McpAppBridgeService {
  readonly #connections: McpAppBridgeConnectionsPort;
  #sandboxProxy?: Pick<McpAppSandboxProxyServer, "origin" | "url" | "allowHostOrigin">;
  readonly #viewTtlMs: number;
  readonly #now: () => number;
  readonly #views = new Map<string, ActiveViewEntry>();
  readonly #captures = new Map<string, StoredToolCapture>();
  #closed = false;

  constructor(options: McpAppBridgeOptions) {
    this.#connections = options.connections;
    this.#sandboxProxy = options.sandboxProxy;
    this.#viewTtlMs = options.viewTtlMs ?? VIEW_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  setSandboxProxy(proxy: Pick<McpAppSandboxProxyServer, "origin" | "url" | "allowHostOrigin"> | undefined): void { this.#sandboxProxy = proxy; }
  allowHostOrigin(origin: string): boolean { return this.#sandboxProxy?.allowHostOrigin(origin) ?? false; }
  get activeViewCount(): number { return this.#views.size; }
  getConfig(): McpAppSandboxConfig {
    return compact({
      enabled: Boolean(this.#sandboxProxy?.origin && this.#sandboxProxy?.url),
      sandboxOrigin: this.#sandboxProxy?.origin, sandboxUrl: this.#sandboxProxy?.url,
      protocolVersion: MCP_APP_PROTOCOL_VERSION, maxHtmlBytes: MCP_APP_MAX_HTML_BYTES, maxConcurrentCalls: MCP_APP_MAX_CONCURRENT_CALLS_PER_VIEW,
    });
  }

  #redact(text: string): string { return this.#connections.redact(redactSensitiveText(text)); }
  #prune(now: number): void {
    for (const [id, v] of this.#views) if (v.closed || now > v.expiresAt) this.#destroyView(id, v);
    for (const [ref, c] of this.#captures) if (now - c.createdAt > CAPTURE_TTL_MS) this.#captures.delete(ref);
  }
  #destroyView(viewId: string, view: ActiveViewEntry): void {
    view.closed = true;
    for (const c of view.controllers) c.abort();
    view.controllers.clear();
    this.#views.delete(viewId);
  }

  #assertEligibleConnection(connectionId: string, expectedRevision?: number): ConnectionRecordView {
    const rec = this.#connections.getConnectionRecord(connectionId);
    check(rec, 404, "mcp_app_connection_not_found", "此 MCP 连接不存在或已移除。");
    check(rec.kind === "mcp", 403, "mcp_app_not_eligible", "仅 MCP 连接支持内联视图。");
    check(!isMcpAggregatorConnection(rec), 403, "mcp_app_aggregator_forbidden", "聚合型 MCP 连接禁止启用内联 MCP App。");
    check(rec.mcpAppsEnabled === true, 403, "mcp_app_not_enabled", "请先在连接设置中显式开启「允许内联 MCP App（只读原型）」。");
    check(!rec.mcpDisabled, 403, "mcp_app_connection_disabled", "此 MCP 连接已禁用。");
    check(!(rec.mcpTransport === "http" && (rec.mcpAuthMode ?? "oauth") === "oauth" && !rec.mcpOAuthAuthorized), 401, "mcp_app_auth_required", "此 MCP 连接尚未完成 OAuth 授权。");
    check(expectedRevision === undefined || rec.revision === expectedRevision, 410, "mcp_app_connection_changed", "连接配置已变更，旧视图已失效，请重新展开。");
    return rec;
  }

  #assertActiveView(principalId: string, viewId: string): ActiveViewEntry {
    check(!this.#closed, 503, "mcp_app_bridge_closed", "MCP App 服务已关闭。");
    const cleanId = readNonEmptyString(viewId);
    check(cleanId, 400, "mcp_app_invalid_view_id", "缺少有效的视图标识 viewId。");
    const view = this.#views.get(cleanId);
    check(view && !view.closed, 410, "mcp_app_view_invalidated", "该 MCP App 视图已关闭或失效。");
    if (this.#now() > view.expiresAt) { this.#destroyView(cleanId, view); fail(410, "mcp_app_view_expired", "该 MCP App 视图已过期，请重新展开。"); }
    check(view.principalId === principalId, 403, "mcp_app_view_forbidden", "当前客户端无权访问该 MCP App 视图。");
    if (!isLiveMcpAppRecord(this.#connections.getConnectionRecord(view.connectionId), view.connectionRevision)) {
      this.#destroyView(cleanId, view);
      fail(410, "mcp_app_view_invalidated", "关联连接已修改、禁用或撤权，视图已立即失效。");
    }
    return view;
  }

  async #runInView<T>(
    principalId: string, view: ActiveViewEntry, signal: AbortSignal | undefined,
    work: (pool: McpConnectionPool, record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, sig: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    view.controllers.add(controller);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const result = await this.#connections.withMcpAppPool(view.connectionId, view.connectionRevision, work, combined);
      this.#assertActiveView(principalId, view.viewId);
      return result;
    } catch (error) { throw this.#mapError(error); }
    finally { view.controllers.delete(controller); }
  }

  recordToolResult(capture: McpAppToolResultCapture): McpAppInlineMeta {
    const now = this.#now();
    this.#prune(now);
    const resultRef = `mcpr_${randomBytes(12).toString("hex")}`;
    const title = capture.title ? this.#redact(capture.title).slice(0, 120) : undefined;
    const resourceUri = this.#redact(capture.resourceUri).slice(0, 512), toolName = capture.toolName.slice(0, 128);
    evictOldest(this.#captures, MAX_CAPTURED_RESULTS);
    this.#captures.set(resultRef, compact({ resultRef, connectionId: capture.connectionId, connectionRevision: capture.connectionRevision, toolName, resourceUri, title, viewResult: capture.viewResult, createdAt: now }));
    return compact({ connectionId: capture.connectionId, connectionName: this.#redact(capture.connectionName).slice(0, 120), connectionRevision: capture.connectionRevision, toolName, resourceUri, title, resultRef, readOnly: true as const });
  }

  createView(principalId: string, input: McpAppCreateViewRequest): McpAppViewSession {
    check(!this.#closed, 503, "mcp_app_bridge_closed", "MCP App 服务已关闭。");
    check(principalId, 401, "mcp_app_unauthorized", "需要有效的已认证客户端主体。");
    const proxy = this.#sandboxProxy;
    check(proxy?.origin && proxy?.url, 503, "mcp_app_sandbox_unavailable", "独立异源 MCP App 沙箱代理尚未就绪。");
    const now = this.#now();
    this.#prune(now);
    const connectionId = readNonEmptyString(input.connectionId, 256);
    const toolName = readNonEmptyString(input.toolName) ?? "", resourceUri = readNonEmptyString(input.resourceUri) ?? "";
    check(connectionId, 400, "mcp_app_invalid_request", "缺少有效的连接标识 connectionId。");
    check(MCP_TOOL_NAME_RE.test(toolName), 400, "mcp_app_invalid_request", "缺少有效的工具名称 toolName。");
    check(isValidMcpAppResourceUri(resourceUri), 400, "mcp_app_invalid_uri", "MCP App 资源地址必须使用 ui:// 协议。");

    const record = this.#assertEligibleConnection(connectionId, input.expectedRevision);
    const ref = readNonEmptyString(input.resultRef), cap = ref ? this.#captures.get(ref) : undefined;
    const initialToolResult = cap && cap.connectionId === record.id && cap.connectionRevision === record.revision && cap.resourceUri === resourceUri ? cap.viewResult : undefined;
    evictOldest(this.#views, MAX_ACTIVE_VIEWS, (k, v) => this.#destroyView(k, v));
    const viewId = `mcpv_${randomBytes(16).toString("hex")}`, sessionHandle = `mcps_${randomBytes(12).toString("hex")}`;
    const title = readNonEmptyString(input.title) ? this.#redact(input.title!.trim()).slice(0, 120) : undefined;
    const entry: ActiveViewEntry = {
      viewId, sessionHandle, principalId, connectionId: record.id, connectionName: this.#redact(record.name).slice(0, 120),
      connectionRevision: record.revision, resourceUri, toolName, title, initialToolResult,
      inFlightCalls: 0, controllers: new Set(), createdAt: now, expiresAt: now + this.#viewTtlMs, closed: false,
    };
    this.#views.set(viewId, entry);
    return compact({
      viewId, sessionHandle, connectionId: entry.connectionId, connectionName: entry.connectionName, connectionRevision: entry.connectionRevision,
      resourceUri, toolName, title, readOnly: true as const, protocolVersion: MCP_APP_PROTOCOL_VERSION,
      sandboxOrigin: proxy.origin, sandboxUrl: proxy.url, initialToolResult, createdAt: entry.createdAt, expiresAt: entry.expiresAt,
    });
  }

  async readResource(principalId: string, input: McpAppReadResourceRequest, signal?: AbortSignal): Promise<McpAppResourcePayload> {
    const view = this.#assertActiveView(principalId, input.viewId);
    const targetUri = input.uri !== undefined ? String(input.uri).trim() : view.resourceUri;
    check(isValidMcpAppResourceUri(targetUri) && targetUri === view.resourceUri, 403, "mcp_app_resource_scope_denied", "只读视图仅允许加载当前绑定的 ui:// 资源。");
    const loaded = await this.#runInView(principalId, view, signal, (pool, rec, sec, bind, sig) => pool.readAppResource(rec, sec, bind, targetUri, sig));
    return compact({ viewId: view.viewId, uri: loaded.uri, mimeType: loaded.mimeType, html: loaded.html, byteLength: loaded.byteLength, csp: loaded.csp });
  }

  async callTool(principalId: string, input: McpAppToolCallRequest, signal?: AbortSignal): Promise<McpAppToolCallResponse> {
    const view = this.#assertActiveView(principalId, input.viewId), toolName = readNonEmptyString(input.toolName) ?? "";
    check(MCP_TOOL_NAME_RE.test(toolName), 400, "mcp_app_invalid_tool", "工具名称无效。");
    const args = validateSafeToolArguments(input.arguments);
    check(view.inFlightCalls < MCP_APP_MAX_CONCURRENT_CALLS_PER_VIEW, 429, "mcp_app_concurrency_limit", `单个 MCP App 视图最多同时发起 ${MCP_APP_MAX_CONCURRENT_CALLS_PER_VIEW} 个只读调用。`);
    view.inFlightCalls += 1;
    try {
      const result = await this.#runInView(principalId, view, signal, (pool, rec, sec, bind, sig) => pool.callAppTool(rec, sec, bind, toolName, args, sig));
      return { viewId: view.viewId, toolName, result };
    } finally { view.inFlightCalls = Math.max(0, view.inFlightCalls - 1); }
  }

  closeView(principalId: string, viewId: string): { closed: boolean } {
    const cleanId = readNonEmptyString(viewId), view = cleanId ? this.#views.get(cleanId) : undefined;
    if (!view) return { closed: false };
    check(view.principalId === principalId, 403, "mcp_app_view_forbidden", "当前客户端无权关闭该 MCP App 视图。");
    this.#destroyView(cleanId!, view);
    return { closed: true };
  }
  invalidateConnection(connectionId: string): void {
    for (const [id, v] of this.#views) if (v.connectionId === connectionId) this.#destroyView(id, v);
    for (const [ref, c] of this.#captures) if (c.connectionId === connectionId) this.#captures.delete(ref);
  }
  reconcileConnections(): void {
    for (const [id, v] of this.#views) {
      if (!isLiveMcpAppRecord(this.#connections.getConnectionRecord(v.connectionId), v.connectionRevision)) this.#destroyView(id, v);
    }
    for (const [ref, c] of this.#captures) {
      const live = this.#connections.getConnectionRecord(c.connectionId);
      if (!live || live.revision !== c.connectionRevision || live.mcpAppsEnabled !== true || live.mcpDisabled) this.#captures.delete(ref);
    }
  }
  close(): void {
    this.#closed = true;
    for (const [id, v] of this.#views) this.#destroyView(id, v);
    this.#captures.clear();
  }

  #mapError(error: unknown): McpAppError {
    if (error instanceof McpAppError) return error;
    const status = isRecord(error) && typeof error.status === "number" ? error.status : 502;
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "mcp_app_execution_failed";
    const mapped = code === "connection_conflict" || code === "connection_not_found" || code === "connection_access_revoked" ? 410 : status;
    return new McpAppError(mapped, code, this.#redact(error instanceof Error ? error.message : "MCP App 请求失败。") || "MCP App 请求失败。");
  }
}
