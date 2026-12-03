import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign,
  type KeyObject,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildCloudP2pGrantVoucherMessage,
  buildCloudP2pHubRevokeProofMessage,
  buildCloudP2pHubWsProofMessage,
  CLOUD_P2P_MAX_VOUCHER_TTL_MS,
  CLOUD_P2P_VOUCHER_TTL_MS,
  CloudP2pConfigSchema,
  CloudP2pSignalOriginSchema,
  DEFAULT_CLOUD_P2P_CONFIG,
  KULO_OFFICIAL_P2P_SIGNAL_ORIGIN,
  MobileCloudP2pGrantRequestSchema,
  type CloudP2pConfig,
  type CloudP2pDeviceGrantRecord,
  type CloudP2pPolicy,
  type CloudP2pView,
  type MobileCloudP2pGrantRequest,
  type MobileCloudP2pVoucherResponse,
} from "@kulo/protocol";
import type { ConnectionSecretFields, LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError } from "./connection-vault-errors.js";
import { isLoopbackHost } from "./net-policy.js";

export const CLOUD_P2P_CONFIG_FILE = "kulo-cloud-p2p.json";
export const CLOUD_P2P_VAULT_REF = "cloud-p2p:room";

export class CloudP2pStoreError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "CloudP2pStoreError";
  }
}

type CloudP2pVault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "ready"> & {
  storedRefs?(): Promise<string[]>;
};

export interface CloudP2pStoreOptions {
  stateDir: string;
  connectionManager: { readonly localVault?: CloudP2pVault; rememberSecrets(values: readonly string[]): void };
  onPersist?: (info: { vaultChanged: boolean }) => void;
  signalOrigin?: string;
  allowInsecureSignalOriginForTest?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface CloudP2pRoomSecrets {
  roomPrivateKeyPem: string;
  privateKey: KeyObject;
  roomPublicKey: string;
  roomId: string;
  hubSignalToken?: string;
}

export interface SignedHubRevokeRequest {
  hubSignalToken: string;
  roomId: string;
  roomPublicKey: string;
  target?: { deviceHash: string; grantGeneration: number; expiresAt?: number };
  bumpRoomEpoch?: boolean;
  minRoomEpoch?: number;
  ts: number;
  nonce: string;
  signature: string;
}

function isValidSignalOrigin(raw: string, allowInsecure: boolean): boolean {
  if (CloudP2pSignalOriginSchema.safeParse(raw).success) return true;
  if (!allowInsecure || process.env.NODE_ENV === "production" || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  return url.protocol === "http:" && url.origin === raw && url.port !== "0" && isLoopbackHost(url.hostname);
}

export function resolveCloudP2pSignalOrigin(options?: {
  signalOrigin?: string;
  allowInsecureSignalOriginForTest?: boolean;
  env?: NodeJS.ProcessEnv;
}): string {
  const allowInsecure = options?.allowInsecureSignalOriginForTest === true;
  if (options?.signalOrigin !== undefined) {
    if (!isValidSignalOrigin(options.signalOrigin, allowInsecure)) {
      throw new CloudP2pStoreError(400, "invalid_cloud_p2p_signal_origin", "Expected a canonical HTTPS signaling origin.");
    }
    return options.signalOrigin;
  }
  const envOrigin = (options?.env ?? process.env).KULO_P2P_SIGNAL_ORIGIN?.trim();
  if (envOrigin && isValidSignalOrigin(envOrigin, allowInsecure)) return envOrigin;
  return KULO_OFFICIAL_P2P_SIGNAL_ORIGIN;
}

function vaultFailure(error?: unknown): CloudP2pStoreError {
  const codes = ["connection_vault_locked", "connection_vault_key_missing", "connection_vault_corrupt",
    "connection_vault_io", "connection_vault_invalid_input", "connection_vault_busy"] as const;
  const code = error instanceof ConnectionVaultError ? error.code :
    codes.find(candidate => error === candidate || error === new ConnectionVaultError(candidate).message) ?? "connection_vault_unavailable";
  return new CloudP2pStoreError(503, code, new ConnectionVaultError(code).message);
}

function deriveRoomIdentityFromPrivateKey(privateKey: KeyObject): { roomPublicKey: string; roomId: string } {
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  if (rawPub.length !== 32) throw new CloudP2pStoreError(500, "cloud_p2p_key_invalid", "Invalid Ed25519 room key.");
  return {
    roomPublicKey: rawPub.toString("base64url"),
    roomId: createHash("sha256").update(rawPub).digest("base64url"),
  };
}

function parseVaultRoomSecrets(fields?: ConnectionSecretFields): CloudP2pRoomSecrets | undefined {
  if (!fields?.roomPrivateKeyPem) return undefined;
  try {
    const privateKey = createPrivateKey(fields.roomPrivateKeyPem);
    if (privateKey.asymmetricKeyType !== "ed25519") return undefined;
    const { roomPublicKey, roomId } = deriveRoomIdentityFromPrivateKey(privateKey);
    const hubSignalToken = fields.hubSignalToken?.trim() || undefined;
    return { roomPrivateKeyPem: fields.roomPrivateKeyPem, privateKey, roomPublicKey, roomId, hubSignalToken };
  } catch {
    return undefined;
  }
}

function readConfig(file: string): CloudP2pConfig | undefined {
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile()) throw new Error("Expected a regular file.");
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error("Cloud P2P configuration changed during open.");
      }
      return CloudP2pConfigSchema.parse(JSON.parse(fs.readFileSync(fd, "utf8")));
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CloudP2pStoreError(500, "cloud_p2p_state_invalid", "The stored P2P configuration could not be verified.");
  }
}

function writeConfig(file: string, config: CloudP2pConfig): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(config) + "\n"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function cloneConfig(config: CloudP2pConfig): CloudP2pConfig {
  const devices: Record<string, CloudP2pDeviceGrantRecord> = {};
  for (const [id, record] of Object.entries(config.devices)) devices[id] = { ...record };
  return { ...config, devices };
}

export class CloudP2pStore {
  readonly ready: Promise<void>;
  readonly #options: CloudP2pStoreOptions;
  readonly #file: string;
  readonly #origin: string;
  readonly #now: () => number;
  #queue: Promise<void> = Promise.resolve();
  #config: CloudP2pConfig = cloneConfig(DEFAULT_CLOUD_P2P_CONFIG);
  #secrets?: CloudP2pRoomSecrets;
  #vaultAvailable = false;
  #vaultError?: string;

  constructor(options: CloudP2pStoreOptions) {
    this.#options = options;
    this.#file = path.join(options.stateDir, CLOUD_P2P_CONFIG_FILE);
    this.#origin = resolveCloudP2pSignalOrigin(options);
    this.#now = options.now ?? Date.now;
    this.ready = this.reloadFromDisk();
  }

  get signalOrigin(): string { return this.#origin; }
  get enabled(): boolean { return this.#config.enabled; }
  get roomId(): string | undefined { return this.#config.roomId ?? this.#secrets?.roomId; }
  get roomPublicKey(): string | undefined { return this.#config.roomPublicKey ?? this.#secrets?.roomPublicKey; }
  get roomEpoch(): number { return this.#config.roomEpoch; }
  get vaultAvailable(): boolean { return this.#vaultAvailable; }
  get vaultError(): string | undefined { return this.#vaultError; }
  get hubGrantReady(): boolean {
    return this.#vaultAvailable && !!this.#secrets?.hubSignalToken && !!this.roomId;
  }

  getConfig(): CloudP2pConfig { return cloneConfig(this.#config); }
  getDeviceGrant(deviceId: string): CloudP2pDeviceGrantRecord | undefined {
    const entry = this.#config.devices[deviceId];
    return entry ? { ...entry } : undefined;
  }

  getPolicy(): CloudP2pPolicy {
    if (!this.#config.enabled) return { enabled: false, hubGrantReady: false };
    return {
      enabled: true,
      ...(this.#origin.startsWith("https://") ? { signalOrigin: this.#origin } : {}),
      hubGrantReady: this.hubGrantReady,
      ...(this.roomId ? { roomId: this.roomId } : {}),
      ...(this.roomPublicKey ? { roomPublicKey: this.roomPublicKey } : {}),
      roomEpoch: this.#config.roomEpoch,
    };
  }

  getView(canManageCloudP2p: boolean, connector?: { state?: string; staleClusterEpoch?: boolean }): CloudP2pView {
    const signalOrigin = this.#origin.startsWith("https://") ? this.#origin : KULO_OFFICIAL_P2P_SIGNAL_ORIGIN;
    return {
      enabled: this.#config.enabled,
      signalOrigin,
      canManageCloudP2p,
      hubGrantReady: this.hubGrantReady,
      vaultAvailable: this.#vaultAvailable,
      ...(this.#vaultError ? { vaultError: this.#vaultError } : {}),
      ...(this.roomId ? { roomId: this.roomId } : {}),
      ...(this.roomPublicKey ? { roomPublicKey: this.roomPublicKey } : {}),
      roomEpoch: this.#config.roomEpoch,
      pairedGrantCount: Object.keys(this.#config.devices).length,
      ...(connector?.state ? { connectorState: connector.state } : {}),
      ...(connector?.staleClusterEpoch !== undefined ? { staleClusterEpoch: connector.staleClusterEpoch } : {}),
      ...(this.#config.updatedAt !== undefined ? { updatedAt: this.#config.updatedAt } : {}),
    };
  }

  getConnectorCredentials(): { roomId: string; roomPrivateKeyPem: string; hubSignalToken?: string } | undefined {
    if (!this.#vaultAvailable || !this.#secrets) return undefined;
    return {
      roomId: this.#secrets.roomId,
      roomPrivateKeyPem: this.#secrets.roomPrivateKeyPem,
      ...(this.#secrets.hubSignalToken ? { hubSignalToken: this.#secrets.hubSignalToken } : {}),
    };
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.#queue.then(operation);
    this.#queue = work.then(() => undefined, () => undefined);
    return work;
  }

  #rememberRoomSecrets(secrets?: CloudP2pRoomSecrets): void {
    if (!secrets) return;
    const values = [secrets.roomPrivateKeyPem, ...(secrets.hubSignalToken ? [secrets.hubSignalToken] : [])];
    this.#options.connectionManager.rememberSecrets(values);
  }

  #markUnavailable(error?: unknown): CloudP2pStoreError {
    const failure = vaultFailure(error);
    this.#vaultAvailable = false;
    this.#vaultError = failure.code;
    this.#secrets = undefined;
    return failure;
  }

  async #withVault<T>(operation: (vault: CloudP2pVault) => Promise<T>): Promise<T> {
    const vault = this.#options.connectionManager.localVault;
    if (!vault) throw this.#markUnavailable();
    try { return await operation(vault); }
    catch (error) {
      if (error instanceof ConnectionVaultError) throw this.#markUnavailable(error);
      throw error;
    }
  }

  async #loadRoomSecrets(vault: CloudP2pVault): Promise<void> {
    const loaded = parseVaultRoomSecrets(await vault.get(CLOUD_P2P_VAULT_REF));
    this.#secrets = loaded;
    this.#rememberRoomSecrets(loaded);
    this.#vaultAvailable = true;
    this.#vaultError = undefined;
  }

  reloadFromDisk(): Promise<void> {
    return this.#serialize(async () => {
      this.#secrets = undefined;
      this.#vaultAvailable = false;
      this.#config = readConfig(this.#file) ?? cloneConfig(DEFAULT_CLOUD_P2P_CONFIG);
      const vault = this.#options.connectionManager.localVault;
      try {
        const status = await vault?.ready();
        if (!vault || !status?.available) { this.#markUnavailable(status?.error); return; }
        await this.#loadRoomSecrets(vault);
      } catch (error) {
        if (!(error instanceof ConnectionVaultError)) throw error;
        const failure = this.#markUnavailable(error);
        if (!["connection_vault_locked", "connection_vault_unavailable", "connection_vault_key_missing"].includes(error.code)) {
          throw failure;
        }
      }
    });
  }

  #nextTimestamp(): number {
    return Math.max(this.#now(), (this.#config.updatedAt ?? -1) + 1);
  }

  #commitConfig(next: CloudP2pConfig, vaultChanged = false): CloudP2pConfig {
    const validated = CloudP2pConfigSchema.parse(next);
    writeConfig(this.#file, validated);
    this.#config = validated;
    this.#options.onPersist?.({ vaultChanged });
    return this.getConfig();
  }

  async #ensureRoomKeyUnlocked(vault: CloudP2pVault): Promise<{ secrets: CloudP2pRoomSecrets; created: boolean }> {
    if (!this.#vaultAvailable) await this.#loadRoomSecrets(vault);
    if (this.#secrets) {
      if (this.#config.roomId !== this.#secrets.roomId || this.#config.roomPublicKey !== this.#secrets.roomPublicKey) {
        this.#commitConfig({
          ...this.#config,
          roomId: this.#secrets.roomId,
          roomPublicKey: this.#secrets.roomPublicKey,
          updatedAt: this.#nextTimestamp(),
        }, false);
      }
      return { secrets: this.#secrets, created: false };
    }
    const { privateKey } = generateKeyPairSync("ed25519");
    const roomPrivateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const { roomPublicKey, roomId } = deriveRoomIdentityFromPrivateKey(privateKey);
    const createdSecrets: CloudP2pRoomSecrets = { roomPrivateKeyPem, privateKey, roomPublicKey, roomId };
    this.#rememberRoomSecrets(createdSecrets);
    await vault.set(CLOUD_P2P_VAULT_REF, { roomPrivateKeyPem });
    this.#secrets = createdSecrets;
    this.#commitConfig({
      ...this.#config,
      roomId,
      roomPublicKey,
      updatedAt: this.#nextTimestamp(),
    }, true);
    return { secrets: createdSecrets, created: true };
  }

  ensureRoomKeyPair(): Promise<{ roomId: string; roomPublicKey: string; roomEpoch: number }> {
    return this.#serialize(() => this.#withVault(async vault => {
      const { secrets } = await this.#ensureRoomKeyUnlocked(vault);
      return { roomId: secrets.roomId, roomPublicKey: secrets.roomPublicKey, roomEpoch: this.#config.roomEpoch };
    }));
  }

  setEnabled(enabled: boolean): Promise<CloudP2pConfig> {
    return this.#serialize(async () => {
      if (typeof enabled !== "boolean") {
        throw new CloudP2pStoreError(400, "invalid_cloud_p2p_config", "Expected a boolean P2P setting.");
      }
      const current = readConfig(this.#file) ?? cloneConfig(DEFAULT_CLOUD_P2P_CONFIG);
      this.#config = current;
      let vaultChanged = false;
      if (enabled && this.#options.connectionManager.localVault) {
        try {
          const status = await this.#options.connectionManager.localVault.ready();
          if (status.available) {
            const { created } = await this.#withVault(vault => this.#ensureRoomKeyUnlocked(vault));
            vaultChanged = created;
          }
        } catch (error) {
          if (!(error instanceof CloudP2pStoreError && error.status === 503)) throw error;
        }
      }
      if (this.#config.enabled === enabled && !vaultChanged) return this.getConfig();
      return this.#commitConfig({ ...this.#config, enabled, updatedAt: this.#nextTimestamp() }, vaultChanged);
    });
  }

  issueGrantVoucher(input: {
    hubId: string;
    deviceId: string;
    spkiSHA256: string;
    ttlMs?: number;
  }): Promise<MobileCloudP2pVoucherResponse> {
    return this.#serialize(() => this.#withVault(async vault => {
      const { secrets } = await this.#ensureRoomKeyUnlocked(vault);
      const ttl = Math.max(1_000, Math.min(input.ttlMs ?? CLOUD_P2P_VOUCHER_TTL_MS, CLOUD_P2P_MAX_VOUCHER_TTL_MS));
      const voucherExp = this.#now() + ttl;
      const message = buildCloudP2pGrantVoucherMessage({
        roomId: secrets.roomId,
        hubId: input.hubId,
        deviceId: input.deviceId,
        spkiSHA256: input.spkiSHA256,
        roomEpoch: this.#config.roomEpoch,
        voucherExp,
      });
      const hubGrantVoucher = sign(null, Buffer.from(message), secrets.privateKey).toString("base64url");
      const signalOrigin = this.#origin.startsWith("https://") ? this.#origin : KULO_OFFICIAL_P2P_SIGNAL_ORIGIN;
      return {
        signalOrigin,
        roomId: secrets.roomId,
        roomPublicKey: secrets.roomPublicKey,
        hubId: input.hubId,
        deviceId: input.deviceId,
        spkiSHA256: input.spkiSHA256,
        roomEpoch: this.#config.roomEpoch,
        voucherExp,
        hubGrantVoucher,
      };
    }));
  }

  saveDeviceGrant(deviceId: string, raw: MobileCloudP2pGrantRequest): Promise<{ roomId: string; roomEpoch: number; hubGrantReady: boolean }> {
    const parsed = MobileCloudP2pGrantRequestSchema.safeParse(raw);
    if (!parsed.success) throw new CloudP2pStoreError(400, "invalid_cloud_p2p_grant", "Invalid P2P grant payload.");
    const input = parsed.data;
    if (input.hubSignalToken) this.#options.connectionManager.rememberSecrets([input.hubSignalToken]);
    return this.#serialize(async () => {
      const expectedRoomId = this.roomId;
      if (!expectedRoomId || input.roomId !== expectedRoomId) {
        throw new CloudP2pStoreError(409, "cloud_p2p_room_mismatch", "Grant room does not match this Hub.");
      }
      if (input.roomEpoch < this.#config.roomEpoch) {
        throw new CloudP2pStoreError(409, "stale_cloud_p2p_room_epoch", "Grant room epoch is outdated.");
      }
      const existing = this.#config.devices[deviceId];
      if (existing && input.roomEpoch === this.#config.roomEpoch && input.grantGeneration < existing.grantGeneration) {
        throw new CloudP2pStoreError(409, "stale_cloud_p2p_grant", "A newer grant generation already exists.");
      }
      let vaultChanged = false;
      if (input.hubSignalToken) {
        await this.#withVault(async vault => {
          const { secrets } = await this.#ensureRoomKeyUnlocked(vault);
          if (secrets.roomId !== input.roomId) {
            throw new CloudP2pStoreError(409, "cloud_p2p_room_mismatch", "Grant room does not match this Hub.");
          }
          if (secrets.hubSignalToken !== input.hubSignalToken) {
            await vault.set(CLOUD_P2P_VAULT_REF, {
              roomPrivateKeyPem: secrets.roomPrivateKeyPem,
              hubSignalToken: input.hubSignalToken!,
            });
            this.#secrets = { ...secrets, hubSignalToken: input.hubSignalToken };
            this.#rememberRoomSecrets(this.#secrets);
            vaultChanged = true;
          }
        });
      }
      const devices = {
        ...this.#config.devices,
        [deviceId]: {
          deviceHash: input.deviceHash,
          grantGeneration: input.grantGeneration,
          expiresAt: input.expiresAt,
        },
      };
      this.#commitConfig({
        ...this.#config,
        roomId: expectedRoomId,
        ...(this.roomPublicKey ? { roomPublicKey: this.roomPublicKey } : {}),
        roomEpoch: Math.max(this.#config.roomEpoch, input.roomEpoch),
        devices,
        updatedAt: this.#nextTimestamp(),
      }, vaultChanged);
      return { roomId: expectedRoomId, roomEpoch: this.#config.roomEpoch, hubGrantReady: this.hubGrantReady };
    });
  }

  revokeDeviceGrant(deviceId: string, options: { bumpRoomEpoch?: boolean } = {}): Promise<{
    removed?: CloudP2pDeviceGrantRecord;
    roomEpoch: number;
    revokeRequest?: SignedHubRevokeRequest;
  }> {
    return this.#serialize(async () => {
      const removed = this.#config.devices[deviceId];
      if (!removed) return { roomEpoch: this.#config.roomEpoch };
      const bump = options.bumpRoomEpoch === true;
      const nextRoomEpoch = bump ? this.#config.roomEpoch + 1 : this.#config.roomEpoch;
      let revokeRequest: SignedHubRevokeRequest | undefined;
      if (this.#vaultAvailable && this.#secrets?.hubSignalToken) {
        const ts = this.#now();
        const nonce = randomBytes(18).toString("base64url");
        const message = buildCloudP2pHubRevokeProofMessage({
          roomId: this.#secrets.roomId,
          targetDeviceHash: removed.deviceHash,
          targetGrantGeneration: removed.grantGeneration,
          ...(bump ? { bumpRoomEpoch: true, minRoomEpoch: nextRoomEpoch } : {}),
          ts,
          nonce,
        });
        revokeRequest = {
          hubSignalToken: this.#secrets.hubSignalToken,
          roomId: this.#secrets.roomId,
          roomPublicKey: this.#secrets.roomPublicKey,
          target: { ...removed },
          ...(bump ? { bumpRoomEpoch: true, minRoomEpoch: nextRoomEpoch } : {}),
          ts,
          nonce,
          signature: sign(null, Buffer.from(message), this.#secrets.privateKey).toString("base64url"),
        };
      }
      const devices = { ...this.#config.devices };
      delete devices[deviceId];
      this.#commitConfig({
        ...this.#config,
        roomEpoch: nextRoomEpoch,
        devices,
        updatedAt: this.#nextTimestamp(),
      }, false);
      return { removed: { ...removed }, roomEpoch: nextRoomEpoch, revokeRequest };
    });
  }

  signHubWsProof(clusterEpoch: number): string | undefined {
    if (!this.#vaultAvailable || !this.#secrets) return undefined;
    const ts = this.#now();
    const nonce = randomBytes(18).toString("base64url");
    const message = buildCloudP2pHubWsProofMessage({
      roomId: this.#secrets.roomId,
      clusterEpoch,
      ts,
      nonce,
    });
    const sig = sign(null, Buffer.from(message), this.#secrets.privateKey).toString("base64url");
    return `${ts}.${nonce}.${sig}`;
  }
}
