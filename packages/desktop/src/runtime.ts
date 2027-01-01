import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { KuloHub, KuloHubServer } from "@kulo/hub";
import {
  type DevicePeerConfig,
  type DeviceUpdateMode,
  type KuloMacReleaseHealth,
  type RemoteDeviceUpdateResult,
  type RemoteDeviceUpdateStatusReport,
} from "@kulo/protocol";
import { createDataUnlockChannel } from "./data-unlock.js";
import { desktopRuntimeIdentity } from "./runtime-health.js";
import {
  buildRuntimeEnvironment, loadDesktopRuntimeOptions, prepareDesktopRuntime,
  desktopManagedPaths, readDesktopRuntimePort, resolveDesktopRuntimePaths, saveDesktopRuntimePort,
} from "./runtime-config.js";

interface Closable { close(): Promise<unknown>; probeConnection?(): void }
export interface RuntimeResources { server?: Closable; hub?: Closable; publicIngress?: { stop(): Promise<void> } }

async function closeAll(fns: Array<(() => Promise<unknown> | undefined) | undefined>, message: string) {
  const errs: unknown[] = [];
  for (const fn of fns) try { await fn?.(); } catch (e) { errs.push(e); }
  if (errs.length) throw new AggregateError(errs, message);
}
export function createRuntimeShutdown(r: RuntimeResources): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => closing ??= closeAll([() => r.server?.close(), () => r.hub?.close(), () => r.publicIngress?.stop()], "Kulo 后台服务未能完整关闭。");
}
function isolateProcess() {
  const options = loadDesktopRuntimeOptions(process.env), env = buildRuntimeEnvironment(process.env, options);
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
  if (process.platform !== "win32") process.umask(0o077);
  return { options, paths: resolveDesktopRuntimePaths(options.dataDir) };
}
export async function runDesktopPrepareStateStorage() {
  const { paths } = isolateProcess();
  const [{ claimKuloRuntime }, { prepareStateStorage }] = await Promise.all([import("@kulo/env/local-instance"), import("@kulo/hub")]);
  const owner = claimKuloRuntime(paths.stateDir);
  try { await prepareStateStorage(paths.stateDir, { preflight: true }); } finally { owner.close(); }
}
const sendErr = (message: string, code?: number) => {
  if (process.connected) process.send?.({ type: "error", message }, () => { if (code !== undefined) process.exit(code); });
  else { console.error(message); if (code !== undefined) process.exit(code); }
};
export async function runDesktopRuntime(optionsOverride: {
  keyStore?: { getOrCreateKey(namespace: string, create?: boolean): Promise<Buffer> };
} = {}) {
  if (!process.send) throw new Error("Kulo 后台服务需要由桌面客户端启动。");
  const { options, paths } = isolateProcess(), { dataDir, stateDir, identityDir, workspaceDir, peerConfigPath } = paths;
  const token = prepareDesktopRuntime(paths);
  let port = readDesktopRuntimePort(paths);
  process.chdir(dataDir);
  let hub: KuloHub | undefined, peer: DevicePeerConfig | undefined, sandbox: string | undefined;
  let roles: import("@kulo/env").DeviceRoleTransitions | undefined, owner: import("@kulo/env").LocalInstanceOwner | undefined;
  let stopping = false, finishing: Promise<void> | undefined, exitCode = 0, startupDone!: () => void;
  const startup = new Promise<void>((r) => { startupDone = r; }), resources: RuntimeResources = {}, close = createRuntimeShutdown(resources);
  const unlock = createDataUnlockChannel(request => {
    process.send!(request, error => { if (error) unlock.cancel(); });
  });
  let restarting: Promise<void> | undefined;
  let deliveryCheck: AbortController | undefined, verifiedRelease: string | undefined;
  const updateMode: DeviceUpdateMode = options.appRoot ? "desktop" : "git-checkout";
  const remoteUpdateWaiters = new Map<string, (res: RemoteDeviceUpdateResult) => void>();
  let activeRemoteUpdateStatus: ((status: RemoteDeviceUpdateStatusReport) => void) | undefined;
  const requestDesktopShellUpdate = (
    onStatus: (st: RemoteDeviceUpdateStatusReport) => void, expectedVersion?: string, expectedMacHealth?: KuloMacReleaseHealth,
  ): Promise<RemoteDeviceUpdateResult> => {
    if (!process.connected || !process.send) {
      return Promise.resolve({ status: "failed", errorCode: "update_unsupported", error: "桌面主进程连接不可用。" });
    }
    const requestId = randomUUID();
    activeRemoteUpdateStatus = onStatus;
    return new Promise<RemoteDeviceUpdateResult>((resolveReq) => {
      const timer = setTimeout(() => {
        if (!remoteUpdateWaiters.delete(requestId)) return;
        if (activeRemoteUpdateStatus === onStatus) activeRemoteUpdateStatus = undefined;
        resolveReq({ status: "failed", errorCode: "update_failed", error: "桌面主进程响应远程升级超时。" });
      }, 10_000).unref();
      remoteUpdateWaiters.set(requestId, (result) => {
        clearTimeout(timer);
        if (result.status !== "accepted" && activeRemoteUpdateStatus === onStatus) activeRemoteUpdateStatus = undefined;
        resolveReq(result);
      });
      process.send!({ type: "remote-update-request", requestId, expectedVersion, expectedMacHealth }, (err) => {
        if (!err || !remoteUpdateWaiters.delete(requestId)) return;
        clearTimeout(timer);
        if (activeRemoteUpdateStatus === onStatus) activeRemoteUpdateStatus = undefined;
        resolveReq({ status: "failed", errorCode: "update_failed", error: err.message });
      });
    });
  };
  const safeText = (raw: string) => {
    let text = (hub ? hub.connectionManager.redact(raw) : raw).replaceAll(token, "[已隐藏]");
    for (const s of [peer?.envToken, peer?.clientToken, peer?.standby?.syncToken]) if (s) text = text.replaceAll(s, "[已隐藏]");
    return text;
  };
  const safeMsg = (e: unknown) => safeText(e instanceof Error ? e.message : "未知后台服务错误。");
  const stop = (code: number) => {
    if (code !== 0) exitCode = code;
    return finishing ??= (async () => {
      stopping = true; unlock.cancel();
      for (const [id, fn] of remoteUpdateWaiters) {
        remoteUpdateWaiters.delete(id);
        fn({ status: "failed", errorCode: "update_failed", error: "桌面后台服务正在退出。" });
      }
      activeRemoteUpdateStatus = undefined;
      await startup; await roles?.settled(); await restarting;
      try { await close(); } catch (e) { sendErr(safeMsg(e)); exitCode = 1; }
      owner?.close(); process.exit(exitCode);
    })();
  };
  const fatal = (e: unknown) => { sendErr(safeMsg(e)); void stop(1); };
  process.on("message", (m: unknown) => {
    unlock.receive(m);
    const msg = m && typeof m === "object" ? (m as { type?: unknown; requestId?: unknown; result?: unknown; status?: unknown }) : undefined;
    const type = msg?.type;
    if (type === "shutdown") void stop(0);
    else if (type === "check-release-delivery" && !stopping && !restarting && !deliveryCheck && hub &&
      verifiedRelease && msg?.requestId === verifiedRelease) {
      const active = hub;
      deliveryCheck = new AbortController();
      const signal = AbortSignal.any([deliveryCheck.signal, AbortSignal.timeout(15 * 60_000)]);
      const send = (type: "release-delivery" | "release-retry-delivery") => (result: unknown) => {
        if (process.connected && !stopping && hub === active && !signal.aborted) {
          process.send?.({ type, requestId: verifiedRelease, result }, () => {});
        }
      };
      void import("@kulo/hub").then(({ readDesktopRootDelivery }) =>
        readDesktopRootDelivery(active, signal, send("release-delivery"), send("release-retry-delivery")))
        .catch(() => console.warn("无法核实新版本的回复。"));
    }
    else if (type === "system-resume" && !stopping) resources.server?.probeConnection?.();
    else if (type === "remote-update-reply" && typeof msg?.requestId === "string") {
      const waiter = remoteUpdateWaiters.get(msg.requestId);
      if (waiter) {
        remoteUpdateWaiters.delete(msg.requestId);
        waiter(msg.result as RemoteDeviceUpdateResult);
      }
    } else if (type === "remote-update-status" && msg?.status && activeRemoteUpdateStatus) {
      const st = msg.status as RemoteDeviceUpdateStatusReport;
      activeRemoteUpdateStatus(st);
      if (st.state === "up-to-date" || st.state === "error" || st.state === "restarting") {
        activeRemoteUpdateStatus = undefined;
      }
    }
  });
  for (const ev of ["disconnect", "SIGINT", "SIGTERM"] as const) process.once(ev, () => { void stop(0); });
  process.once("uncaughtException", fatal);
  process.once("unhandledRejection", fatal);
  const closeActive = async () => {
    if (deliveryCheck && !deliveryCheck.signal.aborted) {
      deliveryCheck.abort();
      if (process.connected) process.send?.({ type: "release-delivery-reset", requestId: verifiedRelease }, () => {});
    }
    const { server, hub: h } = resources;
    resources.server = undefined; resources.hub = undefined; hub = undefined;
    await closeAll([() => server?.close(), () => h?.close()], "Kulo 后台服务切换模式时未能关闭旧服务。");
  };
  const bind = <T extends Closable & { port: number }>(srv: T) => {
    resources.server = srv; port = srv.port; saveDesktopRuntimePort(paths, port); return srv;
  };
  try {
    const release = await desktopRuntimeIdentity(options.appRoot, fileURLToPath(import.meta.url), options.webDir);
    const macInventoryHash = process.platform === "darwin" ? release?.inventoryHash : undefined;
    const [
      { claimKuloRuntime, DeviceRoleTransitions, PublicIngressManager, readPeerConfig, startDevicePeer },
      { createStandbyHostBridge, getClusterProtectedPaths, recoverInterruptedClusterTransition, resolveClusterPaths, runPreStartFence, systemKeyStore },
    ] = await Promise.all([import("@kulo/env"), import("@kulo/hub/cluster-lifecycle")]);
    if (stopping) return;
    owner = claimKuloRuntime(stateDir);
    const onLog = (msg: string) => console.log(safeText(msg));
    const publicIngress = new PublicIngressManager({ stateDir, onLog });
    resources.publicIngress = publicIngress;
    const clusterPaths = resolveClusterPaths(dataDir, { hubStateDir: stateDir, peerConfigPath });
    const { extraProtectedPaths: privatePaths, managedProgramPaths } = desktopManagedPaths(options);
    const sharedProt = [join(dataDir, "chromium"), ...privatePaths, ...getClusterProtectedPaths(clusterPaths)];
    await recoverInterruptedClusterTransition(clusterPaths);
    const startPeer = async (cfg: DevicePeerConfig) => {
      if (stopping || restarting) throw new Error("Kulo 正在关闭或恢复数据。");
      if (!cfg.publicAccess?.enabled || cfg.publicAccess.allowRelay === false) await publicIngress.stop();
      await closeActive(); peer = cfg; sandbox = undefined;
      let museBlePairing: import("@kulo/env").PeerMuseBlePairingBridge | undefined;
      if (process.platform === "darwin") {
        const { createPeerMuseBlePairingBridge } = await import("@kulo/hub/muse-ble");
        museBlePairing = createPeerMuseBlePairingBridge({ stateDir, redact: safeText });
      }
      return bind(await startDevicePeer(cfg, {
        runtimeOwner: owner, publicIngress, port, configPath: peerConfigPath, authToken: token, webDistDir: options.webDir,
        protectedPaths: [...sharedProt, ...managedProgramPaths], roleTransitions: roles, standbyHost: createStandbyHostBridge({ paths: clusterPaths }), onLog,
        offlineCacheKeyStore: optionsOverride.keyStore ?? systemKeyStore(stateDir, dataDir),
        ...(museBlePairing ? { museBlePairing } : {}),
        updateMode, macInventoryHash,
        ...(updateMode === "desktop" ? {
          onRemoteUpdate: async (req, ctx) => {
            if (req.mode !== "official") {
              return { status: "failed", errorCode: "update_unsupported", error: "桌面端仅支持使用官方签名发布源升级。" };
            }
            return requestDesktopShellUpdate(ctx.reportStatus, req.expectedVersion, req.expectedMacHealth);
          },
        } : {}),
      }));
    };
    const startHub = async (restore = false): Promise<string> => {
      if (stopping || (restarting && !restore)) throw new Error("Kulo 正在关闭或恢复数据。");
      await closeActive(); peer = undefined;
      const { KuloHub, startKuloHubServer, readDataKeyFile } = await import("@kulo/hub");
      const extraProtectedPaths = [dirname(peerConfigPath), ...sharedProt];
      hub = await KuloHub.open({ dataProtection: {
        keyStore: optionsOverride.keyStore,
        unlock: async failed => stopping ? undefined : unlock.unlock(failed, readDataKeyFile),
      }, config: {
        stateDir, identityDir, webDistDir: options.webDir, localEnvRoot: workspaceDir, authToken: token, host: "127.0.0.1", port,
        envTokens: {}, workerEnvIds: [], enableLocalEnv: true, extraProtectedPaths, managedProgramPaths,
        ...(options.appRoot ? { customization: {
          dataDir, appRoot: options.appRoot, nodePath: process.execPath, runtimeArtifact: release?.artifact, macInventoryHash,
          shellVersion: options.shellVersion, sourceRoot: options.sourceRoot, trustedRoot: options.trustedRoot ?? options.appRoot,
        } } : {}),
      } });
      resources.hub = hub;
      try {
        const active = hub;
        let finish: (() => void) | undefined;
        const release = () => { if (finish) { finish(); finish = undefined; restarting = undefined; } };
        hub.envManager.protectPaths(extraProtectedPaths);
        const srv: KuloHubServer = bind(await startKuloHubServer(hub, {
          runtimeOwner: owner, publicIngress, port, webDistDir: options.webDir,
          peerConfigPath, peerRootDir: workspaceDir, roleTransitions: roles, clusterPaths,
          clusterKeyStore: optionsOverride.keyStore,
          localUpdateMode: updateMode,
          ...(options.appRoot ? { updateTrustDir: options.trustedRoot ?? options.appRoot } : {}),
          ...(updateMode === "desktop" ? {
            onLocalDesktopUpdate: requestDesktopShellUpdate,
          } : {}),
          dataRestart: {
            close: async () => {
              await roles?.settled();
              if (hub !== active || stopping || restarting) throw new Error("Kulo 运行状态已更改。");
              restarting = new Promise<void>(resolve => { finish = resolve; });
              await closeActive();
            },
            start: async () => {
              if (!finish || hub || peer) throw new Error("Kulo 服务已切换。");
              // The restore coordinator can retry once with the previous data.
              const url = await startHub(true);
              if (process.connected) process.send?.({ type: "data-restarted", mcpAppSandboxOrigin: sandbox }, () => {});
              return url;
            },
            onFailure: () => {
              if (finish && !stopping) fatal(new Error("Kulo 恢复后未能重新启动。"));
            },
            onSettled: release,
          },
        }));
        sandbox = srv.mcpAppSandboxOrigin; return srv.url;
      } catch (e) {
        const msg = safeMsg(e); await closeActive();
        throw e instanceof Error && msg === e.message ? e : new Error(msg, { cause: e });
      }
    };
    roles = new DeviceRoleTransitions({ configPath: peerConfigPath, rootDir: workspaceDir, startHub, startPeer, onRecoveryFailure: fatal });
    const initial = readPeerConfig(peerConfigPath);
    const fence = initial ? undefined : await runPreStartFence(clusterPaths, { defaultRootDir: workspaceDir });
    const peerCfg = initial ?? (fence?.action === "start_peer" ? fence.peerConfig : undefined);
    const readyUrl = peerCfg ? (await startPeer(peerCfg)).url : await startHub();
    if (stopping) return;
    verifiedRelease = hub ? release?.id : undefined;
    await new Promise<void>((res, rej) => {
      process.send!({ type: "ready", url: readyUrl, token, release, ...(sandbox ? { mcpAppSandboxOrigin: sandbox } : {}) }, (e) => (e ? rej(e) : res()));
    });
  } catch (e) {
    if (!stopping) { sendErr(safeMsg(e)); startupDone(); await stop(1); }
  }
  finally { startupDone(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const task = process.argv.includes("--prepare-state-storage") ? runDesktopPrepareStateStorage() : runDesktopRuntime();
  void task.catch((e: unknown) => sendErr(e instanceof Error ? e.message : "Kulo 后台服务启动失败。", 1));
}
