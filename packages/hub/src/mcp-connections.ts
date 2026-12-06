import os from "node:os";
import {
  McpAuthRequiredError, McpClient, StdioTransport, StreamableHttpTransport, limitMcpContent,
  normalizeMcpInputSchema, toLlmContent,
  type CallToolResult, type ClientCapabilities, type LlmContent, type McpTransport, type ReadResourceResult, type Tool,
} from "@earendil-works/pi-mcp";
import { McpOAuthAuthorizationRequiredError, type OAuthChallenge } from "@earendil-works/pi-mcp/oauth";
import {
  KULO_VERSION, MCP_APP_EXTENSION_ID, MCP_APP_MAX_HTML_BYTES, MCP_APP_MAX_STRUCTURED_BYTES,
  MCP_APP_RESOURCE_MIME_TYPE, extractMcpToolUiMeta, isMcpToolVisibleToApp, isMcpToolVisibleToModel,
  isStrictMcpAppMimeType, isValidMcpAppResourceUri, redactSensitiveText,
  type ConnectionRecordView, type ConnectionSecrets, type ConnectionUseOperation, type ConnectionUseResult,
  type ExecutionTrustMode, type McpAppResourceCsp, type McpAppViewToolResult, type McpToolSummary,
} from "@kulo/protocol";
import { buildSafeMcpDiscoveryEnv } from "@kulo/env";
import type { ConnectionVault } from "./connections.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { buildAugmentedHostPath } from "./host-path.js";
import { createMcpFetch, validateMcpTargetUrl } from "./mcp-fetch.js";
import { McpOAuthRefreshLockManager, createKuloMcpAuthProvider, createVaultMcpOAuthStore, type KuloMcpAuthProvider } from "./mcp-oauth.js";
import { COMPOSIO_PRESET_ID, evaluateComposioCall, filterComposioTools, isComposioSessionMissingError } from "./composio-bridge.js";
import { isBlockedMcpEnvKey, isMcpAggregatorConnection, isNonPublicMcpUrl } from "./mcp-presets.js";

const DEFAULT_IDLE_MS = 5 * 60_000;
const CALL_TIMEOUT_MS = 30_000;
const MAX_MSG_BYTES = 4 * 1024 * 1024;
const MAX_STORED_TOOLS = 200;
const MAX_LIST_TOOLS_BYTES = 32 * 1024;
const MAX_INLINE_IMG_BYTES = 64 * 1024;
const MAX_STRUCT_DEPTH = 10;
const MAX_STRUCT_NODES = 2_048;
const MAX_B64_HTML_BYTES = Math.ceil((MCP_APP_MAX_HTML_BYTES * 4) / 3) + 16;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const DISALLOWED_APP_TOOL_RE = /^(?:delete|remove|drop|destroy|write|create|update|patch|put|post|send|submit|execute|exec|run|mutate|modify|set|reset|clear|purge|revoke|approve|deploy|publish|install|uninstall)(?:[_\-./:]|$)/i;
const SANDBOX_ENV_KEYS = ["LC_CTYPE", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const WIN32_ENV_KEYS = ["SystemRoot", "SYSTEMROOT", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP"];

function fail(status: number, code: string, msg: string): never { throw new KuloHttpError(status, code, msg); }
function check(cond: unknown, status: number, code: string, msg: string): asserts cond { if (!cond) fail(status, code, msg); }
const isAppsEnabled = (r: ConnectionRecordView): boolean => r.mcpAppsEnabled === true && !isMcpAggregatorConnection(r);

export interface McpAppToolResultCapture {
  connectionId: string; connectionName: string; connectionRevision: number;
  toolName: string; title?: string; resourceUri: string; viewResult: McpAppViewToolResult; readOnly: true;
}
export interface McpAppReadResourceOutput {
  uri: string; mimeType: typeof MCP_APP_RESOURCE_MIME_TYPE; html: string; byteLength: number; csp?: McpAppResourceCsp;
}
export type McpOperation = Extract<ConnectionUseOperation, { kind: "mcp" }>;
export interface McpExecuteResult extends ConnectionUseResult { mcpAppCapture?: McpAppToolResultCapture }
export interface McpDiscoverySnapshot { serverName?: string; tools: McpToolSummary[]; updatedAt: number }
export interface McpTransportFactoryContext {
  record: ConnectionRecordView; secrets: ConnectionSecrets; openGetStream: boolean; authProvider?: KuloMcpAuthProvider;
}
export interface McpConnectionPoolOptions {
  vault: ConnectionVault; locks: McpOAuthRefreshLockManager; getBinding: (connectionId: string) => string | undefined;
  redact: (text: string) => string; onSecrets: (values: readonly string[]) => void;
  onAuthorizedChange: (connectionId: string, authorized: boolean) => void;
  onDiscoveryUpdated: (connectionId: string, expectedRevision: number, snapshot: McpDiscoverySnapshot) => Promise<void> | void;
  onComposioSessionExpired?: (connectionId: string, expectedBinding: string, signal?: AbortSignal, failedSessionId?: string) => Promise<ConnectionRecordView | undefined>;
  idleMs?: number; baseFetch?: typeof fetch;
  transportFactory?: (ctx: McpTransportFactoryContext) => McpTransport | Promise<McpTransport>;
  getExecutionTrustMode?: () => ExecutionTrustMode; getBlockedEnvNames?: () => Iterable<string>;
}
interface PoolEntry {
  connectionId: string; revision: number; binding: string; isStdio?: boolean; mcpAppsActive: boolean;
  client: McpClient; authProvider?: KuloMcpAuthProvider; tools: Tool[]; toolsDirty: boolean;
  serverName?: string; idleTimer?: ReturnType<typeof setTimeout>; closing?: Promise<void>;
}

export const isMcpToolReadOnly = (tool: Pick<Tool, "annotations">): boolean =>
  tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
export const isHostApprovedReadOnlyMcpAppTool = (tool: Pick<Tool, "name" | "annotations">): boolean =>
  isMcpToolReadOnly(tool) && !DISALLOWED_APP_TOOL_RE.test(tool.name.trim());

export function sanitizeStructuredContentForView(raw: unknown, redact: (text: string) => string, maxBytes = MCP_APP_MAX_STRUCTURED_BYTES): unknown {
  if (raw === undefined) return undefined;
  let visited = 0, truncated = false;
  const clean = (s: string) => redact(redactSensitiveText(s));
  const walk = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string") return clean(value);
    if (depth >= MAX_STRUCT_DEPTH || visited >= MAX_STRUCT_NODES) { truncated = true; return "[truncated]"; }
    visited += 1;
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        if (visited >= MAX_STRUCT_NODES) { truncated = true; break; }
        out.push(walk(item, depth + 1));
      }
      return out;
    }
    if (typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (UNSAFE_JSON_KEYS.has(k) || v === undefined) continue;
        if (visited >= MAX_STRUCT_NODES) { truncated = true; break; }
        out[clean(k)] = walk(v, depth + 1);
      }
      return out;
    }
    return undefined;
  };
  const sanitized = walk(raw, 0);
  if (sanitized === undefined) return undefined;
  const serialized = clean(JSON.stringify(sanitized));
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) return { _truncated: true, reason: "structured_content_exceeded_limit" };
  const parsed = JSON.parse(serialized) as unknown;
  return truncated && isRecord(parsed) ? { ...parsed, _truncated: true } : parsed;
}

export async function buildMcpAppViewToolResult(rawResult: CallToolResult, redact: (text: string) => string): Promise<McpAppViewToolResult> {
  const cleanTexts = (list: readonly LlmContent[]) =>
    list.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => ({ type: "text" as const, text: redact(redactSensitiveText(b.text)) }));
  const limited = await limitMcpContent(cleanTexts(toLlmContent(rawResult)));
  return compact({
    content: cleanTexts(limited.content),
    structuredContent: rawResult.structuredContent !== undefined ? sanitizeStructuredContentForView(rawResult.structuredContent, redact) : undefined,
    isError: rawResult.isError === true ? true : undefined,
  });
}

function sanitizeResourceCsp(meta: unknown): McpAppResourceCsp | undefined {
  const csp = isRecord(meta) && isRecord(meta.ui) && isRecord(meta.ui.csp) ? meta.ui.csp : undefined;
  if (!csp) return undefined;
  const cleanList = (raw: unknown) => {
    if (!Array.isArray(raw)) return undefined;
    const out = raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 256).slice(0, 16).map((v) => v.trim());
    return out.length ? out : undefined;
  };
  const connectDomains = cleanList(csp.connectDomains), resourceDomains = cleanList(csp.resourceDomains);
  return connectDomains || resourceDomains ? compact({ connectDomains, resourceDomains }) : undefined;
}

function validateMcpAppResourceResult(uri: string, resource: ReadResourceResult, redact: (text: string) => string): McpAppReadResourceOutput {
  const item = resource.contents.find((c) => c.uri === uri) ?? resource.contents[0];
  check(item, 404, "connection_mcp_app_resource_empty", "MCP App 资源内容为空。");
  check(isStrictMcpAppMimeType(item.mimeType), 415, "connection_mcp_app_invalid_mime", "MCP App 资源 MIME 类型必须严格为 text/html;profile=mcp-app。");
  let rawHtml: string;
  if ("text" in item && typeof item.text === "string") rawHtml = item.text;
  else if ("blob" in item && typeof item.blob === "string") {
    check(Buffer.byteLength(item.blob, "utf8") <= MAX_B64_HTML_BYTES, 413, "connection_mcp_app_resource_too_large", "MCP App 资源超过 2.5 MiB 上限。");
    rawHtml = Buffer.from(item.blob, "base64").toString("utf8");
  } else fail(400, "connection_mcp_app_resource_empty", "MCP App 资源缺少 HTML 内容。");
  const overLimitMsg = "MCP App HTML 原文超过 2.5 MiB 硬上限。";
  check(Buffer.byteLength(rawHtml, "utf8") <= MCP_APP_MAX_HTML_BYTES, 413, "connection_mcp_app_resource_too_large", overLimitMsg);
  const html = redact(rawHtml), byteLength = Buffer.byteLength(html, "utf8");
  check(byteLength <= MCP_APP_MAX_HTML_BYTES, 413, "connection_mcp_app_resource_too_large", overLimitMsg);
  return compact({ uri, mimeType: MCP_APP_RESOURCE_MIME_TYPE as typeof MCP_APP_RESOURCE_MIME_TYPE, html, byteLength, csp: sanitizeResourceCsp(item._meta ?? resource._meta) });
}

function projectToolSummary(tool: Tool, redact: (text: string) => string, includeUi: boolean): McpToolSummary {
  const ui = includeUi ? extractMcpToolUiMeta(tool._meta) : undefined;
  return compact({
    name: tool.name, title: tool.title ? redact(tool.title).slice(0, 120) : undefined,
    description: tool.description ? redact(tool.description).slice(0, 300) : undefined,
    readOnly: isMcpToolReadOnly(tool), destructive: tool.annotations?.destructiveHint === true ? true : undefined,
    uiResourceUri: ui?.resourceUri ? redact(ui.resourceUri).slice(0, 256) : undefined, visibility: ui?.visibility,
  });
}
export const summarizeMcpTools = (tools: readonly Tool[], redact: (text: string) => string): McpToolSummary[] =>
  tools.filter((t) => isMcpToolVisibleToModel(t._meta)).slice(0, MAX_STORED_TOOLS).map((t) => projectToolSummary(t, redact, true));

export function buildMcpStdioEnv(
  secrets: ConnectionSecrets, allowedKeys: readonly string[],
  options?: { trustMode?: ExecutionTrustMode; blockedEnvNames?: Iterable<string> },
): Record<string, string> {
  const base: Record<string, string> = { PATH: buildAugmentedHostPath(), HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: process.env.LANG || "en_US.UTF-8" };
  const env: Record<string, string> = options?.trustMode === "trusted"
    ? { ...buildSafeMcpDiscoveryEnv({ sourceEnv: process.env, blockedEnvNames: options.blockedEnvNames }), ...base } : base;
  if (options?.trustMode !== "trusted") {
    for (const name of process.platform === "win32" ? [...SANDBOX_ENV_KEYS, ...WIN32_ENV_KEYS] : SANDBOX_ENV_KEYS) {
      const val = process.env[name];
      if (val && !val.startsWith("()")) env[name] = val;
    }
  }
  for (const key of allowedKeys) {
    if (isBlockedMcpEnvKey(key)) continue;
    const val = secrets[key];
    if (typeof val === "string" && val.length > 0 && !val.includes("\0")) env[key] = val;
  }
  return env;
}

/** Redacts text FIRST before middle-truncation, summarizes oversized images, and bounds via limitMcpContent. */
export async function sanitizeMcpCallContent(blocks: readonly LlmContent[], redact: (text: string) => string): Promise<LlmContent[]> {
  let keptImages = 0;
  const redacted: LlmContent[] = [];
  for (const b of blocks) {
    if (b.type === "text") redacted.push({ type: "text", text: redact(b.text) });
    else if (b.type === "image") {
      const bytes = Buffer.byteLength(b.data, "utf8");
      if (keptImages === 0 && bytes <= MAX_INLINE_IMG_BYTES) { keptImages++; redacted.push(b); }
      else redacted.push({ type: "text", text: `[Image omitted: ${redact(b.mimeType || "image/*")}, ${bytes} bytes]` });
    }
  }
  const limited = await limitMcpContent(redacted);
  return limited.content.map((b) => (b.type === "text" ? { type: "text", text: redact(b.text) } : b));
}

export class McpConnectionPool {
  readonly #options: McpConnectionPoolOptions;
  readonly #idleMs: number;
  readonly #entries = new Map<string, PoolEntry>();
  readonly #connecting = new Map<string, Promise<PoolEntry>>();
  readonly #challenges = new Map<string, OAuthChallenge>();
  #stdioGeneration = 0;
  #closed = false;

  constructor(options: McpConnectionPoolOptions) {
    this.#options = options;
    this.#idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  }
  getChallenge(connectionId: string): OAuthChallenge | undefined { return this.#challenges.get(connectionId); }
  clearChallenge(connectionId: string): void { this.#challenges.delete(connectionId); }

  #touchIdle(entry: PoolEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.#entries.get(entry.connectionId) === entry) void this.#closeEntry(entry);
    }, this.#idleMs);
    entry.idleTimer.unref();
  }
  async #closeEntry(entry: PoolEntry): Promise<void> {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    if (this.#entries.get(entry.connectionId) === entry) this.#entries.delete(entry.connectionId);
    entry.closing ??= (async () => {
      await entry.authProvider?.settled().catch(() => undefined);
      await entry.client.close().catch(() => undefined);
    })();
    await entry.closing;
  }
  #discoverySnapshot(serverName: string | undefined, tools: readonly Tool[]): McpDiscoverySnapshot {
    return compact({ serverName, tools: summarizeMcpTools(tools, this.#options.redact), updatedAt: Date.now() });
  }
  #mapError(error: unknown): never {
    if (error instanceof McpOAuthAuthorizationRequiredError || error instanceof McpAuthRequiredError)
      fail(401, "connection_mcp_auth_required", "此 MCP 应用需要完成或重新进行 OAuth 授权。");
    if (isRecord(error) && typeof error.code === "string" && error.code.startsWith("connection_")) throw error;
    fail(502, "connection_mcp_execution_failed", (error instanceof Error ? this.#options.redact(error.message) : "MCP 调用失败") || "MCP 调用失败。");
  }

  async #buildTransport(record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, openGetStream: boolean) {
    const trusted = this.#options.getExecutionTrustMode?.() === "trusted";
    let authProvider: KuloMcpAuthProvider | undefined;
    if (record.mcpTransport === "http" && record.url && (record.mcpAuthMode ?? "oauth") === "oauth") {
      const store = createVaultMcpOAuthStore({
        connectionId: record.id, serverUrl: record.url, expectedBinding: binding, vault: this.#options.vault, locks: this.#options.locks,
        getCurrentBinding: () => this.#options.getBinding(record.id), onSecrets: this.#options.onSecrets,
        onAuthorizedChange: (ok) => this.#options.onAuthorizedChange(record.id, ok),
      });
      authProvider = createKuloMcpAuthProvider({
        serverUrl: record.url, store, clientId: record.mcpOAuthClientId, clientSecret: secrets.clientSecret,
        fetch: createMcpFetch({ allowPrivateNetwork: trusted || isNonPublicMcpUrl(record.url), allowPrivateHttp: trusted, timeoutMs: 15_000, baseFetch: this.#options.baseFetch }),
        onChallenge: (ch) => this.#challenges.set(record.id, ch),
      });
    }
    if (this.#options.transportFactory)
      return { transport: await this.#options.transportFactory({ record, secrets, openGetStream, authProvider }), authProvider };
    if (record.mcpDisabled)
      fail(409, "connection_mcp_disabled", "此 MCP 连接当前已禁用，请先在授权凭据中启用。");
    if (record.mcpTransport === "http") {
      if (!record.url) fail(400, "connection_mcp_invalid_config", "缺少远程 MCP 服务地址。");
      const allowPrivateNetwork = trusted || isNonPublicMcpUrl(record.url);
      validateMcpTargetUrl(record.url, { allowPrivateNetwork, allowPrivateHttp: trusted });
      const headers: Record<string, string> = {}, authMode = record.mcpAuthMode ?? "oauth";
      let authHeaderName: string | undefined;
      if (authMode === "bearer") {
        if (!secrets.apiKey) fail(409, "connection_credential_missing", "缺少 MCP 访问令牌。");
        headers.Authorization = `Bearer ${secrets.apiKey}`;
      }
      else if (authMode === "header") {
        if (!secrets.apiKey) fail(409, "connection_credential_missing", "缺少 MCP 认证请求头密钥。");
        authHeaderName = record.headerName || "X-API-Key";
        headers[authHeaderName] = secrets.apiKey;
      }
      return {
        transport: new StreamableHttpTransport({
          url: record.url, headers, openGetStream, maxMessageBytes: MAX_MSG_BYTES,
          fetch: createMcpFetch(compact({ allowPrivateNetwork, allowPrivateHttp: trusted, allowSafeRedirects: trusted, authHeaderName, baseFetch: this.#options.baseFetch })),
          ...(authProvider ? { authProvider } : {}),
        }),
        authProvider,
      };
    }
    if (record.mcpTransport === "stdio") {
      if (!record.mcpCommand) fail(400, "connection_mcp_invalid_config", "缺少本机 MCP 启动命令。");
      return {
        transport: new StdioTransport({
          command: record.mcpCommand, args: record.mcpArgs ?? [], ...(record.mcpCwd ? { cwd: record.mcpCwd } : {}),
          inheritEnv: false, maxMessageBytes: MAX_MSG_BYTES, closeTimeoutMs: 2_000,
          env: buildMcpStdioEnv(secrets, (record.credentialFields ?? []).map((f) => f.key), {
            trustMode: this.#options.getExecutionTrustMode?.() ?? "sandboxed", blockedEnvNames: this.#options.getBlockedEnvNames?.(),
          }),
        }),
      };
    }
    fail(400, "connection_mcp_invalid_config", "不支持的 MCP 传输类型。");
  }

  async #openEntry(record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, openGetStream: boolean, signal?: AbortSignal): Promise<PoolEntry> {
    signal?.throwIfAborted();
    const mcpAppsActive = isAppsEnabled(record), { transport, authProvider } = await this.#buildTransport(record, secrets, binding, openGetStream);
    const client = new McpClient({
      name: "kulo", version: KULO_VERSION, requestTimeoutMs: CALL_TIMEOUT_MS,
      ...(mcpAppsActive ? { capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_RESOURCE_MIME_TYPE] } } } as ClientCapabilities } : {}),
    });
    try {
      const init = await client.connect(transport);
      signal?.throwIfAborted();
      const tools = filterComposioTools(record, init.capabilities?.tools ? await client.listTools({ signal, timeoutMs: 20_000 }) : []);
      const serverName = init.serverInfo?.title || init.serverInfo?.name;
      const entry: PoolEntry = { connectionId: record.id, revision: record.revision, binding, isStdio: record.mcpTransport === "stdio", mcpAppsActive, client, authProvider, tools, toolsDirty: false, serverName };
      client.onNotification("notifications/tools/list_changed", () => { entry.toolsDirty = true; });
      client.onClose(() => {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        if (this.#entries.get(record.id) === entry) this.#entries.delete(record.id);
      });
      await this.#options.onDiscoveryUpdated(record.id, record.revision, this.#discoverySnapshot(serverName, tools));
      return entry;
    } catch (err) {
      await authProvider?.settled().catch(() => undefined);
      await client.close().catch(() => undefined);
      this.#mapError(err);
    }
  }

  async #getOrConnect(record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, signal?: AbortSignal): Promise<PoolEntry> {
    if (this.#closed) fail(503, "connection_manager_closed", "连接池已关闭。");
    const existing = this.#entries.get(record.id);
    if (existing && existing.revision === record.revision && existing.binding === binding && existing.client.connectionState === "connected") {
      this.#touchIdle(existing);
      return existing;
    }
    if (existing) await this.#closeEntry(existing);
    let pending = this.#connecting.get(record.id);
    if (!pending) {
      const stdioGen = record.mcpTransport === "stdio" ? this.#stdioGeneration : undefined;
      pending = this.#openEntry(record, secrets, binding, true, signal).then((entry) => {
        if (this.#closed || this.#options.getBinding(record.id) !== binding || (stdioGen !== undefined && this.#stdioGeneration !== stdioGen)) {
          void this.#closeEntry(entry);
          fail(409, "connection_conflict", "连接配置或执行模式已变更，请重试。");
        }
        this.#entries.set(record.id, entry);
        this.#touchIdle(entry);
        return entry;
      }).finally(() => { if (this.#connecting.get(record.id) === pending) this.#connecting.delete(record.id); });
      this.#connecting.set(record.id, pending);
    }
    return pending;
  }

  async #ensureFreshTools(record: ConnectionRecordView, entry: PoolEntry, forceRefresh: boolean, signal?: AbortSignal): Promise<Tool[]> {
    if (forceRefresh || entry.toolsDirty) {
      entry.tools = filterComposioTools(record, await entry.client.listTools({ signal, timeoutMs: 20_000 }));
      entry.toolsDirty = false;
      await this.#options.onDiscoveryUpdated(entry.connectionId, entry.revision, this.#discoverySnapshot(entry.serverName, entry.tools));
    }
    return entry.tools;
  }

  async #withComposioRetry<T>(record: ConnectionRecordView, binding: string, opts: { invalidateOnRetry?: boolean; mapErr?: boolean; signal?: AbortSignal }, run: (cur: ConnectionRecordView) => Promise<T>): Promise<T> {
    let current = record;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await run(current); }
      catch (error) {
        if (attempt === 0 && current.mcpPresetId === COMPOSIO_PRESET_ID && isComposioSessionMissingError(error) && this.#options.onComposioSessionExpired) {
          if (opts.invalidateOnRetry) await this.invalidate(current.id);
          const refreshed = await this.#options.onComposioSessionExpired(current.id, binding, opts.signal, current.mcpComposioSessionId);
          if (refreshed) { current = refreshed; continue; }
        }
        if (opts.mapErr) this.#mapError(error);
        throw error;
      }
    }
    fail(502, "connection_mcp_execution_failed", "MCP 调用失败。");
  }

  /** Lightweight one-shot probe (openGetStream: false) for connection test & post-OAuth discovery. */
  async test(record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, signal?: AbortSignal): Promise<McpDiscoverySnapshot> {
    if (this.#closed) fail(503, "connection_manager_closed", "连接池已关闭。");
    return this.#withComposioRetry(record, binding, { signal }, async (current) => {
      const entry = await this.#openEntry(current, secrets, binding, false, signal);
      const snapshot = this.#discoverySnapshot(entry.serverName, entry.tools);
      await this.#closeEntry(entry);
      return snapshot;
    });
  }

  async execute(
    record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, operation: McpOperation,
    options: { readOnly?: boolean; signal?: AbortSignal; onOutwardAction?: (label: string) => void | Promise<void> } = {},
  ): Promise<McpExecuteResult> {
    const composioPolicy = evaluateComposioCall(record, operation, { readOnly: options.readOnly });
    let outwardRecorded = false;
    return this.#withComposioRetry(record, binding, { invalidateOnRetry: true, mapErr: true, signal: options.signal }, async (current) => {
      const entry = await this.#getOrConnect(current, secrets, binding, options.signal);
      this.#touchIdle(entry);
      if (operation.action === "list_tools") {
        const tools = (await this.#ensureFreshTools(current, entry, operation.refresh === true, options.signal)).filter((t) => isMcpToolVisibleToModel(t._meta));
        const query = operation.query?.trim().toLowerCase() ?? "";
        const matched = query ? tools.filter((t) => `${t.name} ${t.title ?? ""} ${t.description ?? ""}`.toLowerCase().includes(query)) : tools;
        const includeUi = isAppsEnabled(current), outTools: Array<Record<string, unknown>> = [];
        let approxBytes = 256;
        for (const tool of matched.slice(0, Math.max(1, Math.min(30, operation.limit ?? 20)))) {
          const { visibility: _v, ...base } = projectToolSummary(tool, this.#options.redact, includeUi);
          const serialized = this.#options.redact(JSON.stringify({ ...base, inputSchema: normalizeMcpInputSchema(tool.inputSchema) }));
          if ((approxBytes += Buffer.byteLength(serialized, "utf8")) > MAX_LIST_TOOLS_BYTES) break;
          outTools.push(JSON.parse(serialized) as Record<string, unknown>);
        }
        return { kind: "mcp", output: JSON.stringify({ untrustedData: true, connectionId: current.id, total: tools.length, matched: matched.length, returned: outTools.length, tools: outTools }) };
      }
      const target = (await this.#ensureFreshTools(current, entry, false, options.signal)).find((i) => i.name === operation.tool);
      check(target, 400, "connection_mcp_tool_not_found", `此 MCP 服务未提供名为「${operation.tool}」的工具。`);
      check(isMcpToolVisibleToModel(target._meta), 403, "connection_mcp_tool_app_only", "此 MCP 工具仅限应用视图调用，模型不可直接调用。");
      check(!options.readOnly || isMcpToolReadOnly(target), 403, "connection_read_only", "只读任务不能调用非只读 MCP 工具（工具未明确声明 readOnlyHint=true 且非破坏性）。");
      if (!outwardRecorded) {
        const label = composioPolicy.forceOutwardLabel ?? (!composioPolicy.skipOutwardAction && !isMcpToolReadOnly(target) ? `mcp:${current.name}:${operation.tool}` : undefined);
        if (label) { outwardRecorded = true; await options.onOutwardAction?.(label); }
      }
      const rawResult = await entry.client.callTool(operation.tool, operation.arguments ?? {}, { signal: options.signal, timeoutMs: CALL_TIMEOUT_MS });
      this.#touchIdle(entry);
      const sanitized = await sanitizeMcpCallContent(toLlmContent(rawResult), this.#options.redact);
      const uiMeta = isAppsEnabled(current) && isHostApprovedReadOnlyMcpAppTool(target) ? extractMcpToolUiMeta(target._meta) : undefined;
      const mcpAppCapture: McpAppToolResultCapture | undefined = uiMeta?.resourceUri ? compact({
        connectionId: current.id, connectionName: this.#options.redact(current.name).slice(0, 120), connectionRevision: current.revision,
        toolName: target.name, title: target.title ? this.#options.redact(target.title).slice(0, 120) : undefined,
        resourceUri: this.#options.redact(uiMeta.resourceUri).slice(0, 512),
        viewResult: await buildMcpAppViewToolResult(rawResult, this.#options.redact), readOnly: true as const,
      }) : undefined;
      return compact({ kind: "mcp" as const, output: JSON.stringify({ untrustedData: true, connectionId: current.id, tool: operation.tool, isError: rawResult.isError === true, content: sanitized }), mcpAppCapture });
    });
  }

  async #withAppEntry<T>(record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, signal: AbortSignal | undefined, fn: (entry: PoolEntry) => Promise<T>): Promise<T> {
    if (!isAppsEnabled(record)) fail(403, "connection_mcp_apps_disabled", "该连接未启用只读内联 MCP App。");
    try {
      const entry = await this.#getOrConnect(record, secrets, binding, signal);
      this.#touchIdle(entry);
      const res = await fn(entry);
      this.#touchIdle(entry);
      return res;
    } catch (error) { this.#mapError(error); }
  }

  readAppResource(record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, uri: string, signal?: AbortSignal): Promise<McpAppReadResourceOutput> {
    check(isAppsEnabled(record), 403, "connection_mcp_apps_disabled", "该连接未启用只读内联 MCP App。");
    check(isValidMcpAppResourceUri(uri), 400, "connection_mcp_app_invalid_uri", "无效的 MCP App 资源地址（仅允许 ui:// 协议）。");
    return this.#withAppEntry(record, secrets, binding, signal, async (entry) =>
      validateMcpAppResourceResult(uri, await entry.client.readResource(uri, { signal, timeoutMs: CALL_TIMEOUT_MS }), this.#options.redact));
  }

  callAppTool(record: ConnectionRecordView, secrets: ConnectionSecrets, binding: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpAppViewToolResult> {
    return this.#withAppEntry(record, secrets, binding, signal, async (entry) => {
      const target = (await this.#ensureFreshTools(record, entry, false, signal)).find((i) => i.name === toolName);
      check(target, 404, "connection_mcp_tool_not_found", `此 MCP 服务未提供名为「${toolName}」的工具。`);
      check(isMcpToolVisibleToApp(target._meta), 403, "connection_mcp_app_tool_visibility_denied", "此 MCP 工具仅供模型调用，禁止应用视图调用。");
      check(isHostApprovedReadOnlyMcpAppTool(target), 403, "connection_mcp_app_write_forbidden", "MCP App 只读原型拒绝执行写操作或非只读工具。");
      return buildMcpAppViewToolResult(await entry.client.callTool(toolName, args, { signal, timeoutMs: CALL_TIMEOUT_MS }), this.#options.redact);
    });
  }

  async invalidate(connectionId: string): Promise<void> {
    const entry = this.#entries.get(connectionId);
    if (entry) await this.#closeEntry(entry);
    this.#challenges.delete(connectionId);
  }
  async invalidateStdioConnections(): Promise<void> {
    this.#stdioGeneration += 1;
    await Promise.all([...this.#entries.values()].filter((e) => e.isStdio).map((e) => this.#closeEntry(e)));
  }
  async close(): Promise<void> {
    this.#closed = true;
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    this.#connecting.clear();
    this.#challenges.clear();
    await Promise.all(entries.map((e) => this.#closeEntry(e)));
  }
}
