import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";

const runExec = promisify(execFile), TMP_ROOT = "/private/tmp", MAX_BYTES = 3n * 1024n * 1024n * 1024n;
const BASE_ENV = Object.freeze({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
export class VolumeError extends Error {}
const fail = (msg, cause) => { throw cause === undefined ? new VolumeError(msg) : new VolumeError(msg, { cause }); };
const isPlainDir = (st) => st.isDirectory() && !st.isSymbolicLink(), isPlainFile = (st) => st.isFile() && !st.isSymbolicLink();
const isInside = (p, c) => { const r = relative(p, c); return r !== "" && !r.startsWith("..") && !isAbsolute(r); };
const execTool = (file, args, timeout) => runExec(file, args, { cwd: TMP_ROOT, env: BASE_ENV, encoding: "utf8", maxBuffer: 1024 * 1024, shell: false, killSignal: "SIGKILL", timeout });

async function realStat(parent, target, check, dev = null) {
  if (!isInside(parent, target)) return null;
  const st = await fsp.lstat(target, { bigint: true });
  return check(st) && (dev === null || st.dev === dev) && (await fsp.realpath(target)) === target ? st : null;
}
async function removeEmptyOwnDir(parent, dir, prev) {
  const st = await realStat(parent, dir, isPlainDir, prev.dev);
  if (!st || st.ino !== prev.ino || (await fsp.readdir(dir)).length !== 0) return false;
  await fsp.rmdir(dir); return true;
}
async function verifyMounted(s, expectedDev) {
  const st = await realStat(s.dir, s.mnt, isPlainDir);
  return st && st.dev !== s.dirSt.dev && (expectedDev === null || st.dev === expectedDev) ? st.dev : null;
}
async function detachVerified(s, expectedDev) {
  for (let i = 0; i < 3; i++) {
    if ((await verifyMounted(s, expectedDev)) === null) return false;
    try { await execTool("/usr/bin/hdiutil", ["detach", s.mnt], 30_000); return true; }
    catch (err) { if (i === 2 || err?.killed || err?.signal != null) return false; await new Promise((r) => setTimeout(r, 400)); }
  }
}
async function cleanupVolume(s) {
  try {
    if (!s.dirSt) return false;
    if (s.attached) {
      if (s.dev === null) { if (s.mntSt && (await verifyMounted(s, null)) !== null) await detachVerified(s, null); return false; }
      if (!(await detachVerified(s, s.dev))) return false;
    }
    let hasImg = false;
    if (s.created > 0) {
      try { const iSt = await realStat(s.dir, s.img, isPlainFile, s.dirSt.dev); if (s.created !== 2 || !iSt) return false; hasImg = true; }
      catch (err) { if (err?.code !== "ENOENT" || s.created === 2) return false; }
    }
    if (s.mntSt && !(await removeEmptyOwnDir(s.dir, s.mnt, s.mntSt))) return false;
    if (hasImg) await fsp.unlink(s.img);
    return await removeEmptyOwnDir(TMP_ROOT, s.dir, s.dirSt);
  } catch { return false; }
}

export async function withTrialVolume(operation) {
  if (typeof operation !== "function") fail("试验操作无效。");
  if (process.platform !== "darwin" || process.arch !== "arm64") fail("仅允许在 macOS arm64 Apple VirtualMac 虚拟机中运行。");
  const s = { dir: null, dirSt: null, mnt: null, mntSt: null, img: null, created: 0, attached: false, dev: null };
  let result, opErr, hasErr = false, cleanFail = false;
  try {
    try {
      if ((await fsp.realpath(TMP_ROOT)) !== TMP_ROOT || !isPlainDir(await fsp.lstat(TMP_ROOT, { bigint: true }))) fail("临时根目录校验失败。");
      if (!(await execTool("/usr/sbin/sysctl", ["-n", "hw.model"], 5_000)).stdout.trim().startsWith("VirtualMac")) fail("仅允许在一次性 Apple VirtualMac 虚拟机中运行。");
      s.dir = await fsp.mkdtemp(join(TMP_ROOT, "kulo-trial-")); await fsp.chmod(s.dir, 0o700);
      if (!(s.dirSt = await realStat(TMP_ROOT, s.dir, isPlainDir))) fail("临时工作目录校验失败。");
      s.mnt = join(s.dir, "mnt"); s.img = join(s.dir, "trial.sparseimage"); await fsp.mkdir(s.mnt, { mode: 0o700 });
      if (!(s.mntSt = await realStat(s.dir, s.mnt, isPlainDir, s.dirSt.dev))) fail("临时挂载目录校验失败。");
      s.created = 1;
      await execTool("/usr/bin/hdiutil", ["create", "-type", "SPARSE", "-fs", "APFS", "-size", "3g", "-volname", `KuloTrial-${randomBytes(6).toString("hex")}`, s.img], 60_000);
      if (!(await realStat(s.dir, s.img, isPlainFile, s.dirSt.dev))) fail("临时试验卷映像校验失败。");
      s.created = 2; s.attached = true;
      await execTool("/usr/bin/hdiutil", ["attach", "-nobrowse", "-mountpoint", s.mnt, s.img], 30_000);
      if ((s.dev = await verifyMounted(s, null)) === null) fail("临时试验卷挂载校验失败。");
      const sfs = await fsp.statfs(s.mnt, { bigint: true });
      if (typeof sfs.bsize !== "bigint" || typeof sfs.blocks !== "bigint" || sfs.bsize <= 0n || sfs.blocks <= 0n || sfs.bsize * sfs.blocks > MAX_BYTES) fail("临时试验卷容量校验失败。");
    } catch (err) { if (err instanceof VolumeError) throw err; fail("临时试验卷环境或挂载准备失败。"); }
    result = await operation(s.mnt);
  } catch (err) { opErr = err; hasErr = true; }
  finally { if (s.dir) cleanFail = !(await cleanupVolume(s)); }
  if (cleanFail) fail(hasErr ? "临时试验卷运行失败，且卸载或清理未完成，已保留映像。" : "临时试验卷卸载或清理失败，已保留映像。", hasErr ? opErr : undefined);
  if (hasErr) throw opErr;
  return result;
}
