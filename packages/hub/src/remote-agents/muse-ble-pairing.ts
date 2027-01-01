import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { isRecord } from "../core/validation.js";
import { MUSE_SDK_ALLOWED_API_BASES, MUSE_SDK_ALLOWED_NOISE_HOSTS } from "./muse-link-client.js";

/**
 * Pure TypeScript implementation of Meta's official `meta/muse-gadget-sdk`
 * Community Pairing Protocol v5 (P-256 ECDH, HKDF-SHA256, AES-256-GCM) and
 * BLE chunked GATT framing/setup state machine.
 */

export const MUSE_BLE_CHUNK_MAGIC = 0xfe;
export const MUSE_BLE_HEADER_BYTES = 3;
export const MUSE_BLE_MAX_PACKET_BYTES = 160;
export const MUSE_BLE_MAX_CHUNKS = 255;
export const MUSE_BLE_MAX_MESSAGE_BYTES = 8192;
export const MUSE_BLE_DEFAULT_ATT_MTU = 23;
export const MUSE_BLE_CHUNK_STAGGER_MS = 50;

export const MUSE_PAIRING_VERSION = 5;
export const MUSE_PAIRING_MODEL = "hatch_link";
export const MUSE_PAIRING_SUITE = "p256-hkdf-sha256-aes-gcm-v1";
export const MUSE_POLICY_APP = "confirm_app";
export const MUSE_AUTH_COMMUNITY = "none";

const RECORD_LABEL = "hatch-link ble setup v1";
const SESSION_ID_LABEL = Buffer.from("hatch-link session id v1", "utf8");
const P256_POINT_BYTES = 65;
const NONCE_BYTES = 16;
const SESSION_ID_BYTES = 16;
const TAG_BYTES = 16;
const MAX_B64_CHARS = 4096;
const MAX_CIPHERTEXT_B64_CHARS = 16384;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DECIMAL_RE = /^[0-9]+$/;
const TO_DEVICE = 0;
const FROM_DEVICE = 1;

const CLIENT_FINISHED_TIMEOUT_MS = 60_000;
const CONFIRMED_TIMEOUT_MS = 120_000;
const PROVISIONING_TIMEOUT_MS = 120_000;
const DISCONNECT_AFTER_ERROR_MS = 300;
const VM_ID_MAX = 64;

const SENSITIVE_ACTIONS = new Set([
  "provision", "provision_v2", "wifi_scan", "ota", "device.ota",
  "unpair", "set_wifi", "set_auth",
]);
const PLAINTEXT_STATUSES = new Set([
  "error_encryption_required",
  "error_pairing_invalid_hello",
  "error_pairing_unavailable",
  "error_pairing_decrypt",
]);

export class MusePairingError extends Error {
  constructor(readonly status: string) {
    super(status);
  }
}

export class MuseProvisionFailedError extends Error {
  constructor(readonly status: string) {
    super(status);
  }
}

export interface MuseDeviceIdentity {
  readonly mac: string;
  readonly suffix: string;
  readonly nodeId: string;
  readonly deviceId: string;
  readonly bleName: string;
}

export function generateMuseDeviceIdentity(rand: (n: number) => Buffer = randomBytes): MuseDeviceIdentity {
  const octets = Buffer.from(rand(6));
  octets[0] = (octets[0]! & 0xfc) | 0x02; // unicast, locally administered
  const mac = [...octets].map((b) => b.toString(16).padStart(2, "0")).join(":");
  const suffix = mac.replace(/:/g, "").slice(-6);
  return {
    mac,
    suffix,
    nodeId: `gadget-${suffix}`,
    deviceId: `hatch-link:${mac}`,
    bleName: `MG-${suffix.slice(-4).toUpperCase()}`,
  };
}

export function encodeMuseBleChunks(data: Buffer, mtu: number = MUSE_BLE_DEFAULT_ATT_MTU): Buffer[] {
  const notifyMax = Math.min(mtu > 3 ? mtu - 3 : 20, MUSE_BLE_MAX_PACKET_BYTES);
  const usable = Math.max(1, notifyMax - MUSE_BLE_HEADER_BYTES);
  const fragments: Buffer[] = [];
  if (data.length === 0) {
    fragments.push(Buffer.alloc(0));
  } else {
    for (let i = 0; i < data.length; i += usable) {
      fragments.push(data.subarray(i, i + usable));
    }
  }
  if (fragments.length > MUSE_BLE_MAX_CHUNKS) {
    throw new Error(`BLE message needs ${fragments.length} chunks (max ${MUSE_BLE_MAX_CHUNKS})`);
  }
  const total = fragments.length;
  return fragments.map((frag, idx) => Buffer.concat([Buffer.from([MUSE_BLE_CHUNK_MAGIC, idx, total]), frag]));
}

export class MuseBleChunkAssembler {
  #buf: Buffer[] = [];
  #byteLen = 0;
  #total = 0;
  #next = 0;

  constructor(private readonly maxBytes = MUSE_BLE_MAX_MESSAGE_BYTES) {}

  reset(): void {
    this.#buf = [];
    this.#byteLen = 0;
    this.#total = 0;
    this.#next = 0;
  }

  feed(packet: Buffer): Buffer | null {
    if (packet.length < MUSE_BLE_HEADER_BYTES || packet[0] !== MUSE_BLE_CHUNK_MAGIC) {
      return Buffer.from(packet);
    }
    const index = packet[1]!;
    const total = packet[2]!;
    const fragment = packet.subarray(MUSE_BLE_HEADER_BYTES);
    if (total === 0) {
      this.reset();
      return null;
    }
    if (index === 0 || total !== this.#total) {
      this.reset();
      this.#total = total;
    }
    if (index !== this.#next || index >= this.#total) {
      this.reset();
      return null;
    }
    if (this.#byteLen + fragment.length > this.maxBytes) {
      this.reset();
      return null;
    }
    this.#buf.push(Buffer.from(fragment));
    this.#byteLen += fragment.length;
    this.#next = index + 1;
    if (this.#next < this.#total) return null;
    const msg = Buffer.concat(this.#buf, this.#byteLen);
    this.reset();
    return msg;
  }
}

export function b64urlEncode(data: Buffer): string {
  return data.toString("base64url");
}

export function b64urlDecode(text: unknown, maxChars: number = MAX_B64_CHARS): Buffer {
  if (typeof text !== "string" || text.length === 0 || text.length > maxChars) {
    throw new Error("invalid base64url length");
  }
  if (text.length % 4 === 1 || !B64URL_RE.test(text)) {
    throw new Error("invalid base64url");
  }
  return Buffer.from(text, "base64url");
}

function parseCounter(text: unknown): bigint {
  if (typeof text !== "string" || !DECIMAL_RE.test(text)) throw new Error("invalid counter");
  const value = BigInt(text);
  if (value >= (1n << 64n)) throw new Error("counter overflow");
  return value;
}

export function buildMusePairingTranscript(input: {
  deviceId: string;
  nodeId: string;
  mac: string;
  firmwareVersion: string;
  mobilePub: string;
  devicePub: string;
  mobileNonce: string;
  deviceNonce: string;
}): string {
  const required = [
    input.deviceId, input.nodeId, input.mac, input.firmwareVersion,
    input.mobilePub, input.devicePub, input.mobileNonce, input.deviceNonce,
  ];
  if (required.some((v) => !v)) throw new Error("transcript fields must be non-empty");
  return [
    `hatch-link-pairing-v${MUSE_PAIRING_VERSION}`,
    `version=${MUSE_PAIRING_VERSION}`,
    "initiator_role=mobile",
    "responder_role=link",
    `device_id=${input.deviceId}`,
    `node_id=${input.nodeId}`,
    `mac=${input.mac}`,
    `model=${MUSE_PAIRING_MODEL}`,
    `firmware_version=${input.firmwareVersion}`,
    `selected_cipher_suite=${MUSE_PAIRING_SUITE}`,
    `pairing_auth=${MUSE_AUTH_COMMUNITY}`,
    "pairing_auth_epoch=0",
    `pairing_policy=${MUSE_POLICY_APP}`,
    "confirm_timeout_seconds=0",
    `mobile_pub=${input.mobilePub}`,
    `device_pub=${input.devicePub}`,
    `mobile_nonce=${input.mobileNonce}`,
    `device_nonce=${input.deviceNonce}`,
  ].join("\n");
}

/** RFC 5869 HKDF-Expand (single 32-byte SHA-256 block, no extra Extract step). */
function hkdfExpandSha256_32(prk: Buffer, info: Buffer): Buffer {
  return createHmac("sha256", prk)
    .update(info)
    .update(Buffer.from([0x01]))
    .digest();
}

export function deriveMusePairingSessionKeys(
  ecdhSecret: Buffer,
  mobileNonce: Buffer,
  deviceNonce: Buffer,
  transcriptHash: Buffer,
): { mobileTxKey: Buffer; mobileRxKey: Buffer; sessionId: Buffer } {
  const salt = createHash("sha256").update(mobileNonce).update(deviceNonce).update(transcriptHash).digest();
  const sessionSecret = Buffer.from(hkdfSync("sha256", ecdhSecret, salt, Buffer.from(RECORD_LABEL, "utf8"), 32));
  const mobileTxKey = hkdfExpandSha256_32(sessionSecret, Buffer.from("mobile->device", "utf8"));
  const mobileRxKey = hkdfExpandSha256_32(sessionSecret, Buffer.from("device->mobile", "utf8"));
  const sessionId = createHash("sha256")
    .update(SESSION_ID_LABEL)
    .update(transcriptHash)
    .update(ecdhSecret)
    .digest()
    .subarray(0, SESSION_ID_BYTES);
  return { mobileTxKey, mobileRxKey, sessionId };
}

export function museRecordNonce(direction: number, counter: bigint): Buffer {
  const buf = Buffer.alloc(12);
  buf[0] = direction;
  buf.writeBigUInt64BE(counter, 4);
  return buf;
}

export function museRecordAad(sessionIdB64: string, direction: number, counter: bigint): Buffer {
  const arrow = direction === TO_DEVICE ? "m2d" : "d2m";
  return Buffer.from(`${RECORD_LABEL}|${sessionIdB64}|${arrow}|${counter.toString()}`, "utf8");
}

export type MusePairingStateName = "idle" | "wait_client_finished" | "ready" | "provisioning";

export class MuseCommunityPairingSession {
  #state: MusePairingStateName = "idle";
  #generation = 0;
  #deadline = 0;
  #rxKey: Buffer | null = null;
  #txKey: Buffer | null = null;
  #sessionIdB64 = "";
  #rxCounter = 0n;
  #txCounter = 0n;
  readonly #now: () => number;
  readonly #rand: (n: number) => Buffer;
  readonly #generateKeyPair: () => { publicKey: Buffer; computeSecret: (peerPub: Buffer) => Buffer };

  constructor(
    private readonly opts: {
      nodeId: string;
      deviceId: string;
      mac: string;
      firmwareVersion: string;
      sdkToken?: string;
      now?: () => number;
      randomBytes?: (n: number) => Buffer;
      generateKeyPair?: () => { publicKey: Buffer; computeSecret: (peerPub: Buffer) => Buffer };
    },
  ) {
    this.#now = opts.now ?? (() => Date.now());
    this.#rand = opts.randomBytes ?? randomBytes;
    this.#generateKeyPair = opts.generateKeyPair ?? (() => {
      const ecdh = createECDH("prime256v1");
      ecdh.generateKeys();
      return {
        publicKey: ecdh.getPublicKey(undefined, "uncompressed"),
        computeSecret: (peerPub: Buffer) => ecdh.computeSecret(peerPub),
      };
    });
  }

  deviceInfo(): Record<string, unknown> {
    return {
      device_id: this.opts.deviceId,
      mac: this.opts.mac,
      model: MUSE_PAIRING_MODEL,
      pairing_protocol: MUSE_PAIRING_VERSION,
      pairing_auth: MUSE_AUTH_COMMUNITY,
      pairing_auth_epoch: 0,
      pairing_policy: MUSE_POLICY_APP,
    };
  }

  get state(): MusePairingStateName {
    this.#expireIfNeeded();
    return this.#state;
  }

  get confirmed(): boolean {
    const st = this.state;
    return st === "ready" || st === "provisioning";
  }

  isCurrent(generation: number): boolean {
    return generation !== 0 && generation === this.#generation;
  }

  reset(): void {
    this.#generation += 1;
    this.#clear();
  }

  handleHello(message: Record<string, unknown>): Record<string, unknown> {
    const version = message.version;
    if (
      typeof version !== "number"
      || version !== MUSE_PAIRING_VERSION
      || message.pairing_auth !== MUSE_AUTH_COMMUNITY
      || message.pairing_policy !== MUSE_POLICY_APP
    ) {
      throw new MusePairingError("error_pairing_invalid_hello");
    }

    this.reset();
    let mobilePub: Buffer;
    let mobileNonce: Buffer;
    let ecdhSecret: Buffer;
    let devicePub: Buffer;
    try {
      mobilePub = b64urlDecode(message.mobile_pub);
      mobileNonce = b64urlDecode(message.mobile_nonce);
      if (mobilePub.length !== P256_POINT_BYTES || mobilePub[0] !== 0x04 || mobileNonce.length !== NONCE_BYTES) {
        throw new Error("invalid hello key material");
      }
      const kp = this.#generateKeyPair();
      devicePub = kp.publicKey;
      ecdhSecret = kp.computeSecret(mobilePub);
    } catch {
      this.reset();
      throw new MusePairingError("error_pairing_invalid_hello");
    }

    const deviceNonce = Buffer.from(this.#rand(NONCE_BYTES));
    const firmwareVersion = this.opts.firmwareVersion || "0.2.0";
    const transcript = buildMusePairingTranscript({
      deviceId: this.opts.deviceId,
      nodeId: this.opts.nodeId,
      mac: this.opts.mac,
      firmwareVersion,
      mobilePub: b64urlEncode(mobilePub),
      devicePub: b64urlEncode(devicePub),
      mobileNonce: b64urlEncode(mobileNonce),
      deviceNonce: b64urlEncode(deviceNonce),
    });
    const transcriptHash = createHash("sha256").update(transcript, "utf8").digest();
    const { mobileTxKey, mobileRxKey, sessionId } = deriveMusePairingSessionKeys(
      ecdhSecret, mobileNonce, deviceNonce, transcriptHash,
    );

    this.#rxKey = mobileTxKey;
    this.#txKey = mobileRxKey;
    this.#sessionIdB64 = b64urlEncode(sessionId);
    this.#rxCounter = 0n;
    this.#txCounter = 0n;
    this.#state = "wait_client_finished";
    this.#deadline = this.#now() + CLIENT_FINISHED_TIMEOUT_MS;

    return {
      type: "pairing_ready",
      version: MUSE_PAIRING_VERSION,
      device_id: this.opts.deviceId,
      node_id: this.opts.nodeId,
      mac: this.opts.mac,
      model: MUSE_PAIRING_MODEL,
      firmware_version: firmwareVersion,
      pairing_auth: MUSE_AUTH_COMMUNITY,
      pairing_auth_epoch: 0,
      pairing_policy: MUSE_POLICY_APP,
      device_pub: b64urlEncode(devicePub),
      device_nonce: b64urlEncode(deviceNonce),
      transcript_hash: b64urlEncode(transcriptHash),
      session_id: this.#sessionIdB64,
    };
  }

  decrypt(envelope: Record<string, unknown>): string {
    if (this.#expireIfNeeded() || this.#state === "idle" || !this.#rxKey) {
      this.reset();
      throw new MusePairingError("error_pairing_decrypt");
    }
    try {
      if (envelope.session_id !== this.#sessionIdB64) throw new Error("wrong session");
      const counter = parseCounter(envelope.counter);
      if (counter !== this.#rxCounter) throw new Error("unexpected counter");
      const ciphertext = b64urlDecode(envelope.ciphertext, MAX_CIPHERTEXT_B64_CHARS);
      const tag = b64urlDecode(envelope.tag);
      if (tag.length !== TAG_BYTES) throw new Error("invalid tag length");
      const decipher = createDecipheriv("aes-256-gcm", this.#rxKey, museRecordNonce(TO_DEVICE, counter));
      decipher.setAAD(museRecordAad(this.#sessionIdB64, TO_DEVICE, counter));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      this.#rxCounter += 1n;
      return plaintext;
    } catch {
      this.reset();
      throw new MusePairingError("error_pairing_decrypt");
    }
  }

  handleClientFinished(command: Record<string, unknown>): number {
    const keys = Object.keys(command);
    const ok = keys.length === 1
      && command.action === "pairing_client_finished"
      && !this.#expireIfNeeded()
      && this.#state === "wait_client_finished"
      && this.#rxCounter === 1n;
    if (!ok) {
      this.reset();
      return 0;
    }
    this.#generation += 1;
    this.#state = "ready";
    this.#deadline = this.#now() + CONFIRMED_TIMEOUT_MS;
    return this.#generation;
  }

  markProvisioning(): number {
    if (!this.#expireIfNeeded() && this.#state === "ready") {
      this.#generation += 1;
      this.#state = "provisioning";
      this.#deadline = this.#now() + PROVISIONING_TIMEOUT_MS;
    }
    return this.#state === "provisioning" ? this.#generation : 0;
  }

  extendProvisioning(generation: number): boolean {
    if (!this.#isProvisioning(generation)) return false;
    this.#deadline = this.#now() + PROVISIONING_TIMEOUT_MS;
    return true;
  }

  isProvisioningValid(generation: number): boolean {
    return this.#isProvisioning(generation);
  }

  encryptJson(plaintext: string, generation = 0): Record<string, unknown> | null {
    if ((generation && generation !== this.#generation) || this.#expireIfNeeded() || this.#state === "idle" || !this.#txKey) {
      return null;
    }
    const counter = this.#txCounter;
    const cipher = createCipheriv("aes-256-gcm", this.#txKey, museRecordNonce(FROM_DEVICE, counter));
    cipher.setAAD(museRecordAad(this.#sessionIdB64, FROM_DEVICE, counter));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.#txCounter += 1n;
    return {
      type: "pairing_encrypted",
      session_id: this.#sessionIdB64,
      counter: counter.toString(),
      ciphertext: b64urlEncode(ct),
      tag: b64urlEncode(tag),
    };
  }

  encryptStatus(status: string, generation = 0): Record<string, unknown> | null {
    const message: Record<string, unknown> = { type: "status", status };
    if (this.opts.sdkToken && status === "pairing_confirmed") {
      message.sdk_token = this.opts.sdkToken;
    }
    return this.encryptJson(JSON.stringify(message), generation);
  }

  #isProvisioning(generation: number): boolean {
    return generation !== 0 && generation === this.#generation && !this.#expireIfNeeded() && this.#state === "provisioning";
  }

  #clear(): void {
    this.#state = "idle";
    this.#deadline = 0;
    this.#rxKey = null;
    this.#txKey = null;
    this.#sessionIdB64 = "";
    this.#rxCounter = 0n;
    this.#txCounter = 0n;
  }

  #expireIfNeeded(): boolean {
    if (this.#state === "idle" || this.#now() <= this.#deadline) return false;
    this.#clear();
    return true;
  }
}

export interface MuseBleProvisionedCredentials {
  accessToken: string;
  refreshToken: string;
  username: string;
  apiUrl: string;
  apiUrlV2: string;
  noiseHost: string;
  preferredVmId?: string;
}

export interface MuseBleTransportPort {
  sendPackets: (packets: readonly Buffer[]) => Promise<void>;
  mtu: () => number;
  disconnect: (delayMs: number) => void;
}

function normalizePreferredVm(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > VM_ID_MAX) return undefined;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return undefined;
  }
  return value;
}

function isAllowedApiBase(raw: string, allowPrivateNetwork?: boolean): boolean {
  if (!raw) return true;
  const clean = raw.replace(/\/+$/, "");
  if (MUSE_SDK_ALLOWED_API_BASES.has(clean)) return true;
  if (allowPrivateNetwork) {
    const parsed = URL.parse(clean);
    return Boolean(parsed && (parsed.protocol === "https:" || parsed.protocol === "http:"));
  }
  return false;
}

function isAllowedNoiseHost(raw: string, allowPrivateNetwork?: boolean): boolean {
  if (!raw) return true;
  if (MUSE_SDK_ALLOWED_NOISE_HOSTS.has(raw)) return true;
  return Boolean(allowPrivateNetwork && /^[a-z0-9.:\[\]-]{1,128}$/i.test(raw));
}

export class MuseBleSetupController {
  readonly #assembler = new MuseBleChunkAssembler();
  #plaintextBlocked = false;
  #provisioning = false;
  #txQueue: Promise<void> = Promise.resolve();
  #rxQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: {
      pairing: MuseCommunityPairingSession;
      identity: MuseDeviceIdentity;
      version: string;
      transport: MuseBleTransportPort;
      allowPrivateNetwork?: boolean;
      onStage?: (stage: "handshaking" | "verifying") => void;
      onProvision: (creds: MuseBleProvisionedCredentials, isStillValid: () => boolean) => Promise<void>;
      onError?: (status: string) => void;
      onComplete: () => void;
    },
  ) {}

  onWrite(packet: Buffer): void {
    const message = this.#assembler.feed(packet);
    if (!message) return;
    this.#rxQueue = this.#rxQueue.then(() => this.handleMessage(message, false)).catch(() => undefined);
  }

  onDisconnect(): void {
    this.#assembler.reset();
    this.#plaintextBlocked = false;
    this.opts.pairing.reset();
  }

  async handleMessage(raw: Buffer, decrypted: boolean): Promise<void> {
    let command: unknown;
    try {
      command = JSON.parse(raw.toString("utf8"));
    } catch {
      await this.sendStatus("error_invalid_command");
      return;
    }
    if (!isRecord(command)) {
      await this.sendStatus("error_invalid_command");
      return;
    }
    const action = typeof command.action === "string" ? command.action : "";

    if (!decrypted && action === "pairing_client_hello") {
      await this.#handleHello(command);
    } else if (!decrypted && action === "pairing_encrypted") {
      await this.#handleRecord(command);
    } else if (action === "get_device_info") {
      await this.sendJson({
        type: "device_info",
        node_id: this.opts.identity.nodeId,
        version: this.opts.version,
        ...this.opts.pairing.deviceInfo(),
        build_sha: "",
        network_ready: true,
      });
    } else if (!decrypted && this.#plaintextBlocked) {
      // Ignore unexpected plaintext once encrypted pairing has begun.
    } else if (!decrypted && SENSITIVE_ACTIONS.has(action)) {
      await this.sendStatus("error_encryption_required");
    } else if (decrypted && action === "pairing_client_finished") {
      await this.#handleClientFinished(command);
    } else if (decrypted && SENSITIVE_ACTIONS.has(action) && !this.opts.pairing.confirmed) {
      await this.sendStatus("error_pairing_confirm_required");
    } else if (decrypted && action === "wifi_scan") {
      await this.sendEncryptedJson({
        type: "wifi_scan_result",
        networks: [{ ssid: "Use current connection", rssi: -40, secure: false }],
      });
    } else if (decrypted && action === "provision_v2") {
      await this.#handleProvision(command);
    } else {
      await this.sendStatus("error_unknown_action");
    }
  }

  async #handleHello(command: Record<string, unknown>): Promise<void> {
    try {
      const ready = this.opts.pairing.handleHello(command);
      this.#plaintextBlocked = true;
      this.opts.onStage?.("handshaking");
      await this.sendJson(ready);
    } catch (err) {
      const status = err instanceof MusePairingError ? err.status : "error_pairing_invalid_hello";
      await this.sendStatus(status);
    }
  }

  async #handleRecord(envelope: Record<string, unknown>): Promise<void> {
    let plaintext: string;
    try {
      plaintext = this.opts.pairing.decrypt(envelope);
    } catch (err) {
      const status = err instanceof MusePairingError ? err.status : "error_pairing_decrypt";
      try {
        await this.sendStatus(status);
      } finally {
        this.opts.onError?.(status);
        this.opts.transport.disconnect(DISCONNECT_AFTER_ERROR_MS);
      }
      return;
    }
    await this.handleMessage(Buffer.from(plaintext, "utf8"), true);
  }

  async #handleClientFinished(command: Record<string, unknown>): Promise<void> {
    const generation = this.opts.pairing.handleClientFinished(command);
    if (!generation) {
      try {
        await this.sendStatus("error_pairing_decrypt");
      } finally {
        this.opts.onError?.("error_pairing_decrypt");
        this.opts.transport.disconnect(DISCONNECT_AFTER_ERROR_MS);
      }
      return;
    }
    await this.sendStatus("pairing_confirmed", generation);
  }

  async #handleProvision(command: Record<string, unknown>): Promise<void> {
    const str = (key: string) => (typeof command[key] === "string" ? (command[key] as string) : "");
    if (
      typeof command.ssid !== "string"
      || typeof command.password !== "string"
      || !str("access_token")
      || !str("refresh_token")
      || str("token_type") !== "device"
    ) {
      await this.sendStatus("error_missing_credentials");
      return;
    }
    const apiUrl = str("api_url").trim();
    const apiUrlV2 = str("api_url_v2").trim();
    const noiseHost = str("noise_host").trim();
    if (
      !isAllowedApiBase(apiUrl, this.opts.allowPrivateNetwork)
      || !isAllowedApiBase(apiUrlV2, this.opts.allowPrivateNetwork)
      || !isAllowedNoiseHost(noiseHost, this.opts.allowPrivateNetwork)
    ) {
      await this.sendStatus("error_invalid_host");
      return;
    }
    if (this.#provisioning) {
      await this.sendStatus("error_operation_in_progress");
      return;
    }
    const generation = this.opts.pairing.markProvisioning();
    if (!generation) {
      await this.sendStatus("error_pairing_confirm_required");
      return;
    }
    this.#provisioning = true;
    const creds: MuseBleProvisionedCredentials = {
      accessToken: str("access_token").trim(),
      refreshToken: str("refresh_token").trim(),
      username: str("username").trim(),
      apiUrl,
      apiUrlV2,
      noiseHost,
      preferredVmId: normalizePreferredVm(command.preferred_vm_id),
    };
    this.opts.onStage?.("verifying");
    void this.#runProvision(creds, generation);
  }

  async #runProvision(creds: MuseBleProvisionedCredentials, generation: number): Promise<void> {
    try {
      await this.sendStatus("wifi_connecting", generation);
      await this.sendStatus("wifi_connected", generation);
      try {
        await this.opts.onProvision(creds, () => this.opts.pairing.isProvisioningValid(generation));
      } catch (err) {
        const status = err instanceof MuseProvisionFailedError ? err.status : "auth_failed";
        try {
          await this.sendStatus(status, generation);
        } finally {
          this.opts.onError?.(status);
          this.opts.transport.disconnect(500);
        }
        return;
      }
      await this.sendStatus("auth_ok", generation);
      this.opts.onComplete();
    } finally {
      this.#provisioning = false;
    }
  }

  sendStatus(status: string, generation = 0): Promise<void> {
    return this.#enqueueTx(async () => {
      const envelope = this.opts.pairing.encryptStatus(status, generation);
      if (envelope) {
        await this.#sendLocked(JSON.stringify(envelope));
        return;
      }
      if (generation || this.#plaintextBlocked || !PLAINTEXT_STATUSES.has(status)) return;
      await this.opts.transport.sendPackets([Buffer.from(status, "utf8")]);
    });
  }

  sendJson(obj: Record<string, unknown>): Promise<void> {
    return this.#enqueueTx(() => this.#sendLocked(JSON.stringify(obj)));
  }

  sendEncryptedJson(obj: Record<string, unknown>, generation = 0): Promise<void> {
    return this.#enqueueTx(async () => {
      const envelope = this.opts.pairing.encryptJson(JSON.stringify(obj), generation);
      if (!envelope) return;
      await this.#sendLocked(JSON.stringify(envelope));
    });
  }

  #enqueueTx(fn: () => Promise<void>): Promise<void> {
    this.#txQueue = this.#txQueue.then(fn, fn);
    return this.#txQueue;
  }

  async #sendLocked(text: string): Promise<void> {
    const packets = encodeMuseBleChunks(Buffer.from(text, "utf8"), this.opts.transport.mtu());
    await this.opts.transport.sendPackets(packets);
  }
}
