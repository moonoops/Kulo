import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  buildCleanEnv, createTempDir, isErrCode, isRegularDir, killProcessTree, rmSafe, sha256,
} from "./capability-helpers.js";

export function onceClose(fn: () => Promise<void>): () => Promise<void> {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    await fn();
  };
}

export const fileMapDigest = (entries: Readonly<Record<string, unknown>>): string =>
  sha256(JSON.stringify(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))));

export const mkdirPrivateSync = (dir: string, recursive = false): void => {
  fs.mkdirSync(dir, recursive ? { recursive: true, mode: 0o700 } : { mode: 0o700 });
};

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
  const bytes = Buffer.from(value);
  const marker = "\n...[truncated]...\n";
  const markerBytes = Buffer.byteLength(marker);
  if (bytes.length <= maxBytes) return value;
  const safePrefix = (lim: number) => {
    let end = lim;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
      end--;
    }
    return bytes.subarray(0, end).toString("utf8");
  };
  if (maxBytes <= markerBytes) return safePrefix(Math.max(0, maxBytes));
  const head = Math.floor((maxBytes - markerBytes) / 2);
  let start = bytes.length - (maxBytes - markerBytes - head);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) {
    start++;
  }
  return safePrefix(head) + marker + bytes.subarray(start).toString("utf8");
}

export function buildIsolatedToolEnv(
  parent: NodeJS.ProcessEnv, home: string,
  opts: { tmp?: string; extra?: Record<string, string | undefined>; keys?: readonly string[]; gitConfigEntries?: ReadonlyArray<readonly [string, string]> } = {},
): NodeJS.ProcessEnv {
  const env = buildCleanEnv(parent, {
    HOME: home, USERPROFILE: home,
    ...(opts.tmp ? { TMPDIR: opts.tmp, TMP: opts.tmp, TEMP: opts.tmp } : {}),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    ...opts.extra,
  }, opts.keys);
  if (opts.gitConfigEntries?.length) {
    env.GIT_CONFIG_COUNT = String(opts.gitConfigEntries.length);
    for (let i = 0; i < opts.gitConfigEntries.length; i++) {
      const [k, v] = opts.gitConfigEntries[i]!;
      env[`GIT_CONFIG_KEY_${i}`] = k;
      env[`GIT_CONFIG_VALUE_${i}`] = v;
    }
  }
  return env;
}

export interface ManagedCommandOptions {
  cwd: string; env: NodeJS.ProcessEnv; stdin?: string; signal?: AbortSignal;
  timeoutMs?: number; maxOutputBytes?: number; maxTailChars?: number;
  cleanup?: (pid: number | undefined) => Promise<void>;
  onSpawn?: (pid: number | undefined) => Promise<void> | void;
  onOutputLimit?: () => void;
}
export interface ManagedCommandResult {
  code: number | null; stdout: string; stderr: string; combined: string;
  aborted: boolean; timedOut: boolean; overflow: boolean;
}

export async function runManagedCommand(
  command: string, args: readonly string[], opts: ManagedCommandOptions,
): Promise<ManagedCommandResult> {
  const child = spawn(command, [...args], {
    cwd: opts.cwd, env: opts.env, shell: false, detached: process.platform !== "win32",
    windowsHide: true, stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "", combined = "", totalBytes = 0;
  let aborted = false, timedOut = false, overflow = false, settled = false;
  let cleanPromise: Promise<void> | undefined;
  const capLimit = opts.maxOutputBytes ?? 64 * 1024;
  const tailLimit = opts.maxTailChars;
  const append = (which: "out" | "err", chunk: Buffer) => {
    const text = chunk.toString("utf8");
    totalBytes += chunk.length;
    if (tailLimit !== undefined) {
      const next = (which === "out" ? stdout : stderr) + text;
      const trimmed = next.length > tailLimit ? next.slice(-tailLimit) : next;
      if (which === "out") stdout = trimmed;
      else stderr = trimmed;
      if (opts.maxOutputBytes !== undefined && totalBytes > opts.maxOutputBytes) {
        overflow = true;
        opts.onOutputLimit?.();
      }
    } else {
      combined += text;
      if (Buffer.byteLength(combined) > capLimit) {
        overflow = true;
        combined = excerptUtf8(combined, capLimit);
      }
    }
  };
  child.stdout?.on("data", (d: Buffer) => append("out", d));
  child.stderr?.on("data", (d: Buffer) => append("err", d));
  const runCleanup = () => (cleanPromise ??= Promise.resolve().then(async () => {
    if (opts.cleanup) {
      await opts.cleanup(child.pid);
      return;
    }
    if (child.pid && child.exitCode === null && child.signalCode === null) await killProcessTree(child.pid);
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
    const stop = () => void runCleanup().catch(fail);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    const timer = opts.timeoutMs ? setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs) : undefined;
    timer?.unref?.();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    child.once("error", (err) => {
      if (!settled) void runCleanup().then(() => fail(err), fail);
    });
    child.once("exit", stop);
    child.once("close", (code) => {
      void runCleanup().then(() => {
        if (settled) return;
        finish();
        resolve({ code, stdout, stderr, combined, aborted, timedOut, overflow });
      }, fail);
    });
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on("error", (e) => {
        if (!isErrCode(e, "EPIPE")) fail(e);
      });
    }
    Promise.resolve(opts.onSpawn?.(child.pid)).then(() => {
      if (opts.stdin !== undefined && child.stdin) child.stdin.end(opts.stdin);
    }, (err) => {
      stop();
      fail(err);
    });
  });
}

export async function listRegularSubdirs(root: string, pattern: RegExp): Promise<string[]> {
  const dirs: string[] = [];
  for (const name of await fsp.readdir(root)) {
    if (!pattern.test(name)) continue;
    const dir = path.join(root, name);
    if (isRegularDir(await fsp.lstat(dir))) dirs.push(dir);
  }
  return dirs;
}
