import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { APP_ID, APP_NAME, copyTree, lstatOptional, readMacBundleId, run } from "./payload.mjs";
import { packageMacApp, verifyMacApp } from "./package-mac.mjs";
import { pruneInstallerBackups, recordInstallerBackup } from "./installer-history.mjs";

const isRunning = async (bundle) =>
  (await run("/bin/ps", ["-axo", "comm="])).stdout.split("\n")
    .some((l) => l.trim() === path.join(bundle, `Contents/MacOS/${APP_NAME}`));

async function stopInstalledApp(bundle, dataDir) {
  if (!await isRunning(bundle)) return;
  await run(path.join(bundle, `Contents/MacOS/${APP_NAME}`), ["--kulo-quit", `--kulo-data-dir=${dataDir}`], { timeout: 20_000 });
  const deadline = Date.now() + 20_000;
  while (await isRunning(bundle)) {
    if (Date.now() >= deadline) throw new Error("Kulo Dev 仍在保存任务，请退出应用后重新安装。");
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function installMacApp(opts = {}) {
  if (process.platform !== "darwin") throw new Error("当前安装脚本仅支持 macOS。");
  const destination = opts.destination ?? `/Applications/${APP_NAME}.app`;
  const dataDir = opts.dataDir ?? path.join(os.homedir(), "Library/Application Support", APP_NAME);
  if (!path.isAbsolute(destination) || !path.isAbsolute(dataDir) ||
      path.parse(destination).root === destination || path.parse(dataDir).root === dataDir) {
    throw new Error("安装位置和数据目录必须是独立绝对路径。");
  }
  const source = opts.source ?? await packageMacApp({ signIdentity: opts.signIdentity });
  await verifyMacApp(source);
  const recoveryApi = await import(pathToFileURL(createRequire(path.join(source, "Contents/Resources/app/package.json")).resolve("@kulo/recovery")).href);
  const manager = new recoveryApi.RecoveryManager(dataDir);
  let oldIdentity;
  const prevStat = await lstatOptional(destination);
  if (prevStat) {
    if (!prevStat.isDirectory() || prevStat.isSymbolicLink()) throw new Error(`${destination} 不是可替换的开发版应用。`);
    if (await readMacBundleId(destination) !== APP_ID) throw new Error(`${destination} 已存在其他应用，未执行覆盖。`);
    await stopInstalledApp(destination, dataDir);
    const oldRoot = path.join(destination, "Contents/Resources/app");
    if (await lstatOptional(path.join(oldRoot, "kulo-release.identity.json"))) oldIdentity = recoveryApi.readReleaseIdentity(oldRoot);
  }
  const staged = path.join(path.dirname(destination), `.${APP_NAME}.install-${randomUUID()}.app`);
  const backup = path.join(path.dirname(destination), `.${APP_NAME}.backup-${Date.now()}.app`);
  let moved = false, installed = false, relocated = false;
  try {
    await copyTree(source, staged, { errorOnExist: true, force: false, mode: constants.COPYFILE_FICLONE });
    await verifyMacApp(staged);
    if (prevStat) { await fs.rename(destination, backup); moved = true; await recordInstallerBackup(backup); }
    await fs.rename(staged, destination);
    installed = true;
    await verifyMacApp(destination);
    if (oldIdentity && (await manager.inspect()).releases.some((r) => r.id === oldIdentity.id)) {
      await manager.relocateRelease(oldIdentity.id, path.join(backup, "Contents/Resources/app"));
      relocated = true;
    }
  } catch (e) {
    if (installed) await fs.rm(destination, { recursive: true, force: true });
    if (moved) await fs.rename(backup, destination);
    if (relocated) await manager.relocateRelease(oldIdentity.id, path.join(destination, "Contents/Resources/app"));
    await fs.rm(`${backup}.kulo-backup.json`, { force: true });
    throw e;
  } finally { await fs.rm(staged, { recursive: true, force: true }); }
  try {
    if ((await manager.inspect()).warnings.length) throw new Error("恢复索引需要检查，已保留旧应用备份。");
    await manager.withOfflineMaintenance((releases) => pruneInstallerBackups(destination, releases.map((r) => r.root)));
  } catch (e) { console.warn(`已安装，旧应用备份清理未完成：${e instanceof Error ? e.message : "未知清理错误"}`); }
  console.log(`已安装：${destination}`);
  if (moved) console.log(`旧版本备份：${backup}`);
  if (opts.launch) {
    const env = { ...process.env };
    for (const k of ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"]) delete env[k];
    await run("/usr/bin/open", ["-a", destination, "--args", `--kulo-data-dir=${dataDir}`], { env });
  }
  return destination;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  installMacApp({ launch: process.argv.includes("--launch") }).catch((e) => {
    console.error(e instanceof Error ? e.message : "Kulo Dev 安装失败。");
    process.exitCode = 1;
  });
}
