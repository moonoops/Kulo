import fs from "node:fs";
import fsp from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { RecoveryManager } from "./manager.js";
import { compatibleDesktopStorage } from "./data-format.js";
import {
  asObj, atomicJson, fail, fileDigest, HASH_RE, inside, isPlainDir, isPlainFile, isStr, readJson, readReleaseIdentity,
  RecoveryError, sha256, verifyInstalledRelease, verifyReleaseIdentity,
} from "./manifest.js";
import { checkMacSignature, copyMacApplication } from "./mac-signature.js";

const appOf = (bundle: string) => join(bundle, "Contents/Resources/app");
const backupMarker = (bundle: string) => bundle + ".kulo-backup.json";
const uidMatches = (s: fs.Stats) => !process.getuid || s.uid === process.getuid();
const isBackup = (path: string) => /^\.Kulo\.backup-[0-9]+\.app$/.test(basename(path));

export function recordMacBackup(bundle: string) { writeBackupMarker(bundle, bundle); }
function writeBackupMarker(bundle: string, original: string, replacement?: string): void {
  const st = fs.lstatSync(original);
  if (!isBackup(bundle) || !isPlainDir(st) || !uidMatches(st)) fail("unowned_backup", "旧应用备份归属无效。");
  const next = replacement && fs.lstatSync(replacement);
  atomicJson(backupMarker(bundle), {
    ...(next ? { replacementDev: next.dev, replacementIno: next.ino } : {}),
    formatVersion: 1, appId: "io.kulo.desktop", basename: basename(bundle), createdAt: Date.now(), dev: st.dev, ino: st.ino,
  });
}

function assertOwnedBackup(bundle: string) {
  const error = () => fail("unowned_backup", "只能使用已登记的 Kulo 应用备份。");
  const dir = fs.lstatSync(bundle, { throwIfNoEntry: false });
  const file = fs.lstatSync(backupMarker(bundle), { throwIfNoEntry: false });
  if (!isBackup(bundle) || !dir || !isPlainDir(dir) || !uidMatches(dir) ||
      !file || !isPlainFile(file) || !uidMatches(file) || file.nlink !== 1) return error();
  const marker = asObj(readJson(backupMarker(bundle), 4096));
  if (marker.formatVersion !== 1 || marker.appId !== "io.kulo.desktop" || marker.basename !== basename(bundle) ||
      marker.dev !== dir.dev || marker.ino !== dir.ino || !Number.isSafeInteger(marker.createdAt)) error();
  return marker;
}

/** No execution of code supplied by the candidate or the backup during verification. */
export async function verifyMacApplication(bundle: string) {
  if (!isPlainDir(await fsp.lstat(bundle))) fail("unsafe_release_root", "应用目录无效。");
  await checkMacSignature(bundle);
  const real = await fsp.realpath(bundle);
  for (const rel of ["MacOS/Kulo", "Resources/runtime/node", "Resources/runtime/kulo-rescue", "Resources/runtime/recovery/bin.js"]) {
    const file = join(bundle, "Contents", rel);
    if (!isPlainFile(await fsp.lstat(file)) || !inside(real, await fsp.realpath(file))) fail("unsafe_release_root", "应用启动文件无效。");
    if (!rel.endsWith(".js")) await fsp.access(file, fs.constants.X_OK);
  }
  const root = appOf(bundle);
  if (await fsp.realpath(root) !== appOf(real)) fail("unsafe_release_root", "应用资源目录无效。");
  const identity = readReleaseIdentity(root);
  await verifyInstalledRelease(root, identity);
  return identity;
}

export async function restoreMacApplication(dataDir: string, backupPath: string, apply: boolean, sameUpdateOnly = false) {
  if (!isAbsolute(backupPath)) fail("invalid_arguments", "请指定已登记的应用备份绝对路径。");
  const parent = await fsp.realpath(dirname(backupPath)), backup = join(parent, basename(backupPath));
  const target = join(parent, "Kulo.app");
  const stage = join(parent, ".Kulo.restore-" + randomUUID() + ".app");
  const quarantine = join(parent, ".Kulo.failed-" + randomUUID() + ".app");
  const owner = assertOwnedBackup(backup);
  const identity = await verifyMacApplication(backup);
  const mgr = new RecoveryManager(dataDir, {
    shellVersion: identity.shellVersion, nodeMajor: identity.nodeMajor,
    protocolVersion: identity.protocolVersion, dataVersion: identity.dataVersion,
  });
  if (inside(target, mgr.dataDir) || inside(backup, mgr.dataDir)) fail("invalid_data_directory", "应用与数据目录必须分开。");
  const inspect = await mgr.inspect();
  const priorIds = new Set(inspect.releases.filter(r => !r.managed && r.root === appOf(target)).map(r => r.id));
  function checkDestination() {
    const st = fs.lstatSync(target, { throwIfNoEntry: false });
    const tracked = !!st && st.dev === owner.replacementDev && st.ino === owner.replacementIno;
    if (sameUpdateOnly && !tracked) fail("release_changed", "应用已再次变化，请手动核对备份。");
    if (!st) return { exists: false, tracked, dev: null, ino: null };
    if (!isPlainDir(st) || !uidMatches(st) || (!tracked && !priorIds.has(readReleaseIdentity(appOf(target)).id))) {
      fail("unsafe_release_root", "无法核实待隔离的应用，原有文件已保留。");
    }
    return { exists: true, tracked, dev: st.dev, ino: st.ino };
  }
  const before = checkDestination();
  await mgr.restoreDesktopBaseline({
    id: identity.id, backupRoot: appOf(backup), destination: appOf(target), quarantine: appOf(quarantine),
    apply, sameReplacement: before.tracked, missingDestination: !before.exists,
    install: async () => {
      let moved = false, installed = false;
      const undo = async () => {
        if (installed) await fsp.rename(target, stage);
        if (moved) await fsp.rename(quarantine, target);
      };
      try {
        assertOwnedBackup(backup);
        await copyMacApplication(backup, stage);
        const staged = await verifyMacApplication(stage);
        if (staged.inventoryHash !== identity.inventoryHash) fail("release_changed", "备份在复制期间发生变化。");
        const current = checkDestination();
        if (current.dev !== before.dev || current.ino !== before.ino) fail("release_changed", "应用已变化，已停止恢复。");
        if (current.exists) { await fsp.rename(target, quarantine); moved = true; }
        await fsp.rename(stage, target); installed = true;
        await checkMacSignature(target);
        return undo;
      } catch (err) { await undo(); throw err; }
      finally { await fsp.rm(stage, { recursive: true, force: true }); }
    },
  });
  return apply ? { applied: true, restored: identity.id, restartRequired: true } : { applied: false, verified: identity.id };
}

type BundleIdentity = Awaited<ReturnType<typeof verifyMacApplication>>;
interface VerifiedBundle {
  dev: bigint;
  ino: bigint;
  identity: BundleIdentity;
  seals: string;
}

function assertPinFormat(pin: unknown): asserts pin is string {
  if (!isStr(pin, HASH_RE)) fail("release_changed", "未能核实要替换的应用和更新包。");
}

function assertCompatible(installed: BundleIdentity, candidate: BundleIdentity, expectedVersion?: string): void {
  if (candidate.arch !== installed.arch || candidate.platform !== installed.platform ||
      (expectedVersion !== undefined && candidate.version !== expectedVersion)) {
    fail("incompatible_release", "候选版本或平台不兼容，已停止替换。");
  }
  if (!compatibleDesktopStorage(installed, candidate)) {
    fail("incompatible_release", "无法确认两个版本能读写同一份数据。已停止替换，请先在副本验证迁移和回退。");
  }
}

async function statPlainDir(dir: string): Promise<fs.BigIntStats> {
  const st = await fsp.lstat(dir, { bigint: true });
  if (!isPlainDir(st)) fail("unsafe_release_root", "应用目录无效。");
  return st;
}

async function resolveTargetBundle(targetPath: string): Promise<string> {
  if (typeof targetPath !== "string" || !isAbsolute(targetPath) || basename(targetPath) !== "Kulo.app") {
    fail("unsafe_release_root", "只能替换现有 Kulo.app。");
  }
  const parent = await fsp.realpath(dirname(targetPath));
  const target = join(parent, "Kulo.app");
  if (!isPlainDir(await fsp.lstat(target)) || await fsp.realpath(target) !== target) {
    fail("unsafe_release_root", "应用目录无效。");
  }
  return target;
}

function resolveSourceBundle(sourcePath: string): string {
  if (typeof sourcePath !== "string" || !sourcePath) fail("unsafe_release_root", "候选应用目录无效。");
  return resolve(sourcePath);
}

// The Hub inventory alone cannot distinguish two signed desktop shells with the same payload.
async function readBundleSeals(bundle: string): Promise<string> {
  const root = await fsp.realpath(bundle);
  const files = ["Contents/MacOS/Kulo", "Contents/_CodeSignature/CodeResources", "Contents/Info.plist"];
  const seals = await Promise.all(files.map(async rel => {
    const file = join(root, rel);
    const before = await fsp.lstat(file, { bigint: true });
    if (!isPlainFile(before) || await fsp.realpath(file) !== file) {
      fail("unsafe_release_root", "应用签名或清单文件路径无效。");
    }
    const digest = await fileDigest(file);
    const after = await fsp.lstat(file, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) {
      fail("release_changed", "应用文件在校验期间发生变化。");
    }
    return digest.sha256;
  }));
  return sha256(JSON.stringify(seals));
}

async function inspectBundle(bundle: string): Promise<VerifiedBundle> {
  const before = await statPlainDir(bundle);
  const identity = await verifyMacApplication(bundle);
  const seals = await readBundleSeals(bundle);
  const after = await statPlainDir(bundle);
  if (after.dev !== before.dev || after.ino !== before.ino) {
    fail("release_changed", "应用目录在校验期间发生变化。");
  }
  return { dev: before.dev, ino: before.ino, identity, seals };
}

function replacementFingerprint(target: string, installed: VerifiedBundle, candidate: VerifiedBundle): string {
  const binding = (app: VerifiedBundle) => [app.identity.id, app.identity.inventoryHash, app.seals];
  return sha256(JSON.stringify([
    "mac-replacement-v1", target, String(installed.dev), String(installed.ino),
    binding(installed), binding(candidate),
  ]));
}

async function recheckBundle(
  bundle: string,
  expected: VerifiedBundle,
  opts: { checkInode: boolean },
): Promise<void> {
  let before: fs.BigIntStats;
  try { before = await statPlainDir(bundle); } catch { fail("release_changed", "应用目录已变化，已停止替换。"); }
  if (opts.checkInode && (before.dev !== expected.dev || before.ino !== expected.ino)) {
    fail("release_changed", "应用目录已变化，已停止替换。");
  }
  let seals: string;
  try { seals = await readBundleSeals(bundle); } catch { fail("release_changed", "应用签名或清单文件已变化，已停止替换。"); }
  if (seals !== expected.seals) {
    fail("release_changed", "应用签名或清单文件已变化，已停止替换。");
  }
  try {
    const real = await fsp.realpath(bundle);
    const root = appOf(bundle);
    if (await fsp.realpath(root) !== appOf(real)) fail("release_changed", "应用资源目录已变化，已停止替换。");
    const currentId = readReleaseIdentity(root);
    if (currentId.id !== expected.identity.id || currentId.inventoryHash !== expected.identity.inventoryHash) {
      fail("release_changed", "应用版本身份已变化，已停止替换。");
    }
    await verifyReleaseIdentity(root, expected.identity);
  } catch (err) {
    if (err instanceof RecoveryError && err.code === "release_changed") throw err;
    fail("release_changed", "应用内容已变化，已停止替换。");
  }
  let after: fs.BigIntStats;
  try { after = await statPlainDir(bundle); } catch { fail("release_changed", "应用目录已变化，已停止替换。"); }
  if (after.dev !== before.dev || after.ino !== before.ino) {
    fail("release_changed", "应用目录已变化，已停止替换。");
  }
}

interface MacReplacement {
  target: string; source: string; expectedVersion?: string; expectedInventoryHash?: string;
}

async function inspectReplacement(opts: MacReplacement) {
  const { target: targetPath, source: sourcePath, expectedVersion, expectedInventoryHash } = opts;
  const source = resolveSourceBundle(sourcePath);
  const target = await resolveTargetBundle(targetPath);
  const installed = await inspectBundle(target);
  const candidate = await inspectBundle(source);
  assertCompatible(installed.identity, candidate.identity, expectedVersion);
  if (expectedInventoryHash !== undefined && candidate.identity.inventoryHash !== expectedInventoryHash) {
    fail("incompatible_release", "待安装的应用与通过对话验证的版本不一致，已停止替换。");
  }
  return { target, installed, candidate, pin: replacementFingerprint(target, installed, candidate) };
}

export async function pinMacReplacement(opts: MacReplacement): Promise<string> {
  return (await inspectReplacement(opts)).pin;
}

function desktopManager(dataDir: string, target: string, identity: BundleIdentity) {
  const { shellVersion, nodeMajor, protocolVersion, dataVersion } = identity;
  const mgr = new RecoveryManager(dataDir, { shellVersion, nodeMajor, protocolVersion, dataVersion });
  if (inside(target, mgr.dataDir)) fail("invalid_data_directory", "应用与数据目录必须分开。");
  return mgr;
}

export async function assertMacReplacement(opts: MacReplacement & { dataDir: string; expectedPin: string }): Promise<void> {
  const { dataDir, expectedPin } = opts;
  assertPinFormat(expectedPin);
  const { target, installed, candidate, pin } = await inspectReplacement(opts);
  if (pin !== expectedPin) fail("release_changed", "安装目标或更新包已经变化，请重新检查更新。");
  desktopManager(dataDir, target, installed.identity).assertDesktopBaseline({
    id: installed.identity.id, currentRoot: appOf(target), next: candidate.identity,
  });
}

/** Called from the trusted installer or the pre-update detached rescue runtime. */
export async function replaceMacApplication(opts: {
  dataDir: string; target: string; source: string; expectedVersion?: string; expectedPin: string;
}): Promise<{ backup: string; releaseId: string }> {
  opts = { ...opts };
  assertPinFormat(opts.expectedPin);
  const target = await resolveTargetBundle(opts.target);
  const source = resolveSourceBundle(opts.source);
  const parent = dirname(target);
  const stage = join(parent, ".Kulo.stage-" + randomUUID() + ".app");
  const backup = join(parent, ".Kulo.backup-" + Date.now() + ".app");
  const installed = await inspectBundle(target);
  const mgr = desktopManager(opts.dataDir, target, installed.identity);
  await fsp.access(parent, fs.constants.W_OK);
  try {
    await statPlainDir(source);
    await copyMacApplication(source, stage);
    const candidate = await inspectBundle(stage);
    if (replacementFingerprint(target, installed, candidate) !== opts.expectedPin) {
      fail("release_changed", "安装目标或更新包已变化，已停止替换。");
    }
    assertCompatible(installed.identity, candidate.identity, opts.expectedVersion);
    await mgr.preserveDesktopBaseline({
      id: installed.identity.id, currentRoot: appOf(target), next: candidate.identity, backupRoot: appOf(backup),
      replace: async () => {
        let moved = false, applied = false, marked = false;
        const undo = async () => {
          if (applied) await fsp.rename(target, stage);
          if (moved) await fsp.rename(backup, target);
          if (marked) await fsp.rm(backupMarker(backup), { force: true });
        };
        try {
          if (fs.existsSync(backup) || fs.existsSync(backupMarker(backup))) fail("recovery_busy", "已有同名备份，已停止替换。");
          await recheckBundle(source, candidate, { checkInode: false });
          await recheckBundle(stage, candidate, { checkInode: true });
          await recheckBundle(target, installed, { checkInode: true });
          // Persist ownership first so a power loss between the renames is recoverable.
          writeBackupMarker(backup, target, stage); marked = true;
          await fsp.rename(target, backup); moved = true;
          assertOwnedBackup(backup);
          await fsp.rename(stage, target); applied = true;
          await checkMacSignature(target);
          await checkMacSignature(backup);
          await recheckBundle(backup, installed, { checkInode: true });
          await recheckBundle(target, candidate, { checkInode: true });
          await verifyInstalledRelease(appOf(target), candidate.identity);
          return undo;
        } catch (err) { await undo(); throw err; }
      },
    });
    // A same-version reinstall can have a different payload. Bind startup to the
    // identity verified under the replacement lock, not the displayed version.
    return { backup, releaseId: candidate.identity.id };
  } finally { await fsp.rm(stage, { recursive: true, force: true }); }
}
