import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  KULO_VERSION,
  isHeadlessReleaseReceipt,
  parseReleaseSemver,
  type DeviceUpdateMode,
  type HeadlessReleaseReceipt,
  type RemoteDeviceUpdateRequest,
  type RemoteDeviceUpdateStatusReport,
} from "@kulo/protocol";
import { fetchPeerHub } from "./peer-config.js";
import { atomicReplaceFile } from "./platform-fs.js";
import {
  checkForReleaseUpdate,
  downloadAndVerifyReleaseArtifact,
  loadReleaseUpdateTrust,
  resolveHostUpdateTarget,
} from "./release-updater.js";
import { launchHeadlessRestarter } from "./headless-restart.js";
import { headlessServiceName } from "./standby-unit.js";
import { installHeadlessRuntimeRelease, readHeadlessLaunch } from "./release-apply.js";

const execFileAsync = promisify(execFile);
const MAX_PEER_BUNDLE_BYTES = 32 * 1024 * 1024;
const MAX_DEPS_SCRIPT_BYTES = 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DetectedRuntimeInstall {
  mode: DeviceUpdateMode;
  appRoot?: string;
  installRoot?: string;
  bundlePath?: string;
}

/** Detect how the current Kulo runtime is installed by inspecting ancestor directories. */
export function detectRuntimeInstallMode(fromMetaUrl = import.meta.url): DetectedRuntimeInstall {
  let cur: string;
  try {
    cur = path.dirname(fileURLToPath(fromMetaUrl));
  } catch {
    return { mode: "unknown" };
  }
  // Node resolves the CLI symlink into app/node_modules/.pnpm/<pkg>/node_modules/@kulo/cli/dist.
  // The signed release directory is the eighth parent of that dist directory.
  for (let i = 0; i <= 8; i += 1) {
    const bundleMeta = path.join(cur, "runtime", "bundle.json");
    const appDir = path.join(cur, "app");
    if (existsSync(bundleMeta) && existsSync(appDir)) {
      const parent = path.dirname(cur);
      const installRoot = path.basename(parent) === "releases" ? path.dirname(parent) : cur;
      return { mode: "headless-runtime", appRoot: appDir, installRoot };
    }
    const macAppIdx = cur.indexOf(".app/Contents/Resources/app");
    if (macAppIdx > 0) {
      const bundlePath = cur.slice(0, macAppIdx + 4);
      return { mode: "desktop", appRoot: path.join(bundlePath, "Contents/Resources/app"), bundlePath };
    }
    const optApp = path.join(cur, "resources/app");
    if (cur === "/opt/Kulo" && existsSync(optApp)) {
      return { mode: "desktop", appRoot: optApp, bundlePath: "/opt/Kulo/Kulo" };
    }
    if (
      existsSync(path.join(cur, "package.json")) &&
      existsSync(path.join(cur, ".git")) &&
      existsSync(path.join(cur, "pnpm-workspace.yaml"))
    ) {
      return { mode: "git-checkout" };
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return { mode: "unknown" };
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function readBoundedResponse(res: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) throw new Error("下载内容大小超出允许范围。");
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("下载已取消。", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) throw new Error("下载内容超过大小上限。");
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) throw new Error("下载内容为空。");
  return Buffer.concat(chunks, total);
}

const DETACHED_RESTARTER_SCRIPT = [
  "const fs=require('node:fs'),cp=require('node:child_process');",
  "const p=JSON.parse(process.argv[1]);",
  "const alive=id=>{if(!id||id<=0)return false;try{process.kill(id,0);return true;}catch(e){return e&&e.code==='EPERM';}};",
  "(async()=>{",
  "  const end=Date.now()+15000;",
  "  while(alive(p.parentPid)&&Date.now()<end)await new Promise(r=>setTimeout(r,150));",
  "  const fd=fs.openSync(p.logPath,'a',0o600);",
  "  try{",
  "    const c=cp.spawn(p.cmd,p.args,{detached:true,stdio:['ignore',fd,fd],windowsHide:true,env:{...process.env,...(p.env||{})}});",
  "    c.unref();",
  "  }finally{fs.closeSync(fd);}",
  "})().catch(()=>{});",
].join("\n");

export function spawnDetachedPeerRestarter(opts: {
  parentPid: number;
  entryPath: string;
  configPath: string;
  logPath: string;
  nodePath?: string;
}): void {
  const payload = JSON.stringify({
    parentPid: opts.parentPid,
    cmd: opts.nodePath ?? process.execPath,
    args: [opts.entryPath, "start", "--config", opts.configPath],
    logPath: opts.logPath,
    env: { KULO_PEER_CONFIG: opts.configPath },
  });
  const child = spawn(opts.nodePath ?? process.execPath, ["-e", DETACHED_RESTARTER_SCRIPT, payload], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

export interface ApplyPeerBundleUpdateOptions {
  request: RemoteDeviceUpdateRequest;
  entryPath: string;
  configPath: string;
  hubOrigin: string;
  clientToken: string;
  spkiSHA256?: string;
  nodeId?: string;
  signal?: AbortSignal;
  onStatus?: (status: RemoteDeviceUpdateStatusReport) => void;
  closeRuntime: () => Promise<void>;
  fetchPeer?: typeof fetchPeerHub;
  checkSyntax?: (filePath: string) => Promise<void>;
  runDepsScript?: (script: string, runtimeDir: string) => Promise<void>;
  spawnRestarter?: (opts: { parentPid: number; entryPath: string; configPath: string; logPath: string }) => void;
  exit?: (code: number) => void;
  flushDelayMs?: number;
}

export async function applyPeerBundleUpdate(opts: ApplyPeerBundleUpdateOptions): Promise<{ version?: string; swapped: true }> {
  const targetVersion = opts.request.expectedVersion;
  const doFetch = opts.fetchPeer ?? fetchPeerHub;
  const runtimeDir = path.dirname(path.resolve(opts.entryPath));
  const entryPath = path.resolve(opts.entryPath);
  const configPath = path.resolve(opts.configPath);
  const logPath = path.join(path.dirname(configPath), "peer.log");

  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const stagedPath = path.join(runtimeDir, `.peer-next-${randomUUID()}.mjs`);

  try {
    opts.onStatus?.({ state: "downloading", ...(targetVersion ? { targetVersion } : {}) });
    const bundleUrl = new URL("/api/devices/peer-bundle", opts.hubOrigin);
    const res = await doFetch(
      bundleUrl,
      {
        method: "GET",
        redirect: "error",
        headers: { authorization: `Bearer ${opts.clientToken}` },
        signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
      },
      opts.spkiSHA256,
      opts.nodeId,
    );
    if (!res.ok) throw new Error(`下载设备运行包失败（HTTP ${res.status}）。`);
    const bundleBytes = await readBoundedResponse(res, MAX_PEER_BUNDLE_BYTES, opts.signal);
    const actualSha = sha256Hex(bundleBytes);
    if (opts.request.peerBundleSha256) {
      if (!SHA256_RE.test(opts.request.peerBundleSha256) || actualSha !== opts.request.peerBundleSha256) {
        throw new Error("设备运行包 SHA-256 校验失败。");
      }
    }
    const bundleVersion = res.headers.get("x-kulo-version") ?? targetVersion;

    opts.onStatus?.({
      state: "verifying",
      downloadedBytes: bundleBytes.length,
      totalBytes: bundleBytes.length,
      ...(bundleVersion ? { targetVersion: bundleVersion } : {}),
    });

    await fsp.writeFile(stagedPath, bundleBytes, { mode: 0o600 });
    const checkSyntax = opts.checkSyntax ?? (async (file: string) => {
      await execFileAsync(process.execPath, ["--check", file], { timeout: 20_000, maxBuffer: 512 * 1024 });
    });
    await checkSyntax(stagedPath);

    if (opts.request.depsScriptSha256) {
      if (!SHA256_RE.test(opts.request.depsScriptSha256)) {
        throw new Error("依赖检查脚本摘要格式无效。");
      }
      const depsUrl = new URL("/api/devices/peer-deps.cjs", opts.hubOrigin);
      const depsRes = await doFetch(
        depsUrl,
        {
          method: "GET",
          redirect: "error",
          headers: { authorization: `Bearer ${opts.clientToken}` },
          signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
        },
        opts.spkiSHA256,
        opts.nodeId,
      );
      if (!depsRes.ok) throw new Error(`下载运行依赖检查脚本失败（HTTP ${depsRes.status}）。`);
      const depsBytes = await readBoundedResponse(depsRes, MAX_DEPS_SCRIPT_BYTES, opts.signal);
      if (sha256Hex(depsBytes) !== opts.request.depsScriptSha256) {
        throw new Error("运行依赖检查脚本 SHA-256 校验失败。");
      }
      const runDeps = opts.runDepsScript ?? (async (script: string, dir: string) => {
        await execFileAsync(process.execPath, ["-e", script, dir], { timeout: 300_000, maxBuffer: 2 * 1024 * 1024 });
      });
      await runDeps(depsBytes.toString("utf8"), runtimeDir);
    }

    if (existsSync(entryPath)) {
      await fsp.copyFile(entryPath, path.join(runtimeDir, ".peer.mjs.prev")).catch(() => {});
    }
    await atomicReplaceFile(stagedPath, entryPath);

    opts.onStatus?.({ state: "restarting", ...(bundleVersion ? { targetVersion: bundleVersion } : {}) });
    const delay = opts.flushDelayMs ?? 150;
    if (delay > 0) await sleep(delay);

    const restarter = opts.spawnRestarter ?? spawnDetachedPeerRestarter;
    restarter({ parentPid: process.pid, entryPath, configPath, logPath });
    await opts.closeRuntime();
    (opts.exit ?? ((code: number) => process.exit(code)))(0);
    return { ...(bundleVersion ? { version: bundleVersion } : {}), swapped: true };
  } catch (err) {
    await fsp.rm(stagedPath, { force: true }).catch(() => {});
    throw err;
  }
}

interface HeadlessRestartOptions {
  installRoot: string;
  argv?: readonly string[];
  parentPid?: number;
  logPath?: string;
  signal?: AbortSignal;
}

async function requestHeadlessRestart(opts: HeadlessRestartOptions, target: Awaited<ReturnType<typeof readHeadlessLaunch>>) {
  const parentPid = opts.parentPid ?? process.pid;
  if (process.platform === "linux" && process.env.INVOCATION_ID) {
    // INVOCATION_ID can also belong to an unrelated unit. Do not restart another host.
    const service = headlessServiceName(opts.installRoot);
    const command = (args: string[]) => execFileAsync("systemctl", ["--user", ...args, service], { timeout: 10_000 });
    const owner = await command(["show", "--property=MainPID", "--value"]).catch(cause => {
      throw new Error("无法核对 Kulo 服务的进程，未提交重启。", { cause });
    });
    if (owner.stdout.trim() !== String(parentPid)) throw new Error("当前进程不属于待重启的 Kulo 服务。");
    opts.signal?.throwIfAborted();
    await command(["--no-block", "restart"]).catch(cause => {
      throw new Error("未收到服务管理器的重启确认，请核对设备运行状态。", { cause });
    });
    return;
  }
  await launchHeadlessRestarter({
    ...target, parentPid, argv: opts.argv ?? process.argv.slice(2),
    logPath: opts.logPath ? path.resolve(opts.logPath) : path.resolve(opts.installRoot, "restart.log"),
  }, opts.signal);
}

export async function restartHeadlessProcess(opts: HeadlessRestartOptions): Promise<void> {
  await requestHeadlessRestart(opts, await readHeadlessLaunch(opts.installRoot));
}

export interface ApplyHeadlessRuntimeRemoteUpdateOptions {
  appRoot: string;
  installRoot: string;
  dataDir: string;
  currentVersion?: string;
  currentDataVersion?: number;
  expectedVersion?: string;
  expectedArchiveSha256?: string;
  runningReceipt?: HeadlessReleaseReceipt;
  allowLocalHttp?: boolean;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  onStatus?: (status: RemoteDeviceUpdateStatusReport) => void;
  closeRuntime: () => Promise<void>;
  restart?: () => void | Promise<void>;
  exit?: (code: number) => void;
  flushDelayMs?: number;
}

export async function applyHeadlessRuntimeRemoteUpdate(
  opts: ApplyHeadlessRuntimeRemoteUpdateOptions,
): Promise<{ status: "up-to-date" | "restarting"; version: string }> {
  const currentVersion = opts.currentVersion ?? KULO_VERSION;
  let expectedVersion: string | undefined;
  if (opts.expectedVersion !== undefined) {
    if (typeof opts.expectedVersion !== "string" || !parseReleaseSemver(opts.expectedVersion)) {
      throw new Error("请求的目标版本号无效。");
    }
    expectedVersion = opts.expectedVersion.replace(/^v/, "");
  }
  const expectedArchive = opts.expectedArchiveSha256;
  if (expectedArchive !== undefined && (!expectedVersion || typeof expectedArchive !== "string" || !SHA256_RE.test(expectedArchive))) {
    throw new Error("请求的无头更新包摘要无效或缺少目标版本。");
  }
  const trust = await loadReleaseUpdateTrust(opts.appRoot, { allowLocalHttp: opts.allowLocalHttp });
  if (!trust) throw new Error("此主机未配置在线更新信任信息。");
  const target = resolveHostUpdateTarget({ mode: "headless-runtime" });
  if (!target.target || target.installKind !== "headless-runtime") {
    throw new Error("当前系统架构暂不支持无头运行时在线更新。");
  }

  opts.onStatus?.({ state: "checking", ...(expectedVersion ? { targetVersion: expectedVersion } : {}) });
  const check = await checkForReleaseUpdate({
    currentVersion,
    currentDataVersion: opts.currentDataVersion,
    feedUrls: trust.feedUrls,
    trustedKeys: trust.keys,
    target: target.target,
    installKind: target.installKind,
    fetch: opts.fetch,
    signal: opts.signal,
    allowLocalHttp: opts.allowLocalHttp,
  });
  if (expectedVersion && check.feed.version !== expectedVersion) {
    throw new Error(`当前发布源版本（v${check.feed.version}）与请求的目标版本（v${expectedVersion}）不一致，请重新检查更新后再试。`);
  }
  if (expectedArchive && expectedArchive !== check.artifact?.sha256) {
    throw new Error("发布源中的无头更新包已变化，请重新核对所选版本。");
  }
  if (check.upToDate) {
    const sameVersion = currentVersion.replace(/^v/, "") === check.feed.version;
    if ((expectedVersion && !sameVersion) || (sameVersion && (!isHeadlessReleaseReceipt(opts.runningReceipt) ||
        opts.runningReceipt.archiveSha256 !== check.artifact?.sha256))) {
      throw new Error("无法确认当前进程运行的就是所选更新包。已保留现状，请核对安装记录。");
    }
    opts.onStatus?.({ state: "up-to-date", targetVersion: currentVersion });
    return { status: "up-to-date", version: currentVersion };
  }
  if (check.incompatibleReason || !check.artifact) {
    throw new Error(check.incompatibleReason ?? `v${check.feed.version} 暂未提供当前平台安装包。`);
  }

  const targetVersion = check.feed.version;
  let lastProgress = 0;
  opts.onStatus?.({ state: "downloading", targetVersion, downloadedBytes: 0, totalBytes: check.artifact.size });
  const stagingRoot = path.join(opts.dataDir, "updates", "staging");
  const dl = await downloadAndVerifyReleaseArtifact({
    feedUrl: check.feedUrl,
    version: targetVersion,
    tag: check.feed.tag,
    artifact: check.artifact,
    stagingRoot,
    fetch: opts.fetch,
    signal: opts.signal,
    allowLocalHttp: opts.allowLocalHttp,
    onProgress: ({ downloadedBytes, totalBytes }) => {
      const now = Date.now();
      if (now - lastProgress >= 400 || downloadedBytes === totalBytes) {
        lastProgress = now;
        opts.onStatus?.({ state: "downloading", targetVersion, downloadedBytes, totalBytes });
      }
    },
  });

  opts.onStatus?.({ state: "verifying", targetVersion, downloadedBytes: check.artifact.size, totalBytes: check.artifact.size });
  opts.signal?.throwIfAborted();
  await installHeadlessRuntimeRelease({
    archivePath: dl.archivePath,
    expectedArchive: dl.artifact,
    version: dl.version,
    installRoot: opts.installRoot,
  }, async selected => {
    opts.onStatus?.({ state: "restarting", targetVersion: dl.version, headlessReceipt: selected.receipt });
    const delay = opts.flushDelayMs ?? 150;
    if (delay > 0) await sleep(delay);
    opts.signal?.throwIfAborted();
    const target = await readHeadlessLaunch(opts.installRoot, selected);
    opts.signal?.throwIfAborted();
    if (opts.restart) await opts.restart();
    else await requestHeadlessRestart(opts, target);
  });

  await opts.closeRuntime();
  (opts.exit ?? ((code: number) => process.exit(code)))(0);
  return { status: "restarting", version: dl.version };
}
