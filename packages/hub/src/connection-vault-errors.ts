import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

export type ConnectionVaultErrorCode =
  | "connection_vault_unavailable" | "connection_vault_locked" | "connection_vault_key_missing"
  | "connection_vault_corrupt" | "connection_vault_io" | "connection_vault_invalid_input" | "connection_vault_busy";

export interface ConnectionVaultKeyStore {
  /** `create=false` must never replace a missing master key for an existing vault. */
  getOrCreateKey(namespace: string, create?: boolean): Promise<Buffer>;
  checkAvailability?(): Promise<void>;
  /** Optional mutex wrapper for multi-step key initialization (e.g., cluster sync keypair creation). */
  runExclusive?<T>(operation: () => Promise<T>): Promise<T>;
}

const ERROR_MESSAGES: Record<ConnectionVaultErrorCode, string> = {
  connection_vault_unavailable: "本机安全凭证存储不可用。",
  connection_vault_locked: "系统密钥库已锁定或未授权，请解锁后重试。",
  connection_vault_key_missing: "本地凭证主密钥不可用，请恢复系统密钥库。",
  connection_vault_corrupt: "本地凭证库校验失败，未读取或覆盖凭据。",
  connection_vault_io: "无法访问本地凭证库，请检查目录权限和磁盘状态。",
  connection_vault_invalid_input: "凭证内容无效。",
  connection_vault_busy: "本地凭证库正被其他进程使用，请稍后重试。",
};

export class ConnectionVaultError extends Error {
  constructor(readonly code: ConnectionVaultErrorCode) { super(ERROR_MESSAGES[code]); this.name = "ConnectionVaultError"; }
}

export const isVaultRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function buildVaultProcessEnv(source: NodeJS.ProcessEnv, keys: readonly string[], allowWinPath = false): NodeJS.ProcessEnv {
  const res: NodeJS.ProcessEnv = { PATH: allowWinPath && process.platform === "win32" ? source.PATH : "/usr/bin:/bin", LANG: "C.UTF-8" };
  for (const name of keys) if (source[name]) res[name] = source[name];
  return res;
}

/** Output stays inside the trusted Hub; failures never include process output or input. */
export function runPrivateVaultProcess(
  command: string, args: string[],
  opts: { env: NodeJS.ProcessEnv; input?: string | Buffer; timeoutMs?: number; maxBytes?: number },
): Promise<{ status: number | null; output: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env: opts.env, windowsHide: true });
    const chunks: Buffer[] = [], max = opts.maxBytes ?? 16_384;
    let size = 0, failed = false;
    const timer = setTimeout(() => { failed = true; child.kill(); }, opts.timeoutMs ?? 15_000);
    child.stdin.on("error", () => { failed = true; });
    child.stdout.on("data", (chunk: Buffer) => {
      if ((size += chunk.length) > max) { failed = true; child.kill(); } else chunks.push(chunk);
    });
    child.once("error", () => { clearTimeout(timer); reject(new ConnectionVaultError("connection_vault_unavailable")); });
    child.once("close", (status) => {
      clearTimeout(timer);
      if (failed) reject(new ConnectionVaultError("connection_vault_unavailable"));
      else resolve({ status, output: Buffer.concat(chunks) });
    });
    child.stdin.end(opts.input);
  });
}

export function assertPrivateVaultDir(dir: string, tightenMode = false): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw new ConnectionVaultError("connection_vault_io");
  }
  if (tightenMode && process.platform !== "win32" && (stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

export function writePrivateVaultFile(filePath: string, content: Buffer | string, ensureDir = false): void {
  if (ensureDir) assertPrivateVaultDir(path.dirname(filePath), true);
  const tmp = `${filePath}.${randomBytes(10).toString("hex")}.tmp`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, filePath);
    if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  } finally { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }); }
}

export async function acquireVaultLockFile(lockPath: string, strictRelease: boolean): Promise<() => void> {
  const owner = JSON.stringify({ pid: process.pid, nonce: randomBytes(16).toString("hex") });
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (Date.now() >= deadline) throw new ConnectionVaultError("connection_vault_busy");
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try { fs.writeFileSync(fd, owner); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return () => {
        if (strictRelease) {
          if (fs.readFileSync(lockPath, "utf8") !== owner) throw new ConnectionVaultError("connection_vault_io");
          fs.unlinkSync(lockPath);
        } else {
          try { if (fs.readFileSync(lockPath, "utf8") === owner) fs.unlinkSync(lockPath); } catch {}
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new ConnectionVaultError("connection_vault_io");
      let stat: fs.Stats, prev: unknown;
      try {
        stat = fs.lstatSync(lockPath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new ConnectionVaultError("connection_vault_io");
        try { prev = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { prev = undefined; }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (err instanceof ConnectionVaultError) throw err;
        if (strictRelease) throw err;
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      if (isVaultRecord(prev) && typeof prev.pid === "number" && Number.isInteger(prev.pid) && prev.pid > 0 && (!strictRelease || typeof prev.nonce === "string")) {
        let gone = false;
        try { process.kill(prev.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") gone = true; }
        if (gone) {
          try {
            const cur = fs.lstatSync(lockPath);
            if (cur.ino === stat.ino && cur.dev === stat.dev && cur.mtimeMs === stat.mtimeMs) fs.unlinkSync(lockPath);
          } catch (e) { if (strictRelease && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
          continue;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

export function runSerialVaultQueue<T>(queues: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}
