import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { StagedWorkspaceApplyResult, StagedWorkspaceDiffDetail } from "@kulo/protocol";
import { isWithinCanonicalDir, safeChmodSync } from "./platform-fs.js";
import { resolveCrossPlatformSpawn } from "./platform-process.js";

export interface ManifestEntry {
  sha256: string; size: number; mode: number; binary: boolean; symlinkTarget?: string;
  kind?: "file" | "dir" | "symlink"; mtimeMs?: number; mtimeNs?: string; ino?: number; manifestVersion?: number;
}
export type WorkspaceManifest = Record<string, ManifestEntry>;
export interface CloneStagedWorkspaceOptions {
  onWarning?: (message: string) => void; maxNonCowBytes?: number; maxNonCowFiles?: number; forceNonCow?: boolean;
}

export const SAFE_HOST_GIT_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"] as const;
export const STAGED_NON_COW_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const STAGED_NON_COW_MAX_FILES = 50_000;
export const safeHostGitEnv = (base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  ({ ...base, GIT_CONFIG_NOSYSTEM: "1" });

const VER = 2;
const HARD_IGNORED = new Set([".git", ".kulo-env", "node_modules", ".DS_Store"]);
const CACHE_DIRS = new Set("dist coverage target .next .nuxt .turbo .parcel-cache .vite .pytest_cache .mypy_cache .ruff_cache __pycache__ .venv".split(" "));
const CACHE_SUFFIXES = [".tsbuildinfo", ".pyc", ".pyo"];
const LIFECYCLE_KEYS = new Set("preinstall install postinstall prepare prepublish prepublishOnly prepack postpack preuninstall uninstall postuninstall preversion version postversion".split(" "));
const AUTO_EXEC_RE = /(?:^|\/)(?:\.husky|\.vscode|\.github\/workflows)(?:\/|$)|(?:^|\/)(?:\.envrc|agents(?:\.override)?\.md|claude\.md)$/i;
const FICLONE_UNSUPPORTED = new Set(["ENOTSUP", "EXDEV", "EOPNOTSUPP", "EINVAL", "ENOSYS"]);
const HASH_CHUNK = 64 * 1024;
const MAX_DIFF_FILE = 512 * 1024;

export class StagedWorkspaceConflictError extends Error {
  readonly code = "staged_workspace_conflict";
  readonly name = "StagedWorkspaceConflictError";
  constructor(readonly conflictFiles: string[]) {
    super(`目标目录在任务执行期间被其他操作修改，存在冲突文件：${conflictFiles.join(", ")}`);
  }
}
export class StagedWorkspaceOversizedError extends Error {
  readonly code = "staged_workspace_oversized";
  readonly name = "StagedWorkspaceOversizedError";
  constructor(readonly details: { totalBytes: number; totalFiles: number; maxBytes: number; maxFiles: number }) {
    super(`当前文件系统不支持写时复制克隆，且工作目录中除构建缓存外的文件总量过大（约 ${Math.round(details.totalBytes / 1048576)} MiB / ${details.totalFiles} 个文件，上限 ${Math.round(details.maxBytes / 1048576)} MiB / ${details.maxFiles} 个文件）。`);
  }
}

const statCaches = new Map<string, WorkspaceManifest>();
const cacheKey = (dir: string) => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };
function touchStatCache(dir: string, next?: WorkspaceManifest): WorkspaceManifest | undefined {
  const key = cacheKey(dir), entry = next ?? statCaches.get(key);
  if (!entry) return undefined;
  statCaches.delete(key);
  statCaches.set(key, entry);
  if (statCaches.size > 64) statCaches.delete(statCaches.keys().next().value!);
  return entry;
}
const evictStatCache = (dir: string) => { statCaches.delete(cacheKey(dir)); statCaches.delete(path.resolve(dir)); };
const toPosix = (rel: string) => rel.split(path.sep).join("/");
function parentDirSet(manifest: WorkspaceManifest): Set<string> {
  const parents = new Set<string>();
  for (const key of Object.keys(manifest)) {
    for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) parents.add(key.slice(0, i));
  }
  return parents;
}
function lifecycleScripts(filePath?: string): Record<string, string> | null {
  if (!filePath || !fs.existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as { scripts?: unknown } | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (!raw.scripts || typeof raw.scripts !== "object" || Array.isArray(raw.scripts)) return {};
    return Object.fromEntries(Object.entries(raw.scripts as Record<string, unknown>).filter(([k, v]) => LIFECYCLE_KEYS.has(k) && typeof v === "string")) as Record<string, string>;
  } catch { return null; }
}
function isAutoExecSensitive(rel: string, beforePath?: string, afterPath?: string): boolean {
  if (AUTO_EXEC_RE.test(rel)) return true;
  if (rel !== "package.json" && !rel.endsWith("/package.json")) return false;
  const before = lifecycleScripts(beforePath) ?? {}, after = lifecycleScripts(afterPath);
  return !after || [...new Set([...Object.keys(before), ...Object.keys(after)])].some((k) => before[k] !== after[k]);
}

interface GitignoreRule { baseDir: string; negated: boolean; dirOnly: boolean; regex: RegExp; }

function parseGitignore(filePath: string, baseDir: string): GitignoreRule[] {
  let raw = "";
  try { const st = fs.lstatSync(filePath); if (!st.isFile() || st.size > MAX_DIFF_FILE) return []; raw = fs.readFileSync(filePath, "utf8"); }
  catch { return []; }
  const rules: GitignoreRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated || line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    line = line.replace(/\/+$/, "");
    const anchored = line.includes("/");
    line = line.replace(/^\//, "");
    if (!line) continue;
    const pat = line.replace(/\*\*\/|\*\*|\*|\?|\[[^\]]+\]|[.*+?^${}()|[\]\\]/g, (t) =>
      t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : t === "*" ? "[^/]*" : t === "?" ? "[^/]"
        : t.startsWith("[") && t.length > 2 ? `[${t.slice(1, -1).replace(/^!/, "^")}]` : `\\${t}`);
    rules.push({ baseDir, negated, dirOnly, regex: new RegExp(anchored ? `^${pat}(?:/.*)?$` : `(?:^|/)${pat}(?:/.*)?$`) });
  }
  return rules;
}

function shouldIgnore(
  rel: string, name: string, isDir: boolean, rules: readonly GitignoreRule[],
  baseline?: WorkspaceManifest, extraIgnored?: readonly string[],
): boolean {
  if (HARD_IGNORED.has(name) || extraIgnored?.some((p) => rel === p || rel.startsWith(`${p}/`))) return true;
  if (baseline && Object.hasOwn(baseline, rel)) return false;
  let matched: boolean | undefined;
  for (const r of rules) {
    if (r.baseDir && !rel.startsWith(`${r.baseDir}/`)) continue;
    const cand = r.baseDir ? rel.slice(r.baseDir.length + 1) : rel;
    const target = r.dirOnly && !isDir ? (cand.includes("/") ? cand.slice(0, cand.lastIndexOf("/")) : "") : cand;
    if (target && r.regex.test(target)) matched = !r.negated;
  }
  return matched ?? (isDir ? CACHE_DIRS.has(name) : CACHE_SUFFIXES.some((s) => name.endsWith(s)));
}

function assertSafeRel(rel: string): string {
  if (!rel || rel.startsWith("/") || rel.includes("\0")) throw new Error(`Invalid relative workspace path: ${rel}`);
  const segs = rel.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || HARD_IGNORED.has(s))) throw new Error(`Disallowed relative workspace path: ${rel}`);
  return segs.join(path.sep);
}
function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) end--;
  return buf.subarray(0, end).toString("utf8");
}
function assertNoSymlinkEscape(rootDir: string, rel: string, allowTargetLink = false): string {
  const segs = rel.split("/");
  let cur = rootDir;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]!);
    if (fs.existsSync(cur) && (fs.lstatSync(cur).isSymbolicLink() || !fs.lstatSync(cur).isDirectory())) {
      throw new Error(`Refusing to traverse symbolic link or non-directory when applying staged path: ${rel}`);
    }
  }
  const target = path.join(rootDir, ...segs);
  if (!allowTargetLink && fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symbolic link in the original directory: ${rel}`);
  }
  return target;
}
function assertLinkWithin(root: string, linkPath: string, rawLink: string, rel: string, label: string, checkTarget = false): void {
  const lex = path.resolve(fs.realpathSync(path.dirname(linkPath)), rawLink);
  if (!isWithinCanonicalDir(lex, root) || (checkTarget && fs.existsSync(linkPath) && !isWithinCanonicalDir(fs.realpathSync(linkPath), root))) {
    throw new Error(`Refusing symbolic link escaping ${label}: ${rel}`);
  }
}

function inspectFile(filePath: string, stat: fs.BigIntStats, cached?: ManifestEntry, nowMs = Date.now(), buf?: Buffer): ManifestEntry {
  const mode = Number(stat.mode) & 0o777, size = Number(stat.size), mtimeMs = Number(stat.mtimeMs);
  const mtimeNs = stat.mtimeNs.toString(), ino = Number(stat.ino);
  if (cached?.manifestVersion === VER && cached.kind === "file" && cached.symlinkTarget === undefined &&
      cached.size === size && cached.mtimeNs === mtimeNs && cached.ino === ino && ino !== 0 && nowMs - mtimeMs > 2000) {
    return { ...cached, mode, mtimeMs };
  }
  const hash = createHash("sha256"), chunkBuf = buf ?? Buffer.allocUnsafe(HASH_CHUNK);
  let binary = false, checked = false;
  const fd = fs.openSync(filePath, "r");
  try {
    for (let n = 0; (n = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0; ) {
      const chunk = chunkBuf.subarray(0, n);
      if (!checked) { checked = true; binary = chunk.subarray(0, Math.min(n, 8192)).includes(0); }
      hash.update(chunk);
    }
  } finally { fs.closeSync(fd); }
  return { sha256: hash.digest("hex"), size, mode, binary, kind: "file", mtimeMs, mtimeNs, ino, manifestVersion: VER };
}

const inspectSymlink = (rawLink: string): ManifestEntry => ({
  sha256: createHash("sha256").update(`symlink:${rawLink}`).digest("hex"),
  size: Buffer.byteLength(rawLink, "utf8"), mode: 0o777, binary: false, symlinkTarget: rawLink, kind: "symlink", manifestVersion: VER,
});
const inspectEmptyDir = (mode: number): ManifestEntry =>
  ({ sha256: "dir:empty", size: 0, mode: mode & 0o777, binary: false, kind: "dir", manifestVersion: VER });

function walkWorkspace(
  rootDir: string,
  { baseline, extraIgnored, tolerateErrors }: { baseline?: WorkspaceManifest; extraIgnored?: readonly string[]; tolerateErrors?: boolean },
  onEntry: (rel: string, fullPath: string, stat: fs.BigIntStats, childCount?: number) => void,
): void {
  const walk = (dir: string, relDir: string, inherited: readonly GitignoreRule[]): number => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { if (tolerateErrors) return 0; throw err; }
    const local = entries.some((e) => e.name === ".gitignore") ? parseGitignore(path.join(dir, ".gitignore"), relDir) : [];
    const rules = local.length ? [...inherited, ...local] : inherited;
    let kept = 0;
    for (const entry of entries) {
      if (HARD_IGNORED.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const ignore = (isDir: boolean) => shouldIgnore(rel, entry.name, isDir, rules, baseline, extraIgnored);
      const known = entry.isDirectory() || entry.isFile() || entry.isSymbolicLink();
      if (known && ignore(entry.isDirectory())) continue;
      const fullPath = path.join(dir, entry.name);
      let stat: fs.BigIntStats;
      try { stat = fs.lstatSync(fullPath, { bigint: true }); }
      catch (err) { if (tolerateErrors) continue; throw err; }
      if (!known && ignore(stat.isDirectory())) continue;
      if (stat.isDirectory()) { kept += 1; onEntry(rel, fullPath, stat, walk(fullPath, rel, rules)); }
      else if (stat.isFile() || stat.isSymbolicLink()) { kept += 1; onEntry(rel, fullPath, stat); }
    }
    return kept;
  };
  walk(rootDir, "", parseGitignore(path.join(rootDir, ".git", "info", "exclude"), ""));
}

export function scanWorkspaceManifest(
  rootDir: string,
  options?: { rejectExternalSymlinks?: boolean; baseline?: WorkspaceManifest; statCache?: WorkspaceManifest; extraIgnoredPaths?: readonly string[] },
): WorkspaceManifest {
  const manifest: WorkspaceManifest = {};
  if (!fs.existsSync(rootDir)) return manifest;
  const { rejectExternalSymlinks, baseline, statCache, extraIgnoredPaths } = options ?? {};
  const canonicalRoot = fs.realpathSync(rootDir), nowMs = Date.now(), sharedBuf = Buffer.allocUnsafe(HASH_CHUNK);
  const extraIgnored = extraIgnoredPaths?.flatMap((cand) => {
    try {
      const res = fs.existsSync(cand) ? fs.realpathSync(cand) : path.resolve(cand);
      const rel = isWithinCanonicalDir(res, canonicalRoot) ? toPosix(path.relative(canonicalRoot, res)) : "";
      return rel && rel !== "." ? [rel] : [];
    } catch { return []; }
  });
  walkWorkspace(rootDir, { baseline, extraIgnored }, (rel, fullPath, stat, childCount) => {
    if (stat.isSymbolicLink()) {
      const rawLink = fs.readlinkSync(fullPath);
      if (rejectExternalSymlinks && baseline?.[rel]?.symlinkTarget !== rawLink) {
        assertLinkWithin(canonicalRoot, fullPath, rawLink, rel, "staged workspace", true);
      }
      manifest[rel] = inspectSymlink(rawLink);
    } else if (stat.isDirectory()) {
      if (childCount === 0) manifest[rel] = inspectEmptyDir(Number(stat.mode));
    } else manifest[rel] = inspectFile(fullPath, stat, statCache?.[rel], nowMs, sharedBuf);
  });
  return manifest;
}

export function preflightNonCowWorkspace(sourceDir: string, options?: { maxBytes?: number; maxFiles?: number }): { totalBytes: number; totalFiles: number } {
  const maxBytes = options?.maxBytes ?? STAGED_NON_COW_MAX_BYTES, maxFiles = options?.maxFiles ?? STAGED_NON_COW_MAX_FILES;
  let totalBytes = 0, totalFiles = 0;
  walkWorkspace(sourceDir, { tolerateErrors: true }, (_rel, _full, stat) => {
    if (stat.isDirectory()) return;
    totalFiles += 1;
    totalBytes += stat.isFile() ? Number(stat.size) : 0;
    if (totalFiles > maxFiles || totalBytes > maxBytes) throw new StagedWorkspaceOversizedError({ totalBytes, totalFiles, maxBytes, maxFiles });
  });
  return { totalBytes, totalFiles };
}

function tryOfflinePnpmInstall(sourceDir: string, stagedDir: string, onWarning?: (msg: string) => void): void {
  if (!fs.existsSync(path.join(stagedDir, "pnpm-lock.yaml")) || !fs.existsSync(path.join(sourceDir, "node_modules"))) return;
  const run = (args: string[], timeout: number) => {
    const spec = resolveCrossPlatformSpawn(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args);
    return spawnSync(spec.command, spec.args, { cwd: stagedDir, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
  };
  const store = run(["store", "path"], 10_000);
  if (store.status !== 0 || !store.stdout.trim() || !fs.existsSync(store.stdout.trim())) {
    return onWarning?.("Staged workspace excluded node_modules on non-CoW platform and no local pnpm store was found; dependencies may need to be installed if tests require them.");
  }
  const res = run(["install", "--offline", "--frozen-lockfile", "--ignore-scripts"], 60_000);
  if (res.status !== 0) onWarning?.(`Offline pnpm install in staged workspace failed (exit ${res.status ?? "unknown"}); proceeding without node_modules.`);
}

export function cloneStagedWorkspace(
  sourceDir: string, stagedDir: string, { onWarning, maxNonCowBytes, maxNonCowFiles, forceNonCow }: CloneStagedWorkspaceOptions = {},
): WorkspaceManifest {
  const baseline = scanWorkspaceManifest(sourceDir);
  evictStatCache(stagedDir);
  fs.rmSync(stagedDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(stagedDir), { recursive: true, mode: 0o700 });
  const rootRules = [...parseGitignore(path.join(sourceDir, ".git", "info", "exclude"), ""), ...parseGitignore(path.join(sourceDir, ".gitignore"), "")];
  const resolvedSource = path.resolve(sourceDir);
  const copy = (cow: boolean) => fs.cpSync(sourceDir, stagedDir, {
    recursive: true, verbatimSymlinks: true, ...(cow ? { mode: fs.constants.COPYFILE_FICLONE } : {}),
    filter: (src: string) => {
      const res = path.resolve(src);
      if (!isWithinCanonicalDir(res, resolvedSource)) return false;
      const relRaw = path.relative(resolvedSource, res);
      if (!relRaw) return true;
      const rel = toPosix(relRaw), name = path.basename(res);
      if (name === ".kulo-env") return false;
      if (name === ".git" || rel.startsWith(".git/") || cow) return true;
      let isDir = false;
      try { isDir = fs.lstatSync(res).isDirectory(); } catch { /* ignore */ }
      return !shouldIgnore(rel, name, isDir, rootRules, baseline);
    },
  });
  if (!forceNonCow && (process.platform === "darwin" || process.platform === "linux")) {
    try { copy(true); return baseline; }
    catch (err) {
      if (!FICLONE_UNSUPPORTED.has((err as NodeJS.ErrnoException | undefined)?.code ?? "")) throw err;
      fs.rmSync(stagedDir, { recursive: true, force: true });
    }
  }
  preflightNonCowWorkspace(sourceDir, { maxBytes: maxNonCowBytes, maxFiles: maxNonCowFiles });
  copy(false);
  tryOfflinePnpmInstall(sourceDir, stagedDir, onWarning);
  return baseline;
}

const hasExecBitDiff = (a?: ManifestEntry, b?: ManifestEntry) =>
  process.platform !== "win32" && Boolean(a && b && a.kind !== "dir" && b.kind !== "dir" &&
    a.symlinkTarget === undefined && b.symlinkTarget === undefined && (a.mode & 0o111) !== (b.mode & 0o111));
const entriesEqual = (a?: ManifestEntry, b?: ManifestEntry) =>
  (!a && !b) || Boolean(a && b && a.sha256 === b.sha256 && !hasExecBitDiff(a, b));
const octalMode = (mode: number) => `100${(mode & 0o777).toString(8).padStart(3, "0")}`;
const readLines = (p?: string) => (p && fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n") : []);
const sliceLines = (lines: readonly string[], pfx: string, limit: number, label = "lines") => [
  ...lines.slice(0, limit).map((l) => `${pfx}${l}`),
  ...(lines.length > limit ? [`${pfx}... (${lines.length - limit} more ${label})`] : []),
];

function renderUnifiedFileDiff(
  rel: string, beforePath?: string, afterPath?: string,
  bMeta?: ManifestEntry, aMeta?: ManifestEntry, opts?: { isConflict?: boolean; modeChanged?: boolean },
): string {
  const conflict = opts?.isConflict ? "[Source file modified concurrently since task baseline; diff shown against current live file]\n" : "";
  const pfx = `diff --staged a/${rel} b/${rel}\n`, head = `${pfx}${conflict}`, action = !bMeta ? "added" : !aMeta ? "deleted" : "modified";
  if (bMeta?.kind === "dir" || aMeta?.kind === "dir") return `${head}[${action} empty directory]\n`;
  if (bMeta?.symlinkTarget !== undefined || aMeta?.symlinkTarget !== undefined) {
    return `${head}[${action} symlink: ${bMeta?.symlinkTarget ?? "(none)"} -> ${aMeta?.symlinkTarget ?? "(none)"}]\n`;
  }
  const modeLines = opts?.modeChanged && bMeta && aMeta ? [`old mode ${octalMode(bMeta.mode)}`, `new mode ${octalMode(aMeta.mode)}`] : [];
  if (bMeta && aMeta && bMeta.sha256 === aMeta.sha256 && opts?.modeChanged && !opts?.isConflict) return `${pfx}${modeLines.join("\n")}\n`;
  if (bMeta?.binary || aMeta?.binary || (bMeta?.size ?? 0) > MAX_DIFF_FILE || (aMeta?.size ?? 0) > MAX_DIFF_FILE) {
    return `${head}${modeLines.length ? `${modeLines.join("\n")}\n` : ""}[${action} binary or large file: ${bMeta?.size ?? 0}B -> ${aMeta?.size ?? 0}B]\n`;
  }
  const before = readLines(beforePath), after = readLines(afterPath);
  const hdr = [...(conflict ? [conflict.trimEnd()] : []), ...modeLines, `--- ${bMeta ? `a/${rel}` : "/dev/null"}`, `+++ ${aMeta ? `b/${rel}` : "/dev/null"}`];
  if (!bMeta) return [...hdr, `@@ -0,0 +1,${after.length} @@`, ...sliceLines(after, "+", 120), ""].join("\n");
  if (!aMeta) return [...hdr, `@@ -1,${before.length} +0,0 @@`, ...sliceLines(before, "-", 80), ""].join("\n");
  let pre = 0, suf = 0;
  const minLen = Math.min(before.length, after.length);
  while (pre < minLen && before[pre] === after[pre]) pre++;
  while (suf < minLen - pre && before[before.length - 1 - suf] === after[after.length - 1 - suf]) suf++;
  const ctx = Math.max(0, pre - 3), bEnd = Math.min(before.length, before.length - suf + 3), aEnd = Math.min(after.length, after.length - suf + 3);
  return [
    ...hdr, `@@ -${ctx + 1},${Math.max(0, bEnd - ctx)} +${ctx + 1},${Math.max(0, aEnd - ctx)} @@`,
    ...before.slice(ctx, pre).map((l) => ` ${l}`),
    ...sliceLines(before.slice(pre, before.length - suf), "-", 120, "removed lines"),
    ...sliceLines(after.slice(pre, after.length - suf), "+", 120, "added lines"),
    ...before.slice(before.length - suf, bEnd).map((l) => ` ${l}`), "",
  ].join("\n");
}

export function computeStagedDiff({ sourceDir, stagedDir, baseline, filePath, maxPreviewBytes = 24 * 1024, extraIgnoredPaths }: {
  sourceDir: string; stagedDir: string; baseline: WorkspaceManifest;
  filePath?: string; maxPreviewBytes?: number; extraIgnoredPaths?: readonly string[];
}): StagedWorkspaceDiffDetail {
  const staged = scanWorkspaceManifest(stagedDir, { rejectExternalSymlinks: true, baseline, statCache: touchStatCache(stagedDir), extraIgnoredPaths });
  touchStatCache(stagedDir, staged);
  const source = scanWorkspaceManifest(sourceDir, { baseline, statCache: baseline, extraIgnoredPaths });
  const baseKeys = Object.keys(baseline);
  const hasV2 = !baseKeys.length || Object.values(baseline).some((e) => e.manifestVersion === VER);
  const parents = new Map<WorkspaceManifest, Set<string>>();
  const hasParent = (m: WorkspaceManifest, rel: string) => (parents.get(m) ?? parents.set(m, parentDirSet(m)).get(m)!).has(rel);
  const optJoin = (m: ManifestEntry | undefined, dir: string, safeRel: string) => (m ? path.join(dir, safeRel) : undefined);
  const added: string[] = [], modified: string[] = [], deleted: string[] = [];
  const emptyDirsAdded: string[] = [], emptyDirsDeleted: string[] = [], modeChanged: string[] = [], conflictFiles: string[] = [];
  const sensitiveSet = new Set<string>(), autoExecSet = new Set<string>();
  for (const rel of [...new Set([...baseKeys, ...Object.keys(staged)])].sort()) {
    const base = baseline[rel], next = staged[rel];
    if (base?.kind === "dir" || next?.kind === "dir") {
      if (!hasV2) continue;
      if (!base && next?.kind === "dir" && !hasParent(baseline, rel)) {
        emptyDirsAdded.push(rel);
        if (source[rel] && source[rel].kind !== "dir") conflictFiles.push(rel);
      } else if (base?.kind === "dir" && !next) {
        const safeRel = assertSafeRel(rel);
        if (!fs.existsSync(path.join(stagedDir, safeRel)) && !hasParent(staged, rel)) {
          emptyDirsDeleted.push(rel);
          if (fs.existsSync(path.join(sourceDir, safeRel)) && hasParent(source, rel)) conflictFiles.push(rel);
        }
      }
      continue;
    }
    const execChanged = hasExecBitDiff(base, next);
    if (!base && next) {
      added.push(rel);
      if (process.platform !== "win32" && next.symlinkTarget === undefined && (next.mode & 0o111) !== 0) sensitiveSet.add(rel);
    } else if (base && !next) deleted.push(rel);
    else if (base && next && (base.sha256 !== next.sha256 || execChanged)) {
      modified.push(rel);
      if (execChanged) { modeChanged.push(rel); sensitiveSet.add(rel); }
    } else continue;
    if (base?.symlinkTarget !== undefined || next?.symlinkTarget !== undefined) sensitiveSet.add(rel);
    const safeRel = assertSafeRel(rel);
    if (isAutoExecSensitive(rel, optJoin(base, sourceDir, safeRel), optJoin(next, stagedDir, safeRel))) {
      sensitiveSet.add(rel); autoExecSet.add(rel);
    }
    if (!entriesEqual(base, source[rel]) && !entriesEqual(next, source[rel])) conflictFiles.push(rel);
  }
  const conflictSet = new Set(conflictFiles), modeSet = new Set(modeChanged);
  const changed = [...added, ...modified, ...deleted, ...emptyDirsAdded, ...emptyDirsDeleted].sort();
  const filteredPath = filePath?.trim() ? toPosix(filePath.trim()).replace(/^\/+/, "") : undefined;
  const targets = filteredPath ? changed.filter((p) => p === filteredPath || p.startsWith(`${filteredPath}/`)) : changed;
  let diff = "", used = 0, truncated = false;
  for (const rel of targets) {
    const safeRel = assertSafeRel(rel), isConflict = conflictSet.has(rel);
    const bMeta = isConflict ? source[rel] : baseline[rel], aMeta = staged[rel];
    const chunk = renderUnifiedFileDiff(rel, optJoin(bMeta, sourceDir, safeRel), optJoin(aMeta, stagedDir, safeRel), bMeta, aMeta, { isConflict, modeChanged: modeSet.has(rel) });
    const bytes = Buffer.byteLength(chunk, "utf8");
    if (used + bytes > maxPreviewBytes) { if (maxPreviewBytes - used > 64) diff += truncateUtf8(chunk, maxPreviewBytes - used); truncated = true; break; }
    diff += chunk; used += bytes;
  }
  const sensitivePaths = [...sensitiveSet].sort(), autoExecPaths = [...autoExecSet].sort();
  // The preview may be truncated, text-redacted or filtered. Bind approval
  // to all changed entries on both sides, including mode and symlink changes.
  const digest = createHash("sha256");
  for (const rel of changed) {
    digest.update(JSON.stringify([rel, ...[baseline[rel], source[rel], staged[rel]].map(
      e => e && [e.kind, e.sha256, e.mode, e.symlinkTarget],
    )]));
  }
  return {
    digest: digest.digest("hex"), hasChanges: changed.length > 0, added, modified, deleted, conflictFiles,
    ...(emptyDirsAdded.length ? { emptyDirsAdded } : {}), ...(emptyDirsDeleted.length ? { emptyDirsDeleted } : {}),
    ...(modeChanged.length ? { modeChanged } : {}), ...(sensitivePaths.length ? { sensitivePaths } : {}),
    ...(autoExecPaths.length ? { autoExecPaths } : {}),
    unifiedPreview: truncateUtf8(diff, 24 * 1024), truncated, diff, ...(filteredPath ? { filteredPath } : {}),
  };
}

export function applyStagedChanges({ sourceDir, stagedDir, baseline, paths, allowConflicts, expectedDigest }: {
  expectedDigest?: string;
  sourceDir: string; stagedDir: string; baseline: WorkspaceManifest; paths?: string[]; allowConflicts?: boolean;
}): StagedWorkspaceApplyResult {
  const detail = computeStagedDiff({ sourceDir, stagedDir, baseline, maxPreviewBytes: 4096 });
  if (expectedDigest !== undefined && expectedDigest !== detail.digest) throw new Error("暂存内容或原目录已变化，请重新查看差异后确认。");
  const filterSet = paths?.length
    ? new Set(paths.map((p) => { const c = toPosix(p.trim()).replace(/^\/+/, ""); assertSafeRel(c); return c; }))
    : undefined;
  const pick = (items?: readonly string[]) => (items ?? []).filter((f) => !filterSet || filterSet.has(f));
  const selectedConflicts = pick(detail.conflictFiles);
  if (selectedConflicts.length && !allowConflicts) throw new StagedWorkspaceConflictError(selectedConflicts);
  const toAdd = pick(detail.added), toModify = pick(detail.modified), toDelete = pick(detail.deleted);
  const toAddDirs = pick(detail.emptyDirsAdded), toDeleteDirs = pick(detail.emptyDirsDeleted);
  const canonicalSourceRoot = fs.realpathSync(sourceDir);
  const gitHit = [...toAdd, ...toModify, ...toDelete, ...toAddDirs, ...toDeleteDirs].find((r) => /(?:^|\/)\.git(?:\/|$)/.test(r));
  if (gitHit) throw new Error(`Refusing to apply staged change inside .git metadata: ${gitHit}`);
  const safeDest = (rel: string, allowLink = false) => assertNoSymlinkEscape(sourceDir, (assertSafeRel(rel), rel), allowLink);
  const applyBuf = Buffer.allocUnsafe(HASH_CHUNK);
  for (const rel of [...toAdd, ...toModify]) {
    const srcFile = path.join(stagedDir, assertSafeRel(rel)), stat = fs.lstatSync(srcFile, { bigint: true });
    const isLink = stat.isSymbolicLink();
    if (!isLink && !stat.isFile()) throw new Error(`Refusing to apply non-regular staged file: ${rel}`);
    const destFile = assertNoSymlinkEscape(sourceDir, rel, isLink && baseline[rel]?.symlinkTarget !== undefined);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    const tempPath = path.join(path.dirname(destFile), `.kulo-apply-${randomUUID()}.tmp`);
    try {
      if (isLink) {
        const rawLink = fs.readlinkSync(srcFile);
        assertLinkWithin(canonicalSourceRoot, destFile, rawLink, rel, "the original directory");
        fs.symlinkSync(rawLink, tempPath); fs.renameSync(tempPath, destFile);
        baseline[rel] = inspectSymlink(rawLink);
      } else {
        fs.copyFileSync(srcFile, tempPath); safeChmodSync(tempPath, Number(stat.mode) & 0o777); fs.renameSync(tempPath, destFile);
        baseline[rel] = inspectFile(destFile, fs.lstatSync(destFile, { bigint: true }), undefined, undefined, applyBuf);
      }
    } finally { fs.rmSync(tempPath, { force: true }); }
  }
  for (const rel of toAddDirs) {
    const destDir = safeDest(rel);
    fs.mkdirSync(destDir, { recursive: true });
    baseline[rel] = inspectEmptyDir(Number(fs.lstatSync(destDir, { bigint: true }).mode));
  }
  for (const rel of toDelete) { fs.rmSync(safeDest(rel, baseline[rel]?.symlinkTarget !== undefined), { force: true }); delete baseline[rel]; }
  for (const rel of [...toDeleteDirs].sort((a, b) => b.length - a.length)) {
    const destDir = safeDest(rel);
    const st = fs.existsSync(destDir) ? fs.lstatSync(destDir) : undefined;
    if (st?.isDirectory() && !st.isSymbolicLink()) try { fs.rmdirSync(destDir); } catch { /* non-empty */ }
    delete baseline[rel];
  }
  const pending = [detail.added, detail.modified, detail.deleted, detail.emptyDirsAdded, detail.emptyDirsDeleted].reduce((n, a) => n + (a?.length ?? 0), 0);
  const appliedAll = !filterSet || (toAdd.length + toModify.length + toDelete.length + toAddDirs.length + toDeleteDirs.length) === pending;
  if (appliedAll) { evictStatCache(stagedDir); fs.rmSync(stagedDir, { recursive: true, force: true }); }
  return { appliedAdded: toAdd, appliedModified: toModify, appliedDeleted: toDelete, cleanedUp: appliedAll };
}
