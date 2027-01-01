import fs from "node:fs";
import * as P from "@kulo/protocol";
import type { LocalConnectionVault } from "../connection-vault.js";
import { KuloHttpError } from "../core/errors.js";
import { compact } from "../core/validation.js";
import { validateTargetUrl } from "../net-policy.js";
import type { KuloUploadStore } from "../uploads.js";
import {
  museSdkCredentialsToVaultRecord,
  museSdkPublicMetadata,
  parseMuseSdkConfigPatch,
  sendViaMuseGadgetSdk,
  vaultRecordToMuseSdkCredentials,
  type MuseSdkImageInput,
} from "./muse-link-client.js";
import {
  deliverAccountWebhookWithRetry,
  normalizeAccountWebhookSecret,
  resolveAccountWebhookAuth,
} from "./personal-bridge-events.js";
import { REMOTE_BRIDGE_VAULT_PREFIX, remoteUrlPolicy } from "./types.js";

export interface OutboundAccountViewInput {
  accountId: string;
  agentKind: P.PersonalExternalAgentKind;
  label: string;
  enabled: boolean;
  tokenSha256: string;
  webhookVaultRef?: string;
  museSdkVaultRef?: string;
  lastWebhookDeliveredAt?: number;
  lastWebhookError?: string;
  privacyTier: P.RemoteAgentPrivacyTier;
  createdAt: number;
  updatedAt: number;
}

export async function buildBridgeAccountView(
  a: OutboundAccountViewInput,
  subscriptions: readonly Omit<P.McpEventSubscriptionRecord, "signingSecretRef">[],
  now: number,
  vault?: LocalConnectionVault,
): Promise<P.PersonalBridgeAccountView> {
  const receiveOnly = P.isPersonalBotReceiveOnlyKind(a.agentKind);
  const accSubs = receiveOnly
    ? []
    : subscriptions.filter((s) => s.active && s.accountId === a.accountId && (!s.expiresAt || s.expiresAt > now));
  const hasEventSubscription = accSubs.length > 0;
  const wh = !receiveOnly && a.webhookVaultRef && vault ? await vault.get(a.webhookVaultRef).catch(() => undefined) : undefined;
  const webhookUrl = wh?.url?.trim() || undefined;
  const hasWebhook = !receiveOnly && Boolean(webhookUrl || a.webhookVaultRef);
  const museRec = a.agentKind === "muse" && a.museSdkVaultRef && vault
    ? await vault.get(a.museSdkVaultRef).catch(() => undefined)
    : undefined;
  const museMeta = museSdkPublicMetadata(vaultRecordToMuseSdkCredentials(museRec));
  const hasMuseSdk = Boolean(museMeta);
  const deliveryMode: P.PersonalBridgeAccountView["deliveryMode"] = receiveOnly
    ? "receive_only"
    : hasEventSubscription ? "push_events" : hasMuseSdk ? "push_sdk" : hasWebhook ? "push_webhook" : "poll";
  const subPushAt = accSubs.reduce<number | undefined>(
    (max, s) => (s.lastDeliveredAt && (!max || s.lastDeliveredAt > max) ? s.lastDeliveredAt : max),
    undefined,
  );
  const lastPushAt = receiveOnly ? undefined : Math.max(subPushAt ?? 0, a.lastWebhookDeliveredAt ?? 0) || undefined;
  const lastPushError = receiveOnly ? undefined : (accSubs.find((s) => s.lastError)?.lastError ?? a.lastWebhookError);
  return compact({
    accountId: a.accountId,
    agentKind: a.agentKind,
    label: a.label,
    enabled: a.enabled,
    hasToken: Boolean(a.tokenSha256),
    hasWebhook,
    webhookUrl,
    hasMuseSdk: hasMuseSdk || undefined,
    museSdkNodeId: museMeta?.nodeId,
    museSdkSessionId: museMeta?.sessionId,
    museSdkHasToken: museMeta?.hasSdkToken || undefined,
    hasEventSubscription,
    deliveryMode,
    lastPushAt,
    lastPushError,
    privacyTier: a.privacyTier,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  });
}

export interface OutboundAccountPatchResult {
  webhookVaultRef?: string;
  museSdkVaultRef?: string;
  lastWebhookDeliveredAt?: number;
  lastWebhookError?: string;
}

export async function applyAccountOutboundPatch(opts: {
  accountId: string;
  agentKind: P.PersonalExternalAgentKind;
  existing?: OutboundAccountPatchResult;
  webhookUrl?: string;
  webhookSecret?: string;
  clearWebhook?: boolean;
  musePairingJson?: string;
  museSdkToken?: string;
  museSessionId?: string;
  clearMuseSdk?: boolean;
  vault?: LocalConnectionVault;
  allowPrivateNetwork?: boolean;
  rememberSecrets?: (values: readonly string[]) => void;
}): Promise<OutboundAccountPatchResult> {
  let webhookVaultRef = opts.existing?.webhookVaultRef;
  let museSdkVaultRef = opts.existing?.museSdkVaultRef;
  let lastWebhookDeliveredAt = opts.existing?.lastWebhookDeliveredAt;
  let lastWebhookError = opts.existing?.lastWebhookError;

  if (opts.clearWebhook) {
    if (webhookVaultRef && opts.vault) await opts.vault.delete(webhookVaultRef).catch(() => undefined);
    webhookVaultRef = undefined;
    lastWebhookDeliveredAt = undefined;
    lastWebhookError = undefined;
  } else if (opts.webhookUrl !== undefined || opts.webhookSecret !== undefined) {
    if (P.isPersonalBotReceiveOnlyKind(opts.agentKind) && (opts.webhookUrl?.trim() || opts.webhookSecret?.trim())) {
      throw new KuloHttpError(400, "bridge_receive_only", "该个人助理当前仅支持接收消息，无需配置消息推送 Webhook。");
    }
    const cleanUrl = opts.webhookUrl?.trim();
    if (cleanUrl) validateTargetUrl(cleanUrl, remoteUrlPolicy(opts.allowPrivateNetwork));
    webhookVaultRef = `${REMOTE_BRIDGE_VAULT_PREFIX}webhook:${opts.accountId}`;
    const prev = opts.vault ? await opts.vault.get(webhookVaultRef) : undefined;
    const nextUrl = opts.webhookUrl !== undefined ? (cleanUrl || undefined) : prev?.url;
    const sameOrigin = Boolean(nextUrl && prev?.url && URL.parse(nextUrl)?.origin === URL.parse(prev.url)?.origin);
    const normalizedSecret = opts.webhookSecret !== undefined
      ? normalizeAccountWebhookSecret(opts.webhookSecret)
      : undefined;
    const merged = compact({
      url: nextUrl,
      signingSecret: normalizedSecret?.stored || (sameOrigin ? prev?.signingSecret : undefined),
    });
    lastWebhookError = undefined;
    if (!merged.url) {
      if (opts.vault) await opts.vault.delete(webhookVaultRef).catch(() => undefined);
      webhookVaultRef = undefined;
      lastWebhookDeliveredAt = undefined;
    } else {
      if (merged.signingSecret) {
        const authSecrets = [...new Set([
          merged.signingSecret,
          ...(normalizedSecret?.secretValues ?? []),
          ...(resolveAccountWebhookAuth(merged.signingSecret, opts.agentKind)?.secretValues ?? []),
        ])];
        opts.rememberSecrets?.(authSecrets);
      }
      if (opts.vault) await opts.vault.set(webhookVaultRef, merged);
    }
  }

  const hasMusePatch = opts.musePairingJson !== undefined || opts.museSdkToken !== undefined || opts.museSessionId !== undefined;
  if (opts.clearMuseSdk) {
    if (opts.agentKind !== "muse") {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "仅 Meta Muse 支持 Muse Link SDK 配置。");
    }
    if (museSdkVaultRef && opts.vault) await opts.vault.delete(museSdkVaultRef).catch(() => undefined);
    museSdkVaultRef = undefined;
    lastWebhookDeliveredAt = undefined;
    lastWebhookError = undefined;
  } else if (hasMusePatch) {
    if (opts.agentKind !== "muse") {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "仅 Meta Muse 支持 Muse Link SDK 配置。");
    }
    const ref = `${REMOTE_BRIDGE_VAULT_PREFIX}muse-sdk:${opts.accountId}`;
    const prevRec = opts.vault ? await opts.vault.get(ref).catch(() => undefined) : undefined;
    const existingCreds = vaultRecordToMuseSdkCredentials(prevRec);
    const nextCreds = parseMuseSdkConfigPatch({
      pairingJson: opts.musePairingJson,
      sdkToken: opts.museSdkToken,
      sessionId: opts.museSessionId,
      existing: existingCreds,
      allowPrivateNetwork: opts.allowPrivateNetwork,
    });
    opts.rememberSecrets?.([
      nextCreds.accessToken,
      nextCreds.refreshToken,
      ...(nextCreds.sdkToken ? [nextCreds.sdkToken] : []),
    ]);
    if (opts.vault) await opts.vault.set(ref, museSdkCredentialsToVaultRecord(nextCreds));
    museSdkVaultRef = ref;
    lastWebhookError = undefined;
  }

  return compact({
    webhookVaultRef,
    museSdkVaultRef,
    lastWebhookDeliveredAt,
    lastWebhookError,
  });
}

export async function deliverMuseSdkOutbound(opts: {
  envelope: Readonly<P.PersonalBridgeTaskEnvelope>;
  museSdkVaultRef: string;
  vault: LocalConnectionVault;
  uploads: KuloUploadStore;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact: (text: string) => string;
  rememberSecrets?: (values: readonly string[]) => void;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const rawRec = await opts.vault.get(opts.museSdkVaultRef).catch(() => undefined);
  const creds = vaultRecordToMuseSdkCredentials(rawRec);
  if (!creds) {
    return { ok: false, error: "Muse Link SDK 凭据缺失，请重新粘贴 pairing.json。" };
  }
  const images: MuseSdkImageInput[] = [];
  for (const art of opts.envelope.artifacts) {
    const loaded = opts.uploads.getUpload(art.id);
    if (!loaded || loaded.record.internalOnly) {
      return { ok: false, error: `图片附件已失效：${art.name}` };
    }
    images.push({
      bytes: fs.readFileSync(loaded.filePath),
      mimeType: loaded.record.mimeType || art.mimeType,
      filename: loaded.record.name || art.name,
    });
  }
  const res = await sendViaMuseGadgetSdk({
    credentials: creds,
    text: opts.envelope.goal,
    taskId: opts.envelope.taskId,
    images,
    baseFetch: opts.baseFetch,
    allowPrivateNetwork: opts.allowPrivateNetwork,
    redact: opts.redact,
    onTokensRefreshed: async (rotated) => {
      opts.rememberSecrets?.([rotated.accessToken, rotated.refreshToken]);
      await opts.vault.set(opts.museSdkVaultRef, museSdkCredentialsToVaultRecord(rotated));
    },
  });
  return res.ok ? { ok: true } : res;
}

export type PushDeliveryOutcome = { ok: true } | { ok: false; error: string };

export function summarizeOutboundPushOutcomes(
  outcomes: readonly (PushDeliveryOutcome | null | undefined)[],
): { status: "delivered" } | { status: "failed"; statusDetail?: string } | undefined {
  const valid = outcomes.filter((o): o is PushDeliveryOutcome => Boolean(o));
  if (!valid.length) return undefined;
  if (valid.some((o) => o.ok)) return { status: "delivered" };
  const firstFail = valid.find((o): o is { ok: false; error: string } => !o.ok);
  return { status: "failed", statusDetail: firstFail?.error };
}

export async function deliverAccountWebhookOutbound(opts: {
  envelope: Readonly<P.PersonalBridgeTaskEnvelope>;
  eventType: P.McpBridgeEventType;
  webhookRef: string;
  messageId?: string;
  mcpUrl?: string;
  vault: LocalConnectionVault;
  now: () => number;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact: (text: string) => string;
}): Promise<PushDeliveryOutcome | null> {
  const wh = await opts.vault.get(opts.webhookRef);
  if (!wh?.url) return null;
  const outcome = await deliverAccountWebhookWithRetry({
    url: wh.url,
    signingSecret: wh.signingSecret,
    input: {
      eventType: opts.eventType,
      taskId: opts.envelope.taskId,
      runId: opts.envelope.runId,
      accountId: opts.envelope.accountId,
      agentKind: opts.envelope.agentKind,
      title: opts.envelope.title,
      text: opts.envelope.goal,
      messageId: opts.messageId,
      mcpUrl: opts.mcpUrl,
      now: opts.now(),
    },
    now: opts.now,
    baseFetch: opts.baseFetch,
    allowPrivateNetwork: opts.allowPrivateNetwork,
    redact: opts.redact,
  });
  return outcome.ok ? { ok: true } : { ok: false, error: outcome.error };
}
