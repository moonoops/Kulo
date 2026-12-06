import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./core/json-store.js";
import { isRecord } from "./core/validation.js";

export const SCRUB_WATERMARK_FILE = ".scrub-watermark.json";
export interface ScrubWatermarkOptions { secretsDigest: string }
export interface ScrubWatermarkVaultLike {
  ready?(): Promise<{ available: boolean }>;
  entries?(): Promise<Array<{ ref: string; fields: Record<string, string> }>>;
}
interface FileWatermark { ino: string; size: string; mtimeNs: string; secretsDigest: string }
export interface ScrubWatermarkDocument { version: 1; files: Record<string, FileWatermark> }

const SIDECAR_SUFFIXES = [".redaction-pending", "-wal", "-shm", "-journal"] as const;
const hasSidecars = (filename: string): boolean => SIDECAR_SUFFIXES.some((s) => fs.existsSync(`${filename}${s}`));
const fileKey = (stateDir: string, filename: string): string => path.relative(path.resolve(stateDir), path.resolve(filename)).replace(/\\/g, "/");
const updateHashToken = (hash: ReturnType<typeof createHash>, token: string): void => { hash.update(`${Buffer.byteLength(token, "utf8")}:`).update(token, "utf8").update("\0"); };

/** Deterministic digest over known secrets + vault entries; returns `undefined` if vault is unavailable. */
export async function computeScrubSecretsDigest(knownSecrets: Iterable<string>, vault?: ScrubWatermarkVaultLike): Promise<string | undefined> {
  const hash = createHash("sha256").update("kulo-scrub-v1\0");
  const sorted = [...new Set(knownSecrets)].sort();
  updateHashToken(hash, `known:${sorted.length}`);
  for (const s of sorted) updateHashToken(hash, s);
  if (vault) {
    try {
      if (vault.ready && !(await vault.ready()).available) return undefined;
      if (vault.entries) {
        const entries = (await vault.entries()).slice().sort((a, b) => a.ref.localeCompare(b.ref));
        updateHashToken(hash, `vault:${entries.length}`);
        for (const entry of entries) {
          updateHashToken(hash, entry.ref);
          const keys = Object.keys(entry.fields).sort();
          updateHashToken(hash, `fields:${keys.length}`);
          for (const k of keys) { updateHashToken(hash, k); updateHashToken(hash, entry.fields[k] ?? ""); }
        }
      }
    } catch { return undefined; }
  }
  return hash.digest("hex");
}

export function readScrubWatermark(stateDir: string): ScrubWatermarkDocument {
  const file = path.join(stateDir, SCRUB_WATERMARK_FILE);
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return { version: 1, files: {} };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ScrubWatermarkDocument>;
    return parsed?.version === 1 && isRecord(parsed.files) ? { version: 1, files: { ...parsed.files } } : { version: 1, files: {} };
  } catch { return { version: 1, files: {} }; }
}

/** Validates file regularity (always rejecting symlinks) and matches against post-clean-close/post-scrub watermark. */
export function checkScrubWatermarkFile(stateDir: string, filename: string, doc: ScrubWatermarkDocument, secretsDigest: string): "skip" | "clean" | "dirty" {
  const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "skip";
  if (!stat.isFile()) throw new Error("Conversation storage must be a regular file");
  if (stat.size === 0n) return "skip";
  if (hasSidecars(filename)) return "dirty";
  const entry = doc.files[fileKey(stateDir, filename)];
  return entry && entry.secretsDigest === secretsDigest && entry.ino === String(stat.ino)
    && entry.size === String(stat.size) && entry.mtimeNs === String(stat.mtimeNs) ? "clean" : "dirty";
}

export function recordScrubWatermark(stateDir: string, filenames: readonly string[], secretsDigest: string): void {
  const target = path.join(stateDir, SCRUB_WATERMARK_FILE);
  try {
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) return;
    const doc = readScrubWatermark(stateDir);
    for (const filename of filenames) {
      const key = fileKey(stateDir, filename), stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
      if (stat && stat.isFile() && stat.size > 0n && !hasSidecars(filename)) {
        doc.files[key] = { ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs), secretsDigest };
      } else delete doc.files[key];
    }
    writeFileAtomic(target, JSON.stringify(doc), { mode: 0o600, fsync: false });
  } catch { /* Watermark is a pure startup optimization. */ }
}
