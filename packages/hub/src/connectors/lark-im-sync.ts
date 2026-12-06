import type { LarkChannelDiagnostics, RawConnectorEvent } from "@kulo/protocol";
import { compact } from "../core/validation.js";
import {
  buildImConnectorEvent, extractChatDirectoryFromData, extractImMessagesFromData, formatLarkLocalIso,
  parseLarkCliEnvelope, type LarkChatSummary, type LarkCliParsedError, type LarkExecResult, type ParsedLarkAuthStatus,
} from "./lark-cli-parsers.js";

const INITIAL_LOOKBACK_MS = 2 * 3_600_000, OVERLAP_MS = 5 * 60_000, MAX_LOOKBACK_MS = 24 * 3_600_000;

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
  pendingWindow?: LarkPendingWindow; chatCursors?: Record<string, number>;
  routeState?: LarkRouteState; updatedAt: number;
}
export interface LarkSyncCursorStore {
  get(accountKey: string, channel: "im" | "calendar"): Promise<LarkSyncCursorRecord | undefined>;
  save(record: LarkSyncCursorRecord): Promise<void>;
}
export interface LarkDirectoryCacheEntry {
  chats: Map<string, LarkChatSummary>; mutedChatIds: Set<string>; hasMore: boolean; refreshedAt: number;
}
export interface LarkImSyncDeps {
  exec: (args: string[], timeoutMs: number) => Promise<LarkExecResult>;
  redact: (text: string) => string;
  ingest: (profile: string, events: RawConnectorEvent[]) => Promise<{ inserted: number; deduplicated: number }>;
  cursorStore: LarkSyncCursorStore;
  directoryCache: Map<string, LarkDirectoryCacheEntry>;
  now?: () => number;
}

const prefixArgs = (profile: string) => (profile === "default" ? [] : ["--profile", profile]);
const scopeErr = (err: LarkCliParsedError) => err.missingScopes.length ? `缺少飞书权限：${err.missingScopes.join(", ")}` : err.message;
const errorDiag = (err: LarkCliParsedError, extra: Partial<LarkChannelDiagnostics> = {}): LarkChannelDiagnostics => compact({
  status: err.kind === "missing_scope" ? ("missing_scope" as const) : ("error" as const),
  missingScopes: err.missingScopes.length ? err.missingScopes : undefined,
  error: scopeErr(err), ...extra,
});
const pushUnique = (list: string[], items: readonly string[]) => {
  for (const x of items) if (!list.includes(x)) list.push(x);
};
const runCli = async (deps: Pick<LarkImSyncDeps, "exec" | "redact">, args: string[], timeoutMs: number) =>
  parseLarkCliEnvelope(await deps.exec(args, timeoutMs), deps.redact);

export function buildLarkAccountKey(profile: string, auth?: ParsedLarkAuthStatus): string {
  const appId = auth?.appId?.trim() || profile, openId = auth?.openId?.trim();
  return openId ? `${appId}:${openId}` : appId;
}
export const buildScopesFingerprint = (auth?: ParsedLarkAuthStatus): string =>
  auth ? `${auth.grantedAt ?? ""}|${[...new Set(auth.scopes)].sort().join(",")}` : "";

export async function refreshLarkChatDirectory(
  deps: Pick<LarkImSyncDeps, "exec" | "redact" | "directoryCache" | "now">,
  profile: string, options: { force?: boolean; includeMutedDiff?: boolean } = {},
): Promise<{ entry?: LarkDirectoryCacheEntry; error?: LarkCliParsedError }> {
  const now = (deps.now ?? Date.now)(), cached = deps.directoryCache.get(profile);
  if (!options.force && cached && now - cached.refreshedAt < 5 * 60_000) return { entry: cached };
  const baseArgs = [...prefixArgs(profile), "im", "+chat-list", "--as", "user", "--types", "p2p,group", "--sort", "active_time", "--page-size", "50"];
  const env = await runCli(deps, [...baseArgs, "--format", "json"], 12_000);
  if (!env.ok) return compact({ entry: cached, error: env.error });

  const parsed = extractChatDirectoryFromData(env.data);
  const chats = new Map(parsed.chats.map((c) => [c.chatId, c])), mutedChatIds = new Set<string>();
  if (options.includeMutedDiff !== false && parsed.chats.some((c) => c.chatMode !== "p2p")) {
    const unmutedEnv = await runCli(deps, [...baseArgs, "--exclude-muted", "--format", "json"], 10_000);
    if (unmutedEnv.ok) {
      const unmuted = new Set(extractChatDirectoryFromData(unmutedEnv.data).chats.map((c) => c.chatId));
      for (const chat of parsed.chats) if (chat.chatMode !== "p2p" && !unmuted.has(chat.chatId)) { mutedChatIds.add(chat.chatId); chat.muted = true; }
    }
  }
  const entry: LarkDirectoryCacheEntry = { chats, mutedChatIds, hasMore: parsed.hasMore, refreshedAt: now };
  deps.directoryCache.set(profile, entry);
  return { entry };
}

async function ingestMessages(
  deps: LarkImSyncDeps, profile: string, auth: ParsedLarkAuthStatus,
  messages: ReturnType<typeof extractImMessagesFromData>["messages"],
  dirEntry: LarkDirectoryCacheEntry | undefined, forceBackfill: boolean, now: number,
): Promise<{ inserted: number; deduplicated: number }> {
  const events = messages.flatMap((message) => {
    const ev = buildImConnectorEvent({
      profile, message, selfOpenId: auth.openId, selfUserName: auth.userName,
      chatDirectory: dirEntry?.chats, mutedChatIds: dirEntry?.mutedChatIds,
      backfill: forceBackfill || (message.occurredAt !== undefined && now - message.occurredAt > 20 * 60_000),
      redact: deps.redact,
    });
    return ev ? [ev] : [];
  }).sort((a, b) => a.occurredAt - b.occurredAt);
  return events.length ? deps.ingest(profile, events) : { inserted: 0, deduplicated: 0 };
}

async function backfillPending(
  deps: LarkImSyncDeps, profile: string, auth: ParsedLarkAuthStatus, prefix: string[],
  pendingMessageIds: string[], pendingThreadIds: string[],
  dirEntry: LarkDirectoryCacheEntry | undefined, backfill: boolean, now: number,
) {
  let fetched = 0, inserted = 0, deduplicated = 0;
  const remainingMessageIds = [...pendingMessageIds], remainingThreadIds = [...pendingThreadIds];
  const runBatch = async (args: string[]) => {
    const env = await runCli(deps, args, 15_000);
    if (!env.ok) return env.error;
    const page = extractImMessagesFromData(env.data);
    fetched += page.messages.length;
    const res = await ingestMessages(deps, profile, auth, page.messages, dirEntry, backfill, now);
    inserted += res.inserted; deduplicated += res.deduplicated;
    return undefined;
  };
  if (remainingMessageIds.length) {
    const batch = remainingMessageIds.slice(0, 50);
    const err = await runBatch([...prefix, "im", "+messages-mget", "--as", "user", "--message-ids", batch.join(","), "--no-reactions", "--format", "json"]);
    if (err) return { fetched, inserted, deduplicated, remainingMessageIds, remainingThreadIds, error: err };
    remainingMessageIds.splice(0, batch.length);
  }
  while (remainingThreadIds.length) {
    const err = await runBatch([
      ...prefix, "im", "+threads-messages-list", "--as", "user",
      "--thread", remainingThreadIds[0]!, "--order", "asc", "--page-size", "50", "--no-reactions", "--format", "json",
    ]);
    if (err) return { fetched, inserted, deduplicated, remainingMessageIds, remainingThreadIds, error: err };
    remainingThreadIds.shift();
  }
  return { fetched, inserted, deduplicated, remainingMessageIds, remainingThreadIds };
}

async function runFallbackChatListSync(
  deps: LarkImSyncDeps, profile: string, auth: ParsedLarkAuthStatus,
  cursor: LarkSyncCursorRecord, routeState: LarkRouteState, now: number,
): Promise<LarkChannelDiagnostics> {
  const prefix = prefixArgs(profile);
  const dirOut = await refreshLarkChatDirectory(deps, profile, { force: false, includeMutedDiff: true });
  if (!dirOut.entry) return errorDiag(dirOut.error ?? { kind: "cli_error", missingScopes: [], message: "无法获取飞书会话目录" });

  const allChats = [...dirOut.entry.chats.values()], targetChats = allChats.slice(0, 15);
  const partialByCap = dirOut.entry.hasMore || allChats.length > 15;
  const chatCursors = { ...(cursor.chatCursors ?? {}) };
  const isColdStart = cursor.completedUntilMs === undefined && !Object.keys(chatCursors).length;
  const defaultStart = Math.max((cursor.completedUntilMs ?? now - INITIAL_LOOKBACK_MS) - OVERLAP_MS, now - MAX_LOOKBACK_MS);

  let fetchedCount = 0, ingestedCount = 0, deduplicatedCount = 0, pendingCount = 0, succeededChats = 0;
  let partial = partialByCap, firstError: LarkCliParsedError | undefined;
  const pendingThreads: string[] = [];

  for (let i = 0; i < targetChats.length; i += 3) {
    const results = await Promise.all(targetChats.slice(i, i + 3).map(async (chat) => {
      const startMs = chatCursors[chat.chatId] !== undefined ? Math.max(chatCursors[chat.chatId]! - OVERLAP_MS, now - MAX_LOOKBACK_MS) : defaultStart;
      const env = await runCli(deps, [
        ...prefix, "im", "+chat-messages-list", "--as", "user", "--chat-id", chat.chatId,
        "--start", formatLarkLocalIso(startMs), "--end", formatLarkLocalIso(now),
        "--order", "desc", "--page-size", "20", "--no-reactions", "--format", "json",
      ], 15_000);
      return { chat, env };
    }));
    for (const { chat, env } of results) {
      if (!env.ok) {
        firstError ??= env.error;
        if (env.error.kind === "missing_scope") routeState.chatListMissingScopes = env.error.missingScopes;
        continue;
      }
      succeededChats++;
      const page = extractImMessagesFromData(env.data, { chatId: chat.chatId, chatName: chat.name, chatType: chat.chatMode });
      fetchedCount += page.messages.length;
      if (page.hasMore || page.partial) { partial = true; pendingCount += page.pendingThreadIds.length + (page.hasMore ? 1 : 0); }
      pushUnique(pendingThreads, page.pendingThreadIds);
      const res = await ingestMessages(deps, profile, auth, page.messages, dirOut.entry, isColdStart, now);
      ingestedCount += res.inserted; deduplicatedCount += res.deduplicated;
      chatCursors[chat.chatId] = now;
    }
  }

  if (pendingThreads.length) {
    const bf = await backfillPending(deps, profile, auth, prefix, [], pendingThreads.slice(0, 5), dirOut.entry, isColdStart, now);
    fetchedCount += bf.fetched; ingestedCount += bf.inserted; deduplicatedCount += bf.deduplicated;
    if (bf.remainingThreadIds.length || pendingThreads.length > 5) {
      partial = true; pendingCount += bf.remainingThreadIds.length + Math.max(0, pendingThreads.length - 5);
    }
  }

  if (!succeededChats && targetChats.length && firstError) {
    await deps.cursorStore.save({ ...cursor, routeState, updatedAt: now });
    return errorDiag(firstError);
  }
  await deps.cursorStore.save({
    accountKey: cursor.accountKey, channel: "im", completedUntilMs: now,
    chatCursors, routeState: { ...routeState, mode: "chat_list" }, updatedAt: now,
  });
  return compact({
    status: partial ? ("partial" as const) : ("ok" as const), fetchedCount, ingestedCount, deduplicatedCount,
    pendingCount: pendingCount > 0 ? pendingCount : undefined, coverage: partial ? ("partial" as const) : ("complete" as const),
    note: partial ? (partialByCap ? `降级逐会话同步，当前覆盖最近活跃的 ${targetChats.length} 个会话` : "部分会话达到单轮页数或线程展开上限，将在后续轮次继续补齐") : undefined,
  });
}

export async function syncLarkImChannel(
  deps: LarkImSyncDeps, profile: string, auth: ParsedLarkAuthStatus,
): Promise<LarkChannelDiagnostics> {
  const now = (deps.now ?? Date.now)(), accountKey = buildLarkAccountKey(profile, auth), scopesFingerprint = buildScopesFingerprint(auth);
  const cursor: LarkSyncCursorRecord = (await deps.cursorStore.get(accountKey, "im")) ?? { accountKey, channel: "im", updatedAt: now };
  const routeState: LarkRouteState = cursor.routeState?.scopesFingerprint === scopesFingerprint ? { ...cursor.routeState } : { scopesFingerprint };
  const prefix = prefixArgs(profile);
  const dirOut = await refreshLarkChatDirectory(deps, profile, { force: false, includeMutedDiff: true });

  if (routeState.mode === "chat_list" && routeState.searchMissingScopes?.length) {
    return runFallbackChatListSync(deps, profile, auth, cursor, routeState, now);
  }

  const isColdStart = cursor.completedUntilMs === undefined && !cursor.pendingWindow;
  const activeWindow: LarkPendingWindow = cursor.pendingWindow ? { ...cursor.pendingWindow } : {
    startMs: cursor.completedUntilMs !== undefined ? Math.max(cursor.completedUntilMs - OVERLAP_MS, now - MAX_LOOKBACK_MS) : now - INITIAL_LOOKBACK_MS,
    endMs: now, backfill: isColdStart,
  };
  let fetchedCount = 0, ingestedCount = 0, deduplicatedCount = 0, pagesFetched = 0;
  let pageToken = activeWindow.pageToken, partialNote: string | undefined, hasMoreAfterBudget = false, finishedWindow = false;
  let pendingMessageIds = [...(activeWindow.pendingMessageIds ?? [])], pendingThreadIds = [...(activeWindow.pendingThreadIds ?? [])];

  const savePending = (nextRoute = routeState) => deps.cursorStore.save(compact({
    accountKey, channel: "im" as const, completedUntilMs: cursor.completedUntilMs,
    pendingWindow: compact({
      startMs: activeWindow.startMs, endMs: activeWindow.endMs, pageToken,
      pendingMessageIds: pendingMessageIds.length ? pendingMessageIds : undefined,
      pendingThreadIds: pendingThreadIds.length ? pendingThreadIds : undefined,
      backfill: activeWindow.backfill ? true : undefined,
    }),
    routeState: nextRoute, updatedAt: now,
  }));

  const runBackfill = async () => {
    const bf = await backfillPending(deps, profile, auth, prefix, pendingMessageIds, pendingThreadIds, dirOut.entry, Boolean(activeWindow.backfill), now);
    fetchedCount += bf.fetched; ingestedCount += bf.inserted; deduplicatedCount += bf.deduplicated;
    pendingMessageIds = bf.remainingMessageIds; pendingThreadIds = bf.remainingThreadIds;
    return bf.error;
  };

  if (pendingMessageIds.length || pendingThreadIds.length) {
    const err = await runBackfill();
    if (err) {
      await savePending();
      return {
        status: "partial", fetchedCount, ingestedCount, deduplicatedCount,
        pendingCount: pendingMessageIds.length + pendingThreadIds.length, coverage: "partial", error: scopeErr(err),
      };
    }
  }

  while (pagesFetched < 3) {
    const env = await runCli(deps, [
      ...prefix, "im", "+messages-search", "--as", "user", "--query=",
      "--start", formatLarkLocalIso(activeWindow.startMs), "--end", formatLarkLocalIso(activeWindow.endMs),
      "--page-size", "50", "--no-reactions", "--format", "json", ...(pageToken ? ["--page-token", pageToken] : []),
    ], 18_000);
    if (!env.ok) {
      if (env.error.kind === "missing_scope" && pagesFetched === 0 && !cursor.pendingWindow) {
        routeState.mode = "chat_list"; routeState.searchMissingScopes = env.error.missingScopes;
        return runFallbackChatListSync(deps, profile, auth, cursor, routeState, now);
      }
      await savePending();
      return errorDiag(env.error, {
        status: pagesFetched > 0 ? "partial" : env.error.kind === "missing_scope" ? "missing_scope" : "error",
        fetchedCount, ingestedCount, deduplicatedCount, coverage: "partial",
      });
    }
    pagesFetched++;
    const page = extractImMessagesFromData(env.data);
    fetchedCount += page.messages.length;
    partialNote = page.note ?? page.notice ?? partialNote;
    pushUnique(pendingMessageIds, page.pendingMessageIds);
    pushUnique(pendingThreadIds, page.pendingThreadIds);

    const needsDir = page.messages.some((m) => !m.chatName && !dirOut.entry?.chats.has(m.chatId));
    const effectiveDir = needsDir ? (await refreshLarkChatDirectory(deps, profile, { force: true, includeMutedDiff: true })).entry ?? dirOut.entry : dirOut.entry;
    const res = await ingestMessages(deps, profile, auth, page.messages, effectiveDir, Boolean(activeWindow.backfill), now);
    ingestedCount += res.inserted; deduplicatedCount += res.deduplicated;
    pageToken = page.hasMore ? page.pageToken : undefined;
    if (!page.hasMore || !pageToken) { finishedWindow = true; break; }
    if (pagesFetched >= 3) hasMoreAfterBudget = true;
  }

  if (pendingMessageIds.length) await runBackfill();
  if (!finishedWindow || hasMoreAfterBudget || pendingMessageIds.length || pendingThreadIds.length) {
    await savePending({ ...routeState, mode: "search" });
    return {
      status: "partial", fetchedCount, ingestedCount, deduplicatedCount,
      pendingCount: pendingMessageIds.length + pendingThreadIds.length + (hasMoreAfterBudget ? 1 : 0),
      coverage: "partial", note: partialNote || "单轮消息数超过分页上限，剩余区间已保留断点将在下一轮自动补齐",
    };
  }
  await deps.cursorStore.save({ accountKey, channel: "im", completedUntilMs: activeWindow.endMs, routeState: { ...routeState, mode: "search" }, updatedAt: now });
  return compact({
    status: partialNote ? ("partial" as const) : ("ok" as const), fetchedCount, ingestedCount, deduplicatedCount,
    coverage: partialNote ? ("partial" as const) : ("complete" as const), note: partialNote,
  });
}
