import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { readDeviceUpdateRecord, retainVerifiedHandoff, writeDeviceUpdateRecord, type PendingDeviceUpdate } from "./device-update-store.js";
import type { ReviewDeviceInstall } from "./device-update-owner.js";
import type { DeviceSshConnector } from "./device-ssh.js";
import type { DeviceInterconnectionManager } from "./devices.js";

const RESTART_STALE_MS = 5 * 60_000;
const PEER_BUNDLE_URL = new URL("../../env/dist/peer.mjs", import.meta.url);

export interface LocalHeadlessInstallConfig {
  appRoot: string;
  installRoot: string;
  dataDir: string;
  runningReceipt?: P.HeadlessReleaseReceipt;
  closeRuntime: () => Promise<void>;
  restart?: () => void | Promise<void>;
  exit?: (code: number) => void;
}

export interface DeviceUpdateCoordinatorOptions {
  devices: DeviceInterconnectionManager;
  env: E.EnvManager;
  getSshConnector: () => DeviceSshConnector | undefined;
  reviewInstall?: ReviewDeviceInstall;
  guardLocalTasks: (force: boolean) => Promise<void>;
  guardRemoteTasks: (deviceId: string, force: boolean) => Promise<void>;
  updateStateDir?: string;
  updateTrustDir?: string;
  allowLocalUpdateHttp?: boolean;
  updateFetch?: typeof fetch;
  localHeadlessInstall?: LocalHeadlessInstallConfig;
  onLocalDesktopUpdate?: (onStatus: (st: P.RemoteDeviceUpdateStatusReport) => void, expectedVersion?: string,
    expectedMacHealth?: P.KuloMacReleaseHealth) => Promise<P.RemoteDeviceUpdateResult>;
  localMac?: { inventoryHash: string; arch: string };
  peerBundlePath?: string;
}

interface CachedPeerBundle {
  path: string;
  mtimeMs: number;
  size: number;
  sha256: string;
}

function sameVersion(actual?: string, expected?: string): boolean {
  const running = actual?.trim(), target = expected?.trim();
  return !!running && !!target && !!P.parseReleaseSemver(target) && running.replace(/^v/, "") === target.replace(/^v/, "");
}

type RunningUpdate = Pick<P.EnvNodeDescriptor, "kuloVersion" | "headlessReceipt" | "macInventoryHash">;

function isMacDesktop(node: P.EnvNodeDescriptor) {
  return node.updateMode === "desktop" && node.platform === "darwin";
}

function matchesUpdate(pending: PendingDeviceUpdate, live?: RunningUpdate) {
  if (!live || !sameVersion(live.kuloVersion, pending.version)) return false;
  if (pending.macHealth) return live.macInventoryHash === pending.macHealth.inventoryHash;
  return !!live.headlessReceipt && live.headlessReceipt.archiveSha256 === pending.archiveSha256 &&
    (!pending.receipt || live.headlessReceipt.runtimeSha256 === pending.receipt.runtimeSha256);
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function errMsg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function safeCompareSemver(a: string, b: string): number {
  try {
    return P.compareReleaseSemver(a, b);
  } catch {
    return 0;
  }
}

function isActiveUpdatePhase(state: P.DeviceRemoteUpdatePhase): boolean {
  return state === "checking" || state === "downloading" || state === "verifying" || state === "updating" || state === "restarting";
}

/** Coordinates release feed checks, per-device progress, and remote/local upgrades for computer nodes. */
export class DeviceUpdateCoordinator {
  readonly #o: DeviceUpdateCoordinatorOptions;
  readonly #admitting = new Set<string>();
  readonly #statuses = new Map<string, P.DeviceRemoteUpdateStatus>();
  readonly #pending = new Map<string, PendingDeviceUpdate>();
  readonly #loaded = new Map<string, { scope: string; unavailable?: boolean }>();
  #macReleases = new Map<string, P.KuloMacReleaseHealth>();
  #runtimeArchives = new Map<string, string>();
  #latestRelease?: P.HubLatestReleaseInfo;
  #cachedBundle?: CachedPeerBundle;
  #cachedDeps?: { script: string; sha256: string };
  #checking?: Promise<{ hubVersion: string; latestRelease?: P.HubLatestReleaseInfo; unconfigured?: boolean }>;

  constructor(options: DeviceUpdateCoordinatorOptions) {
    this.#o = options;
  }

  getLatestRelease(): P.HubLatestReleaseInfo | undefined {
    return this.#latestRelease ? { ...this.#latestRelease } : undefined;
  }

  isUpdating(id: string) {
    const status = this.getDeviceStatus(id);
    return this.#admitting.has(id) || Boolean(status && isActiveUpdatePhase(status.state));
  }

  async standbyRelease(arch: string, signal: AbortSignal): Promise<string> {
    // This transaction is cancellable independently of ordinary device updates.
    const root = this.#resolveTrustRoot();
    const trust = root && await E.loadReleaseUpdateTrust(root, { allowLocalHttp: this.#o.allowLocalUpdateHttp });
    if (!trust) throw new KuloHttpError(409, "update_unconfigured", "请使用已配置正式签名发布源的主机版本。");
    const { feed } = await E.fetchVerifiedReleaseFeed({
      feedUrls: trust.feedUrls, trustedKeys: trust.keys, fetch: this.#o.updateFetch,
      signal, allowLocalHttp: this.#o.allowLocalUpdateHttp, requireStable: true,
    });
    const artifact = feed.artifacts.find(a => a.kind === "headless-runtime" && a.platform === "linux" &&
      a.arch === arch && a.target === `linux-${arch}-runtime` && a.name === `Kulo-Runtime-${P.KULO_VERSION}-linux-${arch}.tar.gz`);
    if (!artifact || feed.version !== P.KULO_VERSION) {
      throw new KuloHttpError(409, "standby_release_missing", "暂未找到与主机版本一致的 Linux 运行包，请检查主机更新。");
    }
    return artifact.sha256;
  }

  #unavailable(id: string) {
    const slot = this.#loaded.get(id);
    if (slot) slot.unavailable = true;
    this.#statuses.set(id, { state: "error", updatedAt: Date.now(),
      error: "无法读写升级核对记录，结果未知。请检查主机存储和实际版本，暂不重复升级。" });
  }

  #save(id: string, next?: PendingDeviceUpdate | "verified"): boolean {
    const slot = this.#loaded.get(id), dir = this.#o.updateStateDir;
    if (slot?.unavailable) return false;
    if (dir && slot && (next || this.#pending.has(id))) {
      try {
        if (next === "verified") retainVerifiedHandoff(dir, slot.scope);
        else writeDeviceUpdateRecord(dir, slot.scope, next);
      } catch { this.#unavailable(id); return false; }
    }
    if (next && next !== "verified") this.#pending.set(id, next);
    else this.#pending.delete(id);
    return true;
  }

  #unknown(id: string, pending: PendingDeviceUpdate) {
    this.#statuses.set(id, compact({ state: "error" as const, updatedAt: pending.startedAt, targetVersion: pending.version,
      error: "升级请求中断，尚未取得完整回执，结果未知。请先核对设备实际版本，系统不会自动重发。" }));
  }

  #requireStorage(id: string) {
    if (this.#loaded.get(id)?.unavailable) {
      throw new KuloHttpError(500, "update_failed", this.#statuses.get(id)!.error!);
    }
  }

  // Supersede expired evidence only once a new explicit request has passed all guards.
  #beginUpdate(id: string, selection?: Pick<PendingDeviceUpdate, "version" | "archiveSha256" | "macHealth">) {
    this.#save(id, selection && compact({ startedAt: Date.now(), ...selection }));
    this.#requireStorage(id);
  }

  #localRuntime(): RunningUpdate {
    return { kuloVersion: P.KULO_VERSION, headlessReceipt: this.#o.localHeadlessInstall?.runningReceipt,
      macInventoryHash: this.#o.localMac?.inventoryHash };
  }

  // The record carries only the expected outcome. Recovery never dispatches
  // work, restores a permission or extends the original restart deadline.
  #restore(id: string) {
    const dir = this.#o.updateStateDir;
    if (!dir) return;
    const scope = this.#binding(id);
    if (this.#loaded.get(id)?.scope === scope) return;
    this.#loaded.set(id, { scope });
    this.#statuses.delete(id);
    this.#pending.delete(id);
    let pending: PendingDeviceUpdate | undefined;
    try { pending = readDeviceUpdateRecord(dir, scope); }
    catch { this.#unavailable(id); return; }
    if (!pending) return;
    this.#pending.set(id, pending);
    if (!pending.restartingAt) return this.#unknown(id, pending);
    this.#statuses.set(id, compact({ state: "restarting" as const, targetVersion: pending.version, updatedAt: pending.restartingAt }));
    if (this.#o.devices.isLocalPrincipal(id) && (pending.receipt || pending.macHealth) &&
        matchesUpdate(pending, this.#localRuntime()) && this.#save(id, "verified")) this.#statuses.delete(id);
  }

  getDeviceStatus(deviceId: string): P.DeviceRemoteUpdateStatus | undefined {
    if (deviceId === "local") deviceId = this.#o.devices?.localNodeId ?? deviceId;
    this.#restore(deviceId);
    const cur = this.#statuses.get(deviceId);
    if (!cur) return undefined;
    if (cur.state === "restarting" && Date.now() - cur.updatedAt > RESTART_STALE_MS) {
      const expired: P.DeviceRemoteUpdateStatus = {
        state: "error",
        ...(cur.targetVersion ? { targetVersion: cur.targetVersion } : {}),
        error: "等待重启回执超时，仍未确认目标版本正在运行。请检查设备连接和实际版本。",
        updatedAt: Date.now(),
      };
      this.#statuses.set(deviceId, expired);
      return { ...expired };
    }
    return { ...cur };
  }

  // On-demand evidence for the current conversation. Never include the raw
  // device error, download location or an installable artifact in tool output.
  inspectUpdate(id: string) {
    if (id === "local") id = this.#o.devices.localNodeId ?? id;
    const status = this.getDeviceStatus(id), pending = this.#pending.get(id);
    const local = this.#o.devices.isLocalPrincipal(id);
    const peer = local ? undefined : this.#o.env.getEnvDescriptor(id);
    const live = local ? this.#localRuntime() : peer?.online ? peer : undefined;
    const observed = live?.macInventoryHash ?? live?.headlessReceipt?.runtimeSha256;
    const inventory = (record?: PendingDeviceUpdate) => record?.macHealth?.inventoryHash ?? record?.receipt?.runtimeSha256;
    const compare = (record: PendingDeviceUpdate) => !inventory(record) || !observed || !live?.kuloVersion
      ? "unverified" : matchesUpdate(record, live) ? "matched" : "different";

    const dir = this.#o.updateStateDir, scope = this.#loaded.get(id)?.scope;
    let lastVerified, historyUnavailable;
    if (dir && scope) {
      try {
        const last = readDeviceUpdateRecord(dir, scope, "verified");
        const digest = inventory(last);
        if (last?.restartingAt && last.version && digest) {
          lastVerified = { version: last.version, handoffAt: last.restartingAt, inventory: digest.slice(0, 16), current: compare(last) };
        } else if (last) historyUnavailable = true;
      } catch { historyUnavailable = true; }
    }
    if (!status && !observed && !lastVerified && !historyUnavailable) return undefined;
    return compact({
      state: status?.state, targetVersion: status?.targetVersion,
      selectedInventory: inventory(pending)?.slice(0, 16), reportedInventory: observed?.slice(0, 16),
      selection: pending && compare(pending), lastVerified, historyUnavailable,
    });
  }

  #setStatus(deviceId: string, report: P.RemoteDeviceUpdateStatusReport): void {
    if (this.#loaded.get(deviceId)?.unavailable) return;
    const selected = this.#pending.get(deviceId);
    if (report.state === "error" && !this.#save(deviceId)) return;
    if (report.state === "up-to-date") {
      if (selected?.archiveSha256 || selected?.macHealth) {
        const live = this.#o.devices.isLocalPrincipal(deviceId) ? this.#localRuntime() : this.#o.env.getEnvDescriptor(deviceId);
        if (!matchesUpdate(selected, live)) {
          return this.#setStatus(deviceId, { state: "error", targetVersion: selected.version,
            error: "设备报告无需更新，但尚未核实当前进程与所选更新包一致。" });
        }
      }
      if (this.#save(deviceId)) this.#statuses.delete(deviceId);
      return;
    }
    const now = Date.now();
    let updatedAt = now;
    if (report.state === "restarting" && (selected || report.headlessReceipt || report.macHealth)) {
      const { headlessReceipt: receipt, macHealth } = report;
      const mac = selected?.macHealth;
      if ((report.targetVersion && selected?.version && !sameVersion(report.targetVersion, selected.version)) ||
          (mac && (macHealth?.archiveSha256 !== mac.archiveSha256 || macHealth.inventoryHash !== mac.inventoryHash)) ||
          (macHealth && (selected?.archiveSha256 || !P.isRemoteDeviceUpdateStatusReport(report))) ||
          (receipt && (!P.isHeadlessReleaseReceipt(receipt) || !report.targetVersion ||
            (selected?.archiveSha256 && receipt.archiveSha256 !== selected.archiveSha256) ||
            (selected?.receipt && receipt.runtimeSha256 !== selected.receipt.runtimeSha256)))) {
        return this.#setStatus(deviceId, { state: "error", targetVersion: selected?.version,
          error: "设备交接的运行时与所选更新包不一致，无法确认已应用。" });
      }
      updatedAt = selected?.restartingAt ?? now;
      if (!this.#save(deviceId, compact({
        startedAt: selected?.startedAt ?? now, restartingAt: updatedAt, version: selected?.version ?? report.targetVersion,
        archiveSha256: receipt?.archiveSha256 ?? selected?.archiveSha256, receipt: receipt ? { ...receipt } : selected?.receipt,
        macHealth: macHealth && { ...macHealth },
      }))) return;
    } else if (selected?.restartingAt && report.state !== "error") {
      return; // A delayed progress event cannot reopen a completed handoff.
    }
    this.#statuses.set(deviceId, compact({
      state: report.state,
      targetVersion: selected?.version ?? report.targetVersion,
      downloadedBytes: report.downloadedBytes,
      totalBytes: report.totalBytes,
      error: report.error,
      updatedAt,
    }) as P.DeviceRemoteUpdateStatus);
  }

  observePeerRegistered(envId: string, descriptor: P.EnvNodeDescriptor): void {
    if (!descriptor.online || descriptor.id !== envId) return;
    this.#restore(envId);
    const cur = this.#statuses.get(envId);
    const selected = this.#pending.get(envId);
    if (!cur || (!isActiveUpdatePhase(cur.state) && !selected?.receipt && !selected?.macHealth)) return;
    // A reconnect can be the old host. SemVer ordering also ignores build metadata.
    if (!sameVersion(descriptor.kuloVersion, cur.targetVersion)) return;
    if (selected || descriptor.updateMode === "headless-runtime" || isMacDesktop(descriptor)) {
      if (!selected?.restartingAt) return;
      const expectedRuntime = selected.macHealth ? isMacDesktop(descriptor) : descriptor.updateMode === "headless-runtime" && selected.receipt;
      if (!expectedRuntime || !matchesUpdate(selected, descriptor) || !this.#save(envId, "verified")) return;
    }
    this.#statuses.delete(envId);
  }

  observeRemoteUpdateStatus(envId: string, status: P.RemoteDeviceUpdateStatusReport): void {
    this.#restore(envId);
    this.#setStatus(envId, status);
  }

  readPeerBundle(): { path: string; sha256: string; size: number; version: string } {
    const bundlePath = this.#o.peerBundlePath ?? fileURLToPath(PEER_BUNDLE_URL);
    if (!fs.existsSync(bundlePath)) {
      throw new KuloHttpError(503, "peer_bundle_missing", "设备接入程序尚未构建，请先运行 pnpm build。");
    }
    const stat = fs.statSync(bundlePath);
    if (
      !this.#cachedBundle ||
      this.#cachedBundle.path !== bundlePath ||
      this.#cachedBundle.mtimeMs !== stat.mtimeMs ||
      this.#cachedBundle.size !== stat.size
    ) {
      const bytes = fs.readFileSync(bundlePath);
      this.#cachedBundle = { path: bundlePath, mtimeMs: stat.mtimeMs, size: stat.size, sha256: sha256Hex(bytes) };
    }
    return {
      path: this.#cachedBundle.path,
      sha256: this.#cachedBundle.sha256,
      size: this.#cachedBundle.size,
      version: P.KULO_VERSION,
    };
  }

  readPeerDepsScript(): { script: string; sha256: string } {
    if (!this.#cachedDeps) {
      const script = E.buildPeerDepsScript();
      this.#cachedDeps = { script, sha256: sha256Hex(script) };
    }
    return this.#cachedDeps;
  }

  #resolveTrustRoot(): string | undefined {
    if (this.#o.updateTrustDir) return this.#o.updateTrustDir;
    return E.detectRuntimeInstallMode().appRoot;
  }

  async checkUpdates(opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<{
    hubVersion: string;
    latestRelease?: P.HubLatestReleaseInfo;
    unconfigured?: boolean;
  }> {
    if (this.#checking && !opts.force) return this.#checking;
    const run = async () => {
      const trustRoot = this.#resolveTrustRoot();
      if (!trustRoot) {
        return { hubVersion: P.KULO_VERSION, ...(this.#latestRelease ? { latestRelease: { ...this.#latestRelease } } : {}), unconfigured: true };
      }
      const trust = await E.loadReleaseUpdateTrust(trustRoot, { allowLocalHttp: this.#o.allowLocalUpdateHttp });
      if (!trust) {
        return { hubVersion: P.KULO_VERSION, ...(this.#latestRelease ? { latestRelease: { ...this.#latestRelease } } : {}), unconfigured: true };
      }
      const { feed } = await E.fetchVerifiedReleaseFeed({
        feedUrls: trust.feedUrls,
        trustedKeys: trust.keys,
        fetch: this.#o.updateFetch,
        signal: opts.signal,
        allowLocalHttp: this.#o.allowLocalUpdateHttp,
      });
      this.#latestRelease = {
        version: feed.version,
        ...(feed.publishedAt ? { publishedAt: feed.publishedAt } : {}),
        checkedAt: Date.now(),
      };
      // Only the verified Mac app zip can carry a release health record.
      this.#macReleases = new Map(feed.artifacts.flatMap(a => a.macHealth ? [[a.arch, a.macHealth] as const] : []));
      this.#runtimeArchives = new Map(feed.artifacts
        .filter(a => a.kind === "headless-runtime" && a.platform === "linux" && a.target === `linux-${a.arch}-runtime`)
        .map(a => [a.arch, a.sha256]));
      return { hubVersion: P.KULO_VERSION, latestRelease: { ...this.#latestRelease } };
    };
    const p = run().finally(() => {
      if (this.#checking === p) this.#checking = undefined;
    });
    this.#checking = p;
    return p;
  }

  async triggerDeviceUpdate(
    deviceId: string,
    opts: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ status: "accepted" | "up-to-date"; targetVersion?: string }> {
    opts.signal?.throwIfAborted();
    if (deviceId === "local") deviceId = this.#o.devices.localNodeId ?? deviceId;
    if (this.#admitting.has(deviceId)) {
      throw new KuloHttpError(409, "update_in_progress", "该设备正在执行升级，请稍候。");
    }
    this.#checkIdle(deviceId);
    // Reserve before the task guard can suspend or stop anything. Never queue
    // duplicate requests: the second one must not run after the first finishes.
    this.#admitting.add(deviceId);
    try { return await this.#startUpdate(deviceId, opts); }
    finally { this.#admitting.delete(deviceId); }
  }

  #binding(deviceId: string): string {
    const devices = this.#o.devices;
    const local = devices.isLocalPrincipal(deviceId);
    const peer = local ? undefined : devices.getDeviceRecord(deviceId);
    return sha256Hex(JSON.stringify([devices.hubId, devices.localNodeId, devices.clusterEpoch,
      deviceId, local, peer?.id, peer?.pairedAt, peer?.kind, peer?.mobile]));
  }

  #checkIdle(id: string) {
    const active = this.getDeviceStatus(id);
    this.#requireStorage(id);
    if (active && isActiveUpdatePhase(active.state)) {
      throw new KuloHttpError(409, "update_in_progress", "该设备正在执行升级，请稍候。");
    }
    const pending = this.#pending.get(id);
    if (pending && Date.now() - (pending.restartingAt ?? pending.startedAt) <= RESTART_STALE_MS) {
      throw new KuloHttpError(409, "update_in_progress", "上次升级结果仍未确认，请等待设备回执。");
    }
  }

  async #startUpdate(deviceId: string, opts: { force?: boolean; signal?: AbortSignal }): Promise<{
    status: "accepted" | "up-to-date"; targetVersion?: string;
  }> {
    const force = opts.force === true;
    const isLocal = this.#o.devices.isLocalPrincipal(deviceId);
    const binding = this.#binding(deviceId);
    const recheck = () => {
      opts.signal?.throwIfAborted();
      if (binding !== this.#binding(deviceId)) {
        throw new KuloHttpError(409, "update_failed", "设备配对或主机已变更，请重新核对升级目标。");
      }
      this.#checkIdle(deviceId);
    };
    // Capture the verified selection before waiting for running tasks or reading local trust.
    const selectedVersion = this.#latestRelease?.version;
    const runtimeArchives = this.#runtimeArchives;
    const macReleases = this.#macReleases;
    const macSelection = (arch: string) => {
      const macHealth = macReleases.get(arch);
      if (selectedVersion && !macHealth) throw new KuloHttpError(409, "update_unsupported", "已检查的发布清单中没有该架构已验证的 Mac 更新包。");
      return { version: selectedVersion, macHealth };
    };
    const headlessArchive = (arch: string) => {
      if (!selectedVersion) return undefined;
      const digest = runtimeArchives.get(arch);
      if (!digest) throw new KuloHttpError(409, "update_unsupported", "已检查的发布清单中没有该架构的无头运行时。");
      return digest;
    };
    if (isLocal) {
      if (this.#o.onLocalDesktopUpdate) {
        const expectedVersion = selectedVersion;
        const mac = this.#o.localMac && macSelection(this.#o.localMac.arch);
        await this.#o.guardLocalTasks(force);
        recheck();
        this.#beginUpdate(deviceId, mac);
        this.#setStatus(deviceId, { state: "checking", targetVersion: expectedVersion });
        let res: P.RemoteDeviceUpdateResult;
        try {
          res = await this.#o.onLocalDesktopUpdate(st => this.#setStatus(deviceId, st), expectedVersion, mac?.macHealth);
        } catch (error) {
          if (this.#statuses.get(deviceId)?.state !== "restarting") {
            this.#setStatus(deviceId, { state: "error", targetVersion: expectedVersion, error: "本机更新中断，结果未知，请核对当前版本。" });
          }
          throw error;
        }
        if (res.status === "failed") {
          const code = res.errorCode ?? "update_failed";
          this.#setStatus(deviceId, { state: "error", error: res.error ?? "主机升级失败。" });
          throw new KuloHttpError(code === "update_unconfigured" || code === "update_unsupported" ? 409 : 500, code, res.error ?? "主机升级失败。");
        }
        if (res.status === "up-to-date") {
          this.#setStatus(deviceId, { state: "up-to-date" });
          const observed = this.#statuses.get(deviceId);
          if (observed?.state === "error") throw new KuloHttpError(409, "update_failed", observed.error!);
          return { status: "up-to-date", targetVersion: P.KULO_VERSION };
        }
        return { status: "accepted", ...(res.targetVersion ? { targetVersion: res.targetVersion } : {}) };
      }
      if (this.#o.localHeadlessInstall) {
        const cfg = this.#o.localHeadlessInstall;
        const trust = await E.loadReleaseUpdateTrust(cfg.appRoot, { allowLocalHttp: this.#o.allowLocalUpdateHttp });
        recheck();
        if (!trust) throw new KuloHttpError(409, "update_unconfigured", "此主机未配置在线更新信任信息。");
        const targetVersion = selectedVersion;
        const expectedArchiveSha256 = headlessArchive(process.arch);
        if (this.#o.reviewInstall) {
          await this.#o.reviewInstall({ deviceId, binding, current: P.KULO_VERSION,
            request: { mode: "official", expectedVersion: targetVersion, expectedArchiveSha256, force } }, opts.signal);
          recheck();
        }
        await this.#o.guardLocalTasks(force);
        recheck();
        this.#beginUpdate(deviceId, { version: targetVersion, archiveSha256: expectedArchiveSha256 });
        this.#setStatus(deviceId, { state: "checking", ...(targetVersion ? { targetVersion } : {}) });
        void E.applyHeadlessRuntimeRemoteUpdate({
          appRoot: cfg.appRoot,
          installRoot: cfg.installRoot,
          expectedVersion: targetVersion,
          expectedArchiveSha256, runningReceipt: cfg.runningReceipt,
          dataDir: cfg.dataDir,
          allowLocalHttp: this.#o.allowLocalUpdateHttp,
          fetch: this.#o.updateFetch,
          onStatus: (st) => {
            if (binding !== this.#binding(deviceId)) throw new Error("升级期间主机已变更。");
            this.#setStatus(deviceId, st);
            this.#requireStorage(deviceId);
          },
          closeRuntime: cfg.closeRuntime,
          restart: cfg.restart,
          exit: cfg.exit,
        }).catch((err: unknown) => {
          if (binding !== this.#binding(deviceId)) return;
          this.#setStatus(deviceId, { state: "error", ...(targetVersion ? { targetVersion } : {}), error: errMsg(err, "主机升级失败。") });
        });
        return { status: "accepted", ...(targetVersion ? { targetVersion } : {}) };
      }
      throw new KuloHttpError(409, "update_unsupported", "当前主机运行在源码或受管模式，不支持远程自动升级。");
    }

    const rec = this.#o.devices.getDeviceRecord(deviceId);
    if (!rec) throw new KuloHttpError(404, "device_not_found", "找不到已配对的设备。");
    if (rec.mobile) throw new KuloHttpError(400, "mobile_update_unsupported", "移动端与 Watch 暂不支持从此处远程升级。");

    const env = this.#o.env.getEnvDescriptor(deviceId);
    if (!env?.online) throw new KuloHttpError(409, "device_offline", "设备当前离线，无法执行远程升级。");

    const runtime = (node: P.EnvNodeDescriptor, record = this.#o.devices.getDeviceRecord(deviceId)) => JSON.stringify([
      node.platform, node.arch, node.updateMode ?? record?.updateMode, node.kuloVersion ?? record?.kuloVersion,
      node.headlessReceipt?.archiveSha256, node.headlessReceipt?.runtimeSha256, node.macInventoryHash,
      node.capabilities.includes(P.REMOTE_UPDATE_CAPABILITY),
    ]);
    const before = runtime(env, rec);
    const recheckPeer = () => {
      recheck();
      const current = this.#o.env.getEnvDescriptor(deviceId);
      if (!current?.online) throw new KuloHttpError(409, "device_offline", "设备当前离线，未发送升级请求。");
      if (runtime(current) !== before) throw new KuloHttpError(409, "update_failed", "设备运行环境已变化，请重新核对升级目标。");
    };
    const admitPeer = async (request: P.RemoteDeviceUpdateRequest) => {
      if (this.#o.reviewInstall && (request.mode === "peer-bundle" || !isMacDesktop(env))) {
        await this.#o.reviewInstall({ deviceId, name: env.name, current: env.kuloVersion ?? rec.kuloVersion,
          binding, request }, opts.signal);
        recheckPeer();
      }
      await this.#o.guardRemoteTasks(deviceId, force);
    };
    const supportsRemote = env.capabilities.includes(P.REMOTE_UPDATE_CAPABILITY);
    if (supportsRemote) {
      const mode = env.updateMode ?? rec.updateMode ?? "unknown";
      let req: P.RemoteDeviceUpdateRequest;
      let expectedVersion: string | undefined;
      const mac = isMacDesktop(env) ? macSelection(env.arch) : undefined;

      if (mode === "peer-bundle") {
        const curVer = env.kuloVersion ?? rec.kuloVersion;
        if (curVer && safeCompareSemver(P.KULO_VERSION, curVer) <= 0) {
          if (this.#latestRelease && safeCompareSemver(this.#latestRelease.version, P.KULO_VERSION) > 0) {
            throw new KuloHttpError(
              409,
              "update_host_first",
              `请先升级主机至 v${this.#latestRelease.version}，再同步升级该节点。`,
            );
          }
          return { status: "up-to-date", targetVersion: curVer };
        }
        const bundle = this.readPeerBundle();
        const deps = this.readPeerDepsScript();
        expectedVersion = P.KULO_VERSION;
        req = { mode: "peer-bundle", expectedVersion, peerBundleSha256: bundle.sha256, depsScriptSha256: deps.sha256, force };
      } else if (mode === "desktop" || mode === "headless-runtime") {
        expectedVersion = selectedVersion;
        req = { mode: "official", ...(expectedVersion ? { expectedVersion } : {}), force };
        if (mode === "headless-runtime") {
          const archiveSha256 = headlessArchive(env.arch);
          if (archiveSha256) req.expectedArchiveSha256 = archiveSha256;
        } else if (mac?.macHealth) req.expectedMacHealth = mac.macHealth;
      } else {
        throw new KuloHttpError(409, "update_unsupported", "该设备当前运行模式不支持远程升级。");
      }

      await admitPeer(req);
      recheckPeer();
      this.#beginUpdate(deviceId, mode === "headless-runtime"
        ? { version: expectedVersion, archiveSha256: req.expectedArchiveSha256 } : mac);
      const prevStatus = this.#statuses.get(deviceId);
      let response: Promise<P.RemoteDeviceUpdateResult>;
      try { response = this.#o.env.requestRemoteUpdate(deviceId, req, { signal: opts.signal }); }
      catch (error) {
        // The Env manager rejected the device or request before creating an RPC.
        if (mode === "headless-runtime" || mac) this.#save(deviceId);
        throw error;
      }
      const result = await response.catch(error => {
        const wait = this.#pending.get(deviceId);
        if (binding === this.#binding(deviceId) && wait && !wait.restartingAt) this.#unknown(deviceId, wait);
        throw error;
      });
      if (binding !== this.#binding(deviceId)) {
        throw new KuloHttpError(409, "update_failed", "发出请求后设备配对或主机已变更，原设备的升级结果未知。");
      }
      this.#requireStorage(deviceId);
      if (result.status === "failed") {
        const code = result.errorCode ?? "update_failed";
        const status = code === "remote_tasks_running" || code === "update_in_progress" || code === "update_unsupported" || code === "update_unconfigured" ? 409 : 500;
        const msg = result.error ?? "远程升级失败。";
        if (code === "remote_tasks_running") this.#save(deviceId);
        else this.#setStatus(deviceId, { state: "error", ...(expectedVersion ? { targetVersion: expectedVersion } : {}), error: msg });
        throw new KuloHttpError(status, code, msg);
      }
      if (result.status === "up-to-date") {
        const current = this.#statuses.get(deviceId);
        if (current !== prevStatus && current?.state === "error") throw new KuloHttpError(409, "update_failed", current.error!);
        this.#setStatus(deviceId, { state: "up-to-date" });
        const observed = this.#statuses.get(deviceId);
        if (observed?.state === "error") throw new KuloHttpError(409, "update_failed", observed.error!);
        return { status: "up-to-date", targetVersion: result.version ?? env.kuloVersion };
      }
      const tv = result.targetVersion ?? expectedVersion;
      const wait = this.#pending.get(deviceId);
      if (wait && !wait.version && tv && P.parseReleaseSemver(tv)) {
        this.#save(deviceId, { ...wait, version: tv });
        this.#requireStorage(deviceId);
      }
      // A registration and the resulting completion can both beat the RPC
      // acknowledgement, leaving the status absent both before and after.
      if (this.#statuses.get(deviceId) === prevStatus && ((mode !== "headless-runtime" && !mac) || wait)) {
        this.#setStatus(deviceId, { state: "updating", ...(tv ? { targetVersion: tv } : {}) });
      }
      return { status: "accepted", ...(tv ? { targetVersion: tv } : {}) };
    }

    if (rec.kind === "ssh" && rec.hasSsh) {
      const ssh = this.#o.getSshConnector();
      const clientToken = this.#o.devices.resolveClientSecret(deviceId);
      if (!ssh || !clientToken) {
        throw new KuloHttpError(409, "update_unsupported", "当前 SSH 升级通道不可用。");
      }
      const bundle = this.readPeerBundle();
      const deps = this.readPeerDepsScript();
      await admitPeer({ mode: "peer-bundle", expectedVersion: P.KULO_VERSION,
        peerBundleSha256: bundle.sha256, depsScriptSha256: deps.sha256, force });
      recheckPeer();
      this.#beginUpdate(deviceId);
      this.#setStatus(deviceId, { state: "updating", targetVersion: P.KULO_VERSION });
      void ssh.upgradeLegacyPeer(deviceId, {
        clientToken,
        expectedSha256: bundle.sha256,
        depsSha256: deps.sha256,
      }).then(
        () => this.#setStatus(deviceId, { state: "restarting", targetVersion: P.KULO_VERSION }),
        (err: unknown) => this.#setStatus(deviceId, {
          state: "error",
          targetVersion: P.KULO_VERSION,
          error: errMsg(err, "SSH 远程升级失败。"),
        }),
      );
      return { status: "accepted", targetVersion: P.KULO_VERSION };
    }

    throw new KuloHttpError(
      409,
      "update_unsupported",
      "该设备运行的是旧版 Kulo 客户端，请先在该设备上手动升级或重新接入一次，之后即可支持远程一键升级。",
    );
  }
}
