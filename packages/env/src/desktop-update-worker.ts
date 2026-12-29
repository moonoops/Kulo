import type { ChildProcess } from "node:child_process";

/** Keep the caller alive until the worker has checked the job and loaded its own recovery code. */
export function handOffUpdate(child: ChildProcess, digest: string, beforeHandoff?: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let sent = false, finished = false;
    const timer = setTimeout(() => fail(new Error("独立更新器未及时就绪，已停止更新。")), 15_000);
    const cleanup = () => {
      finished = true;
      clearTimeout(timer);
      child.off("error", fail).off("exit", closed).off("disconnect", closed).off("message", receive);
    };
    function fail(error: Error) {
      if (finished) return;
      cleanup();
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
      reject(error);
    }
    function closed() { fail(new Error("独立更新器未能接收本次更新，原应用已保留。")); }
    function receive(message: unknown) {
      if (sent && message === "accepted") { cleanup(); resolve(); return; }
      if (sent || message !== "ready") return closed();
      try {
        beforeHandoff?.();
        sent = true;
        child.send(digest, error => { if (error) fail(error); });
      } catch (err) { fail(err instanceof Error ? err : new Error("更新交接已取消。")); }
    }
    child.once("error", fail).once("exit", closed).once("disconnect", closed).on("message", receive);
  });
}

// The current app may disappear after launch. Keep the worker independent of both applications.
export function renderDetachedUpdaterScript(): string {
  return String.raw`import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_JOB_BYTES = 256 * 1024;
const DESKTOP_INSTALL_KINDS = new Set(["mac-bundle", "linux-appimage", "linux-deb", "win-nsis"]);
const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const jobPath = process.argv[2];
const expectedJobSha256 = process.argv[3];
let logFile = path.join(scriptDir, "updater.log");

const log = (msg) => {
  try { fs.appendFileSync(logFile, new Date().toISOString() + " " + msg + "\n", { mode: 0o600 }); } catch { /* The detached process has no other output channel. */ }
};

function safeErrorSummary(err) {
  if (err && typeof err === "object") {
    if (typeof err.cmd === "string") {
      return "外部命令执行失败" + (err.code != null ? "（" + String(err.code) + "）" : "") + "。";
    }
    if (typeof err.syscall === "string") {
      return "文件操作失败" + (typeof err.code === "string" ? "（" + err.code + "）" : "") + "。";
    }
    if (typeof err.code === "string" && err.code.startsWith("ERR_")) {
      return "更新运行环境异常（" + err.code + "）。";
    }
    if (typeof err.message === "string") {
      const line = err.message.split(/\r?\n/, 1)[0].trim();
      if (line && !line.startsWith("Command failed:")) return line.slice(0, 200);
    }
  }
  return "更新过程发生未知错误。";
}

function isAlive(pid) {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

async function waitExit(pid, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() > end) throw new Error("等待旧进程退出超时。");
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function readVerifiedJob(filePath, expectedHash) {
  if (typeof filePath !== "string" || !filePath || typeof expectedHash !== "string" || !SHA256_RE.test(expectedHash)) {
    throw new Error("更新任务校验参数无效。");
  }
  const lst = await fsp.lstat(filePath);
  if (!lst.isFile()) throw new Error("更新任务文件无效。");
  const handle = await fsp.open(filePath, "r");
  let rawBytes;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > MAX_JOB_BYTES) {
      throw new Error("更新任务文件无效。");
    }
    rawBytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const actualHash = createHash("sha256").update(rawBytes).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error("更新任务文件校验失败，已中止更新。");
  }
  const parsed = JSON.parse(rawBytes.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("更新任务内容无效。");
  }
  if (!DESKTOP_INSTALL_KINDS.has(parsed.installKind)) {
    throw new Error("不支持的安装类型。");
  }
  if (!SHA256_RE.test(parsed.archiveSha256) || !Number.isSafeInteger(parsed.archiveSize) || parsed.archiveSize <= 0 ||
      !Number.isSafeInteger(parsed.parentPid) || parsed.parentPid <= 0 ||
      [parsed.version, parsed.archivePath, parsed.targetPath, parsed.dataDir, parsed.runnerRoot].some(x => typeof x !== "string" || !x.trim())) {
    throw new Error("更新任务缺少必要信息。");
  }
  if (parsed.installKind === "mac-bundle") {
    if (typeof parsed.extractedAppPath !== "string" || !parsed.extractedAppPath.trim()) {
      throw new Error("macOS 更新缺少已解压的应用目录。");
    }
    if (typeof parsed.rescueKit !== "string" || !parsed.rescueKit.trim()) {
      throw new Error("macOS 更新缺少救援运行环境。");
    }
    if (typeof parsed.macReplacementPin !== "string" || !SHA256_RE.test(parsed.macReplacementPin)) {
      throw new Error("macOS 更新缺少有效的固定校验标识。");
    }
  }
  return Object.freeze(parsed);
}

async function verifyArchiveFile(filePath, expectedSha256, expectedSize) {
  const handle = await fsp.open(filePath, "r");
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error("更新包文件类型无效。");
    const hash = createHash("sha256");
    let total = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      total += chunk.length;
      if (total > expectedSize) throw new Error("更新包大小与签名清单不匹配。");
      hash.update(chunk);
    }
    if (st.size !== expectedSize || total !== expectedSize || hash.digest("hex") !== expectedSha256) {
      throw new Error("更新包校验失败：文件内容或大小与签名清单不匹配。");
    }
  } finally {
    await handle.close();
  }
}

async function loadRescue(job) {
  const rec = await import(pathToFileURL(path.join(job.rescueKit, "recovery/index.js")).href);
  if (
    typeof rec.assertMacReplacement !== "function" ||
    typeof rec.replaceMacApplication !== "function" ||
    typeof rec.restoreMacApplication !== "function" ||
    typeof rec.inspectMacStartup !== "function"
  ) {
    throw new Error("当前救援组件不支持受控 macOS 更新校验，已中止更新。");
  }
  return rec;
}

async function applyMac(job, rec) {
  const dest = job.targetPath;
  // The trusted replacement function checks expectedPin against the staged bytes under the offline lock.
  const bootstrapFail = path.join(job.dataDir, "recovery", "bootstrap-failure.json");
  const updateAttempt = randomUUID();
  const { backup, releaseId } = await rec.replaceMacApplication({
    dataDir: job.dataDir,
    source: job.extractedAppPath,
    target: dest,
    expectedVersion: job.version,
    expectedPin: job.macReplacementPin,
  });
  log("已留存旧版：" + path.basename(backup));
  const open = (...args) => execFileAsync("/usr/bin/open", [
    "-a", dest, "--args", "--kulo-data-dir=" + job.dataDir, ...args,
  ], { timeout: 20000 });
  function failedThisLaunch() {
    try {
      const st = fs.lstatSync(bootstrapFail, { throwIfNoEntry: false });
      if (!st?.isFile() || st.size > 128 * 1024) return false;
      const report = JSON.parse(fs.readFileSync(bootstrapFail, "utf8"));
      return report?.updateAttempt === updateAttempt && report.phase === "desktop-import";
    } catch {
      // A partial or unreadable report cannot establish that this launch failed.
      return false;
    }
  }
  const since = Date.now();
  try {
    try {
      await open("--kulo-update-attempt=" + updateAttempt);
      log("已发送启动请求：" + job.version);
    } catch (err) {
      if (!err?.killed && !err?.signal && err?.code !== "ETIMEDOUT") throw err;
      log("未能收到启动命令的结果，继续核对实际启动状态。");
    }
    const watchEnd = Date.now() + 20000;
    while (Date.now() < watchEnd) {
      await new Promise((r) => setTimeout(r, 1000));
      if (failedThisLaunch()) throw new Error("检测到新版本启动失败。");
    }
  } catch (err) {
    log("启动异常，准备核实同次更新的旧版备份：" + safeErrorSummary(err));
    await rec.restoreMacApplication(job.dataDir, backup, true, true);
    await open();
    throw new Error("新版本未成功启动，已恢复上个版本。");
  }
  // Opening an app does not prove it started. Missing evidence alone must
  // never trigger a restore, even when inspection throws.
  let confirmed = false;
  if (typeof releaseId === "string" && releaseId) {
    try { confirmed = await rec.inspectMacStartup(job.dataDir, dest, releaseId, since) === "running"; }
    catch { confirmed = false; }
  }
  log(confirmed ? "已确认新版本启动 v" + job.version
    : "启动状态未确认 v" + job.version + "。应用已替换，未自动回滚。请检查应用是否打开，或用独立救援工具查看运行状态。");
}

async function applyAppImage(job) {
  const dest = job.targetPath;
  const tmp = dest + ".kulo-next-" + randomUUID();
  try {
    await fsp.copyFile(job.archivePath, tmp, fs.constants.COPYFILE_EXCL);
    await verifyArchiveFile(tmp, job.archiveSha256, job.archiveSize);
    await fsp.chmod(tmp, 0o755);
    await fsp.rename(tmp, dest);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  const child = spawn(dest, ["--kulo-data-dir=" + job.dataDir], { detached: true, stdio: "ignore" });
  child.unref();
}

async function applyDeb(job) {
  await execFileAsync("pkexec", ["dpkg", "-i", job.archivePath], { timeout: 180000 });
  const child = spawn(job.targetPath, ["--kulo-data-dir=" + job.dataDir], { detached: true, stdio: "ignore" });
  child.unref();
}

async function applyWinNsis(job) {
  const installDir = path.dirname(job.targetPath);
  await execFileAsync(job.archivePath, ["/S", "/D=" + installDir], { timeout: 180000, windowsHide: true });
  const child = spawn(job.targetPath, ["--kulo-data-dir=" + job.dataDir], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

try {
  const job = await readVerifiedJob(jobPath, expectedJobSha256);
  await verifyArchiveFile(job.archivePath, job.archiveSha256, job.archiveSize);
  const rec = job.installKind === "mac-bundle" ? await loadRescue(job) : undefined;
  await new Promise((resolve, reject) => {
    const stop = () => reject(new Error("原程序没有确认交接。"));
    process.once("disconnect", stop);
    process.once("message", message => {
      if (message !== expectedJobSha256) return stop();
      process.off("disconnect", stop);
      process.send("accepted", error => error ? reject(error) : resolve());
    });
    process.send("ready", error => { if (error) reject(error); });
  });
  process.disconnect();
  logFile = path.join(job.runnerRoot, "updater.log");
  log("开始应用更新 v" + job.version + " (" + job.installKind + ")");
  await waitExit(job.parentPid);
  if (job.hostPid) await waitExit(job.hostPid);
  await verifyArchiveFile(job.archivePath, job.archiveSha256, job.archiveSize);
  if (job.installKind === "mac-bundle") await applyMac(job, rec);
  else if (job.installKind === "linux-appimage") await applyAppImage(job);
  else if (job.installKind === "linux-deb") await applyDeb(job);
  else if (job.installKind === "win-nsis") await applyWinNsis(job);
  else throw new Error("不支持的安装类型。");
  if (job.installKind !== "mac-bundle") log("更新完成 v" + job.version);
} catch (err) {
  log("更新失败：" + safeErrorSummary(err));
  process.exitCode = 1;
} finally {
  if (typeof jobPath === "string" && /^job-[0-9a-f-]+\.json$/.test(path.basename(jobPath))) {
    const resolvedJobDir = await fsp.realpath(path.dirname(path.resolve(jobPath))).catch(() => null);
    const resolvedScriptDir = await fsp.realpath(scriptDir).catch(() => scriptDir);
    if (resolvedJobDir === resolvedScriptDir) {
      await fsp.rm(jobPath, { force: true }).catch(() => {});
    }
  }
  await fsp.rm(scriptPath, { force: true }).catch(() => {});
}
`;
}
