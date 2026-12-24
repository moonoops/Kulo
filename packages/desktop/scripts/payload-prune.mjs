import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const CONNECTOR_BIN_RE = /^kulo-connector-(?:darwin|linux|win32)-(?:arm64|x64)(?:\.exe)?$/;
const PRUNABLE_PLATFORM_PKG_RE = /^(?:@anthropic-ai\/claude-agent-sdk-(?:darwin|linux|win32)-|@agent-browser\/cli-(?:darwin|linux|win32)-)/;
export const DISPOSABLE_BUILD_FILE_RE = /\.d\.[cm]?ts$|\.(?:[cm]?js|jsx|[cm]?ts|css)\.map$/i;

function check(ok, msg) {
  if (!ok) throw new Error(msg);
}

function contained(root, cand) {
  const rel = relative(root, cand);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const rmForce = (p, recursive = false) => fs.rm(p, { recursive, force: true });
const lstatOpt = (p) => fs.lstat(p).catch((e) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));

export function isPrunablePlatformPackageName(name) {
  return typeof name === "string" && PRUNABLE_PLATFORM_PKG_RE.test(name);
}

export function isDisposableBuildArtifact(filename) {
  return typeof filename === "string" && DISPOSABLE_BUILD_FILE_RE.test(filename);
}

async function walkNoFollow(dir, onEntry) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const descend = await onEntry(entry, full);
    if (descend !== false && entry.isDirectory() && !entry.isSymbolicLink()) {
      await walkNoFollow(full, onEntry);
    }
  }
}

async function removeEmptyDirChain(startDir, stopAtDir) {
  let cur = resolve(startDir);
  const stop = resolve(stopAtDir);
  while (cur !== stop && contained(stop, cur)) {
    const st = await lstatOpt(cur);
    if (!st || !st.isDirectory() || st.isSymbolicLink()) break;
    const items = await fs.readdir(cur);
    if (items.length > 0) break;
    await fs.rmdir(cur);
    cur = dirname(cur);
  }
}

/**
 * Removes foreign-platform `kulo-connector-<plat>-<arch>` binaries from the staged `@kulo/hub/native`
 * directory while strictly keeping `keepName` and non-connector files untouched.
 */
export async function stripForeignConnectorBinaries(nativeDir, keepName, stageRoot) {
  const st = await lstatOpt(nativeDir);
  if (!st) return [];
  check(st.isDirectory() && !st.isSymbolicLink(), "手机连接模块目录必须是普通目录。");
  const realStage = await fs.realpath(stageRoot);
  const realNative = await fs.realpath(nativeDir);
  check(realNative !== realStage && contained(realStage, realNative), "手机连接模块目录指向安装包外部。");
  const removed = [];
  for (const entry of await fs.readdir(realNative, { withFileTypes: true })) {
    if (!CONNECTOR_BIN_RE.test(entry.name) || entry.name === keepName) continue;
    const full = join(realNative, entry.name);
    check(!entry.isSymbolicLink() && entry.isFile(), `手机连接模块冗余项类型异常：${full}`);
    await fs.unlink(full);
    removed.push(entry.name);
  }
  return removed;
}

/**
 * Precisely removes known unused/duplicate platform binary packages (`@anthropic-ai/claude-agent-sdk-*`
 * and `@agent-browser/cli-*`) and ONLY symlinks pointing into those exact staged package directories.
 * Unrelated broken or external symlinks are never masked and immediately fail the build.
 */
export async function pruneBundledPlatformPackages(stage, opts = {}) {
  const matchName = opts.matchPackageName ?? isPrunablePlatformPackageName;
  const realStage = await fs.realpath(stage);
  const nm = join(realStage, "node_modules");
  if (!existsSync(nm)) return { removedPackages: [], removedLinks: [] };
  const nmStat = await fs.lstat(nm);
  check(nmStat.isDirectory() && !nmStat.isSymbolicLink(), "部署依赖根目录无效。");

  const targetDirs = new Map(); // realDir -> packageName
  await walkNoFollow(nm, async (entry, full) => {
    if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
    const pkgJson = join(full, "package.json");
    const pst = await lstatOpt(pkgJson);
    if (!pst || !pst.isFile() || pst.isSymbolicLink()) return true;
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(pkgJson, "utf8"));
    } catch {
      return true;
    }
    if (!matchName(parsed?.name)) return true;
    const canon = await fs.realpath(full);
    check(canon !== realStage && canon !== nm && contained(nm, canon), `待裁剪平台包超出安装包目录：${full}`);
    targetDirs.set(canon, parsed.name);
    return false;
  });

  if (targetDirs.size === 0) return { removedPackages: [], removedLinks: [] };

  const targetRoots = [...targetDirs.keys()];
  const linksToRemove = [];
  await walkNoFollow(nm, async (entry, full) => {
    if ([...targetRoots].some((root) => contained(root, full))) return false;
    if (!entry.isSymbolicLink()) return true;
    let resolved;
    try {
      resolved = await fs.realpath(full);
    } catch (e) {
      throw new Error(`安装包存在悬空符号链接：${full}`, { cause: e });
    }
    check(contained(realStage, resolved), `安装包的符号链接指向包外：${full}`);
    if (targetRoots.some((root) => contained(root, resolved))) {
      linksToRemove.push(full);
    }
    return false;
  });

  for (const linkPath of linksToRemove) {
    await fs.unlink(linkPath);
    await removeEmptyDirChain(dirname(linkPath), nm);
  }

  const pnpmDir = join(nm, ".pnpm");
  for (const dir of targetRoots) {
    const parent = dirname(dir);
    await rmForce(dir, true);
    await removeEmptyDirChain(parent, existsSync(pnpmDir) && contained(pnpmDir, parent) ? pnpmDir : nm);
  }

  return {
    removedPackages: [...targetDirs.values()].sort(),
    removedLinks: linksToRemove.map((p) => relative(realStage, p)).sort(),
  };
}

/**
 * Prunes foreign-platform executables, `.sha256` checksum sidecars, and arch-suffixed helper
 * copies from `agent-desktop/bin`, preserving the JS/sh wrapper, target native binary, and active helper.
 */
export async function pruneAgentDesktopBinaries(agentDesktopDir, opts = {}) {
  const { platform = process.platform, arch = process.arch, stageRoot } = opts;
  const realStage = await fs.realpath(stageRoot);
  const realPkg = await fs.realpath(agentDesktopDir);
  check(realPkg !== realStage && contained(realStage, realPkg), "桌面自动化组件目录指向安装包外部。");
  const binDir = join(realPkg, "bin");
  const bst = await lstatOpt(binDir);
  check(bst && bst.isDirectory() && !bst.isSymbolicLink(), "桌面自动化组件 bin 目录无效。");

  const mainBin = `agent-desktop-${platform}-${arch}${platform === "win32" ? ".exe" : ""}`;
  const keep = new Set(["agent-desktop", mainBin]);
  if (platform === "darwin") keep.add("agent-desktop-macos-helper");
  else if (platform === "linux") keep.add("agent-desktop-linux-clipboard-owner");

  const mainStat = await lstatOpt(join(binDir, mainBin));
  check(mainStat && mainStat.isFile() && !mainStat.isSymbolicLink(), `缺少桌面自动化原生程序：${mainBin}`);
  if (platform === "darwin") {
    const hStat = await lstatOpt(join(binDir, "agent-desktop-macos-helper"));
    check(hStat && hStat.isFile() && !hStat.isSymbolicLink() && (hStat.mode & 0o111), "缺少 macOS 桌面自动化辅助程序。");
  }

  const removed = [];
  for (const entry of await fs.readdir(binDir, { withFileTypes: true })) {
    if (keep.has(entry.name)) continue;
    const full = join(binDir, entry.name);
    check(!entry.isSymbolicLink(), `桌面自动化 bin 目录包含异常符号链接：${full}`);
    await rmForce(full, entry.isDirectory());
    removed.push(entry.name);
  }
  return removed.sort();
}

/**
 * Removes TypeScript declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and JS/TS/CSS sourcemaps
 * from staged `node_modules`, preserving all runtime code, markdown skills, licenses, WASM, and native addons.
 */
export async function pruneNodeModulesBuildArtifacts(stage) {
  const realStage = await fs.realpath(stage);
  const nm = join(realStage, "node_modules");
  if (!existsSync(nm)) return { removedFiles: 0, removedBytes: 0 };

  const symlinkTargets = new Set();
  await walkNoFollow(nm, async (entry, full) => {
    if (!entry.isSymbolicLink()) return true;
    const resolved = await fs.realpath(full);
    check(contained(realStage, resolved), `安装包的符号链接指向包外：${full}`);
    symlinkTargets.add(resolved);
    return false;
  });

  let removedFiles = 0;
  let removedBytes = 0;
  await walkNoFollow(nm, async (entry, full) => {
    if (!entry.isFile() || entry.isSymbolicLink() || !isDisposableBuildArtifact(entry.name)) return true;
    if (symlinkTargets.has(full)) return true;
    const st = await fs.lstat(full);
    await fs.unlink(full);
    removedFiles += 1;
    removedBytes += st.size;
    return true;
  });

  return { removedFiles, removedBytes };
}
