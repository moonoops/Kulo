import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type http from "node:http";
import type net from "node:net";
import path from "node:path";

const WIN_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const READONLY_CODES = new Set(["EACCES", "EPERM", "ENOTEMPTY"]);
const SEP_CODE = path.sep.charCodeAt(0);
const errnoCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;
const canRetryRename = (err: unknown, i: number, max: number): boolean => i < max && WIN_RENAME_CODES.has(errnoCode(err) ?? "");
const retryCount = (opts: { platform?: NodeJS.Platform; maxRetries?: number }): number => (opts.platform ?? process.platform) === "win32" ? (opts.maxRetries ?? 5) : 0;
const retryDelayMs = (i: number): number => Math.min(100, 10 * (i + 1));

export function trySync<T>(fn: () => T): T | undefined;
export function trySync<T>(fn: () => T, fallback: T): T;
export function trySync<T>(fn: () => T, fallback?: T): T | undefined {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
export const tryJson = <T = unknown>(raw: string): T | undefined => trySync(() => JSON.parse(raw) as T);
export const errMsg = (e: unknown, fb?: string): string => (e instanceof Error ? e.message : (fb ?? String(e)));
export const isWindowsPlatform = (p: NodeJS.Platform = process.platform): boolean => p === "win32";
export const safeChmodSync = (file: string, mode: number, p: NodeJS.Platform = process.platform): void => { if (p !== "win32") fs.chmodSync(file, mode); };
export const safeFchmodSync = (fd: number, mode: number, p: NodeJS.Platform = process.platform): void => { if (p !== "win32") fs.fchmodSync(fd, mode); };
export async function safeHandleChmod(h: fsp.FileHandle, mode: number, p: NodeJS.Platform = process.platform): Promise<void> { if (p !== "win32") await h.chmod(mode); }
export const hasForbiddenPosixPermissions = (stat: Pick<fs.Stats, "mode">, mask = 0o077, p: NodeJS.Platform = process.platform): boolean => p !== "win32" && (stat.mode & mask) !== 0;
export const isOwnerMismatch = (stat: Pick<fs.Stats, "uid">): boolean => typeof process.getuid === "function" && stat.uid !== process.getuid();
export const isExecutableFile = (cand: string): boolean => trySync(() => fs.statSync(cand).isFile() && (fs.accessSync(cand, fs.constants.X_OK), true), false);
export function safeTokenEqual(actual: unknown, expected: Buffer | string): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(actual);
  const b = Buffer.isBuffer(expected) ? expected : Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function listenServer(server: net.Server, opts: net.ListenOptions): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(opts, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
export const closeServer = (server: net.Server): Promise<void> =>
  new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
export async function readBoundedBody(
  req: http.IncomingMessage, limit: number,
  opts?: { destroyOnLimit?: boolean; message?: string; status?: number },
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of opts?.destroyOnLimit ? req : req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > limit) {
      if (opts?.destroyOnLimit) req.destroy();
      else req.resume();
      throw Object.assign(new Error(opts?.message ?? "Payload too large"), { status: opts?.status ?? 413, code: "BODY_LIMIT" });
    }
    chunks.push(data);
  }
  return Buffer.concat(chunks, bytes);
}
export function isWithinCanonicalDir(cand: string, root: string, p: NodeJS.Platform = process.platform): boolean {
  if (p !== "win32") {
    if (cand === root) return true;
    return root === "/" ? cand.startsWith("/") : cand.length > root.length && cand.charCodeAt(root.length) === SEP_CODE && cand.startsWith(root);
  }
  const rel = path.relative(root, cand);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
export function atomicReplaceFileSync(tmp: string, target: string, opts: { platform?: NodeJS.Platform; maxRetries?: number } = {}): void {
  const max = retryCount(opts);
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (error) {
      if (!canRetryRename(error, i, max)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs(i));
    }
  }
}
export async function atomicReplaceFile(tmp: string, target: string, opts: { platform?: NodeJS.Platform; maxRetries?: number } = {}): Promise<void> {
  const max = retryCount(opts);
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(tmp, target);
      return;
    } catch (error) {
      if (!canRetryRename(error, i, max)) throw error;
      await new Promise((r) => setTimeout(r, retryDelayMs(i)));
    }
  }
}
export function ensurePrivateDir(dir: string, opts: { mode?: number; platform?: NodeJS.Platform; errorMessage?: string } = {}): string {
  const mode = opts.mode ?? 0o700;
  fs.mkdirSync(dir, { recursive: true, mode });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(opts.errorMessage ?? `Private directory is unavailable: ${dir}`);
  safeChmodSync(dir, mode, opts.platform);
  return dir;
}
export function writePrivateJsonAtomic(
  filePath: string, data: unknown,
  opts: { pretty?: boolean; fsync?: boolean; platform?: NodeJS.Platform; dirErrorMessage?: string; symlinkErrorMessage?: string } = {},
): void {
  ensurePrivateDir(path.dirname(filePath), { platform: opts.platform, errorMessage: opts.dirErrorMessage });
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
    throw new Error(opts.symlinkErrorMessage ?? `Refusing to write private JSON to symbolic link: ${filePath}`);
  }
  const tmp = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  const payload = opts.pretty === false ? JSON.stringify(data) : `${JSON.stringify(data, null, 2)}\n`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, payload, "utf8");
      if (opts.fsync !== false) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    atomicReplaceFileSync(tmp, filePath, { platform: opts.platform });
    safeChmodSync(filePath, 0o600, opts.platform);
  } finally { fs.rmSync(tmp, { force: true }); }
}
export function readPrivateJson<T = unknown>(
  filePath: string,
  opts: { platform?: NodeJS.Platform; checkPermissions?: boolean; checkOwner?: boolean; fileErrorMessage?: string; modeErrorMessage?: string } = {},
): T | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(opts.fileErrorMessage ?? `Private JSON path must be a regular file: ${filePath}`);
  if (opts.checkPermissions !== false && hasForbiddenPosixPermissions(stat, 0o077, opts.platform)) {
    throw new Error(opts.modeErrorMessage ?? `Private JSON file must have 0600 permissions: ${filePath}`);
  }
  if (opts.checkOwner && isOwnerMismatch(stat)) throw new Error(opts.fileErrorMessage ?? `Private JSON file belongs to another user: ${filePath}`);
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}
function clearReadonlyAttributesSync(target: string): void {
  const stat = trySync(() => fs.lstatSync(target));
  if (!stat || stat.isSymbolicLink()) return;
  trySync(() => fs.chmodSync(target, stat.isDirectory() ? 0o777 : 0o666));
  if (!stat.isDirectory()) return;
  for (const e of trySync(() => fs.readdirSync(target, { withFileTypes: true }), [])) clearReadonlyAttributesSync(path.join(target, e.name));
}
const canRetryReadonly = (err: unknown, p: NodeJS.Platform) => p !== "win32" && READONLY_CODES.has(errnoCode(err) ?? "");
export function removeReadonlyTreeSync(target: string, p: NodeJS.Platform = process.platform): void {
  if (!fs.existsSync(target)) return;
  if (p === "win32") clearReadonlyAttributesSync(target);
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    if (!canRetryReadonly(error, p)) throw error;
    clearReadonlyAttributesSync(target);
    fs.rmSync(target, { recursive: true, force: true });
  }
}
export async function removeReadonlyTree(target: string, p: NodeJS.Platform = process.platform): Promise<void> {
  if (p === "win32") clearReadonlyAttributesSync(target);
  try {
    await fsp.rm(target, { recursive: true, force: true });
  } catch (error) {
    if (!canRetryReadonly(error, p)) throw error;
    clearReadonlyAttributesSync(target);
    await fsp.rm(target, { recursive: true, force: true });
  }
}
