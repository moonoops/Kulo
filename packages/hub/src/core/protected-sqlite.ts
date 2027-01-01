import Cipher from "better-sqlite3-multiple-ciphers";
import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

// Limit each key to an explicitly owned directory. In particular, never inherit
// the primary's key in a staged restore, mounted workspace or standby replica.
const keys = new Map<string, { data: Buffer; lifetime: AbortController }>();
export const HUB_DATABASES: readonly string[] = [
  "kulo.sqlite", "memory.sqlite", "assistant.sqlite", "health.sqlite", "authorized-history.sqlite", "conversation-history.sqlite",
];
const sidecars = ["-wal", "-shm", "-journal"];
// Discard on replacement. Never migrate, back up or replicate these databases.
export const HUB_EPHEMERAL_DATABASES = ["tool-archive.sqlite"] as const;
export const HUB_EPHEMERAL_FILES = HUB_EPHEMERAL_DATABASES.flatMap(name => [name, ...sidecars.map(s => name + s)]);
const plainHeader = Buffer.from("SQLite format 3\0");
const isEphemeral = (file: string) => HUB_EPHEMERAL_DATABASES.some(name => path.basename(file) === name);

export function ephemeralDatabaseLifetime(stateDir: string): AbortSignal | undefined {
  return keys.get(path.resolve(stateDir))?.lifetime.signal;
}

export function clearEphemeralDatabases(stateDir: string) {
  const owner = keys.get(path.resolve(stateDir));
  if (owner) {
    owner.lifetime.abort();
    owner.lifetime = new AbortController();
  }
  for (const name of HUB_EPHEMERAL_FILES) fs.rmSync(path.join(stateDir, name), { force: true });
}

export function registerDataKey(stateDir: string, key: Buffer): () => void {
  const dir = path.resolve(stateDir);
  if (key.length !== 32 || keys.has(dir)) throw new Error("Invalid or duplicate database key registration.");
  const owned = { data: Buffer.from(key), lifetime: new AbortController() };
  keys.set(dir, owned);
  return () => {
    if (keys.get(dir) === owned) keys.delete(dir);
    owned.data.fill(0);
    owned.lifetime.abort();
  };
}

/** A disposable copy for transport to an authenticated standby. */
export function copyDataKey(stateDir: string): Buffer | undefined {
  const key = keys.get(path.resolve(stateDir))?.data;
  return key && Buffer.from(key);
}

function keyFor(file: string) {
  if (file === ":memory:") return;
  const dir = path.dirname(path.resolve(file));
  if (isEphemeral(file)) return keys.get(dir)?.data;
  return keys.get(dir)?.data ?? (path.basename(dir) === "backups" ? keys.get(path.dirname(dir))?.data : undefined);
}

export function isProtectedDatabase(file: string): boolean {
  return !!keyFor(file);
}

function regular(file: string) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1)) throw new Error("Unsafe database path.");
  return st;
}

function checkPaths(file: string) {
  for (const suffix of sidecars) regular(file + suffix);
  return regular(file);
}

function setKey(db: Cipher.Database, key: Buffer, migrate = false) {
  if (key.length !== 32) throw new Error("Invalid database key.");
  // SQLite3 Multiple Ciphers accepts a binary SQLCipher key. Do not interpolate
  // key material into a PRAGMA, a URI, a statement log or an error message.
  db.pragma("cipher='sqlcipher'");
  if (db.pragma("cipher", { simple: true }) !== "sqlcipher") throw new Error("SQLCipher unavailable.");
  db.pragma("temp_store=MEMORY");
  db.pragma("encrypt_temp_db=ON");
  const raw = Buffer.concat([Buffer.from("raw:"), key]);
  try {
    if ((migrate ? db.rekey(raw) : db.key(raw)) !== 0) throw new Error("Could not apply database key.");
  } finally { raw.fill(0); }
  // sqlite3_key alone cannot attest the key. Force an authenticated page read.
  db.prepare("SELECT count(*) FROM sqlite_schema").get();
}

function openCipher(file: string, key: Buffer, readOnly: boolean): Cipher.Database {
  const st = checkPaths(file);
  if (!st && !readOnly) fs.closeSync(fs.openSync(file, "wx", 0o600));
  const db = new Cipher(path.resolve(file), { readonly: readOnly, fileMustExist: true });
  try {
    setKey(db, key);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openDatabase(file: string, options: { readOnly?: boolean; immutable?: boolean } = {}): DatabaseSync {
  const key = keyFor(file);
  if (!key) {
    if (isEphemeral(file)) throw new Error("Protected database key required.");
    const name = options.immutable ? `${pathToFileURL(file).href}?immutable=1` : file;
    return new DatabaseSync(name, { readOnly: options.readOnly ?? false });
  }
  const db = openCipher(file, key, !!options.readOnly);
  // Chord's NodeSqliteDatabase and Hub stores use the synchronous SQLite
  // subset below. Keep differences between the two native APIs at this edge.
  return {
    get isOpen() { return db.open; },
    get isTransaction() { return db.inTransaction; },
    close() { db.close(); },
    exec(sql: string) { db.exec(sql); },
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return Object.assign(stmt, { setReadBigInts(enabled: boolean) { stmt.safeIntegers(enabled); } });
    },
  } as unknown as DatabaseSync;
}

export function verifyDatabase(file: string, key: Buffer): void {
  if (!regular(file)?.size) throw new Error("Empty or missing encrypted database.");
  const db = openCipher(file, key, true);
  try {
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Database integrity check failed.");
  } finally { db.close(); }
}

/** Check a still-locked installation before publishing a new system binding.
 * Legacy plaintext databases are migrated only after unlock. */
export function assertDatabaseKey(file: string, key: Buffer): void {
  if (!regular(file)?.size || isPlainDatabase(file)) return;
  const db = openCipher(file, key, true);
  db.close();
}

/** Consistent snapshot including committed WAL frames. The SQLite3MC online
 * backup API opens an unkeyed target. VACUUM INTO inherits the source codec. */
export async function backupDatabase(source: string, target: string): Promise<void> {
  if (isEphemeral(source)) throw new Error("Cannot back up ephemeral databases.");
  const key = keyFor(source);
  if (!key) {
    const db = new DatabaseSync(source, { readOnly: true });
    try { await backup(db, target); } finally { db.close(); }
    return;
  }
  if (path.resolve(source) === path.resolve(target) || regular(target)?.size ||
    sidecars.some((s) => regular(target + s))) throw new Error("Database backup requires an empty destination.");
  if (!regular(target)) fs.closeSync(fs.openSync(target, "wx", 0o600));
  const reader = openCipher(source, key, true);
  try {
    reader.prepare("VACUUM INTO ?").run(path.resolve(target));
    verifyDatabase(target, key);
  } finally { reader.close(); }
}

export function isPlainDatabase(file: string) {
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(plainHeader.length);
    return fs.readSync(fd, header) === header.length && header.equals(plainHeader);
  } finally { fs.closeSync(fd); }
}

/** Read the pre-migration source under the Hub owner lock. The key may
 * already be registered while the old installation is still plaintext.
 * SQLite must see committed WAL frames, so an immutable reader is unsafe. */
export function openStateForVersionCheck(dir: string, beforeUnlock: boolean): DatabaseSync | "locked" | undefined {
  const file = path.join(dir, "kulo.sqlite");
  if (!checkPaths(file)?.size) return;
  if (isPlainDatabase(file)) return new DatabaseSync(file, { readOnly: true });
  return beforeUnlock ? "locked" : openDatabase(file, { readOnly: true });
}

async function migrateOne(file: string, key: Buffer) {
  const temp = file + ".encrypting";
  // A process interrupted before the atomic rename leaves the original
  // authoritative. Only remove this owned scratch file under the Hub lock.
  const removeScratch = () => {
    for (const suffix of ["", ...sidecars]) if (regular(temp + suffix)) fs.unlinkSync(temp + suffix);
  };
  if (!checkPaths(file)?.size) return;
  removeScratch();
  if (!isPlainDatabase(file)) return;
  const src = new DatabaseSync(file);
  try {
    // Leaving WAL checkpoints committed frames and fails if another process
    // still owns the database. Never copy just the main file of a live WAL.
    src.exec("PRAGMA busy_timeout=5000");
    if (src.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") {
      throw new Error("Cannot checkpoint database for encryption.");
    }
    // Exclusive locking mode retains ownership until close. Use SQLite's own
    // backup API so a second file descriptor cannot drop its POSIX locks.
    src.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    if (src.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Invalid legacy database.");
    src.exec("COMMIT");
    fs.closeSync(fs.openSync(temp, "wx", 0o600));
    await backup(src, temp);
    const copy = new Cipher(temp, { fileMustExist: true });
    try {
      copy.pragma("journal_mode=MEMORY");
      setKey(copy, key, true);
    } finally { copy.close(); }
    verifyDatabase(temp, key);
    const fd = fs.openSync(temp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    src.close();
    fs.renameSync(temp, file);
  } finally {
    if (src.isOpen) src.close();
    removeScratch();
  }
}

/** Called under the Hub state-owner lock, before redaction or store startup.
 * Each verified rename is independently retryable after interruption. */
export async function migrateLegacyDatabases(stateDir: string): Promise<void> {
  const key = keys.get(path.resolve(stateDir))?.data;
  if (!key) return;
  for (const name of HUB_DATABASES) await migrateOne(path.join(stateDir, name), key);
  const dir = path.join(stateDir, "backups");
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw new Error("Invalid migration backup directory.");
  for (const name of fs.readdirSync(dir)) {
    if (/^kulo-[a-zA-Z0-9_.-]+\.sqlite$/.test(name) || /^kulo-before-state-v[234]\.sqlite\.[a-f0-9-]{36}\.tmp$/.test(name)) {
      await migrateOne(path.join(dir, name), key);
    }
  }
}
