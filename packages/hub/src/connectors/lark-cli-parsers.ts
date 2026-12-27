import { createHash } from "node:crypto";
import type {
  AssistantMessageDirection, AssistantMessageMeta, LarkChannelDiagnostics, LarkProfileView, RawConnectorEvent,
} from "@kulo/protocol";
import { isSensitiveNotificationPayload } from "@kulo/protocol";
import { asRecord, compact, readNonEmptyString } from "../core/validation.js";

export const SAFE_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SAFE_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,120}$/;

export type LarkExecResult = { ok: boolean; stdout: string; stderr: string; code?: string; exitCode?: number };
export type LarkCliErrorKind = "missing_scope" | "keychain_unavailable" | "auth_expired" | "rate_limited" | "invalid_json" | "cli_error";
export interface LarkCliParsedError {
  kind: LarkCliErrorKind; code?: number | string; missingScopes: string[]; message: string; hint?: string;
}
export type LarkCliEnvelopeResult<T = unknown> =
  | { ok: true; data: T; identity?: string; meta?: Record<string, unknown> }
  | { ok: false; error: LarkCliParsedError };

export interface ParsedLarkAuthStatus {
  sourceEpoch?: string;
  view: LarkProfileView; appId?: string; openId?: string; userName?: string;
  scopes: string[]; grantedAt?: string; tokenStatus?: string; dpopKeyStatus?: string;
}
export interface LarkChatSummary {
  chatId: string; name: string; chatMode: "group" | "topic" | "p2p";
  p2pTargetId?: string; p2pTargetType?: string; external?: boolean; muted?: boolean;
}
export interface LarkMessageMention { id?: string; key?: string; name?: string }
export interface LarkImMessage {
  messageId: string; chatId: string; chatType?: "p2p" | "group" | "topic"; chatName?: string;
  chatPartnerId?: string; chatPartnerName?: string; senderId?: string; senderName?: string; senderType?: string;
  msgType: string; content: string; createTimeRaw?: string | number; updateTimeRaw?: string | number;
  occurredAt?: number; deleted: boolean; updated: boolean; replyTo?: string; threadId?: string;
  messagePosition?: string; mentions: LarkMessageMention[];
}
export interface ParsedImMessagesPage {
  messages: LarkImMessage[]; hasMore: boolean; pageToken?: string;
  pendingMessageIds: string[]; pendingThreadIds: string[]; note?: string; notice?: string; partial: boolean; incomplete?: boolean;
}

const optStr = (v: unknown) => (typeof v === "string" ? v : undefined);
const strOrNum = (v: unknown) => (typeof v === "string" || typeof v === "number" ? v : undefined);
const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => Boolean(readNonEmptyString(s))) : []);
const asChatMode = (v: unknown): "p2p" | "group" | "topic" | undefined => {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "p2p" || s === "topic" || s === "group" ? s : undefined;
};
const extractList = (data: unknown, ...keys: string[]): unknown[] => {
  if (Array.isArray(data)) return data;
  const rec = asRecord(data);
  for (const k of keys) if (Array.isArray(rec?.[k])) return rec[k] as unknown[];
  return [];
};
function tryParseJson(raw: string): unknown {
  const t = raw.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

export const larkProfileArgs = (profile: string, ...subArgs: string[]): string[] =>
  profile === "default" ? subArgs : ["--profile", profile, ...subArgs];
export const larkImArgs = (profile: string, cmd: string, extra: string[] = [], noReactions = true): string[] =>
  larkProfileArgs(profile, "im", cmd, "--as", "user", ...extra, ...(noReactions ? ["--no-reactions"] : []), "--format", "json");
export const larkScopeMessage = (err: LarkCliParsedError, label = "飞书"): string =>
  err.missingScopes.length ? `缺少${label}权限：${err.missingScopes.join(", ")}` : err.message;
export const larkErrorDiag = (
  err: LarkCliParsedError, extra: Partial<LarkChannelDiagnostics> = {}, label = "飞书",
): LarkChannelDiagnostics => compact({
  status: err.kind === "missing_scope" ? ("missing_scope" as const) : ("error" as const),
  missingScopes: err.missingScopes.length ? err.missingScopes : undefined,
  error: larkScopeMessage(err, label), ...extra,
});

export function classifyOrganizationKind(name: string, brand?: string): "personal" | "enterprise" | "unknown" {
  const lower = `${name} ${brand ?? ""}`.toLowerCase();
  if (/(?:personal|home|private|个人|私有)/i.test(lower)) return "personal";
  return /(?:corp|work|ent|company|org|team|企业|公司|工作)/i.test(lower) ? "enterprise" : "unknown";
}

export function parseLarkProfileList(raw: string, allowDefault = true): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return allowDefault ? ["default"] : [];
  const parsed = tryParseJson(trimmed);
  const names = parsed !== undefined
    ? extractList(parsed, "profiles", "data").map((i) => (typeof i === "string" ? i : optStr(asRecord(i)?.name) ?? "").trim())
    : trimmed.split(/\r?\n/).map((l) => l.replace(/^[*•\-\s]+/, "").split(/\s+/)[0]?.trim() ?? "")
        .filter((n) => !["name", "profile", "profiles"].includes(n.toLowerCase()));
  const valid = [...new Set(names.filter((n) => SAFE_PROFILE_RE.test(n)))];
  return valid.length || !allowDefault ? valid : ["default"];
}

function extractStructuredError(
  parsed: unknown, fallback: string, redact: (s: string) => string, exitCode?: number,
): LarkCliParsedError {
  const obj = asRecord(parsed);
  const errObj = asRecord(obj?.error);
  const rawMsg = optStr(errObj?.message) ?? optStr(obj?.message) ?? optStr(obj?.error) ?? fallback.trim();
  const code = strOrNum(errObj?.code) ?? strOrNum(obj?.code) ?? exitCode;
  const missingScopes = strArr(errObj?.missing_scopes);
  const hint = typeof errObj?.hint === "string" ? redact(errObj.hint).slice(0, 240) : undefined;
  const sub = optStr(errObj?.subtype);
  const type = optStr(errObj?.type);
  const lo = `${type ?? ""} ${sub ?? ""} ${rawMsg} ${hint ?? ""}`.toLowerCase();
  const kind: LarkCliErrorKind = missingScopes.length || sub === "missing_scope" || code === 99991679 || code === 99991672
    || /missing required scope|missing_scope|permission denied|insufficient scope/i.test(lo) ? "missing_scope"
    : /keychain|dpop|seckey|secitem|user interaction is not allowed|errsec/i.test(lo) ? "keychain_unavailable"
    : type === "authentication" || code === 99991677 || code === 99991668
      || /token.*expired|not logged in|unauthorized|auth login|invalid.*token|no refresh token/i.test(lo) ? "auth_expired"
    : code === 99991400 || code === 429 || /rate.?limit|too many requests|frequency limit/i.test(lo) ? "rate_limited" : "cli_error";
  return compact({ kind, code, missingScopes, message: redact(rawMsg || "lark-cli 调用失败").slice(0, 260), hint });
}

export function parseLarkCliEnvelope<T = unknown>(res: LarkExecResult, redact: (s: string) => string): LarkCliEnvelopeResult<T> {
  if (!res.ok) {
    const fb = res.stderr.trim() || res.stdout.trim() || (res.code ? `执行失败 (${res.code})` : "lark-cli 执行失败");
    return { ok: false, error: extractStructuredError(tryParseJson(res.stderr) ?? tryParseJson(res.stdout), fb, redact, res.exitCode) };
  }
  const trimmed = res.stdout.trim();
  const parsed = trimmed ? tryParseJson(trimmed) : undefined;
  if (parsed === undefined) {
    const msg = trimmed ? redact(`lark-cli 返回非 JSON 输出：${trimmed.slice(0, 120)}`).slice(0, 200) : "lark-cli 返回空输出";
    return { ok: false, error: { kind: "invalid_json", missingScopes: [], message: msg } };
  }
  const obj = asRecord(parsed);
  if (obj?.ok === false) return { ok: false, error: extractStructuredError(obj, trimmed, redact, res.exitCode) };
  if (obj?.ok === true && "data" in obj) {
    return { ok: true, data: obj.data as T, ...compact({ identity: optStr(obj.identity), meta: asRecord(obj.meta) }) };
  }
  return { ok: true, data: parsed as T };
}

export function parseLarkAuthStatus(res: LarkExecResult, profileName: string, redact: (s: string) => string): ParsedLarkAuthStatus {
  const fail = (authState: LarkProfileView["authState"], error: string): ParsedLarkAuthStatus => ({
    view: { name: profileName, ready: false, authState, organizationKind: classifyOrganizationKind(profileName), error },
    scopes: [],
  });
  const env = parseLarkCliEnvelope(res, redact);
  if (!env.ok) {
    const st = env.error.kind === "keychain_unavailable" || env.error.kind === "auth_expired" ? "keychain_or_token_error" : "cli_error";
    return fail(st, env.error.kind === "invalid_json" ? "auth status 输出格式无效" : env.error.message.slice(0, 200));
  }
  const root = asRecord(env.data);
  if (!root) return fail("cli_error", "auth status 输出格式无效");
  const ids = asRecord(root.identities);
  const u = asRecord(ids?.user);
  const userAvail = Boolean(u?.available);
  const tokenStatus = optStr(u?.tokenStatus);
  const dpopKeyStatus = optStr(root.dpopKeyStatus);
  const tokenBad = Boolean(tokenStatus && /^(?:expired|invalid|missing|revoked|error|unavailable)$/i.test(tokenStatus.trim()));
  const dpopBad = Boolean(dpopKeyStatus && /^(?:unavailable|locked|error|missing)$/i.test(dpopKeyStatus.trim()));
  const ready = userAvail && !tokenBad && !dpopBad;
  const authState: LarkProfileView["authState"] = ready ? "user_ready" : !userAvail && Boolean(asRecord(ids?.bot)?.available) ? "bot_only" : "keychain_or_token_error";
  const error = ready ? undefined
    : userAvail ? (dpopBad ? `钥匙串 DPoP 不可用（${dpopKeyStatus}）` : `用户凭据状态异常（${tokenStatus}）`)
    : authState === "bot_only" ? "仅机器人身份可用，缺少个人用户授权"
    : (typeof u?.message === "string" ? redact(u.message).slice(0, 180) : undefined) || "尚未完成飞书个人用户授权";
  const brand = optStr(root.brand);
  const appId = optStr(root.appId);
  const userName = optStr(u?.userName);
  const openId = optStr(u?.openId);
  return compact({
    view: compact({ name: profileName, appId, brand, userName, openId, ready, authState, organizationKind: classifyOrganizationKind(profileName, brand), error }),
    appId, openId, userName, grantedAt: optStr(u?.grantedAt), tokenStatus, dpopKeyStatus,
    scopes: (optStr(u?.scope) ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
  });
}

export function formatLarkLocalIso(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const tz = -d.getTimezoneOffset();
  const abs = Math.abs(tz);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${tz >= 0 ? "+" : "-"}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

export function parseLarkTimestampMs(raw: unknown): number | undefined {
  if (raw == null) return undefined;
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.floor(raw < 1e12 ? raw * 1000 : raw) : undefined;
  const rec = asRecord(raw);
  if (rec) return parseLarkTimestampMs(rec.datetime ?? rec.date ?? rec.timestamp ?? rec.time);
  const t = readNonEmptyString(raw);
  if (!t) return undefined;
  if (/^\d{10,13}$/.test(t)) return parseLarkTimestampMs(Number(t));
  const m = /^(\d{4})[-/](\d{2})[-/](\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/.exec(t);
  if (m) {
    const [y, mo, day, h, mi, s, msPart] = [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0), +(m[7]?.padEnd(3, "0") ?? 0)];
    const d = new Date(y, mo - 1, day, h, mi, s, msPart);
    if (
      d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== day
      || d.getHours() !== h || d.getMinutes() !== mi || d.getSeconds() !== s
    ) {
      return undefined;
    }
    const ms = d.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (!/[Zz]|[+-]\d{2}:?\d{2}$/.test(t)) return undefined;
  const iso = /^(\d{4})[-/](\d{2})[-/](\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/.exec(t);
  if (!iso) return undefined;
  const [y, mo, day, h, mi, s, oh, om] = [+iso[1]!, +iso[2]!, +iso[3]!, +iso[4]!, +iso[5]!, +(iso[6] ?? 0), +(iso[9] ?? 0), +(iso[10] ?? 0)];
  if (mo < 1 || mo > 12 || day < 1 || day > 31 || h > 23 || mi > 59 || s > 59 || oh > 23 || om > 59) return undefined;
  const utcCheck = new Date(0);
  utcCheck.setUTCFullYear(y, mo - 1, day);
  if (utcCheck.getUTCFullYear() !== y || utcCheck.getUTCMonth() !== mo - 1 || utcCheck.getUTCDate() !== day) return undefined;
  const tz = iso[8] ? `${iso[8]}${iso[9]}:${iso[10]}` : "Z";
  const ms = Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}:${iso[6] ?? "00"}${iso[7] ?? ""}${tz}`);
  return Number.isNaN(ms) ? undefined : Math.floor(ms);
}

export function parseLarkMessagePosition(pos?: string): number | undefined {
  if (!pos || !/^\d+$/.test(pos)) return undefined;
  const n = Number(pos);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function sortLarkChronologically<T>(
  items: readonly T[],
  getKey: (item: T) => { occurredAt?: number; chatId?: string; messagePosition?: string },
): T[] {
  if (items.length <= 1) return [...items];
  const groupFirstIdx = new Map<string, number>();
  const rows = items.map((item, idx) => {
    const k = getKey(item);
    const at = k.occurredAt ?? 0;
    const chat = k.chatId ?? "";
    const gk = chat ? `${at}\0${chat}` : `${at}\0#${idx}`;
    let groupOrder = groupFirstIdx.get(gk);
    if (groupOrder === undefined) {
      groupOrder = idx;
      groupFirstIdx.set(gk, idx);
    }
    return { item, idx, at, groupOrder, pos: parseLarkMessagePosition(k.messagePosition) ?? Number.POSITIVE_INFINITY };
  });
  rows.sort((a, b) => (a.at - b.at) || (a.groupOrder - b.groupOrder) || (a.pos - b.pos) || (a.idx - b.idx));
  return rows.map((r) => r.item);
}

export function extractCalendarEventsFromData(
  profile: string, data: unknown, redact: (s: string) => string,
): { events: RawConnectorEvent[]; fetchedCount: number; skippedUnparseable: number } {
  const items = extractList(data, "events", "items");
  const events: RawConnectorEvent[] = [];
  let skippedUnparseable = 0;
  for (const entry of items.slice(0, 50)) {
    const obj = asRecord(entry);
    const id = String(obj?.event_id ?? obj?.id ?? "").trim();
    const title = String(obj?.summary ?? obj?.title ?? "").trim();
    const occurredAt = obj ? parseLarkTimestampMs(obj.start_time ?? obj.start ?? obj.startTime) : undefined;
    if (!obj || !id || !title || occurredAt === undefined) {
      skippedUnparseable++;
      continue;
    }
    events.push({
      nativeEventId: `lark:cal:${id}`,
      eventVersion: String(obj.updated_at ?? obj.update_time ?? `${occurredAt}:${title}`).slice(0, 80),
      appId: `lark:${profile}`, appLabel: profile === "default" ? "飞书" : `飞书 (${profile})`,
      threadHint: id, sender: "飞书日历", title: redact(title).slice(0, 200),
      body: redact(readNonEmptyString(obj.description) ?? title).slice(0, 800),
      occurredAt: Math.max(0, occurredAt), fidelity: "structured",
    });
  }
  return { events, fetchedCount: items.length, skippedUnparseable };
}

export function extractChatDirectoryFromData(data: unknown): { chats: LarkChatSummary[]; hasMore: boolean; pageToken?: string } {
  const obj = asRecord(data);
  const chats: LarkChatSummary[] = [];
  for (const entry of extractList(data, "chats", "items")) {
    const rec = asRecord(entry);
    const chatId = String(rec?.chat_id ?? rec?.id ?? "").trim();
    if (!rec || !SAFE_CHAT_ID_RE.test(chatId)) continue;
    const chatMode = asChatMode(rec.chat_mode ?? rec.chat_type) ?? "group";
    chats.push(compact({
      chatId, chatMode,
      name: String(rec.name ?? rec.chat_name ?? "").trim() || (chatMode === "p2p" ? "私聊" : chatId),
      p2pTargetId: readNonEmptyString(rec.p2p_target_id), p2pTargetType: readNonEmptyString(rec.p2p_target_type),
      external: typeof rec.external === "boolean" ? rec.external : undefined,
    }));
  }
  return compact({ chats, hasMore: Boolean(obj?.has_more), pageToken: readNonEmptyString(obj?.page_token) });
}

function parseSingleImMessage(
  entry: unknown, defaults?: { chatId?: string; chatName?: string; chatType?: "p2p" | "group" | "topic"; threadId?: string },
): { message?: LarkImMessage; replies: LarkImMessage[]; pendingThreadId?: string } {
  const rec = asRecord(entry);
  const messageId = String(rec?.message_id ?? rec?.id ?? "").trim();
  const chatId = String(rec?.chat_id ?? defaults?.chatId ?? "").trim();
  if (!rec || !messageId || !chatId) return { replies: [] };
  const sender = asRecord(rec.sender);
  const partner = asRecord(rec.chat_partner);
  const createTimeRaw = strOrNum(rec.create_time);
  const threadId = readNonEmptyString(rec.thread_id) ?? defaults?.threadId;
  const mentions = Array.isArray(rec.mentions)
    ? rec.mentions.map(asRecord).filter((m): m is Record<string, unknown> => Boolean(m))
        .map((m) => compact({ id: optStr(m.id), key: optStr(m.key), name: optStr(m.name) }))
    : [];
  const message: LarkImMessage = compact({
    messageId, chatId, chatType: asChatMode(rec.chat_type ?? defaults?.chatType),
    chatName: readNonEmptyString(rec.chat_name) ?? defaults?.chatName,
    chatPartnerId: optStr(partner?.open_id), chatPartnerName: optStr(partner?.name),
    senderId: optStr(sender?.id), senderName: readNonEmptyString(sender?.name), senderType: optStr(sender?.sender_type),
    msgType: optStr(rec.msg_type) ?? "text",
    content: (() => {
      const raw = rec.content !== undefined ? rec.content : asRecord(rec.body)?.content;
      return typeof raw === "string" ? raw : raw !== undefined ? JSON.stringify(raw) : "";
    })(),
    createTimeRaw, updateTimeRaw: strOrNum(rec.update_time), occurredAt: parseLarkTimestampMs(createTimeRaw),
    deleted: Boolean(rec.deleted), updated: Boolean(rec.updated),
    replyTo: readNonEmptyString(rec.reply_to) ?? readNonEmptyString(rec.parent_id), threadId,
    messagePosition: strOrNum(rec.message_position) !== undefined ? String(rec.message_position) : undefined,
    mentions,
  });
  const replies: LarkImMessage[] = [];
  if (Array.isArray(rec.thread_replies)) {
    for (const r of rec.thread_replies) {
      const p = parseSingleImMessage(r, { chatId, chatName: message.chatName, chatType: message.chatType, threadId: threadId ?? messageId });
      if (p.message && p.message.messageId !== messageId) replies.push(p.message);
    }
  }
  return compact({ message, replies, pendingThreadId: (Boolean(rec.thread_has_more) || Boolean(rec.thread_replies_error)) && threadId ? threadId : undefined });
}

export function extractImMessagesFromData(
  data: unknown, defaults?: { chatId?: string; chatName?: string; chatType?: "p2p" | "group" | "topic"; sourceOrder?: "asc" | "desc" },
): ParsedImMessagesPage {
  const obj = asRecord(data);
  const messages: LarkImMessage[] = [];
  const seen = new Set<string>();
  const pendingThreadIds: string[] = [];
  const rawEntries = extractList(data, "messages", "items");
  let incomplete = !Array.isArray(data) && !Array.isArray(obj?.messages) && !Array.isArray(obj?.items) && !Array.isArray(obj?.message_ids);
  const entries = defaults?.sourceOrder === "desc" ? [...rawEntries].reverse() : rawEntries;
  for (const entry of entries) {
    const parsed = parseSingleImMessage(entry, defaults);
    if (!parsed.message || parsed.message.occurredAt === undefined || parsed.replies.some((m) => m.occurredAt === undefined)) incomplete = true;
    for (const msg of [...(parsed.message ? [parsed.message] : []), ...parsed.replies]) {
      if (seen.has(msg.messageId)) continue;
      seen.add(msg.messageId);
      messages.push(msg);
    }
    if (parsed.pendingThreadId && !pendingThreadIds.includes(parsed.pendingThreadId)) pendingThreadIds.push(parsed.pendingThreadId);
  }
  const pendingMessageIds = strArr(obj?.message_ids).filter((id) => !seen.has(id));
  if (obj?.partial || obj?.truncated || (obj?.has_more !== undefined && typeof obj.has_more !== "boolean") ||
      (obj?.has_more && !readNonEmptyString(obj.page_token)) ||
      (obj?.message_ids !== undefined && !Array.isArray(obj.message_ids))) incomplete = true;
  const note = readNonEmptyString(obj?.note);
  const notice = readNonEmptyString(obj?.notice);
  return compact({
    messages, hasMore: Boolean(obj?.has_more), pageToken: readNonEmptyString(obj?.page_token),
    pendingMessageIds, pendingThreadIds, note, notice,
    incomplete: incomplete || undefined,
    partial: incomplete || pendingMessageIds.length > 0 || pendingThreadIds.length > 0 || Boolean(note) || Boolean(notice),
  });
}

export function resolveImMessageDisplay(input: {
  message: LarkImMessage; selfOpenId?: string; selfUserName?: string;
  dirEntry?: LarkChatSummary; redact: (s: string) => string; maxBody: number;
}) {
  const { message, selfOpenId, selfUserName, dirEntry, redact, maxBody } = input;
  const chatType = message.chatType ?? dirEntry?.chatMode;
  const direction: AssistantMessageDirection = selfOpenId && message.senderId
    ? (message.senderId === selfOpenId ? "outgoing" : "incoming") : "unknown";
  const rawChatName = message.chatName || dirEntry?.name || message.chatPartnerName;
  const sender = direction === "outgoing" ? `我 (${selfUserName || message.senderName || "本人"})` : message.senderName || message.senderId;
  const cleanBody = message.deleted ? "" : redact(message.content).trim().slice(0, maxBody);
  return { chatType, direction, rawChatName, sender, cleanBody };
}

export function buildImConnectorEvent(input: {
  profile: string; message: LarkImMessage; selfOpenId?: string; selfUserName?: string;
  chatDirectory?: ReadonlyMap<string, LarkChatSummary>; mutedChatIds?: ReadonlySet<string>;
  backfill?: boolean; redact: (s: string) => string;
}): RawConnectorEvent | null {
  const { profile, message, selfOpenId, selfUserName, chatDirectory, mutedChatIds, backfill, redact } = input;
  if (message.msgType === "system" || message.occurredAt === undefined) return null;
  const dirEntry = chatDirectory?.get(message.chatId);
  const { chatType, direction, rawChatName, sender, cleanBody } = resolveImMessageDisplay({
    message, selfOpenId, selfUserName, dirEntry, redact, maxBody: 1_500,
  });
  const isBot = message.senderType === "app" || message.senderType === "bot";
  const mentionsMe = Boolean(selfOpenId && message.mentions.some((m) => m.id === selfOpenId));
  const mentionsAll = message.mentions.some((m) => m.id === "all" || m.key === "@_all" || m.name === "所有人" || m.name?.toLowerCase() === "all");
  const mutedChat = Boolean(mutedChatIds?.has(message.chatId) || dirEntry?.muted);
  const chatName = rawChatName || (chatType === "p2p" && direction === "incoming" && message.senderName ? message.senderName : undefined)
    || (chatType === "p2p" ? "飞书私聊" : message.chatId);
  const subtitle = direction === "outgoing" ? "本人已回复" : isBot ? "机器人通知" : chatType === "p2p" ? "私聊"
    : mentionsMe ? "群聊 · @你" : mentionsAll ? "群聊 · @所有人" : "群聊";
  const contentHash = createHash("sha256").update(cleanBody.replace(/\s+/g, " ").toLowerCase()).digest("hex").slice(0, 12);
  const messageMeta: AssistantMessageMeta = compact({
    chatId: message.chatId, chatType, messageId: message.messageId, threadId: message.threadId,
    replyToMessageId: message.replyTo, messagePosition: message.messagePosition,
    deleted: message.deleted ? true : undefined, mentionsMe: mentionsMe ? true : undefined,
    mentionsAll: mentionsAll ? true : undefined, mutedChat: mutedChat ? true : undefined, backfill: backfill ? true : undefined,
  });
  const event: RawConnectorEvent = {
    nativeEventId: `lark:im:${message.messageId}`, eventVersion: `v:${message.deleted ? 1 : 0}:${contentHash}`,
    appId: `lark:${profile}`, appLabel: profile === "default" ? "飞书" : `飞书 (${profile})`,
    threadHint: message.chatId, sender: redact(sender || chatName).slice(0, 200), title: redact(chatName).slice(0, 200),
    subtitle, body: message.deleted ? "[消息已撤回]" : cleanBody || `[${message.msgType}]`,
    occurredAt: Math.max(0, Math.floor(message.occurredAt)), fidelity: "structured", direction, messageMeta,
  };
  return !message.deleted && isSensitiveNotificationPayload(event) ? null : event;
}

export const extractSentMessageId = (data: unknown): string | undefined => readNonEmptyString(asRecord(data)?.message_id ?? asRecord(data)?.id);

export const LARK_CHAT_DIRECTORY_LIST_FLAGS = ["--types", "p2p,group", "--sort", "active_time", "--page-size", "50"] as const;
const RAW_LARK_ID_RE = /^(?:oc|om|omt|ou|on|cli)_[A-Za-z0-9._-]+$/i;
const GENERIC_LARK_CHAT_PLACEHOLDER_RE =
  /^(?:飞书|lark|feishu)?\s*(?:当前)?(?:私聊|单聊|群聊|群组|话题|会话|聊天|消息|chat|p2p|dm|direct\s*message|private\s*chat|group(?:\s*chat)?|topic|thread|conversation)$/iu;

export const shortLarkDistinguisher = (raw: string): string => {
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) h = Math.imul(h ^ raw.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36).padStart(4, "0").slice(-4).toUpperCase();
};

export const isGenericLarkChatPlaceholder = (raw: string | undefined): boolean => {
  const s = raw?.replace(/\s+/g, " ").trim();
  return Boolean(s && !/\(#[A-Z0-9]{4}\)/.test(s) && GENERIC_LARK_CHAT_PLACEHOLDER_RE.test(s));
};

const cleanDisplayLabel = (raw: string | undefined, max: number): string | undefined => {
  const s = raw?.replace(/\s+/g, " ").trim();
  return s && !RAW_LARK_ID_RE.test(s) ? s.slice(0, max) : undefined;
};
const cleanUniqueChatLabel = (raw: string | undefined, max: number): string | undefined => {
  const c = cleanDisplayLabel(raw, max);
  return c && !isGenericLarkChatPlaceholder(c) ? c : undefined;
};

export interface LarkReplyTargetDisplay {
  chatName?: string;
  replyTargetSender?: string;
  replyTargetPreview?: string;
}

export function extractLarkReplyTargetDisplay(input: {
  chatId?: string;
  dirEntry?: LarkChatSummary;
  targetMsg?: LarkImMessage;
  redact: (s: string) => string;
}): LarkReplyTargetDisplay {
  const { dirEntry, targetMsg, redact } = input;
  const effChatId = (input.chatId ?? targetMsg?.chatId ?? dirEntry?.chatId)?.trim() || undefined;
  const uniqueName = cleanUniqueChatLabel(targetMsg?.chatName, 80)
    ?? cleanUniqueChatLabel(dirEntry?.name, 80)
    ?? cleanUniqueChatLabel(targetMsg?.chatPartnerName, 80);
  const mode = targetMsg?.chatType ?? dirEntry?.chatMode;
  const placeholderBase = cleanDisplayLabel(targetMsg?.chatName ?? dirEntry?.name, 70)
    ?? (mode === "p2p" ? "私聊" : mode === "topic" ? "话题" : mode === "group" ? "群聊" : undefined);
  const chatName = uniqueName
    ?? (placeholderBase && effChatId ? `${placeholderBase} (#${shortLarkDistinguisher(effChatId)})` : undefined);
  const replyTargetSender = cleanDisplayLabel(
    targetMsg?.senderName ?? targetMsg?.chatPartnerName,
    60,
  );
  let extracted = targetMsg && !targetMsg.deleted ? targetMsg.content.trim() : "";
  if (extracted.startsWith("{") && extracted.endsWith("}")) {
    try {
      const parsed = asRecord(JSON.parse(extracted));
      const inner = readNonEmptyString(parsed?.text ?? parsed?.title);
      if (inner) extracted = inner;
    } catch { /* keep original text */ }
  }
  const rawBody = extracted ? redact(extracted).replace(/\s+/g, " ").trim() : "";
  const replyTargetPreview = rawBody ? rawBody.slice(0, 60) : undefined;
  return compact({ chatName, replyTargetSender, replyTargetPreview });
}

export async function fetchLarkReplyTargetDisplay(input: {
  runCli: (args: string[], timeoutMs?: number) => Promise<{ ok: true; data: unknown } | { ok: false; error: LarkCliParsedError }>;
  profile: string; chatId: string; replyTo?: string;
  cachedChat?: LarkChatSummary; redact: (s: string) => string;
}): Promise<LarkReplyTargetDisplay> {
  let dirEntry = input.cachedChat;
  if (!dirEntry) {
    const chatRes = await input.runCli(larkImArgs(input.profile, "+chat-list", [...LARK_CHAT_DIRECTORY_LIST_FLAGS], false), 8_000).catch(() => null);
    if (chatRes?.ok) dirEntry = extractChatDirectoryFromData(chatRes.data).chats.find((c) => c.chatId === input.chatId);
  }
  let targetMsg: LarkImMessage | undefined;
  if (input.replyTo) {
    const mget = await input.runCli(larkImArgs(input.profile, "+messages-mget", ["--message-ids", input.replyTo]), 8_000).catch(() => null);
    targetMsg = mget?.ok ? extractImMessagesFromData(mget.data, { sourceOrder: "desc" }).messages.find((m) => m.messageId === input.replyTo) : undefined;
    if (targetMsg && targetMsg.chatId !== input.chatId) targetMsg = undefined;
  }
  return extractLarkReplyTargetDisplay({ chatId: input.chatId, dirEntry, targetMsg, redact: input.redact });
}

export async function verifyNoRecentSelfReplyBeforeSend(input: {
  runCli: (args: string[], timeoutMs?: number) => Promise<{ ok: true; data: unknown } | { ok: false; error: LarkCliParsedError }>;
  profile: string;
  chatId: string;
  threadId?: string;
  replyTo?: string;
  targetMsg?: LarkImMessage;
  selfOpenId: string;
  sentMessageIds: ReadonlySet<string>;
  pollIntervalMs: number;
  nowMs: number;
}): Promise<{ ok: true } | { ok: false; preDispatch: true; error: string }> {
  const { runCli, profile, chatId, threadId, replyTo, targetMsg, selfOpenId, sentMessageIds, pollIntervalMs, nowMs } = input;
  if (!selfOpenId.trim()) {
    return { ok: false, preDispatch: true, error: "发送前缺少已核验的本人飞书身份标识，为防重复外发已拒绝发送" };
  }
  const recentWindowMs = Math.max(pollIntervalMs * 2, 180_000);
  const cutoffMs = nowMs - recentWindowMs;
  const maxPages = 5;
  let pageToken: string | undefined;
  let reachedCoverage = false;
  let latestInAt = 0;
  let effTarget = targetMsg;
  const candidates: LarkImMessage[] = [];
  const seenIds = new Set<string>();

  const checkCandidates = (finalPass: boolean): { ok: false; preDispatch: true; error: string } | undefined => {
    const targetThread = threadId ?? effTarget?.threadId;
    for (const m of candidates) {
      const missingSender = !m.senderId?.trim();
      const blockMsg = missingSender
        ? "发送前飞书消息缺少发送者身份信息，无法排除本人已回复，已拒绝发送"
        : "检测到你刚在飞书目标会话发送了回复，已拦截重复外发";
      if (replyTo) {
        if (m.messageId === replyTo) continue;
        if (m.replyTo === replyTo) {
          return { ok: false, preDispatch: true, error: blockMsg };
        }
        if (m.replyTo && m.replyTo !== replyTo) {
          // Explicitly anchored to a different message B !== A: never falsely block A.
          continue;
        }
        if (targetThread && m.threadId && m.threadId !== targetThread) continue;
        if (!targetThread && m.threadId && m.threadId !== replyTo) continue;
        if (effTarget?.occurredAt !== undefined) {
          if (m.occurredAt === undefined) {
            return { ok: false, preDispatch: true, error: "发送前无法核验飞书本人回复时间顺序，为防重复外发已拒绝发送" };
          }
          if (m.occurredAt > effTarget.occurredAt) {
            return { ok: false, preDispatch: true, error: blockMsg };
          }
          if (m.occurredAt === effTarget.occurredAt) {
            const tPos = parseLarkMessagePosition(effTarget.messagePosition);
            const mPos = parseLarkMessagePosition(m.messagePosition);
            if (tPos === undefined || mPos === undefined || mPos > tPos) {
              return { ok: false, preDispatch: true, error: blockMsg };
            }
          }
        } else if (finalPass) {
          if (m.occurredAt === undefined || m.occurredAt >= cutoffMs || Boolean(threadId && m.threadId === threadId)) {
            return { ok: false, preDispatch: true, error: blockMsg };
          }
        }
      } else if (m.occurredAt === undefined || m.occurredAt >= cutoffMs || (latestInAt > 0 && m.occurredAt >= latestInAt)) {
        return { ok: false, preDispatch: true, error: blockMsg };
      }
    }
    return undefined;
  };

  for (let page = 0; page < maxPages; page++) {
    const baseArgs = threadId
      ? larkImArgs(profile, "+threads-messages-list", [
          "--thread", threadId, "--order", "desc", "--page-size", "50",
          ...(pageToken ? ["--page-token", pageToken] : []),
        ])
      : larkImArgs(profile, "+chat-messages-list", [
          "--chat-id", chatId, "--order", "desc", "--page-size", "50",
          ...(pageToken ? ["--page-token", pageToken] : []),
        ]);
    const res = await runCli(baseArgs, 10_000);
    if (!res.ok) {
      return { ok: false, preDispatch: true, error: "发送前无法实时核验飞书会话最新消息，为防重复外发已拒绝发送" };
    }
    const parsed = extractImMessagesFromData(res.data, { sourceOrder: "desc" });
    if (parsed.partial) {
      return { ok: false, preDispatch: true, error: "发送前实时核验飞书消息不完整，为防重复外发已拒绝发送" };
    }
    let pageOldestAt = Number.POSITIVE_INFINITY;
    let sawTargetOnPage = false;
    for (const m of parsed.messages) {
      if (seenIds.has(m.messageId)) continue;
      seenIds.add(m.messageId);
      if (m.occurredAt !== undefined && m.occurredAt < pageOldestAt) pageOldestAt = m.occurredAt;
      if (replyTo && m.messageId === replyTo) {
        sawTargetOnPage = true;
        effTarget ??= m;
      }
      if (m.deleted || m.msgType === "system") continue;
      const cleanSender = m.senderId?.trim();
      if (cleanSender && cleanSender !== selfOpenId) {
        if (m.occurredAt !== undefined && m.occurredAt > latestInAt) latestInAt = m.occurredAt;
      } else if ((!cleanSender || cleanSender === selfOpenId) && !sentMessageIds.has(m.messageId) && m.messageId !== replyTo) {
        candidates.push(m);
      }
    }

    const immediateBlock = checkCandidates(false);
    if (immediateBlock) return immediateBlock;

    if (sawTargetOnPage) {
      reachedCoverage = true;
      break;
    }
    if (replyTo && effTarget?.occurredAt !== undefined && pageOldestAt < effTarget.occurredAt) {
      reachedCoverage = true;
      break;
    }
    if (!replyTo && pageOldestAt < cutoffMs) {
      reachedCoverage = true;
      break;
    }
    if (!parsed.hasMore) {
      reachedCoverage = true;
      break;
    }
    if (!parsed.pageToken) {
      return { ok: false, preDispatch: true, error: "发送前实时核验飞书分页游标缺失，为防重复外发已拒绝发送" };
    }
    pageToken = parsed.pageToken;
  }

  const finalBlock = checkCandidates(true);
  if (finalBlock) return finalBlock;

  if (!reachedCoverage) {
    return { ok: false, preDispatch: true, error: "发送前未能完整回溯至目标消息锚点，为防重复外发已拒绝发送" };
  }
  return { ok: true };
}
