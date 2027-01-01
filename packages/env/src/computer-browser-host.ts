import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ComputerLiveStatus, ExecutionTrustMode } from "@kulo/protocol";
import { hasForbiddenPosixPermissions, isOwnerMismatch } from "./platform-fs.js";

export type MacosChromeBackgroundTaskState = "allowed" | "disallowed" | "unknown";
export interface ManagedBrowserExecutable { executablePath?: string; source?: "env" | "chrome-for-testing" }

export const SUPPORTED_PLATFORMS = new Set<NodeJS.Platform>(["darwin", "linux", "win32"]);
const ENV_KEYS = (
  "PATH HOME USER LOGNAME LANG LC_ALL LC_CTYPE TMPDIR TMP TEMP DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR"
  + " DBUS_SESSION_BUS_ADDRESS XAUTHORITY SystemRoot WINDIR windir USERPROFILE LOCALAPPDATA APPDATA"
  + " ProgramFiles ProgramFiles(x86) HOMEDRIVE HOMEPATH HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY"
  + " http_proxy https_proxy all_proxy no_proxy SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS"
  + " KULO_AGENT_BROWSER_PATH KULO_AGENT_DESKTOP_PATH"
).split(" ");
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

export interface LiveBrowserProbeOptions {
  platform?: NodeJS.Platform;
  executionMode: ExecutionTrustMode;
  cdpPort?: number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  probeCdp?: (port: number, signal?: AbortSignal) => Promise<{ reachable: boolean; browser?: string; pending?: boolean; denied?: boolean; unsupported?: boolean }>;
  isChromeRunning?: (platform: NodeJS.Platform, signal?: AbortSignal) => Promise<boolean | undefined>;
}

function chromeUserDataDirs(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): Array<{ browser: string; dir: string }> {
  if (platform === "darwin") {
    const base = path.join(home, "Library/Application Support");
    return [
      { browser: "Google Chrome", dir: path.join(base, "Google/Chrome") },
      { browser: "Google Chrome Canary", dir: path.join(base, "Google/Chrome Canary") },
      { browser: "Google Chrome Beta", dir: path.join(base, "Google/Chrome Beta") },
      { browser: "Brave", dir: path.join(base, "BraveSoftware/Brave-Browser") },
      { browser: "Microsoft Edge", dir: path.join(base, "Microsoft Edge") },
      { browser: "Chromium", dir: path.join(base, "Chromium") },
    ];
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData/Local");
    return [
      { browser: "Google Chrome", dir: path.join(local, "Google/Chrome/User Data") },
      { browser: "Google Chrome Canary", dir: path.join(local, "Google/Chrome SxS/User Data") },
      { browser: "Brave", dir: path.join(local, "BraveSoftware/Brave-Browser/User Data") },
      { browser: "Microsoft Edge", dir: path.join(local, "Microsoft/Edge/User Data") },
      { browser: "Chromium", dir: path.join(local, "Chromium/User Data") },
    ];
  }
  const cfg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [
    { browser: "Google Chrome", dir: path.join(cfg, "google-chrome") },
    { browser: "Google Chrome Beta", dir: path.join(cfg, "google-chrome-beta") },
    { browser: "Google Chrome Unstable", dir: path.join(cfg, "google-chrome-unstable") },
    { browser: "Chromium", dir: path.join(cfg, "chromium") },
    { browser: "Brave", dir: path.join(cfg, "BraveSoftware/Brave-Browser") },
  ];
}

function defaultProbeCdp(port: number, signal?: AbortSignal): Promise<{ reachable: boolean; browser?: string; pending?: boolean; denied?: boolean; unsupported?: boolean }> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ reachable: false });
    let done = false;
    const finish = (v: { reachable: boolean; browser?: string; pending?: boolean; denied?: boolean; unsupported?: boolean }) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); req.destroy(); resolve(v);
    };
    const onAbort = () => finish({ reachable: false });
    const req = http.request({ host: "127.0.0.1", port, path: "/json/version", method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (c) => { if (body.length < 8192) body += c; }).on("end", () => {
        if (res.statusCode === 403) return finish({ reachable: false, denied: true });
        if (res.statusCode === 200) {
          try {
            const parsed = asRecord(JSON.parse(body));
            const browser = typeof parsed?.Browser === "string" ? parsed.Browser.slice(0, 128) : undefined;
            if (browser && /safari/i.test(browser)) return finish({ reachable: false, browser, unsupported: true });
            return finish({ reachable: true, ...defined({ browser }) });
          } catch { return finish({ reachable: true }); }
        }
        // Chrome M144+ remote debugging listens on the DevToolsActivePort WS path and may reply 404/426 on /json/version.
        if (res.statusCode && res.statusCode < 500) return finish({ reachable: true });
        finish({ reachable: false });
      });
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED") return finish({ reachable: false });
      // Fall back to a raw TCP reachability check if HTTP layer errored after connect.
      const sock = net.createConnection({ host: "127.0.0.1", port });
      sock.once("connect", () => { sock.destroy(); finish({ reachable: true }); });
      sock.once("error", () => { sock.destroy(); finish({ reachable: false }); });
    });
    const timer = setTimeout(() => finish({ reachable: false, pending: true }), 1_200).unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    req.end();
  });
}

function defaultIsChromeRunning(platform: NodeJS.Platform, signal?: AbortSignal): Promise<boolean | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    if (platform === "win32") {
      execFile("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 2_000, signal }, (err, out) => {
        if (err || typeof out !== "string") return resolve(undefined);
        resolve(/"(?:chrome|msedge|brave)\.exe"/i.test(out));
      });
      return;
    }
    execFile("pgrep", ["-fl", platform === "darwin" ? "Google Chrome|Brave Browser|Microsoft Edge|Chromium" : "chrome|chromium|brave|msedge"],
      { encoding: "utf8", timeout: 2_000, signal }, (err, out) => {
        if (err && (err as { code?: unknown }).code === 1) return resolve(false);
        if (err || typeof out !== "string") return resolve(undefined);
        const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const userChrome = lines.some((l) => !/chrome for testing|chrome-for-testing|puppeteer|ms-playwright|agent-browser/i.test(l));
        resolve(userChrome);
      });
  });
}

export function classifyLiveBrowserError(message: string, fallback?: ComputerLiveStatus): ComputerLiveStatus {
  const checkedAt = Date.now();
  if (/requires_trusted_mode|trusted mode/i.test(message)) return { state: "requires_trusted_mode", detail: message.slice(0, 500), checkedAt };
  if (/waiting for.*approval|remote-debugging approval|approval.*pending/i.test(message)) return { state: "permission_pending", detail: message.slice(0, 500), checkedAt };
  if (/permission.*denied|rejected|declined|user denied|refused.*approval/i.test(message)) return { state: "permission_denied", detail: message.slice(0, 500), checkedAt };
  if (/eacces|eperm|operation not permitted|files.*folders/i.test(message)) return { state: "files_access_denied", detail: message.slice(0, 500), checkedAt };
  if (/unsupported.*browser|safari|firefox.*auto-connect/i.test(message)) return { state: "unsupported_browser", detail: message.slice(0, 500), checkedAt };
  if (/no running chrome|remote-debugging-port|devtoolsactiveport|connection refused|econnrefused/i.test(message)) {
    return fallback && fallback.state !== "ready"
      ? { ...fallback, detail: message.slice(0, 500), checkedAt }
      : { state: "remote_debugging_disabled", detail: message.slice(0, 500), checkedAt };
  }
  return fallback ?? { state: "remote_debugging_disabled", detail: message.slice(0, 500), checkedAt };
}

export async function probeLiveBrowserStatus(opts: LiveBrowserProbeOptions): Promise<ComputerLiveStatus> {
  const checkedAt = Date.now();
  const platform = opts.platform ?? process.platform;
  if (opts.executionMode !== "trusted") {
    return { state: "requires_trusted_mode", detail: "Live browser mode requires trusted execution mode.", checkedAt };
  }
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return { state: "unsupported_browser", detail: "Live browser attach is not supported on this platform.", checkedAt };
  }
  const probeCdp = opts.probeCdp ?? defaultProbeCdp;
  if (opts.cdpPort !== undefined) {
    if (!isSafePort(opts.cdpPort)) return { state: "remote_debugging_disabled", detail: "Invalid CDP port.", checkedAt };
    const r = await probeCdp(opts.cdpPort, opts.signal);
    if (r.unsupported) return { state: "unsupported_browser", ...defined({ browser: r.browser }), port: opts.cdpPort, checkedAt };
    if (r.denied) return { state: "permission_denied", port: opts.cdpPort, detail: "Browser denied remote debugging access.", checkedAt };
    if (r.pending) return { state: "permission_pending", port: opts.cdpPort, detail: "Waiting for browser remote-debugging approval.", checkedAt };
    if (r.reachable) return { state: "ready", ...defined({ browser: r.browser }), port: opts.cdpPort, checkedAt };
    return { state: "remote_debugging_disabled", port: opts.cdpPort, detail: `No DevTools endpoint reachable on port ${opts.cdpPort}.`, checkedAt };
  }

  let sawAccessDenied = false;
  const dirs = chromeUserDataDirs(platform, opts.homeDir ?? os.homedir(), opts.env ?? process.env);
  for (const { browser, dir } of dirs) {
    const portFile = path.join(dir, "DevToolsActivePort");
    let raw: string;
    try { raw = fs.readFileSync(portFile, "utf8"); }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") sawAccessDenied = true;
      continue;
    }
    const port = Number.parseInt(raw.split(/\r?\n/, 1)[0]?.trim() ?? "", 10);
    if (!isSafePort(port)) continue;
    const r = await probeCdp(port, opts.signal);
    if (r.unsupported) return { state: "unsupported_browser", browser: r.browser ?? browser, port, checkedAt };
    if (r.denied) return { state: "permission_denied", browser: r.browser ?? browser, port, detail: "Chrome denied remote debugging permission.", checkedAt };
    if (r.pending) return { state: "permission_pending", browser: r.browser ?? browser, port, detail: "Chrome is waiting for remote-debugging approval.", checkedAt };
    if (r.reachable) return { state: "ready", browser: r.browser ?? browser, port, checkedAt };
  }

  if (sawAccessDenied) {
    return {
      state: "files_access_denied",
      detail: "macOS denied reading Chrome's DevToolsActivePort (TCC Files & Folders). Grant access or pass cdp_port.",
      checkedAt,
    };
  }
  const running = await (opts.isChromeRunning ?? defaultIsChromeRunning)(platform, opts.signal);
  if (running === true) {
    return {
      state: "remote_debugging_disabled",
      detail: "Chrome is running without remote debugging. Open chrome://inspect/#remote-debugging to enable it.",
      checkedAt,
    };
  }
  return { state: "chrome_not_running", detail: "No running Chromium-based browser with remote debugging was found.", checkedAt };
}
