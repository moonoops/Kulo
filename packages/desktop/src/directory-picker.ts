import fs from "node:fs/promises";
import path from "node:path";
import { isPlainObject, registerTrustedIpc, type TrustedIpcBase } from "./desktop-fs.js";

export const DESKTOP_PICK_DIRECTORY_CHANNEL = "kulo:pick-directory";
export interface DesktopPickDirectoryOptions { defaultPath?: string }

const validPath = (v: unknown): v is string => typeof v === "string" && v.length <= 8192 && !/[\x00-\x1f\x7f]/.test(v);

function expandPath(cand: string, homeDir: () => string, plat: NodeJS.Platform, p: typeof path.posix | typeof path.win32) {
  if (!cand.trim()) return undefined;
  if (cand === "~" || cand.startsWith("~/") || (plat === "win32" && cand.startsWith("~\\"))) {
    try { const h = homeDir(); return h && p.isAbsolute(h) ? (cand === "~" ? h : p.join(h, cand.slice(2))) : undefined; }
    catch { return undefined; }
  }
  return p.isAbsolute(cand) ? cand : undefined;
}
export function createDesktopDirectoryPicker(opts: {
  chooseDirectory(defaultPath?: string): Promise<string | undefined>; homeDirectory(): string;
  platform?: NodeJS.Platform; stat?: (target: string) => Promise<{ isDirectory(): boolean }>; resolveTimeoutMs?: number;
}) {
  const plat = opts.platform ?? process.platform, p = plat === "win32" ? path.win32 : path.posix;
  const statFn = opts.stat ?? ((t: string) => fs.stat(t)), timeoutMs = opts.resolveTimeoutMs ?? 1500;
  let pending: Promise<string | null> | undefined;
  async function findDir(initial: string) {
    for (let i = 0, cur = p.resolve(initial); i < 64; i++) {
      try { if ((await statFn(cur)).isDirectory()) return cur; } catch { /* up */ }
      const up = p.dirname(cur); if (up === cur) return undefined; cur = up;
    }
  }
  async function runPick(input?: string): Promise<string | null> {
    let resolved: string | undefined;
    const expanded = input !== undefined ? expandPath(input, opts.homeDirectory, plat, p) : undefined;
    if (expanded) {
      let t: ReturnType<typeof setTimeout> | undefined;
      try { resolved = await Promise.race([findDir(expanded), new Promise<undefined>((r) => { t = setTimeout(() => r(undefined), timeoutMs); })]); }
      finally { clearTimeout(t); }
    }
    const chosen = await opts.chooseDirectory(resolved);
    if (!chosen) return null;
    if (!validPath(chosen) || !p.isAbsolute(chosen)) throw new Error("选择的目录路径无效。");
    return chosen;
  }
  return {
    pickDirectory(raw?: unknown): Promise<string | null> {
      let input: string | undefined;
      try {
        if (raw !== undefined) {
          if (!isPlainObject(raw) || Object.keys(raw).some((k) => k !== "defaultPath")) throw new Error("目录选择参数无效。");
          if (raw.defaultPath !== undefined) { if (!validPath(raw.defaultPath)) throw new Error("默认目录路径无效。"); input = raw.defaultPath; }
        }
      } catch (e) { return Promise.reject(e); }
      return pending ??= runPick(input).finally(() => { pending = undefined; });
    },
  };
}
export function configureDesktopDirectoryPickerHandlers(opts: TrustedIpcBase & { picker: ReturnType<typeof createDesktopDirectoryPicker> }) {
  registerTrustedIpc({
    ...opts, denied: "无法从此页面选择本机目录。", invalidArgs: "目录选择参数无效。",
    routes: [{ channel: DESKTOP_PICK_DIRECTORY_CHANNEL, max: 1, fn: (_e, arg) => opts.picker.pickDirectory(arg) }],
  });
}
