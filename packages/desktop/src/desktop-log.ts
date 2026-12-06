import fs from "node:fs";
import fsp from "node:fs/promises";
import { join } from "node:path";
import { redactDiagnosticText } from "@kulo/recovery";
import { assertOwnedRegularFileSync, writeSecureFileSync } from "./desktop-fs.js";

const MAX_B = 4 * 1024 * 1024, ENTRY_B = 64 * 1024, HIGH_WATER = 32 * 1024, NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
export const DESKTOP_LOG_FILE_BYTES = MAX_B;
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW;
const INVALID_LOG = "桌面日志不是当前用户的普通文件。";

const cap = (b: Buffer) => (b.length > MAX_B ? b.subarray(b.length - MAX_B) : b);
function formatLine(msg: string, token?: string) {
  const clean = redactDiagnosticText(token ? msg.replaceAll(token, "[已隐藏]") : msg);
  const line = Buffer.from(`${new Date().toISOString()} ${clean}\n`);
  return line.length <= ENTRY_B ? line : Buffer.concat([line.subarray(0, ENTRY_B - 16), Buffer.from("\n[已截断]\n")]);
}
function tailSync(file: string, size: number) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const len = Math.min(size, MAX_B), out = Buffer.alloc(len);
    fs.readSync(fd, out, 0, len, Math.max(0, size - len));
    return out;
  } finally { fs.closeSync(fd); }
}
function prepareLogs(file: string, prev: string, len: number, checkPrev = true) {
  if (checkPrev) {
    const old = assertOwnedRegularFileSync(prev, INVALID_LOG);
    if (old && old.size > MAX_B) writeSecureFileSync(prev, tailSync(prev, old.size), { prefix: "desktop-log" });
  }
  const cur = assertOwnedRegularFileSync(file, INVALID_LOG);
  if (cur && cur.size + len > MAX_B) {
    writeSecureFileSync(prev, tailSync(file, cur.size), { prefix: "desktop-log" });
    fs.rmSync(file, { force: true }); return 0;
  }
  return cur?.size ?? 0;
}
function appendSync(file: string, prev: string, batch: Buffer) {
  const payload = cap(batch);
  prepareLogs(file, prev, payload.length, true);
  const fd = fs.openSync(file, APPEND_FLAGS, 0o600);
  try { fs.writeSync(fd, payload); } finally { fs.closeSync(fd); }
}
export function writeDesktopLog(dataDir: string, message: string, token?: string) {
  const file = join(dataDir, "desktop.log");
  appendSync(file, `${file}.previous`, formatLine(message, token));
}
export function createBufferedDesktopLogger(dataDir: string, opts: { flushIntervalMs?: number } = {}) {
  const file = join(dataDir, "desktop.log"), prev = `${file}.previous`, ms = opts.flushIntervalMs ?? 50;
  const pending: Buffer[] = [];
  let bytes = 0, est: number | undefined, checkedPrev = false;
  let timer: ReturnType<typeof setTimeout> | undefined, flushing: Promise<void> | undefined;
  const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const drain = () => {
    if (!pending.length) return undefined;
    const b = pending.length === 1 ? pending[0]! : Buffer.concat(pending, bytes);
    pending.length = 0; bytes = 0; return b;
  };
  const writeAsync = async (batch: Buffer) => {
    const payload = cap(batch);
    if (!checkedPrev || est === undefined || est + payload.length > MAX_B) {
      est = prepareLogs(file, prev, payload.length, !checkedPrev); checkedPrev = true;
    }
    let h: fsp.FileHandle;
    try { h = await fsp.open(file, APPEND_FLAGS, 0o600); }
    catch (e) { est = undefined; throw (e as NodeJS.ErrnoException).code === "ELOOP" ? new Error(INVALID_LOG) : e; }
    try { await h.writeFile(payload); } finally { await h.close(); }
    est += payload.length;
  };
  const flush = (): Promise<void> => {
    clearTimer();
    if (flushing) return flushing.then(() => (pending.length ? flush() : undefined));
    if (!pending.length) return Promise.resolve();
    let failed = false;
    const run = (async () => { while (pending.length) { const b = drain(); if (b) await writeAsync(b); } })()
      .catch((e) => { failed = true; est = undefined; throw e; })
      .finally(() => { if (flushing === run) flushing = undefined; if (!failed && pending.length && timer === undefined) schedule(); });
    return (flushing = run);
  };
  const schedule = () => {
    if (bytes >= HIGH_WATER) { void flush().catch(() => { est = undefined; }); return; }
    if (timer !== undefined || flushing) return;
    timer = setTimeout(() => { timer = undefined; void flush().catch(() => { est = undefined; }); }, ms);
    timer.unref?.();
  };
  return {
    write(msg: string, token?: string) { const l = formatLine(msg, token); pending.push(l); bytes += l.length; schedule(); },
    flush,
    flushSync() { clearTimer(); const b = drain(); if (b) { est = undefined; checkedPrev = false; appendSync(file, prev, b); } },
  };
}
