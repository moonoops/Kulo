import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POSIX_SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const POSIX_SYSTEM_SET = new Set(POSIX_SYSTEM_DIRS);

export interface HostPathOptions { basePath?: string; homeDir?: string; platform?: NodeJS.Platform; extraDirs?: readonly string[] }
export interface FindHostExecutableOptions extends HostPathOptions { extraPaths?: readonly string[] }

const isValidAbsoluteDir = (segment: string, platform: NodeJS.Platform): boolean =>
  Boolean(segment && !/[\x00-\x1f\x7f]/.test(segment) && (platform === "win32" ? path.win32.isAbsolute(segment) : path.posix.isAbsolute(segment)));

function listVersionedDirs(parent: string, suffix: readonly string[], platform: NodeJS.Platform): string[] {
  if (platform === "win32") return [];
  try {
    return fs.readdirSync(parent)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }))
      .map((entry) => path.posix.join(parent, entry, ...suffix))
      .filter((dir) => isValidAbsoluteDir(dir, platform) && fs.existsSync(dir));
  } catch { return []; }
}

function wellKnownToolDirs(homeDir: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    const pf = process.env.ProgramFiles ?? "C:\\Program Files", appData = process.env.APPDATA ?? path.win32.join(homeDir, "AppData", "Roaming"), j = path.win32.join;
    return [
      j(appData, "npm"), j(pf, "nodejs"), j(pf, "Git", "cmd"), j(homeDir, ".local", "bin"), j(homeDir, ".cargo", "bin"),
      j(homeDir, ".bun", "bin"), j(homeDir, "AppData", "Local", "Programs", "uv"), j(homeDir, "AppData", "Local", "pnpm"),
    ];
  }
  const j = path.posix.join;
  const rels = [
    [".local", "bin"], [".cargo", "bin"], [".local", "share", "mise", "shims"], [".asdf", "shims"],
    [".rye", "shims"], [".pyenv", "shims"], [".volta", "bin"], [".bun", "bin"],
    ...(platform === "darwin" ? [["Library", "pnpm"]] : []), [".local", "share", "pnpm"], [".npm-global", "bin"],
  ];
  const versionedSpecs: Array<[string[], string[]]> = [
    [[".nvm", "versions", "node"], ["bin"]],
    ...(platform === "darwin" ? [[["Library", "Application Support", "fnm", "node-versions"], ["installation", "bin"]] as [string[], string[]]] : []),
    [[".fnm", "node-versions"], ["installation", "bin"]], [[".local", "share", "fnm", "node-versions"], ["installation", "bin"]],
  ];
  return [
    "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", "/opt/local/bin",
    ...rels.map((parts) => j(homeDir, ...parts)), "/nix/var/nix/profiles/default/bin", j(homeDir, ".nix-profile", "bin"),
    ...versionedSpecs.flatMap(([base, suffix]) => listVersionedDirs(j(homeDir, ...base), suffix, platform)),
  ];
}

/** Builds a deduplicated PATH preserving caller dirs while adding common user/package-manager tool dirs. */
export function buildAugmentedHostPath(options: HostPathOptions = {}): string {
  const platform = options.platform ?? process.platform, delimiter = platform === "win32" ? ";" : ":", homeDir = options.homeDir ?? os.homedir();
  const nonStubBase: string[] = [], systemStubs: string[] = [];
  for (const raw of (options.basePath ?? process.env.PATH ?? "").split(delimiter)) {
    const seg = raw.trim();
    if (isValidAbsoluteDir(seg, platform)) (platform !== "win32" && POSIX_SYSTEM_SET.has(seg) ? systemStubs : nonStubBase).push(seg);
  }
  const seen = new Set<string>();
  return [
    ...nonStubBase, ...(options.extraDirs ?? []).map((d) => d.trim()).filter((d) => isValidAbsoluteDir(d, platform)),
    ...wellKnownToolDirs(homeDir, platform).filter((d) => isValidAbsoluteDir(d, platform)),
    ...systemStubs, ...(platform === "win32" ? [] : POSIX_SYSTEM_DIRS),
  ].filter((dir) => {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join(delimiter);
}

function isExecutableFile(candidate: string): boolean {
  try { if (!fs.statSync(candidate).isFile()) return false; fs.accessSync(candidate, fs.constants.X_OK); return true; }
  catch { return false; }
}

export function findHostExecutable(name: string, options: FindHostExecutableOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform, delimiter = platform === "win32" ? ";" : ":";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  for (const explicit of options.extraPaths ?? []) if (explicit && isExecutableFile(explicit)) return explicit;
  const suffixes = platform === "win32" && !path.win32.extname(name) ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of buildAugmentedHostPath(options).split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, `${name}${suffix}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}
