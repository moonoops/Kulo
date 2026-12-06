import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { BrowserWindowConstructorOptions } from "electron";
import { ensurePrivateDirSync, hasDesktopForbiddenPosixPermissions } from "./desktop-fs.js";

export const DESKTOP_APP_NAME = "Kulo Dev";
export const DESKTOP_BUNDLE_ID = "io.kulo.desktop.dev";
export const DESKTOP_RELEASE_APP_NAME = "Kulo";
export const DESKTOP_RELEASE_BUNDLE_ID = "io.kulo.desktop";

export type DesktopAppChannel = "dev" | "release";
export interface DesktopAppIdentity { channel: DesktopAppChannel; appName: string; bundleId: string; sessionPartition: string }
export interface DevelopmentMode { root: string; controlDir: string }

export function resolveDesktopAppIdentity(packageJsonPath?: string): DesktopAppIdentity {
  try {
    const manifest = JSON.parse(fs.readFileSync(packageJsonPath ?? fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { productName?: unknown; kuloChannel?: unknown };
    if (manifest.kuloChannel === "release" || manifest.productName === DESKTOP_RELEASE_APP_NAME) {
      return { channel: "release", appName: DESKTOP_RELEASE_APP_NAME, bundleId: DESKTOP_RELEASE_BUNDLE_ID, sessionPartition: "persist:kulo" };
    }
  } catch { /* fallback to dev */ }
  return { channel: "dev", appName: DESKTOP_APP_NAME, bundleId: DESKTOP_BUNDLE_ID, sessionPartition: "persist:kulo-dev" };
}

export function resolveDesktopDataDirectory(args: readonly string[], defaultDirectory: string): string {
  const values = args.filter((a) => a.startsWith("--kulo-data-dir="));
  if (args.includes("--kulo-data-dir") || values.length > 1) throw new Error("数据目录参数无效。");
  const value = values[0]?.slice("--kulo-data-dir=".length) ?? defaultDirectory;
  const resolved = path.resolve(value);
  if (!value.trim() || !path.isAbsolute(value) || path.parse(value).root === resolved || resolved === os.homedir()) {
    throw new Error("数据目录必须是有效的绝对目录。");
  }
  ensurePrivateDirSync(resolved, "数据目录必须是当前用户的普通目录。");
  return fs.realpathSync(resolved);
}

export const resolvePackagedNodePath = (res: string, platform: NodeJS.Platform = process.platform) =>
  path.join(res, "runtime", platform === "win32" ? "node.exe" : "node");

export const resolvePackagedRescuePath = (res: string, platform: NodeJS.Platform = process.platform) =>
  path.join(res, "runtime", platform === "win32" ? "kulo-rescue.cmd" : "kulo-rescue");

export function resolveWindowIconPath(assetsDir: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "darwin") return undefined;
  const ico = platform === "win32" ? path.join(assetsDir, "kulo.ico") : undefined;
  if (ico && fs.existsSync(ico)) return ico;
  const png = path.join(assetsDir, "kulo-icon.png");
  return fs.existsSync(png) ? png : undefined;
}

export function resolveDesktopTrayIconChoice(assetsDir: string, platform: NodeJS.Platform, badgeActive: boolean, dark: boolean): { iconPath: string; template: boolean } {
  const tone = dark ? "dark" : "light";
  if (badgeActive) return { iconPath: path.join(assetsDir, `kulo-tray-badge-${tone}.png`), template: false };
  if (platform === "darwin") return { iconPath: path.join(assetsDir, "kulo-trayTemplate.png"), template: true };
  const themed = path.join(assetsDir, `kulo-tray-${tone}.png`);
  return { iconPath: fs.existsSync(themed) ? themed : path.join(assetsDir, "kulo-trayTemplate.png"), template: false };
}

export const desktopWindowChrome = (platform: NodeJS.Platform): Pick<BrowserWindowConstructorOptions, "titleBarStyle" | "trafficLightPosition"> =>
  platform === "darwin" ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } } : {};

export function desktopContentSecurityPolicy(html: string, origin: string, dev: boolean, opts?: { mcpAppSandboxOrigin?: string }): string {
  const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((m) => !/\bsrc\s*=/.test(m[1]!) && m[2]!.trim())
    .map((m) => `'sha256-${createHash("sha256").update(m[2]!).digest("base64")}'`);
  const parsed = new URL(origin), candidate = localHttpOrigin(opts?.mcpAppSandboxOrigin);
  const sandbox = candidate && candidate !== parsed.origin ? candidate : undefined;
  return [
    "default-src 'self'", `script-src 'self' 'wasm-unsafe-eval' ${dev ? "'unsafe-inline'" : hashes.join(" ")}`,
    "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    "img-src 'self' data: blob: https: http:", "media-src 'self' data: blob: https: http:",
    `connect-src 'self' ws://${parsed.host}`, "worker-src 'self' blob:",
    sandbox ? `frame-src 'self' about: ${sandbox}` : "frame-src 'self' about:",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  ].join("; ");
}

export function parseDevelopmentMode(args: readonly string[]): DevelopmentMode | undefined {
  const root = args.find((a) => a.startsWith("--kulo-dev-root="))?.slice(16);
  const controlDir = args.find((a) => a.startsWith("--kulo-dev-control="))?.slice(19);
  if (!root && !controlDir) return undefined;
  if (!root || !controlDir || !path.isAbsolute(root) || !path.isAbsolute(controlDir)) throw new Error("开发模式需要有效的源码目录和控制目录。");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { name?: unknown };
  if (manifest.name !== "kulo-monorepo" || !fs.existsSync(path.join(root, "packages/desktop/dist/runtime.js")) ||
      !fs.existsSync(path.join(root, "packages/desktop/scripts/dev-server.mjs"))) {
    throw new Error("开发模式源码目录不是已构建的 Kulo 项目。");
  }
  const stat = fs.lstatSync(controlDir);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()) || hasDesktopForbiddenPosixPermissions(stat)) {
    throw new Error("开发模式控制目录必须是本用户的私有目录。");
  }
  return { root: fs.realpathSync(root), controlDir: fs.realpathSync(controlDir) };
}

export function localHttpOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const u = new URL(value);
    if (u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port && u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password) return u.origin;
  } catch { /* ignore */ }
  return undefined;
}

export function externalHttpUrl(value: string, token?: string): string | undefined {
  try {
    const u = new URL(value);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return undefined;
    for (const [k, v] of [...u.searchParams]) if (k.toLowerCase() === "token" || (token && v.includes(token))) u.searchParams.delete(k);
    if (token && (u.pathname.includes(token) || u.hash.includes(token))) return undefined;
    return u.toString();
  } catch { return undefined; }
}

export function shouldAuthorizeDesktopRequest(
  req: { url: string; webContentsId?: number; frame?: { origin: string } | null; initiatorOrigin?: string; resourceType?: string; method?: string },
  origin: string | undefined, winId: number | undefined, mainFrame: { origin: string } | undefined,
): boolean {
  if (!origin || !mainFrame || mainFrame.origin !== origin || winId === undefined || req.webContentsId !== winId) return false;
  try {
    const u = new URL(req.url);
    if (u.protocol === "ws:") u.protocol = "http:";
    if (u.origin !== origin || !(u.pathname.startsWith("/api/") || u.pathname.startsWith("/ws/"))) return false;
    if (req.frame === mainFrame && req.frame?.origin === origin) return true;
    if (!req.frame && req.resourceType === "webSocket" && req.initiatorOrigin === origin) return true;
    return req.resourceType === "subFrame" && (req.method === "GET" || req.method === "HEAD") &&
      /^\/api\/uploads\/att_[a-z0-9_]{6,48}\/preview$/.test(u.pathname) && !u.search && !u.hash;
  } catch { return false; }
}
