import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";

export type CleanupFn = () => unknown | Promise<unknown>;
export interface TempDirOptions {
  realpath?: boolean;
  mode?: number;
  autoCleanup?: boolean;
}
export interface WaitForOptions {
  timeoutMs?: number;
  intervalMs?: number;
  label?: string;
  diagnose?: () => unknown | Promise<unknown>;
  retryOnError?: boolean;
}

export const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg==";
export const TINY_PNG = Buffer.from(TINY_PNG_B64, "base64");

const cleanups: CleanupFn[] = [];

export function registerCleanup(fn: CleanupFn): () => void {
  cleanups.push(fn);
  return () => {
    const i = cleanups.lastIndexOf(fn);
    if (i >= 0) cleanups.splice(i, 1);
  };
}

export function autoCleanup(fn: CleanupFn, enabled = true): () => Promise<void> {
  let done = false;
  const unregister = enabled ? registerCleanup(fn) : undefined;
  return async () => {
    if (done) return;
    done = true;
    unregister?.();
    await fn();
  };
}

export async function runRegisteredCleanups(): Promise<void> {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* best-effort teardown */
    }
  }
}

try {
  afterEach(runRegisteredCleanups);
} catch {
  /* non-Vitest */
}

export function useTempDir(prefix = "kulo-test-", options: TempDirOptions = {}): string {
  const name = prefix.endsWith("-") ? prefix : `${prefix}-`;
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), name));
  if (options.mode !== undefined) fs.chmodSync(raw, options.mode);
  const dir = options.realpath === false ? raw : fs.realpathSync(raw);
  if (options.autoCleanup !== false) {
    registerCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
  return dir;
}

export function stubEnv(vars: Record<string, string | undefined>): void {
  const prev = Object.entries(vars).map(([k, v]) => {
    const old = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    return [k, old] as const;
  });
  registerCleanup(() => {
    for (const [k, old] of prev) {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    }
  });
}

export function readJson<T = unknown>(...parts: string[]): T {
  return JSON.parse(fs.readFileSync(path.join(...parts), "utf8")) as T;
}

export function writeFile(
  filePath: string,
  data: string | Buffer,
  mode?: number,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, data, mode !== undefined ? { mode } : undefined);
}

export function writeJson(
  filePath: string,
  data: unknown,
  mode = 0o600,
): void {
  writeFile(filePath, JSON.stringify(data), mode);
}

export type FileTreeEntry = string | Buffer | readonly [string | Buffer, number];

export function writeTree(
  root: string,
  files: Record<string, FileTreeEntry>,
): void {
  for (const [rel, entry] of Object.entries(files)) {
    const [data, mode] = Array.isArray(entry)
      ? [entry[0] as string | Buffer, entry[1] as number]
      : [entry as string | Buffer, undefined];
    writeFile(path.join(root, rel), data, mode);
  }
}

export function makeExecutable(
  root: string,
  rel: string,
  content = "#!/bin/sh\nexit 0\n",
): string {
  const file = path.join(root, rel);
  writeFile(file, content, 0o755);
  return file;
}

export function createDeferred<T = void>() {
  return Promise.withResolvers<T>();
}

export function createGate() {
  const gate = Promise.withResolvers<void>();
  registerCleanup(() => gate.resolve());
  return gate;
}

export async function waitFor<T>(
  fn: () => T | Promise<T>,
  options: number | WaitForOptions = {},
): Promise<Exclude<T, undefined | null | false>> {
  const opts = typeof options === "number" ? { timeoutMs: options } : options;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value !== undefined && value !== null && value !== false) {
        return value as Exclude<T, undefined | null | false>;
      }
      lastError = undefined;
    } catch (error) {
      if (!opts.retryOnError) throw error;
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const tag = opts.label ? ` (${opts.label})` : "";
      const detail = opts.diagnose ? `: ${JSON.stringify(await opts.diagnose())}` : "";
      const msg = `Timed out after ${timeoutMs}ms${tag}${detail}`;
      throw lastError !== undefined ? new Error(msg, { cause: lastError }) : new Error(msg);
    }
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 25));
  }
}

export function withSqliteDb<R>(
  file: string,
  fn: (db: DatabaseSync) => R,
  readOnly = false,
): R {
  const db = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
