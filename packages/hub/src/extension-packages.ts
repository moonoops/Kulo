import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHost, defineFacet, openStore, sqliteBackend } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import { buildFacet, discoverPlugins, evaluateFacet } from "@earendil-works/chord/plugins";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { redactSecrets } from "@kulo/protocol";
import { resolveWindowsNpmCmdTarget } from "@kulo/env";
import { KuloHttpError } from "./core/errors.js";
import { isRecord } from "./core/validation.js";
import { buildIsolatedToolEnv, listRegularSubdirs, onceClose, runManagedCommand, withPrivateStaging } from "./archive-source-installer.js";
import {
  assertRegularDir, ignoreEnoent, isErrCode, isHex64, isPidAlive, isRegularDir, isRegularFile,
  killProcessTree, mkdirPrivate, readCheckedJson, safeInt, walkRegularTree, writePrivateFile,
} from "./capability-helpers.js";

export const BILLION_CONTEXT_KERNEL_VERSION = "0.0.101";
export const BILLION_CONTEXT_ADAPTER_VERSION = "0.1.0";
export const BILLION_CONTEXT_PACKAGE_SOURCE = "https://github.com/ranxianglei/acp-kernel";
const KVER = BILLION_CONTEXT_KERNEL_VERSION, AVER = BILLION_CONTEXT_ADAPTER_VERSION, SRC = BILLION_CONTEXT_PACKAGE_SOURCE;
const KERNEL_INTEGRITY = "sha512-zKqi1mW+oTcpSY79lKkQXdz9AXFrmRj7JL6Mfpuo6JXM0WqRebXHBkQUZz9VGGi1SsOOjK0D9NghZ1/mIakdAA==";
const ADAPTER = "@kulo/billion-context-adapter", API = { name: "@kulo/extensions", versions: ["v1"] } as const;
const API_MOD = "@kulo/extensions/v1", KERNEL_MOD = "@kulo/extensions/v1/kernel";
const MANIFEST = "kulo-extension-package.json", FOLDER = "billion-context", STAGING = ".kulo-extension-staging.json";
const FACET = `import { defineFacet, registerKernel } from "${API_MOD}";\nimport * as kernel from "${KERNEL_MOD}";\nexport default defineFacet(() => { registerKernel(kernel); });\n`;
const KERNEL_METHODS = ["createCore", "createInitialState", "defaultConfig", "collectBlockContent"] as const;
const NOT_INSTALLED = "请先安装 Billion Context。";
const FAIL_RULES: ReadonlyArray<[RegExp, (s: string) => string]> = [
  [/spawn\s+npm\b[^\n]*\bENOENT\b|\bENOENT\b[^\n]*\bnpm\b/i, () => "上下文压缩依赖安装失败：当前运行环境未找到 npm 命令。"],
  [/\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|EPROTO)\b|network\s+(?:error|timeout)|fetch failed/i, (s) => `上下文压缩依赖安装失败：无法连接 npm 源（${s}，请检查网络或代理）。`],
  [/\b(?:CERT_[A-Z_]+|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT)\b/i, (s) => `上下文压缩依赖安装失败：TLS 证书校验失败（${s}）。`],
  [/\b(?:EACCES|EPERM|EROFS)\b/i, (s) => `上下文压缩依赖安装失败：安装目录权限不足（${s}）。`],
  [/\bENOSPC\b/i, (s) => `上下文压缩依赖安装失败：磁盘空间不足（${s}）。`],
];
const loaded = new Map<string, number>();

export class ExtensionPackageError extends KuloHttpError {
  constructor(code: string, message: string, status = 409) {
    super(status, code, message);
    this.name = "ExtensionPackageError";
  }
}
export interface ExtensionPackageInfo {
  id: "billion-context"; packageName: "acp-kernel"; version: string; adapterVersion: string;
  sourceUrl: string; directory: string; digest: string; kernelDigest: string; installedAt: number; bundled?: boolean;
}
export interface ExtensionPackageInstallOptions {
  stateDir: string; signal?: AbortSignal; npmCommand?: readonly string[]; bundledKernelDir?: string | null;
}
export interface LoadedBillionContextPackage {
  info: ExtensionPackageInfo; kernel: Readonly<Record<string, unknown>>; close(): Promise<void>;
}

function pkgErr(code: string, msg: string, status = 409): never {
  throw new ExtensionPackageError(code, msg, status);
}
function locations(stateDir: string) {
  const root = path.resolve(stateDir, "extensions", "packages");
  return { root, directory: path.join(root, FOLDER) };
}
const regularDir = (dir: string) => assertRegularDir(dir, () => pkgErr("extension_directory_unmanaged", "扩展目录不是受管目录。"), true);
const isKernelPkg = (p: Record<string, unknown>) => p.name === "acp-kernel" && p.version === KVER;
const makeInfo = (directory: string, digest: string, kernelDigest: string, installedAt: number, bundled?: true): ExtensionPackageInfo => ({
  id: FOLDER, packageName: "acp-kernel", version: KVER, adapterVersion: AVER, sourceUrl: SRC,
  directory, digest, kernelDigest, installedAt, ...(bundled ? { bundled } : {}),
});

async function readPkgJson(dir: string): Promise<Record<string, unknown>> {
  const val = await readCheckedJson(path.join(dir, "package.json"), 256_000, () => pkgErr("extension_package_invalid", "扩展版本清单无效。"), false);
  return isRecord(val) ? val : pkgErr("extension_package_invalid", "扩展版本清单无效。");
}

async function writeAdapterFiles(dir: string, withDep: boolean) {
  const pkg = { name: ADAPTER, version: AVER, private: true, type: "module", ...(withDep ? { dependencies: { "acp-kernel": KVER } } : {}), chord: { plugins: ["."] } };
  await writePrivateFile(path.join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  await writePrivateFile(path.join(dir, "worker.ts"), FACET);
}

const walkKernel = (root: string, onFile: (src: string, rel: string) => Promise<void>, onDir?: (rel: string) => Promise<void>) =>
  walkRegularTree(root, {
    maxFiles: 1000, maxBytes: 16 * 1024 * 1024,
    onBad: () => pkgErr("extension_package_invalid", "内核包包含不受支持的文件。"),
    onLimit: () => pkgErr("extension_package_invalid", "内核包大小超出限制。"),
    onDir, onFile: (src, rel) => onFile(src, rel),
  });

export async function resolveBundledBillionContextKernel(): Promise<string | null> {
  let cand: string | null = null;
  if (typeof import.meta.resolve === "function") {
    try {
      cand = path.resolve(path.dirname(fileURLToPath(import.meta.resolve("acp-kernel"))), "..");
    } catch (e) {
      if (!isErrCode(e, "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND")) throw e;
    }
  }
  for (let cur = path.dirname(fileURLToPath(import.meta.url)); !cand;) {
    const probe = path.join(cur, "node_modules", "acp-kernel", "package.json");
    if (await fs.lstat(probe).then((s) => s.isFile() || s.isSymbolicLink(), () => false)) {
      cand = path.dirname(probe);
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const dir = cand ? await ignoreEnoent(fs.realpath(cand)) : undefined;
  if (!dir || !isRegularDir(await fs.lstat(dir))) return null;
  const engine = await ignoreEnoent(readPkgJson(dir));
  const entry = engine && isKernelPkg(engine) ? await ignoreEnoent(fs.lstat(path.join(dir, "dist", "index.js"))) : undefined;
  return entry && isRegularFile(entry) ? dir : null;
}

export async function inspectBundledBillionContextPackage(): Promise<ExtensionPackageInfo | null> {
  const dir = await resolveBundledBillionContextKernel();
  return dir ? makeInfo(dir, "", "", 0, true) : null;
}

export async function inspectBillionContextPackage(stateDir: string): Promise<ExtensionPackageInfo | null> {
  const { root, directory } = locations(stateDir);
  for (const d of [path.dirname(root), root, directory]) {
    if (!await regularDir(d)) return null;
  }
  const unmanaged = (): never => pkgErr("extension_directory_unmanaged", "扩展目录不属于 Kulo。");
  const val = await ignoreEnoent(readCheckedJson(path.join(directory, MANIFEST), 8000, unmanaged, false));
  if (val === undefined) unmanaged();
  if (!isRecord(val) || val.id !== FOLDER || val.packageName !== "acp-kernel" || val.sourceUrl !== SRC || !isHex64(val.digest) || !isHex64(val.kernelDigest) || !safeInt(val.installedAt, 1)) {
    pkgErr("extension_package_invalid", "扩展安装记录无效。");
  }
  const wrapper = await readPkgJson(directory);
  const engineDir = path.join(directory, "node_modules", "acp-kernel");
  if (!await regularDir(path.dirname(engineDir)) || !await regularDir(engineDir)) pkgErr("extension_package_missing", "上下文压缩内核缺失。");
  const engine = await readPkgJson(engineDir);
  if (wrapper.name !== ADAPTER || wrapper.version !== AVER || val.adapterVersion !== AVER || !isKernelPkg(engine) || val.version !== KVER) {
    pkgErr("extension_version_mismatch", "扩展实际版本与已验证版本不一致。");
  }
  return makeInfo(await fs.realpath(directory), val.digest, val.kernelDigest, val.installedAt);
}

export const inspectAvailableBillionContextPackage = async (stateDir: string, opts: { includeBundled?: boolean } = {}) =>
  await inspectBillionContextPackage(stateDir) ?? (opts.includeBundled === false ? null : inspectBundledBillionContextPackage());

async function loadKernelFromDirs(
  adapterDir: string, kernelDir: string, signal?: AbortSignal, expected?: { kernelDigest: string; digest: string },
) {
  const ctx = signal ? withAbortSignal(signal, BG) : BG;
  await regularDir(kernelDir);
  const hash = createHash("sha256");
  await walkKernel(kernelDir, async (src, rel) => {
    hash.update(rel);
    hash.update("\0");
    hash.update(await fs.readFile(src));
    hash.update("\0");
  });
  const kernelDigest = hash.digest("hex");
  if (expected && kernelDigest !== expected.kernelDigest) pkgErr("extension_integrity_mismatch", "上下文压缩内核内容已改变，请重新安装。");
  const discovery = await discoverPlugins([path.dirname(adapterDir)], { kinds: ["worker"] }, ctx);
  const real = await fs.realpath(adapterDir);
  const plugin = discovery.plugins.find((c) => c.dir === real);
  if (!plugin || discovery.problems.length) pkgErr("extension_package_invalid", "扩展入口发现失败。");
  const built = await buildFacet(plugin, "worker", { hostPackages: [API_MOD, KERNEL_MOD], platform: "node", api: API, kinds: ["worker"] }, ctx);
  if (built.kind !== "script") pkgErr("extension_build_failed", "上下文压缩扩展构建失败。");
  if (expected && built.digest !== expected.digest) pkgErr("extension_integrity_mismatch", "扩展适配器内容已改变，请重新安装。");
  const mod: unknown = await import(pathToFileURL(path.join(kernelDir, "dist", "index.js")).href);
  let kernel: Readonly<Record<string, unknown>> | undefined;
  const facet = evaluateFacet(built, {
    plugin,
    hostPackages: {
      [KERNEL_MOD]: mod,
      [API_MOD]: {
        defineFacet,
        registerKernel: (v: unknown) => {
          if (kernel || !isRecord(v) || !KERNEL_METHODS.every((m) => typeof v[m] === "function")) {
            pkgErr("extension_kernel_invalid", "上下文压缩内核接口验证失败。");
          }
          kernel = v;
        },
      },
    },
  });
  const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(":memory:")), ctx);
  const errors: unknown[] = [];
  const host = createHost({ store, onError: (e) => errors.push(e) });
  const close = async () => {
    try {
      await host.close(BG);
    } finally {
      await store.close(BG);
    }
  };
  try {
    const report = await host.load([{ name: plugin.name, facet }], ctx);
    if (!kernel || errors.length || report.failed.length) pkgErr("extension_kernel_invalid", "上下文压缩内核装载验证失败。");
    return { kernel, digest: built.digest, kernelDigest, close: onceClose(close) };
  } catch (e) {
    await close();
    throw e;
  }
}

async function loadKernel(dir: string, signal?: AbortSignal, expected?: { kernelDigest: string; digest: string }) {
  await regularDir(path.join(dir, "node_modules"));
  return loadKernelFromDirs(dir, path.join(dir, "node_modules", "acp-kernel"), signal, expected);
}

export const extensionInstallEnvironment = (parent: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv =>
  buildIsolatedToolEnv(parent, home, {
    extra: {
      NPM_CONFIG_USERCONFIG: path.join(home, "npmrc"), NPM_CONFIG_GLOBALCONFIG: path.join(home, "global-npmrc"),
      NPM_CONFIG_CACHE: path.join(home, "cache"), NPM_CONFIG_IGNORE_SCRIPTS: "true",
      NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false", NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
    },
  });

async function isExec(file: string): Promise<boolean> {
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    await fs.access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveExtensionNpmCommand(
  parent: NodeJS.ProcessEnv, explicit?: readonly string[],
  opts: { platform?: NodeJS.Platform; execPath?: string; checkExecutable?: (file: string) => Promise<boolean> } = {},
): Promise<{ command: readonly string[]; extraPathDirs: string[] }> {
  if (explicit !== undefined) return { command: explicit, extraPathDirs: [] };
  const plat = opts.platform ?? process.platform;
  const pLib = plat === "win32" ? path.win32 : path.posix;
  const bin = plat === "win32" ? "npm.cmd" : "npm";
  const execPath = opts.execPath ?? process.execPath;
  const execDir = pLib.dirname(execPath);
  const home = parent.HOME ?? parent.USERPROFILE;
  const check = opts.checkExecutable ?? isExec;
  const cands = [...new Set([
    ...(parent.PATH ?? "").split(plat === "win32" ? ";" : ":"), execDir,
    ...(plat === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", ...(home ? [pLib.join(home, ".local", "bin")] : [])]),
  ].map((s) => s.trim()).filter(Boolean))];
  for (const dir of cands) {
    const full = pLib.join(dir, bin);
    if (!await check(full)) continue;
    const extraPathDirs = [...new Set([execDir, dir].filter(Boolean))];
    if (plat === "win32") {
      const cli = pLib.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
      const shim = await check(cli) ? { scriptPath: cli } : resolveWindowsNpmCmdTarget(full);
      if (shim) return { command: [execPath, shim.scriptPath], extraPathDirs };
    }
    return { command: [full], extraPathDirs };
  }
  pkgErr("extension_install_failed", "上下文压缩依赖安装失败：当前运行环境未找到 npm 命令。", 502);
}

const sanitizeDiag = (t: string) => redactSecrets(t)
  .replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1••••@")
  .replace(/(\b(?:_?auth[_-]?token|access[_-]?token|token|password|passwd|secret|api[_-]?key)\s*[=:]\s*)[^\s&"']+/gi, "$1••••");

export function summarizeExtensionInstallFailure(code: number | null, stderr: string, stdout = ""): string {
  const combined = sanitizeDiag(`${stderr}\n${stdout}`);
  const suffix = `退出码 ${code ?? "中断"}`;
  for (const [re, fmt] of FAIL_RULES) {
    if (re.test(combined)) return fmt(suffix);
  }
  const npmCode = /npm\s+(?:ERR!|error)\s+code\s+([A-Z0-9_-]{2,40})/i.exec(combined)?.[1];
  return npmCode ? `上下文压缩依赖安装失败（${npmCode}，${suffix}）。` : `上下文压缩依赖安装失败（${suffix}）。`;
}

export async function terminateExtensionInstaller(
  pid: number, opts: { platform?: NodeJS.Platform; systemRoot?: string; launch?: typeof spawn } = {},
): Promise<void> {
  if (!safeInt(pid, 1)) pkgErr("extension_cleanup_pending", "安装进程标识无效。");
  await killProcessTree(pid, {
    ...opts, onFail: () => new ExtensionPackageError("extension_cleanup_pending", "无法确认安装进程树已停止，临时文件已保留。", 502),
  });
}

async function cleanupStaging(root: string) {
  for (const dir of await listRegularSubdirs(root, /^\.billion-context-[a-zA-Z0-9]+$/)) {
    let rec: unknown;
    try {
      rec = await readCheckedJson(path.join(dir, STAGING), 2000, () => {
        throw new SyntaxError("invalid");
      }, true);
    } catch (e) {
      if (e instanceof SyntaxError) continue;
      throw e;
    }
    if (!isRecord(rec) || rec.kind !== "kulo-extension-install" || rec.version !== KVER || !safeInt(rec.ownerPid, 1) || (rec.installerPid !== null && !safeInt(rec.installerPid, 1))) continue;
    if (!isPidAlive(rec.ownerPid) && (rec.installerPid === null || !isPidAlive(rec.installerPid as number))) {
      await fs.rm(dir, { recursive: true });
    }
  }
}

async function installDepsClean(dir: string, opts: ExtensionPackageInstallOptions, owner: Record<string, unknown>) {
  const npm = await resolveExtensionNpmCommand(process.env, opts.npmCommand);
  const script = `import { discoverPlugins, installDependencies } from "@earendil-works/chord/plugins";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
const c=new AbortController();process.on('SIGTERM',()=>c.abort());const ctx=withAbortSignal(c.signal,BACKGROUND_CONTEXT);
let p='';for await(const b of process.stdin)p+=b;const inp=JSON.parse(p);
const found=await discoverPlugins([inp.root],{kinds:["worker"]},ctx);const plugin=found.plugins.find(x=>x.dir===inp.directory);
if(!plugin||found.problems.length)throw new Error("Managed plugin discovery failed");await installDependencies(plugin,ctx,{npmCommand:inp.npmCommand});`;
  await withPrivateStaging(path.dirname(dir), ".install-env-", async (home) => {
    for (const f of ["npmrc", "global-npmrc", "gitconfig"]) {
      await writePrivateFile(path.join(home, f), "");
    }
    opts.signal?.throwIfAborted();
    const env = extensionInstallEnvironment(process.env, home);
    if (npm.extraPathDirs.length) {
      env.PATH = [...new Set([...npm.extraPathDirs, ...(env.PATH ?? "").split(path.delimiter)].filter(Boolean))].join(path.delimiter);
    }
    const realDir = await fs.realpath(dir);
    const limitCtrl = new AbortController();
    const combinedSig = opts.signal ? AbortSignal.any([opts.signal, limitCtrl.signal]) : limitCtrl.signal;
    const res = await runManagedCommand(process.execPath, ["--input-type=module", "-e", script], {
      cwd: path.dirname(fileURLToPath(import.meta.url)), env, signal: combinedSig,
      stdin: JSON.stringify({ root: path.dirname(realDir), directory: realDir, npmCommand: npm.command }),
      maxOutputBytes: 1024 * 1024, maxTailChars: 16 * 1024,
      onOutputLimit: () => limitCtrl.abort(),
      onSpawn: async (pid) => {
        owner.installerPid = pid ?? null;
        await writePrivateFile(path.join(path.dirname(dir), STAGING), JSON.stringify(owner));
      },
      cleanup: async (pid) => {
        if (pid !== undefined) await terminateExtensionInstaller(pid);
      },
    }).catch((e) => {
      if (e instanceof ExtensionPackageError && e.code === "extension_cleanup_pending") throw e;
      throw e;
    });
    opts.signal?.throwIfAborted();
    if (res.code !== 0) {
      const detail = sanitizeDiag((res.stderr.trim() || res.stdout.trim()).slice(-2000));
      if (detail) console.error(`[KuloExtensions] dependency install failed (exit ${res.code ?? "signal"}):\n${detail}`);
      pkgErr("extension_install_failed", summarizeExtensionInstallFailure(res.code, res.stderr, res.stdout), 502);
    }
  }, (e) => e instanceof ExtensionPackageError && e.code === "extension_cleanup_pending");
}

export async function installBillionContextPackage(opts: ExtensionPackageInstallOptions): Promise<ExtensionPackageInfo> {
  const existing = await inspectBillionContextPackage(opts.stateDir);
  if (existing) return existing;
  const { root, directory } = locations(opts.stateDir);
  for (const d of [path.dirname(root), root]) {
    await mkdirPrivate(d);
    await regularDir(d);
  }
  const finalDirectory = path.join(await fs.realpath(root), FOLDER);
  await cleanupStaging(root);
  const bundled = opts.npmCommand !== undefined || opts.bundledKernelDir === null ? null : (opts.bundledKernelDir ?? await resolveBundledBillionContextKernel());
  const owner = { kind: "kulo-extension-install", version: KVER, ownerPid: process.pid, installerPid: null as number | null };
  return withPrivateStaging(root, ".billion-context-", async (staging) => {
    const staged = path.join(staging, FOLDER);
    await writePrivateFile(path.join(staging, STAGING), JSON.stringify(owner));
    await fs.mkdir(staged);
    await writeAdapterFiles(staged, true);
    const kernelDest = path.join(staged, "node_modules", "acp-kernel");
    if (bundled) {
      opts.signal?.throwIfAborted();
      await walkKernel(bundled, (src, rel) => fs.copyFile(src, path.join(kernelDest, rel)), (rel) => mkdirPrivate(rel ? path.join(kernelDest, rel) : kernelDest).then(() => undefined));
    } else {
      await installDepsClean(staged, opts, owner);
      const lock = JSON.parse(await fs.readFile(path.join(staged, "package-lock.json"), "utf8")) as { packages?: Record<string, { integrity?: string }> };
      if (lock.packages?.["node_modules/acp-kernel"]?.integrity !== KERNEL_INTEGRITY) {
        pkgErr("extension_integrity_mismatch", "上下文压缩内核完整性验证失败。");
      }
    }
    if (!isKernelPkg(await readPkgJson(kernelDest))) pkgErr("extension_version_mismatch", "上下文压缩内核版本验证失败。");
    const checked = await loadKernel(staged, opts.signal);
    await checked.close();
    const info = makeInfo(finalDirectory, checked.digest, checked.kernelDigest, Date.now());
    await writePrivateFile(path.join(staged, MANIFEST), `${JSON.stringify(info, null, 2)}\n`);
    await fs.rename(staged, directory);
    return info;
  }, (e) => e instanceof ExtensionPackageError && e.code === "extension_cleanup_pending");
}

export async function loadBillionContextPackage(stateDir: string): Promise<LoadedBillionContextPackage> {
  const info = await inspectBillionContextPackage(stateDir) ?? pkgErr("extension_not_installed", NOT_INSTALLED);
  const rt = await loadKernel(info.directory, undefined, info);
  loaded.set(info.directory, (loaded.get(info.directory) ?? 0) + 1);
  return {
    info, kernel: rt.kernel,
    close: onceClose(async () => {
      try {
        await rt.close();
      } finally {
        const n = (loaded.get(info.directory) ?? 1) - 1;
        if (n > 0) loaded.set(info.directory, n);
        else loaded.delete(info.directory);
      }
    }),
  };
}

export async function loadBundledBillionContextPackage(signal?: AbortSignal): Promise<LoadedBillionContextPackage> {
  const info = await inspectBundledBillionContextPackage() ?? pkgErr("extension_not_installed", NOT_INSTALLED);
  return withPrivateStaging(os.tmpdir(), "kulo-billion-adapter-", async (staging) => {
    const adapter = path.join(staging, FOLDER);
    await fs.mkdir(adapter, { mode: 0o700 });
    await writeAdapterFiles(adapter, false);
    const rt = await loadKernelFromDirs(adapter, info.directory, signal);
    return { info: { ...info, digest: rt.digest, kernelDigest: rt.kernelDigest }, kernel: rt.kernel, close: rt.close };
  });
}

export async function loadAvailableBillionContextPackage(
  stateDir: string, opts: { includeBundled?: boolean; signal?: AbortSignal } = {},
): Promise<LoadedBillionContextPackage> {
  if (await inspectBillionContextPackage(stateDir)) return loadBillionContextPackage(stateDir);
  return opts.includeBundled === false ? pkgErr("extension_not_installed", NOT_INSTALLED) : loadBundledBillionContextPackage(opts.signal);
}

export async function removeBillionContextPackage(stateDir: string): Promise<void> {
  const info = await inspectBillionContextPackage(stateDir);
  if (!info) return;
  if (loaded.has(info.directory)) pkgErr("extension_running", "请先停止 Billion Context。");
  await fs.rm(info.directory, { recursive: true });
}

export const discoverExtensionPackages = (root: string) => discoverPlugins([root], { kinds: ["worker"] }, BG);
