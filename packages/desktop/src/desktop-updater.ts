import { existsSync } from "node:fs";
import path from "node:path";
import type { KuloDesktopUpdateStatus } from "@kulo/protocol";
import {
  checkForReleaseUpdate,
  downloadAndVerifyReleaseArtifact,
  loadReleaseUpdateTrust,
  prepareAndVerifyDownloadedArtifact,
  resolveHostUpdateTarget,
  spawnDetachedDesktopUpdater,
  type PreparedUpdateArtifact,
  type ReleaseUpdateCheckResult,
  type ReleaseUpdateTrustConfig,
} from "@kulo/env";
import { registerTrustedIpc, type TrustedIpcBase } from "./desktop-fs.js";

export const DESKTOP_UPDATER_CHANNELS = {
  status: "kulo:desktop-updater-status",
  check: "kulo:desktop-updater-check",
  download: "kulo:desktop-updater-download",
  apply: "kulo:desktop-updater-apply",
  changed: "kulo:desktop-updater-changed",
} as const;

const INITIAL_DELAY_MS = 15_000;
const CHECK_INTERVAL_MS = 4 * 60 * 60_000;

export interface DesktopUpdaterController {
  getStatus(): KuloDesktopUpdateStatus;
  start(): void;
  check(opts?: { silent?: boolean }): Promise<KuloDesktopUpdateStatus>;
  download(): Promise<KuloDesktopUpdateStatus>;
  applyAndRestart(): Promise<void>;
  dispose(): void;
}

export interface DesktopUpdaterOptions {
  currentVersion: string;
  currentDataVersion: number;
  isPackaged: boolean;
  isDevMode(): boolean;
  isAttached(): boolean;
  getAutoUpdate(): boolean;
  appRoot: string;
  dataDir: string;
  nodePath?: string;
  execPath: string;
  bundleId: string;
  platform?: NodeJS.Platform;
  arch?: string;
  appImagePath?: string;
  onStatusChange(status: KuloDesktopUpdateStatus): void;
  onBeforeApply?(): Promise<{ hostPid?: number } | void>;
  onQuit(): void;
  onLog(message: string): void;
  allowLocalHttp?: boolean;
  fetch?: typeof fetch;
}

function resolveInstallTargetPath(platform: NodeJS.Platform, execPath: string, appImagePath?: string): string {
  if (platform === "darwin") {
    const marker = ".app/Contents/MacOS/";
    const idx = execPath.indexOf(marker);
    if (idx > 0) return execPath.slice(0, idx + 4);
    return "/Applications/Kulo.app";
  }
  if (platform === "linux" && appImagePath) return appImagePath;
  return execPath;
}

export function createDesktopUpdaterController(opts: DesktopUpdaterOptions): DesktopUpdaterController {
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const appImagePath = opts.appImagePath ?? (plat === "linux" ? process.env.APPIMAGE : undefined);
  const debRoot = plat === "linux" && !appImagePath && existsSync("/opt/Kulo");
  const resolved = resolveHostUpdateTarget({ platform: plat, arch, mode: "desktop", appImagePath, debRoot });
  const canAutoApply = Boolean(resolved.target && resolved.installKind !== "unsupported");

  let trust: ReleaseUpdateTrustConfig | null | undefined;
  let lastCheck: ReleaseUpdateCheckResult | undefined;
  let prepared: PreparedUpdateArtifact | undefined;
  let activeAbort: AbortController | undefined;
  let initTimer: NodeJS.Timeout | undefined;
  let loopTimer: NodeJS.Timeout | undefined;
  let disposed = false;

  let status: KuloDesktopUpdateStatus = {
    state: !opts.isPackaged || opts.isDevMode() || !canAutoApply ? "unconfigured" : "idle",
    currentVersion: opts.currentVersion,
    installKind: resolved.installKind,
    canAutoApply,
  };

  const emit = (patch: Partial<KuloDesktopUpdateStatus>) => {
    status = { ...status, ...patch };
    opts.onStatusChange({ ...status });
  };

  const ensureTrust = async (): Promise<ReleaseUpdateTrustConfig | null> => {
    if (!opts.isPackaged || opts.isDevMode() || !resolved.target) return null;
    if (trust !== undefined) return trust;
    try {
      trust = await loadReleaseUpdateTrust(opts.appRoot, { allowLocalHttp: opts.allowLocalHttp });
    } catch (err) {
      opts.onLog(`读取更新信任配置失败：${err instanceof Error ? err.message : String(err)}`);
      trust = null;
    }
    return trust;
  };

  const downloadInternal = async (checkRes: ReleaseUpdateCheckResult, cfg: ReleaseUpdateTrustConfig): Promise<KuloDesktopUpdateStatus> => {
    if (!checkRes.artifact) throw new Error(checkRes.incompatibleReason ?? "当前平台暂无可用更新包。");
    const ctrl = new AbortController();
    activeAbort = ctrl;
    emit({
      state: "downloading",
      availableVersion: checkRes.feed.version,
      downloadedBytes: 0,
      totalBytes: checkRes.artifact.size,
      releaseNotes: checkRes.feed.notes,
      publishedAt: checkRes.feed.publishedAt,
      error: undefined,
    });
    try {
      const stagingRoot = path.join(opts.dataDir, "updates", "staging");
      const dl = await downloadAndVerifyReleaseArtifact({
        feedUrl: checkRes.feedUrl,
        version: checkRes.feed.version,
        tag: checkRes.feed.tag,
        artifact: checkRes.artifact,
        stagingRoot,
        fetch: opts.fetch,
        signal: ctrl.signal,
        allowLocalHttp: opts.allowLocalHttp,
        onProgress: ({ downloadedBytes, totalBytes }) => {
          if (!disposed && status.state === "downloading") {
            emit({ downloadedBytes, totalBytes });
          }
        },
      });
      emit({ state: "verifying", downloadedBytes: checkRes.artifact.size, totalBytes: checkRes.artifact.size });
      const currentAppPath = resolveInstallTargetPath(plat, opts.execPath, appImagePath);
      prepared = await prepareAndVerifyDownloadedArtifact({
        version: dl.version,
        tag: dl.tag,
        target: dl.target,
        installKind: resolved.installKind,
        archivePath: dl.archivePath,
        currentAppPath,
        expectedBundleId: opts.bundleId,
        expectedTeamId: cfg.macTeamId,
      });
      emit({
        state: "ready",
        availableVersion: dl.version,
        downloadedBytes: checkRes.artifact.size,
        totalBytes: checkRes.artifact.size,
        releaseNotes: checkRes.feed.notes,
        publishedAt: checkRes.feed.publishedAt,
        error: undefined,
      });
      opts.onLog(`新版本 v${dl.version} 已校验就绪${dl.reusedCache ? "（复用缓存）" : ""}。`);
    } catch (err) {
      if (ctrl.signal.aborted || disposed) return { ...status };
      const msg = err instanceof Error ? err.message : String(err);
      opts.onLog(`下载或校验更新失败：${msg}`);
      emit({ state: "error", error: msg });
    } finally {
      if (activeAbort === ctrl) activeAbort = undefined;
    }
    return { ...status };
  };

  const check = async (checkOpts: { silent?: boolean } = {}): Promise<KuloDesktopUpdateStatus> => {
    if (disposed || status.state === "downloading" || status.state === "verifying" || status.state === "applying") {
      return { ...status };
    }
    const cfg = await ensureTrust();
    if (!cfg || !resolved.target) {
      emit({ state: "unconfigured", error: undefined });
      return { ...status };
    }
    if (!checkOpts.silent) emit({ state: "checking", error: undefined });
    try {
      const res = await checkForReleaseUpdate({
        currentVersion: opts.currentVersion,
        currentDataVersion: opts.currentDataVersion,
        feedUrls: cfg.feedUrls,
        trustedKeys: cfg.keys,
        target: resolved.target,
        installKind: resolved.installKind,
        fetch: opts.fetch,
        allowLocalHttp: opts.allowLocalHttp,
      });
      lastCheck = res;
      const checkedAt = Date.now();
      if (res.upToDate) {
        prepared = undefined;
        emit({
          state: "up-to-date",
          checkedAt,
          availableVersion: undefined,
          downloadedBytes: undefined,
          totalBytes: undefined,
          releaseNotes: undefined,
          publishedAt: undefined,
          error: undefined,
        });
        return { ...status };
      }
      if (res.incompatibleReason || !res.artifact) {
        emit({
          state: "error",
          checkedAt,
          availableVersion: res.feed.version,
          releaseNotes: res.feed.notes,
          publishedAt: res.feed.publishedAt,
          error: res.incompatibleReason ?? "当前平台暂无可用更新。",
        });
        return { ...status };
      }
      if (prepared && prepared.version === res.feed.version && existsSync(prepared.archivePath)) {
        emit({ state: "ready", checkedAt, availableVersion: res.feed.version, error: undefined });
        return { ...status };
      }
      emit({
        state: "available",
        checkedAt,
        availableVersion: res.feed.version,
        totalBytes: res.artifact.size,
        releaseNotes: res.feed.notes,
        publishedAt: res.feed.publishedAt,
        error: undefined,
      });
      if (opts.getAutoUpdate()) {
        return downloadInternal(res, cfg);
      }
      return { ...status };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      opts.onLog(`检查更新失败：${msg}`);
      if (!checkOpts.silent || status.state !== "ready") {
        emit({ state: "error", checkedAt: Date.now(), error: msg });
      }
      return { ...status };
    }
  };

  const download = async (): Promise<KuloDesktopUpdateStatus> => {
    if (status.state === "downloading" || status.state === "verifying" || status.state === "ready" || status.state === "applying") {
      return { ...status };
    }
    const cfg = await ensureTrust();
    if (!cfg || !lastCheck || lastCheck.upToDate || !lastCheck.artifact) {
      return check({ silent: false });
    }
    return downloadInternal(lastCheck, cfg);
  };

  const applyAndRestart = async (): Promise<void> => {
    if (!prepared || status.state !== "ready") {
      throw new Error("当前没有已就绪的新版本可供更新。");
    }
    if (!opts.nodePath) throw new Error("未找到自带的 Node 运行时。");
    emit({ state: "applying", error: undefined });
    try {
      const before = await opts.onBeforeApply?.();
      const targetPath = resolveInstallTargetPath(plat, opts.execPath, appImagePath);
      const runnerRoot = path.join(opts.dataDir, "updates", "runner");
      const cfg = await ensureTrust();
      await spawnDetachedDesktopUpdater({
        installKind: prepared.installKind,
        version: prepared.version,
        archivePath: prepared.archivePath,
        extractedAppPath: prepared.extractedAppPath,
        targetPath,
        dataDir: opts.dataDir,
        nodePath: opts.nodePath,
        parentPid: process.pid,
        hostPid: before?.hostPid,
        expectedBundleId: opts.bundleId,
        expectedTeamId: cfg?.macTeamId,
        runnerRoot,
      });
      opts.onLog(`已启动独立更新器，准备重启升级至 v${prepared.version}。`);
      opts.onQuit();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ state: "error", error: msg });
      throw err;
    }
  };

  const start = () => {
    if (disposed || !opts.isPackaged || opts.isDevMode() || !canAutoApply) return;
    if (initTimer || loopTimer) return;
    initTimer = setTimeout(() => {
      initTimer = undefined;
      if (!disposed) void check({ silent: true });
    }, INITIAL_DELAY_MS);
    initTimer.unref?.();
    loopTimer = setInterval(() => {
      if (!disposed) void check({ silent: true });
    }, CHECK_INTERVAL_MS);
    loopTimer.unref?.();
  };

  const dispose = () => {
    disposed = true;
    if (initTimer) { clearTimeout(initTimer); initTimer = undefined; }
    if (loopTimer) { clearInterval(loopTimer); loopTimer = undefined; }
    activeAbort?.abort();
    activeAbort = undefined;
  };

  return {
    getStatus: () => ({ ...status }),
    start,
    check,
    download,
    applyAndRestart,
    dispose,
  };
}

export function configureDesktopUpdaterHandlers(
  opts: TrustedIpcBase & { updater: DesktopUpdaterController },
) {
  registerTrustedIpc({
    ...opts,
    denied: "无法从此页面执行应用更新操作。",
    invalidArgs: "应用更新参数无效。",
    routes: [
      { channel: DESKTOP_UPDATER_CHANNELS.status, min: 0, max: 0, fn: () => opts.updater.getStatus() },
      { channel: DESKTOP_UPDATER_CHANNELS.check, min: 0, max: 0, fn: () => opts.updater.check({ silent: false }) },
      { channel: DESKTOP_UPDATER_CHANNELS.download, min: 0, max: 0, fn: () => opts.updater.download() },
      { channel: DESKTOP_UPDATER_CHANNELS.apply, min: 0, max: 0, fn: () => opts.updater.applyAndRestart() },
    ],
  });
}
