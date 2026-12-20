import path from "node:path";
import {
  MCP_BLOCKED_ENV_KEYS, isBlockedMcpEnvKey, isValidMcpEnvKey,
  type ConnectionCredentialField, type ConnectionFields, type ConnectionSaveRequest,
  type McpAuthMode, type McpPresetDefinition, type McpTransportKind,
} from "@kulo/protocol";
import { boundedText, checkInt, raiseHttp } from "./capability-helpers.js";
import { COMPOSIO_PRESET_ID, composioBinding, validateComposioMetadataFields } from "./composio-bridge.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import {
  isCloudMetadataHostOrIp, isCloudMetadataIp, isLoopbackHost, isNonPublicMcpUrl,
  isPrivateOrLoopbackHost, isPrivateOrReservedIp, stripBrackets,
} from "./net-policy.js";

export {
  MCP_BLOCKED_ENV_KEYS, isBlockedMcpEnvKey, isCloudMetadataIp, isLoopbackHost,
  isNonPublicMcpUrl, isPrivateOrReservedIp, isValidMcpEnvKey, stripBrackets,
};

const AGG_KW = [
  "gmail", "google", "calendar", "drive", "sheets", "docs", "slack", "discord", "hubspot", "asana", "airtable", "trello",
  "salesforce", "jira", "dropbox", "reddit", "shopify", "notion", "linear", "github", "email", "mail", "邮箱", "日历", "网盘", "表格", "聚合", "500", "9000",
];
type PresetExtra = Partial<Pick<McpPresetDefinition, "headerName" | "keywords" | "hostedAggregator" | "bootstrapMode" | "requiresClientId">>;
type Cat = McpPresetDefinition["category"];

const p = (
  id: string, name: string, description: string, url: string,
  modes: readonly McpAuthMode[], helpUrl: string, category: Cat, extra: PresetExtra = {},
): McpPresetDefinition => Object.freeze({
  id, name, description, transport: "http" as const, url, authMode: modes[0]!,
  supportedAuthModes: Object.freeze([...modes]), helpUrl, category, ...extra,
  ...(extra.keywords ? { keywords: Object.freeze([...extra.keywords]) } : {}),
});

export const MCP_PRESET_CATALOG: readonly McpPresetDefinition[] = Object.freeze([
  p("zapier", "Zapier", "云端聚合 9,000+ 应用（免费约 50 次/月）",
    "https://mcp.zapier.com/api/v1/connect", ["oauth", "bearer"],
    "https://mcp.zapier.com", "aggregator", { keywords: AGG_KW, hostedAggregator: true }),
  p("composio", "Composio", "云端聚合 500+ 应用（免费 10 万次/月）",
    "https://backend.composio.dev/api/v3.1", ["header"],
    "https://dashboard.composio.dev/~/project/settings/api-keys", "aggregator",
    { headerName: "x-api-key", keywords: AGG_KW, hostedAggregator: true, bootstrapMode: "composio" }),
  p("linear", "Linear", "议题、项目与迭代管理",
    "https://mcp.linear.app/mcp", ["oauth", "bearer"], "https://linear.app/docs/mcp", "engineering"),
  p("notion", "Notion", "页面、数据库与知识库",
    "https://mcp.notion.com/mcp", ["oauth"], "https://developers.notion.com/docs/mcp", "productivity"),
  p("atlassian", "Atlassian", "Jira 议题与 Confluence 文档",
    "https://mcp.atlassian.com/v2/mcp", ["oauth"],
    "https://support.atlassian.com/atlassian-rovo-mcp-server/", "engineering",
    { keywords: ["jira", "confluence"] }),
  p("sentry", "Sentry", "线上异常与链路追踪",
    "https://mcp.sentry.dev/mcp", ["oauth", "bearer"], "https://docs.sentry.io/product/sentry-mcp/", "engineering"),
  p("supabase", "Supabase", "数据库、迁移与边缘函数",
    "https://mcp.supabase.com/mcp", ["oauth", "bearer"], "https://supabase.com/docs/guides/getting-started/mcp", "cloud"),
  p("vercel", "Vercel", "项目部署、日志与域名",
    "https://mcp.vercel.com", ["oauth", "bearer"], "https://vercel.com/docs/mcp/vercel-mcp", "cloud"),
  p("cloudflare", "Cloudflare", "Workers、存储与站点配置",
    "https://mcp.cloudflare.com/mcp", ["oauth", "bearer"],
    "https://developers.cloudflare.com/agents/model-context-protocol/", "cloud"),
  p("stripe", "Stripe", "客户、订阅与账单查询",
    "https://mcp.stripe.com", ["oauth", "bearer"], "https://docs.stripe.com/mcp", "cloud"),
  p("context7", "Context7", "开源库与框架文档检索",
    "https://mcp.context7.com/mcp", ["none", "bearer"], "https://context7.com/docs", "docs"),
  p("github-mcp", "GitHub (MCP)", "代码、PR 与议题",
    "https://api.githubcopilot.com/mcp/", ["bearer", "oauth"], "https://github.com/github/github-mcp-server", "engineering"),
  p("figma-mcp", "Figma (MCP)", "设计稿与组件上下文",
    "https://mcp.figma.com/mcp", ["bearer", "oauth"], "https://developers.figma.com/docs/figma-mcp-server/", "design"),
  p("slack", "Slack", "频道消息读写（需自备凭据）",
    "https://mcp.slack.com/mcp", ["oauth", "bearer"],
    "https://docs.slack.dev/ai/mcp-server/", "productivity", { requiresClientId: true }),
  p("exa", "Exa", "网页、代码与论文检索",
    "https://mcp.exa.ai/mcp", ["none", "bearer"],
    "https://docs.exa.ai/reference/exa-mcp", "docs", { keywords: ["search", "research", "搜索", "检索"] }),
  p("deepwiki", "DeepWiki", "GitHub 仓库结构与文档问答",
    "https://mcp.deepwiki.com/mcp", ["none", "bearer"],
    "https://docs.devin.ai/work-with-devin/deepwiki-mcp", "docs",
    { keywords: ["github", "wiki", "docs", "文档", "代码库"] }),
  p("tavily", "Tavily", "AI 网页搜索与正文抽取",
    "https://mcp.tavily.com/mcp", ["oauth", "bearer"],
    "https://docs.tavily.com/documentation/mcp", "docs", { keywords: ["search", "web", "extract", "搜索"] }),
  p("posthog", "PostHog", "产品分析、事件与实验排查",
    "https://mcp.posthog.com/mcp", ["bearer", "oauth"],
    "https://posthog.com/docs/model-context-protocol", "engineering",
    { keywords: ["analytics", "events", "flags", "分析", "埋点"] }),
  p("perplexity", "Perplexity", "实时联网核查与 Wide Research",
    "https://api.perplexity.ai/mcp", ["bearer"],
    "https://docs.perplexity.ai/guides/mcp-server", "docs",
    { keywords: ["search", "research", "wide research", "perplexity", "联网", "调研"] }),
  p("notebooklm", "NotebookLM", "Google 资料库严格溯源问答与笔记综合",
    "https://notebooklm.googleapis.com/mcp", ["oauth", "bearer"],
    "https://notebooklm.google.com", "docs",
    { keywords: ["google", "notebooklm", "sources", "notes", "资料库", "溯源"] }),
  p("google-workspace", "Google Workspace", "Gmail、Drive、Docs、Sheets 与日历批处理",
    "https://workspace.googleapis.com/mcp", ["oauth"],
    "https://developers.google.com/workspace", "productivity",
    { keywords: ["google", "gmail", "drive", "sheets", "docs", "calendar", "workspace", "邮箱", "表格"] }),
  p("devin-mcp", "Devin (MCP)", "Cognition Devin 工程外包与仓库分析",
    "https://mcp.devin.ai/mcp", ["bearer", "oauth"],
    "https://docs.devin.ai", "engineering",
    { keywords: ["devin", "cognition", "playbook", "coding", "工程"] }),
  p("coze", "Coze", "扣子工作流与智能体编排服务",
    "https://mcp.coze.cn/mcp", ["bearer", "oauth"],
    "https://www.coze.cn/docs", "aggregator",
    { keywords: ["coze", "扣子", "workflow", "bot", "工作流"] }),
]);

export const findMcpPreset = (id: unknown): McpPresetDefinition | undefined =>
  typeof id === "string" && id ? MCP_PRESET_CATALOG.find((item) => item.id === id) : undefined;
export const getMcpPreset = (id: unknown): McpPresetDefinition =>
  findMcpPreset(id) ?? raiseHttp(400, "connection_mcp_preset_unknown", "不支持的预置 MCP 应用。");
export const isMcpHttpOAuth = (r: Pick<ConnectionFields, "kind" | "mcpTransport" | "mcpAuthMode">): boolean =>
  r.kind === "mcp" && r.mcpTransport === "http" && (r.mcpAuthMode ?? "oauth") === "oauth";

export function isLocalBoundMcp(f: Pick<ConnectionFields, "kind" | "mcpTransport" | "url">): boolean {
  if (f.kind !== "mcp") return false;
  if (f.mcpTransport === "stdio") return true;
  const u = f.url ? URL.parse(f.url) : null;
  return Boolean(u && isLoopbackHost(u.hostname));
}

export function mcpBinding(f: ConnectionFields): string {
  if (f.mcpTransport === "stdio") return JSON.stringify(["mcp", "stdio", f.mcpCommand ?? "", f.mcpArgs ?? [], f.mcpCwd ?? ""]);
  if (f.mcpPresetId === COMPOSIO_PRESET_ID) return composioBinding(f);
  const u = f.url ? new URL(f.url) : undefined;
  const qs = u?.search
    ? `?${[...u.searchParams.entries()].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
    : "";
  return JSON.stringify(["mcp", "http", u ? `${u.origin}${u.pathname}${qs}` : "", f.mcpAuthMode ?? "oauth", f.headerName?.toLowerCase() ?? "", f.mcpOAuthClientId ?? ""]);
}

export function allowedMcpSecretKey(key: string, t?: McpTransportKind, auth?: McpAuthMode): boolean {
  if (t === "stdio") return isValidMcpEnvKey(key);
  const m = auth ?? "oauth";
  return m === "oauth" ? key === "clientSecret" : (m === "bearer" || m === "header") && key === "apiKey";
}

export function prepareMcpSaveDraft(
  req: ConnectionSaveRequest, draft: ConnectionSaveRequest, prev: ConnectionFields | undefined, allowDirect: boolean,
): { mcpT: McpTransportKind; mcpA?: McpAuthMode } {
  draft.category ??= "app";
  const pMcp = prev?.kind === "mcp" ? prev : undefined, pComp = pMcp?.mcpPresetId === COMPOSIO_PRESET_ID ? pMcp : undefined;
  if (pMcp) {
    draft.mcpTransport ??= pMcp.mcpTransport;
    if (draft.mcpTransport === "http") draft.mcpAuthMode ??= pMcp.mcpAuthMode;
    if (draft.mcpTransport === "stdio") draft.credentialFields ??= pMcp.credentialFields;
    if (draft.mcpPresetId === undefined && draft.mcpTransport === "http" && (draft.url === pMcp.url || pComp)) draft.mcpPresetId = pMcp.mcpPresetId;
  }
  if (pComp) {
    draft.mcpComposioUserId ??= pComp.mcpComposioUserId;
    draft.mcpComposioSessionId ??= pComp.mcpComposioSessionId;
    if (!allowDirect && draft.mcpAllowedToolkits === undefined && pComp.mcpAllowedToolkits) draft.mcpAllowedToolkits = pComp.mcpAllowedToolkits;
  }
  if (!allowDirect && (draft.mcpPresetId === COMPOSIO_PRESET_ID || pComp)) {
    const mut = !prev || Boolean(req.secrets?.apiKey) || draft.url !== prev.url
      || draft.mcpComposioUserId !== prev.mcpComposioUserId || draft.mcpComposioSessionId !== prev.mcpComposioSessionId
      || JSON.stringify(draft.mcpAllowedToolkits ?? []) !== JSON.stringify(prev.mcpAllowedToolkits ?? []);
    if (mut) raiseHttp(400, "connection_composio_route_required", "请通过 Composio 专用配置弹窗创建或修改 Composio 连接。");
  }
  const mcpT = draft.mcpTransport ?? (draft.mcpCommand ? "stdio" : "http");
  const mcpA = mcpT === "http" ? (draft.mcpAuthMode ?? (draft.mcpPresetId ? getMcpPreset(draft.mcpPresetId).authMode : "oauth")) : undefined;
  return { mcpT, mcpA };
}

export function isMcpAggregatorConnection(fields: Pick<ConnectionFields, "kind" | "mcpPresetId" | "url">): boolean {
  if (fields.kind !== "mcp") return false;
  const preset = fields.mcpPresetId ? findMcpPreset(fields.mcpPresetId) : undefined;
  if (fields.mcpPresetId === COMPOSIO_PRESET_ID || preset?.hostedAggregator || preset?.category === "aggregator") return true;
  const host = fields.url ? URL.parse(fields.url)?.hostname.toLowerCase() : undefined;
  return Boolean(host && (host === "backend.composio.dev" || host.endsWith(".composio.dev") || host === "mcp.zapier.com" || host.endsWith(".zapier.com")));
}

const SECRET_QUERY_KEY_RE = /^(?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|auth|key)$/i;
const AUTH_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,80}$/;
const FORBIDDEN_HEADER_RE = /^(host|cookie|set-cookie|proxy-authorization|connection|content-length|transfer-encoding)$/i;

const failMcp = (msg: string, code = "invalid_connection", status = 400): never => raiseHttp(status, code, msg);
function checkMcp(cond: unknown, msg: string): asserts cond {
  if (!cond) failMcp(msg);
}
export const isSafeAuthHeader = (name: string): boolean => AUTH_HEADER_NAME_RE.test(name) && !FORBIDDEN_HEADER_RE.test(name);
export const textField = (v: unknown, label: string, max: number, multi = false): string | undefined =>
  boundedText(v, max, () => failMcp(`${label}无效。`), { emptyUndefined: true, multiline: multi });
export const instructionsField = (v: unknown): string | undefined => textField(v, "使用说明", 8_000, true);

export function normalizeMcpCommand(value: unknown): string {
  const cmd = textField(value, "启动命令", 512);
  checkMcp(cmd && !cmd.startsWith("./") && !cmd.startsWith("../") && !cmd.includes(".."), "请填写有效的本机 MCP 启动命令。");
  checkMcp(!(cmd.includes("/") || cmd.includes("\\")) || path.isAbsolute(cmd), "启动命令须为可执行文件名或绝对路径。");
  checkMcp(path.isAbsolute(cmd) || /^[A-Za-z0-9._-]+$/.test(cmd), "启动命令名称包含不支持的字符。");
  return cmd;
}
export function normalizeMcpArgs(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  checkMcp(Array.isArray(value) && value.length <= 64, "MCP 启动参数无效（最多 64 项）。");
  return value.map((item) => {
    checkMcp(typeof item === "string" && item.length <= 1_024 && !/[\x00\r\n]/.test(item), "MCP 启动参数包含无效字符或过长。");
    return item;
  });
}
export function normalizeMcpCwd(value: unknown, stateDir?: string): string | undefined {
  const cwd = textField(value, "工作目录", 1_024);
  if (!cwd) return undefined;
  checkMcp(path.isAbsolute(cwd), "MCP 工作目录必须为绝对路径。");
  if (stateDir) {
    const rs = path.resolve(stateDir), rc = path.resolve(cwd);
    checkMcp(rc !== rs && !rc.startsWith(`${rs}${path.sep}`), "MCP 工作目录不能指向应用受保护数据目录。");
  }
  return cwd;
}

export function normalizeMcpConnectionFields(
  input: ConnectionFields,
  helpers: {
    stateDir?: string; allowPrivateHttp?: boolean;
    credentialSchema: (v: unknown) => ConnectionCredentialField[] | undefined;
    allowedSecretKeyFor: (kind: "mcp", key: string, t?: McpTransportKind, a?: McpAuthMode) => boolean;
  },
): ConnectionFields {
  checkMcp(input.appId === undefined && (input.category === undefined || input.category === "app"), "MCP 连接分类或应用设置无效。");
  const name = textField(input.name, "连接名称", 120);
  checkMcp(name, "请填写连接名称。");
  const transport: McpTransportKind = input.mcpTransport ?? (input.mcpCommand ? "stdio" : "http");
  checkMcp((transport === "http" || transport === "stdio") && (input.mcpAppsEnabled === undefined || typeof input.mcpAppsEnabled === "boolean"), "MCP 配置参数无效。");
  const mcpAppsEnabled = input.mcpAppsEnabled === true;
  const shared = {
    name, kind: "mcp" as const, category: "app" as const, instructions: instructionsField(input.instructions),
    mcpDisabled: input.mcpDisabled ? true : undefined, mcpAppsEnabled: mcpAppsEnabled ? true : undefined,
  };
  if (transport === "http") {
    checkMcp(input.mcpCommand === undefined && input.mcpArgs === undefined && input.mcpCwd === undefined, "远程 HTTP MCP 不能包含本地命令行参数。");
    const preset = input.mcpPresetId ? getMcpPreset(input.mcpPresetId) : undefined;
    const rawUrl = textField(input.url ?? preset?.url, "MCP 服务地址", 2_048), url = rawUrl ? URL.parse(rawUrl) : null;
    checkMcp(url && !url.username && !url.password && !url.hash, "请输入有效的 MCP 服务地址（不能包含凭据或片段）。");
    for (const [k] of url.searchParams) checkMcp(!SECRET_QUERY_KEY_RE.test(k), "MCP 服务地址查询参数不能包含明文凭据，请使用专用凭据字段。");
    const host = stripBrackets(url.hostname);
    checkMcp(host && !isCloudMetadataHostOrIp(host), "MCP 服务地址无效或受安全策略阻止。");
    checkMcp(url.protocol === "https:" || (url.protocol === "http:" && (isLoopbackHost(host) || (Boolean(helpers.allowPrivateHttp) && isPrivateOrLoopbackHost(host)))), "远程 MCP 服务地址必须使用 HTTPS。");
    const authMode: McpAuthMode = input.mcpAuthMode ?? preset?.authMode ?? "oauth";
    checkMcp(["oauth", "bearer", "header", "none"].includes(authMode), "MCP 认证方式无效。");
    const headerName = authMode === "header" ? (textField(input.headerName ?? preset?.headerName, "认证请求头", 80) ?? "X-API-Key") : undefined;
    if (headerName !== undefined) checkMcp(isSafeAuthHeader(headerName), "认证请求头无效。");
    const mcpOAuthClientId = authMode === "oauth" ? textField(input.mcpOAuthClientId, "OAuth Client ID", 256) : undefined;
    const mcpOAuthScope = authMode === "oauth" ? textField(input.mcpOAuthScope, "OAuth Scope", 512) : undefined;
    const mcpOAuthCallbackPort = authMode === "oauth" && input.mcpOAuthCallbackPort !== undefined
      ? checkInt(input.mcpOAuthCallbackPort, 1024, 65_535, () => failMcp("OAuth 回调端口必须在 1024 到 65535 之间。")) : undefined;
    checkMcp(!helpers.credentialSchema(input.credentialFields)?.some((f) => !helpers.allowedSecretKeyFor("mcp", f.key, "http", authMode)), "此 MCP 认证方式不支持该凭据字段。");
    const composioMeta = preset?.id === COMPOSIO_PRESET_ID ? validateComposioMetadataFields(input, url, authMode, headerName) : undefined;
    checkMcp(composioMeta || [input.mcpComposioUserId, input.mcpComposioSessionId, input.mcpAllowedToolkits].every((v) => v === undefined), "仅 Composio 连接支持 Composio 字段。");
    if (mcpAppsEnabled && isMcpAggregatorConnection({ kind: "mcp", mcpPresetId: preset?.id, url: url.href })) {
      throw new KuloHttpError(403, "connection_mcp_apps_aggregator_forbidden", "聚合型 MCP 连接暂不支持内联 MCP App 原型。");
    }
    const credentialFields: ConnectionCredentialField[] = authMode === "bearer" || authMode === "header"
      ? [{ key: "apiKey", label: "访问令牌" }] : authMode === "oauth" && mcpOAuthClientId ? [{ key: "clientSecret", label: "Client Secret" }] : [];
    return compact({
      ...shared, mcpTransport: "http" as const, url: url.href, mcpAuthMode: authMode, mcpPresetId: preset?.id,
      headerName, mcpOAuthClientId, mcpOAuthScope, mcpOAuthCallbackPort, ...(composioMeta ?? {}), credentialFields,
    });
  }
  const httpOnly = [input.url, input.mcpAuthMode, input.headerName, input.mcpPresetId, input.mcpOAuthClientId, input.mcpOAuthScope, input.mcpOAuthCallbackPort, input.mcpComposioUserId, input.mcpComposioSessionId, input.mcpAllowedToolkits];
  checkMcp(!httpOnly.some((v) => v !== undefined), "本机 Stdio MCP 不能包含远程 HTTP、OAuth 或 Composio 字段。");
  const mcpCommand = normalizeMcpCommand(input.mcpCommand), mcpArgs = normalizeMcpArgs(input.mcpArgs);
  const mcpCwd = normalizeMcpCwd(input.mcpCwd, helpers.stateDir), schema = helpers.credentialSchema(input.credentialFields) ?? [];
  checkMcp(!schema.some((f) => !isValidMcpEnvKey(f.key)), "本机 MCP 环境变量名须为大写字母/数字/下划线且不得覆盖受保护系统变量。");
  return compact({ ...shared, mcpTransport: "stdio" as const, mcpCommand, mcpArgs: mcpArgs?.length ? mcpArgs : undefined, mcpCwd, credentialFields: schema });
}
