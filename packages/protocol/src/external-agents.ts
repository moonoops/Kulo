import type { KuloSettingsView, RolePreset, WorkerReportRecord } from "./domain.js";

// --- Agent Routing & Dispatch Intent ---

export const AGENT_TASK_KINDS = ["coding", "debugging", "review", "architecture", "design", "research", "writing"] as const;
export type AgentTaskKind = typeof AGENT_TASK_KINDS[number];
export interface AgentDispatchPolicy { defaultFor: AgentTaskKind[]; projectIds?: string[] }
export interface AgentRoutingTarget { name: string; agentId?: string; kind?: ExternalAgentKind; envId?: string; internal?: boolean }
export interface AgentDispatchIntent { version: 1; targets: AgentRoutingTarget[] }
export interface AgentAssignment {
  agentId: string; source: "explicit" | "default" | "orchestrator" | "manual";
  taskKind?: AgentTaskKind; requestedName?: string; sourceEntryId?: number;
}

// --- External Agent Kinds, Validation & Capabilities ---

export const AUTO_SCAN_EXTERNAL_AGENT_KINDS = [
  "codex", "claude-code", "antigravity", "grok", "cursor", "opencode", "gemini-cli", "kiro", "copilot", "dsh",
  "hermes", "openclaw",
] as const;
export const SUPPORTED_EXTERNAL_AGENT_KINDS = [...AUTO_SCAN_EXTERNAL_AGENT_KINDS, "acp"] as const;
export const PERSONAL_EXTERNAL_AGENT_KINDS = ["grok-bot", "dots", "muse"] as const;
export const EXTERNAL_AGENT_KINDS = [...SUPPORTED_EXTERNAL_AGENT_KINDS, ...PERSONAL_EXTERNAL_AGENT_KINDS] as const;
export type ExternalAgentKind = typeof EXTERNAL_AGENT_KINDS[number];
export const ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS = [...AUTO_SCAN_EXTERNAL_AGENT_KINDS, ...PERSONAL_EXTERNAL_AGENT_KINDS] as const;

export const isSupportedExternalAgentKind = (kind: unknown): kind is typeof SUPPORTED_EXTERNAL_AGENT_KINDS[number] =>
  typeof kind === "string" && (SUPPORTED_EXTERNAL_AGENT_KINDS as readonly string[]).includes(kind);
export const isPersonalExternalAgentKind = (kind: unknown): kind is typeof PERSONAL_EXTERNAL_AGENT_KINDS[number] =>
  typeof kind === "string" && (PERSONAL_EXTERNAL_AGENT_KINDS as readonly string[]).includes(kind);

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
  "kulo_task_context", "kulo_task_report", "kulo_agents", "kulo_request_collaboration", "kulo_child_task",
  "kulo_memory_recall", "kulo_memory_search_pages", "kulo_memory_read_page", "kulo_memory_ingest",
  "kulo_memory_reflect", "kulo_connections", "kulo_connection_use",
  "kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill", "kulo_web", "kulo_living_summary", "kulo_collab_call",
] as const;
export type ExternalAgentMcpToolName = typeof EXTERNAL_AGENT_MCP_TOOL_NAMES[number];

export const MAIN_BRAIN_MCP_TOOL_NAMES = [
  "kulo_memory", "kulo_dispatch", "kulo_tasks", "kulo_messages", "kulo_schedule",
  "kulo_life", "kulo_browser", "kulo_desktop", "kulo_android", "kulo_skill",
  "kulo_connections", "kulo_web", "kulo_present",
] as const;
export const MAIN_BRAIN_TOOL_SURFACE_VERSION = 3;
export type MainBrainMcpToolName = typeof MAIN_BRAIN_MCP_TOOL_NAMES[number];
export type ExternalAgentToolScopeKind = "ticket" | "main";

export type MainBrainPosture = "isolated_brain" | "federated_os";
export const mainBrainPostureForKind = (kind: ExternalAgentKind): MainBrainPosture =>
  kind === "hermes" || kind === "openclaw" ? "federated_os" : "isolated_brain";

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

export interface MainBrainSessionBinding { clientId: string; envId: string; sessionId: string; syncedThroughEntryId?: number; toolSurfaceVersion?: number }
export interface MainBrainRunOptions {
  mode: "main_brain"; conversationId: number; turnToken: string; systemPromptAppend?: string; agentName: string;
  posture?: MainBrainPosture; warmSession?: boolean; skillBundlePaths?: string[]; enabledMcpTools?: string[];
  livingSummary?: string;
}
export type WorkerExecutionPhase = "starting" | "investigating" | "editing" | "verifying" | "responding" | "waiting_permission";
export type ExternalAgentUncertainReason = "timeout" | "disconnect" | "env_restart" | "closed";
export interface ReadOnlyViolationSummary { mutatedPaths: string[]; totalCount: number; discardedFromClone: boolean }
export interface ExternalAgentCapabilities {
  resume: boolean; cancel: boolean; models: boolean; permissions: boolean;
  collaboration: boolean; terminalEvidence: "native" | "observed" | "none";
}
export interface ExternalAgentBinding {
  kind: ExternalAgentKind; envId: string; executable?: string; acpArgs?: string[]; agentRef?: string;
  cdpUrl?: string; experimental?: boolean; version?: string; verifiedAt?: number; capabilities?: ExternalAgentCapabilities;
}
export interface ExternalAgentCatalogItem { kind: ExternalAgentKind; label: string; status: "supported" | "experimental" | "reserved"; guide: string; instructions: string }
export interface ExternalAgentServiceTierInfo { id: string; name?: string; description?: string }
export type ExternalAgentEffortCapability = "unknown" | "unsupported" | "supported";
export interface ExternalAgentModelInfo {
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

export function normalizeExternalContextUsage(input: { usedTokens?: unknown; contextWindow?: unknown; updatedAt?: unknown }): ExternalAgentContextUsage | undefined {
  if (typeof input.usedTokens !== "number" || !Number.isFinite(input.usedTokens) || input.usedTokens < 0) return undefined;
  const usedTokens = Math.round(input.usedTokens);
  const contextWindow = typeof input.contextWindow === "number" && Number.isFinite(input.contextWindow) && input.contextWindow > 0 ? Math.round(input.contextWindow) : undefined;
  const percent = contextWindow !== undefined ? Math.max(0, Math.min(100, Math.round((usedTokens / contextWindow) * 100))) : undefined;
  const updatedAt = typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) && input.updatedAt > 0 ? Math.round(input.updatedAt) : Date.now();
  return { usedTokens, ...(contextWindow !== undefined ? { contextWindow } : {}), ...(percent !== undefined ? { percent } : {}), updatedAt };
}

export interface AgentCapabilityHints {
  nativeWebSearch?: boolean; imageInput?: boolean; nativeBrowser?: boolean; posture?: MainBrainPosture;
}

export interface CapabilityArbitrationInput {
  kind: ExternalAgentKind | "native-api";
  posture: MainBrainPosture;
  scope: "main" | "worker_project" | "worker_ephemeral";
  promptCapabilities?: { image?: boolean; audio?: boolean };
  nativeWebSearch?: boolean;
  nativeBrowser?: boolean;
  host: {
    browserEnabled: boolean; desktopEnabled: boolean; androidOnline: boolean;
    memoryEnabled: boolean; hasConnections: boolean; allowCollab: boolean; hasSkills: boolean;
  };
}

export interface ExternalClientConnection extends ExternalAgentBinding {
  id: string; label?: string; models: ExternalAgentModelInfo[]; updatedAt: number;
  capabilityHints?: AgentCapabilityHints;
}

export const EXTERNAL_CLIENT_KIND_LABELS: Readonly<Record<ExternalAgentKind, string>> = {
  codex: "Codex", "claude-code": "Claude Code", antigravity: "Antigravity", grok: "Grok Build",
  cursor: "Cursor Agent", opencode: "OpenCode", "gemini-cli": "Gemini CLI", kiro: "Kiro CLI",
  copilot: "GitHub Copilot", dsh: "DeepSeek Harness", hermes: "Hermes Agent", openclaw: "OpenClaw",
  acp: "自定义 ACP",
  "grok-bot": "Grok Bot", dots: "ChatGPT Dots", muse: "Meta Muse",
};

export const externalClientDisplayName = (client: Pick<ExternalClientConnection, "kind" | "label" | "agentRef">): string =>
  client.kind === "acp" ? (client.label?.trim() || client.agentRef?.trim() || EXTERNAL_CLIENT_KIND_LABELS[client.kind]) : EXTERNAL_CLIENT_KIND_LABELS[client.kind];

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
    });
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const EXTERNAL_AGENT_QUOTA_CAPABILITY = "external-agent-quota" as const;
export const EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY = "external-agent-structured-dispatch" as const;
export const EXTERNAL_AGENT_MEMORY_MODE_CAPABILITY = "external-memory-mode-v1" as const;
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
  kind: ExternalAgentKind; installed: boolean; desktopAppInstalled?: boolean; executable?: string;
  version?: string; authenticated: boolean | null; models: ExternalAgentModelInfo[];
  capabilities: ExternalAgentCapabilities; capabilityHints?: AgentCapabilityHints; error?: string;
}
export interface ExternalAgentRuntimeEvent { sequence: number; at: number; type: "message" | "thought" | "tool" | "permission" | "state" | "error"; text: string }
export const EXTERNAL_PERMISSION_COMMAND_MAX_CHARS = 16_000;
export interface ExternalAgentPermission {
  id: string; title: string; choices: Array<{ id: string; label: string; kind?: string }>;
  toolKind?: string; locations?: string[]; command?: string; commandTruncated?: boolean;
}
export type ExternalWorkspaceMode = "staged" | "direct" | "read_only";

export interface StagedWorkspaceDiffSummary {
  hasChanges: boolean; added: string[]; modified: string[]; deleted: string[]; conflictFiles: string[];
  emptyDirsAdded?: string[]; emptyDirsDeleted?: string[]; modeChanged?: string[];
  sensitivePaths?: string[]; autoExecPaths?: string[]; unifiedPreview: string; truncated: boolean;
}
export interface StagedWorkspaceDiffDetail extends StagedWorkspaceDiffSummary { diff: string; filteredPath?: string }
export interface StagedWorkspaceApplyResult { appliedAdded: string[]; appliedModified: string[]; appliedDeleted: string[]; cleanedUp: boolean }

export interface ExternalAgentPendingReportFile { originalPath: string; snapshotPath: string; name?: string; mimeType?: string; caption?: string; size: number; sha256: string }
export interface ExternalAgentPendingReport {
  reportId: string; state: "progress" | "blocked" | "ready" | "failed"; summary: string;
  deliverable?: string; question?: string; files?: ExternalAgentPendingReportFile[]; at: number;
}
export interface ExternalAgentRun {
  id: string; taskId: string; runEpoch: number; kind: ExternalAgentKind; sessionId?: string;
  state: "starting" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "uncertain";
  uncertainReason?: ExternalAgentUncertainReason; phase?: WorkerExecutionPhase; touchedFiles?: string[];
  text: string; streamingThinking?: string; events: ExternalAgentRuntimeEvent[];
  permissions: ExternalAgentPermission[]; nextSequence: number; quiescent?: boolean;
  stagedCwd?: string; scratchNotesDir?: string; stagedDiff?: StagedWorkspaceDiffSummary;
  readOnlyViolation?: ReadOnlyViolationSummary; pendingReports?: ExternalAgentPendingReport[];
  latestQuota?: ExternalAgentQuotaProbeResult; contextUsage?: ExternalAgentContextUsage;
  activeSessionMode?: string; error?: string;
}

export interface ExternalAgentStreamDelta {
  envId: string; runId: string; taskId: string; runEpoch: number; sequence: number;
  event?: ExternalAgentRuntimeEvent; state?: ExternalAgentRun["state"]; sessionId?: string;
  textDelta?: string; thinkingDelta?: string; error?: string;
  contextUsage?: ExternalAgentContextUsage; activeSessionMode?: string;
}

export type ExternalAgentRequest =
  | { operation: "detect"; kind: ExternalAgentKind; executable?: string }
  | { operation: "probe"; binding: ExternalAgentBinding; modelId?: string }
  | { operation: "quota"; binding: ExternalAgentBinding }
  | { operation: "prewarm"; binding: ExternalAgentBinding; mainBrain?: Pick<MainBrainRunOptions, "mode" | "agentName" | "posture">; cwd?: string; modelId?: string; thinkingLevel?: string; skillBundlePaths?: string[] }
  | { operation: "run"; binding: ExternalAgentBinding; taskId: string; runEpoch: number; requestId: string; prompt: string; developerInstructions?: string; attachments?: ExternalAgentInputAttachment[]; cwd: string; workspaceMode?: ExternalWorkspaceMode; modelId?: string; thinkingLevel?: string; serviceTier?: string; sessionId?: string; readOnly: boolean; allowSubagents: boolean; taskTools?: boolean; hasConnections?: boolean; memoryEnabled?: boolean; memoryMode?: "hindsight" | "builtin"; projectId?: string; directoryId?: string; grantRevision?: number; timeoutMs: number; mcpServers?: Array<{ name: string; url: string; headers?: Array<{ name: string; value: string }> }>; mainBrain?: MainBrainRunOptions; skillBundlePaths?: string[]; enabledMcpTools?: string[]; browserPoolEnabled?: boolean; desktopEnabled?: boolean; androidAvailable?: boolean; livingSummary?: string }
  | { operation: "inspect"; runId: string; afterSequence?: number; compact?: boolean; ackReportIds?: string[] }
  | { operation: "diff"; taskId: string; filePath?: string }
  | { operation: "apply"; taskId: string; projectId: string; directoryId?: string; grantRevision?: number; paths?: string[]; allowConflicts?: boolean }
  | { operation: "cancel"; runId: string }
  | { operation: "steer"; runId: string; prompt: string; attachments?: ExternalAgentInputAttachment[] }
  | { operation: "respond"; runId: string; permissionId: string; choiceId: string }
  | { operation: "close"; runId: string; discardStaged?: boolean };

export type ExternalAgentResponse =
  | { type: "detection"; detection: ExternalAgentDetection }
  | { type: "quota"; quota: ExternalAgentQuotaProbeResult }
  | { type: "run"; run: ExternalAgentRun }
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
  kind: ExternalAgentKind; label: string; status: "supported" | "experimental" | "reserved";
  envId: string; envName: string; online: boolean; installed: boolean; desktopAppInstalled?: boolean;
  authenticated?: boolean | null; alreadyConnected: boolean; connectedClientId?: string;
  connectedVerified?: boolean; executable?: string; version?: string; error?: string;
}
export interface ExternalAgentScanResult { scannedAt: number; devices: Array<{ id: string; name: string; online: boolean }>; candidates: ExternalAgentScanCandidate[] }
export interface ExternalAgentQuickConnectRequest {
  kind: ExternalAgentKind; envId: string; commandId: string; runTest?: boolean; executable?: string;
  acpArgs?: string[]; agentRef?: string; cdpUrl?: string; experimental?: boolean; label?: string;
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
  binding: ExternalAgentBinding; modelId?: string; thinkingLevel?: string; serviceTier?: string;
  workspaceMode?: ExternalWorkspaceMode; stagedCwd?: string; stagedDiff?: StagedWorkspaceDiffSummary;
  stagedAppliedAt?: number; lastActivityAt?: number; interruptPending?: boolean; runId?: string;
  sessionId?: string; lastSequence?: number; phase?: WorkerExecutionPhase; touchedFiles?: string[];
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
