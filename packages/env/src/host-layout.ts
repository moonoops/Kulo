import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { ensurePrivateDir, isOwnerMismatch, safeFchmodSync } from "./platform-fs.js";

export type HostAppChannel = "release" | "dev";
export interface KuloHostLayout {
  dataDir: string; stateDir: string; identityDir: string; workspaceDir: string;
  peerConfigPath: string; tokenPath: string; portPath: string;
}

const TOKEN_RE = /^[a-f0-9]{64}$/, PORT_RE = /^[1-9][0-9]{0,4}\n?$/;
const NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

export const resolveDefaultHostAppName = (ch: HostAppChannel = "release") => (ch === "dev" ? "Kulo Dev" : "Kulo");

export function resolveDefaultHostDataDir(
  o: { channel?: HostAppChannel; appName?: string; platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const plat = o.platform ?? process.platform, env = o.env ?? process.env, home = o.homeDir ?? os.homedir();
  const app = o.appName ?? resolveDefaultHostAppName(o.channel ?? "release");
  const exp = env.KULO_DESKTOP_DATA_DIR?.trim() || env.KULO_DATA_DIR?.trim();
  if (exp && path.isAbsolute(exp)) return path.resolve(exp);
  if (plat === "darwin") return path.join(home, "Library", "Application Support", app);
  if (plat === "win32") return path.win32.join(env.APPDATA?.trim() || path.win32.join(home, "AppData", "Roaming"), app);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return path.posix.join(xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, ".config"), app);
}

export function resolveKuloHostLayout(dataDir: string): KuloHostLayout {
  if (!dataDir?.trim() || !path.isAbsolute(dataDir) || path.parse(dataDir).root === path.resolve(dataDir)) {
    throw new Error("数据目录必须是有效的绝对目录。");
  }
  const root = path.resolve(dataDir), stateDir = path.join(root, "hub");
  return {
    dataDir: root, stateDir, identityDir: path.join(stateDir, "identity"), workspaceDir: path.join(root, "workspace"),
    peerConfigPath: path.join(root, "peer", "connection.json"), tokenPath: path.join(stateDir, "runtime-token"),
    portPath: path.join(root, "runtime-port"),
  };
}

export function writeFileExclusive(target: string, content: string, pfx = ".tmp-"): void {
  const tmp = path.join(path.dirname(target), `${pfx}${randomBytes(10).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    try { fs.linkSync(tmp, target); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  } finally { fs.rmSync(tmp, { force: true }); }
}

function readOwned(file: string, o: { allowMissing?: boolean; chmod?: boolean; min?: number; max?: number; err?: string }) {
  let fd: number;
  try { fd = fs.openSync(file, NOFOLLOW); }
  catch (e) { if (o.allowMissing && (e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || isOwnerMismatch(st) || (o.min !== undefined && st.size < o.min) || (o.max !== undefined && st.size > o.max)) {
      if (o.err) throw new Error(o.err);
      return;
    }
    if (o.chmod) safeFchmodSync(fd, 0o600);
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

export function ensureHostRuntimeToken(p: KuloHostLayout): string {
  for (const d of [p.dataDir, p.stateDir, p.identityDir, p.workspaceDir, path.dirname(p.peerConfigPath)]) {
    ensurePrivateDir(d, { errorMessage: "Kulo 数据目录不可用。" });
    if (isOwnerMismatch(fs.lstatSync(d))) throw new Error("Kulo 数据目录不可用。");
  }
  writeFileExclusive(p.tokenPath, randomBytes(32).toString("hex"), ".runtime-token-");
  const tok = readOwned(p.tokenPath, { chmod: true, err: "Kulo 本机管理凭据不可用。" })!;
  if (!TOKEN_RE.test(tok)) throw new Error("Kulo 本机管理凭据不可用。");
  return tok;
}

export const readExistingHostRuntimeToken = (file: string): string | undefined => {
  const tok = readOwned(file, { allowMissing: true, min: 64, max: 64 });
  return tok && TOKEN_RE.test(tok) ? tok : undefined;
};

export function readHostRuntimePort(p: KuloHostLayout): number {
  const v = readOwned(p.portPath, { allowMissing: true, chmod: true, min: 1, max: 6, err: "Kulo 服务端口配置不可用。" });
  if (v === undefined) return 0;
  const port = Number(v.trim());
  if (!PORT_RE.test(v) || !Number.isInteger(port) || port > 65535) throw new Error("Kulo 服务端口配置不可用。");
  return port;
}

export function saveHostRuntimePort(p: KuloHostLayout, port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Kulo 服务端口配置不可用。");
  const prev = readHostRuntimePort(p);
  if (prev) { if (prev !== port) throw new Error("Kulo 服务端口与已保存配置不一致。"); return; }
  writeFileExclusive(p.portPath, `${port}\n`, ".runtime-port-");
  if (readHostRuntimePort(p) !== port) throw new Error("Kulo 服务端口与已保存配置不一致。");
}
