import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DBS, TREES } from "./data-archive.js";
import { clearEphemeralDatabases } from "./core/protected-sqlite.js";
import { KEY_RECORD } from "./data-key.js";
import { assertPrivateVaultDir, writePrivateVaultFile } from "./connection-vault-errors.js";

const names = [
  ...DBS.flatMap(name => [name, name + "-wal", name + "-shm", name + "-journal"]),
  ...TREES, "backups", "state-version.json", KEY_RECORD, ".secure/restore-id",
];
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const remove = (file: string) => fs.rmSync(file, { force: true, recursive: true });
function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function move(src: string, dest: string) {
  fs.renameSync(src, dest);
  syncDirectory(path.dirname(dest));
  syncDirectory(path.dirname(src));
}

// Only the state owner mutates these paths. No path from an archive or a journal
// is ever used as a rename destination.
export class DataSwap {
  readonly secure: string;
  readonly root: string;
  readonly journal: string;
  constructor(readonly dir: string) {
    this.secure = path.join(dir, ".secure");
    assertPrivateVaultDir(this.secure, true);
    this.root = path.join(this.secure, "data-swap");
    this.journal = path.join(this.root, "in-progress.json");
  }
  scratch() {
    return fs.mkdtempSync(path.join(this.secure, "transfer-"));
  }
  clearScratch(keep?: string) {
    for (const file of fs.readdirSync(this.secure)) {
      if (/^transfer-[A-Za-z0-9]{6}$/.test(file) && path.join(this.secure, file) !== keep) remove(path.join(this.secure, file));
    }
  }
  receipt() {
    const name = path.join(this.secure, "restore-id");
    return exists(name) ? fs.readFileSync(name, "utf8") : undefined;
  }
  rollback() {
    if (!exists(this.root)) return;
    assertPrivateVaultDir(this.root, true);
    if (exists(this.journal)) {
      const had: unknown = JSON.parse(fs.readFileSync(this.journal, "utf8"));
      if (!Array.isArray(had) || !had.every(n => names.includes(n))) throw new Error("无法校验恢复日志，已保留原数据。");
      clearEphemeralDatabases(this.dir);
      for (const name of names) {
        const original = path.join(this.root, "old", name), live = path.join(this.dir, name);
        if (exists(original)) {
          remove(live);
          move(original, live);
        } else if (!had.includes(name)) remove(live);
      }
      syncDirectory(this.dir);
      syncDirectory(this.secure);
    }
    this.finish();
  }
  install(stage?: string, ticket = randomUUID() as string) {
    clearEphemeralDatabases(this.dir);
    fs.mkdirSync(this.root, { mode: 0o700 });
    const old = path.join(this.root, "old");
    assertPrivateVaultDir(path.join(old, ".secure"), true);
    const had = names.filter(name => exists(path.join(this.dir, name)));
    writePrivateVaultFile(this.journal, JSON.stringify(had));
    syncDirectory(this.root);
    syncDirectory(this.secure);
    try {
      for (const name of had) move(path.join(this.dir, name), path.join(old, name));
      if (stage) {
        for (const name of [...DBS, ...TREES, KEY_RECORD]) {
          const candidate = path.join(stage, "new", name);
          if (exists(candidate)) move(candidate, path.join(this.dir, name));
        }
      }
      writePrivateVaultFile(path.join(this.secure, "restore-id"), ticket);
      syncDirectory(this.secure);
    } catch (error) {
      this.rollback();
      throw error;
    }
  }
  finish() {
    // Removing the marker commits the replacement. Cleanup after this point
    // can be resumed at next startup without ever rolling back committed data.
    if (!exists(this.root)) return;
    if (exists(this.journal)) fs.unlinkSync(this.journal);
    syncDirectory(this.root);
    remove(this.root);
    syncDirectory(this.secure);
  }
}
