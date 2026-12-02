import fs from "node:fs";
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
import type { LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError, type ConnectionVaultErrorCode } from "./connection-vault-errors.js";
import { secret } from "./device-helpers.js";

export type PushChannelFailureCode = Extract<PushChannelTestResponse, { ok: false }>["code"];
export type PushChannelRuntimeState = Pick<PushChannelView, "lastSuccessAt" | "lastErrorAt" | "lastErrorCode">;
type Vault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "ready">;
type Fields = Record<string, string>;
export interface PushChannelsStoreOptions {
  stateDir: string;
  connectionManager: { readonly localVault?: Vault; rememberSecrets(values: readonly string[]): void };
  onPersist?: (change: { vaultChanged: boolean }) => void;
  now?: () => number;
}

const stateKeys = { lastSuccessAt: true, lastErrorAt: true, lastErrorCode: true } as const;
const [barkView, ntfyView, webhookView] = PushChannelViewSchema.options;
const stateSchema = barkView.pick(stateKeys);
const viewOnly = { ...stateKeys, ready: true } as const;
const metadataSchemas = {
  bark: barkView.omit(viewOnly).required({ updatedAt: true }),
  ntfy: ntfyView.omit(viewOnly).required({ updatedAt: true }),
  webhook: webhookView.omit(viewOnly).required({ updatedAt: true }),
};
export type StoredPushChannelMeta = ReturnType<(typeof metadataSchemas)[keyof typeof metadataSchemas]["parse"]>;
export interface ResolvedPushChannel {
  meta: StoredPushChannelMeta;
  config?: PushChannelConfig;
  unavailableCode?: "vault_unavailable" | "invalid_target";
}
export interface PushChannelCreateResult { channel: PushChannelView; signingSecret?: string }
export interface PushChannelRotateSecretResult { channel: PushChannelView; signingSecret: string }
export class PushChannelStoreError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "PushChannelStoreError";
  }
}

const maxChannels = 32;
const invalid = () => new PushChannelStoreError(400, "invalid_push_channel", "The push channel configuration is invalid.");
const mismatch = () => new PushChannelStoreError(400, "push_channel_type_mismatch", "The push channel type does not match.");
const invalidDisk = () => new PushChannelStoreError(500, "push_channels_state_invalid", "The stored push channels could not be verified.");
const vaultRef = (id: string) => `push-channel:${id}`;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const vaultCodes: readonly ConnectionVaultErrorCode[] = [
  "connection_vault_unavailable", "connection_vault_locked", "connection_vault_key_missing", "connection_vault_corrupt",
  "connection_vault_io", "connection_vault_invalid_input", "connection_vault_busy",
];
function vaultCode(error: unknown): ConnectionVaultErrorCode {
  if (error instanceof ConnectionVaultError) return error.code;
  const message = error instanceof Error ? error.message : error;
  return vaultCodes.find(code => code === message || new ConnectionVaultError(code).message === message) ?? "connection_vault_unavailable";
}

function readChannelsFile(file: string): unknown {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw invalidDisk();
      const doc: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (!record(doc) || doc.version !== 1 || !Object.hasOwn(doc, "channels") || Object.keys(doc).length !== 2) throw invalidDisk();
      return doc.channels;
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw invalidDisk();
  }
}

function writeChannelsFile(file: string, channels: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify({ version: 1, channels }) + "\n"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function readMetadata(file: string): Map<string, StoredPushChannelMeta> {
  const rows = readChannelsFile(file);
  const channels = new Map<string, StoredPushChannelMeta>();
  if (rows === undefined) return channels;
  if (!Array.isArray(rows) || rows.length > maxChannels) throw invalidDisk();
  for (const row of rows) {
    const type = PushChannelTypeSchema.safeParse(record(row) ? row.type : undefined);
    if (!type.success) throw invalidDisk();
    const meta = metadataSchemas[type.data].safeParse(row);
    if (!meta.success || !/^[A-Za-z0-9_-]{1,128}$/.test(meta.data.id) || channels.has(meta.data.id)) throw invalidDisk();
    channels.set(meta.data.id, meta.data);
  }
  return channels;
}

type Policy = Pick<PushChannelConfig, "name" | "enabled" | "triggerMode" | "contentPreview" | "categories">;
type Material =
  | (Omit<BarkPushChannelConfig, keyof Policy | "deviceKey"> & { deviceKey?: string })
  | Omit<NtfyPushChannelConfig, keyof Policy>
  | Omit<WebhookPushChannelConfig, keyof Policy>;
type TargetPatch = Extract<PushChannelUpdateRequest, { type: Material["type"] }>;
const optionalBarkKey = BarkPushChannelConfigSchema.partial({ deviceKey: true });
function policy(current: Policy, patch: Partial<Policy> = {}): Policy {
  return {
    name: patch.name ?? current.name, enabled: patch.enabled ?? current.enabled, triggerMode: patch.triggerMode ?? current.triggerMode,
    contentPreview: patch.contentPreview === undefined ? current.contentPreview : patch.contentPreview,
    categories: patch.categories === undefined ? current.categories : patch.categories,
  };
}

function metadata(id: string, updatedAt: number, settings: Policy, target: Material): StoredPushChannelMeta {
  const endpointSummary = target.type === "webhook" ? new URL(target.url).origin : target.serverOrigin;
  const base = { ...settings, id, updatedAt, endpointSummary };
  switch (target.type) {
    case "bark": return { ...base, type: "bark", hasDeviceKey: !!target.deviceKey, hasBarkEncryptKey: !!target.barkEncryptKey };
    case "ntfy": return { ...base, type: "ntfy", authType: target.auth?.type ?? "none" };
    case "webhook": return { ...base, type: "webhook", hasSigningSecret: !!target.signingSecret, hasAuthHeader: !!target.authHeader };
  }
}

function pack(target: Material): Fields | undefined {
  switch (target.type) {
    case "bark":
      if (!target.deviceKey && !target.barkEncryptKey) return undefined;
      return {
        ...(target.deviceKey && { endpointUrlSecret: `${target.serverOrigin}/${target.deviceKey}`, deviceKeySecret: target.deviceKey }),
        ...(target.barkEncryptKey && { barkEncryptKeySecret: target.barkEncryptKey }),
      };
    case "ntfy": return {
      endpointUrlSecret: `${target.serverOrigin}/${target.topic}`,
      ...(target.auth?.type === "bearer" && { tokenSecret: target.auth.token }),
      ...(target.auth?.type === "basic" && { basicUser: target.auth.username, basicPasswordSecret: target.auth.password }),
    };
    case "webhook": return { endpointUrlSecret: target.url, signingSecret: target.signingSecret,
      ...(target.authHeader && { authHeaderSecret: target.authHeader }) };
  }
}

function unpack(meta: StoredPushChannelMeta, fields?: Fields): Material | undefined {
  let target: Material;
  switch (meta.type) {
    case "bark":
      target = { type: "bark", serverOrigin: meta.endpointSummary, deviceKey: fields?.deviceKeySecret, barkEncryptKey: fields?.barkEncryptKeySecret };
      break;
    case "ntfy": {
      if (!fields?.endpointUrlSecret || !URL.canParse(fields.endpointUrlSecret)) return undefined;
      const url = new URL(fields.endpointUrlSecret);
      target = { type: "ntfy", serverOrigin: url.origin, topic: url.pathname.slice(1) };
      if (meta.authType === "bearer" && fields.tokenSecret) target.auth = { type: "bearer", token: fields.tokenSecret };
      if (meta.authType === "basic" && fields.basicUser && fields.basicPasswordSecret)
        target.auth = { type: "basic", username: fields.basicUser, password: fields.basicPasswordSecret };
      break;
    }
    case "webhook":
      if (!fields?.signingSecret || !fields.endpointUrlSecret || !URL.canParse(fields.endpointUrlSecret)) return undefined;
      target = { type: "webhook", url: fields.endpointUrlSecret, signingSecret: fields.signingSecret, authHeader: fields.authHeaderSecret };
      break;
  }
  // Both documents must describe the same target and exact credential set before a sender can use them.
  const settings = policy(meta);
  const schema = target.type === "bark" ? optionalBarkKey : PushChannelConfigSchema;
  const stored = fields && Object.keys(fields).length ? fields : undefined;
  return schema.safeParse({ ...settings, ...target }).success && isDeepStrictEqual(pack(target), stored)
    && isDeepStrictEqual(metadata(meta.id, meta.updatedAt, settings, target), meta) ? target : undefined;
}

function redactionValues(target: Material): string[] {
  if (target.type === "bark") return [target.deviceKey, target.barkEncryptKey].filter((v): v is string => !!v);
  if (target.type === "ntfy") {
    if (!target.auth) return [];
    if (target.auth.type === "bearer") return [target.auth.token];
    const credentials = `${target.auth.username}:${target.auth.password}`;
    return [target.auth.password, credentials, `Basic ${Buffer.from(credentials).toString("base64")}`];
  }
  const url = new URL(target.url);
  return [target.signingSecret, target.authHeader, (url.pathname !== "/" || url.search) && target.url].filter((v): v is string => !!v);
}

function updatedCredential<T>(patch: T | null | undefined, previous: T | undefined, sameTarget: boolean): T | undefined {
  if (patch === undefined) return sameTarget ? previous : undefined;
  return patch ?? undefined;
}

function changeTarget(current: Material, patch: TargetPatch): Material {
  if (patch.type === "bark" && current.type === "bark") {
    const serverOrigin = patch.serverOrigin ?? current.serverOrigin;
    const deviceKey = patch.deviceKey ?? (serverOrigin === current.serverOrigin ? current.deviceKey : undefined);
    const sameTarget = current.serverOrigin === serverOrigin && current.deviceKey === deviceKey;
    const barkEncryptKey = updatedCredential(patch.barkEncryptKey, current.barkEncryptKey, sameTarget);
    return { type: "bark", serverOrigin, deviceKey, barkEncryptKey };
  }
  if (patch.type === "ntfy" && current.type === "ntfy") {
    const serverOrigin = patch.serverOrigin ?? current.serverOrigin, topic = patch.topic ?? current.topic;
    const sameTarget = serverOrigin === current.serverOrigin && topic === current.topic;
    const auth = updatedCredential(patch.auth, current.auth, sameTarget);
    return { type: "ntfy", serverOrigin, topic, auth };
  }
  if (patch.type === "webhook" && current.type === "webhook") {
    const url = patch.url ?? current.url;
    const authHeader = updatedCredential(patch.authHeader, current.authHeader, url === current.url);
    return { type: "webhook", url, signingSecret: current.signingSecret, authHeader };
  }
  throw mismatch();
}

type VaultChange = { vault: Vault; before?: Fields; target?: Material };
export class PushChannelsStore {
  readonly ready: Promise<void>;
  readonly #file: string;
  readonly #cache: string;
  #queue = Promise.resolve();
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

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.#queue.then(operation);
    this.#queue = work.then(() => undefined, () => undefined);
    return work;
  }
  #require(id: string): StoredPushChannelMeta {
    if (!this.#loaded) throw invalidDisk();
    const meta = this.#channels.get(id);
    if (!meta) throw new PushChannelStoreError(404, "push_channel_not_found", "The push channel does not exist.");
    return meta;
  }
  async #vaultCall<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      this.#materials.clear();
      this.#vaultError = vaultCode(error);
      throw new PushChannelStoreError(503, this.#vaultError, new ConnectionVaultError(this.#vaultError).message);
    }
  }
  async #openVault(): Promise<Vault> {
    const vault = await this.#vaultCall(async () => {
      const local = this.options.connectionManager.localVault;
      if (!local) throw new ConnectionVaultError("connection_vault_unavailable");
      const status = await local.ready();
      if (!status.available) throw new ConnectionVaultError(vaultCode(status.error));
      return local;
    });
    if (!this.vaultAvailable) {
      const materials = new Map<string, Material>();
      for (const meta of this.#channels.values()) {
        const target = unpack(meta, await this.#vaultCall(() => vault.get(vaultRef(meta.id))));
        if (target) { this.options.connectionManager.rememberSecrets(redactionValues(target)); materials.set(meta.id, target); }
      }
      this.#materials = materials;
      this.#vaultError = undefined;
    }
    return vault;
  }

  reloadFromDisk(): Promise<void> {
    return this.#serialize(async () => {
      this.#loaded = false;
      this.#channels.clear();
      this.#states.clear();
      this.#materials.clear();
      this.#vaultError = "connection_vault_unavailable";
      const channels = readMetadata(this.#file), cache = readChannelsFile(this.#cache);
      if (cache !== undefined && !record(cache)) throw invalidDisk();
      const states = new Map<string, PushChannelRuntimeState>();
      let pruned = false;
      for (const [id, raw] of Object.entries(cache ?? {})) {
        const state = stateSchema.safeParse(raw);
        if (!state.success) throw invalidDisk();
        if (channels.has(id)) states.set(id, state.data);
        else pruned = true;
      }
      if (pruned) writeChannelsFile(this.#cache, Object.fromEntries(states));
      this.#states = states;
      this.#channels = channels;
      this.#loaded = true;
      try { await this.#openVault(); }
      catch (error) { if (!(error instanceof PushChannelStoreError) || error.status !== 503) throw error; }
    });
  }

  getChannelState(id: string): PushChannelRuntimeState { return { ...this.#states.get(id) }; }
  updateChannelState(id: string, patch: PushChannelRuntimeState): void {
    if (!this.#channels.has(id)) return;
    const parsed = stateSchema.safeParse({ ...this.#states.get(id), ...patch });
    if (!parsed.success) throw invalid();
    const next = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined));
    if (isDeepStrictEqual(this.getChannelState(id), next)) return;
    const states = new Map(this.#states).set(id, next);
    writeChannelsFile(this.#cache, Object.fromEntries(states));
    this.#states = states;
  }

  #readyTarget(id: string): Material | undefined {
    const target = this.#materials.get(id);
    return this.vaultAvailable && target && (target.type !== "bark" || target.deviceKey) ? target : undefined;
  }
  getResolvedChannel(id: string): ResolvedPushChannel | undefined {
    const stored = this.#channels.get(id);
    if (!stored) return undefined;
    const meta = structuredClone(stored), target = this.#readyTarget(id);
    if (!target) return { meta, unavailableCode: this.vaultAvailable ? "invalid_target" : "vault_unavailable" };
    return { meta, config: PushChannelConfigSchema.parse({ ...target, ...policy(meta) }) };
  }
  listResolvedEnabledChannels(): ResolvedPushChannel[] {
    return [...this.#channels.values()].filter(meta => meta.enabled).map(meta => this.getResolvedChannel(meta.id)!);
  }
  getView(id: string): PushChannelView | undefined {
    const meta = this.#channels.get(id);
    return meta && PushChannelViewSchema.parse({ ...meta, ready: !!this.#readyTarget(id), ...this.getChannelState(id) });
  }
  listViews(): PushChannelView[] { return [...this.#channels.keys()].map(id => this.getView(id)!); }

  #writeMetadata(id: string, meta?: StoredPushChannelMeta): void {
    const next = new Map(this.#channels);
    if (meta) next.set(id, meta);
    else next.delete(id);
    const prune = !meta && this.#states.has(id);
    if (prune) {
      const states = new Map(this.#states);
      states.delete(id);
      writeChannelsFile(this.#cache, Object.fromEntries(states));
    }
    try { writeChannelsFile(this.#file, [...next.values()]); }
    catch (error) {
      if (prune) writeChannelsFile(this.#cache, Object.fromEntries(this.#states));
      throw error;
    }
    this.#channels = next;
    if (prune) this.#states.delete(id);
  }
  async #save(id: string, meta?: StoredPushChannelMeta, change?: VaultChange): Promise<void> {
    const ref = vaultRef(id), before = change?.before, after = change?.target && pack(change.target);
    const vaultChanged = !!change && !isDeepStrictEqual(before, after);
    const previous = this.#channels.get(id);
    if (!vaultChanged && isDeepStrictEqual(meta, previous)) return;
    if (meta) {
      const updatedAt = Math.max((this.options.now ?? Date.now)(), (previous?.updatedAt ?? -1) + 1);
      if (!Number.isSafeInteger(updatedAt)) throw invalidDisk();
      meta = { ...meta, updatedAt };
    }
    const writeVault = (vault: Vault, fields?: Fields) => this.#vaultCall(() => fields ? vault.set(ref, fields) : vault.delete(ref));
    if (change?.target) this.options.connectionManager.rememberSecrets(redactionValues(change.target));
    if (change && vaultChanged) await writeVault(change.vault, after);
    try { this.#writeMetadata(id, meta); }
    catch (error) {
      if (change && vaultChanged) await writeVault(change.vault, before);
      throw error;
    }
    if (change?.target) this.#materials.set(id, change.target);
    else if (!meta) this.#materials.delete(id);
    this.options.onPersist?.({ vaultChanged });
  }

  createChannel(request: PushChannelCreateRequest): Promise<PushChannelCreateResult> {
    return this.#serialize(async () => {
      if (!this.#loaded) throw invalidDisk();
      const parsed = PushChannelCreateRequestSchema.safeParse(request);
      if (!parsed.success) throw invalid();
      if (this.#channels.size >= maxChannels)
        throw new PushChannelStoreError(400, "push_channels_limit_reached", "At most 32 push channels can be configured.");
      const input = parsed.data, id = randomUUID(), vault = await this.#openVault();
      const target: Material = input.type === "webhook" ? { ...input, signingSecret: secret() } : input;
      const before = await this.#vaultCall(() => vault.get(vaultRef(id)));
      await this.#save(id, metadata(id, 0, policy(input), target), { vault, before, target });
      const channel = this.getView(id)!;
      return target.type === "webhook" ? { channel, signingSecret: target.signingSecret } : { channel };
    });
  }

  async #readTarget(meta: StoredPushChannelMeta) {
    const vault = await this.#openVault(), before = await this.#vaultCall(() => vault.get(vaultRef(meta.id)));
    const target = unpack(meta, before);
    if (!target) { this.#materials.delete(meta.id); throw invalid(); }
    this.#materials.set(meta.id, target);
    return { vault, before, target };
  }
  updateChannel(id: string, request: PushChannelUpdateRequest): Promise<PushChannelView> {
    return this.#serialize(async () => {
      const meta = this.#require(id), parsed = PushChannelUpdateRequestSchema.safeParse(request);
      if (!parsed.success) throw invalid();
      const patch = parsed.data, settings = policy(meta, patch);
      if ("type" in patch && patch.type !== meta.type) throw mismatch();
      if ("type" in patch && Object.entries(patch).some(([key, v]) => key !== "type" && v !== undefined && !Object.hasOwn(settings, key))) {
        const previous = await this.#readTarget(meta), target = changeTarget(previous.target, patch);
        await this.#save(id, metadata(id, meta.updatedAt, settings, target), { ...previous, target });
      } else await this.#save(id, { ...meta, ...settings });
      return this.getView(id)!;
    });
  }
  deleteChannel(id: string): Promise<void> {
    return this.#serialize(async () => {
      this.#require(id);
      const vault = await this.#openVault(), before = await this.#vaultCall(() => vault.get(vaultRef(id)));
      await this.#save(id, undefined, { vault, before });
    });
  }
  rotateWebhookSecret(id: string): Promise<PushChannelRotateSecretResult> {
    return this.#serialize(async () => {
      const meta = this.#require(id);
      if (meta.type !== "webhook") throw mismatch();
      const vault = await this.#openVault(), before = await this.#vaultCall(() => vault.get(vaultRef(id)));
      const signingSecret = secret(), next = { ...meta, hasSigningSecret: true };
      // Replacing a missing key can repair this channel only if the URL and authorization still match.
      const target = before && unpack(next, { ...before, signingSecret });
      if (!target) { this.#materials.delete(id); throw invalid(); }
      await this.#save(id, next, { vault, before, target });
      return { channel: this.getView(id)!, signingSecret };
    });
  }
}
