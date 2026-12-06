import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { IpcMain, IpcMainInvokeEvent } from "electron";

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const isWin = () => process.platform === "win32";
const isOwned = (s: Pick<fs.Stats, "uid">) => isWin() || typeof process.getuid !== "function" || s.uid === process.getuid();
const isEnoent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const tmpFile = (file: string, prefix = "kulo") => path.join(path.dirname(file), `.${prefix}-${randomBytes(12).toString("hex")}.tmp`);
const shouldRetry = (e: unknown, attempt: number, max: number) => attempt < max && RETRY_CODES.has((e as NodeJS.ErrnoException).code ?? "");
const checkRegular = (stat: fs.Stats, msg: string, checkUid: boolean): fs.Stats => {
  if (!stat.isFile() || stat.isSymbolicLink() || (checkUid && !isOwned(stat))) throw new Error(msg);
  return stat;
};

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const safeDesktopChmod = async (target: string, mode: number): Promise<void> => { if (!isWin()) await fsp.chmod(target, mode); };
export const hasDesktopForbiddenPosixPermissions = (stat: Pick<fs.Stats, "mode">): boolean => !isWin() && (stat.mode & 0o077) !== 0;

export function assertOwnedRegularFileSync(file: string, msg: string, checkUid = true): fs.Stats | undefined {
  try { return checkRegular(fs.lstatSync(file), msg, checkUid); } catch (e) { if (isEnoent(e)) return undefined; throw e; }
}

export async function assertOwnedRegularFile(file: string, msg: string, checkUid = true): Promise<fs.Stats | undefined> {
  try { return checkRegular(await fsp.lstat(file), msg, checkUid); } catch (e) { if (isEnoent(e)) return undefined; throw e; }
}

export function ensurePrivateDirSync(dir: string, msg: string, chmod = true): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !isOwned(stat)) throw new Error(msg);
  if (chmod && !isWin()) fs.chmodSync(dir, 0o700);
}

export async function ensurePrivateDir(dir: string, msg: string): Promise<void> {
  try { await fsp.mkdir(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !isOwned(stat) || hasDesktopForbiddenPosixPermissions(stat)) throw new Error(msg);
}

export function readSecureFileSync(
  file: string, maxBytes: number, invalidMsg: string, opts: { chmod?: number; minBytes?: number } = {},
): string | undefined {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW); } catch (e) { if (isEnoent(e)) return undefined; throw e; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (opts.minBytes !== undefined && stat.size < opts.minBytes) || !isOwned(stat)) throw new Error(invalidMsg);
    if (opts.chmod !== undefined && !isWin()) fs.fchmodSync(fd, opts.chmod);
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

export function readSecureJsonFile<T>(file: string, maxBytes: number, invalidMsg: string, parse: (raw: unknown) => T): T | undefined {
  const text = readSecureFileSync(file, maxBytes, invalidMsg);
  return text === undefined ? undefined : parse(JSON.parse(text));
}

export function writeSecureFileSync(
  file: string, data: string | Buffer, opts: { prefix?: string; invalidTarget?: string; writeError?: string; checkUid?: boolean } = {},
): void {
  if (opts.invalidTarget) assertOwnedRegularFileSync(file, opts.invalidTarget, opts.checkUid ?? true);
  const tmp = tmpFile(file, opts.prefix), max = isWin() ? 5 : 1;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    for (let i = 1; i <= max; i++) {
      try { fs.renameSync(tmp, file); return; }
      catch (e) { if (!shouldRetry(e, i, max)) throw e; const until = Date.now() + 20 * i; while (Date.now() < until) { /* backoff */ } }
    }
  } catch (e) { throw opts.writeError ? new Error(opts.writeError) : e; }
  finally { fs.rmSync(tmp, { force: true }); }
}

export async function writeSecureFileAsync(
  file: string, data: string | Buffer, opts: { prefix?: string; invalidTarget?: string; checkUid?: boolean } = {},
): Promise<void> {
  if (opts.invalidTarget) await assertOwnedRegularFile(file, opts.invalidTarget, opts.checkUid ?? true);
  const tmp = tmpFile(file, opts.prefix), max = isWin() ? 5 : 1;
  try {
    await fsp.writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    for (let i = 1; i <= max; i++) {
      try { await fsp.rename(tmp, file); return; }
      catch (e) { if (!shouldRetry(e, i, max)) throw e; await new Promise((r) => setTimeout(r, 25 * i)); }
    }
  } finally { await fsp.rm(tmp, { force: true }); }
}

export function writeExclusiveLinkSync(file: string, data: string, prefix: string): void {
  const tmp = tmpFile(file, prefix);
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    try { fs.linkSync(tmp, file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  } finally { fs.rmSync(tmp, { force: true }); }
}

export type TrustedIpcOwner = { isDestroyed(): boolean; webContents: { mainFrame: unknown; isDestroyed(): boolean } };
export type TrustedIpcEvent = { sender: unknown; senderFrame: { origin: string } | null };

export function isTrustedFileActionSender(e: TrustedIpcEvent, owner: TrustedIpcOwner | undefined, origin: string | undefined): boolean {
  return Boolean(owner && !owner.isDestroyed() && !owner.webContents.isDestroyed() && origin &&
    e.sender === owner.webContents && e.senderFrame === owner.webContents.mainFrame && e.senderFrame?.origin === origin);
}

export function registerTrustedIpc(opts: {
  ipc: Pick<IpcMain, "handle">; owner(): TrustedIpcOwner | undefined; rendererOrigin(): string | undefined;
  denied: string; invalidArgs?: string;
  routes: ReadonlyArray<{ channel: string; min?: number; max?: number; fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown }>;
}): void {
  for (const r of opts.routes) {
    opts.ipc.handle(r.channel, (e: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (!isTrustedFileActionSender(e, opts.owner(), opts.rendererOrigin())) throw new Error(opts.denied);
      if ((r.min !== undefined && args.length < r.min) || (r.max !== undefined && args.length > r.max)) throw new Error(opts.invalidArgs ?? "参数无效。");
      return r.fn(e, ...args);
    });
  }
}
