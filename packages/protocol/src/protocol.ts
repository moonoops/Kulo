import type { ThreadProjectionFields } from "./thread-ledger.js";
import type {
  AgentExpressionState, ChatAttachment, ChatDisplayItem, ChatReplyReference, EnvNodeDescriptor,
  KuloSettingsView, LiveStreamState, MainSessionNotificationEvent, SlotSummary, TicketCardView,
  TicketClosureKind, TicketRecord, TopicActivity, TopicSummary, WorkspaceMention,
} from "./domain.js";
import type {
  ChatWork, ExecutionTrustMode, ProjectDirectoryGrant, ProjectDirectoryListing, ProjectEnvRequest, ProjectView,
  StagedWorkspacePrepareResult, SubagentCardView, TicketBoardDelta,
} from "./tickets.js";
import type { SettingsAssistantContext, SettingsAssistantDecision, SettingsAssistantSnapshot } from "./roles.js";
import type { UiCardSnapshot } from "./genui.js";
import type { CapabilitiesWorkspaceSnapshot, McpAppInlineMeta } from "./capabilities.js";
import type { ArtifactPreviewRequest, ArtifactPreviewResult } from "./artifact-preview.js";
import type {
  ComputerPreviewInputEvent, ComputerPreviewQuality, ComputerPreviewTarget, ComputerPreviewUpdate,
  ComputerProtectedOriginsConfig, ComputerUseRequest, ComputerUseResult, HostActionRequest, HostActionResult,
} from "./computer.js";
import type { IpFamily, PeerConnectionEndpoint } from "./devices.js";
import type { VoiceIceServer, VoiceTurnSettings, VoiceTurnSettingsInput } from "./voice-turn.js";
import type { EnvPublicProbeResult, EnvRelayStatusReport, HubPublicProbeRequest, HubRelayConfigDirective } from "./cluster.js";
import type {
  AssistantItemAction, AssistantItemView, ConnectorBatchAck, ConnectorCallRequest,
  ConnectorCallResult, ConnectorEventBatch, ConnectorSourceConfig, ConnectorSourceStatus,
} from "./assistant.js";

// --- Rich Message Content & Parts ---

export interface MediaTranscriptSegment { start: number; end?: number; text: string }
export interface MediaTranscript { text: string; segments?: MediaTranscriptSegment[]; status?: "ready" | "processing" | "failed"; error?: string }
export interface MediaCaptionTrack { url: string; label: string; language: string; assetId?: string }

export type MessagePart =
  | { partId: string; type: "markdown"; text: string }
  | { partId: string; type: "code"; code: string; language?: string; fileName?: string }
  | { partId: string; type: "device-invitation"; hubId: string; hubName: string }
  | { partId: string; type: "image" | "audio" | "video" | "file"; assetId: string; asset?: ChatAttachment; caption?: string; fallbackText?: string }
  | { partId: string; type: "ui"; cardId: string; fallbackText: string; card?: UiCardSnapshot }
  | { partId: string; type: "mcp-app"; mcpApp: McpAppInlineMeta; fallbackText: string };

export const attachmentMessagePart = (attachment: ChatAttachment, messageId: string | number): MessagePart => ({
  partId: `${messageId}:asset:${attachment.id}`, type: attachment.kind, assetId: attachment.id, asset: attachment,
});

export function getMessageParts(item: Pick<ChatDisplayItem, "id" | "role" | "text" | "attachments" | "parts">): MessagePart[] {
  if (item.parts) return item.parts;
  const text: MessagePart[] = item.text ? [{ partId: `${item.id}:text`, type: "markdown", text: item.text }] : [];
  const assets = (item.attachments ?? []).map((a) => attachmentMessagePart(a, item.id));
  return item.role === "user" ? [...assets, ...text] : [...text, ...assets];
}

/** Thinking and tool traces are execution history, even when the reader opts to display them. */
export function isUserFacingAssistantMessage(item: Pick<ChatDisplayItem, "role" | "text" | "attachments" | "parts">): boolean {
  if (item.role !== "assistant") return false;
  if (item.text.trim() || item.attachments?.length) return true;
  return !!item.parts?.some(p => p.type === "markdown" ? p.text.trim().length > 0 : p.type === "code" ? p.code.trim().length > 0 : true);
}

export function latestAssistantReply(messages: readonly ChatDisplayItem[]): ChatDisplayItem | undefined {
  let latest: ChatDisplayItem | undefined;
  for (const item of messages) {
    if ((!latest || item.id > latest.id) && isUserFacingAssistantMessage(item)) latest = item;
  }
  return latest;
}

export const TOPIC_ACTIVITY_MESSAGE_ATS_LIMIT = 100;

export function recentAssistantMessageAts(
  messages: readonly Pick<ChatDisplayItem, "role" | "text" | "attachments" | "parts" | "createdAt" | "delivery">[],
  limit = TOPIC_ACTIVITY_MESSAGE_ATS_LIMIT,
): number[] {
  const times: number[] = [];
  for (const item of messages) {
    if (item.delivery || !isUserFacingAssistantMessage(item)) continue;
    if (typeof item.createdAt === "number" && Number.isSafeInteger(item.createdAt) && item.createdAt > 0) {
      times.push(item.createdAt);
    }
  }
  if (times.length <= 1) return times;
  times.sort((a, b) => a - b);
  return times.length > limit ? times.slice(-limit) : times;
}

export function messagePartFallback(part: MessagePart): string {
  switch (part.type) {
    case "markdown": return part.text;
    case "code": return `\`\`\`${part.language ?? ""}\n${part.code}\n\`\`\``;
    case "ui":
    case "mcp-app": return part.fallbackText;
    case "device-invitation": return `邀请设备加入 ${part.hubName}`;
    default: return part.fallbackText || part.caption || part.asset?.name || `[${part.type}]`;
  }
}

// --- Voice Settings & Live Call Wire Types ---

export type VoiceTtsProvider = "minimax-cn" | "minimax-global" | "gemini" | "openai" | "fish-audio";
export type VoiceLiveProvider = "openai" | "gemini" | "vertex" | "minicpmo";
const GOOGLE_LIVE_VIDEO_MODEL_RE = /^(?:gemini-(?:3\.8|(?:[4-9]|[1-9]\d)(?:\.\d+)?)-live|gemini-live-(?:1(?:\.\d+)?|2\.5(?:\.\d+)?|(?:[3-9]|[1-9]\d)(?:\.\d+)?|duplex-\d+(?:\.\d+)?)|gemini-2\.5-flash-(?:live|native-audio))/i;
const GOOGLE_LIVE_AUDIO_ONLY_RE = /(?:^|-)(?:live-)?translate(?:$|-)|transcribe/i;
const GOOGLE_LIVE_DUPLEX_MODEL_RE = /^gemini-live-duplex-\d+(?:\.\d+)?(?:$|-)/i;
const stripGoogleLiveModelPrefix = (modelId?: string) =>
  (modelId ?? "").trim().replace(/^(?:projects\/[^/]+\/locations\/[^/]+\/)?(?:publishers\/google\/models\/|models\/|google\/)/i, "");
export const isGoogleLiveDuplexModel = (modelId?: string) =>
  GOOGLE_LIVE_DUPLEX_MODEL_RE.test(stripGoogleLiveModelPrefix(modelId));
export const isGoogleLiveVideoModel = (modelId?: string) => {
  const clean = stripGoogleLiveModelPrefix(modelId);
  return Boolean(clean) && GOOGLE_LIVE_VIDEO_MODEL_RE.test(clean) && !GOOGLE_LIVE_AUDIO_ONLY_RE.test(clean);
};
export const supportsWebRtcLiveVideo = (cfg: { provider?: string; modelId: string }) =>
  cfg.provider === "openai" && cfg.modelId === "gpt-live-1.2";
export const supportsWsLiveVideo = (cfg: { provider?: string; modelId?: string }) =>
  cfg.provider === "minicpmo"
  || ((cfg.provider === "gemini" || cfg.provider === "vertex") && isGoogleLiveVideoModel(cfg.modelId));
export const supportsLiveVideo = (cfg: { provider?: string; modelId: string }) =>
  supportsWebRtcLiveVideo(cfg) || supportsWsLiveVideo(cfg);
export type VoiceSpeed = "slow" | "normal" | "fast";
export type VoiceAsrStatus = "unprepared" | "preparing" | "ready" | "error";
export type VoiceAsrSource = "local" | "provider";
export type VoiceCallState = "connecting" | "listening" | "speaking" | "working" | "reconnecting" | "ended";

export interface VoiceSnapshot {
  revision: number;
  asr: { enabled: boolean; source?: VoiceAsrSource; providerId?: string; modelId?: string; hasCredential?: boolean; status: VoiceAsrStatus; progress?: number; error?: string };
  tts: { enabled: boolean; provider?: VoiceTtsProvider; providerId?: string; modelId: string; voice: string; speed: VoiceSpeed; hasCredential: boolean };
  call: {
    enabled: boolean; provider?: VoiceLiveProvider; providerId?: string; modelId: string; voice: string;
    autoAttachFrame?: boolean; hasCredential: boolean; webrtc?: true; video?: true;
    status: "unverified" | "ready" | "error"; lastCheckedAt?: number; error?: string;
    turn?: VoiceTurnSettings;
  };
}

export interface VoiceSettingsInput {
  expectedRevision: number;
  asr?: { enabled: boolean; source?: VoiceAsrSource; providerId?: string; modelId?: string };
  tts?: { enabled: boolean; provider?: VoiceTtsProvider; providerId?: string; modelId: string; voice: string; speed: VoiceSpeed; apiKey?: string };
  call?: {
    enabled: boolean; provider?: VoiceLiveProvider; providerId?: string; modelId: string; voice: string;
    autoAttachFrame?: boolean; apiKey?: string;
    turn?: VoiceTurnSettingsInput | null;
  };
}

export type VoiceCallUsage = { seconds: number; estimatedUsd: number };
export type VoiceUiContext = {
  platform: "web" | "desktop" | "ios" | "android";
  page: "chat" | "project" | "tasks" | "settings" | "models" | "home" | "other";
  model?: string; client?: string; task?: string;
};
/** Ranges on one call's outbound PCM timeline. A device callback cannot confirm words or consent. */
export type VoicePlaybackReport = {
  outputMs: number; renderedMs: number; rangesMs: Array<[number, number]>; truncated?: true;
};
export type VoiceCallEvent =
  | { type: "state"; state: VoiceCallState }
  | { type: "webrtc.answer"; sdp: string }
  | { type: "heartbeat" }
  | { type: "frame.request"; id: string; text: string; source: "camera" | "screen"; expiresInMs: number; autoSend?: boolean }
  | { type: "frame.closed"; id: string }
  | { type: "watch"; goal: string; id?: string }
  | { type: "standby"; active: boolean }
  | ({ type: "usage" } & VoiceCallUsage)
  | { type: "notice"; message: string }
  | { type: "audio"; data: string; sampleRate: number; playbackId?: string }
  | { type: "interrupted" }
  | { type: "transcript"; role: "user" | "assistant"; text: string; final: boolean; id?: string; incomplete?: boolean }
  | { type: "error"; message: string; code?: string };

export interface VoiceCallTranscriptTurn extends VoiceCallMember { id?: string; role: "user" | "assistant"; text: string; createdAt?: number; incomplete?: boolean }
export interface VoiceCallTargets {
  topicId: string; kind: "group" | "direct"; revision: number;
  members: { id: string; name: string; avatar?: string }[];
}
/** Required together for group calls. Direct calls retain their fixed recipient. */
export interface VoiceCallTargetSelection { targetAgentId?: string; expectedWorkspaceRevision?: number }
/** Snapshot at call creation. Legacy calls have no attributed member. */
export interface VoiceCallMember { targetAgentId?: string; targetAgentName?: string }
export interface VoiceCallSummaryView extends VoiceCallMember {
  callId: string; durationMs: number; turnCount: number; delegatedTicketIds: string[];
  /** A confirmed note or request without a transcribed turn or ticket. */
  hasActivity?: true;
  startedAt?: number; endedAt?: number; turns?: VoiceCallTranscriptTurn[];
  video?: true; brief?: string; usage?: VoiceCallUsage; resumed?: true;
  callIds?: string[]; callGroupId?: string; segmentCount?: number;
}
export interface VoiceCallCreateRequest extends VoiceCallTargetSelection {
  topicId: string; projectId?: string; clientId: string; commandId: string;
  webrtc?: boolean; video?: boolean; resumeCallId?: string; callGroupId?: string;
  audioCodecs?: import("./voice-binary.js").VoiceAudioCodec[];
}
export const VOICE_EDGE_TLS_SNI = "voice-edge.kulo.internal" as const;

export interface VoiceCallEdgeTarget {
  origin: string;
  spkiSHA256: string;
  wsPath: string;
  token: string;
  connectTimeoutMs: number;
  nodeId: string;
  nodeName: string;
  sniHost?: string;
}

export interface VoiceCallSession extends VoiceCallMember {
  topicId?: string;
  id: string; wsPath: string; inputSampleRate: number; outputSampleRate: number;
  transport?: "webrtc"; videoTransport?: "webrtc" | "frames"; liveTools?: true; callGroupId?: string;
  audioCodec?: import("./voice-binary.js").VoiceAudioCodec;
  iceServers?: VoiceIceServer[];
  edge?: VoiceCallEdgeTarget;
}

// --- Client <-> Hub WebSocket Protocol (/ws/client) ---

export type ClientPresenceState = "foreground" | "background";
export type ClientPresenceMessage = { type: "client.presence"; state: ClientPresenceState; activeTopicId?: string; seq?: number; requestId?: string };

export type ClientToHubMessage =
  | { type: "settings.assistant.subscribe"; context: SettingsAssistantContext; requestId?: string }
  | { type: "settings.assistant.context"; context: SettingsAssistantContext; requestId?: string }
  | { type: "settings.assistant.send"; content: string; context: SettingsAssistantContext; attachments?: ChatAttachment[]; expectedTopicId?: string | null; requestId?: string }
  | { type: "settings.assistant.abort"; expectedTopicId?: string | null; requestId?: string }
  | { type: "settings.assistant.new"; expectedTopicId: string | null; requestId?: string }
  | { type: "settings.assistant.select"; topicId: string; expectedTopicId: string | null; requestId?: string }
  | { type: "settings.assistant.delete"; topicId: string; expectedTopicId: string | null; requestId?: string }
  | { type: "settings.assistant.action"; actionId: string; decision: SettingsAssistantDecision; clientId: string; error?: string; expectedTopicId?: string | null; requestId?: string }
  | { type: "topic.select"; topicId: string; selectionVersion?: number; requestId?: string }
  | { type: "topic.read"; topicId: string; readAt: number; requestId?: string }
  | { type: "chat.send"; content: string; seenSpeechIds?: number[]; replyTo?: ChatReplyReference; attachments?: ChatAttachment[]; topicId?: string; expectedConversationId?: number; expectedAssistantRevision?: number; workspaceMentions?: WorkspaceMention[]; expectedWorkspaceRevision?: number; requestId?: string; whenBusy?: "steer" | "followUp"; targetDeviceId?: string; originDeviceId?: string }
  | { type: "chat.abort"; topicId?: string; expectedConversationId?: number; expectedWorkspaceTurnId?: string; requestId?: string; originDeviceId?: string }
  | { type: "chat.retry"; topicId?: string; expectedConversationId?: number; expectedWorkspaceTurnId?: string; requestId?: string;
      retryOf?: { sourceMessageId: number; failureTaskId: number } }
  | { type: "ticket.steer"; ticketId: string; text: string; replyTo?: ChatReplyReference; attachments?: ChatAttachment[]; decisionOptionId?: string; commandId?: string; originDeviceId?: string }
  | { type: "ticket.retry"; ticketId: string; commandId?: string }
  | { type: "ticket.stop"; ticketId: string; reason?: string; commandId?: string; chatWork?: ChatWork; originDeviceId?: string }
  | { type: "ticket.close"; ticketId: string; kind: TicketClosureKind; reason: string; replacementTicketId?: string; commandId?: string }
  | { type: "schedule.stop"; ticketId: string; commandId?: string }
  | { type: "schedule.delete"; ticketId: string; commandId?: string }
  | { type: "ticket.inspect"; ticketId: string; requestId?: string; reviewKey?: string }
  | { type: "assistant.item_action"; itemId: string; expectedRevision: number; action: AssistantItemAction; commandId?: string; requestId?: string;
      expected?: { actionRevision: number; payloadHash: string } }
  | { type: "client.ping"; requestId?: string }
  | ClientPresenceMessage
  | { type: "state.sync"; requestId?: string };

export type ClientWsActionType = ClientToHubMessage["type"];
export const CLIENT_HTTP_COMMAND_TYPES = [
  "state.sync", "chat.send", "chat.abort", "ticket.steer", "ticket.close", "ticket.stop", "topic.select", "client.presence",
] as const satisfies readonly ClientWsActionType[];
export type ClientHttpCommand = Extract<ClientToHubMessage, { type: Exclude<typeof CLIENT_HTTP_COMMAND_TYPES[number], "ticket.stop"> }>
  | (Extract<ClientToHubMessage, { type: "ticket.stop" }> & { chatWork: ChatWork });

/** Delivered only to the paired Android principal. Never include user or tool text. */
export interface LiveTaskProjection {
  taskRef: string; runEpoch: number; revision: number;
  phase: "running" | "waiting" | "approval" | "finished" | "failed";
  progress?: number; privacy: "public_status" | "restricted"; expiresAt: number; approvalRef?: string;
}

export type HubToClientMessage =
  | { type: "quiet_hours_changed"; quietHours: import("./quiet-hours.js").EffectiveQuietHours }
  | { type: "hub.live_task"; task: LiveTaskProjection }
  | { type: "hub.capabilities"; snapshot: CapabilitiesWorkspaceSnapshot }
  | { type: "hub.voice"; snapshot: VoiceSnapshot }
  | { type: "hub.device_ssh_job"; job: import("./devices.js").DeviceSshOnboardingJob }
  | { type: "hub.ui_card"; card: UiCardSnapshot }
  | { type: "hub.settings_assistant"; snapshot: SettingsAssistantSnapshot; requestId?: string }
  | (ThreadProjectionFields & {
      type: "hub.snapshot"; deliveryIdentity?: { hubId: string; principalId: string; generation?: string };
      supportsPing?: boolean; supportsPresence?: boolean; capabilities?: string[]; selectionVersion?: number;
      activeTopicId: string; activeConversationId?: number; topics: TopicSummary[]; messages: ChatDisplayItem[];
      topicReadAt?: Record<string, number>; topicActivities?: Record<string, TopicActivity>; historyBefore?: number;
      live: LiveStreamState; tickets: TicketCardView[]; ticketRevision?: number;
      assistantItems?: AssistantItemView[]; assistantRevision?: number; slots: SlotSummary;
      envs: EnvNodeDescriptor[]; projects?: ProjectView[]; expression?: AgentExpressionState | null;
      settings?: KuloSettingsView; cluster?: import("./cluster.js").ClusterClientSummary;
    })
  | { type: "hub.topics"; topics: TopicSummary[] }
  | { type: "hub.projects"; projects: ProjectView[] }
  | { type: "hub.topic_activity"; topicId: string; conversationId?: number; activity: TopicActivity }
  | { type: "hub.notification"; event: MainSessionNotificationEvent }
  | { type: "hub.push_config_updated"; updatedAt?: number; pushRelayEnabled?: boolean; directReady?: boolean }
  | { type: "hub.cloud_p2p_updated"; enabled: boolean; signalOrigin?: string; hubGrantReady: boolean; roomId?: string; roomEpoch?: number; updatedAt?: number }
  | { type: "hub.personal_bots_updated"; accountId?: string; updatedAt: number }
  | { type: "hub.read_cursors"; topicReadAt: Record<string, number> }
  | (ThreadProjectionFields & { type: "hub.live"; topicId?: string; conversationId?: number; selectionVersion?: number; live: LiveStreamState })
  | (ThreadProjectionFields & { type: "hub.messages"; topicId?: string; conversationId?: number; selectionVersion?: number; messages: ChatDisplayItem[]; historyBefore?: number })
  | { type: "hub.tickets"; tickets: TicketCardView[]; slots: SlotSummary }
  | ({ type: "hub.ticket_delta" } & TicketBoardDelta)
  | { type: "hub.assistant_items"; assistantRevision: number; items: AssistantItemView[] }
  | { type: "hub.envs"; envs: EnvNodeDescriptor[] }
  | { type: "hub.expression"; expression: AgentExpressionState | null }
  | { type: "hub.settings"; settings: KuloSettingsView }
  | { type: "hub.builtin_memory"; state: import("./memory-and-recovery.js").BuiltinMemoryStateView }
  | { type: "hub.ticket_detail"; ticket: TicketRecord; transcript: ChatDisplayItem[]; live: LiveStreamState; subagents?: SubagentCardView[]; resultReview?: TicketCardView["resultReview"] }
  | { type: "hub.ticket_telemetry"; ticketId: string; runEpoch: number; sessionId?: string; contextUsage?: import("./external-agents.js").ExternalAgentContextUsage; activeSessionMode?: string }
  | { type: "hub.ack"; action: ClientWsActionType; requestId?: string; commandId?: string; topicId?: string; conversationId?: number; ticketId?: string; itemId?: string; deduplicated?: boolean; submissionId?: number; delivery?: "queued" | "accepted" }
  | { type: "hub.error"; message: string; code?: string; status?: number; retryable?: boolean; action?: ClientWsActionType; requestId?: string; commandId?: string; topicId?: string; conversationId?: number; ticketId?: string };

export interface ClientHttpCommandSuccess {
  ok: true; ack: Extract<HubToClientMessage, { type: "hub.ack" }>;
  snapshot?: Extract<HubToClientMessage, { type: "hub.snapshot" }>;
  events: Array<Extract<HubToClientMessage, { type: "hub.snapshot" | "hub.ack" }>>;
}
export type ClientHttpError = Partial<Extract<HubToClientMessage, { type: "hub.error" }>> & { error: string; code: string; message: string; retryable: boolean };
export type ClientTicketBoardResponse = Omit<Extract<HubToClientMessage, { type: "hub.tickets" }>, "type"> & { ticketRevision: number };

// --- Env Daemon Agent <-> Hub Reverse-Tunnel Protocol (/ws/env) ---

export const STREAM_RESUME_CAPABILITY = "stream-resume-v1" as const;
export const PUBLIC_RELAY_CAPABILITY = "public-relay-v1" as const;
export const PUBLIC_VOICE_EDGE_CAPABILITY = "public-voice-edge-v1" as const;
export const REMOTE_UPDATE_CAPABILITY = "remote-update-v1" as const;
export const STREAM_RESUME_GRACE_MS = 20_000;
export const STREAM_UNACKED_MAX_BYTES = 8 * 1024 * 1024;
export const DEVICE_UNACKED_MAX_BYTES = 32 * 1024 * 1024;

export interface StreamResumeState { streamId: number; rxSeq: number }

export type VoiceEdgeCommand =
  | { kind: "task_result"; delegationId: string; text: string; final?: boolean; silent?: boolean }
  | { kind: "notification"; text: string; speak?: boolean }
  | { kind: "context"; text: string }
  | { kind: "client_event"; event: VoiceCallEvent }
  | { kind: "watch"; goal: string; id?: string };

export type VoiceEdgeControlEvent =
  | { kind: "client_connected"; ipFamily?: IpFamily }
  | { kind: "state"; state: VoiceCallState }
  | { kind: "transcript"; role: "user" | "assistant"; text: string; final: boolean; id?: string; incomplete?: boolean }
  | { kind: "usage"; seconds: number; estimatedUsd: number }
  | { kind: "standby"; active: boolean }
  | { kind: "delegation"; id: string; text: string; delivery?: "voice" | "chat" | "internal"; viewEpoch?: number }
  | { kind: "client_input"; payload: Record<string, unknown> }
  | { kind: "playback"; report: VoicePlaybackReport }
  | { kind: "notice"; message: string }
  | { kind: "error"; message: string; code?: string };

export interface HubVoiceEdgeOpenMessage {
  type: "hub.voice_edge.open";
  callId: string;
  edgeToken: string;
  provider: Exclude<VoiceLiveProvider, "minicpmo">;
  modelId: string;
  voice: string;
  apiKey: string;
  baseUrl?: string;
  vertexProject?: string;
  vertexLocation?: string;
  instructions: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  audioCodec: import("./voice-binary.js").VoiceAudioCodec;
  inputSampleRate: number;
  outputSampleRate: number;
  videoTransport?: "frames";
  liveMode?: "voice" | "video";
  speechEagerness?: "low" | "medium" | "high";
  autoAttachFrame?: boolean;
  connectTimeoutMs: number;
}

export interface HubVoiceEdgeCommandMessage {
  type: "hub.voice_edge.command";
  callId: string;
  command: VoiceEdgeCommand;
}

export interface HubVoiceEdgeCloseMessage {
  type: "hub.voice_edge.close";
  callId: string;
  reason?: string;
}

export interface EnvVoiceEdgeReadyMessage {
  type: "env.voice_edge.ready";
  callId: string;
  ok: boolean;
  spkiSHA256?: string;
  listenPort?: number;
  error?: string;
}

export interface EnvVoiceEdgeEventMessage {
  type: "env.voice_edge.event";
  callId: string;
  event: VoiceEdgeControlEvent;
}

export interface EnvVoiceEdgeClosedMessage {
  type: "env.voice_edge.closed";
  callId: string;
  reason?: string;
  playback?: VoicePlaybackReport;
}

export type EnvToHubControlMessage =
  | ({ type: "env.relay_status" } & EnvRelayStatusReport)
  | ({ type: "env.public_probe_result" } & EnvPublicProbeResult)
  | EnvVoiceEdgeReadyMessage
  | EnvVoiceEdgeEventMessage
  | EnvVoiceEdgeClosedMessage
  | { type: "env.external_agent_result"; requestId: string; result?: import("./external-agents.js").ExternalAgentResponse; error?: string;
      firstResponseMs?: number; modelTimeout?: import("./external-agents.js").ExternalModelTimeout }
  | { type: "env.external_agent_stream_delta"; delta: import("./external-agents.js").ExternalAgentStreamDelta }
  | { type: "env.external_agent_tool_request"; requestId: string; callId?: string; scopeKind?: import("./external-agents.js").ExternalAgentToolScopeKind; runId: string; taskId: string; runEpoch: number; cwd: string; allowSubagents: boolean; conversationId?: number; turnToken?: string; inlineTextBytes?: number; name: string; args: Record<string, unknown> }
  | { type: "env.computer_preview"; subscriptionId: string; update: ComputerPreviewUpdate }
  | { type: "env.android_status"; status: import("./android-validation.js").AndroidEnvStatus }
  | { type: "env.android_result"; requestId: string; result: import("./android-validation.js").AndroidResult }
  | { type: "env.android_control_result"; requestId: string; result: import("./android-validation.js").AndroidControlResult }
  | { type: "env.connector_status"; status: ConnectorSourceStatus }
  | { type: "env.connector_events"; batch: ConnectorEventBatch }
  | { type: "env.connector_call_result"; requestId: string; result: ConnectorCallResult }
  | { type: "env.artifact_preview_result"; requestId: string; result?: ArtifactPreviewResult; error?: string }
  | { type: "env.computer_result"; requestId: string; result?: ComputerUseResult; error?: string }
  | { type: "env.host_action_result"; requestId: string; result?: HostActionResult; error?: string }
  | {
      type: "env.project_result"; requestId: string;
      result?: import("./tickets.js").WorkspaceCheckpointResult | ProjectDirectoryListing | ProjectDirectoryGrant | { cleanupPending: boolean } | StagedWorkspacePrepareResult
        | import("./external-agents.js").StagedWorkspaceDiffDetail | import("./external-agents.js").StagedWorkspaceApplyResult | { discarded: boolean };
      error?: string; errorCode?: string;
    }
  | {
      type: "env.register"; envId: string; name: string; rootDir: string; platform: string; arch: string;
      executionKind?: "pi-env" | "native-device"; connectionLease?: string; capabilities: string[]; token?: string;
      info?: import("./devices.js").DeviceSystemInfo; hubInstanceId?: string; activeStreams?: StreamResumeState[];
      listenPort?: number; publicIps?: string[]; mobileSpkiSHA256?: string; clusterEpoch?: number;
      standbyPublicKey?: string; identityPublicKey?: string;
      kuloVersion?: string; updateMode?: import("./release-updates.js").DeviceUpdateMode;
      headlessReceipt?: import("./release-updates.js").HeadlessReleaseReceipt;
      macInventoryHash?: string;
    }
  | { type: "env.remote_update_result"; requestId: string; result: import("./release-updates.js").RemoteDeviceUpdateResult }
  | { type: "env.remote_update_status"; status: import("./release-updates.js").RemoteDeviceUpdateStatusReport }
  | { type: "env.sync_status"; status: import("./cluster.js").ClusterSyncStatus }
  | { type: "env.stream_ready"; streamId: number }
  | { type: "env.stream_ack"; streamId: number; rxSeq: number }
  | { type: "env.stream_closed"; streamId: number; code?: number | null; error?: string }
  | { type: "env.pong"; ts: number };

export type HubToEnvControlMessage =
  | ({ type: "hub.relay_config" } & HubRelayConfigDirective)
  | ({ type: "hub.public_probe" } & HubPublicProbeRequest)
  | HubVoiceEdgeOpenMessage
  | HubVoiceEdgeCommandMessage
  | HubVoiceEdgeCloseMessage
  | { type: "hub.external_agent_request"; requestId: string; request: import("./external-agents.js").ExternalAgentRequest }
  | { type: "hub.model_completion_cancel"; requestId: string }
  | { type: "hub.external_agent_tool_result"; requestId: string; scopeKind?: import("./external-agents.js").ExternalAgentToolScopeKind; runId: string; taskId: string; runEpoch: number; conversationId?: number; turnToken?: string; result?: unknown; error?: string }
  | { type: "hub.computer_preview_subscribe"; subscriptionId: string; target: ComputerPreviewTarget; quality?: ComputerPreviewQuality }
  | { type: "hub.computer_preview_quality"; subscriptionId: string; quality: ComputerPreviewQuality }
  | { type: "hub.computer_preview_unsubscribe"; subscriptionId: string }
  | { type: "hub.computer_preview_input"; target: ComputerPreviewTarget; event: ComputerPreviewInputEvent }
  | { type: "hub.computer_protected_origins"; config: ComputerProtectedOriginsConfig }
  | { type: "hub.android_request"; requestId: string; budgetMs: number; request: import("./android-validation.js").AndroidRequest }
  | { type: "hub.android_cancel"; requestId: string; request: import("./android-validation.js").AndroidCancel }
  | { type: "hub.connector_ack"; ack: ConnectorBatchAck }
  | { type: "hub.connector_config"; config: ConnectorSourceConfig }
  | { type: "hub.connector_cancel"; requestId: string }
  | { type: "hub.connector_call"; requestId: string; request: ConnectorCallRequest }
  | { type: "hub.artifact_preview_request"; requestId: string; request: ArtifactPreviewRequest }
  | { type: "hub.artifact_preview_cancel"; requestId: string }
  | { type: "hub.computer_request"; requestId: string; request: ComputerUseRequest }
  | { type: "hub.computer_cancel"; requestId: string }
  | { type: "hub.host_action_request"; requestId: string; request: HostActionRequest }
  | { type: "hub.host_action_cancel"; requestId: string }
  | { type: "hub.project_request"; requestId: string; request: ProjectEnvRequest }
  | {
      type: "hub.registered"; envId: string; hubId?: string; hubSpkiSHA256?: string; hubEndpoints?: PeerConnectionEndpoint[];
      relayConfig?: HubRelayConfigDirective; connectorsSupported?: boolean; hubInstanceId?: string;
      streamResumeSupported?: boolean; resumedStreams?: StreamResumeState[]; closeStreams?: number[];
      cluster?: import("./cluster.js").ClusterTopology; standby?: { enabled: boolean; syncToken: string };
      executionTrustMode?: ExecutionTrustMode; executionTrustModeRevision?: number;
      protectedOrigins?: ComputerProtectedOriginsConfig;
    }
  | { type: "hub.execution_trust_mode"; mode: ExecutionTrustMode; revision?: number }
  | { type: "hub.cluster_topology"; topology: import("./cluster.js").ClusterTopology; standby?: { enabled: boolean; syncToken: string } }
  | { type: "hub.sync_available"; notice: import("./cluster.js").ClusterSyncAvailableNotification }
  | { type: "hub.standby_wipe"; reason: string }
  | { type: "hub.cluster_handover"; directive: import("./cluster.js").ClusterHandoverDirective }
  | { type: "hub.remote_update_request"; requestId: string; request: import("./release-updates.js").RemoteDeviceUpdateRequest }
  | {
      type: "hub.open_stream"; streamId: number; daemonToken: string; projectId?: string; grantRevision?: number;
      stagedTaskId?: string; readOnly?: boolean; workspaceDir?: string; scratchDir?: string; protectedPaths?: string[];
      network?: { localConnectPorts?: number[]; localListenPorts?: number[]; offline?: boolean };
      executionMode?: ExecutionTrustMode; executionKey?: string;
    }
  | { type: "hub.stream_ack"; streamId: number; rxSeq: number }
  | { type: "hub.close_stream"; streamId: number }
  | { type: "hub.ping"; ts: number };

export function encodeStreamChunk(streamId: number, chunk: Uint8Array): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(streamId >>> 0, 0);
  return Buffer.concat([header, chunk]);
}

export function decodeStreamChunk(raw: Buffer | Uint8Array): { streamId: number; payload: Buffer } {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.byteLength < 4) throw new Error(`Invalid binary stream frame length: ${buf.byteLength}`);
  return { streamId: buf.readUInt32BE(0), payload: buf.subarray(4) };
}

export function encodeSequencedStreamChunk(streamId: number, seq: number, chunk: Uint8Array): Buffer {
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(streamId >>> 0, 0);
  header.writeUInt32BE(seq >>> 0, 4);
  return Buffer.concat([header, chunk]);
}

export function decodeSequencedStreamChunk(raw: Buffer | Uint8Array): { streamId: number; seq: number; payload: Buffer } {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.byteLength < 8) throw new Error(`Invalid sequenced binary stream frame length: ${buf.byteLength}`);
  return { streamId: buf.readUInt32BE(0), seq: buf.readUInt32BE(4), payload: buf.subarray(8) };
}
