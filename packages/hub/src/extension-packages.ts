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
import { defineDoc, defineExtension, defineTask, ROOT_CONVERSATION_ID, type Harness, type JsonObject, type TaskId } from "@earendil-works/pi-durable";
import { redactSecrets, type ExtensionJob, type ExtensionOperationRequest, type ExtensionRecord, type ExtensionWorkspaceSnapshot } from "@kulo/protocol";
import { resolveWindowsNpmCmdTarget } from "@kulo/env";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import {
  assertAllowedKeys, assertRegularDir, buildCleanEnv, cloneDoc as clone, createTempDir, ignoreEnoent, isErrCode, isHex64, isIdent, isPidAlive,
  isRegularDir, isRegularFile, killProcessTree, kset, mkdirPrivate, own, parseUrlNoAuth, readCheckedJson,
  rmSafe, safeInt, sha256, vals, walkRegularTree, writePrivateFile,
} from "./capability-helpers.js";
import { readWebResponseText, serviceApiFetch } from "./web-content.js";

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
  constructor(code: string, message: string, status = 409) { super(status, code, message); this.name = "ExtensionPackageError"; }
}
export interface ExtensionPackageInfo {
  id: "billion-context"; packageName: "acp-kernel"; version: string; adapterVersion: string;
  sourceUrl: string; directory: string; digest: string; kernelDigest: string; installedAt: number; bundled?: boolean;
}
export interface ExtensionPackageInstallOptions { stateDir: string; signal?: AbortSignal; npmCommand?: readonly string[]; bundledKernelDir?: string | null }
export interface LoadedBillionContextPackage { info: ExtensionPackageInfo; kernel: Readonly<Record<string, unknown>>; close(): Promise<void> }

function pkgErr(code: string, msg: string, status = 409): never { throw new ExtensionPackageError(code, msg, status); }
const locations = (stateDir: string) => { const root = path.resolve(stateDir, "extensions", "packages"); return { root, directory: path.join(root, FOLDER) }; };
const regularDir = (dir: string) => assertRegularDir(dir, () => pkgErr("extension_directory_unmanaged", "扩展目录不是受管目录。"), true);
const onceClose = (fn: () => Promise<void>) => { let done = false; return async () => { if (!done) { done = true; await fn(); } }; };
const isKernelPkg = (p: Record<string, unknown>) => p.name === "acp-kernel" && p.version === KVER;
const makeInfo = (directory: string, digest: string, kernelDigest: string, installedAt: number, bundled?: true): ExtensionPackageInfo =>
  ({ id: FOLDER, packageName: "acp-kernel", version: KVER, adapterVersion: AVER, sourceUrl: SRC, directory, digest, kernelDigest, installedAt, ...(bundled ? { bundled } : {}) });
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
    try { cand = path.resolve(path.dirname(fileURLToPath(import.meta.resolve("acp-kernel"))), ".."); }
    catch (e) { if (!isErrCode(e, "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND")) throw e; }
  }
  for (let cur = path.dirname(fileURLToPath(import.meta.url)); !cand;) {
    const probe = path.join(cur, "node_modules", "acp-kernel", "package.json");
    if (await fs.lstat(probe).then((s) => s.isFile() || s.isSymbolicLink(), () => false)) { cand = path.dirname(probe); break; }
    const parent = path.dirname(cur); if (parent === cur) break; cur = parent;
  }
  const dir = cand ? await ignoreEnoent(fs.realpath(cand)) : undefined;
  if (!dir || !isRegularDir(await fs.lstat(dir))) return null;
  const engine = await ignoreEnoent(readPkgJson(dir)), entry = engine && isKernelPkg(engine) ? await ignoreEnoent(fs.lstat(path.join(dir, "dist", "index.js"))) : undefined;
  return entry && isRegularFile(entry) ? dir : null;
}

export async function inspectBundledBillionContextPackage(): Promise<ExtensionPackageInfo | null> {
  const dir = await resolveBundledBillionContextKernel();
  return dir ? makeInfo(dir, "", "", 0, true) : null;
}

export async function inspectBillionContextPackage(stateDir: string): Promise<ExtensionPackageInfo | null> {
  const { root, directory } = locations(stateDir);
  for (const d of [path.dirname(root), root, directory]) if (!await regularDir(d)) return null;
  const unmanaged = () => pkgErr("extension_directory_unmanaged", "扩展目录不属于 Kulo。");
  const val = await ignoreEnoent(readCheckedJson(path.join(directory, MANIFEST), 8000, unmanaged, false));
  if (val === undefined) unmanaged();
  if (!isRecord(val) || val.id !== FOLDER || val.packageName !== "acp-kernel" || val.sourceUrl !== SRC || !isHex64(val.digest) || !isHex64(val.kernelDigest) || !safeInt(val.installedAt, 1)) pkgErr("extension_package_invalid", "扩展安装记录无效。");
  const wrapper = await readPkgJson(directory), engineDir = path.join(directory, "node_modules", "acp-kernel");
  if (!await regularDir(path.dirname(engineDir)) || !await regularDir(engineDir)) pkgErr("extension_package_missing", "上下文压缩内核缺失。");
  const engine = await readPkgJson(engineDir);
  if (wrapper.name !== ADAPTER || wrapper.version !== AVER || val.adapterVersion !== AVER || !isKernelPkg(engine) || val.version !== KVER) pkgErr("extension_version_mismatch", "扩展实际版本与已验证版本不一致。");
  return makeInfo(await fs.realpath(directory), val.digest, val.kernelDigest, val.installedAt);
}

export const inspectAvailableBillionContextPackage = async (stateDir: string, opts: { includeBundled?: boolean } = {}) =>
  await inspectBillionContextPackage(stateDir) ?? (opts.includeBundled === false ? null : inspectBundledBillionContextPackage());

async function loadKernelFromDirs(adapterDir: string, kernelDir: string, signal?: AbortSignal, expected?: { kernelDigest: string; digest: string }) {
  const ctx = signal ? withAbortSignal(signal, BG) : BG;
  await regularDir(kernelDir);
  const hash = createHash("sha256");
  await walkKernel(kernelDir, async (src, rel) => { hash.update(rel); hash.update("\0"); hash.update(await fs.readFile(src)); hash.update("\0"); });
  const kernelDigest = hash.digest("hex");
  if (expected && kernelDigest !== expected.kernelDigest) pkgErr("extension_integrity_mismatch", "上下文压缩内核内容已改变，请重新安装。");
  const discovery = await discoverPlugins([path.dirname(adapterDir)], { kinds: ["worker"] }, ctx);
  const real = await fs.realpath(adapterDir), plugin = discovery.plugins.find((c) => c.dir === real);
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
      [API_MOD]: { defineFacet, registerKernel: (v: unknown) => { if (kernel || !isRecord(v) || !KERNEL_METHODS.every((m) => typeof v[m] === "function")) pkgErr("extension_kernel_invalid", "上下文压缩内核接口验证失败。"); kernel = v; } },
    },
  });
  const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(":memory:")), ctx), errors: unknown[] = [];
  const host = createHost({ store, onError: (e) => errors.push(e) }), close = async () => { try { await host.close(BG); } finally { await store.close(BG); } };
  try {
    const report = await host.load([{ name: plugin.name, facet }], ctx);
    if (!kernel || errors.length || report.failed.length) pkgErr("extension_kernel_invalid", "上下文压缩内核装载验证失败。");
    return { kernel, digest: built.digest, kernelDigest, close: onceClose(close) };
  } catch (e) { await close(); throw e; }
}
const loadKernel = async (dir: string, signal?: AbortSignal, expected?: { kernelDigest: string; digest: string }) =>
  (await regularDir(path.join(dir, "node_modules")), loadKernelFromDirs(dir, path.join(dir, "node_modules", "acp-kernel"), signal, expected));

/** Inherited npm/user configuration is deliberately absent from the install process. */
export const extensionInstallEnvironment = (parent: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv => buildCleanEnv(parent, {
  HOME: home, USERPROFILE: home, NPM_CONFIG_USERCONFIG: path.join(home, "npmrc"), NPM_CONFIG_GLOBALCONFIG: path.join(home, "global-npmrc"),
  NPM_CONFIG_CACHE: path.join(home, "cache"), NPM_CONFIG_IGNORE_SCRIPTS: "true", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false",
  NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
});

const isExec = async (file: string) => { try { if (!(await fs.stat(file)).isFile()) return false; await fs.access(file, fsConstants.X_OK); return true; } catch { return false; } };

export async function resolveExtensionNpmCommand(
  parent: NodeJS.ProcessEnv, explicit?: readonly string[],
  opts: { platform?: NodeJS.Platform; execPath?: string; checkExecutable?: (file: string) => Promise<boolean> } = {},
): Promise<{ command: readonly string[]; extraPathDirs: string[] }> {
  if (explicit !== undefined) return { command: explicit, extraPathDirs: [] };
  const plat = opts.platform ?? process.platform, pLib = plat === "win32" ? path.win32 : path.posix, bin = plat === "win32" ? "npm.cmd" : "npm";
  const execPath = opts.execPath ?? process.execPath, execDir = pLib.dirname(execPath), home = parent.HOME ?? parent.USERPROFILE, check = opts.checkExecutable ?? isExec;
  const cands = [...new Set([...(parent.PATH ?? "").split(plat === "win32" ? ";" : ":"), execDir, ...(plat === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", ...(home ? [pLib.join(home, ".local", "bin")] : [])])].map((s) => s.trim()).filter(Boolean))];
  for (const dir of cands) {
    const full = pLib.join(dir, bin);
    if (!await check(full)) continue;
    const extraPathDirs = [...new Set([execDir, dir].filter(Boolean))];
    if (plat === "win32") {
      const cli = pLib.join(dir, "node_modules", "npm", "bin", "npm-cli.js"), shim = await check(cli) ? { scriptPath: cli } : resolveWindowsNpmCmdTarget(full);
      if (shim) return { command: [execPath, shim.scriptPath], extraPathDirs };
    }
    return { command: [full], extraPathDirs };
  }
  pkgErr("extension_install_failed", "上下文压缩依赖安装失败：当前运行环境未找到 npm 命令。", 502);
}

const sanitizeDiag = (t: string) => redactSecrets(t).replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1••••@").replace(/(\b(?:_?auth[_-]?token|access[_-]?token|token|password|passwd|secret|api[_-]?key)\s*[=:]\s*)[^\s&"']+/gi, "$1••••");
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
    const dir = path.join(root, name);
    if (!/^\.billion-context-[a-zA-Z0-9]+$/.test(name) || !isRegularDir(await fs.lstat(dir))) continue;
    let rec: unknown;
    try { rec = await readCheckedJson(path.join(dir, STAGING), 2000, () => { throw new SyntaxError("invalid"); }, true); } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    if (!isRecord(rec) || rec.kind !== "kulo-extension-install" || rec.version !== KVER || !safeInt(rec.ownerPid, 1) || (rec.installerPid !== null && !safeInt(rec.installerPid, 1))) continue;
    if (!isPidAlive(rec.ownerPid) && (rec.installerPid === null || !isPidAlive(rec.installerPid as number))) await fs.rm(dir, { recursive: true });
  }
}

async function installDepsClean(dir: string, opts: ExtensionPackageInstallOptions, owner: Record<string, unknown>) {
  const npm = await resolveExtensionNpmCommand(process.env, opts.npmCommand), home = await createTempDir(path.dirname(dir), ".install-env-");
  for (const f of ["npmrc", "global-npmrc", "gitconfig"]) await writePrivateFile(path.join(home, f), "");
  const script = `import { discoverPlugins, installDependencies } from "@earendil-works/chord/plugins";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
const c=new AbortController();process.on('SIGTERM',()=>c.abort());const ctx=withAbortSignal(c.signal,BACKGROUND_CONTEXT);
let p='';for await(const b of process.stdin)p+=b;const inp=JSON.parse(p);
const found=await discoverPlugins([inp.root],{kinds:["worker"]},ctx);const plugin=found.plugins.find(x=>x.dir===inp.directory);
if(!plugin||found.problems.length)throw new Error("Managed plugin discovery failed");await installDependencies(plugin,ctx,{npmCommand:inp.npmCommand});`;
  let cleanup = true;
  const failClean = (): never => { cleanup = false; pkgErr("extension_cleanup_pending", "无法确认安装进程已停止，临时文件已保留。", 502); };
  try {
    opts.signal?.throwIfAborted();
    const env = extensionInstallEnvironment(process.env, home);
    if (npm.extraPathDirs.length) env.PATH = [...new Set([...npm.extraPathDirs, ...(env.PATH ?? "").split(path.delimiter)].filter(Boolean))].join(path.delimiter);
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: path.dirname(fileURLToPath(import.meta.url)), env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    let term: Promise<void> | undefined, stopFail: unknown, bytes = 0;
    const tails = ["", ""], stop = () => { if (child.pid !== undefined && child.exitCode === null) term ??= terminateExtensionInstaller(child.pid).catch((e: unknown) => { stopFail = e; child.kill(); }); };
    [child.stdout, child.stderr].forEach((s, i) => s.on("data", (d: Buffer) => { const n = tails[i]! + d.toString("utf8"); tails[i] = n.length > 16 * 1024 ? n.slice(-16 * 1024) : n; if ((bytes += d.length) > 1024 * 1024) stop(); }));
    opts.signal?.addEventListener("abort", stop, { once: true }); if (opts.signal?.aborted) stop();
    try {
      const done = new Promise<number | null>((res, rej) => { child.once("error", rej); child.once("close", res); });
      child.stdin.on("error", (e) => { if (!isErrCode(e, "EPIPE")) { stopFail = e; stop(); } });
      owner.installerPid = child.pid ?? null;
      await writePrivateFile(path.join(path.dirname(dir), STAGING), JSON.stringify(owner));
      const realDir = await fs.realpath(dir);
      child.stdin.end(JSON.stringify({ root: path.dirname(realDir), directory: realDir, npmCommand: npm.command }));
      const code = await done;
      await term; if (stopFail) failClean(); opts.signal?.throwIfAborted();
      if (code !== 0) {
        const detail = sanitizeDiag((tails[1]!.trim() || tails[0]!.trim()).slice(-2000));
        if (detail) console.error(`[KuloExtensions] dependency install failed (exit ${code ?? "signal"}):\n${detail}`);
        pkgErr("extension_install_failed", summarizeExtensionInstallFailure(code, tails[1]!, tails[0]!), 502);
      }
    } catch (e) { stop(); await term; if (stopFail) failClean(); throw e; } finally { opts.signal?.removeEventListener("abort", stop); }
  } finally { if (cleanup) await rmSafe(home); }
}

export async function installBillionContextPackage(opts: ExtensionPackageInstallOptions): Promise<ExtensionPackageInfo> {
  const existing = await inspectBillionContextPackage(opts.stateDir);
  if (existing) return existing;
  const { root, directory } = locations(opts.stateDir);
  for (const d of [path.dirname(root), root]) { await mkdirPrivate(d); await regularDir(d); }
  const finalDirectory = path.join(await fs.realpath(root), FOLDER);
  await cleanupStaging(root);
  const bundled = opts.npmCommand !== undefined || opts.bundledKernelDir === null ? null : (opts.bundledKernelDir ?? await resolveBundledBillionContextKernel());
  const staging = await createTempDir(root, ".billion-context-"), staged = path.join(staging, FOLDER);
  const owner = { kind: "kulo-extension-install", version: KVER, ownerPid: process.pid, installerPid: null as number | null };
  let cleanup = true;
  try {
    await writePrivateFile(path.join(staging, STAGING), JSON.stringify(owner));
    await fs.mkdir(staged); await writeAdapterFiles(staged, true);
    const kernelDest = path.join(staged, "node_modules", "acp-kernel");
    if (bundled) {
      opts.signal?.throwIfAborted();
      await walkKernel(bundled, (src, rel) => fs.copyFile(src, path.join(kernelDest, rel)), (rel) => mkdirPrivate(rel ? path.join(kernelDest, rel) : kernelDest).then(() => undefined));
    } else {
      await installDepsClean(staged, opts, owner);
      const lock = JSON.parse(await fs.readFile(path.join(staged, "package-lock.json"), "utf8")) as { packages?: Record<string, { integrity?: string }> };
      if (lock.packages?.["node_modules/acp-kernel"]?.integrity !== KERNEL_INTEGRITY) pkgErr("extension_integrity_mismatch", "上下文压缩内核完整性验证失败。");
    }
    if (!isKernelPkg(await readPkgJson(kernelDest))) pkgErr("extension_version_mismatch", "上下文压缩内核版本验证失败。");
    const checked = await loadKernel(staged, opts.signal); await checked.close();
    const info = makeInfo(finalDirectory, checked.digest, checked.kernelDigest, Date.now());
    await writePrivateFile(path.join(staged, MANIFEST), `${JSON.stringify(info, null, 2)}\n`);
    await fs.rename(staged, directory); return info;
  } catch (e) { if (e instanceof ExtensionPackageError && e.code === "extension_cleanup_pending") cleanup = false; throw e; } finally { if (cleanup) await rmSafe(staging); }
}

export async function loadBillionContextPackage(stateDir: string): Promise<LoadedBillionContextPackage> {
  const info = await inspectBillionContextPackage(stateDir) ?? pkgErr("extension_not_installed", NOT_INSTALLED);
  const rt = await loadKernel(info.directory, undefined, info);
  loaded.set(info.directory, (loaded.get(info.directory) ?? 0) + 1);
  return { info, kernel: rt.kernel, close: onceClose(async () => { try { await rt.close(); } finally { const n = (loaded.get(info.directory) ?? 1) - 1; if (n > 0) loaded.set(info.directory, n); else loaded.delete(info.directory); } }) };
}
export async function loadBundledBillionContextPackage(signal?: AbortSignal): Promise<LoadedBillionContextPackage> {
  const info = await inspectBundledBillionContextPackage() ?? pkgErr("extension_not_installed", NOT_INSTALLED);
  const staging = await createTempDir(os.tmpdir(), "kulo-billion-adapter-"), adapter = path.join(staging, FOLDER);
  try {
    await fs.mkdir(adapter, { mode: 0o700 }); await writeAdapterFiles(adapter, false);
    const rt = await loadKernelFromDirs(adapter, info.directory, signal);
    return { info: { ...info, digest: rt.digest, kernelDigest: rt.kernelDigest }, kernel: rt.kernel, close: rt.close };
  } finally { await rmSafe(staging); }
}
export async function loadAvailableBillionContextPackage(stateDir: string, opts: { includeBundled?: boolean; signal?: AbortSignal } = {}): Promise<LoadedBillionContextPackage> {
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

export type ExtensionSourceRoute = "builtin" | "chord" | "mcp" | "coding-agent" | "library" | "unknown";
export interface ExtensionSourceAnalysis {
  sourceUrl: string; name: string; route: ExtensionSourceRoute; compatibility: "ready" | "needs_adapter";
  installable: boolean; extensionId?: string; version?: string; description?: string; license?: string; reasons: string[];
}
export class ExtensionSourceError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "ExtensionSourceError"; }
}
export class ExtensionError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "ExtensionError"; }
}
const BUILTIN_REPOS = kset("ranxianglei/billion-context ranxianglei/billion-context-pi ranxianglei/acp-kernel");
const BUILTIN_PKGS = kset("billion-context billion-context-pi acp-kernel"), NPM_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const ROUTE_REASONS: Record<ExtensionSourceRoute, string> = {
  builtin: "已有受管适配包。", chord: "项目采用 Chord 插件入口，需要验证它使用的宿主 API 和权限。",
  mcp: "项目提供 MCP 接口，可参考官方 pi-mcp 接入，需要验证服务启动和工具权限。",
  "coding-agent": "项目使用 Coding Agent ExtensionAPI，需要核对兼容层支持的事件和恢复语义。",
  library: "项目是普通代码包，需要封装受管插件入口并验证生命周期。", unknown: "尚未从公开元数据确认可装载入口，需要进一步检查项目接口。",
};
const REQ_KEYS = kset("id operation expectedRevision commandId clientId"), OP_STATUS = { install: "installing", enable: "starting", stop: "stopping", remove: "removing" } as const;
const ACTIVE = new Set<ExtensionJob["status"]>(["queued", "running"]), BAD_REQ = "invalid_extension_request";
function srcErr(status: number, code: string, msg: string): never { throw new ExtensionSourceError(status, code, msg); }
function invalidSrc(): never { srcErr(400, "invalid_extension_source", "请提供不含凭据的 GitHub 仓库或 npm 包链接。"); }
const boundStr = (v: unknown, lim = 1000) => typeof v === "string" && v.trim() ? v.trim().slice(0, lim) : undefined;

function parseExtSource(raw: string): { kind: "github" | "npm"; url: string; name: string; owner?: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048 || /[\x00-\x20\x7f\\]/.test(raw.trim())) invalidSrc();
  const val = raw.trim();
  if (val.startsWith("npm:")) { const name = val.slice(4); return NPM_RE.test(name) ? { kind: "npm", name, url: `https://www.npmjs.com/package/${name}` } : invalidSrc(); }
  const url = parseUrlNoAuth(val, invalidSrc, { httpsOnly: true, allowPort: false }), parts = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  if (url.hostname === "github.com" && parts.length >= 2 && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(parts[0]!) && /^[a-zA-Z0-9_.-]{1,150}$/.test(parts[1]!)) {
    const owner = parts[0]!, name = parts[1]!.replace(/\.git$/, "");
    if (!name || name === "." || name === ".." || (parts.length > 2 && parts[2] !== "tree" && parts[2] !== "blob")) invalidSrc();
    return { kind: "github", owner, name, url: `https://github.com/${owner}/${name}` };
  }
  if ((url.hostname === "npmjs.com" || url.hostname === "www.npmjs.com") && parts.shift() === "package") {
    const name = parts.join("/"); if (NPM_RE.test(name)) return { kind: "npm", name, url: `https://www.npmjs.com/package/${name}` };
  }
  invalidSrc();
}
async function fetchMetaJson(url: string, opts: { signal?: AbortSignal; fetch?: typeof fetch }, optional = false) {
  const target = parseUrlNoAuth(url, invalidSrc, { httpsOnly: true, allowPort: false });
  if (target.hostname !== "api.github.com" && target.hostname !== "registry.npmjs.org") invalidSrc();
  const timeout = AbortSignal.timeout(20_000), init: RequestInit = { method: "GET", signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout, redirect: "error", credentials: "omit", headers: { Accept: "application/json", "User-Agent": "Kulo-Agent/0.3" } };
  const res = opts.fetch ? await opts.fetch(target, init) : await serviceApiFetch(target, init, { timeoutMs: 20_000, maxResponseBytes: 256_000 });
  if (res.status === 404 && optional && !res.redirected) { await res.body?.cancel(); return undefined; }
  if (!res.ok || res.redirected) { await res.body?.cancel(); srcErr(502, "extension_source_unavailable", "无法读取项目元数据，请检查来源或稍后重试。"); }
  const text = await readWebResponseText(res, 256_000), badMeta = (): never => srcErr(502, "extension_source_invalid", "项目元数据格式无效。");
  try { return asRecord(JSON.parse(text)) ?? badMeta(); } catch (e) { if (e instanceof ExtensionSourceError) throw e; return badMeta(); }
}
export async function analyzeExtensionSource(raw: string, opts: { signal?: AbortSignal; fetch?: typeof fetch; builtinVersion: string }): Promise<ExtensionSourceAnalysis> {
  const src = parseExtSource(raw);
  if (src.kind === "github" ? BUILTIN_REPOS.has(`${src.owner}/${src.name}`.toLowerCase()) : BUILTIN_PKGS.has(src.name)) {
    return { sourceUrl: src.url, name: "Billion Context 上下文压缩", route: "builtin", compatibility: "ready", installable: true, extensionId: FOLDER, version: opts.builtinVersion, reasons: ["使用已验证的 Kulo 内置内核适配包，保留 Pi Durable 会话和压缩提交机制。", "出厂默认预装并保持关闭，可在“其他”中直接启用。"] };
  }
  let manifest: Record<string, unknown> | undefined, meta: Record<string, unknown> | undefined;
  try {
    if (src.kind === "npm") meta = manifest = await fetchMetaJson(`https://registry.npmjs.org/${encodeURIComponent(src.name)}/latest`, opts);
    else {
      const repo = `https://api.github.com/repos/${src.owner}/${src.name}`;
      meta = await fetchMetaJson(repo, opts);
      const entry = await fetchMetaJson(`${repo}/contents/package.json`, opts, true);
      if (entry?.encoding === "base64" && typeof entry.content === "string") {
        try { manifest = asRecord(JSON.parse(Buffer.from(entry.content, "base64").toString("utf8"))); } catch { srcErr(502, "extension_source_invalid", "项目 package.json 格式无效。"); }
      }
    }
  } catch (e) { if (e instanceof ExtensionSourceError || opts.signal?.aborted) throw e; srcErr(502, "extension_source_unavailable", "项目分析未完成，请检查来源或稍后重试。"); }
  const description = boundStr(manifest?.description ?? meta?.description), deps = { ...asRecord(manifest?.dependencies), ...asRecord(manifest?.peerDependencies) };
  const route: ExtensionSourceRoute = !manifest ? (/\bmodel context protocol\b|\bmcp\s+server\b/i.test(description ?? "") ? "mcp" : "unknown")
    : asRecord(manifest.chord) ? "chord" : asRecord(manifest.pi)?.extensions !== undefined ? "coding-agent"
    : Object.keys(deps).some((k) => k.includes("modelcontextprotocol")) || /\bmcp\s+server\b/i.test(description ?? "") ? "mcp" : "library";
  return compact({
    sourceUrl: src.url, name: boundStr(manifest?.name ?? meta?.name, 160) ?? src.name, route, compatibility: "needs_adapter" as const, installable: false,
    version: boundStr(manifest?.version, 80), description, license: boundStr(manifest?.license ?? asRecord(meta?.license)?.spdx_id, 160),
    reasons: [ROUTE_REASONS[route], ...(meta?.archived === true ? ["上游仓库已归档，需要先评估维护来源。"] : []), "当前未登记已验证的 Kulo 适配包，不执行仓库脚本或安装。"],
  });
}

interface StoredJob { view: ExtensionJob; fingerprint: string; expectedRevision: number }
interface ExtensionsState { revision: number; items: Record<string, ExtensionRecord>; jobs: Record<string, StoredJob>; removed?: Record<string, boolean> }
const initRec = (): ExtensionRecord => ({ id: FOLDER, name: "Billion Context 上下文压缩", sourceUrl: SRC, packageName: "acp-kernel", availableVersion: KVER, adapterVersion: AVER, enabled: false, status: "not_installed", revision: 1, updatedAt: 0 });
export const ExtensionsDoc = defineDoc<ExtensionsState & JsonObject>({
  kind: "kulo.extensions", version: 1, scope: "session",
  initial: () => ({ revision: 1, items: { [FOLDER]: initRec() }, jobs: {} }) as unknown as ExtensionsState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
function extFail(status: number, code: string, msg: string): never { throw new ExtensionError(status, code, msg); }
const extIdent = (raw: unknown, label: string) => isIdent(raw) ? raw : extFail(400, BAD_REQ, `${label}无效。`);
const pubErr = (e: unknown) => redactSecrets(e instanceof ExtensionError || e instanceof ExtensionPackageError ? e.message : "扩展操作未完成，请检查安装和上下文状态后重试。").slice(0, 600);
export interface ExtensionPackageInspectOptions { includeBundled?: boolean }
export interface ExtensionPackageExecutor {
  inspect(options?: ExtensionPackageInspectOptions): Promise<ExtensionPackageInfo | null>;
  install(signal: AbortSignal): Promise<ExtensionPackageInfo>; remove(): Promise<void>;
  load?(options?: ExtensionPackageInspectOptions): Promise<LoadedBillionContextPackage>;
}
export interface KuloExtensionsOptions {
  harness: Harness; operationTask: ReturnType<typeof createExtensionsExtension>["operationTask"]; stateDir: string;
  compaction: { enable(): Promise<void>; stop(): Promise<void> }; packages?: ExtensionPackageExecutor; onChange?: () => void; now?: () => number;
}
type TxArg = Parameters<Parameters<Harness["commit"]>[0]>[0];
const isAbortedTask = async (tx: TxArg, job: StoredJob) => job.view.taskId !== undefined && Boolean((await tx.task(job.view.taskId as TaskId))?.abortRequested);
const bumpItem = (doc: ExtensionsState, item: ExtensionRecord, patch: Partial<ExtensionRecord>, now: number) => { Object.assign(item, patch, { revision: item.revision + 1, updatedAt: now }); doc.revision++; };

export class KuloExtensions {
  readonly #o: KuloExtensionsOptions;
  readonly #pkgs: ExtensionPackageExecutor;
  readonly #ctrls = new Map<string, AbortController>();
  readonly #runs = new Map<string, Promise<void>>();
  readonly #q = new SerialQueue();
  #closed = false;

  constructor(options: KuloExtensionsOptions) {
    this.#o = options;
    this.#pkgs = options.packages ?? {
      inspect: (o) => inspectAvailableBillionContextPackage(options.stateDir, o),
      install: (signal) => installBillionContextPackage({ stateDir: options.stateDir, signal }),
      remove: () => removeBillionContextPackage(options.stateDir),
      load: (o) => loadAvailableBillionContextPackage(options.stateDir, o),
    };
  }
  #now = () => this.#o.now?.() ?? Date.now();
  #snap = () => this.#o.harness.snapshot(ExtensionsDoc, BG);
  #commit = <T>(fn: (doc: ExtensionsState, tx: TxArg) => T | Promise<T>) => this.#o.harness.commit(async (tx) => fn(await tx.doc(ExtensionsDoc), tx), BG);
  async #commitChanged<T>(fn: (doc: ExtensionsState, tx: TxArg) => T | Promise<T>): Promise<T> { const r = await this.#commit(fn); this.#o.onChange?.(); return r; }

  async loadPackage(): Promise<LoadedBillionContextPackage | null> {
    const includeBundled = !own((await this.#snap())?.removed, FOLDER);
    return await this.#pkgs.inspect({ includeBundled }) ? (this.#pkgs.load ? this.#pkgs.load({ includeBundled }) : loadBillionContextPackage(this.#o.stateDir)) : null;
  }
  async snapshot(_clientId?: string): Promise<ExtensionWorkspaceSnapshot> {
    const s = await this.#snap();
    return { revision: s?.revision ?? 1, items: clone(vals(s?.items ?? { [FOLDER]: initRec() })), jobs: clone(vals(s?.jobs).map((j) => j.view).sort((a, b) => a.createdAt - b.createdAt).slice(-40)) };
  }
  analyze(source: string) { return analyzeExtensionSource(source, { builtinVersion: KVER }); }

  async initialize(): Promise<void> {
    await this.#commit(() => {});
    const state = (await this.#snap())!, pending = vals(state.jobs).find((j) => ACTIVE.has(j.view.status));
    if (pending) { if (pending.view.operation === "stop" || pending.view.operation === "remove") await this.#o.compaction.stop(); return; }
    try {
      const info = await this.#pkgs.inspect({ includeBundled: !own(state.removed, FOLDER) });
      if (state.items[FOLDER]!.enabled) { if (!info) extFail(409, "extension_package_missing", "已启用的上下文压缩包缺失，请重新安装。"); await this.#o.compaction.enable(); }
      await this.#commitChanged((doc) => {
        const item = doc.items[FOLDER]!, next: ExtensionRecord = compact({
          ...clone(item), sourceUrl: info?.sourceUrl ?? SRC, installedVersion: info?.version, adapterVersion: info?.adapterVersion ?? AVER,
          enabled: Boolean(info && item.enabled), status: (info ? (item.enabled ? "running" : "stopped") : "not_installed") as ExtensionRecord["status"], error: undefined,
        });
        if (JSON.stringify({ ...item, updatedAt: 0 }) !== JSON.stringify({ ...next, updatedAt: 0 })) { doc.items[FOLDER] = next; bumpItem(doc, next, {}, this.#now()); }
      });
    } catch (e) {
      await this.#o.compaction.stop();
      await this.#commitChanged((doc) => bumpItem(doc, doc.items[FOLDER]!, { enabled: false, status: "error", error: pubErr(e) }, this.#now()));
    }
  }
  async request(raw: ExtensionOperationRequest): Promise<ExtensionWorkspaceSnapshot> {
    assertAllowedKeys(raw, REQ_KEYS, () => extFail(400, BAD_REQ, "扩展操作字段无效。"));
    const id = extIdent(raw.id, "扩展"), commandId = extIdent(raw.commandId, "操作标识"), clientId = extIdent(raw.clientId ?? "settings-page", "客户端");
    if (id !== FOLDER) extFail(404, "extension_not_supported", "此项目尚未登记已验证的 Kulo 适配包，请先分析来源。");
    if (!(raw.operation in OP_STATUS) || !safeInt(raw.expectedRevision, 1)) extFail(400, BAD_REQ, "扩展操作或版本无效。");
    const fp = sha256(JSON.stringify([id, raw.operation, raw.expectedRevision, clientId]));
    await this.#q.run(async () => {
      if (this.#closed) extFail(409, "extension_manager_closed", "中枢正在关闭，请稍后重试。");
      await this.#commitChanged(async (doc, tx) => {
        const prior = own(doc.jobs, commandId);
        if (prior) { if (prior.fingerprint !== fp) extFail(409, "extension_command_conflict", "操作标识已经用于其他扩展操作。"); return; }
        const item = doc.items[id]!;
        if (item.revision !== raw.expectedRevision) extFail(409, "extension_revision_conflict", "扩展状态已更新，请刷新后重试。");
        if (vals(doc.jobs).some((j) => ACTIVE.has(j.view.status))) extFail(409, "extension_busy", "扩展正在处理另一项操作。");
        if (raw.operation === "enable" && !item.installedVersion) extFail(409, "extension_not_installed", NOT_INSTALLED);
        if (raw.operation === "install" && item.enabled) extFail(409, "extension_running", "请先停止扩展再安装。");
        const now = this.#now(); delete item.error; bumpItem(doc, item, { status: OP_STATUS[raw.operation] }, now);
        doc.jobs[commandId] = { fingerprint: fp, expectedRevision: item.revision, view: { id: commandId, extensionId: id, clientId, operation: raw.operation, status: "queued", stage: "等待执行", createdAt: now, updatedAt: now } };
        doc.jobs[commandId]!.view.taskId = Number(await tx.createTask(this.#o.operationTask, { jobId: commandId }, { conversationId: ROOT_CONVERSATION_ID, ownership: { kind: "conversation" }, background: true }));
      });
    });
    this.#o.harness.resume(); return this.snapshot(clientId);
  }
  #stage = (id: string, stage: string) => this.#commitChanged((doc) => { const j = doc.jobs[id]!; if (ACTIVE.has(j.view.status)) { Object.assign(j.view, { status: "running", stage, updatedAt: this.#now() }); doc.revision++; } });
  #finishError = (jobId: string, status: "failed" | "cancelled", stage: string, errMsg: string, checkAbort: boolean) => this.#commitChanged(async (doc, tx) => {
    const cur = own(doc.jobs, jobId);
    if (!cur || !ACTIVE.has(cur.view.status) || (checkAbort && await isAbortedTask(tx, cur))) return;
    const now = this.#now(), item = doc.items[cur.view.extensionId]!;
    Object.assign(cur.view, { status, stage, updatedAt: now, ...(status === "failed" ? { error: errMsg } : {}) });
    if (item.revision === cur.expectedRevision) bumpItem(doc, item, { ...(status === "cancelled" && cur.view.operation !== "install" ? { enabled: false } : {}), status: "error", error: errMsg }, now);
    else doc.revision++;
  });
  async execute(jobId: string, signal?: AbortSignal): Promise<void> {
    const existing = this.#runs.get(jobId);
    if (existing) return existing;
    const run = this.#execute(jobId, signal).finally(() => this.#runs.delete(jobId));
    this.#runs.set(jobId, run); return run;
  }
  async #execute(jobId: string, signal?: AbortSignal) {
    const snap = await this.#snap(), stored = own(snap?.jobs, jobId);
    if (!stored || !ACTIVE.has(stored.view.status)) return;
    const includeBundled = !own(snap?.removed, stored.view.extensionId), job = clone(stored), ctrl = new AbortController(), op = job.view.operation;
    this.#ctrls.set(jobId, ctrl);
    const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    const step = async (s: string) => { await this.#stage(jobId, s); combined.throwIfAborted(); };
    try {
      combined.throwIfAborted();
      let info: ExtensionPackageInfo | null = null;
      if (op === "install") { await step("安装并验证上下文压缩内核"); info = await this.#pkgs.inspect({ includeBundled }) ?? await this.#pkgs.install(combined); }
      else if (op === "enable") { await this.#stage(jobId, "接入主会话压缩"); info = await this.#pkgs.inspect({ includeBundled }) ?? extFail(409, "extension_not_installed", "上下文压缩包缺失，请重新安装。"); combined.throwIfAborted(); await this.#o.compaction.enable(); }
      else {
        await step("保存上下文并停止扩展"); await this.#o.compaction.stop();
        await this.#commitChanged((doc) => { const cur = doc.jobs[jobId]!, item = doc.items[job.view.extensionId]!; if (ACTIVE.has(cur.view.status) && item.revision === job.expectedRevision && item.enabled) { item.enabled = false; item.updatedAt = this.#now(); doc.revision++; } });
        if (op === "remove") { await step("删除受管程序并保留会话历史"); await this.#pkgs.remove(); } else info = await this.#pkgs.inspect({ includeBundled });
      }
      combined.throwIfAborted();
      await this.#commitChanged(async (doc, tx) => {
        const cur = doc.jobs[jobId]!, item = doc.items[job.view.extensionId]!;
        if (!ACTIVE.has(cur.view.status) || await isAbortedTask(tx, cur)) return;
        if (item.revision !== job.expectedRevision) extFail(409, "extension_revision_conflict", "扩展状态已变化，操作结果未覆盖新设置。");
        if (op === "remove") { doc.removed ??= {}; doc.removed[job.view.extensionId] = true; } else if (op === "install" && doc.removed) delete doc.removed[job.view.extensionId];
        const enabled = op === "enable", now = this.#now();
        if (!info) delete item.installedVersion;
        delete item.error;
        bumpItem(doc, item, { enabled, status: info ? (enabled ? "running" : "stopped") : "not_installed", ...(info ? { installedVersion: info.version, adapterVersion: info.adapterVersion, sourceUrl: info.sourceUrl } : {}) }, now);
        Object.assign(cur.view, { status: "completed", stage: "已完成", updatedAt: now }); delete cur.view.error;
      });
    } catch (e) {
      if (combined.aborted) throw e;
      const msg = pubErr(e); await this.#finishError(jobId, "failed", "未完成", msg, true); extFail(409, "extension_operation_failed", msg);
    } finally { this.#ctrls.delete(jobId); }
  }
  async cancel(jobId: string): Promise<void> {
    this.#ctrls.get(jobId)?.abort(); await this.#runs.get(jobId)?.catch(() => {});
    const before = own((await this.#snap())?.jobs, jobId);
    if (!before || !ACTIVE.has(before.view.status)) return;
    if (before.view.operation !== "install") await this.#o.compaction.stop();
    await this.#finishError(jobId, "cancelled", "已取消", "操作已取消，请检查安装状态后重试。", false);
  }
  close(): void { this.#closed = true; }
}
export function createExtensionsExtension(get: () => KuloExtensions) {
  const operationTask = defineTask<{ jobId: string }, { phase: "run" }, null>({
    name: "kulo.extension-operation", version: 1, initial: () => ({ phase: "run" }),
    phases: {
      run: async (task, rt, c) => {
        let outcome: { status: "completed"; result: null } | { status: "failed"; error: { message: string } } = { status: "completed", result: null };
        try { await get().execute(task.input.jobId, rt.signal); } catch (e) { rt.signal.throwIfAborted(); outcome = { status: "failed", error: { message: pubErr(e) } }; }
        await rt.commit(() => ({ status: "terminal", outcome }), c);
      },
    },
    abort: async (task, rt, c) => { await get().cancel(task.input.jobId); await rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c); },
  });
  return Object.assign(defineExtension({ name: "kulo-extensions", tasks: [operationTask] }), { operationTask });
}
