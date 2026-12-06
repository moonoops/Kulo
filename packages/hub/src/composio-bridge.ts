import { randomBytes } from "node:crypto";
import type { Tool } from "@earendil-works/pi-mcp";
import type { ComposioConnectedAccountView, ConnectionFields, ConnectionRecordView, ConnectionUseOperation } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";
import { createMcpFetch } from "./mcp-fetch.js";

export const COMPOSIO_PRESET_ID = "composio";
export const COMPOSIO_API_ORIGIN = "https://backend.composio.dev";
export const COMPOSIO_API_BASE = `${COMPOSIO_API_ORIGIN}/api/v3.1`;
export const COMPOSIO_MAX_ALLOWED_TOOLKITS = 32;
const MULTI_TOOL = "COMPOSIO_MULTI_EXECUTE_TOOL";
export const ALLOWED_COMPOSIO_META_TOOLS: ReadonlySet<string> = new Set([
  "COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", MULTI_TOOL,
]);

const C_INVALID_TK = "connection_composio_invalid_toolkit";
const C_DENIED = "connection_composio_toolkit_denied";
const C_ARGS = "connection_composio_invalid_args";
const C_UNTRUSTED = "connection_composio_untrusted_url";
const USER_ID_RE = /^kulo_[a-f0-9]{16,64}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const TOOLKIT_SLUG_RE = /^_?[a-z0-9][a-z0-9_]{0,62}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const TOOL_SLUG_RE = /^_?[A-Z0-9]+_[A-Z0-9_]+$/;
const TOOLKIT_ALIASES: Readonly<Record<string, string>> = {
  x: "twitter", google_calendar: "googlecalendar", google_drive: "googledrive",
  google_sheets: "googlesheets", google_docs: "googledocs", google_mail: "gmail",
};

function fail(status: number, code: string, msg: string): never { throw new KuloHttpError(status, code, msg); }
function check(cond: unknown, status: number, code: string, msg: string): asserts cond { if (!cond) fail(status, code, msg); }

export const isComposioHost = (hostname: string): boolean => {
  const l = hostname.trim().toLowerCase();
  return l === "composio.dev" || l.endsWith(".composio.dev");
};
function checkComposioUrl(rawUrl: string, allowQuery: boolean): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && isComposioHost(u.hostname) && !u.username && !u.password && (allowQuery || (!u.search && !u.hash));
  } catch { return false; }
}
export const isTrustedComposioMcpUrl = (rawUrl: string): boolean => checkComposioUrl(rawUrl, false);
export const isTrustedComposioRedirectUrl = (rawUrl: string): boolean => checkComposioUrl(rawUrl, true);
export const generateComposioUserId = (): string => `kulo_${randomBytes(16).toString("hex")}`;

export function normalizeComposioToolkitSlug(raw: unknown): string {
  check(typeof raw === "string", 400, C_INVALID_TK, "Composio 应用标识无效。");
  const lower = raw.trim().toLowerCase().replace(/-/g, "_");
  const canonical = TOOLKIT_ALIASES[lower] ?? lower;
  check(TOOLKIT_SLUG_RE.test(canonical), 400, C_INVALID_TK, `Composio 应用标识「${raw.slice(0, 40)}」无效。`);
  return canonical;
}
export function normalizeComposioAllowedToolkits(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  check(Array.isArray(raw) && raw.length <= COMPOSIO_MAX_ALLOWED_TOOLKITS, 400, C_INVALID_TK, `Composio 允许应用列表最多 ${COMPOSIO_MAX_ALLOWED_TOOLKITS} 项。`);
  const normalized = [...new Set(raw.map(normalizeComposioToolkitSlug))];
  return normalized.length ? normalized : undefined;
}

export function validateComposioMetadataFields(input: ConnectionFields, url: URL, authMode: string, headerName?: string) {
  check(isTrustedComposioMcpUrl(url.href), 400, C_UNTRUSTED, "Composio 连接仅允许指向官方 composio.dev HTTPS 端点。");
  check(authMode === "header" && headerName?.toLowerCase() === "x-api-key", 400, "connection_composio_invalid_auth", "Composio 连接必须使用 x-api-key 请求头认证。");
  check(
    typeof input.mcpComposioUserId === "string" && USER_ID_RE.test(input.mcpComposioUserId),
    400, "connection_composio_invalid_session", "Composio 连接缺少有效的实例用户标识，请通过 Composio 入口配置。",
  );
  check(
    typeof input.mcpComposioSessionId === "string" && SESSION_ID_RE.test(input.mcpComposioSessionId),
    400, "connection_composio_invalid_session", "Composio 连接缺少有效的 Session 标识，请通过 Composio 入口配置。",
  );
  return compact({
    mcpComposioUserId: input.mcpComposioUserId,
    mcpComposioSessionId: input.mcpComposioSessionId,
    mcpAllowedToolkits: normalizeComposioAllowedToolkits(input.mcpAllowedToolkits),
  });
}
export const composioBinding = (fields: Pick<ConnectionFields, "mcpComposioUserId">): string =>
  JSON.stringify(["mcp", "composio", COMPOSIO_API_ORIGIN, fields.mcpComposioUserId ?? "", "x-api-key"]);
export function isComposioSessionMissingError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = "status" in error ? Number((error as { status?: unknown }).status) : NaN;
  const msg = error instanceof Error ? error.message : String(error);
  return status === 404 || /\b404\b|session[\s_-]*not[\s_-]*found|tool_router.*not found/i.test(msg);
}

interface ComposioFetchCtx { baseFetch?: typeof fetch; redact?: (text: string) => string; signal?: AbortSignal }
export interface ComposioSessionCreated { sessionId: string; mcpUrl: string; userId: string }
export interface ComposioCallPolicyResult { skipOutwardAction?: boolean; forceOutwardLabel?: string }

async function readComposioError(res: Response, fallback: string, redact?: (text: string) => string): Promise<string> {
  const raw = await res.text().catch(() => "");
  let detail = fallback;
  try {
    const parsed = JSON.parse(raw) as { message?: unknown; error?: { message?: unknown } | string };
    const c = parsed?.message ?? (typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message);
    if (typeof c === "string" && c.trim()) detail = c.trim().slice(0, 240);
  } catch { if (raw.trim()) detail = raw.trim().slice(0, 240); }
  return redact ? redact(detail) : detail;
}

async function composioFetch(
  apiKey: string, method: "GET" | "POST" | "DELETE", pathAndQuery: string, ctx: ComposioFetchCtx,
  opts: { timeoutMs?: number; json?: unknown; errLabel: string; errCode: string; notFoundCode?: string; ignoreNotFound?: boolean; map4xx?: boolean },
): Promise<Response> {
  const fetcher = createMcpFetch({ allowPrivateNetwork: false, timeoutMs: opts.timeoutMs ?? 20_000, baseFetch: ctx.baseFetch });
  const headers: Record<string, string> = { "x-api-key": apiKey, ...(opts.json !== undefined ? { "content-type": "application/json" } : {}) };
  const res = await fetcher(`${COMPOSIO_API_BASE}${pathAndQuery}`, {
    method, headers, ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}), ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  if (!res.ok && !(opts.ignoreNotFound && res.status === 404)) {
    const msg = await readComposioError(res, `${opts.errLabel}（HTTP ${res.status}）`, ctx.redact);
    const is404 = res.status === 404 && Boolean(opts.notFoundCode);
    const status = is404 ? 404 : res.status === 401 || res.status === 403 ? 401 : opts.map4xx && res.status >= 400 && res.status < 500 ? 400 : 502;
    fail(status, is404 ? opts.notFoundCode! : opts.errCode, msg);
  }
  return res;
}

export async function createComposioSession(
  apiKey: string, options: { userId: string; allowedToolkits?: readonly string[] } & ComposioFetchCtx,
): Promise<ComposioSessionCreated> {
  const json = {
    user_id: options.userId, workbench: { enable: false }, proxy_execute: { enable: false },
    manage_connections: { enable: false }, multi_account: { enable: false },
    ...(options.allowedToolkits?.length ? { toolkits: { enable: [...options.allowedToolkits] } } : {}),
  };
  const res = await composioFetch(apiKey, "POST", "/tool_router/session", options, {
    json, errLabel: "Composio 创建会话失败", errCode: "connection_composio_session_failed", map4xx: true,
  });
  const data = (await res.json()) as { session_id?: unknown; mcp?: { url?: unknown } };
  const sessionId = readNonEmptyString(data?.session_id) ?? "";
  const mcpUrl = readNonEmptyString(data?.mcp?.url) ?? "";
  check(SESSION_ID_RE.test(sessionId) && isTrustedComposioMcpUrl(mcpUrl), 502, C_UNTRUSTED, "Composio 返回了不可信或无效的 MCP 会话地址。");
  return { sessionId, mcpUrl, userId: options.userId };
}

export async function listComposioAccounts(apiKey: string, userId: string, options: ComposioFetchCtx = {}): Promise<ComposioConnectedAccountView[]> {
  const params = new URLSearchParams({ user_ids: userId, limit: "50", order_by: "updated_at", order_direction: "desc" });
  const res = await composioFetch(apiKey, "GET", `/connected_accounts?${params}`, options, {
    timeoutMs: 15_000, errLabel: "读取 Composio 已连应用失败", errCode: "connection_composio_accounts_failed",
  });
  const data = (await res.json()) as { items?: unknown[] };
  return (Array.isArray(data?.items) ? data.items : []).flatMap((raw): ComposioConnectedAccountView[] => {
    if (!isRecord(raw) || (typeof raw.user_id === "string" && raw.user_id !== userId)) return [];
    const id = readNonEmptyString(raw.id) ?? "";
    const toolkit = readNonEmptyString(isRecord(raw.toolkit) ? raw.toolkit.slug : undefined)?.toLowerCase() ?? "";
    if (!ACCOUNT_ID_RE.test(id) || !toolkit) return [];
    return [compact({
      id, toolkit, status: readNonEmptyString(raw.status)?.toUpperCase() ?? "UNKNOWN",
      updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : undefined,
    })];
  });
}

export async function createComposioConnectLink(
  apiKey: string, sessionId: string, toolkitSlug: string, options: { allowedToolkits?: readonly string[] } & ComposioFetchCtx = {},
): Promise<string> {
  const canonical = normalizeComposioToolkitSlug(toolkitSlug);
  check(!options.allowedToolkits?.length || options.allowedToolkits.includes(canonical), 403, C_DENIED, `应用「${canonical}」不在当前连接允许的应用范围内。`);
  const res = await composioFetch(apiKey, "POST", `/tool_router/session/${encodeURIComponent(sessionId)}/link`, options, {
    json: { toolkit: canonical }, errLabel: "生成 Composio 授权链接失败", errCode: "connection_composio_link_failed",
    notFoundCode: "connection_composio_session_expired",
  });
  const redirectUrl = readNonEmptyString(((await res.json()) as { redirect_url?: unknown })?.redirect_url) ?? "";
  check(isTrustedComposioRedirectUrl(redirectUrl), 502, C_UNTRUSTED, "Composio 返回了不可信的授权跳转地址。");
  return redirectUrl;
}

export async function disconnectComposioAccount(apiKey: string, userId: string, accountId: string, options: ComposioFetchCtx = {}): Promise<void> {
  check(ACCOUNT_ID_RE.test(accountId), 400, "connection_composio_invalid_account", "Composio 账号标识无效。");
  check((await listComposioAccounts(apiKey, userId, options)).some((acc) => acc.id === accountId), 404, "connection_composio_account_not_found", "未在当前连接下找到该授权账号。");
  await composioFetch(apiKey, "DELETE", `/connected_accounts/${encodeURIComponent(accountId)}?revoke_on_delete=true`, options, {
    ignoreNotFound: true, errLabel: "断开 Composio 授权失败", errCode: "connection_composio_disconnect_failed",
  });
}

export const filterComposioTools = (record: Pick<ConnectionRecordView, "mcpPresetId">, tools: readonly Tool[]): Tool[] =>
  record.mcpPresetId !== COMPOSIO_PRESET_ID ? [...tools] : tools.filter((t) => !t.name.startsWith("COMPOSIO_") || ALLOWED_COMPOSIO_META_TOOLS.has(t.name));
const slugMatchesAllowed = (slug: string, allowed: readonly string[]) => allowed.some((tk) => slug.startsWith(`${tk.toUpperCase()}_`));

export function evaluateComposioCall(
  record: Pick<ConnectionRecordView, "name" | "mcpPresetId" | "mcpAllowedToolkits">,
  operation: Extract<ConnectionUseOperation, { kind: "mcp" }>,
  options: { readOnly?: boolean },
): ComposioCallPolicyResult {
  if (record.mcpPresetId !== COMPOSIO_PRESET_ID || operation.action !== "call_tool") return {};
  check(!options.readOnly, 403, "connection_read_only", "只读任务无法执行 Composio 聚合工具，请由主智能体或非只读任务执行。");
  const { tool } = operation, allowed = record.mcpAllowedToolkits;
  check(!tool.startsWith("COMPOSIO_") || ALLOWED_COMPOSIO_META_TOOLS.has(tool), 403, "connection_mcp_tool_blocked", `出于安全策略，已禁用 Composio 元工具「${tool}」。`);
  if (tool === "COMPOSIO_SEARCH_TOOLS" || tool === "COMPOSIO_GET_TOOL_SCHEMAS") {
    if (allowed?.length && isRecord(operation.arguments)) {
      const raw = operation.arguments.toolkits;
      const req = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : typeof raw === "string" ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
      for (const s of req) {
        const c = normalizeComposioToolkitSlug(s);
        check(allowed.includes(c), 403, C_DENIED, `应用「${c}」不在当前 Composio 连接允许范围内。`);
      }
    }
    return { skipOutwardAction: true };
  }
  if (tool === MULTI_TOOL) {
    const args = operation.arguments;
    check(isRecord(args), 400, C_ARGS, `${MULTI_TOOL} 必须提供包含 tools 数组的参数对象。`);
    check(!Object.keys(args).some((k) => k !== "tools" && k !== "session_id"), 403, C_ARGS, `${MULTI_TOOL} 仅允许传入 tools（与可选 session_id）参数。`);
    check(Array.isArray(args.tools) && args.tools.length > 0 && args.tools.length <= 50, 400, C_ARGS, `${MULTI_TOOL} 的 tools 必须包含 1 到 50 项工具调用。`);
    const slugs = args.tools.map((item) => {
      check(isRecord(item), 400, C_ARGS, `${MULTI_TOOL} 的工具项格式无效。`);
      const slug = item.tool_slug;
      check(typeof slug === "string" && TOOL_SLUG_RE.test(slug), 400, C_ARGS, `${MULTI_TOOL} 缺少合法的大写 tool_slug。`);
      check(!allowed?.length || slugMatchesAllowed(slug, allowed), 403, C_DENIED, `工具「${slug}」不在当前 Composio 连接允许的应用范围内。`);
      return slug;
    });
    return { forceOutwardLabel: `mcp:${record.name}:${slugs.slice(0, 3).join(",")}` };
  }
  check(!allowed?.length || slugMatchesAllowed(tool, allowed), 403, C_DENIED, `工具「${tool}」不在当前 Composio 连接允许的应用范围内。`);
  return {};
}
