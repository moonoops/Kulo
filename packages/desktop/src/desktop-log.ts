import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { redactDiagnosticText } from "@kulo/recovery";
import { atomicReplaceDesktopFile, atomicReplaceDesktopFileSync } from "./desktop-fs.js";

export const DESKTOP_LOG_FILE_BYTES = 4 * 1024 * 1024;
const ENTRY_BYTES = 64 * 1024;
const BUFFER_FLUSH_INTERVAL_MS = 50;
const BUFFER_HIGH_WATER_BYTES = 32 * 1024;

function assertOwnedRegularFile(stat: fs.Stats): void {
  if (!stat.isFile() || stat.isSymbolicLink() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw new Error("桌面日志不是当前用户的普通文件。");
  }
}

function regularFile(file: string): fs.Stats | undefined {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  assertOwnedRegularFile(stat);
  return stat;
}

async function regularFileAsync(file: string): Promise<fs.Stats | undefined> {
  let stat: fs.Stats;
  try { stat = await fsp.lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  assertOwnedRegularFile(stat);
  return stat;
}

function formatDesktopLogLine(message: string, managementToken?: string): Buffer {
  const clean = redactDiagnosticText(managementToken ? message.replaceAll(managementToken, "[已隐藏]") : message);
  let line = Buffer.from(new Date().toISOString() + " " + clean + "\n");
  if (line.length > ENTRY_BYTES) line = Buffer.concat([line.subarray(0, ENTRY_BYTES - 16), Buffer.from("\n[已截断]\n")]);
  return line;
}

function tail(file: string, size: number): Buffer {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const bytes = Math.min(size, DESKTOP_LOG_FILE_BYTES);
    const result = Buffer.alloc(bytes);
    fs.readSync(descriptor, result, 0, bytes, Math.max(0, size - bytes));
    return result;
  } finally { fs.closeSync(descriptor); }
}

async function tailAsync(file: string, size: number): Promise<Buffer> {
  const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const bytes = Math.min(size, DESKTOP_LOG_FILE_BYTES);
    const result = Buffer.alloc(bytes);
    let offset = 0;
    const position = Math.max(0, size - bytes);
    while (offset < bytes) {
      const { bytesRead } = await handle.read(result, offset, bytes - offset, position + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === bytes ? result : result.subarray(0, offset);
  } finally { await handle.close(); }
}

function replace(file: string, bytes: Buffer): void {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    atomicReplaceDesktopFileSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

async function replaceAsync(file: string, bytes: Buffer): Promise<void> {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await fsp.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await atomicReplaceDesktopFile(temporary, file);
  } finally { await fsp.rm(temporary, { force: true }); }
}

function appendBatchSync(file: string, previous: string, batch: Buffer): void {
  const payload = batch.length > DESKTOP_LOG_FILE_BYTES ? batch.subarray(batch.length - DESKTOP_LOG_FILE_BYTES) : batch;
  const old = regularFile(previous);
  if (old && old.size > DESKTOP_LOG_FILE_BYTES) replace(previous, tail(previous, old.size));
  const current = regularFile(file);
  if (current && current.size + payload.length > DESKTOP_LOG_FILE_BYTES) {
    replace(previous, tail(file, current.size));
    fs.unlinkSync(file);
  }
  const descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try { fs.writeSync(descriptor, payload); }
  finally { fs.closeSync(descriptor); }
}

export function writeDesktopLog(dataDir: string, message: string, managementToken?: string): void {
  const file = path.join(dataDir, "desktop.log"), previous = file + ".previous";
  appendBatchSync(file, previous, formatDesktopLogLine(message, managementToken));
}

export interface BufferedDesktopLogger {
  write(message: string, managementToken?: string): void;
  flush(): Promise<void>;
  flushSync(): void;
}

export function createBufferedDesktopLogger(
  dataDir: string,
  options: { flushIntervalMs?: number } = {},
): BufferedDesktopLogger {
  const file = path.join(dataDir, "desktop.log");
  const previous = file + ".previous";
  const flushIntervalMs = options.flushIntervalMs ?? BUFFER_FLUSH_INTERVAL_MS;
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let estimatedSize: number | undefined;
  let checkedPrevious = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flushing: Promise<void> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const drainPending = (): Buffer | undefined => {
    if (pending.length === 0) return undefined;
    const batch = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
    pending.length = 0;
    pendingBytes = 0;
    return batch;
  };

  const rotateAsync = async (size: number): Promise<void> => {
    await replaceAsync(previous, await tailAsync(file, size));
    try { await fsp.unlink(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    estimatedSize = 0;
  };

  const writeBatchAsync = async (batch: Buffer): Promise<void> => {
    const payload = batch.length > DESKTOP_LOG_FILE_BYTES ? batch.subarray(batch.length - DESKTOP_LOG_FILE_BYTES) : batch;
    if (!checkedPrevious) {
      const old = await regularFileAsync(previous);
      if (old && old.size > DESKTOP_LOG_FILE_BYTES) await replaceAsync(previous, await tailAsync(previous, old.size));
      checkedPrevious = true;
    }
    if (estimatedSize === undefined || estimatedSize + payload.length > DESKTOP_LOG_FILE_BYTES) {
      const current = await regularFileAsync(file);
      if (current && current.size + payload.length > DESKTOP_LOG_FILE_BYTES) {
        await rotateAsync(current.size);
      } else {
        estimatedSize = current?.size ?? 0;
      }
    }
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    } catch (error) {
      estimatedSize = undefined;
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error("桌面日志不是当前用户的普通文件。");
      throw error;
    }
    try {
      await handle.writeFile(payload);
    } finally {
      await handle.close();
    }
    estimatedSize = (estimatedSize ?? 0) + payload.length;
  };

  const runFlushLoop = async (): Promise<void> => {
    clearTimer();
    while (pending.length > 0) {
      const batch = drainPending();
      if (!batch) break;
      await writeBatchAsync(batch);
    }
  };

  const flush = (): Promise<void> => {
    clearTimer();
    if (!flushing) {
      if (pending.length === 0) return Promise.resolve();
      let failed = false;
      const promise = runFlushLoop().catch((error) => {
        failed = true;
        estimatedSize = undefined;
        throw error;
      }).finally(() => {
        if (flushing === promise) flushing = undefined;
        if (!failed && pending.length > 0 && timer === undefined) scheduleFlush();
      });
      flushing = promise;
      return promise;
    }
    return flushing.then(() => (pending.length > 0 ? flush() : undefined));
  };

  const scheduleFlush = (): void => {
    if (pendingBytes >= BUFFER_HIGH_WATER_BYTES) {
      void flush().catch(() => { estimatedSize = undefined; });
      return;
    }
    if (timer !== undefined || flushing) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush().catch(() => { estimatedSize = undefined; });
    }, flushIntervalMs);
    timer.unref?.();
  };

  return {
    write(message: string, managementToken?: string): void {
      const line = formatDesktopLogLine(message, managementToken);
      pending.push(line);
      pendingBytes += line.length;
      scheduleFlush();
    },
    flush,
    flushSync(): void {
      clearTimer();
      const batch = drainPending();
      if (!batch) return;
      estimatedSize = undefined;
      checkedPrevious = false;
      appendBatchSync(file, previous, batch);
    },
  };
}
