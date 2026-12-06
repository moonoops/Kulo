import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const cloneJson = <T>(value: T): T => structuredClone(value);

export interface AtomicWriteOptions { mode?: number; dirMode?: number; fsync?: boolean }
export interface ReadJsonOptions<T> { fallback?: T; noFollow?: boolean; onCorrupt?: (error: unknown) => T }

export function writeFileAtomic(filePath: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: opts.dirMode ?? 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(tempPath, "wx", opts.mode ?? 0o600);
    try {
      fs.writeFileSync(fd, data);
      if (opts.fsync !== false) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tempPath, filePath);
  } finally { fs.rmSync(tempPath, { force: true }); }
}

export function writeJsonFileAtomic(filePath: string, value: unknown, opts: AtomicWriteOptions & { pretty?: boolean } = {}): void {
  writeFileAtomic(filePath, `${opts.pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`, opts);
}

export function readJsonFile<T = unknown>(filePath: string, opts: ReadJsonOptions<T> = {}): T | undefined {
  const flags = fs.constants.O_RDONLY | (opts.noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  try {
    const fd = fs.openSync(filePath, flags);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`Expected regular file: ${filePath}`);
      return JSON.parse(fs.readFileSync(fd, "utf8")) as T;
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return opts.fallback;
    if (opts.onCorrupt) return opts.onCorrupt(error);
    throw error;
  }
}

/** FIFO serialized async task queue whose rejections never poison subsequent tasks. */
export class SerialQueue {
  #tail: Promise<void> = Promise.resolve();
  #depth = 0;
  get pending(): boolean { return this.#depth > 0; }
  drain(): Promise<void> { return this.#tail; }
  run<T>(work: () => T | Promise<T>): Promise<T> {
    this.#depth++;
    const result = this.#tail.then(() => work());
    const done = () => { this.#depth--; };
    this.#tail = result.then(done, done);
    return result;
  }
}

