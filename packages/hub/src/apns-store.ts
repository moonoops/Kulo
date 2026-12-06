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
import type { ConnectionSecretFields, LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import {
  VAULT_DEFERRED_CODES, isNonNegInt, jsonEqual, nullDict, readPushJson, vaultUnavailableError, writePushJson,
  type PushVault,
} from "./push-vault-store.js";

const DEFAULT_BUNDLE = "io.kulo.app";
const DEVICE_PREFIX = "apns:device:";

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
    isMobilePrincipal(deviceId: string): boolean;
    mobileIdentity?(deviceId: string): { platform: ApnsPlatform | "android"; companionDeviceId?: string } | undefined;
    chatMessageSource?(deviceId: string): { name: string } | undefined;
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
export interface ApnsDeviceState {
  pendingBadgeCount: number; consecutiveBadTokenErrors: number;
  badTokenRoute?: "direct" | "pushRelay"; lastSuccessAt?: number; lastErrorAt?: number; lastErrorCode?: string;
}

type CachedState = ApnsDeviceState & { binding: string };
type StoreConfig = { contentPreview: ApnsContentPreviewMode; updatedAt?: number };
type RouteLabel = NonNullable<ApnsRegisteredDeviceSummary["route"]>;
type ProtocolOptions = { protocolVersion?: 1 | 2; activeRoute?: MobilePushActiveRoute };
type KeyUpdate = { id: string; key?: MobilePushE2eeRegistration; reset?: boolean };

const registerBase = MobilePushRegisterRequestSchema.omit({ pushRelay: true, e2ee: true, resetE2ee: true });
const storedKeySchema = MobilePushE2eeRegistrationSchema.pick({ alg: true, kid: true, keyVersion: true }).required();
const LEGACY_KEYS = new Set(["version", "contentPreview", "updatedAt", "enabled", "keyId", "teamId", "bundleId", "keyScope", "keyFingerprint", "proxyUrl", "hasProxyAuth"]);

function failRelay(status: number, code: string, msg: string): never { throw new ApnsRelayStoreError(status, code, msg); }
function failStore(status: number, code: string, msg: string): never { throw new ApnsStoreError(status, code, msg); }
const invalidRelayState = () => new ApnsRelayStoreError(500, "push_relay_state_invalid", "The stored relay configuration could not be verified.");
const invalidDisk = () => new ApnsStoreError(500, "apns_state_invalid", "The stored push settings could not be verified.");
const validRelayId = (id: string) => ApnsRouteIdSchema.safeParse(id).success && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,199}$/.test(DEVICE_PREFIX + id);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const tokPrefix = (t: string) => t.slice(0, 8) + "…";
const devBind = (d: StoredApnsDevice) => JSON.stringify([d.platform === "watchos", d.environment, d.bundleId, sha256(d.apnsToken)]);
const delivBind = (d: StoredApnsDevice) => sha256(JSON.stringify([
  d.tokenGeneration, d.environment, d.bundleId, d.apnsToken,
  ...(d.pushRelay ? [d.pushRelay.grantGeneration, d.pushRelay.relayToken, d.pushRelay.expiresAt] : []),
]));
const defaultState = (): ApnsDeviceState => ({ pendingBadgeCount: 0, consecutiveBadTokenErrors: 0 });
const validBundle = (v: string) => v.length <= 255 && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(v);

export function apnsDeviceVaultRef(deviceId: string): string {
  if (!validRelayId(deviceId)) failRelay(400, "invalid_device_id", "Invalid push device identifier.");
  return DEVICE_PREFIX + deviceId;
}

export function resolvePushRelayOrigin(options?: { relayOrigin?: string; env?: NodeJS.ProcessEnv }): string {
  if (options?.relayOrigin !== undefined) {
    const res = PushRelayOriginSchema.safeParse(options.relayOrigin);
    if (!res.success) failRelay(400, "invalid_push_relay_origin", "Expected a canonical HTTPS relay origin.");
    return res.data;
  }
  const res = PushRelayOriginSchema.safeParse((options?.env ?? process.env).KULO_PUSH_RELAY_ORIGIN?.trim());
  return res.success ? res.data : KULO_OFFICIAL_PUSH_RELAY_ORIGIN;
}

const toMaterial = (r: MobilePushE2eeRegistration): DevicePushE2eeMaterial =>
  ({ alg: "A256GCM", ...r, pushKey: Buffer.from(r.pushKeyB64Url, "base64url") });

function parseMaterial(fields?: ConnectionSecretFields): DevicePushE2eeMaterial | undefined {
  if (!fields) return undefined;
  const keyVersion = Number(fields.keyVersion);
  if (String(keyVersion) !== fields.keyVersion) return undefined;
  const r = MobilePushE2eeRegistrationSchema.safeParse({ kid: fields.kid, keyVersion, pushKeyB64Url: fields.pushKeySecret });
  return r.success ? toMaterial(r.data) : undefined;
}

function readRelayConfig(file: string): PushRelayConfig | undefined {
  const raw = readPushJson(file, invalidRelayState, true);
  if (raw === undefined) return undefined;
  const r = PushRelayConfigSchema.safeParse(raw);
  if (!r.success) throw invalidRelayState();
  return r.data;
}

export class ApnsRelayStore {
  readonly ready: Promise<void>;
  readonly #options: ApnsRelayStoreOptions;
  readonly #file: string;
  readonly #origin: string;
  readonly #queue = new SerialQueue();
  #config: PushRelayConfig = DEFAULT_PUSH_RELAY_CONFIG;
  #keys = nullDict<DevicePushE2eeMaterial>();
  #storedRefs?: Set<string>;
  #vaultError?: string = "connection_vault_unavailable";

  constructor(options: ApnsRelayStoreOptions) {
    this.#options = options;
    this.#file = path.join(options.stateDir, "push-relay.json");
    this.#origin = resolvePushRelayOrigin(options);
    this.ready = this.reloadFromDisk();
  }

  get relayOrigin(): string { return this.#origin; }
  get enabled(): boolean { return this.#config.enabled; }
  get vaultAvailable(): boolean { return this.#vaultError === undefined; }
  get vaultError(): string | undefined { return this.#vaultError; }
  getConfig(): PushRelayConfig { return { ...this.#config }; }
  getRelayPolicy(): MobilePushRelayPolicy { return this.enabled ? { enabled: true, origin: this.#origin } : { enabled: false }; }
  listDeviceKeyIds(): string[] { return Object.keys(this.#keys); }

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
    return !this.#storedRefs || this.#storedRefs.has(DEVICE_PREFIX + id) ? "locked" : "missing";
  }

  async #markUnavailable(error?: unknown): Promise<ApnsRelayStoreError> {
    const { code, error: err } = vaultUnavailableError(ApnsRelayStoreError, error);
    this.#vaultError = code; this.#keys = nullDict(); this.#storedRefs = undefined;
    try {
      const refs = await this.#options.connectionManager.localVault?.storedRefs?.();
      if (refs) this.#storedRefs = new Set(refs.filter((r) => r.startsWith(DEVICE_PREFIX)));
    } catch { /* Absence cannot be distinguished from locked without an index. */ }
    return err;
  }

  async #withVault<T>(op: (vault: RelayVault) => Promise<T>): Promise<T> {
    const vault = this.#options.connectionManager.localVault;
    if (!vault) throw await this.#markUnavailable();
    try { return await op(vault); }
    catch (err) { if (err instanceof ConnectionVaultError) throw await this.#markUnavailable(err); throw err; }
  }

  async #loadKeys(vault: RelayVault): Promise<void> {
    const keys = nullDict<DevicePushE2eeMaterial>(), refs = new Set<string>();
    for (const { ref, fields } of await vault.entries()) {
      if (!ref.startsWith(DEVICE_PREFIX)) continue;
      const id = ref.slice(DEVICE_PREFIX.length);
      if (!validRelayId(id)) continue;
      refs.add(ref);
      const key = parseMaterial(fields);
      if (!key) continue;
      this.#options.connectionManager.rememberSecrets([key.pushKeyB64Url]);
      keys[id] = key;
    }
    this.#keys = keys; this.#storedRefs = refs; this.#vaultError = undefined;
  }

  reloadFromDisk(): Promise<void> {
    return this.#queue.run(async () => {
      this.#keys = nullDict(); this.#vaultError = "connection_vault_unavailable";
      this.#config = readRelayConfig(this.#file) ?? DEFAULT_PUSH_RELAY_CONFIG;
      const vault = this.#options.connectionManager.localVault;
      try {
        const st = await vault?.ready();
        if (!vault || !st?.available) { await this.#markUnavailable(st?.error); return; }
        await this.#loadKeys(vault);
      } catch (err) {
        if (!(err instanceof ConnectionVaultError)) throw err;
        const failure = await this.#markUnavailable(err);
        if (!VAULT_DEFERRED_CODES.has(err.code)) throw failure;
      }
    });
  }

  setEnabled(enabled: boolean): Promise<PushRelayConfig> {
    return this.#queue.run(async () => {
      if (typeof enabled !== "boolean") failRelay(400, "invalid_push_relay_config", "Expected a boolean relay setting.");
      const cur = readRelayConfig(this.#file);
      if (cur?.enabled === enabled) { this.#config = cur; return this.getConfig(); }
      const updatedAt = Math.max((this.#options.now ?? Date.now)(), (cur?.updatedAt ?? this.#config.updatedAt ?? -1) + 1);
      const config = PushRelayConfigSchema.parse({ version: 1, enabled, updatedAt });
      writePushJson(this.#file, config);
      this.#config = config;
      this.#options.onPersist?.({ vaultChanged: false });
      return this.getConfig();
    });
  }

  async saveDevicePushKey(
    deviceId: string, registration: MobilePushE2eeRegistration, options?: { resetE2ee?: boolean },
  ): Promise<Pick<DevicePushE2eeMaterial, "kid" | "keyVersion">> {
    const ref = apnsDeviceVaultRef(deviceId);
    const parsed = MobilePushE2eeRegistrationSchema.safeParse(registration);
    if (!parsed.success) failRelay(400, "invalid_e2ee_registration", "Invalid device push key registration.");
    const { kid, keyVersion, pushKeyB64Url } = parsed.data;
    this.#options.connectionManager.rememberSecrets([pushKeyB64Url]);
    const reset = options?.resetE2ee === true;
    return this.#queue.run(() => this.#withVault(async (vault) => {
      const prev = parseMaterial(await vault.get(ref));
      if (!reset && prev && keyVersion < prev.keyVersion) failRelay(409, "stale_e2ee_key_version", "A newer device push key is already registered.");
      const same = !reset && Boolean(prev) && prev!.keyVersion === keyVersion;
      if (same && (kid !== prev!.kid || pushKeyB64Url !== prev!.pushKeyB64Url)) failRelay(409, "e2ee_key_conflict", "This version already identifies another push key.");
      if (!this.vaultAvailable) await this.#loadKeys(vault);
      if (!same) await vault.set(ref, { pushKeySecret: pushKeyB64Url, kid, keyVersion: String(keyVersion) });
      this.#keys[deviceId] = toMaterial(parsed.data);
      this.#storedRefs?.add(ref);
      if (!same) this.#options.onPersist?.({ vaultChanged: true });
      return { kid, keyVersion };
    }));
  }

  deleteDeviceKey(deviceId: string): Promise<boolean> {
    return this.#queue.run(async () => {
      const ref = apnsDeviceVaultRef(deviceId);
      const deleted = this.#options.connectionManager.localVault && await this.#withVault(async (vault) => {
        if (!await vault.get(ref)) return false;
        await vault.delete(ref);
        return true;
      });
      delete this.#keys[deviceId]; this.#storedRefs?.delete(ref);
      if (deleted) this.#options.onPersist?.({ vaultChanged: true });
      return Boolean(deleted);
    });
  }

  clearAllDeviceKeys(): Promise<boolean> {
    return this.#queue.run(async () => {
      let changed = false;
      try {
        if (this.#options.connectionManager.localVault) {
          await this.#withVault(async (vault) => {
            for (const { ref } of await vault.entries()) {
              if (!ref.startsWith(DEVICE_PREFIX)) continue;
              await vault.delete(ref); changed = true;
              delete this.#keys[ref.slice(DEVICE_PREFIX.length)]; this.#storedRefs?.delete(ref);
            }
          });
        }
        this.#keys = nullDict(); this.#storedRefs?.clear();
        return changed;
      } finally { if (changed) this.#options.onPersist?.({ vaultChanged: true }); }
    });
  }
}

function readRec(file: string): Record<string, unknown> | undefined {
  const raw = readPushJson(file, invalidDisk);
  if (raw !== undefined && !isRecord(raw)) throw invalidDisk();
  return raw;
}

function parseConfig(doc: Record<string, unknown>): StoreConfig {
  const { version, contentPreview, updatedAt } = doc;
  if (Object.keys(doc).some((k) => !LEGACY_KEYS.has(k)) ||
      (version !== undefined && version !== 1) || (updatedAt !== undefined && !isNonNegInt(updatedAt))) throw invalidDisk();
  if (contentPreview === undefined) return { contentPreview: "title", updatedAt };
  const p = ApnsContentPreviewModeSchema.safeParse(contentPreview);
  if (!p.success) throw invalidDisk();
  return { contentPreview: p.data, updatedAt };
}

function parseDevice(id: string, raw: unknown, ver: 1 | 2): StoredApnsDevice {
  if (!isRecord(raw)) throw invalidDisk();
  const { deviceId, updatedAt, clientGeneration, liveActivities, pushRelay, e2ee, tokenHash: h, tokenPrefix: p, ...reg } = raw;
  const r = registerBase.safeParse(reg);
  if (deviceId !== id || !r.success || !isNonNegInt(r.data.tokenGeneration) || !isNonNegInt(updatedAt) ||
      (clientGeneration !== undefined && !isNonNegInt(clientGeneration)) || !isRecord(liveActivities) ||
      Object.keys(liveActivities).length > 8 || !validBundle(r.data.bundleId)) throw invalidDisk();
  const relay = MobilePushRelayRegistrationSchema.optional().safeParse(pushRelay);
  const key = storedKeySchema.optional().safeParse(e2ee);
  if (!relay.success || !key.success || (ver === 1 && [pushRelay, e2ee, h, p].some((v) => v !== undefined)) ||
      (ver === 2 && (h !== sha256(r.data.apnsToken) || p !== tokPrefix(r.data.apnsToken)))) throw invalidDisk();
  const activities = nullDict<StoredApnsLiveActivity>();
  for (const [tid, item] of Object.entries(liveActivities)) {
    if (!isRecord(item)) throw invalidDisk();
    const { updatedAt: at, clientGeneration: cg, ...req } = item;
    const ar = MobileLiveActivityRegisterRequestSchema.safeParse(req);
    if (!ar.success || tid !== ar.data.ticketId || !isNonNegInt(at) || !isNonNegInt(ar.data.tokenGeneration) ||
        (cg !== undefined && !isNonNegInt(cg))) throw invalidDisk();
    activities[tid] = { ...ar.data, tokenGeneration: ar.data.tokenGeneration, updatedAt: at, clientGeneration: cg };
  }
  return {
    ...r.data, tokenGeneration: r.data.tokenGeneration, deviceId: id, locale: r.data.locale ?? "zh",
    updatedAt, clientGeneration, liveActivities: activities, pushRelay: relay.data, e2ee: key.data,
  };
}

export class ApnsStore {
  readonly ready: Promise<void>;
  readonly relayStore: ApnsRelayStore;
  readonly #opts: ApnsStoreOptions;
  readonly #now: () => number;
  readonly #configFile: string;
  readonly #devicesFile: string;
  readonly #cacheFile: string;
  #pending?: Promise<void>;
  #config: StoreConfig = { contentPreview: "title" };
  #generation = 0;
  #tokenGen = 0;
  #devices = nullDict<StoredApnsDevice>();
  #states = nullDict<CachedState>();

  constructor(options: ApnsStoreOptions) {
    this.#opts = options;
    this.#now = options.now ?? Date.now;
    this.#configFile = path.join(options.stateDir, "apns-config.json");
    this.#devicesFile = path.join(options.stateDir, "apns-devices.json");
    this.#cacheFile = path.join(options.stateDir, "cache", "apns-runtime-state.json");
    const v = options.connectionManager.localVault;
    this.relayStore = options.relayStore ?? new ApnsRelayStore({
      ...options,
      connectionManager: {
        localVault: v?.entries ? (v as PushVault & Pick<LocalConnectionVault, "entries">) : undefined,
        rememberSecrets: (vals) => options.connectionManager.rememberSecrets(vals),
      },
    });
    this.ready = this.#load(() => this.relayStore.ready);
  }

  get credentialGeneration(): number { return this.#generation; }
  getContentPreview(): ApnsContentPreviewMode { return this.#config.contentPreview; }
  reloadFromDisk(): Promise<void> { return this.#load(() => this.relayStore.reloadFromDisk()); }
  #rotate(): void { this.#generation++; this.#opts.onCredentialsChanged?.(this.#generation); }

  #serialize<T>(op: () => T | Promise<T>, onSync?: (p: Promise<T>, v: T) => void): Promise<T> {
    const mapErr = (e: unknown) => { throw e instanceof ApnsRelayStoreError ? new ApnsStoreError(e.status, e.code, e.message) : e; };
    try {
      const res = this.#pending ? this.#pending.then(op) : op();
      if (!(res instanceof Promise)) { const p = Promise.resolve(res); onSync?.(p, res); return p; }
      const work = res.catch(mapErr);
      const done = () => { if (this.#pending === settled) this.#pending = undefined; };
      const settled = work.then(done, done);
      this.#pending = settled;
      return work;
    } catch (e) { return Promise.reject(e).catch(mapErr); }
  }

  #load(loadRelay: () => Promise<void>): Promise<void> {
    return this.#serialize(async () => {
      this.#rotate();
      await loadRelay();
      await this.#loadDevices();
      this.#loadCache();
      const disk = readRec(this.#configFile);
      this.#config = disk ? parseConfig(disk) : { contentPreview: "title" };
    });
  }

  async #loadDevices(): Promise<void> {
    const doc = readRec(this.#devicesFile), devices = nullDict<StoredApnsDevice>();
    let high = this.#tokenGen, removed = false;
    if (doc) {
      if ((doc.version !== 1 && doc.version !== 2) || !isRecord(doc.devices) || !isNonNegInt(doc.tokenGeneration) ||
          Object.keys(doc).some((k) => !["version", "devices", "tokenGeneration"].includes(k))) throw invalidDisk();
      const diskGen = doc.tokenGeneration;
      high = Math.max(high, diskGen);
      const byBind = new Map<string, StoredApnsDevice>();
      for (const [id, val] of Object.entries(doc.devices)) {
        const d = this.#withIdentity(parseDevice(id, val, doc.version));
        if (d.pushRelay) this.#opts.connectionManager.rememberSecrets([d.pushRelay.relayToken]);
        if (!this.#opts.devices.isMobilePrincipal(id)) { removed = true; continue; }
        if (d.tokenGeneration > diskGen || Object.values(d.liveActivities).some((a) => a.tokenGeneration > diskGen)) throw invalidDisk();
        const k = devBind(d), prev = byBind.get(k);
        if (prev) { removed = true; if (prev.tokenGeneration >= d.tokenGeneration) continue; delete devices[prev.deviceId]; }
        byBind.set(k, d); devices[id] = d;
      }
    }
    const orphans = this.relayStore.listDeviceKeyIds().filter((id) => !devices[id]?.e2ee);
    await this.#withKeys(orphans, undefined, () => {
      if (removed) this.#commitDevices(devices, high);
      else { this.#devices = devices; this.#tokenGen = high; }
    });
  }

  #loadCache(): void {
    const doc = readRec(this.#cacheFile), states = nullDict<CachedState>();
    if (doc && (doc.version !== 1 || !isRecord(doc.devices))) throw invalidDisk();
    let changed = false;
    for (const [id, v] of Object.entries(doc?.devices ?? {})) {
      const d = this.#devices[id];
      if (!d) { changed = true; continue; }
      if (!isRecord(v) || !isNonNegInt(v.pendingBadgeCount) || v.pendingBadgeCount > 99 || !isNonNegInt(v.consecutiveBadTokenErrors) ||
          (v.lastSuccessAt !== undefined && !isNonNegInt(v.lastSuccessAt)) ||
          (v.badTokenRoute !== undefined && v.badTokenRoute !== "direct" && v.badTokenRoute !== "pushRelay") ||
          (v.lastErrorAt !== undefined && !isNonNegInt(v.lastErrorAt)) ||
          (v.lastErrorCode !== undefined && typeof v.lastErrorCode !== "string")) throw invalidDisk();
      const binding = delivBind(d);
      if (v.binding === binding) {
        states[id] = {
          binding, pendingBadgeCount: v.pendingBadgeCount, consecutiveBadTokenErrors: v.consecutiveBadTokenErrors,
          badTokenRoute: v.badTokenRoute, lastErrorAt: v.lastErrorAt, lastSuccessAt: v.lastSuccessAt, lastErrorCode: v.lastErrorCode,
        };
      } else { states[id] = { ...defaultState(), binding, pendingBadgeCount: v.pendingBadgeCount }; changed = true; }
    }
    this.#states = states;
    if (changed) writePushJson(this.#cacheFile, { version: 1, devices: states });
  }

  getConfigView(
    canManageApnsCredentials: boolean,
    presence?: (id: string) => { online: boolean; foreground: boolean },
    resolveRoute?: (id: string) => RouteLabel,
  ): ApnsPushConfigView {
    return {
      canManageApnsCredentials, contentPreview: this.#config.contentPreview,
      vaultAvailable: this.relayStore.vaultAvailable, vaultError: this.relayStore.vaultError,
      updatedAt: this.#config.updatedAt, pushRelayEnabled: this.relayStore.enabled,
      relayPolicy: this.relayStore.getRelayPolicy(),
      registeredDevices: this.listDevices().map((d) => {
        const { lastErrorAt, lastErrorCode, lastSuccessAt } = this.getDeviceState(d.deviceId);
        return {
          deviceId: d.deviceId, deviceName: this.#opts.devices.chatMessageSource?.(d.deviceId)?.name ?? d.deviceId,
          environment: d.environment, bundleId: d.bundleId, tokenPrefix: tokPrefix(d.apnsToken),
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
    return this.#serialize(async () => {
      const parsed = ApnsPushConfigV2UpdateRequestSchema.safeParse(request);
      if (!parsed.success) failStore(400, "invalid_apns_request", "Invalid push configuration.");
      const { pushRelayEnabled, contentPreview } = parsed.data;
      const relayChanged = pushRelayEnabled !== undefined && this.relayStore.enabled !== pushRelayEnabled;
      if (contentPreview === undefined || contentPreview === this.#config.contentPreview) {
        if (relayChanged) { await this.relayStore.setEnabled(pushRelayEnabled); this.#rotate(); }
        return;
      }
      const before = relayChanged ? readRec(this.#configFile) : undefined;
      const next: StoreConfig = { contentPreview, updatedAt: Math.max(this.#now(), (this.#config.updatedAt ?? -1) + 1) };
      writePushJson(this.#configFile, { version: 1, ...next });
      try { if (relayChanged) await this.relayStore.setEnabled(pushRelayEnabled); }
      catch (err) { if (before) writePushJson(this.#configFile, before); else fs.rmSync(this.#configFile, { force: true }); throw err; }
      this.#config = next; this.#rotate(); this.#opts.onPersist?.({ vaultChanged: false });
    });
  }

  #commitDevices(devices: Record<string, StoredApnsDevice>, tokenGeneration: number): void {
    const ext = Object.values(devices).some((d) => d.pushRelay || d.e2ee);
    const rows = ext ? Object.fromEntries(Object.entries(devices).map(([id, d]) =>
      [id, { ...d, tokenHash: sha256(d.apnsToken), tokenPrefix: tokPrefix(d.apnsToken) }])) : devices;
    const states = nullDict(this.#states);
    let cacheChanged = false;
    for (const [id, st] of Object.entries(states)) {
      const d = devices[id];
      if (!d) { delete states[id]; cacheChanged = true; }
      else if (d !== this.#devices[id] && st.binding !== delivBind(d)) {
        states[id] = { ...defaultState(), binding: delivBind(d), pendingBadgeCount: st.pendingBadgeCount }; cacheChanged = true;
      }
    }
    if (cacheChanged) writePushJson(this.#cacheFile, { version: 1, devices: states });
    try { writePushJson(this.#devicesFile, { version: ext ? 2 : 1, tokenGeneration, devices: rows }); }
    catch (err) { if (cacheChanged) writePushJson(this.#cacheFile, { version: 1, devices: this.#states }); throw err; }
    this.#states = states; this.#devices = devices; this.#tokenGen = tokenGeneration;
    this.#opts.onPersist?.({ vaultChanged: false });
  }

  #withKeys<T>(ids: string[], update: KeyUpdate | undefined, commit: () => T): T | Promise<T> {
    const relay = this.relayStore;
    const allIds = update && !update.key ? [...ids, update.id] : ids;
    const remove = allIds.filter((id) => this.#devices[id]?.e2ee || relay.getDeviceE2eeStatus(id) === "ready" ||
      (relay.getDeviceE2eeStatus(id) === "locked" && this.#opts.connectionManager.localVault?.entries));
    if (!update?.key && !remove.length) return commit();
    return (async () => {
      if (!relay.vaultAvailable) await relay.reloadFromDisk();
      if (!relay.vaultAvailable) throw vaultUnavailableError(ApnsStoreError, relay.vaultError).error;
      const undo = new Map<string, DevicePushE2eeMaterial | undefined>();
      try {
        if (update?.key) {
          const prev = relay.getDevicePushKey(update.id);
          await relay.saveDevicePushKey(update.id, update.key, { resetE2ee: update.reset });
          if (!prev || prev.kid !== update.key.kid || prev.keyVersion !== update.key.keyVersion || prev.pushKeyB64Url !== update.key.pushKeyB64Url) {
            undo.set(update.id, prev);
          }
        }
        for (const id of remove) {
          const prev = relay.getDevicePushKey(id);
          if (await relay.deleteDeviceKey(id)) undo.set(id, prev);
        }
        return commit();
      } catch (err) {
        for (const [id, prev] of undo) {
          if (!prev) await relay.deleteDeviceKey(id);
          else await relay.saveDevicePushKey(id, { kid: prev.kid, keyVersion: prev.keyVersion, pushKeyB64Url: prev.pushKeyB64Url }, { resetE2ee: true });
        }
        throw err;
      }
    })();
  }

  getDeviceState(id: string): ApnsDeviceState {
    const d = this.getDevice(id), cached = this.#states[id];
    if (!d || !cached) return defaultState();
    const { binding, ...state } = cached;
    return binding === delivBind(d) ? state : { ...defaultState(), pendingBadgeCount: state.pendingBadgeCount };
  }

  updateDeviceState(id: string, patch: Partial<ApnsDeviceState>): void {
    const d = this.getDevice(id);
    if (!d) return;
    const binding = delivBind(d), cur = this.getDeviceState(id), state = { ...cur, ...patch };
    if ((!this.#states[id] || this.#states[id].binding === binding) && jsonEqual(cur, state)) return;
    const next = Object.assign(nullDict(this.#states), { [id]: { ...state, binding } });
    writePushJson(this.#cacheFile, { version: 1, devices: next });
    this.#states = next;
  }

  #assertPaired(id: string): void {
    if (!this.#opts.devices.isMobilePrincipal(id)) failStore(403, "device_revoked", "The paired mobile device is unavailable.");
  }

  #identity(id: string): Pick<StoredApnsDevice, "platform" | "companionDeviceId"> {
    const m = this.#opts.devices.mobileIdentity?.(id);
    return !m || m.platform === "android" ? {} : compact({ platform: m.platform, companionDeviceId: m.platform === "watchos" ? m.companionDeviceId : undefined });
  }

  #withIdentity(d: StoredApnsDevice): StoredApnsDevice {
    const id = this.#identity(d.deviceId);
    if (id.platform === d.platform && id.companionDeviceId === d.companionDeviceId) return d;
    const { platform: _p, companionDeviceId: _c, ...rest } = d;
    return { ...rest, ...id };
  }

  getDevice(id: string): StoredApnsDevice | undefined { const d = this.#devices[id]; return d && this.#withIdentity(d); }
  listDevices(): StoredApnsDevice[] { return Object.values(this.#devices).map((d) => this.#withIdentity(d)); }
  matchesBundle(d: StoredApnsDevice): boolean { return d.bundleId === apnsBundleForPlatform(DEFAULT_BUNDLE, d.platform ?? "ios"); }

  #routeLabel(d: StoredApnsDevice): RouteLabel {
    if (!this.relayStore.enabled) return "unavailable";
    return d.pushRelay?.origin === this.relayStore.relayOrigin && d.pushRelay.expiresAt > this.#now() ? "pushRelay" : "pending";
  }

  #e2ee(id: string) {
    const meta = this.#devices[id]?.e2ee, key = this.relayStore.getDeviceE2eeMetadata(id);
    const e2ee = key && key.kid === meta?.kid && key.keyVersion === meta.keyVersion ? key : undefined;
    const status = this.relayStore.getDeviceE2eeStatus(id);
    return { ...(e2ee ? { e2ee } : {}), e2eeStatus: status === "ready" && !e2ee ? ("missing" as const) : status };
  }

  getStatus(id: string, options: ProtocolOptions = {}): MobilePushStatusView {
    const d = this.getDevice(id), v2 = options.protocolVersion === 2;
    const { lastSuccessAt, lastErrorAt, lastErrorCode } = this.getDeviceState(id);
    const activeRoute = d && v2 && (options.activeRoute ?? this.#routeLabel(d)) === "pushRelay" ? "pushRelay" : "none";
    return {
      apnsConfigured: false, apnsReady: v2 ? activeRoute === "pushRelay" : false, sandboxReady: false, productionReady: false,
      deviceRegistered: Boolean(d), environment: d?.environment, bundleIdMatches: d ? this.matchesBundle(d) : undefined,
      supportsLiveActivities: d?.supportsLiveActivities, hasPushToStartToken: Boolean(d?.pushToStartToken),
      activeLiveActivityCount: Object.keys(d?.liveActivities ?? {}).length, contentPreview: this.#config.contentPreview,
      lastSuccessAt, lastErrorAt, lastErrorCode,
      ...(v2 ? { directReady: false, activeRoute, relayPolicy: this.relayStore.getRelayPolicy(), ...this.#e2ee(id) } : {}),
    };
  }

  registerDevice(
    id: string, request: MobilePushRegisterRequest, options: ProtocolOptions = {}, activeRoute?: () => MobilePushActiveRoute | undefined,
  ): Promise<MobilePushRegisterResponse> & Partial<MobilePushRegisterResponse> {
    return this.#serialize(() => this.#register(id, request, options, activeRoute), (p, res) => Object.assign(p, res));
  }

  #register(id: string, req: MobilePushRegisterRequest, opts: ProtocolOptions, resolveRoute?: () => MobilePushActiveRoute | undefined) {
    this.#assertPaired(id);
    const v2 = opts.protocolVersion === 2;
    const parsed: ReturnType<typeof MobilePushRegisterRequestSchema.safeParse> =
      (v2 ? MobilePushRegisterRequestSchema : registerBase).safeParse(req);
    if (!parsed.success || !validBundle(req.bundleId)) failStore(400, "invalid_push_registration", "The device registration is invalid.");
    const old = this.getDevice(id), { tokenGeneration: cg, pushRelay, e2ee, resetE2ee, ...input } = parsed.data;
    const identity = this.#identity(id);
    const wrongBundle = apnsBundleForPlatform(DEFAULT_BUNDLE, identity.platform === "watchos" ? "ios" : "watchos");
    if ((input.platform !== undefined && input.platform !== identity.platform) ||
        (input.companionDeviceId !== undefined && input.companionDeviceId !== identity.companionDeviceId) || input.bundleId === wrongBundle) {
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
      ...prev, ...input, ...identity, deviceId: id, pushToStartToken: newStart, locale: input.locale ?? prev?.locale ?? "zh",
      tokenGeneration: rotated ? this.#tokenGen + 1 : prev.tokenGeneration, clientGeneration: cg ?? prev?.clientGeneration,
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

  #saveDevice<T>(device: StoredApnsDevice, update: KeyUpdate | undefined, result: () => T): T | Promise<T> {
    const id = device.deviceId, bind = devBind(device);
    const dupes = this.listDevices().filter((d) => d.deviceId !== id && devBind(d) === bind).map((d) => d.deviceId);
    const done = this.#withKeys(dupes, update, () => {
      if (!dupes.length && jsonEqual(device, this.#devices[id])) return;
      const next = nullDict(this.#devices);
      for (const dup of dupes) delete next[dup];
      next[id] = device;
      this.#commitDevices(next, Math.max(this.#tokenGen, device.tokenGeneration));
    });
    return done instanceof Promise ? done.then(result) : result();
  }

  clearDevicePushRelay(
    id: string, expectedRelayToken?: string, timestamp?: number,
    options?: { expectedGrant: Pick<MobilePushRelayRegistration, "grantGeneration" | "expiresAt">; receiptState?: Partial<ApnsDeviceState> },
  ): Promise<boolean> {
    return this.#serialize(() => {
      const d = this.getDevice(id), g = options?.expectedGrant;
      if (!d?.pushRelay || (expectedRelayToken !== undefined && expectedRelayToken !== d.pushRelay.relayToken) ||
          (g && (g.grantGeneration !== d.pushRelay.grantGeneration || g.expiresAt !== d.pushRelay.expiresAt)) ||
          (timestamp !== undefined && (!isNonNegInt(timestamp) || timestamp < d.updatedAt))) return false;
      return this.#saveDevice({ ...d, pushRelay: undefined }, undefined, () => {
        if (options?.receiptState) this.updateDeviceState(id, options.receiptState);
        return true;
      });
    });
  }

  removeDevice(id: string, options?: { allowDeferredVaultCleanup?: boolean }): Promise<void> {
    return this.#serialize(() => {
      const drop = () => {
        if (!this.#devices[id]) return;
        const next = nullDict(this.#devices);
        delete next[id];
        this.#commitDevices(next, this.#tokenGen);
      };
      if (!options?.allowDeferredVaultCleanup) return this.#withKeys([id], undefined, drop);
      drop();
      return this.relayStore.deleteDeviceKey(id).then(() => undefined, (err) => {
        if (!(err instanceof ApnsRelayStoreError) || !VAULT_DEFERRED_CODES.has(err.code)) throw err;
        console.warn("APNs device key cleanup deferred until vault unlock.");
      });
    });
  }

  #saveActivities(d: StoredApnsDevice, liveActivities: Record<string, StoredApnsLiveActivity>, gen = this.#tokenGen): void {
    this.#commitDevices(Object.assign(nullDict(this.#devices), { [d.deviceId]: { ...d, liveActivities } }), Math.max(this.#tokenGen, gen));
  }

  registerLiveActivity(id: string, request: MobileLiveActivityRegisterRequest): Promise<void> {
    return this.#serialize(() => {
      this.#assertPaired(id);
      const d = this.getDevice(id);
      if (!d) failStore(409, "apns_not_registered", "Register the device before registering a Live Activity.");
      const p = MobileLiveActivityRegisterRequestSchema.safeParse(request);
      if (!p.success) failStore(400, "invalid_live_activity", "The Live Activity registration is invalid.");
      const { tokenGeneration: cg, ...input } = p.data, old = d.liveActivities[input.ticketId];
      if (cg !== undefined && old?.clientGeneration !== undefined && cg < old.clientGeneration) failStore(409, "stale_token_generation", "A newer Live Activity registration exists.");
      const rotated = !old || old.activityId !== input.activityId || old.environment !== input.environment ||
        old.pushToken !== input.pushToken || (cg !== undefined && old.clientGeneration !== cg);
      const updatedAt = Math.max(this.#now(), old?.updatedAt ?? 0);
      if (!rotated && updatedAt === old.updatedAt) return;
      const gen = rotated ? this.#tokenGen + 1 : old.tokenGeneration, activities = nullDict(d.liveActivities);
      if (!old && Object.keys(activities).length >= 8) {
        const oldest = Object.values(activities).sort((a, b) => a.updatedAt - b.updatedAt || a.tokenGeneration - b.tokenGeneration)[0]!;
        delete activities[oldest.ticketId];
      }
      activities[input.ticketId] = { ...input, clientGeneration: cg ?? old?.clientGeneration, tokenGeneration: gen, updatedAt };
      this.#saveActivities(d, activities, gen);
    });
  }

  removeLiveActivity(id: string, ticketId: string): Promise<void> {
    return this.#serialize(() => {
      const d = this.getDevice(id);
      if (!d?.liveActivities[ticketId]) return;
      const activities = nullDict(d.liveActivities);
      delete activities[ticketId];
      this.#saveActivities(d, activities);
    });
  }
}
