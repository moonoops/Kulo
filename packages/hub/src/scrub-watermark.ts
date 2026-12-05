import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SCRUB_WATERMARK_FILE = ".scrub-watermark.json";

export interface ScrubWatermarkOptions {
  secretsDigest: string;
}

export interface ScrubWatermarkVaultLike {
  ready?(): Promise<{ available: boolean }>;
  entries?(): Promise<Array<{ ref: string; fields: Record<string, string> }>>;
}

interface FileWatermark {
  ino: string;
  size: string;
  mtimeNs: string;
  secretsDigest: string;
}

export interface ScrubWatermarkDocument {
  version: 1;
  files: Record<string, FileWatermark>;
}

const SIDECAR_SUFFIXES = [".redaction-pending", "-wal", "-shm", "-journal"] as const;

const hasSidecars = (filename: string): boolean =>
  SIDECAR_SUFFIXES.some((suffix) => fs.existsSync(`${filename}${suffix}`));

const fileKey = (stateDir: string, filename: string): string =>
  path.relative(path.resolve(stateDir), path.resolve(filename)).replace(/\\/g, "/");

function updateHashToken(hash: ReturnType<typeof createHash>, token: string): void {
  hash.update(`${Buffer.byteLength(token, "utf8")}:`);
  hash.update(token, "utf8");
  hash.update("\0");
}

/**
 * Computes a deterministic digest over all known secrets and vault refs/values.
 * Returns `undefined` if the vault is unavailable/unreadable so callers fall back to full scrub.
 */
export async function computeScrubSecretsDigest(
  knownSecrets: Iterable<string>,
  vault?: ScrubWatermarkVaultLike,
): Promise<string | undefined> {
  const hash = createHash("sha256");
  hash.update("kulo-scrub-v1\0");
  const sortedSecrets = [...new Set(knownSecrets)].sort();
  updateHashToken(hash, `known:${sortedSecrets.length}`);
  for (const secret of sortedSecrets) updateHashToken(hash, secret);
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
          for (const key of keys) {
            updateHashToken(hash, key);
            updateHashToken(hash, entry.fields[key] ?? "");
          }
        }
      }
    } catch {
      return undefined;
    }
  }
  return hash.digest("hex");
}

export function readScrubWatermark(stateDir: string): ScrubWatermarkDocument {
  const file = path.join(stateDir, SCRUB_WATERMARK_FILE);
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return { version: 1, files: {} };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ScrubWatermarkDocument>;
    if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
      return { version: 1, files: {} };
    }
    return { version: 1, files: { ...parsed.files } };
  } catch {
    return { version: 1, files: {} };
  }
}

/** Validates file regularity (always rejecting symlinks) and matches against post-clean-close/post-scrub watermark. */
export function checkScrubWatermarkFile(
  stateDir: string,
  filename: string,
  doc: ScrubWatermarkDocument,
  secretsDigest: string,
): "skip" | "clean" | "dirty" {
  const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "skip";
  if (!stat.isFile()) throw new Error("Conversation storage must be a regular file");
  if (stat.size === 0n) return "skip";
  if (hasSidecars(filename)) return "dirty";
  const entry = doc.files[fileKey(stateDir, filename)];
  return entry && entry.secretsDigest === secretsDigest && entry.ino === String(stat.ino) &&
    entry.size === String(stat.size) && entry.mtimeNs === String(stat.mtimeNs)
    ? "clean" : "dirty";
}

export function recordScrubWatermark(stateDir: string, filenames: readonly string[], secretsDigest: string): void {
  const target = path.join(stateDir, SCRUB_WATERMARK_FILE);
  try {
    const existingStat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existingStat && !existingStat.isFile()) return;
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
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(doc), { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, target);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } catch { /* Watermark is a pure startup optimization. */ }
}
