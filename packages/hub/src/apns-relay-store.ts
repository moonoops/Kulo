import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ApnsRouteIdSchema, DEFAULT_PUSH_RELAY_CONFIG, KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
  MobilePushE2eeRegistrationSchema, PushRelayConfigSchema, PushRelayOriginSchema,
  type MobilePushE2eeRegistration, type MobilePushE2eeStatus, type MobilePushRelayPolicy, type PushRelayConfig,
} from "@kulo/protocol";
import type { ConnectionSecretFields, LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";

export class ApnsRelayStoreError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApnsRelayStoreError";
  }
}

export interface DevicePushE2eeMaterial {
  alg: "A256GCM";
  kid: string;
  keyVersion: number;
  pushKey: Uint8Array;
  pushKeyB64Url: string;
}

type RelayVault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "entries" | "ready"> & {
  storedRefs?(): Promise<string[]>;
};
export interface ApnsRelayStoreOptions {
  stateDir: string;
  connectionManager: { readonly localVault?: RelayVault; rememberSecrets(values: readonly string[]): void };
  onPersist?: (info: { vaultChanged: boolean }) => void;
  relayOrigin?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const devicePrefix = "apns:device:";
const validDeviceId = (id: string) =>
  ApnsRouteIdSchema.safeParse(id).success && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,199}$/.test(devicePrefix + id);
const emptyKeys = (): Record<string, DevicePushE2eeMaterial> => Object.create(null);
type KeyMetadata = Pick<DevicePushE2eeMaterial, "kid" | "keyVersion">;

export function apnsDeviceVaultRef(deviceId: string): string {
  if (!validDeviceId(deviceId)) throw new ApnsRelayStoreError(400, "invalid_device_id", "Invalid push device identifier.");
  return devicePrefix + deviceId;
}

export function resolvePushRelayOrigin(options?: { relayOrigin?: string; env?: NodeJS.ProcessEnv }): string {
  if (options?.relayOrigin !== undefined) {
    const origin = PushRelayOriginSchema.safeParse(options.relayOrigin);
    if (!origin.success) throw new ApnsRelayStoreError(400, "invalid_push_relay_origin", "Expected a canonical HTTPS relay origin.");
    return origin.data;
  }
  const origin = PushRelayOriginSchema.safeParse((options?.env ?? process.env).KULO_PUSH_RELAY_ORIGIN?.trim());
  return origin.success ? origin.data : KULO_OFFICIAL_PUSH_RELAY_ORIGIN;
}

function vaultFailure(error?: unknown): ApnsRelayStoreError {
  // ready() reports a localized message; Vault operations throw a typed error.
  const codes = ["connection_vault_locked", "connection_vault_key_missing", "connection_vault_corrupt",
    "connection_vault_io", "connection_vault_invalid_input", "connection_vault_busy"] as const;
  const code = error instanceof ConnectionVaultError ? error.code :
    codes.find(candidate => error === candidate || error === new ConnectionVaultError(candidate).message) ?? "connection_vault_unavailable";
  return new ApnsRelayStoreError(503, code, new ConnectionVaultError(code).message);
}

function readConfig(file: string): PushRelayConfig | undefined {
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile()) throw new Error("Expected a regular file.");
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("Relay configuration changed during open.");
      return PushRelayConfigSchema.parse(JSON.parse(fs.readFileSync(fd, "utf8")));
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ApnsRelayStoreError(500, "push_relay_state_invalid", "The stored relay configuration could not be verified.");
  }
}

function writeConfig(file: string, config: PushRelayConfig): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(config) + "\n"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function material({ kid, keyVersion, pushKeyB64Url }: MobilePushE2eeRegistration): DevicePushE2eeMaterial {
  return { alg: "A256GCM", kid, keyVersion, pushKeyB64Url, pushKey: Buffer.from(pushKeyB64Url, "base64url") };
}

function storedMaterial(fields?: ConnectionSecretFields): DevicePushE2eeMaterial | undefined {
  if (!fields) return undefined;
  const keyVersion = Number(fields.keyVersion);
  if (String(keyVersion) !== fields.keyVersion) return undefined;
  const result = MobilePushE2eeRegistrationSchema.safeParse({ kid: fields.kid, keyVersion, pushKeyB64Url: fields.pushKeySecret });
  return result.success ? material(result.data) : undefined;
}

export class ApnsRelayStore {
  readonly ready: Promise<void>;
  readonly #options: ApnsRelayStoreOptions;
  readonly #file: string;
  readonly #origin: string;
  #queue: Promise<void> = Promise.resolve();
  #config: PushRelayConfig = DEFAULT_PUSH_RELAY_CONFIG;
  #deviceKeys = emptyKeys();
  #storedDeviceRefs?: Set<string>;
  #vaultAvailable = false;
  #vaultError?: string;

  constructor(options: ApnsRelayStoreOptions) {
    this.#options = options;
    this.#file = path.join(options.stateDir, "push-relay.json");
    this.#origin = resolvePushRelayOrigin(options);
    this.ready = this.reloadFromDisk();
  }

  get relayOrigin(): string { return this.#origin; }
  get enabled(): boolean { return this.#config.enabled; }
  get vaultAvailable(): boolean { return this.#vaultAvailable; }
  get vaultError(): string | undefined { return this.#vaultError; }
  getConfig(): PushRelayConfig { return { ...this.#config }; }
  getRelayPolicy(): MobilePushRelayPolicy { return this.enabled ? { enabled: true, origin: this.relayOrigin } : { enabled: false }; }

  getDevicePushKey(deviceId: string): DevicePushE2eeMaterial | undefined {
    const key = this.#deviceKeys[deviceId];
    return this.#vaultAvailable && key ? { ...key, pushKey: Uint8Array.from(key.pushKey) } : undefined;
  }
  getDeviceE2eeMetadata(deviceId: string): KeyMetadata | undefined {
    const key = this.#deviceKeys[deviceId];
    return this.#vaultAvailable && key ? { kid: key.kid, keyVersion: key.keyVersion } : undefined;
  }
  getDeviceE2eeStatus(deviceId: string): MobilePushE2eeStatus {
    if (this.#vaultAvailable) return this.#deviceKeys[deviceId] ? "ready" : "missing";
    return !this.#storedDeviceRefs || this.#storedDeviceRefs.has(devicePrefix + deviceId) ? "locked" : "missing";
  }
  listDeviceKeyIds(): string[] { return Object.keys(this.#deviceKeys); }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.#queue.then(operation);
    this.#queue = work.then(() => undefined, () => undefined);
    return work;
  }

  async #markUnavailable(error?: unknown): Promise<ApnsRelayStoreError> {
    const failure = vaultFailure(error);
    this.#vaultAvailable = false;
    this.#vaultError = failure.code;
    this.#deviceKeys = emptyKeys();
    this.#storedDeviceRefs = undefined;
    try {
      const refs = await this.#options.connectionManager.localVault?.storedRefs?.();
      if (refs) this.#storedDeviceRefs = new Set(refs.filter(ref => ref.startsWith(devicePrefix)));
    } catch { /* Without a readable index, an absent key cannot be distinguished from a locked one. */ }
    return failure;
  }

  async #withVault<T>(operation: (vault: RelayVault) => Promise<T>): Promise<T> {
    const vault = this.#options.connectionManager.localVault;
    if (!vault) throw await this.#markUnavailable();
    try { return await operation(vault); }
    catch (error) {
      if (error instanceof ConnectionVaultError) throw await this.#markUnavailable(error);
      throw error;
    }
  }

  async #loadDeviceKeys(vault: RelayVault): Promise<void> {
    const keys = emptyKeys();
    const refs = new Set<string>();
    for (const { ref, fields } of await vault.entries()) {
      if (!ref.startsWith(devicePrefix)) continue;
      const id = ref.slice(devicePrefix.length);
      if (!validDeviceId(id)) continue;
      refs.add(ref);
      const key = storedMaterial(fields);
      if (!key) continue;
      this.#options.connectionManager.rememberSecrets([key.pushKeyB64Url]);
      keys[id] = key;
    }
    this.#deviceKeys = keys;
    this.#storedDeviceRefs = refs;
    this.#vaultAvailable = true;
    this.#vaultError = undefined;
  }

  reloadFromDisk(): Promise<void> {
    return this.#serialize(async () => {
      this.#deviceKeys = emptyKeys();
      this.#vaultAvailable = false;
      this.#config = DEFAULT_PUSH_RELAY_CONFIG;
      this.#config = readConfig(this.#file) ?? DEFAULT_PUSH_RELAY_CONFIG;
      const vault = this.#options.connectionManager.localVault;
      try {
        const status = await vault?.ready();
        if (!vault || !status?.available) { await this.#markUnavailable(status?.error); return; }
        await this.#loadDeviceKeys(vault);
      } catch (error) {
        if (!(error instanceof ConnectionVaultError)) throw error;
        const failure = await this.#markUnavailable(error);
        if (!["connection_vault_locked", "connection_vault_unavailable", "connection_vault_key_missing"].includes(error.code)) throw failure;
      }
    });
  }

  setEnabled(enabled: boolean): Promise<PushRelayConfig> {
    return this.#serialize(async () => {
      if (typeof enabled !== "boolean") throw new ApnsRelayStoreError(400, "invalid_push_relay_config", "Expected a boolean relay setting.");
      const current = readConfig(this.#file);
      if (current?.enabled === enabled) { this.#config = current; return this.getConfig(); }
      const updatedAt = Math.max((this.#options.now ?? Date.now)(), (current?.updatedAt ?? this.#config.updatedAt ?? -1) + 1);
      const config = PushRelayConfigSchema.parse({ version: 1, enabled, updatedAt });
      writeConfig(this.#file, config);
      this.#config = config;
      this.#options.onPersist?.({ vaultChanged: false });
      return this.getConfig();
    });
  }

  async saveDevicePushKey(deviceId: string, registration: MobilePushE2eeRegistration, options?: { resetE2ee?: boolean }): Promise<KeyMetadata> {
    const ref = apnsDeviceVaultRef(deviceId);
    const parsed = MobilePushE2eeRegistrationSchema.safeParse(registration);
    if (!parsed.success) throw new ApnsRelayStoreError(400, "invalid_e2ee_registration", "Invalid device push key registration.");
    const { kid, keyVersion, pushKeyB64Url } = parsed.data;
    this.#options.connectionManager.rememberSecrets([pushKeyB64Url]);
    const reset = options?.resetE2ee === true;
    return this.#serialize(() => this.#withVault(async vault => {
      const existing = storedMaterial(await vault.get(ref));
      if (!reset && existing && keyVersion < existing.keyVersion)
        throw new ApnsRelayStoreError(409, "stale_e2ee_key_version", "A newer device push key is already registered.");
      const sameVersion = !reset && existing?.keyVersion === keyVersion;
      if (sameVersion && (kid !== existing.kid || pushKeyB64Url !== existing.pushKeyB64Url))
        throw new ApnsRelayStoreError(409, "e2ee_key_conflict", "This version already identifies another push key.");
      // A registration may be the first successful Vault access after an unlock.
      if (!this.#vaultAvailable) await this.#loadDeviceKeys(vault);
      if (!sameVersion) await vault.set(ref, { pushKeySecret: pushKeyB64Url, kid, keyVersion: String(keyVersion) });
      this.#deviceKeys[deviceId] = material(parsed.data);
      this.#storedDeviceRefs?.add(ref);
      if (!sameVersion) this.#options.onPersist?.({ vaultChanged: true });
      return { kid, keyVersion };
    }));
  }

  deleteDeviceKey(deviceId: string): Promise<boolean> {
    return this.#serialize(async () => {
      const ref = apnsDeviceVaultRef(deviceId);
      const deleted = this.#options.connectionManager.localVault && await this.#withVault(async vault => {
        if (!await vault.get(ref)) return false;
        await vault.delete(ref);
        return true;
      });
      delete this.#deviceKeys[deviceId];
      this.#storedDeviceRefs?.delete(ref);
      if (deleted) this.#options.onPersist?.({ vaultChanged: true });
      return !!deleted;
    });
  }

  clearAllDeviceKeys(): Promise<boolean> {
    return this.#serialize(async () => {
      let changed = false;
      try {
        if (this.#options.connectionManager.localVault) await this.#withVault(async vault => {
          for (const { ref } of await vault.entries()) {
            if (!ref.startsWith(devicePrefix)) continue;
            await vault.delete(ref);
            changed = true;
            delete this.#deviceKeys[ref.slice(devicePrefix.length)];
            this.#storedDeviceRefs?.delete(ref);
          }
        });
        this.#deviceKeys = emptyKeys();
        this.#storedDeviceRefs?.clear();
        return changed;
      } finally {
        // A later delete can fail after an earlier deletion has already reached disk.
        if (changed) this.#options.onPersist?.({ vaultChanged: true });
      }
    });
  }
}
