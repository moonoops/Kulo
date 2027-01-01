import type { ExternalAgentKind, PersonalBridgeTransport, PersonalExternalAgentKind, RemoteAgentPrivacyTier } from "./external-agents.js";

// --- Hub Remote Bridge Ingress & Personal Bot Protocol Types ---

export const REMOTE_BRIDGE_INGRESS_MODES = ["none", "cloudflare_tunnel", "custom_https", "official_relay"] as const;
export type RemoteBridgeIngressMode = typeof REMOTE_BRIDGE_INGRESS_MODES[number];
export const isRemoteBridgeIngressMode = (value: unknown): value is RemoteBridgeIngressMode =>
  typeof value === "string" && (REMOTE_BRIDGE_INGRESS_MODES as readonly string[]).includes(value);

export const DEFAULT_OFFICIAL_BRIDGE_RELAY_URL = "https://bridge.kulo.dev" as const;
export const OFFICIAL_BRIDGE_MAX_PAYLOAD_BYTES = 256 * 1024;
export const PERSONAL_BRIDGE_BASE_PATH = "/_bridge/personal" as const;

export const PERSONAL_BOT_RECEIVE_ONLY_KINDS = ["gemini-agent"] as const;
export const isPersonalBotReceiveOnlyKind = (kind: unknown): boolean =>
  typeof kind === "string" && (PERSONAL_BOT_RECEIVE_ONLY_KINDS as readonly string[]).includes(kind);

export const MUSE_SDK_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MUSE_SDK_MAX_IMAGES_PER_MESSAGE = 4;
export const MUSE_SDK_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;

export type MuseBlePairingState =
  | "idle"
  | "starting"
  | "awaiting_permission"
  | "advertising"
  | "connected"
  | "handshaking"
  | "verifying"
  | "paired"
  | "error";

export type MuseBleAdvertisementMode = "name-only" | "name-and-service";

export type MuseBlePairingSource = "hub" | "local-peer";

export interface MuseBlePairingStatus {
  accountId: string;
  supported: boolean;
  unsupportedReason?: string;
  state: MuseBlePairingState;
  bluetoothState?: string;
  bleName?: string;
  nodeId?: string;
  hostName?: string;
  pairingSource?: MuseBlePairingSource;
  advertisementMode?: MuseBleAdvertisementMode;
  expiresAt?: number;
  error?: string;
}

export interface RemoteBridgeIngressConfig {
  mode: RemoteBridgeIngressMode;
  publicBaseUrl?: string;
  relayUrl?: string;
  officialRelayOptIn?: boolean;
  routeId?: string;
  updatedAt?: number;
}

export interface RemoteBridgeIngressStatus {
  mode: RemoteBridgeIngressMode;
  connected: boolean;
  publicBaseUrl?: string;
  publicMcpUrl?: string;
  publicWebhookBaseUrl?: string;
  publicArtifactsBaseUrl?: string;
  routeId?: string;
  enforcedPrivacyTier?: "public_safe";
  lastConnectedAt?: number;
  lastError?: string;
}

export type PersonalBridgeTaskStatus =
  | "queued"
  | "claimed"
  | "running"
  | "waiting_attention"
  | "completed"
  | "failed"
  | "cancelled";

export interface PersonalBridgeSignedArtifact {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  expiresAt: number;
  sha256?: string;
}

export interface PersonalBridgeTaskEnvelope {
  taskId: string;
  runId: string;
  runEpoch: number;
  accountId: string;
  agentKind: ExternalAgentKind;
  title: string;
  goal: string;
  scope: string;
  acceptance?: string;
  contextSummary?: string;
  followUp?: string;
  privacyTier: RemoteAgentPrivacyTier;
  status: PersonalBridgeTaskStatus;
  artifacts: PersonalBridgeSignedArtifact[];
  createdAt: number;
  updatedAt: number;
  claimedAt?: number;
  expiresAt?: number;
}

export const MCP_BRIDGE_EVENT_TYPES = [
  "message.received",
  "task.available",
  "task.follow_up",
  "task.cancelled",
] as const;
export type McpBridgeEventType = typeof MCP_BRIDGE_EVENT_TYPES[number];

export interface McpEventSubscriptionRecord {
  id: string;
  accountId: string;
  callbackUrl: string;
  events: McpBridgeEventType[];
  signingSecretRef?: string;
  protocol?: "sep3415" | "legacy";
  expiresAt?: number;
  active: boolean;
  createdAt: number;
  updatedAt: number;
  lastDeliveredAt?: number;
  lastError?: string;
}

export type PersonalBridgeAttentionReason = "waiting_approval" | "needs_input" | "needs_login" | "blocked";

export interface PersonalBridgeAttentionPayload {
  taskId: string;
  reason: PersonalBridgeAttentionReason;
  detail: string;
  actionUrl?: string;
  options?: string[];
}

export interface PersonalBridgeResultArtifactInput {
  name: string;
  mimeType?: string;
  contentBase64?: string;
  text?: string;
  url?: string;
}

export interface PersonalBridgeResultPayload {
  taskId: string;
  state?: "ready" | "failed";
  summary: string;
  deliverable?: string;
  artifacts?: PersonalBridgeResultArtifactInput[];
}

export interface PersonalBotProfile {
  displayName?: string;
  bio?: string;
  avatarUrl?: string;
  capabilities?: string[];
  syncedAt?: number;
}

export type PersonalBotMessageDirection = "user" | "bot" | "system";
export type PersonalBotMessageStatus =
  | "queued"
  | "claimed"
  | "working"
  | "delivered"
  | "replied"
  | "attention"
  | "failed";

export interface PersonalBotMessageArtifact {
  name: string;
  mimeType?: string;
  url?: string;
  text?: string;
}

export interface PersonalBotMessageRecord {
  id: string;
  accountId: string;
  direction: PersonalBotMessageDirection;
  text: string;
  title?: string;
  status: PersonalBotMessageStatus;
  statusDetail?: string;
  taskId?: string;
  actionUrl?: string;
  options?: string[];
  artifacts?: PersonalBotMessageArtifact[];
  createdAt: number;
  updatedAt: number;
}

export interface PersonalBridgeAccountView {
  accountId: string;
  agentKind: PersonalExternalAgentKind;
  label: string;
  enabled: boolean;
  hasToken: boolean;
  hasWebhook: boolean;
  privacyTier: RemoteAgentPrivacyTier;
  createdAt: number;
  updatedAt: number;
  displayName?: string;
  bio?: string;
  avatarUrl?: string;
  capabilities?: string[];
  profileSyncedAt?: number;
  lastSeenAt?: number;
  connected?: boolean;
  unreadCount?: number;
  lastMessagePreview?: string;
  lastMessageAt?: number;
  transport?: PersonalBridgeTransport;
  localCdpUrl?: string;
  localBotId?: string;
  mcpUrl?: string;
  hasEventSubscription?: boolean;
  deliveryMode?: "push_events" | "push_webhook" | "push_sdk" | "poll" | "receive_only";
  webhookUrl?: string;
  hasMuseSdk?: boolean;
  museSdkNodeId?: string;
  museSdkSessionId?: string;
  museSdkHasToken?: boolean;
  lastPushAt?: number;
  lastPushError?: string;
}

export interface PersonalBotConnectGuide {
  accountId: string;
  agentKind: PersonalExternalAgentKind;
  mcpUrl?: string;
  oauthReady: boolean;
  bearerToken?: string;
  setupPrompt?: string;
  wakeupPrompt?: string;
  platformSettingsUrl?: string;
  transport: PersonalBridgeTransport;
  localDetected?: boolean;
}

export interface PersonalBotsWorkspaceSnapshot {
  ingress: RemoteBridgeIngressStatus;
  bots: PersonalBridgeAccountView[];
  localGrokDetected?: boolean;
}

export interface RemoteBridgeSnapshotView {
  ingress: RemoteBridgeIngressStatus;
  accounts: PersonalBridgeAccountView[];
  subscriptions: Array<Omit<McpEventSubscriptionRecord, "signingSecretRef">>;
}

// --- HTTP-over-WSS Bridge Relay Wire Frames ---

export interface BridgeRelayHttpRequestFrame {
  type: "tunnel.req";
  requestId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyBase64?: string;
}

export interface BridgeRelayHttpResponseFrame {
  type: "tunnel.res";
  requestId: string;
  status: number;
  headers: Record<string, string>;
  bodyBase64?: string;
}

export type BridgeRelayWireFrame =
  | BridgeRelayHttpRequestFrame
  | BridgeRelayHttpResponseFrame
  | { type: "ping"; ts?: number }
  | { type: "pong"; ts?: number }
  | { type: "error"; code: string; requestId?: string };
