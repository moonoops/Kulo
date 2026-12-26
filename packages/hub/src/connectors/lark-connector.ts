import fs from "node:fs";
import os from "node:os";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type {
  AssistantMessageDirection, LarkChannelDiagnostics, LarkConnectorSnapshot, LarkProfileView, RawConnectorEvent,
} from "@kulo/protocol";
import { isSensitiveNotificationPayload } from "@kulo/protocol";
import { asRecord, compact } from "../core/validation.js";
import { buildAugmentedHostPath, findHostExecutable } from "../host-path.js";
import type { LarkDeviceRouter } from "./lark-devices.js";
import { planError } from "../ongoing-plan.js";
import { recurringLarkAccess, type RecurringLarkAccount } from "../recurring-lark.js";
import {
  buildImConnectorEvent, classifyOrganizationKind, extractCalendarEventsFromData, extractChatDirectoryFromData,
  extractImMessagesFromData, extractSentMessageId, fetchLarkReplyTargetDisplay, formatLarkLocalIso,
  larkErrorDiag, larkImArgs, larkProfileArgs, larkScopeMessage, parseLarkAuthStatus, parseLarkCliEnvelope,
  parseLarkProfileList, resolveImMessageDisplay, SAFE_CHAT_ID_RE, SAFE_PROFILE_RE, sortLarkChronologically,
  verifyNoRecentSelfReplyBeforeSend,
  type LarkChatSummary, type LarkCliParsedError, type LarkExecResult, type LarkReplyTargetDisplay, type ParsedLarkAuthStatus,
} from "./lark-cli-parsers.js";

export { classifyOrganizationKind, parseLarkProfileList, type LarkExecResult };

const MAX_OUT = 512 * 1024;
const MAX_QUERY_BYTES = 18_000;
const INITIAL_LOOKBACK_MS = 2 * 3_600_000;
const OVERLAP_MS = 5 * 60_000;
const MAX_LOOKBACK_MS = 24 * 3_600_000;
const SAFE_MESSAGE_ID_RE = /^om_[A-Za-z0-9._-]{1,140}$/;
const SAFE_THREAD_ID_RE = /^om(?:t)?_[A-Za-z0-9._-]{1,140}$/;

export const normalizeLarkReplyText = (raw: unknown): string =>
  typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "").trim().slice(0, 4_000) : "";

export type LarkExecRunner = (exe: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<LarkExecResult>;
export interface LarkPersistedConfig { enabled: boolean; selectedProfiles: string[] }
export interface LarkIngestResult { inserted: number; deduplicated: number }
export interface LarkPendingWindow {
  startMs: number; endMs: number; pageToken?: string;
  pendingMessageIds?: string[]; pendingThreadIds?: string[]; backfill?: boolean;
}
export interface LarkRouteState {
  mode?: "search" | "chat_list"; scopesFingerprint?: string;
  searchMissingScopes?: string[]; chatListMissingScopes?: string[]; calendarMissingScopes?: string[];
}
export interface LarkSyncCursorRecord {
  accountKey: string; channel: "im" | "calendar"; completedUntilMs?: number;
  verifiedSinceMs?: number; calendarRevision?: string;
  pendingWindow?: LarkPendingWindow; chatCursors?: Record<string, number>; routeState?: LarkRouteState; updatedAt: number;
}
export interface LarkSyncCursorStore {
  get(accountKey: string, channel: "im" | "calendar"): Promise<LarkSyncCursorRecord | undefined>;
  save(record: LarkSyncCursorRecord): Promise<void>;
  inspectEvents?(profiles: string[], since: number, until: number): Promise<{ lastId?: string; pending: boolean; due: boolean }>;
}
export interface LarkCheckinObservation {
  revision: string; through: number; covered: boolean; empty: boolean; needsReview: boolean;
}
export interface LarkProfileSyncReport {
  profile: string; ok: boolean; calendar?: LarkChannelDiagnostics; im?: LarkChannelDiagnostics; error?: string;
}
export interface LarkSyncSummary {
  syncedProfiles: number; ingestedCount: number; deduplicatedCount: number; profiles: LarkProfileSyncReport[]; error?: string;
}
export interface LarkConnectorServiceHost {
  persistedConfig(): Promise<LarkPersistedConfig>;
  saveConfig(next: LarkPersistedConfig): Promise<void>;
  redact(text: string): string;
  onEvents: (profile: string, events: RawConnectorEvent[], epoch?: string) => Promise<void | LarkIngestResult>;
  devices?: LarkDeviceRouter; cursorStore?: LarkSyncCursorStore; executablePath?: string; runner?: LarkExecRunner; pollIntervalMs?: number; now?: () => number;
}
type DirEntry = { chats: Map<string, LarkChatSummary>; mutedChatIds: Set<string>; hasMore: boolean; refreshedAt: number };
type SyncAcc = { fetched: number; ingested: number; dedup: number };
const accountOf = (profile: string, auth: ParsedLarkAuthStatus) => {
  const app = auth.appId?.trim() || profile;
  return auth.openId?.trim() ? `${app}:${auth.openId.trim()}` : app;
};
const cursorKey = (profile: string, auth: ParsedLarkAuthStatus) => (auth.view.deviceId ? profile + ":" : "") + accountOf(profile, auth);
const scopeOf = (auth: ParsedLarkAuthStatus) => `${auth.grantedAt ?? ""}|${[...new Set(auth.scopes)].sort().join(",")}`;
const revisionOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const clampLimit = (n?: number) => Math.max(1, Math.min(50, Math.floor(n ?? 25)));
const winStart = (since: number | undefined, now: number) => Math.max((since ?? now - INITIAL_LOOKBACK_MS) - OVERLAP_MS, now - MAX_LOOKBACK_MS);
const isoRange = (s: number, e: number) => ["--start", formatLarkLocalIso(s), "--end", formatLarkLocalIso(e)];
const pushUnique = (list: string[], items: readonly string[]) => {
  for (const x of items) if (!list.includes(x)) list.push(x);
};
const cliErr = (profile: string, err: LarkCliParsedError, extra: Record<string, unknown> = {}) => compact({
  ok: false, profile, ...extra, error: err.message, missingScopes: err.missingScopes.length ? err.missingScopes : undefined,
});
const imDiag = (
  acc: SyncAcc, partial: boolean, opts: { pendingCount?: number; note?: string; error?: string } = {},
): LarkChannelDiagnostics => compact({
  status: partial ? ("partial" as const) : ("ok" as const),
  fetchedCount: acc.fetched, ingestedCount: acc.ingested, deduplicatedCount: acc.dedup,
  pendingCount: opts.pendingCount && opts.pendingCount > 0 ? opts.pendingCount : undefined,
  coverage: partial ? ("partial" as const) : ("complete" as const), note: opts.note, error: opts.error,
});

export function findLarkCliExecutable(explicit?: string): string | undefined {
  if (!explicit) return findHostExecutable("lark-cli");
  try {
    if (!fs.statSync(explicit).isFile()) return undefined;
    fs.accessSync(explicit, fs.constants.X_OK);
    return explicit;
  } catch { return undefined; }
}

const defaultLarkRunner: LarkExecRunner = (exe, args, timeoutMs, signal) => new Promise((resolve) => {
  execFile(exe, args, {
    cwd: os.tmpdir(), timeout: timeoutMs, signal, maxBuffer: MAX_OUT, windowsHide: true,
    env: {
      PATH: buildAugmentedHostPath(), HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8",
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
    },
  }, (error, stdout, stderr) => {
    const out = String(stdout ?? "").slice(0, MAX_OUT);
    const err = String(stderr ?? error?.message ?? "").slice(0, 16 * 1024);
    if (!error) return resolve({ ok: true, stdout: out, stderr: err });
    const rawCode = (error as NodeJS.ErrnoException & { code?: string | number }).code;
    resolve(compact({ ok: false, stdout: out, stderr: err, code: typeof rawCode === "string" ? rawCode : undefined, exitCode: typeof rawCode === "number" ? rawCode : undefined }));
  });
});

function boundSerializedList<T>(items: T[], maxBytes: number): { items: T[]; truncated: boolean } {
  const kept: T[] = [];
  let bytes = 2;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (kept.length && bytes + size > maxBytes) return { items: kept, truncated: true };
    kept.push(item);
    bytes += size;
  }
  return { items: kept, truncated: false };
}

export class LarkConnectorService {
  readonly #host: LarkConnectorServiceHost;
  readonly #pollIntervalMs: number;
  readonly #cursorStore: LarkSyncCursorStore;
  readonly #now: () => number;
  #pollTimer: NodeJS.Timeout | null = null;
  #initialTimer: NodeJS.Timeout | null = null;
  #syncPromise: Promise<LarkSyncSummary> | null = null;
  #lastSyncAt: number | undefined;
  #lastError: string | undefined;
  #cachedProfiles: LarkProfileView[] | null = null;
  #cachedProfilesAt = 0;
  #cachedBindings?: string;
  #authCache = new Map<string, ParsedLarkAuthStatus>();
  #profileChannels = new Map<string, { calendar?: LarkChannelDiagnostics; im?: LarkChannelDiagnostics }>();
  #directoryCache = new Map<string, DirEntry>();
  #seenCalendarKeys = new Set<string>();
  #sentMessageIds = new Map<string, Set<string>>();
  #closed = false;

  constructor(host: LarkConnectorServiceHost) {
    this.#host = host;
    this.#pollIntervalMs = host.pollIntervalMs ?? 90_000;
    const mem = new Map<string, LarkSyncCursorRecord>();
    this.#cursorStore = host.cursorStore ?? {
      get: async (k, ch) => mem.get(`${k}\0${ch}`),
      save: async (r) => { mem.set(`${r.accountKey}\0${r.channel}`, r); },
    };
    this.#now = host.now ?? Date.now;
  }

  #resolveExe() { return this.#host.runner ? (this.#host.executablePath ?? "lark-cli") : findLarkCliExecutable(this.#host.executablePath); }
  async #exec(args: string[], timeoutMs = 12_000, signal?: AbortSignal): Promise<LarkExecResult> {
    signal?.throwIfAborted();
    const exe = this.#resolveExe();
    if (!exe) return { ok: false, code: "ENOENT", stdout: "", stderr: "未检测到 lark-cli，请先安装并登录飞书 CLI。" };
    return (this.#host.runner ?? defaultLarkRunner)(exe, args, timeoutMs, signal);
  }
  async #runCli(args: string[], timeoutMs = 12_000, signal?: AbortSignal) {
    return parseLarkCliEnvelope(await this.#exec(args, timeoutMs, signal), this.#host.redact);
  }

  async #ingest(profile: string, events: RawConnectorEvent[], auth: ParsedLarkAuthStatus): Promise<LarkIngestResult> {
    if (!events.length) return { inserted: 0, deduplicated: 0 };
    const res = await this.#host.onEvents(profile, events, auth.sourceEpoch);
    if (this.#cursorStore.inspectEvents && (!res || !Number.isSafeInteger(res.inserted) || res.inserted < 0 ||
      !Number.isSafeInteger(res.deduplicated) || res.deduplicated < 0 || res.inserted + res.deduplicated !== events.length)) {
      throw Error("飞书事件未全部入账，保留同步位置。");
    }
    return res && typeof res === "object" && typeof res.inserted === "number"
      ? { inserted: Math.max(0, res.inserted), deduplicated: Math.max(0, res.deduplicated ?? 0) }
      : { inserted: events.length, deduplicated: 0 };
  }

  async #ingestImMessages(
    profile: string, auth: ParsedLarkAuthStatus, messages: ReturnType<typeof extractImMessagesFromData>["messages"],
    dirEntry: DirEntry | undefined, forceBackfill: boolean, now: number, acc: SyncAcc,
  ): Promise<void> {
    acc.fetched += messages.length;
    const events = sortLarkChronologically(
      messages.flatMap((message) => {
        const ev = buildImConnectorEvent({
          profile, message, selfOpenId: auth.openId, selfUserName: auth.userName,
          chatDirectory: dirEntry?.chats, mutedChatIds: dirEntry?.mutedChatIds,
          backfill: forceBackfill || (message.occurredAt !== undefined && now - message.occurredAt > 20 * 60_000),
          redact: this.#host.redact,
        });
        return ev ? [ev] : [];
      }),
      (ev) => ({ occurredAt: ev.occurredAt, chatId: ev.messageMeta?.chatId ?? ev.threadHint, messagePosition: ev.messageMeta?.messagePosition }),
    );
    if (!events.length) return;
    const res = await this.#ingest(profile, events, auth);
    acc.ingested += res.inserted;
    acc.dedup += res.deduplicated;
  }

  async #refreshDirectory(
    profile: string, options: { force?: boolean; includeMutedDiff?: boolean } = {}, signal?: AbortSignal,
  ): Promise<{ entry?: DirEntry; error?: LarkCliParsedError }> {
    const now = this.#now();
    const cached = this.#directoryCache.get(profile);
    if (!options.force && cached && now - cached.refreshedAt < 5 * 60_000) return { entry: cached };
    const listFlags = ["--types", "p2p,group", "--sort", "active_time", "--page-size", "50"];
    const env = await this.#runCli(larkImArgs(profile, "+chat-list", listFlags, false), 12_000, signal);
    if (!env.ok) return compact({ entry: cached, error: env.error });
    const parsed = extractChatDirectoryFromData(env.data);
    const chats = new Map(parsed.chats.map((c) => [c.chatId, c]));
    const mutedChatIds = new Set<string>();
    const unmutedEnv = options.includeMutedDiff !== false && parsed.chats.some((c) => c.chatMode !== "p2p")
      ? await this.#runCli(larkImArgs(profile, "+chat-list", [...listFlags, "--exclude-muted"], false), 10_000, signal) : undefined;
    if (unmutedEnv?.ok) {
      const unmuted = new Set(extractChatDirectoryFromData(unmutedEnv.data).chats.map((c) => c.chatId));
      for (const chat of parsed.chats) if (chat.chatMode !== "p2p" && !unmuted.has(chat.chatId)) {
        mutedChatIds.add(chat.chatId);
        chat.muted = true;
      }
    }
    const entry: DirEntry = { chats, mutedChatIds, hasMore: parsed.hasMore, refreshedAt: now };
    this.#directoryCache.set(profile, entry);
    return { entry };
  }

  async #backfillPending(
    profile: string, auth: ParsedLarkAuthStatus, remMsgs: string[], remThreads: string[],
    dirEntry: DirEntry | undefined, backfill: boolean, now: number, acc: SyncAcc,
  ): Promise<LarkCliParsedError | undefined> {
    const runBatch = async (args: string[], sourceOrder: "asc" | "desc", expected?: string[]) => {
      const env = await this.#runCli(args, 15_000);
      if (!env.ok) return env.error;
      const page = extractImMessagesFromData(env.data, { sourceOrder });
      await this.#ingestImMessages(profile, auth, page.messages, dirEntry, backfill, now, acc);
      if (page.partial || page.hasMore || expected?.some((id) => !page.messages.some((m) => m.messageId === id))) {
        return { kind: "cli_error" as const, missingScopes: [], message: "飞书补查尚未完整返回" };
      }
      return undefined;
    };
    if (remMsgs.length) {
      const batch = remMsgs.slice(0, 50);
      const err = await runBatch(larkImArgs(profile, "+messages-mget", ["--message-ids", batch.join(",")]), "desc", batch);
      if (err) return err;
      remMsgs.splice(0, batch.length);
    }
    while (remThreads.length) {
      const err = await runBatch(larkImArgs(profile, "+threads-messages-list", [
        "--thread", remThreads[0]!, "--order", "asc", "--page-size", "50",
      ]), "asc");
      if (err) return err;
      remThreads.shift();
    }
    return undefined;
  }

  async #syncFallbackChatList(
    profile: string, auth: ParsedLarkAuthStatus, cursor: LarkSyncCursorRecord, routeState: LarkRouteState, now: number,
  ): Promise<LarkChannelDiagnostics> {
    const dirOut = await this.#refreshDirectory(profile, { force: false, includeMutedDiff: true });
    if (!dirOut.entry) return larkErrorDiag(dirOut.error ?? { kind: "cli_error", missingScopes: [], message: "无法获取飞书会话目录" });
    const allChats = [...dirOut.entry.chats.values()], targetChats = allChats.slice(0, 15);
    const partialByCap = dirOut.entry.hasMore || allChats.length > 15, chatCursors = { ...(cursor.chatCursors ?? {}) };
    const isColdStart = cursor.completedUntilMs === undefined && !Object.keys(chatCursors).length, defaultStart = winStart(cursor.completedUntilMs, now);
    const acc: SyncAcc = { fetched: 0, ingested: 0, dedup: 0 }, pendingThreads: string[] = [];
    let pendingCount = 0, succeededChats = 0, partial = partialByCap, firstError: LarkCliParsedError | undefined;
    for (let i = 0; i < targetChats.length; i += 3) {
      const results = await Promise.all(targetChats.slice(i, i + 3).map(async (chat) => {
        const startMs = chatCursors[chat.chatId] !== undefined ? winStart(chatCursors[chat.chatId], now) : defaultStart;
        const args = larkImArgs(profile, "+chat-messages-list", ["--chat-id", chat.chatId, ...isoRange(startMs, now), "--order", "desc", "--page-size", "20"]);
        return { chat, env: await this.#runCli(args, 15_000) };
      }));
      for (const { chat, env } of results) {
        if (!env.ok) {
          firstError ??= env.error;
          if (env.error.kind === "missing_scope") routeState.chatListMissingScopes = env.error.missingScopes;
          continue;
        }
        succeededChats++;
        const page = extractImMessagesFromData(env.data, { chatId: chat.chatId, chatName: chat.name, chatType: chat.chatMode, sourceOrder: "desc" });
        if (page.hasMore || page.partial) {
          partial = true;
          pendingCount += page.pendingThreadIds.length + (page.hasMore ? 1 : 0);
        }
        pushUnique(pendingThreads, page.pendingThreadIds);
        await this.#ingestImMessages(profile, auth, page.messages, dirOut.entry, isColdStart, now, acc);
        if (!page.hasMore && !page.partial) chatCursors[chat.chatId] = now;
      }
    }
    if (pendingThreads.length) {
      const remThreads = pendingThreads.slice(0, 5);
      await this.#backfillPending(profile, auth, [], remThreads, dirOut.entry, isColdStart, now, acc);
      if (remThreads.length || pendingThreads.length > 5) {
        partial = true;
        pendingCount += remThreads.length + Math.max(0, pendingThreads.length - 5);
      }
    }
    if (!succeededChats && targetChats.length && firstError) {
      await this.#cursorStore.save({ ...cursor, routeState, updatedAt: now });
      return larkErrorDiag(firstError);
    }
    partial ||= Boolean(firstError || dirOut.error);
    await this.#cursorStore.save(compact({
      accountKey: cursor.accountKey, channel: "im" as const, completedUntilMs: partial ? cursor.completedUntilMs : now,
      chatCursors, routeState: { ...routeState, mode: "chat_list" as const }, updatedAt: now,
    }));
    const note = partial
      ? (partialByCap ? `降级逐会话同步，覆盖最近活跃的 ${targetChats.length} 个会话` : "部分会话达到分页或线程上限，将在后续轮次补齐") : undefined;
    return imDiag(acc, partial, { pendingCount, note, error: firstError?.message ?? dirOut.error?.message });
  }

  async #syncImChannel(profile: string, auth: ParsedLarkAuthStatus): Promise<LarkChannelDiagnostics> {
    const now = this.#now();
    const accountKey = cursorKey(profile, auth), scopesFp = scopeOf(auth);
    const cursor: LarkSyncCursorRecord = (await this.#cursorStore.get(accountKey, "im")) ?? { accountKey, channel: "im", updatedAt: now };
    const routeState: LarkRouteState = cursor.routeState?.scopesFingerprint === scopesFp ? { ...cursor.routeState } : { scopesFingerprint: scopesFp };
    const dirOut = await this.#refreshDirectory(profile, { force: false, includeMutedDiff: true });
    if (routeState.mode === "chat_list" && routeState.searchMissingScopes?.length) {
      return this.#syncFallbackChatList(profile, auth, cursor, routeState, now);
    }
    const win: LarkPendingWindow = cursor.pendingWindow ? { ...cursor.pendingWindow } : {
      startMs: cursor.completedUntilMs !== undefined ? winStart(cursor.completedUntilMs, now) : now - INITIAL_LOOKBACK_MS,
      endMs: now, backfill: cursor.completedUntilMs === undefined,
    };
    const acc: SyncAcc = { fetched: 0, ingested: 0, dedup: 0 };
    const pendingMsgs = [...(win.pendingMessageIds ?? [])], pendingThreads = [...(win.pendingThreadIds ?? [])];
    let pagesFetched = 0, pageToken = win.pageToken, partialNote: string | undefined, hasMoreAfterBudget = false, finishedWindow = false;
    const savePending = (nextRoute = routeState) => this.#cursorStore.save(compact({
      accountKey, channel: "im" as const, completedUntilMs: cursor.completedUntilMs,
      pendingWindow: compact({
        startMs: win.startMs, endMs: win.endMs, pageToken,
        pendingMessageIds: pendingMsgs.length ? pendingMsgs : undefined,
        pendingThreadIds: pendingThreads.length ? pendingThreads : undefined,
        backfill: win.backfill ? true : undefined,
      }),
      routeState: nextRoute, updatedAt: now,
    }));
    if (pendingMsgs.length || pendingThreads.length) {
      const err = await this.#backfillPending(profile, auth, pendingMsgs, pendingThreads, dirOut.entry, Boolean(win.backfill), now, acc);
      if (err) {
        await savePending();
        return imDiag(acc, true, { pendingCount: pendingMsgs.length + pendingThreads.length, error: larkScopeMessage(err) });
      }
    }
    while (pagesFetched < 3) {
      const args = larkImArgs(profile, "+messages-search", [
        "--query=", ...isoRange(win.startMs, win.endMs), "--page-size", "50", ...(pageToken ? ["--page-token", pageToken] : []),
      ]);
      const env = await this.#runCli(args, 18_000);
      if (!env.ok) {
        if (env.error.kind === "missing_scope" && pagesFetched === 0 && !cursor.pendingWindow) {
          routeState.mode = "chat_list";
          routeState.searchMissingScopes = env.error.missingScopes;
          return this.#syncFallbackChatList(profile, auth, cursor, routeState, now);
        }
        await savePending();
        return larkErrorDiag(env.error, {
          status: pagesFetched > 0 ? "partial" : env.error.kind === "missing_scope" ? "missing_scope" : "error",
          fetchedCount: acc.fetched, ingestedCount: acc.ingested, deduplicatedCount: acc.dedup, coverage: "partial",
        });
      }
      pagesFetched++;
      const page = extractImMessagesFromData(env.data, { sourceOrder: "desc" });
      partialNote = page.note ?? page.notice ?? partialNote;
      pushUnique(pendingMsgs, page.pendingMessageIds);
      pushUnique(pendingThreads, page.pendingThreadIds);
      const needsDir = page.messages.some((m) => !m.chatName && !dirOut.entry?.chats.has(m.chatId));
      const effectiveDir = needsDir ? (await this.#refreshDirectory(profile, { force: true, includeMutedDiff: true })).entry ?? dirOut.entry : dirOut.entry;
      await this.#ingestImMessages(profile, auth, page.messages, effectiveDir, Boolean(win.backfill), now, acc);
      if (page.incomplete) {
        await savePending();
        return imDiag(acc, true, { pendingCount: 1, note: "消息内容或分页信息不完整，下轮继续补查" });
      }
      pageToken = page.hasMore ? page.pageToken : undefined;
      if (!page.hasMore || !pageToken) {
        finishedWindow = true;
        break;
      }
      if (pagesFetched >= 3) hasMoreAfterBudget = true;
    }
    if (pendingMsgs.length) await this.#backfillPending(profile, auth, pendingMsgs, pendingThreads, dirOut.entry, Boolean(win.backfill), now, acc);
    if (!finishedWindow || hasMoreAfterBudget || pendingMsgs.length || pendingThreads.length) {
      await savePending({ ...routeState, mode: "search" });
      return imDiag(acc, true, {
        pendingCount: pendingMsgs.length + pendingThreads.length + (hasMoreAfterBudget ? 1 : 0),
        note: partialNote || "单轮消息数超过分页上限，剩余区间将在下一轮自动补齐",
      });
    }
    const connected = cursor.routeState?.scopesFingerprint === scopesFp && cursor.routeState.mode === "search" &&
      cursor.verifiedSinceMs !== undefined && (cursor.completedUntilMs ?? 0) >= win.startMs;
    await this.#cursorStore.save(compact({
      accountKey, channel: "im" as const, completedUntilMs: win.endMs, routeState: { ...routeState, mode: "search" as const }, updatedAt: now,
      verifiedSinceMs: partialNote ? undefined : connected ? cursor.verifiedSinceMs : win.startMs,
    }));
    return imDiag(acc, Boolean(partialNote), { note: partialNote });
  }

  async #inspectProfileAuth(name: string, signal?: AbortSignal): Promise<ParsedLarkAuthStatus> {
    const parsed = parseLarkAuthStatus(await this.#exec(larkProfileArgs(name, "auth", "status", "--json"), 8_000, signal), name, this.#host.redact);
    const binding = this.#host.devices?.get(name);
    parsed.sourceEpoch = this.#host.devices?.epoch(name);
    if (binding) Object.assign(parsed.view, { deviceId: binding.deviceId, accountLabel: this.#host.devices!.label(binding), connectionRevision: binding.revision });
    if (this.#authCache.get(name)?.sourceEpoch !== parsed.sourceEpoch || !parsed.view.ready) this.#directoryCache.delete(name);
    this.#authCache.set(name, parsed);
    return parsed;
  }

  #decorateProfile(view: LarkProfileView): LarkProfileView {
    const ch = this.#profileChannels.get(view.name);
    return ch ? compact({ ...view, calendar: ch.calendar, im: ch.im }) : view;
  }
  getSelfSenderAliases(profile: string): string[] {
    const name = this.#authCache.get(profile)?.userName?.trim();
    return name ? [...new Set([name, `我 (${name})`])] : [];
  }
  async start(): Promise<void> {
    const previous = await this.#host.persistedConfig();
    const config = this.#host.devices ? await this.#host.devices.migrate(previous, this.#cursorStore).catch(() => {
      console.warn("[KuloConnector] lark-cli migration_unverified");
      return { enabled: false, selectedProfiles: previous.selectedProfiles };
    }) : previous;
    if (config !== previous && JSON.stringify(previous) === JSON.stringify(await this.#host.persistedConfig())) await this.#host.saveConfig(config);
    if ((await this.#host.persistedConfig()).enabled) this.#schedulePolling(true);
  }

  async listProfiles(): Promise<LarkProfileView[]> {
    if (!this.#resolveExe()) return [];
    const listRes = await this.#exec(["profile", "list"], 6_000);
    const names = parseLarkProfileList(listRes.ok ? listRes.stdout : "", !this.#host.devices);
    return Promise.all(names.map(async (name) => this.#decorateProfile((await this.#inspectProfileAuth(name)).view)));
  }

  async #targetProfiles(cfg: LarkPersistedConfig): Promise<string[]> {
    return cfg.selectedProfiles.length || this.#host.devices
      ? cfg.selectedProfiles.filter((p) => SAFE_PROFILE_RE.test(p) && (!this.#host.devices || this.#host.devices.get(p)))
      : (await this.listProfiles()).filter((p) => p.ready).map((p) => p.name);
  }

  async recurringAccount(requested?: string): Promise<RecurringLarkAccount> {
    const cfg = await this.#host.persistedConfig();
    if (this.#closed || !cfg.enabled) throw planError("飞书连接已停用。");
    const profiles = await this.#targetProfiles(cfg);
    const profile = requested ?? (profiles.length === 1 ? profiles[0] : undefined);
    if (!profile || !SAFE_PROFILE_RE.test(profile) || !profiles.includes(profile)) throw planError("请明确选择已授权的飞书账号。");
    const auth = await this.#inspectProfileAuth(profile);
    if (!auth.view.ready || !auth.appId || !auth.openId) throw planError("无法核对飞书个人账号。");
    return { profile, fingerprint: revisionOf([profile, accountOf(profile, auth), scopeOf(auth), auth.view.deviceId, auth.view.connectionRevision]) };
  }

  recurringAccess(account: RecurringLarkAccount) {
    return recurringLarkAccess(account.profile, async (args, authorize) => {
      const live = await this.recurringAccount(account.profile);
      if (live.fingerprint !== account.fingerprint) throw planError("飞书账号或权限已改变，请重新确认。");
      await authorize();
      if (this.#closed) throw planError("飞书连接已停用。");
      return this.#runCli(args, 20_000);
    }, this.#host.redact);
  }

  async status(options: { force?: boolean } = {}): Promise<LarkConnectorSnapshot> {
    const cfg = await this.#host.persistedConfig();
    const cliAvailable = Boolean(this.#resolveExe());
    let profiles: LarkProfileView[] = [];
    if (cliAvailable) {
      const bindings = this.#host.devices?.cacheKey();
      if (!options.force && this.#cachedProfiles && bindings === this.#cachedBindings && this.#now() - this.#cachedProfilesAt < 20_000) {
        profiles = this.#cachedProfiles.map((p) => this.#decorateProfile(p));
      } else {
        profiles = await this.listProfiles();
        this.#cachedBindings = bindings;
        this.#cachedProfiles = profiles;
        this.#cachedProfilesAt = this.#now();
      }
    }
    const selectedProfiles = cfg.selectedProfiles.length || this.#host.devices ? cfg.selectedProfiles : profiles.filter((p) => p.ready).map((p) => p.name);
    return compact({ enabled: cfg.enabled, cliAvailable, profiles, selectedProfiles, lastSyncAt: this.#lastSyncAt, error: this.#lastError });
  }

  async isProfileLive(profileId?: string, options: { force?: boolean } = {}): Promise<boolean> {
    if (this.#closed) return false;
    const snap = await this.status({ force: options.force ?? true });
    if (!snap.enabled || !snap.cliAvailable || !snap.selectedProfiles?.length) return false;
    const readyByName = new Map(snap.profiles.map((p) => [p.name, Boolean(p.ready)]));
    if (profileId?.trim()) return snap.selectedProfiles.includes(profileId.trim()) && readyByName.get(profileId.trim()) === true;
    return snap.selectedProfiles.some((name) => readyByName.get(name) === true);
  }

  async configure(input: { enabled?: boolean; selectedProfiles?: string[] }): Promise<LarkConnectorSnapshot> {
    const prev = await this.#host.persistedConfig();
    const requested = [...new Set((input.selectedProfiles ?? prev.selectedProfiles).map((p) => p.trim()))];
    const selectedProfiles = requested.filter((p) => SAFE_PROFILE_RE.test(p) && (!this.#host.devices || this.#host.devices.get(p)));
    const enabled = (input.enabled ?? prev.enabled) && (!this.#host.devices || (selectedProfiles.length > 0 && selectedProfiles.length === requested.length));
    this.#cachedProfiles = null;
    this.#directoryCache.clear();
    for (const id of this.#authCache.keys()) if (!enabled || !selectedProfiles.includes(id)) {
      this.#authCache.delete(id); this.#profileChannels.delete(id); this.#sentMessageIds.delete(id);
    }
    // A legacy empty or unknown profile list cannot turn every historical account back on.
    await this.#host.saveConfig({ enabled, selectedProfiles: !enabled && input.enabled !== false && this.#host.devices ? prev.selectedProfiles : selectedProfiles });
    this.#lastError = undefined;
    if (enabled) {
      this.#schedulePolling(false);
      void this.syncNow().catch(() => {});
    } else this.#stopPolling();
    return this.status({ force: true });
  }

  syncNow(): Promise<LarkSyncSummary> {
    if (this.#closed) return Promise.resolve({ syncedProfiles: 0, ingestedCount: 0, deduplicatedCount: 0, profiles: [] });
    return (this.#syncPromise ??= this.#runSyncNow().finally(() => { this.#syncPromise = null; }));
  }

  // A poll with zero insertions is insufficient. An intervening poll can have
  // advanced the ledger, and a partially completed search can still have gaps.
  async inspectCheckin(since: number, until: number): Promise<LarkCheckinObservation | undefined> {
    if (!this.#cursorStore.inspectEvents || this.#closed || since > until) return;
    const sync = await this.syncNow();
    if (sync.error || !sync.profiles.length || sync.profiles.some((p) => !p.ok || p.error ||
      [p.im, p.calendar].some((d) => d?.status !== "ok" || d.coverage !== "complete" || d.error || d.pendingCount))) return;
    const config = await this.#host.persistedConfig();
    if (!config.enabled || this.#closed) return;
    let profiles = [...config.selectedProfiles];
    if (!profiles.length) {
      const list = await this.#exec(["profile", "list"], 6_000);
      if (!list.ok || !list.stdout.trim()) return;
      profiles = parseLarkProfileList(list.stdout, false);
    }
    profiles.sort();
    if (profiles.length !== sync.profiles.length || profiles.some((name) => !sync.profiles.some((p) => p.profile === name))) return;
    const stamps = [];
    let through = Infinity, covered = true, emptyAgenda = true;
    for (const profile of profiles) {
      const auth = this.#authCache.get(profile);
      if (!auth?.view.ready || !auth.openId || !auth.appId) return;
      const account = cursorKey(profile, auth), scopes = scopeOf(auth);
      const [im, cal] = await Promise.all([this.#cursorStore.get(account, "im"), this.#cursorStore.get(account, "calendar")]);
      if (!im || im.pendingWindow || im.routeState?.mode !== "search" || im.routeState.scopesFingerprint !== scopes ||
        !cal?.calendarRevision || !Number.isSafeInteger(im.verifiedSinceMs) ||
        !Number.isSafeInteger(im.completedUntilMs) || !Number.isSafeInteger(cal.completedUntilMs)) return;
      through = Math.min(through, im.completedUntilMs!, cal.completedUntilMs!);
      if (through < until) return;
      covered &&= im.verifiedSinceMs! <= since;
      emptyAgenda &&= cal.calendarRevision === revisionOf([]);
      stamps.push([profile, account, scopes, cal.calendarRevision]);
    }
    const { lastId, pending, due } = await this.#cursorStore.inspectEvents(profiles, since, through);
    return {
      revision: revisionOf([stamps, lastId]), through, covered, empty: !lastId && emptyAgenda,
      needsReview: pending || due || sync.ingestedCount > 0,
    };
  }

  async #runSyncNow(): Promise<LarkSyncSummary> {
    const cfg = await this.#host.persistedConfig();
    const empty = (error?: string): LarkSyncSummary => {
      if (error) this.#lastError = error;
      return compact({ syncedProfiles: 0, ingestedCount: 0, deduplicatedCount: 0, profiles: [], error });
    };
    if (!cfg.enabled) return empty();
    if (!this.#resolveExe()) return empty("未检测到 lark-cli，请先安装并登录飞书 CLI。");

    let syncedProfiles = 0, ingestedCount = 0, deduplicatedCount = 0;
    const profiles: LarkProfileSyncReport[] = [], fatalErrors: string[] = [];
    const safeDiag = (p: Promise<LarkChannelDiagnostics>, fb: string): Promise<LarkChannelDiagnostics> =>
      p.catch((e: unknown) => ({ status: "error", error: this.#host.redact(e instanceof Error ? e.message : fb).slice(0, 240) }));
    try {
      const targetProfiles = await this.#targetProfiles(cfg);
      if (!targetProfiles.length) return empty("没有就绪的飞书个人账号可供同步，请先执行 lark-cli auth login。");
      for (const profile of targetProfiles) {
        const auth = await this.#inspectProfileAuth(profile);
        if (!auth.view.ready) {
          const errMsg = auth.view.error || `账号 ${profile} 尚未完成个人用户授权`;
          fatalErrors.push(`${profile}: ${errMsg}`);
          profiles.push({ profile, ok: false, error: errMsg });
          continue;
        }
        const calDiag = await safeDiag(this.#syncCalendarChannel(profile, auth), "飞书日历同步失败");
        const imDiagRes = await safeDiag(this.#syncImChannel(profile, auth), "飞书消息同步失败");
        this.#profileChannels.set(profile, { calendar: calDiag, im: imDiagRes });
        ingestedCount += (calDiag.ingestedCount ?? 0) + (imDiagRes.ingestedCount ?? 0);
        deduplicatedCount += (calDiag.deduplicatedCount ?? 0) + (imDiagRes.deduplicatedCount ?? 0);
        const okSt = (s: LarkChannelDiagnostics["status"]) => s === "ok" || s === "partial";
        if (okSt(calDiag.status) || okSt(imDiagRes.status)) {
          syncedProfiles++;
          const profileErr = !okSt(imDiagRes.status) ? `IM: ${imDiagRes.error ?? "同步异常"}` : undefined;
          if (profileErr) fatalErrors.push(`${profile}: ${profileErr}`);
          profiles.push(compact({ profile, ok: true, calendar: calDiag, im: imDiagRes, error: profileErr }));
        } else {
          const combined = [imDiagRes.error && `IM: ${imDiagRes.error}`, calDiag.error && `日历: ${calDiag.error}`].filter(Boolean).join("；") || "飞书同步失败";
          fatalErrors.push(`${profile}: ${combined}`);
          profiles.push({ profile, ok: false, calendar: calDiag, im: imDiagRes, error: combined });
        }
      }
      if (syncedProfiles > 0) this.#lastSyncAt = this.#now();
      this.#lastError = fatalErrors.length ? this.#host.redact(fatalErrors.join(" | ")).slice(0, 320) : undefined;
    } catch (error) {
      this.#lastError = this.#host.redact(error instanceof Error ? error.message : "飞书同步失败").slice(0, 320);
      return { syncedProfiles, ingestedCount, deduplicatedCount, profiles, error: this.#lastError };
    }
    return compact({ syncedProfiles, ingestedCount, deduplicatedCount, profiles, error: this.#lastError });
  }

  async #syncCalendarChannel(profile: string, auth: ParsedLarkAuthStatus): Promise<LarkChannelDiagnostics> {
    const now = this.#now();
    const env = await this.#runCli(larkProfileArgs(profile, "calendar", "+agenda", "--as", "user", "--format", "json"));
    if (!env.ok) return larkErrorDiag(env.error, {}, "日历");
    const extracted = extractCalendarEventsFromData(profile, env.data, this.#host.redact);
    const fresh: RawConnectorEvent[] = [], candidateKeys: string[] = [];
    let deduplicatedCount = 0, ingestedCount = 0;
    for (const ev of extracted.events) {
      const key = `${profile}:${ev.nativeEventId}:${ev.eventVersion}`;
      if (this.#seenCalendarKeys.has(key)) {
        deduplicatedCount++;
        continue;
      }
      if (!isSensitiveNotificationPayload(ev)) {
        fresh.push(ev);
        candidateKeys.push(key);
      }
    }
    if (fresh.length) {
      const res = await this.#ingest(profile, fresh, auth);
      ingestedCount = res.inserted;
      deduplicatedCount += res.deduplicated;
      for (const k of candidateKeys) this.#seenCalendarKeys.add(k);
      if (this.#seenCalendarKeys.size > 4_000) this.#seenCalendarKeys = new Set([...this.#seenCalendarKeys].slice(-2_000));
    }
    const data = asRecord(env.data);
    const complete = (Array.isArray(env.data) || Array.isArray(data?.items) || Array.isArray(data?.events)) &&
      !data?.has_more && !data?.partial && !data?.truncated && !data?.note && !data?.notice &&
      extracted.skippedUnparseable === 0 && extracted.fetchedCount <= 50;
    if (complete) await this.#cursorStore.save({
      accountKey: cursorKey(profile, auth), channel: "calendar", completedUntilMs: now, updatedAt: now,
      calendarRevision: revisionOf(extracted.events.map((ev) => revisionOf(ev)).sort()),
    });
    return compact({
      status: complete ? ("ok" as const) : ("partial" as const),
      fetchedCount: extracted.fetchedCount, ingestedCount, deduplicatedCount,
      coverage: complete ? ("complete" as const) : ("partial" as const),
      note: extracted.skippedUnparseable > 0 ? `跳过 ${extracted.skippedUnparseable} 条时间格式无法解析的日程` : undefined,
    });
  }

  async #resolveProfile(requested?: string, chatId?: string, signal?: AbortSignal): Promise<{ ok: true; profile: string; auth: ParsedLarkAuthStatus } | { ok: false; error: string }> {
    if (chatId !== undefined && !SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, error: "飞书会话 ID 格式无效（需为 oc_ 开头）。" };
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled) return { ok: false, error: "飞书连接未启用。" };
    if (!this.#resolveExe()) return { ok: false, error: "未检测到 lark-cli。" };
    const allowed = await this.#targetProfiles(cfg);
    if (!allowed.length) return { ok: false, error: "没有已启用的就绪飞书个人账号。" };
    if (!requested?.trim() && allowed.length !== 1) return { ok: false, error: "请明确选择飞书账号。" };
    const target = requested?.trim() || allowed[0]!;
    if (!SAFE_PROFILE_RE.test(target) || !allowed.includes(target)) return { ok: false, error: `飞书账号 '${target}' 未启用或不在已授权范围内。` };
    const auth = await this.#inspectProfileAuth(target, signal);
    return auth.view.ready ? { ok: true, profile: target, auth } : { ok: false, error: auth.view.error || `飞书账号 '${target}' 未完成个人用户授权。` };
  }

  async listChats(params: { profile?: string; query?: string; limit?: number } = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const resolved = await this.#resolveProfile(params.profile, undefined, signal);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile } = resolved;
    const query = params.query?.trim().replace(/[\x00-\x1f\x7f]/g, "") ?? "", lowerQ = query.toLowerCase();
    const dirOut = await this.#refreshDirectory(profile, { force: false, includeMutedDiff: false }, signal);
    if (!dirOut.entry && dirOut.error) return cliErr(profile, dirOut.error);
    const merged = new Map<string, LarkChatSummary>();
    for (const c of dirOut.entry?.chats.values() ?? []) {
      if (!lowerQ || c.name.toLowerCase().includes(lowerQ) || c.chatId.toLowerCase().includes(lowerQ)) merged.set(c.chatId, c);
    }
    if (query) {
      const env = await this.#runCli(larkImArgs(profile, "+chat-search", [`--query=${query.slice(0, 64)}`, "--page-size", "20"], false), 12_000, signal);
      if (env.ok) for (const c of extractChatDirectoryFromData(env.data).chats) if (!merged.has(c.chatId)) merged.set(c.chatId, c);
    }
    const sanitized = [...merged.values()].slice(0, clampLimit(params.limit)).map((c) => compact({
      chatId: c.chatId, name: this.#host.redact(c.name).slice(0, 120), chatMode: c.chatMode,
      muted: c.muted ? true : undefined, external: c.external ? true : undefined,
    }));
    const bounded = boundSerializedList(sanitized, MAX_QUERY_BYTES);
    return { ok: true, untrustedData: true, profile, count: bounded.items.length, truncated: bounded.truncated || merged.size > bounded.items.length, chats: bounded.items };
  }

  async readChat(params: { profile?: string; chatId: string; hours?: number; limit?: number }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const chatId = params.chatId.trim();
    const resolved = await this.#resolveProfile(params.profile, chatId, signal);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile, auth } = resolved, extra = ["--chat-id", chatId, "--order", "desc", "--page-size", String(clampLimit(params.limit))];
    if (typeof params.hours === "number" && Number.isFinite(params.hours) && params.hours > 0) {
      const now = this.#now();
      extra.push(...isoRange(now - Math.min(168, params.hours) * 3_600_000, now));
    }
    const env = await this.#runCli(larkImArgs(profile, "+chat-messages-list", extra), 15_000, signal);
    if (!env.ok) return cliErr(profile, env.error, { chatId });
    const dir = this.#directoryCache.get(profile)?.chats, dirChat = dir?.get(chatId);
    return this.#formatReadResult(profile, auth, extractImMessagesFromData(env.data, compact({ chatId, chatName: dirChat?.name, chatType: dirChat?.chatMode, sourceOrder: "desc" as const })), dir, { chatId });
  }

  async searchMessages(params: { profile?: string; query?: string; chatId?: string; hours?: number; limit?: number } = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const chatId = params.chatId?.trim();
    const resolved = await this.#resolveProfile(params.profile, chatId, signal);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile, auth } = resolved, now = this.#now();
    const query = (params.query ?? "").trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120);
    const hours = typeof params.hours === "number" && Number.isFinite(params.hours) ? Math.max(0.25, Math.min(168, params.hours)) : 24;
    const env = await this.#runCli(larkImArgs(profile, "+messages-search", [
      `--query=${query}`, ...isoRange(now - hours * 3_600_000, now), "--page-size", String(clampLimit(params.limit)), ...(chatId ? ["--chat-id", chatId] : []),
    ]), 18_000, signal);
    if (!env.ok) return cliErr(profile, env.error);
    const dirOut = await this.#refreshDirectory(profile, { force: false, includeMutedDiff: false }, signal);
    return this.#formatReadResult(profile, auth, extractImMessagesFromData(env.data, { sourceOrder: "desc" }), dirOut.entry?.chats, compact({ chatId, hours }));
  }

  #formatReadResult(
    profile: string, auth: ParsedLarkAuthStatus, page: ReturnType<typeof extractImMessagesFromData>,
    dir: ReadonlyMap<string, LarkChatSummary> | undefined, extra: Record<string, unknown>,
  ): Record<string, unknown> {
    const views: Array<{
      messageId: string; chatId: string; chatName?: string; chatType?: "p2p" | "group" | "topic";
      at?: string; sender: string; direction: AssistantMessageDirection; msgType: string;
      text: string; deleted?: boolean; replyTo?: string; threadId?: string; messagePosition?: string;
    }> = [];
    for (const message of sortLarkChronologically(page.messages, (m) => ({
      occurredAt: m.occurredAt, chatId: m.chatId, messagePosition: m.messagePosition,
    }))) {
      if (message.msgType === "system") continue;
      const { chatType, direction, rawChatName, sender, cleanBody } = resolveImMessageDisplay({
        message, selfOpenId: auth.openId, selfUserName: auth.userName, dirEntry: dir?.get(message.chatId),
        redact: this.#host.redact, maxBody: 500,
      });
      const text = message.deleted ? "[消息已撤回]" : cleanBody;
      const senderLabel = sender || "未知发送者";
      if (!message.deleted && isSensitiveNotificationPayload({ appId: `lark:${profile}`, title: rawChatName ?? "", subtitle: senderLabel, body: text })) continue;
      views.push(compact({
        messageId: message.messageId, chatId: message.chatId, chatType,
        chatName: rawChatName ? this.#host.redact(rawChatName).slice(0, 120) : undefined,
        at: message.occurredAt !== undefined ? new Date(message.occurredAt).toISOString() : undefined,
        sender: this.#host.redact(senderLabel).slice(0, 100), direction, msgType: message.msgType,
        text: text || `[${message.msgType}]`, deleted: message.deleted ? true : undefined, replyTo: message.replyTo,
        threadId: message.threadId, messagePosition: message.messagePosition,
      }));
    }
    const bounded = boundSerializedList(views, MAX_QUERY_BYTES);
    return compact({
      ok: true, untrustedData: true, profile, ...extra, count: bounded.items.length,
      hasMore: page.hasMore, partial: page.partial || bounded.truncated,
      pendingMessageIds: page.pendingMessageIds.length ? page.pendingMessageIds.slice(0, 50) : undefined,
      pendingThreadIds: page.pendingThreadIds.length ? page.pendingThreadIds.slice(0, 20) : undefined,
      note: page.note ? this.#host.redact(page.note).slice(0, 200) : undefined,
      notice: page.notice ? this.#host.redact(page.notice).slice(0, 200) : undefined,
      reactionsOmitted: true, messages: bounded.items,
    });
  }

  async resolveReplyTargetDisplay(params: { profile?: string; chatId: string; threadId?: string; replyToMessageId?: string }): Promise<LarkReplyTargetDisplay> {
    const profile = params.profile?.trim() || "default", chatId = params.chatId.trim(), replyTo = params.replyToMessageId?.trim() || undefined;
    if (this.#closed || !SAFE_PROFILE_RE.test(profile) || !SAFE_CHAT_ID_RE.test(chatId) || !this.#resolveExe()) return {};
    if (this.#host.devices && !(await this.#resolveProfile(profile, chatId)).ok) return {};
    const cachedChat = (this.#directoryCache.get(profile) ?? (await this.#refreshDirectory(profile, { force: false, includeMutedDiff: false }).catch(() => undefined))?.entry)?.chats.get(chatId);
    return fetchLarkReplyTargetDisplay({ runCli: (a, ms) => this.#runCli(a, ms), profile, chatId, replyTo: replyTo && SAFE_MESSAGE_ID_RE.test(replyTo) ? replyTo : undefined, cachedChat, redact: this.#host.redact });
  }

  async executeConfirmedReply(
    params: {
      profile?: string; chatId: string; text: string; replyToMessageId?: string; threadId?: string;
      expectedBinding?: {
        profile?: string; accountId?: string; chatId?: string; envId?: string; sourceVersion?: string;
        replyToMessageId?: string; threadId?: string; expectedText?: string;
      };
    },
  ): Promise<{ ok: boolean; preDispatch?: boolean; messageId?: string; error?: string }> {
    if (this.#closed) return { ok: false, preDispatch: true, error: "飞书连接已关闭" };
    const profile = params.profile?.trim() || "default";
    const chatId = params.chatId.trim();
    const text = normalizeLarkReplyText(params.text);
    const replyTo = params.replyToMessageId?.trim() || undefined;
    const threadId = params.threadId?.trim() || undefined;
    if (!SAFE_PROFILE_RE.test(profile)) return { ok: false, preDispatch: true, error: "飞书 profile 名称无效" };
    if (!SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, preDispatch: true, error: "飞书会话 ID 格式无效" };
    if (!text) return { ok: false, preDispatch: true, error: "回复内容不能为空" };
    if (replyTo && !SAFE_MESSAGE_ID_RE.test(replyTo)) return { ok: false, preDispatch: true, error: "飞书被回复消息 ID 格式无效" };
    if (threadId && !SAFE_THREAD_ID_RE.test(threadId)) return { ok: false, preDispatch: true, error: "飞书话题 ID 格式无效" };
    if (threadId && !replyTo) {
      return { ok: false, preDispatch: true, error: "飞书话题回复缺少被回复消息 ID（replyToMessageId），已拒绝退化为全群发送" };
    }

    const eb = params.expectedBinding;
    if (eb) {
      if ((eb.profile?.trim() || "default") !== profile || eb.chatId?.trim() !== chatId
          || (eb.replyToMessageId?.trim() || undefined) !== replyTo || (eb.threadId?.trim() || undefined) !== threadId) {
        return { ok: false, preDispatch: true, error: "飞书发送目标与确认卡绑定不一致，已拒绝发送" };
      }
      if (eb.expectedText !== undefined && normalizeLarkReplyText(eb.expectedText) !== text) {
        return { ok: false, preDispatch: true, error: "飞书回复正文与已确认全文不一致，已拒绝发送" };
      }
      if (!eb.accountId?.trim()) {
        return { ok: false, preDispatch: true, error: "确认卡缺少已核验的飞书个人账号绑定，已拒绝发送" };
      }
    }
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled) return { ok: false, preDispatch: true, error: "飞书连接未启用，已拒绝发送" };
    if (!this.#resolveExe()) return { ok: false, preDispatch: true, error: "未检测到 lark-cli，已拒绝发送" };
    if (cfg.selectedProfiles.length && !cfg.selectedProfiles.includes(profile)) {
      return { ok: false, preDispatch: true, error: `飞书账号 '${profile}' 未启用或不在已授权范围内` };
    }
    const auth = await this.#inspectProfileAuth(profile);
    if (!auth.view.ready || !auth.openId?.trim()) {
      return { ok: false, preDispatch: true, error: auth.view.error || `无法核验飞书账号 '${profile}' 的个人登录身份，已拒绝发送` };
    }
    if (this.#host.devices && (!auth.view.deviceId || eb?.envId !== auth.view.deviceId || eb?.sourceVersion !== String(auth.view.connectionRevision))) {
      return { ok: false, preDispatch: true, error: "飞书连接已变更，请重新确认。" };
    }
    const liveAccountId = accountOf(profile, auth);
    if (eb?.accountId && eb.accountId.trim() !== liveAccountId) {
      return { ok: false, preDispatch: true, error: `飞书登录账号已变更（当前 ${liveAccountId} ≠ 已确认 ${eb.accountId}），已拒绝发送` };
    }
    let targetMsg: ReturnType<typeof extractImMessagesFromData>["messages"][number] | undefined;
    if (replyTo) {
      const mget = await this.#runCli(larkImArgs(profile, "+messages-mget", ["--message-ids", replyTo]), 12_000);
      targetMsg = mget.ok ? extractImMessagesFromData(mget.data, { sourceOrder: "desc" }).messages.find((m) => m.messageId === replyTo) : undefined;
      if (!targetMsg || targetMsg.chatId !== chatId || (threadId && targetMsg.threadId !== threadId && targetMsg.messageId !== threadId)) {
        return { ok: false, preDispatch: true, error: "无法核验飞书被回复消息归属目标会话或话题，已拒绝发送" };
      }
    }
    const recentCheck = await verifyNoRecentSelfReplyBeforeSend({
      runCli: (args, ms) => this.#runCli(args, ms),
      profile, chatId, threadId, replyTo, targetMsg,
      selfOpenId: auth.openId, sentMessageIds: this.#sentMessageIds.get(profile) ?? new Set(),
      pollIntervalMs: this.#pollIntervalMs, nowMs: this.#now(),
    });
    if (!recentCheck.ok) return recentCheck;

    if (this.#host.devices && (!auth.sourceEpoch || this.#host.devices.epoch(profile) !== auth.sourceEpoch)) {
      return { ok: false, preDispatch: true, error: "飞书所在设备已变更，请重新确认。" };
    }
    const sendArgs = replyTo
      ? larkImArgs(profile, "+messages-reply", ["--message-id", replyTo, "--text", text, ...(threadId ? ["--reply-in-thread"] : [])], false)
      : larkImArgs(profile, "+messages-send", ["--chat-id", chatId, "--text", text], false);
    const res = await this.#exec(sendArgs, 15_000);
    if (!res.ok) {
      const env = parseLarkCliEnvelope(res, this.#host.redact);
      return {
        ok: false, preDispatch: ["ENOENT", "EACCES", "connection_changed", "account_changed", "auth_required", "env_offline", "cli_missing"].includes(res.code ?? ""),
        error: (!env.ok ? env.error.message : this.#host.redact(res.stderr || "发送飞书回复失败")).slice(0, 400),
      };
    }
    let messageId: string | undefined;
    if (res.stdout.trim()) {
      const env = parseLarkCliEnvelope(res, this.#host.redact);
      if (!env.ok) return { ok: false, preDispatch: false, error: env.error.message.slice(0, 400) };
      messageId = extractSentMessageId(env.data);
      if (messageId) {
        const sent = this.#sentMessageIds.get(profile) ?? new Set<string>();
        this.#sentMessageIds.set(profile, sent.add(messageId));
        if (sent.size > 512) sent.delete(sent.values().next().value!);
      }
    }
    return compact({ ok: true, messageId });
  }

  #schedulePolling(runInitialSoon: boolean): void {
    this.#stopPolling();
    if (this.#closed) return;
    if (runInitialSoon) {
      this.#initialTimer = setTimeout(() => {
        this.#initialTimer = null;
        if (!this.#closed) void this.syncNow().catch(() => {});
      }, Math.min(3_000, Math.max(50, this.#pollIntervalMs))).unref();
    }
    this.#pollTimer = setInterval(() => { void this.syncNow().catch(() => {}); }, this.#pollIntervalMs).unref();
  }

  #stopPolling(): void {
    if (this.#initialTimer) clearTimeout(this.#initialTimer);
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#initialTimer = this.#pollTimer = null;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#stopPolling();
  }
}
