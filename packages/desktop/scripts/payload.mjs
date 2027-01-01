import fs from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DESKTOP_ICONS } from "./icon-assets.mjs";
import { bundledPnpm, checkPnpmPin } from "../../hub/src/pnpm-toolchain.ts";
import { generatedFiles, generatedInputs, generatedRecord, macHelper, peerBundles, standbyTrustBanner } from "../../env/scripts/generated-runtime.mjs";
import {
  pruneAgentDesktopBinaries, pruneBundledPlatformPackages,
  pruneNodeModulesBuildArtifacts, stripForeignConnectorBinaries,
} from "./payload-prune.mjs";

export const run = promisify(execFile);
export const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
export const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const APP_NAME = "Kulo", APP_ID = "io.kulo.desktop";

const LINUX_LIBS = /^(?:linux-vdso\.so|ld-linux|lib(?:c|m|dl|pthread|rt|stdc\+\+|gcc_s)\.so\.)/i;
const COMMON_FILES = ["dist/main.js", "dist/shell.js", "dist/runtime.js", "web/dist/index.html", "assets/kulo-icon.png"];
const CLEANUP_BIN = "macos-worker-cleanup", CLEANUP_META = "kulo-cleanup-runtime.json", CLN = "救援清理程序", MOD = "手机连接模块";
const IGNORED_PNPM = ["dev", "production", "dedupePeerDependents", "dedupeInjectedDeps", "enableGlobalVirtualStore", "nodeLinker"];
const PACKAGED_STORAGE_FORMAT = "protected-sqlite-v1";

const isWin = (p = process.platform) => p === "win32";
const platOf = (o) => o?.platform ?? process.platform;
export const check = (ok, msg) => { if (!ok) throw new Error(msg); };
export const slug = (name) => name.replace(/\s+/g, "-");
export const rmForce = (p, recursive = false) => fs.rm(p, { recursive, force: true });
export const readJson = async (f) => JSON.parse(await fs.readFile(f, "utf8"));
export const writeJson = (f, v, mode) => fs.writeFile(f, `${JSON.stringify(v, null, 2)}\n`, mode ? { mode } : undefined);
export const lstatOptional = (f) => fs.lstat(f).catch((e) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
export const safeChmod = async (t, mode) => { if (!isWin()) await fs.chmod(t, mode); };
export const assertRegularFile = async (f) => { check((await fs.stat(f)).isFile(), `缺少运行文件：${f}`); };
export const copyTree = (src, dst, extra = {}) => fs.cp(src, dst, { recursive: true, dereference: false, verbatimSymlinks: true, ...extra });
export const importPkg = (fromFile, id) => import(pathToFileURL(createRequire(fromFile).resolve(id)).href);
export const isDirectRun = (url) => Boolean(process.argv[1] && url === pathToFileURL(resolve(process.argv[1])).href);
export const verifyCodesign = (bundle) => run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
export const writeExec = async (file, content) => { await fs.writeFile(file, content, { mode: 0o755 }); await safeChmod(file, 0o755); };
export async function writeAtomic(file, data, opts) {
  const tmp = `${file}.kulo-${randomUUID()}.tmp`;
  try { await fs.writeFile(tmp, data, { flag: "wx", ...opts }); await fs.rename(tmp, file); } finally { await rmForce(tmp); }
}
export function resolveTempBaseDir(refDir = workspaceRoot, plat = process.platform, env = process.env) {
  const sysTmp = os.tmpdir();
  if (!isWin(plat)) return sysTmp;
  // Use win32 drive-root extraction so cross-drive C:\ vs D:\ is detected deterministically on any host.
  const winRoot = (p) => (/^[a-zA-Z]:[\\/]/.exec(String(p))?.[0]?.slice(0, 2).toLowerCase()) ?? parse(resolve(String(p))).root.toLowerCase();
  const refRoot = winRoot(refDir);
  if (!refRoot || winRoot(sysTmp) === refRoot) return sysTmp;
  const isInsideWin = (outer, inner) => {
    const norm = (s) => String(s).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const o = norm(outer), i = norm(inner);
    return i === o || i.startsWith(`${o}/`);
  };
  const runnerTmp = env.RUNNER_TEMP?.trim();
  if (runnerTmp && winRoot(runnerTmp) === refRoot && !isInsideWin(refDir, runnerTmp) && !isInsideWin(runnerTmp, refDir)) {
    return runnerTmp;
  }
  const cleanRef = String(refDir).replace(/[\\/]+$/, "");
  const lastSep = Math.max(cleanRef.lastIndexOf("\\"), cleanRef.lastIndexOf("/"));
  const parent = lastSep > 2 ? cleanRef.slice(0, lastSep) : `${cleanRef.slice(0, 2)}\\`;
  return /^[a-zA-Z]:/.test(cleanRef) ? `${parent.replace(/[\\/]+$/, "")}\\.kulo-tmp` : join(dirname(resolve(refDir)), ".kulo-tmp");
}
export async function withTempDir(prefix, fn) {
  const base = resolveTempBaseDir(workspaceRoot);
  if (base !== os.tmpdir()) await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(join(base, prefix));
  try { return await fn(dir); } finally { await rmForce(dir, true); }
}
export async function readMacBundleId(bundle) {
  return (await run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(bundle, "Contents/Info.plist")])).stdout.trim();
}
export async function listRunningMacApps(appName = APP_NAME) {
  const suf = `/Contents/MacOS/${appName}`;
  return (await run("/bin/ps", ["-axo", "comm="])).stdout.split("\n").map((l) => l.trim()).filter((f) => f.endsWith(suf));
}
export async function finalizeArchive(outPath, cmd, args, execOpts, label) {
  await rmForce(outPath);
  await run(cmd, args, { maxBuffer: 8 * 1024 * 1024, ...execOpts });
  await writeSha256File(outPath);
  console.log(`${label}：${outPath}`);
  return outPath;
}

const cpRec = (s, d, extra) => fs.cp(s, d, { recursive: true, ...extra });
const writeLine = (f, v, opts) => fs.writeFile(f, `${JSON.stringify(v)}\n`, opts);
const sha256File = async (f) => createHash("sha256").update(await fs.readFile(f)).digest("hex");
const loadCustomSrc = () => import(pathToFileURL(join(workspaceRoot, "packages/hub/dist/customization-source.js")).href);
const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isObjKeys = (v, ks) => isObj(v) && Object.keys(v).every((k) => ks.includes(k));
const pkgRoot = async (req, name) => dirname(dirname(await fs.realpath(req.resolve(name))));
const isStr = (v, max) => typeof v === "string" && v.length <= max;
const isCleanHttps = (u) => u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
const readOpt = (f) => fs.readFile(f, "utf8").catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
const buildId = async (root, src) => ({
  ...(src.commit ? { sourceCommit: src.commit } : {}),
  sourceTreeHash: src.treeHash, dependencyLockHash: await lockDigest(root),
});
const assertNoLinkFile = async (f, max, msg) => {
  const s = await fs.lstat(f); check(s.isFile() && !s.isSymbolicLink() && s.size <= max, msg); return s;
};
async function lockDigest(root) {
  const file = join(root, "pnpm-lock.yaml"), msg = "构建锁文件必须是未被替换的普通文件。";
  const st = await assertNoLinkFile(file, 16 * 1024 ** 2, msg);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const now = await handle.stat();
    check(now.isFile() && now.nlink === 1 && now.dev === st.dev && now.ino === st.ino && now.size === st.size, msg);
    return createHash("sha256").update(await handle.readFile()).digest("hex");
  } finally { await handle.close(); }
}
const assertDirNoLink = (s, msg) => check(s.isDirectory() && !s.isSymbolicLink(), msg);
async function walkDir(dir, fn) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if ((await fn(e, full)) !== false && e.isDirectory()) await walkDir(full, fn);
  }
}

export const resolveTarget = (opts = {}) => ({ appName: opts.appName ?? APP_NAME, appId: opts.appId ?? APP_ID });
export function contained(root, cand) {
  const rel = relative(root, cand);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
export async function writeSha256File(filePath) {
  const digest = await sha256File(filePath), sha256Path = `${filePath}.sha256`;
  await fs.writeFile(sha256Path, `${digest}  ${basename(filePath)}\n`, "utf8");
  return { digest, sha256Path };
}
export function validateOutputDir(outDir, msg = "桌面产物目录无效。") {
  const out = outDir ?? join(workspaceRoot, "dist/desktop");
  check(isAbsolute(out) && parse(out).root !== out && !contained(join(desktopRoot, "dist"), out), msg);
  return out;
}

export async function readUpdateTrustFile(filename) {
  check(isAbsolute(filename), "更新信任文件必须使用绝对路径。");
  await assertNoLinkFile(filename, 64 * 1024, "更新信任文件无效。");
  const inp = await readJson(filename), keys = inp?.keys ?? {};
  check(isObjKeys(inp, ["formatVersion", "keys", "feedUrl", "feedUrls", "macTeamId", "source"]) && inp.formatVersion === 1, "更新信任配置格式无效。");
  check(isObj(keys) && Object.keys(keys).length <= 16, "更新信任公钥无效。");
  for (const [id, pem] of Object.entries(keys)) {
    check(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) && isStr(pem, 8192) &&
      pem.trim().startsWith("-----BEGIN PUBLIC KEY-----") && createPublicKey(pem).asymmetricKeyType === "ed25519", "信任配置只接受 Ed25519 公钥。");
  }
  if (inp.feedUrl !== undefined) {
    check(isStr(inp.feedUrl, 2048), "更新地址无效。");
    check(isCleanHttps(new URL(inp.feedUrl)), "更新地址必须是不含凭据的固定 HTTPS 地址。");
  }
  let feedUrls;
  if (inp.feedUrls !== undefined) {
    check(Array.isArray(inp.feedUrls) && inp.feedUrls.length <= 8, "更新地址列表无效。");
    feedUrls = inp.feedUrls.map((raw) => {
      check(isStr(raw, 2048), "更新地址无效。");
      check(isCleanHttps(new URL(raw)), "更新地址必须是不含凭据的固定 HTTPS 地址。");
      return raw;
    });
  }
  if (inp.macTeamId !== undefined) {
    check(typeof inp.macTeamId === "string" && /^[A-Z0-9]{10}$/.test(inp.macTeamId), "macOS Team ID 无效。");
  }
  if (inp.source !== undefined) {
    const s = inp.source;
    check(isObjKeys(s, ["repositoryUrl", "commit", "version"]) && typeof s.repositoryUrl === "string" &&
      typeof s.commit === "string" && /^[a-f0-9]{40,64}$/.test(s.commit) && isStr(s.version, 80) && s.version.trim(), "官方源码配置无效。");
    const u = new URL(s.repositoryUrl);
    check(isCleanHttps(u) && u.hostname === "github.com" && !u.port && /^\/[\w.-]+\/[\w.-]+(?:\.git)?\/?$/.test(u.pathname), "官方源码必须使用固定公开仓库地址。");
  }
  return {
    formatVersion: 1, keys,
    ...(inp.feedUrl ? { feedUrl: inp.feedUrl } : {}),
    ...(feedUrls?.length ? { feedUrls } : {}),
    ...(inp.macTeamId ? { macTeamId: inp.macTeamId } : {}),
    ...(inp.source ? { source: inp.source } : {}),
  };
}

export async function createBuildIdentity(srcRoot = workspaceRoot) {
  const root = await fs.realpath(srcRoot);
  return buildId(root, await (await loadCustomSrc()).customizationSourceIdentity(root));
}

// This small file lives inside the existing release inventory. The adjacent
// runtime/bundle.json is useful to the launcher but is not a release pin.
export async function writeBuildInputs(appDir, root, { source, inputs }) {
  const id = await buildId(root, source);
  check(inputs.formatVersion === 1 && inputs.dependencyLockHash === id.dependencyLockHash &&
    /^[a-f0-9]{64}$/.test(inputs.sourceInputsHash) && /^[a-f0-9]{64}$/.test(id.sourceTreeHash) &&
    Number.isSafeInteger(inputs.fileCount) && inputs.fileCount > 0, "构建输入不完整或锁文件在打包期间发生变化。");
  await writeLine(join(appDir, "kulo-build-inputs.json"), {
    formatVersion: 1, sourceTreeHash: id.sourceTreeHash, sourceInputsHash: inputs.sourceInputsHash,
    dependencyLockHash: id.dependencyLockHash, fileCount: inputs.fileCount,
  }, { flag: "wx" });
  return id;
}

export async function finalizePackagedRelease(appDir, runtimeDir, opts) {
  const rec = await importPkg(join(appDir, "package.json"), "@kulo/recovery");
  const rel = await rec.createReleaseManifest(appDir, {
    ...opts,
    storageFormat: PACKAGED_STORAGE_FORMAT,
  });
  check(rel.storageFormat === PACKAGED_STORAGE_FORMAT, "打包的恢复组件未能记录存储格式，已停止生成制品。");
  await rec.writeReleaseManifest(appDir, rel);
  for (const f of ["kulo-release.json", "kulo-release.identity.json"]) await safeChmod(join(appDir, f), 0o644);
  const bf = join(runtimeDir, "bundle.json");
  await writeJson(bf, { ...(await readJson(bf)), releaseId: rel.id });
  return rel;
}

export async function prepareRecoveryRuntime(appDir, runtimeDir, opts = {}) {
  const plat = platOf(opts), req = createRequire(join(appDir, "package.json")), dstDir = join(runtimeDir, "recovery");
  const realDir = async (id) => dirname(await fs.realpath(req.resolve(id)));
  await cpRec(await realDir("@kulo/recovery"), dstDir);
  await fs.writeFile(join(dstDir, "package.json"), '{"private":true,"type":"module"}\n');
  await assertRegularFile(join(dstDir, "bin.js"));
  if (isWin(plat)) await fs.writeFile(join(runtimeDir, "kulo-rescue.cmd"), '@echo off\r\n"%~dp0node.exe" "%~dp0recovery\\bin.js" %*\r\n', "utf8");
  else await writeExec(join(runtimeDir, "kulo-rescue"), '#!/bin/sh\nd=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$d/node" "$d/recovery/bin.js" "$@"\n');
  if (plat === "darwin") {
    const src = join(await realDir("@kulo/env"), CLEANUP_BIN), dst = join(dstDir, CLEANUP_BIN);
    await assertNoLinkFile(src, 4 * 1024 * 1024, `${CLN}必须来自稳定包内的普通文件。`);
    check(contained(await fs.realpath(appDir), src), `${CLN}必须来自稳定包内的普通文件。`);
    await fs.copyFile(src, dst, constants.COPYFILE_EXCL); await safeChmod(dst, 0o500);
    await writeLine(join(dstDir, CLEANUP_META), { formatVersion: 1, file: CLEANUP_BIN, sha256: await sha256File(dst) }, { flag: "wx", mode: 0o444 });
  }
}

export async function verifyRecoveryCleanupRuntime(dir) {
  const mf = join(dir, CLEANUP_META);
  await assertNoLinkFile(mf, 4096, `${CLN}清单无效。`);
  const m = await readJson(mf);
  check(isObjKeys(m, ["formatVersion", "file", "sha256"]) && m.formatVersion === 1 &&
    m.file === CLEANUP_BIN && typeof m.sha256 === "string" && /^[a-f0-9]{64}$/.test(m.sha256), `${CLN}清单无效。`);
  const exe = join(dir, CLEANUP_BIN), s = await assertNoLinkFile(exe, 4 * 1024 * 1024, `${CLN}或执行权限无效。`);
  check((s.mode & 0o777) === 0o500, `${CLN}或执行权限无效。`);
  check((await sha256File(exe)) === m.sha256, `${CLN}摘要不一致。`);
  await run(exe, ["--probe"], { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, timeout: 5_000, maxBuffer: 4096 });
}

function stableWsState(st) {
  const { lastValidatedTimestamp: _t, filteredInstall: _f, settings, ...rest } = st, s = { ...settings };
  for (const k of IGNORED_PNPM) delete s[k];
  return JSON.stringify({ ...rest, settings: s });
}

export async function withPreservedWorkspaceState(dir, action) {
  const cache = join(dir, "node_modules/.pnpm-workspace-state-v1.json");
  const orig = await readOpt(cache), state = orig === null ? null : JSON.parse(orig);
  const watched = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "node_modules/.modules.yaml"].map((f) => join(dir, f)));
  for (const p of Object.keys(state?.projects ?? {})) if (contained(dir, p)) watched.add(join(p, "package.json"));
  const before = await Promise.all([...watched].map(readOpt));
  try { return await action(); }
  finally {
    const after = await Promise.all([...watched].map(readOpt)), cur = await readOpt(cache);
    const drifted = state && cur !== null && stableWsState(state) !== stableWsState(JSON.parse(cur));
    check(!before.some((c, i) => c !== after[i]) && !drifted, "打包期间工作区依赖或配置发生变化，请重新安装依赖后重试。");
    if (cur !== orig) { if (orig === null) await rmForce(cache); else await writeAtomic(cache, orig); }
  }
}

export async function assertClosedLinks(dir) {
  const root = await fs.realpath(dir);
  await walkDir(root, async (e, f) => {
    if (e.isSymbolicLink()) check(contained(root, await fs.realpath(f)), `安装包的符号链接指向包外：${f}`);
  });
}

async function cleanSelfLink(stage, srcDesktop, mustLink) {
  const self = join(stage, "node_modules/.pnpm/node_modules/@kulo/desktop"), stat = await lstatOptional(self);
  if (!stat) return undefined;
  if (!stat.isSymbolicLink()) { check(!mustLink, "部署的桌面包自身引用不是符号链接。"); await rmForce(self, true); return undefined; }
  const target = resolve(dirname(self), await fs.readlink(self)), realStage = await fs.realpath(stage);
  const allowed = new Set([resolve(stage), realStage, resolve(srcDesktop)]);
  try { allowed.add(await fs.realpath(srcDesktop)); } catch { /* ignore */ }
  if (mustLink && (target === resolve(stage) || target === realStage)) return undefined;
  check(allowed.has(target), "部署的桌面包自身引用指向未知位置。");
  await fs.unlink(self);
  return self;
}

export async function repairDeployedSelfLink(stage, srcDesktop = desktopRoot) {
  const self = await cleanSelfLink(stage, srcDesktop, true);
  if (self) await fs.symlink(relative(dirname(self), stage), self, "dir");
}

export async function materializeWindowsNodeModules(stage, srcDesktop = desktopRoot) {
  const root = await fs.realpath(stage);
  await cleanSelfLink(root, srcDesktop, false);
  const nm = join(root, "node_modules");
  if (!existsSync(nm)) return;
  const deref = async (cur, seen) => {
    for (const e of await fs.readdir(cur, { withFileTypes: true })) {
      const full = join(cur, e.name), stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) {
        const res = await fs.realpath(full);
        check(contained(root, res), `Windows 部署依赖链接指向包外：${full}`);
        await fs.unlink(full);
        if (res === root || seen.has(res)) continue;
        if ((await fs.stat(res)).isDirectory()) { await cpRec(res, full, { dereference: true }); await deref(full, new Set([...seen, res])); }
        else await fs.copyFile(res, full);
      } else if (stat.isDirectory()) await deref(full, new Set([...seen, await fs.realpath(full)]));
    }
  };
  await deref(nm, new Set([root, nm]));
  await walkDir(nm, (e, f) => { check(!e.isSymbolicLink(), `Windows 产物仍包含符号链接：${f}`); });
}

export function resolvePnpmInvocation(srcRoot = workspaceRoot) {
  const pm = bundledPnpm(srcRoot, join(srcRoot, "packages/hub"), process.execPath);
  checkPnpmPin(srcRoot, pm.version);
  return pm;
}

const disposableDistFile = /\.map$|\.d\.[cm]?ts$|\.test\.[cm]?js$/;

async function runTsc(pkg, args) {
  const compiler = createRequire(import.meta.url).resolve("typescript/package.json");
  const tsc = join(dirname(compiler), (await readJson(compiler)).bin.tsc);
  return run(process.execPath, [tsc, "-p", "tsconfig.json", ...args], { cwd: pkg, windowsHide: true });
}

// The normal build typechecks first, but tsc leaves deleted modules in dist. Re-emit
// into an empty directory so the expected set is independent of previous builds.
async function runtimeDistFiles(pkg, name, plat) {
  return withTempDir("kulo-emit-", async (out) => {
    await runTsc(pkg, ["--outDir", out, "--noCheck", "--declaration", "false", "--declarationMap", "false"]);
    const expected = new Map();
    const collect = async (dir, prefix = "") => {
      assertDirNoLink(await fs.lstat(dir), `编译输入目录无效：${dir}`);
      await walkDir(dir, async (e, file) => {
        if (e.isDirectory()) return;
        check(e.isFile(), `编译输入必须是普通文件：${file}`);
        if (!disposableDistFile.test(e.name)) expected.set(join(prefix, relative(dir, file)), await sha256File(file));
      });
    };
    await collect(out);
    check(expected.size, `@kulo/${name} 缺少编译输出。`);
    if (name === "hub") {
      await collect(join(pkg, "skills"), "skills");
      if (await lstatOptional(join(pkg, "assets"))) await collect(join(pkg, "assets"), "assets");
    }
    if (name === "env" || (name === "hub" && plat === "darwin")) {
      const file = join(pkg, "dist", generatedRecord);
      const error = `@kulo/${name} 生成物缺失或过期，请重新构建。`;
      check((await lstatOptional(file))?.isFile(), error);
      const recorded = await readJson(file);
      check(recorded?.platform === plat || (name === "env" && recorded?.platform === "darwin"), error);
      const current = generatedFiles(pkg, generatedInputs(pkg, recorded.platform), recorded.platform);
      check(current.inputs === recorded.inputs, error);
      for (const [rel, hash] of Object.entries(current.outputs)) {
        check(recorded.outputs?.[rel] === hash, error);
        if (peerBundles.includes(rel) || plat === "darwin") expected.set(rel, hash);
      }
    }
    return expected;
  });
}

// TypeScript can leave an imported JSON module behind after the import is removed.
// Only consider a regular file matching the workspace compiler output, never an
// arbitrary JSON file injected into the stage, package metadata, or a Skill asset.
async function staleJson(pkg, rel, file, getConfig) {
  if (!rel.endsWith(".json") || rel.split(sep).some(s => s.startsWith(".") || /^(?:package\.json|skills|node_modules|native)$/i.test(s))) return false;
  const root = join(pkg, "dist"), from = join(root, rel);
  if (!(await lstatOptional(from))?.isFile() || await fs.realpath(from) !== from) return false;
  const cfg = await getConfig();
  if (!cfg.resolveJsonModule || resolve(pkg, cfg.rootDir ?? "") !== join(pkg, "src") || resolve(pkg, cfg.outDir ?? "") !== root) return false;
  const data = await fs.readFile(file);
  if (!data.equals(await fs.readFile(from))) return false;
  try { JSON.parse(data.toString("utf8")); return true; }
  catch (error) { if (error instanceof SyntaxError) return false; throw error; }
}

export async function pruneWorkspaceDist(stage, dir, srcRoot, name, plat = process.platform) {
  const root = await fs.realpath(stage), target = await fs.realpath(dir), src = await fs.realpath(srcRoot);
  check(contained(root, target) && !contained(src, root) && !contained(root, src), "编译产物清理范围无效。");
  const dist = join(target, "dist");
  assertDirNoLink(await fs.lstat(dist), `编译产物目录无效：${dist}`);
  const pkg = join(src, "packages", name), expected = await runtimeDistFiles(pkg, name, plat), dirs = [];
  let config;
  const getConfig = async () => config ??= JSON.parse((await runTsc(pkg, ["--showConfig"])).stdout).compilerOptions;
  await walkDir(dist, async (e, file) => {
    if (e.isDirectory()) { dirs.push(file); return; }
    check(e.isFile(), `编译产物必须是普通文件：${file}`);
    const rel = relative(dist, file), digest = expected.get(rel);
    if (!digest) {
      check(disposableDistFile.test(e.name) || /\.[cm]?js$/.test(e.name) ||
        (Object.hasOwn(macHelper, name) && (rel === generatedRecord || (plat !== "darwin" && rel === macHelper[name]))) ||
        await staleJson(pkg, rel, file, getConfig), `未声明的编译产物：${file}`);
      // pnpm deploy can hard-link to the workspace. Never rewrite a deployed file in place.
      await fs.unlink(file);
      return;
    }
    check(await sha256File(file) === digest, `编译产物与当前源码不一致，请重新构建：${file}`);
    expected.delete(rel);
  });
  check(!expected.size, `@kulo/${name} 缺少编译产物：${[...expected.keys()].join(", ")}`);
  for (const dir of dirs.reverse()) if (!(await fs.readdir(dir)).length) await fs.rmdir(dir);
}

export async function portableNode(runtime, opts = {}) {
  const plat = platOf(opts), src = await fs.realpath(opts.nodePath ?? process.execPath);
  const { stdout } = await run(src, ["--version"], { timeout: 5_000, windowsHide: true });
  const [major, minor] = stdout.trim().replace(/^v/, "").split(".").map(Number);
  check(major > 22 || (major === 22 && minor >= 24), "打包 Kulo 需要 Node.js ≥22.24.0。");
  if (plat === "darwin") {
    const libs = (await run("/usr/bin/otool", ["-L", src])).stdout.split("\n").slice(1)
      .map((l) => l.trim().split(" (", 1)[0]).filter(Boolean);
    check(libs.length && libs.every((l) => l.startsWith("/usr/lib/") || l.startsWith("/System/Library/")),
      "当前 Node 依赖包外动态库，请使用 Node.js 官方 macOS 二进制分发运行打包命令。");
  } else if (plat === "linux") {
    const bad = (await run("ldd", [src])).stdout.split("\n")
      .map((l) => l.trim().split(/\s+/)[0] ?? "").filter((l) => l && !LINUX_LIBS.test(basename(l)));
    check(!bad.length, `当前 Node 依赖非标准动态库（请使用官方 Linux 二进制分发）：${bad.join(", ")}`);
  }
  await fs.mkdir(runtime, { recursive: true });
  const dst = join(runtime, isWin(plat) ? "node.exe" : "node");
  await fs.copyFile(src, dst); await safeChmod(dst, 0o755);
  const lic = (isWin(plat) ? ["../LICENSE", "../../LICENSE"] : ["../../LICENSE", "../LICENSE"])
    .map((r) => resolve(src, r)).find(existsSync);
  check(lic, "当前 Node.js 安装缺少 LICENSE，请使用包含许可文件的官方 Node.js 分发打包。");
  await fs.copyFile(lic, join(runtime, "NODE-LICENSE"));
  return dst;
}

export async function prepareAgentClis(envPkg, opts = {}) {
  const plat = platOf(opts), arch = opts.arch ?? process.arch, req = createRequire(join(envPkg, "package.json"));
  for (const name of ["agent-browser", "agent-desktop"]) {
    const mp = req.resolve(`${name}/package.json`), dir = dirname(mp);
    const m = await readJson(mp);
    let binName = `${name}-${plat}-${arch}${isWin(plat) ? ".exe" : ""}`, binPath = join(dir, "bin", binName);
    if (name === "agent-browser") {
      const loc = await import(pathToFileURL(join(dir, "scripts/native.js")).href);
      const target = loc.nativeTarget(plat, arch), src = loc.findNativeBinary(dir, target);
      check(src, `安装包缺少 agent-browser 的 ${plat}-${arch} 原生运行文件。`);
      if (typeof target === "object" && target?.binaryName) { binName = target.binaryName; binPath = join(dir, "bin", binName); }
      if (resolve(src) !== binPath) { await fs.mkdir(dirname(binPath), { recursive: true }); await fs.copyFile(src, binPath); }
    } else if (plat === "darwin") {
      const h = join(dir, "bin/agent-desktop-macos-helper");
      await fs.copyFile(`${h}-darwin-${arch}`, h); await safeChmod(h, 0o755);
    } else if (plat === "linux") {
      const h = join(dir, "bin/agent-desktop-linux-clipboard-owner");
      if (existsSync(`${h}-linux-${arch}`)) await fs.copyFile(`${h}-linux-${arch}`, h);
      if (existsSync(h)) await safeChmod(h, 0o755);
    }
    await assertRegularFile(binPath); await safeChmod(binPath, 0o755);
    m.bin = { ...m.bin, [name]: `./bin/${binName}` };
    await writeAtomic(mp, `${JSON.stringify(m, null, 2)}\n`);
  }
}
export const prepareMacAgentClis = prepareAgentClis;

export async function preserveConnectorBroker(payloadRoot, opts) {
  const { platform: plat = process.platform, arch = process.arch, basePayloadRoot, required, verifyManifest } = opts;
  const payload = await fs.realpath(payloadRoot), srcRoot = await fs.realpath(opts.workspaceRoot);
  const name = `kulo-connector-${plat}-${arch}${isWin(plat) ? ".exe" : ""}`;
  const hubNative = async (root) => {
    const hub = await pkgRoot(createRequire(join(root, "package.json")), "@kulo/hub");
    check(contained(root, hub), `${MOD}所属依赖指向制品外部。`);
    return join(hub, "native");
  };
  const find = async (root, dir) => {
    const ds = await lstatOptional(dir);
    if (!ds) return undefined;
    assertDirNoLink(ds, `${MOD}目录必须是普通目录。`);
    const file = join(dir, name), s = await lstatOptional(file);
    if (!s) return undefined;
    check(s.isFile() && !s.isSymbolicLink() && s.size <= 128 * 1024 * 1024 && (isWin(plat) || (s.mode & 0o111)), `${MOD}必须是可执行的普通文件。`);
    const canon = await fs.realpath(file);
    check(contained(root, canon), `${MOD}指向制品外部。`);
    return { file: canon, mode: s.mode & 0o777 };
  };
  const nativeDir = await hubNative(payload);
  await stripForeignConnectorBinaries(nativeDir, name, payload);
  let out = (await find(payload, nativeDir))?.file;
  if (!out) {
    let sel = await find(srcRoot, join(srcRoot, "packages/hub/native"));
    if (!sel && basePayloadRoot) {
      check(isAbsolute(basePayloadRoot), "基础制品必须使用绝对路径。");
      const base = await fs.realpath(basePayloadRoot);
      sel = await find(base, await hubNative(base));
    }
    if (!sel) { check(!required, `发布包缺少必需的${MOD}：${name}`); return; }
    await fs.mkdir(nativeDir, { recursive: true, mode: 0o755 });
    assertDirNoLink(await fs.lstat(nativeDir), `${MOD}输出目录无效。`);
    check(contained(payload, await fs.realpath(nativeDir)), `${MOD}输出目录无效。`);
    out = join(nativeDir, name);
    await fs.copyFile(sel.file, out, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await safeChmod(out, sel.mode);
  }
  if (verifyManifest) {
    const mp = opts.connectorManifestPath ?? fileURLToPath(new URL("./connector-manifest.json", import.meta.url));
    const want = (await readJson(mp))?.binaries?.[`${plat}-${arch}`]?.sha256?.trim();
    check(want, `${MOD} ${name} 缺少受信任的 SHA-256 清单摘要（${plat}-${arch}）。`);
    const got = await sha256File(out);
    check(got === want, `${MOD} ${name} SHA-256 校验失败（期望 ${want}，实际 ${got}）。`);
  }
}

export async function preserveLlamaRuntime(payloadRoot, opts) {
  const { platform: plat = process.platform, arch = process.arch, basePayloadRoot, required } = opts;
  const payload = await fs.realpath(payloadRoot), srcRoot = await fs.realpath(opts.workspaceRoot);
  const target = `${plat}-${arch}`, dirName = `llama-${target}`;
  const exeName = isWin(plat) ? "llama-server.exe" : "llama-server";
  const pin = await readJson(join(srcRoot, "packages/hub/native/llama-manifest.json"));
  const spec = pin.targets?.[target];
  const hubNative = async (root) => {
    const hub = await pkgRoot(createRequire(join(root, "package.json")), "@kulo/hub");
    check(contained(root, hub), "内置 GPU 推理引擎所属依赖指向制品外部。");
    return join(hub, "native");
  };
  const validDir = async (root, dir) => {
    const ds = await lstatOptional(dir);
    if (!ds) return undefined;
    assertDirNoLink(ds, "内置 GPU 推理引擎目录必须是普通目录。");
    const exe = join(dir, exeName), s = await lstatOptional(exe);
    if (!s) return undefined;
    check(s.isFile() && !s.isSymbolicLink() && (isWin(plat) || (s.mode & 0o111)), "内置 GPU 推理引擎可执行文件无效。");
    const canon = await fs.realpath(dir);
    check(contained(root, canon), "内置 GPU 推理引擎指向制品外部。");
    // pnpm deploy may inherit an older runtime from a previous checkout.
    const stampFile = join(canon, ".manifest.json");
    if (!spec || !(await lstatOptional(stampFile))) return undefined;
    await assertNoLinkFile(stampFile, 64 * 1024, "内置 GPU 推理引擎清单无效。");
    const stamp = await readJson(stampFile);
    if (stamp.tag !== pin.tag || stamp.target !== target || stamp.sha256 !== spec.sha256) return undefined;
    return canon;
  };
  const nativeDir = await hubNative(payload);
  // Strip any other platform llama-* directories so the packaged app only carries the target platform.
  if (existsSync(nativeDir)) {
    assertDirNoLink(await fs.lstat(nativeDir), "内置 GPU 推理引擎父目录无效。");
    for (const entry of await fs.readdir(nativeDir)) {
      if (entry.startsWith("llama-") && entry !== "llama-manifest.json" && entry !== dirName) {
        await rmForce(join(nativeDir, entry), true);
      }
    }
  }
  const destDir = join(nativeDir, dirName);
  if (await validDir(payload, destDir)) return destDir;
  await rmForce(destDir, true);
  let srcDir = await validDir(srcRoot, join(srcRoot, "packages/hub/native", dirName));
  if (!srcDir && basePayloadRoot) {
    check(isAbsolute(basePayloadRoot), "基础制品必须使用绝对路径。");
    const base = await fs.realpath(basePayloadRoot);
    srcDir = await validDir(base, join(await hubNative(base), dirName));
  }
  if (!srcDir && opts.autoProvision !== false) {
    const provisioner = join(srcRoot, "packages/hub/scripts/ensure-llama-runtime.mjs");
    if (existsSync(provisioner)) {
      const mod = await import(pathToFileURL(provisioner).href);
      await mod.ensureLlamaRuntime({ platform: plat, arch });
      srcDir = await validDir(srcRoot, join(srcRoot, "packages/hub/native", dirName));
    }
  }
  if (!srcDir) { check(!required, `发布包缺少必需的内置 GPU 推理引擎：${dirName}`); return undefined; }
  await fs.mkdir(nativeDir, { recursive: true, mode: 0o755 });
  await cpRec(srcDir, destDir);
  if (!isWin(plat)) await safeChmod(join(destDir, exeName), 0o755);
  return await validDir(payload, destDir);
}

export async function assertBundledPiImagesWasm(root, hubPkgJson) {
  const realRoot = await fs.realpath(root);
  const piImagesNode = await fs.realpath(createRequire(hubPkgJson).resolve("@earendil-works/pi-durable/images/pi-images/node"));
  check(contained(realRoot, piImagesNode), "内置图像处理模块指向安装包外部。");
  const piWasm = await fs.realpath(createRequire(piImagesNode).resolve("@earendil-works/pi-images/pi-images.wasm"));
  check(contained(realRoot, piWasm), "内置图像处理 WASM 指向安装包外部。");
  await assertRegularFile(piWasm);
  return piWasm;
}

export async function assertBundledQuickJS(root, hubPkgJson, nodePath = process.execPath, env) {
  const realRoot = await fs.realpath(root), hub = dirname(await fs.realpath(hubPkgJson));
  check(contained(realRoot, hub), "内置 Hub 指向安装包外部。");
  // pi-codemode exposes import-only entries. Resolve from the deployed Hub, including hoisted installs.
  const { stdout } = await run(nodePath, ["--input-type=module", "-e",
    "console.log(JSON.stringify(['@earendil-works/pi-codemode', '@earendil-works/pi-codemode/worker'].map(id => import.meta.resolve(id))))",
  ], { cwd: hub, env, windowsHide: true });
  const resource = async (file) => {
    const real = await fs.realpath(file);
    check(contained(realRoot, real), "内置 QuickJS 运行时指向安装包外部。");
    await assertRegularFile(real);
    return real;
  };
  const [entry, worker] = await Promise.all(JSON.parse(stdout).map((url) => resource(fileURLToPath(url))));
  const wasm = await resource(createRequire(entry).resolve("quickjs-wasi/quickjs.wasm"));
  await resource(createRequire(worker).resolve("quickjs-wasi"));
  // A file-backed Worker inherits --input-type and fails to start if that flag is passed here.
  await run(nodePath, ["-e", `
    import { CodemodeSandbox } from "@earendil-works/pi-codemode";
    const sandbox = new CodemodeSandbox({ timeoutMs: 5000, memoryLimitBytes: 32 * 1024 * 1024 });
    try {
      const result = await sandbox.execute("return 6 * 7");
      if (!result.ok || result.value !== 42) throw new Error("内置 QuickJS Worker 与 WASM 自检失败。");
    } finally { await sandbox.close(); }
  `], { cwd: hub, env, timeout: 10_000, windowsHide: true });
  return { worker, wasm };
}

export async function prepareRuntimePayload(stage, opts = {}) {
  const srcRoot = await fs.realpath(opts.workspaceRoot ?? workspaceRoot), plat = platOf(opts), arch = opts.arch ?? process.arch;
  check(isAbsolute(stage), "运行制品目录必须是绝对路径。");
  stage = join(await fs.realpath(dirname(stage)), basename(stage));
  const st = (...p) => join(stage, ...p);
  check(!contained(srcRoot, stage) && !contained(stage, srcRoot), "运行制品目录必须独立于源码工作区。");
  const ex = await lstatOptional(stage);
  check(!ex || (ex.isDirectory() && !ex.isSymbolicLink() && !(await fs.readdir(stage)).length), "运行制品目录必须是空的普通目录。");
  check((await readJson(join(srcRoot, "package.json"))).name === "kulo-monorepo", "候选源码不是 Kulo 工作区。");
  check(["darwin", "linux", "win32"].includes(plat), `不支持的运行制品构建平台：${plat}`);

  const winTmp = isWin(plat) ? dirname(stage) : undefined;
  const pnpm = resolvePnpmInvocation(srcRoot), env = {
    ...process.env,
    pnpm_config_hoist_workspace_packages: "false",
    pnpm_config_pm_on_fail: "error",
    ...(isWin(plat) ? { pnpm_config_node_linker: "hoisted", TEMP: winTmp, TMP: winTmp } : {}),
  };
  await withPreservedWorkspaceState(srcRoot, async () => {
    try {
      await run(pnpm.command, [...pnpm.prefixArgs, "--filter", "@kulo/desktop", "deploy", "--legacy", "--frozen-lockfile", "--prod", stage],
        { cwd: srcRoot, env, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    } catch (e) { throw new Error(["生产依赖部署失败。", e.stdout?.trim(), e.stderr?.trim(), e.message].filter(Boolean).join("\n"), { cause: e }); }
  });
  const srcDesktop = join(srcRoot, "packages/desktop");
  if (isWin(plat)) await materializeWindowsNodeModules(stage, srcDesktop);
  else { await repairDeployedSelfLink(stage, srcDesktop); await assertClosedLinks(stage); }

  const req = createRequire(st("package.json"));
  const [hub, envPkg, recovery, cli] = await Promise.all(["hub", "env", "recovery", "cli"].map((n) => pkgRoot(req, `@kulo/${n}`)));
  const hb = (...p) => join(hub, ...p), ev = (...p) => join(envPkg, ...p);
  const protocol = await pkgRoot(createRequire(hb("package.json")), "@kulo/protocol"), root = await fs.realpath(stage);
  check([hub, envPkg, recovery, cli, protocol].every((d) => contained(root, d)), "部署的工作区依赖指向安装包外部。");

  const cipher = await pkgRoot(createRequire(hb("package.json")), "better-sqlite3-multiple-ciphers");
  const prebuilds = join(cipher, "prebuilds");
  check(contained(root, cipher), "加密数据库运行时指向安装包外部。");
  assertDirNoLink(await fs.lstat(prebuilds), "加密数据库运行时目录无效。");
  const targets = new Set([`${plat}-${arch}.node`, ...(plat === "linux" ? [`linuxmusl-${arch}.node`] : [])]);
  for (const target of targets) await assertRegularFile(join(prebuilds, target));
  for (const name of await fs.readdir(prebuilds)) if (!targets.has(name)) await rmForce(join(prebuilds, name));

  await preserveConnectorBroker(stage, {
    workspaceRoot: srcRoot, basePayloadRoot: opts.basePayloadRoot, platform: plat, arch,
    required: Boolean(opts.requireConnector), verifyManifest: Boolean(opts.verifyConnectorManifest),
  });
  await preserveLlamaRuntime(stage, {
    workspaceRoot: srcRoot, basePayloadRoot: opts.basePayloadRoot, platform: plat, arch,
    required: opts.requireLlama ?? (plat === "darwin" && arch === "arm64"),
    autoProvision: opts.autoProvisionLlama,
  });
  await prepareAgentClis(envPkg, { platform: plat, arch });
  const envReq = createRequire(ev("package.json"));
  await pruneAgentDesktopBinaries(dirname(envReq.resolve("agent-desktop/package.json")), { platform: plat, arch, stageRoot: stage });
  await pruneBundledPlatformPackages(stage);
  for (const [name, dir, ...extra] of [
    ["desktop", stage, "assets"], ["hub", hub, "native", "scripts"], ["env", envPkg, "native", "bin"],
    ["cli", cli], ["protocol", protocol], ["recovery", recovery],
  ]) {
    const keep = new Set(["dist", "node_modules", "package.json", ...extra]);
    for (const e of await fs.readdir(dir)) if (!keep.has(e) && !/^licen[sc]e(?:\.|$)/i.test(e)) await rmForce(join(dir, e), true);
    await pruneWorkspaceDist(stage, dir, srcRoot, name, plat);
  }
  const hubScripts = hb("scripts");
  const keepHubScripts = new Set(["voice-asr-worker.cjs"]);
  if (existsSync(hubScripts)) for (const n of await fs.readdir(hubScripts)) if (!keepHubScripts.has(n)) await rmForce(join(hubScripts, n), true);
  await cpRec(join(srcRoot, "packages/web/dist"), st("web/dist"));
  for (const f of ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml", "node_modules/.pnpm-workspace-state-v1.json"]) await rmForce(st(f));
  if (isWin(plat)) await rmForce(st("node_modules/.pnpm"), true);
  await pruneNodeModulesBuildArtifacts(stage);

  const reqFiles = [
    ...["dist/main.js", "dist/runtime.js", "dist/preload.cjs", "web/dist/index.html", ...DESKTOP_ICONS].map((r) => st(r)),
    hb("dist/customization-probe.js"), hb("dist/skills/diagram-design/scripts/check-diagram.mjs"),
    hb("dist/assets/voice-previews/gpt-live/zh/marin.mp3"), hb("dist/assets/voice-previews/gemini-live/zh/kore.mp3"), hb("scripts/voice-asr-worker.cjs"),
    ...peerBundles.flatMap(file => [ev("dist", file), resolve(hub, "../env/dist", file)]),
    ev("bin/stdio-relay.mjs"), join(cli, "dist/bin.js"), join(cli, "dist/headless-host.js"),
    ...(plat === "darwin" ? [
      ev(`dist/${CLEANUP_BIN}`),
      hb("native/kulo-vault-keychain.c"), hb("native/kulo-muse-ble.swift"), hb("dist/kulo-native-applications"),
    ] : []),
  ];
  for (const f of reqFiles) await assertRegularFile(f);
  await assertBundledPiImagesWasm(root, hb("package.json"));
  await assertBundledQuickJS(root, hb("package.json"));
  if (plat === "darwin") {
    const kc = hb("dist/kulo-vault-keychain");
    await run("/usr/bin/clang", [
      "-x", "c", "-O2", "-mmacosx-version-min=13.0", "-Wall", "-Wextra", "-Werror", "-Wno-deprecated-declarations",
      "-framework", "CoreFoundation", "-framework", "Security", hb("native/kulo-vault-keychain.c"), "-o", kc,
    ]);
    await run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "io.kulo.connection-vault-helper", kc]);
    await safeChmod(kc, 0o500); await assertRegularFile(kc);

    const bleBin = hb("dist/kulo-muse-ble");
    const blePlist = join(os.tmpdir(), `kulo-muse-ble-info-${randomUUID()}.plist`);
    try {
      await fs.writeFile(
        blePlist,
        '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>io.kulo.muse-ble-helper</string><key>CFBundleName</key><string>Kulo Muse BLE</string><key>NSBluetoothAlwaysUsageDescription</key><string>Kulo 通过蓝牙与手机 Muse App 完成一次性设备配对，用于向 Meta Muse 发送消息。</string></dict></plist>',
        { mode: 0o600 },
      );
      await run("/usr/bin/swiftc", [
        "-O", "-target", `${arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`,
        hb("native/kulo-muse-ble.swift"),
        "-framework", "AppKit", "-framework", "CoreBluetooth", "-framework", "Foundation",
        "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", blePlist,
        "-o", bleBin,
      ]);
      await run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "io.kulo.muse-ble-helper", bleBin]);
      await safeChmod(bleBin, 0o500); await assertRegularFile(bleBin);
    } finally {
      await rmForce(blePlist);
    }
  }
  if (!isWin(plat)) await assertClosedLinks(stage);
}

// CI and --update-trust-file can provide pins after the workspace build. Replace
// the reserved header on checked staged copies before signing the app manifest.
export async function sealPeerTrust(appDir, trust) {
  const env = await pkgRoot(createRequire(join(appDir, "package.json")), "@kulo/env");
  check(contained(await fs.realpath(appDir), env), "设备运行包目录位于安装包外。");
  const header = standbyTrustBanner(trust);
  for (const bundle of peerBundles) {
    const file = join(env, "dist", bundle);
    const src = await fs.readFile(file, "utf8"), nl = src.indexOf("\n");
    check(nl > 0 && src.startsWith("const KULO_STANDBY_TRUST = "), "设备运行包缺少发布信任配置入口，请重新构建。");
    if (src.slice(0, nl) !== header) await writeAtomic(file, header + src.slice(nl));
  }
}

export async function preparePackagedStage(appDir, runtimeDir, opts) {
  const { platform, appId = APP_ID, updateTrustFile, requireConnector, verifyConnectorManifest, archiveSource = true, extraBundle = {} } = opts;
  await prepareRuntimePayload(appDir, {
    platform, arch: process.arch,
    requireConnector: Boolean(requireConnector ?? (process.env.KULO_REQUIRE_CONNECTOR === "1")),
    verifyConnectorManifest: Boolean(verifyConnectorManifest ?? true),
  });
  if (updateTrustFile) {
    const trust = await readUpdateTrustFile(updateTrustFile);
    await sealPeerTrust(appDir, trust);
    await writeLine(join(appDir, "kulo-update-trust.json"), trust, isWin(platform) ? undefined : { mode: 0o644 });
  }
  const nodePath = await portableNode(runtimeDir, { platform });
  await prepareRecoveryRuntime(appDir, runtimeDir, { platform });
  const manifest = await readJson(join(desktopRoot, "package.json")), helpers = await loadCustomSrc();
  const prepared = await helpers.packageBuildSource(workspaceRoot, archiveSource ? join(appDir, "kulo-source.json.gz") : undefined, manifest.version);
  if (archiveSource) {
    await writeLine(join(appDir, "kulo-source.json"), prepared.source);
    await safeChmod(join(appDir, "kulo-source.json.gz"), 0o644);
  }
  const id = await writeBuildInputs(appDir, workspaceRoot, prepared);
  await writeJson(join(runtimeDir, "bundle.json"), {
    appId, ...extraBundle, appVersion: manifest.version,
    nodeVersion: process.versions.node, platform, arch: process.arch, ...id, builtAt: new Date().toISOString(),
  });
  return {
    manifest, nodePath,
    releaseOptions: {
      version: manifest.version, kind: "custom", sourceCommit: id.sourceCommit,
      sourceTreeHash: id.sourceTreeHash, shellVersion: manifest.version, checks: ["closed-dependencies"],
    },
  };
}

export async function stampAndFinalize(appDir, runtimeDir, { appName, releaseOptions, beforeFinalize }) {
  const pkg = join(appDir, "package.json");
  await writeJson(pkg, { ...(await readJson(pkg)), productName: appName });
  const hook = await beforeFinalize?.();
  await finalizePackagedRelease(appDir, runtimeDir, releaseOptions);
  return hook;
}

export async function stageElectronApp({
  platform, options, tempPrefix, resourcesRel, resolveBundlePath, packagerOptions, beforeFinalize, afterFinalize,
}) {
  const appName = APP_NAME, appId = APP_ID;
  await (await import("./ensure-electron.mjs")).ensureElectron();
  const output = validateOutputDir(options.outputDir);
  if (platform === "linux") await fs.mkdir(output, { recursive: true });
  return withTempDir(tempPrefix, async (tmp) => {
    const appDir = join(tmp, "app"), runtimeDir = join(tmp, "runtime");
    const ePkg = createRequire(import.meta.url).resolve("electron/package.json");
    const electronVersion = (await readJson(ePkg)).version, checksums = await readJson(join(dirname(ePkg), "checksums.json"));
    const { manifest, releaseOptions } = await preparePackagedStage(appDir, runtimeDir, {
      ...options, platform, appId, extraBundle: { electronVersion },
    });
    const copyOpts = isWin(platform) ? { derefSymlinks: true } : {
      derefSymlinks: false, ignore: /^\/node_modules(?:\/|$)/,
      afterCopy: [async ({ buildPath }) => {
        await copyTree(join(appDir, "node_modules"), join(buildPath, "node_modules"));
        await assertClosedLinks(buildPath);
      }],
    };
    const bundles = await (await import("@electron/packager")).packager({
      dir: appDir, name: appName, appVersion: manifest.version, electronVersion, download: { checksums },
      platform, arch: process.arch, out: output, overwrite: true, asar: false, prune: false,
      ...copyOpts, ...packagerOptions({ appName, appId }), extraResource: [runtimeDir],
    });
    check(bundles.length === 1 && bundles[0], `没有生成唯一的 ${platform} 应用。`);
    const bundle = resolveBundlePath ? resolveBundlePath(bundles[0], appName) : bundles[0];
    const res = join(bundle, resourcesRel), app = join(res, "app");
    const hookResult = await stampAndFinalize(app, join(res, "runtime"), {
      appName, releaseOptions,
      beforeFinalize: beforeFinalize ? () => beforeFinalize({ bundle, appName, appId }) : undefined,
    });
    return afterFinalize({ bundle, output, manifest, appName, appId, hookResult });
  });
}

export async function verifyPackagedBundle(bundle, { platform, resourcesRel, executableRel, extraFiles = [], extraVerify }) {
  const resources = join(bundle, resourcesRel), app = join(resources, "app"), runtimeDir = join(resources, "runtime");
  const node = join(runtimeDir, isWin(platform) ? "node.exe" : "node");
  for (const f of [
    join(bundle, executableRel), ...[...COMMON_FILES, ...extraFiles].map((r) => join(app, r)),
    join(runtimeDir, "recovery/bin.js"), join(runtimeDir, isWin(platform) ? "kulo-rescue.cmd" : "kulo-rescue"),
  ]) await assertRegularFile(f);
  if (!isWin(platform)) await assertClosedLinks(app);
  await extraVerify?.({ resources, app, runtimeDir, node });
  await runPackagedSmokeTest(node, app, runtimeDir, { platform });
  return bundle;
}

export async function runPackagedSmokeTest(nodePath, appDir, runtimeDir, opts = {}) {
  const plat = platOf(opts), sys = process.env.SystemRoot ?? "C:\\Windows", tmp = os.tmpdir();
  const env = isWin(plat)
    ? {
        PATH: `${dirname(nodePath)};${sys}\\System32;${sys}`, SystemRoot: sys, WINDIR: process.env.WINDIR ?? sys,
        ComSpec: process.env.ComSpec ?? `${sys}\\System32\\cmd.exe`, TEMP: tmp, TMP: tmp, USERPROFILE: os.homedir(),
      }
    : { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: os.homedir(), TMPDIR: tmp };
  const smoke = [
    "const { createRequire } = await import('node:module'); const { join } = await import('node:path'); const { pathToFileURL } = await import('node:url');",
    "await import('@kulo/hub');",
    "const hubEntry = createRequire(join(process.cwd(), 'package.json')).resolve('@kulo/hub');",
    "const Cipher = createRequire(hubEntry)('better-sqlite3-multiple-ciphers'); const db = new Cipher(':memory:');",
    "db.pragma('cipher=sqlcipher'); if (db.pragma('cipher', {simple:true}) !== 'sqlcipher') throw new Error('加密数据库自检失败。'); db.close();",
    "const piImagesNode = createRequire(hubEntry).resolve('@earendil-works/pi-durable/images/pi-images/node');",
    "const { createNodePiImages } = await import(pathToFileURL(piImagesNode).href);",
    "const piImages = await createNodePiImages({ worker: false, idleMs: 0 });",
    "const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64');",
    "if (!(await piImages.prepare(tinyPng, 'image/png', { maxWidth: 64, maxHeight: 64, maxBytes: 1024 }))?.data) throw new Error('安装包缺少可用的 pi-images WASM 运行时。');",
    "const { spawnSync } = await import('node:child_process'); const { existsSync } = await import('node:fs'); const { dirname } = await import('node:path');",
    `const llamaBin = join(hubEntry, '../../native/llama-${plat}-${process.arch}/${isWin(plat) ? "llama-server.exe" : "llama-server"}');`,
    "if (existsSync(llamaBin)) { const env = process.platform === 'linux' ? { ...process.env, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ? `${dirname(llamaBin)}:${process.env.LD_LIBRARY_PATH}` : dirname(llamaBin) } : process.env; const r = spawnSync(llamaBin, ['--version'], { encoding: 'utf8', timeout: 10000, env }); if (r.status !== 0 || !`${r.stdout ?? ''}\\n${r.stderr ?? ''}`.includes('version:')) throw new Error('内置 GPU 推理引擎自检失败。'); }",
    "await import('@kulo/env'); await import('@kulo/cli');",
    "const { readFileSync } = await import('node:fs');",
    "if (existsSync(join(process.cwd(), 'kulo-release.json'))) {",
    "  const envReq = createRequire(createRequire(join(process.cwd(), 'package.json')).resolve('@kulo/env'));",
    "  const claudeSdk = await import(pathToFileURL(envReq.resolve('@anthropic-ai/claude-agent-sdk')).href);",
    "  if (typeof claudeSdk.query !== 'function') throw new Error('Claude SDK 导入自检失败。');",
    "  for (const cli of ['agent-browser', 'agent-desktop']) {",
    "    const mp = envReq.resolve(cli + '/package.json'), bin = JSON.parse(readFileSync(mp, 'utf8')).bin?.[cli];",
    "    const exe = join(dirname(mp), bin); if (!existsSync(exe)) throw new Error('缺少 ' + cli + ' 原生可执行文件。');",
    "    if (spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 10000 }).status !== 0) throw new Error(cli + ' 自检失败。');",
    "  }",
    "  const { bundledPnpm } = await import(pathToFileURL(join(dirname(hubEntry), 'pnpm-toolchain.js')).href);",
    "  const pm = bundledPnpm(process.cwd(), dirname(dirname(hubEntry)), process.execPath);",
    "  const result = spawnSync(pm.command, [...pm.prefixArgs, '--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true, env: { ...process.env, pnpm_config_offline: 'true' } });",
    "  if (result.status !== 0 || result.stdout.trim() !== pm.version) throw new Error('内置 pnpm 自检失败。');",
    "}",
    "const r = await import('@kulo/recovery');",
    "await r.verifyRelease(process.cwd(), await r.readReleaseManifest(process.cwd()), { full: true });",
  ].join(" ");
  const execNode = (cwd, code) => run(nodePath, ["--input-type=module", "-e", code], { cwd, env, maxBuffer: 1024 * 1024, windowsHide: true });
  const hub = await pkgRoot(createRequire(join(appDir, "package.json")), "@kulo/hub");
  await assertBundledQuickJS(appDir, join(hub, "package.json"), nodePath, env);
  await execNode(appDir, smoke);
  await execNode(runtimeDir, "await import('./recovery/index.js');");
}
