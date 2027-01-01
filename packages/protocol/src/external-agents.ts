import type { KuloSettingsView, RolePreset, WorkerReportRecord } from "./domain.js";
import { isVerifiedImageBinaryPayload, isVisionImageMime } from "./image-payload.js";

// --- Agent Routing & Dispatch Intent ---

export const AGENT_TASK_KINDS = ["coding", "debugging", "review", "architecture", "design", "research", "writing"] as const;
export type AgentTaskKind = typeof AGENT_TASK_KINDS[number];
export interface AgentDispatchPolicy { defaultFor: AgentTaskKind[]; projectIds?: string[] }
export interface AgentRoutingTarget { name: string; agentId?: string; kind?: ExternalAgentKind; envId?: string; internal?: boolean }
export interface AgentDispatchIntent { version: 1; targets: AgentRoutingTarget[]; sequential?: boolean }
export interface AgentAssignment {
  agentId: string; source: "explicit" | "default" | "orchestrator" | "manual";
  taskKind?: AgentTaskKind; requestedName?: string; sourceEntryId?: number;
}

// --- External Agent Kinds, Validation & Capabilities ---

export const AUTO_SCAN_EXTERNAL_AGENT_KINDS = [
  "codex", "claude-code", "antigravity", "grok", "cursor", "opencode", "gemini-cli", "kiro", "copilot", "dsh",
  "hermes", "openclaw", "pi",
] as const;
export const SUPPORTED_EXTERNAL_AGENT_KINDS = [...AUTO_SCAN_EXTERNAL_AGENT_KINDS, "acp"] as const;
export const PERSONAL_EXTERNAL_AGENT_KINDS = ["grok-bot", "dots", "muse", "gemini-agent"] as const;
export type PersonalExternalAgentKind = typeof PERSONAL_EXTERNAL_AGENT_KINDS[number];
export const CLOUD_EXTERNAL_AGENT_KINDS = [
  "gemini-deep-research",
  "google-jules",
  "manus",
  "claude-managed",
  "perplexity",
  "cursor-cloud",
  "devin",
  "a2a",
] as const;
export type CloudExternalAgentKind = typeof CLOUD_EXTERNAL_AGENT_KINDS[number];
export const EXTERNAL_AGENT_KINDS = [
  ...SUPPORTED_EXTERNAL_AGENT_KINDS,
  ...PERSONAL_EXTERNAL_AGENT_KINDS,
  ...CLOUD_EXTERNAL_AGENT_KINDS,
] as const;
export type ExternalAgentKind = typeof EXTERNAL_AGENT_KINDS[number];
export const ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS = [
  ...AUTO_SCAN_EXTERNAL_AGENT_KINDS,
  ...PERSONAL_EXTERNAL_AGENT_KINDS,
  ...CLOUD_EXTERNAL_AGENT_KINDS,
] as const;

export const HUB_REMOTE_ENV_ID = "hub" as const;
export type ExternalAgentExecutionPlane = "env" | "hub";
export type PersonalBridgeTransport = "remote_bridge" | "local_cdp";
export type RemoteAgentPrivacyTier = "public_safe" | "enterprise_safe";

export const isSupportedExternalAgentKind = (kind: unknown): kind is typeof SUPPORTED_EXTERNAL_AGENT_KINDS[number] =>
  typeof kind === "string" && (SUPPORTED_EXTERNAL_AGENT_KINDS as readonly string[]).includes(kind);
export const isPersonalExternalAgentKind = (kind: unknown): kind is PersonalExternalAgentKind =>
  typeof kind === "string" && (PERSONAL_EXTERNAL_AGENT_KINDS as readonly string[]).includes(kind);
export const isCloudExternalAgentKind = (kind: unknown): kind is CloudExternalAgentKind =>
  typeof kind === "string" && (CLOUD_EXTERNAL_AGENT_KINDS as readonly string[]).includes(kind);

export function isHubRemoteAgentBinding(
  binding: Pick<ExternalAgentBinding, "kind" | "envId" | "executionPlane" | "bridgeTransport"> | undefined,
): boolean {
  if (!binding) return false;
  if (isCloudExternalAgentKind(binding.kind)) return true;
  if (binding.executionPlane === "hub") return true;
  return isPersonalExternalAgentKind(binding.kind) && binding.envId === HUB_REMOTE_ENV_ID && binding.bridgeTransport === "remote_bridge";
}

export function isStableExternalAgentBinding(
  binding: Pick<ExternalAgentBinding, "kind" | "envId" | "executionPlane" | "bridgeTransport"> | undefined,
): boolean {
  if (!binding) return false;
  if (isSupportedExternalAgentKind(binding.kind)) return true;
  if (isCloudExternalAgentKind(binding.kind)) return binding.envId === HUB_REMOTE_ENV_ID;
  return isPersonalExternalAgentKind(binding.kind)
    && binding.envId === HUB_REMOTE_ENV_ID
    && binding.executionPlane === "hub"
    && binding.bridgeTransport === "remote_bridge";
}

export const CUSTOM_ACP_MAX_ARGS = 16;
export const CUSTOM_ACP_MAX_ARG_LENGTH = 256;
const BLOCKED_CUSTOM_ACP_EXECUTABLES = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "env", "sudo", "nohup", "xargs",
  "open", "launchctl", "osascript", "cmd", "powershell", "pwsh", "awk", "gawk", "sed", "expect",
]);

export function isBlockedCustomAcpExecutableName(filePath: string): boolean {
  const normalized = filePath.trim().replace(/[\\/]+$/, "");
  if (!normalized) return true;
  const lastSlash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  const base = (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized).replace(/\.(?:exe|cmd|bat|com)$/i, "").toLowerCase();
  return !base || BLOCKED_CUSTOM_ACP_EXECUTABLES.has(base);
}

export const isValidCustomAcpAgentRef = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) && !["constructor", "prototype", "__proto__"].includes(value);

export function validateCustomAcpArgs(value: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: "自定义 ACP 启动参数必须是字符串数组。" };
  if (value.length > CUSTOM_ACP_MAX_ARGS) return { ok: false, error: `自定义 ACP 启动参数最多允许 ${CUSTOM_ACP_MAX_ARGS} 项。` };
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return { ok: false, error: "自定义 ACP 启动参数必须全部为字符串。" };
    if (/[\x00-\x1f\x7f]/.test(item)) return { ok: false, error: "自定义 ACP 启动参数不能包含控制字符。" };
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > CUSTOM_ACP_MAX_ARG_LENGTH) {
      return { ok: false, error: `每项自定义 ACP 启动参数不能为空且不能超过 ${CUSTOM_ACP_MAX_ARG_LENGTH} 字符。` };
    }
    normalized.push(trimmed);
  }
  return { ok: true, value: normalized };
}

export interface AcpRegistryTemplate {
  id: string; name: string; version: string; description?: string;
  suggestedArgs: string[]; suggestedBinary?: string; requiresLocalInstall: boolean;
}

export const EXTERNAL_AGENT_MCP_TOOL_NAMES = [
  "kulo_work", "kulo_context", "kulo_context_recall", "kulo_artifact",
  "kulo_task_context", "kulo_task_report", "kulo_tool_output_read", "kulo_service", "kulo_agents", "kulo_request_collaboration", "kulo_child_task",
  "kulo_memory_recall", "kulo_memory_ingest",
  "kulo_connections", "kulo_connection_use",
  "kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill", "kulo_web", "kulo_living_summary", "kulo_collab_call",
] as const;
export type ExternalAgentMcpToolName = typeof EXTERNAL_AGENT_MCP_TOOL_NAMES[number];

export const WORKSPACE_WATCH_DESCRIPTION =
  "Resume your own request on the next public update to a visible group ref. Copy its seen cursor into after. "
  + "An optional note can remind you what remains, without private details. On changed, use the update now. "
  + "On watching, share any useful answer in ordinary conversation or return only the silent value. "
  + "Talk about the work and what is still needed. Keep subscription mechanics private. Cancel with watch_id as ref.";

export const CUSTOMIZATION_TOOL_DESCRIPTION = "JSON request. prepare{summary} copies source. Evolver DM: source{session_id,query? or path?,offset?} lists or reads source, tests:true lists tests. "
  + "propose{session_id,edits:[{path,find,replace}]} attaches edits. trial{asset_id,cases} requests isolated A/B approval for a kulo-source-v1 attachment here, including returned edits. cases: delivery IDs (1..6) or project test paths. trial_status{trial_id} reads results. prepare{summary,trial_id} copies completed Web trial edits to a fresh draft. "
  + "For a completed trial, source_apply{trial_id} or source_restore{trial_id} requests separate owner review to write or undo the tested edits in a designated development copy. source_status{trial_id} checks the copy. No install or restart. "
  + "Only Web drafts (packages/web/{src,public,test}) support read{session_id,path}, write{session_id,path,content,expected_revision}. "
  + "Read first. validate{session_id} asks to build. Applying needs separate user approval. cancel{session_id} discards a draft. withdraw{session_id} asks the owner to undo the selected Web change, without restarting. status{session_id?}: only applicationState=active confirms use. withdrawalPending means a switch back is queued.";
export const WEB_CUSTOMIZATION_ACTIONS = ["status", "prepare", "read", "write", "validate", "cancel", "withdraw", "source", "propose", "trial", "trial_status", "source_apply", "source_restore", "source_status"] as const;
export const MAIN_BRAIN_MCP_TOOL_NAMES = [
  "kulo_memory", "kulo_dispatch", "kulo_tasks", "kulo_watch", "kulo_messages", "kulo_schedule", "kulo_service", "kulo_evolve",
  "kulo_customization", "kulo_life", "kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill",
  "kulo_connections", "kulo_web", "kulo_present", "kulo_tool_output_read", "kulo_batch_read",
] as const;
// Native sessions cache MCP schemas and descriptions, including action-specific input rules.
export const MAIN_BRAIN_TOOL_SURFACE_VERSION = 25;
export const MCP_MAX_IMAGE_BLOCKS = 4;
export const MCP_MAX_IMAGE_RAW_BYTES = 4 * 1024 * 1024;
export const MCP_MAX_IMAGE_BASE64_BYTES = Math.ceil((MCP_MAX_IMAGE_RAW_BYTES * 4) / 3) + 64;
export interface KuloMcpImageBlock { type: "image"; mimeType: string; data: string }
export interface KuloMcpMultimodalResult {
  __kuloMcpContent: "multimodal-v1";
  data: unknown;
  images: KuloMcpImageBlock[];
}
export function isKuloMcpImageBlock(v: unknown): v is KuloMcpImageBlock {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return r.type === "image" && typeof r.mimeType === "string" && isVisionImageMime(r.mimeType)
    && typeof r.data === "string" && r.data.length > 0 && r.data.length <= MCP_MAX_IMAGE_BASE64_BYTES
    && isVerifiedImageBinaryPayload(r.data, r.mimeType);
}
export function isKuloMcpMultimodalResult(v: unknown): v is KuloMcpMultimodalResult {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (r.__kuloMcpContent !== "multimodal-v1" || !Array.isArray(r.images)) return false;
  if (r.images.length === 0 || r.images.length > MCP_MAX_IMAGE_BLOCKS) return false;
  let total = 0;
  for (const img of r.images) {
    if (!isKuloMcpImageBlock(img)) return false;
    total += img.data.length;
    if (total > MCP_MAX_IMAGE_BASE64_BYTES) return false;
  }
  return true;
}
/** A receiver may switch to text only after the host sized the first page. */
export function mcpWithoutImages(data: unknown, validImages: boolean): Record<string, unknown> {
  const record = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const { imageWidths: _draft, image_widths: _review, note, ...facts } = record;
  const reason = validImages ? "当前客户端仅支持文字" : "图像无效或超出内联大小限制";
  const contentProvided = facts.inspection === "text" && facts.contentProvided === true;
  const missing = facts.inspection === "image" ? "，未提供原图。" : "，未提供截图。";
  return { ...facts, contentProvided, note: reason + missing + (typeof note === "string" ? note : "") };
}
export type MainBrainMcpToolName = typeof MAIN_BRAIN_MCP_TOOL_NAMES[number];
/** A regular member's chat runs on the main MCP transport with narrower authority. */
export function memberChatActionAllowed(name: string, action: unknown): boolean {
  switch (name) {
    case "kulo_skill": return action === "list" || action === "read" || action === "inspect";
    case "kulo_connections": return action === undefined || action === "list" || action === "use";
    case "kulo_tasks": return action !== "environment";
    case "kulo_memory": return action === "history_search" || action === "history_recent" || action === "history_read";
    case "kulo_present": return action !== "report_progress";
    default: return true;
  }
}
export type ExternalAgentToolScopeKind = "ticket" | "main";

export type MainBrainPosture = "isolated_brain" | "federated_os";
export const mainBrainPostureForKind = (kind: ExternalAgentKind): MainBrainPosture =>
  kind === "hermes" || kind === "openclaw" ? "federated_os" : "isolated_brain";

// The ACP transport is shared by Kulo and independent workspace members.
export const EXTERNAL_CHAT_KINDS = [
  "antigravity", "claude-code", "dsh", "hermes", "openclaw", "opencode", "pi", "acp", "codex",
] as const satisfies readonly ExternalAgentKind[];

export const MAIN_BRAIN_SUPPORTED_KINDS = ["antigravity", "pi"] as const satisfies readonly typeof EXTERNAL_CHAT_KINDS[number][];
export const isKuloMainBrainKind = (kind: unknown): kind is typeof MAIN_BRAIN_SUPPORTED_KINDS[number] =>
  MAIN_BRAIN_SUPPORTED_KINDS.some(k => k === kind);
export const isKuloMainBrainProvider = (provider: unknown) => isKuloMainBrainKind(parseMainBrainProviderId(provider));

export const MAIN_BRAIN_PROVIDER_PREFIX = "acp:" as const;
export type MainBrainProviderId = `acp:${ExternalAgentKind}`;
export const mainBrainProviderId = (kind: ExternalAgentKind): MainBrainProviderId => `${MAIN_BRAIN_PROVIDER_PREFIX}${kind}`;

export function parseMainBrainProviderId(value: unknown): typeof SUPPORTED_EXTERNAL_AGENT_KINDS[number] | undefined {
  if (typeof value !== "string" || !value.startsWith(MAIN_BRAIN_PROVIDER_PREFIX)) return undefined;
  const kind = value.slice(MAIN_BRAIN_PROVIDER_PREFIX.length);
  return isSupportedExternalAgentKind(kind) ? kind : undefined;
}

export const isMainBrainProviderId = (value: unknown): value is MainBrainProviderId =>
  parseMainBrainProviderId(value) !== undefined;

export interface MainBrainInstructionDeliveryState {
  /** Only opaque digests are durable. A content delta never changes the client binding. */
  authorityEpoch?: string;
  runtimeBinding?: string;
  contentRevision?: string;
  livingSummaryHash?: string;
  staticHash: string;
  bindingHash?: string;
  identityHash?: string;
  rolesHash?: string;
  preferencesHash?: string;
  turnsSinceBootstrap: number;
  peakUsedTokens?: number;
  lastUsedTokens?: number;
  needsCompactionReanchor?: boolean;
}
export interface MainBrainSessionBinding {
  clientId: string; envId: string; sessionId: string; syncedThroughEntryId?: number;
  consumedPublicationRefs?: string[]; consumedPublicationThroughEntryId?: number;
  assistant?: import("./domain.js").TopicAssistant; fingerprint?: string; assistantRevision?: number;
  toolSurfaceVersion?: number; posture?: MainBrainPosture; instructionState?: MainBrainInstructionDeliveryState;
  projectScope?: string; memoryScope?: string; workspaceEpoch?: number;
}
export interface MainBrainRunOptions {
  mode: "main_brain"; conversationId: number; turnToken: string; systemPromptAppend?: string; agentName: string;
  /** Stable workspace speaker, separate from the native launcher's generic agent slug. */
  memberId?: string;
  posture?: MainBrainPosture; warmSession?: boolean; skillBundlePaths?: string[]; enabledMcpTools?: string[];
  livingSummary?: string; staticPrompt?: string; sessionSeed?: string; contextDelta?: string; reanchorInstructions?: boolean;
}
export type WorkerExecutionPhase = "starting" | "investigating" | "editing" | "verifying" | "responding" | "waiting_permission";
export type ExternalAgentUncertainReason = "timeout" | "disconnect" | "env_restart" | "closed";
export interface ReadOnlyViolationSummary { mutatedPaths: string[]; totalCount: number; discardedFromClone: boolean }
export interface ExternalAgentCapabilities {
  mainBrain?: boolean;
  resume: boolean; cancel: boolean; models: boolean; permissions: boolean;
  collaboration: boolean; terminalEvidence: "native" | "observed" | "none";
}
export interface ExternalAgentBinding {
  kind: ExternalAgentKind; envId: string; executable?: string; acpArgs?: string[]; agentRef?: string;
  cdpUrl?: string; experimental?: boolean; version?: string; verifiedAt?: number; capabilities?: ExternalAgentCapabilities;
  executionPlane?: ExternalAgentExecutionPlane;
  bridgeTransport?: PersonalBridgeTransport;
  endpointUrl?: string;
  webhookRef?: string;
  credentialRef?: string;
  bridgeAccountId?: string;
  privacyTier?: RemoteAgentPrivacyTier;
}
export interface ExternalAgentCatalogItem { kind: ExternalAgentKind; label: string; status: "supported" | "experimental" | "reserved"; guide: string; instructions: string }
export interface ExternalAgentServiceTierInfo { id: string; name?: string; description?: string }
export type ExternalAgentEffortCapability = "unknown" | "unsupported" | "supported";
export const EXTERNAL_AGENT_FEATURES = ["chat", "execute", "attachments", "clarification", "approval", "stop", "resume", "delegation"] as const;
export type ExternalAgentFeature = typeof EXTERNAL_AGENT_FEATURES[number];
/** Only successful native exchanges count. Missing capabilities have no evidence. */
export interface ExternalCapabilityObservation {
  mode: MainBrainPosture | ExternalWorkspaceMode;
  verified: Partial<Record<ExternalAgentFeature, number>>;
}
export interface ExternalAgentModelInfo {
  observations?: ExternalCapabilityObservation[];
  id: string; name: string; efforts?: string[]; effortCapability?: ExternalAgentEffortCapability;
  serviceTiers?: ExternalAgentServiceTierInfo[]; defaultServiceTier?: string; isDefault?: boolean;
}

const DEFAULT_EFFORTS = ["low", "medium", "high"] as const;
export const FALLBACK_EXTERNAL_EFFORTS: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["adaptive", "low", "medium", "high", "max", "none"],
  codex: ["low", "medium", "high", "xhigh"],
  antigravity: ["low", "medium", "high", "xhigh"],
  grok: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  cursor: DEFAULT_EFFORTS, opencode: DEFAULT_EFFORTS, "gemini-cli": DEFAULT_EFFORTS,
  kiro: DEFAULT_EFFORTS, copilot: DEFAULT_EFFORTS, dsh: DEFAULT_EFFORTS,
  hermes: DEFAULT_EFFORTS, openclaw: DEFAULT_EFFORTS, acp: DEFAULT_EFFORTS,
  pi: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
};

export interface ExternalModelEffortPolicy {
  capability: ExternalAgentEffortCapability; showSelector: boolean; efforts: string[]; usesFallback: boolean;
}

export function resolveExternalModelEffortPolicy(
  modelInfo: Pick<ExternalAgentModelInfo, "efforts" | "effortCapability"> | undefined,
  kind?: ExternalAgentKind | string,
  siblingModels?: ReadonlyArray<Pick<ExternalAgentModelInfo, "efforts" | "effortCapability">>,
): ExternalModelEffortPolicy {
  if (modelInfo?.effortCapability === "unsupported") {
    return { capability: "unsupported", showSelector: false, efforts: [], usesFallback: false };
  }
  const explicit = Array.isArray(modelInfo?.efforts) ? [...new Set(modelInfo.efforts.map((s) => s.trim()).filter(Boolean))] : [];
  if (explicit.length) return { capability: "supported", showSelector: true, efforts: explicit, usesFallback: false };
  if (modelInfo && modelInfo.effortCapability === undefined && siblingModels?.some((s) => s.effortCapability === "supported" || (Array.isArray(s.efforts) && s.efforts.some((e) => Boolean(e.trim()))))) {
    return { capability: "unsupported", showSelector: false, efforts: [], usesFallback: false };
  }
  return { capability: "unknown", showSelector: true, efforts: [...(FALLBACK_EXTERNAL_EFFORTS[kind ?? ""] ?? DEFAULT_EFFORTS)], usesFallback: true };
}

export interface ExternalAgentContextUsage { usedTokens: number; contextWindow?: number; percent?: number; updatedAt: number }

/** Counts reported for this run only. Cache tokens are excluded from input. */
export interface ExternalAgentTokenUsage {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
}

const usageFields = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
export function isExternalAgentTokenUsage(value: unknown): value is ExternalAgentTokenUsage {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== usageFields.length) return false;
  const u = value as ExternalAgentTokenUsage;
  return usageFields.every((key) => Object.hasOwn(u, key) && Number.isSafeInteger(u[key]) && u[key] >= 0)
    && u.totalTokens > 0 && u.totalTokens >= u.input + u.output + u.cacheRead + u.cacheWrite;
}

/** Add disjoint responses. Poll/stream snapshots of the same run must replace one another. */
export function addExternalAgentTokenUsage(a?: ExternalAgentTokenUsage, b?: ExternalAgentTokenUsage): ExternalAgentTokenUsage | undefined {
  if (!isExternalAgentTokenUsage(a)) return isExternalAgentTokenUsage(b) ? b : undefined;
  if (!isExternalAgentTokenUsage(b)) return a;
  const sum = {
    input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite, totalTokens: a.totalTokens + b.totalTokens,
  };
  return isExternalAgentTokenUsage(sum) ? sum : undefined;
}

export function normalizeExternalContextUsage(input: { usedTokens?: unknown; contextWindow?: unknown; updatedAt?: unknown }): ExternalAgentContextUsage | undefined {
  if (typeof input.usedTokens !== "number" || !Number.isFinite(input.usedTokens) || input.usedTokens < 0) return undefined;
  const usedTokens = Math.round(input.usedTokens);
  const contextWindow = typeof input.contextWindow === "number" && Number.isFinite(input.contextWindow) && input.contextWindow > 0 ? Math.round(input.contextWindow) : undefined;
  const percent = contextWindow !== undefined ? Math.max(0, Math.min(100, Math.round((usedTokens / contextWindow) * 100))) : undefined;
  const updatedAt = typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) && input.updatedAt > 0 ? Math.round(input.updatedAt) : Date.now();
  return { usedTokens, ...(contextWindow !== undefined ? { contextWindow } : {}), ...(percent !== undefined ? { percent } : {}), updatedAt };
}

export interface AgentCapabilityHints {
  httpMcp?: boolean;
  nativeWebSearch?: boolean; imageInput?: boolean; audioInput?: boolean; nativeBrowser?: boolean; posture?: MainBrainPosture;
}

export const EXTERNAL_AUDIO_MIME_TYPES = new Set([
  "audio/wav", "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a",
  "audio/aac", "audio/ogg", "audio/flac", "audio/webm", "audio/opus", "audio/aiff",
]);

export function normalizeExternalAudioMimeType(raw?: string): string | undefined {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase().split(";")[0]?.trim() ?? "" : "";
  if (!EXTERNAL_AUDIO_MIME_TYPES.has(clean)) return undefined;
  return clean === "audio/mp3" ? "audio/mpeg" : clean === "audio/m4a" ? "audio/mp4" : clean;
}

export interface CapabilityArbitrationInput {
  httpMcp?: boolean;
  kind: ExternalAgentKind | "native-api";
  posture: MainBrainPosture;
  scope: "main" | "worker_project" | "worker_ephemeral";
  promptCapabilities?: { image?: boolean; audio?: boolean };
  nativeWebSearch?: boolean;
  nativeBrowser?: boolean;
  kuloWebFetchOnly?: true;
  host: {
    browserEnabled: boolean; desktopEnabled: boolean; androidOnline: boolean;
    memoryEnabled: boolean; hasConnections: boolean; allowCollab: boolean; hasSkills: boolean; customizationEnabled?: boolean;
  };
}

/** Probe-derived evidence pinned at dispatch. Never populate from a model response or user-provided defaults. */
export interface ExternalModelRequirement {
  modelId: string; version: string; accountRef: string;
}
export const isExactModelId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\s\p{C}]/u.test(v);
/** The Pi catalog qualifies every model with its provider. Model names can contain further slashes. */
export const isPiModelId = (value: unknown): value is string =>
  isExactModelId(value) && value.length <= 200 && /^[^/-][^/]*\/[^/-]/.test(value);
export const isExternalAccountRef = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export interface ExternalClientConnection extends ExternalAgentBinding {
  accountRef?: string;
  id: string; label?: string; models: ExternalAgentModelInfo[]; updatedAt: number;
  capabilityHints?: AgentCapabilityHints;
}

export function canUseExternalChat(client: Pick<ExternalClientConnection, "kind" | "capabilities" | "verifiedAt" | "version">): boolean {
  if (!EXTERNAL_CHAT_KINDS.some(k => k === client.kind)) return false;
  return client.kind !== "codex" || Boolean(client.capabilities?.mainBrain && client.version?.trim()
    && Number.isFinite(client.verifiedAt) && (client.verifiedAt ?? 0) > 0);
}

/** A pinned selection must never be satisfied by another device's catalog. */
export function verifiedChatModel(client: ExternalClientConnection, selection: { clientId?: string; provider: string; modelId: string }): boolean {
  return client.id === selection.clientId && client.kind === parseMainBrainProviderId(selection.provider)
    && (client.kind !== "pi" || isPiModelId(selection.modelId))
    && canUseExternalChat(client) && (client.kind !== "codex" || (isExternalAccountRef(client.accountRef) && isExactModelId(selection.modelId)))
    && Number.isFinite(client.verifiedAt) && (client.verifiedAt ?? 0) > 0
    && client.models?.some(m => m.id === selection.modelId);
}

export const EXTERNAL_CLIENT_KIND_LABELS: Readonly<Record<ExternalAgentKind, string>> = {
  codex: "Codex", "claude-code": "Claude Code", antigravity: "Antigravity", grok: "Grok Build",
  cursor: "Cursor Agent", opencode: "OpenCode", "gemini-cli": "Gemini CLI", kiro: "Kiro CLI",
  copilot: "GitHub Copilot", dsh: "DeepSeek Harness", hermes: "Hermes Agent", openclaw: "OpenClaw",
  pi: "Pi",
  acp: "自定义 ACP",
  "grok-bot": "Grok Bot", dots: "ChatGPT Dots", muse: "Meta Muse", "gemini-agent": "Gemini Agent",
  "gemini-deep-research": "Gemini Deep Research",
  "google-jules": "Google Jules",
  manus: "Manus",
  "claude-managed": "Claude Managed",
  perplexity: "Perplexity",
  "cursor-cloud": "Cursor Cloud",
  devin: "Devin",
  a2a: "A2A Agent",
};

export const externalClientDisplayName = (client: Pick<ExternalClientConnection, "kind" | "label" | "agentRef">): string =>
  client.label?.trim()
  || (client.kind === "acp" || client.kind === "a2a" ? client.agentRef?.trim() : undefined)
  || EXTERNAL_CLIENT_KIND_LABELS[client.kind];

export const DIRECT_EXTERNAL_CLIENT_ROLE_PREFIX = "client:";
export const directExternalClientRoleId = (clientId: string) => `${DIRECT_EXTERNAL_CLIENT_ROLE_PREFIX}${clientId}`;
export function parseDirectExternalClientRoleId(roleId: string | undefined): string | undefined {
  if (typeof roleId !== "string" || !roleId.startsWith(DIRECT_EXTERNAL_CLIENT_ROLE_PREFIX)) return undefined;
  return roleId.slice(DIRECT_EXTERNAL_CLIENT_ROLE_PREFIX.length).trim() || undefined;
}
export const isDirectExternalClientRoleId = (roleId: string | undefined) => parseDirectExternalClientRoleId(roleId) !== undefined;

export function externalClientConnectionId(binding: Pick<ExternalAgentBinding, "kind" | "envId" | "agentRef">): string {
  const ref = typeof binding.agentRef === "string" ? binding.agentRef.trim() : "";
  return (ref ? `${binding.kind}:${binding.envId}:${ref}` : `${binding.kind}:${binding.envId}`).replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 180);
}

export function deriveConnectedExternalClients(
  roles: Readonly<Record<string, RolePreset>> | undefined,
  savedClients?: Readonly<Record<string, ExternalClientConnection>>,
): ExternalClientConnection[] {
  const map = new Map<string, ExternalClientConnection>(Object.entries(savedClients ?? {}));
  for (const role of Object.values(roles ?? {})) {
    const ext = role.external;
    if (!ext) continue;
    const id = role.externalClientId?.trim() || externalClientConnectionId(ext);
    if (map.has(id)) continue;
    map.set(id, {
      id, kind: ext.kind, envId: ext.envId, models: [], updatedAt: 0,
      ...(ext.kind === "acp" && role.label ? { label: role.label } : {}),
      ...(ext.executable ? { executable: ext.executable } : {}),
      ...(ext.kind === "acp" && ext.acpArgs?.length ? { acpArgs: [...ext.acpArgs] } : {}),
      ...(ext.agentRef ? { agentRef: ext.agentRef } : {}),
      ...(ext.cdpUrl ? { cdpUrl: ext.cdpUrl } : {}),
      ...(ext.experimental !== undefined ? { experimental: ext.experimental } : {}),
      ...(ext.version ? { version: ext.version } : {}),
      ...(ext.verifiedAt !== undefined ? { verifiedAt: ext.verifiedAt } : {}),
      ...(ext.capabilities ? { capabilities: ext.capabilities } : {}),
      ...(ext.executionPlane ? { executionPlane: ext.executionPlane } : {}),
      ...(ext.bridgeTransport ? { bridgeTransport: ext.bridgeTransport } : {}),
      ...(ext.endpointUrl ? { endpointUrl: ext.endpointUrl } : {}),
      ...(ext.webhookRef ? { webhookRef: ext.webhookRef } : {}),
      ...(ext.credentialRef ? { credentialRef: ext.credentialRef } : {}),
      ...(ext.bridgeAccountId ? { bridgeAccountId: ext.bridgeAccountId } : {}),
      ...(ext.privacyTier ? { privacyTier: ext.privacyTier } : {}),
    });
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const EXTERNAL_AGENT_QUOTA_CAPABILITY = "external-agent-quota" as const;
export const EXTERNAL_AGENT_WEB_FETCH_ONLY_CAPABILITY = "external-web-fetch-only-v1" as const;
export const EXTERNAL_AGENT_REPORT_FILE_CAPABILITY = "external-report-file-v1" as const;
export const EXTERNAL_AGENT_REPORT_FILE_CHUNK_BYTES = 256 * 1024;
export const EXTERNAL_AGENT_REPORT_FILE_MAX_BYTES = 25 * 1024 * 1024;
export const EXTERNAL_AGENT_COMPLETION_CAPABILITY = "external-model-completion-v1" as const;
export const PI_COMPLETION_BUDGET_CAPABILITY = "pi-completion-budget-v1" as const;
export const PI_COMPLETION_USAGE_CAPABILITY = "pi-completion-usage-v1" as const;
/** Provider output may include reasoning. Never send model content in the receipt. */
export type CompletionUsage = { stop: "stop" | "length" | "other"; outputTokens?: number; hasText: boolean };
export const PI_COMPLETION_FAILURES = ["input_length", "output_length", "empty", "upstream", "invalid_response"] as const;
export const BACKSTAGE_REVIEW_COMPLETION_CAPABILITY = "backstage-review-v1" as const;
export const EXTERNAL_MODEL_COMPLETION_PURPOSES = ["kulo_review", "backstage_review"] as const;
export type ExternalModelCompletionPurpose = typeof EXTERNAL_MODEL_COMPLETION_PURPOSES[number];
export const EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY = "external-agent-structured-dispatch" as const;
export const EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY = "external-memory-mode-v1" as const;
export const EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY = "external-exact-model-v1" as const;
export const EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY = "external-codex-chat-v1" as const;
export const EXTERNAL_AGENT_CLARIFICATION_CAPABILITY = "external-clarification-v1" as const;
export const EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY = "external-project-brain-v1" as const;
export interface ExternalAgentInputAttachment { id?: string; name: string; mimeType: string; path: string; size?: number; sha256?: string }

export const EXTERNAL_AGENT_QUOTA_SUPPORTED_KINDS = ["codex", "claude-code", "grok"] as const;
export type QuotaSupportedExternalAgentKind = typeof EXTERNAL_AGENT_QUOTA_SUPPORTED_KINDS[number];
export const isQuotaSupportedExternalAgentKind = (kind: unknown): kind is QuotaSupportedExternalAgentKind =>
  typeof kind === "string" && (EXTERNAL_AGENT_QUOTA_SUPPORTED_KINDS as readonly string[]).includes(kind);

export type ExternalAgentQuotaStatus = "ok" | "api_key_billing" | "unauthenticated" | "device_offline" | "env_outdated" | "unsupported" | "unavailable";
export type ExternalAgentQuotaSeverity = "normal" | "warning" | "exhausted";
export interface ExternalAgentQuotaWindow {
  id: string; label: string; usedPercent: number; windowMinutes?: number; resetsAt?: number;
  severity?: ExternalAgentQuotaSeverity; bucketLabel?: string;
}
export interface ExternalAgentQuotaCredits { hasCredits: boolean; unlimited?: boolean; balanceText?: string; usedPercent?: number; isExtraUsage?: boolean }
export interface ExternalAgentQuotaProbeResult {
  kind: ExternalAgentKind; status: Exclude<ExternalAgentQuotaStatus, "device_offline" | "env_outdated">;
  source: "live" | "passive_run"; fetchedAt: number; planLabel?: string; ordinaryUsageAllowed?: boolean;
  windows: ExternalAgentQuotaWindow[]; credits?: ExternalAgentQuotaCredits; error?: string;
}
export interface ExternalClientQuotaItem {
  clientId: string; kind: ExternalAgentKind; label: string; envId: string; envName: string;
  deviceOnline: boolean; canRefresh: boolean; status: ExternalAgentQuotaStatus; source?: "live" | "passive_run";
  fetchedAt?: number; stale: boolean; refreshError?: string; planLabel?: string; ordinaryUsageAllowed?: boolean;
  windows: ExternalAgentQuotaWindow[]; credits?: ExternalAgentQuotaCredits; error?: string;
}
export interface ExternalClientQuotasView { serverTime: number; softTtlMs: number; minRefreshCooldownMs: number; items: ExternalClientQuotaItem[] }

export function isBundledClaudeSdkExecutable(filePath?: string): boolean {
  if (!filePath) return false;
  const n = filePath.replace(/\\/g, "/");
  return /(?:^|\/)@anthropic-ai[+/]claude-agent-sdk(?:-[^/]+)?(?:\/|$)/.test(n) || /\.app\/Contents\/(?:Resources|Frameworks)\/.*claude-agent-sdk/.test(n);
}

// --- Runtime, Workspace Staging & Configuration DTOs ---

export interface ExternalAgentDetection {
  accountRef?: string;
  kind: ExternalAgentKind; installed: boolean; desktopAppInstalled?: boolean; executable?: string;
  version?: string; authenticated: boolean | null; models: ExternalAgentModelInfo[];
  capabilities: ExternalAgentCapabilities; capabilityHints?: AgentCapabilityHints; error?: string;
}
export interface ExternalAgentRuntimeEvent { sequence: number; at: number; type: "message" | "thought" | "tool" | "permission" | "state" | "error"; text: string }
export interface ExternalAgentQuestion {
  id: string; header: string; question: string; isOther: boolean;
  options: Array<{ label: string; description: string }>;
}
export interface ExternalAgentClarification {
  id: string; requestId: string | number; questions: ExternalAgentQuestion[];
}
export interface ExternalAgentAnswer { questionId: string; optionIndex?: number; text?: string }
export function validClarificationAnswers(request: ExternalAgentClarification, answers: ExternalAgentAnswer[]): boolean {
  if (!request.questions.length || answers.length !== request.questions.length) return false;
  const byId = new Map(answers.map((answer) => [answer.questionId, answer]));
  if (byId.size !== answers.length) return false;
  return request.questions.every((q) => {
    const answer = byId.get(q.id);
    if (!answer) return false;
    const { optionIndex, text } = answer;
    if (optionIndex !== undefined && (!Number.isSafeInteger(optionIndex) || !q.options[optionIndex])) return false;
    if (text !== undefined && (!text.trim() || text.length > 4000 || text.includes("\0") || (q.options.length && !q.isOther))) return false;
    return optionIndex !== undefined || text !== undefined;
  });
}
export const EXTERNAL_PERMISSION_COMMAND_MAX_CHARS = 16_000;
export interface ExternalAgentPermission {
  id: string; title: string; choices: Array<{ id: string; label: string; kind?: string }>;
  toolKind?: string; locations?: string[]; command?: string; commandTruncated?: boolean;
  /** Bound by Env before redaction. Legacy requests without a digest require in-app review. */
  operationHash?: string; verifiedReadPath?: string;
}
export type ExternalWorkspaceMode = "staged" | "direct" | "read_only";

export interface StagedWorkspaceDiffSummary {
  digest?: string;
  hasChanges: boolean; added: string[]; modified: string[]; deleted: string[]; conflictFiles: string[];
  emptyDirsAdded?: string[]; emptyDirsDeleted?: string[]; modeChanged?: string[];
  sensitivePaths?: string[]; autoExecPaths?: string[]; unifiedPreview: string; truncated: boolean;
}
export interface StagedWorkspaceDiffDetail extends StagedWorkspaceDiffSummary { diff: string; filteredPath?: string }
export interface StagedWorkspaceApplyResult { appliedAdded: string[]; appliedModified: string[]; appliedDeleted: string[]; cleanedUp: boolean }

export interface ExternalAgentPendingReportFile { public?: boolean; originalPath: string; snapshotPath: string; name?: string; mimeType?: string; caption?: string; size: number; sha256: string }
export interface ExternalAgentPendingReport {
  reportId: string; state: "progress" | "blocked" | "ready" | "failed"; summary: string;
  publicText?: string; deliverable?: string; question?: string; files?: ExternalAgentPendingReportFile[]; at: number;
}
/** Host observations, independent of model text and the bounded event history.
 * A native prompt receipt is not a receipt for a background task. */
export interface MainBrainRunFailure {
  receipt: "not_submitted" | "dispatch_rejected" | "unconfirmed" | "submitted";
  cause?: "timeout" | "disconnect";
}
export interface ExternalAgentRun {
  mainBrainFailure?: MainBrainRunFailure;
  workspaceEpoch?: number;
  clarifications?: ExternalAgentClarification[];
  confirmedModelId?: string;
  id: string; taskId: string; runEpoch: number; kind: ExternalAgentKind; sessionId?: string;
  state: "starting" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "uncertain";
  uncertainReason?: ExternalAgentUncertainReason; phase?: WorkerExecutionPhase; touchedFiles?: string[];
  text: string; streamingThinking?: string; events: ExternalAgentRuntimeEvent[];
  permissions: ExternalAgentPermission[]; nextSequence: number; quiescent?: boolean;
  stagedCwd?: string; scratchNotesDir?: string; stagedDiff?: StagedWorkspaceDiffSummary;
  readOnlyViolation?: ReadOnlyViolationSummary; pendingReports?: ExternalAgentPendingReport[];
  latestQuota?: ExternalAgentQuotaProbeResult; contextUsage?: ExternalAgentContextUsage; tokenUsage?: ExternalAgentTokenUsage;
  activeSessionMode?: string; compacted?: boolean; error?: string;
}

export interface ExternalAgentStreamDelta {
  workspaceEpoch?: number;
  envId: string; runId: string; taskId: string; runEpoch: number; sequence: number;
  event?: ExternalAgentRuntimeEvent; state?: ExternalAgentRun["state"]; sessionId?: string;
  textDelta?: string; thinkingDelta?: string; error?: string;
  contextUsage?: ExternalAgentContextUsage; tokenUsage?: ExternalAgentTokenUsage; activeSessionMode?: string; compacted?: boolean;
}

export type ExternalAgentRequest =
  | { operation: "detect"; kind: ExternalAgentKind; executable?: string }
  | {
      operation: "model_complete"; binding: ExternalAgentBinding; modelId: string; thinkingLevel: string;
      systemPrompt: string; userContent: string; maxTokens: number; images?: Array<{ data: string; mimeType: string }>;
      purpose?: ExternalModelCompletionPurpose; reportBudget?: true; reportUsage?: true;
    }
  | { operation: "probe"; binding: ExternalAgentBinding; modelId?: string }
  | { operation: "quota"; binding: ExternalAgentBinding }
  | { operation: "prewarm"; binding: ExternalAgentBinding; mainBrain?: Pick<MainBrainRunOptions, "mode" | "agentName" | "posture">; cwd?: string; modelId?: string; thinkingLevel?: string; skillBundlePaths?: string[] }
  | { operation: "run"; workspaceEpoch?: number; checkpointParentRequestId?: string; modelRequirement?: ExternalModelRequirement; binding: ExternalAgentBinding; taskId: string; runEpoch: number; requestId: string; prompt: string; developerInstructions?: string; attachments?: ExternalAgentInputAttachment[]; cwd: string; workspaceMode?: ExternalWorkspaceMode; modelId?: string; thinkingLevel?: string; serviceTier?: string; sessionId?: string; readOnly: boolean; allowSubagents: boolean; taskTools?: boolean; hasConnections?: boolean; memoryEnabled?: boolean; memoryMode?: "builtin"; projectId?: string; directoryId?: string; grantRevision?: number; timeoutMs: number; mcpServers?: Array<{ name: string; url: string; headers?: Array<{ name: string; value: string }> }>; mainBrain?: MainBrainRunOptions; skillBundlePaths?: string[]; enabledMcpTools?: string[]; kuloWebFetchOnly?: true; browserPoolEnabled?: boolean; desktopEnabled?: boolean; androidAvailable?: boolean; livingSummary?: string }
  | { operation: "inspect"; runId: string; afterSequence?: number; compact?: boolean; ackReportIds?: string[] }
  | { operation: "read_report_file"; runId: string; taskId: string; runEpoch: number; reportId: string; fileIndex: number; offset: number }
  | { operation: "diff"; taskId: string; filePath?: string }
  | { operation: "apply"; expectedDigest?: string; taskId: string; projectId: string; directoryId?: string; grantRevision?: number; paths?: string[]; allowConflicts?: boolean }
  | { operation: "cancel"; runId: string }
  | { operation: "steer"; runId: string; prompt: string; attachments?: ExternalAgentInputAttachment[] }
  | { operation: "respond"; runId: string; permissionId: string; choiceId: string; operationHash?: string }
  | { operation: "answer"; runId: string; clarificationId: string; answers: ExternalAgentAnswer[]; cancel?: boolean }
  | { operation: "close"; runId: string; discardStaged?: boolean };

export type ExternalModelTimeout = "connect_timeout" | import("./model-timeouts.js").ModelTimeoutReason;

export type ExternalAgentResponse =
  | { type: "detection"; detection: ExternalAgentDetection }
  | { type: "model_completion"; modelId: string; text: string; tokens?: number; costUSD?: number; firstResponseMs?: number;
      effectiveMaxTokens?: number; failure?: typeof PI_COMPLETION_FAILURES[number]; completionUsage?: CompletionUsage }
  | { type: "quota"; quota: ExternalAgentQuotaProbeResult }
  | { type: "run"; run: ExternalAgentRun }
  | { type: "report_file"; offset: number; data: string }
  | { type: "diff"; diff: StagedWorkspaceDiffDetail }
  | { type: "apply"; applied: StagedWorkspaceApplyResult };

export interface AgentConfigurationDraft {
  id: string; revision: number; clientId: string; settingsRevision: number; agentId?: string;
  binding: ExternalAgentBinding; label: string; whenToUse: string; prompt: string;
  modelId?: string; thinkingLevel?: string; readOnly: boolean; allowSubagents: boolean;
  dispatchPolicy?: AgentDispatchPolicy; detection?: ExternalAgentDetection;
  verification?: { at: number; level: "protocol" | "roundtrip"; version?: string; sessionId?: string }; updatedAt: number;
}
export interface AgentConfigurationWorkspace {
  catalog: ExternalAgentCatalogItem[]; devices: Array<{ id: string; name: string; online: boolean }>;
  projects?: Array<{ id: string; name: string; envId: string }>;
  agents: Array<{ id: string; label: string; enabled: boolean; binding: ExternalAgentBinding; dispatchPolicy?: AgentDispatchPolicy }>;
  draft?: AgentConfigurationDraft;
}
export interface ExternalAgentScanCandidate {
  canChat?: boolean;
  kind: ExternalAgentKind; label: string; status: "supported" | "experimental" | "reserved";
  envId: string; envName: string; online: boolean; installed: boolean; desktopAppInstalled?: boolean;
  authenticated?: boolean | null; alreadyConnected: boolean; connectedClientId?: string;
  connectedVerified?: boolean; executable?: string; version?: string; error?: string;
}
export interface ExternalAgentScanResult { scannedAt: number; devices: Array<{ id: string; name: string; online: boolean }>; candidates: ExternalAgentScanCandidate[] }
export interface ExternalAgentQuickConnectRequest {
  kind: ExternalAgentKind; envId: string; commandId: string; runTest?: boolean; executable?: string;
  acpArgs?: string[]; agentRef?: string; createInstance?: boolean; cdpUrl?: string; experimental?: boolean; label?: string;
  whenToUse?: string; prompt?: string; modelId?: string; thinkingLevel?: string;
  allowSubagents?: boolean; dispatchPolicy?: AgentDispatchPolicy;
}
export interface ExternalAgentQuickConnectResult {
  agentId?: string; clientId: string; kind: ExternalAgentKind; envId: string; label: string; enabled: boolean;
  verificationLevel: "protocol" | "roundtrip"; version?: string; modelsCount: number; settings: KuloSettingsView;
}
export interface ExternalAgentVerifyClientResult {
  clientId: string; verifiedAt: number; verificationLevel: "roundtrip"; version?: string;
  modelsCount: number; enabledRoleIds: string[]; settings: KuloSettingsView;
}
export interface ExternalTicketExecution {
  pendingClarifications?: ExternalAgentClarification[];
  clientId?: string; configuredModelId?: string | null;
  /** Public projection of the requested model, with no account evidence. */
  requestedModelId?: string;
  modelRequirement?: ExternalModelRequirement; confirmedModelId?: string;
  binding: ExternalAgentBinding; modelId?: string; thinkingLevel?: string; serviceTier?: string;
  workspaceMode?: ExternalWorkspaceMode; stagedCwd?: string; stagedDiff?: StagedWorkspaceDiffSummary;
  stagedAppliedAt?: number; lastActivityAt?: number; interruptPending?: boolean; runId?: string;
  sessionId?: string; lastSequence?: number; phase?: WorkerExecutionPhase; touchedFiles?: string[];
  sessionScope?: string; memoryScope?: string; workspaceEpoch?: number;
  recentEvents?: ExternalAgentRuntimeEvent[]; uncertainReason?: ExternalAgentUncertainReason;
  readOnlyViolation?: ReadOnlyViolationSummary;
  explicitReadyReport?: WorkerReportRecord & { runEpoch: number; version: number };
  explicitReportVersion?: number; consumedPendingReportIds?: string[];
  pendingPermissions?: ExternalAgentPermission[]; notifiedPermissions?: string[]; userPromptedPermissions?: string[];
  instructions?: string; effectiveReadOnly?: boolean; allowSubagents?: boolean;
  children?: Record<string, { taskId: string; fingerprint: string }>;
  contextUsage?: ExternalAgentContextUsage; activeSessionMode?: string;
}

export const isEffectiveExternalReadOnly = (
  ticket: { readOnly?: boolean; externalExecution?: Pick<ExternalTicketExecution, "workspaceMode" | "effectiveReadOnly"> } | undefined,
): boolean => Boolean(ticket?.readOnly || ticket?.externalExecution?.effectiveReadOnly || ticket?.externalExecution?.workspaceMode === "read_only");
