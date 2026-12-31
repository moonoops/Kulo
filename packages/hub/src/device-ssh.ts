import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { INSTALL_STAGE_MARKER } from "@kulo/env";
import { isValidLocalSshAlias, isValidSshSourceDeviceId, type DeviceSshAddRequest, type DeviceSshOnboardingStage, type DeviceSshOnboardingStatus } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { captureSshProcess, prepareSshAuthSession } from "./connection-ssh-auth.js";
import { classifySshExecutionFailure } from "./connection-ssh-auth.js";
import type { DeviceSshConnectionEvent, ResolvedDeviceSshCredential } from "./connections.js";
import {
  buildLocalSshArgs, classifyLocalSshFailure, localSshProcessEnv, resolveExplicitSshConfigPath, resolveLocalSshHost, type ResolvedLocalSshHost,
} from "./ssh-config-discovery.js";
import { UPGRADE_PEER_REMOTE, runLegacySshPeerUpgrade } from "./device-ssh-update.js";
import { START_STANDBY_REMOTE } from "./standby-launch.js";
import type { PeerSshOnboarding, PeerSshTarget, PeerSshTunnel } from "./device-ssh-source.js";

export const MANAGED_NODE_VERSION = "22.24.0";
export const PREPARE_MARKER = "KULO-PREPARE-JSON:";
const NO_NODE_MARKER = "KULO-NO-NODE:";
const BOOTSTRAP_ERR_MARKER = "KULO-BOOTSTRAP-ERR:";
const NODE_DIST_MIRRORS: readonly string[] = ["https://nodejs.org/dist", "https://npmmirror.com/mirrors/node"];

type ManagedNodeTargetKey = "linux-x64" | "linux-arm64" | "darwin-arm64" | "darwin-x64" | "win-x64" | "win-arm64";
interface ManagedNodeTarget {
  readonly key: ManagedNodeTargetKey; readonly version: string; readonly platform: "posix" | "win32";
  readonly folder: string; readonly archive: string; readonly sha256: string; readonly binRelPath: string;
}

interface RemoteHostProbe { readonly os: string; readonly arch: string; readonly libc: string }
type RemoteSshShell = "cmd" | "powershell" | "git-bash";
export interface CredentialDeviceSshRecord {
  deviceId: string; connectionId: string; remotePort: number; remoteNodePath: string;
  remoteShell?: RemoteSshShell; name?: string; rootDir?: string;
}
export interface LocalConfigDeviceSshRecord {
  deviceId: string; sshConfigHost: string; sshSourceDeviceId?: string; resolvedHost?: string; remotePort: number; remoteNodePath: string;
  remoteShell?: RemoteSshShell; name?: string; rootDir?: string;
}
export type DeviceSshRecord = CredentialDeviceSshRecord | LocalConfigDeviceSshRecord;

export interface LegacyDeviceSshRecord {
  deviceId: string; target: { host: string; port?: number; user?: string }; remotePort: number;
  remoteNodePath: string; remoteShell?: "cmd" | "powershell"; request?: unknown;
}

export type StoredDeviceSshRecord = DeviceSshRecord | LegacyDeviceSshRecord;
export interface DeviceSshCredentialProvider {
  resolveVerified(id: string): Promise<ResolvedDeviceSshCredential>;
  resolveForRestore(id: string): Promise<ResolvedDeviceSshCredential>;
}

export interface DeviceSshConnectorOptions {
  hubPort: number | (() => number); credentials: DeviceSshCredentialProvider;
  findBoundDevice?: (id: string) => { id: string; name: string } | undefined;
  findBoundLocalHost?: (alias: string, sshSourceDeviceId?: string) => { id: string; name: string } | undefined;
  resolveLocalHost?: (alias: string, signal?: AbortSignal) => Promise<ResolvedLocalSshHost | undefined>;
  getLocalKnownHostsPath?: () => string | undefined;
  localSshConfigPath?: string; localHomeDir?: string;
  peerSsh?: PeerSshOnboarding;
  createInvitation: (req: { name?: string; rootDir?: string; hubUrl: string; kind: "ssh" }) => Promise<{ deviceId: string; inviteToken: string }>;
  onError?: (id: string, msg: string) => void; onAddFailed?: (id: string, msg: string) => void;
  redact?: (text: string) => string; platform?: NodeJS.Platform;
}

type Cred = ResolvedDeviceSshCredential;
type HubSshTarget =
  | { kind: "credential"; cred: Cred }
  | { kind: "local"; host: ResolvedLocalSshHost; extraKnownHostsPath?: string };
type SshTarget = HubSshTarget | PeerSshTarget;
type Stage = DeviceSshOnboardingStage;
type OnbStatus = DeviceSshOnboardingStatus;
const CONN_RE = /^connection-[a-f0-9-]{16,64}$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const TUNNEL_READY = "KULO-TUNNEL-READY";
const NODE_MIN = "Node.js 22.24 或更新版本";
const MANUAL_NODE = `请先手动安装 ${NODE_MIN}。`;
const DL_FAIL = (v: string) => `自动下载或校验 Node.js v${v} 失败，请检查远端主机网络连接后重试。`;
const UNPACK_FAIL = "解压 Node.js 失败，未找到可执行文件。";
const ADDING_MSG = "正在通过此 SSH 凭据接入设备，请稍候。";
const BAD_NODE_PATH = "保存的设备 Node.js 路径无效。";
const CX_CODE = "device_ssh_cancelled";
const CX_MSG = "设备接入已取消。";
const CONN_CX = "设备连接已取消。";
const STAGES = new Set<Stage>(["downloading-peer", "installing-deps", "pairing"]);
const PAUSE_CODES = new Set([
  "connection_host_untrusted", "connection_host_mismatch", "connection_not_found",
  "connection_ssh_unverified", "connection_credential_missing", "invalid_connection",
  "device_ssh_local_host_not_found",
]);

export const MANAGED_NODE_TARGETS = Object.fromEntries(
  ([
    ["linux-x64", "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463"],
    ["linux-arm64", "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85"],
    ["darwin-arm64", "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b"],
    ["darwin-x64", "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741"],
    ["win-x64", "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366"],
    ["win-arm64", "05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61"],
  ] as const).map(([key, sha256]) => {
    const win = key.startsWith("win-");
    const folder = `node-v${MANAGED_NODE_VERSION}-${key}`;
    return [key, {
      key, version: MANAGED_NODE_VERSION, platform: win ? "win32" : "posix", folder,
      archive: `${folder}.${win ? "zip" : "tar.gz"}`, sha256, binRelPath: win ? "node.exe" : "bin/node",
    }];
  }),
) as Record<ManagedNodeTargetKey, ManagedNodeTarget>;

const PREPARE_REMOTE = [
  "const net=require('node:net'),[M,m]=process.versions.node.split('.').map(Number);",
  `if(M<22||(M===22&&m<24)){console.error('接入设备需要 ${NODE_MIN}。');process.exit(1);}`,
  "const s=net.createServer();s.once('error',e=>{console.error(e.message);process.exit(1);});",
  `s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>console.log('${PREPARE_MARKER}'` +
    "+JSON.stringify({port:p,nodePath:process.execPath,platform:process.platform})));});",
].join("\n");
const EVAL_EXPR = `eval(Buffer.from(/${Buffer.from(PREPARE_REMOTE, "utf8").toString("hex")}/.source,/hex/.source).toString())`;
const powershellEncodedCommand = (script: string) =>
  `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;

export const POSIX_PREPARE_COMMAND = [
  "sh -c '",
  'ok(){ [ -x "$1" ]||return 1;V=$("$1" -v 2>/dev/null||true);',
  'case "$V" in v*)V=${V#v};;*)return 1;;esac;MAJ=${V%%.*};REST=${V#*.};MIN=${REST%%.*};',
  'case "$MAJ$MIN" in ""|*[!0-9]*)return 1;;esac;[ "$MAJ" -gt 22 ]||{ [ "$MAJ" -eq 22 ]&&[ "$MIN" -ge 24 ];};};',
  'N="";P=$(command -v node 2>/dev/null||true);[ -n "$P" ]&&ok "$P"&&N="$P";',
  `[ -z "$N" ]&&for p in "$HOME/.kulo/node/current/bin/node" "$HOME/.kulo/node/v${MANAGED_NODE_VERSION}/bin/node" `,
  '/opt/homebrew/bin/node /usr/local/bin/node /home/linuxbrew/.linuxbrew/bin/node ',
  '"$HOME/.volta/bin/node" "$HOME/.local/share/mise/shims/node" "$HOME/.asdf/shims/node" ',
  '"$HOME/.fnm/aliases/default/bin/node" "$HOME/.local/share/fnm/aliases/default/bin/node" ',
  '"$HOME/.nvm/current/bin/node" "$HOME/.local/bin/node";do ok "$p"&&{ N="$p";break;};done;',
  '[ -z "$N" ]&&for p in "$HOME"/.nvm/versions/node/v*/bin/node;do ok "$p"&&N="$p";done;',
  '[ -z "$N" ]&&[ -n "${SHELL:-}" ]&&[ -x "$SHELL" ]&&',
  '{ P=$("$SHELL" -l -c "command -v node" </dev/null 2>/dev/null|tail -n 1||true);[ -n "$P" ]&&ok "$P"&&N="$P";};',
  '[ -z "$N" ]&&{ OS=$(uname -s 2>/dev/null|tr "A-Z" "a-z"||echo unknown);',
  'ARCH=$(uname -m 2>/dev/null||echo unknown);LIBC=glibc;',
  '[ "$OS" = linux ]&&ldd --version 2>&1|grep -qi musl&&LIBC=musl;',
  'echo "KULO-NO-NODE:$OS|$ARCH|$LIBC" >&2;exit 127;};',
  `exec "$N" -e "${EVAL_EXPR}"'`,
].join("");

const WINDOWS_PREPARE_COMMAND = powershellEncodedCommand([
  "$ErrorActionPreference='Stop';$cs=@();$c=Get-Command node -ErrorAction SilentlyContinue;" +
    "if($c -and $c.Source){$cs+=$c.Source}",
  `$cs+=(Join-Path $HOME '.kulo\\node\\v${MANAGED_NODE_VERSION}\\node.exe'),` +
    "(Join-Path $HOME '.kulo\\node\\current\\node.exe')",
  "if($env:ProgramFiles){$cs+=(Join-Path $env:ProgramFiles 'nodejs\\node.exe')};" +
    "if($env:LOCALAPPDATA){$cs+=(Join-Path $env:LOCALAPPDATA 'Programs\\nodejs\\node.exe')}",
  "$f=$null;foreach($p in $cs){if(-not $p -or -not(Test-Path -LiteralPath $p)){continue};" +
    "try{$v=(& $p -v 2>$null).Trim();if($v -match '^v(\\d+)\\.(\\d+)\\.'){" +
    "$a=[int]$Matches[1];$b=[int]$Matches[2];" +
    "if($a -gt 22 -or ($a -eq 22 -and $b -ge 24)){$f=$p;break}}}catch{}}",
  "if(-not $f){$a=$env:PROCESSOR_ARCHITECTURE;" +
    "try{$a=[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()}catch{};" +
    "[Console]::Error.WriteLine(('KULO-NO-NODE:win32|'+$a.ToLowerInvariant()+'|msvc'));exit 127}",
  `& $f -e "${EVAL_EXPR}";exit $LASTEXITCODE`,
].join("\n"));

function normOs(r: string) {
  const l = r.trim().toLowerCase();
  return l === "linux" || l === "darwin" ? l : l === "win32" || /^(?:mingw|msys|cygwin)/.test(l) ? "win32" : l || "unknown";
}

function normArch(r: string) {
  const l = r.trim().toLowerCase();
  return l === "x86_64" || l === "amd64" || l === "x64" ? "x64" : l === "aarch64" || l === "arm64" ? "arm64" : l || "unknown";
}

const findMarker = (text: string, marker: string) =>
  text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith(marker))?.slice(marker.length);
export function parseNoNodeMarker(stderr: string): RemoteHostProbe | undefined {
  const p = findMarker(stderr, NO_NODE_MARKER);
  if (p === undefined) return;
  const [os = "", arch = "", libc = ""] = p.split("|");
  return { os: normOs(os), arch: normArch(arch), libc: libc.trim().toLowerCase() || "unknown" };
}

export const extractBootstrapError = (stderr: string) => findMarker(stderr, BOOTSTRAP_ERR_MARKER)?.trim() || undefined;
export function resolveManagedNodeTarget(probe: RemoteHostProbe): ManagedNodeTarget {
  const os = normOs(probe.os);
  const arch = normArch(probe.arch);
  if (os === "linux" && probe.libc === "musl") {
    fail(`远端主机使用 musl libc（如 Alpine Linux），暂不支持自动安装官方 Node.js，${MANUAL_NODE}`, "device_ssh_node_unsupported");
  }
  const key = `${os === "win32" ? "win" : os}-${arch}` as ManagedNodeTargetKey;
  if (!Object.hasOwn(MANAGED_NODE_TARGETS, key)) {
    fail(`远端主机系统架构（${os}/${arch}）暂不支持自动安装 Node.js，${MANUAL_NODE}`, "device_ssh_node_unsupported");
  }
  return MANAGED_NODE_TARGETS[key];
}

export function buildPosixNodeBootstrapCommand(t: ManagedNodeTarget, mirrors: readonly string[] = NODE_DIST_MIRRORS): string {
  if (t.platform !== "posix") throwErr("内部错误：POSIX 自动安装仅支持 Linux/macOS 目标。");
  const entries = mirrors
    .map((b, i) => `"${i === Math.max(mirrors.length - 1, 0) ? "1" : "0"}|${b.replace(/\/+$/, "")}/v${t.version}/${t.archive}"`)
    .join(" ");
  if (entries.includes("'")) throwErr("Node.js 下载地址包含不受支持的字符。");
  return [
    "sh -c '",
    `set -eu;umask 077;be(){ echo "${BOOTSTRAP_ERR_MARKER}$1" >&2;exit 1;};`,
    `ROOT="$HOME/.kulo/node";DEST="$ROOT/v${t.version}";CUR="$ROOT/current";mkdir -p "$ROOT";chmod 700 "$HOME/.kulo" "$ROOT";`,
    'DL="";if command -v curl >/dev/null 2>&1;then DL=curl;elif command -v wget >/dev/null 2>&1;then DL=wget;',
    'else be "远端主机未安装 curl 或 wget，无法自动下载 Node.js。";fi;',
    'command -v tar >/dev/null 2>&1||be "远端主机未安装 tar，无法自动解压 Node.js。";',
    'HASH="";if command -v sha256sum >/dev/null 2>&1;then HASH=sha256sum;',
    'elif command -v shasum >/dev/null 2>&1;then HASH=shasum;elif command -v openssl >/dev/null 2>&1;then HASH=openssl;',
    'else be "远端主机缺少 SHA-256 校验工具，已取消自动安装 Node.js。";fi;',
    'dl(){ if [ "$DL" = curl ];then if [ "$3" = "1" ];then ',
    'curl -fSL --connect-timeout 15 --speed-limit 20480 --speed-time 20 --max-time 165 -o "$2" "$1";',
    'else curl -fSL --connect-timeout 15 --speed-limit 102400 --speed-time 12 --max-time 90 -o "$2" "$1";fi;',
    'else wget -q --timeout=15 --tries=1 -O "$2" "$1";fi;};',
    'sha(){ if [ "$HASH" = sha256sum ];then sha256sum "$1"|cut -d " " -f 1;',
    'elif [ "$HASH" = shasum ];then shasum -a 256 "$1"|cut -d " " -f 1;',
    'else openssl dgst -sha256 "$1"|sed "s/^.* //";fi;};',
    'if [ ! -x "$DEST/bin/node" ]||! "$DEST/bin/node" -v >/dev/null 2>&1;then ',
    'TMP=$(mktemp -d "$ROOT/.install-XXXXXX");trap "rm -rf \\"\\$TMP\\"" EXIT;',
    'trap "rm -rf \\"\\$TMP\\"; exit 143" INT TERM HUP;OK=0;',
    `for E in ${entries};do IS_LAST=\${E%%|*};U=\${E#*|};rm -f "$TMP/node.tgz";`,
    'if dl "$U" "$TMP/node.tgz" "$IS_LAST" 2>/dev/null;then ',
    `GOT=$(sha "$TMP/node.tgz" 2>/dev/null|tr "A-Z" "a-z"||true);if [ "$GOT" = "${t.sha256}" ];then OK=1;break;fi;fi;done;`,
    `[ "$OK" = 1 ]||be "${DL_FAIL(t.version)}";`,
    `mkdir -p "$TMP/x";tar -xzf "$TMP/node.tgz" -C "$TMP/x";EXT="$TMP/x/${t.folder}";`,
    `[ -x "$EXT/bin/node" ]||be "${UNPACK_FAIL}";`,
    `"$EXT/bin/node" -v >/dev/null 2>&1||be "远端主机无法运行官方 Node.js（可能缺少 glibc 兼容版本），${MANUAL_NODE}";`,
    'rm -rf "$DEST.old";[ -e "$DEST" ]&&mv "$DEST" "$DEST.old";mv "$EXT" "$DEST";',
    'rm -rf "$DEST.old" "$TMP";trap - EXIT INT TERM HUP;fi;',
    `ln -sfn "$DEST" "$CUR";exec "$DEST/bin/node" -e "${EVAL_EXPR}"'`,
  ].join("");
}

export function buildWindowsNodeBootstrapCommand(t: ManagedNodeTarget, mirrors: readonly string[] = NODE_DIST_MIRRORS): string {
  if (t.platform !== "win32") throwErr("内部错误：Windows 自动安装仅支持 Windows 目标。");
  const urls = mirrors.map((b) => `'${`${b.replace(/\/+$/, "")}/v${t.version}/${t.archive}`.replaceAll("'", "''")}'`).join(",");
  return powershellEncodedCommand([
    `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';` +
      `function be($m){[Console]::Error.WriteLine('${BOOTSTRAP_ERR_MARKER}'+$m);exit 1};` +
      "function tp($p){Test-Path -LiteralPath $p}",
    "try{[Net.ServicePointManager]::SecurityProtocol=" +
      "[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12}catch{}",
    `$R=Join-Path $HOME '.kulo\\node';$D=Join-Path $R 'v${t.version}';` +
      "$E=Join-Path $D 'node.exe';New-Item -ItemType Directory -Force -Path $R|Out-Null;$need=$true",
    "if(tp $E){try{& $E -v *>$null;if($LASTEXITCODE -eq 0){$need=$false}}catch{}}",
    "if($need){$T=Join-Path $R ('.install-'+[Guid]::NewGuid().ToString('N'));" +
      "New-Item -ItemType Directory -Force -Path $T|Out-Null;try{",
    `$Z=Join-Path $T 'node.zip';$ok=$false;foreach($u in @(${urls})){` +
      "if(tp $Z){Remove-Item -LiteralPath $Z -Force};" +
      "try{Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $Z -TimeoutSec 180;" +
      `if((Get-FileHash -LiteralPath $Z -Algorithm SHA256).Hash.ToLowerInvariant() -eq '${t.sha256}')` +
      "{$ok=$true;break}}catch{}}",
    `if(-not $ok){be '${DL_FAIL(t.version)}'}`,
    `$X=Join-Path $T 'x';Expand-Archive -LiteralPath $Z -DestinationPath $X -Force;` +
      `$ED=Join-Path $X '${t.folder}';$EN=Join-Path $ED 'node.exe'`,
    `if(-not(tp $EN)){be '${UNPACK_FAIL}'}`,
    `& $EN -v *>$null;if($LASTEXITCODE -ne 0){be '远端主机无法运行官方 Node.js，${MANUAL_NODE}'}`,
    "if(tp $D){Remove-Item -LiteralPath $D -Recurse -Force};Move-Item -LiteralPath $ED -Destination $D",
    "}finally{if(tp $T){Remove-Item -LiteralPath $T -Recurse -Force -ErrorAction SilentlyContinue}}}",
    `& $E -e "${EVAL_EXPR}";exit $LASTEXITCODE`,
  ].join("\n"));
}

function fail(msg: string, code = "device_ssh_error", status = 400): never { throw new KuloHttpError(status, code, msg); }
function cancelled(msg = CX_MSG): never { fail(msg, CX_CODE, 409); }
function throwErr(m: string): never { throw new Error(m); }
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown) => (isRecord(e) && typeof e.code === "string" ? e.code : undefined);
const validPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65_535;
export const isCredentialDeviceSshRecord = (v: unknown): v is CredentialDeviceSshRecord =>
  isRecord(v) && v.sshSourceDeviceId === undefined && v.sshConfigHost === undefined && typeof v.connectionId === "string" && CONN_RE.test(v.connectionId);
export const isLocalConfigDeviceSshRecord = (v: unknown): v is LocalConfigDeviceSshRecord =>
  isRecord(v) && v.connectionId === undefined && isValidLocalSshAlias(v.sshConfigHost)
    && (v.sshSourceDeviceId === undefined || isValidSshSourceDeviceId(v.sshSourceDeviceId));
export const sshTargetKey = (req: DeviceSshAddRequest): string =>
  req.connectionId ?? (req.sshSourceDeviceId ? `peer:${req.sshSourceDeviceId}:${req.sshConfigHost}` : `local:${req.sshConfigHost ?? ""}`);

export function validateDeviceSshAddRequest(v: DeviceSshAddRequest): DeviceSshAddRequest {
  if (!isRecord(v)) fail("请选择 SSH 主机或已验证的 SSH 凭据。");
  const connectionId = typeof v.connectionId === "string" ? v.connectionId.trim() : "";
  const sshConfigHost = typeof v.sshConfigHost === "string" ? v.sshConfigHost.trim() : "";
  const sshSourceDeviceId = v.sshSourceDeviceId;
  if (sshSourceDeviceId !== undefined && (!isValidSshSourceDeviceId(sshSourceDeviceId) || !sshConfigHost || v.connectionId !== undefined)) {
    fail("所选 SSH 配置来源无效，请重新选择设备。", "device_ssh_invalid_source");
  }
  if (connectionId && sshConfigHost) fail("请仅选择一种 SSH 连接来源。");
  if (!connectionId && !sshConfigHost) fail("请选择有效的 SSH 凭据或本机 SSH 主机。");
  if (connectionId && !CONN_RE.test(connectionId)) fail("请选择有效的 SSH 凭据。");
  if (sshConfigHost && !isValidLocalSshAlias(sshConfigHost)) fail("无效的本机 SSH 主机名。");
  const name = typeof v.name === "string" ? v.name.trim() : undefined;
  if (name && (name.length > 100 || CTRL_RE.test(name))) fail("设备名称无效。");
  const rootDir = typeof v.rootDir === "string" ? v.rootDir.trim() : undefined;
  if (rootDir && (rootDir.length > 4096 || CTRL_RE.test(rootDir))) fail("设备工作目录无效。");
  return compact({
    connectionId: connectionId || undefined, sshConfigHost: sshConfigHost || undefined, sshSourceDeviceId,
    name: name || undefined, rootDir: rootDir || undefined,
  });
}

export function remoteNodeCommand(nodePath: string, shell?: RemoteSshShell): string {
  if (typeof nodePath !== "string" || !nodePath || nodePath.length > 4096 || CTRL_RE.test(nodePath)) throwErr(BAD_NODE_PATH);
  if (shell !== undefined && shell !== "cmd" && shell !== "powershell" && shell !== "git-bash") throwErr("保存的设备 SSH Shell 无效。");
  if (shell === "cmd" || shell === "powershell") {
    const winAbs = (/^[a-zA-Z]:[\\/]/.test(nodePath) || nodePath.startsWith("\\\\")) && path.win32.isAbsolute(nodePath);
    if (!winAbs || /"/.test(nodePath) || (shell === "cmd" && /[%!]/.test(nodePath))) throwErr(BAD_NODE_PATH);
    return shell === "powershell" ? `& '${nodePath.replaceAll("'", "''")}'` : `"${nodePath}"`;
  }
  const ok = shell === "git-bash" ? path.posix.isAbsolute(nodePath) || path.win32.isAbsolute(nodePath) : path.posix.isAbsolute(nodePath);
  if (!ok) throwErr(BAD_NODE_PATH);
  return `'${nodePath.replaceAll("'", "'\\''")}'`;
}

export function buildRemoteNodeEvalCommand(nodePath: string, expr: string, shell?: RemoteSshShell) {
  if (!expr || /["$`\\\s\x00-\x1f\x7f]/.test(expr)) throwErr("远端 Node 执行表达式包含不受支持的字符。");
  return `${remoteNodeCommand(nodePath, shell)} -e "${expr}"`;
}

const buildRemoteNodeBase64Command = (p: string, s: string, sh?: RemoteSshShell) =>
  buildRemoteNodeEvalCommand(p, `eval(Buffer.from('${Buffer.from(s, "utf8").toString("base64")}','base64').toString())`, sh);

export const INSTALL_REMOTE = [
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');",
  "function rl(){return new Promise((res,rej)=>{let b='',d=false;const end=(fn,v)=>{if(!d){d=true;clearTimeout(t);" +
    "process.stdin.off('data',od);process.stdin.off('end',oe);process.stdin.off('error',ox);fn(v);}};" +
    "const t=setTimeout(()=>{process.stdin.destroy();end(rej,new Error('等待设备配对参数超时。'));},10000);" +
    "const oe=()=>b.trim()?end(res,b.trim()):end(rej,new Error('未收到设备配对参数。'));" +
    "const ox=e=>end(rej,e);" +
    "const od=c=>{if(d)return;b+=c.toString('utf8');if(Buffer.byteLength(b,'utf8')>16384){" +
    "process.stdin.destroy();end(rej,new Error('设备配对参数过长。'));return;}" +
    "const i=b.indexOf('\\n');if(i!==-1)end(res,b.slice(0,i).replace(/\\r$/,''));};" +
    "process.stdin.on('data',od);process.stdin.once('end',oe);" +
    "process.stdin.once('error',ox);process.stdin.resume();});}",
  "(async()=>{",
  "  const cfg=JSON.parse(await rl());",
  "  if(!cfg||typeof cfg.hubUrl!=='string'||typeof cfg.inviteToken!=='string')" +
    "throw new Error('设备配对参数无效。');",
  "  const win=process.platform==='win32',dr=()=>{},fa=new AbortController();" +
    "let cx=false,dn=false,ac=null,kt=null;",
  "  const kc=()=>{const ch=ac;if(!ch||!ch.pid||ch.exitCode!==null||ch.signalCode!==null)return;" +
    "if(win){const r=process.env.SystemRoot||process.env.windir;" +
    "cp.spawn(r?path.join(r,'System32','taskkill.exe'):'taskkill.exe',['/pid',String(ch.pid),'/T','/F']," +
    "{stdio:'ignore',windowsHide:true}).on('error',()=>{try{ch.kill();}catch{}});return;}" +
    "try{process.kill(-ch.pid,'SIGTERM');}catch{try{ch.kill('SIGTERM');}catch{}}" +
    "if(!kt){kt=setTimeout(()=>{try{process.kill(-ch.pid,'SIGKILL');}catch{" +
    "try{ch.kill('SIGKILL');}catch{}}},1000);kt.unref();}};",
  "  const cancel=()=>{if(dn||cx)return;cx=true;fa.abort();kc();};",
  "  for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,cancel);",
  "  if(cfg.watchStdin===true){process.stdin.on('data',dr);" +
    "for(const e of ['end','close','error'])process.stdin.once(e,cancel);" +
    "process.stdin.unref?.();if(process.stdin.readableEnded||process.stdin.destroyed)cancel();}" +
    "else{process.stdin.pause();process.stdin.destroy();}",
  "  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kulo-join-'));",
  "  try{",
  "    if(cx)throw new Error('设备安装已取消。');if(!win)fs.chmodSync(dir,0o700);",
  "    const f=path.join(dir,win?'install.ps1':'install.sh');",
  "    const r=await fetch(new URL((cfg.apiPrefix===true?'/api':'')+(win?'/connect/install.ps1':'/connect/install.sh'),cfg.hubUrl)," +
    "{redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(30000),fa.signal])});",
  "    if(!r.ok)throw new Error('无法下载设备安装程序：HTTP '+r.status);",
  "    fs.writeFileSync(f,await r.text(),{mode:0o700});if(cx)throw new Error('设备安装已取消。');",
  "    const env={...process.env,KULO_PEER_INVITE:cfg.inviteToken,KULO_INSTALL_PROGRESS:'1'};",
  "    const pk=Object.keys(env).find(k=>k.toLowerCase()==='path')||'PATH';" +
    "env[pk]=path.dirname(process.execPath)+path.delimiter+(env[pk]||'');",
  "    const c=cp.spawn(win?'powershell.exe':'sh'," +
    "win?['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',f,cfg.hubUrl]:[f,cfg.hubUrl]," +
    "{stdio:['ignore','pipe','pipe'],detached:!win,windowsHide:true,env});",
  "    ac=c;c.stdout.pipe(process.stdout);c.stderr.pipe(process.stderr);if(cx)kc();",
  "    const code=await new Promise((r,j)=>{c.once('error',j);c.once('close',r);});dn=true;",
  "    if(cx)throw new Error('设备安装已取消。');if(code!==0)throw new Error('设备安装程序退出：'+code);",
  "  }finally{dn=true;if(kt)clearTimeout(kt);" +
    "for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.off(s,cancel);" +
    "process.stdin.off('data',dr);for(const e of ['end','close','error'])process.stdin.off(e,cancel);" +
    "try{process.stdin.destroy();}catch{}fs.rmSync(dir,{recursive:true,force:true});}",
  "})().catch(e=>{console.error(e&&e.message?e.message:String(e));process.exitCode=1;});",
].join("\n");

function parsePrepared(stdout: string) {
  const raw = findMarker(stdout, PREPARE_MARKER);
  if (!raw) throwErr("无法读取设备的 Node.js 环境信息。");
  let p: { port?: unknown; nodePath?: unknown; platform?: unknown };
  try { p = JSON.parse(raw); }
  catch { throwErr("无法读取设备的 Node.js 环境信息。"); }
  if (typeof p.port !== "number" || !validPort(p.port)) throwErr("设备返回了无效的连接端口。");
  if (typeof p.nodePath !== "string" || !p.nodePath) throwErr("设备未返回 Node.js 的完整路径。");
  if (typeof p.platform !== "string" || !p.platform) throwErr("设备未返回操作系统类型。");
  return { port: p.port, nodePath: p.nodePath, platform: p.platform };
}

const FAIL_NOISE_RE = /^(?:KULO-INSTALL-STAGE:|KULO-PREPARE-JSON:|KULO-NO-NODE:|KULO-TUNNEL-READY\b|At .+:\d+ char:\d+|\+\s+(?:CategoryInfo\s*:|FullyQualifiedErrorId\s*:|~+$|\.\.\.\s|if\s*\(\$LASTEXITCODE\b)|npm (?:error|ERR!)(?:\s*$|\s+(?:A complete log of this run|notarget (?:In most cases|a package version)|For a full report)\b))/i;
const FAIL_WRAPPER_RE = /^(?:设备安装程序退出：\d+|Kulo (?:runtime dependency installation|device pairing) failed\.)$/;
const cleanFailLines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !FAIL_NOISE_RE.test(l));
export function summarizeSshFailure(out: string, err: string, fb: string): string {
  const errLines = cleanFailLines(err), outLines = cleanFailLines(out);
  const detail = errLines.filter((l) => !FAIL_WRAPPER_RE.test(l));
  const picked = detail.length ? detail : outLines.length ? outLines : errLines;
  return picked.slice(-3).join(" ").slice(0, 400) || fb;
}
interface Tunnel {
  record: DeviceSshRecord; child?: ChildProcessWithoutNullStreams; timer?: NodeJS.Timeout;
  peer?: PeerSshTunnel; opening?: AbortController;
  attempts: number; reconnect: boolean; stopped: boolean; paused: boolean; connected: boolean;
}

interface ActiveAdd { ac: AbortController; cancelling: boolean; done: Promise<void>; progress: OnbStatus }

export class DeviceSshConnector {
  readonly #p: NodeJS.Platform;
  readonly #t = new Map<string, Tunnel>();
  readonly #a = new Map<string, ActiveAdd>();
  readonly #b = new Set<AbortController>();
  #gen = 0;
  #closed = false;
  constructor(private readonly o: DeviceSshConnectorOptions) { this.#p = o.platform ?? process.platform; }

  isAddingConnection(id: string) { return this.#a.has(id); }

  listOnboardingProgress(): OnbStatus[] { return [...this.#a.values()].filter((a) => !a.cancelling).map((a) => ({ ...a.progress })); }

  #assertActive(gen: number, sig?: AbortSignal) { if (this.#closed || gen !== this.#gen || sig?.aborted) cancelled(); }
  async #waitCancel(ex: ActiveAdd, sig?: AbortSignal) {
    if (!ex.cancelling) fail(ADDING_MSG, "device_ssh_adding", 409);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([ex.done, new Promise<void>((res) => {
        timer = setTimeout(res, 3_500).unref();
        if (sig?.aborted) return res();
        if (sig) sig.addEventListener("abort", (onAbort = () => res()), { once: true });
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      if (sig && onAbort) sig.removeEventListener("abort", onAbort);
    }
    if (sig?.aborted) cancelled();
  }

  #redact(text: string, tok?: string) {
    const clean = tok ? text.replaceAll(tok, "[配对凭证]") : text;
    return this.o.redact ? this.o.redact(clean) : clean;
  }

  #classify(r: HubSshTarget, input: { error?: unknown; exitCode?: number; stderr?: string; output?: string }) {
    if (r.kind === "local") {
      const d = classifyLocalSshFailure({ ...input, host: r.host.hostname, platform: this.#p });
      const status = d.code === "connection_cancelled" ? 408 : d.code === "connection_host_untrusted" || d.code === "connection_host_mismatch" ? 409 : 400;
      return new KuloHttpError(status, d.code, d.message);
    }
    const d = classifySshExecutionFailure({
      ...input, host: r.cred.connection.host, authMethod: r.cred.secrets.privateKey ? "private-key" : "password", platform: this.#p,
    });
    return new KuloHttpError(d.code === "connection_cancelled" ? 408 : 400, d.code, d.message);
  }

  #authBase(r: Cred, timeoutMs: number, signal?: AbortSignal) {
    return {
      host: r.connection.host!, port: r.connection.port ?? 22, username: r.connection.username!,
      secrets: r.secrets, knownHostsPath: r.knownHostsPath, timeoutMs, disablePty: true, platform: this.#p, signal,
    } as const;
  }

  #peer() {
    return this.o.peerSsh ?? fail("SSH 来源设备暂不可用。", "connection_device_unsupported", 409);
  }

  async #resolveConfig(alias: string, sourceId?: string, signal?: AbortSignal): Promise<SshTarget> {
    if (sourceId !== undefined) return this.#peer().target(sourceId, alias);
    if (this.#p === "win32") fail("此环境暂不支持本机 ~/.ssh/config 接入。", "connection_ssh_platform_unavailable");
    const host = this.o.resolveLocalHost
      ? await this.o.resolveLocalHost(alias, signal)
      : await resolveLocalSshHost(alias, { homeDir: this.o.localHomeDir, sshConfigPath: this.o.localSshConfigPath, platform: this.#p, signal });
    if (!host) fail(`在本机 ~/.ssh/config 中找不到主机「${alias}」。`, "device_ssh_local_host_not_found", 404);
    return { kind: "local", host, extraKnownHostsPath: this.o.getLocalKnownHostsPath?.() };
  }

  async #prepareSession(
    r: HubSshTarget,
    opts: { timeoutMs: number; forwardingMode: "none" | "reverse-tunnel"; reverseForward?: { remotePort: number; hubPort: number }; serverAliveIntervalSec?: number; serverAliveCountMax?: number; signal?: AbortSignal },
  ) {
    if (r.kind === "local") {
      return {
        environment: localSshProcessEnv(this.o.localHomeDir),
        args: buildLocalSshArgs({
          alias: r.host.alias, forwardingMode: opts.forwardingMode, reverseForward: opts.reverseForward,
          disablePty: true, serverAliveIntervalSec: opts.serverAliveIntervalSec, serverAliveCountMax: opts.serverAliveCountMax,
          extraKnownHostsPath: r.extraKnownHostsPath, baseKnownHostsFiles: r.host.knownHostsFiles,
          sshConfigPath: resolveExplicitSshConfigPath(this.o.localHomeDir, this.o.localSshConfigPath),
        }),
        cleanup: async () => {},
      };
    }
    return prepareSshAuthSession({
      ...this.#authBase(r.cred, opts.timeoutMs, opts.signal), forwardingMode: opts.forwardingMode,
      reverseForward: opts.reverseForward, serverAliveIntervalSec: opts.serverAliveIntervalSec, serverAliveCountMax: opts.serverAliveCountMax,
    });
  }

  async #runSsh(
    r: SshTarget, cmd: string,
    opts: { timeoutMs: number; input?: string; rawInput?: boolean; keepStdinOpen?: boolean; onStdoutLine?: (l: string) => void; signal?: AbortSignal },
    peerTunnel?: PeerSshTunnel,
  ) {
    if (r.kind === "peer") return this.#peer().run(r, cmd, opts, peerTunnel);
    const auth = await this.#prepareSession(r, { timeoutMs: opts.timeoutMs, forwardingMode: "none", signal: opts.signal });
    const res = await captureSshProcess("ssh", [...auth.args, cmd], { environment: auth.environment, ...opts }).finally(() => auth.cleanup());
    if (res.exitCode === 255) throw this.#classify(r, res);
    return res;
  }

  async #runBootstrap(r: SshTarget, cmd: string, signal: AbortSignal, onStage?: (s: Stage) => void) {
    onStage?.("installing-node");
    const b = await this.#runSsh(r, cmd, { timeoutMs: 240_000, signal });
    if (b.exitCode !== 0 || !b.stdout.includes(PREPARE_MARKER)) {
      const fb = `自动安装远端 Node.js 失败，请检查远端主机网络后重试，或手动安装 ${NODE_MIN}。`;
      fail(extractBootstrapError(b.stderr) ?? summarizeSshFailure(b.stdout, b.stderr, fb), "device_ssh_node_bootstrap_failed");
    }
    return parsePrepared(b.stdout);
  }

  #requireProbe(stderr: string) {
    return parseNoNodeMarker(stderr) ?? fail(`远端主机未找到 Node.js，请先安装 ${NODE_MIN}。`, "device_ssh_node_missing");
  }

  async #bootWin(r: SshTarget, signal: AbortSignal, onStage?: (s: Stage) => void, prior?: { stdout: string; stderr: string }) {
    const w = await this.#runSsh(r, WINDOWS_PREPARE_COMMAND, { timeoutMs: 30_000, signal });
    if (w.exitCode === 0 && w.stdout.includes(PREPARE_MARKER)) return parsePrepared(w.stdout);
    if (w.exitCode === 127 && w.stderr.includes("KULO-NO-NODE")) {
      return this.#runBootstrap(r, buildWindowsNodeBootstrapCommand(resolveManagedNodeTarget(this.#requireProbe(w.stderr))), signal, onStage);
    }
    const fb = summarizeSshFailure(w.stdout, w.stderr, `无法读取设备的 Node.js 环境信息，请确认已安装 ${NODE_MIN}。`);
    fail(prior ? summarizeSshFailure(prior.stdout, prior.stderr, fb) : fb, "device_ssh_prepare_failed");
  }

  async #prepare(r: SshTarget, signal: AbortSignal, onStage?: (s: Stage) => void) {
    const px = await this.#runSsh(r, POSIX_PREPARE_COMMAND, { timeoutMs: 30_000, signal });
    let prep: { port: number; nodePath: string; platform: string };
    if (px.exitCode === 0 && px.stdout.includes(PREPARE_MARKER)) prep = parsePrepared(px.stdout);
    else if (px.exitCode === 127 && px.stderr.includes("KULO-NO-NODE")) {
      const p = this.#requireProbe(px.stderr);
      prep = p.os === "win32"
        ? await this.#bootWin(r, signal, onStage)
        : await this.#runBootstrap(r, buildPosixNodeBootstrapCommand(resolveManagedNodeTarget(p)), signal, onStage);
    } else prep = await this.#bootWin(r, signal, onStage, px);
    let remoteShell: RemoteSshShell | undefined;
    if (prep.platform === "win32") {
      const p = await this.#runSsh(r, "echo %OS% $PSVersionTable.PSVersion", { timeoutMs: 15_000, signal });
      remoteShell = p.stdout.includes("Windows_NT") ? "cmd" : !p.stdout.includes(".PSVersion") ? "powershell" : "git-bash";
    }
    remoteNodeCommand(prep.nodePath, remoteShell);
    return compact({ port: prep.port, nodePath: prep.nodePath, remoteShell });
  }

  #kill(t: Tunnel) {
    t.connected = false;
    this.#stopTimer(t);
    t.opening?.abort();
    t.peer?.close();
    t.child?.stdin.end();
    t.child?.kill();
  }

  async add(
    raw: DeviceSshAddRequest,
    opts?: { signal?: AbortSignal; jobId?: string; onProgress?: (p: OnbStatus) => void },
  ): Promise<DeviceSshRecord> {
    if (this.#closed) fail("设备连接服务已关闭。", "device_ssh_closed", 503);
    const gen = this.#gen;
    const req = validateDeviceSshAddRequest(raw);
    const key = sshTargetKey(req);
    if (opts?.signal?.aborted) cancelled();
    const ex = this.#a.get(key);
    if (ex) {
      await this.#waitCancel(ex, opts?.signal);
      this.#assertActive(gen);
      if (this.#a.has(key)) fail(ADDING_MSG, "device_ssh_adding", 409);
    }
    if (req.connectionId) {
      const bound = this.o.findBoundDevice?.(req.connectionId);
      if (bound) fail(`此 SSH 凭据已关联设备「${bound.name}」，请勿重复添加。`, "device_ssh_credential_bound", 409);
    } else if (req.sshConfigHost) {
      const bound = this.o.findBoundLocalHost?.(req.sshConfigHost, req.sshSourceDeviceId);
      if (bound) fail(`此 SSH 主机已关联设备「${bound.name}」，请勿重复添加。`, "device_ssh_local_host_bound", 409);
    }
    const ac = new AbortController();
    const sig = ac.signal;
    const startedAt = Date.now();
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    const progress: OnbStatus = compact({
      connectionId: req.connectionId, sshConfigHost: req.sshConfigHost, sshSourceDeviceId: req.sshSourceDeviceId,
      stage: "probing" as const, startedAt, updatedAt: startedAt, jobId: opts?.jobId,
    });
    const active: ActiveAdd = { ac, cancelling: false, done, progress };
    this.#a.set(key, active);
    this.#b.add(ac);
    const setStage = (stage: Stage, nextId?: string) => {
      progress.stage = stage;
      progress.updatedAt = Date.now();
      if (nextId) progress.deviceId = nextId;
      opts?.onProgress?.({ ...progress });
    };
    const onAbort = () => {
      active.cancelling = true;
      ac.abort();
    };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts?.signal?.aborted) onAbort();
    let deviceId: string | undefined;
    let inviteToken: string | undefined;
    try {
      this.#assertActive(gen, sig);
      const target: SshTarget = req.connectionId
        ? { kind: "credential", cred: await this.o.credentials.resolveVerified(req.connectionId) }
        : await this.#resolveConfig(req.sshConfigHost!, req.sshSourceDeviceId, sig);
      this.#assertActive(gen, sig);
      const prep = await this.#prepare(target, sig, setStage);
      this.#assertActive(gen, sig);
      const hubUrl = `http://127.0.0.1:${prep.port}`;
      const defaultName = target.kind === "credential" ? target.cred.connection.name : req.sshConfigHost;
      ({ deviceId, inviteToken } = await this.o.createInvitation({ name: req.name ?? defaultName, rootDir: req.rootDir, hubUrl, kind: "ssh" }));
      this.#assertActive(gen, sig);
      setStage("opening-tunnel", deviceId);
      const record: DeviceSshRecord = req.connectionId
        ? compact({
          deviceId, connectionId: req.connectionId, remotePort: prep.port, remoteNodePath: prep.nodePath,
          remoteShell: prep.remoteShell, name: req.name, rootDir: req.rootDir,
        })
        : compact({
          deviceId, sshConfigHost: req.sshConfigHost!, sshSourceDeviceId: req.sshSourceDeviceId,
          resolvedHost: target.kind === "local" ? target.host.hostname : undefined,
          remotePort: prep.port, remoteNodePath: prep.nodePath, remoteShell: prep.remoteShell, name: req.name, rootDir: req.rootDir,
        });
      const tunnel: Tunnel = { record, attempts: 0, reconnect: false, stopped: false, paused: false, connected: false };
      this.#t.set(deviceId, tunnel);
      await this.#openTunnel(tunnel, target, sig);
      this.#assertActive(gen, sig);
      if (!tunnel.connected) fail("设备接入过程中 SSH 隧道已断开，请重试。", "device_ssh_tunnel_closed", 502);
      setStage("downloading-peer");
      const res = await this.#runSsh(target, buildRemoteNodeBase64Command(record.remoteNodePath, INSTALL_REMOTE, record.remoteShell), {
        timeoutMs: 330_000, input: `${JSON.stringify({ hubUrl, inviteToken, watchStdin: true, apiPrefix: target.kind === "peer" || undefined })}\n`,
        rawInput: true, keepStdinOpen: true, signal: sig,
        onStdoutLine: (l) => {
          const t = l.trim();
          if (!t.startsWith(INSTALL_STAGE_MARKER)) return;
          const st = t.slice(INSTALL_STAGE_MARKER.length).trim() as Stage;
          if (STAGES.has(st)) setStage(st);
        },
      }, tunnel.peer);
      if (res.exitCode !== 0) fail(summarizeSshFailure(res.stdout, res.stderr, `设备安装程序退出：${res.exitCode}`), "device_ssh_install_failed");
      this.#assertActive(gen, sig);
      if (tunnel.stopped) cancelled();
      if (!tunnel.connected) fail("设备接入过程中 SSH 隧道已断开，请重试。", "device_ssh_tunnel_closed", 502);
      tunnel.reconnect = true;
      return record;
    } catch (e) {
      if (deviceId) this.remove(deviceId);
      const aborted = sig.aborted || opts?.signal?.aborted || this.#closed || gen !== this.#gen || (e instanceof Error && e.name === "AbortError");
      const code = aborted ? CX_CODE : errCode(e);
      const detail = this.#redact(aborted ? CX_MSG : errMsg(e), inviteToken);
      if (deviceId) (this.o.onAddFailed ?? this.o.onError)?.(deviceId, detail);
      if (aborted) fail(detail, CX_CODE, 409);
      if (code && (code.startsWith("connection_") || code.startsWith("device_ssh_"))) {
        fail(detail, code, isRecord(e) && typeof e.status === "number" ? e.status : 400);
      }
      throw new KuloHttpError(400, "device_ssh_add_failed", `SSH 设备接入失败：${detail}`);
    } finally {
      opts?.signal?.removeEventListener("abort", onAbort);
      this.#b.delete(ac);
      if (this.#a.get(key) === active) this.#a.delete(key);
      resolveDone();
    }
  }

  async #openTunnel(t: Tunnel, initial?: SshTarget, sig?: AbortSignal): Promise<void> {
    const rec = t.record;
    const dead = () => this.#closed || t.stopped || sig?.aborted || this.#t.get(rec.deviceId) !== t;
    if (this.#closed || t.stopped || sig?.aborted) cancelled(CONN_CX);
    const hubPort = typeof this.o.hubPort === "function" ? this.o.hubPort() : this.o.hubPort;
    if (!validPort(rec.remotePort) || !validPort(hubPort)) fail("SSH 转发端口无效。", "device_ssh_invalid_port");
    const resolved: SshTarget = initial ?? (isCredentialDeviceSshRecord(rec)
      ? { kind: "credential", cred: await this.o.credentials.resolveForRestore(rec.connectionId) }
      : await this.#resolveConfig(rec.sshConfigHost, rec.sshSourceDeviceId, sig));
    if (dead()) cancelled(CONN_CX);
    const cmd = buildRemoteNodeEvalCommand(rec.remoteNodePath, `console.log('${TUNNEL_READY}');process.stdin.resume()`, rec.remoteShell);
    if (resolved.kind === "peer") {
      const opening = t.opening = new AbortController();
      const signal = sig ? AbortSignal.any([sig, opening.signal]) : opening.signal;
      const peer = await this.#peer().open(resolved, rec.remotePort, cmd, signal).finally(() => { t.opening = undefined; });
      if (dead()) { peer.close(); cancelled(CONN_CX); }
      t.peer = peer;
      t.connected = true;
      t.attempts = 0;
      void peer.closed.then((error) => {
        if (t.peer !== peer) return;
        t.peer = undefined;
        t.connected = false;
        if (!t.stopped && t.reconnect && !t.paused && !this.#closed) this.#handleFail(t, error);
      });
      return;
    }
    const auth = await this.#prepareSession(resolved, {
      timeoutMs: 45_000, forwardingMode: "reverse-tunnel", reverseForward: { remotePort: rec.remotePort, hubPort },
      serverAliveIntervalSec: 15, serverAliveCountMax: 3, signal: sig,
    });
    if (dead()) {
      await auth.cleanup();
      cancelled(CONN_CX);
    }
    return new Promise((resolve, reject) => {
      const ch = spawn("ssh", [...auth.args, cmd], { stdio: ["pipe", "pipe", "pipe"], env: auth.environment, windowsHide: true });
      t.child = ch;
      const st = { ready: false, settled: false, stdout: "", stderr: "" };
      const cleanup = () => {
        clearTimeout(timer);
        if (sig && onAbort) sig.removeEventListener("abort", onAbort);
      };
      const failStart = (e: Error) => {
        cleanup();
        void auth.cleanup();
        if (st.settled) return;
        st.settled = true;
        reject(e);
      };
      const onAbort = sig ? () => {
        ch.stdin.end();
        ch.kill();
        failStart(new KuloHttpError(409, CX_CODE, CX_MSG));
      } : undefined;
      if (sig && onAbort) sig.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        ch.kill();
        failStart(new KuloHttpError(408, "connection_cancelled", "SSH 反向隧道建立超时。"));
      }, 45_000).unref();
      ch.stdout.on("data", (c: Buffer) => {
        st.stdout = (st.stdout + c.toString("utf8")).slice(-2048);
        if (st.ready || !st.stdout.includes(TUNNEL_READY)) return;
        st.ready = st.settled = t.connected = true;
        t.attempts = 0;
        cleanup();
        void auth.cleanup();
        resolve();
      });
      ch.stderr.on("data", (c: Buffer) => {
        st.stderr = (st.stderr + c.toString("utf8")).slice(-4096);
      });
      ch.once("error", (e) => failStart(new KuloHttpError(503, "connection_program_unavailable", `无法启动 SSH：${e.message}`)));
      ch.once("close", (code) => {
        cleanup();
        void auth.cleanup();
        if (t.child === ch) t.child = undefined;
        t.connected = false;
        const err = code === 255
          ? this.#classify(resolved, { exitCode: code, stderr: st.stderr })
          : new Error(st.stderr.trim() ? this.#redact(st.stderr.trim()) : `SSH 连接已断开（${code ?? "无退出码"}）。`);
        if (!st.ready) failStart(err);
        else if (t.reconnect && !t.stopped && !t.paused && !this.#closed) {
          this.o.onError?.(rec.deviceId, err.message);
          this.#schedule(t);
        }
      });
      if (sig?.aborted) onAbort?.();
    });
  }

  #handleFail(t: Tunnel, e: unknown) {
    if (t.stopped || this.#closed) return;
    const code = errCode(e);
    if (code && PAUSE_CODES.has(code)) {
      t.paused = true;
      return this.o.onError?.(t.record.deviceId, this.#redact(errMsg(e)));
    }
    const msg = code === "connection_vault_locked" ? "本机凭据库已锁定，解锁系统密钥库后将自动重连。" : this.#redact(errMsg(e));
    this.o.onError?.(t.record.deviceId, msg);
    this.#schedule(t);
  }

  #stopTimer(t: Tunnel) {
    if (!t.timer) return;
    clearTimeout(t.timer);
    t.timer = undefined;
  }

  #schedule(t: Tunnel, now = false) {
    if (t.stopped || t.paused || this.#closed || (t.timer && !now)) return;
    this.#stopTimer(t);
    t.timer = setTimeout(() => {
      t.timer = undefined;
      if (!t.stopped && !t.paused && !this.#closed) void this.#openTunnel(t).catch((e) => this.#handleFail(t, e));
    }, now ? 0 : Math.min(30_000, 1000 * 2 ** Math.min(t.attempts++, 5))).unref();
  }

  handleConnectionChanged(ev: DeviceSshConnectionEvent) {
    for (const t of this.#t.values()) {
      if (!isCredentialDeviceSshRecord(t.record) || t.record.connectionId !== ev.connectionId || t.stopped) continue;
      if (ev.type === "identity-changed" || ev.type === "host-mismatch") {
        t.paused = true;
        this.#kill(t);
        this.o.onError?.(t.record.deviceId, ev.type === "host-mismatch"
          ? "关联的 SSH 服务器指纹已变更，请在「连接与凭据」重新核对并信任指纹。"
          : "关联的 SSH 凭据地址或配置已变更，请在「连接与凭据」重新验证连接。");
      } else if ((ev.type === "verified" && t.paused) || ((ev.type === "verified" || (ev.type === "credentials-rotated" && !t.paused)) && !t.connected && !t.child)) {
        t.paused = false;
        t.attempts = 0;
        this.#schedule(t, true);
      }
    }
  }

  async restore(records: readonly StoredDeviceSshRecord[]) {
    if (this.#closed) fail("设备连接服务已关闭。", "device_ssh_closed", 503);
    await Promise.all(records.map(async (rec) => {
      if (!isCredentialDeviceSshRecord(rec) && !isLocalConfigDeviceSshRecord(rec)) {
        return this.o.onError?.(rec.deviceId, "此 SSH 设备使用旧版连接方式，请移除后在「连接与凭据」添加并验证 SSH 凭据再重新接入。");
      }
      let t: Tunnel | undefined;
      try {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(rec.deviceId) || !validPort(rec.remotePort)) throwErr("保存的 SSH 设备连接无效。");
        remoteNodeCommand(rec.remoteNodePath, rec.remoteShell);
        this.remove(rec.deviceId);
        this.#t.set(rec.deviceId, (t = { record: rec, attempts: 0, reconnect: true, stopped: false, paused: false, connected: false }));
        await this.#openTunnel(t);
      } catch (e) {
        if (t) this.#handleFail(t, e);
        else this.o.onError?.(rec.deviceId, this.#redact(errMsg(e)));
      }
    }));
  }

  remove(id: string) {
    const t = this.#t.get(id);
    if (!t) return;
    t.stopped = true;
    this.#kill(t);
    this.#t.delete(id);
  }

  async launchStandby(
    req: Omit<import("@kulo/env").UpgradeTask, "tunnel"> & { bootstrapSha256: string; downloadTicket: string; rollback?: boolean },
    signal: AbortSignal,
  ) {
    const t = this.#t.get(req.deviceId);
    if (this.#closed || !t || t.stopped || t.paused || !t.connected || t.record.remoteShell) {
      fail("请确认设备的 SSH 连接在线后重试。", "device_offline", 409);
    }
    const r = t.record;
    const target: SshTarget = isCredentialDeviceSshRecord(r)
      ? { kind: "credential", cred: await this.o.credentials.resolveForRestore(r.connectionId) }
      : await this.#resolveConfig(r.sshConfigHost, r.sshSourceDeviceId, signal);
    signal.throwIfAborted();
    if (this.#t.get(req.deviceId) !== t || !t.connected) fail("SSH 连接已变化，请重试。", "device_offline", 409);
    const cmd = buildRemoteNodeBase64Command(r.remoteNodePath, START_STANDBY_REMOTE);
    const payload = { ...req, tunnel: "http://127.0.0.1:" + r.remotePort };
    const result = await this.#runSsh(target, cmd, {
      timeoutMs: 100_000, input: JSON.stringify(payload) + "\n", rawInput: true, signal,
    });
    if (result.exitCode !== 0 || !result.stdout.includes("KULO-STANDBY-LAUNCHED")) {
      fail("无法启动备用主机安装程序，请检查 SSH 连接和设备配对状态。", "standby_launch_failed", 409);
    }
  }

  async upgradeLegacyPeer(
    deviceId: string,
    opts: { clientToken: string; expectedSha256: string; depsSha256?: string; signal?: AbortSignal },
  ): Promise<void> {
    if (this.#closed) fail("设备连接服务已关闭。", "device_ssh_closed", 503);
    const t = this.#t.get(deviceId);
    if (!t || t.stopped || t.paused || !t.connected) {
      fail("该 SSH 设备的反向隧道当前未连接，请待设备恢复在线后重试。", "device_offline", 409);
    }
    const target: SshTarget = isCredentialDeviceSshRecord(t.record)
      ? { kind: "credential", cred: await this.o.credentials.resolveForRestore(t.record.connectionId) }
      : await this.#resolveConfig(t.record.sshConfigHost, t.record.sshSourceDeviceId, opts.signal);
    const command = buildRemoteNodeBase64Command(t.record.remoteNodePath, UPGRADE_PEER_REMOTE, t.record.remoteShell);
    await runLegacySshPeerUpgrade({
      record: t.record,
      clientToken: opts.clientToken,
      expectedSha256: opts.expectedSha256,
      depsSha256: opts.depsSha256,
      signal: opts.signal,
      command,
      redact: (text, secret) => this.#redact(text, secret),
      runSsh: (cmd, runOpts) => this.#runSsh(target, cmd, runOpts),
    });
  }

  cancelPending() {
    this.#gen++;
    for (const a of this.#a.values()) a.cancelling = true;
    for (const c of this.#b) c.abort();
    this.#b.clear();
    for (const id of [...this.#t.keys()]) this.remove(id);
  }

  close() {
    this.#closed = true;
    this.cancelPending();
  }
}
