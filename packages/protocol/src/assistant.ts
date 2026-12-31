import { z } from "zod";
import { DeviceConnectorCallSchema, type DeviceConnectorCall } from "./connector-device.js";
export * from "./connector-device.js";
import { isRecord } from "./zod-common.js";

export const CONNECTORS_CAPABILITY = "connectors-v1" as const;
export const SPARK_VERIFIED_BINDING_CAPABILITY = "spark-binding-v2" as const;
export const CONNECTOR_MAX_BATCH_BYTES = 512 * 1024;
export const CONNECTOR_MAX_BATCH_EVENTS = 100;
export const CONNECTOR_MAX_TEXT_CHARS = 4_000;
export const ASSISTANT_FYI_TTL_MS = 2 * 60 * 60 * 1_000;
export const ASSISTANT_ALERT_TTL_MS = 12 * 60 * 60 * 1_000;
export const ASSISTANT_HA_ALERT_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_ASSISTANT_WATCH_RULES = 32;
export const MAX_ASSISTANT_HISTORY_HOURS = 3650 * 24;

export type ConnectorDriverId = "macos-notifications" | "android-notifications" | "spark-mail" | "home-assistant" | "lark-cli";
export type ConnectorCallRequest = SparkCallRequest | (DeviceConnectorCall & { params?: Record<string, unknown> });
export type SparkCallRequest = {
  driverId: "spark-mail";
  action: "status" | "list_emails" | "search" | "read_thread" | "list_events" | "create_draft";
  params?: Record<string, unknown>;
};
export interface ConnectorCallResult { ok: boolean; data?: unknown; error?: string; code?: string }
export type ConnectorPermissionState = "granted" | "full_disk_access_required" | "database_missing" | "unsupported_schema" | "unavailable" | "error";

export interface ConnectorSourceStatus {
  driverId: ConnectorDriverId; envId: string; envName: string; platform: string;
  enabled: boolean; permission: ConnectorPermissionState; mutedApps: string[]; lastEventAt?: number; error?: string;
}
export interface ConnectorSourceConfig {
  driverId: ConnectorDriverId; enabled: boolean; mutedApps: string[];
  deviceIds?: string[]; deviceEpochs?: Record<string, string>; sourceId?: string;
}
export type AssistantMessageDirection = "incoming" | "outgoing" | "unknown";
export interface AssistantMessageMeta {
  chatId?: string; chatType?: "p2p" | "group" | "topic"; messageId?: string; threadId?: string;
  replyToMessageId?: string; messagePosition?: string; deleted?: boolean; mentionsMe?: boolean;
  mentionsAll?: boolean; mutedChat?: boolean; backfill?: boolean;
}
export interface RawConnectorEvent {
  nativeEventId: string; eventVersion: string; appId: string; appLabel?: string; threadHint?: string;
  sender?: string; title: string; subtitle?: string; body: string; occurredAt: number;
  fidelity: "notification" | "local-db" | "structured"; direction?: AssistantMessageDirection;
  messageMeta?: AssistantMessageMeta; snapshotRef?: string;
}
export interface ConnectorEventBatch {
  batchId: string; driverId: ConnectorDriverId; streamId: string; sourceEpoch: string;
  cursorAfter: string; events: RawConnectorEvent[]; gapDetected?: boolean;
}
export interface ConnectorBatchAck {
  batchId: string; driverId: ConnectorDriverId; streamId: string; sourceEpoch: string;
  cursorAfter?: string; status: "accepted" | "rejected"; code?: string;
}

export type AssistantItemKind = "alert" | "fyi" | "decision";
export type AssistantItemAction = "acknowledge" | "mute_app" | "promote_to_topic" | "confirm_action";
export type AssistantPendingActionKind = "spark_create_draft" | "ha_call_service" | "ha_upsert_automation" | "ha_delete_automation" | "lark_send_reply";
export type ActionEffectState = "none" | "dispatched" | "confirmed" | "failed_pre_dispatch" | "unknown";
export interface AssistantMatterIdentity {
  accountKey?: string; chatId?: string; threadId?: string; messageId?: string;
  replyToMessageId?: string; matterKey?: string; sourceVersion?: string;
}
export interface AssistantPendingActionBinding {
  connectionId?: string; connectionRevision?: number;
  driverId?: ConnectorDriverId; envId?: string; accountId?: string; profile?: string;
  chatId?: string; chatName?: string; threadId?: string; replyToMessageId?: string;
  replyTargetSender?: string; replyTargetPreview?: string;
  recipient?: string; subject?: string; sourceVersion?: string;
  matter?: AssistantMatterIdentity;
}
export interface AssistantPendingAction {
  actionId: string; kind: AssistantPendingActionKind; label: string; targetLabel: string; previewText: string;
  /** Full normalized execution body for confirmation review; never truncated to 400 chars. */
  fullBody?: string;
  /** Immutable SHA-256 hex digest of normalized action payload + binding. */
  payloadHash?: string;
  /** Action revision bound at creation/update for anti-replay checks. */
  actionRevision?: number;
  /** Strictly bound execution identity (device/account/chat/thread/recipient/subject/sourceVersion). */
  binding?: AssistantPendingActionBinding;
  driverId: ConnectorDriverId; envId?: string; operation: string; params: Record<string, unknown>;
  executionState?: ActionEffectState; dispatchedAt?: number; lastError?: string;
}
export interface AssistantItemView {
  id: string; revision: number; situationId: string; kind: AssistantItemKind; sourceApp: string;
  rulesOnly?: boolean;
  matterIdentity?: AssistantMatterIdentity;
  sourceLabel: string; envName?: string; title: string; summary: string; primaryActionLabel?: string;
  pendingAction?: AssistantPendingAction; linkedTopicId?: string; createdAt: number; updatedAt: number; expiresAt?: number;
}
export interface AssistantDismissTarget { id: string; expectedRevision: number; expectedUpdatedAt: number }

export type AmbientLocalEngine = "omlx" | "ollama";
export interface AssistantBackgroundModelAdvice {
  hostName: string; platform: string; arch: string; cpu: string; memoryBytes: number; diskFreeBytes: number;
  detectedRuntimes: string[]; recommendedMode: "local-managed" | "kulo-provider"; recommendedEngine?: AmbientLocalEngine;
  recommendedModelId?: string; estimatedRamGb?: number; reason: string;
}
export interface AssistantBackgroundModelJob {
  id: string; operation: "deploy" | "configure" | "stop" | "uninstall";
  status: "queued" | "running" | "completed" | "failed"; progress?: string; error?: string; updatedAt: number;
}
export interface AssistantBackgroundModelStatus {
  /** Display only. Does not authorize a call or expose the binding key. */
  selection?: "follow" | "fixed" | "managed";
  selectedModelId?: string;
  selectedProviderId?: string;
  thinkingLevel?: string;
  legacyEditable?: boolean;
  mode: "off" | "local-managed" | "kulo-provider"; engine?: AmbientLocalEngine; modelId?: string;
  providerId?: string; clientId?: string; running: boolean; endpoint?: string; error?: string; job?: AssistantBackgroundModelJob; revision: number;
}
export interface SparkConnectorSnapshot {
  enabled: boolean; available: boolean; envId?: string; envName?: string;
  accessTier?: "off" | "read" | "triage" | "send" | "unknown"; accountCount?: number; error?: string;
}
export type HomeAssistantAttributeValue = string | number | boolean | string[];
export interface HomeAssistantEntityView {
  entityId: string; domain: string; name: string; state: string; area?: string; areaId?: string;
  deviceId?: string; labels?: string[]; deviceClass?: string; unit?: string;
  readOnlySecurity?: boolean; readOnlyContext?: boolean; configId?: string; editable?: boolean;
  attributes?: Record<string, HomeAssistantAttributeValue>; lastChanged?: string;
}
export interface HomeAssistantDoorwayTrigger { triggerEntityId: string; cameraEntityId?: string; label?: string; onlyWhenAwayOrNight?: boolean }
export interface HomeAssistantSentinelConfig {
  offlineDetectionEnabled: boolean; offlineThresholdSec: number; ignoredOfflineEntities: string[];
  lowBatteryThresholdPct: number; visionCameraAllowlist: string[]; doorwayTriggers: HomeAssistantDoorwayTrigger[];
}
export interface HomeAssistantAnnounceConfig {
  enabled: boolean; defaultSpeakerEntityId?: string; useKuloVoiceTts: boolean; onlyWhenHome: boolean;
  overrideQuietForCritical: boolean; quietHours?: { start: string; end: string }; minUrgency: "normal" | "high";
}
export interface HomeAssistantMigrationAdvice {
  dockerAvailable: boolean; orbStackAvailable: boolean; containerRunning: boolean;
  port8123Reachable: boolean; xiaomiHomeInstalled?: boolean; configDir: string; steps: string[];
}
export interface HomeAssistantSnapshot {
  enabled: boolean; connected: boolean; baseUrl?: string; hasToken: boolean; mcpSupported?: boolean;
  totalEntities?: number; curatedEntities?: number; filteredNoiseCount?: number; areaCount?: number;
  automationCount?: number; speakerCount?: number; wsConnected?: boolean; stale?: boolean;
  staleReason?: string; lastSyncAt?: number; error?: string;
  sentinel?: HomeAssistantSentinelConfig; announce?: HomeAssistantAnnounceConfig; migration?: HomeAssistantMigrationAdvice;
}
export type LarkChannelHealth = "ok" | "partial" | "missing_scope" | "error" | "idle";
export interface LarkChannelDiagnostics {
  status: LarkChannelHealth; fetchedCount?: number; ingestedCount?: number; deduplicatedCount?: number;
  pendingCount?: number; coverage?: "complete" | "partial"; missingScopes?: string[]; note?: string; error?: string;
}
export interface LarkProfileView {
  deviceId?: string; accountLabel?: string; connectionRevision?: number;
  name: string; appId?: string; brand?: string; userName?: string; openId?: string; ready: boolean;
  authState?: "user_ready" | "bot_only" | "keychain_or_token_error" | "cli_error";
  organizationKind?: "personal" | "enterprise" | "unknown";
  calendar?: LarkChannelDiagnostics; im?: LarkChannelDiagnostics; error?: string;
}
export interface LarkConnectorSnapshot { enabled: boolean; cliAvailable: boolean; profiles: LarkProfileView[]; selectedProfiles: string[]; lastSyncAt?: number; error?: string }
export interface AssistantWorkspaceSnapshot {
  revision: number; enabled: boolean; sources: ConnectorSourceStatus[]; mutedApps: string[];
  backgroundModel: AssistantBackgroundModelStatus; advice?: AssistantBackgroundModelAdvice; digestCount24h: number;
  spark?: SparkConnectorSnapshot; homeAssistant?: HomeAssistantSnapshot; lark?: LarkConnectorSnapshot;
  localHost?: boolean; canManageHub?: boolean;
}
export type AssistantWatchRuleMode = "once" | "continuous";
export type AssistantWatchRuleStatus = "active" | "paused" | "triggered" | "expired";
export interface AssistantWatchRule {
  plan?: import("./ongoing-tasks.js").OngoingPlanControl;
  id: string; label: string; status: AssistantWatchRuleStatus; mode: AssistantWatchRuleMode;
  apps?: string[]; senders?: string[]; keywords?: string[]; chatIds?: string[]; condition?: string;
  targetTopicId?: string; expiresAt?: number; createdAt: number; updatedAt: number; lastTriggeredAt?: number; triggerCount?: number;
}
export interface AssistantQuietHours { enabled: boolean; start: string; end: string; timezone?: string; mode?: "smart" | "strict"; revision?: number }

// --- Sensitivity & Runtime Guards ---

const ONE_TIME_CODE_PATTERN = /验证码|动态码|校验码|口令|一次性密码|verification code|one[ -]?time (?:pass|code)|\botp\b|sensitive.*(?:hidden|redacted)|敏感.*(?:隐藏|内容)/iu;
const MACOS_SENSITIVE_BUNDLES = new Set([
  "io.kulo.app", "io.kulo.app.dev", "io.kulo.desktop", "io.kulo.desktop.dev", "io.moco.desktop", "io.moco.desktop.dev",
  "com.apple.Passwords", "com.apple.keychainaccess", "com.apple.systempreferences", "com.apple.SecurityAgent",
  "com.apple.LocalAuthentication.UIAgent", "com.agilebits.onepassword7", "com.1password.1password",
  "com.bitwarden.desktop", "org.keepassxc.keepassxc", "com.dashlane.Dashlane", "com.lastpass.LastPass",
  "com.apple.loginwindow", "com.apple.UserNotificationCenter",
]);

export const isOneTimeCodeText = (text: string) => ONE_TIME_CODE_PATTERN.test(text);
export function isMacOsSensitiveBundleId(bundleId: string): boolean {
  const n = bundleId.trim();
  return !n || MACOS_SENSITIVE_BUNDLES.has(n) || /^(?:com\.1password\.|com\.agilebits\.onepassword|com\.bitwarden\.|io\.kulo\.(?:app|desktop)(?:\.|$)|io\.moco\.desktop(?:\.|$))/iu.test(n);
}
export function isSensitiveNotificationPayload(input: { appId: string; title?: string; subtitle?: string; body?: string }): boolean {
  return isMacOsSensitiveBundleId(input.appId)
    || (input.appId.trim().toLowerCase() === "com.github.electron" && input.title?.trim() === "Kulo")
    || isOneTimeCodeText(`${input.title ?? ""}\n${input.subtitle ?? ""}\n${input.body ?? ""}`);
}

const safeIdSchema = (max = 160) => z.string().min(1).max(max).regex(/^[^\x00-\x1f\x7f]*$/u);
const safeTextSchema = (max: number) => z.string().max(max).refine((s) => !s.includes("\0"));
const safeInt = (min: number) => z.number().refine((n) => Number.isSafeInteger(n) && n >= min);
const DriverIdSchema = z.enum(["macos-notifications", "android-notifications", "spark-mail", "home-assistant", "lark-cli"]);
const MutedAppsSchema = z.array(safeIdSchema(255)).max(256);

const ConnectorSourceConfigSchema = z.object({ driverId: DriverIdSchema, enabled: z.boolean(), mutedApps: MutedAppsSchema, deviceIds: z.array(safeIdSchema(160)).max(256).optional(), sourceId: safeIdSchema(80).optional() });
const ConnectorSourceStatusSchema = z.object({
  driverId: DriverIdSchema, envId: safeIdSchema(160), envName: safeTextSchema(200), platform: safeIdSchema(40),
  enabled: z.boolean(), permission: z.enum(["granted", "full_disk_access_required", "database_missing", "unsupported_schema", "unavailable", "error"]),
  mutedApps: MutedAppsSchema, lastEventAt: safeInt(0).optional(), error: safeTextSchema(500).optional(),
});
const RawConnectorEventSchema = z.object({
  nativeEventId: safeIdSchema(200), eventVersion: safeIdSchema(64), appId: safeIdSchema(255),
  appLabel: safeTextSchema(200).optional(), threadHint: safeTextSchema(256).optional(), sender: safeTextSchema(256).optional(),
  title: safeTextSchema(1_000), subtitle: safeTextSchema(1_000).optional(), body: safeTextSchema(CONNECTOR_MAX_TEXT_CHARS),
  occurredAt: safeInt(0), fidelity: z.enum(["notification", "local-db", "structured"]), snapshotRef: safeIdSchema(160).optional(),
});
const ConnectorEventBatchSchema = z.object({
  driverId: DriverIdSchema, batchId: safeIdSchema(160), streamId: safeIdSchema(256), sourceEpoch: safeIdSchema(160),
  cursorAfter: safeTextSchema(160), events: z.array(RawConnectorEventSchema).max(CONNECTOR_MAX_BATCH_EVENTS),
  gapDetected: z.boolean().optional(),
});
const ConnectorCallRequestSchema = z.object({
  driverId: z.literal("spark-mail"),
  action: z.enum(["status", "list_emails", "search", "read_thread", "list_events", "create_draft"]),
  params: z.custom<Record<string, unknown>>(isRecord).optional(),
});
const AssistantDismissTargetSchema = z.object({ id: safeIdSchema(160), expectedRevision: safeInt(1), expectedUpdatedAt: safeInt(0) });

export const isConnectorSourceConfig = (v: unknown): v is ConnectorSourceConfig => ConnectorSourceConfigSchema.safeParse(v).success;
export const isConnectorSourceStatus = (v: unknown): v is ConnectorSourceStatus => ConnectorSourceStatusSchema.safeParse(v).success;
export function isConnectorEventBatch(v: unknown): v is ConnectorEventBatch {
  if (!ConnectorEventBatchSchema.safeParse(v).success) return false;
  try { return new TextEncoder().encode(JSON.stringify(v)).length <= CONNECTOR_MAX_BATCH_BYTES; } catch { return false; }
}
export const isConnectorCallRequest = (v: unknown): v is ConnectorCallRequest => ConnectorCallRequestSchema.safeParse(v).success || DeviceConnectorCallSchema.safeParse(v).success;
export const isAssistantItemAction = (v: unknown): v is AssistantItemAction =>
  v === "acknowledge" || v === "mute_app" || v === "promote_to_topic" || v === "confirm_action";
export const isAssistantDismissTarget = (v: unknown): v is AssistantDismissTarget => AssistantDismissTargetSchema.safeParse(v).success;

// --- Assistant Item Lifecycle & Priority Helpers ---

export const isAssistantDecisionItem = (item: Pick<AssistantItemView, "kind" | "pendingAction">) =>
  item.kind === "decision" || Boolean(item.pendingAction);
export const defaultAssistantItemTtlMs = (kind: AssistantItemKind, sourceApp: string): number | undefined =>
  kind === "decision" ? undefined : kind === "alert" ? (sourceApp === "home-assistant" ? ASSISTANT_HA_ALERT_TTL_MS : ASSISTANT_ALERT_TTL_MS) : ASSISTANT_FYI_TTL_MS;
export function effectiveAssistantItemExpiresAt(item: Pick<AssistantItemView, "kind" | "sourceApp" | "pendingAction" | "updatedAt" | "expiresAt">): number | undefined {
  if (isAssistantDecisionItem(item)) return undefined;
  if (typeof item.expiresAt === "number" && Number.isFinite(item.expiresAt)) return item.expiresAt;
  const ttl = defaultAssistantItemTtlMs(item.kind, item.sourceApp);
  return ttl === undefined ? undefined : item.updatedAt + ttl;
}
export function isAssistantItemExpired(item: Pick<AssistantItemView, "kind" | "sourceApp" | "pendingAction" | "updatedAt" | "expiresAt">, now: number): boolean {
  const exp = effectiveAssistantItemExpiresAt(item);
  return exp !== undefined && now >= exp;
}
export const assistantItemPriorityRank = (item: Pick<AssistantItemView, "kind" | "sourceApp" | "pendingAction">) =>
  isAssistantDecisionItem(item) ? 0 : item.kind === "alert" ? (item.sourceApp === "home-assistant" ? 1 : 2) : 3;
export const compareAssistantItems = (a: AssistantItemView, b: AssistantItemView) =>
  assistantItemPriorityRank(a) - assistantItemPriorityRank(b) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
