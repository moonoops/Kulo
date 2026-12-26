import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { redactDeviceInvitationText, redactSensitiveText } from "@kulo/protocol";
import { sleepChanges, trimBank, unpackSleep, type SleepPermit } from "./builtin-memory-sleep.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import { SqliteDb, type SqliteDbOptions } from "./core/sqlite-db.js";
import { isRecord } from "./core/validation.js";

export const SCRUB_WATERMARK_FILE = ".scrub-watermark.json";
export const BUILTIN_MEMORY_REDACTION_PENDING_FILE = "memory.sqlite.redaction-pending";
export interface ScrubWatermarkOptions { secretsDigest: string }
export interface ScrubWatermarkVaultLike {
  ready?(): Promise<{ available: boolean }>;
  entries?(): Promise<Array<{ ref: string; fields: Record<string, string> }>>;
}
interface FileWatermark { ino: string; size: string; mtimeNs: string; secretsDigest: string }
export interface ScrubWatermarkDocument { version: 1; files: Record<string, FileWatermark> }
export type SqliteRevisionRow = { seq: number; kind: string; version: number; content: string };

const SIDECARS = [".redaction-pending", "-wal", "-shm", "-journal"] as const;
const hasSidecars = (file: string): boolean => SIDECARS.some((s) => fs.existsSync(`${file}${s}`));
const fileKey = (dir: string, file: string): string => path.relative(path.resolve(dir), path.resolve(file)).replace(/\\/g, "/");
const feed = (h: ReturnType<typeof createHash>, s: string): void => void h.update(`${Buffer.byteLength(s, "utf8")}:`).update(s, "utf8").update("\0");
const rmBestEffort = (p: string): void => {
  try {
    fs.rmSync(p, { force: true });
  } catch { /* best-effort */ }
};

export const isMissingOrEmptyFile = (file: string): boolean => !fs.existsSync(file) || fs.statSync(file).size === 0;
export const sqliteTableExists = (db: DatabaseSync, name: string): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
export const readDocRevisionsStmt = (db: DatabaseSync) =>
  db.prepare("SELECT seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq");
export const checkpointSqliteTruncate = (db: DatabaseSync): void => {
  if ((db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy !== 0) throw new Error("Conversation storage is in use");
};

export async function withCheckedSqliteDb<T>(
  filePath: string, label: string, opts: Partial<SqliteDbOptions>,
  fn: (sqlite: SqliteDb, db: DatabaseSync) => Promise<T> | T,
): Promise<T> {
  const sqlite = new SqliteDb({ filePath, wal: false, foreignKeys: false, ...opts });
  try {
    const db = sqlite.open();
    if (!sqlite.quickCheck().ok) throw new Error(`${label} integrity check failed`);
    return await fn(sqlite, db);
  } finally { sqlite.close(); }
}

export async function replaySqliteDocRevisions(
  stmt: ReturnType<DatabaseSync["prepare"]>, id: number,
  visit: (val: unknown, rev: SqliteRevisionRow, parsed: unknown) => Promise<{ nextVal?: unknown } | void> | { nextVal?: unknown } | void,
): Promise<void> {
  let val: unknown;
  let ver: number | undefined;
  for (const rev of stmt.iterate(id) as Iterable<SqliteRevisionRow>) {
    const parsed: unknown = JSON.parse(rev.content);
    if (rev.kind === "base") val = parsed;
    else if (rev.kind === "delta" && val !== undefined && ver === rev.version && Array.isArray(parsed)) val = applyImmutable(val, parsed as Op[]);
    else throw new Error("Invalid conversation document revision");
    ver = rev.version;
    const res = await visit(val, rev, parsed);
    if (res && "nextVal" in res) val = res.nextVal;
  }
}

export async function computeScrubSecretsDigest(knownSecrets: Iterable<string>, vault?: ScrubWatermarkVaultLike): Promise<string | undefined> {
  const hash = createHash("sha256").update("kulo-scrub-v1\0");
  const sorted = [...new Set(knownSecrets)].sort();
  feed(hash, `known:${sorted.length}`);
  for (const s of sorted) feed(hash, s);
  if (vault) {
    try {
      if (vault.ready && !(await vault.ready()).available) return undefined;
      if (vault.entries) {
        const entries = (await vault.entries()).slice().sort((a, b) => a.ref.localeCompare(b.ref));
        feed(hash, `vault:${entries.length}`);
        for (const entry of entries) {
          feed(hash, entry.ref);
          const keys = Object.keys(entry.fields).sort();
          feed(hash, `fields:${keys.length}`);
          for (const k of keys) {
            feed(hash, k);
            feed(hash, entry.fields[k] ?? "");
          }
        }
      }
    } catch { return undefined; }
  }
  return hash.digest("hex");
}

export function readScrubWatermark(stateDir: string): ScrubWatermarkDocument {
  const parsed = readJsonFile<Partial<ScrubWatermarkDocument> | undefined>(
    path.join(stateDir, SCRUB_WATERMARK_FILE), { noFollow: true, onCorrupt: () => undefined },
  );
  return parsed?.version === 1 && isRecord(parsed.files) ? { version: 1, files: { ...parsed.files } } : { version: 1, files: {} };
}

export function checkScrubWatermarkFile(
  stateDir: string, filename: string, doc: ScrubWatermarkDocument, secretsDigest: string,
): "skip" | "clean" | "dirty" {
  const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "skip";
  if (!stat.isFile()) throw new Error("Conversation storage must be a regular file");
  if (stat.size === 0n) return "skip";
  if (hasSidecars(filename)) return "dirty";
  const e = doc.files[fileKey(stateDir, filename)];
  return e && e.secretsDigest === secretsDigest && e.ino === String(stat.ino)
    && e.size === String(stat.size) && e.mtimeNs === String(stat.mtimeNs) ? "clean" : "dirty";
}

export function recordScrubWatermark(stateDir: string, filenames: readonly string[], secretsDigest: string): void {
  const target = path.join(stateDir, SCRUB_WATERMARK_FILE);
  try {
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) return;
    const doc = readScrubWatermark(stateDir);
    for (const filename of filenames) {
      const key = fileKey(stateDir, filename);
      const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
      if (stat && stat.isFile() && stat.size > 0n && !hasSidecars(filename)) {
        doc.files[key] = { ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs), secretsDigest };
      } else {
        delete doc.files[key];
      }
    }
    writeJsonFileAtomic(target, doc, { mode: 0o600, fsync: false });
  } catch { /* pure startup optimization */ }
}

export async function scrubBuiltinMemorySecrets(
  stateDir: string, redact: (text: string) => string,
  options: { isKnownSecret?: (text: string) => boolean; watermark?: ScrubWatermarkOptions; permit?: SleepPermit } = {},
): Promise<{ deletedRows: number }> {
  const dbPath = path.join(stateDir, "memory.sqlite");
  const markerPath = path.join(stateDir, BUILTIN_MEMORY_REDACTION_PENDING_FILE);
  const hadMarker = fs.existsSync(markerPath);
  const digest = options.watermark?.secretsDigest;
  const wmStatus = digest && !hadMarker ? checkScrubWatermarkFile(stateDir, dbPath, readScrubWatermark(stateDir), digest) : undefined;
  if (wmStatus === "clean") return { deletedRows: 0 };
  if (wmStatus === "skip" || isMissingOrEmptyFile(dbPath)) {
    rmBestEffort(markerPath);
    return { deletedRows: 0 };
  }
  const deletedRows = await withCheckedSqliteDb(dbPath, "Built-in memory storage", { busyTimeoutMs: 5000, secureDelete: true }, (sqlite, db) => {
    if (!sqliteTableExists(db, "memories")) return 0;
    const hasFts = sqliteTableExists(db, "memories_fts");
    if (hasFts) {
      try {
        sqlite.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('secure-delete', 1);");
      } catch { /* optional fts5 pragma */ }
    }
    const matchedIds: string[] = [];
    for (const row of db.prepare("SELECT id, content FROM memories").iterate() as Iterable<{ id: string; content: string }>) {
      const text = String(row.content ?? "");
      if (redact(text) !== text || redactSensitiveText(text) !== text || redactDeviceInvitationText(text) !== text || Boolean(options.isKnownSecret?.(text))) {
        matchedIds.push(String(row.id));
      }
    }
    const needsCompact = matchedIds.length > 0 || hadMarker;
    if (needsCompact && !hadMarker) fs.writeFileSync(markerPath, `${Date.now()}\n`, { mode: 0o600 });
    const deleted = matchedIds.length > 0 || (hasFts && hadMarker) ? sqlite.transaction((txDb) => {
      if (matchedIds.length && sqliteTableExists(db, "memory_sleep_lineage")) {
        const change = sleepChanges();
        unpackSleep(txDb, matchedIds, change, Date.now(), options.permit ?? (() => false), true);
        if (change.restoredIds.length) for (const bank of ["private", "shared"] as const) trimBank(txDb, bank, change);
        return change.removedIds.length;
      }
      if (matchedIds.length) {
        const del = txDb.prepare("DELETE FROM memories WHERE id = ?");
        const delFts = hasFts ? txDb.prepare("DELETE FROM memories_fts WHERE memory_id = ?") : null;
        for (const id of matchedIds) {
          del.run(id);
          delFts?.run(id);
        }
      }
      if (hasFts) txDb.exec("DELETE FROM memories_fts WHERE memory_id NOT IN (SELECT id FROM memories)");
      return matchedIds.length;
    }, "IMMEDIATE") : 0;
    if (needsCompact) {
      sqlite.exec("VACUUM;");
      sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    return deleted;
  });
  rmBestEffort(markerPath);
  if (digest) recordScrubWatermark(stateDir, [dbPath], digest);
  return { deletedRows };
}
