import { PUSH_TTL as TTL, PushPermit, type AuthorizePushQuiet, type PushQuietLease } from "./push-quiet.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import * as P from "@kulo/protocol";
import type { ConnectionVaultErrorCode } from "./connection-vault-errors.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord, type SafeParseSchema } from "./core/validation.js";
import { secret } from "./device-helpers.js";
import { buildBarkRequest, interpretBarkResponse, type PushChannelOutboundRequest } from "./push-channel-adapters/bark.js";
import { buildNtfyRequest } from "./push-channel-adapters/bark.js";
import { buildWebhookBody, buildWebhookRequest, type WebhookAdapterPayload } from "./push-channel-adapters/bark.js";
import { TelegramChallenges, buildTelegramRequest, interpretTelegramResponse, telegramFingerprint, telegramLabel, telegramRedactions, type VerifiedTelegramTarget } from "./push-channel-adapters/telegram.js";
import { TelegramReceipts } from "./push-telegram-receipts.js";
import type { PushOutboundHttpResult, PushOutboundRequester } from "./push-outbound-guard.js";
import type { PushPrivacyPort } from "./push-privacy.js";
import type { PushAuthorization } from "./push-ticket-authorization.js";
import {
  RecentDedupeCache, bumpAt, raceAbort, readPushJson, requireReadyVault, vaultUnavailableError, writePushJson, type PushVault,
} from "./push-vault-store.js";

export type { PushChannelOutboundRequest } from "./push-channel-adapters/bark.js";
export type { PushOutboundHttpResult as PushChannelOutboundResult, PushOutboundRequester as PushChannelOutboundRequester } from "./push-outbound-guard.js";
export type { PushPrivacyPort as PushChannelPrivacyPort } from "./push-privacy.js";
export interface PushChannelsStoreOptions {
  getDeviceId?: () => string; getLegacyDeviceId?: () => string | undefined;
  stateDir: string; now?: () => number; onPersist?: (change: { vaultChanged: boolean }) => void;
  connectionManager: { readonly localVault?: PushVault; rememberSecrets(values: readonly string[]): void; redact?(value: string): string };
}
export interface PushChannelAlert {
  eventId: string; category: P.ApnsPushCategory; createdAt: number; destination?: P.ApnsPushDestination;
  title?: string; subtitle?: string; summary?: string; dedupeKey?: string; messageAt?: number;
  urgent?: boolean; breakthrough?: boolean; privateContext?: boolean; locale?: "zh" | "en"; expiresAt?: number; quietLease?: PushQuietLease;
  authorize?: PushAuthorization;
}
export class PushChannelStoreError extends KuloHttpError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "PushChannelStoreError";
  }
}

const stateKeys = { lastSuccessAt: true, lastErrorAt: true, lastErrorCode: true } as const;
const [barkView, ntfyView, webhookView] = P.PushChannelViewSchema.options;
const stateSchema = barkView.pick(stateKeys);
const viewOnly = { ...stateKeys, ready: true } as const;
type ChannelMetaByType = {
  [K in P.PushChannelType]: Omit<Extract<P.PushChannelView, { type: K }>, keyof typeof viewOnly | "updatedAt"> & { updatedAt: number };
};
type ChannelMeta = ChannelMetaByType[P.PushChannelType];
const metaSchemas: { [K in P.PushChannelType]: SafeParseSchema<ChannelMetaByType[K]> } = {
  bark: barkView.omit(viewOnly).required({ updatedAt: true }),
  ntfy: ntfyView.omit(viewOnly).required({ updatedAt: true }),
  telegram: P.TelegramChannelViewSchema.omit(viewOnly),
  webhook: webhookView.omit(viewOnly).required({ updatedAt: true }),
};
type RuntimeState = Pick<P.PushChannelView, "lastSuccessAt" | "lastErrorAt" | "lastErrorCode">;
type Res = P.PushChannelTestResponse;
export interface ResolvedPushChannel {
  meta: ChannelMeta; config?: P.PushChannelConfig; unavailableCode?: "vault_unavailable" | "invalid_target";
}
type Fields = Record<string, string>;
type Policy = Pick<P.PushChannelConfig, "name" | "enabled" | "triggerMode" | "contentPreview" | "categories">;
type Material = Omit<P.TelegramPushChannelConfig, keyof Policy> | (Omit<P.BarkPushChannelConfig, keyof Policy | "deviceKey"> & { deviceKey?: string })
  | Omit<P.NtfyPushChannelConfig, keyof Policy> | Omit<P.WebhookPushChannelConfig, keyof Policy>;
type RuntimeOpts = {
  authorizeQuiet?: AuthorizePushQuiet;
  store: PushChannelsStore; requester: PushOutboundRequester; privacy: PushPrivacyPort;
  allowTelegramPreview?: (destination: P.ApnsPushDestination | undefined) => Promise<boolean>;
  getGlobalContentPreview: () => P.ApnsContentPreviewMode; getHubName: () => string; redact: (text: string) => string;
  isHandoverBarrierActive: () => boolean; now?: () => number; timeoutMs?: number; maxResponseBytes?: number; retryDelayMs?: number;
};
type QueuedJob = { keys: string[]; run: (sig: AbortSignal) => Promise<Res>; finish(r: Res): void; reject(e: unknown): void };
type Queue = { active: Map<AbortController, QueuedJob>; waiting: QueuedJob[] };
type Projection = WebhookAdapterPayload & { urgent: boolean };

const MAX_CHANNELS = 32;
const optBarkKey = P.BarkPushChannelConfigSchema.partial({ deviceKey: true });
const INTERRUPTED = { ok: false, code: "transport_error" } as const;
const REVOKED = { ok: false, code: "outbound_blocked" } as const;
const RETRY_ST = new Set([429, 502, 503, 504]);

function fail(s: number, c: string, m: string): never { throw new PushChannelStoreError(s, c, m); }
function parseOr<T>(schema: SafeParseSchema<T>, input: unknown, onFail: () => Error): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  throw onFail();
}
const badInput = () => new PushChannelStoreError(400, "invalid_push_channel", "Invalid push channel configuration.");
const badType = () => new PushChannelStoreError(400, "push_channel_type_mismatch", "Push channel type mismatch.");
const badDisk = () => new PushChannelStoreError(500, "push_channels_state_invalid", "Stored push channels invalid.");
const vRef = (id: string) => `push-channel:${id}`;
const writeDoc = (file: string, channels: unknown) => writePushJson(file, { version: 1, channels });
const readDoc = (file: string): unknown => {
  const doc = readPushJson(file, badDisk);
  if (doc === undefined) return undefined;
  if (!isRecord(doc) || doc.version !== 1 || !Object.hasOwn(doc, "channels") || Object.keys(doc).length !== 2) throw badDisk();
  return doc.channels;
};
function readMeta(file: string) {
  const rows = readDoc(file);
  const out = new Map<string, ChannelMeta>();
  if (rows === undefined) return out;
  if (!Array.isArray(rows) || rows.length > MAX_CHANNELS) throw badDisk();
  for (const row of rows) {
    const t = parseOr(P.PushChannelTypeSchema, isRecord(row) ? row.type : undefined, badDisk);
    const m = parseOr<ChannelMeta>(metaSchemas[t], row, badDisk);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(m.id) || out.has(m.id)) throw badDisk();
    out.set(m.id, m);
  }
  return out;
}
const mergePolicy = (cur: Policy, p: Partial<Policy> = {}): Policy => ({
  name: p.name ?? cur.name, enabled: p.enabled ?? cur.enabled, triggerMode: p.triggerMode ?? cur.triggerMode,
  contentPreview: p.contentPreview === undefined ? cur.contentPreview : p.contentPreview,
  categories: p.categories === undefined ? cur.categories : p.categories,
});
const nextCred = <T>(p: T | null | undefined, prev: T | undefined, same: boolean) =>
  p === undefined ? (same ? prev : undefined) : (p ?? undefined);
const nonEmpty = (vals: readonly (string | undefined)[]): string[] => vals.filter((v): v is string => Boolean(v));
const emptyState = () => ({
  loaded: false, channels: new Map<string, ChannelMeta>(), states: new Map<string, RuntimeState>(),
  materials: new Map<string, Material>(), vErr: "connection_vault_unavailable" as ConnectionVaultErrorCode | undefined,
});

function buildMeta(id: string, updatedAt: number, settings: Policy, t: Material): ChannelMeta {
  if (t.type === "telegram") return {
    ...settings, id, updatedAt, type: t.type, endpointSummary: "https://api.telegram.org", deviceId: t.deviceId,
    accountLabel: telegramLabel(t), accountFingerprint: telegramFingerprint(t), boundAt: t.boundAt,
    remark: t.remark, allAgentsAvailable: t.allAgentsAvailable,
  };
  const base = { ...settings, id, updatedAt, endpointSummary: t.type === "webhook" ? new URL(t.url).origin : t.serverOrigin };
  if (t.type === "bark") return { ...base, type: "bark", hasDeviceKey: Boolean(t.deviceKey), hasBarkEncryptKey: Boolean(t.barkEncryptKey) };
  if (t.type === "ntfy") return { ...base, type: "ntfy", authType: t.auth?.type ?? "none" };
  return { ...base, type: "webhook", hasSigningSecret: Boolean(t.signingSecret), hasAuthHeader: Boolean(t.authHeader) };
}
function pack(t: Material): Fields | undefined {
  if (t.type === "telegram") return { tokenSecret: t.botToken, targetSecret: t.chatId, botName: t.botName, deviceId: t.deviceId, boundAt: String(t.boundAt) };
  if (t.type === "bark") return !t.deviceKey && !t.barkEncryptKey ? undefined : compact({
    endpointUrlSecret: t.deviceKey ? `${t.serverOrigin}/${t.deviceKey}` : undefined,
    deviceKeySecret: t.deviceKey, barkEncryptKeySecret: t.barkEncryptKey,
  });
  if (t.type === "ntfy") return compact({
    endpointUrlSecret: `${t.serverOrigin}/${t.topic}`, tokenSecret: t.auth?.type === "bearer" ? t.auth.token : undefined,
    basicUser: t.auth?.type === "basic" ? t.auth.username : undefined, basicPasswordSecret: t.auth?.type === "basic" ? t.auth.password : undefined,
  });
  return compact({ endpointUrlSecret: t.url, signingSecret: t.signingSecret, authHeaderSecret: t.authHeader });
}
function unpack(meta: ChannelMeta, f?: Fields): Material | undefined {
  let t: Material;
  if (meta.type === "telegram") {
    if (!f?.tokenSecret || !f.targetSecret || !f.botName) return;
    t = { type: "telegram", botToken: f.tokenSecret, chatId: f.targetSecret, botName: f.botName,
      deviceId: meta.deviceId, boundAt: meta.boundAt, remark: meta.remark, allAgentsAvailable: meta.allAgentsAvailable };
  } else if (meta.type === "bark") t = { type: "bark", serverOrigin: meta.endpointSummary, deviceKey: f?.deviceKeySecret, barkEncryptKey: f?.barkEncryptKeySecret };
  else if (!f?.endpointUrlSecret || !URL.canParse(f.endpointUrlSecret)) return undefined;
  else if (meta.type === "ntfy") {
    const u = new URL(f.endpointUrlSecret);
    const auth: P.NtfyPushChannelConfig["auth"] = meta.authType === "bearer" && f.tokenSecret ? { type: "bearer", token: f.tokenSecret }
      : meta.authType === "basic" && f.basicUser && f.basicPasswordSecret ? { type: "basic", username: f.basicUser, password: f.basicPasswordSecret } : undefined;
    t = compact({ type: "ntfy" as const, serverOrigin: u.origin, topic: u.pathname.slice(1), auth });
  } else if (!f.signingSecret) return undefined;
  else t = { type: "webhook", url: f.endpointUrlSecret, signingSecret: f.signingSecret, authHeader: f.authHeaderSecret };
  const s = mergePolicy(meta);
  const stored = f && Object.keys(f).length ? f : undefined;
  return (t.type === "bark" ? optBarkKey : P.PushChannelConfigSchema).safeParse({ ...s, ...t }).success &&
    isDeepStrictEqual(pack(t), stored) && isDeepStrictEqual(buildMeta(meta.id, meta.updatedAt, s, t), meta) ? t : undefined;
}
function redactionValues(t: Material): string[] {
  if (t.type === "telegram") return telegramRedactions(t);
  if (t.type === "bark") return nonEmpty([t.deviceKey, t.barkEncryptKey]);
  if (t.type === "ntfy") {
    if (!t.auth) return [];
    if (t.auth.type === "bearer") return [t.auth.token];
    const creds = `${t.auth.username}:${t.auth.password}`;
    return [t.auth.password, creds, `Basic ${Buffer.from(creds).toString("base64")}`];
  }
  const u = new URL(t.url);
  return nonEmpty([t.signingSecret, t.authHeader, u.pathname !== "/" || u.search ? t.url : undefined]);
}
function patchTarget(cur: Material, p: Extract<P.PushChannelUpdateRequest, { type: Material["type"] }>): Material {
  if (p.type !== cur.type) throw badType();
  if (p.type === "bark" && cur.type === "bark") {
    const serverOrigin = p.serverOrigin ?? cur.serverOrigin;
    const deviceKey = p.deviceKey ?? (serverOrigin === cur.serverOrigin ? cur.deviceKey : undefined);
    return { type: "bark", serverOrigin, deviceKey, barkEncryptKey: nextCred(p.barkEncryptKey, cur.barkEncryptKey, cur.serverOrigin === serverOrigin && cur.deviceKey === deviceKey) };
  }
  if (p.type === "ntfy" && cur.type === "ntfy") {
    const serverOrigin = p.serverOrigin ?? cur.serverOrigin;
    const topic = p.topic ?? cur.topic;
    return { type: "ntfy", serverOrigin, topic, auth: nextCred(p.auth, cur.auth, serverOrigin === cur.serverOrigin && topic === cur.topic) };
  }
  const w = cur as Extract<Material, { type: "webhook" }>;
  const wp = p as Extract<P.PushChannelUpdateRequest, { type: "webhook" }>;
  const url = wp.url ?? w.url;
  return { type: "webhook", url, signingSecret: w.signingSecret, authHeader: nextCred(wp.authHeader, w.authHeader, url === w.url) };
}

export class PushChannelsStore {
  readonly ready: Promise<void>;
  readonly telegramReceipts: TelegramReceipts;
  readonly #file: string;
  readonly #cache: string;
  readonly #q = new SerialQueue();
  #st = emptyState();

  constructor(private readonly options: PushChannelsStoreOptions) {
    this.telegramReceipts = new TelegramReceipts(options.stateDir);
    this.#file = path.join(options.stateDir, "push-channels.json");
    this.#cache = path.join(options.stateDir, "cache", "push-runtime-state.json");
    this.ready = this.reloadFromDisk();
  }
  get deviceId() { return this.options.getDeviceId?.() ?? "local"; }
  #device(id: string) { return id === "local" ? this.options.getLegacyDeviceId?.() ?? id : id; }
  rememberTelegramSecrets(t: Pick<P.TelegramPushChannelConfig, "botToken" | "chatId">) {
    this.options.connectionManager.rememberSecrets(telegramRedactions(t));
  }
  get vaultAvailable() { return this.#st.vErr === undefined; }
  get vaultError() { return this.#st.vErr; }
  #writeCache(s: Map<string, RuntimeState>) { writeDoc(this.#cache, Object.fromEntries(s)); }
  #require(id: string) {
    if (!this.#st.loaded) throw badDisk();
    return this.#st.channels.get(id) ?? fail(404, "push_channel_not_found", "The push channel does not exist.");
  }
  async #vaultCall<T>(op: () => Promise<T>): Promise<T> {
    try { return await op(); }
    catch (err) {
      this.#st.materials.clear();
      const { code, error } = vaultUnavailableError(PushChannelStoreError, err);
      this.#st.vErr = code;
      throw error;
    }
  }
  async #openVault(): Promise<PushVault> {
    const v = await this.#vaultCall(() => requireReadyVault(this.options.connectionManager.localVault));
    if (this.vaultAvailable) return v;
    const mats = new Map<string, Material>();
    for (const m of this.#st.channels.values()) {
      const t = unpack(m, await this.#vaultCall(() => v.get(vRef(m.id))));
      if (!t) continue;
      this.options.connectionManager.rememberSecrets(redactionValues(t));
      mats.set(m.id, t);
    }
    this.#st.materials = mats;
    this.#st.vErr = undefined;
    return v;
  }
  async #openForId(id: string) {
    const vault = await this.#openVault();
    return { vault, before: await this.#vaultCall(() => vault.get(vRef(id))) };
  }
  #unpackOrDrop(meta: ChannelMeta, fields?: Fields): Material {
    const target = unpack(meta, fields);
    if (target) return target;
    this.#st.materials.delete(meta.id);
    throw badInput();
  }
  reloadFromDisk(): Promise<void> {
    return this.#q.run(async () => {
      this.#st = emptyState();
      const channels = readMeta(this.#file);
      const cache = readDoc(this.#cache);
      if (cache !== undefined && !isRecord(cache)) throw badDisk();
      const states = new Map<string, RuntimeState>();
      let pruned = false;
      for (const [id, raw] of Object.entries(cache ?? {})) {
        const st = parseOr(stateSchema, raw, badDisk);
        if (channels.has(id)) states.set(id, st);
        else pruned = true;
      }
      if (pruned) this.#writeCache(states);
      this.#st = { ...this.#st, channels, states, loaded: true };
      try { await this.#openVault(); }
      catch (err) { if (!(err instanceof PushChannelStoreError) || err.status !== 503) throw err; }
    });
  }
  getChannelState(id: string): RuntimeState { return { ...this.#st.states.get(id) }; }
  updateChannelState(id: string, patch: RuntimeState): void {
    if (!this.#st.channels.has(id)) return;
    const next = compact(parseOr(stateSchema, { ...this.#st.states.get(id), ...patch }, badInput));
    if (isDeepStrictEqual(this.getChannelState(id), next)) return;
    const states = new Map(this.#st.states).set(id, next);
    this.#writeCache(states);
    this.#st.states = states;
  }
  #readyTarget(id: string) {
    const t = this.#st.materials.get(id);
    if (t?.type === "telegram" && this.#device(t.deviceId) !== this.deviceId) return;
    return this.vaultAvailable && t && (t.type !== "bark" || t.deviceKey) ? t : undefined;
  }
  getResolvedChannel(id: string): ResolvedPushChannel | undefined {
    const meta = this.#st.channels.has(id) ? structuredClone(this.#st.channels.get(id)!) : undefined;
    if (!meta) return undefined;
    const t = this.#readyTarget(id);
    return t ? { meta, config: P.PushChannelConfigSchema.parse({ ...t, ...mergePolicy(meta) }) }
      : { meta, unavailableCode: this.vaultAvailable ? "invalid_target" : "vault_unavailable" };
  }
  listResolvedEnabledChannels(): ResolvedPushChannel[] {
    return [...this.#st.channels.values()].filter((m) => m.enabled).map((m) => this.getResolvedChannel(m.id)!);
  }
  getView(id: string): P.PushChannelView | undefined {
    const m = this.#st.channels.get(id);
    return m && P.PushChannelViewSchema.parse({ ...m, ...(m.type === "telegram" && { deviceId: this.#device(m.deviceId) }), ready: Boolean(this.#readyTarget(id)), ...this.getChannelState(id) });
  }
  listViews(): P.PushChannelView[] { return [...this.#st.channels.keys()].map((id) => this.getView(id)!); }
  #writeMeta(id: string, meta?: ChannelMeta) {
    const next = new Map(this.#st.channels);
    meta ? next.set(id, meta) : next.delete(id);
    const prev = this.#st.channels.get(id);
    const reset = !meta || (meta.type === "telegram" && prev?.type === "telegram" && meta.boundAt !== prev.boundAt);
    const nextSt = reset && this.#st.states.has(id) ? new Map([...this.#st.states].filter(([k]) => k !== id)) : undefined;
    if (nextSt) this.#writeCache(nextSt);
    try { writeDoc(this.#file, [...next.values()]); }
    catch (err) {
      if (nextSt) this.#writeCache(this.#st.states);
      throw err;
    }
    this.#st.channels = next;
    if (nextSt) this.#st.states = nextSt;
  }
  async #save(id: string, meta?: ChannelMeta, ch?: { vault: PushVault; before?: Fields; target?: Material }) {
    const ref = vRef(id);
    const after = ch?.target && pack(ch.target);
    const vaultChanged = Boolean(ch) && !isDeepStrictEqual(ch?.before, after);
    const prev = this.#st.channels.get(id);
    if (!vaultChanged && isDeepStrictEqual(meta, prev)) return;
    if (meta) {
      const updatedAt = bumpAt(this.options.now ?? Date.now, prev?.updatedAt);
      if (!Number.isSafeInteger(updatedAt)) throw badDisk();
      meta = { ...meta, updatedAt };
    }
    const writeV = (v: PushVault, f?: Fields) => this.#vaultCall(() => (f ? v.set(ref, f) : v.delete(ref)));
    if (ch?.target) this.options.connectionManager.rememberSecrets(redactionValues(ch.target));
    if (ch && vaultChanged) await writeV(ch.vault, after);
    try { this.#writeMeta(id, meta); }
    catch (err) {
      if (ch && vaultChanged) await writeV(ch.vault, ch.before);
      throw err;
    }
    if (ch?.target) this.#st.materials.set(id, ch.target);
    else if (!meta) this.#st.materials.delete(id);
    this.options.onPersist?.({ vaultChanged });
  }
  #validateRemark(remark: string, target?: VerifiedTelegramTarget) {
    const redacted = this.options.connectionManager.redact?.(remark) ?? remark;
    if (redacted !== remark || P.redactSensitiveText(remark, target ? telegramRedactions(target) : []) !== remark) throw badInput();
  }
  requireTelegram(binding: ReturnType<typeof P.TelegramBindingSchema.parse>) {
    const prev = this.#require(binding.id);
    if (prev.type !== "telegram") throw badType();
    if (prev.updatedAt !== binding.updatedAt) fail(409, "telegram_changed", "连接已更新，请刷新后重试。");
    return prev;
  }
  saveTelegram(target: VerifiedTelegramTarget, prefs: { remark: string; allAgentsAvailable: boolean },
    replace?: ReturnType<typeof P.TelegramBindingSchema.parse>) {
    return this.#q.run(async () => {
      if (!this.#st.loaded) throw badDisk();
      this.#validateRemark(prefs.remark, target);
      const prev = replace ? this.requireTelegram(replace) : undefined;
      if (!prev && this.#st.channels.size >= MAX_CHANNELS) fail(400, "push_channels_limit_reached", "推送通道已达上限。");
      const id = prev?.id ?? randomUUID();
      for (const c of this.#st.channels.values()) {
        if (c.type === "telegram" && c.id !== id && c.accountFingerprint === telegramFingerprint(target)) {
          fail(409, "telegram_duplicate", "这个 Bot 和会话已绑定。");
        }
      }
      const { vault, before } = await this.#openForId(id);
      if (target.deviceId !== this.deviceId) fail(409, "telegram_changed", "主机已变更，请重新绑定。");
      const t: Material = { type: "telegram", ...target, remark: prefs.remark, allAgentsAvailable: prefs.allAgentsAvailable,
        boundAt: bumpAt(this.options.now ?? Date.now, prev?.boundAt) };
      const policy: Policy = { ...(prev ? mergePolicy(prev) : {
        enabled: true, triggerMode: "fallback_when_no_apns", categories: null, contentPreview: "none",
      }), name: prefs.remark || telegramLabel(t) };
      await this.#save(id, buildMeta(id, 0, policy, t), { vault, before, target: t });
      return this.getView(id)!;
    });
  }
  updateTelegram(patch: ReturnType<typeof P.TelegramPolicySchema.parse>) {
    return this.#q.run(async () => {
      patch = parseOr(P.TelegramPolicySchema, patch, badInput);
      if (patch.remark) this.#validateRemark(patch.remark);
      const prev = this.requireTelegram(patch);
      const { id } = prev, remark = patch.remark ?? prev.remark;
      const allAgentsAvailable = patch.allAgentsAvailable ?? prev.allAgentsAvailable;
      const meta = { ...prev, ...mergePolicy(prev, patch), remark, allAgentsAvailable, name: remark || prev.accountLabel };
      await this.#save(id, meta);
      const t = this.#st.materials.get(id);
      if (t?.type === "telegram") this.#st.materials.set(id, { ...t, remark, allAgentsAvailable });
      return this.getView(id)!;
    });
  }
  createChannel(req: P.PushChannelCreateRequest) {
    return this.#q.run(async () => {
      if (!this.#st.loaded) throw badDisk();
      const data = parseOr(P.PushChannelCreateRequestSchema, req, badInput);
      if (this.#st.channels.size >= MAX_CHANNELS) fail(400, "push_channels_limit_reached", "At most 32 push channels allowed.");
      const id = randomUUID();
      const { vault, before } = await this.#openForId(id);
      const t: Material = data.type === "webhook" ? { ...data, signingSecret: secret() } : data;
      await this.#save(id, buildMeta(id, 0, mergePolicy(data), t), { vault, before, target: t });
      return t.type === "webhook" ? { channel: this.getView(id)!, signingSecret: t.signingSecret } : { channel: this.getView(id)! };
    });
  }
  updateChannel(id: string, req: P.PushChannelUpdateRequest): Promise<P.PushChannelView> {
    return this.#q.run(async () => {
      const meta = this.#require(id);
      if (meta.type === "telegram") throw badType();
      const patch = parseOr(P.PushChannelUpdateRequestSchema, req, badInput);
      const s = mergePolicy(meta, patch);
      if ("type" in patch && patch.type !== meta.type) throw badType();
      if ("type" in patch && Object.entries(patch).some(([k, v]) => k !== "type" && v !== undefined && !Object.hasOwn(s, k))) {
        const { vault, before } = await this.#openForId(id);
        const cur = this.#unpackOrDrop(meta, before);
        this.#st.materials.set(id, cur);
        const target = patchTarget(cur, patch);
        await this.#save(id, buildMeta(id, meta.updatedAt, s, target), { vault, before, target });
      } else await this.#save(id, { ...meta, ...s });
      return this.getView(id)!;
    });
  }
  deleteChannel(id: string, telegramRevision?: number): Promise<void> {
    return this.#q.run(async () => {
      if (telegramRevision !== undefined) this.requireTelegram({ id, updatedAt: telegramRevision });
      else if (this.#require(id).type === "telegram") throw badType();
      return this.#save(id, undefined, await this.#openForId(id));
    });
  }
  rotateWebhookSecret(id: string) {
    return this.#q.run(async () => {
      const meta = this.#require(id);
      if (meta.type !== "webhook") throw badType();
      const { vault, before } = await this.#openForId(id);
      const signingSecret = secret();
      const next = { ...meta, hasSigningSecret: true };
      const target = this.#unpackOrDrop(next, before && { ...before, signingSecret });
      await this.#save(id, next, { vault, before, target });
      return { channel: this.getView(id)!, signingSecret };
    });
  }
}

const unavailable = (ch?: ResolvedPushChannel): Res => ({ ok: false, code: ch?.unavailableCode ?? "invalid_target" });
const isRetryable = (r: Res) =>
  !r.ok && (r.code === "transport_error" || r.code === "timeout" || (r.code === "http_error" && r.status !== undefined && RETRY_ST.has(r.status)));
const subscribed = ({ meta }: ResolvedPushChannel, cat: P.ApnsPushCategory, modes: readonly P.PushChannelTriggerMode[]) =>
  meta.enabled && modes.includes(meta.triggerMode) && (meta.categories === null || meta.categories.includes(cat));
const targetKey = (c: P.PushChannelConfig) =>
  c.type === "telegram" ? [c.type, c.boundAt] : c.type === "bark" ? [c.type, c.serverOrigin, c.deviceKey, c.barkEncryptKey]
    : c.type === "ntfy" ? [c.type, c.serverOrigin, c.topic, c.auth] : [c.type, c.url, c.signingSecret, c.authHeader];
const makeReq = (c: P.PushChannelConfig, p: Projection, now: number): PushChannelOutboundRequest =>
  c.type === "telegram" ? buildTelegramRequest(c, p) : c.type === "bark" ? buildBarkRequest(c, p) : c.type === "ntfy" ? buildNtfyRequest(c, p)
    : buildWebhookRequest(c, { category: p.category, deliveryId: randomUUID(), rawBody: buildWebhookBody(p), timestampSeconds: Math.floor(now / 1_000) });

export class PushChannelsRuntime {
  readonly store: PushChannelsStore;
  readonly #opts: RuntimeOpts;
  readonly #challenges: TelegramChallenges;
  readonly #now: () => number;
  readonly #recent = new RecentDedupeCache(TTL, 2_000, false);
  readonly #queues = new Map<string, Queue>();
  readonly #previews = new Set<AbortController>();
  #closed = false;

  constructor(options: RuntimeOpts) {
    this.store = options.store;
    this.#opts = options;
    this.#now = options.now ?? Date.now;
    this.#challenges = new TelegramChallenges(options.requester, this.#now,
      () => !this.#closed && !options.isHandoverBarrierActive(), () => this.store.deviceId);
  }
  #testPermit(target: string) {
    const now = this.#now();
    return new PushPermit({ eventId: "test." + randomUUID(), category: "assistant_alert", test: true, createdAt: now },
      target, this.#now, this.#opts.authorizeQuiet);
  }
  async beginTelegram(owner: string, input: ReturnType<typeof P.TelegramBeginSchema.parse>) {
    const t = parseOr(P.TelegramBeginSchema, input, badInput);
    if (t.replace) this.store.requireTelegram(t.replace);
    if (!this.store.vaultAvailable) fail(503, "connection_vault_unavailable", "请先解锁凭据库。");
    this.store.rememberTelegramSecrets(t);
    const permit = this.#testPermit("telegram:" + (t.replace?.id ?? "binding"));
    if (!await permit.check()) fail(409, "quiet_hours", "免打扰时段内暂停发送验证码。");
    return this.#challenges.begin(owner, t, () => !t.replace || this.store.getView(t.replace.id)?.updatedAt === t.replace.updatedAt,
      consume => permit.check(consume));
  }
  async confirmTelegram(owner: string, input: ReturnType<typeof P.TelegramConfirmSchema.parse>) {
    const v = parseOr(P.TelegramConfirmSchema, input, badInput);
    const { target, replace } = this.#challenges.consume(owner, v);
    const saved = await this.store.saveTelegram(target, v, replace);
    if (replace) this.#cancel(replace.id);
    return saved;
  }
  get ready() { return this.store.ready; }
  reloadFromDisk() { return this.store.reloadFromDisk(); }
  close() {
    this.#closed = true;
    this.#challenges.close();
    for (const id of this.#queues.keys()) this.#cancel(id);
    for (const c of this.#previews) c.abort();
    this.#recent.clear();
  }
  onChannelDeleted(id: string) {
    this.#cancel(id);
    this.#recent.deleteByPrefix(`${id}\0`);
  }
  #cancel(id: string) {
    const q = this.#queues.get(id);
    if (!q) return;
    this.#queues.delete(id);
    for (const j of q.waiting.splice(0)) j.finish(INTERRUPTED);
    for (const c of q.active.keys()) c.abort();
  }
  #canDispatch(a: PushChannelAlert) { return !this.#closed && !this.#opts.isHandoverBarrierActive() && this.#now() - a.createdAt <= TTL; }
  #project(cfg: P.PushChannelConfig, a: PushChannelAlert): Projection {
    const { privacy, redact } = this.#opts;
    const dst = a.destination;
    const priv = a.privateContext || (dst?.kind === "topic" && privacy.isTopicPrivate(dst.topicId)) ||
      (dst?.kind === "task" && privacy.isTicketPrivate(dst.ticketId)) || privacy.mentionsHealth(a.title, a.subtitle, a.summary);
    const sensitive = cfg.type === "telegram" && P.isSensitiveNotificationPayload({ appId: "kulo", title: a.title, subtitle: a.subtitle, body: a.summary });
    const cp = priv || sensitive ? "none" : P.resolvePushChannelContentPreview(cfg, this.#opts.getGlobalContentPreview());
    const genericBody = a.locale === "en" ? "You have a new notification." : "你有一条新通知。";
    const out: Projection = { category: a.category, timestamp: a.createdAt, urgent: Boolean(a.urgent), contentPreview: cp, genericBody, title: "Kulo", body: genericBody };
    if (cp === "none") return out;
    const hub = cfg.type === "webhook" ? this.#opts.getHubName() : "";
    const preview = (value: string) => redact(P.previewText(redact(value)));
    return compact({
      ...out, title: preview(a.title || "Kulo"), body: preview(cp === "full" && a.summary ? a.summary : genericBody),
      subtitle: cp === "full" && a.subtitle ? preview(a.subtitle) : undefined,
      hubName: hub && !privacy.mentionsHealth(hub) ? redact(hub) : undefined,
      destination: cfg.type === "webhook" && dst ? { ...dst } : undefined,
    });
  }
  async #attempt(cfg: P.PushChannelConfig, req: PushChannelOutboundRequest, parent: AbortSignal, permit: PushPermit, authorize?: PushAuthorization): Promise<Res> {
    if (parent.aborted) return INTERRUPTED;
    if (this.#opts.authorizeQuiet && !await permit.check()) return REVOKED;
    const timeoutMs = this.#opts.timeoutMs ?? 8_000;
    const maxResponseBytes = this.#opts.maxResponseBytes ?? 65_536;
    const to = new AbortController();
    const sig = AbortSignal.any([parent, to.signal]);
    let vetoed = false;
    const active = () => !sig.aborted && !this.#closed && !this.#opts.isHandoverBarrierActive() && permit.valid();
    const final = async () => {
      // A smart review can race a read, recipient change, or revocation.
      const allowed = active() && (!authorize || await authorize()) && active() && await permit.check(true)
        && (!permit.singleUse || !authorize || await authorize()) && active();
      if (!allowed) vetoed = true;
      return allowed;
    };
    const timer = setTimeout(() => to.abort(), timeoutMs);
    const onFail = () => ({ ok: false, code: to.signal.aborted ? "timeout" : "transport_error" } as const);
    let res: PushOutboundHttpResult;
    try { res = await raceAbort(() => this.#opts.requester({ ...req, timeoutMs, maxResponseBytes }, sig, final), sig, onFail); }
    catch { return onFail(); }
    finally { clearTimeout(timer); }
    if (vetoed || permit.denied) return REVOKED;
    if (!res.ok) return compact({ ok: false as const, code: res.code, status: res.status });
    if (res.status < 200 || res.status >= 300) return { ok: false, code: "http_error", status: res.status };
    if (cfg.type === "telegram") return interpretTelegramResponse(cfg, res);
    return cfg.type === "bark" ? interpretBarkResponse(res) : { ok: true, status: res.status };
  }
  #record(id: string, res: Res) {
    this.store.updateChannelState(id, res.ok ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined } : { lastErrorAt: this.#now(), lastErrorCode: res.code });
    return res;
  }
  #enqueue(ch: ResolvedPushChannel, keys: string[], run: (sig: AbortSignal) => Promise<Res>): Promise<Res> {
    if (this.#closed) return Promise.resolve(INTERRUPTED);
    const id = ch.meta.id;
    if (!ch.config) return Promise.resolve(this.#record(id, unavailable(ch)));
    const q: Queue = this.#queues.get(id) ?? { active: new Map(), waiting: [] };
    this.#queues.set(id, q);
    return new Promise((resolve, reject) => {
      const finish = (r: Res) => {
        try {
          if (r !== REVOKED && this.#queues.get(id) === q &&
            (ch.meta.type !== "telegram" || ch.meta.updatedAt === this.store.getView(id)?.updatedAt)) this.#record(id, r);
          resolve(r);
        } catch (e) { reject(e); }
      };
      if (q.waiting.length >= 32) {
        if (!keys.length) return finish(INTERRUPTED);
        q.waiting.shift()!.finish(INTERRUPTED);
      }
      q.waiting.push({ keys, run, finish, reject });
      this.#drain(id, q);
    });
  }
  #drain(id: string, q: Queue) {
    if (this.#queues.get(id) !== q) return;
    while (q.active.size < 2 && q.waiting.length) {
      const job = q.waiting.shift()!;
      const c = new AbortController();
      q.active.set(c, job);
      void job.run(c.signal).then(job.finish, job.reject).finally(() => {
        q.active.delete(c);
        this.#drain(id, q);
      });
    }
    if (!q.active.size) this.#queues.delete(id);
  }
  #reserve(id: string, keys: string[]) {
    const q = this.#queues.get(id);
    if (q && [...q.active.values(), ...q.waiting].some((j) => j.keys.some((k) => keys.includes(k)))) return false;
    const now = this.#now();
    if (this.#recent.hasAny(keys, now, true)) return false;
    this.#recent.record(keys, now);
    return true;
  }
  async #deliver(original: ChannelMeta, a: PushChannelAlert, modes: readonly P.PushChannelTriggerMode[], sig: AbortSignal, permit: PushPermit): Promise<Res> {
    const { id } = original;
    const active = () => !sig.aborted && this.#canDispatch(a);
    if (a.authorize && !await a.authorize()) return REVOKED;
    const ch = this.store.getResolvedChannel(id);
    if (!ch || !active() || !subscribed(ch, a.category, modes)) return INTERRUPTED;
    if (!ch.config) return unavailable(ch);
    const previewAllowed = ch.config.type !== "telegram" || ch.config.contentPreview === "none" || !this.#opts.allowTelegramPreview ||
      await this.#opts.allowTelegramPreview(a.destination);
    const input = previewAllowed ? a : { ...a, privateContext: true };
    const proj = this.#project(ch.config, input);
    const req = makeReq(ch.config, proj, this.#now());
    const sentTo = ch.config;
    const authorize = async () => {
      if (a.authorize && !await a.authorize()) return false;
      if (sentTo.type === "telegram" && proj.contentPreview !== "none" && this.#opts.allowTelegramPreview
        && !await this.#opts.allowTelegramPreview(a.destination)) return false;
      const cur = this.store.getResolvedChannel(id);
      return active() && !!cur?.config && cur.meta.updatedAt === original.updatedAt
        && subscribed(cur, a.category, modes) && isDeepStrictEqual(targetKey(cur.config), targetKey(sentTo))
        && isDeepStrictEqual(this.#project(cur.config, input), proj);
    };
    if (original.updatedAt !== ch.meta.updatedAt && (ch.config.type === "telegram" || permit.singleUse)) return REVOKED;
    const first = await this.#attempt(ch.config, req, sig, permit, authorize);
    if (ch.config.type === "telegram" || permit.consumed || !isRetryable(first) || !active()) return first;
    const ms = this.#opts.retryDelayMs ?? 1_000;
    if (ms > 0) {
      try { await delay(ms, undefined, { signal: sig }); }
      catch (e) { if (!sig.aborted) throw e; }
    }
    if ((a.authorize && !await a.authorize()) || !active()) return first;
    const cur = this.store.getResolvedChannel(id);
    if (!cur?.config || !subscribed(cur, a.category, modes) || !isDeepStrictEqual(targetKey(cur.config), targetKey(ch.config)) ||
        !isDeepStrictEqual(this.#project(cur.config, a), proj)) return first;
    return this.#attempt(cur.config, req, sig, permit, authorize);
  }
  async dispatchAlert(a: PushChannelAlert, opts: { triggerModes: readonly P.PushChannelTriggerMode[]; telegramOnly?: boolean }) {
    if (!this.#canDispatch(a) || !P.ApnsPushCategorySchema.safeParse(a.category).success) return [];
    await this.ready;
    if (!this.#canDispatch(a)) return [];
    const jobs: Promise<{ channelId: string } & Res>[] = [];
    for (const ch of this.store.listResolvedEnabledChannels()) {
      if (!subscribed(ch, a.category, opts.triggerModes) || (opts.telegramOnly && ch.meta.type !== "telegram")) continue;
      if (ch.meta.type === "telegram" && a.createdAt < ch.meta.boundAt) continue;
      const id = ch.meta.id;
      const keys = a.dedupeKey && a.dedupeKey !== a.eventId ? [`${id}\0${a.eventId}`, `${id}\0${a.dedupeKey}`] : [`${id}\0${a.eventId}`];
      if (!this.#reserve(id, keys)) continue;
      const target = (ch.meta.type === "telegram" ? "telegram:" : "channel:") + id;
      const p = this.#opts.privacy, dst = a.destination;
      const privateContext = a.privateContext || p.mentionsHealth(a.title, a.subtitle, a.summary)
        || (dst?.kind === "topic" && p.isTopicPrivate(dst.topicId)) || (dst?.kind === "task" && p.isTicketPrivate(dst.ticketId));
      const permit = new PushPermit({ ...a, privateContext }, target, this.#now, this.#opts.authorizeQuiet, this.#opts.redact);
      if (!permit.stillRegistered(ch.meta.updatedAt) || (this.#opts.authorizeQuiet && !await permit.check())) continue;
      if (ch.meta.type === "telegram") {
        try { if (!this.store.telegramReceipts.reserve(keys, this.#now(), TTL)) continue; }
        catch {
          console.warn("Could not reserve Telegram delivery. Skipping this notification.");
          jobs.push(Promise.resolve({ channelId: id, ...REVOKED }));
          continue;
        }
      }
      jobs.push(this.#enqueue(ch, keys, (s) => this.#deliver(ch.meta, a, opts.triggerModes, s, permit)).then((r) => ({ channelId: id, ...r })));
    }
    return Promise.all(jobs);
  }
  #test(cfg: P.PushChannelConfig, sig: AbortSignal, permit: PushPermit, authorize?: PushAuthorization) {
    const now = this.#now();
    return this.#attempt(cfg, makeReq(cfg, this.#project(cfg, { eventId: randomUUID(), category: "assistant_alert", createdAt: now, title: "Kulo 测试通知", summary: "这是一条推送通道测试消息。" }), now), sig, permit, authorize);
  }
  async sendTest(id: string, telegramRevision?: number): Promise<Res> {
    await this.ready;
    const ch = this.store.getResolvedChannel(id);
    if (!ch) fail(404, "push_channel_not_found", "推送通道不存在。");
    if (telegramRevision !== undefined) this.store.requireTelegram({ id, updatedAt: telegramRevision });
    else if (ch.meta.type === "telegram") throw badType();
    const permit = this.#testPermit((ch.meta.type === "telegram" ? "telegram:" : "channel:") + id);
    if (this.#opts.authorizeQuiet && !await permit.check()) return REVOKED;
    return P.PushChannelTestResponseSchema.parse(await this.#enqueue(ch, [], async (sig) => {
      const cur = this.store.getResolvedChannel(id);
      if (cur?.config?.type === "telegram") {
        const current = async () => !this.#closed && !this.#opts.isHandoverBarrierActive() &&
          this.store.getView(id)?.updatedAt === telegramRevision && Boolean(this.store.getResolvedChannel(id)?.config);
        if (!await current()) return REVOKED;
        const req = buildTelegramRequest(cur.config, { category: "assistant_alert", timestamp: this.#now(), contentPreview: "none",
          title: "Kulo", body: "测试通知 · " + randomUUID().slice(0, 8), genericBody: "你有一条新通知。" });
        return this.#attempt(cur.config, req, sig, permit, current);
      }
      if (!cur?.config) return unavailable(cur);
      const current = async () => {
        const latest = this.store.getResolvedChannel(id);
        return latest?.meta.updatedAt === ch.meta.updatedAt && isDeepStrictEqual(latest.config, ch.config);
      };
      return await current() ? this.#test(cur.config, sig, permit, current) : REVOKED;
    }));
  }
  async sendTestPreview(input: P.PushChannelCreateRequest): Promise<Res> {
    const data = parseOr(P.PushChannelCreateRequestSchema, input, () => new PushChannelStoreError(400, "invalid_push_channel", "推送通道参数无效。"));
    if (this.#closed) return P.PushChannelTestResponseSchema.parse(INTERRUPTED);
    const permit = this.#testPermit("channel:preview");
    if (this.#opts.authorizeQuiet && !await permit.check()) return REVOKED;
    const cfg = data.type === "webhook" ? { ...data, signingSecret: secret() } : data;
    const c = new AbortController();
    this.#previews.add(c);
    try { return P.PushChannelTestResponseSchema.parse(await this.#test(cfg, c.signal, permit)); }
    finally { this.#previews.delete(c); }
  }
}
