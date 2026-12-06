import fs from "node:fs/promises";
import path from "node:path";
import type { IpcMain } from "electron";
import { isPlainObject, registerTrustedIpc, type TrustedIpcOwner } from "./desktop-fs.js";

export const DESKTOP_PICK_DIRECTORY_CHANNEL = "kulo:pick-directory";
export interface DesktopPickDirectoryOptions { defaultPath?: string }
export interface DesktopDirectoryPickerOptions {
  chooseDirectory(defaultPath?: string): Promise<string | undefined>;
  homeDirectory(): string;
  platform?: NodeJS.Platform;
  stat?: (target: string) => Promise<{ isDirectory(): boolean }>;
  resolveTimeoutMs?: number;
}

const isValidPath = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 8192 && !/[\x00-\x1f\x7f]/.test(v);

function normalizeInput(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw) || Object.keys(raw).some((k) => k !== "defaultPath")) throw new Error("目录选择参数无效。");
  if (raw.defaultPath === undefined) return undefined;
  if (!isValidPath(raw.defaultPath)) throw new Error("默认目录路径无效。");
  return raw.defaultPath;
}

function expandPath(
  candidate: string, homeDirectory: () => string, platform: NodeJS.Platform, pathImpl: typeof path.posix | typeof path.win32,
): string | undefined {
  if (!candidate.trim()) return undefined;
  if (candidate === "~" || candidate.startsWith("~/") || (platform === "win32" && candidate.startsWith("~\\"))) {
    try {
      const home = homeDirectory();
      return home && pathImpl.isAbsolute(home) ? (candidate === "~" ? home : pathImpl.join(home, candidate.slice(2))) : undefined;
    } catch { return undefined; }
  }
  return pathImpl.isAbsolute(candidate) ? candidate : undefined;
}

async function findExistingDir(
  initial: string, statFn: (t: string) => Promise<{ isDirectory(): boolean }>, pathImpl: typeof path.posix | typeof path.win32,
): Promise<string | undefined> {
  let cur = pathImpl.resolve(initial);
  for (let i = 0; i < 64; i++) {
    try { if ((await statFn(cur)).isDirectory()) return cur; } catch { /* walk up */ }
    const parent = pathImpl.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
  return undefined;
}

export function createDesktopDirectoryPicker(opts: DesktopDirectoryPickerOptions) {
  const platform = opts.platform ?? process.platform;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const statFn = opts.stat ?? ((t: string) => fs.stat(t));
  const timeoutMs = opts.resolveTimeoutMs ?? 1500;
  let pending: Promise<string | null> | undefined;

  async function runPick(defaultInput: string | undefined): Promise<string | null> {
    let resolvedDefault: string | undefined;
    const expanded = defaultInput !== undefined ? expandPath(defaultInput, opts.homeDirectory, platform, pathImpl) : undefined;
    if (expanded) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        resolvedDefault = await Promise.race([
          findExistingDir(expanded, statFn, pathImpl),
          new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
        ]);
      } finally { if (timer !== undefined) clearTimeout(timer); }
    }
    const chosen = await opts.chooseDirectory(resolvedDefault);
    if (!chosen) return null;
    if (!isValidPath(chosen) || !pathImpl.isAbsolute(chosen)) throw new Error("选择的目录路径无效。");
    return chosen;
  }

  return {
    pickDirectory(raw?: unknown): Promise<string | null> {
      let input: string | undefined;
      try { input = normalizeInput(raw); } catch (e) { return Promise.reject(e); }
      return pending ??= runPick(input).finally(() => { pending = undefined; });
    },
  };
}

export function configureDesktopDirectoryPickerHandlers(opts: {
  ipc: Pick<IpcMain, "handle">; picker: ReturnType<typeof createDesktopDirectoryPicker>;
  owner(): TrustedIpcOwner | undefined; rendererOrigin(): string | undefined;
}): void {
  registerTrustedIpc({
    ipc: opts.ipc, owner: opts.owner, rendererOrigin: opts.rendererOrigin,
    denied: "无法从此页面选择本机目录。", invalidArgs: "目录选择参数无效。",
    routes: [{ channel: DESKTOP_PICK_DIRECTORY_CHANNEL, max: 1, fn: (_e, arg) => opts.picker.pickDirectory(arg) }],
  });
}
