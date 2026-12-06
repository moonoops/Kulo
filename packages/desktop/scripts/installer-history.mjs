import fs from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { APP_ID, APP_NAME, check, contained, listRunningMacApps, readMacBundleId, rmForce, verifyCodesign, writeAtomic } from "./payload.mjs";

const SUFFIX = ".kulo-backup.json";
const sameUid = (s) => typeof process.getuid !== "function" || s.uid === process.getuid();
const isOwnedDir = (s) => s.isDirectory() && !s.isSymbolicLink() && sameUid(s);

export async function recordInstallerBackup(bundle) {
  const s = await fs.lstat(bundle);
  check(isOwnedDir(s), "旧应用备份归属无效。");
  await writeAtomic(bundle + SUFFIX, JSON.stringify({ formatVersion: 1, appId: APP_ID, basename: basename(bundle), createdAt: Date.now(), dev: s.dev, ino: s.ino }), { mode: 0o600 });
}
async function ownedBackup(bundle) {
  let h;
  try { h = await fs.open(bundle + SUFFIX, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (e) { if (e.code === "ENOENT" || e.code === "ELOOP") return undefined; throw e; }
  let v;
  try {
    const s = await h.stat();
    if (!s.isFile() || s.size > 4096 || !sameUid(s)) return undefined;
    try { v = JSON.parse(await h.readFile("utf8")); } catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
  } finally { await h.close(); }
  if (!v || v.formatVersion !== 1 || v.appId !== APP_ID || v.basename !== basename(bundle) || !Number.isSafeInteger(v.createdAt) || v.createdAt < 0) return undefined;
  const s = await fs.lstat(bundle);
  return isOwnedDir(s) && s.dev === v.dev && s.ino === v.ino ? v : undefined;
}
export async function pruneInstallerBackups(destination, protectedRoots = [], keep = 2) {
  const parent = await fs.realpath(dirname(destination)), keepRoots = await Promise.all(protectedRoots.map((r) => fs.realpath(r)));
  const cands = [];
  for (const e of await fs.readdir(parent, { withFileTypes: true })) {
    if (!e.isDirectory() || !e.name.startsWith(`.${APP_NAME}.backup-`) || !e.name.endsWith(".app")) continue;
    const bundle = join(parent, e.name), own = await ownedBackup(bundle);
    if (own) cands.push({ bundle, createdAt: own.createdAt });
  }
  cands.sort((a, b) => b.createdAt - a.createdAt || b.bundle.localeCompare(a.bundle));
  const kept = new Set(cands.slice(0, keep).map((c) => c.bundle)), running = await listRunningMacApps();
  const exes = new Set(await Promise.all(running.map((f) => fs.realpath(f).catch((e) => (e.code === "ENOENT" ? undefined : Promise.reject(e))))));
  const removed = [];
  for (const { bundle } of cands) {
    if (kept.has(bundle) || exes.has(join(bundle, "Contents/MacOS", APP_NAME)) || keepRoots.some((r) => contained(bundle, r))) continue;
    if (await readMacBundleId(bundle) !== APP_ID) continue;
    try { await verifyCodesign(bundle); } catch (e) { if (typeof e.code === "number") continue; throw e; }
    if (!await ownedBackup(bundle)) continue;
    await fs.rm(bundle, { recursive: true });
    await rmForce(bundle + SUFFIX);
    removed.push(bundle);
  }
  return removed;
}
