import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { APP_ID, APP_NAME, contained, readMacBundleId, run } from "./payload.mjs";

const SUFFIX = ".kulo-backup.json";
const isOwnedDir = (stat) =>
  stat.isDirectory() && !stat.isSymbolicLink() && (typeof process.getuid !== "function" || stat.uid === process.getuid());

export async function recordInstallerBackup(bundle) {
  const stat = await fs.lstat(bundle);
  if (!isOwnedDir(stat)) throw new Error("旧应用备份归属无效。");
  const marker = bundle + SUFFIX, tmp = `${marker}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify({
      formatVersion: 1, appId: APP_ID, basename: path.basename(bundle),
      createdAt: Date.now(), dev: stat.dev, ino: stat.ino,
    }), { flag: "wx", mode: 0o600 });
    await fs.rename(tmp, marker);
  } finally { await fs.rm(tmp, { force: true }); }
}

async function ownedBackup(bundle) {
  let handle;
  try { handle = await fs.open(bundle + SUFFIX, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (e) { if (e.code === "ENOENT" || e.code === "ELOOP") return undefined; throw e; }
  let value;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4096 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) return undefined;
    try { value = JSON.parse(await handle.readFile("utf8")); }
    catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
  } finally { await handle.close(); }
  if (!value || value.formatVersion !== 1 || value.appId !== APP_ID || value.basename !== path.basename(bundle) ||
      !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) return undefined;
  const stat = await fs.lstat(bundle);
  return isOwnedDir(stat) && stat.dev === value.dev && stat.ino === value.ino ? value : undefined;
}

export async function pruneInstallerBackups(destination, protectedRoots = [], keep = 2) {
  const parent = await fs.realpath(path.dirname(destination));
  const protectedCanonical = await Promise.all(protectedRoots.map((r) => fs.realpath(r)));
  const candidates = [];
  for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(`.${APP_NAME}.backup-`) || !entry.name.endsWith(".app")) continue;
    const bundle = path.join(parent, entry.name), ownership = await ownedBackup(bundle);
    if (ownership) candidates.push({ bundle, createdAt: ownership.createdAt });
  }
  candidates.sort((a, b) => b.createdAt - a.createdAt || b.bundle.localeCompare(a.bundle));
  const preserved = new Set(candidates.slice(0, keep).map((c) => c.bundle));
  const running = (await run("/bin/ps", ["-axo", "comm="])).stdout.split("\n")
    .map((l) => l.trim()).filter((f) => f.endsWith(`/Contents/MacOS/${APP_NAME}`));
  const executables = new Set(await Promise.all(
    running.map((f) => fs.realpath(f).catch((e) => (e.code === "ENOENT" ? undefined : Promise.reject(e)))),
  ));
  const removed = [];
  for (const { bundle } of candidates) {
    if (preserved.has(bundle) || executables.has(path.join(bundle, "Contents/MacOS", APP_NAME)) ||
        protectedCanonical.some((r) => contained(bundle, r))) continue;
    if (await readMacBundleId(bundle) !== APP_ID) continue;
    try { await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]); }
    catch (e) { if (typeof e.code === "number") continue; throw e; }
    if (!await ownedBackup(bundle)) continue;
    await fs.rm(bundle, { recursive: true });
    await fs.rm(bundle + SUFFIX, { force: true });
    removed.push(bundle);
  }
  return removed;
}
