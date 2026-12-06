import path from "node:path";
import { randomBytes } from "node:crypto";
import { localHttpOrigin } from "./desktop-config.js";
import { ensurePrivateDirSync, readSecureFileSync, writeExclusiveLinkSync } from "./desktop-fs.js";

export interface DesktopRuntimeOptions {
  dataDir: string; webDir: string; viteUrl?: string;
  appRoot?: string; shellVersion?: string; sourceRoot?: string; trustedRoot?: string;
}
export interface DesktopRuntimePaths {
  dataDir: string; stateDir: string; identityDir: string;
  workspaceDir: string; peerConfigPath: string; tokenPath: string; portPath: string;
}

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?$/;
const STRIP_ENV_RE = /^(?:KULO_|(?:AWS|GOOGLE|GCLOUD|AZURE|ANTHROPIC|OPENAI|OPENROUTER|PI)_|NODE_OPTIONS$|NODE_PATH$|NODE_CHANNEL_FD$|NODE_CHANNEL_SERIALIZATION_MODE$|ELECTRON_RUN_AS_NODE$|SSH_CLIENT$|SSH_CONNECTION$|SSH_TTY$)|(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|ACCESS_KEY|PRIVATE_KEY)(?:_|$)/i;

function absDir(value: string | undefined, label: string): string {
  if (!value?.trim() || !path.isAbsolute(value) || path.parse(value).root === path.resolve(value)) {
    throw new Error(`${label} 必须是有效的绝对目录。`);
  }
  return path.resolve(value);
}

const OPTIONAL_FIELDS = [
  ["viteUrl", "KULO_DESKTOP_VITE_URL", (v: string) => { const o = localHttpOrigin(v); if (!o) throw new Error("开发服务器必须使用本机 HTTP 地址。"); return o; }],
  ["appRoot", "KULO_DESKTOP_APP_ROOT", (v: string) => absDir(v, "运行资源目录")],
  ["shellVersion", "KULO_DESKTOP_SHELL_VERSION", (v: string) => { if (!SEMVER_RE.test(v)) throw new Error("桌面运行版本无效。"); return v; }],
  ["sourceRoot", "KULO_DESKTOP_SOURCE_ROOT", (v: string) => absDir(v, "源码目录")],
  ["trustedRoot", "KULO_DESKTOP_TRUSTED_ROOT", (v: string) => absDir(v, "受信资源目录")],
] as const;

export function resolveDesktopRuntimePaths(dataDir: string): DesktopRuntimePaths {
  const root = absDir(dataDir, "开发版数据目录");
  const stateDir = path.join(root, "hub");
  return {
    dataDir: root, stateDir, identityDir: path.join(stateDir, "identity"),
    workspaceDir: path.join(root, "workspace"), peerConfigPath: path.join(root, "peer", "connection.json"),
    tokenPath: path.join(stateDir, "runtime-token"), portPath: path.join(root, "runtime-port"),
  };
}

export function loadDesktopRuntimeOptions(env: NodeJS.ProcessEnv): DesktopRuntimeOptions {
  const opts: DesktopRuntimeOptions = {
    dataDir: absDir(env.KULO_DESKTOP_DATA_DIR, "开发版数据目录"),
    webDir: absDir(env.KULO_DESKTOP_WEB_DIR, "界面资源目录"),
  };
  for (const [key, envKey, parse] of OPTIONAL_FIELDS) {
    const raw = env[envKey];
    if (raw !== undefined && (raw || key === "shellVersion")) opts[key] = parse(raw);
  }
  return opts;
}

export function buildRuntimeEnvironment(source: NodeJS.ProcessEnv, options: DesktopRuntimeOptions): NodeJS.ProcessEnv {
  const paths = resolveDesktopRuntimePaths(options.dataDir);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && !STRIP_ENV_RE.test(name)) env[name] = value;
  }
  Object.assign(env, {
    KULO_DESKTOP_DATA_DIR: paths.dataDir, KULO_DESKTOP_WEB_DIR: absDir(options.webDir, "界面资源目录"),
    KULO_STATE_DIR: paths.stateDir, KULO_IDENTITY_DIR: paths.identityDir,
    KULO_PEER_CONFIG: paths.peerConfigPath, KULO_HUB_HOST: "127.0.0.1",
  });
  for (const [key, envKey, parse] of OPTIONAL_FIELDS) {
    if (options[key]) env[envKey] = parse(options[key]!);
  }
  return env;
}

export function prepareDesktopRuntime(paths: DesktopRuntimePaths): string {
  for (const dir of [paths.dataDir, paths.stateDir, paths.identityDir, paths.workspaceDir, path.dirname(paths.peerConfigPath)]) {
    ensurePrivateDirSync(dir, "开发版数据目录不可用。");
  }
  writeExclusiveLinkSync(paths.tokenPath, randomBytes(32).toString("hex"), "runtime-token");
  const token = readSecureFileSync(paths.tokenPath, 64, "开发版管理凭据不可用。", { chmod: 0o600, minBytes: 64 });
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error("开发版管理凭据不可用。");
  return token;
}

export function readDesktopRuntimePort(paths: DesktopRuntimePaths): number {
  const value = readSecureFileSync(paths.portPath, 6, "开发版服务端口不可用。", { chmod: 0o600, minBytes: 1 });
  if (value === undefined) return 0;
  const port = Number(value.trim());
  if (!/^[1-9][0-9]{0,4}\n?$/.test(value) || !Number.isInteger(port) || port > 65535) {
    throw new Error("开发版服务端口不可用。");
  }
  return port;
}

export function saveDesktopRuntimePort(paths: DesktopRuntimePaths, port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("开发版服务端口不可用。");
  const previous = readDesktopRuntimePort(paths);
  if (previous) { if (previous !== port) throw new Error("开发版服务端口与已保存配置不一致。"); return; }
  writeExclusiveLinkSync(paths.portPath, `${port}\n`, "runtime-port");
  if (readDesktopRuntimePort(paths) !== port) throw new Error("开发版服务端口与已保存配置不一致。");
}
