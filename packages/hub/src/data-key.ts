import { HUB_DATABASES, assertDatabaseKey } from "./core/protected-sqlite.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { systemKeyStore, type ConnectionVaultKeyStore } from "./connection-vault.js";
import {
  aesGcmOpen, aesGcmSeal, assertPrivateVaultDir, decodeBase64Strict, isVaultRecord, sha256Hex,
  withZeroed, writePrivateVaultFile,
} from "./connection-vault-errors.js";
import { KuloHttpError } from "./core/errors.js";

export const KEY_RECORD = ".secure/data-key.json";
const HEADER = "KULO-KEY-1\n";
export const KEY_SIZE = HEADER.length + 45;
const DEVICE = "kulo-data-local-v1", DATA = "kulo-data-wrap-v1";
const namespace = (dir: string) => sha256Hex(DEVICE, "\0", path.resolve(dir));
type RecordV1 = { version: 1; local: string; wrapped: string; saved: boolean };
export type OpenKeys = { data: Buffer; recovery: Buffer; saved: boolean };
export const discardKeys = (keys: OpenKeys) => { keys.data.fill(0); keys.recovery.fill(0); };
export const keyLabel = (bytes: Buffer) => sha256Hex(bytes).slice(0, 10).toUpperCase();
export const exportKey = (bytes: Buffer) => Buffer.from(HEADER + bytes.toString("base64") + "\n", "ascii");
export function parseDataKey(file: Buffer): Buffer {
  try {
    if (file.length === KEY_SIZE && file.subarray(0, HEADER.length).equals(Buffer.from(HEADER)) && file.at(-1) === 10) {
      return decodeBase64Strict(file.subarray(HEADER.length, -1).toString("utf8"), 44, 32);
    }
  } catch { /* Return the same public error for all malformed encodings. */ }
  throw new KuloHttpError(400, "invalid_key_file", "请选择有效的 Kulo 密钥文件。");
}
function seal(key: Buffer, context: string, input: Buffer): string {
  if (input.length !== 32 || key.length !== 32) throw new Error("数据密钥不可用。");
  const { iv, tag, data } = aesGcmSeal(key, Buffer.from(context), input);
  return Buffer.concat([iv, tag, data]).toString("base64");
}
function unseal(key: Buffer, context: string, input: string) {
  const raw = decodeBase64Strict(input, 80, 60);
  return aesGcmOpen(key, Buffer.from(context), raw.subarray(0, 12), raw.subarray(12, 28), raw.subarray(28));
}
function readRecord(dir: string): RecordV1 | undefined {
  const file = path.join(dir, KEY_RECORD);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile() && stat.size < 2048) {
    const obj: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isVaultRecord(obj) && obj.version === 1 && typeof obj.local === "string" && typeof obj.wrapped === "string" &&
      typeof obj.saved === "boolean") return { version: 1, local: obj.local, wrapped: obj.wrapped, saved: obj.saved };
  }
  throw new Error("数据密钥信息无法读取。");
}
export class DataLockedError extends Error {
  constructor() { super("未能从系统中获取匹配的数据密钥，无法加载 Kulo 数据。"); }
}
async function deviceKey(store: ConnectionVaultKeyStore, dir: string, create: boolean) {
  const key = await store.getOrCreateKey(namespace(dir), create);
  if (key.length !== 32) throw new DataLockedError();
  return Buffer.from(key);
}

// The OS holds the wrapping key. A single atomic replacement publishes both the local
// and portable envelopes. Rotation never rewrites live SQLite pages or changes old archives.
export async function stageKeyRecord(dir: string, keys: OpenKeys, store: ConnectionVaultKeyStore, create: boolean) {
  assertPrivateVaultDir(path.join(dir, ".secure"), true);
  const device = await deviceKey(store, dir, create);
  const context = DEVICE + Number(keys.saved);
  const wrapped = seal(keys.recovery, DATA, keys.data);
  const local = withZeroed(device, () => seal(device, context + wrapped, keys.recovery));
  const verified = await deviceKey(store, dir, false);
  withZeroed(verified, () => {
    const recovery = unseal(verified, context + wrapped, local);
    withZeroed(recovery, () => {
      const data = unseal(recovery, DATA, wrapped);
      withZeroed(data, () => { if (!timingSafeEqual(data, keys.data)) throw new DataLockedError(); });
    });
  });
  return JSON.stringify({ version: 1, local, wrapped, saved: keys.saved });
}
function hasEncryptedFiles(dir: string) {
  return HUB_DATABASES.some(name => {
    const file = path.join(dir, name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return false;
    if (!st.isFile()) return true;
    if (!st.size) return false;
    const fd = fs.openSync(file, "r"), signature = Buffer.alloc(16);
    try { fs.readSync(fd, signature, 0, signature.length, 0); } finally { fs.closeSync(fd); }
    return !signature.equals(Buffer.from("SQLite format 3\0"));
  });
}

export async function openDataKeys(
  dir: string, store = systemKeyStore(dir), uploaded?: Buffer,
): Promise<OpenKeys> {
  let recovery: Buffer | undefined, data: Buffer | undefined;
  try {
    assertPrivateVaultDir(path.join(dir, ".secure"), true);
    const record = readRecord(dir);
    if (!record) {
      if (hasEncryptedFiles(dir) || uploaded) throw new DataLockedError();
      recovery = randomBytes(32); data = randomBytes(32);
      const keys = { data, recovery, saved: false };
      writePrivateVaultFile(path.join(dir, KEY_RECORD), await stageKeyRecord(dir, keys, store, true));
      return keys;
    }
    if (uploaded) recovery = parseDataKey(uploaded);
    else {
      const device = await deviceKey(store, dir, false);
      recovery = withZeroed(device, () => unseal(device, DEVICE + Number(record.saved) + record.wrapped, record.local));
    }
    data = unseal(recovery, DATA, record.wrapped);
    assertDatabaseKey(path.join(dir, "kulo.sqlite"), data);
    const keys = { data, recovery, saved: !!uploaded || record.saved };
    if (uploaded) writePrivateVaultFile(path.join(dir, KEY_RECORD), await stageKeyRecord(dir, keys, store, true));
    return keys;
  } catch {
    recovery?.fill(0); data?.fill(0);
    throw new DataLockedError();
  }
}
export async function installPromotedDataKey(dir: string, key: Buffer, store = systemKeyStore(dir)) {
  const keys = { data: key, recovery: randomBytes(32), saved: false };
  try { writePrivateVaultFile(path.join(dir, KEY_RECORD), await stageKeyRecord(dir, keys, store, true)); }
  finally { keys.recovery.fill(0); }
}

export class KeyExport {
  #pending?: { principal: string; candidate: Buffer; expires: number };
  constructor(private dir: string, private store: ConnectionVaultKeyStore, private keys: OpenKeys) {}
  get pending() {
    if (this.#pending && this.#pending.expires <= Date.now()) this.cancel();
    return !!this.#pending;
  }
  cancel(principal?: string) {
    if (principal && this.#pending?.principal !== principal) return;
    this.#pending?.candidate.fill(0);
    this.#pending = undefined;
  }
  start(principal: string, rotate: boolean) {
    if (this.keys.saved !== rotate || (this.#pending && this.#pending.expires > Date.now())) {
      throw new KuloHttpError(409, "key_state_changed", "密钥状态已变化或正在保存，请稍后重试。");
    }
    this.cancel();
    // Even the first export is provisional. A canceled download must never unlock the live data.
    const candidate = randomBytes(32);
    this.#pending = { principal, candidate, expires: Date.now() + 10 * 60_000 };
    return exportKey(candidate);
  }
  async commit(principal: string, file: Buffer) {
    const pending = this.#pending;
    if (!pending || pending.principal !== principal || pending.expires <= Date.now()) {
      throw new KuloHttpError(409, "key_expired", "保存请求已过期，请重新保存密钥。");
    }
    const next = parseDataKey(file);
    try {
      if (!timingSafeEqual(next, pending.candidate)) throw new KuloHttpError(400, "key_mismatch", "密钥不匹配，请选择刚刚下载的密钥文件。");
      const record = await stageKeyRecord(this.dir, { data: this.keys.data, recovery: next, saved: true }, this.store, false);
      if (pending !== this.#pending) throw new DataLockedError();
      writePrivateVaultFile(path.join(this.dir, KEY_RECORD), record);
      this.keys.recovery.fill(0);
      this.keys.recovery = Buffer.from(next);
      this.keys.saved = true;
      this.cancel();
    } finally { next.fill(0); }
  }
}

export function readDataKeyFile(file: string): Buffer {
  const raw = Buffer.alloc(KEY_SIZE);
  try {
    if (!fs.lstatSync(file).isFile()) throw new DataLockedError();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== KEY_SIZE || fs.readSync(fd, raw, 0, KEY_SIZE, 0) !== KEY_SIZE) throw new DataLockedError();
      parseDataKey(raw).fill(0);
      return raw;
    } finally { fs.closeSync(fd); }
  } catch {
    raw.fill(0);
    throw new Error("请选择有效的 Kulo 密钥文件。");
  }
}
