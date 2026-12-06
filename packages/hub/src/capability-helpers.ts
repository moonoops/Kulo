import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { isRecord } from "./core/validation.js";

export const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const ORIGIN_ENV = "KULO_API_KEY_ORIGIN";
export const SAFE_ENV_KEYS = [
  "PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "windir", "TEMP", "TMP", "TMPDIR", "LANG", "LC_CTYPE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

export const kset = (words: string) => new Set(words.split(" "));
export const isGoogleImageAdapter = (a: string | undefined): a is "gemini-image" | "vertex-image" =>
  a === "gemini-image" || a === "vertex-image";

export function isOfficialGoogleImageHost(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.hostname === "generativelanguage.googleapis.com") return true;
    return u.protocol === "https:" && !u.port && !u.username && !u.password && !u.search && !u.hash && (
      u.hostname === "aiplatform.googleapis.com"
      || /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-aiplatform\.googleapis\.com$/.test(u.hostname)
      || /^aiplatform\.(?:us|eu)\.rep\.googleapis\.com$/.test(u.hostname)
    );
  } catch { return false; }
}

/** Chord-proxy-safe deep clone (structuredClone throws on Chord tx.doc proxies). */
export const cloneDoc = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const own = <T>(rec: Readonly<Record<string, T>> | undefined, k: string): T | undefined =>
  rec && Object.hasOwn(rec, k) ? rec[k] : undefined;
export const vals = <T>(rec: Readonly<Record<string, T>> | undefined): T[] => Object.values(rec ?? {});
export const sha256 = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
export const safeInt = (v: unknown, min = 0, max = Infinity): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export const isHex64 = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const isCommitHex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40,64}$/i.test(v);
export const isSlug = (v: unknown, max = 80): v is string =>
  typeof v === "string" && v.length <= max && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v);
export const isIdent = (v: unknown, max = 160): v is string =>
  typeof v === "string" && v.length <= max && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(v);
export const isRegularDir = (st: { isDirectory(): boolean; isSymbolicLink(): boolean }) => st.isDirectory() && !st.isSymbolicLink();
export const isRegularFile = (st: { isFile(): boolean; isSymbolicLink(): boolean }) => st.isFile() && !st.isSymbolicLink();
export const isOwnedByCurrentUser = (st: { uid: number }) => typeof process.getuid !== "function" || st.uid === process.getuid();
export const errCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? "";
export const isErrCode = (e: unknown, ...codes: string[]): boolean => codes.includes(errCode(e));
export const ignoreEnoent = <T>(p: Promise<T>): Promise<T | undefined> =>
  p.catch((e) => isErrCode(e, "ENOENT") ? undefined : Promise.reject(e));
export const mkdirPrivate = (dir: string) => fsp.mkdir(dir, { recursive: true, mode: 0o700 });
export const rmSafe = (target: string) => fsp.rm(target, { recursive: true, force: true });
export const writePrivateFile = (file: string, data: string | Uint8Array, excl = false) =>
  fsp.writeFile(file, data, excl ? { mode: 0o600, flag: "wx" } : { mode: 0o600 });
export async function createTempDir(parent: string, prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(parent, prefix));
  await fsp.chmod(dir, 0o700);
  return dir;
}
export function decodeUtf8(bytes: Uint8Array, onFail: () => never): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { onFail(); }
}

export function canonicalJson(value: unknown, skipUndefined = true): string {
  const order = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(order);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).filter(([, x]) => !skipUndefined || x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, order(x)]),
    );
  };
  return JSON.stringify(order(value));
}
export const canonicalFingerprint = (v: unknown) => sha256(canonicalJson(v, true));

export function assertAllowedKeys(v: unknown, allowed: ReadonlySet<string>, onFail: () => never): Record<string, unknown> {
  if (!isRecord(v) || Object.keys(v).some((k) => !allowed.has(k))) onFail();
  return v;
}
export function readSafeText(v: unknown, max: number, onFail: () => never): string {
  if (typeof v !== "string" || !v.trim() || v.length > max || /[\x00-\x1f\x7f]/.test(v)) onFail();
  return v.trim();
}
export function readSafeId(v: unknown, max: number, onFail: () => never, re?: RegExp): string {
  const s = readSafeText(v, max, onFail);
  if (PROTO_KEYS.has(s) || (re && !re.test(s))) onFail();
  return s;
}

export function parseUrlNoAuth(
  raw: string, onFail: () => never,
  opts: { httpsOnly?: boolean; allowLocalHttp?: boolean; allowPort?: boolean } = {},
): URL {
  let u: URL;
  try { u = new URL(raw); } catch { onFail(); }
  const local = opts.allowLocalHttp && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "[::1]");
  const ok = opts.httpsOnly ? (u.protocol === "https:" || local) : (u.protocol === "http:" || u.protocol === "https:");
  if (!ok || !u.hostname || u.username || u.password || u.search || u.hash || (opts.allowPort === false && u.port)) onFail();
  return u;
}

export function isContained(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function makePathPolicy(win: boolean) {
  const paths = win ? path.win32 : path.posix;
  const norm = (v: string) => { const r = paths.normalize(v).replace(/[\\/]+$/, ""); return win ? r.toLowerCase() : r; };
  const eq = (a: string, b: string) => norm(a) === norm(b);
  const within = (t: string, r: string) => {
    const rel = paths.relative(norm(r), norm(t));
    return !paths.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${paths.sep}`);
  };
  return { paths, norm, eq, within };
}

export async function ensurePrivateDir(dir: string, onInvalid: () => never): Promise<string> {
  await mkdirPrivate(dir);
  const st = await fsp.lstat(dir);
  if (!isRegularDir(st) || !isOwnedByCurrentUser(st)) onInvalid();
  return fsp.realpath(dir);
}
export async function assertRegularDir(dir: string, onInvalid: () => never, optional = false): Promise<boolean> {
  const st = optional ? await ignoreEnoent(fsp.lstat(dir)) : await fsp.lstat(dir);
  if (!st) return false;
  if (!isRegularDir(st)) onInvalid();
  return true;
}
export async function readCheckedJson(file: string, maxBytes: number, onInvalid: () => never, optional = true): Promise<unknown | undefined> {
  const st = optional ? await ignoreEnoent(fsp.lstat(file)) : await fsp.lstat(file);
  if (!st) return undefined;
  if (!isRegularFile(st) || st.size > maxBytes) onInvalid();
  return JSON.parse(await fsp.readFile(file, "utf8"));
}
export async function writePrivateJsonAtomic(file: string, value: unknown, onInvalidDir: () => never): Promise<void> {
  await ensurePrivateDir(path.dirname(file), onInvalidDir);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const h = await fsp.open(tmp, "wx", 0o600);
    try { await h.writeFile(JSON.stringify(value)); await h.sync(); } finally { await h.close(); }
    await fsp.rename(tmp, file);
  } finally { await fsp.rm(tmp, { force: true }); }
}

export async function readBoundApiKey(
  read: (ref: string) => Promise<{ type?: string; key?: string; env?: Record<string, string> } | undefined>,
  ref: string | undefined, origin: string | undefined, baseUrl: string | undefined,
): Promise<string | undefined> {
  if (!ref || !origin || !baseUrl || new URL(baseUrl).origin !== origin) return undefined;
  const cred = await read(ref);
  return cred?.type === "api_key" && cred.env?.[ORIGIN_ENV] === origin && cred.key?.trim() ? cred.key : undefined;
}

export function buildCleanEnv(
  parent: NodeJS.ProcessEnv, extra: Record<string, string | undefined> = {}, keys: readonly string[] = SAFE_ENV_KEYS,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of keys) if (parent[k] !== undefined) env[k] = parent[k];
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

export function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) {
    if (isErrCode(e, "ESRCH")) return false;
    if (isErrCode(e, "EPERM")) return true;
    throw e;
  }
}

export async function killProcessTree(
  pid: number, opts: { platform?: NodeJS.Platform; systemRoot?: string; launch?: typeof spawn; onFail?: () => Error } = {},
): Promise<void> {
  if ((opts.platform ?? process.platform) !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch (e) { if (!isErrCode(e, "ESRCH")) throw e; }
    return;
  }
  const root = opts.systemRoot ?? process.env.SystemRoot ?? process.env.WINDIR ?? process.env.windir;
  const bin = root ? path.win32.join(root, "System32", "taskkill.exe") : "taskkill.exe";
  const killer = (opts.launch ?? spawn)(bin, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", shell: false, windowsHide: true });
  await new Promise<void>((res, rej) => {
    killer.once("error", rej);
    killer.once("close", (code) => code === 0 ? res() : rej(opts.onFail ? opts.onFail() : new Error(`taskkill exited ${code}`)));
  });
}
