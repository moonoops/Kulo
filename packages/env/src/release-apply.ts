import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  parseReleaseSemver,
  isHeadlessReleaseReceipt,
  type HeadlessReleaseReceipt,
  validateMacReleaseHealth,
  type KuloMacReleaseHealth,
  type KuloUpdateInstallKind,
  type KuloUpdateTarget,
} from "@kulo/protocol";
import {
  acquireReleaseOperationLock,
  assertMacReplacement,
  pinMacReplacement,
  provisionMacRescueKit,
  readReleaseIdentity,
  verifyInstalledRelease,
} from "@kulo/recovery";
import { DEFAULT_MAC_TEAM_ID } from "./release-updater.js";
import { handOffUpdate, renderDetachedUpdaterScript } from "./desktop-update-worker.js";
import { authorizeMacUpdate } from "./mac-update-owner.js";
import { HEADLESS_LAUNCH_FILES } from "./headless-restart.js";
import { atomicReplaceFile } from "./platform-fs.js";

const execFileAsync = promisify(execFile);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DESKTOP_INSTALL_KINDS = new Set<KuloUpdateInstallKind>([
  "mac-bundle",
  "linux-appimage",
  "linux-deb",
  "win-nsis",
]);

export interface PreparedUpdateArtifact {
  version: string;
  tag: string;
  target: KuloUpdateTarget;
  installKind: KuloUpdateInstallKind;
  archivePath: string;
  archiveSha256: string;
  archiveSize: number;
  extractedAppPath?: string;
  macReplacementPin?: string;
  macInventoryHash?: string;
}

export interface DetachedDesktopUpdateJob {
  installKind: KuloUpdateInstallKind;
  version: string;
  archivePath: string;
  archiveSha256: string;
  archiveSize: number;
  extractedAppPath?: string;
  macReplacementPin?: string;
  targetPath: string;
  dataDir: string;
  nodePath: string;
  parentPid: number;
  hostPid?: number;
  expectedBundleId?: string;
  expectedTeamId?: string;
  runnerRoot: string;
}

type PersistedDetachedDesktopUpdateJob = DetachedDesktopUpdateJob & {
  rescueKit?: string;
};

function assertNonEmptyString(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(message);
  return value;
}

function assertExpectedArchiveMeta(expected: { sha256: string; size: number } | undefined): { sha256: string; size: number } {
  if (!expected || typeof expected !== "object") {
    throw new Error("缺少已签名的更新包校验信息。");
  }
  const { sha256, size } = expected;
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) {
    throw new Error("更新包 SHA-256 校验值格式无效。");
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error("更新包预期大小无效。");
  }
  return { sha256, size };
}

function assertMacPinFormat(pin: unknown): string {
  if (typeof pin !== "string" || !SHA256_HEX_RE.test(pin)) {
    throw new Error("无法核实更新包与当前应用是否匹配。");
  }
  return pin;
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

async function verifyReleaseVersion(appDir: string, version?: string) {
  const identity = readReleaseIdentity(appDir);
  if (version !== undefined && identity.version !== version) throw new Error("更新包与请求的版本不一致。");
  await verifyInstalledRelease(appDir, identity);
  return identity;
}

const HEADLESS_OWNER = ".kulo-runtime-owner.json";

async function verifyHeadlessRuntime(root: string, version?: string) {
  if (!(await fsp.lstat(root)).isDirectory()) throw new Error("运行时目录无效。");
  const realRoot = await fsp.realpath(root);
  const identity = await verifyReleaseVersion(path.join(root, "app"), version);
  if (identity.platform !== "linux" || identity.arch !== process.arch) throw new Error("运行时平台不兼容。");
  const launchFiles = [];
  for (const file of HEADLESS_LAUNCH_FILES) {
    const full = path.join(root, file);
    if (!(await fsp.realpath(full)).startsWith(realRoot + path.sep)) throw new Error("运行时启动文件指向目录之外。");
    if (!file.endsWith(".js")) await fsp.access(full, fsp.constants.X_OK);
    launchFiles.push((await sha256File(full)).sha256);
  }
  const { dev, ino } = await fsp.lstat(root);
  return { formatVersion: 1, dev, ino, hash: identity.inventoryHash, launchFiles, dataVersion: identity.dataVersion };
}

async function readHeadlessOwner(root: string) {
  const file = path.join(root, HEADLESS_OWNER);
  const st = await fsp.lstat(file).catch((e) => { if (e.code !== "ENOENT") throw e; });
  if (!st) return;
  if (!st.isFile() || st.size > 2048 || st.nlink !== 1) throw new Error("运行时归属记录无效。");
  const contents = await fsp.readFile(file, "utf8");
  try { return JSON.parse(contents) as unknown; }
  catch (cause) { throw new Error("运行时归属记录无效。", { cause }); }
}

type RuntimeIdentity = Awaited<ReturnType<typeof verifyHeadlessRuntime>>;
type RuntimeSelection = { versionDir: string; identity: RuntimeIdentity; receipt: HeadlessReleaseReceipt };

function headlessReceipt(checked: RuntimeIdentity, archiveSha256: string): HeadlessReleaseReceipt {
  const [nodeHash, hostHash, entryHash] = checked.launchFiles;
  if (checked.launchFiles.length !== HEADLESS_LAUNCH_FILES.length || !nodeHash || !hostHash || !entryHash) {
    throw new Error("运行时启动文件校验和不完整。");
  }
  const runtimeSha256 = createHash("sha256")
    .update(JSON.stringify([
      checked.hash,
      nodeHash,
      hostHash,
      entryHash,
      checked.dataVersion,
      checked.dev,
      checked.ino,
    ]))
    .digest("hex");
  const receipt = { archiveSha256, runtimeSha256 };
  if (!isHeadlessReleaseReceipt(receipt)) throw new Error("运行时安装包校验和无效。");
  return receipt;
}

async function verifyHeadlessOwner(root: string, checked: RuntimeIdentity): Promise<HeadlessReleaseReceipt | undefined> {
  const marker = await readHeadlessOwner(root);
  if (marker === undefined) return undefined;
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) throw new Error("运行时归属记录无效。");
  const { archiveSha256, ...owner } = marker as Record<string, unknown>;
  if (!isDeepStrictEqual(owner, { ...checked, name: path.basename(root) })) {
    throw new Error("运行时的版本或启动文件已被替换。");
  }
  // Prior installations remain usable but cannot attest to an archive they never recorded.
  if (archiveSha256 === undefined) return undefined;
  if (typeof archiveSha256 !== "string") throw new Error("运行时归属记录无效。");
  return headlessReceipt(checked, archiveSha256);
}

async function verifyPreviousRuntime(root: string, selected?: RuntimeSelection): Promise<RuntimeIdentity> {
  const checked = await verifyHeadlessRuntime(root);
  const receipt = await verifyHeadlessOwner(root, checked);
  if (selected && !isDeepStrictEqual(receipt, selected.receipt)) throw new Error("更新包归属记录已更改。");
  return checked;
}

// Measure the files belonging to this process, even if current has since moved to another release.
export async function readRunningHeadlessReceipt(opts: {
  appRoot: string;
  nodePath: string;
  entryPath: string;
  version: string;
}): Promise<HeadlessReleaseReceipt | undefined> {
  if (!opts.version.trim()) throw new Error("运行时版本号无效。");
  const realAppRoot = await fsp.realpath(opts.appRoot);
  if (path.basename(realAppRoot) !== "app" || !(await fsp.lstat(realAppRoot)).isDirectory()) {
    throw new Error("运行中的应用目录不属于受管无头运行时。");
  }
  const root = path.dirname(realAppRoot);

  const checked = await verifyHeadlessRuntime(root, opts.version);
  const expectedNodePath = await fsp.realpath(path.join(root, HEADLESS_LAUNCH_FILES[0]));
  const expectedEntryPath = await fsp.realpath(path.join(root, HEADLESS_LAUNCH_FILES[2]));
  const realNodePath = await fsp.realpath(opts.nodePath);
  const realEntryPath = await fsp.realpath(opts.entryPath);
  if (realNodePath !== expectedNodePath) throw new Error("当前运行的 Node 可执行文件与当前运行时不一致。");
  if (realEntryPath !== expectedEntryPath) throw new Error("当前运行的入口文件与当前运行时不一致。");
  return await verifyHeadlessOwner(root, checked);
}

// The symlink alone doesn't identify a release. Same-version rebuilds have distinct directories.
export async function readHeadlessLaunch(installRoot: string, selected?: RuntimeSelection) {
  const currentLink = path.resolve(installRoot, "current");
  const target = await fsp.readlink(currentLink);
  const dir = path.resolve(installRoot, target);
  const releases = path.resolve(installRoot, "releases");
  if (path.dirname(dir) !== releases || !(await fsp.lstat(releases)).isDirectory() || (selected && selected.versionDir !== dir)) {
    throw new Error("当前启动目标已更改，未交接重启。");
  }
  const checked = await verifyPreviousRuntime(dir, selected);
  if ((selected && !isDeepStrictEqual(checked, selected.identity)) || await fsp.readlink(currentLink) !== target) {
    throw new Error("当前运行时已更改，未交接重启。");
  }
  return { currentLink, versionDir: await fsp.realpath(dir), launchFiles: checked.launchFiles };
}

async function pruneHeadlessRuntimes(releasesDir: string, retained: string[]) {
  for (const entry of await fsp.readdir(releasesDir, { withFileTypes: true })) {
    const root = path.join(releasesDir, entry.name);
    if (!entry.isDirectory() || !entry.name.startsWith("v") || retained.includes(root)) continue;
    try {
      if (!(await readHeadlessOwner(root))) continue; // Unmarked installations remain under manual control.
      await verifyPreviousRuntime(root);
      await fsp.rm(root, { recursive: true });
    } catch { process.emitWarning("跳过无法核实归属或无法清理的旧运行时。"); }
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

async function verifyArchiveDigest(
  archivePath: string,
  expected: { sha256: string; size: number },
): Promise<{ size: number; sha256: string }> {
  const { sha256, size } = assertExpectedArchiveMeta(expected);
  assertNonEmptyString(archivePath, "更新包路径无效。");
  const actual = await sha256File(archivePath);
  if (actual.size !== size || actual.sha256 !== sha256) {
    throw new Error("更新包校验失败：文件内容或大小与签名清单不匹配。");
  }
  return actual;
}

export async function prepareAndVerifyDownloadedArtifact(opts: {
  version: string;
  tag: string;
  target: KuloUpdateTarget;
  installKind: KuloUpdateInstallKind;
  archivePath: string;
  expectedArchive: { sha256: string; size: number; macHealth?: KuloMacReleaseHealth };
  currentAppPath?: string;
  expectedBundleId?: string;
  expectedTeamId?: string;
}): Promise<PreparedUpdateArtifact> {
  opts = { ...opts };
  const expectedArchive = assertExpectedArchiveMeta(opts.expectedArchive);
  const macInventoryHash = opts.installKind === "mac-bundle"
    ? validateMacReleaseHealth(opts.expectedArchive.macHealth, opts.version, expectedArchive.sha256).inventoryHash
    : undefined;
  const verifiedArchive = await verifyArchiveDigest(opts.archivePath, expectedArchive);
  const artifact: PreparedUpdateArtifact = {
    version: opts.version, tag: opts.tag, target: opts.target, installKind: opts.installKind,
    archivePath: opts.archivePath, archiveSha256: verifiedArchive.sha256, archiveSize: verifiedArchive.size,
  };
  const expectedBundleId = opts.expectedBundleId ?? "io.kulo.desktop";
  const expectedTeamId = opts.expectedTeamId ?? DEFAULT_MAC_TEAM_ID;

  if (opts.installKind === "mac-bundle" && process.platform === "darwin") {
    const currentAppPath = assertNonEmptyString(opts.currentAppPath, "macOS 更新缺少当前应用路径。");
    const extractDir = path.join(path.dirname(opts.archivePath), `extracted-${randomUUID()}`);
    await fsp.mkdir(extractDir, { mode: 0o700 });
    try {
      await execFileAsync("/usr/bin/ditto", ["-x", "-k", opts.archivePath, extractDir], { timeout: 120_000 });
      await verifyArchiveDigest(opts.archivePath, verifiedArchive);
      const items = await fsp.readdir(extractDir, { withFileTypes: true });
      const appEntries = items.filter((e) => e.isDirectory() && e.name.endsWith(".app"));
      if (appEntries.length === 0) throw new Error("更新包中未找到 macOS 应用目录。");
      if (appEntries.length > 1) throw new Error("更新包中包含多个 macOS 应用目录。");
      const candidateApp = path.join(extractDir, appEntries[0]!.name);

      const bundleId = (await execFileAsync("/usr/bin/plutil", [
        "-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(candidateApp, "Contents/Info.plist"),
      ], { timeout: 10_000 })).stdout.trim();
      if (bundleId !== expectedBundleId) {
        throw new Error(`更新包应用标识不匹配（${bundleId}）。`);
      }

      const candidateSign = await readCodesignInfo(candidateApp);
      if (!candidateSign.isDeveloperId || candidateSign.identifier !== expectedBundleId || candidateSign.teamId !== expectedTeamId) {
        throw new Error("更新包必须使用 Kulo 正式 Developer ID 签名。");
      }
      const macReplacementPin = assertMacPinFormat(await pinMacReplacement({
        target: currentAppPath,
        source: candidateApp,
        expectedVersion: opts.version,
        expectedInventoryHash: macInventoryHash,
      }));
      return { ...artifact, extractedAppPath: candidateApp, macReplacementPin, macInventoryHash };
    } catch (err) {
      await fsp.rm(extractDir, { recursive: true, force: true });
      throw err;
    }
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
    return artifact;
  }

  if (opts.installKind === "headless-runtime") {
    const extractDir = path.join(path.dirname(opts.archivePath), "extracted");
    await fsp.rm(extractDir, { recursive: true, force: true });
    await fsp.mkdir(extractDir, { recursive: true, mode: 0o700 });
    await execFileAsync("tar", ["-xzf", opts.archivePath, "-C", extractDir], { timeout: 120_000 });
    const entries = await fsp.readdir(extractDir, { withFileTypes: true });
    const rootDir = entries.length === 1 && entries[0]!.isDirectory() ? path.join(extractDir, entries[0]!.name) : extractDir;
    await verifyHeadlessRuntime(rootDir, opts.version);
    return { ...artifact, extractedAppPath: rootDir };
  }

  if (opts.installKind === "linux-appimage" || opts.installKind === "linux-deb") {
    return artifact;
  }

  throw new Error(`当前平台暂不支持自动应用此更新包（${opts.installKind}）。`);
}

export async function verifyPreparedDesktopUpdate(job: Pick<DetachedDesktopUpdateJob,
  "targetPath" | "extractedAppPath" | "archivePath" | "archiveSha256" | "archiveSize" | "version" | "installKind" | "macReplacementPin" | "dataDir"
>): Promise<void> {
  if (!job || typeof job !== "object") throw new Error("更新任务参数无效。");
  if (!DESKTOP_INSTALL_KINDS.has(job.installKind)) {
    throw new Error(`不支持的安装类型：${String(job.installKind)}`);
  }
  const version = assertNonEmptyString(job.version, "更新版本号无效。");
  const targetPath = assertNonEmptyString(job.targetPath, "目标安装路径无效。");
  await verifyArchiveDigest(job.archivePath, {
    sha256: job.archiveSha256,
    size: job.archiveSize,
  });
  if (job.installKind === "mac-bundle") {
    const extractedAppPath = assertNonEmptyString(job.extractedAppPath, "macOS 更新缺少已解压的应用目录。");
    const expectedPin = assertMacPinFormat(job.macReplacementPin);
    await assertMacReplacement({
      dataDir: job.dataDir,
      target: targetPath,
      source: extractedAppPath,
      expectedVersion: version,
      expectedPin,
    });
  }
}

/**
 * Install a verified `Kulo-Runtime` archive into `<installRoot>/releases/v<version>`
 * and atomically flip `<installRoot>/current`, retaining the active + previous version.
 */
export async function installHeadlessRuntimeRelease(opts: {
  archivePath: string;
  expectedArchive: { size: number; sha256: string };
  version: string;
  installRoot: string;
  signal?: AbortSignal;
}, handoff?: (selected: RuntimeSelection) => Promise<void>): Promise<{ versionDir: string; currentLink: string; previousTarget?: string }> {
  if (typeof opts.version !== "string" || !parseReleaseSemver(opts.version)) throw new Error("运行时版本号无效。");
  if (typeof opts.archivePath !== "string" || !opts.archivePath.trim()) throw new Error("更新包路径无效。");
  if (typeof opts.installRoot !== "string" || !opts.installRoot.trim()) throw new Error("运行时安装目录无效。");
  const expected = assertExpectedArchiveMeta(opts.expectedArchive);
  const installRoot = path.resolve(opts.installRoot);
  const releasesDir = path.join(installRoot, "releases");
  const currentLink = path.join(installRoot, "current");
  await fsp.mkdir(releasesDir, { recursive: true, mode: 0o755 });
  if (!(await fsp.lstat(releasesDir)).isDirectory()) throw new Error("运行时目录无效。");
  const release = acquireReleaseOperationLock(installRoot);
  const stageDir = path.join(releasesDir, `.stage-${randomUUID()}`);
  const tmpLink = path.join(installRoot, `.current-${randomUUID()}`);
  try {
    const previousTarget = await fsp.readlink(currentLink).catch((e) => { if (e.code !== "ENOENT") throw e; return undefined; });
    const previousDir = previousTarget && path.resolve(installRoot, previousTarget);
    if (previousDir && path.dirname(previousDir) !== releasesDir) throw new Error("旧运行时位于版本目录之外。");

    const srcStat = await fsp.stat(opts.archivePath);
    if (!srcStat.isFile()) throw new Error(`入口文件类型无效：${opts.archivePath}`);
    if (srcStat.size !== expected.size) throw new Error("更新包大小或 SHA-256 与预期不符。");

    await fsp.mkdir(stageDir, { mode: 0o700 });
    await fsp.chmod(stageDir, 0o700);
    const stagedArchive = path.join(stageDir, `.archive-${randomUUID()}.tar.gz`);
    await fsp.copyFile(opts.archivePath, stagedArchive, fsp.constants.COPYFILE_EXCL);
    await fsp.chmod(stagedArchive, 0o600);
    await verifyArchiveDigest(stagedArchive, expected);
    try {
      await execFileAsync("tar", ["-xzf", stagedArchive, "-C", stageDir], {
        timeout: 120_000, signal: opts.signal,
        // The SSH user's TAR_OPTIONS and PATH must not override extraction policy.
        ...(process.platform === "linux" && { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } }),
      });
    } finally {
      await fsp.rm(stagedArchive, { force: true });
    }
    const items = await fsp.readdir(stageDir, { withFileTypes: true });
    const unpacked = items.length === 1 && items[0]!.isDirectory() ? path.join(stageDir, items[0]!.name) : stageDir;
    const checked = await verifyHeadlessRuntime(unpacked, opts.version);
    opts.signal?.throwIfAborted();
    const previous = previousDir ? await verifyPreviousRuntime(previousDir) : undefined;
    if (previous && previous.dataVersion !== checked.dataVersion) {
      throw new Error("新旧版本的数据格式不兼容，已保留当前版本。");
    }

    // A rebuilt artifact may have exactly the same version. Never overwrite its predecessor.
    const preferred = path.join(releasesDir, `v${opts.version}`);
    const finalDir = existsSync(preferred) ? preferred + "-" + randomUUID() : preferred;
    const marker = { ...checked, name: path.basename(finalDir), archiveSha256: expected.sha256 };
    await fsp.writeFile(path.join(unpacked, HEADLESS_OWNER), JSON.stringify(marker), { flag: "wx", mode: 0o600 });
    await fsp.rename(unpacked, finalDir);
    const target = path.relative(installRoot, finalDir);
    await fsp.symlink(target, tmpLink);
    const currentTarget = await fsp.readlink(currentLink).catch(e => { if (e.code !== "ENOENT") throw e; return undefined; });
    if (currentTarget !== previousTarget) throw new Error("当前启动目标已更改，未切换版本。");
    await atomicReplaceFile(tmpLink, currentLink);
    // A failed handoff is still part of this install. Keep the same lock and leave the running process alone.
    if (handoff) {
      try {
        await handoff({ versionDir: finalDir, identity: checked, receipt: headlessReceipt(checked, expected.sha256) });
        if (await fsp.readlink(currentLink) !== target) throw new Error("交接时启动目标已更改。");
      } catch (failure) {
        try {
          if (previousDir && previousTarget) {
            const prior = await verifyPreviousRuntime(previousDir);
            if (!isDeepStrictEqual(prior, previous)) throw new Error("原运行时已更改。");
            await fsp.symlink(previousTarget, tmpLink);
          }
          if (await fsp.readlink(currentLink) !== target) throw new Error("启动目标已更改。");
          if (previousTarget) await atomicReplaceFile(tmpLink, currentLink);
          else await fsp.unlink(currentLink);
        } catch (restore) {
          throw new AggregateError([failure, restore], "启动目标已更改或无法恢复，已保留原进程，请核对版本后再重启。");
        }
        throw failure;
      }
    }
    await pruneHeadlessRuntimes(releasesDir, previousDir ? [finalDir, previousDir] : [finalDir])
      .catch(() => process.emitWarning("运行时已切换，旧版本暂未清理。"));
    return { versionDir: finalDir, currentLink, ...(previousTarget ? { previousTarget } : {}) };
  } finally {
    try { await Promise.all([fsp.rm(stageDir, { recursive: true, force: true }), fsp.rm(tmpLink, { force: true })]); }
    finally { release(); }
  }
}

// Capture only the scalar fields the detached worker actually uses.
function snapshotDetachedDesktopUpdateJob(job: DetachedDesktopUpdateJob): DetachedDesktopUpdateJob {
  const { installKind, version, archivePath, archiveSize, archiveSha256, extractedAppPath, macReplacementPin,
    targetPath, dataDir, nodePath, parentPid, hostPid, runnerRoot } = job;
  for (const value of [dataDir, runnerRoot, nodePath]) assertNonEmptyString(value, "更新运行路径无效。");
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0 ||
      (hostPid !== undefined && (!Number.isSafeInteger(hostPid) || hostPid <= 0))) {
    throw new Error("更新进程标识无效。");
  }
  return { installKind, version, archivePath, archiveSize, archiveSha256, targetPath, dataDir, nodePath,
    parentPid, hostPid, runnerRoot, ...(installKind === "mac-bundle" ? { extractedAppPath, macReplacementPin } : {}) };
}

/**
 * Copy the current `node` binary into `runnerRoot` (so it survives replacing the old app bundle)
 * and spawn the detached atomic replacement worker.
 */
export async function spawnDetachedDesktopUpdater(job: DetachedDesktopUpdateJob, beforeHandoff?: () => void): Promise<{ runnerPid?: number; scriptPath: string }> {
  const validated = snapshotDetachedDesktopUpdateJob(job);
  await verifyPreparedDesktopUpdate(validated);
  if (validated.installKind === "mac-bundle") {
    const approved = await authorizeMacUpdate(validated.targetPath, validated.version, validated.archiveSha256);
    if (approved !== true) throw Object.assign(new Error("本机已取消更新。"), { code: "desktop_update_cancelled" });
    // Local authentication is interactive. Check the exact two applications
    // and the archive again before creating any persistent handoff.
    await verifyPreparedDesktopUpdate(validated);
  }

  await fsp.mkdir(validated.runnerRoot, { recursive: true, mode: 0o700 });
  const ext = process.platform === "win32" ? ".exe" : "";
  const rescueKit = validated.installKind === "mac-bundle"
    ? assertNonEmptyString(await provisionMacRescueKit(validated.dataDir, validated.targetPath), "macOS 救援运行环境准备失败。")
    : undefined;
  const runnerNode = rescueKit ? path.join(rescueKit, "node") : path.join(validated.runnerRoot, `node-runner${ext}`);
  if (!rescueKit) {
    await fsp.copyFile(validated.nodePath, runnerNode);
    if (process.platform !== "win32") await fsp.chmod(runnerNode, 0o755);
  }

  const persistedJob: PersistedDetachedDesktopUpdateJob = {
    ...validated,
    ...(rescueKit !== undefined ? { rescueKit } : {}),
  };
  const jobBytes = Buffer.from(JSON.stringify(persistedJob, null, 2) + "\n", "utf8");
  const jobSha256 = createHash("sha256").update(jobBytes).digest("hex");

  const runId = randomUUID();
  const scriptPath = path.join(validated.runnerRoot, `apply-update-${runId}.mjs`);
  const jobPath = path.join(validated.runnerRoot, `job-${runId}.json`);
  try {
    await fsp.writeFile(scriptPath, renderDetachedUpdaterScript(), { flag: "wx", mode: 0o600 });
    await fsp.writeFile(jobPath, jobBytes, { flag: "wx", mode: 0o600 });

    const child = spawn(runnerNode, [scriptPath, jobPath, jobSha256], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      cwd: validated.runnerRoot,
    });
    await handOffUpdate(child, jobSha256, beforeHandoff);
    child.unref();
    return { runnerPid: child.pid, scriptPath };
  } catch (err) {
    await Promise.all([
      fsp.rm(scriptPath, { force: true }),
      fsp.rm(jobPath, { force: true }),
    ]).catch(() => {});
    throw err;
  }
}
