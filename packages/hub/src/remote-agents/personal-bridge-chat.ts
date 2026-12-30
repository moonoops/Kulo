import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { compact, isRecord } from "../core/validation.js";
import { checkGrokCdpUrl } from "../provider-connections.js";
import { cloneDurable } from "../ticket-card-view.js";
import { assertRemotePrivacyGuard } from "./types.js";

const MAX_MESSAGES_PER_BOT = 300;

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

export interface PersonalBotPresetDefaults {
  kind: P.PersonalExternalAgentKind;
  defaultName: string;
  defaultBio: string;
  platformSettingsUrl: string;
  buildSetupPrompt?: (mcpUrl: string, botName: string) => string;
}

export const PERSONAL_BOT_DEFAULTS: Readonly<Record<P.PersonalExternalAgentKind, PersonalBotPresetDefaults>> = {
  dots: {
    kind: "dots",
    defaultName: "GPT Dots",
    defaultBio: "OpenAI 常驻个人助理，支持通过 MCP 同步定时汇报与异步任务。",
    platformSettingsUrl: "https://chatgpt.com/#settings/Connectors",
  },
  "grok-bot": {
    kind: "grok-bot",
    defaultName: "Grok Bot",
    defaultBio: "xAI 个人智能体，支持云端 MCP 桥接或本机桌面端直连协作。",
    platformSettingsUrl: "https://grok.com",
  },
  muse: {
    kind: "muse",
    defaultName: "Meta Muse",
    defaultBio: "Meta 个人云端助理，支持通过远程 MCP 同步进展与异步任务。",
    platformSettingsUrl: "https://muse.ai",
    buildSetupPrompt: (mcpUrl, botName) => [
      "Create a Custom Connector for a remote MCP server, then connect to it:",
      `Name: Kulo (${botName})`,
      "Transport: remote streamable HTTP",
      `URL: ${mcpUrl}`,
      "Auth: OAuth",
      "",
      "After connecting, call sync_bot_profile to share your display name and short bio with Kulo.",
    ].join("\n"),
  },
  "gemini-agent": {
    kind: "gemini-agent",
    defaultName: "Gemini Agent",
    defaultBio: "Google Gemini / Spark 个人助理，支持定时任务汇报与跨应用异步协作。",
    platformSettingsUrl: "https://gemini.google.com/apps",
  },
};

export const PERSONAL_BOT_CHAT_MCP_TOOLS = [
  {
    name: "sync_bot_profile",
    description: "Report this Personal Bot's display name, short bio, optional avatar URL, and capabilities so Kulo displays your real identity.",
    inputSchema: {
      type: "object",
      properties: {
        display_name: { type: "string" },
        bio: { type: "string" },
        avatar_url: { type: "string" },
        capabilities: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "post_message",
    description: "Push a proactive notification, scheduled briefing, report, or direct reply into this bot's Kulo conversation.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        title: { type: "string" },
        reply_to_task_id: { type: "string" },
        artifacts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              mimeType: { type: "string" },
              url: { type: "string" },
              text: { type: "string" },
            },
            required: ["name"],
          },
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "poll_messages",
    description: "List unread or pending messages sent by the user to this Personal Bot from Kulo. Set mark_delivered=true to mark returned messages as delivered so they are not fetched twice.",
    inputSchema: {
      type: "object",
      properties: {
        include_acknowledged: { type: "boolean" },
        mark_delivered: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ack_messages",
    description: "Acknowledge specific user message IDs from Kulo as delivered/received so subsequent polls will not return them again.",
    inputSchema: {
      type: "object",
      properties: {
        message_ids: { type: "array", items: { type: "string" } },
      },
      required: ["message_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_message",
    description: "Long-poll Kulo for up to 25 seconds until the user sends a new message to this Personal Bot, returning immediately when one arrives.",
    inputSchema: {
      type: "object",
      properties: {
        timeout_seconds: { type: "number" },
        include_acknowledged: { type: "boolean" },
        mark_delivered: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
] as const;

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
const UPLOAD_AVATAR_RE = /^\/api\/uploads\/(att_[a-z0-9_]{6,48})$/;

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

function normalizeOwnerAvatarUrl(raw: string): { avatarUrl?: string; uploadId?: string } {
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
        lastMessagePreview: last ? (last.title ? `${last.title}：${last.text}` : last.text).slice(0, 120) : undefined,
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
    const list = doc?.messages?.[accountId] ?? [];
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
    opts?: { taskId?: string; status?: P.PersonalBotMessageStatus; notifyChanged?: boolean; markRead?: boolean },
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
    ctx: Context = BG,
  ): Promise<void> {
    const now = this.#now();
    let changed = false;
    await this.#o.harness.commit(async (tx) => {
      const d = await tx.doc(PersonalBotChatDoc);
      const arr = d.messages[accountId];
      if (!arr?.length) return;
      const next = arr.map((m) => ({ ...m }));
      for (let i = next.length - 1; i >= 0; i -= 1) {
        const m = next[i]!;
        if (m.direction === "user" && m.taskId === taskId) {
          m.status = status;
          m.updatedAt = now;
          changed = true;
          break;
        }
      }
      if (changed) d.messages[accountId] = next;
      d.profiles[accountId] = compact({ ...(d.profiles[accountId] ?? {}), connected: true, lastSeenAt: now });
    }, ctx);
    if (changed) this.#o.onChanged?.(accountId);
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
      if (input.taskId) {
        const targetStatus: P.PersonalBotMessageStatus =
          input.status === "failed" ? "failed" : input.status === "attention" ? "attention" : "replied";
        for (let i = next.length - 1; i >= 0; i -= 1) {
          const prev = next[i]!;
          if (prev.direction === "user" && prev.taskId === input.taskId) {
            prev.status = targetStatus;
            prev.updatedAt = Math.max(now, prev.updatedAt);
            break;
          }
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

export function allocatePersonalBotAccountId(
  kind: P.PersonalExternalAgentKind,
  existingIds: ReadonlySet<string>,
): string {
  if (!existingIds.has(kind)) return kind;
  for (let i = 2; i < 64; i += 1) {
    const candidate = `${kind}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${kind}-${randomUUID().slice(0, 6)}`;
}

export function resolveBridgeEndpointBase(ingress: P.RemoteBridgeIngressStatus | undefined): string | undefined {
  if (!ingress) return undefined;
  if (ingress.publicMcpUrl) return ingress.publicMcpUrl.replace(/\/mcp\/?$/, "");
  const clean = ingress.publicBaseUrl?.replace(/\/+$/, "");
  if (!clean) return undefined;
  return ingress.mode === "official_relay" || clean.endsWith(P.PERSONAL_BRIDGE_BASE_PATH)
    ? clean
    : `${clean}${P.PERSONAL_BRIDGE_BASE_PATH}`;
}

export function buildPersonalBotWakeupPrompt(kind: P.PersonalExternalAgentKind, botName: string): string {
  if (kind === "dots") {
    return [
      `订阅 Kulo（${botName}）连接器的 message.received 事件，收到来自 Kulo 的新消息时自动处理，并通过 post_message 回复结果（带 reply_to_task_id）。`,
      "如果当前工作区未启用 MCP Events 触发器，请创建一个每 5 分钟运行的定时任务：调用 Kulo 的 poll_messages(mark_delivered=true) 检查新消息，有消息时处理并用 post_message 回复。",
    ].join("\n");
  }
  if (kind === "grok-bot") {
    return [
      `为 Kulo（${botName}）连接器配置定时巡检 Routine（每 5 分钟）：调用 poll_messages(mark_delivered=true) 检查新消息，如有新消息则处理并通过 post_message(reply_to_task_id=...) 回复；首次同步可调用 sync_bot_profile。`,
    ].join("\n");
  }
  return [
    `Create a recurring scheduled check (every 5 minutes) for the Kulo (${botName}) MCP connector: call poll_messages with mark_delivered=true; if there are pending messages, handle them and reply via post_message (passing reply_to_task_id).`,
  ].join("\n");
}

export function buildPersonalBotConnectGuide(input: {
  accountId: string;
  agentKind: P.PersonalExternalAgentKind;
  displayName: string;
  publicBaseUrl?: string;
  bearerToken?: string;
  transport: P.PersonalBridgeTransport;
  localDetected?: boolean;
}): P.PersonalBotConnectGuide {
  const defaults = PERSONAL_BOT_DEFAULTS[input.agentKind];
  const cleanBase = input.publicBaseUrl?.replace(/\/+$/, "");
  const mcpUrl = cleanBase ? `${cleanBase}/a/${encodeURIComponent(input.accountId)}/mcp` : undefined;
  const setupPrompt = mcpUrl && defaults.buildSetupPrompt
    ? defaults.buildSetupPrompt(mcpUrl, input.displayName)
    : undefined;
  const wakeupPrompt = mcpUrl ? buildPersonalBotWakeupPrompt(input.agentKind, input.displayName) : undefined;
  return compact({
    accountId: input.accountId,
    agentKind: input.agentKind,
    mcpUrl,
    oauthReady: Boolean(mcpUrl),
    bearerToken: input.bearerToken,
    setupPrompt,
    wakeupPrompt,
    platformSettingsUrl: defaults.platformSettingsUrl,
    transport: input.transport,
    localDetected: input.localDetected,
  });
}

export interface PersonalBotsBridgePorts {
  getSnapshotView: (ctx?: Context) => Promise<P.RemoteBridgeSnapshotView>;
  getStoredAccount?: (accountId: string, ctx?: Context) => Promise<{
    accountId: string;
    agentKind: P.PersonalExternalAgentKind;
    enabled: boolean;
    privacyTier: P.RemoteAgentPrivacyTier;
  } | undefined>;
  upsertAccount: (input: {
    accountId: string; agentKind: P.PersonalExternalAgentKind; label?: string; enabled?: boolean;
    privacyTier?: P.RemoteAgentPrivacyTier; webhookUrl?: string; webhookSecret?: string; clearWebhook?: boolean;
  }, ctx?: Context) => Promise<{ account: P.PersonalBridgeAccountView; bearerToken?: string }>;
  enqueueTask: (input: {
    runId: string; taskId: string; runEpoch: number; accountId: string; agentKind: P.PersonalExternalAgentKind;
    title: string; goal: string; scope: string; privacyTier: P.RemoteAgentPrivacyTier; viaOfficialRelay: boolean;
    eventType?: P.McpBridgeEventType; extraEventTypes?: readonly P.McpBridgeEventType[]; messageId?: string;
  }, ctx?: Context) => Promise<unknown>;
  getIngressStatus: () => P.RemoteBridgeIngressStatus;
  configureIngress: (cfg: P.RemoteBridgeIngressConfig) => Promise<P.RemoteBridgeIngressStatus>;
  isOfficialRelayActive: () => boolean;
  isKnownSecret?: (text: string) => boolean;
  bindAvatarUpload?: (uploadId: string, accountId: string, ownerId?: string) => void;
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
  ) {
    await ports.upsertAccount({
      accountId,
      agentKind: cur.agentKind,
      label: patch.displayName?.trim() || cur.label,
      enabled: patch.enabled ?? cur.enabled,
      webhookUrl: patch.webhookUrl,
      webhookSecret: patch.webhookSecret,
      clearWebhook: patch.clearWebhook,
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
): Promise<P.PersonalBotMessageRecord> {
  const clean = text.trim();
  if (!clean) throw new KuloHttpError(400, "invalid_message", "消息内容不能为空。");
  const bot = ports.getStoredAccount
    ? await ports.getStoredAccount(accountId, ctx)
    : (await ports.getSnapshotView(ctx)).accounts.find((b) => b.accountId === accountId);
  if (!bot || !bot.enabled) throw new KuloHttpError(404, "bridge_account_unavailable", "该第三方 Personal Agent 不存在或已停用。");
  const viaOfficialRelay = ports.isOfficialRelayActive();
  const privacyTier = viaOfficialRelay ? "public_safe" : bot.privacyTier;
  assertRemotePrivacyGuard({
    privacyTier,
    viaOfficialRelay,
    texts: [clean.slice(0, 72), clean, "personal-bot-direct-chat"],
    isKnownSecret: ports.isKnownSecret,
  });
  const taskId = `pbm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const msg = await chat.appendUserMessage(accountId, clean, { taskId, status: "queued", notifyChanged: false, markRead }, ctx);
  await ports.enqueueTask({
    runId: taskId, taskId, runEpoch: 1, accountId, agentKind: bot.agentKind,
    title: clean.slice(0, 72), goal: clean, scope: "personal-bot-direct-chat",
    privacyTier,
    viaOfficialRelay,
    eventType: "message.received",
    extraEventTypes: ["task.available"],
    messageId: msg.id,
  }, ctx);
  chat.notifyChanged(accountId);
  return msg;
}

