import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  BarkPushChannelConfigSchema, PushChannelConfigSchema, PushChannelCreateRequestSchema,
  PushChannelTypeSchema, PushChannelUpdateRequestSchema, PushChannelViewSchema,
  type BarkPushChannelConfig, type NtfyPushChannelConfig, type PushChannelConfig,
  type PushChannelCreateRequest, type PushChannelTestResponse, type PushChannelUpdateRequest,
  type PushChannelView, type WebhookPushChannelConfig,
} from "@kulo/protocol";
import type { ConnectionVaultErrorCode } from "./connection-vault-errors.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { secret } from "./device-helpers.js";
import { bumpAt, readPushJson, requireReadyVault, vaultUnavailableError, writePushJson, type PushVault } from "./push-vault-store.js";

export type PushChannelFailureCode = Extract<PushChannelTestResponse, { ok: false }>["code"];
export type PushChannelRuntimeState = Pick<PushChannelView, "lastSuccessAt" | "lastErrorAt" | "lastErrorCode">;
export interface PushChannelsStoreOptions {
  stateDir: string;
  connectionManager: { readonly localVault?: PushVault; rememberSecrets(values: readonly string[]): void };
  onPersist?: (change: { vaultChanged: boolean }) => void;
  now?: () => number;
}

const stateKeys = { lastSuccessAt: true, lastErrorAt: true, lastErrorCode: true } as const;
const [barkView, ntfyView, webhookView] = PushChannelViewSchema.options;
const stateSchema = barkView.pick(stateKeys);
const viewOnly = { ...stateKeys, ready: true } as const;
const metaSchemas = {
  bark: barkView.omit(viewOnly).required({ updatedAt: true }),
  ntfy: ntfyView.omit(viewOnly).required({ updatedAt: true }),
  webhook: webhookView.omit(viewOnly).required({ updatedAt: true }),
};
export type StoredPushChannelMeta = ReturnType<(typeof metaSchemas)[keyof typeof metaSchemas]["parse"]>;
export interface ResolvedPushChannel {
  meta: StoredPushChannelMeta; config?: PushChannelConfig; unavailableCode?: "vault_unavailable" | "invalid_target";
}
export interface PushChannelCreateResult { channel: PushChannelView; signingSecret?: string }
export interface PushChannelRotateSecretResult { channel: PushChannelView; signingSecret: string }
export class PushChannelStoreError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "PushChannelStoreError"; }
}

type Fields = Record<string, string>;
type Policy = Pick<PushChannelConfig, "name" | "enabled" | "triggerMode" | "contentPreview" | "categories">;
type Material =
  | (Omit<BarkPushChannelConfig, keyof Policy | "deviceKey"> & { deviceKey?: string })
  | Omit<NtfyPushChannelConfig, keyof Policy>
  | Omit<WebhookPushChannelConfig, keyof Policy>;
type TargetPatch = Extract<PushChannelUpdateRequest, { type: Material["type"] }>;
type VaultChange = { vault: PushVault; before?: Fields; target?: Material };

const MAX_CHANNELS = 32;
const optBarkKey = BarkPushChannelConfigSchema.partial({ deviceKey: true });
function fail(s: number, c: string, m: string): never { throw new PushChannelStoreError(s, c, m); }
const badInput = () => new PushChannelStoreError(400, "invalid_push_channel", "The push channel configuration is invalid.");
const badType = () => new PushChannelStoreError(400, "push_channel_type_mismatch", "The push channel type does not match.");
const badDisk = () => new PushChannelStoreError(500, "push_channels_state_invalid", "The stored push channels could not be verified.");
const vRef = (id: string) => `push-channel:${id}`;
const writeDoc = (file: string, channels: unknown) => writePushJson(file, { version: 1, channels });

function readDoc(file: string): unknown {
  const doc = readPushJson(file, badDisk);
  if (doc === undefined) return undefined;
  if (!isRecord(doc) || doc.version !== 1 || !Object.hasOwn(doc, "channels") || Object.keys(doc).length !== 2) throw badDisk();
  return doc.channels;
}

function readMeta(file: string) {
  const rows = readDoc(file), out = new Map<string, StoredPushChannelMeta>();
  if (rows === undefined) return out;
  if (!Array.isArray(rows) || rows.length > MAX_CHANNELS) throw badDisk();
  for (const row of rows) {
    const t = PushChannelTypeSchema.safeParse(isRecord(row) ? row.type : undefined);
    const m = t.success ? metaSchemas[t.data].safeParse(row) : undefined;
    if (!m?.success || !/^[A-Za-z0-9_-]{1,128}$/.test(m.data.id) || out.has(m.data.id)) throw badDisk();
    out.set(m.data.id, m.data);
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

function buildMeta(id: string, updatedAt: number, settings: Policy, t: Material): StoredPushChannelMeta {
  const base = { ...settings, id, updatedAt, endpointSummary: t.type === "webhook" ? new URL(t.url).origin : t.serverOrigin };
  if (t.type === "bark") return { ...base, type: "bark", hasDeviceKey: Boolean(t.deviceKey), hasBarkEncryptKey: Boolean(t.barkEncryptKey) };
  if (t.type === "ntfy") return { ...base, type: "ntfy", authType: t.auth?.type ?? "none" };
  return { ...base, type: "webhook", hasSigningSecret: Boolean(t.signingSecret), hasAuthHeader: Boolean(t.authHeader) };
}

function pack(t: Material): Fields | undefined {
  if (t.type === "bark") {
    return !t.deviceKey && !t.barkEncryptKey ? undefined : compact({
      endpointUrlSecret: t.deviceKey ? `${t.serverOrigin}/${t.deviceKey}` : undefined,
      deviceKeySecret: t.deviceKey, barkEncryptKeySecret: t.barkEncryptKey,
    });
  }
  if (t.type === "ntfy") {
    return compact({
      endpointUrlSecret: `${t.serverOrigin}/${t.topic}`,
      tokenSecret: t.auth?.type === "bearer" ? t.auth.token : undefined,
      basicUser: t.auth?.type === "basic" ? t.auth.username : undefined,
      basicPasswordSecret: t.auth?.type === "basic" ? t.auth.password : undefined,
    });
  }
  return compact({ endpointUrlSecret: t.url, signingSecret: t.signingSecret, authHeaderSecret: t.authHeader });
}

function unpack(meta: StoredPushChannelMeta, f?: Fields): Material | undefined {
  let t: Material;
  if (meta.type === "bark") {
    t = { type: "bark", serverOrigin: meta.endpointSummary, deviceKey: f?.deviceKeySecret, barkEncryptKey: f?.barkEncryptKeySecret };
  } else if (meta.type === "ntfy") {
    if (!f?.endpointUrlSecret || !URL.canParse(f.endpointUrlSecret)) return undefined;
    const u = new URL(f.endpointUrlSecret);
    t = { type: "ntfy", serverOrigin: u.origin, topic: u.pathname.slice(1) };
    if (meta.authType === "bearer" && f.tokenSecret) t.auth = { type: "bearer", token: f.tokenSecret };
    if (meta.authType === "basic" && f.basicUser && f.basicPasswordSecret) t.auth = { type: "basic", username: f.basicUser, password: f.basicPasswordSecret };
  } else {
    if (!f?.signingSecret || !f.endpointUrlSecret || !URL.canParse(f.endpointUrlSecret)) return undefined;
    t = { type: "webhook", url: f.endpointUrlSecret, signingSecret: f.signingSecret, authHeader: f.authHeaderSecret };
  }
  const s = mergePolicy(meta), stored = f && Object.keys(f).length ? f : undefined;
  return (t.type === "bark" ? optBarkKey : PushChannelConfigSchema).safeParse({ ...s, ...t }).success &&
    isDeepStrictEqual(pack(t), stored) && isDeepStrictEqual(buildMeta(meta.id, meta.updatedAt, s, t), meta) ? t : undefined;
}

function redactionValues(t: Material): string[] {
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

function patchTarget(cur: Material, p: TargetPatch): Material {
  if (p.type === "bark" && cur.type === "bark") {
    const serverOrigin = p.serverOrigin ?? cur.serverOrigin, deviceKey = p.deviceKey ?? (serverOrigin === cur.serverOrigin ? cur.deviceKey : undefined);
    return { type: "bark", serverOrigin, deviceKey, barkEncryptKey: nextCred(p.barkEncryptKey, cur.barkEncryptKey, cur.serverOrigin === serverOrigin && cur.deviceKey === deviceKey) };
  }
  if (p.type === "ntfy" && cur.type === "ntfy") {
    const serverOrigin = p.serverOrigin ?? cur.serverOrigin, topic = p.topic ?? cur.topic;
    return { type: "ntfy", serverOrigin, topic, auth: nextCred(p.auth, cur.auth, serverOrigin === cur.serverOrigin && topic === cur.topic) };
  }
  if (p.type === "webhook" && cur.type === "webhook") {
    const url = p.url ?? cur.url;
    return { type: "webhook", url, signingSecret: cur.signingSecret, authHeader: nextCred(p.authHeader, cur.authHeader, url === cur.url) };
  }
  throw badType();
}

export class PushChannelsStore {
  readonly ready: Promise<void>;
  readonly #file: string;
  readonly #cache: string;
  readonly #q = new SerialQueue();
  #loaded = false;
  #channels = new Map<string, StoredPushChannelMeta>();
  #states = new Map<string, PushChannelRuntimeState>();
  #materials = new Map<string, Material>();
  #vErr: ConnectionVaultErrorCode | undefined = "connection_vault_unavailable";

  constructor(private readonly options: PushChannelsStoreOptions) {
    this.#file = path.join(options.stateDir, "push-channels.json");
    this.#cache = path.join(options.stateDir, "cache", "push-runtime-state.json");
    this.ready = this.reloadFromDisk();
  }

  get vaultAvailable() { return this.#vErr === undefined; }
  get vaultError() { return this.#vErr; }

  #require(id: string) {
    if (!this.#loaded) throw badDisk();
    return this.#channels.get(id) ?? fail(404, "push_channel_not_found", "The push channel does not exist.");
  }

  async #vaultCall<T>(op: () => Promise<T>): Promise<T> {
    try { return await op(); }
    catch (err) {
      this.#materials.clear();
      const { code, error } = vaultUnavailableError(PushChannelStoreError, err);
      this.#vErr = code; throw error;
    }
  }

  async #openVault(): Promise<PushVault> {
    const v = await this.#vaultCall(() => requireReadyVault(this.options.connectionManager.localVault));
    if (!this.vaultAvailable) {
      const mats = new Map<string, Material>();
      for (const m of this.#channels.values()) {
        const t = unpack(m, await this.#vaultCall(() => v.get(vRef(m.id))));
        if (t) { this.options.connectionManager.rememberSecrets(redactionValues(t)); mats.set(m.id, t); }
      }
      this.#materials = mats; this.#vErr = undefined;
    }
    return v;
  }

  async #openForId(id: string) {
    const vault = await this.#openVault();
    return { vault, before: await this.#vaultCall(() => vault.get(vRef(id))) };
  }

  reloadFromDisk(): Promise<void> {
    return this.#q.run(async () => {
      this.#loaded = false; this.#channels.clear(); this.#states.clear(); this.#materials.clear();
      this.#vErr = "connection_vault_unavailable";
      const channels = readMeta(this.#file), cache = readDoc(this.#cache);
      if (cache !== undefined && !isRecord(cache)) throw badDisk();
      const states = new Map<string, PushChannelRuntimeState>();
      let pruned = false;
      for (const [id, raw] of Object.entries(cache ?? {})) {
        const st = stateSchema.safeParse(raw);
        if (!st.success) throw badDisk();
        if (channels.has(id)) states.set(id, st.data); else pruned = true;
      }
      if (pruned) writeDoc(this.#cache, Object.fromEntries(states));
      this.#states = states; this.#channels = channels; this.#loaded = true;
      try { await this.#openVault(); }
      catch (err) { if (!(err instanceof PushChannelStoreError) || err.status !== 503) throw err; }
    });
  }

  getChannelState(id: string): PushChannelRuntimeState { return { ...this.#states.get(id) }; }
  updateChannelState(id: string, patch: PushChannelRuntimeState): void {
    if (!this.#channels.has(id)) return;
    const p = stateSchema.safeParse({ ...this.#states.get(id), ...patch });
    if (!p.success) throw badInput();
    const next = compact(p.data);
    if (isDeepStrictEqual(this.getChannelState(id), next)) return;
    const states = new Map(this.#states).set(id, next);
    writeDoc(this.#cache, Object.fromEntries(states));
    this.#states = states;
  }

  #readyTarget(id: string) {
    const t = this.#materials.get(id);
    return this.vaultAvailable && t && (t.type !== "bark" || t.deviceKey) ? t : undefined;
  }
  getResolvedChannel(id: string): ResolvedPushChannel | undefined {
    const stored = this.#channels.get(id);
    if (!stored) return undefined;
    const meta = structuredClone(stored), t = this.#readyTarget(id);
    return t ? { meta, config: PushChannelConfigSchema.parse({ ...t, ...mergePolicy(meta) }) }
      : { meta, unavailableCode: this.vaultAvailable ? "invalid_target" : "vault_unavailable" };
  }
  listResolvedEnabledChannels(): ResolvedPushChannel[] {
    return [...this.#channels.values()].filter((m) => m.enabled).map((m) => this.getResolvedChannel(m.id)!);
  }
  getView(id: string): PushChannelView | undefined {
    const m = this.#channels.get(id);
    return m && PushChannelViewSchema.parse({ ...m, ready: Boolean(this.#readyTarget(id)), ...this.getChannelState(id) });
  }
  listViews(): PushChannelView[] { return [...this.#channels.keys()].map((id) => this.getView(id)!); }

  #writeMeta(id: string, meta?: StoredPushChannelMeta) {
    const next = new Map(this.#channels);
    if (meta) next.set(id, meta); else next.delete(id);
    const prune = !meta && this.#states.has(id);
    if (prune) { const st = new Map(this.#states); st.delete(id); writeDoc(this.#cache, Object.fromEntries(st)); }
    try { writeDoc(this.#file, [...next.values()]); }
    catch (err) { if (prune) writeDoc(this.#cache, Object.fromEntries(this.#states)); throw err; }
    this.#channels = next;
    if (prune) this.#states.delete(id);
  }

  async #save(id: string, meta?: StoredPushChannelMeta, ch?: VaultChange) {
    const ref = vRef(id), before = ch?.before, after = ch?.target && pack(ch.target);
    const vaultChanged = Boolean(ch) && !isDeepStrictEqual(before, after);
    const prev = this.#channels.get(id);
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
    catch (err) { if (ch && vaultChanged) await writeV(ch.vault, before); throw err; }
    if (ch?.target) this.#materials.set(id, ch.target); else if (!meta) this.#materials.delete(id);
    this.options.onPersist?.({ vaultChanged });
  }

  createChannel(req: PushChannelCreateRequest): Promise<PushChannelCreateResult> {
    return this.#q.run(async () => {
      if (!this.#loaded) throw badDisk();
      const p = PushChannelCreateRequestSchema.safeParse(req);
      if (!p.success) throw badInput();
      if (this.#channels.size >= MAX_CHANNELS) fail(400, "push_channels_limit_reached", "At most 32 push channels can be configured.");
      const id = randomUUID(), { vault, before } = await this.#openForId(id);
      const t: Material = p.data.type === "webhook" ? { ...p.data, signingSecret: secret() } : p.data;
      await this.#save(id, buildMeta(id, 0, mergePolicy(p.data), t), { vault, before, target: t });
      const channel = this.getView(id)!;
      return t.type === "webhook" ? { channel, signingSecret: t.signingSecret } : { channel };
    });
  }

  updateChannel(id: string, req: PushChannelUpdateRequest): Promise<PushChannelView> {
    return this.#q.run(async () => {
      const meta = this.#require(id), p = PushChannelUpdateRequestSchema.safeParse(req);
      if (!p.success) throw badInput();
      const patch = p.data, s = mergePolicy(meta, patch);
      if ("type" in patch && patch.type !== meta.type) throw badType();
      if ("type" in patch && Object.entries(patch).some(([k, v]) => k !== "type" && v !== undefined && !Object.hasOwn(s, k))) {
        const { vault, before } = await this.#openForId(id), cur = unpack(meta, before);
        if (!cur) { this.#materials.delete(id); throw badInput(); }
        this.#materials.set(id, cur);
        const target = patchTarget(cur, patch);
        await this.#save(id, buildMeta(id, meta.updatedAt, s, target), { vault, before, target });
      } else await this.#save(id, { ...meta, ...s });
      return this.getView(id)!;
    });
  }

  deleteChannel(id: string): Promise<void> {
    return this.#q.run(async () => { this.#require(id); await this.#save(id, undefined, await this.#openForId(id)); });
  }

  rotateWebhookSecret(id: string): Promise<PushChannelRotateSecretResult> {
    return this.#q.run(async () => {
      const meta = this.#require(id);
      if (meta.type !== "webhook") throw badType();
      const { vault, before } = await this.#openForId(id), signingSecret = secret(), next = { ...meta, hasSigningSecret: true };
      const target = before && unpack(next, { ...before, signingSecret });
      if (!target) { this.#materials.delete(id); throw badInput(); }
      await this.#save(id, next, { vault, before, target });
      return { channel: this.getView(id)!, signingSecret };
    });
  }
}
