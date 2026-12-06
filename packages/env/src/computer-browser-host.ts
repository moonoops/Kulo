import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasForbiddenPosixPermissions, isOwnerMismatch } from "./platform-fs.js";

export type MacosChromeBackgroundTaskState = "allowed" | "disallowed" | "unknown";
export interface ManagedBrowserExecutable { executablePath?: string; source?: "env" | "chrome-for-testing" }

export const FLOW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const SUPPORTED_PLATFORMS = new Set<NodeJS.Platform>(["darwin", "linux", "win32"]);
const ENV_KEYS = (
  "PATH HOME USER LOGNAME LANG LC_ALL LC_CTYPE TMPDIR TMP TEMP DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR"
  + " DBUS_SESSION_BUS_ADDRESS XAUTHORITY SystemRoot WINDIR windir USERPROFILE LOCALAPPDATA APPDATA"
  + " ProgramFiles ProgramFiles(x86) HOMEDRIVE HOMEPATH HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY"
  + " http_proxy https_proxy all_proxy no_proxy SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS"
  + " KULO_AGENT_BROWSER_PATH KULO_AGENT_DESKTOP_PATH"
).split(" ");
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CFT = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const CHROMIUM = "Chromium.app/Contents/MacOS/Chromium";

export const hex = (n: number): string => randomBytes(n).toString("hex");
export const sha256Hex = (v: string): string => createHash("sha256").update(v).digest("hex");
export const tmpRoot = (): string => (process.platform === "win32" ? os.tmpdir() : "/tmp");
export const rmTree = (p: string): void => fs.rmSync(p, { recursive: true, force: true });
export const isSafePort = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
export const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
export function check(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
export const defined = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
export const allSettledOk = async (tasks: Promise<unknown>[]): Promise<boolean> =>
  !(await Promise.allSettled(tasks)).some((r) => r.status === "rejected");

export function parseHttpsUrl(value: unknown, maxLen = 4096): URL | null {
  if (typeof value !== "string" || value.length > maxLen) return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && (!u.port || u.port === "443") ? u : null;
  } catch { return null; }
}

export function singleFlight<T>(get: () => Promise<T> | undefined, set: (p: Promise<T> | undefined) => void, run: () => Promise<T>): Promise<T> {
  const cur = get();
  if (cur) return cur;
  const work = run();
  set(work);
  void work.finally(() => { if (get() === work) set(undefined); }).catch(() => {});
  return work;
}

export function withNoFollowFd<T>(file: string, flags: number, fn: (fd: number) => T, mode?: number): T {
  const fd = fs.openSync(file, flags | fs.constants.O_NOFOLLOW, mode);
  try { return fn(fd); } finally { fs.closeSync(fd); }
}

export function readNoFollowText(file: string, maxBytes: number, err: string, privErr?: string): string {
  return withNoFollowFd(file, fs.constants.O_RDONLY, (fd) => {
    const st = fs.fstatSync(fd);
    check(st.isFile() && st.size <= maxBytes, err);
    if (privErr) check(!hasForbiddenPosixPermissions(st) && !isOwnerMismatch(st), privErr);
    return fs.readFileSync(fd, "utf8");
  });
}

export function buildAgentCliEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  if (extra) for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

export function enqueueKeyed<T>(queues: Map<string, Promise<unknown>>, key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

export function runCancellable<T>(
  timeoutMs: number, signal: AbortSignal | undefined,
  start: (finish: (err?: Error, val?: T) => void) => { onAbort: () => void; onTimeout: () => void; cleanup?: () => void },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false, hooks: { onAbort: () => void; onTimeout: () => void; cleanup?: () => void } | undefined;
    const onAbort = () => hooks?.onAbort();
    const timer = setTimeout(() => hooks?.onTimeout(), timeoutMs);
    timer.unref();
    hooks = start((err, val) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); hooks?.cleanup?.();
      err ? reject(err) : resolve(val as T);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function extractNativeError(env: Record<string, unknown>): { code: string; message: string } {
  const d = asRecord(env.error);
  const code = typeof d?.code === "string" ? d.code : typeof env.code === "string" ? env.code : "NATIVE_OPERATION_FAILED";
  const message = typeof d?.message === "string" ? d.message : typeof env.error === "string" ? env.error : "Native operation failed";
  return { code: code.slice(0, 128), message };
}

export function decodeBase64Chunk(data: unknown, maxBytes: number): Buffer | null {
  if (typeof data !== "string" || data.length > Math.ceil(maxBytes / 3) * 4 || !BASE64_RE.test(data)) return null;
  const bytes = Buffer.from(data, "base64");
  return bytes.length > maxBytes ? null : bytes;
}

const isExec = (p: string) => { try { return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.X_OK), true); } catch { return false; } };
const cmpVer = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
};

/** Resolves an isolated browser binary for managed sessions; env overrides always win. */
export function resolveManagedBrowserExecutable(
  opts: { platform?: NodeJS.Platform; arch?: string; env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): ManagedBrowserExecutable {
  const env = opts.env ?? process.env;
  const explicit = (env.KULO_BROWSER_EXECUTABLE_PATH ?? env.AGENT_BROWSER_EXECUTABLE_PATH ?? "").trim();
  if (explicit) return { executablePath: explicit, source: "env" };
  if ((opts.platform ?? process.platform) !== "darwin") return {};
  const isArm = (opts.arch ?? process.arch) === "arm64", home = opts.homeDir ?? os.homedir();
  const roots = [
    [path.join(home, ".agent-browser/browsers"), /^chrome/i, 3],
    [path.join(home, ".cache/puppeteer/chrome"), /^(?:mac_arm-|mac-|chrome)/i, 2],
    [path.join(home, "Library/Caches/ms-playwright"), /^chromium-/i, 1],
  ] as const;
  const rels: Array<[string, number, number]> = (isArm
    ? [["chrome-mac-arm64", 3], ["chrome-mac", 2], ["chrome-mac-x64", 1]].flatMap(([d, a]) => [[d, CFT, a, 2], [d, CHROMIUM, a, 1]])
    : [[CFT, 2], [CHROMIUM, 1]].flatMap(([b, p]) => [["chrome-mac-x64", b, 3, p], ["chrome-mac", b, 2, p]])
  ).map(([d, b, a, p]) => [path.join(d as string, b as string), a as number, p as number]);
  let best: { path: string; a: number; p: number; v: number[]; prio: number } | undefined;
  for (const [dir, prefix, prio] of roots) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || !prefix.test(e.name) || (!isArm && /^mac_arm-/i.test(e.name))) continue;
      const bonus = isArm && /^mac_arm-/i.test(e.name) ? 1 : 0;
      const v = (e.name.match(/(\d+(?:\.\d+)*)/)?.[1] ?? "0").split(".").map((n) => Number.parseInt(n, 10) || 0);
      for (const [rel, a, p] of rels) {
        const fp = path.join(dir, e.name, rel);
        if (!isExec(fp)) continue;
        const cand = { path: fp, a: a + bonus, p, v, prio };
        if (!best || ((cand.a - best.a) || (cand.p - best.p) || cmpVer(cand.v, best.v) || (cand.prio - best.prio) || best.path.localeCompare(cand.path)) > 0) best = cand;
        break;
      }
    }
  }
  return best ? { executablePath: best.path, source: "chrome-for-testing" } : {};
}

export function parseMacosChromeBackgroundTasksStatus(output: string): MacosChromeBackgroundTaskState {
  for (const block of output.split(/^\s*#\d+:\s*$/m)) {
    const get = (k: string) => block.match(new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, "im"))?.[1]?.trim() ?? "";
    if (get("Identifier") !== "8192.com.google.Chrome"
      && !(get("Parent Identifier") === "2.com.google.Chrome" && /^background tasks\b/i.test(get("Type")))) continue;
    const flags = (get("Disposition").match(/\[([^\]]*)\]/)?.[1] ?? "").split(",").map((p) => p.trim().toLowerCase());
    return flags.includes("disallowed") ? "disallowed" : flags.includes("allowed") ? "allowed" : "unknown";
  }
  return "unknown";
}

export async function checkMacosChromeBackgroundTasks(
  platform: NodeJS.Platform = process.platform, signal?: AbortSignal,
): Promise<MacosChromeBackgroundTaskState> {
  if (platform !== "darwin" || process.platform !== "darwin" || signal?.aborted) return "unknown";
  return new Promise((resolve) => {
    execFile("/usr/bin/sfltool", ["dumpbtm"], { encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024, signal },
      (err, out) => resolve(err || typeof out !== "string" ? "unknown" : parseMacosChromeBackgroundTasksStatus(out)));
  });
}
