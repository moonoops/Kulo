import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { LocalConnectionVault } from "../connection-vault.js";
import { KuloHttpError } from "../core/errors.js";
import { compact, isRecord } from "../core/validation.js";
import { validateTargetUrl } from "../net-policy.js";
import { cloneDurable } from "../ticket-card-view.js";
import type { KuloUploadStore } from "../uploads.js";
import {
  buildMcpDiscoverResult, buildMcpInitializeResult, deliverWebhookWithRetry,
  deriveDeterministicSubscriptionId, findMatchingSubscriptionIdsForUnsubscribe, McpJsonRpcError,
  parseAndVerifyProviderWebhook, parseEventSubscribeInput, parseEventUnsubscribeInput,
  PERSONAL_BRIDGE_MCP_EVENTS_CATALOG, PersonalBridgeEventStateCache, PersonalBridgeInboxWaiter,
  verifySep3415CallbackEndpoint, type BridgeEventDeliveryPayloadInput,
} from "./personal-bridge-events.js";
import {
  applyAccountOutboundPatch,
  buildBridgeAccountView,
  deliverAccountWebhookOutbound,
  deliverMuseSdkOutbound,
  summarizeOutboundPushOutcomes,
  type PushDeliveryOutcome,
} from "./personal-bridge-outbound.js";
import {
  decodeSignedArtifactToken, encodeSignedArtifactToken, PERSONAL_BRIDGE_CORE_MCP_TOOLS as MCP_TOOLS,
  safeEqualHex, sha256Hex, signStandardWebhook, verifyHmacSha256Signature,
} from "./personal-bridge-protocol.js";

export { signStandardWebhook, verifyHmacSha256Signature };
import {
  assertRemotePrivacyGuard, REMOTE_BRIDGE_VAULT_PREFIX, remoteUrlPolicy,
  type RemoteAgentArtifactInput, type RemoteAgentAttention,
} from "./types.js";

const ARTIFACT_HMAC_VAULT_REF = `${REMOTE_BRIDGE_VAULT_PREFIX}artifact-hmac`;
const DEFAULT_ARTIFACT_TTL_MS = 15 * 60_000;
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9:._-]{0,127}$/i;
const ownValue = <T>(rec: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined =>
  rec && key && Object.hasOwn(rec, key) ? rec[key] : undefined;
const isValidBridgeAccountId = (id: string): boolean =>
  ACCOUNT_ID_RE.test(id) && id !== "prototype" && !(id in Object.prototype);

export interface StoredBridgeAccount {
  accountId: string;
  agentKind: P.PersonalExternalAgentKind;
  label: string;
  enabled: boolean;
  tokenSha256: string;
  tokenVaultRef: string;
  webhookVaultRef?: string;
  museSdkVaultRef?: string;
  lastWebhookDeliveredAt?: number;
  lastWebhookError?: string;
  privacyTier: P.RemoteAgentPrivacyTier;
  createdAt: number;
  updatedAt: number;
}

export interface PersonalBridgeDurableState {
  ingress: P.RemoteBridgeIngressConfig;
  accounts: Record<string, StoredBridgeAccount>;
  subscriptions: Record<string, P.McpEventSubscriptionRecord>;
  tasks: Record<string, P.PersonalBridgeTaskEnvelope>;
}

export const PersonalBridgeDoc = defineDoc<PersonalBridgeDurableState & JsonObject>({
  kind: "kulo.personal-bridge",
  version: 1,
  scope: "session",
  initial: () => ({
    ingress: { mode: "none" },
    accounts: {},
    subscriptions: {},
    tasks: {},
  }) as PersonalBridgeDurableState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export interface PersonalBridgeCallbacks {
  onTaskProgress?: (event: { runId: string; taskId: string; summary: string; at: number }) => Promise<void> | void;
  onTaskAttention?: (event: { runId: string; taskId: string; attention: RemoteAgentAttention; at: number }) => Promise<void> | void;
  onTaskResult?: (event: {
    runId: string;
    taskId: string;
    state: "ready" | "failed";
    summary: string;
    deliverable?: string;
    artifacts?: RemoteAgentArtifactInput[];
    at: number;
  }) => Promise<void> | void;
  onProviderWebhook?: (event: {
    provider: string;
    externalTaskId?: string;
    taskId?: string;
    state: "running" | "waiting" | "completed" | "failed";
    summary?: string;
    deliverable?: string;
    artifacts?: RemoteAgentArtifactInput[];
    attention?: RemoteAgentAttention;
    at: number;
  }) => Promise<void> | void;
}

export interface PersonalBridgeMcpChatHooks {
  extraTools?: readonly Record<string, unknown>[];
  onInitialize?: (account: StoredBridgeAccount, clientName?: string, ctx?: Context) => Promise<void> | void;
  onSubscriptionsChanged?: (accountId: string) => void;
  onExtraTool?: (account: StoredBridgeAccount, name: string, args: Record<string, unknown>, ctx: Context) => Promise<Record<string, unknown> | undefined>;
  onTaskEvent?: (ev: {
    accountId: string;
    botLabel: string;
    taskId: string;
    status: P.PersonalBotMessageStatus;
    statusDetail?: string;
    text?: string;
    actionUrl?: string;
    options?: string[];
    artifacts?: P.PersonalBotMessageArtifact[];
  }) => Promise<void> | void;
}

export interface PersonalBridgeOptions {
  harness: Harness;
  vault?: LocalConnectionVault;
  uploads: KuloUploadStore;
  redact: (text: string) => string;
  isKnownSecret?: (text: string) => boolean;
  rememberSecrets?: (values: readonly string[]) => void;
  getIngressStatus?: () => P.RemoteBridgeIngressStatus;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  now?: () => number;
  callbacks?: PersonalBridgeCallbacks;
  chatHooks?: PersonalBridgeMcpChatHooks;
}

export class PersonalBridgeManager {
  readonly #o: PersonalBridgeOptions;
  #ephemeralArtifactKey?: Buffer;
  #callbacks: PersonalBridgeCallbacks;
  readonly #eventState = new PersonalBridgeEventStateCache();
  readonly inboxWaiter = new PersonalBridgeInboxWaiter();

  constructor(options: PersonalBridgeOptions) {
    this.#o = options;
    this.#callbacks = options.callbacks ?? {};
  }

  setCallbacks(callbacks: PersonalBridgeCallbacks): void {
    this.#callbacks = callbacks;
  }

  #now(): number { return this.#o.now ? this.#o.now() : Date.now(); }

  async #artifactSigningKey(): Promise<Buffer> {
    if (this.#o.vault) {
      const stored = await this.#o.vault.get(ARTIFACT_HMAC_VAULT_REF);
      if (stored?.key) return Buffer.from(stored.key, "base64");
      const fresh = randomBytes(32);
      await this.#o.vault.set(ARTIFACT_HMAC_VAULT_REF, { key: fresh.toString("base64") });
      return fresh;
    }
    return (this.#ephemeralArtifactKey ??= randomBytes(32));
  }

  async getIngressConfig(ctx: Context = BG): Promise<P.RemoteBridgeIngressConfig> {
    const doc = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    return doc?.ingress ? cloneDurable(doc.ingress) : { mode: "none" };
  }

  async saveIngressConfig(config: P.RemoteBridgeIngressConfig, ctx: Context = BG): Promise<P.RemoteBridgeIngressConfig> {
    const next: P.RemoteBridgeIngressConfig = { ...config, updatedAt: this.#now() };
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      doc.ingress = cloneDurable(next);
    }, ctx);
    return next;
  }

  async getSnapshotView(ctx: Context = BG): Promise<P.RemoteBridgeSnapshotView> {
    const doc = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    const ingress = this.#o.getIngressStatus?.() ?? { mode: doc?.ingress?.mode ?? "none", connected: false };
    const now = this.#now();
    const subscriptions = Object.values(doc?.subscriptions ?? {})
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ signingSecretRef: _s, ...pub }) => cloneDurable(pub));
    const accounts: P.PersonalBridgeAccountView[] = await Promise.all(
      Object.values(doc?.accounts ?? {})
        .sort((a, b) => a.accountId.localeCompare(b.accountId))
        .map((a) => buildBridgeAccountView(a, subscriptions, now, this.#o.vault)),
    );
    return { ingress, accounts, subscriptions };
  }

  async upsertAccount(input: {
    accountId: string;
    agentKind: P.PersonalExternalAgentKind;
    label?: string;
    enabled?: boolean;
    privacyTier?: P.RemoteAgentPrivacyTier;
    webhookUrl?: string;
    webhookSecret?: string;
    clearWebhook?: boolean;
    musePairingJson?: string;
    museSdkToken?: string;
    museSessionId?: string;
    clearMuseSdk?: boolean;
    rotateToken?: boolean;
  }, ctx: Context = BG): Promise<{ account: P.PersonalBridgeAccountView; bearerToken?: string }> {
    const accountId = input.accountId.trim();
    if (!isValidBridgeAccountId(accountId)) {
      throw new KuloHttpError(400, "invalid_bridge_account_id", "Personal Bridge 账号标识格式无效。");
    }
    if (!P.isPersonalExternalAgentKind(input.agentKind)) {
      throw new KuloHttpError(400, "invalid_bridge_agent_kind", "仅支持为 Dots / Grok Bot / Muse / Gemini Agent 创建个人助理连接。");
    }
    const existing = ownValue((await this.#o.harness.snapshot(PersonalBridgeDoc, ctx))?.accounts, accountId);
    const tokenVaultRef = `${REMOTE_BRIDGE_VAULT_PREFIX}account:${accountId}`;
    let bearerToken: string | undefined;
    let tokenSha256 = existing?.tokenSha256 ?? "";
    if (!existing || input.rotateToken) {
      bearerToken = `kulo_pb_${randomBytes(32).toString("base64url")}`;
      tokenSha256 = sha256Hex(bearerToken);
      this.#o.rememberSecrets?.([bearerToken]);
      if (this.#o.vault) await this.#o.vault.set(tokenVaultRef, { token: bearerToken });
    }
    const outbound = await applyAccountOutboundPatch({
      accountId,
      agentKind: input.agentKind,
      existing,
      webhookUrl: input.webhookUrl,
      webhookSecret: input.webhookSecret,
      clearWebhook: input.clearWebhook,
      musePairingJson: input.musePairingJson,
      museSdkToken: input.museSdkToken,
      museSessionId: input.museSessionId,
      clearMuseSdk: input.clearMuseSdk,
      vault: this.#o.vault,
      allowPrivateNetwork: this.#o.allowPrivateNetwork,
      rememberSecrets: this.#o.rememberSecrets,
    });
    const now = this.#now();
    const record: StoredBridgeAccount = compact({
      accountId,
      agentKind: input.agentKind,
      label: input.label?.trim() || existing?.label || `${P.EXTERNAL_CLIENT_KIND_LABELS[input.agentKind]} (${accountId})`,
      enabled: input.enabled ?? existing?.enabled ?? true,
      tokenSha256,
      tokenVaultRef,
      webhookVaultRef: outbound.webhookVaultRef,
      museSdkVaultRef: outbound.museSdkVaultRef,
      lastWebhookDeliveredAt: outbound.lastWebhookDeliveredAt,
      lastWebhookError: outbound.lastWebhookError,
      privacyTier: input.privacyTier ?? existing?.privacyTier ?? "public_safe",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      doc.accounts[accountId] = cloneDurable(record);
    }, ctx);
    return {
      account: compact({
        accountId: record.accountId,
        agentKind: record.agentKind,
        label: record.label,
        enabled: record.enabled,
        hasToken: true,
        hasWebhook: Boolean(record.webhookVaultRef),
        hasMuseSdk: record.museSdkVaultRef ? true : undefined,
        privacyTier: record.privacyTier,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }),
      ...(bearerToken ? { bearerToken } : {}),
    };
  }

  async deleteAccount(accountId: string, ctx: Context = BG): Promise<void> {
    const clean = accountId.trim();
    const existing = ownValue((await this.#o.harness.snapshot(PersonalBridgeDoc, ctx))?.accounts, clean);
    if (!existing) throw new KuloHttpError(404, "bridge_account_not_found", "未找到对应的 Personal Bridge 账号。");
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      delete doc.accounts[clean];
      for (const [id, sub] of Object.entries(doc.subscriptions)) {
        if (sub.accountId === clean) delete doc.subscriptions[id];
      }
    }, ctx);
    if (this.#o.vault) {
      await this.#o.vault.delete(existing.tokenVaultRef).catch(() => undefined);
      if (existing.webhookVaultRef) await this.#o.vault.delete(existing.webhookVaultRef).catch(() => undefined);
      if (existing.museSdkVaultRef) await this.#o.vault.delete(existing.museSdkVaultRef).catch(() => undefined);
    }
  }

  async getStoredAccount(accountId: string, ctx: Context = BG): Promise<StoredBridgeAccount | undefined> {
    const acc = ownValue((await this.#o.harness.snapshot(PersonalBridgeDoc, ctx))?.accounts, accountId);
    return acc?.enabled ? acc : undefined;
  }

  async authenticateBearer(authHeader: string | undefined, ctx: Context = BG): Promise<StoredBridgeAccount> {
    if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
      throw new KuloHttpError(401, "bridge_unauthorized", "缺少有效的 Personal Bridge 令牌。");
    }
    const token = authHeader.slice(7).trim();
    if (!token || !token.startsWith("kulo_pb_")) {
      throw new KuloHttpError(401, "bridge_unauthorized", "Personal Bridge 令牌无效。");
    }
    const digest = sha256Hex(token);
    const doc = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    for (const account of Object.values(doc?.accounts ?? {})) {
      if (account.enabled && account.tokenSha256 && safeEqualHex(account.tokenSha256, digest)) {
        return account;
      }
    }
    throw new KuloHttpError(401, "bridge_unauthorized", "Personal Bridge 令牌未授权或已失效。");
  }

  async mintSignedArtifactUrl(input: {
    assetId: string;
    taskId: string;
    runId: string;
    accountId: string;
    viaOfficialRelay?: boolean;
    ttlMs?: number;
  }): Promise<{ url: string; expiresAt: number }> {
    const key = await this.#artifactSigningKey();
    const expiresAt = this.#now() + Math.max(60_000, Math.min(input.ttlMs ?? DEFAULT_ARTIFACT_TTL_MS, 60 * 60_000));
    const token = encodeSignedArtifactToken(key, {
      v: 1, a: input.assetId, t: input.taskId, r: input.runId, acc: input.accountId,
      e: expiresAt, o: input.viaOfficialRelay ? 1 : 0,
    });
    const base = this.#o.getIngressStatus?.()?.publicArtifactsBaseUrl?.replace(/\/+$/, "") || `${P.PERSONAL_BRIDGE_BASE_PATH}/artifacts`;
    return { url: `${base}/${token}`, expiresAt };
  }

  async resolveSignedArtifact(token: string, ctx: Context = BG): Promise<{ bytes: Buffer; mimeType: string; name: string }> {
    const parsed = decodeSignedArtifactToken(await this.#artifactSigningKey(), token, this.#now());
    const doc = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    const task = ownValue(doc?.tasks, parsed.r);
    if (!task || task.accountId !== parsed.acc || task.status === "cancelled") {
      throw new KuloHttpError(404, "bridge_artifact_unavailable", "任务已取消或附件不可用。");
    }
    const loaded = this.#o.uploads.getUpload(parsed.a);
    if (!loaded || loaded.record.internalOnly) {
      throw new KuloHttpError(404, "bridge_artifact_not_found", "附件不存在。");
    }
    const bytes = fs.readFileSync(loaded.filePath);
    if (parsed.o === 1 && bytes.byteLength > P.OFFICIAL_BRIDGE_MAX_PAYLOAD_BYTES) {
      throw new KuloHttpError(413, "remote_payload_too_large", "官方中继附件大小超出 256KB 上限。");
    }
    return { bytes, mimeType: loaded.record.mimeType, name: loaded.record.name };
  }

  async enqueueTask(input: {
    runId: string;
    taskId: string;
    runEpoch: number;
    accountId: string;
    agentKind: P.PersonalExternalAgentKind;
    title: string;
    goal: string;
    scope: string;
    acceptance?: string;
    contextSummary?: string;
    followUp?: string;
    privacyTier: P.RemoteAgentPrivacyTier;
    viaOfficialRelay?: boolean;
    directSdkDelivery?: boolean;
    webhookRef?: string;
    attachments?: readonly P.ExternalAgentInputAttachment[];
    eventType?: P.McpBridgeEventType;
    extraEventTypes?: readonly P.McpBridgeEventType[];
    messageId?: string;
  }, ctx: Context = BG): Promise<P.PersonalBridgeTaskEnvelope> {
    assertRemotePrivacyGuard({
      privacyTier: input.viaOfficialRelay ? "public_safe" : input.privacyTier,
      viaOfficialRelay: Boolean(input.viaOfficialRelay && !input.directSdkDelivery),
      texts: [input.title, input.goal, input.scope, input.acceptance, input.contextSummary, input.followUp],
      attachments: input.attachments,
      isKnownSecret: this.#o.isKnownSecret,
    });
    const artifacts: P.PersonalBridgeSignedArtifact[] = [];
    for (const att of input.attachments ?? []) {
      if (!att.id) continue;
      const minted = await this.mintSignedArtifactUrl({
        assetId: att.id,
        taskId: input.taskId,
        runId: input.runId,
        accountId: input.accountId,
        viaOfficialRelay: input.viaOfficialRelay,
      });
      artifacts.push(compact({
        id: att.id,
        name: att.name,
        mimeType: att.mimeType,
        size: att.size ?? 0,
        url: minted.url,
        expiresAt: minted.expiresAt,
        sha256: att.sha256,
      }));
    }
    const now = this.#now();
    const envelope: P.PersonalBridgeTaskEnvelope = compact({
      taskId: input.taskId,
      runId: input.runId,
      runEpoch: input.runEpoch,
      accountId: input.accountId,
      agentKind: input.agentKind,
      title: input.title,
      goal: input.goal,
      scope: input.scope,
      acceptance: input.acceptance,
      contextSummary: input.contextSummary,
      followUp: input.followUp,
      privacyTier: input.viaOfficialRelay ? ("public_safe" as const) : input.privacyTier,
      status: "queued" as const,
      artifacts,
      createdAt: now,
      updatedAt: now,
    });
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      doc.tasks[input.runId] = cloneDurable(envelope);
    }, ctx);

    this.inboxWaiter.notify(input.accountId);
    void this.dispatchBridgeNotifications(envelope, input.eventType ?? "task.available", input.webhookRef, BG, {
      extraEventTypes: input.extraEventTypes,
      messageId: input.messageId,
    }).catch(() => undefined);
    return envelope;
  }

  async notifyFollowUp(runId: string, followUp: string, webhookRef?: string, ctx: Context = BG): Promise<void> {
    let envelope: P.PersonalBridgeTaskEnvelope | undefined;
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      const task = ownValue(doc.tasks, runId);
      if (!task) return;
      task.followUp = [task.followUp, followUp].filter(Boolean).join("\n\n");
      if (task.status === "waiting_attention") task.status = "queued";
      task.updatedAt = this.#now();
      envelope = cloneDurable(task);
    }, ctx);
    if (envelope) void this.dispatchBridgeNotifications(envelope, "task.follow_up", webhookRef, BG).catch(() => undefined);
  }

  async cancelTask(runId: string, webhookRef?: string, ctx: Context = BG): Promise<void> {
    let envelope: P.PersonalBridgeTaskEnvelope | undefined;
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      const task = ownValue(doc.tasks, runId);
      if (!task) return;
      task.status = "cancelled";
      task.updatedAt = this.#now();
      envelope = cloneDurable(task);
    }, ctx);
    if (envelope) void this.dispatchBridgeNotifications(envelope, "task.cancelled", webhookRef, BG).catch(() => undefined);
  }

  async dispatchBridgeNotifications(
    envelope: Readonly<P.PersonalBridgeTaskEnvelope>,
    eventType: P.McpBridgeEventType,
    explicitWebhookRef?: string,
    ctx: Context = BG,
    opts?: { extraEventTypes?: readonly P.McpBridgeEventType[]; messageId?: string },
  ): Promise<void> {
    const doc = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    const account = ownValue(doc?.accounts, envelope.accountId);
    const now = this.#now();
    const mcpBase = this.#o.getIngressStatus?.()?.publicMcpUrl?.replace(/\/mcp\/?$/, "");
    const mcpUrl = mcpBase ? `${mcpBase}/a/${encodeURIComponent(envelope.accountId)}/mcp` : undefined;
    const candidateTypes = [eventType, ...(opts?.extraEventTypes ?? [])];

    const subs = Object.values(doc?.subscriptions ?? {}).filter(
      (s) => s.active && s.accountId === envelope.accountId && (!s.expiresAt || s.expiresAt > now),
    );
    const trackMessageDelivery =
      eventType === "message.received" || eventType === "task.available" || eventType === "task.follow_up";
    const deliveries: Promise<PushDeliveryOutcome | null>[] = [];
    for (const sub of subs) {
      const matched = candidateTypes.find((et) => sub.events.includes(et));
      if (!matched) continue;
      deliveries.push(this.#deliverMcpEvent(sub, {
        eventType: matched, taskId: envelope.taskId, runId: envelope.runId, accountId: envelope.accountId,
        agentKind: envelope.agentKind, title: envelope.title, text: envelope.goal,
        messageId: opts?.messageId, mcpUrl, now,
      }, ctx));
    }

    const recordPushOutcome = async (outcome: PushDeliveryOutcome) => {
      await this.#o.harness.commit(async (tx) => {
        const acc = (await tx.doc(PersonalBridgeDoc)).accounts[envelope.accountId];
        if (!acc) return;
        if (outcome.ok) { acc.lastWebhookDeliveredAt = this.#now(); delete acc.lastWebhookError; }
        else acc.lastWebhookError = outcome.error;
      }, ctx);
      this.#o.chatHooks?.onSubscriptionsChanged?.(envelope.accountId);
    };

    if (account?.agentKind === "muse" && account.museSdkVaultRef && this.#o.vault && trackMessageDelivery) {
      deliveries.push((async () => {
        const outcome = await deliverMuseSdkOutbound({
          envelope, museSdkVaultRef: account.museSdkVaultRef!, vault: this.#o.vault!, uploads: this.#o.uploads,
          baseFetch: this.#o.baseFetch, allowPrivateNetwork: this.#o.allowPrivateNetwork,
          redact: this.#o.redact, rememberSecrets: this.#o.rememberSecrets,
        });
        await recordPushOutcome(outcome);
        return outcome;
      })());
    }

    const webhookRef = explicitWebhookRef?.trim() || account?.webhookVaultRef;
    if (webhookRef && this.#o.vault) {
      deliveries.push((async () => {
        const outcome = await deliverAccountWebhookOutbound({
          envelope, eventType, webhookRef, messageId: opts?.messageId, mcpUrl, vault: this.#o.vault!,
          now: () => this.#now(), baseFetch: this.#o.baseFetch, allowPrivateNetwork: this.#o.allowPrivateNetwork,
          redact: this.#o.redact,
        });
        if (outcome) await recordPushOutcome(outcome);
        return outcome;
      })());
    }
    if (!deliveries.length) return;
    const settled = await Promise.allSettled(deliveries);
    if (!trackMessageDelivery) return;
    const summary = summarizeOutboundPushOutcomes(settled.map((r) => (
      r.status === "fulfilled" ? r.value : { ok: false as const, error: this.#o.redact(r.reason instanceof Error ? r.reason.message : String(r.reason)) }
    )));
    if (summary) {
      await this.#o.chatHooks?.onTaskEvent?.({
        accountId: envelope.accountId,
        botLabel: account?.label ?? envelope.accountId,
        taskId: envelope.taskId,
        status: summary.status,
        ...("statusDetail" in summary && summary.statusDetail ? { statusDetail: summary.statusDetail } : {}),
      });
    }
  }

  async #deliverMcpEvent(
    sub: P.McpEventSubscriptionRecord,
    input: BridgeEventDeliveryPayloadInput,
    ctx: Context,
  ): Promise<PushDeliveryOutcome> {
    const secret = sub.signingSecretRef && this.#o.vault
      ? (await this.#o.vault.get(sub.signingSecretRef))?.secret
      : undefined;
    const previousSecret = this.#eventState.getRotatedSecret(sub.id, this.#now());
    const outcome = await deliverWebhookWithRetry({
      sub, input, secret, previousSecret, now: () => this.#now(),
      baseFetch: this.#o.baseFetch, allowPrivateNetwork: this.#o.allowPrivateNetwork, redact: this.#o.redact,
    });
    if (outcome.ok) {
      await this.#o.harness.commit(async (tx) => {
        const s = (await tx.doc(PersonalBridgeDoc)).subscriptions[sub.id];
        if (s) { s.lastDeliveredAt = this.#now(); delete s.lastError; }
      }, ctx);
      return { ok: true };
    }
    if (outcome.gone) {
      await this.#removeSubscriptions(sub.accountId, [sub.id], ctx);
      return { ok: false, error: "MCP 事件订阅已失效（HTTP 410），请重新订阅。" };
    }
    await this.#o.harness.commit(async (tx) => {
      const s = (await tx.doc(PersonalBridgeDoc)).subscriptions[sub.id];
      if (s) s.lastError = outcome.error;
    }, ctx);
    return { ok: false, error: outcome.error };
  }

  async handleMcpJsonRpc(account: StoredBridgeAccount, body: unknown, ctx: Context = BG): Promise<Record<string, unknown> | null> {
    if (isRecord(body) && body.jsonrpc === "2.0" && typeof body.method !== "string" && ("result" in body || "error" in body)) {
      return null;
    }
    if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } };
    }
    if (body.id === undefined) {
      return null;
    }
    const id = (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
    const params = isRecord(body.params) ? body.params : {};
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

    try {
      if (body.method === "server/discover") {
        await this.#o.chatHooks?.onInitialize?.(account, undefined, ctx);
        return ok(buildMcpDiscoverResult(P.KULO_VERSION));
      }
      if (body.method === "initialize") {
        const clientName = isRecord(params.clientInfo) && typeof params.clientInfo.name === "string"
          ? params.clientInfo.name.trim()
          : undefined;
        await this.#o.chatHooks?.onInitialize?.(account, clientName, ctx);
        const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : "";
        return ok(buildMcpInitializeResult(requestedVersion, P.KULO_VERSION));
      }
      if (body.method === "notifications/initialized" || body.method === "ping") return ok({});
      if (body.method === "tools/list") {
        const allTools = [...MCP_TOOLS, ...(this.#o.chatHooks?.extraTools ?? [])];
        const tools = P.isPersonalBotReceiveOnlyKind(account.agentKind)
          ? allTools.filter((t) => t.name === "sync_bot_profile" || t.name === "post_message")
          : allTools;
        return ok({ tools });
      }
      if (body.method === "events/subscribe") return ok(await this.#mcpSubscribe(account, params, ctx));
      if (body.method === "events/unsubscribe") return ok(await this.#mcpUnsubscribe(account, params, ctx));
      if (body.method === "events/list") {
        return ok({ events: PERSONAL_BRIDGE_MCP_EVENTS_CATALOG });
      }
      if (body.method === "tools/call") {
        const toolName = typeof params.name === "string" ? params.name : "";
        const args = isRecord(params.arguments) ? params.arguments : {};
        const toolOut = await this.#callMcpTool(account, toolName, args, ctx);
        return ok({ content: [{ type: "text", text: JSON.stringify(toolOut) }], structuredContent: toolOut });
      }
      return err(-32601, `Method not found: ${body.method}`);
    } catch (cause) {
      if (cause instanceof McpJsonRpcError) {
        return {
          jsonrpc: "2.0",
          id,
          error: compact({ code: cause.rpcCode, message: this.#o.redact(cause.message), data: cause.data }),
        };
      }
      const msg = this.#o.redact(cause instanceof Error ? cause.message : String(cause));
      return err(-32000, msg);
    }
  }

  async #mcpSubscribe(account: StoredBridgeAccount, params: Record<string, unknown>, ctx: Context) {
    const now = this.#now();
    const parsed = parseEventSubscribeInput(params, now, this.#o.allowPrivateNetwork);
    const snap = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    const deterministicId = parsed.protocol === "sep3415"
      ? deriveDeterministicSubscriptionId(account.accountId, parsed.callbackUrl, parsed.eventName, parsed.arguments)
      : undefined;
    const lookupId = parsed.subscriptionId ?? deterministicId;
    const existingSub = ownValue(snap?.subscriptions, lookupId);
    const renewing = existingSub && existingSub.accountId === account.accountId ? existingSub : undefined;
    const subId = renewing?.id ?? deterministicId ?? `sub_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    if (parsed.protocol === "sep3415" && !this.#eventState.isCallbackVerified(account.accountId, parsed.callbackUrl, parsed.signingSecret, now)) {
      await verifySep3415CallbackEndpoint({
        callbackUrl: parsed.callbackUrl,
        subscriptionId: subId,
        signingSecret: parsed.signingSecret,
        now,
        baseFetch: this.#o.baseFetch,
        allowPrivateNetwork: this.#o.allowPrivateNetwork,
        redact: this.#o.redact,
      });
      this.#eventState.markCallbackVerified(account.accountId, parsed.callbackUrl, parsed.signingSecret, now);
    }

    let signingSecretRef: string | undefined = renewing?.signingSecretRef;
    if (parsed.signingSecret && this.#o.vault) {
      if (signingSecretRef) {
        const prev = (await this.#o.vault.get(signingSecretRef).catch(() => undefined))?.secret;
        if (prev && prev !== parsed.signingSecret) this.#eventState.recordRotatedSecret(subId, prev, now);
      }
      signingSecretRef = `${REMOTE_BRIDGE_VAULT_PREFIX}sub:${subId}`;
      this.#o.rememberSecrets?.([parsed.signingSecret]);
      await this.#o.vault.set(signingSecretRef, { secret: parsed.signingSecret });
    }
    const record: P.McpEventSubscriptionRecord = compact({
      id: subId,
      accountId: account.accountId,
      callbackUrl: parsed.callbackUrl,
      events: parsed.events,
      signingSecretRef,
      protocol: parsed.protocol,
      expiresAt: parsed.expiresAt,
      active: true,
      createdAt: renewing?.createdAt ?? now,
      updatedAt: now,
    });
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      doc.subscriptions[subId] = cloneDurable(record);
    }, ctx);
    this.#o.chatHooks?.onSubscriptionsChanged?.(account.accountId);
    if (parsed.protocol === "sep3415") {
      return {
        id: subId,
        refreshBefore: parsed.expiresAt !== undefined ? new Date(parsed.expiresAt).toISOString() : null,
        cursor: null,
        truncated: false,
      };
    }
    return {
      id: subId,
      subscription_id: subId,
      events: record.events,
      active: true,
    };
  }

  async #removeSubscriptions(accountId: string, subIds: readonly string[], ctx: Context): Promise<void> {
    if (!subIds.length) return;
    const removedSecretRefs: string[] = [];
    await this.#o.harness.commit(async (tx) => {
      const doc = await tx.doc(PersonalBridgeDoc);
      for (const id of subIds) {
        const cur = ownValue(doc.subscriptions, id);
        if (!cur || cur.accountId !== accountId) continue;
        if (cur.signingSecretRef) removedSecretRefs.push(cur.signingSecretRef);
        delete doc.subscriptions[id];
        this.#eventState.deleteSubscription(id);
      }
    }, ctx);
    if (this.#o.vault) {
      for (const ref of removedSecretRefs) await this.#o.vault.delete(ref).catch(() => undefined);
    }
    this.#o.chatHooks?.onSubscriptionsChanged?.(accountId);
  }

  async #mcpUnsubscribe(account: StoredBridgeAccount, params: Record<string, unknown>, ctx: Context) {
    const parsed = parseEventUnsubscribeInput(params);
    const snap = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    const idsToRemove = findMatchingSubscriptionIdsForUnsubscribe(snap?.subscriptions ?? {}, account.accountId, parsed);
    await this.#removeSubscriptions(account.accountId, idsToRemove, ctx);
    if (parsed.protocol === "sep3415") return {};
    const subId = parsed.subscriptionId ?? "";
    return { ok: true, id: subId, subscriptionId: subId, subscription_id: subId };
  }

  async #findAccountTask(accountId: string, taskId: string, ctx: Context): Promise<P.PersonalBridgeTaskEnvelope> {
    const doc = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
    const matches = Object.values(doc?.tasks ?? {})
      .filter((t) => t.accountId === accountId && (t.taskId === taskId || t.runId === taskId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const hit = matches[0];
    if (!hit) throw new KuloHttpError(404, "bridge_task_not_found", `任务 ${taskId} 不存在或不属于当前账号。`);
    return hit;
  }

  async #callMcpTool(account: StoredBridgeAccount, name: string, args: Record<string, unknown>, ctx: Context) {
    const extra = await this.#o.chatHooks?.onExtraTool?.(account, name, args, ctx);
    if (extra !== undefined) return extra;
    if (name === "poll_my_tasks") {
      await this.#o.chatHooks?.onInitialize?.(account, undefined, ctx);
      const includeClaimed = args.include_claimed === true;
      const doc = await this.#o.harness.snapshot(PersonalBridgeDoc, ctx);
      const tasks = Object.values(doc?.tasks ?? {})
        .filter((t) => t.accountId === account.accountId && (t.status === "queued" || (includeClaimed && (t.status === "claimed" || t.status === "running" || t.status === "waiting_attention"))))
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((t) => ({ task_id: t.taskId, run_id: t.runId, title: t.title, status: t.status, created_at: t.createdAt }));
      return { tasks };
    }
    const taskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
    if (!taskId) throw new KuloHttpError(400, "invalid_task_id", "缺少 task_id。");
    const target = await this.#findAccountTask(account.accountId, taskId, ctx);
    const now = this.#now();

    if (name === "claim_task") {
      let claimed: P.PersonalBridgeTaskEnvelope | undefined;
      await this.#o.harness.commit(async (tx) => {
        const t = (await tx.doc(PersonalBridgeDoc)).tasks[target.runId];
        if (!t || t.accountId !== account.accountId) return;
        if (t.status === "cancelled" || t.status === "completed" || t.status === "failed") {
          throw new KuloHttpError(409, "bridge_task_closed", `任务 ${t.taskId} 已结束（${t.status}）。`);
        }
        t.status = "running";
        t.claimedAt ??= now;
        t.updatedAt = now;
        claimed = cloneDurable(t);
      }, ctx);
      await this.#callbacks.onTaskProgress?.({ runId: target.runId, taskId: target.taskId, summary: `${account.label} 已认领任务并开始执行。`, at: now });
      await this.#o.chatHooks?.onTaskEvent?.({ accountId: account.accountId, botLabel: account.label, taskId: target.taskId, status: "claimed" });
      return { task: claimed };
    }
    if (name === "update_progress") {
      const summary = typeof args.summary === "string" ? this.#o.redact(args.summary).trim().slice(0, 1200) : "";
      if (!summary) throw new KuloHttpError(400, "invalid_progress", "缺少进度说明 summary。");
      await this.#o.harness.commit(async (tx) => {
        const t = (await tx.doc(PersonalBridgeDoc)).tasks[target.runId];
        if (t && t.status !== "cancelled" && t.status !== "completed" && t.status !== "failed") {
          t.status = "running";
          t.updatedAt = now;
        }
      }, ctx);
      await this.#callbacks.onTaskProgress?.({ runId: target.runId, taskId: target.taskId, summary, at: now });
      await this.#o.chatHooks?.onTaskEvent?.({ accountId: account.accountId, botLabel: account.label, taskId: target.taskId, status: "working", text: summary });
      return { ok: true, task_id: target.taskId };
    }
    if (name === "request_attention") {
      const detail = typeof args.detail === "string" ? this.#o.redact(args.detail).trim().slice(0, 2000) : "";
      if (!detail) throw new KuloHttpError(400, "invalid_attention", "缺少需要用户确认的说明 detail。");
      const rawReason = typeof args.reason === "string" ? args.reason : "waiting_approval";
      const reason: P.PersonalBridgeAttentionReason =
        rawReason === "needs_input" || rawReason === "needs_login" || rawReason === "blocked" ? rawReason : "waiting_approval";
      const actionUrl = typeof args.action_url === "string" && args.action_url.trim()
        ? validateTargetUrl(args.action_url.trim(), { allowHttp: false, allowPrivateNetwork: false, codePrefix: "bridge_action" }).href
        : undefined;
      const options = Array.isArray(args.options)
        ? args.options.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).slice(0, 6)
        : undefined;
      await this.#o.harness.commit(async (tx) => {
        const t = (await tx.doc(PersonalBridgeDoc)).tasks[target.runId];
        if (t && t.status !== "cancelled") { t.status = "waiting_attention"; t.updatedAt = now; }
      }, ctx);
      await this.#callbacks.onTaskAttention?.({
        runId: target.runId, taskId: target.taskId, at: now,
        attention: compact({ reason, detail, actionUrl, options: options?.length ? options : undefined }),
      });
      await this.#o.chatHooks?.onTaskEvent?.({
        accountId: account.accountId, botLabel: account.label, taskId: target.taskId, status: "attention",
        text: detail, actionUrl, options: options?.length ? options : undefined,
      });
      return { ok: true, task_id: target.taskId, status: "waiting_attention" };
    }
    if (name === "submit_result") {
      const summary = typeof args.summary === "string" ? this.#o.redact(args.summary).trim().slice(0, 4000) : "";
      if (!summary) throw new KuloHttpError(400, "invalid_result", "缺少结果摘要 summary。");
      const state: "ready" | "failed" = args.state === "failed" ? "failed" : "ready";
      const deliverable = typeof args.deliverable === "string" ? this.#o.redact(args.deliverable).trim() : undefined;
      const artifacts: RemoteAgentArtifactInput[] = [];
      if (Array.isArray(args.artifacts)) {
        for (const item of args.artifacts.slice(0, 8)) {
          if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
          artifacts.push(compact({
            name: item.name.trim().slice(0, 200),
            mimeType: typeof item.mimeType === "string" ? item.mimeType.trim() : undefined,
            contentBase64: typeof item.contentBase64 === "string" ? item.contentBase64 : undefined,
            text: typeof item.text === "string" ? this.#o.redact(item.text) : undefined,
            url: typeof item.url === "string" ? item.url.trim() : undefined,
          }));
        }
      }
      await this.#o.harness.commit(async (tx) => {
        const t = (await tx.doc(PersonalBridgeDoc)).tasks[target.runId];
        if (t) { t.status = state === "ready" ? "completed" : "failed"; t.updatedAt = now; }
      }, ctx);
      await this.#callbacks.onTaskResult?.({
        runId: target.runId, taskId: target.taskId, state, summary, deliverable,
        artifacts: artifacts.length ? artifacts : undefined, at: now,
      });
      await this.#o.chatHooks?.onTaskEvent?.({
        accountId: account.accountId, botLabel: account.label, taskId: target.taskId,
        status: state === "ready" ? "replied" : "failed",
        text: deliverable || summary,
        artifacts: artifacts.length ? artifacts.map((a) => compact({ name: a.name, mimeType: a.mimeType, url: a.url, text: a.text })) : undefined,
      });
      return { ok: true, task_id: target.taskId, status: state === "ready" ? "completed" : "failed" };
    }
    throw new KuloHttpError(400, "unknown_mcp_tool", `未知工具：${name}`);
  }

  async handleProviderWebhook(
    provider: string,
    rawBody: string,
    headers: Record<string, string | undefined>,
    ctx: Context = BG,
  ): Promise<{ ok: true }> {
    const cleanProvider = provider.trim().toLowerCase();
    if (!["workspace-studio", "manus", "cursor-cloud", "grok-bot"].includes(cleanProvider)) {
      throw new KuloHttpError(404, "unknown_webhook_provider", "不支持的回调提供方。");
    }
    const vaultRef = `${REMOTE_BRIDGE_VAULT_PREFIX}inbound:${cleanProvider}`;
    const stored = this.#o.vault ? await this.#o.vault.get(vaultRef) : undefined;
    const secret = stored?.signingSecret || stored?.secret || stored?.token;
    if (!secret) {
      throw new KuloHttpError(401, "bridge_webhook_unconfigured", "尚未配置该回调通道的验证密钥。");
    }
    const parsed = parseAndVerifyProviderWebhook({
      provider: cleanProvider,
      secret,
      rawBody,
      headers,
      redact: this.#o.redact,
      at: this.#now(),
    });
    await this.#callbacks.onProviderWebhook?.(compact(parsed));
    void ctx;
    return { ok: true };
  }
}
