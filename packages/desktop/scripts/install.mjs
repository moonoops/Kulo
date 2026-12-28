import fs from "node:fs/promises";
import { dirname, isAbsolute, join, parse } from "node:path";
import os from "node:os";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  APP_ID, APP_NAME, check, copyTree, importPkg, isDirectRun, listRunningMacApps, lstatOptional, readMacBundleId, rmForce, run,
} from "./payload.mjs";
import { packageMacApp, verifyMacApp } from "./package-mac.mjs";
import { pruneInstallerBackups, recordInstallerBackup } from "./installer-history.mjs";

const binOf = (b) => join(b, "Contents/MacOS", APP_NAME), appOf = (b) => join(b, "Contents/Resources/app");
const isRunning = async (b) => (await listRunningMacApps()).includes(binOf(b));

async function stopInstalledApp(bundle, dataDir) {
  if (!await isRunning(bundle)) return;
  await run(binOf(bundle), ["--kulo-quit", `--kulo-data-dir=${dataDir}`], { timeout: 20_000 });
  for (const end = Date.now() + 20_000; await isRunning(bundle); await new Promise((r) => setTimeout(r, 250))) {
    check(Date.now() < end, "Kulo 仍在保存任务，请退出应用后重新安装。");
  }
}
export async function installMacApp(opts = {}) {
  check(process.platform === "darwin", "当前安装脚本仅支持 macOS。");
  const dest = opts.destination ?? `/Applications/${APP_NAME}.app`, dataDir = opts.dataDir ?? join(os.homedir(), "Library/Application Support", APP_NAME);
  check(isAbsolute(dest) && isAbsolute(dataDir) && parse(dest).root !== dest && parse(dataDir).root !== dataDir, "安装位置和数据目录必须是独立绝对路径。");
  const source = opts.source ?? await packageMacApp({ signIdentity: opts.signIdentity, skipNotarize: opts.skipNotarize });
  await verifyMacApp(source);
  const rec = await importPkg(join(appOf(source), "package.json"), "@kulo/recovery"), mgr = new rec.RecoveryManager(dataDir);
  let oldId;
  const prev = await lstatOptional(dest);
  if (prev) {
    check(prev.isDirectory() && !prev.isSymbolicLink(), `${dest} 不是可替换的 Kulo 应用。`);
    check(await readMacBundleId(dest) === APP_ID, `${dest} 已存在其他应用，未执行覆盖。`);
    await stopInstalledApp(dest, dataDir);
    const oldRoot = appOf(dest);
    if (await lstatOptional(join(oldRoot, "kulo-release.identity.json"))) oldId = rec.readReleaseIdentity(oldRoot);
  }
  const staged = join(dirname(dest), `.${APP_NAME}.install-${randomUUID()}.app`);
  const backup = join(dirname(dest), `.${APP_NAME}.backup-${Date.now()}.app`);
  let moved = false, installed = false, relocated = false;
  try {
    await copyTree(source, staged, { errorOnExist: true, force: false, mode: constants.COPYFILE_FICLONE });
    await verifyMacApp(staged);
    if (prev) { await fs.rename(dest, backup); moved = true; await recordInstallerBackup(backup); }
    await fs.rename(staged, dest); installed = true;
    await verifyMacApp(dest);
    if (oldId && (await mgr.inspect()).releases.some((r) => r.id === oldId.id)) { await mgr.relocateRelease(oldId.id, appOf(backup)); relocated = true; }
  } catch (e) {
    if (installed) await rmForce(dest, true);
    if (moved) await fs.rename(backup, dest);
    if (relocated) await mgr.relocateRelease(oldId.id, appOf(dest));
    await rmForce(`${backup}.kulo-backup.json`);
    throw e;
  } finally { await rmForce(staged, true); }
  try {
    check(!(await mgr.inspect()).warnings.length, "恢复索引需要检查，已保留旧应用备份。");
    await mgr.withOfflineMaintenance((rs) => pruneInstallerBackups(dest, rs.map((r) => r.root)));
  } catch (e) { console.warn(`已安装，旧应用备份清理未完成：${e instanceof Error ? e.message : "未知清理错误"}`); }
  console.log(`已安装：${dest}`);
  if (moved) console.log(`旧版本备份：${backup}`);
  if (opts.launch) {
    const env = { ...process.env };
    for (const k of ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"]) delete env[k];
    await run("/usr/bin/open", ["-a", dest, "--args", `--kulo-data-dir=${dataDir}`], { env });
  }
  return dest;
}
if (isDirectRun(import.meta.url)) {
  installMacApp({
    launch: process.argv.includes("--launch"),
    skipNotarize: process.argv.includes("--skip-notarize") || process.env.KULO_SKIP_NOTARIZE === "1",
  }).catch((e) => {
    console.error(e instanceof Error ? e.message : "Kulo 安装失败。"); process.exitCode = 1;
  });
}
