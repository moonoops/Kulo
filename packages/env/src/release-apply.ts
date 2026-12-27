import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { KuloUpdateInstallKind, KuloUpdateTarget } from "@kulo/protocol";
import { DEFAULT_MAC_TEAM_ID } from "./release-updater.js";
import { atomicReplaceFile } from "./platform-fs.js";

const execFileAsync = promisify(execFile);

export interface PreparedUpdateArtifact {
  version: string;
  tag: string;
  target: KuloUpdateTarget;
  installKind: KuloUpdateInstallKind;
  archivePath: string;
  extractedAppPath?: string;
}

export interface DetachedDesktopUpdateJob {
  installKind: KuloUpdateInstallKind;
  version: string;
  archivePath: string;
  extractedAppPath?: string;
  targetPath: string;
  dataDir: string;
  nodePath: string;
  parentPid: number;
  hostPid?: number;
  expectedBundleId?: string;
  expectedTeamId?: string;
  runnerRoot: string;
}

interface IdentityEntry {
  path: string;
  kind: string;
  size: number;
  sha256: string;
}

async function sha256File(filePath: string): Promise<{ size: number; sha256: string }> {
  const handle = await fsp.open(filePath, "r");
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error(`入口文件类型无效：${filePath}`);
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return { size: st.size, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

async function verifyReleaseIdentityEntries(appDir: string): Promise<void> {
  const identityFile = path.join(appDir, "kulo-release.identity.json");
  const raw = JSON.parse(await fsp.readFile(identityFile, "utf8")) as { entryFiles?: IdentityEntry[] };
  if (!Array.isArray(raw.entryFiles) || raw.entryFiles.length < 2) {
    throw new Error("候选版本缺少有效的启动清单。");
  }
  const realRoot = await fsp.realpath(appDir);
  for (const entry of raw.entryFiles) {
    if (entry.kind !== "file" || typeof entry.path !== "string") throw new Error("候选版本入口清单无效。");
    const target = path.resolve(realRoot, entry.path);
    const rel = path.relative(realRoot, target);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("候选版本入口路径越界。");
    const realTarget = await fsp.realpath(target);
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) throw new Error("候选版本入口指向外部。");
    const actual = await sha256File(realTarget);
    if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
      throw new Error(`候选版本入口摘要不匹配：${entry.path}`);
    }
  }
}

export function parseCodesignInfo(stderr: string): { isDeveloperId: boolean; teamId?: string; identifier?: string } {
  const isDeveloperId = /Authority=Developer ID Application:/m.test(stderr);
  const teamId = /^TeamIdentifier=([A-Z0-9]+)$/m.exec(stderr)?.[1];
  const identifier = /^Identifier=(.+)$/m.exec(stderr)?.[1]?.trim();
  return {
    isDeveloperId,
    ...(teamId && teamId !== "not set" ? { teamId } : {}),
    ...(identifier ? { identifier } : {}),
  };
}

async function readCodesignInfo(bundlePath: string): Promise<{ isDeveloperId: boolean; teamId?: string; identifier?: string }> {
  const res = await execFileAsync("/usr/bin/codesign", ["-dvv", bundlePath], { timeout: 15_000, maxBuffer: 1024 * 1024 });
  return parseCodesignInfo(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
}

export async function prepareAndVerifyDownloadedArtifact(opts: {
  version: string;
  tag: string;
  target: KuloUpdateTarget;
  installKind: KuloUpdateInstallKind;
  archivePath: string;
  currentAppPath?: string;
  expectedBundleId?: string;
  expectedTeamId?: string;
}): Promise<PreparedUpdateArtifact> {
  const expectedBundleId = opts.expectedBundleId ?? "io.kulo.desktop";
  const expectedTeamId = opts.expectedTeamId ?? DEFAULT_MAC_TEAM_ID;

  if (opts.installKind === "mac-bundle" && process.platform === "darwin") {
    const extractDir = path.join(path.dirname(opts.archivePath), "extracted");
    await fsp.rm(extractDir, { recursive: true, force: true });
    await fsp.mkdir(extractDir, { recursive: true, mode: 0o700 });
    await execFileAsync("/usr/bin/ditto", ["-x", "-k", opts.archivePath, extractDir], { timeout: 120_000 });
    const items = await fsp.readdir(extractDir, { withFileTypes: true });
    const appEntry = items.find((e) => e.isDirectory() && e.name.endsWith(".app"));
    if (!appEntry) throw new Error("更新包中未找到 macOS 应用目录。");
    const candidateApp = path.join(extractDir, appEntry.name);

    const bundleId = (await execFileAsync("/usr/bin/plutil", [
      "-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(candidateApp, "Contents/Info.plist"),
    ], { timeout: 10_000 })).stdout.trim();
    if (bundleId !== expectedBundleId) {
      throw new Error(`更新包应用标识不匹配（${bundleId}）。`);
    }

    await execFileAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict", candidateApp], {
      timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
    });
    const candidateSign = await readCodesignInfo(candidateApp);
    let requireDevId = false;
    if (opts.currentAppPath && existsSync(opts.currentAppPath)) {
      try {
        requireDevId = (await readCodesignInfo(opts.currentAppPath)).isDeveloperId;
      } catch {
        requireDevId = false;
      }
    }
    if (requireDevId && (!candidateSign.isDeveloperId || candidateSign.teamId !== expectedTeamId)) {
      throw new Error("拒绝将 Developer ID 正式签名应用降级为非正式签名版本。");
    }
    await verifyReleaseIdentityEntries(path.join(candidateApp, "Contents/Resources/app"));
    return {
      version: opts.version, tag: opts.tag, target: opts.target, installKind: opts.installKind,
      archivePath: opts.archivePath, extractedAppPath: candidateApp,
    };
  }

  if (opts.installKind === "win-nsis" && process.platform === "win32") {
    if (opts.currentAppPath && existsSync(opts.currentAppPath)) {
      const checkScript = `
        $cur = (Get-AuthenticodeSignature -LiteralPath $args[0]).Status;
        if ($cur -eq 'Valid') {
          $nxt = (Get-AuthenticodeSignature -LiteralPath $args[1]).Status;
          if ($nxt -ne 'Valid') { throw "Authenticode signature invalid: $nxt" }
        }
      `;
      await execFileAsync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", checkScript, opts.currentAppPath, opts.archivePath], {
        timeout: 30_000, windowsHide: true,
      });
    }
    return {
      version: opts.version, tag: opts.tag, target: opts.target, installKind: opts.installKind, archivePath: opts.archivePath,
    };
  }

  if (opts.installKind === "headless-runtime") {
    const extractDir = path.join(path.dirname(opts.archivePath), "extracted");
    await fsp.rm(extractDir, { recursive: true, force: true });
    await fsp.mkdir(extractDir, { recursive: true, mode: 0o700 });
    await execFileAsync("tar", ["-xzf", opts.archivePath, "-C", extractDir], { timeout: 120_000 });
    const entries = await fsp.readdir(extractDir, { withFileTypes: true });
    const rootDir = entries.find((e) => e.isDirectory()) ? path.join(extractDir, entries.find((e) => e.isDirectory())!.name) : extractDir;
    await verifyReleaseIdentityEntries(path.join(rootDir, "app"));
    return {
      version: opts.version, tag: opts.tag, target: opts.target, installKind: opts.installKind,
      archivePath: opts.archivePath, extractedAppPath: rootDir,
    };
  }

  if (opts.installKind === "linux-appimage" || opts.installKind === "linux-deb") {
    return {
      version: opts.version, tag: opts.tag, target: opts.target, installKind: opts.installKind, archivePath: opts.archivePath,
    };
  }

  throw new Error(`当前平台暂不支持自动应用此更新包（${opts.installKind}）。`);
}

/**
 * Install a verified `Kulo-Runtime` archive into `<installRoot>/releases/v<version>`
 * and atomically flip `<installRoot>/current`, retaining the active + previous version.
 */
export async function installHeadlessRuntimeRelease(opts: {
  archivePath: string;
  version: string;
  installRoot: string;
}): Promise<{ versionDir: string; currentLink: string; previousTarget?: string }> {
  const installRoot = path.resolve(opts.installRoot);
  const releasesDir = path.join(installRoot, "releases");
  const currentLink = path.join(installRoot, "current");
  await fsp.mkdir(releasesDir, { recursive: true, mode: 0o755 });

  const stageDir = path.join(releasesDir, `.stage-${opts.version}-${randomUUID()}`);
  const finalDir = path.join(releasesDir, `v${opts.version}`);
  await fsp.mkdir(stageDir, { recursive: true, mode: 0o755 });

  try {
    await execFileAsync("tar", ["-xzf", opts.archivePath, "-C", stageDir], { timeout: 120_000 });
    const items = await fsp.readdir(stageDir, { withFileTypes: true });
    const unpacked = items.length === 1 && items[0]!.isDirectory() ? path.join(stageDir, items[0]!.name) : stageDir;
    await verifyReleaseIdentityEntries(path.join(unpacked, "app"));

    if (existsSync(finalDir)) {
      const oldBackup = path.join(releasesDir, `.old-${opts.version}-${Date.now()}`);
      await fsp.rename(finalDir, oldBackup);
      try {
        await fsp.rename(unpacked, finalDir);
      } catch (err) {
        await fsp.rename(oldBackup, finalDir).catch(() => {});
        throw err;
      }
      await fsp.rm(oldBackup, { recursive: true, force: true }).catch(() => {});
    } else {
      await fsp.rename(unpacked, finalDir);
    }
  } finally {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }

  let previousTarget: string | undefined;
  try {
    previousTarget = await fsp.readlink(currentLink);
  } catch {
    previousTarget = undefined;
  }

  const tmpLink = path.join(installRoot, `.current-${randomUUID()}`);
  const relTarget = path.relative(installRoot, finalDir);
  await fsp.symlink(relTarget, tmpLink);
  await atomicReplaceFile(tmpLink, currentLink);

  // Retain active + previous release directory.
  const prevResolved = previousTarget ? path.resolve(installRoot, previousTarget) : undefined;
  for (const name of await fsp.readdir(releasesDir)) {
    if (!name.startsWith("v")) continue;
    const candidate = path.join(releasesDir, name);
    if (candidate === finalDir || candidate === prevResolved) continue;
    await fsp.rm(candidate, { recursive: true, force: true }).catch(() => {});
  }

  return { versionDir: finalDir, currentLink, ...(previousTarget ? { previousTarget } : {}) };
}

function renderDetachedUpdaterScript(): string {
  return String.raw`import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const execFileAsync = promisify(execFile);
const jobPath = process.argv[2];
const job = JSON.parse(await fsp.readFile(jobPath, "utf8"));
const logFile = path.join(job.runnerRoot, "updater.log");
const log = (msg) => {
  try { fs.appendFileSync(logFile, new Date().toISOString() + " " + msg + "\n", { mode: 0o600 }); } catch {}
};

function isAlive(pid) {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}
async function waitExit(pid, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() > end) throw new Error("等待旧进程退出超时：" + pid);
    await new Promise((r) => setTimeout(r, 200));
  }
}
const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const osaQuote = (s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

async function relocateAndSetBaseline(newAppPath, backupPath) {
  try {
    const newAppDir = path.join(newAppPath, "Contents/Resources/app");
    const req = createRequire(path.join(newAppDir, "package.json"));
    const rec = await import(pathToFileURL(req.resolve("@kulo/recovery")).href);
    const mgr = new rec.RecoveryManager(job.dataDir);
    const oldRoot = path.join(backupPath, "Contents/Resources/app");
    if (fs.existsSync(path.join(oldRoot, "kulo-release.identity.json"))) {
      const oldId = rec.readReleaseIdentity(oldRoot);
      const info = await mgr.inspect();
      if (info.releases.some((r) => r.id === oldId.id)) {
        await mgr.relocateRelease(oldId.id, oldRoot);
      }
    }
    const newId = rec.readReleaseIdentity(newAppDir);
    await mgr.initializeBaseline(newAppDir, newId);
    await mgr.schedule(newId.id);
    log("已登记新版本基线：" + newId.id);
  } catch (err) {
    log("基线同步跳过：" + (err?.message || String(err)));
  }
}

async function applyMac() {
  const dest = job.targetPath;
  const parentDir = path.dirname(dest);
  const appName = path.basename(dest, ".app");
  const staged = path.join(parentDir, "." + appName + ".stage-" + randomUUID() + ".app");
  const backup = path.join(parentDir, "." + appName + ".backup-" + Date.now() + ".app");
  const bootstrapFail = path.join(job.dataDir, "recovery", "bootstrap-failure.json");
  const prevFailMtime = fs.existsSync(bootstrapFail) ? fs.statSync(bootstrapFail).mtimeMs : 0;
  let movedBackup = false;

  try {
    try {
      await fsp.access(parentDir, fs.constants.W_OK);
      await execFileAsync("/usr/bin/ditto", [job.extractedAppPath, staged], { timeout: 120000 });
      await execFileAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict", staged], { timeout: 60000 });
      if (fs.existsSync(dest)) { await fsp.rename(dest, backup); movedBackup = true; }
      await fsp.rename(staged, dest);
    } catch (permErr) {
      if (permErr?.code !== "EACCES" && permErr?.code !== "EPERM") throw permErr;
      const sh = [
        "set -e",
        "/usr/bin/ditto " + shQuote(job.extractedAppPath) + " " + shQuote(staged),
        "/usr/bin/codesign --verify --deep --strict " + shQuote(staged),
        fs.existsSync(dest) ? "/bin/mv " + shQuote(dest) + " " + shQuote(backup) : "true",
        "/bin/mv " + shQuote(staged) + " " + shQuote(dest),
      ].join(" && ");
      await execFileAsync("/usr/bin/osascript", ["-e", "do shell script " + osaQuote(sh) + " with administrator privileges"], { timeout: 180000 });
      movedBackup = fs.existsSync(backup);
    }
    if (movedBackup) await relocateAndSetBaseline(dest, backup);
    await execFileAsync("/usr/bin/open", ["-a", dest, "--args", "--kulo-data-dir=" + job.dataDir], { timeout: 20000 });
    log("已拉起新版本：" + job.version);

    // Watch first 20s for catastrophic bootstrap failure and roll back if needed.
    const watchEnd = Date.now() + 20000;
    while (Date.now() < watchEnd) {
      await new Promise((r) => setTimeout(r, 1000));
      if (fs.existsSync(bootstrapFail)) {
        const curMtime = fs.statSync(bootstrapFail).mtimeMs;
        if (curMtime > prevFailMtime && movedBackup) {
          log("检测到新版本启动崩溃，开始自动回滚。");
          await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          await fsp.rename(backup, dest);
          await execFileAsync("/usr/bin/open", ["-a", dest, "--args", "--kulo-data-dir=" + job.dataDir]).catch(() => {});
          return;
        }
      }
    }
    // Clean up older backups, keep most recent one.
    const backups = (await fsp.readdir(parentDir))
      .filter((n) => n.startsWith("." + appName + ".backup-") && n.endsWith(".app"))
      .sort()
      .reverse();
    for (const old of backups.slice(1)) {
      await fsp.rm(path.join(parentDir, old), { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    log("macOS 替换失败：" + (err?.message || String(err)));
    await fsp.rm(staged, { recursive: true, force: true }).catch(() => {});
    if (movedBackup && !fs.existsSync(dest)) await fsp.rename(backup, dest).catch(() => {});
    throw err;
  }
}

async function applyAppImage() {
  const dest = job.targetPath;
  const tmp = dest + ".kulo-next-" + randomUUID();
  await fsp.copyFile(job.archivePath, tmp);
  await fsp.chmod(tmp, 0o755);
  await fsp.rename(tmp, dest);
  const child = spawn(dest, ["--kulo-data-dir=" + job.dataDir], { detached: true, stdio: "ignore" });
  child.unref();
}

async function applyDeb() {
  await execFileAsync("pkexec", ["dpkg", "-i", job.archivePath], { timeout: 180000 });
  const child = spawn(job.targetPath, ["--kulo-data-dir=" + job.dataDir], { detached: true, stdio: "ignore" });
  child.unref();
}

async function applyWinNsis() {
  const installDir = path.dirname(job.targetPath);
  await execFileAsync(job.archivePath, ["/S", "/D=" + installDir], { timeout: 180000, windowsHide: true });
  const child = spawn(job.targetPath, ["--kulo-data-dir=" + job.dataDir], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

try {
  log("开始应用更新 v" + job.version + " (" + job.installKind + ")");
  await waitExit(job.parentPid);
  if (job.hostPid) await waitExit(job.hostPid);
  if (job.installKind === "mac-bundle") await applyMac();
  else if (job.installKind === "linux-appimage") await applyAppImage();
  else if (job.installKind === "linux-deb") await applyDeb();
  else if (job.installKind === "win-nsis") await applyWinNsis();
  else throw new Error("不支持的安装类型：" + job.installKind);
  log("更新完成 v" + job.version);
} catch (err) {
  log("更新失败：" + (err?.stack || err?.message || String(err)));
  process.exitCode = 1;
} finally {
  await fsp.rm(jobPath, { force: true }).catch(() => {});
}
`;
}

/**
 * Copy the current `node` binary into `runnerRoot` (so it survives replacing the old app bundle)
 * and spawn the detached atomic replacement worker.
 */
export async function spawnDetachedDesktopUpdater(job: DetachedDesktopUpdateJob): Promise<{ runnerPid?: number; scriptPath: string }> {
  await fsp.mkdir(job.runnerRoot, { recursive: true, mode: 0o700 });
  const ext = process.platform === "win32" ? ".exe" : "";
  const runnerNode = path.join(job.runnerRoot, `node-runner${ext}`);
  await fsp.copyFile(job.nodePath, runnerNode);
  if (process.platform !== "win32") await fsp.chmod(runnerNode, 0o755);

  const scriptPath = path.join(job.runnerRoot, "apply-update.mjs");
  const jobPath = path.join(job.runnerRoot, `job-${randomUUID()}.json`);
  await fsp.writeFile(scriptPath, renderDetachedUpdaterScript(), { mode: 0o600 });
  await fsp.writeFile(jobPath, JSON.stringify(job, null, 2) + "\n", { mode: 0o600 });

  const child = spawn(runnerNode, [scriptPath, jobPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: job.runnerRoot,
  });
  child.unref();
  return { runnerPid: child.pid, scriptPath };
}
