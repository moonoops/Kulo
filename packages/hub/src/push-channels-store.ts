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
import { ConnectionVaultError, type ConnectionVaultErrorCode } from "./connection-vault-errors.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { secret } from "./device-helpers.js";
import { readPushJson, resolveVaultErrorCode, vaultUnavailableError, writePushJson, type PushVault } from "./push-vault-store.js";

export type PushChannelFailureCode = Extract<PushChannelTestResponse, { ok: false }>["code"];
export type PushChannelRuntimeState = Pick<PushChannelView, "lastSuccessAt" | "lastErrorAt" | "lastErrorCode">;
type Fields = Record<string, string>;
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

const MAX_CHANNELS = 32;
function fail(status: number, code: string, msg: string): never { throw new PushChannelStoreError(status, code, msg); }
const invalid = () => new PushChannelStoreError(400, "invalid_push_channel", "The push channel configuration is invalid.");
const mismatch = () => new PushChannelStoreError(400, "push_channel_type_mismatch", "The push channel type does not match.");
const invalidDisk = () => new PushChannelStoreError(500, "push_channels_state_invalid", "The stored push channels could not be verified.");
const vaultRef = (id: string) => `push-channel:${id}`;

type Policy = Pick<PushChannelConfig, "name" | "enabled" | "triggerMode" | "contentPreview" | "categories">;
type Material =
  | (Omit<BarkPushChannelConfig, keyof Policy | "deviceKey"> & { deviceKey?: string })
  | Omit<NtfyPushChannelConfig, keyof Policy>
  | Omit<WebhookPushChannelConfig, keyof Policy>;
type TargetPatch = Extract<PushChannelUpdateRequest, { type: Material["type"] }>;
type VaultChange = { vault: PushVault; before?: Fields; target?: Material };
const optionalBarkKey = BarkPushChannelConfigSchema.partial({ deviceKey: true });

function readDoc(file: string): unknown {
  const doc = readPushJson(file, invalidDisk);
  if (doc === undefined) return undefined;
  if (!isRecord(doc) || doc.version !== 1 || !Object.hasOwn(doc, "channels") || Object.keys(doc).length !== 2) throw invalidDisk();
  return doc.channels;
}
const writeDoc = (file: string, channels: unknown) => writePushJson(file, { version: 1, channels });

function readMeta(file: string): Map<string, StoredPushChannelMeta> {
  const rows = readDoc(file), out = new Map<string, StoredPushChannelMeta>();
  if (rows === undefined) return out;
  if (!Array.isArray(rows) || rows.length > MAX_CHANNELS) throw invalidDisk();
  for (const row of rows) {
    const t = PushChannelTypeSchema.safeParse(isRecord(row) ? row.type : undefined);
    if (!t.success) throw invalidDisk();
    const m = metaSchemas[t.data].safeParse(row);
    if (!m.success || !/^[A-Za-z0-9_-]{1,128}$/.test(m.data.id) || out.has(m.data.id)) throw invalidDisk();
    out.set(m.data.id, m.data);
  }
  return out;
}

const mergePolicy = (cur: Policy, patch: Partial<Policy> = {}): Policy => ({
  name: patch.name ?? cur.name, enabled: patch.enabled ?? cur.enabled, triggerMode: patch.triggerMode ?? cur.triggerMode,
  contentPreview: patch.contentPreview === undefined ? cur.contentPreview : patch.contentPreview,
  categories: patch.categories === undefined ? cur.categories : patch.categories,
});

function buildMeta(id: string, updatedAt: number, settings: Policy, target: Material): StoredPushChannelMeta {
  const base = { ...settings, id, updatedAt, endpointSummary: target.type === "webhook" ? new URL(target.url).origin : target.serverOrigin };
  if (target.type === "bark") return { ...base, type: "bark", hasDeviceKey: Boolean(target.deviceKey), hasBarkEncryptKey: Boolean(target.barkEncryptKey) };
  if (target.type === "ntfy") return { ...base, type: "ntfy", authType: target.auth?.type ?? "none" };
  return { ...base, type: "webhook", hasSigningSecret: Boolean(target.signingSecret), hasAuthHeader: Boolean(target.authHeader) };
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

function unpack(meta: StoredPushChannelMeta, fields?: Fields): Material | undefined {
  let target: Material;
  if (meta.type === "bark") {
    target = { type: "bark", serverOrigin: meta.endpointSummary, deviceKey: fields?.deviceKeySecret, barkEncryptKey: fields?.barkEncryptKeySecret };
  } else if (meta.type === "ntfy") {
    if (!fields?.endpointUrlSecret || !URL.canParse(fields.endpointUrlSecret)) return undefined;
    const u = new URL(fields.endpointUrlSecret);
    target = { type: "ntfy", serverOrigin: u.origin, topic: u.pathname.slice(1) };
    if (meta.authType === "bearer" && fields.tokenSecret) target.auth = { type: "bearer", token: fields.tokenSecret };
    if (meta.authType === "basic" && fields.basicUser && fields.basicPasswordSecret) {
      target.auth = { type: "basic", username: fields.basicUser, password: fields.basicPasswordSecret };
    }
  } else {
    if (!fields?.signingSecret || !fields.endpointUrlSecret || !URL.canParse(fields.endpointUrlSecret)) return undefined;
    target = { type: "webhook", url: fields.endpointUrlSecret, signingSecret: fields.signingSecret, authHeader: fields.authHeaderSecret };
  }
  const settings = mergePolicy(meta), stored = fields && Object.keys(fields).length ? fields : undefined;
  return (target.type === "bark" ? optionalBarkKey : PushChannelConfigSchema).safeParse({ ...settings, ...target }).success &&
    isDeepStrictEqual(pack(target), stored) && isDeepStrictEqual(buildMeta(meta.id, meta.updatedAt, settings, target), meta)
    ? target : undefined;
}

function redactionValues(t: Material): string[] {
  if (t.type === "bark") return [t.deviceKey, t.barkEncryptKey].filter((v): v is string => Boolean(v));
  if (t.type === "ntfy") {
    if (!t.auth) return [];
    if (t.auth.type === "bearer") return [t.auth.token];
    const creds = `${t.auth.username}:${t.auth.password}`;
    return [t.auth.password, creds, `Basic ${Buffer.from(creds).toString("base64")}`];
  }
  const u = new URL(t.url);
  return [t.signingSecret, t.authHeader, (u.pathname !== "/" || u.search) ? t.url : undefined].filter((v): v is string => Boolean(v));
}

const nextCred = <T>(patch: T | null | undefined, prev: T | undefined, same: boolean) =>
  patch === undefined ? (same ? prev : undefined) : (patch ?? undefined);

function patchTarget(cur: Material, patch: TargetPatch): Material {
  if (patch.type === "bark" && cur.type === "bark") {
    const serverOrigin = patch.serverOrigin ?? cur.serverOrigin;
    const deviceKey = patch.deviceKey ?? (serverOrigin === cur.serverOrigin ? cur.deviceKey : undefined);
    return { type: "bark", serverOrigin, deviceKey, barkEncryptKey: nextCred(patch.barkEncryptKey, cur.barkEncryptKey, cur.serverOrigin === serverOrigin && cur.deviceKey === deviceKey) };
  }
  if (patch.type === "ntfy" && cur.type === "ntfy") {
    const serverOrigin = patch.serverOrigin ?? cur.serverOrigin, topic = patch.topic ?? cur.topic;
    return { type: "ntfy", serverOrigin, topic, auth: nextCred(patch.auth, cur.auth, serverOrigin === cur.serverOrigin && topic === cur.topic) };
  }
  if (patch.type === "webhook" && cur.type === "webhook") {
    const url = patch.url ?? cur.url;
    return { type: "webhook", url, signingSecret: cur.signingSecret, authHeader: nextCred(patch.authHeader, cur.authHeader, url === cur.url) };
  }
  throw mismatch();
}

export class PushChannelsStore {
  readonly ready: Promise<void>;
  readonly #file: string;
  readonly #cache: string;
  readonly #queue = new SerialQueue();
  #loaded = false;
  #channels = new Map<string, StoredPushChannelMeta>();
  #states = new Map<string, PushChannelRuntimeState>();
  #materials = new Map<string, Material>();
  #vaultError: ConnectionVaultErrorCode | undefined = "connection_vault_unavailable";

  constructor(private readonly options: PushChannelsStoreOptions) {
    this.#file = path.join(options.stateDir, "push-channels.json");
    this.#cache = path.join(options.stateDir, "cache", "push-runtime-state.json");
    this.ready = this.reloadFromDisk();
  }

  get vaultAvailable(): boolean { return this.#vaultError === undefined; }
  get vaultError(): ConnectionVaultErrorCode | undefined { return this.#vaultError; }

  #require(id: string): StoredPushChannelMeta {
    if (!this.#loaded) throw invalidDisk();
    return this.#channels.get(id) ?? fail(404, "push_channel_not_found", "The push channel does not exist.");
  }

  async #vaultCall<T>(op: () => Promise<T>): Promise<T> {
    try { return await op(); }
    catch (err) {
      this.#materials.clear();
      const { code, error } = vaultUnavailableError(PushChannelStoreError, err);
      this.#vaultError = code;
      throw error;
    }
  }

  async #openVault(): Promise<PushVault> {
    const vault = await this.#vaultCall(async () => {
      const local = this.options.connectionManager.localVault;
      if (!local) throw new ConnectionVaultError("connection_vault_unavailable");
      const st = await local.ready();
      if (!st.available) throw new ConnectionVaultError(resolveVaultErrorCode(st.error));
      return local;
    });
    if (!this.vaultAvailable) {
      const materials = new Map<string, Material>();
      for (const meta of this.#channels.values()) {
        const target = unpack(meta, await this.#vaultCall(() => vault.get(vaultRef(meta.id))));
        if (target) { this.options.connectionManager.rememberSecrets(redactionValues(target)); materials.set(meta.id, target); }
      }
      this.#materials = materials; this.#vaultError = undefined;
    }
    return vault;
  }

  async #openForId(id: string) {
    const vault = await this.#openVault();
    return { vault, before: await this.#vaultCall(() => vault.get(vaultRef(id))) };
  }

  reloadFromDisk(): Promise<void> {
    return this.#queue.run(async () => {
      this.#loaded = false; this.#channels.clear(); this.#states.clear(); this.#materials.clear();
      this.#vaultError = "connection_vault_unavailable";
      const channels = readMeta(this.#file), cache = readDoc(this.#cache);
      if (cache !== undefined && !isRecord(cache)) throw invalidDisk();
      const states = new Map<string, PushChannelRuntimeState>();
      let pruned = false;
      for (const [id, raw] of Object.entries(cache ?? {})) {
        const st = stateSchema.safeParse(raw);
        if (!st.success) throw invalidDisk();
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
    if (!p.success) throw invalid();
    const next = compact(p.data);
    if (isDeepStrictEqual(this.getChannelState(id), next)) return;
    const states = new Map(this.#states).set(id, next);
    writeDoc(this.#cache, Object.fromEntries(states));
    this.#states = states;
  }

  #readyTarget(id: string): Material | undefined {
    const t = this.#materials.get(id);
    return this.vaultAvailable && t && (t.type !== "bark" || t.deviceKey) ? t : undefined;
  }
  getResolvedChannel(id: string): ResolvedPushChannel | undefined {
    const stored = this.#channels.get(id);
    if (!stored) return undefined;
    const meta = structuredClone(stored), target = this.#readyTarget(id);
    return target
      ? { meta, config: PushChannelConfigSchema.parse({ ...target, ...mergePolicy(meta) }) }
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

  #writeMeta(id: string, meta?: StoredPushChannelMeta): void {
    const next = new Map(this.#channels);
    if (meta) next.set(id, meta); else next.delete(id);
    const prune = !meta && this.#states.has(id);
    if (prune) { const st = new Map(this.#states); st.delete(id); writeDoc(this.#cache, Object.fromEntries(st)); }
    try { writeDoc(this.#file, [...next.values()]); }
    catch (err) { if (prune) writeDoc(this.#cache, Object.fromEntries(this.#states)); throw err; }
    this.#channels = next;
    if (prune) this.#states.delete(id);
  }

  async #save(id: string, meta?: StoredPushChannelMeta, change?: VaultChange): Promise<void> {
    const ref = vaultRef(id), before = change?.before, after = change?.target && pack(change.target);
    const vaultChanged = Boolean(change) && !isDeepStrictEqual(before, after);
    const prev = this.#channels.get(id);
    if (!vaultChanged && isDeepStrictEqual(meta, prev)) return;
    if (meta) {
      const updatedAt = Math.max((this.options.now ?? Date.now)(), (prev?.updatedAt ?? -1) + 1);
      if (!Number.isSafeInteger(updatedAt)) throw invalidDisk();
      meta = { ...meta, updatedAt };
    }
    const writeV = (v: PushVault, f?: Fields) => this.#vaultCall(() => (f ? v.set(ref, f) : v.delete(ref)));
    if (change?.target) this.options.connectionManager.rememberSecrets(redactionValues(change.target));
    if (change && vaultChanged) await writeV(change.vault, after);
    try { this.#writeMeta(id, meta); }
    catch (err) { if (change && vaultChanged) await writeV(change.vault, before); throw err; }
    if (change?.target) this.#materials.set(id, change.target); else if (!meta) this.#materials.delete(id);
    this.options.onPersist?.({ vaultChanged });
  }

  createChannel(request: PushChannelCreateRequest): Promise<PushChannelCreateResult> {
    return this.#queue.run(async () => {
      if (!this.#loaded) throw invalidDisk();
      const parsed = PushChannelCreateRequestSchema.safeParse(request);
      if (!parsed.success) throw invalid();
      if (this.#channels.size >= MAX_CHANNELS) fail(400, "push_channels_limit_reached", "At most 32 push channels can be configured.");
      const input = parsed.data, id = randomUUID(), { vault, before } = await this.#openForId(id);
      const target: Material = input.type === "webhook" ? { ...input, signingSecret: secret() } : input;
      await this.#save(id, buildMeta(id, 0, mergePolicy(input), target), { vault, before, target });
      const channel = this.getView(id)!;
      return target.type === "webhook" ? { channel, signingSecret: target.signingSecret } : { channel };
    });
  }

  updateChannel(id: string, request: PushChannelUpdateRequest): Promise<PushChannelView> {
    return this.#queue.run(async () => {
      const meta = this.#require(id), parsed = PushChannelUpdateRequestSchema.safeParse(request);
      if (!parsed.success) throw invalid();
      const patch = parsed.data, settings = mergePolicy(meta, patch);
      if ("type" in patch && patch.type !== meta.type) throw mismatch();
      if ("type" in patch && Object.entries(patch).some(([k, v]) => k !== "type" && v !== undefined && !Object.hasOwn(settings, k))) {
        const { vault, before } = await this.#openForId(id), cur = unpack(meta, before);
        if (!cur) { this.#materials.delete(id); throw invalid(); }
        this.#materials.set(id, cur);
        const target = patchTarget(cur, patch);
        await this.#save(id, buildMeta(id, meta.updatedAt, settings, target), { vault, before, target });
      } else await this.#save(id, { ...meta, ...settings });
      return this.getView(id)!;
    });
  }

  deleteChannel(id: string): Promise<void> {
    return this.#queue.run(async () => {
      this.#require(id);
      await this.#save(id, undefined, await this.#openForId(id));
    });
  }

  rotateWebhookSecret(id: string): Promise<PushChannelRotateSecretResult> {
    return this.#queue.run(async () => {
      const meta = this.#require(id);
      if (meta.type !== "webhook") throw mismatch();
      const { vault, before } = await this.#openForId(id), signingSecret = secret(), next = { ...meta, hasSigningSecret: true };
      const target = before && unpack(next, { ...before, signingSecret });
      if (!target) { this.#materials.delete(id); throw invalid(); }
      await this.#save(id, next, { vault, before, target });
      return { channel: this.getView(id)!, signingSecret };
    });
  }
}
