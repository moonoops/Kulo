import { existsSync } from "node:fs";
import path from "node:path";
import type { DesktopUpdateReview } from "./desktop-update-consent.js";
import type { KuloDesktopUpdateStatus, KuloMacReleaseHealth } from "@kulo/protocol";
import {
  checkForReleaseUpdate,
  downloadAndVerifyReleaseArtifact,
  loadReleaseUpdateTrust,
  prepareAndVerifyDownloadedArtifact,
  resolveHostUpdateTarget,
  spawnDetachedDesktopUpdater,
  verifyPreparedDesktopUpdate,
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
  applyAndRestart(request?: DeviceUpdateRequest): Promise<void>;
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
  confirmInstall?(review: DesktopUpdateReview): Promise<boolean>;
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

type PreparedSnapshot = Readonly<PreparedUpdateArtifact & { targetPath: string; dataDir: string }>;
interface DeviceUpdateRequest {
  expectedVersion?: string;
  expectedMacHealth?: KuloMacReleaseHealth;
  stillCurrent(): boolean;
  onHandoff(version: string, macHealth?: KuloMacReleaseHealth): Promise<void>;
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
  let prepared: PreparedSnapshot | undefined;
  let activeAbort: AbortController | undefined;
  let initTimer: NodeJS.Timeout | undefined;
  let loopTimer: NodeJS.Timeout | undefined;
  let disposed = false;
  let opGen = 0;
  let activeManualCheckGen = 0;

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

  const isBusyState = (): boolean =>
    status.state === "downloading" || status.state === "verifying" || status.state === "applying";

  const matchesPrepared = (
    snap: PreparedSnapshot | undefined,
    res: ReleaseUpdateCheckResult,
  ): snap is PreparedSnapshot => {
    if (!snap || !res.artifact || res.incompatibleReason || !resolved.target) return false;
    const expectedSha = res.artifact.sha256.trim().toLowerCase();
    if (!expectedSha) return false;
    if (snap.installKind === "mac-bundle" && (!snap.macReplacementPin || !snap.macInventoryHash ||
        snap.macInventoryHash !== res.artifact.macHealth?.inventoryHash)) return false;
    return (
      snap.version === res.feed.version &&
      snap.tag === res.feed.tag &&
      snap.target === resolved.target &&
      snap.target === res.artifact.target &&
      snap.installKind === resolved.installKind &&
      snap.archiveSha256.trim().toLowerCase() === expectedSha &&
      Number.isSafeInteger(res.artifact.size) &&
      res.artifact.size > 0 &&
      snap.archiveSize === res.artifact.size &&
      snap.targetPath === resolveInstallTargetPath(plat, opts.execPath, appImagePath) &&
      existsSync(snap.archivePath)
    );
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
    if (checkRes.incompatibleReason || !checkRes.artifact) {
      throw new Error(checkRes.incompatibleReason ?? "当前平台暂无可用更新包。");
    }
    const dlGen = ++opGen;
    prepared = undefined;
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
          if (!disposed && dlGen === opGen && !ctrl.signal.aborted && status.state === "downloading") {
            emit({ downloadedBytes, totalBytes });
          }
        },
      });
      if (ctrl.signal.aborted || disposed || dlGen !== opGen) return { ...status };
      emit({ state: "verifying", downloadedBytes: checkRes.artifact.size, totalBytes: checkRes.artifact.size });
      const currentAppPath = resolveInstallTargetPath(plat, opts.execPath, appImagePath);
      const nextPrepared = await prepareAndVerifyDownloadedArtifact({
        version: dl.version,
        tag: dl.tag,
        target: dl.target,
        installKind: resolved.installKind,
        archivePath: dl.archivePath,
        expectedArchive: dl.artifact,
        currentAppPath,
        expectedBundleId: opts.bundleId,
        expectedTeamId: cfg.macTeamId,
      });
      if (ctrl.signal.aborted || disposed || dlGen !== opGen) return { ...status };
      prepared = Object.freeze({ ...nextPrepared, targetPath: currentAppPath, dataDir: opts.dataDir });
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
      if (ctrl.signal.aborted || disposed || dlGen !== opGen) return { ...status };
      const msg = err instanceof Error ? err.message : String(err);
      opts.onLog(`下载或校验更新失败：${msg}`);
      emit({ state: "error", error: msg });
    } finally {
      if (activeAbort === ctrl) activeAbort = undefined;
    }
    return { ...status };
  };

  const check = async (checkOpts: { silent?: boolean } = {}): Promise<KuloDesktopUpdateStatus> => {
    if (disposed || isBusyState() || (checkOpts.silent && (status.state === "checking" || activeManualCheckGen !== 0))) {
      return { ...status };
    }
    const gen = ++opGen;
    if (!checkOpts.silent) activeManualCheckGen = gen;
    try {
      const cfg = await ensureTrust();
      if (disposed || gen !== opGen || isBusyState()) {
        return { ...status };
      }
      if (!cfg || !resolved.target) {
        if (activeManualCheckGen === gen) activeManualCheckGen = 0;
        prepared = undefined;
        lastCheck = undefined;
        emit({ state: "unconfigured", error: undefined });
        return { ...status };
      }
      if (!checkOpts.silent) emit({ state: "checking", error: undefined });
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
      if (disposed || gen !== opGen || isBusyState()) {
        return { ...status };
      }
      if (activeManualCheckGen === gen) activeManualCheckGen = 0;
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
        prepared = undefined;
        emit({
          state: "error",
          checkedAt,
          availableVersion: res.feed.version,
          downloadedBytes: undefined,
          totalBytes: undefined,
          releaseNotes: res.feed.notes,
          publishedAt: res.feed.publishedAt,
          error: res.incompatibleReason ?? "当前平台暂无可用更新。",
        });
        return { ...status };
      }
      if (matchesPrepared(prepared, res)) {
        emit({
          state: "ready",
          checkedAt,
          availableVersion: res.feed.version,
          downloadedBytes: res.artifact.size,
          totalBytes: res.artifact.size,
          releaseNotes: res.feed.notes,
          publishedAt: res.feed.publishedAt,
          error: undefined,
        });
        return { ...status };
      }
      prepared = undefined;
      emit({
        state: "available",
        checkedAt,
        availableVersion: res.feed.version,
        downloadedBytes: undefined,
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
      if (disposed || gen !== opGen || isBusyState()) {
        return { ...status };
      }
      if (activeManualCheckGen === gen) activeManualCheckGen = 0;
      const msg = err instanceof Error ? err.message : String(err);
      opts.onLog(`检查更新失败：${msg}`);
      if (!checkOpts.silent || status.state !== "ready") {
        emit({ state: "error", checkedAt: Date.now(), error: msg });
      }
      return { ...status };
    } finally {
      if (activeManualCheckGen === gen) activeManualCheckGen = 0;
    }
  };

  const canDownload = () => !disposed && activeManualCheckGen === 0 && !isBusyState() &&
    status.state !== "checking" && status.state !== "ready";
  const download = async (): Promise<KuloDesktopUpdateStatus> => {
    if (!canDownload()) return { ...status };
    const cfg = await ensureTrust();
    if (!canDownload()) return { ...status };
    if (!cfg || !lastCheck || lastCheck.upToDate || !lastCheck.artifact || lastCheck.incompatibleReason) {
      return check({ silent: false });
    }
    return downloadInternal(lastCheck, cfg);
  };

  const applyAndRestart = async (request?: DeviceUpdateRequest): Promise<void> => {
    if (opts.isAttached()) throw new Error("正在使用外接的 Kulo 主机。请先正常退出该主机，再更新应用。");
    const snapshot = prepared;
    if (disposed || !snapshot || status.state !== "ready" || activeManualCheckGen !== 0) {
      throw new Error("当前没有已就绪的新版本可供更新。");
    }
    if (request?.expectedVersion !== undefined && request.expectedVersion.replace(/^v/, "") !== snapshot.version) {
      throw new Error("准备安装的版本与设备请求不一致，请重新检查更新。");
    }
    const selected = request?.expectedMacHealth;
    const macHealth = snapshot.installKind === "mac-bundle" && snapshot.macInventoryHash
      ? { formatVersion: 1 as const, version: snapshot.version, archiveSha256: snapshot.archiveSha256, inventoryHash: snapshot.macInventoryHash }
      : undefined;
    if (selected && (!macHealth || selected.version !== macHealth.version || selected.archiveSha256 !== macHealth.archiveSha256 ||
        selected.inventoryHash !== macHealth.inventoryHash)) {
      throw new Error("本机准备的安装包与设备选定的安装包不一致，请重新检查更新。");
    }
    if (!opts.nodePath) throw new Error("未找到自带的 Node 运行时。");
    if (!opts.confirmInstall) throw new Error("无法打开本机确认窗口，未安装更新。");
    const applyGen = ++opGen;
    const requireCurrent = () => {
      if (disposed || applyGen !== opGen || prepared !== snapshot || opts.isAttached() ||
          (request && !request.stillCurrent())) throw new Error("更新请求已经失效，请重新检查更新。");
    };
    emit({ state: "verifying", error: undefined });
    try {
      await verifyPreparedDesktopUpdate(snapshot);
      requireCurrent();
      const approved = await opts.confirmInstall(Object.freeze({
        currentVersion: opts.currentVersion, version: snapshot.version, targetPath: snapshot.targetPath,
        installKind: snapshot.installKind, archiveSha256: snapshot.archiveSha256,
        fromDevices: Boolean(request), releaseNotes: status.releaseNotes,
      }));
      requireCurrent();
      if (approved !== true) {
        emit({ state: "ready", error: undefined });
        if (request) throw new Error("本机已取消更新。");
        return;
      }
      emit({ state: "applying", error: undefined });
      const before = await opts.onBeforeApply?.();
      requireCurrent();
      // The worker launcher verifies the same immutable snapshot again after the native dialog.
      await spawnDetachedDesktopUpdater({
        ...snapshot,
        nodePath: opts.nodePath,
        parentPid: process.pid,
        hostPid: before?.hostPid,
        expectedBundleId: opts.bundleId,
        expectedTeamId: trust?.macTeamId,
        runnerRoot: path.join(snapshot.dataDir, "updates", "runner"),
      }, requireCurrent);
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "desktop_update_cancelled") {
        if (!disposed) emit({ state: "ready", error: undefined });
        if (request) throw err;
        return;
      }
      if (!disposed && status.state !== "ready") {
        prepared = undefined;
        lastCheck = undefined;
        const msg = err instanceof Error ? err.message : String(err);
        opts.onLog(`更新交接失败：${msg}`);
        emit({ state: "error", availableVersion: undefined, downloadedBytes: undefined, totalBytes: undefined,
          releaseNotes: undefined, publishedAt: undefined, error: msg });
      }
      throw err;
    }
    opts.onLog(`已启动独立更新器，准备重启升级至 v${snapshot.version}。`);
    try { await request?.onHandoff(snapshot.version, macHealth); }
    finally { opts.onQuit(); }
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
