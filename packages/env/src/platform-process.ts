import fs from "node:fs";
import path from "node:path";

const CMD_EXT_RE = /\.(?:cmd|bat)$/i;
const NPM_SHIM_JS_RE = /"(?:%dp0%[\\/]+|%~dp0[\\/]*?)([^"\r\n]+?\.(?:c?js|mjs))"/gi;
export const WINDOWS_CORE_ENV_KEYS = [
  "SystemRoot", "SYSTEMROOT", "WINDIR", "USERPROFILE", "APPDATA",
  "LOCALAPPDATA", "TEMP", "TMP", "COMSPEC", "ComSpec", "PATHEXT",
] as const;

export interface CrossPlatformSpawnSpec {
  command: string; args: string[]; windowsVerbatimArguments?: boolean; windowsHide: true;
}

export function preserveWindowsCoreEnv(
  target: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return target;
  for (const key of WINDOWS_CORE_ENV_KEYS) if (target[key] === undefined && source[key] !== undefined) target[key] = source[key];
  return target;
}

export function quoteWindowsCmdArg(arg: string): string {
  if (/[\0\r\n]/.test(arg)) throw new Error("Windows command argument cannot contain NUL or newline characters");
  if (/%[A-Za-z_][A-Za-z0-9_]*%|%~/.test(arg)) throw new Error("Windows command argument cannot contain cmd.exe variable expansion sequences");
  if (arg === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1")}"`;
}

const isRegularFile = (filePath: string): boolean => {
  try { return fs.lstatSync(filePath).isFile(); } catch { return false; }
};

function locateWindowsCmdPath(cmdPath: string, envPath?: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (/[\\/]/.test(cmdPath)) return cmdPath;
  const rawPath = envPath ?? process.env.PATH ?? process.env.Path ?? "";
  for (const entry of rawPath.split(platform === "win32" ? ";" : path.delimiter)) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, "$1");
    if (trimmed && isRegularFile(path.join(trimmed, cmdPath))) return path.join(trimmed, cmdPath);
  }
  return undefined;
}

/** Resolves npm/pnpm `.cmd` shims to their JS entry to avoid Node 22+ CVE-2024-27980 `EINVAL`. */
export function resolveWindowsNpmCmdTarget(
  cmdPath: string, options: { envPath?: string; platform?: NodeJS.Platform } = {},
): { scriptPath: string } | undefined {
  if (!CMD_EXT_RE.test(cmdPath)) return undefined;
  const actual = locateWindowsCmdPath(cmdPath, options.envPath, options.platform ?? "win32");
  if (!actual) return undefined;
  let content: string;
  try {
    const stat = fs.lstatSync(actual);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    content = fs.readFileSync(actual, "utf8");
  } catch { return undefined; }
  const baseDir = path.dirname(actual);
  for (const match of content.matchAll(NPM_SHIM_JS_RE)) {
    const relative = match[1]?.replace(/\\/g, path.sep);
    if (relative && isRegularFile(path.resolve(baseDir, relative))) return { scriptPath: path.resolve(baseDir, relative) };
  }
  return undefined;
}

/** Prepares safe cross-platform spawn args, handling Windows `.cmd`/`.bat` under Node 22+. */
export function resolveCrossPlatformSpawn(
  command: string, args: readonly string[],
  options: { platform?: NodeJS.Platform; execPath?: string; comSpec?: string; env?: NodeJS.ProcessEnv } = {},
): CrossPlatformSpawnSpec {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || !CMD_EXT_RE.test(command)) return { command, args: [...args], windowsHide: true };
  const envPath = options.env?.PATH ?? options.env?.Path ?? process.env.PATH ?? process.env.Path;
  const resolvedJs = resolveWindowsNpmCmdTarget(command, { envPath, platform });
  if (resolvedJs) return { command: options.execPath ?? process.execPath, args: [resolvedJs.scriptPath, ...args], windowsHide: true };
  const comSpec = options.comSpec ?? options.env?.ComSpec ?? options.env?.COMSPEC ?? process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";
  const commandLine = `${quoteWindowsCmdArg(command)} ${args.map(quoteWindowsCmdArg).join(" ")}`.trim();
  return { command: comSpec, args: ["/d", "/s", "/v:off", "/c", `"${commandLine}"`], windowsVerbatimArguments: true, windowsHide: true };
}

/** Resolves `%SystemRoot%\System32\tar.exe` (bsdtar) on Windows to avoid Git GNU tar drive quirks. */
export function resolveSystemTarExecutable(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform !== "win32") return "tar";
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  if (root) {
    const candidate = path.win32.join(root, "System32", "tar.exe");
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* fallback */ }
  }
  return "tar.exe";
}
