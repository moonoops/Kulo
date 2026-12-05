import type { ChatAttachment } from "./domain.js";
import type { SearchSnapshot } from "./search.js";
import type { ImageConfigurationWorkspace } from "./models.js";
import { isRecord } from "./zod-common.js";

// --- Skills & Extensions ---

export type SkillAudience = "settings" | "chat" | "worker";
export interface SkillRecord {
  id: string; name: string; description: string; source: "builtin" | "git" | "local";
  sourceUrl?: string; version: string; enabled: boolean; audiences: SkillAudience[];
  dependencies: string[]; diagnostics: string[]; createdAt: number; updatedAt: number;
}
export interface SkillSnapshot { revision: number; skills: SkillRecord[] }

export type ExtensionOperation = "install" | "enable" | "stop" | "remove";
export type ExtensionStatus = "not_installed" | "installing" | "stopped" | "starting" | "running" | "stopping" | "removing" | "error";
export type ExtensionJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export interface ExtensionRecord {
  id: string; name: string; sourceUrl: string; packageName?: string; availableVersion: string;
  installedVersion?: string; adapterVersion: string; enabled: boolean; status: ExtensionStatus;
  revision: number; error?: string; updatedAt: number;
}
export interface ExtensionJob {
  id: string; clientId: string; extensionId: string; operation: ExtensionOperation;
  status: ExtensionJobStatus; stage: string; taskId?: number; error?: string;
  createdAt: number; updatedAt: number;
}
export interface ExtensionWorkspaceSnapshot { revision: number; items: ExtensionRecord[]; jobs: ExtensionJob[] }
export interface ExtensionOperationRequest {
  id: string; operation: ExtensionOperation; expectedRevision: number; commandId: string; clientId?: string;
}

// --- Media & Image Capabilities ---

export type MediaAdapterId = "openai-image" | "gemini-image" | "vertex-image" | "custom-image" | "flow-browser";
export type MediaKind = "image" | "video";
export type MediaOutputFormat = "png" | "jpeg" | "webp" | "gif" | "svg" | "mp4";
export type ImageIntent = "generate" | "edit" | "animate" | "vector";
export type ImagePreference = "balanced" | "speed" | "quality" | "cost";
export type ImageJsonValue = string | number | boolean | null | ImageJsonValue[] | { [key: string]: ImageJsonValue };

export interface ImageGenerationParameters {
  format?: MediaOutputFormat; count?: number; aspectRatio?: string; size?: string; quality?: string;
  background?: "auto" | "opaque" | "transparent"; complexity?: "low" | "medium" | "high";
  outputCompression?: number; frameCount?: number; frameDurationMs?: number; thinkingLevel?: string;
  grounding?: boolean; svgModel?: string; svgReasoning?: string; custom?: Record<string, ImageJsonValue>;
}
export interface ImageParameterDefinition {
  key: string; label: string; type: "string" | "number" | "boolean"; enum?: Array<string | number | boolean>;
  minimum?: number; maximum?: number; required?: boolean; default?: string | number | boolean;
}
export interface ImageModelProfile {
  id?: string; name?: string; formats: MediaOutputFormat[]; supportsEdit: boolean; maxReferences: number;
  aspectRatios?: string[]; sizes?: string[]; qualities?: string[]; supportsTransparency?: boolean;
  supportsComplexity?: boolean; supportsCustomSize?: boolean; thinkingLevels?: string[];
  supportsGrounding?: boolean; parameters?: ImageParameterDefinition[];
  speed?: number; quality?: number; cost?: number;
}
export interface ImageCapabilityRouting { priority?: number; useCases?: string[]; instructions?: string }
export interface ImageRoutingRule {
  id: string; name: string; capabilityId: string; enabled: boolean;
  intents?: ImageIntent[]; keywords?: string[]; formats?: MediaOutputFormat[]; preference?: ImagePreference;
}
export interface ImageRoutingSettings { mode: "auto" | "default"; preference: ImagePreference; instructions: string; rules: ImageRoutingRule[] }
export interface ImageRoutingConfigurationInput { settings: ImageRoutingSettings; expectedRevision: number; commandId: string }

export interface CustomImageRequest { path: string; body: ImageJsonValue; headers?: Record<string, string> }
export interface CustomImageAdapter {
  auth: { type: "bearer" | "api-key" | "none"; header?: string; prefix?: string };
  generate: CustomImageRequest; edit?: CustomImageRequest; referenceTemplate?: ImageJsonValue;
  response: { imagesPath: string; base64Path?: string; urlPath?: string; mimeTypePath?: string };
  poll?: { path: string; idPath: string; statusPath: string; completeValues: string[]; failedValues: string[]; intervalMs?: number };
  outputOrigins?: string[];
}

export type CapabilityStatus = "unverified" | "ready" | "needs_auth" | "offline" | "missing_dependency" | "disabled" | "error";
export interface MediaConnectionView {
  id: string; name: string; adapter: MediaAdapterId; baseUrl?: string; origin?: string;
  browserEnvId?: string; profileRef?: string; credentialProviderId?: string;
  customAdapter?: CustomImageAdapter; hasCredential: boolean; revision: number;
}
export interface CapabilityRecord {
  id: string; name: string; connectionId: string; kind: MediaKind; modelId: string;
  formats: MediaOutputFormat[]; supportsEdit: boolean; enabled: boolean; isDefault: boolean;
  allowTaskGeneration: boolean; maxOutputs: number; imageProfile?: ImageModelProfile;
  defaults?: ImageGenerationParameters; routing?: ImageCapabilityRouting; lastGeneratedAt?: number;
  revision: number; status: CapabilityStatus; lastCheckedAt?: number; error?: string;
  createdAt: number; updatedAt: number;
}
export interface CapabilityConfigurationInput {
  commandId: string; id?: string; expectedRevision?: number; name: string; adapter: MediaAdapterId;
  baseUrl?: string; modelId: string; browserEnvId?: string; profileRef?: string;
  credentialProviderId?: string | null; enabled?: boolean; isDefault?: boolean;
  allowTaskGeneration?: boolean; maxOutputs?: number; imageProfile?: ImageModelProfile;
  defaults?: ImageGenerationParameters; routing?: ImageCapabilityRouting; customAdapter?: CustomImageAdapter;
}
export interface ComputerUseSettings { browserEnabled: boolean; desktopEnabled: boolean }
export interface ComputerUseConfigurationInput extends ComputerUseSettings { expectedRevision: number; commandId: string }
export interface CapabilitySnapshot {
  revision: number; capabilities: CapabilityRecord[]; connections: MediaConnectionView[];
  imageRouting?: ImageRoutingSettings; computerUse?: ComputerUseSettings;
}
export interface SetupInputRequest {
  id: string; kind: "secret" | "browser"; label: string; clientId: string; capabilityId: string;
  expectedRevision: number; envId?: string; status: "pending" | "completed" | "expired" | "cancelled";
  createdAt: number; expiresAt: number;
}

export type MediaJobStatus =
  | "queued" | "submitting" | "running" | "needs_user" | "needs_reconciliation"
  | "collecting" | "completed" | "failed" | "stopped";
export interface MediaJobSource {
  setupClientId?: string; conversationId: number; topicId: string; ticketId?: string;
  projectId?: string; envId?: string; runEpoch?: number; readOnly?: boolean;
}
interface MediaJobParamsBase {
  operationId: string; kind: MediaKind; prompt: string; aspectRatio?: string; quality?: string;
  durationSeconds?: number; parameters?: ImageGenerationParameters; intent?: ImageIntent;
  preference?: ImagePreference; source: MediaJobSource;
}
export interface MediaJobRequest extends MediaJobParamsBase {
  capabilityId?: string; inputAssetIds?: string[]; format?: MediaOutputFormat; count?: number;
}
export interface MediaJob extends MediaJobParamsBase {
  id: string; capabilityId: string; capabilityRevision: number; connectionId: string;
  adapter: MediaAdapterId; modelId: string; inputAssetIds: string[]; format: MediaOutputFormat;
  count: number; imageProfile?: ImageModelProfile; selectionReason?: string; status: MediaJobStatus;
  remoteId?: string; remoteUrl?: string; assets: ChatAttachment[]; error?: string;
  nextPollAt?: number; deliveredAt?: number; createdAt: number; updatedAt: number;
}
export interface CapabilitiesWorkspaceSnapshot extends CapabilitySnapshot {
  imageSetup?: ImageConfigurationWorkspace; extensions?: ExtensionWorkspaceSnapshot; search?: SearchSnapshot;
  skills: SkillRecord[]; skillRevision: number; jobs: MediaJob[]; inputs: SetupInputRequest[];
}

export type BrowserRequest =
  | { action: "open"; profileRef: string }
  | { action: "check"; profileRef: string; takeover?: boolean }
  | { action: "prepare" | "submit"; profileRef: string; jobId: string; prompt: string; modelId?: string; durationSeconds?: number; referenceIds?: string[] }
  | { action: "poll" | "download" | "stop"; profileRef: string; jobId: string }
  | { action: "read"; profileRef: string; jobId: string; offset: number; length: number }
  | { action: "upload"; profileRef: string; jobId: string; assetId: string; name: string; mimeType: string; data: string; offset: number; final: boolean };
export interface BrowserResult {
  status: "ready" | "needs_login" | "running" | "completed" | "needs_review" | "stopped";
  profileRef: string; jobId?: string; remoteId?: string; remoteUrl?: string; message?: string;
  models?: string[]; file?: { name: string; mimeType: string; size: number }; data?: string;
  offset?: number; submitted?: boolean; prepared?: boolean; preparationSent?: boolean;
  quote?: { credits: number; outputs: number; durationSeconds?: number; modelId?: string };
}

// --- Inline MCP Apps Protocol (2026-01-26) ---

export const MCP_APP_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const MCP_APP_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APP_PROTOCOL_VERSION = "2026-01-26";
export const MCP_APP_MAX_HTML_BYTES = Math.floor(2.5 * 1024 * 1024);
export const MCP_APP_MAX_STRUCTURED_BYTES = 128 * 1024;
export const MCP_APP_MAX_CONCURRENT_CALLS_PER_VIEW = 4;

export type McpAppToolVisibility = "model" | "app";
export interface McpAppToolUiMeta { resourceUri?: string; visibility?: McpAppToolVisibility[] }
export interface McpAppResourceCsp { connectDomains?: string[]; resourceDomains?: string[] }
export interface McpAppInlineMeta {
  connectionId: string; connectionName: string; connectionRevision: number; toolName: string;
  resourceUri: string; title?: string; resultRef?: string; readOnly: true;
}
export interface McpAppViewToolResult { content: Array<{ type: "text"; text: string }>; structuredContent?: unknown; isError?: boolean }
export interface McpAppSandboxConfig {
  enabled: boolean; sandboxOrigin?: string; sandboxUrl?: string;
  protocolVersion: string; maxHtmlBytes: number; maxConcurrentCalls: number;
}
export interface McpAppCreateViewRequest {
  connectionId: string; resourceUri: string; toolName: string; title?: string; resultRef?: string; expectedRevision?: number;
}
export interface McpAppViewSession {
  viewId: string; sessionHandle: string; connectionId: string; connectionName: string;
  connectionRevision: number; resourceUri: string; toolName: string; title?: string; readOnly: true;
  protocolVersion: string; sandboxOrigin: string; sandboxUrl: string;
  initialToolResult?: McpAppViewToolResult; createdAt: number; expiresAt: number;
}
export interface McpAppReadResourceRequest { viewId: string; uri?: string }
export interface McpAppResourcePayload {
  viewId: string; uri: string; mimeType: typeof MCP_APP_RESOURCE_MIME_TYPE;
  html: string; byteLength: number; csp?: McpAppResourceCsp;
}
export interface McpAppToolCallRequest { viewId: string; toolName: string; arguments?: Record<string, unknown> }
export interface McpAppToolCallResponse { viewId: string; toolName: string; result: McpAppViewToolResult }

const VALID_VISIBILITIES: ReadonlySet<string> = new Set(["model", "app"]);
const STRICT_MCP_APP_MIME_RE = /^text\/html\s*;\s*profile=mcp-app$/i;

export function isValidMcpAppResourceUri(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 5 && trimmed.length <= 1_024 && trimmed.startsWith("ui://")
    && trimmed[5] !== "/" && !/[\x00-\x20\x7f<>"{}|\\^`]/.test(trimmed);
}

export const isStrictMcpAppMimeType = (value: unknown): boolean =>
  typeof value === "string" && STRICT_MCP_APP_MIME_RE.test(value.trim());

export function extractMcpToolUiMeta(meta: unknown): McpAppToolUiMeta | undefined {
  if (!isRecord(meta)) return undefined;
  const uiObj = isRecord(meta.ui) ? meta.ui : undefined;
  const rawUri = uiObj?.resourceUri ?? meta["ui/resourceUri"];
  const resourceUri = isValidMcpAppResourceUri(rawUri) ? rawUri.trim() : undefined;
  const visibility = Array.isArray(uiObj?.visibility)
    ? [...new Set(uiObj.visibility.filter((v): v is McpAppToolVisibility => typeof v === "string" && VALID_VISIBILITIES.has(v)))]
    : undefined;
  if (!resourceUri && visibility === undefined) return undefined;
  return { ...(resourceUri ? { resourceUri } : {}), ...(visibility !== undefined ? { visibility } : {}) };
}

const isMcpToolVisibleTo = (meta: unknown, target: McpAppToolVisibility): boolean => {
  const ui = extractMcpToolUiMeta(meta);
  return !ui || ui.visibility === undefined || ui.visibility.includes(target);
};
export const isMcpToolVisibleToModel = (meta: unknown): boolean => isMcpToolVisibleTo(meta, "model");
export const isMcpToolVisibleToApp = (meta: unknown): boolean => isMcpToolVisibleTo(meta, "app");

// --- Connections & MCP Servers ---

export type ConnectionKind = "ssh" | "account" | "api-key" | "custom" | "app" | "mcp";
export type ConnectionCategory = "app" | "credential" | "information";
export type ConnectionApplicationId = "messages" | "mail" | "github" | "figma";
export type ConnectionAuthType = "bearer" | "basic" | "header";
export type McpTransportKind = "http" | "stdio";
export type McpAuthMode = "oauth" | "bearer" | "header" | "none";
export type McpPresetCategory = "aggregator" | "productivity" | "engineering" | "design" | "cloud" | "docs";
export type McpOAuthSessionStatus = "pending" | "authorized" | "completed" | "failed" | "cancelled";

export interface McpToolSummary {
  name: string; title?: string; description?: string; readOnly: boolean; destructive?: boolean;
  uiResourceUri?: string; visibility?: McpAppToolVisibility[];
}
export interface McpPresetDefinition {
  id: string; name: string; description: string; transport: "http"; url: string; authMode: McpAuthMode;
  supportedAuthModes: readonly McpAuthMode[]; requiresClientId?: boolean; headerName?: string;
  helpUrl?: string; category: McpPresetCategory; keywords?: readonly string[];
  hostedAggregator?: boolean; defaultOAuthScope?: string; bootstrapMode?: "composio";
}
export interface ComposioConnectedAccountView { id: string; toolkit: string; status: string; updatedAt?: string }
export interface ComposioConnectSessionRequest {
  id?: string; expectedRevision?: number; name?: string; apiKey?: string; allowedToolkits?: string[];
}
export interface McpOAuthSessionView {
  sessionId: string; connectionId: string; status: McpOAuthSessionStatus; authorizationUrl?: string;
  redirectUrl?: string; expiresAt: number; error?: string; connection?: ConnectionRecordView;
}
export interface ConnectionSecrets {
  [key: string]: string | undefined;
  password?: string; privateKey?: string; passphrase?: string; apiKey?: string; clientSecret?: string;
}
export interface ConnectionCredentialField { key: string; label: string }
export interface ConnectionFields {
  name: string; kind: ConnectionKind; category?: ConnectionCategory; appId?: ConnectionApplicationId;
  host?: string; port?: number; username?: string; url?: string; authType?: ConnectionAuthType;
  headerName?: string; typeLabel?: string; instructions?: string;
  credentialFields?: ConnectionCredentialField[]; mcpTransport?: McpTransportKind; mcpPresetId?: string;
  mcpAuthMode?: McpAuthMode; mcpOAuthClientId?: string; mcpOAuthScope?: string;
  mcpOAuthCallbackPort?: number; mcpCommand?: string; mcpArgs?: string[]; mcpCwd?: string;
  mcpComposioUserId?: string; mcpComposioSessionId?: string; mcpAllowedToolkits?: string[];
  mcpDisabled?: boolean; mcpAppsEnabled?: boolean;
}
export interface ConnectionRecordView extends ConnectionFields {
  id: string; revision: number; status: "saved" | "verified" | "error" | "incomplete";
  hasCredential: boolean; secretFields: string[]; error?: string; hostFingerprint?: string;
  createdAt: number; updatedAt: number; source?: "form" | "chat"; canReadInformation?: boolean;
  mcpTools?: McpToolSummary[]; mcpToolsUpdatedAt?: number; mcpServerName?: string; mcpOAuthAuthorized?: boolean;
}
export interface ConnectionSaveRequest extends ConnectionFields { id?: string; expectedRevision?: number; secrets?: ConnectionSecrets }
export interface ConnectionPrepareRequest extends Partial<ConnectionFields> { clientId: string; connectionId?: string }
export interface ConnectionDescribeRequest {
  id: string; expectedRevision: number; category?: ConnectionCategory; name?: string;
  typeLabel?: string; instructions?: string; credentialFields?: ConnectionCredentialField[];
}
export interface ConnectionSetupInput extends Partial<ConnectionFields> {
  id: string; clientId: string; connectionId?: string; expectedRevision?: number;
  status: "pending" | "completed" | "cancelled"; createdAt: number;
}
export interface ConnectionAccessRequest {
  id: string; ticketId: string; conversationId: number; runEpoch: number; connectionId: string;
  reason: string; status: "pending" | "approved" | "rejected" | "revoked"; createdAt: number; updatedAt: number;
}
export interface ConnectionWorkspaceSnapshot {
  connections: ConnectionRecordView[]; inputs: ConnectionSetupInput[]; requests: ConnectionAccessRequest[];
  vault: { available: boolean; error?: string }; applications?: ConnectionApplicationView[];
  mcpPresets?: McpPresetDefinition[]; localHost?: boolean; canManageHub?: boolean; sshSupported?: boolean;
}
export interface ConnectionApplicationDefinition {
  id: ConnectionApplicationId; name: string; description: string; authentication: "macos" | "token";
  instructions: string[]; helpUrl?: string;
  actions: Array<{ id: string; label: string; readOnly: boolean; parameters?: string }>;
}
export interface ConnectionApplicationView extends ConnectionApplicationDefinition {
  status: "connected" | "disconnected" | "needs_attention" | "unavailable"; connectionId?: string; error?: string;
}

export type ConnectionUseOperation =
  | { kind: "ssh"; command: string; timeoutMs?: number }
  | { kind: "http"; path: string; method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"; body?: string; headers?: Record<string, string> }
  | { kind: "app"; action: string; params?: Record<string, unknown> }
  | { kind: "information"; action: "read" }
  | { kind: "mcp"; action: "list_tools"; query?: string; refresh?: boolean; limit?: number }
  | { kind: "mcp"; action: "call_tool"; tool: string; arguments?: Record<string, unknown> };
export interface ConnectionUseResult {
  kind: "ssh" | "http" | "app" | "information" | "mcp"; output: string;
  exitCode?: number; status?: number; mcpApp?: McpAppInlineMeta;
}
export type ConnectionTestErrorCode =
  | "connection_local_network_blocked" | "connection_host_scan_failed" | "connection_host_mismatch"
  | "connection_auth_failed" | "connection_key_invalid" | "connection_program_unavailable"
  | "connection_cancelled" | "connection_execution_failed";
export interface ConnectionTestResult {
  connection: ConnectionRecordView; fingerprint?: string; previousFingerprint?: string;
  requiresTrust?: boolean; hostMismatch?: boolean; errorCode?: ConnectionTestErrorCode;
}

/** Case-insensitive blocklist of process-hijacking or runtime-overriding environment variables for stdio MCP servers. */
export const MCP_BLOCKED_ENV_KEYS: ReadonlySet<string> = new Set(
  (
    "path home user logname shell lang lc_all userprofile comspec pathext systemroot windir tmpdir temp tmp " +
    "ld_preload ld_library_path ld_audit dyld_insert_libraries dyld_library_path dyld_framework_path " +
    "dyld_fallback_library_path node_options node_extra_ca_certs node_tls_reject_unauthorized node_path " +
    "electron_run_as_node ssl_cert_file ssl_cert_dir http_proxy https_proxy all_proxy no_proxy ifs bash_env " +
    "env zdotdir pythonpath pythonstartup pythonhome rubyopt perl5opt java_tool_options jdk_java_options " +
    "dotnet_startup_hooks npm_config_script_shell"
  ).split(" "),
);

export const isBlockedMcpEnvKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  return MCP_BLOCKED_ENV_KEYS.has(lower) || /^(?:dyld|ld|kulo)_/.test(lower);
};
export const isValidMcpEnvKey = (key: string): boolean => /^[A-Z][A-Z0-9_]{0,63}$/.test(key) && !isBlockedMcpEnvKey(key);
