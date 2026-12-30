import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  apnsBundleForPlatform, ApnsContentPreviewModeSchema, ApnsPushConfigV2UpdateRequestSchema,
  ApnsRouteIdSchema, DEFAULT_PUSH_RELAY_CONFIG, KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
  MobileLiveActivityRegisterRequestSchema, MobilePushE2eeRegistrationSchema, MobilePushRegisterRequestSchema,
  MobilePushRelayRegistrationSchema, PushRelayConfigSchema, PushRelayOriginSchema,
  type ApnsContentPreviewMode, type ApnsPlatform, type ApnsPushConfigV2UpdateRequest, type ApnsPushConfigView,
  type ApnsRegisteredDeviceSummary, type MobileLiveActivityRegisterRequest, type MobilePushActiveRoute,
  type MobilePushE2eeRegistration, type MobilePushE2eeStatus, type MobilePushRegisterRequest,
  type MobilePushRegisterResponse, type MobilePushRelayPolicy, type MobilePushRelayRegistration,
  type MobilePushStatusView, type PushRelayConfig,
} from "@kulo/protocol";
import { parseBadgeState, type ApnsBadgeState } from "./apns-badges.js";
import type { ConnectionSecretFields, LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import {
  VAULT_DEFERRED_CODES, bumpAt, isNonNegInt, jsonEqual, nullDict, optNonNegInt, readPushJson,
  requireReadyVault, vaultUnavailableError, writePushJson, type PushVault,
} from "./push-vault-store.js";

const DEFAULT_BUNDLE = "io.kulo.app";
const DEV_PFX = "apns:device:";

export class ApnsRelayStoreError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "ApnsRelayStoreError"; }
}
export class ApnsStoreError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "ApnsStoreError"; }
}
export interface DevicePushE2eeMaterial {
  alg: "A256GCM"; kid: string; keyVersion: number; pushKey: Uint8Array; pushKeyB64Url: string;
}
type RelayVault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "entries" | "ready"> & { storedRefs?(): Promise<string[]> };
export interface ApnsRelayStoreOptions {
  stateDir: string;
  connectionManager: { readonly localVault?: RelayVault; rememberSecrets(values: readonly string[]): void };
  onPersist?: (info: { vaultChanged: boolean }) => void;
  relayOrigin?: string; env?: NodeJS.ProcessEnv; now?: () => number;
}
export interface ApnsStoreOptions {
  stateDir: string;
  devices: {
    isMobilePrincipal(id: string): boolean;
    mobileIdentity?(id: string): { platform: ApnsPlatform | "android"; companionDeviceId?: string } | undefined;
    chatMessageSource?(id: string): { name: string } | undefined;
  };
  connectionManager: { readonly localVault?: PushVault; rememberSecrets(values: readonly string[]): void };
  relayStore?: ApnsRelayStore;
  onPersist?: (info?: { vaultChanged?: boolean }) => void;
  onCredentialsChanged?: (generation: number) => void;
  env?: NodeJS.ProcessEnv; now?: () => number;
}
export interface StoredApnsLiveActivity extends MobileLiveActivityRegisterRequest {
  tokenGeneration: number; clientGeneration?: number; updatedAt: number;
}
export interface StoredApnsDevice extends Omit<MobilePushRegisterRequest, "e2ee" | "resetE2ee"> {
  e2ee?: Pick<DevicePushE2eeMaterial, "alg" | "kid" | "keyVersion">;
  deviceId: string; tokenGeneration: number; clientGeneration?: number;
  locale: "zh" | "en"; updatedAt: number; liveActivities: Record<string, StoredApnsLiveActivity>;
}
export interface ApnsDeviceState extends ApnsBadgeState {
  consecutiveBadTokenErrors: number;
  badTokenRoute?: "direct" | "pushRelay"; lastSuccessAt?: number; lastErrorAt?: number; lastErrorCode?: string;
}

type CachedState = ApnsDeviceState & { binding: string };
type RouteLabel = NonNullable<ApnsRegisteredDeviceSummary["route"]>;
type ProtocolOpts = { protocolVersion?: 1 | 2; activeRoute?: MobilePushActiveRoute };
type KeyUpdate = { id: string; key?: MobilePushE2eeRegistration; reset?: boolean };

const regBase = MobilePushRegisterRequestSchema.omit({ pushRelay: true, e2ee: true, resetE2ee: true });
const storedKeySchema = MobilePushE2eeRegistrationSchema.pick({ alg: true, kid: true, keyVersion: true }).required();
const LEGACY_KEYS = new Set("version contentPreview updatedAt enabled keyId teamId bundleId keyScope keyFingerprint proxyUrl hasProxyAuth".split(" "));

function failRelay(s: number, c: string, m: string): never { throw new ApnsRelayStoreError(s, c, m); }
function failStore(s: number, c: string, m: string): never { throw new ApnsStoreError(s, c, m); }
const badRelay = () => new ApnsRelayStoreError(500, "push_relay_state_invalid", "The stored relay configuration could not be verified.");
const badDisk = () => new ApnsStoreError(500, "apns_state_invalid", "The stored push settings could not be verified.");
const validRelayId = (id: string) => ApnsRouteIdSchema.safeParse(id).success && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,199}$/.test(DEV_PFX + id);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const tokPfx = (t: string) => t.slice(0, 8) + "…";
const devBind = (d: StoredApnsDevice) => JSON.stringify([d.platform === "watchos", d.environment, d.bundleId, sha256(d.apnsToken)]);
const delivBind = (d: StoredApnsDevice) => sha256(JSON.stringify([
  d.tokenGeneration, d.environment, d.bundleId, d.apnsToken,
  ...(d.pushRelay ? [d.pushRelay.grantGeneration, d.pushRelay.relayToken, d.pushRelay.expiresAt] : []),
]));
const blankState = ({ pendingBadgeCount, badgeRevision, badgeEntries, readPositions }: ApnsBadgeState = { pendingBadgeCount: 0 }): ApnsDeviceState =>
  ({ pendingBadgeCount, badgeRevision, badgeEntries, readPositions, consecutiveBadTokenErrors: 0 });
const validBundle = (v: string) => v.length <= 255 && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(v);

export function apnsDeviceVaultRef(id: string): string {
  if (!validRelayId(id)) failRelay(400, "invalid_device_id", "Invalid push device identifier.");
  return DEV_PFX + id;
}

export function resolvePushRelayOrigin(opts?: { relayOrigin?: string; env?: NodeJS.ProcessEnv }): string {
  const explicit = opts?.relayOrigin !== undefined;
  const r = PushRelayOriginSchema.safeParse(explicit ? opts.relayOrigin : (opts?.env ?? process.env).KULO_PUSH_RELAY_ORIGIN?.trim());
  if (r.success) return r.data;
  if (explicit) failRelay(400, "invalid_push_relay_origin", "Expected a canonical HTTPS relay origin.");
  return KULO_OFFICIAL_PUSH_RELAY_ORIGIN;
}

const toMaterial = (r: MobilePushE2eeRegistration): DevicePushE2eeMaterial =>
  ({ alg: "A256GCM", ...r, pushKey: Buffer.from(r.pushKeyB64Url, "base64url") });

function parseMaterial(f?: ConnectionSecretFields): DevicePushE2eeMaterial | undefined {
  const kv = f ? Number(f.keyVersion) : NaN;
  if (!f || String(kv) !== f.keyVersion) return undefined;
  const r = MobilePushE2eeRegistrationSchema.safeParse({ kid: f.kid, keyVersion: kv, pushKeyB64Url: f.pushKeySecret });
  return r.success ? toMaterial(r.data) : undefined;
}

function readRelayConfig(file: string): PushRelayConfig | undefined {
  const raw = readPushJson(file, badRelay, true);
  if (raw === undefined) return undefined;
  const r = PushRelayConfigSchema.safeParse(raw);
  if (!r.success) throw badRelay();
  return r.data;
}

export class ApnsRelayStore {
  readonly ready: Promise<void>;
  readonly #opts: ApnsRelayStoreOptions;
  readonly #file: string;
  readonly #origin: string;
  readonly #q = new SerialQueue();
  #cfg: PushRelayConfig = DEFAULT_PUSH_RELAY_CONFIG;
  #persisted = false;
  #keys = nullDict<DevicePushE2eeMaterial>();
  #refs?: Set<string>;
  #vErr?: string = "connection_vault_unavailable";

  constructor(options: ApnsRelayStoreOptions) {
    this.#opts = options;
    this.#file = path.join(options.stateDir, "push-relay.json");
    this.#origin = resolvePushRelayOrigin(options);
    this.ready = this.reloadFromDisk();
  }

  get relayOrigin() { return this.#origin; }
  get enabled() { return this.#cfg.enabled; }
  get persisted() { return this.#persisted; }
  get vaultAvailable() { return this.#vErr === undefined; }
  get vaultError() { return this.#vErr; }
  getConfig(): PushRelayConfig { return { ...this.#cfg }; }
  getRelayPolicy(): MobilePushRelayPolicy { return this.enabled ? { enabled: true, origin: this.#origin } : { enabled: false }; }
  listDeviceKeyIds() { return Object.keys(this.#keys); }
  getDevicePushKey(id: string): DevicePushE2eeMaterial | undefined {
    const k = this.#keys[id];
    return this.vaultAvailable && k ? { ...k, pushKey: Uint8Array.from(k.pushKey) } : undefined;
  }
  getDeviceE2eeMetadata(id: string): Pick<DevicePushE2eeMaterial, "kid" | "keyVersion"> | undefined {
    const k = this.#keys[id];
    return this.vaultAvailable && k ? { kid: k.kid, keyVersion: k.keyVersion } : undefined;
  }
  getDeviceE2eeStatus(id: string): MobilePushE2eeStatus {
    if (this.vaultAvailable) return this.#keys[id] ? "ready" : "missing";
    return !this.#refs || this.#refs.has(DEV_PFX + id) ? "locked" : "missing";
  }

  async #markDown(err?: unknown) {
    const { code, error } = vaultUnavailableError(ApnsRelayStoreError, err);
    this.#vErr = code; this.#keys = nullDict(); this.#refs = undefined;
    try {
      const refs = await this.#opts.connectionManager.localVault?.storedRefs?.();
      if (refs) this.#refs = new Set(refs.filter((r) => r.startsWith(DEV_PFX)));
    } catch { /* Absence cannot be distinguished from locked without an index. */ }
    return error;
  }

  async #withVault<T>(op: (v: RelayVault) => Promise<T>): Promise<T> {
    const v = this.#opts.connectionManager.localVault;
    if (!v) throw await this.#markDown();
    try { return await op(v); }
    catch (e) { if (e instanceof ConnectionVaultError) throw await this.#markDown(e); throw e; }
  }

  async #loadKeys(v: RelayVault) {
    const keys = nullDict<DevicePushE2eeMaterial>(), refs = new Set<string>();
    for (const { ref, fields } of await v.entries()) {
      if (!ref.startsWith(DEV_PFX)) continue;
      const id = ref.slice(DEV_PFX.length);
      if (!validRelayId(id)) continue;
      refs.add(ref);
      const key = parseMaterial(fields);
      if (key) { this.#opts.connectionManager.rememberSecrets([key.pushKeyB64Url]); keys[id] = key; }
    }
    this.#keys = keys; this.#refs = refs; this.#vErr = undefined;
  }

  reloadFromDisk(): Promise<void> {
    return this.#q.run(async () => {
      this.#keys = nullDict(); this.#vErr = "connection_vault_unavailable";
      const disk = readRelayConfig(this.#file);
      this.#persisted = disk !== undefined;
      this.#cfg = disk ?? DEFAULT_PUSH_RELAY_CONFIG;
      try { await this.#loadKeys(await requireReadyVault(this.#opts.connectionManager.localVault)); }
      catch (e) {
        if (!(e instanceof ConnectionVaultError)) throw e;
        const failure = await this.#markDown(e);
        if (!VAULT_DEFERRED_CODES.has(e.code)) throw failure;
      }
    });
  }

  setEnabled(enabled: boolean): Promise<PushRelayConfig> {
    return this.#q.run(async () => {
      if (typeof enabled !== "boolean") failRelay(400, "invalid_push_relay_config", "Expected a boolean relay setting.");
      const cur = readRelayConfig(this.#file);
      if (cur?.enabled === enabled) { this.#persisted = true; this.#cfg = cur; return this.getConfig(); }
      const cfg = PushRelayConfigSchema.parse({ version: 1, enabled, updatedAt: bumpAt(this.#opts.now ?? Date.now, cur?.updatedAt ?? this.#cfg.updatedAt) });
      writePushJson(this.#file, cfg); this.#persisted = true; this.#cfg = cfg;
      this.#opts.onPersist?.({ vaultChanged: false });
      return this.getConfig();
    });
  }

  async saveDevicePushKey(
    id: string, reg: MobilePushE2eeRegistration, opts?: { resetE2ee?: boolean },
  ): Promise<Pick<DevicePushE2eeMaterial, "kid" | "keyVersion">> {
    const ref = apnsDeviceVaultRef(id), p = MobilePushE2eeRegistrationSchema.safeParse(reg);
    if (!p.success) failRelay(400, "invalid_e2ee_registration", "Invalid device push key registration.");
    const { kid, keyVersion, pushKeyB64Url } = p.data, reset = opts?.resetE2ee === true;
    this.#opts.connectionManager.rememberSecrets([pushKeyB64Url]);
    return this.#q.run(() => this.#withVault(async (v) => {
      const prev = parseMaterial(await v.get(ref));
      if (!reset && prev && keyVersion < prev.keyVersion) failRelay(409, "stale_e2ee_key_version", "A newer device push key is already registered.");
      const same = !reset && prev?.keyVersion === keyVersion;
      if (same && (kid !== prev!.kid || pushKeyB64Url !== prev!.pushKeyB64Url)) failRelay(409, "e2ee_key_conflict", "This version already identifies another push key.");
      if (!this.vaultAvailable) await this.#loadKeys(v);
      if (!same) await v.set(ref, { pushKeySecret: pushKeyB64Url, kid, keyVersion: String(keyVersion) });
      this.#keys[id] = toMaterial(p.data); this.#refs?.add(ref);
      if (!same) this.#opts.onPersist?.({ vaultChanged: true });
      return { kid, keyVersion };
    }));
  }

  deleteDeviceKey(id: string): Promise<boolean> {
    return this.#q.run(async () => {
      const ref = apnsDeviceVaultRef(id);
      const del = Boolean(this.#opts.connectionManager.localVault && await this.#withVault(async (v) =>
        (await v.get(ref)) ? (await v.delete(ref), true) : false));
      delete this.#keys[id]; this.#refs?.delete(ref);
      if (del) this.#opts.onPersist?.({ vaultChanged: true });
      return del;
    });
  }

  clearAllDeviceKeys(): Promise<boolean> {
    return this.#q.run(async () => {
      let changed = false;
      try {
        if (this.#opts.connectionManager.localVault) {
          await this.#withVault(async (v) => {
            for (const { ref } of await v.entries()) {
              if (!ref.startsWith(DEV_PFX)) continue;
              await v.delete(ref); changed = true;
              delete this.#keys[ref.slice(DEV_PFX.length)]; this.#refs?.delete(ref);
            }
          });
        }
        this.#keys = nullDict(); this.#refs?.clear();
        return changed;
      } finally { if (changed) this.#opts.onPersist?.({ vaultChanged: true }); }
    });
  }
}

const isObj = isRecord;
function parseCacheEntry(v: Record<string, unknown>, binding: string): CachedState {
  const badges = parseBadgeState(v);
  if (!badges || !isNonNegInt(v.consecutiveBadTokenErrors) ||
      !optNonNegInt(v.lastSuccessAt) || !optNonNegInt(v.lastErrorAt) ||
      (v.badTokenRoute !== undefined && v.badTokenRoute !== "direct" && v.badTokenRoute !== "pushRelay") ||
      (v.lastErrorCode !== undefined && typeof v.lastErrorCode !== "string")) throw badDisk();
  if (v.binding !== binding) return { binding, ...blankState(badges) };
  const { consecutiveBadTokenErrors, badTokenRoute, lastErrorAt, lastSuccessAt, lastErrorCode } = v;
  return { binding, ...badges, consecutiveBadTokenErrors, badTokenRoute, lastErrorAt, lastSuccessAt, lastErrorCode };
}

function parseConfig(doc: Record<string, unknown>) {
  const p = doc.contentPreview === undefined
    ? { success: true as const, data: "title" as ApnsContentPreviewMode }
    : ApnsContentPreviewModeSchema.safeParse(doc.contentPreview);
  if (Object.keys(doc).some((k) => !LEGACY_KEYS.has(k)) ||
      (doc.version !== undefined && doc.version !== 1) || !optNonNegInt(doc.updatedAt) || !p.success) throw badDisk();
  return { contentPreview: p.data, updatedAt: doc.updatedAt };
}

function parseDevice(id: string, raw: unknown, ver: 1 | 2): StoredApnsDevice {
  if (!isRecord(raw)) throw badDisk();
  const { deviceId, updatedAt, clientGeneration, liveActivities, pushRelay, e2ee, tokenHash: h, tokenPrefix: p, ...reg } = raw;
  const r = regBase.safeParse(reg);
  if (deviceId !== id || !r.success || !isNonNegInt(r.data.tokenGeneration) || !isNonNegInt(updatedAt) ||
      !optNonNegInt(clientGeneration) || !isRecord(liveActivities) || Object.keys(liveActivities).length > 8 ||
      !validBundle(r.data.bundleId)) throw badDisk();
  const relay = MobilePushRelayRegistrationSchema.optional().safeParse(pushRelay);
  const key = storedKeySchema.optional().safeParse(e2ee);
  if (!relay.success || !key.success || (ver === 1 && [pushRelay, e2ee, h, p].some((v) => v !== undefined)) ||
      (ver === 2 && (h !== sha256(r.data.apnsToken) || p !== tokPfx(r.data.apnsToken)))) throw badDisk();
  const acts = nullDict<StoredApnsLiveActivity>();
  for (const [tid, item] of Object.entries(liveActivities)) {
    if (!isRecord(item)) throw badDisk();
    const { updatedAt: at, clientGeneration: cg, ...req } = item;
    const ar = MobileLiveActivityRegisterRequestSchema.safeParse(req);
    if (!ar.success || tid !== ar.data.ticketId || !isNonNegInt(at) || !isNonNegInt(ar.data.tokenGeneration) || !optNonNegInt(cg)) throw badDisk();
    acts[tid] = { ...ar.data, tokenGeneration: ar.data.tokenGeneration, updatedAt: at, clientGeneration: cg };
  }
  return {
    ...r.data, tokenGeneration: r.data.tokenGeneration, deviceId: id, locale: r.data.locale ?? "zh",
    updatedAt, clientGeneration, liveActivities: acts, pushRelay: relay.data, e2ee: key.data,
  };
}

export class ApnsStore {
  readonly ready: Promise<void>;
  readonly relayStore: ApnsRelayStore;
  readonly #opts: ApnsStoreOptions;
  readonly #now: () => number;
  readonly #cfgFile: string;
  readonly #devFile: string;
  readonly #cacheFile: string;
  #pending?: Promise<void>;
  #cfg: { contentPreview: ApnsContentPreviewMode; updatedAt?: number } = { contentPreview: "title" };
  #gen = 0; #tokGen = 0;
  #devices = nullDict<StoredApnsDevice>();
  #states = nullDict<CachedState>();

  constructor(options: ApnsStoreOptions) {
    this.#opts = options; this.#now = options.now ?? Date.now;
    this.#cfgFile = path.join(options.stateDir, "apns-config.json");
    this.#devFile = path.join(options.stateDir, "apns-devices.json");
    this.#cacheFile = path.join(options.stateDir, "cache", "apns-runtime-state.json");
    const v = options.connectionManager.localVault;
    this.relayStore = options.relayStore ?? new ApnsRelayStore({
      ...options,
      connectionManager: { localVault: v?.entries ? (v as RelayVault) : undefined, rememberSecrets: (vals) => options.connectionManager.rememberSecrets(vals) },
    });
    this.ready = this.#load(() => this.relayStore.ready);
  }

  get credentialGeneration() { return this.#gen; }
  getContentPreview(): ApnsContentPreviewMode { return this.#cfg.contentPreview; }
  reloadFromDisk(): Promise<void> { return this.#load(() => this.relayStore.reloadFromDisk()); }
  #rotate() { this.#gen++; this.#opts.onCredentialsChanged?.(this.#gen); }

  #ser<T>(op: () => T | Promise<T>, onSync?: (p: Promise<T>, v: T) => void): Promise<T> {
    const map = (e: unknown) => { throw e instanceof ApnsRelayStoreError ? new ApnsStoreError(e.status, e.code, e.message) : e; };
    try {
      const res = this.#pending ? this.#pending.then(op) : op();
      if (!(res instanceof Promise)) { const p = Promise.resolve(res); onSync?.(p, res); return p; }
      const work = res.catch(map);
      const done = () => { if (this.#pending === settled) this.#pending = undefined; };
      const settled = work.then(done, done);
      this.#pending = settled;
      return work;
    } catch (e) { return Promise.reject(e).catch(map); }
  }

  #load(loadRelay: () => Promise<void>) {
    return this.#ser(async () => {
      this.#rotate(); await loadRelay(); await this.#loadDevices(); this.#loadCache();
      const disk = readPushJson(this.#cfgFile, badDisk);
      if (disk !== undefined && !isObj(disk)) throw badDisk();
      this.#cfg = disk ? parseConfig(disk) : { contentPreview: "title" };
    });
  }

  async #loadDevices() {
    const doc = readPushJson(this.#devFile, badDisk), devices = nullDict<StoredApnsDevice>();
    if (doc !== undefined && !isObj(doc)) throw badDisk();
    let high = this.#tokGen, removed = false;
    if (doc) {
      if ((doc.version !== 1 && doc.version !== 2) || !isRecord(doc.devices) || !isNonNegInt(doc.tokenGeneration) ||
          Object.keys(doc).some((k) => k !== "version" && k !== "devices" && k !== "tokenGeneration")) throw badDisk();
      const dg = doc.tokenGeneration; high = Math.max(high, dg);
      const byBind = new Map<string, StoredApnsDevice>();
      for (const [id, val] of Object.entries(doc.devices)) {
        const d = this.#withId(parseDevice(id, val, doc.version));
        if (d.pushRelay) this.#opts.connectionManager.rememberSecrets([d.pushRelay.relayToken]);
        if (!this.#opts.devices.isMobilePrincipal(id)) { removed = true; continue; }
        if (d.tokenGeneration > dg || Object.values(d.liveActivities).some((a) => a.tokenGeneration > dg)) throw badDisk();
        const k = devBind(d), prev = byBind.get(k);
        if (prev) { removed = true; if (prev.tokenGeneration >= d.tokenGeneration) continue; delete devices[prev.deviceId]; }
        byBind.set(k, d); devices[id] = d;
      }
    }
    const orphans = this.relayStore.listDeviceKeyIds().filter((id) => !devices[id]?.e2ee);
    await this.#withKeys(orphans, undefined, () => {
      if (removed) this.#commitDevices(devices, high); else { this.#devices = devices; this.#tokGen = high; }
    });
  }

  #writeCache(devices: Record<string, CachedState>) { writePushJson(this.#cacheFile, { version: 1, devices }); }

  #loadCache() {
    const doc = readPushJson(this.#cacheFile, badDisk), states = nullDict<CachedState>();
    if (doc !== undefined && (!isObj(doc) || doc.version !== 1 || !isObj(doc.devices))) throw badDisk();
    let changed = false;
    for (const [id, v] of Object.entries(doc?.devices ?? {})) {
      const d = this.#devices[id];
      if (!d) { changed = true; continue; }
      if (!isObj(v)) throw badDisk();
      states[id] = parseCacheEntry(v, delivBind(d));
      if (v.binding !== states[id].binding) changed = true;
    }
    this.#states = states;
    if (changed) this.#writeCache(states);
  }

  getConfigView(
    canManageApnsCredentials: boolean, presence?: (id: string) => { online: boolean; foreground: boolean }, resolveRoute?: (id: string) => RouteLabel,
  ): ApnsPushConfigView {
    return {
      canManageApnsCredentials, contentPreview: this.#cfg.contentPreview, updatedAt: this.#cfg.updatedAt,
      vaultAvailable: this.relayStore.vaultAvailable, vaultError: this.relayStore.vaultError,
      pushRelayEnabled: this.relayStore.enabled, relayPolicy: this.relayStore.getRelayPolicy(),
      registeredDevices: this.listDevices().map((d) => {
        const { lastErrorAt, lastErrorCode, lastSuccessAt } = this.getDeviceState(d.deviceId);
        return {
          deviceId: d.deviceId, deviceName: this.#opts.devices.chatMessageSource?.(d.deviceId)?.name ?? d.deviceId,
          environment: d.environment, bundleId: d.bundleId, tokenPrefix: tokPfx(d.apnsToken),
          platform: d.platform ?? "ios", route: resolveRoute?.(d.deviceId) ?? this.#routeLabel(d),
          relayExpiresAt: d.pushRelay?.expiresAt, e2eeKeyId: d.e2ee?.kid, e2eeStatus: this.#e2ee(d.deviceId).e2eeStatus,
          ...(presence?.(d.deviceId) ?? { online: false, foreground: false }),
          hasPushToStartToken: Boolean(d.pushToStartToken), activeLiveActivityCount: Object.keys(d.liveActivities).length,
          updatedAt: d.updatedAt, lastErrorAt, lastErrorCode, lastSuccessAt,
        };
      }),
    };
  }

  saveConfig(request: ApnsPushConfigV2UpdateRequest): Promise<void> {
    return this.#ser(async () => {
      const p = ApnsPushConfigV2UpdateRequestSchema.safeParse(request);
      if (!p.success) failStore(400, "invalid_apns_request", "Invalid push configuration.");
      const { pushRelayEnabled: en, contentPreview: cp } = p.data;
      const relayStateChanged = en !== undefined && this.relayStore.enabled !== en;
      const writeRelay = en !== undefined && (relayStateChanged || !this.relayStore.persisted);
      if (cp === undefined || cp === this.#cfg.contentPreview) {
        if (writeRelay) {
          await this.relayStore.setEnabled(en);
          if (relayStateChanged) this.#rotate();
        }
        return;
      }
      const before = writeRelay ? readPushJson(this.#cfgFile, badDisk) : undefined;
      if (before !== undefined && !isObj(before)) throw badDisk();
      const next = { contentPreview: cp, updatedAt: bumpAt(this.#now, this.#cfg.updatedAt) };
      writePushJson(this.#cfgFile, { version: 1, ...next });
      try { if (writeRelay) await this.relayStore.setEnabled(en); }
      catch (err) { if (before) writePushJson(this.#cfgFile, before); else fs.rmSync(this.#cfgFile, { force: true }); throw err; }
      this.#cfg = next; this.#rotate(); this.#opts.onPersist?.({ vaultChanged: false });
    });
  }

  #commitDevices(devices: Record<string, StoredApnsDevice>, tokenGeneration: number) {
    const ext = Object.values(devices).some((d) => d.pushRelay || d.e2ee);
    const rows = ext ? Object.fromEntries(Object.entries(devices).map(([id, d]) =>
      [id, { ...d, tokenHash: sha256(d.apnsToken), tokenPrefix: tokPfx(d.apnsToken) }])) : devices;
    const states = nullDict(this.#states);
    let dirty = false;
    for (const [id, st] of Object.entries(states)) {
      const d = devices[id];
      if (!d) { delete states[id]; dirty = true; }
      else if (d !== this.#devices[id] && st.binding !== delivBind(d)) {
        states[id] = { ...blankState(st), binding: delivBind(d) }; dirty = true;
      }
    }
    if (dirty) this.#writeCache(states);
    try { writePushJson(this.#devFile, { version: ext ? 2 : 1, tokenGeneration, devices: rows }); }
    catch (err) { if (dirty) this.#writeCache(this.#states); throw err; }
    this.#states = states; this.#devices = devices; this.#tokGen = tokenGeneration;
    this.#opts.onPersist?.({ vaultChanged: false });
  }

  #withKeys<T>(ids: string[], upd: KeyUpdate | undefined, commit: () => T): T | Promise<T> {
    const r = this.relayStore, all = upd && !upd.key ? [...ids, upd.id] : ids;
    const rm = all.filter((id) => this.#devices[id]?.e2ee || r.getDeviceE2eeStatus(id) === "ready" ||
      (r.getDeviceE2eeStatus(id) === "locked" && this.#opts.connectionManager.localVault?.entries));
    if (!upd?.key && !rm.length) return commit();
    return (async () => {
      if (!r.vaultAvailable) await r.reloadFromDisk();
      if (!r.vaultAvailable) throw vaultUnavailableError(ApnsStoreError, r.vaultError).error;
      const undo = new Map<string, DevicePushE2eeMaterial | undefined>();
      try {
        if (upd?.key) {
          const prev = r.getDevicePushKey(upd.id);
          await r.saveDevicePushKey(upd.id, upd.key, { resetE2ee: upd.reset });
          if (!prev || prev.kid !== upd.key.kid || prev.keyVersion !== upd.key.keyVersion || prev.pushKeyB64Url !== upd.key.pushKeyB64Url) undo.set(upd.id, prev);
        }
        for (const id of rm) { const prev = r.getDevicePushKey(id); if (await r.deleteDeviceKey(id)) undo.set(id, prev); }
        return commit();
      } catch (err) {
        for (const [id, prev] of undo) {
          if (!prev) await r.deleteDeviceKey(id);
          else await r.saveDevicePushKey(id, { kid: prev.kid, keyVersion: prev.keyVersion, pushKeyB64Url: prev.pushKeyB64Url }, { resetE2ee: true });
        }
        throw err;
      }
    })();
  }

  getDeviceState(id: string): ApnsDeviceState {
    const d = this.getDevice(id), cached = this.#states[id];
    if (!d || !cached) return blankState();
    const { binding, ...state } = cached;
    return binding === delivBind(d) ? state : blankState(state);
  }

  updateDeviceState(id: string, patch: Partial<ApnsDeviceState>): void {
    const d = this.getDevice(id);
    if (!d) return;
    const binding = delivBind(d), cur = this.getDeviceState(id), state = { ...cur, ...patch };
    if ((!this.#states[id] || this.#states[id].binding === binding) && jsonEqual(cur, state)) return;
    const next = Object.assign(nullDict(this.#states), { [id]: { ...state, binding } });
    this.#writeCache(next);
    this.#states = next;
  }

  #assertPaired(id: string) { if (!this.#opts.devices.isMobilePrincipal(id)) failStore(403, "device_revoked", "The paired mobile device is unavailable."); }
  #identity(id: string): Pick<StoredApnsDevice, "platform" | "companionDeviceId"> {
    const m = this.#opts.devices.mobileIdentity?.(id);
    return !m || m.platform === "android" ? {} : compact({ platform: m.platform, companionDeviceId: m.platform === "watchos" ? m.companionDeviceId : undefined });
  }
  #withId(d: StoredApnsDevice): StoredApnsDevice {
    const id = this.#identity(d.deviceId);
    if (id.platform === d.platform && id.companionDeviceId === d.companionDeviceId) return d;
    const { platform: _p, companionDeviceId: _c, ...rest } = d;
    return { ...rest, ...id };
  }
  getDevice(id: string): StoredApnsDevice | undefined { const d = this.#devices[id]; return d && this.#withId(d); }
  listDevices(): StoredApnsDevice[] { return Object.values(this.#devices).map((d) => this.#withId(d)); }
  matchesBundle(d: StoredApnsDevice) { return d.bundleId === apnsBundleForPlatform(DEFAULT_BUNDLE, d.platform ?? "ios"); }

  #routeLabel(d: StoredApnsDevice): RouteLabel {
    if (!this.relayStore.enabled) return "unavailable";
    return d.pushRelay?.origin === this.relayStore.relayOrigin && d.pushRelay.expiresAt > this.#now() ? "pushRelay" : "pending";
  }

  #e2ee(id: string) {
    const meta = this.#devices[id]?.e2ee, k = this.relayStore.getDeviceE2eeMetadata(id);
    const e2ee = k && k.kid === meta?.kid && k.keyVersion === meta.keyVersion ? k : undefined;
    const st = this.relayStore.getDeviceE2eeStatus(id);
    return { ...(e2ee ? { e2ee } : {}), e2eeStatus: st === "ready" && !e2ee ? ("missing" as const) : st };
  }

  getStatus(id: string, opts: ProtocolOpts = {}): MobilePushStatusView {
    const d = this.getDevice(id), v2 = opts.protocolVersion === 2;
    const { lastSuccessAt, lastErrorAt, lastErrorCode } = this.getDeviceState(id);
    const activeRoute = d && v2 && (opts.activeRoute ?? this.#routeLabel(d)) === "pushRelay" ? "pushRelay" : "none";
    return {
      apnsConfigured: false, apnsReady: v2 ? activeRoute === "pushRelay" : false, sandboxReady: false, productionReady: false,
      deviceRegistered: Boolean(d), environment: d?.environment, bundleIdMatches: d ? this.matchesBundle(d) : undefined,
      supportsLiveActivities: d?.supportsLiveActivities, hasPushToStartToken: Boolean(d?.pushToStartToken),
      activeLiveActivityCount: Object.keys(d?.liveActivities ?? {}).length, contentPreview: this.#cfg.contentPreview,
      lastSuccessAt, lastErrorAt, lastErrorCode,
      ...(v2 ? { directReady: false, activeRoute, relayPolicy: this.relayStore.getRelayPolicy(), ...this.#e2ee(id) } : {}),
    };
  }

  registerDevice(
    id: string, req: MobilePushRegisterRequest, opts: ProtocolOpts = {}, activeRoute?: () => MobilePushActiveRoute | undefined,
  ): Promise<MobilePushRegisterResponse> & Partial<MobilePushRegisterResponse> {
    return this.#ser(() => this.#register(id, req, opts, activeRoute), (p, res) => Object.assign(p, res));
  }

  #register(id: string, req: MobilePushRegisterRequest, opts: ProtocolOpts, resolveRoute?: () => MobilePushActiveRoute | undefined) {
    this.#assertPaired(id);
    const v2 = opts.protocolVersion === 2;
    const parsed: ReturnType<typeof MobilePushRegisterRequestSchema.safeParse> = (v2 ? MobilePushRegisterRequestSchema : regBase).safeParse(req);
    if (!parsed.success || !validBundle(req.bundleId)) failStore(400, "invalid_push_registration", "The device registration is invalid.");
    const old = this.getDevice(id), { tokenGeneration: cg, pushRelay, e2ee, resetE2ee, ...input } = parsed.data;
    const ident = this.#identity(id);
    const wrongBundle = apnsBundleForPlatform(DEFAULT_BUNDLE, ident.platform === "watchos" ? "ios" : "watchos");
    if ((input.platform !== undefined && input.platform !== ident.platform) ||
        (input.companionDeviceId !== undefined && input.companionDeviceId !== ident.companionDeviceId) || input.bundleId === wrongBundle) {
      failStore(403, "apns_device_identity_mismatch", "The push registration does not match the paired device.");
    }
    if (pushRelay && pushRelay.origin !== this.relayStore.relayOrigin) failStore(400, "invalid_push_relay_origin", "The relay origin does not match the configured relay.");
    if (cg !== undefined && old?.clientGeneration !== undefined && cg < old.clientGeneration) failStore(409, "stale_token_generation", "A newer device registration exists.");
    const prev = old?.environment === input.environment && old.bundleId === input.bundleId ? old : undefined;
    const oldGrant = prev?.apnsToken === input.apnsToken ? prev.pushRelay : undefined;
    if (pushRelay && oldGrant && !resetE2ee && pushRelay.grantGeneration < oldGrant.grantGeneration) failStore(409, "stale_relay_grant", "A newer relay registration exists.");
    if (pushRelay) this.#opts.connectionManager.rememberSecrets([pushRelay.relayToken]);
    const newStart = input.pushToStartToken === undefined ? prev?.pushToStartToken : input.pushToStartToken;
    const rotated = !prev || prev.apnsToken !== input.apnsToken || prev.pushToStartToken !== newStart || (cg !== undefined && cg !== prev.clientGeneration);
    const device: StoredApnsDevice = {
      ...prev, ...input, ...ident, deviceId: id, pushToStartToken: newStart, locale: input.locale ?? prev?.locale ?? "zh",
      tokenGeneration: rotated ? this.#tokGen + 1 : prev.tokenGeneration, clientGeneration: cg ?? prev?.clientGeneration,
      updatedAt: Math.max(this.#now(), (old?.updatedAt ?? 0) + Number(Boolean(old?.pushRelay))),
      liveActivities: prev?.liveActivities ?? nullDict(), pushRelay: pushRelay ?? oldGrant,
      e2ee: e2ee ? { alg: "A256GCM", kid: e2ee.kid, keyVersion: e2ee.keyVersion } : resetE2ee ? undefined : old?.e2ee,
    };
    return this.#saveDevice(device, e2ee || resetE2ee ? { id, key: e2ee, reset: resetE2ee } : undefined, () => {
      const st = this.getStatus(id, { ...opts, activeRoute: resolveRoute?.() ?? opts.activeRoute });
      return {
        registered: true as const, deviceId: id, environment: device.environment, updatedAt: device.updatedAt,
        tokenGeneration: device.tokenGeneration, apnsConfigured: st.apnsConfigured, apnsReady: st.apnsReady,
        bundleIdMatches: Boolean(st.bundleIdMatches),
        liveActivitySupported: Boolean(device.supportsLiveActivities || newStart || Object.keys(device.liveActivities).length),
        ...(v2 ? { directReady: st.directReady, activeRoute: st.activeRoute, e2eeStatus: st.e2eeStatus, relayPolicy: st.relayPolicy, ...(st.e2ee ? { e2ee: st.e2ee } : {}) } : {}),
      };
    });
  }

  #saveDevice<T>(d: StoredApnsDevice, upd: KeyUpdate | undefined, res: () => T): T | Promise<T> {
    const id = d.deviceId, bind = devBind(d);
    const dupes = this.listDevices().filter((x) => x.deviceId !== id && devBind(x) === bind).map((x) => x.deviceId);
    const done = this.#withKeys(dupes, upd, () => {
      if (!dupes.length && jsonEqual(d, this.#devices[id])) return;
      const next = nullDict(this.#devices);
      for (const dup of dupes) delete next[dup];
      next[id] = d;
      this.#commitDevices(next, Math.max(this.#tokGen, d.tokenGeneration));
    });
    return done instanceof Promise ? done.then(res) : res();
  }

  clearDevicePushRelay(
    id: string, expectedToken?: string, ts?: number,
    opts?: { expectedGrant: Pick<MobilePushRelayRegistration, "grantGeneration" | "expiresAt">; receiptState?: Partial<ApnsDeviceState> },
  ): Promise<boolean> {
    return this.#ser(() => {
      const d = this.getDevice(id), g = opts?.expectedGrant;
      if (!d?.pushRelay || (expectedToken !== undefined && expectedToken !== d.pushRelay.relayToken) ||
          (g && (g.grantGeneration !== d.pushRelay.grantGeneration || g.expiresAt !== d.pushRelay.expiresAt)) ||
          (ts !== undefined && (!isNonNegInt(ts) || ts < d.updatedAt))) return false;
      return this.#saveDevice({ ...d, pushRelay: undefined }, undefined, () => {
        if (opts?.receiptState) this.updateDeviceState(id, opts.receiptState);
        return true;
      });
    });
  }

  removeDevice(id: string, opts?: { allowDeferredVaultCleanup?: boolean }): Promise<void> {
    return this.#ser(() => {
      const drop = () => {
        if (!this.#devices[id]) return;
        const next = nullDict(this.#devices); delete next[id];
        this.#commitDevices(next, this.#tokGen);
      };
      if (!opts?.allowDeferredVaultCleanup) return this.#withKeys([id], undefined, drop);
      drop();
      return this.relayStore.deleteDeviceKey(id).then(() => undefined, (err) => {
        if (!(err instanceof ApnsRelayStoreError) || !VAULT_DEFERRED_CODES.has(err.code)) throw err;
        console.warn("APNs device key cleanup deferred until vault unlock.");
      });
    });
  }

  #saveActs(d: StoredApnsDevice, liveActivities: Record<string, StoredApnsLiveActivity>, gen = this.#tokGen) {
    this.#commitDevices(Object.assign(nullDict(this.#devices), { [d.deviceId]: { ...d, liveActivities } }), Math.max(this.#tokGen, gen));
  }

  registerLiveActivity(id: string, req: MobileLiveActivityRegisterRequest): Promise<void> {
    return this.#ser(() => {
      this.#assertPaired(id);
      const d = this.getDevice(id);
      if (!d) failStore(409, "apns_not_registered", "Register the device before registering a Live Activity.");
      const p = MobileLiveActivityRegisterRequestSchema.safeParse(req);
      if (!p.success) failStore(400, "invalid_live_activity", "The Live Activity registration is invalid.");
      const { tokenGeneration: cg, ...input } = p.data, old = d.liveActivities[input.ticketId];
      if (cg !== undefined && old?.clientGeneration !== undefined && cg < old.clientGeneration) failStore(409, "stale_token_generation", "A newer Live Activity registration exists.");
      const rotated = !old || old.activityId !== input.activityId || old.environment !== input.environment ||
        old.pushToken !== input.pushToken || (cg !== undefined && old.clientGeneration !== cg);
      const updatedAt = Math.max(this.#now(), old?.updatedAt ?? 0);
      if (!rotated && updatedAt === old.updatedAt) return;
      const gen = rotated ? this.#tokGen + 1 : old.tokenGeneration, acts = nullDict(d.liveActivities);
      if (!old && Object.keys(acts).length >= 8) {
        delete acts[Object.values(acts).sort((a, b) => a.updatedAt - b.updatedAt || a.tokenGeneration - b.tokenGeneration)[0]!.ticketId];
      }
      acts[input.ticketId] = { ...input, clientGeneration: cg ?? old?.clientGeneration, tokenGeneration: gen, updatedAt };
      this.#saveActs(d, acts, gen);
    });
  }

  removeLiveActivity(id: string, ticketId: string): Promise<void> {
    return this.#ser(() => {
      const d = this.getDevice(id);
      if (!d?.liveActivities[ticketId]) return;
      const acts = nullDict(d.liveActivities); delete acts[ticketId];
      this.#saveActs(d, acts);
    });
  }
}
