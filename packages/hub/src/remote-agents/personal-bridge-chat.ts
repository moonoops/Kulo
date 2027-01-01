import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { compact, isRecord } from "../core/validation.js";
import { cloneDurable } from "../ticket-card-view.js";
import {
  allocatePersonalBotAccountId,
  buildPersonalBotConnectGuide,
  buildPersonalBotWakeupPrompt,
  PERSONAL_BOT_CHAT_MCP_TOOLS,
  PERSONAL_BOT_DEFAULTS,
  resolveBridgeEndpointBase,
  type PersonalBotPresetDefaults,
} from "./personal-bot-defs.js";

export {
  allocatePersonalBotAccountId,
  buildPersonalBotConnectGuide,
  buildPersonalBotWakeupPrompt,
  PERSONAL_BOT_CHAT_MCP_TOOLS,
  PERSONAL_BOT_DEFAULTS,
  resolveBridgeEndpointBase,
  type PersonalBotPresetDefaults,
};

export const MAX_MESSAGES_PER_BOT = 300;
const STALE_TITLED_BRIEFING_SETTLE_MS = 15 * 60_000;

/**
 * Settles historical queued/active user messages that are already superseded
 * by a later bot reply or a later replied user message.
 */
export function reconcilePersonalBotMessages(
  messages: readonly P.PersonalBotMessageRecord[],
  now: number,
): { messages: P.PersonalBotMessageRecord[]; changed: boolean } {
  let convergeCutoff = -1;
  let latestTitledBotAt = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.direction === "bot") {
      if (m.title && !m.taskId) {
        if (m.createdAt > latestTitledBotAt) latestTitledBotAt = m.createdAt;
      } else if (convergeCutoff < 0) {
        convergeCutoff = i;
      }
    } else if (m.direction === "user" && m.status === "replied" && convergeCutoff < 0) {
      convergeCutoff = i;
    }
  }
  let changed = false;
  const next = messages.map((m, idx) => {
    if (m.direction !== "user") return m;
    const beforeReply = idx < convergeCutoff && (m.status === "queued" || m.status === "claimed" || m.status === "working");
    const beforeOldBriefing = m.status === "queued"
      && latestTitledBotAt > m.createdAt
      && latestTitledBotAt - m.createdAt >= STALE_TITLED_BRIEFING_SETTLE_MS;
    if (!beforeReply && !beforeOldBriefing) return m;
    changed = true;
    const updated: P.PersonalBotMessageRecord = { ...m, status: "delivered", updatedAt: Math.max(now, m.updatedAt) };
    delete updated.statusDetail;
    return updated;
  });
  return { messages: changed ? next : [...messages], changed };
}

function canTransitionMessageStatus(
  current: P.PersonalBotMessageStatus,
  next: P.PersonalBotMessageStatus,
): boolean {
  if (next === "delivered") return current === "queued";
  if (next === "failed") return current === "queued" || current === "delivered" || current === "claimed" || current === "working";
  if (next === "claimed") return current === "queued" || current === "delivered";
  if (next === "working") return current === "queued" || current === "delivered" || current === "claimed";
  return true;
}

export interface StoredPersonalBotProfile {
  displayName?: string;
  bio?: string;
  avatarUrl?: string;
  customDisplayName?: boolean;
  customAvatarUrl?: boolean;
  capabilities?: string[];
  profileSyncedAt?: number;
  lastSeenAt?: number;
  connected?: boolean;
  transport?: P.PersonalBridgeTransport;
  localCdpUrl?: string;
  localBotId?: string;
}

interface PersonalBotChatDurableState {
  profiles: Record<string, StoredPersonalBotProfile>;
  messages: Record<string, P.PersonalBotMessageRecord[]>;
  readAt: Record<string, number>;
  readThroughId?: Record<string, string>;
}

function readIndex(messages: readonly P.PersonalBotMessageRecord[], throughId?: string, readAt = 0) {
  // Historic replies can share a timestamp. If the exact cursor aged out of
  // the retained suffix, all remaining replies came after it.
  return throughId ? messages.findIndex(m => m.id === throughId) : messages.findLastIndex(m => m.createdAt <= readAt);
}

function unreadAfter(messages: readonly P.PersonalBotMessageRecord[], index: number) {
  return messages.filter((m, i) => i > index && m.direction === "bot").length;
}

export const PersonalBotChatDoc = defineDoc<PersonalBotChatDurableState & JsonObject>({
  kind: "kulo.personal-bot-chat",
  version: 1,
  scope: "session",
  initial: () => ({ profiles: {}, messages: {}, readAt: {} }) as PersonalBotChatDurableState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export interface PersonalBotChatOptions {
  harness: Harness;
  redact: (text: string) => string;
  onChanged?: (accountId: string) => void;
  waitForInbox?: (accountId: string, timeoutMs: number) => Promise<boolean>;
  onInboundBotMessage?: (event: {
    accountId: string;
    botName: string;
    title?: string;
    text: string;
    at: number;
  }) => void;
  now?: () => number;
}

const isIconAvatar = (value: string) => value.startsWith("icon:avatar-")
  ? P.KULO_AVATAR_PRESET_RE.test(value.slice("icon:avatar-".length))
  : /^icon:[a-z0-9-]{1,32}$/.test(value);
export const UPLOAD_AVATAR_RE = /^\/api\/uploads\/(att_[a-z0-9_]{6,48})$/;

function sanitizeRemoteAvatarUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim() || raw.trim().length > 1024) return undefined;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeStoredAvatarUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return undefined;
  if (isIconAvatar(trimmed) || UPLOAD_AVATAR_RE.test(trimmed)) return trimmed;
  return sanitizeRemoteAvatarUrl(trimmed);
}

export function normalizeOwnerAvatarUrl(raw: string): { avatarUrl?: string; uploadId?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { avatarUrl: undefined };
  if (trimmed.length > 1024) {
    throw new KuloHttpError(400, "invalid_bot_avatar", "头像地址过长。");
  }
  if (isIconAvatar(trimmed)) return { avatarUrl: trimmed };
  const uploadMatch = UPLOAD_AVATAR_RE.exec(trimmed);
  if (uploadMatch) return { avatarUrl: trimmed, uploadId: uploadMatch[1] };
  const httpsUrl = sanitizeRemoteAvatarUrl(trimmed);
  if (httpsUrl) return { avatarUrl: httpsUrl };
  throw new KuloHttpError(400, "invalid_bot_avatar", "头像地址无效，请上传图片、选择内置图标或填写 HTTPS 图片链接。");
}

export class PersonalBotChatStore {
  readonly #o: PersonalBotChatOptions;

  constructor(options: PersonalBotChatOptions) {
    this.#o = options;
  }

  #now(): number { return this.#o.now ? this.#o.now() : Date.now(); }

  accountMcpUrl(publicBaseUrl: string | undefined, accountId: string): string | undefined {
    const clean = publicBaseUrl?.replace(/\/+$/, "");
    if (!clean) return undefined;
    return `${clean}/a/${encodeURIComponent(accountId)}/mcp`;
  }

  async enrichAccounts(
    accounts: readonly P.PersonalBridgeAccountView[],
    publicBaseUrl: string | undefined,
    ctx: Context = BG,
  ): Promise<P.PersonalBridgeAccountView[]> {
    const doc = await this.#o.harness.snapshot(PersonalBotChatDoc, ctx);
    return accounts.map((acc) => {
      const prof = doc?.profiles?.[acc.accountId];
      const msgs = doc?.messages?.[acc.accountId] ?? [];
      const unreadCount = unreadAfter(msgs, readIndex(msgs, doc?.readThroughId?.[acc.accountId], doc?.readAt?.[acc.accountId]));
      const last = msgs.at(-1);
      const defaults = PERSONAL_BOT_DEFAULTS[acc.agentKind];
      const displayName = prof?.displayName?.trim() || acc.label?.trim() || defaults.defaultName;
      const bio = prof?.bio?.trim() || defaults.defaultBio;
      return compact({
        ...acc,
        label: displayName,
        displayName,
        bio,
        avatarUrl: prof?.avatarUrl,
        capabilities: prof?.capabilities,
        profileSyncedAt: prof?.profileSyncedAt,
        lastSeenAt: prof?.lastSeenAt,
        connected: Boolean(prof?.connected || prof?.lastSeenAt),
        unreadCount,
        lastMessagePreview: last
          ? (last.title
            ? `${last.title}：${last.text}`
            : (last.text || (last.artifacts?.length ? `[图片] ${last.artifacts[0]!.name}` : ""))).slice(0, 120)
          : undefined,
        lastMessageAt: last?.createdAt,
        transport: prof?.transport ?? "remote_bridge",
        localCdpUrl: prof?.localCdpUrl,
        localBotId: prof?.localBotId,
        mcpUrl: this.accountMcpUrl(publicBaseUrl, acc.accountId),
      });
    });
  }

  async updateProfile(
    accountId: string,
    patch: Partial<StoredPersonalBotProfile>,
    ctx: Context = BG,
  ): Promise<StoredPersonalBotProfile> {
    let saved: StoredPersonalBotProfile = {};
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const cur = d.profiles[accountId] ?? {};
      const next: StoredPersonalBotProfile = compact({
        ...cur,
        ...(patch.displayName !== undefined ? { displayName: patch.displayName.trim().slice(0, 80) || undefined } : {}),
        ...(patch.bio !== undefined ? { bio: patch.bio.trim().slice(0, 400) || undefined } : {}),
        ...(patch.avatarUrl !== undefined ? { avatarUrl: sanitizeStoredAvatarUrl(patch.avatarUrl) } : {}),
        ...(patch.customDisplayName !== undefined ? { customDisplayName: patch.customDisplayName || undefined } : {}),
        ...(patch.customAvatarUrl !== undefined ? { customAvatarUrl: patch.customAvatarUrl || undefined } : {}),
        ...(patch.capabilities !== undefined
          ? { capabilities: patch.capabilities.map((c) => c.trim().slice(0, 60)).filter(Boolean).slice(0, 12) }
          : {}),
        ...(patch.profileSyncedAt !== undefined ? { profileSyncedAt: patch.profileSyncedAt } : {}),
        ...(patch.lastSeenAt !== undefined ? { lastSeenAt: patch.lastSeenAt } : {}),
        ...(patch.connected !== undefined ? { connected: patch.connected } : {}),
        ...(patch.transport !== undefined ? { transport: patch.transport } : {}),
        ...(patch.localCdpUrl !== undefined ? { localCdpUrl: patch.localCdpUrl.trim() || undefined } : {}),
        ...(patch.localBotId !== undefined ? { localBotId: patch.localBotId.trim() || undefined } : {}),
      });
      d.profiles[accountId] = next;
      saved = cloneDurable(next);
    }, ctx);
    this.#o.onChanged?.(accountId);
    return saved;
  }

  async recordHandshake(accountId: string, clientName?: string, ctx: Context = BG): Promise<void> {
    const now = this.#now();
    const cleanClient = clientName?.trim();
    const isGeneric = !cleanClient || /^(mcp|client|unknown|default|node|python|curl|fetch)/i.test(cleanClient);
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const cur = d.profiles[accountId] ?? {};
      d.profiles[accountId] = compact({
        ...cur,
        connected: true,
        lastSeenAt: now,
        ...(!cur.profileSyncedAt && !isGeneric && !cur.displayName ? { displayName: cleanClient!.slice(0, 80) } : {}),
      });
    }, ctx);
    this.#o.onChanged?.(accountId);
  }

  async listMessages(accountId: string, limit?: number, ctx: Context = BG): Promise<P.PersonalBotMessageRecord[]> {
    const doc = await this.#o.harness.snapshot(PersonalBotChatDoc, ctx);
    let list = doc?.messages?.[accountId] ?? [];
    const reconciled = reconcilePersonalBotMessages(list, this.#now());
    if (reconciled.changed) {
      list = reconciled.messages;
      await this.#o.harness.commit(async (tx) => {
        const d = await tx.doc(PersonalBotChatDoc);
        const cur = d.messages[accountId];
        if (!cur?.length) return;
        const again = reconcilePersonalBotMessages(cloneDurable(cur), this.#now());
        if (again.changed) {
          d.messages[accountId] = again.messages;
          list = again.messages;
        }
      }, ctx);
    }
    const safeLimit = Math.max(1, Math.min(MAX_MESSAGES_PER_BOT, Math.floor(limit ?? 100)));
    let start = Math.max(0, list.length - safeLimit);
    // The chat has no older-page action. Keep unread replies reachable even
    // after a long run of outgoing messages. Explicit inbox limits still apply.
    if (limit === undefined && start > 0) {
      const read = readIndex(list, doc?.readThroughId?.[accountId], doc?.readAt?.[accountId]);
      const firstUnread = list.findIndex((m, i) => i > read && m.direction === "bot");
      if (firstUnread >= 0) start = Math.min(start, firstUnread);
    }
    return cloneDurable(list.slice(start));
  }

  async markRead(accountId: string, throughMessageId?: string, ctx: Context = BG) {
    const { changed, ...state } = await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const messages = Object.hasOwn(d.messages, accountId) ? d.messages[accountId]! : [];
      const target = messages.findLastIndex(m => m.direction === "bot" && m.accountId === accountId &&
        (throughMessageId === undefined || m.id === throughMessageId));
      if (target < 0 && throughMessageId !== undefined) {
        throw new KuloHttpError(400, "invalid_bot_read_target", "已读位置必须是该助理的回复。");
      }
      const previous = readIndex(messages, d.readThroughId?.[accountId], d.readAt[accountId]);
      if (target > previous) {
        const reply = messages[target]!;
        d.readAt[accountId] = reply.createdAt;
        d.readThroughId = { ...d.readThroughId, [accountId]: reply.id };
      }
      return {
        changed: target > previous, unreadCount: unreadAfter(messages, Math.max(target, previous)),
        lastMessageAt: messages.at(-1)?.createdAt,
      };
    }, ctx);
    if (changed) this.#o.onChanged?.(accountId);
    return state;
  }

  notifyChanged(accountId: string): void {
    this.#o.onChanged?.(accountId);
  }

  async appendUserMessage(
    accountId: string,
    text: string,
    opts?: {
      taskId?: string;
      status?: P.PersonalBotMessageStatus;
      artifacts?: P.PersonalBotMessageArtifact[];
      notifyChanged?: boolean;
      markRead?: boolean;
    },
    ctx: Context = BG,
  ): Promise<P.PersonalBotMessageRecord> {
    const now = this.#now();
    const baseMsg: P.PersonalBotMessageRecord = compact({
      id: `pbm_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      accountId,
      direction: "user" as const,
      text: this.#o.redact(text).trim().slice(0, 12_000),
      status: opts?.status ?? "queued",
      taskId: opts?.taskId,
      artifacts: opts?.artifacts?.length ? opts.artifacts : undefined,
      createdAt: now,
      updatedAt: now,
    });
    let committed = baseMsg;
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const prevMsgs = d.messages[accountId] ?? [];
      const prevReadAt = d.readAt[accountId] ?? 0;
      const maxMsgAt = prevMsgs.reduce((max, m) => Math.max(max, m.createdAt), 0);
      const at = Math.max(now, prevReadAt, maxMsgAt + 1);
      committed = { ...baseMsg, createdAt: at, updatedAt: at };
      const next = [...prevMsgs, committed].slice(-MAX_MESSAGES_PER_BOT);
      d.messages[accountId] = next;
      if (opts?.markRead !== false) {
        d.readAt[accountId] = at;
        delete d.readThroughId?.[accountId];
      }
    }, ctx);
    if (opts?.notifyChanged !== false) this.#o.onChanged?.(accountId);
    return cloneDurable(committed);
  }

  async updateMessageStatusByTask(
    accountId: string,
    taskId: string,
    status: P.PersonalBotMessageStatus,
    statusDetail?: string,
    ctx: Context = BG,
  ): Promise<void> {
    const now = this.#now();
    const cleanDetail = status === "failed" && statusDetail?.trim()
      ? this.#o.redact(statusDetail).trim().slice(0, 400)
      : undefined;
    let changed = false;
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const arr = d.messages[accountId];
      if (!arr?.length) return;
      const next = arr.map((m) => ({ ...m }));
      for (let i = next.length - 1; i >= 0; i -= 1) {
        const m = next[i]!;
        if (m.direction === "user" && m.taskId === taskId) {
          if (!canTransitionMessageStatus(m.status, status)) break;
          m.status = status;
          if (cleanDetail) m.statusDetail = cleanDetail;
          else delete m.statusDetail;
          m.updatedAt = Math.max(now, m.updatedAt);
          changed = true;
          break;
        }
      }
      if (changed) d.messages[accountId] = next;
      if (status !== "failed") {
        d.profiles[accountId] = compact({ ...(d.profiles[accountId] ?? {}), connected: true, lastSeenAt: now });
      }
    }, ctx);
    if (changed) this.#o.onChanged?.(accountId);
  }

  async prepareUserMessageRetry(
    accountId: string,
    messageId: string,
    newTaskId: string,
    ctx: Context = BG,
  ): Promise<P.PersonalBotMessageRecord> {
    const now = this.#now();
    let updated: P.PersonalBotMessageRecord | undefined;
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const arr = d.messages[accountId];
      if (!arr?.length) throw new KuloHttpError(404, "bridge_message_not_found", "未找到该消息记录。");
      const idx = arr.findIndex((m) => m.id === messageId && m.direction === "user");
      if (idx < 0) throw new KuloHttpError(404, "bridge_message_not_found", "未找到该用户消息记录。");
      const cur = arr[idx]!;
      if (cur.status !== "failed") {
        throw new KuloHttpError(409, "bridge_message_not_failed", "仅发送或执行失败的消息支持重试。");
      }
      const next = cloneDurable(arr);
      const retried: P.PersonalBotMessageRecord = {
        ...next[idx]!,
        status: "queued",
        taskId: newTaskId,
        updatedAt: Math.max(now, cur.updatedAt + 1),
      };
      delete retried.statusDetail;
      next[idx] = retried;
      d.messages[accountId] = next;
      updated = cloneDurable(retried);
    }, ctx);
    return updated!;
  }

  async appendBotMessage(
    accountId: string,
    botName: string,
    input: {
      text: string;
      title?: string;
      status?: P.PersonalBotMessageStatus;
      taskId?: string;
      actionUrl?: string;
      options?: string[];
      artifacts?: P.PersonalBotMessageArtifact[];
    },
    ctx: Context = BG,
  ): Promise<P.PersonalBotMessageRecord> {
    const now = this.#now();
    const cleanText = this.#o.redact(input.text).trim().slice(0, 24_000);
    const cleanTitle = input.title ? this.#o.redact(input.title).trim().slice(0, 160) : undefined;
    const baseMsg: P.PersonalBotMessageRecord = compact({
      id: `pbm_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      accountId,
      direction: "bot" as const,
      text: cleanText,
      title: cleanTitle,
      status: input.status ?? "replied",
      taskId: input.taskId,
      actionUrl: input.actionUrl,
      options: input.options,
      artifacts: input.artifacts,
      createdAt: now,
      updatedAt: now,
    });
    let committed = baseMsg;
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const next = (d.messages[accountId] ?? []).map((m) => ({ ...m }));
      const prevReadAt = d.readAt[accountId] ?? 0;
      const maxMsgAt = next.reduce((max, m) => Math.max(max, m.createdAt), 0);
      const at = Math.max(now, prevReadAt + 1, maxMsgAt + 1);
      committed = { ...baseMsg, createdAt: at, updatedAt: at };
      let matchedIdx = -1;
      if (input.taskId) {
        const targetStatus: P.PersonalBotMessageStatus =
          input.status === "failed" ? "failed" : input.status === "attention" ? "attention" : "replied";
        for (let i = next.length - 1; i >= 0; i -= 1) {
          const prev = next[i]!;
          if (prev.direction === "user" && prev.taskId === input.taskId) {
            prev.status = targetStatus;
            if (targetStatus === "failed" && cleanText) prev.statusDetail = cleanText.slice(0, 400);
            else delete prev.statusDetail;
            prev.updatedAt = Math.max(now, prev.updatedAt);
            matchedIdx = i;
            break;
          }
        }
      }
      const settleBefore = matchedIdx >= 0 ? matchedIdx : next.length;
      const isProactiveTitled = !input.taskId && Boolean(cleanTitle);
      for (let i = 0; i < settleBefore; i += 1) {
        const prev = next[i]!;
        if (prev.direction !== "user") continue;
        const staleQueued = prev.status === "queued" && (!isProactiveTitled || at - prev.createdAt >= STALE_TITLED_BRIEFING_SETTLE_MS);
        const staleActive = (prev.status === "claimed" || prev.status === "working") && !isProactiveTitled;
        if (staleQueued || staleActive) {
          prev.status = "delivered";
          delete prev.statusDetail;
          prev.updatedAt = Math.max(now, prev.updatedAt);
        }
      }
      next.push(committed);
      d.messages[accountId] = next.slice(-MAX_MESSAGES_PER_BOT);
      d.profiles[accountId] = compact({
        ...(d.profiles[accountId] ?? {}),
        connected: true,
        lastSeenAt: Math.max(now, d.profiles[accountId]?.lastSeenAt ?? 0),
      });
    }, ctx);
    this.#o.onChanged?.(accountId);
    this.#o.onInboundBotMessage?.({ accountId, botName, title: cleanTitle, text: cleanText, at: committed.createdAt });
    return cloneDurable(committed);
  }

  async handleChatMcpTool(
    account: { accountId: string; label: string; agentKind: P.PersonalExternalAgentKind },
    toolName: string,
    args: Record<string, unknown>,
    ctx: Context = BG,
  ): Promise<Record<string, unknown> | undefined> {
    if (toolName === "sync_bot_profile") {
      const now = this.#now();
      const doc = await this.#o.harness.snapshot(PersonalBotChatDoc, ctx);
      const cur = doc?.profiles?.[account.accountId];
      const displayName = !cur?.customDisplayName && typeof args.display_name === "string"
        ? args.display_name.trim()
        : undefined;
      const bio = typeof args.bio === "string" ? args.bio.trim() : undefined;
      const avatarUrl = !cur?.customAvatarUrl && typeof args.avatar_url === "string"
        ? sanitizeRemoteAvatarUrl(args.avatar_url)
        : undefined;
      const capabilities = Array.isArray(args.capabilities)
        ? args.capabilities.filter((v): v is string => typeof v === "string")
        : undefined;
      const saved = await this.updateProfile(account.accountId, {
        ...(displayName !== undefined ? { displayName } : {}),
        ...(bio !== undefined ? { bio } : {}),
        ...(avatarUrl !== undefined ? { avatarUrl } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        profileSyncedAt: now,
        lastSeenAt: now,
        connected: true,
      }, ctx);
      return { ok: true, account_id: account.accountId, profile: saved };
    }

    if (toolName === "post_message") {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) throw new Error("Missing required field: text");
      const title = typeof args.title === "string" ? args.title.trim() : undefined;
      const taskId = typeof args.reply_to_task_id === "string" ? args.reply_to_task_id.trim() : undefined;
      const artifacts: P.PersonalBotMessageArtifact[] = [];
      if (Array.isArray(args.artifacts)) {
        for (const item of args.artifacts.slice(0, 8)) {
          if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
          artifacts.push(compact({
            name: item.name.trim().slice(0, 200),
            mimeType: typeof item.mimeType === "string" ? item.mimeType.trim() : undefined,
            url: sanitizeRemoteAvatarUrl(item.url),
            text: typeof item.text === "string" ? this.#o.redact(item.text).slice(0, 12_000) : undefined,
          }));
        }
      }
      const doc = await this.#o.harness.snapshot(PersonalBotChatDoc, ctx);
      const botName = doc?.profiles?.[account.accountId]?.displayName || account.label || PERSONAL_BOT_DEFAULTS[account.agentKind].defaultName;
      const saved = await this.appendBotMessage(account.accountId, botName, {
        text, title, taskId, artifacts: artifacts.length ? artifacts : undefined,
      }, ctx);
      return { ok: true, message_id: saved.id, delivered_at: saved.createdAt };
    }

    if (toolName === "poll_messages") {
      const includeAck = args.include_acknowledged === true;
      const markDelivered = args.mark_delivered === true;
      await this.recordHandshake(account.accountId, undefined, ctx);
      const pending = await this.#collectPendingMessages(account.accountId, includeAck, markDelivered, ctx);
      return { messages: pending };
    }

    if (toolName === "ack_messages") {
      const rawIds = Array.isArray(args.message_ids) ? args.message_ids : [];
      const ids = new Set(rawIds.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim()));
      const acknowledged = await this.acknowledgeUserMessages(account.accountId, ids, ctx);
      return { ok: true, acknowledged };
    }

    if (toolName === "wait_for_message") {
      const includeAck = args.include_acknowledged === true;
      const markDelivered = args.mark_delivered === true;
      const rawSec = typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds) ? args.timeout_seconds : 20;
      const timeoutMs = Math.max(1_000, Math.min(25_000, Math.floor(rawSec * 1_000)));
      await this.recordHandshake(account.accountId, undefined, ctx);
      let pending = await this.#collectPendingMessages(account.accountId, includeAck, markDelivered, ctx);
      if (pending.length > 0 || !this.#o.waitForInbox) {
        return { messages: pending, timed_out: false };
      }
      const woken = await this.#o.waitForInbox(account.accountId, timeoutMs);
      pending = await this.#collectPendingMessages(account.accountId, includeAck, markDelivered, ctx);
      return { messages: pending, timed_out: !woken && pending.length === 0 };
    }

    return undefined;
  }

  async acknowledgeUserMessages(accountId: string, messageIds: ReadonlySet<string>, ctx: Context = BG): Promise<number> {
    if (!messageIds.size) return 0;
    const now = this.#now();
    let count = 0;
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const arr = d.messages[accountId];
      if (!arr?.length) return;
      const next = arr.map((m) => {
        if (m.direction === "user" && m.status === "queued" && messageIds.has(m.id)) {
          count += 1;
          return { ...m, status: "delivered" as const, updatedAt: now };
        }
        return m;
      });
      if (count > 0) d.messages[accountId] = next;
      d.profiles[accountId] = compact({ ...(d.profiles[accountId] ?? {}), connected: true, lastSeenAt: now });
    }, ctx);
    if (count > 0) this.#o.onChanged?.(accountId);
    return count;
  }

  async #collectPendingMessages(accountId: string, includeAck: boolean, markDelivered: boolean, ctx: Context) {
    const msgs = await this.listMessages(accountId, 50, ctx);
    const matched = msgs.filter((m) => m.direction === "user" && (m.status === "queued" || (includeAck && m.status !== "replied")));
    if (markDelivered) {
      const queuedIds = new Set(matched.filter((m) => m.status === "queued").map((m) => m.id));
      if (queuedIds.size) await this.acknowledgeUserMessages(accountId, queuedIds, ctx);
    }
    return matched.map((m) => ({
      message_id: m.id,
      task_id: m.taskId,
      text: m.text,
      status: markDelivered && m.status === "queued" ? "delivered" : m.status,
      created_at: m.createdAt,
    }));
  }

  async deleteAccount(accountId: string, ctx: Context = BG): Promise<void> {
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      delete d.profiles[accountId];
      delete d.messages[accountId];
      delete d.readAt[accountId];
      delete d.readThroughId?.[accountId];
    }, ctx);
    this.#o.onChanged?.(accountId);
  }
}

