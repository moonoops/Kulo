import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import type { DeviceSshConnector } from "./device-ssh.js";
import type { DeviceInterconnectionManager } from "./devices.js";

const RESTART_STALE_MS = 5 * 60_000;
const PEER_BUNDLE_URL = new URL("../../env/dist/peer.mjs", import.meta.url);

export interface LocalHeadlessInstallConfig {
  appRoot: string;
  installRoot: string;
  dataDir: string;
  closeRuntime: () => Promise<void>;
  restart?: () => void;
  exit?: (code: number) => void;
}

export interface DeviceUpdateCoordinatorOptions {
  devices: DeviceInterconnectionManager;
  env: E.EnvManager;
  getSshConnector: () => DeviceSshConnector | undefined;
  guardLocalTasks: (force: boolean) => Promise<void>;
  guardRemoteTasks: (deviceId: string, force: boolean) => Promise<void>;
  updateTrustDir?: string;
  allowLocalUpdateHttp?: boolean;
  updateFetch?: typeof fetch;
  localHeadlessInstall?: LocalHeadlessInstallConfig;
  onLocalDesktopUpdate?: (onStatus: (st: P.RemoteDeviceUpdateStatusReport) => void) => Promise<P.RemoteDeviceUpdateResult>;
  peerBundlePath?: string;
}

interface CachedPeerBundle {
  path: string;
  mtimeMs: number;
  size: number;
  sha256: string;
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
  readonly #statuses = new Map<string, P.DeviceRemoteUpdateStatus>();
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

  getDeviceStatus(deviceId: string): P.DeviceRemoteUpdateStatus | undefined {
    const cur = this.#statuses.get(deviceId);
    if (!cur) return undefined;
    if (cur.state === "restarting" && Date.now() - cur.updatedAt > RESTART_STALE_MS) {
      const expired: P.DeviceRemoteUpdateStatus = {
        state: "error",
        ...(cur.targetVersion ? { targetVersion: cur.targetVersion } : {}),
        error: "设备重启超时，请检查该设备是否在线。",
        updatedAt: Date.now(),
      };
      this.#statuses.set(deviceId, expired);
      return { ...expired };
    }
    return { ...cur };
  }

  #setStatus(deviceId: string, report: P.RemoteDeviceUpdateStatusReport): void {
    if (report.state === "up-to-date") {
      this.#statuses.delete(deviceId);
      return;
    }
    this.#statuses.set(deviceId, compact({
      state: report.state,
      targetVersion: report.targetVersion,
      downloadedBytes: report.downloadedBytes,
      totalBytes: report.totalBytes,
      error: report.error,
      updatedAt: Date.now(),
    }) as P.DeviceRemoteUpdateStatus);
  }

  observePeerRegistered(envId: string, descriptor: P.EnvNodeDescriptor): void {
    const cur = this.#statuses.get(envId);
    if (!cur || !isActiveUpdatePhase(cur.state)) return;
    if (!descriptor.kuloVersion) return;
    if (cur.targetVersion && safeCompareSemver(descriptor.kuloVersion, cur.targetVersion) >= 0) {
      this.#statuses.delete(envId);
    } else if (cur.state === "restarting") {
      this.#statuses.delete(envId);
    }
  }

  observeRemoteUpdateStatus(envId: string, status: P.RemoteDeviceUpdateStatusReport): void {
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
    const force = opts.force === true;
    const isLocal = this.#o.devices.isLocalPrincipal(deviceId);
    const active = this.getDeviceStatus(deviceId);
    if (active && isActiveUpdatePhase(active.state)) {
      throw new KuloHttpError(409, "update_in_progress", "该设备正在执行升级，请稍候。");
    }

    if (isLocal) {
      await this.#o.guardLocalTasks(force);
      if (this.#o.onLocalDesktopUpdate) {
        this.#setStatus(deviceId, { state: "checking", targetVersion: this.#latestRelease?.version });
        const res = await this.#o.onLocalDesktopUpdate((st) => this.#setStatus(deviceId, st));
        if (res.status === "failed") {
          const code = res.errorCode ?? "update_failed";
          this.#setStatus(deviceId, { state: "error", error: res.error ?? "主机升级失败。" });
          throw new KuloHttpError(code === "update_unconfigured" || code === "update_unsupported" ? 409 : 500, code, res.error ?? "主机升级失败。");
        }
        if (res.status === "up-to-date") {
          this.#statuses.delete(deviceId);
          return { status: "up-to-date", targetVersion: P.KULO_VERSION };
        }
        return { status: "accepted", ...(res.targetVersion ? { targetVersion: res.targetVersion } : {}) };
      }
      if (this.#o.localHeadlessInstall) {
        const cfg = this.#o.localHeadlessInstall;
        const trust = await E.loadReleaseUpdateTrust(cfg.appRoot, { allowLocalHttp: this.#o.allowLocalUpdateHttp });
        if (!trust) throw new KuloHttpError(409, "update_unconfigured", "此主机未配置在线更新信任信息。");
        const targetVersion = this.#latestRelease?.version;
        this.#setStatus(deviceId, { state: "checking", ...(targetVersion ? { targetVersion } : {}) });
        void E.applyHeadlessRuntimeRemoteUpdate({
          appRoot: cfg.appRoot,
          installRoot: cfg.installRoot,
          dataDir: cfg.dataDir,
          allowLocalHttp: this.#o.allowLocalUpdateHttp,
          fetch: this.#o.updateFetch,
          onStatus: (st) => this.#setStatus(deviceId, st),
          closeRuntime: cfg.closeRuntime,
          restart: cfg.restart,
          exit: cfg.exit,
        }).catch((err: unknown) => {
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

    const supportsRemote = env.capabilities.includes(P.REMOTE_UPDATE_CAPABILITY);
    if (supportsRemote) {
      await this.#o.guardRemoteTasks(deviceId, force);
      const mode = env.updateMode ?? rec.updateMode ?? "unknown";
      let req: P.RemoteDeviceUpdateRequest;
      let expectedVersion: string | undefined;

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
        expectedVersion = this.#latestRelease?.version;
        req = { mode: "official", ...(expectedVersion ? { expectedVersion } : {}), force };
      } else {
        throw new KuloHttpError(409, "update_unsupported", "该设备当前运行模式不支持远程升级。");
      }

      const prevStatus = this.#statuses.get(deviceId);
      const result = await this.#o.env.requestRemoteUpdate(deviceId, req, { signal: opts.signal });
      if (result.status === "failed") {
        const code = result.errorCode ?? "update_failed";
        const status = code === "remote_tasks_running" || code === "update_in_progress" || code === "update_unsupported" || code === "update_unconfigured" ? 409 : 500;
        const msg = result.error ?? "远程升级失败。";
        if (code !== "remote_tasks_running") this.#setStatus(deviceId, { state: "error", ...(expectedVersion ? { targetVersion: expectedVersion } : {}), error: msg });
        throw new KuloHttpError(status, code, msg);
      }
      if (result.status === "up-to-date") {
        this.#statuses.delete(deviceId);
        return { status: "up-to-date", targetVersion: result.version ?? env.kuloVersion };
      }
      const tv = result.targetVersion ?? expectedVersion;
      if (this.#statuses.get(deviceId) === prevStatus) {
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
      await this.#o.guardRemoteTasks(deviceId, force);
      const bundle = this.readPeerBundle();
      const deps = this.readPeerDepsScript();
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
