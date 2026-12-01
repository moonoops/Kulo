import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from "node:crypto";
import {
  apnsBundleForPlatform, ApnsPushConfigUpdateRequestSchema, MobileLiveActivityRegisterRequestSchema, MobilePushRegisterRequestSchema,
  type ApnsContentPreviewMode, type ApnsEnvironment, type ApnsKeyScope, type ApnsPlatform, type ApnsPushConfigUpdateRequest, type ApnsPushConfigView,
  type MobileLiveActivityRegisterRequest, type MobilePushRegisterRequest, type MobilePushRegisterResponse, type MobilePushStatusView,
} from "@kulo/protocol";
import type { LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";

const keyRef = "apns:auth-key";
const maxKeyBytes = 8192;
const defaultBundle = "io.kulo.app";

type Vault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "ready">;
export interface ApnsStoreOptions {
  stateDir: string;
  devices: {
    isMobilePrincipal(deviceId: string): boolean;
    mobileIdentity?(deviceId: string): { platform: ApnsPlatform | "android"; companionDeviceId?: string } | undefined;
    chatMessageSource?(deviceId: string): { name: string } | undefined;
  };
  connectionManager: { readonly localVault?: Vault; rememberSecrets(values: readonly string[]): void };
  onPersist?: () => void;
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
export interface StoredApnsDevice extends MobilePushRegisterRequest {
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
  lastSuccessAt?: number;
  lastErrorAt?: number;
  lastErrorCode?: string;
}
type CachedDeviceState = ApnsDeviceState & { binding: string };
interface StoreConfig {
  enabled: boolean;
  keyId?: string;
  teamId?: string;
  bundleId: string;
  keyScope: ApnsKeyScope;
  contentPreview: ApnsContentPreviewMode;
  keyFingerprint?: string;
  proxyUrl?: string;
  hasProxyAuth: boolean;
  updatedAt?: number;
}
type KeyMaterial = { pem: string; privateKey: KeyObject; fingerprint: string };
type DevicePresence = (deviceId: string) => { online: boolean; foreground: boolean };
const defaultConfig = (): StoreConfig => ({
  enabled: false, bundleId: defaultBundle, keyScope: "both", contentPreview: "title", hasProxyAuth: false,
});
const defaultState = (): ApnsDeviceState => ({ pendingBadgeCount: 0, consecutiveBadTokenErrors: 0 });
function deliveryBinding(device: StoredApnsDevice): string {
  return createHash("sha256").update(JSON.stringify([device.tokenGeneration, device.environment, device.bundleId, device.apnsToken])).digest("hex");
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

function storedDevice(id: string, raw: unknown): StoredApnsDevice {
  if (!record(raw)) throw invalidDisk();
  const { deviceId, updatedAt, clientGeneration, liveActivities, ...registration } = raw;
  const input = MobilePushRegisterRequestSchema.safeParse(registration);
  if (deviceId !== id || !input.success || !unsigned(input.data.tokenGeneration) || !unsigned(updatedAt) ||
      (clientGeneration !== undefined && !unsigned(clientGeneration)) || !record(liveActivities) ||
      Object.keys(liveActivities).length > 8 || !bundleIdIsValid(input.data.bundleId)) throw invalidDisk();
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
    updatedAt, clientGeneration, liveActivities: activities };
}

export class ApnsStore {
  readonly ready: Promise<void>;
  readonly #options: ApnsStoreOptions;
  readonly #now: () => number;
  readonly #configFile: string;
  readonly #devicesFile: string;
  readonly #cacheFile: string;
  #configWork: Promise<void> = Promise.resolve();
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
    this.ready = this.reloadFromDisk();
  }

  get credentialGeneration(): number { return this.#generation; }
  #rotate(): void {
    this.#generation++;
    this.#options.onCredentialsChanged?.(this.#generation);
  }
  #remember = (values: string[]) => this.#options.connectionManager.rememberSecrets(values);
  #serialize(operation: () => Promise<void>): Promise<void> {
    const work = this.#configWork.then(operation);
    this.#configWork = work.catch(() => {});
    return work;
  }

  #loadDevices(): void {
    const doc = readDoc(this.#devicesFile);
    const devices = dict<StoredApnsDevice>();
    let high = this.#tokenGeneration;
    let removed = false;
    if (doc) {
      if (doc.version !== 1 || !record(doc.devices) || !unsigned(doc.tokenGeneration)) throw invalidDisk();
      const diskGeneration = doc.tokenGeneration;
      high = Math.max(high, diskGeneration);
      const bindings = new Map<string, StoredApnsDevice>();
      for (const [id, value] of Object.entries(doc.devices)) {
        if (!this.#options.devices.isMobilePrincipal(id)) { removed = true; continue; }
        const device = this.#withPairingIdentity(storedDevice(id, value));
        if (device.tokenGeneration > diskGeneration || Object.values(device.liveActivities).some(a => a.tokenGeneration > diskGeneration)) throw invalidDisk();
        const key = JSON.stringify([device.platform === "watchos", device.environment, device.bundleId, device.apnsToken]);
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
    if (removed) this.#commitDevices(devices, high);
    else { this.#devices = devices; this.#tokenGeneration = high; }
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
          (value.lastErrorAt !== undefined && !unsigned(value.lastErrorAt)) ||
          (value.lastErrorCode !== undefined && typeof value.lastErrorCode !== "string")) throw invalidDisk();
      const binding = deliveryBinding(device);
      if (value.binding === binding) {
        states[id] = { binding, pendingBadgeCount: value.pendingBadgeCount, consecutiveBadTokenErrors: value.consecutiveBadTokenErrors,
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
    return this.#serialize(async () => {
      this.#key = undefined;
      this.#proxySecret = undefined;
      this.#rotate();
      this.#loadDevices();
      this.#loadCache();
      const disk = readDoc(this.#configFile);
      this.#configOnDisk = !!disk;
      this.#config = disk ? readConfig(disk) : defaultConfig();
      this.#source = this.#config.keyFingerprint || this.#config.keyId || this.#config.hasProxyAuth ? "vault" : "none";
      try {
        const secrets = await this.#readVault();
        if (disk || secrets) {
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
    this.#config = { ...defaultConfig(), enabled: true, keyId: fields.data.keyId, teamId: fields.data.teamId,
      bundleId: fields.data.bundleId!, keyFingerprint: key.fingerprint, proxyUrl: proxy?.origin, hasProxyAuth: !!proxy?.secret };
    this.#key = key;
    this.#proxySecret = proxy?.secret;
  }

  getCredentials() {
    const { enabled, keyId, teamId, bundleId, keyScope, contentPreview } = this.#config;
    if (!enabled || !keyId || !teamId || !this.#key) return undefined;
    if ((this.#lastConfigError === "InvalidProviderToken" || this.#lastConfigError === "MissingProviderToken") &&
        this.#now() - (this.#lastConfigErrorAt ?? 0) < 60_000) return undefined;
    return { generation: this.#generation, keyId, teamId, bundleId, keyScope, contentPreview, privateKey: this.#key.privateKey,
      proxyUrl: this.#proxySecret ?? this.#config.proxyUrl };
  }

  #availability() {
    const { keyFingerprint, keyId, teamId, keyScope } = this.#config;
    const ready = !!this.getCredentials();
    return { configured: !!(keyFingerprint && keyId && teamId), ready,
      sandboxReady: ready && keyScope !== "production", productionReady: ready && keyScope !== "sandbox" };
  }

  getConfigView(canManageApnsCredentials: boolean, presence?: DevicePresence): ApnsPushConfigView {
    const { keyFingerprint } = this.#config;
    const registeredDevices = this.listDevices().map(d => {
      const { lastErrorAt, lastErrorCode, lastSuccessAt } = this.getDeviceState(d.deviceId);
      return { deviceId: d.deviceId, deviceName: this.#options.devices.chatMessageSource?.(d.deviceId)?.name ?? d.deviceId,
        environment: d.environment, bundleId: d.bundleId, tokenPrefix: d.apnsToken.slice(0, 8) + "…",
        ...(presence?.(d.deviceId) ?? { online: false, foreground: false }), hasPushToStartToken: !!d.pushToStartToken,
        activeLiveActivityCount: Object.keys(d.liveActivities).length, updatedAt: d.updatedAt, lastErrorAt, lastErrorCode, lastSuccessAt };
    });
    return { ...this.#config, ...this.#availability(), canManageApnsCredentials, source: this.#source,
      hasPrivateKey: !!keyFingerprint, vaultAvailable: this.#vaultAvailable, vaultError: this.#vaultError?.code,
      lastConfigError: this.#lastConfigError, registeredDevices };
  }

  saveConfig(request: ApnsPushConfigUpdateRequest): Promise<void> {
    return this.#serialize(async () => {
      const parsed = ApnsPushConfigUpdateRequestSchema.safeParse(request);
      if (!parsed.success || (request.bundleId && !bundleIdIsValid(request.bundleId))) throw missingKey();
      const { privateKeyPem, proxyUrl, ...changes } = parsed.data;
      const prev = this.#config;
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
      if (this.#configOnDisk && equal(next, prev) && secret === this.#proxySecret) return;
      const adoptEnv = this.#source === "env" && !!key;
      // An explicit disable must work even on a headless host with no writable keychain.
      if (adoptEnv && !next.enabled && !this.#vaultAvailable && !privateKeyPem) {
        next.keyFingerprint = undefined;
        next.hasProxyAuth = false;
        await this.#commitConfig(next, undefined, undefined, false);
      } else {
        const writeVault = !!privateKeyPem || adoptEnv || secret !== this.#proxySecret || next.hasProxyAuth !== prev.hasProxyAuth;
        if (writeVault && ((!key && prev.keyFingerprint) || (next.hasProxyAuth && !secret))) throw this.#vaultError ?? vaultFailure();
        await this.#commitConfig(next, key, secret, writeVault);
      }
    });
  }

  clearConfig(clearDevices = false): Promise<void> {
    return this.#serialize(async () => {
      const next = defaultConfig();
      const removeEntry = this.#source === "vault" || !!this.#config.hasProxyAuth || !!this.#options.connectionManager.localVault;
      await this.#commitConfig(next, undefined, undefined, removeEntry);
      if (clearDevices && Object.keys(this.#devices).length) {
        this.#commitDevices(dict(), this.#tokenGeneration);
        this.#replaceStates(dict());
      }
    });
  }

  async #commitConfig(next: StoreConfig, key: KeyMaterial | undefined, proxySecret: string | undefined, writeVault: boolean): Promise<void> {
    const vault = this.#options.connectionManager.localVault;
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
    if (!same || changedVault) {
      next.updatedAt = Math.max(this.#now(), (this.#config.updatedAt ?? -1) + 1);
      try { writeDoc(this.#configFile, { version: 1, ...next }); }
      catch (error) {
        // Keep the previous key and its metadata paired if the second write cannot commit.
        if (changedVault && vault) {
          try { if (previous) await vault.set(keyRef, previous); else await vault.delete(keyRef); }
          catch (rollbackError) { this.#key = undefined; this.#rotate(); throw vaultFailure(rollbackError); }
        }
        throw error;
      }
    } else next.updatedAt = this.#config.updatedAt;
    this.#config = next;
    this.#configOnDisk = true;
    this.#source = next.keyFingerprint || next.keyId || next.hasProxyAuth ? "vault" : "none";
    this.#key = key;
    this.#proxySecret = proxySecret;
    this.#rotate();
    if (!same || changedVault) this.#options.onPersist?.();
    this.setLastConfigError(undefined);
  }

  #commitDevices(devices: Record<string, StoredApnsDevice>, tokenGeneration: number): void {
    writeDoc(this.#devicesFile, { version: 1, tokenGeneration, devices });
    this.#devices = devices;
    this.#tokenGeneration = tokenGeneration;
    this.#options.onPersist?.();
  }
  #writeCache(states: Record<string, CachedDeviceState>, lastConfigError?: string, lastConfigErrorAt?: number): void {
    writeDoc(this.#cacheFile, { version: 1, devices: states, lastConfigError, lastConfigErrorAt });
  }
  #replaceStates(states: Record<string, CachedDeviceState>): void {
    this.#writeCache(states, this.#lastConfigError, this.#lastConfigErrorAt);
    this.#states = states;
  }
  #forgetStates(ids: readonly string[]): void {
    if (!ids.some(id => this.#states[id])) return;
    const next = dict(this.#states);
    for (const id of ids) delete next[id];
    this.#replaceStates(next);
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
    this.#replaceStates(next);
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
  getStatus(id: string): MobilePushStatusView {
    const d = this.getDevice(id);
    const { configured, ready, sandboxReady, productionReady } = this.#availability();
    const bundleIdMatches = d && this.matchesBundle(d);
    const { lastSuccessAt, lastErrorAt, lastErrorCode } = this.getDeviceState(id);
    return { apnsConfigured: configured, apnsReady: !!(d && ready && bundleIdMatches && (d.environment === "production" ? productionReady : sandboxReady)),
      sandboxReady, productionReady, deviceRegistered: !!d, environment: d?.environment, bundleIdMatches,
      supportsLiveActivities: d?.supportsLiveActivities, hasPushToStartToken: !!d?.pushToStartToken,
      activeLiveActivityCount: Object.keys(d?.liveActivities ?? {}).length, contentPreview: this.#config.contentPreview,
      lastSuccessAt, lastErrorAt, lastErrorCode };
  }

  registerDevice(id: string, request: MobilePushRegisterRequest): MobilePushRegisterResponse {
    this.#paired(id);
    const parsed = MobilePushRegisterRequestSchema.safeParse(request);
    if (!parsed.success || !bundleIdIsValid(request.bundleId)) throw new ApnsStoreError(400, "invalid_push_registration", "The device registration is invalid.");
    const old = this.getDevice(id);
    const { tokenGeneration: clientGeneration, ...input } = parsed.data;
    const identity = this.#pairingIdentity(id);
    const otherBundle = apnsBundleForPlatform(this.#config.bundleId, identity.platform === "watchos" ? "ios" : "watchos");
    if ((input.platform !== undefined && input.platform !== identity.platform) ||
        (input.companionDeviceId !== undefined && input.companionDeviceId !== identity.companionDeviceId) ||
        input.bundleId === otherBundle) {
      throw new ApnsStoreError(403, "apns_device_identity_mismatch", "The push registration does not match the paired device.");
    }
    if (clientGeneration !== undefined && old?.clientGeneration !== undefined && clientGeneration < old.clientGeneration)
      throw new ApnsStoreError(409, "stale_token_generation", "A newer device registration exists.");
    const sameApp = old && old.environment === input.environment && old.bundleId === input.bundleId;
    const previous = sameApp ? old : undefined;
    const newStart = input.pushToStartToken === undefined ? previous?.pushToStartToken : input.pushToStartToken;
    const rotated = !previous || previous.apnsToken !== input.apnsToken || previous.pushToStartToken !== newStart ||
      (clientGeneration !== undefined && clientGeneration !== previous.clientGeneration);
    const generation = rotated ? this.#tokenGeneration + 1 : old!.tokenGeneration;
    const device: StoredApnsDevice = { ...previous, ...input, ...identity, deviceId: id, pushToStartToken: newStart,
      locale: input.locale ?? previous?.locale ?? "zh", tokenGeneration: generation,
      clientGeneration: clientGeneration ?? previous?.clientGeneration, updatedAt: Math.max(this.#now(), old?.updatedAt ?? 0),
      liveActivities: previous?.liveActivities ?? dict() };
    this.#saveDeviceRegistration(device);
    if (rotated && old) this.updateDeviceState(id, { consecutiveBadTokenErrors: 0, lastErrorAt: undefined, lastErrorCode: undefined });
    const status = this.getStatus(id);
    return { registered: true, deviceId: id, environment: device.environment, updatedAt: device.updatedAt, tokenGeneration: generation,
      apnsConfigured: status.apnsConfigured, apnsReady: status.apnsReady, bundleIdMatches: !!status.bundleIdMatches,
      liveActivitySupported: !!(device.supportsLiveActivities || device.pushToStartToken || Object.keys(device.liveActivities).length) };
  }

  #saveDeviceRegistration(device: StoredApnsDevice): void {
    const id = device.deviceId;
    const duplicates = this.listDevices().filter(d => d.deviceId !== id && (d.platform === "watchos") === (device.platform === "watchos") &&
      d.apnsToken === device.apnsToken &&
      d.environment === device.environment && d.bundleId === device.bundleId);
    if (!duplicates.length && equal(device, this.#devices[id])) return;
    const next = dict(this.#devices);
    for (const duplicate of duplicates) delete next[duplicate.deviceId];
    next[id] = device;
    this.#commitDevices(next, Math.max(this.#tokenGeneration, device.tokenGeneration));
    this.#forgetStates(duplicates.map(d => d.deviceId));
  }

  updateDeviceEnvironmentIfMatches(id: string, kind: "device" | "start", sentToken: string, generation: number,
    environment: ApnsEnvironment): boolean {
    const device = this.getDevice(id);
    if (!device || device.tokenGeneration !== generation || device.environment === environment ||
        (kind === "device" ? device.apnsToken : device.pushToStartToken) !== sentToken) return false;
    this.#saveDeviceRegistration({ ...device, environment });
    return true;
  }

  removeDevice(id: string): void {
    if (!this.getDevice(id)) return;
    const next = dict(this.#devices);
    delete next[id];
    this.#commitDevices(next, this.#tokenGeneration);
    this.#forgetStates([id]);
  }

  registerLiveActivity(id: string, request: MobileLiveActivityRegisterRequest): void {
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

  updateLiveActivityEnvironmentIfMatches(id: string, ticketId: string, sentToken: string, generation: number,
    environment: ApnsEnvironment): boolean {
    const device = this.getDevice(id);
    if (!device) return false;
    const activity = device.liveActivities[ticketId];
    if (activity?.pushToken !== sentToken || activity.tokenGeneration !== generation || activity.environment === environment) return false;
    const activities = dict(device.liveActivities);
    activities[ticketId] = { ...activity, environment };
    this.#commitLiveActivities(device, activities, this.#tokenGeneration);
    return true;
  }

  removeLiveActivity(id: string, ticketId: string): void {
    const device = this.getDevice(id);
    if (!device?.liveActivities[ticketId]) return;
    const activities = dict(device.liveActivities);
    delete activities[ticketId];
    this.#commitLiveActivities(device, activities, this.#tokenGeneration);
  }

  #commitLiveActivities(device: StoredApnsDevice, activities: StoredApnsDevice["liveActivities"], tokenGeneration: number): void {
    const next = dict(this.#devices);
    next[device.deviceId] = { ...device, liveActivities: activities };
    this.#commitDevices(next, tokenGeneration);
  }

  removeIfMatches(id: string, sentToken: string, generation: number): boolean {
    const device = this.getDevice(id);
    if (device?.apnsToken !== sentToken || device.tokenGeneration !== generation) return false;
    this.removeDevice(id);
    return true;
  }
  removeLiveActivityIfMatches(id: string, ticketId: string, sentToken: string, generation: number): boolean {
    const activity = this.getDevice(id)?.liveActivities[ticketId];
    if (activity?.pushToken !== sentToken || activity.tokenGeneration !== generation) return false;
    this.removeLiveActivity(id, ticketId);
    return true;
  }
  removePushToStartIfMatches(id: string, sentToken: string, generation: number): boolean {
    const device = this.getDevice(id);
    if (!device || device.pushToStartToken !== sentToken || device.tokenGeneration !== generation) return false;
    const next = dict(this.#devices);
    next[id] = { ...device, pushToStartToken: undefined, tokenGeneration: this.#tokenGeneration + 1 };
    this.#commitDevices(next, next[id].tokenGeneration);
    return true;
  }
}
