import fs from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import type { BrowserWindowConstructorOptions } from "electron";
import { ensurePrivateDirSync, hasDesktopForbiddenPosixPermissions } from "./desktop-fs.js";

export const DESKTOP_APP_NAME = "Kulo", DESKTOP_BUNDLE_ID = "io.kulo.desktop";
export interface DevelopmentMode { root: string; controlDir: string }

export function resolveDesktopAppIdentity(_pkgPath?: string) {
  return { appName: DESKTOP_APP_NAME, bundleId: DESKTOP_BUNDLE_ID, sessionPartition: "persist:kulo" };
}

export function resolveDesktopDataDirectory(args: readonly string[], defaultDir: string) {
  const vals = args.filter((a) => a.startsWith("--kulo-data-dir="));
  if (args.includes("--kulo-data-dir") || vals.length > 1) throw new Error("数据目录参数无效。");
  const val = vals[0]?.slice(16) ?? defaultDir, res = resolve(val);
  if (!val.trim() || !isAbsolute(val) || parse(val).root === res || res === os.homedir()) {
    throw new Error("数据目录必须是有效的绝对目录。");
  }
  ensurePrivateDirSync(res, "数据目录必须是当前用户的普通目录。");
  return fs.realpathSync(res);
}

export const resolvePackagedNodePath = (res: string, p: NodeJS.Platform = process.platform) =>
  join(res, "runtime", p === "win32" ? "node.exe" : "node");
export const resolvePackagedRescuePath = (res: string, p: NodeJS.Platform = process.platform) =>
  join(res, "runtime", p === "win32" ? "kulo-rescue.cmd" : "kulo-rescue");

export function resolveWindowIconPath(assetsDir: string, p: NodeJS.Platform = process.platform) {
  if (p === "darwin") return undefined;
  return (p === "win32" ? ["kulo.ico", "kulo-icon.png"] : ["kulo-icon.png"])
    .map((n) => join(assetsDir, n))
    .find((f) => fs.existsSync(f));
}

export function resolveDesktopTrayIconChoice(assetsDir: string, p: NodeJS.Platform, badge: boolean, dark: boolean) {
  const tpl = join(assetsDir, "kulo-trayTemplate.png");
  if (p === "darwin" && !badge) return { iconPath: tpl, template: true };
  const tone = dark ? "dark" : p === "darwin" ? "black" : "light";
  const ext = p === "win32" ? "ico" : "png";
  const file = join(assetsDir, `kulo-tray-${badge ? "badge-" : ""}${tone}.${ext}`);
  return { iconPath: !badge && !fs.existsSync(file) ? tpl : file, template: false };
}

export const desktopWindowChrome = (p: NodeJS.Platform): Pick<BrowserWindowConstructorOptions, "titleBarStyle" | "trafficLightPosition"> =>
  p === "darwin" ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } } : {};

export function desktopContentSecurityPolicy(html: string, origin: string, dev: boolean, opts?: { mcpAppSandboxOrigin?: string }) {
  const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((m) => !/\bsrc\s*=/.test(m[1]!) && m[2]!.trim())
    .map((m) => `'sha256-${createHash("sha256").update(m[2]!).digest("base64")}'`);
  const parsed = new URL(origin), cand = localHttpOrigin(opts?.mcpAppSandboxOrigin);
  const sandbox = cand && cand !== parsed.origin ? ` ${cand}` : "";
  return [
    "default-src 'self'", `script-src 'self' 'wasm-unsafe-eval' ${dev ? "'unsafe-inline'" : hashes.join(" ")}`,
    "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    "img-src 'self' data: blob: https: http:", "media-src 'self' data: blob: https: http:",
    `connect-src 'self' ws://${parsed.host}`, "worker-src 'self' blob:",
    `frame-src 'self' about:${sandbox}`, "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join("; ");
}

export function hasDevelopmentModeArgs(args: readonly string[]): boolean {
  return args.some((a) => a.startsWith("--kulo-dev-root=") || a.startsWith("--kulo-dev-control="));
}

export function parseDevelopmentMode(args: readonly string[], options?: { allow?: boolean }): DevelopmentMode | undefined {
  const root = args.find((a) => a.startsWith("--kulo-dev-root="))?.slice(16);
  const controlDir = args.find((a) => a.startsWith("--kulo-dev-control="))?.slice(19);
  if (!root && !controlDir) return undefined;
  if (options?.allow === false) {
    throw new Error("正式版客户端不支持开发模式参数。");
  }
  if (!root || !controlDir || !isAbsolute(root) || !isAbsolute(controlDir)) {
    throw new Error("开发模式需要有效的源码目录和控制目录。");
  }
  const m = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown };
  if (m.name !== "kulo-monorepo" || !fs.existsSync(join(root, "packages/desktop/dist/runtime.js"))
      || !fs.existsSync(join(root, "packages/desktop/scripts/dev-server.mjs"))) {
    throw new Error("开发模式源码目录不是已构建的 Kulo 项目。");
  }
  const s = fs.lstatSync(controlDir);
  if (!s.isDirectory() || s.isSymbolicLink() || (typeof process.getuid === "function" && s.uid !== process.getuid())
      || hasDesktopForbiddenPosixPermissions(s)) {
    throw new Error("开发模式控制目录必须是本用户的私有目录。");
  }
  return { root: fs.realpathSync(root), controlDir: fs.realpathSync(controlDir) };
}

export function localHttpOrigin(value: unknown) {
  if (typeof value !== "string") return undefined;
  try {
    const u = new URL(value);
    if (u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port && u.pathname === "/"
        && !u.search && !u.hash && !u.username && !u.password) return u.origin;
  } catch { /* ignore */ }
  return undefined;
}

function decodePercentOnce(value: string): string {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (chunk) => {
    try { return decodeURIComponent(chunk); } catch { return chunk; }
  });
}

function decodePercentMulti(value: string, maxPasses = 5): string[] {
  const seen = [value];
  let cur = value;
  for (let i = 0; i < maxPasses; i += 1) {
    const next = decodePercentOnce(cur);
    if (next === cur) break;
    seen.push(next);
    cur = next;
  }
  return seen;
}

function containsRuntimeToken(value: string, token: string | undefined): boolean {
  if (!token || !value) return false;
  return decodePercentMulti(value).some((s) => s.includes(token) || s.replaceAll("+", " ").includes(token));
}

export function externalHttpUrl(value: string, token?: string) {
  try {
    const u = new URL(value);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return undefined;
    for (const [k, v] of [...u.searchParams]) {
      const isTokenKey = decodePercentMulti(k).some((s) => s.toLowerCase() === "token");
      if (isTokenKey || containsRuntimeToken(k, token) || containsRuntimeToken(v, token)) {
        u.searchParams.delete(k);
      }
    }
    if (token && (containsRuntimeToken(u.pathname, token) || containsRuntimeToken(u.hash, token) || containsRuntimeToken(u.search, token))) {
      return undefined;
    }
    return u.toString();
  } catch { return undefined; }
}

export function shouldAuthorizeDesktopRequest(
  req: { url: string; webContentsId?: number; frame?: { origin: string } | null; initiatorOrigin?: string; resourceType?: string; method?: string },
  origin: string | undefined, winId: number | undefined, mainFrame: { origin: string } | undefined,
) {
  if (!origin || !mainFrame || mainFrame.origin !== origin || winId === undefined || req.webContentsId !== winId) return false;
  try {
    const u = new URL(req.url);
    if (u.protocol === "ws:") u.protocol = "http:";
    if (u.origin !== origin || !(u.pathname.startsWith("/api/") || u.pathname.startsWith("/ws/"))) return false;
    if (req.frame === mainFrame && req.frame?.origin === origin) return true;
    if (!req.frame && req.resourceType === "webSocket" && req.initiatorOrigin === origin) return true;
    return req.resourceType === "subFrame" && (req.method === "GET" || req.method === "HEAD")
      && /^\/api\/uploads\/att_[a-z0-9_]{6,48}\/preview$/.test(u.pathname) && !u.search && !u.hash;
  } catch { return false; }
}
