import { createHash, randomBytes } from "node:crypto";
import fs, { constants as fsConstants } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { isRecord } from "./core/validation.js";
import {
  buildCleanEnv, createTempDir, ignoreEnoent, isErrCode, isOwnedByCurrentUser, isRegularDir, isRegularFile,
  killProcessTree, mkdirPrivate, readCheckedJson, readNoFollowFileSync, rmSafe, sha256, walkRegularTree,
} from "./capability-helpers.js";

export function onceClose(fn: () => Promise<void>): () => Promise<void> {
  let done = false;
  return async () => {
    if (!done) done = (await fn(), true);
  };
}
export const fileMapDigest = (entries: Readonly<Record<string, unknown>>): string =>
  sha256(JSON.stringify(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))));
export const mkdirPrivateSync = (dir: string, recursive = false): void =>
  void fs.mkdirSync(dir, recursive ? { recursive: true, mode: 0o700 } : { mode: 0o700 });

export function walkSyncSegments(
  root: string, parts: readonly string[],
  opts: { create?: boolean; requireDir?: boolean; allowMissing?: boolean; onMissing?: () => never; onBad: () => never },
): string | undefined {
  let loc = root;
  for (const part of parts) {
    if (part) loc = path.join(loc, part);
    if (!fs.existsSync(loc)) {
      if (opts.create) mkdirPrivateSync(loc);
      else if (opts.allowMissing) return undefined;
      else (opts.onMissing ?? opts.onBad)();
    }
    const st = fs.lstatSync(loc);
    if (st.isSymbolicLink() || (opts.requireDir && !st.isDirectory())) opts.onBad();
  }
  return loc;
}

export async function withPrivateStaging<T>(
  parent: string, prefix: string, work: (dir: string) => Promise<T>, keepOnError?: (err: unknown) => boolean,
): Promise<T> {
  const dir = await createTempDir(parent, prefix);
  let keep = false;
  try {
    return await work(dir);
  } catch (err) {
    keep = Boolean(keepOnError?.(err));
    throw err;
  } finally {
    if (!keep) await rmSafe(dir);
  }
}

export function excerptUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value), marker = "\n...[truncated]...\n", mLen = Buffer.byteLength(marker);
  if (bytes.length <= maxBytes) return value;
  const trim = (lim: number, dir: -1 | 1) => {
    let i = lim;
    while (i > 0 && i < bytes.length && (bytes[i]! & 0xc0) === 0x80) i += dir;
    return dir < 0 ? bytes.subarray(0, i).toString("utf8") : bytes.subarray(i).toString("utf8");
  };
  if (maxBytes <= mLen) return trim(Math.max(0, maxBytes), -1);
  const head = Math.floor((maxBytes - mLen) / 2);
  return trim(head, -1) + marker + trim(bytes.length - (maxBytes - mLen - head), 1);
}

export function buildIsolatedToolEnv(
  parent: NodeJS.ProcessEnv, home: string,
  opts: { tmp?: string; extra?: Record<string, string | undefined>; keys?: readonly string[]; gitConfigEntries?: ReadonlyArray<readonly [string, string]> } = {},
): NodeJS.ProcessEnv {
  const env = buildCleanEnv(parent, {
    HOME: home, USERPROFILE: home, ...(opts.tmp ? { TMPDIR: opts.tmp, TMP: opts.tmp, TEMP: opts.tmp } : {}),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), ...opts.extra,
  }, opts.keys);
  if (opts.gitConfigEntries?.length) {
    env.GIT_CONFIG_COUNT = String(opts.gitConfigEntries.length);
    opts.gitConfigEntries.forEach(([k, v], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = k;
      env[`GIT_CONFIG_VALUE_${i}`] = v;
    });
  }
  return env;
}

export interface ManagedCommandOptions {
  cwd: string; env: NodeJS.ProcessEnv; stdin?: string; signal?: AbortSignal;
  timeoutMs?: number; maxOutputBytes?: number; maxTailChars?: number; ipc?: boolean;
  detached?: boolean; ignoreStdout?: boolean; ignoreStderr?: boolean;
  cleanup?: (pid: number | undefined) => Promise<void>;
  onSpawn?: (pid: number | undefined) => Promise<void> | void;
  onMessage?: (msg: unknown, child: ChildProcess, stop: (err?: unknown) => void) => void;
  onOutputLimit?: () => void;
}
export interface ManagedCommandResult {
  code: number | null; stdout: string; stderr: string; combined: string;
  aborted: boolean; timedOut: boolean; overflow: boolean;
}

export async function runManagedCommand(
  command: string, args: readonly string[], opts: ManagedCommandOptions,
): Promise<ManagedCommandResult> {
  const detached = opts.detached ?? process.platform !== "win32";
  const stdio: ("pipe" | "ignore" | "ipc")[] = [
    opts.stdin !== undefined ? "pipe" : "ignore",
    opts.ignoreStdout ? "ignore" : "pipe",
    opts.ignoreStderr ? "ignore" : "pipe",
    ...(opts.ipc ? ["ipc" as const] : []),
  ];
  const child = spawn(command, [...args], {
    cwd: opts.cwd, env: opts.env, shell: false, detached, windowsHide: true, stdio,
  });
  let stdout = "", stderr = "", combined = "", totalBytes = 0, aborted = false, timedOut = false, overflow = false, settled = false;
  let cleanPromise: Promise<void> | undefined;
  const capLimit = opts.maxOutputBytes ?? 64 * 1024, tailLimit = opts.maxTailChars;
  const append = (which: "out" | "err", chunk: Buffer) => {
    const text = chunk.toString("utf8");
    totalBytes += chunk.length;
    if (tailLimit !== undefined) {
      const next = (which === "out" ? stdout : stderr) + text, trimmed = next.length > tailLimit ? next.slice(-tailLimit) : next;
      if (which === "out") stdout = trimmed;
      else stderr = trimmed;
      if (opts.maxOutputBytes !== undefined && totalBytes > opts.maxOutputBytes) (overflow = true, opts.onOutputLimit?.());
    } else if (Buffer.byteLength(combined += text) > capLimit) {
      overflow = true;
      combined = excerptUtf8(combined, capLimit);
    }
  };
  child.stdout?.on("data", (d: Buffer) => append("out", d));
  child.stderr?.on("data", (d: Buffer) => append("err", d));
  const runCleanup = () => (cleanPromise ??= Promise.resolve().then(async () => {
    if (opts.cleanup) return opts.cleanup(child.pid);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (detached) await killProcessTree(child.pid);
      else child.kill("SIGKILL");
    }
  }));
  return new Promise<ManagedCommandResult>((resolve, reject) => {
    const finish = () => {
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      finish();
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(err);
    };
    const stop = (err?: unknown) => void (err !== undefined ? runCleanup().then(() => fail(err), fail) : runCleanup().catch(fail));
    const onAbort = () => stop((aborted = true, undefined));
    const timer = opts.timeoutMs ? setTimeout(() => stop((timedOut = true, undefined)), opts.timeoutMs) : undefined;
    timer?.unref?.();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    if (opts.onMessage) child.on("message", (msg) => opts.onMessage!(msg, child, stop));
    child.once("error", (err) => !settled && stop(err));
    child.once("exit", () => stop());
    child.once("close", (code) => void runCleanup().then(() => !settled && (finish(), resolve({ code, stdout, stderr, combined, aborted, timedOut, overflow })), fail));
    child.stdin?.on("error", (e) => !isErrCode(e, "EPIPE") && fail(e));
    Promise.resolve(opts.onSpawn?.(child.pid)).then(() => opts.stdin !== undefined && child.stdin?.end(opts.stdin), (err) => {
      stop();
      fail(err);
    });
  });
}

export async function listRegularSubdirs(root: string, pattern: RegExp): Promise<string[]> {
  const dirs: string[] = [];
  for (const name of await fsp.readdir(root)) {
    const dir = path.join(root, name);
    if (pattern.test(name) && isRegularDir(await fsp.lstat(dir))) dirs.push(dir);
  }
  return dirs;
}

export async function cleanupOwnedDirs(
  root: string, pattern: RegExp, receiptFile: string, canRemove: (rec: Record<string, unknown>) => boolean,
  opts: { maxBytes?: number; ignoreEnoentRoot?: boolean; checkOwner?: boolean; filterName?: (name: string) => boolean } = {},
): Promise<number> {
  const names = (opts.ignoreEnoentRoot ? await ignoreEnoent(fsp.readdir(root)) : await fsp.readdir(root)) ?? [];
  let removed = 0;
  for (const name of names) {
    if (!pattern.test(name) || (opts.filterName && !opts.filterName(name))) continue;
    const dir = path.join(root, name), receiptPath = path.join(dir, receiptFile);
    if (!isRegularDir(await fsp.lstat(dir))) continue;
    let rec: unknown;
    try {
      const bad = (): never => {
        throw new SyntaxError("invalid");
      };
      rec = opts.checkOwner
        ? JSON.parse(readNoFollowFileSync(receiptPath, { maxSize: opts.maxBytes ?? 2000, checkOwner: true, onBad: bad }).toString("utf8"))
        : await readCheckedJson(receiptPath, opts.maxBytes ?? 2000, bad, true);
    } catch (e) {
      if (isErrCode(e, "ENOENT", "ELOOP") || e instanceof SyntaxError) continue;
      throw e;
    }
    if (isRecord(rec) && canRemove(rec) && (++removed, true)) await fsp.rm(dir, { recursive: true });
  }
  return removed;
}

export async function pruneDirectoryEntries(
  dir: string, pattern: RegExp,
  opts: { maxCount: number; maxBytes: number; maxAgeMs?: number; now: number; keep: (id: string) => boolean; countKept?: boolean },
): Promise<void> {
  const recs: { file: string; id: string; time: number; bytes: number }[] = [];
  for (const file of await ignoreEnoent(fsp.readdir(dir)) ?? []) {
    if (!pattern.test(file)) continue;
    const st = await fsp.lstat(path.join(dir, file));
    if (isRegularFile(st)) recs.push({ file, id: file.slice(0, -5), time: st.mtimeMs, bytes: st.size });
  }
  let count = 0, bytes = 0;
  for (const r of recs.sort((a, b) => b.time - a.time)) {
    if (opts.keep(r.id)) {
      if (opts.countKept) bytes += r.bytes;
      continue;
    }
    const expired = opts.maxAgeMs !== undefined && opts.now - r.time > opts.maxAgeMs;
    if (++count > opts.maxCount || (bytes += r.bytes) > opts.maxBytes || expired) {
      await fsp.unlink(path.join(dir, r.file));
      bytes -= r.bytes;
    }
  }
}

export async function hashRegularTree(
  root: string, opts: { maxFiles: number; maxBytes: number; onBad: () => never; onLimit: () => never },
): Promise<string> {
  const hash = createHash("sha256");
  await walkRegularTree(root, {
    ...opts,
    onFile: async (src, rel) => void hash.update(rel).update("\0").update(await fsp.readFile(src)).update("\0"),
  });
  return hash.digest("hex");
}

export const copyRegularTree = (
  srcRoot: string, destRoot: string, opts: { maxFiles: number; maxBytes: number; onBad: () => never; onLimit: () => never },
): Promise<void> => walkRegularTree(srcRoot, {
  ...opts,
  onDir: (rel) => mkdirPrivate(rel ? path.join(destRoot, rel) : destRoot).then(() => undefined),
  onFile: (src, rel) => fsp.copyFile(src, path.join(destRoot, rel)),
});

export async function isExecutableFile(file: string): Promise<boolean> {
  try {
    return (await fsp.stat(file)).isFile() && (await fsp.access(file, fsConstants.X_OK), true);
  } catch {
    return false;
  }
}

export async function findExecutableOnPath(
  bin: string, parent: NodeJS.ProcessEnv,
  opts: { platform?: NodeJS.Platform; execPath?: string; checkExecutable?: (file: string) => Promise<boolean> } = {},
): Promise<{ full: string; dir: string; extraPathDirs: string[] } | undefined> {
  const plat = opts.platform ?? process.platform, pLib = plat === "win32" ? path.win32 : path.posix;
  const execDir = pLib.dirname(opts.execPath ?? process.execPath), home = parent.HOME ?? parent.USERPROFILE, check = opts.checkExecutable ?? isExecutableFile;
  const cands = [...new Set([
    ...(parent.PATH ?? "").split(plat === "win32" ? ";" : ":"), execDir,
    ...(plat === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", ...(home ? [pLib.join(home, ".local", "bin")] : [])]),
  ].map((s) => s.trim()).filter(Boolean))];
  for (const dir of cands) {
    const full = pLib.join(dir, bin);
    if (await check(full)) return { full, dir, extraPathDirs: [...new Set([execDir, dir].filter(Boolean))] };
  }
  return undefined;
}

export function verifyPackageFiles(
  root: string, segments: readonly string[], files: Readonly<Record<string, { size: number; hash: string }>>,
  onBadDir: () => never, onChanged: () => never,
): boolean {
  const target = walkSyncSegments(root, segments, { requireDir: true, allowMissing: true, onBad: onBadDir });
  if (!target) return false;
  for (const [res, file] of Object.entries(files)) {
    readNoFollowFileSync(walkSyncSegments(target, res.split("/"), { onBad: onChanged })!, {
      expectedSize: file.size, expectedHash: file.hash, onBad: onChanged, onChanged,
    });
  }
  return true;
}

export function removeOwnedPackageDir(
  root: string, rootId: { dev: number; ino: number } | undefined, segments: readonly string[],
  files: Readonly<Record<string, { size: number; hash: string }>>, isDomainErr: (e: unknown) => boolean,
  onBadDir: () => never, onChanged: () => never,
): boolean {
  const rootSt = fs.lstatSync(root), target = path.join(root, ...segments);
  if (!isRegularDir(rootSt) || !rootId || rootSt.dev !== rootId.dev || rootSt.ino !== rootId.ino) return false;
  if (!fs.existsSync(target)) {
    try {
      return (fs.lstatSync(target), false);
    } catch (e) {
      if (isErrCode(e, "ENOENT")) return true;
      throw e;
    }
  }
  try {
    walkSyncSegments(root, segments, { requireDir: true, onBad: onBadDir });
  } catch {
    return false;
  }
  const expected = new Map<string, "file" | "directory">();
  for (const file of Object.keys(files)) {
    expected.set(file, "file");
    for (const parts = file.split("/"); parts.length > 1;) expected.set((parts.pop(), parts.join("/")), "directory");
  }
  const inspect = (dir: string, rel = ""): boolean => fs.readdirSync(dir, { withFileTypes: true }).every((e) => {
    const res = rel ? `${rel}/${e.name}` : e.name, kind = expected.get(res);
    return Boolean(kind && !e.isSymbolicLink() && (kind === "directory" ? e.isDirectory() && inspect(path.join(dir, e.name), res) : e.isFile()));
  });
  try {
    if (!inspect(target) || !verifyPackageFiles(root, segments, files, onBadDir, onChanged)) return false;
  } catch (e) {
    if (isDomainErr(e)) return false;
    throw e;
  }
  fs.rmSync(target, { recursive: true });
  return true;
}

export async function ensureCachedBinary(opts: {
  dir: string; prefix: string; bundledPath?: string; digestParts: readonly (string | Uint8Array)[];
  build: (tmpPath: string) => Promise<void>; mode?: number; verify?: (st: fs.Stats) => boolean; onFail: () => never;
}): Promise<string> {
  if (opts.bundledPath && fs.existsSync(opts.bundledPath)) {
    return isRegularFile(fs.lstatSync(opts.bundledPath)) ? opts.bundledPath : opts.onFail();
  }
  await mkdirPrivate(opts.dir);
  const dirSt = await fsp.lstat(opts.dir);
  if (!isRegularDir(dirSt) || !isOwnedByCurrentUser(dirSt)) opts.onFail();
  await fsp.chmod(opts.dir, 0o700);
  const h = createHash("sha256");
  opts.digestParts.forEach((p) => h.update(p));
  const target = path.join(opts.dir, `${opts.prefix}-${h.digest("hex").slice(0, 20)}`);
  if (!fs.existsSync(target)) {
    const tmp = `${target}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await opts.build(tmp);
      if (opts.mode !== undefined) await fsp.chmod(tmp, opts.mode);
      await fsp.rename(tmp, target);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }
  const st = await fsp.lstat(target);
  if (!isRegularFile(st) || (opts.verify && !opts.verify(st))) opts.onFail();
  return target;
}
