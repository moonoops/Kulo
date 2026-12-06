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
  classifyOrganizationKind, extractCalendarEventsFromData, extractChatDirectoryFromData,
  extractImMessagesFromData, extractSentMessageId, formatLarkLocalIso, parseLarkAuthStatus,
  parseLarkCliEnvelope, parseLarkProfileList, SAFE_CHAT_ID_RE, SAFE_PROFILE_RE,
  type LarkChatSummary, type LarkCliParsedError, type LarkExecResult, type ParsedLarkAuthStatus,
} from "./lark-cli-parsers.js";
import {
  refreshLarkChatDirectory, syncLarkImChannel, type LarkDirectoryCacheEntry,
  type LarkImSyncDeps, type LarkSyncCursorRecord, type LarkSyncCursorStore,
} from "./lark-im-sync.js";

export { classifyOrganizationKind, parseLarkProfileList, type LarkExecResult };
export type { LarkSyncCursorRecord, LarkSyncCursorStore };

const MAX_OUT = 512 * 1024;
const MAX_QUERY_BYTES = 18_000;

export type LarkExecRunner = (exe: string, args: string[], timeoutMs: number) => Promise<LarkExecResult>;
export interface LarkPersistedConfig { enabled: boolean; selectedProfiles: string[] }
export interface LarkIngestResult { inserted: number; deduplicated: number }
export interface LarkProfileSyncReport {
  profile: string; ok: boolean; calendar?: LarkChannelDiagnostics; im?: LarkChannelDiagnostics; error?: string;
}
export interface LarkSyncSummary {
  syncedProfiles: number; ingestedCount: number; deduplicatedCount: number;
  profiles: LarkProfileSyncReport[]; error?: string;
}
export interface LarkReadMessageView {
  messageId: string; chatId: string; chatName?: string; chatType?: "p2p" | "group" | "topic";
  at?: string; sender: string; direction: AssistantMessageDirection; msgType: string;
  text: string; deleted?: boolean; replyTo?: string; threadId?: string;
}
export interface LarkConnectorServiceHost {
  persistedConfig(): Promise<LarkPersistedConfig>;
  saveConfig(next: LarkPersistedConfig): Promise<void>;
  redact(text: string): string;
  onEvents: (profile: string, events: RawConnectorEvent[]) => Promise<void | LarkIngestResult>;
  cursorStore?: LarkSyncCursorStore; executablePath?: string; runner?: LarkExecRunner;
  pollIntervalMs?: number; now?: () => number;
}

const profilePrefix = (profile: string) => (profile === "default" ? [] : ["--profile", profile]);
const clampLimit = (n?: number) => Math.max(1, Math.min(50, Math.floor(n ?? 25)));
const cliErrorPayload = (profile: string, err: LarkCliParsedError, extra: Record<string, unknown> = {}) => compact({
  ok: false, profile, ...extra, error: err.message,
  missingScopes: err.missingScopes.length ? err.missingScopes : undefined,
});

export function findLarkCliExecutable(explicit?: string): string | undefined {
  if (!explicit) return findHostExecutable("lark-cli");
  try {
    if (!fs.statSync(explicit).isFile()) return undefined;
    fs.accessSync(explicit, fs.constants.X_OK);
    return explicit;
  } catch { return undefined; }
}

function defaultLarkRunner(exe: string, args: string[], timeoutMs: number): Promise<LarkExecResult> {
  return new Promise((resolve) => {
    execFile(exe, args, {
      cwd: os.tmpdir(), timeout: timeoutMs, maxBuffer: MAX_OUT, windowsHide: true,
      env: {
        PATH: buildAugmentedHostPath(), HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8",
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
      },
    }, (error, stdout, stderr) => {
      const out = String(stdout ?? "").slice(0, MAX_OUT), err = String(stderr ?? error?.message ?? "").slice(0, 16 * 1024);
      if (!error) { resolve({ ok: true, stdout: out, stderr: err }); return; }
      const rawCode = (error as NodeJS.ErrnoException & { code?: string | number }).code;
      resolve(compact({
        ok: false,
        code: typeof rawCode === "string" ? rawCode : undefined,
        exitCode: typeof rawCode === "number" ? rawCode : undefined,
        stdout: out,
        stderr: err,
      }));
    });
  });
}

function createMemoryCursorStore(): LarkSyncCursorStore {
  const map = new Map<string, LarkSyncCursorRecord>();
  return { get: async (k, ch) => map.get(`${k}\0${ch}`), save: async (r) => { map.set(`${r.accountKey}\0${r.channel}`, r); } };
}

function boundSerializedList<T>(items: T[], maxBytes: number): { items: T[]; truncated: boolean } {
  const kept: T[] = [];
  let bytes = 2;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (kept.length && bytes + size > maxBytes) return { items: kept, truncated: true };
    kept.push(item); bytes += size;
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
  #directoryCache = new Map<string, LarkDirectoryCacheEntry>();
  #seenCalendarKeys = new Set<string>();
  #sentMessageIds = new Set<string>();
  #closed = false;

  constructor(host: LarkConnectorServiceHost) {
    this.#host = host;
    this.#pollIntervalMs = host.pollIntervalMs ?? 90_000;
    this.#cursorStore = host.cursorStore ?? createMemoryCursorStore();
    this.#now = host.now ?? Date.now;
  }

  #resolveExe() { return this.#host.runner ? (this.#host.executablePath ?? "lark-cli") : findLarkCliExecutable(this.#host.executablePath); }
  async #exec(args: string[], timeoutMs = 12_000): Promise<LarkExecResult> {
    const exe = this.#resolveExe();
    if (!exe) return { ok: false, code: "ENOENT", stdout: "", stderr: "未检测到 lark-cli，请先安装并登录飞书 CLI。" };
    return (this.#host.runner ?? defaultLarkRunner)(exe, args, timeoutMs);
  }
  async #runCli(profile: string, subArgs: string[], timeoutMs = 12_000) {
    return parseLarkCliEnvelope(await this.#exec([...profilePrefix(profile), ...subArgs], timeoutMs), this.#host.redact);
  }
  #imDeps(): LarkImSyncDeps {
    return {
      exec: (a, ms) => this.#exec(a, ms), redact: this.#host.redact, ingest: (p, evs) => this.#ingest(p, evs),
      cursorStore: this.#cursorStore, directoryCache: this.#directoryCache, now: this.#now,
    };
  }

  async #ingest(profile: string, events: RawConnectorEvent[]): Promise<LarkIngestResult> {
    if (!events.length) return { inserted: 0, deduplicated: 0 };
    const res = await this.#host.onEvents(profile, events);
    return res && typeof res === "object" && typeof res.inserted === "number"
      ? { inserted: Math.max(0, res.inserted), deduplicated: Math.max(0, res.deduplicated ?? 0) }
      : { inserted: events.length, deduplicated: 0 };
  }

  async #inspectProfileAuth(name: string): Promise<ParsedLarkAuthStatus> {
    const parsed = parseLarkAuthStatus(await this.#exec([...profilePrefix(name), "auth", "status", "--json"], 8_000), name, this.#host.redact);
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
    const cfg = await this.#host.persistedConfig(), cliAvailable = Boolean(this.#resolveExe());
    let profiles: LarkProfileView[] = [];
    if (cliAvailable) {
      if (!options.force && this.#cachedProfiles && this.#now() - this.#cachedProfilesAt < 20_000) {
        profiles = this.#cachedProfiles.map((p) => this.#decorateProfile(p));
      } else {
        profiles = await this.listProfiles();
        this.#cachedProfiles = profiles; this.#cachedProfilesAt = this.#now();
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
    if (enabled) { this.#schedulePolling(false); void this.syncNow().catch(() => {}); }
    else this.#stopPolling();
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

    let syncedProfiles = 0, ingestedCount = 0, deduplicatedCount = 0;
    const profiles: LarkProfileSyncReport[] = [], fatalErrors: string[] = [];
    const safeDiag = (p: Promise<LarkChannelDiagnostics>, fb: string): Promise<LarkChannelDiagnostics> =>
      p.catch((e: unknown) => ({ status: "error", error: this.#host.redact(e instanceof Error ? e.message : fb).slice(0, 240) }));
    try {
      const targetProfiles = await this.#targetProfiles(cfg);
      if (!targetProfiles.length) return empty("没有就绪的飞书个人账号可供同步，请先在主机终端执行 lark-cli auth login。");
      for (const profile of targetProfiles) {
        const auth = await this.#inspectProfileAuth(profile);
        if (!auth.view.ready) {
          const errMsg = auth.view.error || `账号 ${profile} 尚未完成个人用户授权`;
          fatalErrors.push(`${profile}: ${errMsg}`); profiles.push({ profile, ok: false, error: errMsg }); continue;
        }
        const calDiag = await safeDiag(this.#syncCalendarChannel(profile), "飞书日历同步失败");
        const imDiag = await safeDiag(syncLarkImChannel(this.#imDeps(), profile, auth), "飞书消息同步失败");
        this.#profileChannels.set(profile, { calendar: calDiag, im: imDiag });
        ingestedCount += (calDiag.ingestedCount ?? 0) + (imDiag.ingestedCount ?? 0);
        deduplicatedCount += (calDiag.deduplicatedCount ?? 0) + (imDiag.deduplicatedCount ?? 0);

        const okStatus = (s: LarkChannelDiagnostics["status"]) => s === "ok" || s === "partial";
        if (okStatus(calDiag.status) || okStatus(imDiag.status)) {
          syncedProfiles++;
          const profileErr = !okStatus(imDiag.status) ? `IM: ${imDiag.error ?? "同步异常"}` : undefined;
          if (profileErr) fatalErrors.push(`${profile}: ${profileErr}`);
          profiles.push(compact({ profile, ok: true, calendar: calDiag, im: imDiag, error: profileErr }));
        } else {
          const combined = [imDiag.error && `IM: ${imDiag.error}`, calDiag.error && `日历: ${calDiag.error}`].filter(Boolean).join("；") || "飞书同步失败";
          fatalErrors.push(`${profile}: ${combined}`);
          profiles.push({ profile, ok: false, calendar: calDiag, im: imDiag, error: combined });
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
    const env = await this.#runCli(profile, ["calendar", "+agenda", "--as", "user", "--format", "json"]);
    if (!env.ok) {
      return compact({
        status: env.error.kind === "missing_scope" ? ("missing_scope" as const) : ("error" as const),
        missingScopes: env.error.missingScopes.length ? env.error.missingScopes : undefined,
        error: env.error.missingScopes.length ? `缺少日历权限：${env.error.missingScopes.join(", ")}` : env.error.message,
      });
    }
    const extracted = extractCalendarEventsFromData(profile, env.data, this.#host.redact);
    const fresh: RawConnectorEvent[] = [], candidateKeys: string[] = [];
    let skippedDup = 0;
    for (const ev of extracted.events) {
      const key = `${profile}:${ev.nativeEventId}:${ev.eventVersion}`;
      if (this.#seenCalendarKeys.has(key)) { skippedDup++; continue; }
      if (!isSensitiveNotificationPayload(ev)) { fresh.push(ev); candidateKeys.push(key); }
    }
    let ingestedCount = 0, deduplicatedCount = skippedDup;
    if (fresh.length) {
      const res = await this.#ingest(profile, fresh);
      ingestedCount = res.inserted; deduplicatedCount += res.deduplicated;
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
    if (!cfg.enabled) return { ok: false, error: "飞书连接未启用，请先在设置 → 连接中开启飞书感知桥接。" };
    if (!this.#resolveExe()) return { ok: false, error: "未检测到 lark-cli，请先安装并登录飞书 CLI。" };
    const allowed = await this.#targetProfiles(cfg);
    if (!allowed.length) return { ok: false, error: "没有已启用的就绪飞书个人账号。" };
    const target = requested?.trim() || allowed[0]!;
    if (!SAFE_PROFILE_RE.test(target) || !allowed.includes(target)) return { ok: false, error: `飞书账号 '${target}' 未启用或不在已授权同步范围内。` };
    const auth = this.#authCache.get(target) ?? (await this.#inspectProfileAuth(target));
    return auth.view.ready ? { ok: true, profile: target, auth } : { ok: false, error: auth.view.error || `飞书账号 '${target}' 未完成个人用户授权。` };
  }

  async listChats(params: { profile?: string; query?: string; limit?: number } = {}): Promise<Record<string, unknown>> {
    const resolved = await this.#resolveProfile(params.profile);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile } = resolved, limit = clampLimit(params.limit);
    const query = params.query?.trim().replace(/[\x00-\x1f\x7f]/g, "") ?? "", lowerQ = query.toLowerCase();
    const dirOut = await refreshLarkChatDirectory(this.#imDeps(), profile, { force: false, includeMutedDiff: false });
    if (!dirOut.entry && dirOut.error) return cliErrorPayload(profile, dirOut.error);
    const merged = new Map<string, LarkChatSummary>();
    for (const c of dirOut.entry?.chats.values() ?? []) {
      if (!lowerQ || c.name.toLowerCase().includes(lowerQ) || c.chatId.toLowerCase().includes(lowerQ)) merged.set(c.chatId, c);
    }
    if (query) {
      const env = await this.#runCli(profile, ["im", "+chat-search", "--as", "user", `--query=${query.slice(0, 64)}`, "--page-size", "20", "--format", "json"]);
      if (env.ok) for (const c of extractChatDirectoryFromData(env.data).chats) if (!merged.has(c.chatId)) merged.set(c.chatId, c);
    }
    const sanitized = [...merged.values()].slice(0, limit).map((c) => compact({
      chatId: c.chatId, name: this.#host.redact(c.name).slice(0, 120), chatMode: c.chatMode,
      muted: c.muted ? true : undefined, external: c.external ? true : undefined,
    }));
    const bounded = boundSerializedList(sanitized, MAX_QUERY_BYTES);
    return {
      ok: true, untrustedData: true, profile, count: bounded.items.length,
      truncated: bounded.truncated || merged.size > bounded.items.length, chats: bounded.items,
    };
  }

  async readChat(params: { profile?: string; chatId: string; hours?: number; limit?: number }): Promise<Record<string, unknown>> {
    const chatId = params.chatId.trim();
    if (!SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, error: "飞书会话 ID 格式无效（需为 oc_ 开头）。" };
    const resolved = await this.#resolveProfile(params.profile);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile, auth } = resolved;
    const args = [
      "im", "+chat-messages-list", "--as", "user", "--chat-id", chatId,
      "--order", "desc", "--page-size", String(clampLimit(params.limit)), "--no-reactions", "--format", "json",
    ];
    if (typeof params.hours === "number" && Number.isFinite(params.hours) && params.hours > 0) {
      const now = this.#now();
      args.push("--start", formatLarkLocalIso(now - Math.min(168, params.hours) * 3_600_000), "--end", formatLarkLocalIso(now));
    }
    const env = await this.#runCli(profile, args, 15_000);
    if (!env.ok) return cliErrorPayload(profile, env.error, { chatId });
    const dir = this.#directoryCache.get(profile)?.chats, dirChat = dir?.get(chatId);
    const page = extractImMessagesFromData(env.data, compact({ chatId, chatName: dirChat?.name, chatType: dirChat?.chatMode }));
    return this.#formatReadResult(profile, auth, page, dir, { chatId });
  }

  async searchMessages(params: { profile?: string; query?: string; chatId?: string; hours?: number; limit?: number } = {}): Promise<Record<string, unknown>> {
    const chatId = params.chatId?.trim();
    if (chatId && !SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, error: "飞书会话 ID 格式无效（需为 oc_ 开头）。" };
    const resolved = await this.#resolveProfile(params.profile);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { profile, auth } = resolved, now = this.#now();
    const query = (params.query ?? "").trim().replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120);
    const hours = typeof params.hours === "number" && Number.isFinite(params.hours) ? Math.max(0.25, Math.min(168, params.hours)) : 24;
    const env = await this.#runCli(profile, [
      "im", "+messages-search", "--as", "user", `--query=${query}`,
      "--start", formatLarkLocalIso(now - hours * 3_600_000), "--end", formatLarkLocalIso(now),
      "--page-size", String(clampLimit(params.limit)), "--no-reactions", "--format", "json", ...(chatId ? ["--chat-id", chatId] : []),
    ], 18_000);
    if (!env.ok) return cliErrorPayload(profile, env.error);
    const dirOut = await refreshLarkChatDirectory(this.#imDeps(), profile, { force: false, includeMutedDiff: false });
    return this.#formatReadResult(profile, auth, extractImMessagesFromData(env.data), dirOut.entry?.chats, compact({ chatId, hours }));
  }

  #formatReadResult(
    profile: string, auth: ParsedLarkAuthStatus, page: ReturnType<typeof extractImMessagesFromData>,
    dir: ReadonlyMap<string, LarkChatSummary> | undefined, extra: Record<string, unknown>,
  ): Record<string, unknown> {
    const views: LarkReadMessageView[] = [];
    for (const msg of [...page.messages].sort((a, b) => (a.occurredAt ?? 0) - (b.occurredAt ?? 0))) {
      if (msg.msgType === "system") continue;
      const dirEntry = dir?.get(msg.chatId);
      const direction: AssistantMessageDirection = auth.openId && msg.senderId ? (msg.senderId === auth.openId ? "outgoing" : "incoming") : "unknown";
      const chatName = msg.chatName || dirEntry?.name || msg.chatPartnerName;
      const sender = direction === "outgoing" ? `我 (${auth.userName || msg.senderName || "本人"})` : msg.senderName || msg.senderId || "未知发送者";
      const text = msg.deleted ? "[消息已撤回]" : this.#host.redact(msg.content).trim().slice(0, 500);
      if (!msg.deleted && isSensitiveNotificationPayload({ appId: `lark:${profile}`, title: chatName ?? "", subtitle: sender, body: text })) continue;
      views.push(compact({
        messageId: msg.messageId, chatId: msg.chatId, chatType: msg.chatType ?? dirEntry?.chatMode,
        chatName: chatName ? this.#host.redact(chatName).slice(0, 120) : undefined,
        at: msg.occurredAt !== undefined ? new Date(msg.occurredAt).toISOString() : undefined,
        sender: this.#host.redact(sender).slice(0, 100), direction, msgType: msg.msgType,
        text: text || `[${msg.msgType}]`, deleted: msg.deleted ? true : undefined, replyTo: msg.replyTo, threadId: msg.threadId,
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
    const profile = params.profile?.trim() || "default", chatId = params.chatId.trim(), text = params.text.trim().slice(0, 4_000);
    if (!SAFE_PROFILE_RE.test(profile)) return { ok: false, preDispatch: true, error: "飞书 profile 名称无效" };
    if (!SAFE_CHAT_ID_RE.test(chatId)) return { ok: false, preDispatch: true, error: "飞书会话 ID 格式无效" };
    if (!text) return { ok: false, preDispatch: true, error: "回复内容不能为空" };

    const res = await this.#exec([
      ...profilePrefix(profile), "im", "+messages-send", "--as", "user",
      "--chat-id", chatId, "--text", text, "--format", "json",
    ], 15_000);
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
    if (this.#initialTimer) { clearTimeout(this.#initialTimer); this.#initialTimer = null; }
    if (this.#pollTimer) { clearInterval(this.#pollTimer); this.#pollTimer = null; }
  }
  async close(): Promise<void> { this.#closed = true; this.#stopPolling(); }
}
