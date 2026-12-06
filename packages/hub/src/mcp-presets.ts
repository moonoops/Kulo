import path from "node:path";
import {
  MCP_BLOCKED_ENV_KEYS, isBlockedMcpEnvKey, isValidMcpEnvKey,
  type ConnectionCredentialField, type ConnectionFields, type McpAuthMode, type McpPresetDefinition, type McpTransportKind,
} from "@kulo/protocol";
import { COMPOSIO_PRESET_ID, validateComposioMetadataFields } from "./composio-bridge.js";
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

const AGG_KW: readonly string[] = [
  "gmail", "google", "calendar", "drive", "sheets", "docs", "slack", "discord", "hubspot", "asana", "airtable",
  "trello", "salesforce", "jira", "dropbox", "reddit", "shopify", "notion", "linear", "github", "email", "mail",
  "邮箱", "日历", "网盘", "表格", "聚合", "500", "9000",
];
type PresetExtra = Partial<Pick<McpPresetDefinition, "headerName" | "keywords" | "hostedAggregator" | "bootstrapMode" | "requiresClientId">>;
type PresetRow = [string, string, string, string, readonly McpAuthMode[], string, McpPresetDefinition["category"], PresetExtra?];

const PRESET_ROWS: readonly PresetRow[] = [
  [
    "zapier", "Zapier", "云端聚合 9,000+ 应用动作（需在 Zapier 勾选开放，免费版约 50 次/月）",
    "https://mcp.zapier.com/api/v1/connect", ["oauth", "bearer"], "https://mcp.zapier.com",
    "aggregator", { keywords: AGG_KW, hostedAggregator: true },
  ],
  [
    "composio", "Composio", "云端聚合 500+ 应用（Gmail、日历、Drive、Slack 等，免费版 10 万次/月）",
    "https://backend.composio.dev/api/v3.1", ["header"], "https://dashboard.composio.dev/~/project/settings/api-keys",
    "aggregator", { headerName: "x-api-key", keywords: AGG_KW, hostedAggregator: true, bootstrapMode: "composio" },
  ],
  [
    "linear", "Linear", "议题、项目与迭代管理",
    "https://mcp.linear.app/mcp", ["oauth", "bearer"], "https://linear.app/docs/mcp", "engineering",
  ],
  [
    "notion", "Notion", "页面、数据库与知识库检索编辑",
    "https://mcp.notion.com/mcp", ["oauth"], "https://developers.notion.com/docs/mcp", "productivity",
  ],
  [
    "atlassian", "Atlassian", "Jira 议题与 Confluence 文档",
    "https://mcp.atlassian.com/v2/mcp", ["oauth"], "https://support.atlassian.com/atlassian-rovo-mcp-server/",
    "engineering", { keywords: ["jira", "confluence"] },
  ],
  [
    "sentry", "Sentry", "线上异常与链路追踪排查",
    "https://mcp.sentry.dev/mcp", ["oauth", "bearer"], "https://docs.sentry.io/product/sentry-mcp/", "engineering",
  ],
  [
    "supabase", "Supabase", "数据库、迁移与边缘函数",
    "https://mcp.supabase.com/mcp", ["oauth", "bearer"], "https://supabase.com/docs/guides/getting-started/mcp", "cloud",
  ],
  [
    "vercel", "Vercel", "项目部署、日志与域名管理",
    "https://mcp.vercel.com", ["oauth", "bearer"], "https://vercel.com/docs/mcp/vercel-mcp", "cloud",
  ],
  [
    "cloudflare", "Cloudflare", "Workers、存储与站点配置",
    "https://mcp.cloudflare.com/mcp", ["oauth", "bearer"], "https://developers.cloudflare.com/agents/model-context-protocol/", "cloud",
  ],
  [
    "stripe", "Stripe", "客户、订阅与账单查询",
    "https://mcp.stripe.com", ["oauth", "bearer"], "https://docs.stripe.com/mcp", "cloud",
  ],
  [
    "context7", "Context7", "最新开源库与框架文档检索",
    "https://mcp.context7.com/mcp", ["none", "bearer"], "https://context7.com/docs", "docs",
  ],
  [
    "github-mcp", "GitHub (MCP)", "官方全功能 MCP（代码、PR 与议题）",
    "https://api.githubcopilot.com/mcp/", ["bearer", "oauth"], "https://github.com/github/github-mcp-server", "engineering",
  ],
  [
    "figma-mcp", "Figma (MCP)", "官方设计稿与组件上下文",
    "https://mcp.figma.com/mcp", ["bearer", "oauth"], "https://developers.figma.com/docs/figma-mcp-server/", "design",
  ],
  [
    "slack", "Slack", "频道消息读取与发送（需自备 App 凭据或令牌）",
    "https://mcp.slack.com/mcp", ["oauth", "bearer"], "https://docs.slack.dev/ai/mcp-server/",
    "productivity", { requiresClientId: true },
  ],
  [
    "exa", "Exa", "网页、代码与论文深度检索",
    "https://mcp.exa.ai/mcp", ["none", "bearer"], "https://docs.exa.ai/reference/exa-mcp",
    "docs", { keywords: ["search", "research", "搜索", "检索"] },
  ],
  [
    "deepwiki", "DeepWiki", "开源 GitHub 仓库结构与文档问答",
    "https://mcp.deepwiki.com/mcp", ["none", "bearer"], "https://docs.devin.ai/work-with-devin/deepwiki-mcp",
    "docs", { keywords: ["github", "wiki", "docs", "文档", "代码库"] },
  ],
  [
    "tavily", "Tavily", "AI 实时网页搜索与正文抽取",
    "https://mcp.tavily.com/mcp", ["oauth", "bearer"], "https://docs.tavily.com/documentation/mcp",
    "docs", { keywords: ["search", "web", "extract", "搜索"] },
  ],
  [
    "posthog", "PostHog", "产品分析、事件与实验排查（推荐令牌或自设最小 Scope）",
    "https://mcp.posthog.com/mcp", ["bearer", "oauth"], "https://posthog.com/docs/model-context-protocol",
    "engineering", { keywords: ["analytics", "events", "flags", "分析", "埋点"] },
  ],
];

export const MCP_PRESET_CATALOG: readonly McpPresetDefinition[] = Object.freeze(
  PRESET_ROWS.map(([id, name, description, url, modes, helpUrl, category, extra = {}]) => Object.freeze({
    id, name, description, transport: "http" as const, url, authMode: modes[0]!,
    supportedAuthModes: Object.freeze([...modes]), helpUrl, category, ...extra,
    ...(extra.keywords ? { keywords: Object.freeze([...extra.keywords]) } : {}),
  })),
);

export const findMcpPreset = (id: unknown): McpPresetDefinition | undefined =>
  typeof id === "string" && id ? MCP_PRESET_CATALOG.find((item) => item.id === id) : undefined;

export function getMcpPreset(id: unknown): McpPresetDefinition {
  const preset = findMcpPreset(id);
  if (!preset) throw new KuloHttpError(400, "connection_mcp_preset_unknown", "不支持的预置 MCP 应用。");
  return preset;
}

export function isMcpAggregatorConnection(fields: Pick<ConnectionFields, "kind" | "mcpPresetId" | "url">): boolean {
  if (fields.kind !== "mcp") return false;
  if (fields.mcpPresetId) {
    if (fields.mcpPresetId === COMPOSIO_PRESET_ID) return true;
    const preset = findMcpPreset(fields.mcpPresetId);
    if (preset?.hostedAggregator || preset?.category === "aggregator") return true;
  }
  if (!fields.url) return false;
  try {
    const host = new URL(fields.url).hostname.toLowerCase();
    return host === "backend.composio.dev" || host.endsWith(".composio.dev") || host === "mcp.zapier.com" || host.endsWith(".zapier.com");
  } catch { return false; }
}

const SECRET_QUERY_KEY_RE = /^(?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|auth|key)$/i;
const FORBIDDEN_HEADER_RE = /^(host|cookie|set-cookie|proxy-authorization|connection|content-length|transfer-encoding)$/i;
function failMcp(msg: string): never { throw new KuloHttpError(400, "invalid_connection", msg); }

function cleanMcpText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > max || /[\x00-\x1f\x7f]/.test(value)) failMcp(`${label}无效。`);
  return value.trim() || undefined;
}

export function normalizeMcpCommand(value: unknown): string {
  const cmd = cleanMcpText(value, "启动命令", 512);
  if (!cmd) failMcp("请填写本机 MCP 启动命令。");
  if (cmd.startsWith("./") || cmd.startsWith("../") || cmd.includes(".."))
    failMcp("启动命令不能使用相对路径。");
  if ((cmd.includes("/") || cmd.includes("\\")) && !path.isAbsolute(cmd))
    failMcp("启动命令须为可执行文件名或绝对路径。");
  if (!path.isAbsolute(cmd) && !/^[A-Za-z0-9._-]+$/.test(cmd)) failMcp("启动命令名称包含不支持的字符。");
  return cmd;
}

export function normalizeMcpArgs(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) failMcp("MCP 启动参数无效（最多 64 项）。");
  return value.map((item) => {
    if (typeof item !== "string" || item.length > 1_024 || /[\x00\r\n]/.test(item))
      failMcp("MCP 启动参数包含无效字符或过长。");
    return item;
  });
}

export function normalizeMcpCwd(value: unknown, stateDir?: string): string | undefined {
  const cwd = cleanMcpText(value, "工作目录", 1_024);
  if (!cwd) return undefined;
  if (!path.isAbsolute(cwd)) failMcp("MCP 工作目录必须为绝对路径。");
  if (stateDir) {
    const resolvedState = path.resolve(stateDir), resolvedCwd = path.resolve(cwd);
    if (resolvedCwd === resolvedState || resolvedCwd.startsWith(`${resolvedState}${path.sep}`))
      failMcp("MCP 工作目录不能指向应用受保护数据目录。");
  }
  return cwd;
}

export function normalizeMcpConnectionFields(
  input: ConnectionFields,
  helpers: {
    stateDir?: string; allowPrivateHttp?: boolean;
    textField: (v: unknown, label: string, max: number) => string | undefined;
    instructionsField: (v: unknown) => string | undefined;
    credentialSchema: (v: unknown) => ConnectionCredentialField[] | undefined;
    allowedSecretKeyFor: (kind: "mcp", key: string, t?: McpTransportKind, a?: McpAuthMode) => boolean;
  },
): ConnectionFields {
  if (input.appId !== undefined) failMcp("MCP 连接不能指定固定应用标识。");
  if (input.category !== undefined && input.category !== "app") failMcp("MCP 连接归属应用分类。");
  const name = helpers.textField(input.name, "连接名称", 120);
  if (!name) failMcp("请填写连接名称。");
  const transport: McpTransportKind = input.mcpTransport ?? (input.mcpCommand ? "stdio" : "http");
  if (transport !== "http" && transport !== "stdio") failMcp("MCP 传输方式无效。");
  if (input.mcpAppsEnabled !== undefined && typeof input.mcpAppsEnabled !== "boolean")
    failMcp("MCP App 开关参数无效。");
  const mcpAppsEnabled = input.mcpAppsEnabled === true, instructions = helpers.instructionsField(input.instructions);

  if (transport === "http") {
    if (input.mcpCommand !== undefined || input.mcpArgs !== undefined || input.mcpCwd !== undefined)
      failMcp("远程 HTTP MCP 不能包含本地命令行参数。");
    const preset = input.mcpPresetId ? getMcpPreset(input.mcpPresetId) : undefined;
    const rawUrl = helpers.textField(input.url ?? preset?.url, "MCP 服务地址", 2_048);
    if (!rawUrl) failMcp("请填写 MCP 服务地址。");
    let url: URL;
    try { url = new URL(rawUrl); } catch { failMcp("请输入有效的 MCP 服务地址。"); }
    if (url.username || url.password || url.hash) failMcp("MCP 服务地址不能包含账号、密码或片段。");
    for (const [k] of url.searchParams) if (SECRET_QUERY_KEY_RE.test(k))
      failMcp("MCP 服务地址查询参数不能包含明文凭据，请使用专用凭据字段。");
    const host = stripBrackets(url.hostname);
    if (!host || isCloudMetadataHostOrIp(host)) failMcp("MCP 服务地址无效或受安全策略阻止。");
    if (url.protocol === "http:") {
      if (!isLoopbackHost(host) && !(Boolean(helpers.allowPrivateHttp) && isPrivateOrLoopbackHost(host)))
        failMcp("远程 MCP 服务地址必须使用 HTTPS。");
    } else if (url.protocol !== "https:") failMcp("远程 MCP 服务地址必须使用 HTTPS。");
    const authMode: McpAuthMode = input.mcpAuthMode ?? preset?.authMode ?? "oauth";
    if (!["oauth", "bearer", "header", "none"].includes(authMode)) failMcp("MCP 认证方式无效。");
    let headerName: string | undefined;
    if (authMode === "header") {
      const header = helpers.textField(input.headerName ?? preset?.headerName, "认证请求头", 80) ?? "X-API-Key";
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header) || FORBIDDEN_HEADER_RE.test(header))
        failMcp("认证请求头无效。");
      headerName = header;
    }
    const mcpOAuthClientId = authMode === "oauth" ? helpers.textField(input.mcpOAuthClientId, "OAuth Client ID", 256) : undefined;
    const mcpOAuthScope = authMode === "oauth" ? helpers.textField(input.mcpOAuthScope, "OAuth Scope", 512) : undefined;
    let mcpOAuthCallbackPort: number | undefined;
    if (authMode === "oauth" && input.mcpOAuthCallbackPort !== undefined) {
      if (!Number.isInteger(input.mcpOAuthCallbackPort) || input.mcpOAuthCallbackPort < 1024 || input.mcpOAuthCallbackPort > 65_535)
        failMcp("OAuth 回调端口必须在 1024 到 65535 之间。");
      mcpOAuthCallbackPort = input.mcpOAuthCallbackPort;
    }
    const schema = helpers.credentialSchema(input.credentialFields);
    if (schema?.some((f) => !helpers.allowedSecretKeyFor("mcp", f.key, "http", authMode)))
      failMcp("此 MCP 认证方式不支持该凭据字段。");
    const composioMeta = preset?.id === COMPOSIO_PRESET_ID ? validateComposioMetadataFields(input, url, authMode, headerName) : undefined;
    if (!composioMeta && (input.mcpComposioUserId !== undefined || input.mcpComposioSessionId !== undefined || input.mcpAllowedToolkits !== undefined))
      failMcp("仅 Composio 连接支持 Composio 会话与应用范围字段。");
    if (mcpAppsEnabled && isMcpAggregatorConnection({ kind: "mcp", mcpPresetId: preset?.id, url: url.href })) {
      throw new KuloHttpError(403, "connection_mcp_apps_aggregator_forbidden", "聚合型 MCP 连接暂不支持内联 MCP App 原型。");
    }
    const credentialFields: ConnectionCredentialField[] =
      authMode === "bearer" || authMode === "header" ? [{ key: "apiKey", label: "访问令牌" }]
        : authMode === "oauth" && mcpOAuthClientId ? [{ key: "clientSecret", label: "Client Secret" }] : [];
    return compact({
      name, kind: "mcp" as const, category: "app" as const, mcpTransport: "http" as const, url: url.href,
      mcpAuthMode: authMode, mcpPresetId: preset?.id, headerName, mcpOAuthClientId, mcpOAuthScope, mcpOAuthCallbackPort,
      ...(composioMeta ?? {}), mcpDisabled: input.mcpDisabled ? true : undefined, mcpAppsEnabled: mcpAppsEnabled ? true : undefined,
      instructions, credentialFields,
    });
  }

  const httpOnly = [
    input.url, input.mcpAuthMode, input.headerName, input.mcpPresetId, input.mcpOAuthClientId,
    input.mcpOAuthScope, input.mcpOAuthCallbackPort, input.mcpComposioUserId, input.mcpComposioSessionId, input.mcpAllowedToolkits,
  ];
  if (httpOnly.some((v) => v !== undefined))
    failMcp("本机 Stdio MCP 不能包含远程 HTTP、OAuth 或 Composio 字段。");
  const mcpCommand = normalizeMcpCommand(input.mcpCommand), mcpArgs = normalizeMcpArgs(input.mcpArgs);
  const mcpCwd = normalizeMcpCwd(input.mcpCwd, helpers.stateDir), schema = helpers.credentialSchema(input.credentialFields) ?? [];
  if (schema.some((f) => !isValidMcpEnvKey(f.key)))
    failMcp("本机 MCP 环境变量名须为大写字母/数字/下划线且不得覆盖受保护系统变量。");
  return compact({
    name, kind: "mcp" as const, category: "app" as const, mcpTransport: "stdio" as const,
    mcpCommand, mcpArgs: mcpArgs?.length ? mcpArgs : undefined, mcpCwd,
    mcpDisabled: input.mcpDisabled ? true : undefined, mcpAppsEnabled: mcpAppsEnabled ? true : undefined,
    instructions, credentialFields: schema,
  });
}
