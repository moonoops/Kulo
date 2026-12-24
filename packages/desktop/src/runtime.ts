import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { KuloHub, KuloHubServer } from "@kulo/hub";
import type { DevicePeerConfig } from "@kulo/protocol";
import { createDataUnlockChannel } from "./data-unlock.js";
import {
  buildRuntimeEnvironment, loadDesktopRuntimeOptions, prepareDesktopRuntime,
  readDesktopRuntimePort, resolveDesktopRuntimePaths, saveDesktopRuntimePort,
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
  const safeText = (raw: string) => {
    let text = (hub ? hub.connectionManager.redact(raw) : raw).replaceAll(token, "[已隐藏]");
    for (const s of [peer?.envToken, peer?.clientToken, peer?.standby?.syncToken]) if (s) text = text.replaceAll(s, "[已隐藏]");
    return text;
  };
  const safeMsg = (e: unknown) => safeText(e instanceof Error ? e.message : "未知后台服务错误。");
  const stop = (code: number) => {
    if (code !== 0) exitCode = code;
    return finishing ??= (async () => {
      stopping = true; unlock.cancel(); await startup; await roles?.settled(); await restarting;
      try { await close(); } catch (e) { sendErr(safeMsg(e)); exitCode = 1; }
      owner?.close(); process.exit(exitCode);
    })();
  };
  const fatal = (e: unknown) => { sendErr(safeMsg(e)); void stop(1); };
  process.on("message", (m: unknown) => {
    unlock.receive(m);
    const type = m && typeof m === "object" ? (m as { type?: unknown }).type : undefined;
    if (type === "shutdown") void stop(0);
    else if (type === "system-resume" && !stopping) resources.server?.probeConnection?.();
  });
  for (const ev of ["disconnect", "SIGINT", "SIGTERM"] as const) process.once(ev, () => { void stop(0); });
  process.once("uncaughtException", fatal);
  process.once("unhandledRejection", fatal);
  const closeActive = async () => {
    const { server, hub: h } = resources;
    resources.server = undefined; resources.hub = undefined; hub = undefined;
    await closeAll([() => server?.close(), () => h?.close()], "Kulo 后台服务切换模式时未能关闭旧服务。");
  };
  const bind = <T extends Closable & { port: number }>(srv: T) => {
    resources.server = srv; port = srv.port; saveDesktopRuntimePort(paths, port); return srv;
  };
  try {
    const [
      { claimKuloRuntime, DeviceRoleTransitions, PublicIngressManager, readPeerConfig, startDevicePeer },
      { createStandbyHostBridge, getClusterProtectedPaths, recoverInterruptedClusterTransition, resolveClusterPaths, runPreStartFence },
    ] = await Promise.all([import("@kulo/env"), import("@kulo/hub/cluster-lifecycle")]);
    if (stopping) return;
    owner = claimKuloRuntime(stateDir);
    const onLog = (msg: string) => console.log(safeText(msg));
    const publicIngress = new PublicIngressManager({ stateDir, onLog });
    resources.publicIngress = publicIngress;
    const clusterPaths = resolveClusterPaths(dataDir, { hubStateDir: stateDir, peerConfigPath });
    const sharedProt = [join(dataDir, "chromium"), ...getClusterProtectedPaths(clusterPaths)];
    await recoverInterruptedClusterTransition(clusterPaths);
    const startPeer = async (cfg: DevicePeerConfig) => {
      if (stopping || restarting) throw new Error("Kulo 正在关闭或恢复数据。");
      if (!cfg.publicAccess?.enabled || cfg.publicAccess.allowRelay === false) await publicIngress.stop();
      await closeActive(); peer = cfg; sandbox = undefined;
      return bind(await startDevicePeer(cfg, {
        runtimeOwner: owner, publicIngress, port, configPath: peerConfigPath, authToken: token, webDistDir: options.webDir,
        protectedPaths: [stateDir, ...sharedProt], roleTransitions: roles, standbyHost: createStandbyHostBridge({ paths: clusterPaths }), onLog,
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
        stateDir, identityDir, localEnvRoot: workspaceDir, authToken: token, host: "127.0.0.1", port,
        envTokens: {}, workerEnvIds: [], enableLocalEnv: true, extraProtectedPaths,
        ...(options.appRoot ? { customization: {
          dataDir, appRoot: options.appRoot, nodePath: process.execPath,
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
    await new Promise<void>((res, rej) => {
      process.send!({ type: "ready", url: readyUrl, token, ...(sandbox ? { mcpAppSandboxOrigin: sandbox } : {}) }, (e) => (e ? rej(e) : res()));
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
