import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { gzipSync, gunzipSync } from "node:zlib";
import { buildWorkerSandboxProfile, createMacSandboxCleanupCommand, defaultProtectedPaths } from "@kulo/env";
import { redactSecrets } from "@kulo/protocol";
import { recoverCustomizationExecutions, type RecoveryReleaseManifest } from "@kulo/recovery";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import {
  buildCleanEnv, ensurePrivateDir, isCommitHex, isContained, isErrCode, isHex64, isIdent,
  isOwnedByCurrentUser, isRegularDir, isRegularFile, kset, mkdirPrivate, parseUrlNoAuth,
  rmSafe, safeInt, sha256, writePrivateFile,
} from "./capability-helpers.js";

export class CustomizationError extends KuloHttpError {
  constructor(code: string, message: string, status = 409) {
    super(status, code, message); this.name = "CustomizationError";
  }
}
export interface CustomizationSource {
  directory?: string; repositoryUrl?: string; commit?: string; version: string;
  treeHash?: string; archivePath?: string; archiveHash?: string;
}
export interface CustomizationFileChange { path: string; before: string | null; after: string | null }
export interface CustomizationSourceSnapshot {
  sourceCommit?: string; sourceTreeHash: string;
  files: Record<string, string>; scripts: Record<string, unknown>;
}
export interface CustomizationBuildRequest {
  workRoot: string; sourceRoot: string; outputRoot: string;
  basePayloadRoot?: string; baseReleaseId?: string; signal?: AbortSignal;
}
export interface CustomizationProbeRequest {
  workRoot: string; payloadRoot: string; runtimeEntry: string; webDir: string; signal?: AbortSignal;
}
export interface CustomizationRunner {
  build(request: CustomizationBuildRequest): Promise<{ checks: string[] }>;
  probe(request: CustomizationProbeRequest): Promise<{ checks: string[] }>;
}

const WEB_TESTS = [
  "packages/web",
  ..."heroui-guard typography form-layout input-appearance tab-layout control-appearance popover-layout focus-appearance navigation-motion"
    .split(" ").map((n) => `tests/kulo-${n}.test.ts`),
];
const EXCLUDED = kset(".git .agents node_modules dist output .kulo-state .kulo .pnpm-store .playwright-cli .playwright-mcp .codex .claude .gemini .antigravity .grok .cursor .opencode .kiro .copilot .dsh .venv venv __pycache__ .cache .pytest_cache .mypy_cache .ruff_cache coverage .next .turbo");
const PROXY_KEYS = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;
const TOP_DIRS = kset("packages tests integrations scripts");
const MAX_SRC = 256 * 1024 * 1024, MAX_FILE = 2 * 1024 * 1024;
export const MAX_ARCHIVE_COMPRESSED_BYTES = 64 * 1024 * 1024;

function err(code: string, msg: string, status = 409): never { throw new CustomizationError(code, msg, status); }
const genNative = (rel: string) => /^packages\/hub\/native\/kulo-connector-[^/]+(?:\/|$)/.test(rel);
const isExcluded = (name: string, rel: string, prefix: string, extraExt: boolean) =>
  EXCLUDED.has(name) || (name.startsWith(".") && name !== ".gitignore")
  || (extraExt ? /\.(?:pem|key|p12|pfx|log|dmg|tsbuildinfo|sqlite(?:-shm|-wal)?)$/i : /\.(?:pem|key|p12|pfx)$/i).test(name)
  || /^(?:credentials?|auth|connection)\.json$/i.test(name) || name === ".DS_Store"
  || (!prefix && name === "AGENTS.md") || genNative(rel);
const hubEntryOf = (trustedRoot: string) =>
  fs.realpathSync(createRequire(path.join(fs.realpathSync(trustedRoot), "package.json")).resolve("@kulo/hub"));

export function customizationIdentifier(v: string): string {
  if (!isIdent(v)) err("invalid_customization_id", "定制操作标识无效。", 400);
  return v;
}
export function customizationRelativePath(v: string): string {
  if (typeof v !== "string" || v.length > 500 || !v || v.includes("\\") || path.posix.isAbsolute(v)
    || v.split("/").some((p) => !p || p === "." || p === ".." || p.startsWith("."))
    || /[\x00-\x1f\x7f]/.test(v)) err("invalid_customization_path", "只能修改候选项目中的相对源码路径。", 400);
  return v;
}
export function customizationEditablePath(v: string): string {
  const rel = customizationRelativePath(v);
  if (!/^packages\/web\/(?:src|public|test)\//.test(rel)
    || /(?:^|\/)(?:credentials?|secrets?|runtime-token|connection)\.(?:json|ya?ml|env|pem|key)$/i.test(rel)
    || /(?:^|\/)(?:node_modules|native|recovery|dist|output|coverage)(?:\/|$)/.test(rel)) {
    err("customization_path_protected", "当前定制仅支持 Web 界面；后端和执行控制层需在后续阶段或独立源码分支修改。", 403);
  }
  return rel;
}
export const customizationContained = isContained;
export const customizationPrivateDirectory = (dir: string): Promise<string> =>
  ensurePrivateDir(dir, () => err("customization_directory_invalid", "定制目录不可用。"));

export function validateSourceArchiveMeta(
  raw: unknown, root: string,
  manifest: Pick<RecoveryReleaseManifest, "version" | "sourceTreeHash" | "sourceCommit">, strictCounts = false,
): CustomizationSource | undefined {
  if (raw === undefined) return undefined;
  const ok = isRecord(raw) && raw.formatVersion === 1 && raw.archiveFile === "kulo-source.json.gz"
    && isHex64(raw.archiveHash) && isHex64(raw.treeHash) && raw.version === manifest.version
    && (!manifest.sourceTreeHash || raw.treeHash === manifest.sourceTreeHash)
    && (!manifest.sourceCommit || raw.commit === manifest.sourceCommit)
    && (!strictCounts || ((raw.commit === undefined || (typeof raw.commit === "string" && /^[a-f0-9]{40,64}$/.test(raw.commit)))
      && safeInt(raw.compressedBytes, 1, MAX_ARCHIVE_COMPRESSED_BYTES)
      && safeInt(raw.sourceBytes, 1, MAX_SRC) && safeInt(raw.fileCount, 1, 20_000)));
  if (!ok) err("customization_source_invalid", "官方源码归档与运行版本不匹配。");
  const archivePath = path.join(root, raw.archiveFile as string);
  if (strictCounts) {
    const st = fs.lstatSync(archivePath);
    if (!isRegularFile(st) || st.size !== raw.compressedBytes) throw new Error("源码归档文件不可用。");
  }
  return compact({
    archivePath, archiveHash: raw.archiveHash as string, treeHash: raw.treeHash as string,
    version: manifest.version, commit: typeof raw.commit === "string" ? raw.commit : undefined,
  });
}

function controlDir(workRoot: string, name: string): string {
  const rootSt = fs.lstatSync(workRoot);
  if (!isRegularDir(rootSt) || !isOwnedByCurrentUser(rootSt)) err("customization_directory_invalid", "定制控制目录不可用。");
  const root = fs.realpathSync(workRoot), dir = path.join(root, name);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (!isErrCode(e, "EEXIST")) throw e; }
  const st = fs.lstatSync(dir), canon = fs.realpathSync(dir);
  if (!isRegularDir(st) || !isOwnedByCurrentUser(st) || canon === root || !isContained(root, canon)) {
    err("customization_directory_invalid", "定制控制目录包含不支持的链接或文件。");
  }
  fs.chmodSync(canon, 0o700);
  return canon;
}

function writeControlFile(filename: string, content: string, mode: number) {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_CREAT, mode);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || !isOwnedByCurrentUser(st)) err("customization_control_invalid", "定制控制文件身份无效，已停止写入。");
    fs.ftruncateSync(fd, 0); fs.writeFileSync(fd, content);
    if (process.platform !== "win32") fs.fchmodSync(fd, mode);
  } catch (e) {
    if (isErrCode(e, "ELOOP", "EMLINK", "EISDIR", "ENXIO")) err("customization_control_invalid", "定制控制文件包含不支持的链接或文件。");
    throw e;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export async function customizationSourceFile(root: string, relative: string, create = false): Promise<string> {
  const file = path.join(root, customizationRelativePath(relative)), parts = relative.split("/");
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let st: fs.Stats;
    try { st = await fsp.lstat(cur); } catch (e) {
      if (!isErrCode(e, "ENOENT")) throw e;
      if (!create) err("customization_file_missing", "候选文件不存在。", 404);
      if (i !== parts.length - 1) await fsp.mkdir(cur, { mode: 0o700 });
      continue;
    }
    if (st.isSymbolicLink() || (i !== parts.length - 1 ? !st.isDirectory() : !st.isFile())) {
      err("customization_path_protected", "候选路径包含不支持的文件或链接。", 403);
    }
  }
  return file;
}

export function customizationEnvironment(workRoot: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = controlDir(workRoot, ".home"), tmp = controlDir(workRoot, ".tmp");
  const env = buildCleanEnv(parent, {
    PATH: parent.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: tmp, LANG: "en_US.UTF-8", CI: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_ATTR_NOSYSTEM: "1",
    npm_config_userconfig: path.join(home, "npmrc"), npm_config_ignore_scripts: "true",
  }, PROXY_KEYS);
  writeControlFile(env.GIT_CONFIG_GLOBAL!, "", 0o600);
  writeControlFile(env.npm_config_userconfig!, "", 0o600);
  return env;
}

function outputExcerpt(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return value;
  const marker = "\n...[truncated]...\n", mBytes = Buffer.byteLength(marker);
  const prefix = (lim: number) => {
    let e = lim;
    while (e > 0 && (bytes[e]! & 0xc0) === 0x80) e--;
    return bytes.subarray(0, e).toString("utf8");
  };
  if (maxBytes <= mBytes) return prefix(Math.max(0, maxBytes));
  const head = Math.floor((maxBytes - mBytes) / 2);
  let start = bytes.length - (maxBytes - mBytes - head);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return prefix(head) + marker + bytes.subarray(start).toString("utf8");
}

export async function customizationCommand(command: string, args: readonly string[], opts: {
  cwd: string; workRoot: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number;
  allowedExitCodes?: number[]; captureLimitBytes?: number; failOnOutputLimit?: boolean;
  cleanup?: () => Promise<void>;
}): Promise<{ code: number; output: string }> {
  if (opts.signal?.aborted) throw new DOMException("定制操作已取消。", "AbortError");
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: opts.cwd, env: opts.env ?? customizationEnvironment(opts.workRoot),
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
    });
    let output = "", aborted = false, timedOut = false, settled = false, overflow = false, cleanP: Promise<void> | undefined;
    const append = (chunk: Buffer) => {
      const lim = opts.captureLimitBytes ?? 64 * 1024;
      output += chunk.toString("utf8");
      if (Buffer.byteLength(output) > lim) { overflow = true; output = outputExcerpt(output, lim); }
    };
    child.stdout.on("data", append); child.stderr.on("data", append);
    const cleanup = () => cleanP ??= Promise.resolve().then(async () => {
      if (opts.cleanup) { await opts.cleanup(); return; }
      if (!child.pid) return;
      if (process.platform === "win32") { if (child.exitCode === null && child.signalCode === null) child.kill(); }
      else { try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if (!isErrCode(e, "ESRCH")) throw e; } }
    });
    const finish = () => { settled = true; clearTimeout(timer); opts.signal?.removeEventListener("abort", abort); };
    const fail = (e: unknown) => { if (!settled) { finish(); child.stdout.destroy(); child.stderr.destroy(); reject(e); } };
    const stop = () => { void cleanup().catch(fail); };
    const abort = () => { aborted = true; stop(); };
    opts.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs ?? 15 * 60_000);
    child.once("error", (e) => {
      if (!settled) void cleanup().then(() => fail(new CustomizationError("customization_command_unavailable", "定制所需工具无法启动：" + redactSecrets(e.message))), fail);
    });
    child.once("exit", stop);
    child.once("close", (code) => {
      void cleanup().then(() => {
        if (settled) return;
        finish();
        if (aborted) return reject(new DOMException("定制操作已取消。", "AbortError"));
        if (timedOut) return reject(new CustomizationError("customization_timeout", "定制验证超时，当前版本仍可继续使用。"));
        if (overflow && opts.failOnOutputLimit) return reject(new CustomizationError("customization_output_limit", "定制合并结果超过大小限制。"));
        if (code === null || ![0, ...(opts.allowedExitCodes ?? [])].includes(code)) {
          const pfx = "定制验证未通过：";
          return reject(new CustomizationError("customization_command_failed", pfx + outputExcerpt(redactSecrets(output), 6000 - Buffer.byteLength(pfx))));
        }
        resolve({ code, output });
      }, fail);
    });
  });
}

export const cleanupLocalCustomizationExecutions = (dataDir: string, operationLockHeld = false) =>
  recoverCustomizationExecutions({
    dataDir, operationLockHeld,
    cleanup: async ({ marker, negative }) => {
      if (process.platform !== "darwin") err("customization_isolation_unavailable", "当前设备尚未提供定制进程恢复能力。");
      const helper = await fsp.mkdtemp(path.join(await customizationPrivateDirectory(path.join(dataDir, "customizations", "rescue")), "cleanup-"));
      try {
        const cmd = createMacSandboxCleanupCommand(helper, marker, negative);
        await customizationCommand(cmd[0]!, cmd.slice(1), { cwd: helper, workRoot: helper, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000 });
      } finally { await rmSafe(helper); }
    },
  });

async function collectSource(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let bytes = 0, count = 0;
  const walk = async (dir: string, prefix: string) => {
    for (const e of (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (isExcluded(e.name, rel, prefix, true) || (!prefix && e.isDirectory() && !TOP_DIRS.has(e.name))) continue;
      if (e.isSymbolicLink() || (!e.isFile() && !e.isDirectory())) err("source_link_unsupported", "源码包含不受支持的链接或文件。");
      const file = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(file, rel); continue; }
      const st = await fsp.stat(file);
      if ((bytes += st.size) > MAX_SRC || ++count > 20_000 || st.size > 16 * 1024 * 1024) err("customization_source_limit", "源码超出本地定制大小限制。");
      files[rel] = sha256(await fsp.readFile(file));
    }
  };
  await walk(root, "");
  return files;
}

export const customizationTreeHash = (files: Record<string, string>): string =>
  sha256(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))));

export async function customizationSourceIdentity(directory: string): Promise<{ commit?: string; treeHash: string }> {
  const root = await fsp.realpath(directory), files = await collectSource(root);
  let commit: string | undefined;
  if (fs.existsSync(path.join(root, ".git"))) {
    const res = await customizationCommand("git", ["-C", root, "rev-parse", "HEAD"], {
      cwd: root, workRoot: root, timeoutMs: 10_000,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
    });
    if (/^[a-f0-9]{40,64}$/.test(res.output.trim())) commit = res.output.trim();
    else err("invalid_source_commit", "源码版本标识无效。");
  }
  return compact({ commit, treeHash: customizationTreeHash(files) });
}

export async function createCustomizationSourceArchive(sourceRoot: string, destination: string, opts: { version: string }) {
  const root = await fsp.realpath(sourceRoot), identity = await customizationSourceIdentity(root), inv = await collectSource(root);
  const files: { path: string; sha256: string; content: string; executable: boolean }[] = [];
  let sourceBytes = 0;
  for (const rel of Object.keys(inv).sort()) {
    const file = path.join(root, rel), bytes = await fsp.readFile(file), st = await fsp.stat(file);
    if (sha256(bytes) !== inv[rel]) err("source_version_changed", "生成归档期间源码发生变化。");
    sourceBytes += bytes.length;
    files.push({ path: rel, sha256: inv[rel]!, content: bytes.toString("base64"), executable: Boolean(st.mode & 0o111) });
  }
  if (customizationTreeHash(inv) !== identity.treeHash) err("source_version_changed", "生成归档期间源码发生变化。");
  const body = Buffer.from(JSON.stringify({ formatVersion: 1, ...identity, files }));
  if (body.length > MAX_SRC) err("customization_source_limit", "源码归档超过解压大小限制。");
  const compressed = gzipSync(body, { level: 6 });
  if (compressed.length > MAX_ARCHIVE_COMPRESSED_BYTES) err("customization_source_limit", "源码归档超过压缩大小限制。");
  await mkdirPrivate(path.dirname(destination));
  await writePrivateFile(destination, compressed, true);
  return {
    formatVersion: 1 as const, archiveFile: path.basename(destination), archiveHash: sha256(compressed),
    version: opts.version, ...identity, compressedBytes: compressed.length, sourceBytes, fileCount: files.length,
  };
}

export function assertCustomizationDataCompatibility(relative: string, before: string | null, after: string | null): void {
  if (!before) return;
  const docVers = (text: string) => {
    const map = new Map<string, number>();
    for (const m of text.matchAll(/\bdefineDoc(?:<[\s\S]*?>)?\s*\(\s*\{([\s\S]*?)(?=\binitial\s*:)/g)) {
      const k = /\bkind\s*:\s*["']([^"']+)["']/.exec(m[1]!), v = /\bversion\s*:\s*(\d+)/.exec(m[1]!);
      if (k && v) map.set(k[1]!, Number(v[1]));
    }
    return map;
  };
  const next = docVers(after ?? "");
  for (const [k, v] of docVers(before)) {
    if (next.get(k) !== v) err("customization_data_migration_unsupported", `此修改涉及现有数据格式迁移，当前定制流程尚不支持安全应用：${relative}`);
  }
  const stVers = (s: string) => [...s.matchAll(/\bKULO_STATE_VERSION\s*=\s*\d+/g)].map((m) => m[0]).join();
  if (/\bKULO_STATE_VERSION\b/.test(before) && /\bKULO_STATE_VERSION\b/.test(after ?? "") && stVers(before) !== stVers(after ?? "")) {
    err("customization_data_migration_unsupported", "当前定制流程不支持修改状态存储格式。");
  }
}

export async function prepareCustomizationSource(
  source: CustomizationSource, destination: string, workRoot: string, signal?: AbortSignal, commitOverride?: string,
): Promise<CustomizationSourceSnapshot> {
  await customizationPrivateDirectory(destination);
  let sourceCommit = commitOverride ?? source.commit ?? "";
  if (sourceCommit && !isCommitHex(sourceCommit)) err("invalid_source_commit", "源码版本标识无效。", 400);
  if (source.archivePath && !commitOverride) {
    const st = await fsp.lstat(source.archivePath);
    if (!isRegularFile(st) || st.size > MAX_ARCHIVE_COMPRESSED_BYTES || !isHex64(source.archiveHash)) err("customization_source_invalid", "源码归档无效。");
    const archive = await fsp.readFile(source.archivePath);
    if (sha256(archive) !== source.archiveHash) err("source_version_changed", "源码归档摘要不一致。");
    let raw: unknown;
    try { raw = JSON.parse(gunzipSync(archive, { maxOutputLength: MAX_SRC }).toString("utf8")); }
    catch { err("customization_source_invalid", "源码归档无法安全解开。"); }
    if (!isRecord(raw) || raw.formatVersion !== 1 || !Array.isArray(raw.files) || raw.files.length > 20_000
      || typeof raw.treeHash !== "string" || (source.treeHash && source.treeHash !== raw.treeHash)
      || (raw.commit !== undefined && (typeof raw.commit !== "string" || !/^[a-f0-9]{40,64}$/.test(raw.commit)))
      || (sourceCommit && raw.commit !== sourceCommit)) err("customization_source_invalid", "源码归档身份无效。");
    sourceCommit = typeof raw.commit === "string" ? raw.commit : sourceCommit;
    let total = 0;
    const inv: Record<string, string> = {};
    for (const f of raw.files) {
      if (!isRecord(f) || typeof f.path !== "string" || !f.path || f.path.length > 1024
        || path.posix.isAbsolute(f.path) || /[\\\x00-\x1f\x7f:]/.test(f.path)
        || f.path.split("/").some((p) => !p || p === "." || p === ".." || EXCLUDED.has(p) || (p.startsWith(".") && p !== ".gitignore"))
        || genNative(f.path) || Object.hasOwn(inv, f.path) || !isHex64(f.sha256)
        || typeof f.content !== "string" || f.content.length > 23 * 1024 * 1024
        || typeof f.executable !== "boolean") err("customization_source_invalid", "源码归档包含无效路径或内容。");
      const bytes = Buffer.from(f.content, "base64");
      if ((total += bytes.length) > MAX_SRC || bytes.length > 16 * 1024 * 1024
        || bytes.toString("base64") !== f.content || sha256(bytes) !== f.sha256) {
        err("customization_source_limit", "源码归档内容超限或摘要不一致。");
      }
      const target = path.join(destination, f.path);
      await mkdirPrivate(path.dirname(target));
      await fsp.writeFile(target, bytes, { mode: f.executable ? 0o700 : 0o600, flag: "wx" });
      inv[f.path] = f.sha256;
    }
    if (customizationTreeHash(inv) !== raw.treeHash) err("source_version_changed", "源码归档文件清单不一致。");
  } else if (source.directory && !commitOverride) {
    const orig = await fsp.realpath(source.directory);
    if (isContained(orig, destination)) err("source_workspace_overlap", "候选目录不能位于源码项目内部。");
    if (fs.existsSync(path.join(orig, ".git"))) {
      const head = (await customizationCommand("git", ["-C", orig, "rev-parse", "HEAD"], { cwd: workRoot, workRoot, signal, timeoutMs: 10_000 })).output.trim();
      if (sourceCommit && sourceCommit !== head) err("source_version_changed", "本机源码基线已变化，请重新准备。");
      sourceCommit = head;
    }
    const files = await collectSource(orig);
    if (source.treeHash && source.treeHash !== customizationTreeHash(files)) err("source_version_changed", "本机源码与运行版本的源码摘要不一致。");
    for (const rel of Object.keys(files)) {
      const target = path.join(destination, rel);
      await mkdirPrivate(path.dirname(target));
      await fsp.copyFile(path.join(orig, rel), target, fs.constants.COPYFILE_FICLONE);
    }
  } else {
    if (!sourceCommit) err("customization_source_unavailable", "尚未配置匹配的源码版本。");
    const repo = source.directory ?? (source.repositoryUrl
      ? parseUrlNoAuth(source.repositoryUrl, () => err("invalid_source_repository", "源码仓库必须使用已配置的不含凭据的 HTTPS 地址。"), { httpsOnly: true, allowPort: false }).href
      : undefined);
    if (!repo) err("customization_source_unavailable", "尚未配置匹配的源码来源。");
    const empty = controlDir(controlDir(workRoot, ".home"), "empty-hooks");
    const cfg = ["-c", `core.hooksPath=${empty}`, "-c", `init.templateDir=${empty}`, "-c", `protocol.file.allow=${source.directory ? "always" : "never"}`];
    await customizationCommand("git", [...cfg, "clone", "--no-checkout", "--no-hardlinks", "--no-recurse-submodules", "--", repo, destination], { cwd: workRoot, workRoot, signal });
    await customizationCommand("git", [...cfg, "-C", destination, "checkout", "--detach", sourceCommit, "--"], { cwd: workRoot, workRoot, signal });
    await fsp.rm(path.join(destination, ".git"), { recursive: true });
    const sanitize = async (folder: string, prefix = "") => {
      for (const e of await fsp.readdir(folder, { withFileTypes: true })) {
        const file = path.join(folder, e.name), rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (isExcluded(e.name, rel, prefix, false) || (!prefix && e.name === "docs")) { await rmSafe(file); continue; }
        if (e.isSymbolicLink() || (!e.isDirectory() && !e.isFile())) err("source_link_unsupported", "源码包含不受支持的链接或文件。");
        if (e.isDirectory()) await sanitize(file, rel);
      }
    };
    await sanitize(destination);
    if (!Object.keys(await collectSource(destination)).length) err("customization_source_empty", "源码为空。");
  }
  const files = await collectSource(destination), scripts: Record<string, unknown> = {};
  for (const rel of Object.keys(files).filter((f) => /(?:^|\/)package\.json$/.test(f))) {
    const m: unknown = JSON.parse(await fsp.readFile(path.join(destination, rel), "utf8"));
    if (isRecord(m)) scripts[rel] = m.scripts ?? null;
  }
  const sourceTreeHash = customizationTreeHash(files);
  if (!commitOverride && source.treeHash && source.treeHash !== sourceTreeHash) err("source_version_changed", "源码副本与受信基线摘要不一致。");
  return compact({ sourceCommit: sourceCommit || undefined, sourceTreeHash, files, scripts });
}

export async function customizationChanges(
  sourceRoot: string, originalRoot: string, snapshot: CustomizationSourceSnapshot,
): Promise<CustomizationFileChange[]> {
  const current = await collectSource(sourceRoot), changes: CustomizationFileChange[] = [];
  for (const rel of [...new Set([...Object.keys(snapshot.files), ...Object.keys(current)])].sort()) {
    if (snapshot.files[rel] === current[rel]) continue;
    customizationEditablePath(rel);
    const before = snapshot.files[rel] ? await fsp.readFile(path.join(originalRoot, rel), "utf8") : null;
    const after = current[rel] ? await fsp.readFile(path.join(sourceRoot, rel), "utf8") : null;
    if ((before?.length ?? 0) > MAX_FILE || (after?.length ?? 0) > MAX_FILE || before?.includes("\0") || after?.includes("\0")) {
      err("customization_binary_change", "此入口只接受受限大小的文本源码变更。");
    }
    assertCustomizationDataCompatibility(rel, before, after);
    changes.push({ path: rel, before, after });
  }
  return changes;
}

function findExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir, process.platform === "win32" ? `${name}.cmd` : name);
    try { fs.accessSync(file, fs.constants.X_OK); return fs.realpathSync(file); }
    catch (e) { if (!isErrCode(e, "ENOENT", "EACCES", "ENOTDIR")) throw e; }
  }
  err("customization_toolchain_unavailable", "当前尚未准备源码构建工具，已保留修改，原版本可继续使用。");
}

function packagedPnpmEntry(trustedRoot: string): string | undefined {
  const root = fs.realpathSync(trustedRoot), hubEntry = hubEntryOf(root);
  if (!isContained(root, hubEntry)) err("customization_toolchain_unavailable", "安装包内的构建工具依赖不完整。");
  const req = createRequire(hubEntry);
  let meta: string;
  try {
    try { meta = req.resolve("pnpm/package.json"); }
    catch (e) { if (!isErrCode(e, "ERR_PACKAGE_PATH_NOT_EXPORTED")) throw e; meta = req.resolve("pnpm"); }
  } catch (e) { if (isErrCode(e, "MODULE_NOT_FOUND")) return undefined; throw e; }
  meta = fs.realpathSync(meta);
  const st = fs.lstatSync(meta), pkgRoot = path.dirname(meta);
  if (path.basename(meta) !== "package.json" || !isContained(root, pkgRoot) || !st.isFile() || st.size > 64 * 1024) {
    err("customization_toolchain_unavailable", "安装包内的 pnpm 元信息无效。");
  }
  const val = JSON.parse(fs.readFileSync(meta, "utf8")) as { name?: unknown; bin?: unknown };
  const bin = typeof val.bin === "string" ? val.bin : isRecord(val.bin) ? val.bin.pnpm : undefined;
  if (val.name !== "pnpm" || typeof bin !== "string" || !bin || path.isAbsolute(bin) || bin.includes("\\") || bin.split("/").includes("..")) {
    err("customization_toolchain_unavailable", "安装包内的 pnpm 入口无效。");
  }
  const entry = fs.realpathSync(path.join(pkgRoot, bin));
  if (!isContained(root, entry) || !isContained(pkgRoot, entry) || !fs.lstatSync(entry).isFile() || !/\.(?:mjs|cjs|js)$/.test(entry)) {
    err("customization_toolchain_unavailable", "安装包内的 pnpm 入口超出受信工具链。");
  }
  return entry;
}

function pnpmToolchain(executable: string) {
  const script = fs.readFileSync(executable, "utf8");
  let entry = executable;
  if (!/\.(?:cjs|mjs|js)$/.test(entry) && !/^#![^\n]*\bnode\b/.test(script)) {
    const m = /(?:\$\{SCRIPT_DIR\}|\$\{?basedir\}?)\/([^"'\r\n]+\/pnpm\.(?:mjs|cjs|js))/.exec(script);
    if (!m) err("customization_toolchain_unavailable", "当前 pnpm 启动器未提供可隔离的工具链入口。");
    entry = fs.realpathSync(path.resolve(path.dirname(executable), m[1]!));
  }
  let dir = path.dirname(entry), pkgRoot: string | undefined;
  for (let d = 0; d < 5; d++) {
    const mf = path.join(dir, "package.json");
    if (fs.existsSync(mf)) {
      const raw = JSON.parse(fs.readFileSync(mf, "utf8")) as { name?: unknown };
      if (raw.name === "pnpm") { pkgRoot = dir; break; }
      if (raw.name === "corepack") err("customization_toolchain_unavailable", "请先安装可用的 pnpm 工具链，当前 Corepack 入口尚未解析为固定版本。");
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { entry, readOnlyPaths: [...new Set([path.dirname(executable), pkgRoot ?? path.dirname(entry)])] };
}

function resolveTrustedHubHelper(trustedRoot: string, candidate: string, code: string, msg: string, rejectTs = false): string {
  const root = fs.realpathSync(trustedRoot);
  let resolved: string;
  try { resolved = fs.realpathSync(candidate); } catch { err(code, msg); }
  if (!isContained(root, resolved) || !fs.lstatSync(resolved).isFile() || (rejectTs && resolved.endsWith(".ts"))) err(code, msg);
  return resolved;
}

export function createLocalCustomizationRunner(opts: {
  nodePath: string; dataDir: string; trustedRoot?: string; pnpmPath?: string; timeoutMs?: number; probePath?: string;
}): CustomizationRunner {
  const node = fs.realpathSync(opts.nodePath);
  const run = async (
    req: { workRoot: string; signal?: AbortSignal }, cwd: string, exe: string, args: string[],
    net: "offline" | "localhost" | "install" = "offline", payloadRoot?: string, toolchainPaths: string[] = [],
  ) => {
    if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec")) {
      err("customization_isolation_unavailable", "当前设备尚未提供源码定制验证所需的系统隔离。");
    }
    const root = await customizationPrivateDirectory(req.workRoot), env = customizationEnvironment(root);
    env.npm_config_workspace_concurrency = "2";
    env.PATH = [path.join(root, ".toolchain"), path.dirname(node), path.dirname(exe), env.PATH ?? ""].join(path.delimiter);
    const control = await customizationPrivateDirectory(path.join(
      await customizationPrivateDirectory(path.join(opts.dataDir, "customizations", "executions")), randomUUID(),
    ));
    const identity = { marker: `kulo.customization.${randomBytes(24).toString("hex")}`, negative: `kulo.unowned.${randomBytes(24).toString("hex")}` };
    const cleanupCmd = createMacSandboxCleanupCommand(control, identity.marker, identity.negative);
    await writePrivateFile(path.join(control, "owner.json"), JSON.stringify({ ownerPid: process.pid, workRoot: root, cleanupCommand: cleanupCmd, state: "running" }));
    const roPaths = [...new Set([
      path.dirname(node), path.dirname(exe), opts.trustedRoot, payloadRoot, ...toolchainPaths,
      fs.existsSync("/Library/Developer/CommandLineTools") ? "/Library/Developer/CommandLineTools" : undefined,
    ].filter((v): v is string => Boolean(v)))];
    let profile = buildWorkerSandboxProfile({
      writablePaths: [root], readOnlyPaths: roPaths, executable: node,
      protectedPaths: [...defaultProtectedPaths(), opts.dataDir], workspaceRoot: root, sandboxIdentity: identity,
      ...(payloadRoot ? { managedScratchRoot: payloadRoot } : {}),
      ...(net !== "install" ? { network: { offline: true } } : {}),
    }) + '\n(allow sysctl-read (sysctl-name "kern.hostname"))';
    if (net === "offline") profile += '\n(deny network-bind (local ip))\n(deny network-inbound (local ip))\n(deny network-outbound (remote ip))';
    else if (net === "localhost") profile += '\n(allow network-bind (local ip "localhost:*"))\n(allow network-inbound (local ip "localhost:*"))\n(allow network-outbound (remote ip "localhost:*"))';
    if (payloadRoot) profile += `\n(deny file-write* (subpath ${JSON.stringify(await fsp.realpath(payloadRoot))}))`;
    let cleaned = false;
    const cleanup = async () => {
      try {
        await customizationCommand(cleanupCmd[0]!, cleanupCmd.slice(1), { cwd: root, workRoot: root, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000 });
        cleaned = true;
      } catch {
        await writePrivateFile(path.join(control, "cleanup-pending.json"), JSON.stringify({ ownerPid: process.pid, workRoot: root, state: "cleanup_pending" }));
        err("customization_cleanup_pending", "定制进程清理尚未完成，已保留现场，请稍后修复。");
      }
    };
    try {
      return await customizationCommand("/usr/bin/sandbox-exec", ["-p", profile, exe, ...args], {
        cwd, workRoot: root, env, signal: req.signal, timeoutMs: opts.timeoutMs, cleanup,
      });
    } finally { if (cleaned) await rmSafe(control); }
  };

  return {
    build: async (req) => {
      const workRoot = await customizationPrivateDirectory(req.workRoot);
      if (!req.basePayloadRoot || !req.baseReleaseId || !opts.trustedRoot) err("customization_base_missing", "界面定制需要匹配的已安装基线制品和受信打包程序。");
      const basePayloadRoot = await fsp.realpath(req.basePayloadRoot);
      if (isContained(basePayloadRoot, req.workRoot) || isContained(req.workRoot, basePayloadRoot)) err("customization_base_invalid", "基线运行制品不能与候选目录重叠。");
      const tc = pnpmToolchain(opts.pnpmPath ? fs.realpathSync(opts.pnpmPath) : packagedPnpmEntry(opts.trustedRoot) ?? findExecutable("pnpm"));
      let helperPath: string;
      try { helperPath = path.join(path.dirname(hubEntryOf(opts.trustedRoot)), "customization-payload.js"); }
      catch { err("customization_packager_unavailable", "受信界面打包程序尚未准备。"); }
      const helper = resolveTrustedHubHelper(opts.trustedRoot, helperPath, "customization_packager_unavailable", "界面打包程序不属于稳定安装包。");
      const q = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
      writeControlFile(path.join(controlDir(workRoot, ".toolchain"), "pnpm"), `#!/bin/sh\nexec ${q(node)} ${q(tc.entry)} "$@"\n`, 0o700);
      await run(req, req.sourceRoot, node, [tc.entry, "install", "--frozen-lockfile", "--ignore-scripts", "--store-dir", path.join(req.workRoot, ".store")], "install", undefined, tc.readOnlyPaths);
      for (const cmdArgs of [["typecheck"], ["--filter", "@kulo/protocol", "build"], ["--filter", "@kulo/web", "build"], ["test", ...WEB_TESTS, "--maxWorkers=4"]]) {
        await run(req, req.sourceRoot, node, [tc.entry, ...cmdArgs], "offline", undefined, tc.readOnlyPaths);
      }
      const script = `const m=await import(${JSON.stringify(pathToFileURL(helper).href)});await m.prepareWebCustomizationPayload(${JSON.stringify(req.outputRoot)},${JSON.stringify({ workRoot, sourceRoot: req.sourceRoot, basePayloadRoot, baseReleaseId: req.baseReleaseId })});`;
      await run(req, req.sourceRoot, node, ["--input-type=module", "-e", script], "offline", basePayloadRoot, tc.readOnlyPaths);
      return { checks: ["typecheck", "build", "build:web", "runtime:base-reused", "test", "candidate-test-plan:web-v1", "frontend-regression", "host-native:not-rerun"] };
    },
    probe: async (req) => {
      if (!opts.trustedRoot) err("customization_probe_unavailable", "受信运行验证程序尚未配置。");
      let expected: string;
      try { expected = opts.probePath ?? path.join(path.dirname(hubEntryOf(opts.trustedRoot)), "customization-probe.js"); }
      catch { err("customization_probe_unavailable", "受信运行验证程序尚未构建。"); }
      const exeProbe = resolveTrustedHubHelper(opts.trustedRoot, expected, "customization_probe_unavailable", "受信运行验证程序尚未构建。", true);
      const verifyRoot = controlDir(await customizationPrivateDirectory(req.workRoot), "probe-data");
      await run(req, req.workRoot, node, [exeProbe, req.payloadRoot, req.runtimeEntry, req.webDir, verifyRoot], "localhost", req.payloadRoot);
      return { checks: ["isolated-runtime-start", "http-ui-assets", "settings-contract"] };
    },
  };
}
