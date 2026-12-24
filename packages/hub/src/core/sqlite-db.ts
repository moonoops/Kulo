import fs from "node:fs";
import path from "node:path";
import { type DatabaseSync, backup as sqliteBackup, type StatementSync } from "node:sqlite";
import { backupDatabase, isProtectedDatabase, openDatabase } from "./protected-sqlite.js";

export type SqliteTransactionMode = "IMMEDIATE" | "DEFERRED" | "EXCLUSIVE";
export interface SqliteQuickCheckResult { ok: boolean; messages: string[] }

export interface SqliteDbOptions {
  filePath: string;
  busyTimeoutMs?: number; wal?: boolean; foreignKeys?: boolean;
  synchronous?: "OFF" | "NORMAL" | "FULL" | "EXTRA";
  secureDelete?: boolean; mode?: number; dirMode?: number;
  rejectSymlink?: boolean; readOnly?: boolean;
  extraPragmas?: readonly string[];
  onOpen?: (db: DatabaseSync) => void;
}

export function runSqliteTransaction<T>(
  db: DatabaseSync,
  fn: (db: DatabaseSync) => T,
  mode: SqliteTransactionMode = "IMMEDIATE",
): T {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function checkSqliteQuick(db: DatabaseSync): SqliteQuickCheckResult {
  const rows = db.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
  const messages = rows.map((r) => Object.values(r)[0]).filter((v): v is string => typeof v === "string");
  return { ok: messages.length === 1 && messages[0]!.toLowerCase() === "ok", messages };
}

export class SqliteDb {
  readonly filePath: string;
  readonly #opts: SqliteDbOptions;
  #db: DatabaseSync | null = null;

  constructor(options: SqliteDbOptions) {
    this.filePath = options.filePath;
    this.#opts = options;
  }

  get isOpen(): boolean { return this.#db !== null; }
  get db(): DatabaseSync { return this.open(); }

  open(): DatabaseSync {
    if (this.#db) return this.#db;
    const isMemory = this.filePath === ":memory:";
    const readOnly = this.#opts.readOnly === true;
    if (!isMemory) {
      if (!readOnly) fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: this.#opts.dirMode ?? 0o700 });
      const stat = fs.lstatSync(this.filePath, { throwIfNoEntry: false });
      if (stat) {
        if (this.#opts.rejectSymlink !== false && (stat.isSymbolicLink() || !stat.isFile())) {
          throw new Error(`SQLite database path must be a regular file: ${this.filePath}`);
        }
      } else if (!readOnly) fs.closeSync(fs.openSync(this.filePath, "wx", this.#opts.mode ?? 0o600));
    }
    const db = openDatabase(this.filePath, { readOnly });
    try {
      const pragmas = [`PRAGMA busy_timeout = ${this.#opts.busyTimeoutMs ?? 5000}`];
      if (!readOnly && !isMemory && this.#opts.wal !== false) pragmas.push("PRAGMA journal_mode = WAL");
      if (!readOnly) {
        pragmas.push(`PRAGMA synchronous = ${this.#opts.synchronous ?? "NORMAL"}`);
        if (this.#opts.secureDelete) pragmas.push("PRAGMA secure_delete = ON");
      }
      if (this.#opts.foreignKeys !== false) pragmas.push("PRAGMA foreign_keys = ON");
      if (this.#opts.extraPragmas?.length) pragmas.push(...this.#opts.extraPragmas);
      db.exec(`${pragmas.join("; ")};`);
      this.#opts.onOpen?.(db);
    } catch (error) {
      try { db.close(); } catch { /* best-effort */ }
      throw error;
    }
    return (this.#db = db);
  }

  close(): void { if (this.#db) { const db = this.#db; this.#db = null; db.close(); } }
  exec(sql: string): void { this.open().exec(sql); }
  prepare(sql: string): StatementSync { return this.open().prepare(sql); }
  quickCheck(): SqliteQuickCheckResult { return checkSqliteQuick(this.open()); }
  transaction<T>(fn: (db: DatabaseSync) => T, mode: SqliteTransactionMode = "IMMEDIATE"): T {
    return runSqliteTransaction(this.open(), fn, mode);
  }
  getUserVersion(): number {
    const row = this.open().prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    return Number(row?.user_version ?? 0);
  }
  setUserVersion(version: number): void {
    if (!Number.isSafeInteger(version) || version < 0) throw new RangeError(`Invalid user_version: ${version}`);
    this.open().exec(`PRAGMA user_version = ${version};`);
  }
  async backupTo(destPath: string, options?: { rate?: number }): Promise<void> {
    if (isProtectedDatabase(this.filePath)) return backupDatabase(this.filePath, destPath);
    await (options ? sqliteBackup(this.open(), destPath, options) : sqliteBackup(this.open(), destPath));
  }
}
