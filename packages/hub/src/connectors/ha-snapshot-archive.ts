import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { runSqliteTransaction } from "../core/sqlite-db.js";

export type HaImageMime = "image/jpeg" | "image/png" | "image/webp";
const MIME_BY_EXT: Record<string, HaImageMime> = { png: "image/png", webp: "image/webp", jpg: "image/jpeg" };
const EXT_BY_MIME: Record<HaImageMime, string> = { "image/png": "png", "image/webp": "webp", "image/jpeg": "jpg" };
const MAX_BYTES = 2 * 1024 * 1024;
const version = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export const isHaSnapshotRef = (s: unknown): s is string =>
  typeof s === "string" && /^hasnap_[a-f0-9]{24}\.(?:jpg|png|webp)$/.test(s);

export function sniffImageMime(b: Buffer): HaImageMime | undefined {
  if (b.length < 12 || b.length > MAX_BYTES) return undefined;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  return b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : undefined;
}

function asImage(ref: string, bytes: Buffer) {
  const mimeType = sniffImageMime(bytes);
  if (mimeType && mimeType === MIME_BY_EXT[ref.slice(ref.lastIndexOf(".") + 1)]) return { bytes, mimeType, fileName: ref };
}

// Only pre-upgrade snapshots are ever read from disk. New captures travel
// directly from the local sentinel to the event transaction in memory.
export class HaSnapshotArchive {
  readonly #dir: string;
  readonly #staged = new Map<string, { bytes: Buffer; cameraId?: string }>();

  constructor(stateDir: string) { this.#dir = path.join(path.resolve(stateDir), "assistant-snapshots"); }

  stage(bytes: Buffer, mime: HaImageMime, cameraId?: string) {
    if (mime !== sniffImageMime(bytes)) throw new Error("invalid_camera_snapshot");
    const ref = `hasnap_${randomBytes(12).toString("hex")}.${EXT_BY_MIME[mime]}`;
    this.#staged.set(ref, { bytes: Buffer.from(bytes), cameraId });
    return ref;
  }
  discard(ref: string) { this.#staged.delete(ref); }
  close() { this.#staged.clear(); }
  read(db: DatabaseSync, ref: string) {
    if (!isHaSnapshotRef(ref)) return;
    const pending = this.#staged.get(ref);
    if (pending) return asImage(ref, Buffer.from(pending.bytes));
    const row = db.prepare(`SELECT a.version,a.bytes FROM ha_snapshots a
      WHERE a.snapshot_ref=? AND EXISTS (SELECT 1 FROM events e
        WHERE e.snapshot_ref=a.snapshot_ref AND e.snapshot_version=a.version AND e.deleted_at IS NULL)`).get(ref);
    if (!row || !(row.bytes instanceof Uint8Array)) return;
    const bytes = Buffer.from(row.bytes);
    if (version(bytes) === row.version) return asImage(ref, bytes);
  }

  #legacy(ref: string) {
    if (!isHaSnapshotRef(ref) || !fs.lstatSync(this.#dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const file = path.join(this.#dir, ref), st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_BYTES) return;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const current = fs.fstatSync(fd);
      if (st.ino !== current.ino || st.dev !== current.dev || current.size !== st.size || current.nlink !== 1) return;
      const bytes = fs.readFileSync(fd);
      return asImage(ref, bytes)?.bytes;
    } finally { fs.closeSync(fd); }
  }

  // Called within the event transaction. A shared reference always refers
  // to the first version, never to a subsequently replaced file.
  archive(db: DatabaseSync, ref: string, imported: Map<string, string>) {
    if (!isHaSnapshotRef(ref)) return;
    const existing = db.prepare("SELECT version FROM ha_snapshots WHERE snapshot_ref=?").get(ref);
    if (existing) return String(existing.version);
    const staged = this.#staged.get(ref), bytes = staged?.bytes ?? this.#legacy(ref);
    if (!bytes) return;
    const hash = version(bytes);
    db.prepare("INSERT INTO ha_snapshots(snapshot_ref,version,bytes,camera_id) VALUES(?,?,?,?)").run(ref, hash, bytes, staged?.cameraId ?? null);
    if (!staged) imported.set(ref, hash);
    return hash;
  }

  // Never discard a sole copy until its transaction has committed.
  finishImport(imported: Map<string, string>) {
    for (const [ref, hash] of imported) {
      const bytes = this.#legacy(ref);
      if (bytes && version(bytes) === hash) fs.rmSync(path.join(this.#dir, ref));
    }
  }

  migrate(db: DatabaseSync) {
    if (!fs.lstatSync(this.#dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const imported = new Map<string, string>();
    for (const ref of fs.readdirSync(this.#dir)) {
      if (!isHaSnapshotRef(ref)) continue;
      const event = db.prepare(`SELECT snapshot_version FROM events WHERE snapshot_ref=?
        AND app_id='home-assistant' AND driver_id='home-assistant' AND body_pruned_at IS NULL AND deleted_at IS NULL LIMIT 1`).get(ref);
      if (!event) continue;
      if (typeof event.snapshot_version === "string") {
        const row = db.prepare("SELECT version FROM ha_snapshots WHERE snapshot_ref=?").get(ref);
        if (row?.version === event.snapshot_version) imported.set(ref, event.snapshot_version);
      } else runSqliteTransaction(db, () => {
        const hash = this.archive(db, ref, imported);
        if (hash) db.prepare("UPDATE events SET snapshot_version=? WHERE snapshot_ref=?").run(hash, ref);
      });
    }
    this.finishImport(imported);
  }
}
