import fs from "node:fs";
import fsp from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dataDirectory, fail, inside, isPlainDir, isPlainFile, privateDirectory } from "./manifest.js";
import { verifyMacApplication } from "./mac-rescue.js";

const run = promisify(execFile);

/** Keep a standalone Node and the trusted recovery CLI outside both installation slots. */
export async function provisionMacRescueKit(dataDir: string, bundle: string): Promise<string> {
  const app = await fsp.realpath(bundle);
  const base = dataDirectory(dataDir);
  if (inside(app, base)) fail("invalid_data_directory", "救援目录不能位于应用内。");
  try {
    await fsp.access(dirname(app), fs.constants.W_OK);
    if (process.getuid && (await fsp.lstat(app)).uid !== process.getuid()) throw new Error("not owned");
  } catch {
    fail("manual_update_required", "当前安装位置需要管理员权限。请由管理员保留旧版后使用正式签名的 Kulo 安装包手动更新，恢复旧版也需要管理员权限。");
  }
  await verifyMacApplication(app);
  const runtime = join(app, "Contents/Resources/runtime");
  const recovery = join(base, "recovery"), kits = join(recovery, "rescue-kits");
  for (const dir of [base, recovery, kits]) privateDirectory(dir);
  const kit = await fsp.mkdtemp(join(kits, "kit-"));
  const link = join(recovery, ".rescue-" + randomUUID());
  const copy = async (source: string, dir: string) => {
    const st = await fsp.lstat(source);
    if (!isPlainFile(st)) fail("unsafe_release_root", "救援文件必须为普通文件。");
    await fsp.copyFile(source, join(dir, basename(source)), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  };
  try {
    const lib = join(kit, "recovery"), old = join(runtime, "recovery");
    await fsp.mkdir(lib, { mode: 0o700 });
    if (!isPlainDir(await fsp.lstat(old)) || await fsp.realpath(old) !== old) fail("unsafe_release_root", "救援运行时目录无效。");
    for (const name of ["node", "kulo-rescue", "NODE-LICENSE"]) await copy(join(runtime, name), kit);
    // A pre-upgrade installation may have the old CLI. Use the running installer's
    // modules in that case, never the replacement app's modules.
    const modules = fs.existsSync(join(old, "mac-rescue.js")) ? old : dirname(fileURLToPath(import.meta.url));
    for (const file of await fsp.readdir(modules)) if (file.endsWith(".js")) await copy(join(modules, file), lib);
    for (const name of ["package.json", "kulo-cleanup-runtime.json", "macos-worker-cleanup"]) {
      await copy(join(old, name), lib);
    }
    const { stdout } = await run(join(kit, "kulo-rescue"), ["--help"], {
      timeout: 10_000, env: { PATH: "/usr/bin:/bin" }, cwd: kit,
    });
    if (!stdout.includes("restore-app")) fail("rescue_unavailable", "独立救援程序不支持恢复整包，已停止安装。");
    await fsp.symlink(relative(recovery, kit), link);
    await fsp.rename(link, join(recovery, "rescue"));
    return kit;
  } catch (err) {
    await fsp.rm(link, { force: true });
    await fsp.rm(kit, { recursive: true, force: true });
    throw err;
  }
}
