import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readStateMarker } from "@kulo/recovery";
import { backupDatabase, migrateLegacyDatabases, openDatabase, openStateForVersionCheck } from "./core/protected-sqlite.js";
import { KEY_RECORD } from "./data-key.js";
import { errCode, kset } from "./capability-helpers.js";
import { KULO_STATE_VERSION as VER } from "./state.js";

type VerDoc = { version: number; preparedAt: number; backupFile?: string };
const BAK = `backups/kulo-before-state-v${VER}.sqlite`;
const WIN_RETRY = kset("EPERM EBUSY EACCES");
const mkDb = (f: string) => openDatabase(f, { readOnly: true });
function renW(tmp: string, dst: string) {
  const max = process.platform === "win32" ? 5 : 1;
  for (let i = 1; i <= max; i++) {
    try { return fs.renameSync(tmp, dst); } catch (e) {
      if (i >= max || !WIN_RETRY.has(errCode(e))) throw e;
      const end = Date.now() + 20 * i;
      while (Date.now() < end) {}
    }
  }
}
async function wrW(dst: string, write: (tmp: string) => void | Promise<void>) {
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
  const tmp = `${dst}.${randomUUID()}.tmp`;
  try {
    await write(tmp);
    renW(tmp, dst);
  } finally { fs.rmSync(tmp, { force: true }); }
}
function chkDb(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='documents'").get()) return 0;
  const sql = "SELECT MAX(r.version) AS version FROM document_revisions r JOIN documents d ON d.id=r.document_id WHERE d.kind IN (?, ?)";
  const ver = (db.prepare(sql).get("kulo.state", JSON.stringify("kulo.state")) as { version: number | null }).version ?? 0;
  if (!Number.isSafeInteger(ver) || ver < 0) throw new Error("Invalid Kulo state document version");
  if (ver > VER) throw new Error(`Kulo state document has newer version ${ver} than ${VER}`);
  return ver;
}
function chkBak(f: string) {
  const db = mkDb(f);
  try {
    if ((db.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check !== "ok") throw new Error("Kulo state migration backup failed its integrity check");
    chkDb(db);
  } finally { db.close(); }
}

export async function prepareStateStorage(dir: string, options: { preflight?: boolean } = {}) {
  const mp = path.join(dir, "state-version.json");
  const dp = path.join(dir, "kulo.sqlite");
  const result = readStateMarker(dir, VER);
  if (result.kind === "invalid") throw new Error("Invalid Kulo state storage version marker");
  if (result.kind === "newer") throw new Error(`Kulo state storage has newer version ${result.version} than ${VER}`);
  const marker = result.kind === "present" ? result.marker : undefined;
  // The desktop updater runs before unlock. Validate the version marker but
  // defer protected pages to the Hub's single-owner, authenticated startup.
  if (options.preflight && fs.existsSync(path.join(dir, KEY_RECORD))) return;
  const src = openStateForVersionCheck(dir, !!options.preflight);
  if (src === "locked") return;
  // A stale outer marker cannot authorize converting the main store, its
  // sibling databases or previous backups. Check the actual document first.
  let dbVer: number;
  try { dbVer = src ? chkDb(src) : 0; }
  finally { src?.close(); }
  await migrateLegacyDatabases(dir);
  if (marker?.version === VER && (!src || marker.backupFile || dbVer >= VER)) return;
  const backupFile = src ? BAK : undefined;
  if (backupFile) {
    const bp = path.join(dir, backupFile);
    if (fs.existsSync(bp)) chkBak(bp);
    else await wrW(bp, async (tmp) => {
      fs.writeFileSync(tmp, "", { flag: "wx", mode: 0o600 });
      await backupDatabase(dp, tmp);
      chkBak(tmp);
    });
  }
  const payload: VerDoc = { version: VER, preparedAt: Date.now(), ...(backupFile ? { backupFile } : {}) };
  await wrW(mp, (tmp) => fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx", mode: 0o600 }));
}
