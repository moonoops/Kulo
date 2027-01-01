import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { compact } from "../core/validation.js";
import { checkGrokCdpUrl } from "../provider-connections.js";
import {
  allocatePersonalBotAccountId,
  buildPersonalBotConnectGuide,
  PERSONAL_BOT_DEFAULTS,
  resolveBridgeEndpointBase,
} from "./personal-bot-defs.js";
import {
  MAX_MESSAGES_PER_BOT,
  normalizeOwnerAvatarUrl,
  type PersonalBotChatStore,
  UPLOAD_AVATAR_RE,
} from "./personal-bridge-chat.js";
import { assertRemotePrivacyGuard } from "./types.js";

export interface PersonalBotsBridgePorts {
  getSnapshotView: (ctx?: Context) => Promise<P.RemoteBridgeSnapshotView>;
  getStoredAccount?: (accountId: string, ctx?: Context) => Promise<{
    accountId: string;
    agentKind: P.PersonalExternalAgentKind;
    enabled: boolean;
    privacyTier: P.RemoteAgentPrivacyTier;
    hasMuseSdk?: boolean;
  } | undefined>;
  upsertAccount: (input: {
    accountId: string; agentKind: P.PersonalExternalAgentKind; label?: string; enabled?: boolean;
    privacyTier?: P.RemoteAgentPrivacyTier; webhookUrl?: string; webhookSecret?: string; clearWebhook?: boolean;
    musePairingJson?: string; museSdkToken?: string; museSessionId?: string; clearMuseSdk?: boolean;
  }, ctx?: Context) => Promise<{ account: P.PersonalBridgeAccountView; bearerToken?: string }>;
  enqueueTask: (input: {
    runId: string; taskId: string; runEpoch: number; accountId: string; agentKind: P.PersonalExternalAgentKind;
    title: string; goal: string; scope: string; privacyTier: P.RemoteAgentPrivacyTier; viaOfficialRelay: boolean;
    directSdkDelivery?: boolean; attachments?: readonly P.ExternalAgentInputAttachment[];
    eventType?: P.McpBridgeEventType; extraEventTypes?: readonly P.McpBridgeEventType[]; messageId?: string;
  }, ctx?: Context) => Promise<unknown>;
  getIngressStatus: () => P.RemoteBridgeIngressStatus;
  configureIngress: (cfg: P.RemoteBridgeIngressConfig) => Promise<P.RemoteBridgeIngressStatus>;
  isOfficialRelayActive: () => boolean;
  isKnownSecret?: (text: string) => boolean;
  bindAvatarUpload?: (uploadId: string, accountId: string, ownerId?: string) => void;
  resolveMuseImages?: (attachmentIds: readonly string[], accountId: string, ownerId?: string) => P.ExternalAgentInputAttachment[];
}

export async function connectPersonalBotFlow(
  chat: PersonalBotChatStore,
  ports: PersonalBotsBridgePorts,
  input: {
    agentKind: P.PersonalExternalAgentKind; accountId?: string; displayName?: string; bio?: string; avatarUrl?: string;
    enableOfficialRelay?: boolean; transport?: P.PersonalBridgeTransport; localCdpUrl?: string; localBotId?: string;
    ownerId?: string;
  },
  ctx: Context = BG,
): Promise<{ bot: P.PersonalBridgeAccountView; guide: P.PersonalBotConnectGuide; ingress: P.RemoteBridgeIngressStatus }> {
  const transport: P.PersonalBridgeTransport = input.agentKind === "grok-bot" && input.transport === "local_cdp" ? "local_cdp" : "remote_bridge";
  const localCdpUrl = input.localCdpUrl?.trim()
    ? checkGrokCdpUrl(input.localCdpUrl.trim(), input.agentKind, (code, msg) => { throw new KuloHttpError(400, code, msg); })
    : input.localCdpUrl;
  const normalizedAvatar = input.avatarUrl !== undefined ? normalizeOwnerAvatarUrl(input.avatarUrl) : undefined;
  let ingress = ports.getIngressStatus();
  if (transport === "remote_bridge" && ingress.mode === "none" && input.enableOfficialRelay) {
    ingress = await ports.configureIngress({ mode: "official_relay", officialRelayOptIn: true });
  }
  const existingSnap = await ports.getSnapshotView(ctx);
  const existingIds = new Set(existingSnap.accounts.map((a) => a.accountId));
  const accountId = input.accountId?.trim() || allocatePersonalBotAccountId(input.agentKind, existingIds);
  if (normalizedAvatar?.uploadId) {
    ports.bindAvatarUpload?.(normalizedAvatar.uploadId, accountId, input.ownerId);
  }
  const defaults = PERSONAL_BOT_DEFAULTS[input.agentKind];
  const rawName = input.displayName?.trim();
  const displayName = rawName || defaults.defaultName;
  const customDisplayName = Boolean(rawName && rawName !== defaults.defaultName);
  const { bearerToken } = await ports.upsertAccount({
    accountId, agentKind: input.agentKind, label: displayName, enabled: true, privacyTier: "public_safe",
  }, ctx);
  await chat.updateProfile(accountId, {
    displayName,
    bio: input.bio ?? defaults.defaultBio,
    ...(normalizedAvatar ? { avatarUrl: normalizedAvatar.avatarUrl ?? "", customAvatarUrl: Boolean(normalizedAvatar.avatarUrl) } : {}),
    ...(customDisplayName ? { customDisplayName: true } : {}),
    transport,
    localCdpUrl,
    localBotId: input.localBotId,
  }, ctx);
  const snap = await ports.getSnapshotView(ctx);
  const endpointBase = resolveBridgeEndpointBase(snap.ingress);
  const bots = await chat.enrichAccounts(snap.accounts, endpointBase, ctx);
  const bot = bots.find((b) => b.accountId === accountId)!;
  const guide = buildPersonalBotConnectGuide({
    accountId, agentKind: input.agentKind, displayName: bot.displayName || displayName,
    publicBaseUrl: endpointBase, bearerToken, transport,
  });
  return { bot, guide, ingress: snap.ingress };
}

export async function updatePersonalBotFlow(
  chat: PersonalBotChatStore,
  ports: PersonalBotsBridgePorts,
  accountId: string,
  patch: {
    displayName?: string; bio?: string; avatarUrl?: string; enabled?: boolean; transport?: P.PersonalBridgeTransport;
    localCdpUrl?: string; localBotId?: string; webhookUrl?: string; webhookSecret?: string; clearWebhook?: boolean;
    musePairingJson?: string; museSdkToken?: string; museSessionId?: string; clearMuseSdk?: boolean;
    ownerId?: string;
  },
  ctx: Context = BG,
): Promise<P.PersonalBridgeAccountView> {
  const snap = await ports.getSnapshotView(ctx);
  const cur = snap.accounts.find((a) => a.accountId === accountId);
  if (!cur) throw new KuloHttpError(404, "bridge_account_not_found", "未找到该个人助理。");
  if (patch.transport === "local_cdp" && cur.agentKind !== "grok-bot") {
    throw new KuloHttpError(400, "invalid_remote_agent_request", "仅 Grok Bot 支持本机调试连接模式。");
  }
  const localCdpUrl = patch.localCdpUrl?.trim()
    ? checkGrokCdpUrl(patch.localCdpUrl.trim(), cur.agentKind, (code, msg) => { throw new KuloHttpError(400, code, msg); })
    : patch.localCdpUrl;
  const normalizedAvatar = patch.avatarUrl !== undefined ? normalizeOwnerAvatarUrl(patch.avatarUrl) : undefined;
  if (normalizedAvatar?.uploadId) {
    ports.bindAvatarUpload?.(normalizedAvatar.uploadId, accountId, patch.ownerId);
  }
  if (
    patch.enabled !== undefined
    || patch.displayName !== undefined
    || patch.webhookUrl !== undefined
    || patch.webhookSecret !== undefined
    || patch.clearWebhook === true
    || patch.musePairingJson !== undefined
    || patch.museSdkToken !== undefined
    || patch.museSessionId !== undefined
    || patch.clearMuseSdk === true
  ) {
    await ports.upsertAccount({
      accountId,
      agentKind: cur.agentKind,
      label: patch.displayName?.trim() || cur.label,
      enabled: patch.enabled ?? cur.enabled,
      webhookUrl: patch.webhookUrl,
      webhookSecret: patch.webhookSecret,
      clearWebhook: patch.clearWebhook,
      musePairingJson: patch.musePairingJson,
      museSdkToken: patch.museSdkToken,
      museSessionId: patch.museSessionId,
      clearMuseSdk: patch.clearMuseSdk,
    }, ctx);
  }
  await chat.updateProfile(accountId, {
    ...patch,
    ...(patch.localCdpUrl !== undefined ? { localCdpUrl } : {}),
    ...(patch.displayName !== undefined ? { customDisplayName: Boolean(patch.displayName.trim()) } : {}),
    ...(normalizedAvatar !== undefined ? { avatarUrl: normalizedAvatar.avatarUrl ?? "", customAvatarUrl: true } : {}),
  }, ctx);
  const next = await ports.getSnapshotView(ctx);
  const bots = await chat.enrichAccounts(next.accounts, resolveBridgeEndpointBase(next.ingress), ctx);
  return bots.find((b) => b.accountId === accountId)!;
}

export async function sendPersonalBotMessageFlow(
  chat: PersonalBotChatStore,
  ports: PersonalBotsBridgePorts,
  accountId: string,
  text: string,
  markRead = true,
  ctx: Context = BG,
  opts?: { attachmentIds?: readonly string[]; ownerId?: string },
): Promise<P.PersonalBotMessageRecord> {
  const clean = text.trim();
  const attachmentIds = opts?.attachmentIds?.filter((id) => Boolean(id.trim())) ?? [];
  if (!clean && attachmentIds.length === 0) {
    throw new KuloHttpError(400, "invalid_message", "消息内容不能为空。");
  }
  const bot = ports.getStoredAccount
    ? await ports.getStoredAccount(accountId, ctx)
    : (await ports.getSnapshotView(ctx)).accounts.find((b) => b.accountId === accountId);
  if (!bot || !bot.enabled) throw new KuloHttpError(404, "bridge_account_unavailable", "该第三方 Personal Agent 不存在或已停用。");
  if (P.isPersonalBotReceiveOnlyKind(bot.agentKind)) {
    throw new KuloHttpError(400, "bridge_receive_only", "Gemini Agent 当前仅支持接收消息，暂不支持从 Kulo 发送。");
  }
  let attachments: P.ExternalAgentInputAttachment[] | undefined;
  let messageArtifacts: P.PersonalBotMessageArtifact[] | undefined;
  if (attachmentIds.length > 0) {
    if (bot.agentKind !== "muse") {
      throw new KuloHttpError(400, "bridge_attachments_unsupported", "当前第三方助理暂不支持直接发送附件。");
    }
    if (!bot.hasMuseSdk) {
      throw new KuloHttpError(400, "muse_sdk_required", "向 Meta Muse 发送图片需先配置官方 Muse Link SDK。");
    }
    if (attachmentIds.length > P.MUSE_SDK_MAX_IMAGES_PER_MESSAGE) {
      throw new KuloHttpError(400, "muse_sdk_too_many_files", `单次最多向 Meta Muse 发送 ${P.MUSE_SDK_MAX_IMAGES_PER_MESSAGE} 张图片。`);
    }
    if (!ports.resolveMuseImages) {
      throw new KuloHttpError(503, "uploads_unavailable", "当前环境未启用图片附件上传。");
    }
    attachments = ports.resolveMuseImages(attachmentIds, accountId, opts?.ownerId);
    messageArtifacts = attachments.map((att) => compact({
      name: att.name,
      mimeType: att.mimeType,
      url: att.id ? `/api/uploads/${att.id}` : undefined,
    }));
  }
  const viaOfficialRelay = ports.isOfficialRelayActive();
  const directSdkDelivery = Boolean(bot.agentKind === "muse" && bot.hasMuseSdk);
  const privacyTier = viaOfficialRelay ? "public_safe" : bot.privacyTier;
  const title = clean ? clean.slice(0, 72) : `[图片] ${attachments?.[0]?.name ?? "image"}`;
  assertRemotePrivacyGuard({
    privacyTier,
    viaOfficialRelay: viaOfficialRelay && !directSdkDelivery,
    texts: [title, clean, "personal-bot-direct-chat"],
    attachments,
    isKnownSecret: ports.isKnownSecret,
  });
  const taskId = `pbm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const msg = await chat.appendUserMessage(accountId, clean, {
    taskId,
    status: "queued",
    artifacts: messageArtifacts,
    notifyChanged: false,
    markRead,
  }, ctx);
  await ports.enqueueTask({
    runId: taskId, taskId, runEpoch: 1, accountId, agentKind: bot.agentKind,
    title, goal: clean, scope: "personal-bot-direct-chat",
    privacyTier,
    viaOfficialRelay,
    directSdkDelivery,
    attachments,
    eventType: "message.received",
    extraEventTypes: ["task.available"],
    messageId: msg.id,
  }, ctx);
  chat.notifyChanged(accountId);
  return msg;
}

export async function retryPersonalBotMessageFlow(
  chat: PersonalBotChatStore,
  ports: PersonalBotsBridgePorts,
  accountId: string,
  messageId: string,
  ctx: Context = BG,
  opts?: { ownerId?: string },
): Promise<P.PersonalBotMessageRecord> {
  const bot = ports.getStoredAccount
    ? await ports.getStoredAccount(accountId, ctx)
    : (await ports.getSnapshotView(ctx)).accounts.find((b) => b.accountId === accountId);
  if (!bot || !bot.enabled) throw new KuloHttpError(404, "bridge_account_unavailable", "该第三方 Personal Agent 不存在或已停用。");
  if (P.isPersonalBotReceiveOnlyKind(bot.agentKind)) {
    throw new KuloHttpError(400, "bridge_receive_only", "Gemini Agent 当前仅支持接收消息，暂不支持从 Kulo 发送。");
  }
  const existing = (await chat.listMessages(accountId, MAX_MESSAGES_PER_BOT, ctx))
    .find((m) => m.id === messageId && m.direction === "user");
  if (!existing) throw new KuloHttpError(404, "bridge_message_not_found", "未找到该用户消息记录。");
  if (existing.status !== "failed") {
    throw new KuloHttpError(409, "bridge_message_not_failed", "仅发送或执行失败的消息支持重试。");
  }
  const attachmentIds = (existing.artifacts ?? [])
    .map((a) => (a.url ? UPLOAD_AVATAR_RE.exec(a.url)?.[1] : undefined))
    .filter((id): id is string => Boolean(id));
  let attachments: P.ExternalAgentInputAttachment[] | undefined;
  if (attachmentIds.length > 0) {
    if (bot.agentKind !== "muse" || !bot.hasMuseSdk || !ports.resolveMuseImages) {
      throw new KuloHttpError(400, "muse_sdk_required", "向 Meta Muse 发送图片需先配置官方 Muse Link SDK。");
    }
    attachments = ports.resolveMuseImages(attachmentIds, accountId, opts?.ownerId);
  }
  const clean = existing.text.trim();
  const viaOfficialRelay = ports.isOfficialRelayActive();
  const directSdkDelivery = Boolean(bot.agentKind === "muse" && bot.hasMuseSdk);
  const privacyTier = viaOfficialRelay ? "public_safe" : bot.privacyTier;
  const title = clean ? clean.slice(0, 72) : `[图片] ${attachments?.[0]?.name ?? "image"}`;
  assertRemotePrivacyGuard({
    privacyTier,
    viaOfficialRelay: viaOfficialRelay && !directSdkDelivery,
    texts: [title, clean, "personal-bot-direct-chat"],
    attachments,
    isKnownSecret: ports.isKnownSecret,
  });
  const taskId = `pbm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const msg = await chat.prepareUserMessageRetry(accountId, messageId, taskId, ctx);
  await ports.enqueueTask({
    runId: taskId, taskId, runEpoch: 1, accountId, agentKind: bot.agentKind,
    title, goal: clean, scope: "personal-bot-direct-chat",
    privacyTier,
    viaOfficialRelay,
    directSdkDelivery,
    attachments,
    eventType: "message.received",
    extraEventTypes: ["task.available"],
    messageId: msg.id,
  }, ctx);
  chat.notifyChanged(accountId);
  return msg;
}
