import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { CredentialStore } from "@earendil-works/pi-ai";
import type { DocDefinition, DocToken, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHttpError, isKuloHttpError } from "./core/errors.js";
import { readBoundedResponseText } from "./core/http-client.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";

export const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const ORIGIN_ENV = "KULO_API_KEY_ORIGIN";
export const SAFE_ENV_KEYS = [
  "PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "windir", "TEMP", "TMP", "TMPDIR", "LANG", "LC_CTYPE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

export const kset = (words: string) => new Set(words.split(" "));
export const isGoogleImageAdapter = (a: string | undefined): a is "gemini-image" | "vertex-image" => a === "gemini-image" || a === "vertex-image";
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
  } catch {
    return false;
  }
}

export const cloneDoc = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const own = <T>(rec: Readonly<Record<string, T>> | undefined, k: string): T | undefined => rec && Object.hasOwn(rec, k) ? rec[k] : undefined;
export const vals = <T>(rec: Readonly<Record<string, T>> | undefined): T[] => Object.values(rec ?? {});
export const sha256 = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
export const safeInt = (v: unknown, min = 0, max = Infinity): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
export const isHex64 = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const isCommitHex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40,64}$/i.test(v);
export const isSlug = (v: unknown, max = 80): v is string => typeof v === "string" && v.length <= max && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v);
export const isIdent = (v: unknown, max = 160): v is string => typeof v === "string" && v.length <= max && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(v);
export const isRegularDir = (st: { isDirectory(): boolean; isSymbolicLink(): boolean }) => st.isDirectory() && !st.isSymbolicLink();
export const isRegularFile = (st: { isFile(): boolean; isSymbolicLink(): boolean }) => st.isFile() && !st.isSymbolicLink();
export const isOwnedByCurrentUser = (st: { uid: number }) => typeof process.getuid !== "function" || st.uid === process.getuid();
export const isAbsNonRoot = (v: string) => path.isAbsolute(v) && path.parse(v).root !== path.resolve(v);
export const errCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? "";
export const isErrCode = (e: unknown, ...codes: string[]): boolean => codes.includes(errCode(e));
export const ignoreEnoent = <T>(p: Promise<T>): Promise<T | undefined> => p.catch((e) => (isErrCode(e, "ENOENT") ? undefined : Promise.reject(e)));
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
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    onFail();
  }
}

export function canonicalJson(value: unknown, skipUndefined = true): string {
  const order = (v: unknown): unknown => Array.isArray(v) ? v.map(order)
    : !v || typeof v !== "object" ? v
    : Object.fromEntries(
      Object.entries(v as Record<string, unknown>).filter(([, x]) => !skipUndefined || x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, order(x)]),
    );
  return JSON.stringify(order(value));
}
export const canonicalFingerprint = (v: unknown) => sha256(canonicalJson(v, true));

export function raiseHttp(
  status: number, code: string, msg: string, Ctor: new (s: number, c: string, m: string) => Error = KuloHttpError,
): never {
  throw new Ctor(status, code, msg);
}
export function checkHttp(
  ok: unknown, status: number, code: string, msg: string, Ctor: new (s: number, c: string, m: string) => Error = KuloHttpError,
): asserts ok {
  if (!ok) throw new Ctor(status, code, msg);
}
export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
export function hasUnsafeKeysDeep(root: unknown): boolean {
  for (const stack: unknown[] = [root]; stack.length;) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    for (const [k, v] of Object.entries(node)) {
      if (PROTO_KEYS.has(k)) return true;
      stack.push(v);
    }
  }
  return false;
}
export function parseSafeJsonObject(raw: unknown, maxBytes: number, onFail: () => never, checkProto = true): Record<string, unknown> {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > maxBytes) onFail();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    onFail();
  }
  if (!isRecord(parsed) || (checkProto && hasUnsafeKeysDeep(parsed))) onFail();
  return parsed;
}
export function checkInt(v: unknown, min: number, max: number, onFail: () => never, fallback?: number): number {
  if (v === undefined && fallback !== undefined) return fallback;
  if (!safeInt(v, min, max)) onFail();
  return v as number;
}
export function assertAllowedKeys(
  v: unknown, allowed: ReadonlySet<string>, onFail: () => never, requirePlain = false,
): Record<string, unknown> {
  if (!isRecord(v) || (requirePlain && !isPlainRecord(v)) || Object.keys(v).some((k) => !allowed.has(k))) onFail();
  return v;
}
export function boundedText(
  v: unknown, max: number, onFail: () => never,
  opts: { optional?: boolean; multiline?: boolean; trim?: boolean; utf8Bytes?: boolean; emptyUndefined?: boolean } = {},
): string | undefined {
  if (v === undefined || (opts.emptyUndefined && v === "")) {
    if (opts.optional || opts.emptyUndefined) return undefined;
    onFail();
  }
  const bad = opts.multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  const len = typeof v === "string" ? (opts.utf8Bytes ? Buffer.byteLength(v, "utf8") : v.length) : max + 1;
  if (typeof v !== "string" || len > max || bad.test(v)) onFail();
  const trimmed = v.trim();
  if (opts.emptyUndefined) return trimmed || undefined;
  if (!trimmed && !opts.optional) onFail();
  return opts.trim ? trimmed : v;
}
export function readSafeText(v: unknown, max: number, onFail: () => never): string {
  return boundedText(v, max, onFail, { trim: true })!;
}
export function readSafeId(v: unknown, max: number, onFail: () => never, re?: RegExp): string {
  const s = readSafeText(v, max, onFail);
  if (PROTO_KEYS.has(s) || (re && !re.test(s))) onFail();
  return s;
}
export function assertRelPath(
  v: unknown, onFail: () => never,
  opts: { max?: number; checkProto?: boolean; sensitive?: RegExp; onPartFail?: () => never } = {},
): string {
  if (typeof v !== "string" || !v || v.length > (opts.max ?? 1024) || v.includes("\\") || path.posix.isAbsolute(v) || /[\x00-\x1f\x7f]/.test(v)) onFail();
  const parts = v.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith(".") || (opts.checkProto !== false && PROTO_KEYS.has(p)) || Boolean(opts.sensitive?.test(p)))) {
    (opts.onPartFail ?? onFail)();
  }
  return parts.join("/");
}
export function parseUrlNoAuth(
  raw: string, onFail: () => never, opts: { httpsOnly?: boolean; allowLocalHttp?: boolean; allowPort?: boolean } = {},
): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    onFail();
  }
  const local = opts.allowLocalHttp && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "[::1]");
  const ok = opts.httpsOnly ? (u.protocol === "https:" || local) : (u.protocol === "http:" || u.protocol === "https:");
  if (!ok || !u.hostname || u.username || u.password || u.search || u.hash || (opts.allowPort === false && u.port)) onFail();
  return u;
}

export const isContained = (root: string, cand: string): boolean => {
  const r = path.relative(root, cand);
  return r === "" || (r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
};

export function makePathPolicy(win: boolean) {
  const paths = win ? path.win32 : path.posix;
  const norm = (v: string) => {
    const r = paths.normalize(v).replace(/[\\/]+$/, "");
    return win ? r.toLowerCase() : r;
  };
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

export async function writePrivateAtomic(file: string, data: string | Uint8Array, onInvalidDir?: () => never): Promise<void> {
  if (onInvalidDir) await ensurePrivateDir(path.dirname(file), onInvalidDir);
  else await mkdirPrivate(path.dirname(file));
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const h = await fsp.open(tmp, "wx", 0o600);
    try {
      await h.writeFile(data);
      await h.sync();
    } finally {
      await h.close();
    }
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

export const writePrivateJsonAtomic = (file: string, value: unknown, onInvalidDir: () => never): Promise<void> =>
  writePrivateAtomic(file, JSON.stringify(value), onInvalidDir);

export function readNoFollowFileSync(
  filePath: string,
  opts: {
    expectedSize?: number; maxSize?: number; expectedHash?: string; checkOwner?: boolean;
    onBad: () => never; onTooLarge?: () => never; onChanged?: () => never;
  },
): Buffer {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || (opts.checkOwner && !isOwnedByCurrentUser(info))) opts.onBad();
    if (opts.maxSize !== undefined && info.size > opts.maxSize) (opts.onTooLarge ?? opts.onBad)();
    if (opts.expectedSize !== undefined && info.size !== opts.expectedSize) opts.onBad();
    const buf = Buffer.alloc(info.size);
    for (let off = 0; off < info.size;) {
      const n = fs.readSync(fd, buf, off, info.size - off, off);
      if (!n) (opts.onChanged ?? opts.onBad)();
      off += n;
    }
    if (fs.fstatSync(fd).size !== info.size) (opts.onChanged ?? opts.onBad)();
    if (opts.expectedHash !== undefined && sha256(buf) !== opts.expectedHash) opts.onBad();
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

export async function walkRegularTree(
  root: string,
  opts: {
    maxFiles: number; maxBytes: number; maxFileBytes?: number;
    skip?: (name: string, rel: string, prefix: string, isDir: boolean) => boolean;
    onBad: () => never; onLimit: () => never; onDir?: (rel: string) => Promise<void>;
    onFile: (abs: string, rel: string, st: fs.Stats) => Promise<void>;
  },
): Promise<void> {
  let bytes = 0, files = 0;
  const walk = async (cur: string, prefix: string) => {
    if (opts.onDir) await opts.onDir(prefix);
    const entries = (await fsp.readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (opts.skip?.(e.name, rel, prefix, e.isDirectory())) continue;
      const abs = path.join(cur, e.name), st = await fsp.lstat(abs);
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) opts.onBad();
      if (st.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      bytes += st.size;
      files += 1;
      if (bytes > opts.maxBytes || files > opts.maxFiles || (opts.maxFileBytes !== undefined && st.size > opts.maxFileBytes)) opts.onLimit();
      await opts.onFile(abs, rel, st);
    }
  };
  await walk(root, "");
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
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (isErrCode(e, "ESRCH")) return false;
    if (isErrCode(e, "EPERM")) return true;
    throw e;
  }
}

export async function killProcessTree(
  pid: number,
  opts: { platform?: NodeJS.Platform; systemRoot?: string; launch?: typeof spawn; onFail?: () => Error } = {},
): Promise<void> {
  if ((opts.platform ?? process.platform) !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (e) {
      if (!isErrCode(e, "ESRCH")) throw e;
    }
    return;
  }
  const root = opts.systemRoot ?? process.env.SystemRoot ?? process.env.WINDIR ?? process.env.windir;
  const bin = root ? path.win32.join(root, "System32", "taskkill.exe") : "taskkill.exe";
  const killer = (opts.launch ?? spawn)(bin, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", shell: false, windowsHide: true });
  await new Promise<void>((res, rej) => {
    killer.once("error", rej);
    killer.once("close", (code) => {
      if (code === 0) res();
      else rej(opts.onFail ? opts.onFail() : new Error(`taskkill exited ${code}`));
    });
  });
}

export function matchCommandReceipt<T extends { fingerprint: string }>(
  receipts: Readonly<Record<string, T>> | undefined, commandId: string, fingerprint: string, onConflict: () => never,
): T | undefined {
  const prior = own(receipts, commandId);
  if (!prior) return undefined;
  if (prior.fingerprint !== fingerprint) onConflict();
  return prior;
}

export async function drainCredentialCleanup(
  readPending: () => Promise<readonly string[]>, credentials: Pick<CredentialStore, "delete">,
  clearOne: (ref: string) => Promise<void>, onDeleteFail?: (ref: string, err: unknown) => never,
): Promise<void> {
  for (const ref of await readPending()) {
    try {
      await credentials.delete(ref);
    } catch (err) {
      if (onDeleteFail) onDeleteFail(ref, err);
      throw err;
    }
    await clearOne(ref);
  }
}

export function combineAbortSignal(signal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
  const parts = [...(signal ? [signal] : []), ...(timeoutMs ? [AbortSignal.timeout(timeoutMs)] : [])];
  return parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : AbortSignal.any(parts);
}

export class AbortTracker<T> {
  readonly #active = new Map<AbortController, T>();
  async run<R>(meta: T, fn: (signal: AbortSignal) => Promise<R>, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<R> {
    const ctrl = new AbortController();
    this.#active.set(ctrl, meta);
    const sig = combineAbortSignal(ctrl.signal, opts.timeoutMs);
    const combined = opts.signal ? AbortSignal.any([sig!, opts.signal]) : sig!;
    try {
      return await fn(combined);
    } finally {
      this.#active.delete(ctrl);
    }
  }
  abortWhere(pred: (meta: T) => boolean): void {
    for (const [ctrl, meta] of this.#active) {
      if (pred(meta)) ctrl.abort();
    }
  }
  abortAll(): void {
    for (const ctrl of this.#active.keys()) ctrl.abort();
  }
}

export function createDocStore<S extends JsonObject>(
  harness: Harness,
  doc: DocToken<S, DocDefinition<S>>,
  onChanged?: () => void | Promise<void>,
  queue = new SerialQueue(),
) {
  const snap = (): Promise<S | undefined> => harness.snapshot(doc as never, BACKGROUND_CONTEXT) as Promise<S | undefined>;
  const commit = <R>(fn: (s: S, tx: Tx) => R | Promise<R>): Promise<R> =>
    harness.commit(async (tx) => fn((await tx.doc(doc as never)) as S, tx), BACKGROUND_CONTEXT);
  const runChanged = async <R>(work: () => Promise<R>): Promise<R> => {
    const r = await queue.run(work);
    await onChanged?.();
    return r;
  };
  const commitChanged = async <R>(fn: (s: S, tx: Tx) => R | Promise<R>): Promise<R> => {
    const r = await commit(fn);
    await onChanged?.();
    return r;
  };
  return { queue, snap, commit, runChanged, commitChanged };
}

export class InFlightDedupe<T> {
  readonly #runs = new Map<string, { fp: string; promise: Promise<T> }>();
  async run(key: string, fp: string, onConflict: () => never, work: () => Promise<T>): Promise<{ value: T; joined: boolean }> {
    const active = this.#runs.get(key);
    if (active) {
      if (active.fp !== fp) onConflict();
      return { value: await active.promise, joined: true };
    }
    const promise = work();
    this.#runs.set(key, { fp, promise });
    try {
      return { value: await promise, joined: false };
    } finally {
      this.#runs.delete(key);
    }
  }
}

const CAP_DEFAULT_URLS: Partial<Record<P.MediaAdapterId, string>> = {
  "openai-image": "https://api.openai.com/v1",
  "vertex-image": "https://aiplatform.googleapis.com/v1",
  "gemini-image": "https://generativelanguage.googleapis.com/v1beta",
};
const CAP_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const PREF_ZH = { speed: "速度", quality: "质量", cost: "成本" } as const;

export interface SyncedProviderImageSource {
  id: string; name: string; baseUrl: string; api: P.CustomProviderApi;
  preset?: string; vertexProject?: string; vertexLocation?: string; models: readonly P.CustomModelConfig[];
}

export function normCapabilityUrl(value: unknown, adapter: P.MediaAdapterId, onMissingCustom: () => never, onBad: () => never): string {
  if (adapter === "custom-image" && value === undefined) onMissingCustom();
  const raw = value === undefined ? CAP_DEFAULT_URLS[adapter]! : readSafeText(value, 2048, onBad);
  const url = parseUrlNoAuth(raw, onBad), p = url.pathname.replace(/\/+$/, ""), vtx = P.isOfficialVertexBaseUrl(url.toString());
  if (adapter === "vertex-image") {
    url.pathname = !p ? "/v1" : vtx && /\/v1beta$/i.test(p) ? p.replace(/\/v1beta$/i, "/v1")
      : !p.split("/").some((s) => /^v\d+(?:beta\d*)?$/.test(s)) ? `${p}/v1` : p;
  } else if (!p) url.pathname = adapter === "openai-image" || vtx ? "/v1" : "/v1beta";
  else if (adapter === "gemini-image" && url.hostname !== "generativelanguage.googleapis.com" && !vtx && /\/v1$/i.test(p)) url.pathname = p.replace(/\/v1$/i, "/v1beta");
  else if (adapter === "openai-image" && url.hostname !== "api.openai.com" && /\/v1beta$/i.test(p)) url.pathname = p.replace(/\/v1beta$/i, "/v1");
  return url.toString().replace(/\/+$/, "");
}

export const presetAllowsImageProfile = (p: P.ImageModelProfile, base: P.ImageModelProfile) =>
  !p.formats.some((f) => !base.formats.includes(f)) && (!p.supportsEdit || base.supportsEdit) && p.maxReferences <= base.maxReferences
  && !(["supportsTransparency", "supportsComplexity", "supportsCustomSize", "supportsGrounding"] as const).some((k) => p[k] === true && base[k] !== true)
  && !(["qualities", "thinkingLevels", "aspectRatios"] as const).some((k) => (p[k] ?? []).some((v) => !(base[k] as readonly string[] | undefined)?.includes(v)));

export function resolveSyncedImageEntry(p: SyncedProviderImageSource, m: P.CustomModelConfig) {
  if (P.inferModelPurpose(m) !== "image") return undefined;
  const fb = P.defaultProtocolAdapterForModel("image", m.id, p.api, p.preset);
  const adapter: Exclude<P.MediaAdapterId, "flow-browser"> = m.protocolAdapter === "custom-image" && m.customImageAdapter ? "custom-image"
    : p.api === "google-vertex" && (!m.protocolAdapter || isGoogleImageAdapter(m.protocolAdapter)) ? "vertex-image"
    : (m.protocolAdapter === "vertex-image" || m.protocolAdapter === "gemini-image" || m.protocolAdapter === "openai-image") ? m.protocolAdapter
    : (fb === "vertex-image" || fb === "gemini-image" ? fb : "openai-image");
  const modelId = isGoogleImageAdapter(adapter) ? P.cleanGoogleImageModelId(m.id) : m.id.trim();
  if (!modelId || !CAP_MODEL_RE.test(modelId) || (adapter === "openai-image" && /^dall-e-/i.test(modelId))) return undefined;
  const preset = P.getImageModelPreset(adapter, modelId);
  let baseUrl: string, profile: P.ImageModelProfile, customAdapter: P.CustomImageAdapter | undefined;
  const abort = (): never => {
    throw new Error("skip");
  };
  try {
    const rawBase = p.api === "google-vertex" && adapter === "vertex-image"
      ? P.resolveVertexImageBaseUrl(p.baseUrl, { vertexProject: p.vertexProject, vertexLocation: p.vertexLocation }) : p.baseUrl;
    baseUrl = normCapabilityUrl(rawBase, adapter, abort, abort);
    if (preset) {
      const fmts = m.imageProfile?.formats?.filter((f) => preset.profile.formats.includes(f));
      const edit = m.imageProfile?.supportsEdit !== undefined ? m.imageProfile.supportsEdit && preset.profile.supportsEdit : undefined;
      profile = P.validateImageModelProfile(compact({
        ...preset.profile, formats: fmts?.length ? fmts : preset.profile.formats,
        supportsEdit: edit ?? preset.profile.supportsEdit,
        maxReferences: edit !== undefined ? (edit ? preset.profile.maxReferences : 0) : preset.profile.maxReferences,
      }));
    } else {
      profile = P.validateImageModelProfile(m.imageProfile ?? {
        formats: isGoogleImageAdapter(adapter) ? ["jpeg", "png"] : ["png", "jpeg", "webp"], supportsEdit: true, maxReferences: 4,
      });
    }
    if (adapter === "custom-image") {
      customAdapter = P.validateCustomImageAdapter(m.customImageAdapter!);
      if (profile.supportsEdit && !customAdapter.edit) return undefined;
    }
  } catch {
    return undefined;
  }
  const fbDef = { format: profile.formats[0] ?? "png", count: 1 };
  let defaults: NonNullable<P.CapabilityRecord["defaults"]>;
  try {
    defaults = P.normalizeImageGenerationParameters(m.imageDefaults ?? preset?.defaults ?? fbDef, profile, adapter);
  } catch {
    defaults = fbDef;
  }
  const capabilityId = `cap-model-${canonicalFingerprint({ providerId: p.id, modelId }).slice(0, 20)}`;
  const connectionId = `media-model-${canonicalFingerprint({ providerId: p.id, adapter, baseUrl, customAdapter: customAdapter ?? null }).slice(0, 20)}`;
  const capabilityName = (m.name?.trim() || modelId).slice(0, 100);
  return {
    capabilityId, connectionId, providerId: p.id, providerName: (p.name?.trim() || p.id).slice(0, 100),
    capabilityName, adapter, baseUrl, modelId, profile, defaults, customAdapter,
    syncSignature: canonicalFingerprint({ connectionId, modelId, capabilityName, profile, defaults }),
  };
}

export function selectMediaCandidate(
  snap: P.CapabilitySnapshot, id: string | undefined, kind: P.MediaKind,
  format?: P.MediaOutputFormat, request?: Partial<P.MediaJobRequest>,
) {
  const p = request?.parameters, refs = request?.inputAssetIds?.length ?? 0;
  const fmt = format ?? p?.format ?? (request?.intent === "animate" ? "gif" : request?.intent === "vector" ? "svg" : undefined);
  const intent = request?.intent ?? (refs ? "edit" : fmt === "gif" ? "animate" : fmt === "svg" ? "vector" : "generate");
  const byConn = (x: string) => snap.connections.find((c) => c.id === x);
  const okParams = (c: P.CapabilityRecord) => {
    if (!request || kind !== "image") return true;
    const conn = byConn(c.connectionId), prof = c.imageProfile ?? (conn ? P.getImageModelProfile(conn.adapter, c.modelId) : undefined);
    if (!conn || !prof) return false;
    const pv = compact({ ...p, format: fmt, count: request.count, aspectRatio: request.aspectRatio, quality: request.quality }) as Record<string, unknown>;
    if (isGoogleImageAdapter(conn.adapter) && typeof pv.quality === "string" && ["0.5K", "1K", "2K", "4K"].includes(pv.quality)) {
      pv.size = pv.quality;
      delete pv.quality;
    }
    try {
      P.normalizeImageGenerationParameters(P.mergeImageGenerationParameters(c.defaults, pv), prof, conn.adapter);
      return true;
    } catch {
      return false;
    }
  };
  const avail = snap.capabilities.filter((c) =>
    c.kind === kind && c.enabled && (!fmt || c.formats.includes(fmt))
    && (!request || request.source?.setupClientId || c.allowTaskGeneration)
    && (kind !== "image" || c.status === "ready" || c.status === "unverified")
    && (!(refs || intent === "edit") || c.supportsEdit) && (!refs || refs <= (c.imageProfile?.maxReferences ?? 16))
    && (request?.count ?? p?.count ?? 1) <= c.maxOutputs
    && (p?.background !== "transparent" || c.imageProfile?.supportsTransparency) && okParams(c));
  const routing = snap.imageRouting ?? { mode: "auto", preference: "balanced", instructions: "", rules: [] };
  const pref = request?.preference ?? routing.preference, prompt = request?.prompt?.toLocaleLowerCase() ?? "";
  const rule = !id && kind === "image" && routing.mode === "auto"
    ? routing.rules.find((r) =>
      r.enabled && avail.some((c) => c.id === r.capabilityId) && (!r.intents?.length || r.intents.includes(intent))
      && (!r.formats?.length || (Boolean(fmt) && r.formats.includes(fmt!))) && (!r.preference || r.preference === pref)
      && (!r.keywords?.length || r.keywords.some((kw) => prompt.includes(kw.toLocaleLowerCase())))) : undefined;
  const score = (c: P.CapabilityRecord) =>
    (c.routing?.priority ?? 0) + (c.isDefault ? (pref === "balanced" ? 30 : 1) : 0)
    + ((pref === "balanced" ? undefined : c.imageProfile?.[pref]) ?? 0) * 10
    + (c.routing?.useCases?.some((w) => prompt.includes(w.toLocaleLowerCase())) ? 40 : 0);
  const chosen = id ? snap.capabilities.find((c) => c.id === id)
    : rule ? avail.find((c) => c.id === rule.capabilityId)
    : kind === "image" && routing.mode === "auto"
      ? [...avail].sort((a, b) => score(b) - score(a) || a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0]
      : avail.find((c) => c.isDefault) ?? avail[0];
  const selectionReason = id ? "用户指定模型" : rule ? `匹配规则：${rule.name}`
    : routing.mode === "default" ? "使用默认模型"
    : pref === "balanced" ? "按任务能力与默认偏好选择" : `按${PREF_ZH[pref]}偏好选择`;
  return { chosen, fmt, selectionReason };
}

const RT_PREFS = kset("balanced speed quality cost"), RT_INTENTS = kset("generate edit animate vector"), RT_FORMATS = kset("png jpeg webp gif svg");
const RT_KEYS = { routing: kset("priority useCases instructions"), settings: kset("mode preference instructions rules"), rule: kset("id name capabilityId enabled intents keywords formats preference") };
const isStrList = (v: unknown, maxLen: number, itemMax: number) =>
  Array.isArray(v) && v.length <= maxLen && v.every((s) => typeof s === "string" && s.trim() && s.length <= itemMax);

export function validateCapabilityRouting(rawRt: NonNullable<P.CapabilityRecord["routing"]>, onBad: (msg: string) => never): void {
  assertAllowedKeys(rawRt, RT_KEYS.routing, () => onBad("图像调用偏好无效。"));
  const ok = (rawRt.priority === undefined || safeInt(rawRt.priority, -100, 100))
    && (rawRt.useCases === undefined || isStrList(rawRt.useCases, 20, 80))
    && (rawRt.instructions === undefined || (typeof rawRt.instructions === "string" && rawRt.instructions.length <= 2000));
  if (!ok) onBad("图像调用偏好无效。");
}

export function validateImageRoutingShape(s: P.ImageRoutingSettings, onBad: (msg: string) => never): void {
  assertAllowedKeys(s, RT_KEYS.settings, () => onBad("图像调用规则无效。"));
  if (!["auto", "default"].includes(s.mode) || !RT_PREFS.has(s.preference) || typeof s.instructions !== "string"
    || s.instructions.length > 4000 || !Array.isArray(s.rules) || s.rules.length > 40) onBad("图像调用规则无效。");
}

export function validateImageRoutingRules(
  rules: readonly P.ImageRoutingRule[], requireImageCap: (id: string) => boolean,
  onBad: (msg: string) => never, onBadId: (label: string) => never,
): void {
  const ids = new Set<string>();
  for (const r of rules) {
    assertAllowedKeys(r, RT_KEYS.rule, () => onBad("调用规则字段无效。"));
    if (typeof r.enabled !== "boolean") onBad("调用规则字段无效。");
    readSafeId(r.id, 256, () => onBadId("规则标识"));
    readSafeText(r.name, 100, () => onBadId("规则名称"));
    if (ids.has(r.id)) onBad("调用规则标识重复。");
    ids.add(r.id);
    if (!requireImageCap(r.capabilityId)) onBad("调用规则需要图像模型。");
    const condOk = (r.intents === undefined || (Array.isArray(r.intents) && r.intents.length <= 4 && r.intents.every((i) => RT_INTENTS.has(i))))
      && (r.formats === undefined || (Array.isArray(r.formats) && r.formats.length <= 5 && r.formats.every((f) => RT_FORMATS.has(f))))
      && (r.keywords === undefined || isStrList(r.keywords, 20, 100)) && (r.preference === undefined || RT_PREFS.has(r.preference));
    if (!condOk) onBad("调用规则条件无效。");
  }
}

export async function probeImageModelEndpoint(
  adapter: P.MediaAdapterId, baseUrl: string, modelId: string, key: string,
  fetchFn: typeof globalThis.fetch, onTooLarge: () => never,
): Promise<{ status: P.CapabilityStatus; error?: string }> {
  try {
    const headers: Record<string, string> = adapter === "gemini-image"
      ? { "x-goog-api-key": key, ...(!isOfficialGoogleImageHost(baseUrl) ? { Authorization: `Bearer ${key}` } : {}) }
      : { Authorization: `Bearer ${key}` };
    const res = await fetchFn(`${baseUrl}/models/${encodeURIComponent(modelId)}`, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
    let status: P.CapabilityStatus = "unverified", error: string | undefined;
    if (res.ok) {
      let matched = false;
      try {
        const p: unknown = JSON.parse(await readBoundedResponseText(res, 64 * 1024));
        matched = isRecord(p) && (adapter === "gemini-image" ? p.name === `models/${P.cleanGoogleImageModelId(modelId)}` : p.id === modelId);
      } catch (err) {
        if (isKuloHttpError(err) && err.code === "upstream_response_too_large") onTooLarge();
      }
      if (matched) status = "ready";
      else error = "连接已响应，尚未核对模型。";
    } else if (res.status === 401 || res.status === 403) [status, error] = ["needs_auth", "服务未接受当前凭证或模型权限。"];
    else if (res.status === 404 || res.status === 405) error = "服务未提供该模型的连接检查。";
    else [status, error] = ["error", "服务连接检查失败。"];
    await res.body?.cancel();
    return { status, error };
  } catch {
    return { status: "error", error: "无法连接此服务。" };
  }
}
