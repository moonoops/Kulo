import type { TicketStatus, WorkerReportRecord } from "./tickets.js";
import type { DeviceTransport } from "./devices.js";
import type { MainBrainPosture, MainBrainProviderId } from "./external-agents.js";
import { liveVoiceCatalogForModel } from "./live-voices.js";
export type { MainBrainPosture, MainBrainProviderId } from "./external-agents.js";
export {
  isMainBrainProviderId, mainBrainPostureForKind, mainBrainProviderId, parseMainBrainProviderId,
} from "./external-agents.js";
export type {
  DispatchTargetScope, OverflowReportAsset, SubagentRecord, TicketCardView,
  TicketClosureKind, TicketClosureRecord, TicketEnvBinding, TicketModelEscalation, TicketOutwardAction,
  TicketQuotaPause, TicketQuotaPauseKind, TicketRecord, TicketRecoveryRecord, TicketResumeOverrideRequest,
  TicketResumeOverrideResponse, TicketRunHealthStuck, TicketRunHealthStuckKind, TicketSchedule, TicketStatus,
  TicketSubagentSummary, TicketWorkspaceStaging, WorkerReportRecord, WorkerReportState,
} from "./tickets.js";

export const KULO_VERSION = "0.3.0";

export type ActionConfirmationKind =
  | "customization_validate" | "settings_update" | "external_permission" | "staged_apply"
  | "host_action" | "ticket_decision" | "computer_handoff";

export type BuiltinThinkingEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingEffort = BuiltinThinkingEffort | (string & {});
export type RoleThinkingEffort = ThinkingEffort | "auto";
export type ThinkingLevelMapConfig = Partial<Record<BuiltinThinkingEffort, string | null>>;
export type OpenAIApiMode = "openai-completions" | "openai-responses";

export const CUSTOM_PROVIDER_APIS = [
  "openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "google-vertex",
  "mistral-conversations", "azure-openai-responses", "openai-codex-responses", "bedrock-converse-stream", "pi-messages",
] as const;
export type CustomProviderApi = (typeof CUSTOM_PROVIDER_APIS)[number];

export interface RoleEscalationModel { provider: string; modelId: string; thinkingLevel?: RoleThinkingEffort }

export interface RolePreset {
  id: string; label: string; whenToUse: string; prompt: string;
  enabled?: boolean; readOnly?: boolean; allowSubagents?: boolean;
  provider?: string; modelId?: string; thinkingLevel?: RoleThinkingEffort;
  escalationModel?: RoleEscalationModel; serviceTier?: string; externalClientId?: string;
  external?: import("./external-agents.js").ExternalAgentBinding;
  dispatchPolicy?: import("./external-agents.js").AgentDispatchPolicy;
}

export type LiveContextSource = "usage" | "estimate";
export type CompactionDeclineReason = "unredacted_in_memory_secret" | "summary_unavailable";
export interface LiveContextState {
  tokens?: number; source?: LiveContextSource; window: number;
  softLimit: number; warnLimit: number; compacting?: boolean; compactionError?: string;
}
export type TopicCompactResult = { compacted: true; taskId: number } | { compacted: false; reason: "nothing_to_compact" };

export interface TopicActivity {
  busy: boolean;
  queuedCount: number;
  lastAssistantMessageId?: number;
  lastAssistantMessageAt?: number;
  /** Ascending timestamps of recent visible assistant replies (capped at 100), content-free for exact unread counts. */
  assistantMessageAts?: number[];
}

export type MainSessionNotificationKind = "reply_completed" | "attention_required" | "run_failed" | "assistant_alert";
export interface MainSessionNotificationEvent {
  id: string; kind: MainSessionNotificationKind; topicId: string; topicTitle?: string; summary?: string;
  urgency?: "normal" | "high" | "critical"; soundOverride?: boolean; breakthroughForeground?: boolean;
  privateContext?: boolean; dedupeKey?: string; createdAt: number;
  /** Creation time of the reply, which can precede notification delivery. */
  messageAt?: number;
}

export interface TopicSummary {
  collaboration?: import("./collaboration.js").TopicCollaboration;
  /** Updating effort does not invalidate a pending draft or the current turn. */
  effortRevision?: number;
  id: string; conversationId: number; title: string;
  assistant?: TopicAssistant; assistantRevision?: number;
  master?: boolean; pinned?: boolean; archived?: boolean; archivedFromRoot?: boolean; draft?: boolean;
  origin?: "user" | "proactive"; situationId?: string; proactiveSeq?: number;
  createdAt: number; updatedAt: number; projectId?: string | null; targetDeviceId?: string;
  computerSurfaces?: import("./computer.js").PersistedComputerSurface[]; lastMessagePreview?: string; lastMessageAt?: number;
  /** Latest visible assistant reply. Zero means none, omitted by older Hubs. */
  lastAssistantMessageAt?: number;
  /** Ascending timestamps of recent visible assistant replies (capped at 100) for exact unread counts across restarts. */
  assistantMessageAts?: number[];
  deletedAt?: number; deletionId?: string;
}

export interface DispatchCardMeta { actionLabel: string; ticketId: string; title: string; userSummary?: string }

export interface UsageModelItem {
  model: string; totalTokens: number; turns: number; provider?: string;
  connectionId?: string; connectionName?: string; source?: "conversation" | "background"; unreportedTurns?: number;
  inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; cacheHitRate?: number;
}
export interface UsageStatsView {
  range: "today" | "7" | "30"; totalTokens: number; turns: number; cacheHitRate?: number; models: UsageModelItem[];
  backgroundTurns?: number; unreportedTurns?: number;
}
export interface SlotSummary { used: number; max: number; queuedCount: number }

export interface EnvNodeDescriptor extends DeviceTransport {
  id: string; name: string; kind: "local" | "reverse-ws" | "ssh"; online: boolean;
  platform: string; arch: string; rootDir: string;
  executionKind?: "pi-env" | "native-device";
  android?: import("./android-validation.js").AndroidEnvStatus;
  capabilities: string[]; connectedAt: number; lastSeenAt: number;
  info?: import("./devices.js").DeviceSystemInfo;
  listenPort?: number; publicIps?: string[]; mobileSpkiSHA256?: string;
  standbyPublicKey?: string; identityPublicKey?: string; clusterEpoch?: number;
  kuloVersion?: string; updateMode?: import("./release-updates.js").DeviceUpdateMode;
  headlessReceipt?: import("./release-updates.js").HeadlessReleaseReceipt;
  macInventoryHash?: string;
}

export interface ChatAttachment {
  id: string; name: string; mimeType: string; size: number; kind: "image" | "audio" | "video" | "file"; url: string;
  width?: number; height?: number; duration?: number; presentation?: "voice" | "diagram";
  diagramMotion?: "none" | "reveal" | "step"; recordedDuration?: number; posterUrl?: string;
  metadataStatus?: "ready" | "unavailable";
  transcript?: import("./protocol.js").MediaTranscript;
  captions?: import("./protocol.js").MediaCaptionTrack[];
}

export interface ChatReplyReference {
  messageId: number; role: "user" | "assistant" | "dispatch"; text: string; excerpt?: boolean;
  /** Display only. The Hub resolves attribution from the referenced message. */
  authorName?: string;
}
export type ToolActionCategory = "read" | "write" | "confirm" | "other";
export type ToolActionStatus = "running" | "ok" | "error" | "awaiting_confirm";
export interface ToolActionMeta { category: ToolActionCategory; labelKey: string; targetLabel?: string; status: ToolActionStatus; errorBrief?: string }

export interface SpeechSegment {
  groupId: string;
  index: number;
  kind: "reply" | "progress" | "followup" | "result";
}

/** A member selected in a group composer. Offsets are [start, end) in the
 * submitted UTF-16 text, including @. Plain text never creates this record. */
export type WorkspaceMention = { id: string; name: string; start: number; end: number };

export interface ChatDisplayItem {
  speech?: SpeechSegment;
  author?: import("./collaboration.js").WorkspaceAuthor;
  /** Execution that published this group reply. Stable across stream promotion. */
  workspaceTurnId?: string;
  /** Visible user message for a discussion reply or a resumed direct reply. */
  workspaceSourceMessageId?: number;
  workspaceMentions?: WorkspaceMention[];
  id: number; responseId?: number; requestId?: string; submissionId?: number;
  delivery?: "queued" | "paused"; voiceCallId?: string;
  voiceSummary?: import("./protocol.js").VoiceCallSummaryView;
  role: "user" | "assistant" | "relay" | "dispatch" | "system_note"; text: string;
  sourceDeviceKind?: import("./devices.js").DeviceClientKind;
  replyTo?: ChatReplyReference; attachments?: ChatAttachment[];
  sources?: import("./search.js").WebSource[]; searchSuggestions?: string[];
  parts?: import("./protocol.js").MessagePart[]; createdAt?: number; thinking?: string;
  toolCalls?: Array<{
    id: string; name: string; argsSummary: string; actionSummary?: string; actionMeta?: ToolActionMeta;
    result?: { text: string; isError: boolean; createdAt?: number; truncated?: boolean };
  }>;
  dispatch?: DispatchCardMeta;
  /** Hub failure notes use the structured fields in ReplyFailureMeta. */
  meta?: Record<string, unknown>;
}

export interface LiveStreamState {
  /** Complete set for this revision. The single reply fields remain the legacy projection. */
  workspaceTurns?: WorkspaceLiveTurn[];
  speech?: SpeechSegment;
  /** Busy with a call request. Do not render a chat reply placeholder. */
  voiceDelegation?: true;
  author?: import("./collaboration.js").WorkspaceAuthor;
  workspaceTurnId?: string;
  busy: boolean; responseId?: number; streamingText?: string; streamingThinking?: string;
  activeTools: Array<{ callId: string; name: string; outputTail?: string; actionMeta?: ToolActionMeta }>;
  queuedCount: number; retrying?: { attempt: number; at: number };
  runFailure?: {
    taskId?: number; reason: string; detail?: string; provider?: string;
    stage?: string; sourceMessageId?: number; noticeId?: number;
  };
  context?: LiveContextState;
}

/** A control targets one attempt, even when the same member has several outstanding requests. */
export interface WorkspaceLiveTurn extends Omit<LiveStreamState, "workspaceTurns" | "voiceDelegation"> {
  author: import("./collaboration.js").WorkspaceAuthor;
  workspaceTurnId: string;
  sourceMessageId?: number;
  workId?: string;
  runSeq?: number;
  /** Public waiting reason, without the name of the waiting member. */
  waitingFor?: string;
}

// --- Agent LED Matrix Expression ---
export type AgentFace = "idle" | "thinking" | "working" | "happy" | "waiting" | "error";
export interface AgentExpressionState { face: AgentFace; cue?: string; updatedAt: number; expiresAt: number }

// --- Identity & Proactive Preference Documents ---
export const IDENTITY_FILES = ["SOUL.md", "proactive-preferences.md"] as const;
export type IdentityFile = (typeof IDENTITY_FILES)[number];
export interface IdentityVersion { directoryRevision: number; sha256: string | null; preferencesRevision?: number }
export interface IdentityDirectoryState { directory: string; directoryRevision: number }
export interface IdentityBackup { backupId: string; file: IdentityFile; createdAt: string; sha256: string; previouslyMissing: boolean; summary: string }
export interface IdentityRead { file: IdentityFile; content: string; exists: boolean; configured: boolean; version: IdentityVersion; lastBackup: IdentityBackup | null }
export interface IdentitySaved {
  file: IdentityFile; version: IdentityVersion; backupId: string | null; unchanged: boolean;
  metadata: { operation: "save" | "rollback"; summary: string; savedAt: string; restoredMissing: boolean };
}
export interface IdentityList { configured: boolean; directory: string; directoryRevision: number; files: Array<Omit<IdentityRead, "content" | "configured">> }
export interface IdentityWriteRequest { file: IdentityFile; expected: IdentityVersion; content: string; summary: string; dualSignConfirmed: true }
export interface IdentityRollbackRequest { file: IdentityFile; expected: IdentityVersion; backupId: string; summary: string; dualSignConfirmed: true }

// --- Built-in Dual-Bank Memory ---
export type MemoryBank = "private" | "shared";

// --- Kulo Runtime Settings & Model Registry ---
export type KuloLanguage = "zh-CN" | "en";
export const normalizeKuloLanguage = (value: unknown): KuloLanguage | undefined => (value === "zh-CN" || value === "en" ? value : undefined);

export const KULO_AVATAR_UPLOAD_RE = /^\/api\/uploads\/(att_[a-z0-9_]{6,48})$/;
export const KULO_AVATAR_PRESET_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const KULO_PICKER_CAT_IDS = ["sunglasses", "programmer", "headphones", "hat-scarf", "beanie"] as const;

/** Normalize only the offered choices. A saved hoodie or retired pose keeps its original ID. */
export function normalizeKuloPickerCatIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [...KULO_PICKER_CAT_IDS];
  const remaining = new Set<string>(KULO_PICKER_CAT_IDS);
  const picked: string[] = [];
  for (const raw of value) {
    const id = raw === "hoodie" ? "beanie" : raw;
    if (typeof id === "string" && remaining.delete(id)) picked.push(id);
  }
  return picked.length ? picked : [...KULO_PICKER_CAT_IDS];
}

export const MAX_KULO_CUSTOM_AVATARS = 8;
export const isKuloUploadedAvatarUrl = (value: unknown): value is string =>
  typeof value === "string" && KULO_AVATAR_UPLOAD_RE.test(value);
export const extractKuloAvatarUploadId = (value: unknown): string | undefined =>
  typeof value === "string" ? KULO_AVATAR_UPLOAD_RE.exec(value)?.[1] : undefined;

export interface KuloAvatarCatalogItem {
  id: string;
  style: string;
  labelZh: string;
  labelEn: string;
  url: string;
  sha256: string;
  bytes: number;
  width?: number;
  height?: number;
}

export interface KuloAvatarCatalogResponse {
  version: string;
  defaultUserAvatar: string;
  pickerCatIds: string[];
  legacyAliases: Record<string, string>;
  avatars: KuloAvatarCatalogItem[];
}

export interface PresentationConfig {
  agentName: string;
  workbenchName: string;
  language?: KuloLanguage;
  avatar?: string;
  customAvatars?: string[];
  userName?: string;
  userAvatar?: string;
  userCustomAvatars?: string[];
}
export type CompletedTaskDisplayHours = 1 | 3 | 6 | null;
export type HostActionPermission = "ask" | "always";

export interface ExecutorSlotsConfig {
  maxConcurrentWorkers: number; maxSubagentsPerTicket: number; paused: boolean; watchdogMinutes: number;
  completedTaskDisplayHours?: CompletedTaskDisplayHours; autoArchiveEnabled?: boolean; autoArchiveDays?: number;
  hostActionPermission?: HostActionPermission;
  executionTrustMode?: import("./tickets.js").ExecutionTrustMode;
}

export type ModelModality = "text" | "image" | "audio" | "video" | "pdf";
export const MODEL_PURPOSES = ["chat", "image", "tts", "asr", "live", "embedding", "rerank"] as const;
export type ModelPurpose = (typeof MODEL_PURPOSES)[number];
export const MODEL_PROTOCOL_ADAPTERS = [
  "openai-image", "gemini-image", "vertex-image", "custom-image",
  "openai-speech", "minimax-t2a", "gemini-tts", "fish-tts",
  "openai-asr", "openai-realtime", "gemini-live", "vertex-live", "minicpmo-realtime",
  "openai-embedding", "gemini-embedding", "vertex-embedding",
  "standard-rerank", "dashscope-rerank",
] as const;
export type ModelProtocolAdapter = (typeof MODEL_PROTOCOL_ADAPTERS)[number];

const IMAGE_MODEL_ID_PATTERN = /(?:^|\/)(?:gpt-image(?:-|$)|chatgpt-image(?:-|$)|dall-e(?:-|$)|imagen(?:[-.@]|$)|nano-banana(?:[-.@]|$)|gemini-(?:nano-banana(?:[-.@]|$)|[^/]*-image(?:[-.@]|$)))/i;
const LIVE_MODEL_ID_PATTERN = /(?:^|[/-])(?:gpt-realtime|gpt-4o-realtime|gpt-live|gemini-live|gemini-[^/]*-live|gemini-[^/]*-native-audio|minicpm-o(?:[-_]?5[._-]5|[^/]*-realtime))(?:[-.@]|$)/i;
const TTS_MODEL_ID_PATTERN = /(?:^|[/-])(?:tts-\d|gpt-4o[^/]*-tts|gpt-audio[^/]*-tts|gemini-[^/]*-tts|speech-\d[\d.]*|qwen\d*-tts|cosyvoice|fish-speech|s[23](?:\.\d+)?-pro(?:-free)?|kokoro)(?:[-.@]|$)/i;
const ASR_MODEL_ID_PATTERN = /(?:^|[/-])(?:whisper(?:[-.@]|$)|gpt-4o[^/]*-transcribe|sensevoice|paraformer|funasr|canary-qwen)(?:[-.@]|$)/i;
const RERANK_MODEL_ID_PATTERN = /(?:^|[/-])(?:rerank(?:er)?(?:[-.:@\d]|$)|bge-reranker|jina-reranker|qwen\d*-reranker|gte-rerank)/i;
const EMBEDDING_MODEL_ID_PATTERN = /(?:^|[/-])(?:text-embedding|gemini-embedding|embedding(?:[-.\d:]|$)|embed-|bge-(?:large|base|small|m3)(?:[-.:@]|$)|jina-embeddings?|nomic-embed|mxbai-embed|snowflake-arctic-embed|multilingual-e5|qwen\d*-embedding|gte-(?:large|base|small|multilingual)|voyage-(?:3|2|large|lite|multilingual|code|finance|law))/i;

export function inferModelPurpose(model: { id: string; purpose?: ModelPurpose; outputModalities?: readonly ModelModality[] }): ModelPurpose {
  if (model.purpose && (MODEL_PURPOSES as readonly string[]).includes(model.purpose)) return model.purpose;
  if (model.outputModalities?.includes("image") || IMAGE_MODEL_ID_PATTERN.test(model.id)) return "image";
  if (LIVE_MODEL_ID_PATTERN.test(model.id)) return "live";
  if (TTS_MODEL_ID_PATTERN.test(model.id)) return "tts";
  if (ASR_MODEL_ID_PATTERN.test(model.id)) return "asr";
  if (RERANK_MODEL_ID_PATTERN.test(model.id)) return "rerank";
  if (EMBEDDING_MODEL_ID_PATTERN.test(model.id)) return "embedding";
  return "chat";
}
export const isImageGenerationModel = (model: { id: string; purpose?: ModelPurpose; outputModalities?: readonly ModelModality[] }) => inferModelPurpose(model) === "image";
export const isConversationModel = (model: { id: string; purpose?: ModelPurpose; outputModalities?: readonly ModelModality[] }) => inferModelPurpose(model) === "chat";

export function defaultProtocolAdapterForModel(purpose: ModelPurpose, modelId: string, providerApi?: string, preset?: string): ModelProtocolAdapter | undefined {
  const lower = modelId.toLowerCase();
  const isVertex = preset === "google-vertex" || providerApi === "google-vertex";
  const isGoogle = preset === "google" || providerApi === "google-generative-ai";
  if (purpose === "image") return isVertex ? "vertex-image" : isGoogle || /(?:^|\/)(?:imagen|nano-banana|gemini-)/.test(lower) ? "gemini-image" : "openai-image";
  if (purpose === "tts") {
    if (preset === "fish-audio" || /(?:^|\/)(?:fish-speech|s[23](?:\.\d+)?-pro(?:-free)?)(?:$|-)/.test(lower)) return "fish-tts";
    if (preset === "minimax-cn" || preset === "minimax" || /(?:^|\/)speech-\d/.test(lower)) return "minimax-t2a";
    return isGoogle || /(?:^|\/)gemini-/.test(lower) ? "gemini-tts" : "openai-speech";
  }
  if (purpose === "asr") return "openai-asr";
  if (purpose === "live") {
    if (preset === "modelbest-cn" || preset === "modelbest" || /(?:^|[/-])minicpm-o(?:[-_\d]|$)/.test(lower)) return "minicpmo-realtime";
    return isVertex ? "vertex-live" : isGoogle || /(?:^|\/)gemini-/.test(lower) ? "gemini-live" : "openai-realtime";
  }
  if (purpose === "embedding") {
    return isVertex ? "vertex-embedding"
      : isGoogle || /(?:^|\/)(?:gemini-embedding|text-embedding-00\d|embedding-001)/.test(lower) ? "gemini-embedding" : "openai-embedding";
  }
  if (purpose === "rerank") {
    return preset === "alibaba-cn" || preset === "qwen-token-plan-cn" || /(?:^|\/)gte-rerank/.test(lower) ? "dashscope-rerank" : "standard-rerank";
  }
  return undefined;
}

const ADAPTER_DEFAULT_VOICES: Partial<Record<ModelProtocolAdapter, readonly string[]>> = {
  "minimax-t2a": ["male-qn-qingse", "female-shaonv", "male-qn-jingying", "female-yujie"],
  "fish-tts": ["default"],
  "openai-speech": ["marin", "alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"],
};
export function defaultVoicesForAdapter(adapter: ModelProtocolAdapter | undefined, modelId?: string): string[] {
  if (adapter === "openai-realtime" || adapter === "gemini-live" || adapter === "vertex-live" || adapter === "gemini-tts" || adapter === "minicpmo-realtime") {
    return liveVoiceCatalogForModel(adapter, modelId).map((v) => v.id);
  }
  return adapter ? [...(ADAPTER_DEFAULT_VOICES[adapter] ?? [])] : [];
}

export interface ThinkingLevelOption { id: string; label: string; value: string }
export interface ModelNativeTools { webSearch?: boolean }

export interface CustomModelConfig {
  id: string; purpose?: ModelPurpose; protocolAdapter?: ModelProtocolAdapter; voices?: string[];
  imageProfile?: import("./capabilities.js").ImageModelProfile;
  imageDefaults?: import("./capabilities.js").ImageGenerationParameters;
  customImageAdapter?: import("./capabilities.js").CustomImageAdapter;
  outputModalities?: ModelModality[]; name?: string; contextWindow?: number; maxTokens?: number;
  /** Provider input ceiling, independent of the user's selected contextWindow. */
  maxInputTokens?: number;
  reasoning?: boolean; thinkingEnabled?: boolean; vision?: boolean; modalities?: ModelModality[];
  thinkingLevelMap?: ThinkingLevelMapConfig; thinkingLevels?: ThinkingLevelOption[]; nativeTools?: ModelNativeTools;
}

export interface CustomProviderConfig {
  id: string; name: string; preset?: string; api: CustomProviderApi; baseUrl: string;
  authMode?: "api-key" | "none"; vertexProject?: string; vertexLocation?: string; models: CustomModelConfig[];
}

export interface CompactionConfig { enabled: boolean; reserveTokens: number; keepRecentTokens: number; backgroundTokens: number }
export interface MainBrainConfig {
  /** Present when the user selected one connected application on one device. */
  clientId?: string;
  provider: MainBrainProviderId; modelId: string; thinkingLevel: ThinkingEffort;
  posture?: MainBrainPosture; postureExplicit?: true;
}

/** A chat destination, without provider credentials or unrelated gateway configuration. */
export type TopicAssistant = Pick<ModelGatewayConfig, "mainBrain" | "defaultProvider" | "defaultModel" | "thinkingLevel">;
export interface TopicAssistantChange {
  assistant: TopicAssistant;
  expectedConversationId: number;
  expectedAssistantRevision: number;
}

export interface ModelGatewayConfig {
  baseUrl: string; apiMode: CustomProviderApi; vertexProject?: string; vertexLocation?: string;
  defaultProvider?: string; defaultModel: string; thinkingLevel: ThinkingEffort; mainBrain?: MainBrainConfig;
  contextWindow?: number; compaction?: CompactionConfig; customProviders?: CustomProviderConfig[];
  subscriptionModels?: Record<string, CustomModelConfig[]>; gatewayName?: string;
  gatewayModels?: CustomModelConfig[]; gatewayDisabled?: boolean; apiKey?: string;
}
export type PublicModelGatewayConfig = Omit<ModelGatewayConfig, "apiKey">;

export interface ModelProbeRequest {
  providerId?: string; api?: CustomProviderApi; baseUrl?: string; apiKey?: string;
  vertexProject?: string; vertexLocation?: string; apiMode?: CustomProviderApi; model?: string;
}
export type ModelMetadataSource = "provider-api" | "models.dev" | "pi-ai" | "litellm" | "default";
export interface DiscoverModelsRequest {
  providerId?: string; preset?: string; api: CustomProviderApi; baseUrl?: string; apiKey?: string;
  vertexProject?: string; vertexLocation?: string; refreshMetadata?: boolean;
}
export interface ResolveModelMetadataRequest {
  modelId: string; api: CustomProviderApi; providerId?: string; preset?: string; baseUrl?: string; refreshMetadata?: boolean;
}
export interface ResolveModelMetadataResponse { model: ProviderModelItem; allowedThinkingWireValues?: string[]; nativeSearchAllowed: boolean }

export interface ProviderModelItem {
  id: string; purpose?: ModelPurpose; protocolAdapter?: ModelProtocolAdapter; voices?: string[];
  imageProfile?: import("./capabilities.js").ImageModelProfile;
  imageDefaults?: import("./capabilities.js").ImageGenerationParameters;
  customImageAdapter?: import("./capabilities.js").CustomImageAdapter;
  outputModalities?: ModelModality[]; name: string; api?: string;
  reasoning: boolean; thinkingEnabled?: boolean; vision: boolean; modalities: ModelModality[];
  contextWindow: number; maxInputTokens?: number; maxTokens: number; supportedThinkingLevels: ThinkingEffort[];
  thinkingLevelMap?: ThinkingLevelMapConfig; thinkingLevels?: ThinkingLevelOption[];
  nativeTools?: ModelNativeTools; metadataSource?: ModelMetadataSource;
}

export interface DiscoverModelsResponse {
  ok: boolean; models: ProviderModelItem[]; latencyMs: number; error?: string;
  source?: "official-documentation"; sourceUrl?: string;
}

export interface ProviderCatalogItem {
  id: string; name: string; builtin: boolean; preset?: string; isGateway?: boolean; baseUrl?: string;
  api?: CustomProviderApi; vertexProject?: string; vertexLocation?: string;
  supportsApiKey: boolean; supportsOAuth: boolean; oauthProviderId?: string; oauthName?: string; oauthLoginLabel?: string; oauthAccountLabel?: string;
  authenticated: boolean; authType?: "api_key" | "oauth"; authSource?: string; supportsModelDiscovery?: boolean;
  modelCatalogSource?: "remote" | "configured" | "preset" | "official-documentation";
  configuredModels?: ProviderModelItem[]; models: ProviderModelItem[];
}

export interface ProviderOAuthOptions { create?: boolean; name?: string }
export interface OAuthPromptOptionView { id: string; label: string; description?: string }
export interface OAuthPromptView { id: string; type: "text" | "secret" | "select" | "manual_code"; message: string; placeholder?: string; options?: OAuthPromptOptionView[] }
export interface OAuthSessionView {
  sessionId: string; providerId: string; status: "pending" | "completed" | "failed" | "cancelled";
  authUrl?: string; instructions?: string;
  deviceCode?: { userCode: string; verificationUri: string; expiresInSeconds?: number };
  infoMessages: string[]; progressMessage?: string; prompt?: OAuthPromptView; error?: string;
}

export interface WorkerInspectEntrySummary { id: number; kind: "user" | "assistant" | "tool_result" | "compaction" | "other"; summary: string; createdAt?: number }
export interface WorkerInspectResult {
  ticketId: string; title: string; role: string; providerOverride?: string; modelOverride?: string;
  status: TicketStatus; runEpoch: number; phase?: import("./external-agents.js").WorkerExecutionPhase;
  touchedFiles?: string[]; truncated?: boolean; startedRunningAt?: number; runningDurationSec?: number;
  idleSec?: number; busy: boolean; turns?: number; streamingPreview?: string; thinkingPreview?: string;
  activeTools: Array<{ callId: string; name: string; status: string; outputTail?: string }>;
  runFailure?: { reason: string; detail?: string }; latestReport?: WorkerReportRecord;
  recentEntries: WorkerInspectEntrySummary[];
  external?: {
    kind: import("./external-agents.js").ExternalAgentKind; sessionId?: string; runId?: string;
    workspaceMode?: import("./external-agents.js").ExternalWorkspaceMode; stagedCwd?: string;
    uncertainReason?: import("./external-agents.js").ExternalAgentUncertainReason;
    permissions: import("./external-agents.js").ExternalAgentPermission[];
    contextUsage?: import("./external-agents.js").ExternalAgentContextUsage; activeSessionMode?: string;
  };
}

export interface ModelProbeResult {
  ok: boolean; latencyMs: number; baseUrl: string; model: string; availableModels: string[];
  title?: string; error?: string; rawDetail?: string; checkedAt: number;
}

export type SettingsBlockName = "presentation" | "executor" | "roles" | "model" | "identity";
export interface SettingsBlockEnvelope<T> { revision: number; value: T }
export interface SettingsHistoryItem { revision: number; block: SettingsBlockName; summary: string; savedAt: number }

export interface KuloSettingsView {
  globalRevision: number;
  externalClients?: Record<string, import("./external-agents.js").ExternalClientConnection>;
  blocks: {
    presentation: SettingsBlockEnvelope<PresentationConfig>;
    executor: SettingsBlockEnvelope<ExecutorSlotsConfig>;
    roles: SettingsBlockEnvelope<Record<string, RolePreset>>;
    model: SettingsBlockEnvelope<PublicModelGatewayConfig> & { hasApiKey: boolean };
    identity: SettingsBlockEnvelope<{ directory: string }> & { effectiveDirectory: string; directoryRevision: number };
  };
  history: SettingsHistoryItem[];
}
