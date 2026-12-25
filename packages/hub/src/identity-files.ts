/**
 * Kulo Identity & Relationship Document Storage & Context Reader (`identity-agreement.md`, `relationship.md`).
 * Strictly private to the Root Kulo Orchestrator; background Workers never read or receive these documents.
 */
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import {
  IDENTITY_FILES, type IdentityBackup, type IdentityDirectoryState, type IdentityFile, type IdentityList,
  type IdentityRead, type IdentityRollbackRequest, type IdentitySaved, type IdentityVersion,
  type IdentityWriteRequest, type KuloLanguage,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { isRecord } from "./core/validation.js";
import {
  KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, getIdentityTemplate, isUneditedIdentityPlaceholder,
} from "./prompts/identity-templates.js";

export {
  IDENTITY_FILES, KULO_IDENTITY_TEMPLATES, KULO_IDENTITY_TEMPLATES_ZH, getIdentityTemplate, isUneditedIdentityPlaceholder,
};
export const IDENTITY_AGREEMENT_FILE = "identity-agreement.md" as const;
export const PROACTIVE_PREFERENCES_FILE = "proactive-preferences.md" as const;
export const PROACTIVE_PREFERENCES_PENDING_FILE = ".proactive-preferences.pending.json" as const;
export const MANAGED_IDENTITY_DIRECTORY_KEY = "managed:identity";

export interface ProactivePreferencesPendingRecord {
  operationId: string; operation: "save" | "rollback"; commandId?: string; idempotencyKey: string; opDigest?: string;
  opSummary: string; expectedSha256: string | null; targetSha256: string | null; backupId: string;
  directoryRevision: number; preferencesRevision: number; at: number; savedAt: string; restoredMissing: boolean;
}

export class IdentityFilesError extends KuloHttpError {
  declare readonly status: 400 | 409 | 413 | 503;
  constructor(status: 400 | 409 | 413 | 503, code: string, message: string, readonly committed = false) {
    super(status, code, message); this.name = "IdentityFilesError";
  }
}

export interface IdentityBackupRetention { maxBackups?: number; maxBytes?: number; protectedBackupIds?: () => readonly string[] }
export interface KuloIdentityFilesOptions { retention?: IdentityBackupRetention; getLanguage?: () => KuloLanguage | undefined; managedDirectory?: string }
interface BackupRecord extends IdentityBackup { directoryIdentity: string }
interface Root { path: string; stat: Stats; state: IdentityDirectoryState; handle: FileHandle }
interface Snapshot { bytes: Buffer; exists: boolean; sha256: string | null }
class InvalidBackup extends Error {}

const LIMIT = 65_536, META_LIMIT = 8192, DEFAULT_BACKUP_LIMIT = 200, DEFAULT_BACKUP_BYTES = 16_777_216;
const BACKUP_RE = /^(identity-agreement|relationship|proactive-preferences)\.md\.(\d{8}T\d{9}Z)\.([a-f0-9]{64})\.([a-f0-9]{32})\.bak$/;
const OPEN_DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const OPEN_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OPEN_EXCL = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

const mkErr = (status: 400 | 409 | 413 | 503, code: string, msg: string, committed = false) =>
  new IdentityFilesError(status, code, msg, committed);
const invalid = (msg = "身份或关系文档请求无效。") => mkErr(400, "invalidIdentityRequest", msg);
const conflict = () => mkErr(409, "identityConflict", "身份或关系文档已发生变更，请重新加载后再保存。");
const unavailable = () => mkErr(503, "identityUnavailable", "身份目录不可用或路径不安全。");
const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
const wellFormedUtf8 = (v: string) => Buffer.from(v, "utf8").toString("utf8") === v;
const isIdentityFile = (v: unknown): v is IdentityFile => typeof v === "string" && (IDENTITY_FILES as readonly string[]).includes(v);
const isValidHash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const isValidBackupId = (file: IdentityFile, id: unknown): id is string =>
  typeof id === "string" && id.length <= 200 && BACKUP_RE.test(id) && id.startsWith(`${file}.`);
const sameObject = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const sameRead = (a: Stats, b: Stats) => sameObject(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const systemAlias = (t: string) =>
  process.platform === "darwin" && ((t === "/var" && realpathSync(t) === "/private/var") || (t === "/tmp" && realpathSync(t) === "/private/tmp"));
const ancestorPaths = (abs: string): string[] => {
  let cur = parse(abs).root;
  return abs.slice(cur.length).split(sep).filter(Boolean).map((p) => (cur = join(cur, p)));
};

function decodeUtf8(bytes: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw unavailable(); }
}

type DirectSaveIdentityFile = "relationship.md" | "proactive-preferences.md";

function parseMutationBase(value: unknown, kind: "write" | "rollback", directFile?: DirectSaveIdentityFile) {
  if (!isRecord(value)) throw invalid();
  let file: IdentityFile;
  if (directFile) {
    if (value.file !== undefined && value.file !== directFile) throw invalid();
    file = directFile;
  } else {
    if (!isIdentityFile(value.file)) throw invalid();
    if (value.dualSignConfirmed !== true) throw invalid(`必须完成双重确认勾选（dualSignConfirmed: true）后才能${kind === "write" ? "写入" : "回滚"}身份文档。`);
    file = value.file;
  }
  const v = value.expected;
  let parsedSha: string | null = null, embeddedPrefsRev: number | undefined;
  if (isRecord(v) && v.sha256 === null) parsedSha = null;
  else if (isRecord(v) && typeof v.sha256 === "string") {
    const m = /^([a-f0-9]{64}|missing|null)(?:[@:](\d+))?$/.exec(v.sha256.trim());
    if (!m) throw invalid();
    parsedSha = m[1] === "missing" || m[1] === "null" ? null : m[1]!;
    if (m[2] !== undefined) embeddedPrefsRev = Number(m[2]);
  } else throw invalid();
  if (typeof v.directoryRevision !== "number" || !Number.isSafeInteger(v.directoryRevision) || v.directoryRevision < 0) throw invalid();
  const rawExpPrefsRev = value.expectedPreferencesRevision ?? v.preferencesRevision ?? embeddedPrefsRev;
  if (rawExpPrefsRev !== undefined && (typeof rawExpPrefsRev !== "number" || !Number.isSafeInteger(rawExpPrefsRev) || rawExpPrefsRev < 0)) {
    throw invalid("无效的主动提醒偏好版本号（expectedPreferencesRevision）。");
  }
  const expectedPreferencesRevision = typeof rawExpPrefsRev === "number" ? rawExpPrefsRev : undefined;
  if (typeof value.summary !== "string" || !wellFormedUtf8(value.summary)) throw invalid("请填写有效的修改说明。");
  const summary = value.summary.trim();
  if (!summary || [...summary].length > 500) throw invalid("修改说明不能为空且不超过 500 字。");
  const expected: IdentityVersion = {
    directoryRevision: v.directoryRevision, sha256: parsedSha,
    ...(file === PROACTIVE_PREFERENCES_FILE && expectedPreferencesRevision !== undefined ? { preferencesRevision: expectedPreferencesRevision } : {}),
  };
  const commandId = typeof value.commandId === "string" && value.commandId.trim() ? value.commandId.trim() : undefined;
  return { obj: value, file, expected, expectedPreferencesRevision, summary, commandId };
}

function parseBackupRecord(r: unknown): BackupRecord {
  if (!isRecord(r) || typeof r.backupId !== "string" || !isIdentityFile(r.file) || typeof r.createdAt !== "string"
    || Number.isNaN(Date.parse(r.createdAt)) || !isValidHash(r.sha256) || typeof r.previouslyMissing !== "boolean"
    || typeof r.summary !== "string" || typeof r.directoryIdentity !== "string") throw new InvalidBackup();
  return { backupId: r.backupId, file: r.file, createdAt: r.createdAt, sha256: r.sha256, previouslyMissing: r.previouslyMissing, summary: r.summary, directoryIdentity: r.directoryIdentity };
}

const locks = new Map<string, Promise<void>>();
let lastBackupTime = 0;
const lastActivePrefsByDir = new Map<string, { revision: number; content: string }>();
const pendingCommitByDir = new Map<string, NonNullable<ProactivePreferencesLockHooks["commitInLock"]>>();
const observedPrefsRevisionByVersion = new WeakMap<IdentityVersion, number>();
const globalProactivePrefsListeners = new Set<() => void>();
const isBusinessRejection = (e: unknown): boolean => e instanceof KuloHttpError && e.status >= 400 && e.status < 500;

export const onGlobalProactivePreferencesChanged = (fn: () => void): (() => void) =>
  (globalProactivePrefsListeners.add(fn), () => { globalProactivePrefsListeners.delete(fn); });
export const getObservedProactivePreferencesRevision = (v: IdentityVersion | undefined): number | undefined =>
  v?.preferencesRevision ?? (v ? observedPrefsRevisionByVersion.get(v) : undefined);

export interface ProactivePreferencesLockHooks {
  expectedPreferencesRevision?: number; operationId?: string; commandId?: string; idempotencyKey?: string; opDigest?: string;
  beforeCommitInLock?: (i: { currentRevision: number; currentVersion: IdentityVersion; currentContent: string; exists: boolean; lastBackupId: string | null }) =>
    Promise<{ shortCircuit?: IdentitySaved & { proactivePreferencesRevision: number } } | void> | { shortCircuit?: IdentitySaved & { proactivePreferencesRevision: number } } | void;
  commitInLock?: (i: { operationId?: string; commandId?: string; idempotencyKey?: string; opDigest?: string; expectedSha256?: string | null; operation: "save" | "rollback"; unchanged: boolean; nextContent: string; nextVersion: IdentityVersion; backupId: string | null; proposedRevision: number; metadata: IdentitySaved["metadata"] }) =>
    Promise<number | undefined> | number | undefined;
  reconcilePendingInLock?: (p: ProactivePreferencesPendingRecord & { content: string }) => Promise<number | undefined> | number | undefined;
}

export function getLatestProactivePreferencesDirectorySnapshot(directory?: string): { revision: number; content: string } | undefined {
  if (directory) {
    try { const r = realpathSync(resolve(directory)); if (lastActivePrefsByDir.has(r)) return lastActivePrefsByDir.get(r); } catch { /* ignore */ }
    return lastActivePrefsByDir.get(resolve(directory));
  }
  let best: { revision: number; content: string } | undefined;
  for (const v of lastActivePrefsByDir.values()) if (!best || v.revision > best.revision) best = v;
  return best;
}
async function serial<T>(key: string, action: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((done) => { release = done; }));
  locks.set(key, tail);
  await prev;
  try { return await action(); } finally { release(); if (locks.get(key) === tail) locks.delete(key); }
}

export class KuloIdentityFiles {
  readonly #getDir: () => IdentityDirectoryState;
  readonly #o: KuloIdentityFilesOptions;
  #onWrite?: () => void;
  #proactivePrefsRevision = 0;
  #readPrefsRevisionFloor?: () => number | Promise<number>;
  #onProactivePreferencesChange?: (info: { operation: "save" | "rollback"; revision: number; content: string }) => void | Promise<void>;
  #reconcilePendingPrefs?: (p: ProactivePreferencesPendingRecord & { content: string }) => Promise<number | undefined> | number | undefined;

  constructor(getDirectoryState: () => IdentityDirectoryState, options: KuloIdentityFilesOptions = {}) {
    this.#getDir = getDirectoryState; this.#o = options;
    const p = options.retention;
    if ((p?.maxBackups !== undefined && (!Number.isSafeInteger(p.maxBackups) || p.maxBackups < 2))
      || (p?.maxBytes !== undefined && (!Number.isSafeInteger(p.maxBytes) || p.maxBytes < 1))) {
      throw new Error("Invalid identity backup retention limits");
    }
  }
  setOnWrite(hook: (() => void) | undefined): void { this.#onWrite = hook; }
  get proactivePreferencesRevision(): number { return this.#proactivePrefsRevision; }
  syncProactivePreferencesRevisionFloor(rev: number): void {
    if (Number.isSafeInteger(rev) && rev > this.#proactivePrefsRevision) this.#proactivePrefsRevision = rev;
  }
  setProactivePreferencesRevisionReader(fn: (() => number | Promise<number>) | undefined): void { this.#readPrefsRevisionFloor = fn; }
  setProactivePreferencesPendingReconciler(fn: ((p: ProactivePreferencesPendingRecord & { content: string }) => Promise<number | undefined> | number | undefined) | undefined): void { this.#reconcilePendingPrefs = fn; }
  setOnProactivePreferencesChange(hook: ((info: { operation: "save" | "rollback"; revision: number; content: string }) => void | Promise<void>) | undefined): void { this.#onProactivePreferencesChange = hook; }

  #isManagedRoot(root: Root): boolean {
    if (!this.#o.managedDirectory) return false;
    const resolved = resolve(this.#o.managedDirectory);
    if (resolve(root.state.directory) === resolved || resolve(root.path) === resolved) return true;
    try { return realpathSync(resolved) === root.path; } catch { return false; }
  }
  #matchesDirId(root: Root, recorded: string): boolean {
    return recorded === `${root.stat.dev}:${root.stat.ino}` || (this.#isManagedRoot(root) && recorded === MANAGED_IDENTITY_DIRECTORY_KEY);
  }
  #state(): IdentityDirectoryState {
    const s = this.#getDir();
    if (!s || typeof s.directory !== "string" || !Number.isSafeInteger(s.directoryRevision) || s.directoryRevision < 0) throw unavailable();
    if (s.directory && (!isAbsolute(s.directory) || s.directory.includes("\0"))) throw unavailable();
    return { ...s };
  }
  #assertState(state: IdentityDirectoryState): void {
    const cur = this.#state();
    if (cur.directory !== state.directory || cur.directoryRevision !== state.directoryRevision) throw conflict();
  }
  async #safe<T>(action: () => Promise<T>): Promise<T> {
    try { return await action(); } catch (err) { if (err instanceof KuloHttpError) throw err; throw unavailable(); }
  }
  async #openRoot(state: IdentityDirectoryState): Promise<Root> {
    if (!state.directory) throw mkErr(503, "identityNotConfigured", "请先配置有效的身份目录。");
    const absolute = resolve(state.directory);
    for (const part of ancestorPaths(absolute)) {
      const st = await fs.lstat(part);
      if (st.isSymbolicLink() ? !systemAlias(part) : !st.isDirectory()) throw unavailable();
    }
    const resolvedPath = await fs.realpath(absolute), stat = await fs.lstat(resolvedPath), handle = await fs.open(resolvedPath, OPEN_DIR);
    try {
      if (!stat.isDirectory() || !sameObject(stat, await handle.stat())) throw unavailable();
      const root: Root = { path: resolvedPath, stat, state, handle };
      await this.#assertRoot(root);
      return root;
    } catch (err) { await handle.close(); throw err; }
  }
  async #assertRoot(root: Root): Promise<void> {
    this.#assertState(root.state);
    const stat = await fs.lstat(root.path);
    if (!stat.isDirectory() || !sameObject(root.stat, stat) || (await fs.realpath(root.state.directory)) !== root.path) throw unavailable();
    this.#assertState(root.state);
  }
  async #withRoot<T>(state: IdentityDirectoryState, fn: (root: Root) => Promise<T>): Promise<T> {
    const root = await this.#openRoot(state);
    try { return await serial(root.path, () => fn(root)); } finally { await root.handle.close(); }
  }

  async #readBytes(filePath: string, limit: number): Promise<Buffer | null> {
    let before: Stats;
    try { before = await fs.lstat(filePath); } catch (err) { if (errCode(err) === "ENOENT") return null; throw err; }
    if (!before.isFile()) throw unavailable();
    const handle = await fs.open(filePath, OPEN_FILE);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || !sameRead(before, opened)) throw conflict();
      if (opened.size > limit) throw mkErr(413, "identityTooLarge", "文档大小超出限制。");
      const buf = Buffer.alloc(limit + 1);
      let len = 0;
      while (len < buf.length) { const { bytesRead } = await handle.read(buf, len, buf.length - len, len); if (!bytesRead) break; len += bytesRead; }
      if (len > limit) throw mkErr(413, "identityTooLarge", "文档大小超出限制。");
      const after = await handle.stat(), linked = await fs.lstat(filePath);
      if (!linked.isFile() || !sameRead(opened, after) || !sameRead(after, linked) || after.size !== len) throw conflict();
      return buf.subarray(0, len);
    } finally { await handle.close(); }
  }

  async #snapshot(root: Root, file: IdentityFile): Promise<Snapshot> {
    await this.#assertRoot(root);
    const bytes = await this.#readBytes(join(root.path, file), LIMIT);
    if (bytes) decodeUtf8(bytes);
    await this.#assertRoot(root);
    return { bytes: bytes ?? Buffer.alloc(0), exists: bytes !== null, sha256: bytes === null ? null : digest(bytes) };
  }
  async #checked(root: Root, file: IdentityFile, expected: IdentityVersion): Promise<Snapshot> {
    this.#assertState(root.state);
    if (expected.directoryRevision !== root.state.directoryRevision) throw conflict();
    const cur = await this.#snapshot(root, file);
    if (cur.sha256 !== expected.sha256) throw conflict();
    return cur;
  }
  async #ensureSubdir(dirPath: string, create: boolean): Promise<boolean> {
    let stat: Stats;
    try { stat = await fs.lstat(dirPath); } catch (err) {
      if (errCode(err) !== "ENOENT") throw err;
      if (!create) return false;
      try { await fs.mkdir(dirPath, { mode: 0o700 }); } catch (e) { if (errCode(e) !== "EEXIST") throw e; }
      stat = await fs.lstat(dirPath);
    }
    if (!stat.isDirectory()) throw unavailable();
    const handle = await fs.open(dirPath, OPEN_DIR);
    try {
      if (!sameObject(stat, await handle.stat())) throw unavailable();
      if (create && process.platform !== "win32") await handle.chmod(0o700);
    } finally { await handle.close(); }
    return true;
  }
  async #backupDir(root: Root, create: boolean): Promise<string | null> {
    await this.#assertRoot(root);
    const parent = join(root.path, "backups"), target = join(parent, "identity");
    if (!(await this.#ensureSubdir(parent, create)) || !(await this.#ensureSubdir(target, create))) return null;
    await this.#assertRoot(root);
    if (create) { await this.#syncDir(parent); await this.#syncDir(root.path); }
    return target;
  }
  async #syncDir(dirPath: string): Promise<void> {
    const handle = await fs.open(dirPath, OPEN_DIR);
    try {
      try { await handle.sync(); } catch (err) { if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(errCode(err) ?? "")) throw err; }
    } finally { await handle.close(); }
  }
  async #verifyBackupMeta(root: Root, dir: string, name: string, expectedFile?: IdentityFile): Promise<BackupRecord | null> {
    const match = BACKUP_RE.exec(name);
    if (!match || (expectedFile && `${match[1]}.md` !== expectedFile)) return null;
    const raw = await this.#readBytes(join(dir, `${name}.json`), META_LIMIT);
    if (!raw) return null;
    try {
      const record = parseBackupRecord(JSON.parse(decodeUtf8(raw)));
      return record.backupId === name && record.file === `${match[1]}.md` && this.#matchesDirId(root, record.directoryIdentity)
        && record.sha256 === match[3] && record.createdAt.replace(/[-:.]/g, "") === match[2] ? record : null;
    } catch (err) {
      if (err instanceof InvalidBackup || err instanceof SyntaxError || (err instanceof IdentityFilesError && err.code === "identityUnavailable")) return null;
      throw err;
    }
  }
  async #loadBackup(root: Root, file: IdentityFile, backupId: string): Promise<{ record: BackupRecord; bytes: Buffer }> {
    const dir = await this.#backupDir(root, false), record = dir ? await this.#verifyBackupMeta(root, dir, backupId, file) : null;
    if (!dir || !record) throw new InvalidBackup();
    const bytes = await this.#readBytes(join(dir, backupId), LIMIT);
    if (!bytes || digest(bytes) !== record.sha256 || (record.previouslyMissing && bytes.length !== 0)) throw new InvalidBackup();
    decodeUtf8(bytes);
    return { record, bytes };
  }
  async #lastBackup(root: Root, file: IdentityFile): Promise<IdentityBackup | null> {
    const dir = await this.#backupDir(root, false);
    if (!dir) return null;
    const valid: IdentityBackup[] = [];
    for (const name of (await fs.readdir(dir)).filter((n) => n.startsWith(`${file}.`) && BACKUP_RE.test(n))) {
      try { const { directoryIdentity: _id, ...meta } = (await this.#loadBackup(root, file, name)).record; valid.push(meta); }
      catch (err) { if (!(err instanceof InvalidBackup)) throw err; }
    }
    valid.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.backupId.localeCompare(a.backupId));
    return valid[0] ?? null;
  }
  async #writeExclusive(filePath: string, bytes: Buffer, created: string[]): Promise<void> {
    const handle = await fs.open(filePath, OPEN_EXCL, 0o600);
    created.push(filePath);
    try { if (process.platform !== "win32") await handle.chmod(0o600); await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
  }
  async #cleanup(paths: string[]): Promise<void> {
    let failed = false;
    for (const p of paths) { try { await fs.unlink(p); } catch (err) { if (errCode(err) !== "ENOENT") failed = true; } }
    if (failed) throw mkErr(503, "identityCleanupFailed", "身份文档临时文件清理失败，请重新读取后重试。");
  }

  async #createBackup(root: Root, file: IdentityFile, old: Snapshot, summary: string): Promise<string> {
    const dir = await this.#backupDir(root, true);
    if (!dir) throw unavailable();
    lastBackupTime = Math.max(Date.now(), lastBackupTime + 1);
    const createdAt = new Date(lastBackupTime).toISOString(), sha256 = digest(old.bytes);
    const backupId = `${file}.${createdAt.replace(/[-:.]/g, "")}.${sha256}.${randomUUID().replaceAll("-", "")}.bak`;
    const record: BackupRecord = {
      backupId, file, createdAt, sha256, previouslyMissing: !old.exists, summary,
      directoryIdentity: this.#isManagedRoot(root) ? MANAGED_IDENTITY_DIRECTORY_KEY : `${root.stat.dev}:${root.stat.ino}`,
    };
    const created: string[] = [];
    try {
      await this.#writeExclusive(join(dir, backupId), old.bytes, created);
      await this.#writeExclusive(join(dir, `${backupId}.json`), Buffer.from(JSON.stringify(record), "utf8"), created);
      await this.#syncDir(dir); await this.#assertRoot(root);
      return backupId;
    } catch (err) { await this.#cleanup(created); throw err; }
  }

  async #pruneBackups(root: Root, protectedIds: readonly string[]): Promise<void> {
    const dir = await this.#backupDir(root, false);
    if (!dir) return;
    const policy = this.#o.retention, protectedSet = new Set([...protectedIds, ...(policy?.protectedBackupIds?.() ?? [])]);
    const known: Array<{ name: string; file: IdentityFile; createdAt: string; bytes: number; body: Stats; meta: Stats }> = [];
    for (const name of await fs.readdir(dir)) {
      if (!BACKUP_RE.test(name)) continue;
      const bodyPath = join(dir, name), metaPath = `${bodyPath}.json`;
      let body: Stats, meta: Stats;
      try { body = await fs.lstat(bodyPath); meta = await fs.lstat(metaPath); }
      catch (err) { if (errCode(err) === "ENOENT") continue; throw err; }
      if (!body.isFile() || !meta.isFile() || body.size > LIMIT || meta.size > META_LIMIT) continue;
      const record = await this.#verifyBackupMeta(root, dir, name);
      if (record) known.push({ name, file: record.file, createdAt: record.createdAt, bytes: body.size + meta.size, body, meta });
    }
    known.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
    const recent = new Map<IdentityFile, number>();
    for (const e of known) { const c = recent.get(e.file) ?? 0; if (c < 2) protectedSet.add(e.name); recent.set(e.file, c + 1); }
    let count = known.length, bytes = known.reduce((s, e) => s + e.bytes, 0), deleted = 0;
    const maxCount = policy?.maxBackups ?? DEFAULT_BACKUP_LIMIT, maxBytes = policy?.maxBytes ?? DEFAULT_BACKUP_BYTES;
    for (const e of [...known].reverse()) {
      if ((count <= maxCount && bytes <= maxBytes) || deleted >= 16) break;
      if (protectedSet.has(e.name)) continue;
      try { await this.#loadBackup(root, e.file, e.name); } catch (err) { if (err instanceof InvalidBackup) continue; throw err; }
      await this.#assertRoot(root);
      const bodyPath = join(dir, e.name), metaPath = `${bodyPath}.json`;
      if (!sameRead(e.body, await fs.lstat(bodyPath)) || !sameRead(e.meta, await fs.lstat(metaPath))) continue;
      await fs.unlink(bodyPath); await fs.unlink(metaPath);
      count--; bytes -= e.bytes; deleted++;
    }
    if (deleted) await this.#syncDir(dir);
  }

  #recordActivePrefs(rootPath: string, operation: "save" | "rollback", rev: number, text: string, strictHook = false): Promise<void> {
    lastActivePrefsByDir.set(rootPath, { revision: rev, content: text });
    if (lastActivePrefsByDir.size > 128) lastActivePrefsByDir.delete(lastActivePrefsByDir.keys().next().value!);
    const p = Promise.resolve(this.#onProactivePreferencesChange?.({ operation, revision: rev, content: text }));
    return (strictHook ? p : p.catch(() => {})).then(() => { for (const l of globalProactivePrefsListeners) { try { l(); } catch { /* ignore */ } } });
  }
  async #unlinkPending(root: Root): Promise<void> {
    pendingCommitByDir.delete(root.path);
    await fs.unlink(join(root.path, PROACTIVE_PREFERENCES_PENDING_FILE)).catch((e) => { if (errCode(e) !== "ENOENT") throw e; });
    await this.#syncDir(root.path);
  }
  async #restorePrefsBackupInLock(root: Root, backupId: string): Promise<void> {
    const { record, bytes } = await this.#loadBackup(root, PROACTIVE_PREFERENCES_FILE, backupId);
    const targetPath = join(root.path, PROACTIVE_PREFERENCES_FILE);
    if (record.previouslyMissing) await fs.unlink(targetPath).catch((e) => { if (errCode(e) !== "ENOENT") throw e; });
    else {
      const created: string[] = [], tmp = join(root.path, `.proactive-preferences.rb.${randomUUID()}.tmp`);
      try { await this.#writeExclusive(tmp, bytes, created); await fs.rename(tmp, targetPath); created.length = 0; }
      catch (e) { await this.#cleanup(created); throw e; }
    }
    await this.#unlinkPending(root);
  }
  async #reconcilePendingPrefsInLock(
    root: Root, callerTargetSha?: string | null, callerHooks?: ProactivePreferencesLockHooks, callerExpectedSha?: string | null,
  ): Promise<(IdentitySaved & { proactivePreferencesRevision: number; prevSha256?: string | null }) | undefined> {
    const raw = await this.#readBytes(join(root.path, PROACTIVE_PREFERENCES_PENDING_FILE), META_LIMIT);
    if (!raw) return undefined;
    let p: ProactivePreferencesPendingRecord | undefined;
    try {
      const j = JSON.parse(decodeUtf8(raw));
      if (isRecord(j) && (j.operation === "save" || j.operation === "rollback") && typeof j.opSummary === "string"
        && (j.targetSha256 === null || isValidHash(j.targetSha256)) && isValidBackupId(PROACTIVE_PREFERENCES_FILE, j.backupId)
        && Number.isSafeInteger(j.directoryRevision) && Number.isSafeInteger(j.preferencesRevision) && typeof j.at === "number") {
        const expSha = j.expectedSha256 === null || isValidHash(j.expectedSha256) ? j.expectedSha256 : null;
        const cmdId = typeof j.commandId === "string" && j.commandId.trim() ? j.commandId.trim() : undefined;
        const idempKey = typeof j.idempotencyKey === "string" && j.idempotencyKey.trim() ? j.idempotencyKey.trim() : `legacy:${j.backupId}:${j.preferencesRevision}`;
        const opId = typeof j.operationId === "string" && j.operationId.trim() ? j.operationId.trim() : `op-legacy-${j.backupId}`;
        p = {
          operationId: opId, operation: j.operation, ...(cmdId ? { commandId: cmdId } : {}), idempotencyKey: idempKey,
          ...(typeof j.opDigest === "string" && j.opDigest ? { opDigest: j.opDigest } : {}),
          opSummary: j.opSummary, expectedSha256: expSha, targetSha256: j.targetSha256, backupId: j.backupId,
          directoryRevision: Number(j.directoryRevision), preferencesRevision: Number(j.preferencesRevision), at: j.at,
          savedAt: typeof j.savedAt === "string" ? j.savedAt : new Date(j.at).toISOString(), restoredMissing: Boolean(j.restoredMissing),
        };
      }
    } catch { /* treat invalid pending JSON as stale */ }
    if (!p) { await this.#unlinkPending(root); return undefined; }
    const cur = await this.#snapshot(root, PROACTIVE_PREFERENCES_FILE);
    if (cur.sha256 !== p.targetSha256) { await this.#unlinkPending(root); return undefined; }
    const text = cur.exists ? decodeUtf8(cur.bytes) : "", bRec = (await this.#loadBackup(root, PROACTIVE_PREFERENCES_FILE, p.backupId).catch(() => undefined))?.record;
    const ver: IdentityVersion = { directoryRevision: p.directoryRevision, sha256: p.targetSha256 };
    const metadata = { operation: p.operation, summary: p.opSummary, savedAt: p.savedAt, restoredMissing: p.restoredMissing };
    const reconciler = this.#reconcilePendingPrefs ?? callerHooks?.reconcilePendingInLock;
    const sameCaller = callerTargetSha !== undefined && callerTargetSha === p.targetSha256
      && (callerExpectedSha === undefined || callerExpectedSha === p.expectedSha256)
      && (!callerHooks?.idempotencyKey || p.idempotencyKey === callerHooks.idempotencyKey)
      && (!callerHooks?.commandId || p.commandId === callerHooks.commandId);
    const commitFn = !reconciler ? ((sameCaller ? callerHooks?.commitInLock : undefined) ?? pendingCommitByDir.get(root.path)) : undefined;
    try {
      const r1 = reconciler
        ? await reconciler({ ...p, content: text })
        : (commitFn ? await commitFn({ operationId: p.operationId, commandId: p.commandId, idempotencyKey: p.idempotencyKey, opDigest: p.opDigest, expectedSha256: p.expectedSha256, operation: p.operation, unchanged: false, nextContent: text, nextVersion: ver, backupId: p.backupId, proposedRevision: p.preferencesRevision, metadata }) : undefined);
      const rev = r1 !== undefined ? Math.max(this.#proactivePrefsRevision, r1) : Math.max(this.#proactivePrefsRevision, p.preferencesRevision);
      this.#proactivePrefsRevision = rev; ver.preferencesRevision = rev; observedPrefsRevisionByVersion.set(ver, rev);
      await this.#recordActivePrefs(root.path, p.operation, rev, text, !commitFn && !reconciler);
      await this.#unlinkPending(root);
      const prevSha256 = bRec ? (bRec.previouslyMissing ? null : bRec.sha256) : p.expectedSha256;
      return { file: PROACTIVE_PREFERENCES_FILE, version: ver, backupId: p.backupId, unchanged: false, metadata, proactivePreferencesRevision: rev, prevSha256 };
    } catch (err) {
      if (isBusinessRejection(err)) { await this.#restorePrefsBackupInLock(root, p.backupId); return undefined; }
      throw mkErr(503, "identityDurabilityFailed", "待提交的主动提醒偏好对账尚未完成，请稍后重试。", true);
    }
  }

  async read(value: unknown, options?: { language?: KuloLanguage; readRevisionFloor?: () => number | Promise<number> }): Promise<IdentityRead> {
    if (!isIdentityFile(value)) throw invalid();
    const lang = options?.language ?? this.#o.getLanguage?.() ?? "en";
    return this.#safe(async () => {
      const state = this.#state();
      if (!state.directory) {
        return serial("__unconfigured_identity__", async () => {
          const content = getIdentityTemplate(value, lang);
          if (value === PROACTIVE_PREFERENCES_FILE) {
            const [f1, f2] = await Promise.all([this.#readPrefsRevisionFloor?.() ?? 0, options?.readRevisionFloor?.() ?? 0]);
            this.syncProactivePreferencesRevisionFloor(Math.max(f1, f2));
          }
          this.#assertState(state);
          const snapRev = this.#proactivePrefsRevision;
          const version: IdentityVersion = {
            directoryRevision: state.directoryRevision, sha256: null,
            ...(value === PROACTIVE_PREFERENCES_FILE ? { preferencesRevision: snapRev } : {}),
          };
          if (value === PROACTIVE_PREFERENCES_FILE) observedPrefsRevisionByVersion.set(version, snapRev);
          return { file: value, content, exists: false, configured: false, version, lastBackup: null };
        });
      }
      return this.#withRoot(state, async (root) => {
        if (value === PROACTIVE_PREFERENCES_FILE) {
          await this.#reconcilePendingPrefsInLock(root);
          const [f1, f2] = await Promise.all([this.#readPrefsRevisionFloor?.() ?? 0, options?.readRevisionFloor?.() ?? 0]);
          this.syncProactivePreferencesRevisionFloor(Math.max(lastActivePrefsByDir.get(root.path)?.revision ?? 0, f1, f2));
        }
        const cur = await this.#snapshot(root, value), lastBackup = await this.#lastBackup(root, value);
        const content = cur.exists ? decodeUtf8(cur.bytes) : getIdentityTemplate(value, lang);
        await this.#assertRoot(root);
        const snapRev = this.#proactivePrefsRevision;
        const version: IdentityVersion = {
          directoryRevision: state.directoryRevision, sha256: cur.sha256,
          ...(value === PROACTIVE_PREFERENCES_FILE ? { preferencesRevision: snapRev } : {}),
        };
        if (value === PROACTIVE_PREFERENCES_FILE) observedPrefsRevisionByVersion.set(version, snapRev);
        return { file: value, content, exists: cur.exists, configured: true, version, lastBackup };
      });
    });
  }

  async readBackup(value: unknown, id: unknown): Promise<IdentityBackup & { content: string }> {
    if (!isIdentityFile(value) || !isValidBackupId(value, id)) throw invalid();
    return this.#safe(() => this.#withRoot(this.#state(), async (root) => {
      try {
        const { record: { directoryIdentity: _id, ...meta }, bytes } = await this.#loadBackup(root, value, id);
        await this.#assertRoot(root);
        return { ...meta, content: decodeUtf8(bytes) };
      } catch (err) { if (err instanceof InvalidBackup) throw invalid(); throw err; }
    }));
  }

  list(): Promise<IdentityList> {
    return this.#safe(async () => {
      const state = this.#state(), files: IdentityList["files"] = [];
      for (const file of IDENTITY_FILES) { const { content: _c, configured: _cfg, ...meta } = await this.read(file); files.push(meta); }
      this.#assertState(state);
      return { configured: Boolean(state.directory), directory: state.directory, directoryRevision: state.directoryRevision, files };
    });
  }

  save = (value: unknown) => this.#saveInternal(value);
  saveRelationship = (value: unknown) => this.#saveInternal(value, "relationship.md");
  saveProactivePreferences = (value: unknown, lockHooks?: ProactivePreferencesLockHooks) => this.#saveInternal(value, "proactive-preferences.md", lockHooks);
  rollback = (value: unknown) => this.#rollbackInternal(value);
  rollbackRelationship = (value: unknown) => this.#rollbackInternal(value, "relationship.md");
  rollbackProactivePreferences = (value: unknown, lockHooks?: ProactivePreferencesLockHooks) => this.#rollbackInternal(value, "proactive-preferences.md", lockHooks);

  async #saveInternal(value: unknown, directFile?: DirectSaveIdentityFile, lockHooks?: ProactivePreferencesLockHooks): Promise<IdentitySaved> {
    const { obj, file, expected, expectedPreferencesRevision, summary, commandId } = parseMutationBase(value, "write", directFile);
    if (typeof obj.content !== "string" || !wellFormedUtf8(obj.content)) throw invalid();
    const bytes = Buffer.from(obj.content, "utf8");
    if (bytes.length > LIMIT) throw mkErr(413, "identityTooLarge", "单份文档大小不能超过 64 KiB。");
    const mergedHooks = file === PROACTIVE_PREFERENCES_FILE ? { ...lockHooks, commandId: lockHooks?.commandId ?? (commandId ? `webcmd:${commandId}` : undefined), expectedPreferencesRevision: lockHooks?.expectedPreferencesRevision ?? expectedPreferencesRevision } : undefined;
    return this.#change({ file, expected, content: obj.content, summary, dualSignConfirmed: true }, "save", async () => ({ bytes, exists: true }), mergedHooks);
  }
  async #rollbackInternal(value: unknown, directFile?: DirectSaveIdentityFile, lockHooks?: ProactivePreferencesLockHooks): Promise<IdentitySaved> {
    const { obj, file, expected, expectedPreferencesRevision, summary, commandId } = parseMutationBase(value, "rollback", directFile);
    if (!isValidBackupId(file, obj.backupId)) throw invalid();
    const backupId = obj.backupId;
    const mergedHooks = file === PROACTIVE_PREFERENCES_FILE ? { ...lockHooks, commandId: lockHooks?.commandId ?? (commandId ? `webcmd:${commandId}` : undefined), expectedPreferencesRevision: lockHooks?.expectedPreferencesRevision ?? expectedPreferencesRevision } : undefined;
    return this.#change({ file, expected, backupId, summary, dualSignConfirmed: true }, "rollback", async (root) => {
      try { const { record, bytes } = await this.#loadBackup(root, file, backupId); return { bytes, exists: !record.previouslyMissing }; }
      catch (err) { if (err instanceof InvalidBackup) throw mkErr(400, "invalidIdentityBackup", "所选文档备份无效或已不存在。"); throw err; }
    }, mergedHooks);
  }

  async #change(
    input: IdentityWriteRequest | IdentityRollbackRequest, operation: "save" | "rollback",
    target: (root: Root) => Promise<{ bytes: Buffer; exists: boolean }>,
    lockHooks?: ProactivePreferencesLockHooks,
  ): Promise<IdentitySaved> {
    return this.#safe(async () => {
      const state = this.#state();
      if (input.expected.directoryRevision !== state.directoryRevision) throw conflict();
      const root = await this.#openRoot(state);
      let committed = false;
      try {
        return await serial(root.path, async () => {
          let reconciled: (IdentitySaved & { proactivePreferencesRevision: number; prevSha256?: string | null }) | undefined;
          if (input.file === PROACTIVE_PREFERENCES_FILE) {
            const candTarget = await target(root).catch(() => undefined);
            const candSha = candTarget ? (candTarget.exists ? digest(candTarget.bytes) : null) : undefined;
            reconciled = await this.#reconcilePendingPrefsInLock(root, candSha, lockHooks, input.expected.sha256);
            const expRev = lockHooks?.expectedPreferencesRevision ?? input.expected.preferencesRevision;
            if (reconciled && !lockHooks?.beforeCommitInLock && candSha === reconciled.version.sha256
                && reconciled.prevSha256 !== undefined && input.expected.sha256 === reconciled.prevSha256
                && (expRev === undefined || expRev === reconciled.proactivePreferencesRevision - 1)) {
              const { prevSha256: _prev, ...savedRec } = reconciled;
              return savedRec;
            }
          }
          const floorRev = input.file === PROACTIVE_PREFERENCES_FILE ? ((await this.#readPrefsRevisionFloor?.()) ?? 0) : 0;
          this.#proactivePrefsRevision = Math.max(this.#proactivePrefsRevision, lastActivePrefsByDir.get(root.path)?.revision ?? 0, floorRev);
          if (input.file === PROACTIVE_PREFERENCES_FILE && lockHooks?.beforeCommitInLock) {
            const curSnap = await this.#snapshot(root, input.file), curBackup = await this.#lastBackup(root, input.file);
            const curVer: IdentityVersion = { directoryRevision: state.directoryRevision, sha256: curSnap.sha256, preferencesRevision: this.#proactivePrefsRevision };
            const pre = await lockHooks.beforeCommitInLock({
              currentRevision: this.#proactivePrefsRevision, currentVersion: curVer,
              currentContent: curSnap.exists ? decodeUtf8(curSnap.bytes) : "", exists: curSnap.exists, lastBackupId: curBackup?.backupId ?? null,
            });
            if (pre?.shortCircuit) {
              const scVer: IdentityVersion = { ...pre.shortCircuit.version, preferencesRevision: pre.shortCircuit.proactivePreferencesRevision };
              observedPrefsRevisionByVersion.set(scVer, pre.shortCircuit.proactivePreferencesRevision);
              return { ...pre.shortCircuit, version: scVer };
            }
          }
          if (input.file === PROACTIVE_PREFERENCES_FILE) {
            const expRev = lockHooks?.expectedPreferencesRevision ?? input.expected.preferencesRevision;
            if (this.#proactivePrefsRevision > 0 ? expRev !== this.#proactivePrefsRevision : (expRev !== undefined && expRev !== 0)) throw conflict();
          }
          const old = await this.#checked(root, input.file, input.expected), next = await target(root);
          const metadata = { operation, summary: input.summary, savedAt: new Date().toISOString(), restoredMissing: !next.exists };
          if (old.exists === next.exists && old.bytes.equals(next.bytes)) {
            await this.#checked(root, input.file, input.expected);
            const unchangedVer: IdentityVersion = { directoryRevision: state.directoryRevision, sha256: old.sha256 };
            let unchangedRev: number | undefined;
            if (input.file === PROACTIVE_PREFERENCES_FILE) {
              const committedRev = await lockHooks?.commitInLock?.({
                operation, unchanged: true, nextContent: old.exists ? decodeUtf8(old.bytes) : "",
                nextVersion: unchangedVer, backupId: null, proposedRevision: this.#proactivePrefsRevision, metadata,
              });
              if (committedRev !== undefined) this.syncProactivePreferencesRevisionFloor(committedRev);
              unchangedRev = this.#proactivePrefsRevision;
              unchangedVer.preferencesRevision = unchangedRev;
              observedPrefsRevisionByVersion.set(unchangedVer, unchangedRev);
            }
            return {
              file: input.file, version: unchangedVer, backupId: null, unchanged: true, metadata,
              ...(unchangedRev !== undefined ? { proactivePreferencesRevision: unchangedRev } : {}),
            };
          }
          const backupId = await this.#createBackup(root, input.file, old, input.summary);
          const created: string[] = [], temp = join(root.path, `.${input.file}.${randomUUID()}.tmp`);
          const targetSha256 = next.exists ? digest(next.bytes) : null;
          const proposed = this.#proactivePrefsRevision + 1;
          try {
            if (next.exists) await this.#writeExclusive(temp, next.bytes, created);
            await this.#checked(root, input.file, input.expected);
            this.#assertState(state);
            let pRec: ProactivePreferencesPendingRecord | undefined;
            if (input.file === PROACTIVE_PREFERENCES_FILE) {
              const pTmp = join(root.path, `.proactive-preferences.pending.${randomUUID()}.tmp`), pCreated: string[] = [];
              const expSha = input.expected.sha256;
              const opDig = lockHooks?.opDigest ?? digest(Buffer.from(operation === "rollback" ? `rollback:${(input as IdentityRollbackRequest).backupId}` : `write:${(input as IdentityWriteRequest).content}`, "utf8"));
              const idempKey = lockHooks?.idempotencyKey ?? lockHooks?.commandId ?? `web:${operation}:${state.directoryRevision}:${expSha ?? "null"}:${targetSha256 ?? "null"}:${proposed}:${opDig.slice(0, 24)}`;
              const opId = lockHooks?.operationId ?? `ppop-${digest(Buffer.from(`${idempKey}:${backupId}:${proposed}`, "utf8")).slice(0, 24)}`;
              pRec = {
                operationId: opId, operation, ...(lockHooks?.commandId ? { commandId: lockHooks.commandId } : {}),
                idempotencyKey: idempKey, opDigest: opDig, opSummary: input.summary, expectedSha256: expSha, targetSha256, backupId,
                directoryRevision: state.directoryRevision, preferencesRevision: proposed,
                at: Date.now(), savedAt: metadata.savedAt, restoredMissing: !next.exists,
              };
              try {
                await this.#writeExclusive(pTmp, Buffer.from(JSON.stringify(pRec), "utf8"), pCreated);
                await fs.rename(pTmp, join(root.path, PROACTIVE_PREFERENCES_PENDING_FILE));
              } catch (e) { await this.#cleanup(pCreated); throw e; }
              if (lockHooks?.commitInLock) pendingCommitByDir.set(root.path, lockHooks.commitInLock);
              await this.#syncDir(root.path);
            }
            if (next.exists) { await fs.rename(temp, join(root.path, input.file)); created.length = 0; }
            else await fs.unlink(join(root.path, input.file));
            committed = true;
            await this.#syncDir(root.path);
            const nextVersion: IdentityVersion = { directoryRevision: state.directoryRevision, sha256: targetSha256 };
            let proactivePreferencesRevision: number | undefined;
            if (input.file === PROACTIVE_PREFERENCES_FILE && pRec) {
              const nextText = next.exists ? decodeUtf8(next.bytes) : "";
              let committedRev: number | undefined;
              try {
                committedRev = lockHooks?.commitInLock
                  ? await lockHooks.commitInLock({
                      operationId: pRec.operationId, commandId: pRec.commandId, idempotencyKey: pRec.idempotencyKey, opDigest: pRec.opDigest,
                      expectedSha256: pRec.expectedSha256, operation, unchanged: false, nextContent: nextText, nextVersion, backupId, proposedRevision: proposed, metadata,
                    })
                  : (this.#reconcilePendingPrefs ? await this.#reconcilePendingPrefs({ ...pRec, content: nextText }) : undefined);
                this.#proactivePrefsRevision = committedRev !== undefined ? Math.max(this.#proactivePrefsRevision, committedRev) : Math.max(this.#proactivePrefsRevision, proposed);
                proactivePreferencesRevision = this.#proactivePrefsRevision;
                nextVersion.preferencesRevision = proactivePreferencesRevision;
                observedPrefsRevisionByVersion.set(nextVersion, proactivePreferencesRevision);
                await this.#recordActivePrefs(root.path, operation, proactivePreferencesRevision, nextText, !lockHooks?.commitInLock);
              } catch (commitErr) {
                if (isBusinessRejection(commitErr)) { await this.#restorePrefsBackupInLock(root, backupId); committed = false; }
                throw commitErr;
              }
              await this.#unlinkPending(root);
            }
            this.#onWrite?.();
            try { await this.#pruneBackups(root, [backupId, ...(operation === "rollback" ? [(input as IdentityRollbackRequest).backupId] : [])]); }
            catch { throw mkErr(503, "identityHistoryCleanupFailed", "文档已保存，但历史备份清理未完成，请稍后重试。", true); }
            return { file: input.file, backupId, unchanged: false, metadata, ...(proactivePreferencesRevision !== undefined ? { proactivePreferencesRevision } : {}), version: nextVersion };
          } catch (err) {
            await this.#cleanup(created);
            if (err instanceof IdentityFilesError && err.committed) throw err;
            if (committed) throw mkErr(503, "identityDurabilityFailed", "文档已写入，但目录同步确认异常，请刷新后再操作。", true);
            throw err;
          }
        });
      } finally {
        try { await root.handle.close(); } catch {
          if (committed) throw mkErr(503, "identityDurabilityFailed", "文档已保存，但句柄关闭异常，请刷新后再操作。", true);
          throw unavailable();
        }
      }
    });
  }
}

export function readIdentityContext(directory: string): Array<{ file: IdentityFile; text: string }> {
  if (!directory || !isAbsolute(directory) || directory.includes("\0")) return [];
  let rootFd: number | undefined;
  try {
    const configured = resolve(directory);
    for (const part of ancestorPaths(configured)) {
      const st = lstatSync(part);
      if (st.isSymbolicLink() ? !systemAlias(part) : !st.isDirectory()) return [];
    }
    const root = realpathSync(configured), rootStat = lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
    rootFd = openSync(root, OPEN_DIR);
    if (!sameObject(rootStat, fstatSync(rootFd))) return [];
    const result: Array<{ file: IdentityFile; text: string }> = [];
    for (const file of IDENTITY_FILES) {
      let fd: number | undefined;
      try {
        const filePath = join(root, file), before = lstatSync(filePath);
        if (!before.isFile() || before.isSymbolicLink() || before.size > LIMIT) continue;
        fd = openSync(filePath, OPEN_FILE);
        const opened = fstatSync(fd);
        if (!opened.isFile() || !sameRead(before, opened) || opened.size > LIMIT) continue;
        const buf = Buffer.alloc(LIMIT + 1);
        let len = 0;
        while (len < buf.length) { const n = readSync(fd, buf, len, buf.length - len, len); if (!n) break; len += n; }
        if (len > LIMIT || !sameRead(opened, fstatSync(fd)) || !sameRead(opened, lstatSync(filePath))) continue;
        const text = decodeUtf8(buf.subarray(0, len)).trim();
        if (text && !isUneditedIdentityPlaceholder(file, text)) result.push({ file, text });
      } catch { /* fail closed */ } finally { if (fd !== undefined) closeSync(fd); }
    }
    if (realpathSync(configured) !== root || !sameObject(rootStat, lstatSync(root)) || !sameObject(rootStat, fstatSync(rootFd))) return [];
    return result;
  } catch { return []; } finally { if (rootFd !== undefined) closeSync(rootFd); }
}

export interface ProactivePreferenceCandidate {
  track?: "requested" | "unrequested"; isCritical?: boolean;
  kind?: "morning_brief" | "reminder" | "opportunity" | "decision_revision" | "watch_hit" | string;
  topicId?: string; topicTitle?: string; sourceApp?: string; sender?: string;
  keywords?: readonly string[]; title?: string; summary?: string; nowMs?: number; timezone?: string;
  /** Transient single-card UI ignore/dismiss flags — NEVER treated as a durable unsubscribe (§3.3). */
  dismissedOnce?: boolean; dismissCount?: number;
}
export interface ProactivePreferenceEvaluation {
  allowed: boolean;
  action: "allow" | "defer_quiet_hours" | "suppress_muted_topic" | "suppress_morning_brief" | "suppress_proactive";
  reason?: string; matchedDirective?: string; quietWindow?: { start: string; end: string };
  morningBriefDisabled: boolean; mutedTopics: string[];
}

/** Single-card `dismiss` / `snooze` / `resolve` actions NEVER auto-write `proactive-preferences.md` (§3.3). */
export const shouldPersistProactivePreferenceForCardAction = (action: "dismiss" | "snooze" | "resolve" | "explicit_unsubscribe") =>
  action === "explicit_unsubscribe";

/** Verifies whether a live user message explicitly instructs Kulo to set, update, mute/unsubscribe, or roll back durable proactive preferences (`MF-13`). */
export function hasExplicitProactivePreferenceIntent(rawText: string, _action: "write" | "rollback" = "write"): boolean {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.startsWith('{"type":"kulo.ui.action"') || /^\[KULO_[A-Z0-9_]+\]/.test(trimmed)) return false;
  const clean = trimmed.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ").replace(/(?:^|\n)\s*>[^\n]*/g, " ").trim();
  if (!clean) return false;
  if (/(?:不要|别|不用|无需|禁止|\b(?:do not|don't|never)\b)\s*(?:改|修改|更新|动|调整|写入|回滚|\b(?:change|update|modify|edit|write|touch)\b).{0,12}(?:偏好|免打扰|静默|勿扰|提醒设置|preferences?|quiet\s+hours?|\bdnd\b)/iu.test(clean)) return false;
  return (
    /(?:免打扰|静默时段|静默免打扰|安静时段|勿扰|退订|打扰偏好|提醒偏好|主动提醒偏好|打扰边界)/iu.test(clean)
    || /(?:别(?:再)?|不要(?:再)?|不用(?:再)?|不再|停止|取消|关闭|暂停|恢复|开启|打开|加上|加入|设为|设置|改成|修改|调整|记录|记住|更新).{0,20}(?:主动)?(?:提醒|打扰|通知|推送|早报|晨报|静音|免打扰|静默|偏好)/iu.test(clean)
    || /(?:早报|晨报|主动提醒|提醒偏好|免打扰|静默).{0,16}(?:暂停|关闭|取消|停止|开启|恢复|改成|修改|调整|别发|不要发|去掉|删掉)/iu.test(clean)
    || /(?:\d{1,2}\s*(?:[:：]\d{2}|点|时)).{0,20}(?:别打扰|不要打扰|别提醒|不要提醒|免打扰|静默|勿扰|留到早)/iu.test(clean)
    || /(?:撤销|回滚|回退|还原|恢复).{0,20}(?:刚才|上一版|之前|早报|晨报|偏好|免打扰|静默|提醒|那条)/iu.test(clean)
    || /\b(?:quiet\s+hours?|do\s+not\s+disturb|\bdnd\b|mute(?:d)?\s+topics?|unsubscribe|morning\s+brief(?:ing)?s?|proactive\s+(?:preferences?|reminders?|notifications?|check-?ins?))\b/iu.test(clean)
    || /\b(?:stop|don't|do\s+not|never|disable|pause|turn\s+off|enable|resume|update|change|set|roll\s*back|undo|revert)\b.{0,28}\b(?:remind(?:ing|ers?)?|interrupt(?:ing)?|notif(?:y|ications?)|brief(?:ing)?s?|preferences?|quiet|mute)\b/iu.test(clean)
  );
}

const STOP_TOPIC_WORDS = new Set(["这种", "这类", "这些", "那个", "这个", "以后", "之后", "再也", "所有", "全部", "主动", "提醒", "this", "that", "these", "those", "all", "any", "future", "proactive", "reminders", "reminder"]);
const PROACTIVE_BOILERPLATE_LINES = new Set<string>(
  [KULO_IDENTITY_TEMPLATES[PROACTIVE_PREFERENCES_FILE], KULO_IDENTITY_TEMPLATES_ZH[PROACTIVE_PREFERENCES_FILE]]
    .flatMap((tpl) => tpl.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean)),
);

function cleanMutedTerm(raw: string): string | undefined {
  const c = raw.replace(/^[「『"“'`(\[（【\s]+|[」』"”'`)\]）】\s]+$/g, "")
    .replace(/^(?:关于|有关|针对|for|about|topic)\s*/i, "")
    .replace(/\s*(?:的(?:消息|事情|事项|话题|通知|提醒|邮件)|(?:话题|类消息|相关|事项))$/i, "").trim();
  return [...c].length < 2 || STOP_TOPIC_WORDS.has(c.toLowerCase()) ? undefined : c;
}

function parseQuietWindowFromLine(line: string): { startMin: number; endMin: number; start: string; end: string } | undefined {
  if (!/(?:静默|免打扰|勿扰|别打扰|不要打扰|不要提醒|安静时段|休息|quiet|do\s*not\s*disturb|\bdnd\b|mute\s+hours)/i.test(line)) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = /(?:^|[^\d])([01]?\d|2[0-3]):([0-5]\d)\s*(?:[-~–—至到]|to)\s*(?:(?:次日|第二天|next\s*day)\s*)?([01]?\d|2[0-3]):([0-5]\d)(?:$|[^\d])/i.exec(line);
  if (hhmm) {
    const [sh, sm, eh, em] = [+hhmm[1]!, +hhmm[2]!, +hhmm[3]!, +hhmm[4]!];
    return sh * 60 + sm === eh * 60 + em ? undefined : { startMin: sh * 60 + sm, endMin: eh * 60 + em, start: `${pad(sh)}:${pad(sm)}`, end: `${pad(eh)}:${pad(em)}` };
  }
  const zh = /(晚上|夜间|夜里|下午|凌晨|早上|上午)?\s*(\d{1,2})(?:\s*(?:点|时)(半|[0-5]?\d分?)?)?\s*(?:[-~–—至到]|to)\s*(?:次日|第二天)?\s*(晚上|夜间|夜里|下午|凌晨|早上|上午)?\s*(\d{1,2})\s*(?:点|时)(半|[0-5]?\d分?)?/.exec(line);
  if (!zh) return undefined;
  const toHour = (p: string | undefined, h: number) => h > 23 ? null : p && /(?:晚上|夜间|夜里|下午)/.test(p) && h < 12 ? h + 12 : p && /凌晨/.test(p) && h === 12 ? 0 : h;
  const toMin = (m?: string) => (!m ? 0 : m === "半" ? 30 : Number.parseInt(m, 10) || 0);
  const sh = toHour(zh[1], +zh[2]!), eh = toHour(zh[4], +zh[5]!), sm = toMin(zh[3]), em = toMin(zh[6]);
  return sh === null || eh === null || sh * 60 + sm === eh * 60 + em ? undefined : { startMin: sh * 60 + sm, endMin: eh * 60 + em, start: `${pad(sh)}:${pad(sm)}`, end: `${pad(eh)}:${pad(em)}` };
}

export interface ParsedPreferenceQuietWindow { startMin: number; endMin: number; start: string; end: string; line: string }

function cleanPreferenceDirectiveLines(prefsText: string): string[] {
  return prefsText.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim())
    .filter((l) => Boolean(l && !PROACTIVE_BOILERPLATE_LINES.has(l) && !l.startsWith("#") && !l.startsWith("<!--") && !/^[-*]\s*~~.+~~$/.test(l) && !/^~~.+~~$/.test(l)))
    .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim()).filter(Boolean);
}

export function extractProactivePreferenceQuietWindows(prefsText: string | undefined | null): ParsedPreferenceQuietWindow[] {
  if (!prefsText || isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, prefsText)) return [];
  return cleanPreferenceDirectiveLines(prefsText).flatMap((line) => { const qw = parseQuietWindowFromLine(line); return qw ? [{ ...qw, line }] : []; });
}

function isTimestampInWindow(nowMs: number, startMin: number, endMin: number, timezone?: string): boolean {
  const base: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  let fmt: Intl.DateTimeFormat;
  try { fmt = new Intl.DateTimeFormat("en-GB", { ...base, timeZone: timezone?.trim() || undefined }); } catch { fmt = new Intl.DateTimeFormat("en-GB", base); }
  const parts = fmt.formatToParts(nowMs), cur = +parts.find((p) => p.type === "hour")!.value * 60 + +parts.find((p) => p.type === "minute")!.value;
  return startMin < endMin ? cur >= startMin && cur < endMin : cur >= startMin || cur < endMin;
}

/** Pure plain-language evaluator for `proactive-preferences.md` (§3.3). */
export function evaluateProactivePreferencesText(prefsText: string | undefined | null, candidate: ProactivePreferenceCandidate): ProactivePreferenceEvaluation {
  if (!prefsText || isUneditedIdentityPlaceholder(PROACTIVE_PREFERENCES_FILE, prefsText)) return { allowed: true, action: "allow", morningBriefDisabled: false, mutedTopics: [] };
  let morningBriefDisabled = false, morningLine: string | undefined, globalMuted = false, globalLine: string | undefined;
  const quietWindows: ParsedPreferenceQuietWindow[] = [], mutedEntries: Array<{ term: string; line: string }> = [];
  const addMuted = (raw: string, line: string) => {
    for (const part of raw.split(/[、,，;；/]/)) {
      const c = cleanMutedTerm(part);
      if (c && !mutedEntries.some((e) => e.term.toLowerCase() === c.toLowerCase())) mutedEntries.push({ term: c, line });
    }
  };
  for (const line of cleanPreferenceDirectiveLines(prefsText)) {
    const qw = parseQuietWindowFromLine(line);
    if (qw) quietWindows.push({ ...qw, line });
    if (/(?:关闭|取消|不要|停止|别发|暂停).{0,8}(?:晨报|早报)|(?:晨报|早报).{0,8}(?:关闭|取消|不要|停止|别发|暂停)|(?:disable|turn\s+off|no|skip|stop)\s+(?:the\s+)?morning\s+brief(?:ing)?s?/i.test(line)) {
      morningBriefDisabled = true; morningLine ??= line; continue;
    }
    if (!/(?:关于|有关|针对|[「『"“'])/.test(line)
      && /(?:暂停|关闭|停止|不要|禁止|别)(?:再)?(?:所有|全部|一切)?(?:自发|主动)(?:提醒|打扰|消息|通知)|(?:disable|pause|stop|no)\s+(?:all\s+)?(?:unrequested|proactive)\s+(?:reminders?|notifications?|check-?ins?)/i.test(line)) {
      globalMuted = true; globalLine ??= line; continue;
    }
    const listHdr = /^(?:免打扰(?:话题|主题|关键词|来源)?|退订(?:话题|主题)?|不再(?:自发|主动)?提醒|muted?\s+topics?|unsubscribed?(?:\s+topics?)?)\s*[:：]\s*(.+)$/i.exec(line);
    if (listHdr) { addMuted(listHdr[1]!, line); continue; }
    if (/(?:别(?:再)?(?:自发|主动)?提醒|不要(?:再)?(?:自发|主动)?提醒|不再(?:自发|主动)?提醒|免打扰|退订|别推|勿扰|mute|unsubscribe|don't\s+remind|do\s+not\s+remind|stop\s+reminding|no\s+reminders?)/i.test(line)) {
      let matchedQuoted = false;
      for (const qm of line.matchAll(/[「『"“']([^」』"”'\n]{2,48})[」』"”']/g)) {
        addMuted(qm[1]!, line);
        matchedQuoted = true;
      }
      if (matchedQuoted) continue;
      const zhAbout = /(?:关于|有关|针对)\s*([^，,。；;\n]{2,36}?)\s*(?:的(?:消息|事情|事项|话题|通知|提醒|邮件))?\s*(?:以后|之后)?(?:就)?(?:别(?:再)?(?:自发|主动)?提醒|不要(?:再)?(?:自发|主动)?提醒|不再(?:自发|主动)?提醒|免打扰|退订|别推|勿扰)/.exec(line);
      if (zhAbout) { addMuted(zhAbout[1]!, line); continue; }
      const zhVerbFirst = /(?:别(?:再)?(?:自发|主动)?提醒|不要(?:再)?(?:自发|主动)?提醒|不再(?:自发|主动)?提醒|退订|免打扰)\s*(?:我)?(?:关于|有关)?\s*([^，,。；;\n]{2,36})/.exec(line);
      if (zhVerbFirst) { addMuted(zhVerbFirst[1]!, line); continue; }
      const zhSuffix = /^([^，,。；;:\n]{2,28}?)\s*(?:以后|之后)?(?:就)?(?:别(?:再)?(?:自发|主动)?提醒(?:我)?(?:了)?|不要(?:再)?(?:自发|主动)?提醒(?:我)?(?:了)?|不再(?:自发|主动)?提醒|免打扰|退订)/.exec(line);
      if (zhSuffix && !qw) { addMuted(zhSuffix[1]!, line); continue; }
      const enMatch = /(?:mute|unsubscribe(?:\s+from)?|stop\s+reminding(?:\s+me)?\s+about|do\s+not\s+remind(?:\s+me)?\s+about|don't\s+remind(?:\s+me)?\s+about|no\s+reminders?\s+(?:for|about))\s+(?:topic\s+)?([^.,;\n]{2,48})/i.exec(line);
      if (enMatch) addMuted(enMatch[1]!, line);
    }
  }

  const mutedTopics = mutedEntries.map((e) => e.term);
  if (candidate.isCritical) return { allowed: true, action: "allow", morningBriefDisabled, mutedTopics };
  if (typeof candidate.nowMs === "number" && Number.isFinite(candidate.nowMs)) {
    for (const w of quietWindows) if (isTimestampInWindow(candidate.nowMs, w.startMin, w.endMin, candidate.timezone)) {
      return { allowed: false, action: "defer_quiet_hours", reason: "proactive_preferences_quiet_hours", matchedDirective: w.line, quietWindow: { start: w.start, end: w.end }, morningBriefDisabled, mutedTopics };
    }
  }
  if (candidate.track !== "requested") {
    if (morningBriefDisabled && candidate.kind === "morning_brief") return { allowed: false, action: "suppress_morning_brief", reason: "morning_brief_disabled", matchedDirective: morningLine, morningBriefDisabled, mutedTopics };
    if (globalMuted) return { allowed: false, action: "suppress_proactive", reason: "proactive_globally_muted", matchedDirective: globalLine, morningBriefDisabled, mutedTopics };
    const haystacks = [candidate.topicId, candidate.topicTitle, candidate.sourceApp, candidate.sender, candidate.title, candidate.summary, ...(candidate.keywords ?? [])]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.toLowerCase());
    for (const entry of mutedEntries) if (haystacks.some((h) => h.includes(entry.term.toLowerCase()))) {
      return { allowed: false, action: "suppress_muted_topic", reason: `muted_topic:${entry.term}`, matchedDirective: entry.line, morningBriefDisabled, mutedTopics };
    }
  }
  return { allowed: true, action: "allow", morningBriefDisabled, mutedTopics };
}
