import fs from "node:fs";
import os from "node:os";
import { execFile } from "node:child_process";
import type {
  AssistantMessageDirection, LarkChannelDiagnostics, LarkConnectorSnapshot, LarkProfileView, RawConnectorEvent,
} from "@kulo/protocol";
import { isSensitiveNotificationPayload } from "@kulo/protocol";
import { compact } from "../core/validation.js";
import { buildAugmentedHostPath, findHostExecutable } from "../host-path.js";
import {
  buildImConnectorEvent, classifyOrganizationKind, extractCalendarEventsFromData, extractChatDirectoryFromData,
  extractImMessagesFromData, extractSentMessageId, formatLarkLocalIso, larkErrorDiag, larkImArgs, larkProfileArgs,
  larkScopeMessage, parseLarkAuthStatus, parseLarkCliEnvelope, parseLarkProfileList, resolveImMessageDisplay,
  SAFE_CHAT_ID_RE, SAFE_PROFILE_RE,
  type LarkChatSummary, type LarkCliParsedError, type LarkExecResult, type ParsedLarkAuthStatus,
} from "./lark-cli-parsers.js";

export { classifyOrganizationKind, parseLarkProfileList, type LarkExecResult };

const MAX_OUT = 512 * 1024;
const MAX_QUERY_BYTES = 18_000;
const INITIAL_LOOKBACK_MS = 2 * 3_600_000;
const OVERLAP_MS = 5 * 60_000;
const MAX_LOOKBACK_MS = 24 * 3_600_000;

export type LarkExecRunner = (exe: string, args: string[], timeoutMs: number) => Promise<LarkExecResult>;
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
  pendingWindow?: LarkPendingWindow; chatCursors?: Record<string, number>; routeState?: LarkRouteState; updatedAt: number;
}
export interface LarkSyncCursorStore {
  get(accountKey: string, channel: "im" | "calendar"): Promise<LarkSyncCursorRecord | undefined>;
  save(record: LarkSyncCursorRecord): Promise<void>;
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
  onEvents: (profile: string, events: RawConnectorEvent[]) => Promise<void | LarkIngestResult>;
  cursorStore?: LarkSyncCursorStore; executablePath?: string; runner?: LarkExecRunner; pollIntervalMs?: number; now?: () => number;
}
type DirEntry = { chats: Map<string, LarkChatSummary>; mutedChatIds: Set<string>; hasMore: boolean; refreshedAt: number };
type SyncAcc = { fetched: number; ingested: number; dedup: number };

const clampLimit = (n?: number) => Math.max(1, Math.min(50, Math.floor(n ?? 25)));
const winStart = (since: number | undefined, now: number) => Math.max((since ?? now - INITIAL_LOOKBACK_MS) - OVERLAP_MS, now - MAX_LOOKBACK_MS);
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

const defaultLarkRunner: LarkExecRunner = (exe, args, timeoutMs) => new Promise((resolve) => {
  execFile(exe, args, {
    cwd: os.tmpdir(), timeout: timeoutMs, maxBuffer: MAX_OUT, windowsHide: true,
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
  #authCache = new Map<string, ParsedLarkAuthStatus>();
  #profileChannels = new Map<string, { calendar?: LarkChannelDiagnostics; im?: LarkChannelDiagnostics }>();
  #directoryCache = new Map<string, DirEntry>();
  #seenCalendarKeys = new Set<string>();
  #sentMessageIds = new Set<string>();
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
  async #exec(args: string[], timeoutMs = 12_000): Promise<LarkExecResult> {
    const exe = this.#resolveExe();
    if (!exe) return { ok: false, code: "ENOENT", stdout: "", stderr: "未检测到 lark-cli，请先安装并登录飞书 CLI。" };
    return (this.#host.runner ?? defaultLarkRunner)(exe, args, timeoutMs);
  }
  async #runCli(args: string[], timeoutMs = 12_000) {
    return parseLarkCliEnvelope(await this.#exec(args, timeoutMs), this.#host.redact);
  }

  async #ingest(profile: string, events: RawConnectorEvent[]): Promise<LarkIngestResult> {
    if (!events.length) return { inserted: 0, deduplicated: 0 };
    const res = await this.#host.onEvents(profile, events);
    return res && typeof res === "object" && typeof res.inserted === "number"
      ? { inserted: Math.max(0, res.inserted), deduplicated: Math.max(0, res.deduplicated ?? 0) }
      : { inserted: events.length, deduplicated: 0 };
  }

  async #ingestImMessages(
    profile: string, auth: ParsedLarkAuthStatus, messages: ReturnType<typeof extractImMessagesFromData>["messages"],
    dirEntry: DirEntry | undefined, forceBackfill: boolean, now: number, acc: SyncAcc,
  ): Promise<void> {
    acc.fetched += messages.length;
    const events = messages.flatMap((message) => {
      const ev = buildImConnectorEvent({
        profile, message, selfOpenId: auth.openId, selfUserName: auth.userName,
        chatDirectory: dirEntry?.chats, mutedChatIds: dirEntry?.mutedChatIds,
        backfill: forceBackfill || (message.occurredAt !== undefined && now - message.occurredAt > 20 * 60_000),
        redact: this.#host.redact,
      });
      return ev ? [ev] : [];
    }).sort((a, b) => a.occurredAt - b.occurredAt);
    if (!events.length) return;
    const res = await this.#ingest(profile, events);
    acc.ingested += res.inserted;
    acc.dedup += res.deduplicated;
  }

  async #refreshDirectory(
    profile: string, options: { force?: boolean; includeMutedDiff?: boolean } = {},
  ): Promise<{ entry?: DirEntry; error?: LarkCliParsedError }> {
    const now = this.#now();
    const cached = this.#directoryCache.get(profile);
    if (!options.force && cached && now - cached.refreshedAt < 5 * 60_000) return { entry: cached };
    const listFlags = ["--types", "p2p,group", "--sort", "active_time", "--page-size", "50"];
    const env = await this.#runCli(larkImArgs(profile, "+chat-list", listFlags, false), 12_000);
    if (!env.ok) return compact({ entry: cached, error: env.error });
    const parsed = extractChatDirectoryFromData(env.data);
    const chats = new Map(parsed.chats.map((c) => [c.chatId, c]));
    const mutedChatIds = new Set<string>();
    if (options.includeMutedDiff !== false && parsed.chats.some((c) => c.chatMode !== "p2p")) {
      const unmutedEnv = await this.#runCli(larkImArgs(profile, "+chat-list", [...listFlags, "--exclude-muted"], false), 10_000);
      if (unmutedEnv.ok) {
        const unmuted = new Set(extractChatDirectoryFromData(unmutedEnv.data).chats.map((c) => c.chatId));
        for (const chat of parsed.chats) {
          if (chat.chatMode !== "p2p" && !unmuted.has(chat.chatId)) {
            mutedChatIds.add(chat.chatId);
            chat.muted = true;
          }
        }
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
    const runBatch = async (args: string[]) => {
      const env = await this.#runCli(args, 15_000);
      if (!env.ok) return env.error;
      await this.#ingestImMessages(profile, auth, extractImMessagesFromData(env.data).messages, dirEntry, backfill, now, acc);
      return undefined;
    };
    if (remMsgs.length) {
      const batch = remMsgs.slice(0, 50);
      const err = await runBatch(larkImArgs(profile, "+messages-mget", ["--message-ids", batch.join(",")]));
      if (err) return err;
      remMsgs.splice(0, batch.length);
    }
    while (remThreads.length) {
      const err = await runBatch(larkImArgs(profile, "+threads-messages-list", [
        "--thread", remThreads[0]!, "--order", "asc", "--page-size", "50",
      ]));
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
    const allChats = [...dirOut.entry.chats.values()];
    const targetChats = allChats.slice(0, 15);
    const partialByCap = dirOut.entry.hasMore || allChats.length > 15;
    const chatCursors = { ...(cursor.chatCursors ?? {}) };
    const isColdStart = cursor.completedUntilMs === undefined && !Object.keys(chatCursors).length;
    const defaultStart = winStart(cursor.completedUntilMs, now);
    const acc: SyncAcc = { fetched: 0, ingested: 0, dedup: 0 };
    let pendingCount = 0;
    let succeededChats = 0;
    let partial = partialByCap;
    let firstError: LarkCliParsedError | undefined;
    const pendingThreads: string[] = [];

    for (let i = 0; i < targetChats.length; i += 3) {
      const results = await Promise.all(targetChats.slice(i, i + 3).map(async (chat) => {
        const startMs = chatCursors[chat.chatId] !== undefined ? winStart(chatCursors[chat.chatId], now) : defaultStart;
        const args = larkImArgs(profile, "+chat-messages-list", [
          "--chat-id", chat.chatId, "--start", formatLarkLocalIso(startMs), "--end", formatLarkLocalIso(now), "--order", "desc", "--page-size", "20",
        ]);
        return { chat, env: await this.#runCli(args, 15_000) };
      }));
      for (const { chat, env } of results) {
        if (!env.ok) {
          firstError ??= env.error;
          if (env.error.kind === "missing_scope") routeState.chatListMissingScopes = env.error.missingScopes;
          continue;
        }
        succeededChats++;
        const page = extractImMessagesFromData(env.data, { chatId: chat.chatId, chatName: chat.name, chatType: chat.chatMode });
        if (page.hasMore || page.partial) {
          partial = true;
          pendingCount += page.pendingThreadIds.length + (page.hasMore ? 1 : 0);
        }
        pushUnique(pendingThreads, page.pendingThreadIds);
        await this.#ingestImMessages(profile, auth, page.messages, dirOut.entry, isColdStart, now, acc);
        chatCursors[chat.chatId] = now;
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
    await this.#cursorStore.save({
      accountKey: cursor.accountKey, channel: "im", completedUntilMs: now,
      chatCursors, routeState: { ...routeState, mode: "chat_list" }, updatedAt: now,
    });
    const note = partial
      ? (partialByCap ? `降级逐会话同步，覆盖最近活跃的 ${targetChats.length} 个会话` : "部分会话达到分页或线程上限，将在后续轮次补齐")
      : undefined;
    return imDiag(acc, partial, { pendingCount, note });
  }

  async #syncImChannel(profile: string, auth: ParsedLarkAuthStatus): Promise<LarkChannelDiagnostics> {
    const now = this.#now();
    const appId = auth.appId?.trim() || profile;
    const accountKey = auth.openId?.trim() ? `${appId}:${auth.openId.trim()}` : appId;
    const scopesFp = `${auth.grantedAt ?? ""}|${[...new Set(auth.scopes)].sort().join(",")}`;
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
    const pendingMsgs = [...(win.pendingMessageIds ?? [])];
    const pendingThreads = [...(win.pendingThreadIds ?? [])];
    let pagesFetched = 0;
    let pageToken = win.pageToken;
    let partialNote: string | undefined;
    let hasMoreAfterBudget = false;
    let finishedWindow = false;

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
        "--query=", "--start", formatLarkLocalIso(win.startMs), "--end", formatLarkLocalIso(win.endMs),
        "--page-size", "50", ...(pageToken ? ["--page-token", pageToken] : []),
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
      const page = extractImMessagesFromData(env.data);
      partialNote = page.note ?? page.notice ?? partialNote;
      pushUnique(pendingMsgs, page.pendingMessageIds);
      pushUnique(pendingThreads, page.pendingThreadIds);
      const needsDir = page.messages.some((m) => !m.chatName && !dirOut.entry?.chats.has(m.chatId));
      const effectiveDir = needsDir ? (await this.#refreshDirectory(profile, { force: true, includeMutedDiff: true })).entry ?? dirOut.entry : dirOut.entry;
      await this.#ingestImMessages(profile, auth, page.messages, effectiveDir, Boolean(win.backfill), now, acc);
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
    await this.#cursorStore.save({ accountKey, channel: "im", completedUntilMs: win.endMs, routeState: { ...routeState, mode: "search" }, updatedAt: now });
    return imDiag(acc, Boolean(partialNote), { note: partialNote });
  }

  async #inspectProfileAuth(name: string): Promise<ParsedLarkAuthStatus> {
    const parsed = parseLarkAuthStatus(await this.#exec(larkProfileArgs(name, "auth", "status", "--json"), 8_000), name, this.#host.redact);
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
  wasSentByKulo(messageId: string | undefined): boolean { return Boolean(messageId && this.#sentMessageIds.has(messageId)); }
  async start(): Promise<void> { if ((await this.#host.persistedConfig()).enabled) this.#schedulePolling(true); }

  async listProfiles(): Promise<LarkProfileView[]> {
    if (!this.#resolveExe()) return [];
    const listRes = await this.#exec(["profile", "list"], 6_000);
    const names = listRes.ok ? parseLarkProfileList(listRes.stdout) : ["default"];
    const views: LarkProfileView[] = [];
    for (const name of names.slice(0, 8)) views.push(this.#decorateProfile((await this.#inspectProfileAuth(name)).view));
    return views;
  }

  async #targetProfiles(cfg: LarkPersistedConfig): Promise<string[]> {
    return cfg.selectedProfiles.length
      ? cfg.selectedProfiles.filter((p) => SAFE_PROFILE_RE.test(p))
      : (await this.listProfiles()).filter((p) => p.ready).map((p) => p.name);
  }

  async status(options: { force?: boolean } = {}): Promise<LarkConnectorSnapshot> {
    const cfg = await this.#host.persistedConfig();
    const cliAvailable = Boolean(this.#resolveExe());
    let profiles: LarkProfileView[] = [];
    if (cliAvailable) {
      if (!options.force && this.#cachedProfiles && this.#now() - this.#cachedProfilesAt < 20_000) {
        profiles = this.#cachedProfiles.map((p) => this.#decorateProfile(p));
      } else {
        profiles = await this.listProfiles();
        this.#cachedProfiles = profiles;
        this.#cachedProfilesAt = this.#now();
      }
    }
    const selectedProfiles = cfg.selectedProfiles.length ? cfg.selectedProfiles : profiles.filter((p) => p.ready).map((p) => p.name);
    return compact({ enabled: cfg.enabled, cliAvailable, profiles, selectedProfiles, lastSyncAt: this.#lastSyncAt, error: this.#lastError });
  }

  async configure(input: { enabled?: boolean; selectedProfiles?: string[] }): Promise<LarkConnectorSnapshot> {
    const prev = await this.#host.persistedConfig();
    const selectedProfiles = input.selectedProfiles
      ? [...new Set(input.selectedProfiles.map((p) => p.trim()).filter((p) => SAFE_PROFILE_RE.test(p)))].slice(0, 8)
      : prev.selectedProfiles;
    const enabled = typeof input.enabled === "boolean" ? input.enabled : prev.enabled;
    await this.#host.saveConfig({ enabled, selectedProfiles });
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

  async #runSyncNow(): Promise<LarkSyncSummary> {
    const cfg = await this.#host.persistedConfig();
    const empty = (error?: string): LarkSyncSummary => {
      if (error) this.#lastError = error;
      return compact({ syncedProfiles: 0, ingestedCount: 0, deduplicatedCount: 0, profiles: [], error });
    };
    if (!cfg.enabled) return empty();
    if (!this.#resolveExe()) return empty("未检测到 lark-cli，请先安装并登录飞书 CLI。");

    let syncedProfiles = 0;
    let ingestedCount = 0;
    let deduplicatedCount = 0;
    const profiles: LarkProfileSyncReport[] = [];
    const fatalErrors: string[] = [];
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
        const calDiag = await safeDiag(this.#syncCalendarChannel(profile), "飞书日历同步失败");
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

  async #syncCalendarChannel(profile: string): Promise<LarkChannelDiagnostics> {
    const env = await this.#runCli(larkProfileArgs(profile, "calendar", "+agenda", "--as", "user", "--format", "json"));
    if (!env.ok) return larkErrorDiag(env.error, {}, "日历");
    const extracted = extractCalendarEventsFromData(profile, env.data, this.#host.redact);
    const fresh: RawConnectorEvent[] = [];
    const candidateKeys: string[] = [];
    let deduplicatedCount = 0;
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
    let ingestedCount = 0;
    if (fresh.length) {
      const res = await this.#ingest(profile, fresh);
      ingestedCount = res.inserted;
      deduplicatedCount += res.deduplicated;
      for (const k of candidateKeys) this.#seenCalendarKeys.add(k);
      if (this.#seenCalendarKeys.size > 4_000) this.#seenCalendarKeys = new Set([...this.#seenCalendarKeys].slice(-2_000));
    }
    return compact({
      status: extracted.skippedUnparseable > 0 && !extracted.events.length ? ("partial" as const) : ("ok" as const),
      fetchedCount: extracted.fetchedCount, ingestedCount, deduplicatedCount,
      coverage: extracted.skippedUnparseable > 0 ? ("partial" as const) : ("complete" as const),
      note: extracted.skippedUnparseable > 0 ? `跳过 ${extracted.skippedUnparseable} 条时间格式无法解析的日程` : undefined,
    });
  }

  async #resolveProfile(requested?: string): Promise<{ ok: true; profile: string; auth: ParsedLarkAuthStatus } | { ok: false; error: string }> {
    const cfg = await this.#host.persistedConfig();
    if (!cfg.enabled) return { ok: false, error: "飞书连接未启用。" };
    if (!this.#resolveExe()) return { ok: false, error: "未检测到 lark-cli。" };
    const allowed = await this.#targetProfiles(cfg);
    if (!allowed.length) return { ok: false, error: "没有已启用的就绪飞书个人账号。" };
    const target = requested?.trim() || allowed[0]!;
    if (!SAFE_PROFILE_RE.test(target) || !allowed.includes(target)) return { ok: false, error: `飞书账号 '${target}' 未启用或不在已授权范围内。` };
    const auth = this.#authCache.get(target) ?? (await this.#inspectProfileAuth(target));
    return auth.view.ready ? { ok: true, profile: target, auth } : { ok: false, error: auth.view.error || `飞书账号 '${target}' 未完成个人用户授权。` };
  }

  async listChats(params: { profile?: string; query?: string; limit?: number } = {}): Promise<Record<string, unknown>> {
    const resolved = await this.#resolveProfile(params.profile);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile } = resolved;
    const query = params.query?.trim().replace(/[\x00-\x1f\x7f]/g, "") ?? "";
    const lowerQ = query.toLowerCase();
    const dirOut = await this.#refreshDirectory(profile, { force: false, includeMutedDiff: false });
    if (!dirOut.entry && dirOut.error) return cliErr(profile, dirOut.error);
    const merged = new Map<string, LarkChatSummary>();
    for (const c of dirOut.entry?.chats.values() ?? []) {
      if (!lowerQ || c.name.toLowerCase().includes(lowerQ) || c.chatId.toLowerCase().includes(lowerQ)) merged.set(c.chatId, c);
    }
    if (query) {
      const env = await this.#runCli(larkImArgs(profile, "+chat-search", [`--query=${query.slice(0, 64)}`, "--page-size", "20"], false));
      if (env.ok) for (const c of extractChatDirectoryFromData(env.data).chats) if (!merged.has(c.chatId)) merged.set(c.chatId, c);
    }
    const sanitized = [...merged.values()].slice(0, clampLimit(params.limit)).map((c) => compact({
      chatId: c.chatId, name: this.#host.redact(c.name).slice(0, 120), chatMode: c.chatMode,
      muted: c.muted ? true : undefined, external: c.external ? true : undefined,
    }));
    const bounded = boundSerializedList(sanitized, MAX_QUERY_BYTES);
    return { ok: true, untrustedData: true, profile, count: bounded.items.length, truncated: bounded.truncated || merged.size > bounded.items.length, chats: bounded.items };
  }

  async readChat(params: { profile?: string; chatId: string; hours?: number; limit?: number }): Promise<Record<string, unknown>> {
    const chatId = params.chatId.trim();
    if (!SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, error: "飞书会话 ID 格式无效（需为 oc_ 开头）。" };
    const resolved = await this.#resolveProfile(params.profile);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile, auth } = resolved;
    const extra = ["--chat-id", chatId, "--order", "desc", "--page-size", String(clampLimit(params.limit))];
    if (typeof params.hours === "number" && Number.isFinite(params.hours) && params.hours > 0) {
      const now = this.#now();
      extra.push("--start", formatLarkLocalIso(now - Math.min(168, params.hours) * 3_600_000), "--end", formatLarkLocalIso(now));
    }
    const env = await this.#runCli(larkImArgs(profile, "+chat-messages-list", extra), 15_000);
    if (!env.ok) return cliErr(profile, env.error, { chatId });
    const dir = this.#directoryCache.get(profile)?.chats;
    const dirChat = dir?.get(chatId);
    return this.#formatReadResult(profile, auth, extractImMessagesFromData(env.data, compact({ chatId, chatName: dirChat?.name, chatType: dirChat?.chatMode })), dir, { chatId });
  }

  async searchMessages(params: { profile?: string; query?: string; chatId?: string; hours?: number; limit?: number } = {}): Promise<Record<string, unknown>> {
    const chatId = params.chatId?.trim();
    if (chatId && !SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, error: "飞书会话 ID 格式无效（需为 oc_ 开头）。" };
    const resolved = await this.#resolveProfile(params.profile);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile, auth } = resolved;
    const now = this.#now();
    const query = (params.query ?? "").trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120);
    const hours = typeof params.hours === "number" && Number.isFinite(params.hours) ? Math.max(0.25, Math.min(168, params.hours)) : 24;
    const env = await this.#runCli(larkImArgs(profile, "+messages-search", [
      `--query=${query}`, "--start", formatLarkLocalIso(now - hours * 3_600_000), "--end", formatLarkLocalIso(now),
      "--page-size", String(clampLimit(params.limit)), ...(chatId ? ["--chat-id", chatId] : []),
    ]), 18_000);
    if (!env.ok) return cliErr(profile, env.error);
    const dirOut = await this.#refreshDirectory(profile, { force: false, includeMutedDiff: false });
    return this.#formatReadResult(profile, auth, extractImMessagesFromData(env.data), dirOut.entry?.chats, compact({ chatId, hours }));
  }

  #formatReadResult(
    profile: string, auth: ParsedLarkAuthStatus, page: ReturnType<typeof extractImMessagesFromData>,
    dir: ReadonlyMap<string, LarkChatSummary> | undefined, extra: Record<string, unknown>,
  ): Record<string, unknown> {
    const views: Array<{
      messageId: string; chatId: string; chatName?: string; chatType?: "p2p" | "group" | "topic";
      at?: string; sender: string; direction: AssistantMessageDirection; msgType: string;
      text: string; deleted?: boolean; replyTo?: string; threadId?: string;
    }> = [];
    for (const message of [...page.messages].sort((a, b) => (a.occurredAt ?? 0) - (b.occurredAt ?? 0))) {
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
        text: text || `[${message.msgType}]`, deleted: message.deleted ? true : undefined, replyTo: message.replyTo, threadId: message.threadId,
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

  /** Strictly executed ONLY after explicit L2 user confirmation (`confirm_action`). */
  async executeConfirmedReply(
    params: { profile?: string; chatId: string; text: string },
  ): Promise<{ ok: boolean; preDispatch?: boolean; messageId?: string; error?: string }> {
    const profile = params.profile?.trim() || "default";
    const chatId = params.chatId.trim();
    const text = params.text.trim().slice(0, 4_000);
    if (!SAFE_PROFILE_RE.test(profile)) return { ok: false, preDispatch: true, error: "飞书 profile 名称无效" };
    if (!SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, preDispatch: true, error: "飞书会话 ID 格式无效" };
    if (!text) return { ok: false, preDispatch: true, error: "回复内容不能为空" };

    const res = await this.#exec(larkImArgs(profile, "+messages-send", ["--chat-id", chatId, "--text", text], false), 15_000);
    if (!res.ok) {
      const env = parseLarkCliEnvelope(res, this.#host.redact);
      return {
        ok: false, preDispatch: res.code === "ENOENT" || res.code === "EACCES",
        error: (!env.ok ? env.error.message : this.#host.redact(res.stderr || "发送飞书回复失败")).slice(0, 400),
      };
    }
    let messageId: string | undefined;
    if (res.stdout.trim()) {
      const env = parseLarkCliEnvelope(res, this.#host.redact);
      if (!env.ok) return { ok: false, preDispatch: false, error: env.error.message.slice(0, 400) };
      messageId = extractSentMessageId(env.data);
      if (messageId) {
        this.#sentMessageIds.add(messageId);
        if (this.#sentMessageIds.size > 512) this.#sentMessageIds.delete(this.#sentMessageIds.values().next().value!);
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
    this.#initialTimer = null;
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#pollTimer = null;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#stopPolling();
  }
}
