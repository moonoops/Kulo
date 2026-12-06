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
import {
  assertRegularDir, buildCleanEnv, ignoreEnoent, isErrCode, isHex64, isPidAlive,
  isRegularDir, isRegularFile, killProcessTree, mkdirPrivate, readCheckedJson,
  rmSafe, safeInt, writePrivateFile,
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
const INSTALL_ENV = [
  "PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
  "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
] as const;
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
    super(status, code, message); this.name = "ExtensionPackageError";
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

const MAX_BYTES = 16 * 1024 * 1024, MAX_FILES = 1000, TAIL_CHARS = 16 * 1024;
function pkgErr(code: string, msg: string, status = 409): never { throw new ExtensionPackageError(code, msg, status); }
const locations = (stateDir: string) => {
  const root = path.resolve(stateDir, "extensions", "packages");
  return { root, directory: path.join(root, FOLDER) };
};
const regularDir = (dir: string) =>
  assertRegularDir(dir, () => pkgErr("extension_directory_unmanaged", "扩展目录不是受管目录。"), true);
const onceClose = (fn: () => Promise<void>) => {
  let done = false; return async () => { if (!done) { done = true; await fn(); } };
};
const isKernelPkg = (p: Record<string, unknown>) => p.name === "acp-kernel" && p.version === KVER;
const makeInfo = (
  directory: string, digest: string, kernelDigest: string, installedAt: number, bundled?: true,
): ExtensionPackageInfo => ({
  id: FOLDER, packageName: "acp-kernel", version: KVER, adapterVersion: AVER, sourceUrl: SRC,
  directory, digest, kernelDigest, installedAt, ...(bundled ? { bundled } : {}),
});

async function readPkgJson(dir: string): Promise<Record<string, unknown>> {
  const val = await readCheckedJson(path.join(dir, "package.json"), 256_000, () => pkgErr("extension_package_invalid", "扩展版本清单无效。"), false);
  if (!isRecord(val)) pkgErr("extension_package_invalid", "扩展版本清单无效。");
  return val;
}
async function writeAdapterFiles(dir: string, withDep: boolean) {
  const pkg = { name: ADAPTER, version: AVER, private: true, type: "module", ...(withDep ? { dependencies: { "acp-kernel": KVER } } : {}), chord: { plugins: ["."] } };
  await writePrivateFile(path.join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  await writePrivateFile(path.join(dir, "worker.ts"), FACET);
}

async function walkKernelTree(root: string, onFile: (src: string, rel: string) => Promise<void>, onDir?: (rel: string) => Promise<void>) {
  let bytes = 0, files = 0;
  const walk = async (cur: string, rel: string) => {
    if (onDir) await onDir(rel);
    for (const name of (await fs.readdir(cur)).sort()) {
      const src = path.join(cur, name), nextRel = rel ? `${rel}/${name}` : name, st = await fs.lstat(src);
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) pkgErr("extension_package_invalid", "内核包包含不受支持的文件。");
      if (st.isDirectory()) { await walk(src, nextRel); continue; }
      if ((bytes += st.size) > MAX_BYTES || ++files > MAX_FILES) pkgErr("extension_package_invalid", "内核包大小超出限制。");
      await onFile(src, nextRel);
    }
  };
  await walk(root, "");
}

export async function resolveBundledBillionContextKernel(): Promise<string | null> {
  let cand: string | null = null;
  if (typeof import.meta.resolve === "function") {
    try { cand = path.resolve(path.dirname(fileURLToPath(import.meta.resolve("acp-kernel"))), ".."); }
    catch (e) { if (!isErrCode(e, "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND")) throw e; }
  }
  if (!cand) {
    for (let cur = path.dirname(fileURLToPath(import.meta.url)); ;) {
      const probe = path.join(cur, "node_modules", "acp-kernel", "package.json");
      if (await fs.lstat(probe).then((s) => s.isFile() || s.isSymbolicLink(), () => false)) { cand = path.dirname(probe); break; }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (!cand) return null;
  const dir = await ignoreEnoent(fs.realpath(cand));
  if (!dir || !isRegularDir(await fs.lstat(dir))) return null;
  const engine = await ignoreEnoent(readPkgJson(dir));
  if (!engine || !isKernelPkg(engine)) return null;
  const entry = await ignoreEnoent(fs.lstat(path.join(dir, "dist", "index.js")));
  return entry && isRegularFile(entry) ? dir : null;
}

export async function inspectBundledBillionContextPackage(): Promise<ExtensionPackageInfo | null> {
  const dir = await resolveBundledBillionContextKernel();
  return dir ? makeInfo(dir, "", "", 0, true) : null;
}

export async function inspectBillionContextPackage(stateDir: string): Promise<ExtensionPackageInfo | null> {
  const { root, directory } = locations(stateDir);
  if (!await regularDir(path.dirname(root)) || !await regularDir(root) || !await regularDir(directory)) return null;
  const unmanaged = () => pkgErr("extension_directory_unmanaged", "扩展目录不属于 Kulo。");
  const val = await ignoreEnoent(readCheckedJson(path.join(directory, MANIFEST), 8000, unmanaged, false));
  if (val === undefined) unmanaged();
  if (!isRecord(val) || val.id !== FOLDER || val.packageName !== "acp-kernel" || val.sourceUrl !== SRC
    || !isHex64(val.digest) || !isHex64(val.kernelDigest) || !safeInt(val.installedAt, 1)) pkgErr("extension_package_invalid", "扩展安装记录无效。");
  const wrapper = await readPkgJson(directory), engineDir = path.join(directory, "node_modules", "acp-kernel");
  if (!await regularDir(path.dirname(engineDir))) pkgErr("extension_package_missing", "上下文压缩依赖目录缺失。");
  if (!await regularDir(engineDir)) pkgErr("extension_package_missing", "上下文压缩内核缺失。");
  const engine = await readPkgJson(engineDir);
  if (wrapper.name !== ADAPTER || wrapper.version !== AVER || val.adapterVersion !== AVER || !isKernelPkg(engine) || val.version !== KVER) {
    pkgErr("extension_version_mismatch", "扩展实际版本与已验证版本不一致。");
  }
  return makeInfo(await fs.realpath(directory), val.digest, val.kernelDigest, val.installedAt);
}

export async function inspectAvailableBillionContextPackage(stateDir: string, opts: { includeBundled?: boolean } = {}): Promise<ExtensionPackageInfo | null> {
  return await inspectBillionContextPackage(stateDir) ?? (opts.includeBundled === false ? null : inspectBundledBillionContextPackage());
}

async function loadKernelFromDirs(
  adapterDir: string, kernelDir: string, signal?: AbortSignal, expected?: { kernelDigest: string; digest: string },
) {
  const ctx = signal ? withAbortSignal(signal, BG) : BG;
  await regularDir(kernelDir);
  const hash = createHash("sha256");
  await walkKernelTree(kernelDir, async (src, rel) => {
    hash.update(rel); hash.update("\0"); hash.update(await fs.readFile(src)); hash.update("\0");
  });
  const kernelDigest = hash.digest("hex");
  if (expected && kernelDigest !== expected.kernelDigest) {
    pkgErr("extension_integrity_mismatch", "上下文压缩内核内容已改变，请重新安装。");
  }
  const discovery = await discoverPlugins([path.dirname(adapterDir)], { kinds: ["worker"] }, ctx);
  const real = await fs.realpath(adapterDir), plugin = discovery.plugins.find((c) => c.dir === real);
  if (!plugin || discovery.problems.length) pkgErr("extension_package_invalid", "扩展入口发现失败。");
  const built = await buildFacet(plugin, "worker", {
    hostPackages: [API_MOD, KERNEL_MOD], platform: "node", api: API, kinds: ["worker"],
  }, ctx);
  if (built.kind !== "script") pkgErr("extension_build_failed", "上下文压缩扩展构建失败。");
  if (expected && built.digest !== expected.digest) {
    pkgErr("extension_integrity_mismatch", "扩展适配器内容已改变，请重新安装。");
  }
  const mod: unknown = await import(pathToFileURL(path.join(kernelDir, "dist", "index.js")).href);
  let kernel: Readonly<Record<string, unknown>> | undefined;
  const facet = evaluateFacet(built, {
    plugin,
    hostPackages: {
      [KERNEL_MOD]: mod,
      [API_MOD]: {
        defineFacet,
        registerKernel: (v: unknown) => {
          if (kernel || !isRecord(v) || !KERNEL_METHODS.every((m) => typeof v[m] === "function")) pkgErr("extension_kernel_invalid", "上下文压缩内核接口验证失败。");
          kernel = v;
        },
      },
    },
  });
  const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(":memory:")), ctx), errors: unknown[] = [];
  const host = createHost({ store, onError: (e) => errors.push(e) });
  const close = async () => { try { await host.close(BG); } finally { await store.close(BG); } };
  try {
    const report = await host.load([{ name: plugin.name, facet }], ctx);
    if (!kernel || errors.length || report.failed.length) pkgErr("extension_kernel_invalid", "上下文压缩内核装载验证失败。");
    return { kernel, digest: built.digest, kernelDigest, close: onceClose(close) };
  } catch (e) { await close(); throw e; }
}

const loadKernel = async (dir: string, signal?: AbortSignal, expected?: { kernelDigest: string; digest: string }) => {
  await regularDir(path.join(dir, "node_modules"));
  return loadKernelFromDirs(dir, path.join(dir, "node_modules", "acp-kernel"), signal, expected);
};

/** Inherited npm/user configuration is deliberately absent from the install process. */
export function extensionInstallEnvironment(parent: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  return buildCleanEnv(parent, {
    HOME: home, USERPROFILE: home, NPM_CONFIG_USERCONFIG: path.join(home, "npmrc"),
    NPM_CONFIG_GLOBALCONFIG: path.join(home, "global-npmrc"), NPM_CONFIG_CACHE: path.join(home, "cache"),
    NPM_CONFIG_IGNORE_SCRIPTS: "true", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false",
    NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/", GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
  }, INSTALL_ENV);
}

const isExec = async (file: string) => {
  try { if (!(await fs.stat(file)).isFile()) return false; await fs.access(file, fsConstants.X_OK); return true; } catch { return false; }
};

export async function resolveExtensionNpmCommand(
  parent: NodeJS.ProcessEnv, explicit?: readonly string[],
  opts: { platform?: NodeJS.Platform; execPath?: string; checkExecutable?: (file: string) => Promise<boolean> } = {},
): Promise<{ command: readonly string[]; extraPathDirs: string[] }> {
  if (explicit !== undefined) return { command: explicit, extraPathDirs: [] };
  const plat = opts.platform ?? process.platform, pLib = plat === "win32" ? path.win32 : path.posix;
  const bin = plat === "win32" ? "npm.cmd" : "npm", execPath = opts.execPath ?? process.execPath;
  const execDir = pLib.dirname(execPath), home = parent.HOME ?? parent.USERPROFILE, check = opts.checkExecutable ?? isExec, seen = new Set<string>();
  const cands = [
    ...(parent.PATH ?? "").split(plat === "win32" ? ";" : ":"), execDir,
    ...(plat === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", ...(home ? [pLib.join(home, ".local", "bin")] : [])]),
  ];
  for (const raw of cands) {
    const dir = raw.trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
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
  const combined = sanitizeDiag(`${stderr}\n${stdout}`), suffix = `退出码 ${code ?? "中断"}`;
  for (const [re, fmt] of FAIL_RULES) if (re.test(combined)) return fmt(suffix);
  const npmCode = /npm\s+(?:ERR!|error)\s+code\s+([A-Z0-9_-]{2,40})/i.exec(combined)?.[1];
  return npmCode ? `上下文压缩依赖安装失败（${npmCode}，${suffix}）。` : `上下文压缩依赖安装失败（${suffix}）。`;
}

export async function terminateExtensionInstaller(pid: number, opts: { platform?: NodeJS.Platform; systemRoot?: string; launch?: typeof spawn } = {}): Promise<void> {
  if (!safeInt(pid, 1)) pkgErr("extension_cleanup_pending", "安装进程标识无效。");
  await killProcessTree(pid, { ...opts, onFail: () => new ExtensionPackageError("extension_cleanup_pending", "无法确认安装进程树已停止，临时文件已保留。", 502) });
}

async function cleanupStaging(root: string) {
  for (const name of await fs.readdir(root)) {
    if (!/^\.billion-context-[a-zA-Z0-9]+$/.test(name)) continue;
    const dir = path.join(root, name);
    if (!isRegularDir(await fs.lstat(dir))) continue;
    let rec: unknown;
    try { rec = await readCheckedJson(path.join(dir, STAGING), 2000, () => { throw new SyntaxError("invalid"); }, true); }
    catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    if (!isRecord(rec) || rec.kind !== "kulo-extension-install" || rec.version !== KVER
      || !safeInt(rec.ownerPid, 1) || (rec.installerPid !== null && !safeInt(rec.installerPid, 1))) continue;
    if (isPidAlive(rec.ownerPid) || (rec.installerPid !== null && isPidAlive(rec.installerPid as number))) continue;
    await fs.rm(dir, { recursive: true });
  }
}

async function installDepsClean(dir: string, opts: ExtensionPackageInstallOptions, owner: Record<string, unknown>) {
  const npm = await resolveExtensionNpmCommand(process.env, opts.npmCommand);
  const home = await fs.mkdtemp(path.join(path.dirname(dir), ".install-env-"));
  for (const f of ["npmrc", "global-npmrc", "gitconfig"]) await writePrivateFile(path.join(home, f), "");
  const script = `import { discoverPlugins, installDependencies } from "@earendil-works/chord/plugins";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
const c=new AbortController();process.on('SIGTERM',()=>c.abort());
const ctx=withAbortSignal(c.signal,BACKGROUND_CONTEXT);
let p='';for await(const b of process.stdin)p+=b;const inp=JSON.parse(p);
const found=await discoverPlugins([inp.root],{kinds:["worker"]},ctx);
const plugin=found.plugins.find(x=>x.dir===inp.directory);
if(!plugin||found.problems.length)throw new Error("Managed plugin discovery failed");
await installDependencies(plugin,ctx,{npmCommand:inp.npmCommand});`;
  let cleanup = true;
  const failClean = (): never => {
    cleanup = false;
    pkgErr("extension_cleanup_pending", "无法确认安装进程已停止，临时文件已保留。", 502);
  };
  try {
    opts.signal?.throwIfAborted();
    const env = extensionInstallEnvironment(process.env, home);
    if (npm.extraPathDirs.length) {
      env.PATH = [...new Set([...npm.extraPathDirs, ...(env.PATH ?? "").split(path.delimiter)].filter(Boolean))].join(path.delimiter);
    }
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: path.dirname(fileURLToPath(import.meta.url)), env, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32", windowsHide: true,
    });
    let term: Promise<void> | undefined, stopFail: unknown, bytes = 0, outTail = "", errTail = "";
    const stop = () => {
      if (child.pid !== undefined && child.exitCode === null) {
        term ??= terminateExtensionInstaller(child.pid).catch((e: unknown) => { stopFail = e; child.kill(); });
      }
    };
    const tail = (cur: string, d: Buffer) => {
      const n = cur + d.toString("utf8"); return n.length > TAIL_CHARS ? n.slice(-TAIL_CHARS) : n;
    };
    child.stdout.on("data", (d: Buffer) => { outTail = tail(outTail, d); if ((bytes += d.length) > 1024 * 1024) stop(); });
    child.stderr.on("data", (d: Buffer) => { errTail = tail(errTail, d); if ((bytes += d.length) > 1024 * 1024) stop(); });
    opts.signal?.addEventListener("abort", stop, { once: true });
    if (opts.signal?.aborted) stop();
    try {
      const done = new Promise<number | null>((res, rej) => { child.once("error", rej); child.once("close", res); });
      child.stdin.on("error", (e) => { if (!isErrCode(e, "EPIPE")) { stopFail = e; stop(); } });
      owner.installerPid = child.pid ?? null;
      await writePrivateFile(path.join(path.dirname(dir), STAGING), JSON.stringify(owner));
      const realDir = await fs.realpath(dir);
      child.stdin.end(JSON.stringify({ root: path.dirname(realDir), directory: realDir, npmCommand: npm.command }));
      const code = await done;
      await term;
      if (stopFail) failClean();
      opts.signal?.throwIfAborted();
      if (code !== 0) {
        const detail = sanitizeDiag((errTail.trim() || outTail.trim()).slice(-2000));
        if (detail) console.error(`[KuloExtensions] dependency install failed (exit ${code ?? "signal"}):\n${detail}`);
        pkgErr("extension_install_failed", summarizeExtensionInstallFailure(code, errTail, outTail), 502);
      }
    } catch (e) { stop(); await term; if (stopFail) failClean(); throw e; }
    finally { opts.signal?.removeEventListener("abort", stop); }
  } finally { if (cleanup) await rmSafe(home); }
}

export async function installBillionContextPackage(opts: ExtensionPackageInstallOptions): Promise<ExtensionPackageInfo> {
  const existing = await inspectBillionContextPackage(opts.stateDir);
  if (existing) return existing;
  const { root, directory } = locations(opts.stateDir);
  for (const d of [path.dirname(root), root]) { await mkdirPrivate(d); await regularDir(d); }
  const finalDirectory = path.join(await fs.realpath(root), FOLDER);
  await cleanupStaging(root);
  const bundled = opts.npmCommand !== undefined || opts.bundledKernelDir === null
    ? null : (opts.bundledKernelDir ?? await resolveBundledBillionContextKernel());
  const staging = await fs.mkdtemp(path.join(root, ".billion-context-")), staged = path.join(staging, FOLDER);
  const owner = {
    kind: "kulo-extension-install", version: KVER, ownerPid: process.pid, installerPid: null as number | null,
  };
  let cleanup = true;
  try {
    await writePrivateFile(path.join(staging, STAGING), JSON.stringify(owner));
    await fs.mkdir(staged);
    await writeAdapterFiles(staged, true);
    const kernelDest = path.join(staged, "node_modules", "acp-kernel");
    if (bundled) {
      opts.signal?.throwIfAborted();
      await walkKernelTree(bundled, (src, rel) => fs.copyFile(src, path.join(kernelDest, rel)),
        (rel) => mkdirPrivate(rel ? path.join(kernelDest, rel) : kernelDest).then(() => undefined));
    } else {
      await installDepsClean(staged, opts, owner);
      const lock = JSON.parse(await fs.readFile(path.join(staged, "package-lock.json"), "utf8")) as { packages?: Record<string, { integrity?: string }> };
      if (lock.packages?.["node_modules/acp-kernel"]?.integrity !== KERNEL_INTEGRITY) pkgErr("extension_integrity_mismatch", "上下文压缩内核完整性验证失败。");
    }
    if (!isKernelPkg(await readPkgJson(kernelDest))) pkgErr("extension_version_mismatch", "上下文压缩内核版本验证失败。");
    const checked = await loadKernel(staged, opts.signal);
    await checked.close();
    const info = makeInfo(finalDirectory, checked.digest, checked.kernelDigest, Date.now());
    await writePrivateFile(path.join(staged, MANIFEST), `${JSON.stringify(info, null, 2)}\n`);
    await fs.rename(staged, directory);
    return info;
  } catch (e) { if (e instanceof ExtensionPackageError && e.code === "extension_cleanup_pending") cleanup = false; throw e; }
  finally { if (cleanup) await rmSafe(staging); }
}

export async function loadBillionContextPackage(stateDir: string): Promise<LoadedBillionContextPackage> {
  const info = await inspectBillionContextPackage(stateDir) ?? pkgErr("extension_not_installed", "请先安装 Billion Context。");
  const rt = await loadKernel(info.directory, undefined, info);
  loaded.set(info.directory, (loaded.get(info.directory) ?? 0) + 1);
  return {
    info, kernel: rt.kernel,
    close: onceClose(async () => {
      try { await rt.close(); } finally {
        const n = (loaded.get(info.directory) ?? 1) - 1;
        if (n > 0) loaded.set(info.directory, n); else loaded.delete(info.directory);
      }
    }),
  };
}

export async function loadBundledBillionContextPackage(signal?: AbortSignal): Promise<LoadedBillionContextPackage> {
  const info = await inspectBundledBillionContextPackage() ?? pkgErr("extension_not_installed", "请先安装 Billion Context。");
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), "kulo-billion-adapter-")), adapter = path.join(staging, FOLDER);
  try {
    await fs.mkdir(adapter, { mode: 0o700 });
    await writeAdapterFiles(adapter, false);
    const rt = await loadKernelFromDirs(adapter, info.directory, signal);
    return { info: { ...info, digest: rt.digest, kernelDigest: rt.kernelDigest }, kernel: rt.kernel, close: onceClose(() => rt.close()) };
  } finally { await rmSafe(staging); }
}

export async function loadAvailableBillionContextPackage(
  stateDir: string, opts: { includeBundled?: boolean; signal?: AbortSignal } = {},
): Promise<LoadedBillionContextPackage> {
  if (await inspectBillionContextPackage(stateDir)) return loadBillionContextPackage(stateDir);
  if (opts.includeBundled === false) pkgErr("extension_not_installed", "请先安装 Billion Context。");
  return loadBundledBillionContextPackage(opts.signal);
}

export async function removeBillionContextPackage(stateDir: string): Promise<void> {
  const info = await inspectBillionContextPackage(stateDir);
  if (!info) return;
  if (loaded.has(info.directory)) pkgErr("extension_running", "请先停止 Billion Context。");
  await fs.rm(info.directory, { recursive: true });
}

/** Inspecting a candidate uses official discovery only and never evaluates its code. */
export const discoverExtensionPackages = (root: string) => discoverPlugins([root], { kinds: ["worker"] }, BG);
