import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type {
  RecoveryFileEntry as Entry, RecoveryManifestOptions,
  RecoveryReleaseIdentity as Identity, RecoveryReleaseManifest as Manifest,
} from "@kulo/protocol";

export const IS_WIN = process.platform === "win32", HASH_RE = /^[a-f0-9]{64}$/;
export const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const RELEASE_MANIFEST_FILE = "kulo-release.json", RELEASE_IDENTITY_FILE = "kulo-release.identity.json";
export const RECOVERY_DATA_VERSION = 4;
export const HOST_DEFAULTS = {
  platform: process.platform, arch: process.arch, nodeMajor: Number.parseInt(process.versions.node, 10),
  shellVersion: "1", protocolVersion: 1, dataVersion: RECOVERY_DATA_VERSION,
} as const;

export interface RecoveryManagerOptions {
  shellVersion?: string; protocolVersion?: number; dataVersion?: number; nodeMajor?: number;
  platform?: string; arch?: string; now?: () => number; maxStorageBytes?: number; isProcessAlive?: (pid: number) => boolean;
}
export interface CustomizationExecutionScope { directory: string; marker: string; negative: string; workRoot: string }
export interface CustomizationExecutionRecovery {
  recovered: number; pending: Array<{ id: string; reason: "invalid-record" | "owner-active" | "cleanup-failed" }>;
}

export class RecoveryError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "RecoveryError"; }
}
export function fail(code: string, message: string): never { throw new RecoveryError(code, message); }
export const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
export const errMsg = (e: unknown, fb = "未知错误"): string => (e instanceof Error ? e.message : fb);
export const sha256 = (v: string | Buffer): string => createHash("sha256").update(v).digest("hex");
export const isStr = (v: unknown, re?: RegExp): v is string => typeof v === "string" && (!re || re.test(v));
export const prefixedUuid = (v: unknown, prefix: string): v is string =>
  isStr(v) && v.startsWith(prefix) && UUID_RE.test(v.slice(prefix.length));
export const isPlainDir = (st: fs.Stats | fs.BigIntStats): boolean => st.isDirectory() && !st.isSymbolicLink();
export const isPlainFile = (st: fs.Stats | fs.BigIntStats): boolean => st.isFile() && !st.isSymbolicLink();
const myUid = () => (typeof process.getuid === "function" ? process.getuid() : undefined);

export const asObj = (v: unknown, code = "invalid_catalog", msg = "恢复索引无效。"): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : fail(code, msg);
export const safeInt = (v: unknown, min = 0, code = "invalid_catalog", msg = "数值无效。"): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min ? v : fail(code, msg);
export const checkKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>, code: string, msg: string): void => {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) fail(code, msg);
};
const ignoreErr = (fn: () => void, ...codes: string[]) => {
  try { fn(); } catch (e) { if (!codes.includes(errno(e) ?? "")) throw e; }
};
const lstatOrNull = (p: string): fs.Stats | undefined => {
  try { return fs.lstatSync(p); } catch (e) { if (errno(e) === "ENOENT") return undefined; throw e; }
};

export function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}
export function privateDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir), uid = myUid();
  if (!isPlainDir(st) || (uid !== undefined && st.uid !== uid)) fail("unsafe_directory", "恢复目录不可用。");
  if (!IS_WIN && (st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}
export function clearWindowsReadonlyTreeSync(target: string): void {
  if (!IS_WIN || !fs.existsSync(target)) return;
  const walk = (p: string) => {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) return;
    try { fs.chmodSync(p, st.isDirectory() ? 0o777 : 0o666); } catch { /* best effort */ }
    if (st.isDirectory()) try { fs.readdirSync(p).forEach((e) => walk(join(p, e))); } catch { /* best effort */ }
  };
  walk(target);
}
export function dataDirectory(value: string): string {
  if (!value || !isAbsolute(value)) fail("invalid_data_directory", "需要独立应用数据目录。");
  let cur = resolve(value);
  if (lstatOrNull(cur)?.isSymbolicLink()) fail("unsafe_directory", "目录不能是符号链接。");
  const tail: string[] = [];
  while (!fs.existsSync(cur)) {
    tail.unshift(basename(cur));
    const parent = dirname(cur);
    if (parent === cur) fail("invalid_data_directory", "无法定位数据目录。");
    cur = parent;
  }
  const canon = join(fs.realpathSync(cur), ...tail);
  if (canon === fs.realpathSync(os.homedir()) || canon === parse(canon).root) fail("invalid_data_directory", "需要独立应用数据目录。");
  return canon;
}
export function withReadFd<T>(file: string, fn: (fd: number, st: fs.Stats) => T): T {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { return fn(fd, fs.fstatSync(fd)); } finally { fs.closeSync(fd); }
}
export const readText = (file: string, limit = 1 << 20): string =>
  withReadFd(file, (fd, st) => (st.isFile() && st.size <= limit ? fs.readFileSync(fd, "utf8") : fail("invalid_metadata", "恢复记录无效或超限。")));
export const readJson = (file: string, limit?: number): unknown => JSON.parse(readText(file, limit));

export function atomicJson(file: string, value: unknown): void {
  const tmp = join(dirname(file), `.${basename(file)}-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
    if (!IS_WIN) {
      const dfd = fs.openSync(dirname(file), fs.constants.O_RDONLY);
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    }
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd); } finally { fs.rmSync(tmp, { force: true }); }
  }
}
export function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { if (errno(e) === "EPERM") return true; if (errno(e) === "ESRCH") return false; throw e; }
}

const REDACT_RULES: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted]"],
  [/([?&](?:token|key|api_key|secret|password)=)[^\s&#]+/gi, "$1[redacted]"],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, "[redacted]"],
  [/\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
  [/(["']?(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]"],
  [/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, "https://[redacted]@"],
];
export const redact = (v: string): string => REDACT_RULES.reduce((s, [re, rep]) => s.replace(re, rep), v).slice(0, 4096);

export function operationLock(dir: string, isAlive: (pid: number) => boolean): () => void {
  const lock = join(dir, ".mutation-lock"), marker = join(lock, `${process.pid}-${randomUUID()}.owner`);
  for (let i = 0; i < 4; i++) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      const id = fs.lstatSync(lock);
      try {
        fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
        const cur = fs.lstatSync(lock);
        if (cur.ino !== id.ino || cur.dev !== id.dev) fail("recovery_busy", "恢复锁已被接管。");
      } catch (err) {
        ignoreErr(() => fs.unlinkSync(marker), "ENOENT");
        ignoreErr(() => fs.rmdirSync(lock), "ENOENT", "ENOTEMPTY");
        throw err;
      }
      return () => { fs.unlinkSync(marker); fs.rmdirSync(lock); };
    } catch (err) { if (errno(err) !== "EEXIST") throw err; }
    const st = fs.lstatSync(lock);
    if (!isPlainDir(st)) fail("unsafe_lock", "操作锁无效。");
    const entries = fs.readdirSync(lock);
    if (!entries.length && Date.now() - st.mtimeMs > 30_000) {
      ignoreErr(() => fs.rmdirSync(lock), "ENOTEMPTY", "ENOENT");
      continue;
    }
    const m = entries.length === 1 ? /^([1-9]\d*)-[a-f0-9-]{36}\.owner$/.exec(entries[0]!) : null;
    if (!m || isAlive(Number(m[1]))) fail("recovery_busy", "另一恢复操作正在进行。");
    try { fs.unlinkSync(join(lock, entries[0]!)); fs.rmdirSync(lock); }
    catch (e) { if (errno(e) === "ENOENT") continue; throw e; }
  }
  return fail("recovery_busy", "无法取得恢复操作锁。");
}

export function acquireCustomizationOperationLock(dataDir: string): () => void {
  const root = join(dataDirectory(dataDir), "customizations");
  privateDirectory(root);
  return operationLock(root, alive);
}

export function acquireReleaseOperationLock(installDir: string): () => void {
  return operationLock(installDir, alive);
}

/** Pure Node entry for a trusted rescue caller; recorded commands are never executed. */
export async function recoverCustomizationExecutions(opts: {
  dataDir: string; cleanup: (scope: CustomizationExecutionScope) => Promise<void>; operationLockHeld?: boolean;
}): Promise<CustomizationExecutionRecovery> {
  const release = opts.operationLockHeld ? undefined : acquireCustomizationOperationLock(opts.dataDir), uid = myUid();
  try {
    const res: CustomizationExecutionRecovery = { recovered: 0, pending: [] };
    const dataDir = fs.realpathSync(opts.dataDir), execDir = join(dataDir, "customizations", "executions");
    const rootSt = lstatOrNull(execDir);
    if (!rootSt) return res;
    if (!isPlainDir(rootSt)) return { recovered: 0, pending: [{ id: "executions", reason: "invalid-record" }] };
    const stageBase = join(dataDir, "staging", "customization");
    const inspectEntry = (entry: fs.Dirent): "invalid-record" | "owner-active" | CustomizationExecutionScope => {
      const dir = join(execDir, entry.name), ownerFile = join(dir, "owner.json");
      const oSt = UUID_RE.test(entry.name) && entry.isDirectory() && !entry.isSymbolicLink() ? lstatOrNull(ownerFile) : undefined;
      const badOwner = uid !== undefined && oSt && (fs.lstatSync(dir).uid !== uid || oSt.uid !== uid);
      if (!oSt || !isPlainFile(oSt) || oSt.size > 8000 || badOwner) return "invalid-record";
      let o: Record<string, unknown>;
      try { o = asObj(readJson(ownerFile, 8000)); } catch { return "invalid-record"; }
      const cmd = Array.isArray(o.cleanupCommand) ? o.cleanupCommand : null, workRoot = isStr(o.workRoot) ? o.workRoot : "";
      if (!cmd || cmd.length !== 4 || !Number.isSafeInteger(o.ownerPid) || Number(o.ownerPid) <= 0 ||
          cmd[0] !== join(dir, "macos-worker-cleanup") || cmd[1] !== "--cleanup" ||
          !isStr(cmd[2], /^kulo\.customization\.[a-f0-9]{48}$/) || !isStr(cmd[3], /^kulo\.unowned\.[a-f0-9]{48}$/) ||
          workRoot !== resolve(workRoot) || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(relative(stageBase, workRoot))) return "invalid-record";
      return alive(Number(o.ownerPid)) && !lstatOrNull(join(dir, "cleanup-pending.json"))
        ? "owner-active"
        : { directory: dir, marker: cmd[2], negative: cmd[3], workRoot };
    };
    for (const entry of fs.readdirSync(execDir, { withFileTypes: true })) {
      const scope = inspectEntry(entry);
      if (typeof scope === "string") { res.pending.push({ id: entry.name, reason: scope }); continue; }
      try { await opts.cleanup(scope); fs.rmSync(scope.directory, { recursive: true }); res.recovered++; }
      catch { res.pending.push({ id: entry.name, reason: "cleanup-failed" }); }
    }
    return res;
  } finally { release?.(); }
}

const ID_RE = /^release_[a-f0-9]{24}$/, NAME_RE = /^[A-Za-z0-9._:+/-]{1,160}$/, LINK_BAD = /[\x00-\x1f\x7f\\]/;
const MAX_FILES = 100_000, MAX_BYTES = 8 * 1024 ** 3, M_ERR = "invalid_release_manifest";
const FORBIDDEN = new Set([".env", ".git", ".npmrc", "credentials.json", "runtime-token", "connection.json"]);
const FILE_KEYS = new Set(["path", "kind", "size", "sha256", "target", "executable"]);
function badManifest(msg = "版本清单无效。"): never { fail(M_ERR, msg); }
export const releaseId = (v: unknown): string => (isStr(v, ID_RE) ? v : fail("invalid_release_id", "版本标识无效。"));
export function relativePath(v: unknown): string {
  if (!isStr(v) || !v || v.length > 1024 || /[\\\x00-\x1f\x7f:]/.test(v) || posix.isAbsolute(v) ||
      v.split("/").some((p) => !p || p === "." || p === "..")) fail("invalid_release_path", "相对路径无效。");
  return v;
}
const isForbidden = (rel: string) => rel.split("/").some((s) => { const t = s.toLowerCase(); return FORBIDDEN.has(t) || t.startsWith(".env."); });
const mNum = (v: unknown, min = 0) => safeInt(v, min, M_ERR, "清单数值无效。");
const hashStr = (v: unknown) => (isStr(v, HASH_RE) ? v : badManifest("摘要无效。"));
const safeName = (v: unknown) => (isStr(v, NAME_RE) && redact(v) === v ? v : badManifest("身份字段无效。"));
const storageFormat = (v: unknown): "protected-sqlite-v1" => (v === "protected-sqlite-v1" ? v : badManifest("存储格式无效。"));
const entryFilesOf = (m: Manifest) => m.files.filter((e) => e.path === m.runtimeEntry || e.path === m.webDir + "/index.html");
const MANIFEST_SPEC: Record<string, [(v: unknown) => unknown, boolean?]> = {
  version: [safeName], platform: [safeName], arch: [safeName], shellVersion: [safeName],
  nodeMajor: [(v) => mNum(v, 22)], protocolVersion: [(v) => mNum(v, 1)], dataVersion: [(v) => mNum(v, 1)],
  minDataVersion: [(v) => mNum(v, 1)], maxDataVersion: [(v) => mNum(v, 1)], storageFormat: [storageFormat, true],
  runtimeEntry: [relativePath], webDir: [relativePath], artifactHash: [hashStr],
  sourceCommit: [safeName, true], sourceTreeHash: [hashStr, true], baseReleaseId: [releaseId, true], customizationRevision: [safeName, true],
};
const MANIFEST_KEYS = new Set(["formatVersion", "id", "kind", "files", "checks", ...Object.keys(MANIFEST_SPEC)]);

function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return "{" + Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",") + "}";
  }
  return JSON.stringify(v);
}
const contentId = (body: Omit<Manifest, "id">) => "release_" + sha256(canonical(body)).slice(0, 24);
function assertSafeLink(root: string, target: unknown, resolved: string): asserts target is string {
  if (!isStr(target) || !target || isAbsolute(target) || LINK_BAD.test(target) || target.length > 4096 || !inside(root, resolved)) {
    fail("unsafe_release_link", "链接指向外部。");
  }
}

export function validateReleaseManifest(input: unknown): Manifest {
  const m = asObj(input, M_ERR, "版本清单无效。");
  checkKeys(m, MANIFEST_KEYS, M_ERR, "清单格式不受支持。");
  if (m.formatVersion !== 1 || (m.kind !== "official" && m.kind !== "custom")) badManifest("清单格式不受支持。");
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > MAX_FILES || !Array.isArray(m.checks) || m.checks.length > 64) badManifest();
  const seen = new Set<string>();
  let total = 0;
  const files: Entry[] = m.files.map((raw) => {
    const v = asObj(raw, M_ERR, "文件记录无效。");
    checkKeys(v, FILE_KEYS, M_ERR, "文件字段无效。");
    if (v.executable !== undefined && typeof v.executable !== "boolean") badManifest("权限无效。");
    const p = relativePath(v.path);
    if (p === RELEASE_MANIFEST_FILE || p === RELEASE_IDENTITY_FILE || seen.has(p) || isForbidden(p)) badManifest("含重复文件或私有配置。");
    seen.add(p);
    if (v.kind !== "file" && v.kind !== "symlink") badManifest("文件类型无效。");
    const h = hashStr(v.sha256), size = mNum(v.size);
    if ((total += size) > MAX_BYTES) fail("release_too_large", "版本超过大小限制。");
    if (v.kind === "symlink") {
      if (v.executable !== undefined) badManifest("链接不能声明可执行。");
      const resolved = isStr(v.target) ? resolve("/release", posix.dirname(p), v.target) : "";
      assertSafeLink("/release", v.target, resolved);
      if (isForbidden(relative("/release", resolved).split(sep).join("/"))) badManifest("含重复文件或私有配置。");
      return { path: p, kind: "symlink", size, sha256: h, target: v.target };
    }
    if (v.target !== undefined) badManifest("普通文件不能声明链接。");
    return { path: p, kind: "file", size, sha256: h, executable: v.executable ?? false };
  });
  if (files.some((e, i) => i > 0 && files[i - 1]!.path.localeCompare(e.path, "en") >= 0)) badManifest("文件顺序无效。");
  const checks = m.checks.map((c) => (isStr(c) && c.trim() && c.length <= 160 && !/[\x00-\x1f\x7f]/.test(c) && redact(c) === c ? c : badManifest("验证记录含私有内容。")));
  const rawBody: Record<string, unknown> = { formatVersion: 1, kind: m.kind, files, checks };
  for (const [k, [fn, opt]] of Object.entries(MANIFEST_SPEC)) if (!opt || m[k] !== undefined) rawBody[k] = fn(m[k]);
  const body = rawBody as Omit<Manifest, "id">;
  if (body.minDataVersion > body.dataVersion || body.dataVersion > body.maxDataVersion) badManifest("数据兼容范围无效。");
  if (!seen.has(body.runtimeEntry) || !seen.has(body.webDir + "/index.html")) fail("incomplete_release", "缺少运行或界面入口。");
  if (body.artifactHash !== sha256(JSON.stringify(files))) fail("release_digest_mismatch", "清单摘要不一致。");
  const id = releaseId(m.id);
  if (id !== contentId(body)) fail("release_digest_mismatch", "版本身份不一致。");
  return { ...body, id };
}

export async function fileDigest(file: string): Promise<{ size: number; sha256: string; executable: boolean }> {
  const h = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const a = await h.stat();
    if (!a.isFile()) fail("unsafe_release_file", "包含非普通文件。");
    const hash = createHash("sha256");
    for await (const chunk of h.createReadStream({ autoClose: false })) hash.update(chunk);
    const b = await h.stat();
    if (a.size !== b.size || a.mtimeMs !== b.mtimeMs || (!IS_WIN && (a.mode & 0o111) !== (b.mode & 0o111))) {
      fail("release_changed", "校验期间版本变化。");
    }
    return { size: b.size, sha256: hash.digest("hex"), executable: IS_WIN ? false : Boolean(b.mode & 0o111) };
  } finally { await h.close(); }
}
async function assertPlainRoot(root: string): Promise<string> {
  const canon = await fsp.realpath(root);
  if (!isPlainDir(await fsp.lstat(root))) fail("unsafe_release_root", "根目录必须是普通目录。");
  return canon;
}
async function tree(root: string): Promise<Entry[]> {
  const canon = await assertPlainRoot(root), files: Entry[] = [];
  let total = 0;
  const walk = async (dir: string) => {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const file = join(dir, e.name), rel = relative(root, file).split(sep).join("/");
      if (rel === RELEASE_MANIFEST_FILE || rel === RELEASE_IDENTITY_FILE) continue;
      relativePath(rel);
      if (isForbidden(rel)) fail("private_release_content", "制品不能含私有配置。");
      const st = await fsp.lstat(file);
      if (st.isSymbolicLink()) {
        const target = await fsp.readlink(file), real = await fsp.realpath(file);
        assertSafeLink(canon, target, real);
        if (isForbidden(relative(canon, real).split(sep).join("/"))) fail("private_release_content", "制品不能含私有配置。");
        files.push({ path: rel, kind: "symlink", size: Buffer.byteLength(target), sha256: sha256(target), target });
      } else if (st.isDirectory()) await walk(file);
      else if (st.isFile()) {
        const info = await fileDigest(file);
        files.push({ path: rel, kind: "file", ...info });
        total += info.size;
      } else fail("unsafe_release_file", "不支持的文件类型。");
      if (files.length > MAX_FILES || total > MAX_BYTES) fail("release_too_large", "版本超过大小限制。");
    }
  };
  await walk(root);
  return files.sort((a, b) => a.path.localeCompare(b.path, "en"));
}

export async function createReleaseManifest(root: string, opts: RecoveryManifestOptions): Promise<Manifest> {
  const files = await tree(resolve(root)), dv = opts.dataVersion ?? HOST_DEFAULTS.dataVersion;
  const body: Record<string, unknown> = {
    formatVersion: 1, ...HOST_DEFAULTS, dataVersion: dv, minDataVersion: dv, maxDataVersion: dv,
    runtimeEntry: "dist/runtime.js", webDir: "web/dist", checks: [],
  };
  for (const [k, v] of Object.entries(opts)) {
    if (v !== undefined && (k === "kind" || k === "checks" || (k in MANIFEST_SPEC && k !== "artifactHash"))) body[k] = v;
  }
  body.files = files;
  body.artifactHash = sha256(JSON.stringify(files));
  return validateReleaseManifest({ ...body, id: contentId(body as Omit<Manifest, "id">) });
}
export const readReleaseManifest = (root: string): Manifest =>
  validateReleaseManifest(readJson(join(root, RELEASE_MANIFEST_FILE), 32 * 1024 ** 2));
export const readReleaseIdentity = (root: string): Identity =>
  validateReleaseIdentity(readJson(join(root, RELEASE_IDENTITY_FILE), 64 * 1024));
export function releaseIdentity(input: Manifest): Identity {
  const m = validateReleaseManifest(input), { files, ...rest } = m;
  return {
    ...rest, entryFiles: entryFilesOf(m), inventoryHash: sha256(canonical(m)),
    fileCount: files.length, totalBytes: files.reduce((s, e) => s + e.size, 0),
  };
}
export function validateReleaseIdentity(input: unknown): Identity {
  const { entryFiles, inventoryHash, fileCount, totalBytes, ...common } = asObj(input, "invalid_release_identity", "启动清单无效。") as unknown as Identity;
  if (!Array.isArray(entryFiles) || entryFiles.length !== 2 || !HASH_RE.test(String(inventoryHash)) || !HASH_RE.test(String(common.artifactHash))) {
    fail("invalid_release_identity", "启动摘要无效。");
  }
  const { id: origId, ...withoutId } = common;
  releaseId(origId);
  const probe = { ...withoutId, files: entryFiles, artifactHash: sha256(JSON.stringify(entryFiles)) };
  const { files: _, ...fields } = validateReleaseManifest({ ...probe, id: contentId(probe) });
  if (entryFiles.some((e) => e.kind !== "file")) fail("unsafe_release_entry", "入口必须是普通文件。");
  mNum(fileCount, 2); mNum(totalBytes);
  return { ...fields, id: origId, artifactHash: common.artifactHash, entryFiles, inventoryHash, fileCount, totalBytes };
}
export function writeReleaseManifest(root: string, manifest: Manifest): void {
  const checked = validateReleaseManifest(manifest);
  atomicJson(join(root, RELEASE_MANIFEST_FILE), checked);
  atomicJson(join(root, RELEASE_IDENTITY_FILE), releaseIdentity(checked));
}
async function verifyEntries(root: string, entries: readonly Entry[]): Promise<void> {
  const canon = await assertPlainRoot(root);
  for (const exp of entries) {
    const file = join(root, exp.path);
    if (!inside(canon, await fsp.realpath(file))) fail("unsafe_release_link", "入口指向外部。");
    if (exp.kind !== "file") fail("unsafe_release_entry", "入口必须是普通文件。");
    const act = await fileDigest(file);
    if (act.sha256 !== exp.sha256 || act.size !== exp.size || act.executable !== Boolean(exp.executable)) {
      fail("release_digest_mismatch", "入口摘要或权限不一致。");
    }
  }
}
export const verifyReleaseIdentity = (root: string, input: Identity): Promise<void> =>
  verifyEntries(root, validateReleaseIdentity(input).entryFiles);
export async function verifyRelease(root: string, input: Manifest, opts: { full?: boolean } = {}): Promise<void> {
  const m = validateReleaseManifest(input);
  if (opts.full !== false) {
    if (JSON.stringify(await tree(resolve(root))) !== JSON.stringify(m.files)) fail("release_digest_mismatch", "版本文件与清单不一致。");
  } else await verifyEntries(root, entryFilesOf(m));
}

/** At a version boundary, check the complete installed tree against the identity pinned at registration. */
export async function verifyInstalledRelease(root: string, expected: Identity): Promise<void> {
  const pinned = canonical(validateReleaseIdentity(expected));
  const manifest = readReleaseManifest(root);
  if (canonical(readReleaseIdentity(root)) !== pinned || canonical(releaseIdentity(manifest)) !== pinned) {
    fail("release_digest_mismatch", "本地版本清单与登记的版本身份不一致。");
  }
  await verifyRelease(root, manifest);
}
