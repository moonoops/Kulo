import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from "node:crypto";
import {
  apnsBundleForPlatform, ApnsPushConfigUpdateRequestSchema, ApnsPushConfigV2UpdateRequestSchema,
  MobileLiveActivityRegisterRequestSchema, MobilePushE2eeRegistrationSchema, MobilePushRegisterRequestSchema, MobilePushRelayRegistrationSchema,
  type ApnsContentPreviewMode, type ApnsEnvironment, type ApnsPlatform, type ApnsPushConfigV2UpdateRequest, type ApnsPushConfigView,
  type ApnsRegisteredDeviceSummary, type MobilePushActiveRoute, type MobilePushE2eeRegistration, type MobilePushRelayRegistration,
  type MobileLiveActivityRegisterRequest, type MobilePushRegisterRequest, type MobilePushRegisterResponse, type MobilePushStatusView,
} from "@kulo/protocol";
import type { LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";
import { ApnsRelayStore, ApnsRelayStoreError, type DevicePushE2eeMaterial } from "./apns-relay-store.js";

const keyRef = "apns:auth-key";
const maxKeyBytes = 8192;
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
  onCredentialsChanged?: (generation: number, directBindingChanged: boolean) => void;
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
type StoreConfig = Pick<ApnsPushConfigView, "enabled" | "keyId" | "teamId" | "bundleId" | "keyScope" | "contentPreview" |
  "keyFingerprint" | "proxyUrl" | "updatedAt"> & { hasProxyAuth: boolean };
type KeyMaterial = { pem: string; privateKey: KeyObject; fingerprint: string };
type RouteLabel = NonNullable<ApnsRegisteredDeviceSummary["route"]>;
type DevicePresence = (deviceId: string) => { online: boolean; foreground: boolean };
type ProtocolOptions = { protocolVersion?: 1 | 2; activeRoute?: MobilePushActiveRoute };
type KeyUpdate = { id: string; key?: MobilePushE2eeRegistration; reset?: boolean };
const registerBase = MobilePushRegisterRequestSchema.omit({ pushRelay: true, e2ee: true, resetE2ee: true });
const storedKey = MobilePushE2eeRegistrationSchema.pick({ alg: true, kid: true, keyVersion: true }).required();
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const tokenPrefix = (token: string) => token.slice(0, 8) + "…";
const deviceBinding = (d: StoredApnsDevice) => JSON.stringify([d.platform === "watchos", d.environment, d.bundleId, tokenHash(d.apnsToken)]);
const defaultConfig = (): StoreConfig => ({
  enabled: false, bundleId: defaultBundle, keyScope: "both", contentPreview: "title", hasProxyAuth: false,
});
const defaultState = (): ApnsDeviceState => ({ pendingBadgeCount: 0, consecutiveBadTokenErrors: 0 });
function deliveryBinding(device: StoredApnsDevice): string {
  // Keep the original digest for direct-only registrations and their existing delivery caches.
  const binding = [device.tokenGeneration, device.environment, device.bundleId, device.apnsToken];
  if (device.pushRelay) binding.push(device.pushRelay.grantGeneration, device.pushRelay.relayToken, device.pushRelay.expiresAt);
  return createHash("sha256").update(JSON.stringify(binding)).digest("hex");
}
const missingKey = () => new ApnsStoreError(400, "invalid_apns_credentials", "A valid PKCS#8 P-256 APNs key and Apple identifiers are required.");
const invalidProxy = () => new ApnsStoreError(400, "invalid_apns_proxy", "Use an HTTP or HTTPS proxy origin.");
const invalidDisk = () => new ApnsStoreError(500, "apns_state_invalid", "The stored push settings could not be verified.");
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const unsigned = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const dict = <T>(values?: Record<string, T>): Record<string, T> => Object.assign(Object.create(null), values);
// Compare the persisted JSON shape: optional undefined fields and object key order are immaterial.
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

function parseKey(raw: string, remember: (values: string[]) => void): KeyMaterial {
  const pem = raw.replace(/\r\n/g, "\n").trim();
  const lines = pem.split("\n");
  remember([raw, pem, ...lines.filter(line => /^[a-zA-Z0-9+/]+=*$/.test(line))]);
  if (Buffer.byteLength(raw) > maxKeyBytes || lines[0] !== "-----BEGIN PRIVATE KEY-----" ||
      lines.at(-1) !== "-----END PRIVATE KEY-----" || !lines.slice(1, -1).every(line => /^[a-zA-Z0-9+/]+=*$/.test(line))) throw missingKey();
  try {
    const privateKey = createPrivateKey({ key: pem, format: "pem" });
    if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        sign("sha256", Buffer.from("kulo-apns-verify"), { key: privateKey, dsaEncoding: "ieee-p1363" }).length !== 64) throw missingKey();
    const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });
    return { pem, privateKey, fingerprint: createHash("sha256").update(spki).digest("hex").slice(0, 12) };
  } catch { throw missingKey(); }
}

function parseProxy(raw: string, remember: (values: string[]) => void): { origin: string; secret?: string } {
  try {
    const url = new URL(raw);
    if (/^socks/i.test(url.protocol)) throw new ApnsStoreError(400, "apns_proxy_scheme_unsupported", "SOCKS proxies are unsupported. Select an HTTP CONNECT proxy.");
    if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash || url.pathname !== "/" || /[\\\x00-\x20\x7f]/.test(raw)) throw invalidProxy();
    if (!(url.username || url.password)) return { origin: url.origin };
    const username = decodeURIComponent(url.username), password = decodeURIComponent(url.password);
    const auth = `${username}:${password}`, basic = Buffer.from(auth).toString("base64");
    remember([raw, url.href, url.username, username, url.password, password, auth, basic, `Basic ${basic}`].filter(Boolean));
    if (/[\r\n\x00]/.test(auth)) throw invalidProxy();
    return { origin: url.origin, secret: url.href };
  } catch (error) { throw error instanceof ApnsStoreError ? error : invalidProxy(); }
}

function readEnvironmentKey(file: string): string {
  try {
    // O_NONBLOCK avoids waiting if a FIFO is swapped into place between lstat and open.
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > maxKeyBytes) throw missingKey();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > maxKeyBytes) throw missingKey();
      const bytes = Buffer.alloc(maxKeyBytes + 1);
      let used = 0;
      while (used < bytes.length) {
        const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
        if (!count) break;
        used += count;
      }
      if (used > maxKeyBytes) throw missingKey();
      return bytes.toString("utf8", 0, used);
    } finally { fs.closeSync(fd); }
  } catch { throw missingKey(); }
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
  const { version, keyFingerprint, hasProxyAuth, updatedAt, ...metadata } = doc;
  const config = ApnsPushConfigUpdateRequestSchema.omit({ privateKeyPem: true }).safeParse(metadata);
  if ((version !== undefined && version !== 1) || !config.success ||
      (keyFingerprint !== undefined && (typeof keyFingerprint !== "string" || !/^[0-9a-f]{12}$/.test(keyFingerprint))) ||
      (updatedAt !== undefined && !unsigned(updatedAt)) || (hasProxyAuth !== undefined && typeof hasProxyAuth !== "boolean")) throw invalidDisk();
  const { proxyUrl, ...fields } = config.data;
  if ((proxyUrl && new URL(proxyUrl).origin !== proxyUrl) || (fields.bundleId && !bundleIdIsValid(fields.bundleId))) throw invalidDisk();
  return { ...defaultConfig(), ...fields, proxyUrl: proxyUrl ?? undefined, keyFingerprint, hasProxyAuth: hasProxyAuth === true, updatedAt };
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
  #configOnDisk = false;
  #source: ApnsPushConfigView["source"] = "none";
  #key?: KeyMaterial;
  #proxySecret?: string;
  #generation = 0;
  #tokenGeneration = 0;
  #devices = dict<StoredApnsDevice>();
  #states = dict<CachedDeviceState>();
  #lastConfigError?: string;
  #lastConfigErrorAt?: number;
  #vaultError?: ApnsStoreError;
  #vaultAvailable = false;

  constructor(options: ApnsStoreOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#configFile = path.join(options.stateDir, "apns-config.json");
    this.#devicesFile = path.join(options.stateDir, "apns-devices.json");
    this.#cacheFile = path.join(options.stateDir, "cache", "apns-runtime-state.json");
    const vault = options.connectionManager.localVault;
    this.relayStore = options.relayStore ?? new ApnsRelayStore({ ...options, connectionManager: {
      // Legacy direct-only embedders expose individual Vault operations but cannot enumerate device keys.
      localVault: vault?.entries ? vault as Vault & Pick<LocalConnectionVault, "entries"> : undefined, rememberSecrets: this.#remember,
    } });
    this.ready = this.#load(() => this.relayStore.ready);
  }

  get credentialGeneration(): number { return this.#generation; }
  #rotate(directBindingChanged = true): void {
    this.#generation++;
    this.#options.onCredentialsChanged?.(this.#generation, directBindingChanged);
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
    // A device can register a new APNs token without an E2EE key while cleanup is deferred.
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
          badTokenRoute: value.badTokenRoute ?? (value.consecutiveBadTokenErrors ? "direct" : undefined),
          lastErrorAt: value.lastErrorAt, lastSuccessAt: value.lastSuccessAt, lastErrorCode: value.lastErrorCode };
      } else {
        // A promoted registration can come from a different Hub while this cache stays local.
        states[id] = { ...defaultState(), binding, pendingBadgeCount: value.pendingBadgeCount };
        changed = true;
      }
    }
    if ((doc?.lastConfigError !== undefined && typeof doc.lastConfigError !== "string") ||
        (doc?.lastConfigErrorAt !== undefined && !unsigned(doc.lastConfigErrorAt))) throw invalidDisk();
    this.#states = states;
    this.#lastConfigError = doc?.lastConfigError;
    this.#lastConfigErrorAt = doc?.lastConfigErrorAt;
    if (changed) this.#writeCache(states, this.#lastConfigError, this.#lastConfigErrorAt);
  }

  reloadFromDisk(): Promise<void> {
    return this.#load(() => this.relayStore.reloadFromDisk());
  }
  #load(loadRelay: () => Promise<void>): Promise<void> {
    return this.#serialize(async () => {
      this.#key = undefined;
      this.#proxySecret = undefined;
      this.#rotate();
      await loadRelay();
      await this.#loadDevices();
      this.#loadCache();
      const disk = readDoc(this.#configFile);
      this.#configOnDisk = !!disk && Object.keys(disk).some(k => !["version", "contentPreview", "updatedAt"].includes(k));
      this.#config = disk ? readConfig(disk) : defaultConfig();
      this.#source = this.#config.keyFingerprint || this.#config.keyId || this.#config.hasProxyAuth ? "vault" : "none";
      try {
        const secrets = await this.#readVault();
        if (this.#configOnDisk || secrets) {
          this.#loadStoredSecrets(secrets);
        } else {
          this.#loadEnvironment();
        }
        if (this.#lastConfigError === "invalid_apns_credentials" || this.#lastConfigError === "invalid_apns_proxy")
          this.setLastConfigError(undefined);
      } catch (error) {
        this.#key = undefined;
        this.#proxySecret = undefined;
        if (!(error instanceof ApnsStoreError)) throw error;
        if (error !== this.#vaultError) this.setLastConfigError(error.code);
      }
    });
  }

  async #readVault(): Promise<Record<string, string> | undefined> {
    const vault = this.#options.connectionManager.localVault;
    this.#vaultAvailable = false;
    this.#vaultError = undefined;
    if (!vault) { this.#vaultError = vaultFailure(); return undefined; }
    try {
      const status = await vault.ready();
      this.#vaultAvailable = status.available;
      if (!status.available) this.#vaultError = vaultFailure(status.error);
      // An empty vault can prove the ref absent even if no OS keychain is available for writes.
      return await vault.get(keyRef);
    } catch (error) {
      this.#vaultAvailable = false;
      this.#vaultError = vaultFailure(error);
      throw this.#vaultError;
    }
  }

  #loadStoredSecrets(secrets?: Record<string, string>): void {
    const key = secrets?.privateKey ? parseKey(secrets.privateKey, this.#remember) : undefined;
    const proxy = secrets?.proxyUrl ? parseProxy(secrets.proxyUrl, this.#remember) : undefined;
    if (!this.#vaultAvailable && (key || this.#config.keyFingerprint || this.#config.hasProxyAuth)) throw this.#vaultError!;
    if (key?.fingerprint !== this.#config.keyFingerprint) throw missingKey();
    if ((proxy && this.#config.proxyUrl !== proxy.origin) || this.#config.hasProxyAuth !== !!proxy?.secret) throw invalidProxy();
    this.#key = key;
    this.#proxySecret = proxy?.secret;
  }

  #loadEnvironment(): void {
    const env = this.#options.env ?? process.env;
    if (!(env.KULO_APNS_PRIVATE_KEY_PEM || env.KULO_APNS_PRIVATE_KEY_PATH || env.KULO_APNS_KEY_ID || env.KULO_APNS_TEAM_ID)) return;
    this.#source = "env";
    const rawPem = env.KULO_APNS_PRIVATE_KEY_PATH ? readEnvironmentKey(env.KULO_APNS_PRIVATE_KEY_PATH) : env.KULO_APNS_PRIVATE_KEY_PEM?.replace(/\\n/g, "\n");
    if (env.KULO_APNS_PRIVATE_KEY_PEM && !env.KULO_APNS_PRIVATE_KEY_PATH) this.#remember([env.KULO_APNS_PRIVATE_KEY_PEM]);
    const key = rawPem ? parseKey(rawPem, this.#remember) : undefined;
    const proxy = env.KULO_APNS_PROXY_URL ? parseProxy(env.KULO_APNS_PROXY_URL, this.#remember) : undefined;
    const fields = ApnsPushConfigUpdateRequestSchema.safeParse({
      keyId: env.KULO_APNS_KEY_ID, teamId: env.KULO_APNS_TEAM_ID, bundleId: env.KULO_APNS_BUNDLE_ID ?? defaultBundle,
    });
    if (!key || !fields.success || !fields.data.keyId || !fields.data.teamId || !bundleIdIsValid(fields.data.bundleId!)) throw missingKey();
    this.#config = { ...this.#config, enabled: true, keyId: fields.data.keyId, teamId: fields.data.teamId,
      bundleId: fields.data.bundleId!, keyFingerprint: key.fingerprint, proxyUrl: proxy?.origin, hasProxyAuth: !!proxy?.secret };
    this.#key = key;
    this.#proxySecret = proxy?.secret;
  }

  getContentPreview(): ApnsContentPreviewMode { return this.#config.contentPreview; }
  getProxyUrl(): string | undefined { return this.#proxySecret ?? this.#config.proxyUrl; }
  getCredentials() {
    const { enabled, keyId, teamId, bundleId, keyScope, contentPreview } = this.#config;
    if (!enabled || !keyId || !teamId || !this.#key) return undefined;
    if ((this.#lastConfigError === "InvalidProviderToken" || this.#lastConfigError === "MissingProviderToken") &&
        this.#now() - (this.#lastConfigErrorAt ?? 0) < 60_000) return undefined;
    return { generation: this.#generation, keyId, teamId, bundleId, keyScope, contentPreview, privateKey: this.#key.privateKey,
      proxyUrl: this.getProxyUrl() };
  }

  #availability() {
    const { keyFingerprint, keyId, teamId, keyScope } = this.#config;
    const ready = !!this.getCredentials();
    return { configured: !!(keyFingerprint && keyId && teamId), ready,
      sandboxReady: ready && keyScope !== "production", productionReady: ready && keyScope !== "sandbox" };
  }

  getConfigView(canManageApnsCredentials: boolean, presence?: DevicePresence, resolveDeviceRoute?: (id: string) => RouteLabel): ApnsPushConfigView {
    const { keyFingerprint } = this.#config;
    const relayVault = this.#options.relayStore ?? (this.#options.connectionManager.localVault?.entries ? this.relayStore : undefined);
    const registeredDevices = this.listDevices().map(d => {
      const { lastErrorAt, lastErrorCode, lastSuccessAt } = this.getDeviceState(d.deviceId);
      return { deviceId: d.deviceId, deviceName: this.#options.devices.chatMessageSource?.(d.deviceId)?.name ?? d.deviceId,
        environment: d.environment, bundleId: d.bundleId, tokenPrefix: tokenPrefix(d.apnsToken),
        platform: d.platform ?? "ios", route: resolveDeviceRoute?.(d.deviceId) ?? this.#routeLabel(d), relayExpiresAt: d.pushRelay?.expiresAt,
        e2eeKeyId: d.e2ee?.kid, e2eeStatus: this.#e2ee(d.deviceId).e2eeStatus,
        ...(presence?.(d.deviceId) ?? { online: false, foreground: false }), hasPushToStartToken: !!d.pushToStartToken,
        activeLiveActivityCount: Object.keys(d.liveActivities).length, updatedAt: d.updatedAt, lastErrorAt, lastErrorCode, lastSuccessAt };
    });
    return { ...this.#config, ...this.#availability(), canManageApnsCredentials, source: this.#source,
      pushRelayEnabled: this.relayStore.enabled, relayPolicy: this.relayStore.getRelayPolicy(),
      hasPrivateKey: !!keyFingerprint, vaultAvailable: this.#vaultAvailable && (relayVault?.vaultAvailable ?? true),
      vaultError: this.#vaultError?.code ?? relayVault?.vaultError,
      lastConfigError: this.#lastConfigError, registeredDevices };
  }

  saveConfig(request: ApnsPushConfigV2UpdateRequest): Promise<void> {
    return this.#serialize(async () => {
      const parsed = ApnsPushConfigV2UpdateRequestSchema.safeParse(request);
      if (!parsed.success || (request.bundleId && !bundleIdIsValid(request.bundleId))) throw missingKey();
      const { pushRelayEnabled, ...direct } = parsed.data;
      const finish = pushRelayEnabled !== undefined && this.relayStore.enabled !== pushRelayEnabled
        ? () => this.relayStore.setEnabled(pushRelayEnabled) : undefined;
      const { privateKeyPem, proxyUrl, ...changes } = direct;
      const prev = this.#config;
      if (Object.keys(direct).every(k => k === "contentPreview") && (pushRelayEnabled !== undefined || changes.contentPreview !== undefined)) {
        if (changes.contentPreview === undefined || changes.contentPreview === prev.contentPreview) { await finish?.(); return; }
        return this.#commitConfig({ ...prev, contentPreview: changes.contentPreview }, this.#key, this.#proxySecret, false, finish, true);
      }
      const needsOldKey = !privateKeyPem && prev.keyFingerprint && !this.#key;
      const needsOldProxy = proxyUrl === undefined && prev.hasProxyAuth && !this.#proxySecret;
      if ((needsOldKey || needsOldProxy) && ((changes.enabled ?? prev.enabled) || privateKeyPem || proxyUrl !== undefined)) {
        this.#loadStoredSecrets(await this.#readVault());
      }
      const key = privateKeyPem === undefined ? this.#key : parseKey(privateKeyPem, this.#remember);
      const proxy = proxyUrl ? parseProxy(proxyUrl, this.#remember) : undefined;
      const secret = proxyUrl === undefined ? this.#proxySecret : proxy?.secret;
      const next: StoreConfig = { ...prev, ...changes,
        enabled: changes.enabled ?? (this.#configOnDisk ? prev.enabled : !!key),
        keyFingerprint: key?.fingerprint ?? prev.keyFingerprint,
        proxyUrl: proxyUrl === undefined ? prev.proxyUrl : proxy?.origin,
        hasProxyAuth: proxyUrl === undefined ? prev.hasProxyAuth : !!secret };
      if (next.enabled && !(key && next.keyId && next.teamId)) throw this.#vaultError && prev.keyFingerprint ? this.#vaultError : missingKey();
      if (this.#configOnDisk && equal(next, prev) && secret === this.#proxySecret) { await finish?.(); return; }
      const adoptEnv = this.#source === "env" && !!key;
      // An explicit disable must work even on a headless host with no writable keychain.
      if (adoptEnv && !next.enabled && !this.#vaultAvailable && !privateKeyPem) {
        next.keyFingerprint = undefined;
        next.hasProxyAuth = false;
        await this.#commitConfig(next, undefined, undefined, false, finish);
      } else {
        const writeVault = !!privateKeyPem || adoptEnv || secret !== this.#proxySecret || next.hasProxyAuth !== prev.hasProxyAuth;
        if (writeVault && ((!key && prev.keyFingerprint) || (next.hasProxyAuth && !secret))) throw this.#vaultError ?? vaultFailure();
        await this.#commitConfig(next, key, secret, writeVault, finish);
      }
    });
  }

  clearConfig(clearDevices = false): Promise<void> {
    return this.#serialize(async () => {
      const next = { ...defaultConfig(), contentPreview: this.getContentPreview() };
      const clear = clearDevices ? () => this.#withKeys([], undefined, () => {
        if (this.listDevices().length) this.#commitDevices(dict(), this.#tokenGeneration);
      }, true) : undefined;
      await this.#commitConfig(next, undefined, undefined, this.#source === "vault" || this.#vaultAvailable, clear);
    });
  }

  async #commitConfig(next: StoreConfig, key: KeyMaterial | undefined, proxySecret: string | undefined, writeVault: boolean,
    finish?: () => unknown, previewOnly = false): Promise<void> {
    const vault = this.#options.connectionManager.localVault;
    const before = finish ? readDoc(this.#configFile) : undefined;
    let previous: Record<string, string> | undefined;
    let changedVault = false;
    if (writeVault) {
      if (!vault) throw vaultFailure();
      try {
        previous = await vault.get(keyRef);
        const fields: Record<string, string> = {};
        if (key) fields.privateKey = key.pem;
        if (proxySecret) fields.proxyUrl = proxySecret;
        if (Object.keys(fields).length) {
          if (!equal(previous, fields)) { await vault.set(keyRef, fields); changedVault = true; }
        } else if (previous) { await vault.delete(keyRef); changedVault = true; }
        if (changedVault) { this.#vaultAvailable = true; this.#vaultError = undefined; }
      } catch (error) {
        this.#vaultError = vaultFailure(error);
        this.#vaultAvailable = false;
        if (this.#source === "vault") { this.#key = undefined; this.#proxySecret = undefined; this.#rotate(); }
        throw this.#vaultError;
      }
    }
    const same = this.#configOnDisk && equal({ ...this.#config, updatedAt: undefined }, { ...next, updatedAt: undefined });
    let written = false;
    try {
      if (!same || changedVault) {
        next.updatedAt = Math.max(this.#now(), (this.#config.updatedAt ?? -1) + 1);
        const fields = previewOnly && !this.#configOnDisk ? { contentPreview: next.contentPreview, updatedAt: next.updatedAt } : next;
        writeDoc(this.#configFile, { version: 1, ...fields });
        written = true;
      } else next.updatedAt = this.#config.updatedAt;
      await finish?.();
    } catch (error) {
      if (written) { if (before) writeDoc(this.#configFile, before); else fs.unlinkSync(this.#configFile); }
      if (changedVault && vault) {
        try { if (previous) await vault.set(keyRef, previous); else await vault.delete(keyRef); }
        catch (rollbackError) { this.#key = undefined; this.#rotate(); throw vaultFailure(rollbackError); }
        this.#options.onPersist?.({ vaultChanged: true });
      }
      throw error;
    }
    this.#config = next;
    if (!previewOnly) {
      this.#configOnDisk = true;
      this.#source = next.keyFingerprint || next.keyId || next.hasProxyAuth ? "vault" : "none";
    }
    this.#key = key;
    this.#proxySecret = proxySecret;
    this.#rotate(!previewOnly);
    if (written) this.#options.onPersist?.({ vaultChanged: changedVault });
    if (!previewOnly) this.setLastConfigError(undefined);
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
    if (cacheChanged) this.#writeCache(states, this.#lastConfigError, this.#lastConfigErrorAt);
    try { writeDoc(this.#devicesFile, { version: extended ? 2 : 1, tokenGeneration, devices: rows }); }
    catch (error) {
      if (cacheChanged) this.#writeCache(this.#states, this.#lastConfigError, this.#lastConfigErrorAt);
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
  #writeCache(states: Record<string, CachedDeviceState>, lastConfigError?: string, lastConfigErrorAt?: number): void {
    writeDoc(this.#cacheFile, { version: 1, devices: states, lastConfigError, lastConfigErrorAt });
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
    this.#writeCache(next, this.#lastConfigError, this.#lastConfigErrorAt);
    this.#states = next;
  }
  setLastConfigError(code?: string): void {
    if (this.#lastConfigError === code && (!code || this.#lastConfigErrorAt === this.#now())) return;
    const at = code ? this.#now() : undefined;
    this.#writeCache(this.#states, code, at);
    this.#lastConfigError = code;
    this.#lastConfigErrorAt = at;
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
    // Pairing can change while APNs remains registered, for example when the iPhone is removed.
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
    return device.bundleId === apnsBundleForPlatform(this.#config.bundleId, device.platform ?? "ios");
  }
  #routeLabel(d: StoredApnsDevice, directReady = this.getStatus(d.deviceId).apnsReady): RouteLabel {
    if (directReady) return "direct";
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
    const { configured, ready, sandboxReady, productionReady } = this.#availability();
    const bundleIdMatches = d && this.matchesBundle(d);
    const { lastSuccessAt, lastErrorAt, lastErrorCode } = this.getDeviceState(id);
    const available = !!(d && ready && bundleIdMatches && (d.environment === "production" ? productionReady : sandboxReady));
    const label = d && v2 && (options.activeRoute ?? this.#routeLabel(d, available));
    const activeRoute = label === "pushRelay" || label === "direct" ? label : "none";
    // Before registration the app asks whether it can send its token straight to this Hub.
    const directReady = d ? activeRoute === "direct" : ready;
    return { apnsConfigured: configured, apnsReady: v2 ? directReady || activeRoute === "pushRelay" : available,
      sandboxReady, productionReady, deviceRegistered: !!d, environment: d?.environment, bundleIdMatches,
      supportsLiveActivities: d?.supportsLiveActivities, hasPushToStartToken: !!d?.pushToStartToken,
      activeLiveActivityCount: Object.keys(d?.liveActivities ?? {}).length, contentPreview: this.#config.contentPreview,
      lastSuccessAt, lastErrorAt, lastErrorCode, ...(v2 && { directReady, activeRoute,
        relayPolicy: this.relayStore.getRelayPolicy(), ...this.#e2ee(id) }) };
  }

  registerDevice(id: string, request: MobilePushRegisterRequest, options: ProtocolOptions = {},
    activeRoute?: () => MobilePushActiveRoute | undefined): Promise<MobilePushRegisterResponse> & Partial<MobilePushRegisterResponse> {
    // Direct-only callers historically inspected the committed response before awaiting anything.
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
    const otherBundle = apnsBundleForPlatform(this.#config.bundleId, identity.platform === "watchos" ? "ios" : "watchos");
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
      // Two confirmations in the same millisecond must still fence an older 410 receipt.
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
  updateDeviceEnvironmentIfMatches(id: string, kind: "device" | "start", sentToken: string, generation: number, environment: ApnsEnvironment) {
    return this.#serialize(() => {
      const d = this.getDevice(id);
      if (!d || d.tokenGeneration !== generation || d.environment === environment ||
          (kind === "device" ? d.apnsToken : d.pushToStartToken) !== sentToken) return false;
      return this.#saveDevice({ ...d, environment, pushRelay: undefined }, undefined, () => true);
    });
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

  updateLiveActivityEnvironmentIfMatches(id: string, ticketId: string, token: string, generation: number, environment: ApnsEnvironment) {
    return this.#changeActivity(id, ticketId, token, generation, environment);
  }
  removeLiveActivity(id: string, ticketId: string): Promise<void> {
    return this.#changeActivity(id, ticketId).then(() => undefined);
  }
  removeLiveActivityIfMatches(id: string, ticketId: string, sentToken: string, generation: number) {
    return this.#changeActivity(id, ticketId, sentToken, generation);
  }
  #changeActivity(id: string, ticketId: string, token?: string, generation?: number, environment?: ApnsEnvironment) {
    return this.#serialize(() => {
      const device = this.getDevice(id), activity = device?.liveActivities[ticketId];
      if (!device || !activity || (token !== undefined && (activity.pushToken !== token || activity.tokenGeneration !== generation)) ||
          activity.environment === environment) return false;
      const activities = dict(device.liveActivities);
      if (environment) activities[ticketId] = { ...activity, environment }; else delete activities[ticketId];
      this.#commitLiveActivities(device, activities, this.#tokenGeneration);
      return true;
    });
  }
  #commitLiveActivities(device: StoredApnsDevice, activities: StoredApnsDevice["liveActivities"], tokenGeneration: number): void {
    this.#commitDevices(Object.assign(dict(this.#devices), { [device.deviceId]: { ...device, liveActivities: activities } }), tokenGeneration);
  }
  removeIfMatches(id: string, sentToken: string, generation: number): Promise<boolean> {
    return this.#serialize(() => {
      const d = this.getDevice(id);
      if (d?.apnsToken !== sentToken || d.tokenGeneration !== generation) return false;
      const removed = this.#removeDevice(id, true);
      return removed instanceof Promise ? removed.then(() => true) : true;
    });
  }
  removePushToStartIfMatches(id: string, sentToken: string, generation: number): Promise<boolean> {
    return this.#serialize(() => {
      const d = this.getDevice(id);
      if (!d || d.pushToStartToken !== sentToken || d.tokenGeneration !== generation) return false;
      return this.#saveDevice({ ...d, pushToStartToken: undefined, tokenGeneration: this.#tokenGeneration + 1 }, undefined, () => true);
    });
  }
}
