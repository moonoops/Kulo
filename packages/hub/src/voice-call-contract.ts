import type {
  VoiceCallCreateRequest, VoiceCallEvent, VoiceCallMember, VoiceCallTargetSelection, VoiceCallUsage,
  VoiceIceServer, VoiceLiveProvider, VoicePlaybackReport,
} from "@kulo/protocol";
import type { VoiceFrame } from "./voice-call-tools.js";
import type { VoiceDelivery } from "./voice-delivery.js";
import type { VoiceEdgeCoordinatorHandle } from "./voice-edge-coordinator.js";
import type { openVoiceLive } from "./voice-live-adapters.js";
import type { SpeechEagerness } from "./voice-live-session.js";

export interface VoiceCallConfiguration { provider: VoiceLiveProvider; baseUrl?: string; modelId: string; voice: string; apiKey: string; autoAttachFrame?: boolean; vertexProject?: string; vertexLocation?: string }
export interface VoiceCallScope extends Omit<VoiceCallCreateRequest, "projectId"> {
  principalId: string; disallowVideo?: boolean;
}
export type Transcript = Extract<VoiceCallEvent, { type: "transcript" }> & VoiceCallMember;
export interface VoiceCallSummaryInput extends VoiceCallMember {
  topicId: string; conversationId?: number; callId: string; callGroupId?: string; startedAt: number; endedAt: number;
  durationMs: number; turnCount: number; delegatedTicketIds: string[]; hadDelegations: boolean;
  projectScope?: string | null; video?: true; resumed?: true; usage?: VoiceCallUsage;
  playback?: VoicePlaybackReport;
  facts?: string[]; requests?: string[]; highlights?: Array<{ role: "user" | "assistant"; text: string }>;
}
type VoiceTarget = VoiceCallTargetSelection & { topicId: string; conversationId?: number; projectScope?: string | null; callId: string };
export interface KuloVoiceCallsOptions {
  voice: {
    liveConfig(): Promise<VoiceCallConfiguration>;
    resolveTurnIceServers?(): Promise<VoiceIceServer[] | undefined>;
  };
  context(topicId: string, principalId: string, resumeCallId?: string, callGroupId?: string, selection?: VoiceCallTargetSelection): Promise<{
    targetAgentName?: string;
    history: Array<{ role: "user" | "assistant"; text: string }>; instructions: string;
    conversationId?: number; messageIds?: Array<string | number>; priorFailureTaskId?: number | "router";
    projectScope?: string | null; resumed?: true; callGroupId?: string; speechEagerness?: SpeechEagerness;
  }>;
  redact?(text: string): string;
  checkTarget?(target: VoiceTarget): Promise<void>;
  acceptsImage?(target: VoiceTarget): Promise<boolean>;
  remember?(input: VoiceTarget & { text: string }): Promise<string | undefined>;
  transcript(topicId: string, event: Transcript, callId: string, conversationId?: number, projectScope?: string | null, callGroupId?: string, video?: boolean): Promise<boolean | void>;
  delegate(input: VoiceTarget & { principalId: string; delegationId: string; text: string; delivery?: VoiceDelivery; frame?: VoiceFrame; uiContext?: string; callContext?: string }): Promise<void | { ticketId?: string; ticketIds?: string[] }>;
  summary?(input: VoiceCallSummaryInput): Promise<void>;
  openLive?: typeof openVoiceLive; canCreateCall?: (topicId: string, selection?: VoiceCallTargetSelection) => Promise<void> | void;
  voiceEdge?: VoiceEdgeCoordinatorHandle;
  pendingTimeoutMs?: number; drainTimeoutMs?: number; now?: () => number;
}
