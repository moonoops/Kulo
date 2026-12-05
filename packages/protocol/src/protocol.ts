import type {
  AgentExpressionState,
  ChatAttachment,
  ChatDisplayItem,
  ChatReplyReference,
  EnvNodeDescriptor,
  LiveStreamState,
  KuloSettingsView,
  MainSessionNotificationEvent,
  SlotSummary,
  TicketCardView,
  TicketClosureKind,
  TicketRecord,
  TopicSummary,
  TopicActivity,
} from "./domain.js";
import type { TicketBoardDelta } from "./ticket-board.js";
import type { SettingsAssistantContext, SettingsAssistantDecision, SettingsAssistantSnapshot } from "./settings-assistant.js";
import type { UiCardSnapshot } from "./genui.js";
import type { ProjectView, ProjectEnvRequest, ProjectDirectoryListing, ProjectDirectoryGrant, StagedWorkspacePrepareResult } from "./projects.js";
import type { BrowserRequest, BrowserResult, CapabilitiesWorkspaceSnapshot } from "./capabilities.js";
import type { VoiceSnapshot } from "./voice.js";
import type { ComputerUseRequest, ComputerUseResult } from "./computer-use.js";
import type { ComputerPreviewInputEvent, ComputerPreviewTarget, ComputerPreviewUpdate } from "./computer-preview.js";
import type { HostActionRequest, HostActionResult } from "./host-actions.js";
import type { PeerConnectionEndpoint } from "./public-address.js";
import type { EnvPublicProbeResult, EnvRelayStatusReport, HubPublicProbeRequest, HubRelayConfigDirective } from "./relay-protocol.js";
import type {
  AssistantItemAction,
  AssistantItemView,
  ConnectorBatchAck,
  ConnectorCallRequest,
  ConnectorCallResult,
  ConnectorEventBatch,
  ConnectorSourceConfig,
  ConnectorSourceStatus,
} from "./assistant.js";

// ============================================================================
// Client <-> Hub WebSocket Protocol (/ws/client)
// ============================================================================

export type ClientPresenceState = "foreground" | "background";

export type ClientPresenceMessage = {
  type: "client.presence";
  state: ClientPresenceState;
  activeTopicId?: string;
  seq?: number;
  requestId?: string;
};

export type ClientToHubMessage =
  | { type: "settings.assistant.subscribe"; context: SettingsAssistantContext; requestId?: string }
  | { type: "settings.assistant.context"; context: SettingsAssistantContext; requestId?: string }
  | { type: "settings.assistant.send"; content: string; context: SettingsAssistantContext; attachments?: ChatAttachment[]; expectedTopicId?: string | null; requestId?: string }
  | { type: "settings.assistant.abort"; expectedTopicId?: string | null; requestId?: string }
  | { type: "settings.assistant.new"; expectedTopicId: string | null; requestId?: string }
  | { type: "settings.assistant.select"; topicId: string; expectedTopicId: string | null; requestId?: string }
  | { type: "settings.assistant.delete"; topicId: string; expectedTopicId: string | null; requestId?: string }
  | { type: "settings.assistant.action"; actionId: string; decision: SettingsAssistantDecision; clientId: string; error?: string; expectedTopicId?: string | null; requestId?: string }
  | {
      type: "topic.select";
      topicId: string;
      selectionVersion?: number;
      requestId?: string;
    }
  | {
      type: "chat.send";
      content: string;
      replyTo?: ChatReplyReference;
      attachments?: ChatAttachment[];
      topicId?: string;
      expectedConversationId?: number;
      requestId?: string;
      whenBusy?: "steer" | "followUp";
      targetDeviceId?: string;
      originDeviceId?: string;
    }
  | {
      type: "chat.abort";
      topicId?: string;
      expectedConversationId?: number;
      requestId?: string;
      originDeviceId?: string;
    }
  | {
      type: "chat.retry";
      topicId?: string;
      expectedConversationId?: number;
      requestId?: string;
    }
  | {
      type: "ticket.steer";
      ticketId: string;
      text: string;
      replyTo?: ChatReplyReference;
      attachments?: ChatAttachment[];
      decisionOptionId?: string;
      commandId?: string;
    }
  | {
      type: "ticket.retry";
      ticketId: string;
      commandId?: string;
    }
  | {
      type: "ticket.stop";
      ticketId: string;
      reason?: string;
      commandId?: string;
    }
  | {
      type: "ticket.close";
      ticketId: string;
      kind: TicketClosureKind;
      reason: string;
      replacementTicketId?: string;
      commandId?: string;
    }
  | {
      type: "schedule.stop";
      ticketId: string;
      commandId?: string;
    }
  | {
      type: "schedule.delete";
      ticketId: string;
      commandId?: string;
    }
  | {
      type: "ticket.inspect";
      ticketId: string;
      requestId?: string;
    }
  | {
      type: "assistant.item_action";
      itemId: string;
      expectedRevision: number;
      action: AssistantItemAction;
      commandId?: string;
      requestId?: string;
    }
  | { type: "client.ping"; requestId?: string }
  | ClientPresenceMessage
  | {
      type: "state.sync";
      requestId?: string;
    };

export type ClientWsActionType = ClientToHubMessage["type"];

export const CLIENT_HTTP_COMMAND_TYPES = [
  "state.sync", "chat.send", "chat.abort", "ticket.steer", "ticket.close", "topic.select", "client.presence",
] as const satisfies readonly ClientWsActionType[];
export type ClientHttpCommand = Extract<ClientToHubMessage, { type: typeof CLIENT_HTTP_COMMAND_TYPES[number] }>;

export type HubToClientMessage =
  | { type: "hub.capabilities"; snapshot: CapabilitiesWorkspaceSnapshot }
  | { type: "hub.voice"; snapshot: VoiceSnapshot }
  | { type: "hub.device_ssh_job"; job: import("./devices.js").DeviceSshOnboardingJob }
  | { type: "hub.ui_card"; card: UiCardSnapshot }
  | { type: "hub.settings_assistant"; snapshot: SettingsAssistantSnapshot; requestId?: string }
  | {
      type: "hub.snapshot";
      deliveryIdentity?: { hubId: string; principalId: string };
      supportsPing?: boolean;
      supportsPresence?: boolean;
      capabilities?: string[];
      selectionVersion?: number;
      activeTopicId: string;
      activeConversationId?: number;
      topics: TopicSummary[];
      messages: ChatDisplayItem[];
      topicReadAt?: Record<string, number>;
      topicActivities?: Record<string, TopicActivity>;
      historyBefore?: number;
      live: LiveStreamState;
      tickets: TicketCardView[];
      ticketRevision?: number;
      assistantItems?: AssistantItemView[];
      assistantRevision?: number;
      slots: SlotSummary;
      envs: EnvNodeDescriptor[];
      projects?: ProjectView[];
      expression?: AgentExpressionState | null;
      settings?: KuloSettingsView;
      cluster?: import("./cluster.js").ClusterClientSummary;
    }
  | {
      type: "hub.topics";
      topics: TopicSummary[];
    }
  | { type: "hub.projects"; projects: ProjectView[] }
  | { type: "hub.topic_activity"; topicId: string; activity: TopicActivity }
  | { type: "hub.notification"; event: MainSessionNotificationEvent }
  | { type: "hub.push_config_updated"; updatedAt?: number; pushRelayEnabled?: boolean; directReady?: boolean }
  | { type: "hub.cloud_p2p_updated"; enabled: boolean; signalOrigin?: string; hubGrantReady: boolean; roomId?: string; roomEpoch?: number; updatedAt?: number }
  | { type: "hub.read_cursors"; topicReadAt: Record<string, number> }
  | {
      type: "hub.live";
      topicId?: string;
      conversationId?: number;
      selectionVersion?: number;
      live: LiveStreamState;
    }
  | {
      type: "hub.messages";
      topicId?: string;
      conversationId?: number;
      selectionVersion?: number;
      messages: ChatDisplayItem[];
      historyBefore?: number;
    }
  | {
      type: "hub.tickets";
      tickets: TicketCardView[];
      slots: SlotSummary;
    }
  | ({ type: "hub.ticket_delta" } & TicketBoardDelta)
  | {
      type: "hub.assistant_items";
      assistantRevision: number;
      items: AssistantItemView[];
    }
  | {
      type: "hub.envs";
      envs: EnvNodeDescriptor[];
    }
  | {
      type: "hub.expression";
      expression: AgentExpressionState | null;
    }
  | {
      type: "hub.settings";
      settings: KuloSettingsView;
    }
  | {
      type: "hub.builtin_memory";
      state: import("./builtin-memory.js").BuiltinMemoryStateView;
    }
  | {
      type: "hub.ticket_detail";
      ticket: TicketRecord;
      transcript: ChatDisplayItem[];
      live: LiveStreamState;
      subagents?: import("./task-boards.js").SubagentCardView[];
    }
  | {
      type: "hub.ticket_telemetry";
      ticketId: string;
      runEpoch: number;
      sessionId?: string;
      contextUsage?: import("./external-agents.js").ExternalAgentContextUsage;
      activeSessionMode?: string;
    }
  | {
      type: "hub.ack";
      action: ClientWsActionType;
      requestId?: string;
      commandId?: string;
      topicId?: string;
      conversationId?: number;
      ticketId?: string;
      itemId?: string;
      deduplicated?: boolean;
      submissionId?: number;
      delivery?: "queued" | "accepted";
    }
  | {
      type: "hub.error";
      message: string;
      code?: string;
      status?: number;
      retryable?: boolean;
      action?: ClientWsActionType;
      requestId?: string;
      commandId?: string;
      topicId?: string;
      conversationId?: number;
      ticketId?: string;
    };

export interface ClientHttpCommandSuccess {
  ok: true;
  ack: Extract<HubToClientMessage, { type: "hub.ack" }>;
  snapshot?: Extract<HubToClientMessage, { type: "hub.snapshot" }>;
  events: Array<Extract<HubToClientMessage, { type: "hub.snapshot" | "hub.ack" }>>;
}

export type ClientHttpError = Partial<Extract<HubToClientMessage, { type: "hub.error" }>> & {
  error: string;
  code: string;
  message: string;
  retryable: boolean;
};

export type ClientTicketBoardResponse = Omit<Extract<HubToClientMessage, { type: "hub.tickets" }>, "type"> & {
  ticketRevision: number;
};

// ============================================================================
// Env Daemon Agent <-> Hub Reverse-Tunnel Protocol (/ws/env)
// ============================================================================

export const STREAM_RESUME_CAPABILITY = "stream-resume-v1" as const;
export const PUBLIC_RELAY_CAPABILITY = "public-relay-v1" as const;
export const STREAM_RESUME_GRACE_MS = 20_000;
export const STREAM_UNACKED_MAX_BYTES = 8 * 1024 * 1024;
export const DEVICE_UNACKED_MAX_BYTES = 32 * 1024 * 1024;

declare module "./domain.js" {
  interface EnvNodeDescriptor {
    publicIps?: string[];
    mobileSpkiSHA256?: string;
  }
}

export interface StreamResumeState {
  streamId: number;
  rxSeq: number;
}

export type EnvToHubControlMessage =
  | ({ type: "env.relay_status" } & EnvRelayStatusReport)
  | ({ type: "env.public_probe_result" } & EnvPublicProbeResult)
  | { type: "env.external_agent_result"; requestId: string; result?: import("./external-agents.js").ExternalAgentResponse; error?: string }
  | { type: "env.external_agent_tool_request"; requestId: string; scopeKind?: import("./external-agents.js").ExternalAgentToolScopeKind; runId: string; taskId: string; runEpoch: number; cwd: string; allowSubagents: boolean; conversationId?: number; turnToken?: string; name: string; args: Record<string, unknown> }
  | { type: "env.computer_preview"; subscriptionId: string; update: ComputerPreviewUpdate }
  | { type: "env.android_status"; status: import("./android-validation.js").AndroidEnvStatus }
  | { type: "env.android_result"; requestId: string; result: import("./android-validation.js").AndroidResult }
  | { type: "env.android_control_result"; requestId: string; result: import("./android-validation.js").AndroidControlResult }
  | { type: "env.notification_classify"; request: import("./android-notifications.js").AndroidNotificationClassification }
  | { type: "env.notification_cancel"; requestId: string; bindingId: string }
  | { type: "env.connector_status"; status: ConnectorSourceStatus }
  | { type: "env.connector_events"; batch: ConnectorEventBatch }
  | { type: "env.connector_call_result"; requestId: string; result: ConnectorCallResult }
  | { type: "env.computer_result"; requestId: string; result?: ComputerUseResult; error?: string }
  | { type: "env.host_action_result"; requestId: string; result?: HostActionResult; error?: string }
  | { type: "env.browser_result"; requestId: string; result?: BrowserResult; error?: string }
  | {
      type: "env.project_result";
      requestId: string;
      result?:
        | ProjectDirectoryListing
        | ProjectDirectoryGrant
        | { cleanupPending: boolean }
        | StagedWorkspacePrepareResult
        | import("./external-agents.js").StagedWorkspaceDiffDetail
        | import("./external-agents.js").StagedWorkspaceApplyResult
        | { discarded: boolean };
      error?: string;
      errorCode?: string;
    }
  | {
      type: "env.register";
      envId: string;
      name: string;
      rootDir: string;
      platform: string;
      arch: string;
      executionKind?: "pi-env" | "native-device";
      connectionLease?: string;
      capabilities: string[];
      token?: string;
      info?: import("./devices.js").DeviceSystemInfo;
      /** Last Hub instance ID observed by this Env, used to validate stream-resume-v1 continuity. */
      hubInstanceId?: string;
      /** Streams still held open during the 20s reconnect grace window with their highest contiguous rxSeq. */
      activeStreams?: StreamResumeState[];
      /** Stable local HTTP listen port reported for cluster endpoint advertisement. */
      listenPort?: number;
      publicIps?: string[];
      mobileSpkiSHA256?: string;
      /** Current cluster epoch known by this node. */
      clusterEpoch?: number;
      /** Base64url X25519 public key used for standby sync envelope encryption. */
      standbyPublicKey?: string;
      /** Base64url Ed25519 public key used for node identity verification. */
      identityPublicKey?: string;
    }
  | {
      type: "env.sync_status";
      status: import("./cluster.js").ClusterSyncStatus;
    }
  | {
      type: "env.stream_ready";
      streamId: number;
    }
  | {
      type: "env.stream_ack";
      streamId: number;
      rxSeq: number;
    }
  | {
      type: "env.stream_closed";
      streamId: number;
      code?: number | null;
      error?: string;
    }
  | {
      type: "env.pong";
      ts: number;
    };

export type HubToEnvControlMessage =
  | ({ type: "hub.relay_config" } & HubRelayConfigDirective)
  | ({ type: "hub.public_probe" } & HubPublicProbeRequest)
  | { type: "hub.external_agent_request"; requestId: string; request: import("./external-agents.js").ExternalAgentRequest }
  | { type: "hub.external_agent_tool_result"; requestId: string; scopeKind?: import("./external-agents.js").ExternalAgentToolScopeKind; runId: string; taskId: string; runEpoch: number; conversationId?: number; turnToken?: string; result?: unknown; error?: string }
  | { type: "hub.computer_preview_subscribe"; subscriptionId: string; target: ComputerPreviewTarget }
  | { type: "hub.computer_preview_unsubscribe"; subscriptionId: string }
  | { type: "hub.computer_preview_input"; target: ComputerPreviewTarget; event: ComputerPreviewInputEvent }
  | { type: "hub.android_request"; requestId: string; budgetMs: number; request: import("./android-validation.js").AndroidRequest }
  | { type: "hub.android_cancel"; requestId: string; request: import("./android-validation.js").AndroidCancel }
  | { type: "hub.notification_decision"; result: import("./android-notifications.js").AndroidNotificationClassificationResult }
  | { type: "hub.connector_ack"; ack: ConnectorBatchAck }
  | { type: "hub.connector_config"; config: ConnectorSourceConfig }
  | { type: "hub.connector_call"; requestId: string; request: ConnectorCallRequest }
  | { type: "hub.computer_request"; requestId: string; request: ComputerUseRequest }
  | { type: "hub.computer_cancel"; requestId: string }
  | { type: "hub.host_action_request"; requestId: string; request: HostActionRequest }
  | { type: "hub.host_action_cancel"; requestId: string }
  | { type: "hub.browser_request"; requestId: string; request: BrowserRequest }
  | { type: "hub.project_request"; requestId: string; request: ProjectEnvRequest }
  | {
      type: "hub.registered";
      envId: string;
      /** Stable Hub identity used to scope per-Hub connector cursors on paired Envs. */
      hubId?: string;
      hubSpkiSHA256?: string;
      hubEndpoints?: PeerConnectionEndpoint[];
      relayConfig?: HubRelayConfigDirective;
      /** True when Hub accepts connectors-v1 source status and event batches. */
      connectorsSupported?: boolean;
      /** Unique Hub runtime instance identifier for stream-resume-v1 validation. */
      hubInstanceId?: string;
      /** True when stream-resume-v1 sequenced binary framing and 20s resume were negotiated. */
      streamResumeSupported?: boolean;
      /** Streams accepted for seamless resume with Hub's highest contiguous rxSeq from Env. */
      resumedStreams?: StreamResumeState[];
      /** Stream IDs that Env must terminate immediately (revoked, stopped, expired, or Hub restarted). */
      closeStreams?: number[];
      /** Latest cluster topology pushed on registration. */
      cluster?: import("./cluster.js").ClusterTopology;
      /** Standby sync authorization pushed to approved standby peers. */
      standby?: { enabled: boolean; syncToken: string };
      /** Current Hub execution trust mode pushed to trusted-host-v1 peers. */
      executionTrustMode?: import("./execution-trust.js").ExecutionTrustMode;
      /** Monotonic policy revision for execution trust mode. */
      executionTrustModeRevision?: number;
    }
  | {
      type: "hub.execution_trust_mode";
      mode: import("./execution-trust.js").ExecutionTrustMode;
      revision?: number;
    }
  | {
      type: "hub.cluster_topology";
      topology: import("./cluster.js").ClusterTopology;
      /** Optional standby authorization update pushed specifically to this peer. */
      standby?: { enabled: boolean; syncToken: string };
    }
  | {
      type: "hub.sync_available";
      notice: import("./cluster.js").ClusterSyncAvailableNotification;
    }
  | {
      type: "hub.standby_wipe";
      reason: string;
    }
  | {
      type: "hub.cluster_handover";
      directive: import("./cluster.js").ClusterHandoverDirective;
    }
  | {
      type: "hub.open_stream";
      streamId: number;
      daemonToken: string;
      projectId?: string;
      grantRevision?: number;
      stagedTaskId?: string;
      readOnly?: boolean;
      workspaceDir?: string;
      scratchDir?: string;
      protectedPaths?: string[];
      network?: { localConnectPorts?: number[]; localListenPorts?: number[]; offline?: boolean };
      /** Explicit execution trust mode negotiated with trusted-host-v1 peers. */
      executionMode?: import("./execution-trust.js").ExecutionTrustMode;
      /** Per-task owner key for scoped remote stream & process-tree cleanup (trusted-host-v1 peers only). */
      executionKey?: string;
    }
  | {
      type: "hub.stream_ack";
      streamId: number;
      rxSeq: number;
    }
  | {
      type: "hub.close_stream";
      streamId: number;
    }
  | {
      type: "hub.ping";
      ts: number;
    };

export type EnvToHubMessage = EnvToHubControlMessage;
export type HubToEnvMessage = HubToEnvControlMessage;

export function encodeStreamChunk(streamId: number, chunk: Uint8Array): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(streamId >>> 0, 0);
  return Buffer.concat([header, chunk]);
}

export function decodeStreamChunk(raw: Buffer | Uint8Array): {
  streamId: number;
  payload: Buffer;
} {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.byteLength < 4) {
    throw new Error(`Invalid binary stream frame length: ${buf.byteLength}`);
  }
  const streamId = buf.readUInt32BE(0);
  const payload = buf.subarray(4);
  return { streamId, payload };
}

export function encodeSequencedStreamChunk(streamId: number, seq: number, chunk: Uint8Array): Buffer {
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(streamId >>> 0, 0);
  header.writeUInt32BE(seq >>> 0, 4);
  return Buffer.concat([header, chunk]);
}

export function decodeSequencedStreamChunk(raw: Buffer | Uint8Array): {
  streamId: number;
  seq: number;
  payload: Buffer;
} {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.byteLength < 8) {
    throw new Error(`Invalid sequenced binary stream frame length: ${buf.byteLength}`);
  }
  const streamId = buf.readUInt32BE(0);
  const seq = buf.readUInt32BE(4);
  const payload = buf.subarray(8);
  return { streamId, seq, payload };
}
