import fs from "node:fs/promises";
import { constants, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

export const run = promisify(execFile);
export const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
export const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const APP_NAME = "Kulo Dev", APP_ID = "io.kulo.desktop.dev";
export const RELEASE_APP_NAME = "Kulo", RELEASE_APP_ID = "io.kulo.desktop";

const LINUX_SYS_LIBS = /^(?:linux-vdso\.so|ld-linux|lib(?:c|m|dl|pthread|rt|stdc\+\+|gcc_s)\.so\.)/i;
const COMMON_FILES = ["dist/main.js", "dist/shell.js", "dist/runtime.js", "web/dist/index.html", "assets/kulo-icon.png"];
export const TRAY_TEMPLATES = ["", "@2x"].map((s) => `assets/kulo-trayTemplate${s}.png`);
export const TRAY_BADGES = ["light", "dark"].flatMap((t) => ["", "@2x"].map((s) => `assets/kulo-tray-badge-${t}${s}.png`));
const TRAY_THEMED = ["light", "dark"].flatMap((t) => ["", "@2x"].map((s) => `assets/kulo-tray-${t}${s}.png`));

const check = (ok, msg) => { if (!ok) throw new Error(msg); };
export const readJson = async (f) => JSON.parse(await fs.readFile(f, "utf8"));
export const writeJson = (f, v, mode) =>
  fs.writeFile(f, `${JSON.stringify(v, null, 2)}\n`, mode ? { mode } : undefined);
export const lstatOptional = (f) =>
  fs.lstat(f).catch((e) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
export const safeChmod = async (t, mode) => { if (process.platform !== "win32") await fs.chmod(t, mode); };
export const assertRegularFile = async (f) => { check((await fs.stat(f)).isFile(), `缺少运行文件：${f}`); };
export const copyTree = (src, dst, extra = {}) =>
  fs.cp(src, dst, { recursive: true, dereference: false, verbatimSymlinks: true, ...extra });
export async function writeExec(file, content) {
  await fs.writeFile(file, content, { mode: 0o755 });
  await safeChmod(file, 0o755);
}
export async function withTempDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try { return await fn(dir); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}
export async function readMacBundleId(bundle) {
  const args = ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(bundle, "Contents/Info.plist")];
  return (await run("/usr/bin/plutil", args)).stdout.trim();
}

const sha256File = async (f) => createHash("sha256").update(await fs.readFile(f)).digest("hex");
const loadCustomizationSource = () =>
  import(pathToFileURL(path.join(workspaceRoot, "packages/hub/dist/customization-source.js")).href);
const isObjKeys = (v, keys) =>
  Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k)));
const resolvePkgRoot = async (req, name) => path.dirname(path.dirname(await fs.realpath(req.resolve(name))));
const isCleanHttpsUrl = (u) => u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
const readOptional = (f) => fs.readFile(f, "utf8").catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));
const buildIdentityFromSource = async (root, source) => ({
  ...(source.commit ? { sourceCommit: source.commit } : {}),
  sourceTreeHash: source.treeHash,
  dependencyLockHash: await sha256File(path.join(root, "pnpm-lock.yaml")),
});

async function assertRegularNoLink(file, maxBytes, msg) {
  const stat = await fs.lstat(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxBytes, msg);
  return stat;
}

async function walkDir(dir, onEntry) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if ((await onEntry(entry, full)) !== false && entry.isDirectory()) await walkDir(full, onEntry);
  }
}

export function resolveDesktopChannel(opts = {}) {
  const raw = opts.channel ?? process.env.KULO_DESKTOP_CHANNEL ?? "dev";
  const ch = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!ch || ch === "dev") return { channel: "dev", appName: APP_NAME, appId: APP_ID };
  if (ch === "release") return { channel: "release", appName: RELEASE_APP_NAME, appId: RELEASE_APP_ID };
  throw new Error(`无效的桌面发布通道：${String(raw)}（仅支持 dev 或 release）。`);
}

export function contained(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export async function writeSha256File(filePath) {
  const digest = await sha256File(filePath), sha256Path = `${filePath}.sha256`;
  await fs.writeFile(sha256Path, `${digest}  ${path.basename(filePath)}\n`, "utf8");
  return { digest, sha256Path };
}

export function validateOutputDir(outputDir, msg = "桌面产物目录无效。") {
  const out = outputDir ?? path.join(workspaceRoot, "dist/desktop");
  check(path.isAbsolute(out) && path.parse(out).root !== out && !contained(path.join(desktopRoot, "dist"), out), msg);
  return out;
}

export async function readUpdateTrustFile(filename) {
  check(path.isAbsolute(filename), "更新信任文件必须使用绝对路径。");
  await assertRegularNoLink(filename, 64 * 1024, "更新信任文件无效。");
  const input = await readJson(filename);
  check(isObjKeys(input, ["formatVersion", "keys", "feedUrl", "source"]) && input.formatVersion === 1, "更新信任配置格式无效。");
  const keys = input.keys ?? {};
  check(keys && typeof keys === "object" && !Array.isArray(keys) && Object.keys(keys).length <= 16, "更新信任公钥无效。");
  for (const [id, pem] of Object.entries(keys)) {
    check(
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) && typeof pem === "string" && pem.length <= 8192 &&
      pem.trim().startsWith("-----BEGIN PUBLIC KEY-----") && createPublicKey(pem).asymmetricKeyType === "ed25519",
      "信任配置只接受 Ed25519 公钥。",
    );
  }
  if (input.feedUrl !== undefined) {
    check(typeof input.feedUrl === "string" && input.feedUrl.length <= 2048, "更新地址无效。");
    check(isCleanHttpsUrl(new URL(input.feedUrl)), "更新地址必须是不含凭据的固定 HTTPS 地址。");
  }
  if (input.source !== undefined) {
    const s = input.source;
    check(
      isObjKeys(s, ["repositoryUrl", "commit", "version"]) && typeof s.repositoryUrl === "string" &&
      typeof s.commit === "string" && /^[a-f0-9]{40,64}$/.test(s.commit) &&
      typeof s.version === "string" && s.version.trim() && s.version.length <= 80,
      "官方源码配置无效。",
    );
    const u = new URL(s.repositoryUrl);
    check(
      isCleanHttpsUrl(u) && u.hostname === "github.com" && !u.port && /^\/[\w.-]+\/[\w.-]+(?:\.git)?\/?$/.test(u.pathname),
      "官方源码必须使用固定公开仓库地址。",
    );
  }
  return {
    formatVersion: 1, keys,
    ...(input.feedUrl ? { feedUrl: input.feedUrl } : {}),
    ...(input.source ? { source: input.source } : {}),
  };
}

export async function createBuildIdentity(sourceRoot = workspaceRoot) {
  const root = await fs.realpath(sourceRoot);
  return buildIdentityFromSource(root, await (await loadCustomizationSource()).customizationSourceIdentity(root));
}

export async function finalizePackagedRelease(appDir, runtimeDir, opts) {
  const recPath = createRequire(path.join(appDir, "package.json")).resolve("@kulo/recovery");
  const rec = await import(pathToFileURL(recPath).href);
  const release = await rec.createReleaseManifest(appDir, opts);
  await rec.writeReleaseManifest(appDir, release);
  for (const name of ["kulo-release.json", "kulo-release.identity.json"]) await safeChmod(path.join(appDir, name), 0o644);
  const bundleFile = path.join(runtimeDir, "bundle.json");
  await writeJson(bundleFile, { ...(await readJson(bundleFile)), releaseId: release.id });
  return release;
}

export async function prepareRecoveryRuntime(appDir, runtimeDir, opts = {}) {
  const plat = opts.platform ?? process.platform, appReq = createRequire(path.join(appDir, "package.json"));
  const target = path.join(runtimeDir, "recovery");
  await fs.cp(path.dirname(await fs.realpath(appReq.resolve("@kulo/recovery"))), target, { recursive: true });
  await fs.writeFile(path.join(target, "package.json"), '{"private":true,"type":"module"}\n');
  await assertRegularFile(path.join(target, "bin.js"));
  if (plat === "win32") {
    await fs.writeFile(path.join(runtimeDir, "kulo-rescue.cmd"), '@echo off\r\n"%~dp0node.exe" "%~dp0recovery\\bin.js" %*\r\n', "utf8");
  } else {
    const sh = '#!/bin/sh\nd=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$d/node" "$d/recovery/bin.js" "$@"\n';
    await writeExec(path.join(runtimeDir, "kulo-rescue"), sh);
  }
  if (plat === "darwin") {
    const src = path.join(path.dirname(await fs.realpath(appReq.resolve("@kulo/env"))), "macos-worker-cleanup");
    await assertRegularNoLink(src, 4 * 1024 * 1024, "救援清理程序必须来自稳定包内的普通文件。");
    check(contained(await fs.realpath(appDir), src), "救援清理程序必须来自稳定包内的普通文件。");
    const dst = path.join(target, "macos-worker-cleanup");
    await fs.copyFile(src, dst, constants.COPYFILE_EXCL);
    await safeChmod(dst, 0o500);
    const meta = { formatVersion: 1, file: "macos-worker-cleanup", sha256: await sha256File(dst) };
    await fs.writeFile(path.join(target, "kulo-cleanup-runtime.json"), `${JSON.stringify(meta)}\n`, { flag: "wx", mode: 0o444 });
  }
}

export async function verifyRecoveryCleanupRuntime(recoveryDir) {
  const metaFile = path.join(recoveryDir, "kulo-cleanup-runtime.json");
  await assertRegularNoLink(metaFile, 4096, "救援清理程序清单无效。");
  const meta = await readJson(metaFile);
  check(
    isObjKeys(meta, ["formatVersion", "file", "sha256"]) && meta.formatVersion === 1 &&
    meta.file === "macos-worker-cleanup" && typeof meta.sha256 === "string" && /^[a-f0-9]{64}$/.test(meta.sha256),
    "救援清理程序清单无效。",
  );
  const exe = path.join(recoveryDir, "macos-worker-cleanup");
  const stat = await assertRegularNoLink(exe, 4 * 1024 * 1024, "救援清理程序或执行权限无效。");
  check((stat.mode & 0o777) === 0o500, "救援清理程序或执行权限无效。");
  check((await sha256File(exe)) === meta.sha256, "救援清理程序摘要不一致。");
  await run(exe, ["--probe"], { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, timeout: 5_000, maxBuffer: 4096 });
}

const IGNORED_PNPM_KEYS = [
  "dev", "production", "dedupePeerDependents", "dedupeInjectedDeps", "enableGlobalVirtualStore", "nodeLinker",
];
function stableWorkspaceState(state) {
  const { lastValidatedTimestamp: _t, filteredInstall: _f, settings, ...rest } = state, s = { ...settings };
  for (const k of IGNORED_PNPM_KEYS) delete s[k];
  return JSON.stringify({ ...rest, settings: s });
}

export async function withPreservedWorkspaceState(dir, action) {
  const cache = path.join(dir, "node_modules/.pnpm-workspace-state-v1.json");
  const original = await readOptional(cache), state = original === null ? null : JSON.parse(original);
  const baseFiles = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "node_modules/.modules.yaml"];
  const watched = new Set(baseFiles.map((f) => path.join(dir, f)));
  for (const p of Object.keys(state?.projects ?? {})) if (contained(dir, p)) watched.add(path.join(p, "package.json"));
  const before = await Promise.all([...watched].map(readOptional));
  try { return await action(); }
  finally {
    const after = await Promise.all([...watched].map(readOptional)), cur = await readOptional(cache);
    const stateDrifted = state && cur !== null && stableWorkspaceState(state) !== stableWorkspaceState(JSON.parse(cur));
    check(!before.some((c, i) => c !== after[i]) && !stateDrifted, "打包期间工作区依赖或配置发生变化，请重新安装依赖后重试。");
    if (cur !== original) {
      if (original === null) await fs.rm(cache, { force: true });
      else {
        const tmp = `${cache}.kulo-${randomUUID()}.tmp`;
        try { await fs.writeFile(tmp, original, { flag: "wx" }); await fs.rename(tmp, cache); }
        finally { await fs.rm(tmp, { force: true }); }
      }
    }
  }
}

export async function assertClosedLinks(dir) {
  const root = await fs.realpath(dir);
  await walkDir(root, async (e, file) => {
    if (e.isSymbolicLink()) check(contained(root, await fs.realpath(file)), `安装包的符号链接指向包外：${file}`);
  });
}

async function resolveSelfLink(stage, sourceDesktopRoot) {
  const self = path.join(stage, "node_modules/.pnpm/node_modules/@kulo/desktop"), stat = await lstatOptional(self);
  if (!stat) return undefined;
  const target = stat.isSymbolicLink() ? path.resolve(path.dirname(self), await fs.readlink(self)) : undefined;
  const allowed = new Set([path.resolve(stage), await fs.realpath(stage), path.resolve(sourceDesktopRoot)]);
  try { allowed.add(await fs.realpath(sourceDesktopRoot)); } catch { /* ignore */ }
  return { self, stat, target, allowed };
}

export async function repairDeployedSelfLink(stage, sourceDesktopRoot = desktopRoot) {
  const info = await resolveSelfLink(stage, sourceDesktopRoot);
  if (!info) return;
  check(info.stat.isSymbolicLink(), "部署的桌面包自身引用不是符号链接。");
  if (info.target === path.resolve(stage) || info.target === await fs.realpath(stage)) return;
  check(info.allowed.has(info.target), "部署的桌面包自身引用指向未知位置。");
  await fs.unlink(info.self);
  await fs.symlink(path.relative(path.dirname(info.self), stage), info.self, "dir");
}

export async function materializeWindowsNodeModules(stage, sourceDesktopRoot = desktopRoot) {
  const stageRoot = await fs.realpath(stage), info = await resolveSelfLink(stageRoot, sourceDesktopRoot);
  if (info) {
    if (info.stat.isSymbolicLink()) {
      check(info.allowed.has(info.target), "部署的桌面包自身引用指向未知位置。");
      await fs.unlink(info.self);
    } else await fs.rm(info.self, { recursive: true, force: true });
  }
  const nodeModules = path.join(stageRoot, "node_modules");
  if (!existsSync(nodeModules)) return;
  const deref = async (cur, ancestors) => {
    for (const entry of await fs.readdir(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name), stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) {
        const resolved = await fs.realpath(full);
        check(contained(stageRoot, resolved), `Windows 部署依赖链接指向包外：${full}`);
        await fs.unlink(full);
        if (resolved === stageRoot || ancestors.has(resolved)) continue;
        if ((await fs.stat(resolved)).isDirectory()) {
          await fs.cp(resolved, full, { recursive: true, dereference: true });
          await deref(full, new Set([...ancestors, resolved]));
        } else await fs.copyFile(resolved, full);
      } else if (stat.isDirectory()) await deref(full, new Set([...ancestors, await fs.realpath(full)]));
    }
  };
  await deref(nodeModules, new Set([stageRoot, nodeModules]));
  await walkDir(nodeModules, (e, full) => { check(!e.isSymbolicLink(), `Windows 产物仍包含符号链接：${full}`); });
}

const COREPACK_RELS = [
  "../lib/node_modules/corepack/dist/pnpm.js", "node_modules/corepack/dist/pnpm.js",
  "../lib/node_modules/corepack/dist/corepack.js", "node_modules/corepack/dist/corepack.js",
];

export function resolvePnpmInvocation(sourceRoot = workspaceRoot) {
  const envPath = process.env.npm_execpath;
  if (envPath && /\bpnpm\.(?:m?js|cjs)$/i.test(envPath) && existsSync(envPath)) {
    return { command: process.execPath, prefixArgs: [envPath] };
  }
  for (const base of [path.join(sourceRoot, "packages/hub/package.json"), path.join(sourceRoot, "package.json")]) {
    if (!existsSync(base)) continue;
    try {
      const pkgPath = createRequire(base).resolve("pnpm/package.json"), pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pnpm;
      const candidate = typeof bin === "string" ? path.resolve(path.dirname(pkgPath), bin) : undefined;
      if (candidate && existsSync(candidate)) return { command: process.execPath, prefixArgs: [candidate] };
    } catch { /* fall through */ }
  }
  const nodeDir = path.dirname(process.execPath);
  for (const rel of COREPACK_RELS) {
    const c = path.resolve(nodeDir, rel);
    if (existsSync(c)) return { command: process.execPath, prefixArgs: c.endsWith("corepack.js") ? [c, "pnpm"] : [c] };
  }
  return process.platform === "win32"
    ? { command: process.env.ComSpec ?? "cmd.exe", prefixArgs: ["/d", "/s", "/c", "pnpm"] }
    : { command: "pnpm", prefixArgs: [] };
}

async function trimPackage(dir, allowed) {
  for (const e of await fs.readdir(dir)) {
    if (!allowed.has(e) && !/^licen[sc]e(?:\.|$)/i.test(e)) await fs.rm(path.join(dir, e), { recursive: true, force: true });
  }
  const dist = path.join(dir, "dist");
  if (existsSync(dist)) {
    await walkDir(dist, async (e, file) => {
      if (!e.isDirectory() && /\.map$|\.d\.[cm]?ts$|\.test\.[cm]?js$/.test(e.name)) await fs.rm(file);
    });
  }
}

export async function portableNode(runtime, opts = {}) {
  const plat = opts.platform ?? process.platform, source = await fs.realpath(opts.nodePath ?? process.execPath);
  const [major, minor] = process.versions.node.split(".").map(Number);
  check(major > 22 || (major === 22 && minor >= 20), "打包 Kulo 需要 Node.js ≥22.20.0。");
  if (plat === "darwin") {
    const libs = (await run("/usr/bin/otool", ["-L", source])).stdout.split("\n").slice(1)
      .map((l) => l.trim().split(" (", 1)[0]).filter(Boolean);
    check(
      libs.length && libs.every((l) => l.startsWith("/usr/lib/") || l.startsWith("/System/Library/")),
      "当前 Node 依赖包外动态库，请使用 Node.js 官方 macOS 二进制分发运行打包命令。",
    );
  } else if (plat === "linux") {
    const bad = (await run("ldd", [source])).stdout.split("\n").map((l) => l.trim()).filter(Boolean)
      .filter((l) => { const lib = l.split(/\s+/)[0] ?? ""; return lib && !LINUX_SYS_LIBS.test(path.basename(lib)); });
    check(!bad.length, `当前 Node 依赖非标准动态库（请使用官方 Linux 二进制分发）：${bad.join(", ")}`);
  }
  await fs.mkdir(runtime, { recursive: true });
  const target = path.join(runtime, plat === "win32" ? "node.exe" : "node");
  await fs.copyFile(source, target); await safeChmod(target, 0o755);
  const license = [plat === "win32" ? "../LICENSE" : "../../LICENSE", plat === "win32" ? "../../LICENSE" : "../LICENSE"]
    .map((r) => path.resolve(source, r)).find(existsSync);
  check(license, "当前 Node.js 安装缺少 LICENSE，请使用包含许可文件的官方 Node.js 分发打包。");
  await fs.copyFile(license, path.join(runtime, "NODE-LICENSE"));
  return target;
}

export async function prepareAgentClis(envPackage, opts = {}) {
  const plat = opts.platform ?? process.platform, arch = opts.arch ?? process.arch;
  const ext = plat === "win32" ? ".exe" : "", envReq = createRequire(path.join(envPackage, "package.json"));
  for (const name of ["agent-browser", "agent-desktop"]) {
    const manifestPath = envReq.resolve(`${name}/package.json`), dir = path.dirname(manifestPath);
    const manifest = await readJson(manifestPath);
    const binName = `${name}-${plat}-${arch}${ext}`, binPath = path.join(dir, "bin", binName);
    if (name === "agent-browser") {
      const loc = await import(pathToFileURL(path.join(dir, "scripts/native.js")).href);
      const src = loc.findNativeBinary(dir, loc.nativeTarget(plat, arch));
      check(src, `安装包缺少 agent-browser 的 ${plat}-${arch} 原生运行文件。`);
      if (path.resolve(src) !== binPath) await fs.copyFile(src, binPath);
    } else if (plat === "darwin") {
      const helper = path.join(dir, "bin/agent-desktop-macos-helper");
      await fs.copyFile(`${helper}-darwin-${arch}`, helper); await safeChmod(helper, 0o755);
    } else if (plat === "linux") {
      const helper = path.join(dir, "bin/agent-desktop-linux-clipboard-owner");
      if (existsSync(`${helper}-linux-${arch}`)) await fs.copyFile(`${helper}-linux-${arch}`, helper);
      if (existsSync(helper)) await safeChmod(helper, 0o755);
    }
    await assertRegularFile(binPath); await safeChmod(binPath, 0o755);
    manifest.bin = { ...manifest.bin, [name]: `./bin/${binName}` };
    await writeJson(manifestPath, manifest);
  }
}
export const prepareMacAgentClis = prepareAgentClis;

export async function preserveConnectorBroker(payloadRoot, opts) {
  const plat = opts.platform ?? process.platform, arch = opts.arch ?? process.arch;
  const payload = await fs.realpath(payloadRoot), sourceRoot = await fs.realpath(opts.workspaceRoot);
  const filename = `kulo-connector-${plat}-${arch}${plat === "win32" ? ".exe" : ""}`;
  const deployedHub = async (root) => {
    const hub = await resolvePkgRoot(createRequire(path.join(root, "package.json")), "@kulo/hub");
    check(contained(root, hub), "手机连接模块所属依赖指向制品外部。");
    return hub;
  };
  const findBroker = async (root, nativeDir) => {
    const dStat = await lstatOptional(nativeDir);
    if (!dStat) return undefined;
    check(dStat.isDirectory() && !dStat.isSymbolicLink(), "手机连接模块目录必须是普通目录。");
    const file = path.join(nativeDir, filename), stat = await lstatOptional(file);
    if (!stat) return undefined;
    const isExec = plat === "win32" || (stat.mode & 0o111);
    check(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 128 * 1024 * 1024 && isExec, "手机连接模块必须是可执行的普通文件。");
    const canonical = await fs.realpath(file);
    check(contained(root, canonical), "手机连接模块指向制品外部。");
    return { file: canonical, mode: stat.mode & 0o777 };
  };
  const nativeDir = path.join(await deployedHub(payload), "native");
  let finalPath = (await findBroker(payload, nativeDir))?.file;
  if (!finalPath) {
    let selected = await findBroker(sourceRoot, path.join(sourceRoot, "packages/hub/native"));
    if (!selected && opts.basePayloadRoot) {
      check(path.isAbsolute(opts.basePayloadRoot), "基础制品必须使用绝对路径。");
      const base = await fs.realpath(opts.basePayloadRoot);
      selected = await findBroker(base, path.join(await deployedHub(base), "native"));
    }
    if (!selected) { check(!opts.required, `发布包缺少必需的手机连接模块：${filename}`); return; }
    await fs.mkdir(nativeDir, { recursive: true, mode: 0o755 });
    const dStat = await fs.lstat(nativeDir);
    check(dStat.isDirectory() && !dStat.isSymbolicLink() && contained(payload, await fs.realpath(nativeDir)), "手机连接模块输出目录无效。");
    finalPath = path.join(nativeDir, filename);
    await fs.copyFile(selected.file, finalPath, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await safeChmod(finalPath, selected.mode);
  }
  if (opts.verifyManifest) {
    const manifestPath = opts.connectorManifestPath ?? fileURLToPath(new URL("./connector-manifest.json", import.meta.url));
    const expected = (await readJson(manifestPath))?.binaries?.[`${plat}-${arch}`]?.sha256?.trim();
    check(expected, `手机连接模块 ${filename} 缺少受信任的 SHA-256 清单摘要（${plat}-${arch}）。`);
    const actual = await sha256File(finalPath);
    check(actual === expected, `手机连接模块 ${filename} SHA-256 校验失败（期望 ${expected}，实际 ${actual}）。`);
  }
}

export async function prepareRuntimePayload(stage, opts = {}) {
  const sourceRoot = await fs.realpath(opts.workspaceRoot ?? workspaceRoot);
  const plat = opts.platform ?? process.platform, arch = opts.arch ?? process.arch;
  check(path.isAbsolute(stage), "运行制品目录必须是绝对路径。");
  stage = path.join(await fs.realpath(path.dirname(stage)), path.basename(stage));
  check(!contained(sourceRoot, stage) && !contained(stage, sourceRoot), "运行制品目录必须独立于源码工作区。");
  const existing = await lstatOptional(stage);
  check(!existing || (existing.isDirectory() && !existing.isSymbolicLink() && !(await fs.readdir(stage)).length), "运行制品目录必须是空的普通目录。");
  check((await readJson(path.join(sourceRoot, "package.json"))).name === "kulo-monorepo", "候选源码不是 Kulo 工作区。");
  check(["darwin", "linux", "win32"].includes(plat), `不支持的运行制品构建平台：${plat}`);

  const pnpm = resolvePnpmInvocation(sourceRoot);
  const deployEnv = plat === "win32" ? { ...process.env, pnpm_config_node_linker: "hoisted" } : process.env;
  await withPreservedWorkspaceState(sourceRoot, async () => {
    try {
      await run(pnpm.command, [...pnpm.prefixArgs, "--filter", "@kulo/desktop", "deploy", "--legacy", "--prod", stage], {
        cwd: sourceRoot, env: deployEnv, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      });
    } catch (e) {
      throw new Error(["生产依赖部署失败。", e.stdout?.trim(), e.stderr?.trim(), e.message].filter(Boolean).join("\n"), { cause: e });
    }
  });
  const srcDesktop = path.join(sourceRoot, "packages/desktop");
  if (plat === "win32") await materializeWindowsNodeModules(stage, srcDesktop);
  else { await repairDeployedSelfLink(stage, srcDesktop); await assertClosedLinks(stage); }

  const deployedReq = createRequire(path.join(stage, "package.json")), pkgs = {};
  for (const name of ["hub", "env", "recovery", "cli"]) pkgs[name] = await resolvePkgRoot(deployedReq, `@kulo/${name}`);
  pkgs.protocol = await resolvePkgRoot(createRequire(path.join(pkgs.hub, "package.json")), "@kulo/protocol");
  const stageRoot = await fs.realpath(stage);
  check(Object.values(pkgs).every((d) => contained(stageRoot, d)), "部署的工作区依赖指向安装包外部。");

  await preserveConnectorBroker(stage, {
    workspaceRoot: sourceRoot, basePayloadRoot: opts.basePayloadRoot, platform: plat, arch,
    required: Boolean(opts.requireConnector), verifyManifest: Boolean(opts.verifyConnectorManifest),
  });
  await prepareAgentClis(pkgs.env, { platform: plat, arch });
  const baseKeep = ["dist", "node_modules", "package.json"];
  const trimPlan = [
    [stage, ["assets"]], [pkgs.hub, ["native", "scripts"]], [pkgs.env, ["native", "bin"]],
    [pkgs.cli, []], [pkgs.protocol, []], [pkgs.recovery, []],
  ];
  for (const [dir, extra] of trimPlan) await trimPackage(dir, new Set([...baseKeep, ...extra]));
  const hubScripts = path.join(pkgs.hub, "scripts");
  if (existsSync(hubScripts)) {
    for (const name of await fs.readdir(hubScripts)) {
      if (name !== "voice-asr-worker.cjs") await fs.rm(path.join(hubScripts, name), { recursive: true, force: true });
    }
  }
  await fs.cp(path.join(sourceRoot, "packages/web/dist"), path.join(stage, "web/dist"), { recursive: true });
  if (plat !== "win32") {
    const dst = path.resolve(pkgs.hub, "../../integrations/hindsight");
    await fs.mkdir(dst, { recursive: true });
    await fs.cp(path.join(sourceRoot, "integrations/hindsight/src"), path.join(dst, "src"), {
      recursive: true, filter: (f) => !f.includes(`${path.sep}__pycache__`) && !f.endsWith(".pyc"),
    });
    await fs.copyFile(path.join(sourceRoot, "integrations/hindsight/pyproject.toml"), path.join(dst, "pyproject.toml"));
  }
  for (const f of ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml", "node_modules/.pnpm-workspace-state-v1.json"]) {
    await fs.rm(path.join(stage, f), { force: true });
  }
  if (plat === "win32") await fs.rm(path.join(stage, "node_modules/.pnpm"), { recursive: true, force: true });

  const stageFiles = [
    "dist/main.js", "dist/runtime.js", "web/dist/index.html", "assets/kulo-icon.png", "assets/kulo.ico",
    ...TRAY_TEMPLATES, ...TRAY_THEMED, ...TRAY_BADGES,
  ];
  const requiredFiles = [
    ...stageFiles.map((r) => path.join(stage, r)),
    path.join(pkgs.env, "dist/peer.mjs"), path.join(pkgs.env, "bin/stdio-relay.mjs"),
    path.join(pkgs.cli, "dist/bin.js"), path.join(pkgs.cli, "dist/headless-host.js"),
    ...(plat === "darwin" ? [
      path.resolve(pkgs.hub, "../env/dist/peer.mjs"), path.join(pkgs.env, "dist/macos-worker-cleanup"),
      path.join(pkgs.hub, "native/kulo-vault-keychain.c"), path.join(pkgs.hub, "dist/kulo-native-applications"),
    ] : []),
  ];
  for (const f of requiredFiles) await assertRegularFile(f);
  if (plat === "darwin") {
    const kc = path.join(pkgs.hub, "dist/kulo-vault-keychain");
    await run("/usr/bin/clang", [
      "-x", "c", "-O2", "-mmacosx-version-min=13.0", "-Wall", "-Wextra", "-Werror", "-Wno-deprecated-declarations",
      "-framework", "CoreFoundation", "-framework", "Security", path.join(pkgs.hub, "native/kulo-vault-keychain.c"), "-o", kc,
    ]);
    await run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "io.kulo.connection-vault-helper", kc]);
    await safeChmod(kc, 0o500);
    await assertRegularFile(kc);
  }
  if (plat !== "win32") await assertClosedLinks(stage);
}

export async function preparePackagedStage(
  appDir, runtimeDir,
  { platform, channel, appId, updateTrustFile, requireConnector, verifyConnectorManifest, archiveSource = true, extraBundle = {} },
) {
  await prepareRuntimePayload(appDir, {
    platform, arch: process.arch,
    requireConnector: Boolean(requireConnector ?? (process.env.KULO_REQUIRE_CONNECTOR === "1")),
    verifyConnectorManifest: Boolean(verifyConnectorManifest ?? (channel === "release")),
  });
  if (updateTrustFile) {
    const trustJson = `${JSON.stringify(await readUpdateTrustFile(updateTrustFile))}\n`;
    await fs.writeFile(path.join(appDir, "kulo-update-trust.json"), trustJson, platform === "win32" ? undefined : { mode: 0o644 });
  }
  const nodePath = await portableNode(runtimeDir, { platform });
  await prepareRecoveryRuntime(appDir, runtimeDir, { platform });
  const manifest = await readJson(path.join(desktopRoot, "package.json")), helpers = await loadCustomizationSource();
  let source;
  if (archiveSource) {
    source = await helpers.createCustomizationSourceArchive(
      workspaceRoot, path.join(appDir, "kulo-source.json.gz"), { version: manifest.version },
    );
    await fs.writeFile(path.join(appDir, "kulo-source.json"), `${JSON.stringify(source)}\n`);
    await safeChmod(path.join(appDir, "kulo-source.json.gz"), 0o644);
  } else source = await helpers.customizationSourceIdentity(workspaceRoot);
  const identity = await buildIdentityFromSource(workspaceRoot, source);
  await writeJson(path.join(runtimeDir, "bundle.json"), {
    appId, channel, ...extraBundle, appVersion: manifest.version,
    nodeVersion: process.versions.node, platform, arch: process.arch, ...identity, builtAt: new Date().toISOString(),
  });
  return {
    manifest, nodePath,
    releaseOptions: {
      version: manifest.version, kind: "custom", sourceCommit: identity.sourceCommit,
      sourceTreeHash: identity.sourceTreeHash, shellVersion: manifest.version, checks: ["closed-dependencies"],
    },
  };
}

export async function stageElectronApp({
  platform, options, tempPrefix, resourcesRel, resolveBundlePath, packagerOptions, beforeFinalize, afterFinalize,
}) {
  const { channel, appName, appId } = resolveDesktopChannel({ channel: options.channel });
  await (await import("./ensure-electron.mjs")).ensureElectron();
  const output = validateOutputDir(options.outputDir);
  if (platform === "linux") await fs.mkdir(output, { recursive: true });
  return withTempDir(tempPrefix, async (tmp) => {
    const appDir = path.join(tmp, "app"), runtimeDir = path.join(tmp, "runtime");
    const eManifest = createRequire(import.meta.url).resolve("electron/package.json");
    const electronVersion = (await readJson(eManifest)).version;
    const checksums = await readJson(path.join(path.dirname(eManifest), "checksums.json"));
    const { manifest, releaseOptions } = await preparePackagedStage(appDir, runtimeDir, {
      platform, channel, appId, updateTrustFile: options.updateTrustFile,
      requireConnector: options.requireConnector, verifyConnectorManifest: options.verifyConnectorManifest,
      extraBundle: { electronVersion },
    });
    const copyOpts = platform === "win32" ? { derefSymlinks: true } : {
      derefSymlinks: false, ignore: /^\/node_modules(?:\/|$)/,
      afterCopy: [async ({ buildPath }) => {
        await copyTree(path.join(appDir, "node_modules"), path.join(buildPath, "node_modules"));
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
    const finalRes = path.join(bundle, resourcesRel), finalApp = path.join(finalRes, "app");
    const pkgPath = path.join(finalApp, "package.json");
    await writeJson(pkgPath, { ...(await readJson(pkgPath)), productName: appName, kuloChannel: channel });
    const hookResult = await beforeFinalize?.({ bundle, finalApp, finalResources: finalRes, appName, appId, channel });
    await finalizePackagedRelease(finalApp, path.join(finalRes, "runtime"), releaseOptions);
    return afterFinalize({ bundle, output, manifest, appName, appId, channel, hookResult });
  });
}

export async function verifyPackagedBundle(bundle, { platform, resourcesRel, executableRel, extraFiles = [], extraVerify }) {
  const resources = path.join(bundle, resourcesRel);
  const app = path.join(resources, "app"), runtimeDir = path.join(resources, "runtime");
  const node = path.join(runtimeDir, platform === "win32" ? "node.exe" : "node");
  await assertRegularFile(path.join(bundle, executableRel));
  for (const rel of [...COMMON_FILES, ...extraFiles]) await assertRegularFile(path.join(app, rel));
  await assertRegularFile(path.join(runtimeDir, "recovery/bin.js"));
  await assertRegularFile(path.join(runtimeDir, platform === "win32" ? "kulo-rescue.cmd" : "kulo-rescue"));
  if (platform !== "win32") await assertClosedLinks(app);
  await extraVerify?.({ resources, app, runtimeDir, node });
  await runPackagedSmokeTest(node, app, runtimeDir, { platform });
  return bundle;
}

export async function runPackagedSmokeTest(nodePath, appDir, runtimeDir, opts = {}) {
  const plat = opts.platform ?? process.platform, sys = process.env.SystemRoot ?? "C:\\Windows";
  const env = plat === "win32"
    ? {
        PATH: `${path.dirname(nodePath)};${sys}\\System32;${sys}`, SystemRoot: sys,
        WINDIR: process.env.WINDIR ?? sys, ComSpec: process.env.ComSpec ?? `${sys}\\System32\\cmd.exe`,
        TEMP: os.tmpdir(), TMP: os.tmpdir(), USERPROFILE: os.homedir(),
      }
    : { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: os.homedir(), TMPDIR: os.tmpdir() };
  const smokeScript = [
    "const hub = await import('@kulo/hub');",
    "const bundled = await hub.inspectBundledBillionContextPackage();",
    "if (!bundled || bundled.version !== hub.BILLION_CONTEXT_KERNEL_VERSION) throw new Error('安装包缺少内置 Billion Context 压缩内核。');",
    "await import('@kulo/env'); await import('@kulo/cli');",
    "const r = await import('@kulo/recovery');",
    "await r.verifyRelease(process.cwd(), await r.readReleaseManifest(process.cwd()), { full: true });",
  ].join(" ");
  await run(nodePath, ["--input-type=module", "-e", smokeScript], { cwd: appDir, env, maxBuffer: 1024 * 1024, windowsHide: true });
  await run(nodePath, ["--input-type=module", "-e", "await import('./recovery/index.js');"], { cwd: runtimeDir, env, maxBuffer: 1024 * 1024, windowsHide: true });
}
