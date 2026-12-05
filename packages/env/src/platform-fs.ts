import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const WINDOWS_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const READONLY_RETRY_CODES = new Set(["EACCES", "EPERM", "ENOTEMPTY"]);
const DEFAULT_RENAME_RETRIES = 5;
const SEP_CODE = path.sep.charCodeAt(0);

const errnoCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;
const canRetryRename = (err: unknown, attempt: number, max: number): boolean =>
  attempt < max && WINDOWS_RETRYABLE_RENAME_CODES.has(errnoCode(err) ?? "");
const retryCount = (opts: { platform?: NodeJS.Platform; maxRetries?: number }): number =>
  (opts.platform ?? process.platform) === "win32" ? (opts.maxRetries ?? DEFAULT_RENAME_RETRIES) : 0;

export const isWindowsPlatform = (platform: NodeJS.Platform = process.platform): boolean => platform === "win32";
export const safeChmodSync = (filePath: string, mode: number, platform: NodeJS.Platform = process.platform): void => {
  if (platform !== "win32") fs.chmodSync(filePath, mode);
};
export const safeFchmodSync = (fd: number, mode: number, platform: NodeJS.Platform = process.platform): void => {
  if (platform !== "win32") fs.fchmodSync(fd, mode);
};
export async function safeHandleChmod(handle: fsp.FileHandle, mode: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== "win32") await handle.chmod(mode);
}
export const hasForbiddenPosixPermissions = (stat: Pick<fs.Stats, "mode">, mask = 0o077, platform: NodeJS.Platform = process.platform): boolean =>
  platform !== "win32" && (stat.mode & mask) !== 0;
export const isOwnerMismatch = (stat: Pick<fs.Stats, "uid">): boolean =>
  typeof process.getuid === "function" && stat.uid !== process.getuid();

export function isWithinCanonicalDir(candidate: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") {
    if (candidate === root) return true;
    if (root === "/") return candidate.startsWith("/");
    return candidate.length > root.length && candidate.charCodeAt(root.length) === SEP_CODE && candidate.startsWith(root);
  }
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function atomicReplaceFileSync(
  temporaryPath: string,
  targetPath: string,
  options: { platform?: NodeJS.Platform; maxRetries?: number } = {},
): void {
  const maxRetries = retryCount(options);
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(temporaryPath, targetPath); return; }
    catch (error) {
      if (!canRetryRename(error, attempt, maxRetries)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(100, 10 * (attempt + 1)));
    }
  }
}

export async function atomicReplaceFile(
  temporaryPath: string,
  targetPath: string,
  options: { platform?: NodeJS.Platform; maxRetries?: number } = {},
): Promise<void> {
  const maxRetries = retryCount(options);
  for (let attempt = 0; ; attempt++) {
    try { await fsp.rename(temporaryPath, targetPath); return; }
    catch (error) {
      if (!canRetryRename(error, attempt, maxRetries)) throw error;
      await new Promise((r) => setTimeout(r, Math.min(100, 10 * (attempt + 1))));
    }
  }
}

export function ensurePrivateDir(
  dirPath: string,
  options: { mode?: number; platform?: NodeJS.Platform; errorMessage?: string } = {},
): string {
  const mode = options.mode ?? 0o700;
  fs.mkdirSync(dirPath, { recursive: true, mode });
  const stat = fs.lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(options.errorMessage ?? `Private directory is unavailable: ${dirPath}`);
  }
  safeChmodSync(dirPath, mode, options.platform);
  return dirPath;
}

export function writePrivateJsonAtomic(
  filePath: string,
  data: unknown,
  options: { pretty?: boolean; fsync?: boolean; platform?: NodeJS.Platform; dirErrorMessage?: string; symlinkErrorMessage?: string } = {},
): void {
  ensurePrivateDir(path.dirname(filePath), { platform: options.platform, errorMessage: options.dirErrorMessage });
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
    throw new Error(options.symlinkErrorMessage ?? `Refusing to write private JSON to symbolic link: ${filePath}`);
  }
  const temporary = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  const payload = options.pretty === false ? JSON.stringify(data) : `${JSON.stringify(data, null, 2)}\n`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, payload, "utf8");
      if (options.fsync !== false) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    atomicReplaceFileSync(temporary, filePath, { platform: options.platform });
    safeChmodSync(filePath, 0o600, options.platform);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function readPrivateJson<T = unknown>(
  filePath: string,
  options: { platform?: NodeJS.Platform; checkPermissions?: boolean; checkOwner?: boolean; fileErrorMessage?: string; modeErrorMessage?: string } = {},
): T | undefined {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filePath); }
  catch (error) { if (errnoCode(error) === "ENOENT") return undefined; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(options.fileErrorMessage ?? `Private JSON path must be a regular file: ${filePath}`);
  }
  if (options.checkPermissions !== false && hasForbiddenPosixPermissions(stat, 0o077, options.platform)) {
    throw new Error(options.modeErrorMessage ?? `Private JSON file must have 0600 permissions: ${filePath}`);
  }
  if (options.checkOwner && isOwnerMismatch(stat)) {
    throw new Error(options.fileErrorMessage ?? `Private JSON file belongs to another user: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

function clearReadonlyAttributesSync(targetPath: string): void {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(targetPath); } catch { return; }
  if (stat.isSymbolicLink()) return;
  try { fs.chmodSync(targetPath, stat.isDirectory() ? 0o777 : 0o666); } catch { /* best-effort */ }
  if (!stat.isDirectory()) return;
  try {
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      clearReadonlyAttributesSync(path.join(targetPath, entry.name));
    }
  } catch { /* best-effort */ }
}

export function removeReadonlyTreeSync(targetPath: string, platform: NodeJS.Platform = process.platform): void {
  if (!fs.existsSync(targetPath)) return;
  if (platform === "win32") clearReadonlyAttributesSync(targetPath);
  try { fs.rmSync(targetPath, { recursive: true, force: true }); }
  catch (error) {
    if (platform === "win32" || !READONLY_RETRY_CODES.has(errnoCode(error) ?? "")) throw error;
    clearReadonlyAttributesSync(targetPath);
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
}

export async function removeReadonlyTree(targetPath: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === "win32") clearReadonlyAttributesSync(targetPath);
  try { await fsp.rm(targetPath, { recursive: true, force: true }); }
  catch (error) {
    if (platform === "win32" || !READONLY_RETRY_CODES.has(errnoCode(error) ?? "")) throw error;
    clearReadonlyAttributesSync(targetPath);
    await fsp.rm(targetPath, { recursive: true, force: true });
  }
}
