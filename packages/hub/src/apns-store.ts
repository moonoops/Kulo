import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import {
  apnsBundleForPlatform, ApnsContentPreviewModeSchema, ApnsPushConfigV2UpdateRequestSchema,
  MobileLiveActivityRegisterRequestSchema, MobilePushE2eeRegistrationSchema, MobilePushRegisterRequestSchema,
  MobilePushRelayRegistrationSchema,
  type ApnsContentPreviewMode, type ApnsPlatform, type ApnsPushConfigV2UpdateRequest, type ApnsPushConfigView,
  type ApnsRegisteredDeviceSummary, type MobilePushActiveRoute, type MobilePushE2eeRegistration,
  type MobilePushRelayRegistration, type MobileLiveActivityRegisterRequest, type MobilePushRegisterRequest,
  type MobilePushRegisterResponse, type MobilePushStatusView,
} from "@kulo/protocol";
import type { LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";
import { ApnsRelayStore, ApnsRelayStoreError, type DevicePushE2eeMaterial } from "./apns-relay-store.js";

const defaultBundle = "io.kulo.app";

type Vault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "ready"> & Partial<Pick<LocalConnectionVault, "entries" | "storedRefs">>;
export interface ApnsStoreOptions {
  stateDir: string;
  devices: {
    isMobilePrincipal(deviceId: string): boolean;
    mobileIdentity?(deviceId: string): { platform: ApnsPlatform | "android"; companionDeviceId?: string } | undefined;
    chatMessageSource?(deviceId: string): { name: string } | undefined;
  };
  connectionManager: { readonly localVault?: Vault; rememberSecrets(values: readonly string[]): void };
  relayStore?: ApnsRelayStore;
  onPersist?: (info?: { vaultChanged?: boolean }) => void;
  onCredentialsChanged?: (generation: number) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export class ApnsStoreError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApnsStoreError";
  }
}

export interface StoredApnsLiveActivity extends MobileLiveActivityRegisterRequest {
  tokenGeneration: number;
  clientGeneration?: number;
  updatedAt: number;
}
type StoredKey = Pick<DevicePushE2eeMaterial, "alg" | "kid" | "keyVersion">;
export interface StoredApnsDevice extends Omit<MobilePushRegisterRequest, "e2ee" | "resetE2ee"> {
  e2ee?: StoredKey;
  deviceId: string;
  tokenGeneration: number;
  clientGeneration?: number;
  locale: "zh" | "en";
  updatedAt: number;
  liveActivities: Record<string, StoredApnsLiveActivity>;
}
export interface ApnsDeviceState {
  pendingBadgeCount: number;
  consecutiveBadTokenErrors: number;
  badTokenRoute?: "direct" | "pushRelay";
  lastSuccessAt?: number;
  lastErrorAt?: number;
  lastErrorCode?: string;
}
type CachedDeviceState = ApnsDeviceState & { binding: string };
type StoreConfig = { contentPreview: ApnsContentPreviewMode; updatedAt?: number };
type RouteLabel = NonNullable<ApnsRegisteredDeviceSummary["route"]>;
type DevicePresence = (deviceId: string) => { online: boolean; foreground: boolean };
type ProtocolOptions = { protocolVersion?: 1 | 2; activeRoute?: MobilePushActiveRoute };
type KeyUpdate = { id: string; key?: MobilePushE2eeRegistration; reset?: boolean };

const registerBase = MobilePushRegisterRequestSchema.omit({ pushRelay: true, e2ee: true, resetE2ee: true });
const storedKey = MobilePushE2eeRegistrationSchema.pick({ alg: true, kid: true, keyVersion: true }).required();
const legacyConfigKeys = new Set([
  "version", "contentPreview", "updatedAt",
  "enabled", "keyId", "teamId", "bundleId", "keyScope", "keyFingerprint", "proxyUrl", "hasProxyAuth",
]);
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const tokenPrefix = (token: string) => token.slice(0, 8) + "…";
const deviceBinding = (d: StoredApnsDevice) => JSON.stringify([d.platform === "watchos", d.environment, d.bundleId, tokenHash(d.apnsToken)]);
const defaultConfig = (): StoreConfig => ({ contentPreview: "title" });
const defaultState = (): ApnsDeviceState => ({ pendingBadgeCount: 0, consecutiveBadTokenErrors: 0 });
function deliveryBinding(device: StoredApnsDevice): string {
  const binding = [device.tokenGeneration, device.environment, device.bundleId, device.apnsToken];
  if (device.pushRelay) binding.push(device.pushRelay.grantGeneration, device.pushRelay.relayToken, device.pushRelay.expiresAt);
  return createHash("sha256").update(JSON.stringify(binding)).digest("hex");
}
const invalidConfigRequest = () => new ApnsStoreError(400, "invalid_apns_request", "Invalid push configuration.");
const invalidDisk = () => new ApnsStoreError(500, "apns_state_invalid", "The stored push settings could not be verified.");
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const unsigned = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const dict = <T>(values?: Record<string, T>): Record<string, T> => Object.assign(Object.create(null), values);
const equal = (a: unknown, b: unknown) =>
  isDeepStrictEqual(JSON.parse(JSON.stringify(a) ?? "null"), JSON.parse(JSON.stringify(b) ?? "null"));
const bundleIdIsValid = (value: string) => value.length <= 255 && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(value);

function vaultFailure(error?: unknown) {
  const codes = ["connection_vault_locked", "connection_vault_key_missing", "connection_vault_corrupt",
    "connection_vault_io", "connection_vault_invalid_input", "connection_vault_busy"] as const;
  const code = error instanceof ConnectionVaultError ? error.code :
    codes.find(candidate => error === candidate || error === new ConnectionVaultError(candidate).message) ?? "connection_vault_unavailable";
  return new ApnsStoreError(503, code, new ConnectionVaultError(code).message);
}

function readDoc(filename: string): Record<string, unknown> | undefined {
  try {
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw invalidDisk();
      const parsed: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (!record(parsed)) throw invalidDisk();
      return parsed;
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw invalidDisk();
  }
}

function writeDoc(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(value) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, filename);
  } finally { fs.rmSync(temp, { force: true }); }
}

function readConfig(doc: Record<string, unknown>): StoreConfig {
  const { version, contentPreview, updatedAt } = doc;
  if (Object.keys(doc).some(key => !legacyConfigKeys.has(key))) throw invalidDisk();
  if ((version !== undefined && version !== 1) || (updatedAt !== undefined && !unsigned(updatedAt))) throw invalidDisk();
  const preview = contentPreview === undefined ? defaultConfig().contentPreview : ApnsContentPreviewModeSchema.safeParse(contentPreview);
  if (typeof preview !== "string" && !preview.success) throw invalidDisk();
  return { contentPreview: typeof preview === "string" ? preview : preview.data, updatedAt };
}

function storedDevice(id: string, raw: unknown, version: 1 | 2): StoredApnsDevice {
  if (!record(raw)) throw invalidDisk();
  const { deviceId, updatedAt, clientGeneration, liveActivities, pushRelay, e2ee, tokenHash: hash, tokenPrefix: prefix, ...registration } = raw;
  const input = registerBase.safeParse(registration);
  if (deviceId !== id || !input.success || !unsigned(input.data.tokenGeneration) || !unsigned(updatedAt) ||
      (clientGeneration !== undefined && !unsigned(clientGeneration)) || !record(liveActivities) ||
      Object.keys(liveActivities).length > 8 || !bundleIdIsValid(input.data.bundleId)) throw invalidDisk();
  const relay = MobilePushRelayRegistrationSchema.optional().safeParse(pushRelay), key = storedKey.optional().safeParse(e2ee);
  if (!relay.success || !key.success || (version === 1 && [pushRelay, e2ee, hash, prefix].some(v => v !== undefined)) ||
      (version === 2 && (hash !== tokenHash(input.data.apnsToken) || prefix !== tokenPrefix(input.data.apnsToken)))) throw invalidDisk();
  const activities = dict<StoredApnsLiveActivity>();
  for (const [ticketId, item] of Object.entries(liveActivities)) {
    if (!record(item)) throw invalidDisk();
    const { updatedAt: at, clientGeneration: client, ...request } = item;
    const result = MobileLiveActivityRegisterRequestSchema.safeParse(request);
    if (!result.success || ticketId !== result.data.ticketId || !unsigned(at) || !unsigned(result.data.tokenGeneration) ||
        (client !== undefined && !unsigned(client))) throw invalidDisk();
    activities[ticketId] = { ...result.data, tokenGeneration: result.data.tokenGeneration, updatedAt: at, clientGeneration: client };
  }
  return { ...input.data, tokenGeneration: input.data.tokenGeneration, deviceId: id, locale: input.data.locale ?? "zh",
    updatedAt, clientGeneration, liveActivities: activities, pushRelay: relay.data, e2ee: key.data };
}

export class ApnsStore {
  readonly ready: Promise<void>;
  readonly relayStore: ApnsRelayStore;
  readonly #options: ApnsStoreOptions;
  readonly #now: () => number;
  readonly #configFile: string;
  readonly #devicesFile: string;
  readonly #cacheFile: string;
  #pending?: Promise<void>;
  #config = defaultConfig();
  #generation = 0;
  #tokenGeneration = 0;
  #devices = dict<StoredApnsDevice>();
  #states = dict<CachedDeviceState>();

  constructor(options: ApnsStoreOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#configFile = path.join(options.stateDir, "apns-config.json");
    this.#devicesFile = path.join(options.stateDir, "apns-devices.json");
    this.#cacheFile = path.join(options.stateDir, "cache", "apns-runtime-state.json");
    const vault = options.connectionManager.localVault;
    this.relayStore = options.relayStore ?? new ApnsRelayStore({ ...options, connectionManager: {
      localVault: vault?.entries ? vault as Vault & Pick<LocalConnectionVault, "entries"> : undefined, rememberSecrets: this.#remember,
    } });
    this.ready = this.#load(() => this.relayStore.ready);
  }

  get credentialGeneration(): number { return this.#generation; }
  #rotate(): void {
    this.#generation++;
    this.#options.onCredentialsChanged?.(this.#generation);
  }
  #remember = (values: string[]) => this.#options.connectionManager.rememberSecrets(values);
  #serialize<T>(operation: () => T | Promise<T>, onSync?: (completed: Promise<T>, value: T) => void): Promise<T> {
    const translate = (error: unknown) => { throw error instanceof ApnsRelayStoreError ? new ApnsStoreError(error.status, error.code, error.message) : error; };
    try {
      const result = this.#pending ? this.#pending.then(operation) : operation();
      if (!(result instanceof Promise)) {
        const completed = Promise.resolve(result);
        onSync?.(completed, result);
        return completed;
      }
      const work = result.catch(translate);
      const release = () => { if (this.#pending === settled) this.#pending = undefined; };
      const settled = work.then(release, release);
      this.#pending = settled;
      return work;
    } catch (error) { return Promise.reject(error).catch(translate); }
  }

  async #loadDevices(): Promise<void> {
    const doc = readDoc(this.#devicesFile);
    const devices = dict<StoredApnsDevice>();
    let high = this.#tokenGeneration;
    let removed = false;
    if (doc) {
      if ((doc.version !== 1 && doc.version !== 2) || !record(doc.devices) || !unsigned(doc.tokenGeneration) ||
          Object.keys(doc).some(key => !["version", "devices", "tokenGeneration"].includes(key))) throw invalidDisk();
      const diskGeneration = doc.tokenGeneration;
      high = Math.max(high, diskGeneration);
      const bindings = new Map<string, StoredApnsDevice>();
      for (const [id, value] of Object.entries(doc.devices)) {
        const device = this.#withPairingIdentity(storedDevice(id, value, doc.version));
        if (device.pushRelay) this.#remember([device.pushRelay.relayToken]);
        if (!this.#options.devices.isMobilePrincipal(id)) { removed = true; continue; }
        if (device.tokenGeneration > diskGeneration || Object.values(device.liveActivities).some(a => a.tokenGeneration > diskGeneration)) throw invalidDisk();
        const key = deviceBinding(device);
        const previous = bindings.get(key);
        if (previous) {
          removed = true;
          if (previous.tokenGeneration >= device.tokenGeneration) continue;
          delete devices[previous.deviceId];
        }
        bindings.set(key, device);
        devices[id] = device;
      }
    }
    const orphanKeys = this.relayStore.listDeviceKeyIds().filter(id => !devices[id]?.e2ee);
    await this.#withKeys(orphanKeys, undefined, () => {
      if (removed) this.#commitDevices(devices, high);
      else { this.#devices = devices; this.#tokenGeneration = high; }
    });
  }

  #loadCache(): void {
    const doc = readDoc(this.#cacheFile);
    const states = dict<CachedDeviceState>();
    if (doc && (doc.version !== 1 || !record(doc.devices))) throw invalidDisk();
    let changed = false;
    for (const [id, value] of Object.entries(doc?.devices ?? {})) {
      const device = this.#devices[id];
      if (!device) { changed = true; continue; }
      if (!record(value) || !unsigned(value.pendingBadgeCount) || value.pendingBadgeCount > 99 ||
          !unsigned(value.consecutiveBadTokenErrors) || (value.lastSuccessAt !== undefined && !unsigned(value.lastSuccessAt)) ||
          (value.badTokenRoute !== undefined && value.badTokenRoute !== "direct" && value.badTokenRoute !== "pushRelay") ||
          (value.lastErrorAt !== undefined && !unsigned(value.lastErrorAt)) ||
          (value.lastErrorCode !== undefined && typeof value.lastErrorCode !== "string")) throw invalidDisk();
      const binding = deliveryBinding(device);
      if (value.binding === binding) {
        states[id] = { binding, pendingBadgeCount: value.pendingBadgeCount, consecutiveBadTokenErrors: value.consecutiveBadTokenErrors,
          badTokenRoute: value.badTokenRoute,
          lastErrorAt: value.lastErrorAt, lastSuccessAt: value.lastSuccessAt, lastErrorCode: value.lastErrorCode };
      } else {
        states[id] = { ...defaultState(), binding, pendingBadgeCount: value.pendingBadgeCount };
        changed = true;
      }
    }
    this.#states = states;
    if (changed) this.#writeCache(states);
  }

  reloadFromDisk(): Promise<void> {
    return this.#load(() => this.relayStore.reloadFromDisk());
  }

  #load(loadRelay: () => Promise<void>): Promise<void> {
    return this.#serialize(async () => {
      this.#rotate();
      await loadRelay();
      await this.#loadDevices();
      this.#loadCache();
      const disk = readDoc(this.#configFile);
      this.#config = disk ? readConfig(disk) : defaultConfig();
    });
  }

  getContentPreview(): ApnsContentPreviewMode { return this.#config.contentPreview; }

  getConfigView(canManageApnsCredentials: boolean, presence?: DevicePresence, resolveDeviceRoute?: (id: string) => RouteLabel): ApnsPushConfigView {
    const registeredDevices = this.listDevices().map(d => {
      const { lastErrorAt, lastErrorCode, lastSuccessAt } = this.getDeviceState(d.deviceId);
      return { deviceId: d.deviceId, deviceName: this.#options.devices.chatMessageSource?.(d.deviceId)?.name ?? d.deviceId,
        environment: d.environment, bundleId: d.bundleId, tokenPrefix: tokenPrefix(d.apnsToken),
        platform: d.platform ?? "ios", route: resolveDeviceRoute?.(d.deviceId) ?? this.#routeLabel(d), relayExpiresAt: d.pushRelay?.expiresAt,
        e2eeKeyId: d.e2ee?.kid, e2eeStatus: this.#e2ee(d.deviceId).e2eeStatus,
        ...(presence?.(d.deviceId) ?? { online: false, foreground: false }), hasPushToStartToken: !!d.pushToStartToken,
        activeLiveActivityCount: Object.keys(d.liveActivities).length, updatedAt: d.updatedAt, lastErrorAt, lastErrorCode, lastSuccessAt };
    });
    return {
      canManageApnsCredentials,
      contentPreview: this.#config.contentPreview,
      vaultAvailable: this.relayStore.vaultAvailable,
      vaultError: this.relayStore.vaultError,
      updatedAt: this.#config.updatedAt,
      pushRelayEnabled: this.relayStore.enabled,
      relayPolicy: this.relayStore.getRelayPolicy(),
      registeredDevices,
    };
  }

  saveConfig(request: ApnsPushConfigV2UpdateRequest): Promise<void> {
    return this.#serialize(async () => {
      const parsed = ApnsPushConfigV2UpdateRequestSchema.safeParse(request);
      if (!parsed.success) throw invalidConfigRequest();
      const { pushRelayEnabled, contentPreview } = parsed.data;
      const relayChanged = pushRelayEnabled !== undefined && this.relayStore.enabled !== pushRelayEnabled;
      const previewChanged = contentPreview !== undefined && contentPreview !== this.#config.contentPreview;
      if (!previewChanged) {
        if (relayChanged) {
          await this.relayStore.setEnabled(pushRelayEnabled);
          this.#rotate();
        }
        return;
      }
      const before = relayChanged ? readDoc(this.#configFile) : undefined;
      const next: StoreConfig = {
        contentPreview,
        updatedAt: Math.max(this.#now(), (this.#config.updatedAt ?? -1) + 1),
      };
      writeDoc(this.#configFile, { version: 1, ...next });
      try {
        if (relayChanged) await this.relayStore.setEnabled(pushRelayEnabled);
      } catch (error) {
        if (before) writeDoc(this.#configFile, before);
        else fs.rmSync(this.#configFile, { force: true });
        throw error;
      }
      this.#config = next;
      this.#rotate();
      this.#options.onPersist?.({ vaultChanged: false });
    });
  }

  #commitDevices(devices: Record<string, StoredApnsDevice>, tokenGeneration: number): void {
    const extended = Object.values(devices).some(device => device.pushRelay || device.e2ee);
    const rows = extended ? Object.fromEntries(Object.entries(devices).map(([id, d]) =>
      [id, { ...d, tokenHash: tokenHash(d.apnsToken), tokenPrefix: tokenPrefix(d.apnsToken) }])) : devices;
    const states = dict(this.#states);
    let cacheChanged = false;
    for (const [id, state] of Object.entries(states)) {
      const device = devices[id];
      if (device) {
        if (device === this.#devices[id]) continue;
        const binding = deliveryBinding(device);
        if (state.binding === binding) continue;
        states[id] = { ...defaultState(), binding, pendingBadgeCount: state.pendingBadgeCount };
      } else delete states[id];
      cacheChanged = true;
    }
    if (cacheChanged) this.#writeCache(states);
    try { writeDoc(this.#devicesFile, { version: extended ? 2 : 1, tokenGeneration, devices: rows }); }
    catch (error) {
      if (cacheChanged) this.#writeCache(this.#states);
      throw error;
    }
    this.#states = states;
    this.#devices = devices;
    this.#tokenGeneration = tokenGeneration;
    this.#options.onPersist?.({ vaultChanged: false });
  }

  #withKeys<T>(ids: string[], update: KeyUpdate | undefined, commit: () => T, all = false): T | Promise<T> {
    const relay = this.relayStore;
    if (update && !update.key) ids = [...ids, update.id];
    const remove = ids.filter(id => this.#devices[id]?.e2ee || relay.getDeviceE2eeStatus(id) === "ready" ||
      (relay.getDeviceE2eeStatus(id) === "locked" && this.#options.connectionManager.localVault?.entries));
    if (!update?.key && !remove.length && !all) return commit();
    return (async () => {
      if (!relay.vaultAvailable) await relay.reloadFromDisk();
      if (!relay.vaultAvailable && (update?.key || remove.length || (all && this.listDevices().some(d => d.e2ee)))) throw vaultFailure(relay.vaultError);
      const undo = new Map<string, DevicePushE2eeMaterial | undefined>();
      try {
        if (update?.key) {
          const previous = relay.getDevicePushKey(update.id);
          await relay.saveDevicePushKey(update.id, update.key, { resetE2ee: update.reset });
          if (!previous || previous.kid !== update.key.kid || previous.keyVersion !== update.key.keyVersion ||
              previous.pushKeyB64Url !== update.key.pushKeyB64Url) undo.set(update.id, previous);
        }
        if (all) {
          for (const id of relay.listDeviceKeyIds()) undo.set(id, relay.getDevicePushKey(id));
          await relay.clearAllDeviceKeys();
        } else for (const id of remove) {
          const previous = relay.getDevicePushKey(id);
          if (await relay.deleteDeviceKey(id)) undo.set(id, previous);
        }
        return commit();
      } catch (error) {
        for (const [id, previous] of undo) {
          if (!previous) await relay.deleteDeviceKey(id);
          else {
            const { kid, keyVersion, pushKeyB64Url } = previous;
            await relay.saveDevicePushKey(id, { kid, keyVersion, pushKeyB64Url }, { resetE2ee: true });
          }
        }
        throw error;
      }
    })();
  }

  #writeCache(states: Record<string, CachedDeviceState>): void {
    writeDoc(this.#cacheFile, { version: 1, devices: states });
  }

  getDeviceState(id: string): ApnsDeviceState {
    const device = this.getDevice(id), cached = this.#states[id];
    if (!device || !cached) return defaultState();
    const { binding, ...state } = cached;
    if (binding === deliveryBinding(device)) return state;
    return { ...defaultState(), pendingBadgeCount: state.pendingBadgeCount };
  }

  updateDeviceState(id: string, patch: Partial<ApnsDeviceState>): void {
    const device = this.getDevice(id);
    if (!device) return;
    const binding = deliveryBinding(device);
    const current = this.getDeviceState(id);
    const state = { ...current, ...patch };
    if ((!this.#states[id] || this.#states[id].binding === binding) && equal(current, state)) return;
    const next = dict(this.#states);
    next[id] = { ...state, binding };
    this.#writeCache(next);
    this.#states = next;
  }

  #paired(id: string): void {
    if (!this.#options.devices.isMobilePrincipal(id)) throw new ApnsStoreError(403, "device_revoked", "The paired mobile device is unavailable.");
  }

  #pairingIdentity(id: string): Pick<StoredApnsDevice, "platform" | "companionDeviceId"> {
    const identity = this.#options.devices.mobileIdentity?.(id);
    if (!identity || identity.platform === "android") return {};
    return identity.platform === "watchos" && identity.companionDeviceId
      ? { platform: identity.platform, companionDeviceId: identity.companionDeviceId } : { platform: identity.platform };
  }

  #withPairingIdentity(device: StoredApnsDevice): StoredApnsDevice {
    const identity = this.#pairingIdentity(device.deviceId);
    if (identity.platform === device.platform && identity.companionDeviceId === device.companionDeviceId) return device;
    const { platform, companionDeviceId, ...registration } = device;
    return { ...registration, ...identity };
  }

  getDevice(id: string): StoredApnsDevice | undefined {
    const device = this.#devices[id];
    return device && this.#withPairingIdentity(device);
  }
  listDevices(): StoredApnsDevice[] { return Object.values(this.#devices).map(device => this.#withPairingIdentity(device)); }
  matchesBundle(device: StoredApnsDevice): boolean {
    return device.bundleId === apnsBundleForPlatform(defaultBundle, device.platform ?? "ios");
  }
  #routeLabel(d: StoredApnsDevice): RouteLabel {
    if (!this.relayStore.enabled) return "unavailable";
    return d.pushRelay?.origin === this.relayStore.relayOrigin && d.pushRelay.expiresAt > this.#now() ? "pushRelay" : "pending";
  }
  #e2ee(id: string) {
    const meta = this.#devices[id]?.e2ee, key = this.relayStore.getDeviceE2eeMetadata(id);
    const e2ee = key && key.kid === meta?.kid && key.keyVersion === meta.keyVersion ? key : undefined;
    const status = this.relayStore.getDeviceE2eeStatus(id);
    return { ...(e2ee && { e2ee }), e2eeStatus: status === "ready" && !e2ee ? "missing" as const : status };
  }

  getStatus(id: string, options: ProtocolOptions = {}): MobilePushStatusView {
    const d = this.getDevice(id);
    const v2 = options.protocolVersion === 2;
    const bundleIdMatches = d ? this.matchesBundle(d) : undefined;
    const { lastSuccessAt, lastErrorAt, lastErrorCode } = this.getDeviceState(id);
    const label = d && v2 && (options.activeRoute ?? this.#routeLabel(d));
    const activeRoute = label === "pushRelay" ? "pushRelay" : "none";
    return {
      apnsConfigured: false,
      apnsReady: v2 ? activeRoute === "pushRelay" : false,
      sandboxReady: false,
      productionReady: false,
      deviceRegistered: !!d,
      environment: d?.environment,
      bundleIdMatches,
      supportsLiveActivities: d?.supportsLiveActivities,
      hasPushToStartToken: !!d?.pushToStartToken,
      activeLiveActivityCount: Object.keys(d?.liveActivities ?? {}).length,
      contentPreview: this.#config.contentPreview,
      lastSuccessAt,
      lastErrorAt,
      lastErrorCode,
      ...(v2 && {
        directReady: false,
        activeRoute,
        relayPolicy: this.relayStore.getRelayPolicy(),
        ...this.#e2ee(id),
      }),
    };
  }

  registerDevice(id: string, request: MobilePushRegisterRequest, options: ProtocolOptions = {},
    activeRoute?: () => MobilePushActiveRoute | undefined): Promise<MobilePushRegisterResponse> & Partial<MobilePushRegisterResponse> {
    return this.#serialize(() => this.#register(id, request, options, activeRoute), (completed, response) => Object.assign(completed, response));
  }

  #register(id: string, request: MobilePushRegisterRequest, options: ProtocolOptions, resolveRoute?: () => MobilePushActiveRoute | undefined) {
    this.#paired(id);
    const v2 = options.protocolVersion === 2;
    const parsed: ReturnType<typeof MobilePushRegisterRequestSchema.safeParse> = (v2 ? MobilePushRegisterRequestSchema : registerBase).safeParse(request);
    if (!parsed.success || !bundleIdIsValid(request.bundleId)) throw new ApnsStoreError(400, "invalid_push_registration", "The device registration is invalid.");
    const old = this.getDevice(id);
    const { tokenGeneration: clientGeneration, pushRelay, e2ee, resetE2ee, ...input } = parsed.data;
    const identity = this.#pairingIdentity(id);
    const otherBundle = apnsBundleForPlatform(defaultBundle, identity.platform === "watchos" ? "ios" : "watchos");
    if ((input.platform !== undefined && input.platform !== identity.platform) ||
        (input.companionDeviceId !== undefined && input.companionDeviceId !== identity.companionDeviceId) || input.bundleId === otherBundle)
      throw new ApnsStoreError(403, "apns_device_identity_mismatch", "The push registration does not match the paired device.");
    if (pushRelay && pushRelay.origin !== this.relayStore.relayOrigin)
      throw new ApnsStoreError(400, "invalid_push_relay_origin", "The relay origin does not match the configured relay.");
    if (clientGeneration !== undefined && old?.clientGeneration !== undefined && clientGeneration < old.clientGeneration)
      throw new ApnsStoreError(409, "stale_token_generation", "A newer device registration exists.");
    const previous = old?.environment === input.environment && old.bundleId === input.bundleId ? old : undefined;
    const oldGrant = previous?.apnsToken === input.apnsToken ? previous.pushRelay : undefined;
    if (pushRelay && oldGrant && !resetE2ee && pushRelay.grantGeneration < oldGrant.grantGeneration)
      throw new ApnsStoreError(409, "stale_relay_grant", "A newer relay registration exists.");
    if (pushRelay) this.#remember([pushRelay.relayToken]);
    const newStart = input.pushToStartToken === undefined ? previous?.pushToStartToken : input.pushToStartToken;
    const rotated = !previous || previous.apnsToken !== input.apnsToken || previous.pushToStartToken !== newStart ||
      (clientGeneration !== undefined && clientGeneration !== previous.clientGeneration);
    const device: StoredApnsDevice = { ...previous, ...input, ...identity, deviceId: id, pushToStartToken: newStart,
      locale: input.locale ?? previous?.locale ?? "zh", tokenGeneration: rotated ? this.#tokenGeneration + 1 : previous.tokenGeneration,
      clientGeneration: clientGeneration ?? previous?.clientGeneration,
      updatedAt: Math.max(this.#now(), (old?.updatedAt ?? 0) + Number(!!old?.pushRelay)),
      liveActivities: previous?.liveActivities ?? dict(), pushRelay: pushRelay ?? oldGrant,
      e2ee: e2ee ? { alg: "A256GCM", kid: e2ee.kid, keyVersion: e2ee.keyVersion } : resetE2ee ? undefined : old?.e2ee };
    return this.#saveDevice(device, e2ee || resetE2ee ? { id, key: e2ee, reset: resetE2ee } : undefined, () => {
      const { apnsConfigured, apnsReady, bundleIdMatches, directReady, activeRoute, relayPolicy, e2eeStatus, e2ee: confirmed } =
        this.getStatus(id, { ...options, activeRoute: resolveRoute?.() ?? options.activeRoute });
      return { registered: true as const, deviceId: id, environment: device.environment, updatedAt: device.updatedAt,
        tokenGeneration: device.tokenGeneration, apnsConfigured, apnsReady, bundleIdMatches: !!bundleIdMatches,
        liveActivitySupported: !!(device.supportsLiveActivities || newStart || Object.keys(device.liveActivities).length),
        ...(v2 && { directReady, activeRoute, e2eeStatus, relayPolicy, ...(confirmed && { e2ee: confirmed }) }) };
    });
  }

  #saveDevice<T>(device: StoredApnsDevice, update: KeyUpdate | undefined, result: () => T): T | Promise<T> {
    const id = device.deviceId, binding = deviceBinding(device);
    const duplicates = this.listDevices().filter(d => d.deviceId !== id && deviceBinding(d) === binding).map(d => d.deviceId);
    const committed = this.#withKeys(duplicates, update, () => {
      if (duplicates.length || !equal(device, this.#devices[id])) {
        const next = dict(this.#devices);
        for (const duplicate of duplicates) delete next[duplicate];
        next[id] = device;
        this.#commitDevices(next, Math.max(this.#tokenGeneration, device.tokenGeneration));
      }
    });
    return committed instanceof Promise ? committed.then(result) : result();
  }

  clearDevicePushRelay(id: string, expectedRelayToken?: string, timestamp?: number,
    options?: { expectedGrant: Pick<MobilePushRelayRegistration, "grantGeneration" | "expiresAt">; receiptState?: Partial<ApnsDeviceState> }): Promise<boolean> {
    return this.#serialize(() => {
      const d = this.getDevice(id), expectedGrant = options?.expectedGrant;
      if (!d?.pushRelay || (expectedRelayToken !== undefined && expectedRelayToken !== d.pushRelay.relayToken) ||
          (expectedGrant && (expectedGrant.grantGeneration !== d.pushRelay.grantGeneration || expectedGrant.expiresAt !== d.pushRelay.expiresAt)) ||
          (timestamp !== undefined && (!unsigned(timestamp) || timestamp < d.updatedAt))) return false;
      return this.#saveDevice({ ...d, pushRelay: undefined }, undefined, () => {
        if (options?.receiptState) this.updateDeviceState(id, options.receiptState);
        return true;
      });
    });
  }

  removeDevice(id: string, options?: { allowDeferredVaultCleanup?: boolean }): Promise<void> {
    return this.#serialize(() => this.#removeDevice(id, options?.allowDeferredVaultCleanup));
  }

  #removeDevice(id: string, allowDeferredVaultCleanup = false) {
    const removeRegistration = () => {
      if (!this.#devices[id]) return;
      const next = dict(this.#devices);
      delete next[id];
      this.#commitDevices(next, this.#tokenGeneration);
    };
    if (!allowDeferredVaultCleanup) return this.#withKeys([id], undefined, removeRegistration);
    removeRegistration();
    return this.relayStore.deleteDeviceKey(id).then(() => undefined, error => {
      if (!(error instanceof ApnsRelayStoreError) ||
          !["connection_vault_locked", "connection_vault_unavailable", "connection_vault_key_missing"].includes(error.code)) throw error;
      console.warn("APNs device key cleanup deferred until vault unlock.");
    });
  }

  registerLiveActivity(id: string, request: MobileLiveActivityRegisterRequest): Promise<void> {
    return this.#serialize(() => this.#registerActivity(id, request));
  }

  #registerActivity(id: string, request: MobileLiveActivityRegisterRequest): void {
    this.#paired(id);
    const device = this.getDevice(id);
    if (!device) throw new ApnsStoreError(409, "apns_not_registered", "Register the device before registering a Live Activity.");
    const parsed = MobileLiveActivityRegisterRequestSchema.safeParse(request);
    if (!parsed.success) throw new ApnsStoreError(400, "invalid_live_activity", "The Live Activity registration is invalid.");
    const { tokenGeneration: clientGeneration, ...input } = parsed.data;
    const old = device.liveActivities[input.ticketId];
    if (clientGeneration !== undefined && old?.clientGeneration !== undefined && clientGeneration < old.clientGeneration)
      throw new ApnsStoreError(409, "stale_token_generation", "A newer Live Activity registration exists.");
    const rotated = !old || old.activityId !== input.activityId || old.environment !== input.environment || old.pushToken !== input.pushToken ||
      (clientGeneration !== undefined && old.clientGeneration !== clientGeneration);
    const updatedAt = Math.max(this.#now(), old?.updatedAt ?? 0);
    if (!rotated && updatedAt === old.updatedAt) return;
    const generation = rotated ? this.#tokenGeneration + 1 : old.tokenGeneration;
    const activities = dict(device.liveActivities);
    if (!old && Object.keys(activities).length >= 8) {
      const oldest = Object.values(activities).sort((a, b) => a.updatedAt - b.updatedAt || a.tokenGeneration - b.tokenGeneration)[0]!;
      delete activities[oldest.ticketId];
    }
    activities[input.ticketId] = { ...input, clientGeneration: clientGeneration ?? old?.clientGeneration, tokenGeneration: generation, updatedAt };
    this.#commitLiveActivities(device, activities, Math.max(this.#tokenGeneration, generation));
  }

  removeLiveActivity(id: string, ticketId: string): Promise<void> {
    return this.#serialize(() => {
      const device = this.getDevice(id);
      if (!device?.liveActivities[ticketId]) return;
      const activities = dict(device.liveActivities);
      delete activities[ticketId];
      this.#commitLiveActivities(device, activities, this.#tokenGeneration);
    });
  }

  #commitLiveActivities(device: StoredApnsDevice, activities: StoredApnsDevice["liveActivities"], tokenGeneration: number): void {
    this.#commitDevices(Object.assign(dict(this.#devices), { [device.deviceId]: { ...device, liveActivities: activities } }), tokenGeneration);
  }
}
