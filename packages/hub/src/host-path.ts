import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POSIX_SYS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const POSIX_SYS_SET = new Set(POSIX_SYS);
export interface HostPathOptions { basePath?: string; homeDir?: string; platform?: NodeJS.Platform; extraDirs?: readonly string[] }
export interface FindHostExecutableOptions extends HostPathOptions { extraPaths?: readonly string[] }

const isValidDir = (s: string, p: NodeJS.Platform) =>
  Boolean(s && !/[\x00-\x1f\x7f]/.test(s) && (p === "win32" ? path.win32 : path.posix).isAbsolute(s));

function listVersioned(parent: string, suffix: readonly string[], p: NodeJS.Platform): string[] {
  if (p === "win32") return [];
  try {
    return fs.readdirSync(parent)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }))
      .map((e) => path.posix.join(parent, e, ...suffix))
      .filter((d) => isValidDir(d, p) && fs.existsSync(d));
  } catch { return []; }
}

function wellKnownDirs(home: string, p: NodeJS.Platform): string[] {
  if (p === "win32") {
    const pf = process.env.ProgramFiles ?? "C:\\Program Files";
    const appData = process.env.APPDATA ?? path.win32.join(home, "AppData", "Roaming");
    return [
      path.win32.join(appData, "npm"), path.win32.join(pf, "nodejs"), path.win32.join(pf, "Git", "cmd"),
      ...[".local\\bin", ".cargo\\bin", ".bun\\bin", "AppData\\Local\\Programs\\uv", "AppData\\Local\\pnpm"].map((r) => path.win32.join(home, r)),
    ];
  }
  const j = path.posix.join;
  const rels = [
    ".local/bin", ".cargo/bin", ".local/share/mise/shims", ".asdf/shims", ".rye/shims", ".pyenv/shims",
    ".volta/bin", ".bun/bin", ...(p === "darwin" ? ["Library/pnpm"] : []), ".local/share/pnpm", ".npm-global/bin",
  ];
  const fnm = ["installation", "bin"];
  const ver: Array<[string, string[]]> = [
    [".nvm/versions/node", ["bin"]], ...(p === "darwin" ? [["Library/Application Support/fnm/node-versions", fnm] as [string, string[]]] : []),
    [".fnm/node-versions", fnm], [".local/share/fnm/node-versions", fnm],
  ];
  return [
    "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin", "/opt/local/bin",
    ...rels.map((r) => j(home, r)), "/nix/var/nix/profiles/default/bin", j(home, ".nix-profile/bin"),
    ...ver.flatMap(([base, suffix]) => listVersioned(j(home, base), suffix, p)),
  ];
}

export function buildAugmentedHostPath(opts: HostPathOptions = {}): string {
  const p = opts.platform ?? process.platform;
  const delim = p === "win32" ? ";" : ":";
  const base: string[] = [];
  const stubs: string[] = [];
  for (const raw of (opts.basePath ?? process.env.PATH ?? "").split(delim)) {
    const seg = raw.trim();
    if (isValidDir(seg, p)) (p !== "win32" && POSIX_SYS_SET.has(seg) ? stubs : base).push(seg);
  }
  const seen = new Set<string>();
  return [
    ...base, ...(opts.extraDirs ?? []).map((d) => d.trim()).filter((d) => isValidDir(d, p)),
    ...wellKnownDirs(opts.homeDir ?? os.homedir(), p).filter((d) => isValidDir(d, p)), ...stubs, ...(p === "win32" ? [] : POSIX_SYS),
  ].filter((d) => {
    const k = p === "win32" ? d.toLowerCase() : d;
    return !seen.has(k) && Boolean(seen.add(k));
  }).join(delim);
}

function isExecFile(cand: string): boolean {
  try {
    return fs.statSync(cand).isFile() && (fs.accessSync(cand, fs.constants.X_OK), true);
  } catch { return false; }
}

export function findHostExecutable(name: string, opts: FindHostExecutableOptions = {}): string | undefined {
  const p = opts.platform ?? process.platform;
  const impl = p === "win32" ? path.win32 : path.posix;
  for (const e of opts.extraPaths ?? []) if (e && isExecFile(e)) return e;
  const exts = p === "win32" && !path.win32.extname(name) ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of buildAugmentedHostPath(opts).split(p === "win32" ? ";" : ":")) {
    for (const ext of dir ? exts : []) {
      const cand = impl.join(dir, `${name}${ext}`);
      if (isExecFile(cand)) return cand;
    }
  }
  return undefined;
}
