import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

export const isVaultRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export type ConnectionVaultErrorCode =
  | "connection_vault_unavailable" | "connection_vault_locked" | "connection_vault_key_missing"
  | "connection_vault_corrupt" | "connection_vault_io" | "connection_vault_invalid_input" | "connection_vault_busy";
export interface ConnectionVaultKeyStore {
  getOrCreateKey(namespace: string, create?: boolean): Promise<Buffer>; checkAvailability?(): Promise<void>; runExclusive?<T>(operation: () => Promise<T>): Promise<T>;
}
export const VE = {
  unavail: "connection_vault_unavailable", locked: "connection_vault_locked", missing: "connection_vault_key_missing",
  corrupt: "connection_vault_corrupt", io: "connection_vault_io", input: "connection_vault_invalid_input", busy: "connection_vault_busy",
} as const satisfies Record<string, ConnectionVaultErrorCode>;

const ERROR_MESSAGES: Record<ConnectionVaultErrorCode, string> = {
  connection_vault_unavailable: "本机安全凭证存储不可用。", connection_vault_locked: "系统密钥库已锁定或未授权，请解锁后重试。",
  connection_vault_key_missing: "本地凭证主密钥不可用，请恢复系统密钥库。", connection_vault_corrupt: "本地凭证库校验失败，未读取或覆盖凭据。",
  connection_vault_io: "无法访问本地凭证库，请检查目录权限和磁盘状态。", connection_vault_invalid_input: "凭证内容无效。",
  connection_vault_busy: "本地凭证库正被其他进程使用，请稍后重试。",
};

export class ConnectionVaultError extends Error {
  constructor(readonly code: ConnectionVaultErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "ConnectionVaultError";
  }
}
export function vaultErr(code: ConnectionVaultErrorCode): never {
  throw new ConnectionVaultError(code);
}
export function checkVault(cond: unknown, code: ConnectionVaultErrorCode = VE.corrupt): asserts cond {
  if (!cond) throw new ConnectionVaultError(code);
}
export function rethrowVault(err: unknown, fallback: ConnectionVaultErrorCode): never {
  throw err instanceof ConnectionVaultError ? err : new ConnectionVaultError(fallback);
}
export const sha256Hex = (...parts: Array<string | Buffer>): string =>
  parts.reduce((h, p) => h.update(p), createHash("sha256")).digest("hex");

export function withZeroed<T>(buf: Buffer | readonly Buffer[], fn: () => T): T {
  try {
    return fn();
  } finally {
    if (Array.isArray(buf)) for (const b of buf) b.fill(0);
    else (buf as Buffer).fill(0);
  }
}
export function decodeBase64Strict(value: unknown, maxLen: number, size?: number, code: ConnectionVaultErrorCode = VE.corrupt): Buffer {
  checkVault(typeof value === "string" && value.length <= maxLen && value.length % 4 === 0 && /^[a-zA-Z0-9+/]*={0,2}$/.test(value), code);
  const decoded = Buffer.from(value, "base64");
  checkVault(decoded.toString("base64") === value && (size === undefined || decoded.length === size), code);
  return decoded;
}
export function aesGcmSeal(key: Buffer, aad: Buffer, plaintext: Buffer): { iv: Buffer; tag: Buffer; data: Buffer } {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key, iv).setAAD(aad);
  const data = plaintext.length ? Buffer.concat([c.update(plaintext), c.final()]) : (c.final(), Buffer.alloc(0));
  return { iv, tag: c.getAuthTag(), data };
}
export function aesGcmOpen(key: Buffer, aad: Buffer, iv: Buffer, tag: Buffer, data: Buffer): Buffer {
  try {
    const d = createDecipheriv("aes-256-gcm", key, iv).setAAD(aad).setAuthTag(tag);
    return data.length ? Buffer.concat([d.update(data), d.final()]) : (d.final(), Buffer.alloc(0));
  } catch {
    throw new ConnectionVaultError(VE.corrupt);
  }
}
export function buildVaultProcessEnv(source: NodeJS.ProcessEnv, keys: readonly string[], allowWinPath = false): NodeJS.ProcessEnv {
  const res: NodeJS.ProcessEnv = { PATH: allowWinPath && process.platform === "win32" ? source.PATH : "/usr/bin:/bin", LANG: "C.UTF-8" };
  for (const name of keys) if (source[name]) res[name] = source[name];
  return res;
}

/** Output stays inside the trusted Hub; failures never include process output or input. */
export function runPrivateVaultProcess(
  command: string, args: string[], opts: { env: NodeJS.ProcessEnv; input?: string | Buffer; timeoutMs?: number; maxBytes?: number },
): Promise<{ status: number | null; output: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env: opts.env, windowsHide: true });
    const chunks: Buffer[] = [], max = opts.maxBytes ?? 16_384;
    let size = 0, failed = false;
    const abort = () => (failed = true, void child.kill()), timer = setTimeout(abort, opts.timeoutMs ?? 15_000);
    child.stdin.on("error", () => void (failed = true));
    child.stdout.on("data", (chunk: Buffer) => void ((size += chunk.length) > max ? abort() : chunks.push(chunk)));
    const finish = (status: number | null, err: boolean) => {
      clearTimeout(timer);
      if (err || failed) reject(new ConnectionVaultError(VE.unavail));
      else resolve({ status, output: Buffer.concat(chunks) });
    };
    child.once("error", () => finish(null, true));
    child.once("close", (status) => finish(status, false));
    child.stdin.end(opts.input);
  });
}

export function assertPrivateVaultDir(dir: string, tightenMode = false): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  checkVault(stat.isDirectory() && !stat.isSymbolicLink() && (typeof process.getuid !== "function" || stat.uid === process.getuid()), VE.io);
  if (tightenMode && process.platform !== "win32" && (stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}
export function writePrivateVaultFile(filePath: string, content: Buffer | string, ensureDir = false): void {
  if (ensureDir) assertPrivateVaultDir(path.dirname(filePath), true);
  const tmp = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`, fd = fs.openSync(tmp, "wx", 0o600);
  let closed = false;
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
    fs.renameSync(tmp, filePath);
    if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  } catch (err) {
    if (!closed) try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}
const isPidGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
};

export async function acquireVaultLockFile(lockPath: string, strictRelease: boolean): Promise<() => void> {
  const owner = JSON.stringify({ pid: process.pid, nonce: randomBytes(16).toString("hex") });
  const deadline = Date.now() + 10_000, pause = () => new Promise((r) => setTimeout(r, 25));
  for (;;) {
    checkVault(Date.now() < deadline, VE.busy);
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, owner);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          if (fs.readFileSync(lockPath, "utf8") === owner) fs.unlinkSync(lockPath);
          else if (strictRelease) throw new ConnectionVaultError(VE.io);
        } catch (err) {
          if (strictRelease) throw err;
        }
      };
    } catch (error) {
      checkVault((error as NodeJS.ErrnoException).code === "EEXIST", VE.io);
      let stat: fs.Stats, prev: unknown;
      try {
        stat = fs.lstatSync(lockPath);
        checkVault(stat.isFile() && !stat.isSymbolicLink(), VE.io);
        try {
          prev = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        } catch {
          prev = undefined;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (err instanceof ConnectionVaultError || strictRelease) throw err;
        await pause();
        continue;
      }
      if (isVaultRecord(prev) && typeof prev.pid === "number" && Number.isInteger(prev.pid) && prev.pid > 0
        && (!strictRelease || typeof prev.nonce === "string") && isPidGone(prev.pid)) {
        try {
          const cur = fs.lstatSync(lockPath);
          if (cur.ino === stat.ino && cur.dev === stat.dev && cur.mtimeMs === stat.mtimeMs) fs.unlinkSync(lockPath);
        } catch (e) {
          if (strictRelease && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        continue;
      }
      await pause();
    }
  }
}

export function runSerialVaultQueue<T>(queues: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn), tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => void (queues.get(key) === tail && queues.delete(key)));
  return run;
}
