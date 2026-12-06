import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { redactDiagnosticText } from "@kulo/recovery";
import { assertOwnedRegularFileSync, writeSecureFileSync } from "./desktop-fs.js";

export const DESKTOP_LOG_FILE_BYTES = 4 * 1024 * 1024;
const ENTRY_BYTES = 64 * 1024, HIGH_WATER = 32 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW;
const INVALID_LOG = "桌面日志不是当前用户的普通文件。";

function formatLine(message: string, token?: string): Buffer {
  const clean = redactDiagnosticText(token ? message.replaceAll(token, "[已隐藏]") : message);
  const line = Buffer.from(`${new Date().toISOString()} ${clean}\n`);
  return line.length <= ENTRY_BYTES ? line : Buffer.concat([line.subarray(0, ENTRY_BYTES - 16), Buffer.from("\n[已截断]\n")]);
}

const capPayload = (buf: Buffer) => (buf.length > DESKTOP_LOG_FILE_BYTES ? buf.subarray(buf.length - DESKTOP_LOG_FILE_BYTES) : buf);

function tailSync(file: string, size: number): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const len = Math.min(size, DESKTOP_LOG_FILE_BYTES), out = Buffer.alloc(len);
    fs.readSync(fd, out, 0, len, Math.max(0, size - len));
    return out;
  } finally { fs.closeSync(fd); }
}

function prepareLogFiles(file: string, prev: string, payloadLen: number, checkPrev = true): number {
  if (checkPrev) {
    const old = assertOwnedRegularFileSync(prev, INVALID_LOG);
    if (old && old.size > DESKTOP_LOG_FILE_BYTES) writeSecureFileSync(prev, tailSync(prev, old.size), { prefix: "desktop-log" });
  }
  const cur = assertOwnedRegularFileSync(file, INVALID_LOG);
  if (cur && cur.size + payloadLen > DESKTOP_LOG_FILE_BYTES) {
    writeSecureFileSync(prev, tailSync(file, cur.size), { prefix: "desktop-log" });
    fs.rmSync(file, { force: true });
    return 0;
  }
  return cur?.size ?? 0;
}

function appendSync(file: string, prev: string, batch: Buffer): void {
  const payload = capPayload(batch);
  prepareLogFiles(file, prev, payload.length, true);
  const fd = fs.openSync(file, APPEND_FLAGS, 0o600);
  try { fs.writeSync(fd, payload); } finally { fs.closeSync(fd); }
}

export function writeDesktopLog(dataDir: string, message: string, token?: string): void {
  const file = path.join(dataDir, "desktop.log");
  appendSync(file, `${file}.previous`, formatLine(message, token));
}

export interface BufferedDesktopLogger { write(message: string, managementToken?: string): void; flush(): Promise<void>; flushSync(): void }

export function createBufferedDesktopLogger(dataDir: string, opts: { flushIntervalMs?: number } = {}): BufferedDesktopLogger {
  const file = path.join(dataDir, "desktop.log"), prev = `${file}.previous`, intervalMs = opts.flushIntervalMs ?? 50;
  const pending: Buffer[] = [];
  let pendingBytes = 0, estimatedSize: number | undefined, checkedPrev = false;
  let timer: ReturnType<typeof setTimeout> | undefined, flushing: Promise<void> | undefined;

  const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const drain = () => {
    if (!pending.length) return undefined;
    const batch = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
    pending.length = 0; pendingBytes = 0;
    return batch;
  };

  async function writeAsync(batch: Buffer): Promise<void> {
    const payload = capPayload(batch);
    if (!checkedPrev || estimatedSize === undefined || estimatedSize + payload.length > DESKTOP_LOG_FILE_BYTES) {
      estimatedSize = prepareLogFiles(file, prev, payload.length, !checkedPrev);
      checkedPrev = true;
    }
    let handle: fsp.FileHandle;
    try { handle = await fsp.open(file, APPEND_FLAGS, 0o600); }
    catch (e) { estimatedSize = undefined; throw (e as NodeJS.ErrnoException).code === "ELOOP" ? new Error(INVALID_LOG) : e; }
    try { await handle.writeFile(payload); } finally { await handle.close(); }
    estimatedSize += payload.length;
  }

  const flush = (): Promise<void> => {
    clearTimer();
    if (flushing) return flushing.then(() => (pending.length ? flush() : undefined));
    if (!pending.length) return Promise.resolve();
    let failed = false;
    const run = (async () => { while (pending.length) { const b = drain(); if (b) await writeAsync(b); } })()
      .catch((e) => { failed = true; estimatedSize = undefined; throw e; })
      .finally(() => { if (flushing === run) flushing = undefined; if (!failed && pending.length && timer === undefined) schedule(); });
    return (flushing = run);
  };

  const schedule = () => {
    if (pendingBytes >= HIGH_WATER) { void flush().catch(() => { estimatedSize = undefined; }); return; }
    if (timer !== undefined || flushing) return;
    timer = setTimeout(() => { timer = undefined; void flush().catch(() => { estimatedSize = undefined; }); }, intervalMs);
    timer.unref?.();
  };

  return {
    write(msg, token) { const line = formatLine(msg, token); pending.push(line); pendingBytes += line.length; schedule(); },
    flush,
    flushSync() {
      clearTimer();
      const batch = drain();
      if (!batch) return;
      estimatedSize = undefined; checkedPrev = false;
      appendSync(file, prev, batch);
    },
  };
}
