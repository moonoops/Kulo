import { spawn } from "node:child_process";
import { handOffUpdate } from "./desktop-update-worker.js";

export type HeadlessRestartJob = {
  currentLink: string;
  versionDir: string;
  launchFiles: readonly string[];
  parentPid: number;
  logPath: string;
  argv: readonly string[];
};

export const HEADLESS_LAUNCH_FILES = ["runtime/node", "bin/kulo-host", "app/node_modules/@kulo/cli/dist/headless-host.js"] as const;

// Independent of both installations. Submit arguments over IPC and launch the pinned wrapper only after the old host exits.
const RESTART_HELPER_SCRIPT = String.raw`
const cp = require("node:child_process"), crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path");
const LAUNCH_FILES = ${JSON.stringify(HEADLESS_LAUNCH_FILES)}, SHA256_RE = /^[0-9a-f]{64}$/i;
const LOG_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
function sha256File(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("not-file");
    const hash = crypto.createHash("sha256"), buf = Buffer.allocUnsafe(262144);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}
function verifyTarget(job, pinned) {
  const versionPath = job.versionDir.replace(/\/+$/, "") || "/";
  if (!fs.lstatSync(versionPath).isDirectory()) throw new Error("version-dir");
  const realCurrent = fs.realpathSync(job.currentLink), realVersion = fs.realpathSync(job.versionDir);
  const rootStat = fs.statSync(realVersion);
  if (realCurrent !== realVersion || !rootStat.isDirectory()) throw new Error("target-mismatch");
  if (pinned && (realVersion !== pinned.root || rootStat.dev !== pinned.dev || rootStat.ino !== pinned.ino)) throw new Error("target-changed");
  for (let i = 0; i < LAUNCH_FILES.length; i += 1) {
    const rel = LAUNCH_FILES[i], realFile = fs.realpathSync(path.join(realVersion, rel));
    if (!realFile.startsWith(realVersion + path.sep) || !fs.statSync(realFile).isFile()) throw new Error("launch-file");
    if (!rel.endsWith(".js")) fs.accessSync(realFile, fs.constants.X_OK);
    if (sha256File(realFile) !== job.launchFiles[i].toLowerCase()) throw new Error("launch-hash");
  }
  return { root: realVersion, binPath: path.join(realVersion, "bin/kulo-host"), dev: rootStat.dev, ino: rootStat.ino };
}
function writeLog(fd, msg) { fs.writeSync(fd, "[" + new Date().toISOString() + "] " + msg + "\n"); }
async function waitForParentExit(pid) {
  const deadline = performance.now() + 30000;
  for (;;) {
    try { process.kill(pid, 0); } catch (err) { if (err && err.code === "ESRCH") return true; }
    if (performance.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}
function spawnPinnedHost(binPath, argv, logFd) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(binPath, argv, { detached: true, stdio: ["ignore", logFd, logFd] });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
async function runAfterAccept(job, pinned, logFd) {
  const fail = (msg) => { writeLog(logFd, msg); process.exitCode = 1; };
  try {
    if (!(await waitForParentExit(job.parentPid))) return fail("等待旧进程退出超时，已取消无头主机重启。");
    try { verifyTarget(job, pinned); } catch { return fail("运行时目标或启动文件已变更，已取消无头主机重启。"); }
    try { await spawnPinnedHost(pinned.binPath, job.argv, logFd); }
    catch { fail("启动新版无头主机失败。"); }
  } finally { fs.closeSync(logFd); }
}
if (typeof process.send !== "function") process.exit(1);
let accepted = false;
const readyTimer = setTimeout(() => { if (!accepted) process.exit(1); }, 15000);
process.once("disconnect", () => { if (!accepted) process.exit(1); });
process.once("message", (raw) => {
  clearTimeout(readyTimer);
  let logFd = -1;
  try {
    const job = typeof raw === "string" ? JSON.parse(raw) : null;
    const isAbs = (v) => typeof v === "string" && path.isAbsolute(v);
    if (!job || typeof job !== "object" || !isAbs(job.currentLink) || !isAbs(job.versionDir) || !isAbs(job.logPath)
      || !Number.isSafeInteger(job.parentPid) || job.parentPid <= 0 || job.parentPid === process.pid
      || !Array.isArray(job.launchFiles) || job.launchFiles.length !== LAUNCH_FILES.length
      || !job.launchFiles.every((h) => typeof h === "string" && SHA256_RE.test(h))
      || !Array.isArray(job.argv) || !job.argv.every((a) => typeof a === "string" && !a.includes("\0"))) throw new Error("invalid-job");
    const pinned = verifyTarget(job, null);
    logFd = fs.openSync(job.logPath, LOG_FLAGS, 0o600);
    const log = fs.fstatSync(logFd);
    if (!log.isFile() || log.nlink !== 1) throw new Error("log-not-file");
    fs.fchmodSync(logFd, 0o600);
    if (!process.connected) throw new Error("ipc-closed");
    accepted = true;
    process.send("accepted", (err) => {
      if (err) { fs.closeSync(logFd); process.exit(1); }
      if (process.connected) process.disconnect();
      runAfterAccept(job, pinned, logFd).catch(() => { process.exitCode = 1; });
    });
  } catch {
    if (logFd >= 0) fs.closeSync(logFd);
    process.exit(1);
  }
});
process.send("ready", (err) => { if (err) process.exit(1); });
`;

export async function launchHeadlessRestarter(job: HeadlessRestartJob, signal?: AbortSignal): Promise<void> {
  const payload = JSON.stringify(job);
  const child = spawn(process.execPath, ["-e", RESTART_HELPER_SCRIPT], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    await handOffUpdate(child, payload, () => signal?.throwIfAborted());
  } finally {
    child.unref();
  }
}
