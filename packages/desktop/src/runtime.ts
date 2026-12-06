import path from "node:path";
import { fileURLToPath } from "node:url";
import type { KuloHub, KuloHubServer } from "@kulo/hub";
import type { DevicePeerConfig } from "@kulo/protocol";
import {
  buildRuntimeEnvironment, loadDesktopRuntimeOptions, prepareDesktopRuntime,
  readDesktopRuntimePort, resolveDesktopRuntimePaths, saveDesktopRuntimePort,
} from "./runtime-config.js";

interface Closable { close(): Promise<unknown>; probeConnection?(): void }
export interface RuntimeResources { server?: Closable; hub?: Closable; publicIngress?: { stop(): Promise<void> } }

async function closeAll(closers: Array<(() => Promise<unknown> | undefined) | undefined>, message: string): Promise<void> {
  const errors: unknown[] = [];
  for (const fn of closers) {
    try { await fn?.(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, message);
}

export function createRuntimeShutdown(resources: RuntimeResources): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => closing ??= closeAll(
    [() => resources.server?.close(), () => resources.hub?.close(), () => resources.publicIngress?.stop()],
    "Kulo 后台服务未能完整关闭。",
  );
}

function isolateProcess() {
  const options = loadDesktopRuntimeOptions(process.env);
  const env = buildRuntimeEnvironment(process.env, options);
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  if (process.platform !== "win32") process.umask(0o077);
  return { options, paths: resolveDesktopRuntimePaths(options.dataDir) };
}

export async function runDesktopPrepareStateStorage(): Promise<void> {
  const { paths } = isolateProcess();
  const [{ claimKuloRuntime }, { prepareStateStorage }] = await Promise.all([
    import("@kulo/env/local-instance"), import("@kulo/hub"),
  ]);
  const owner = claimKuloRuntime(paths.stateDir);
  try { await prepareStateStorage(paths.stateDir); } finally { owner.close(); }
}

export async function runDesktopRuntime(): Promise<void> {
  if (!process.send) throw new Error("Kulo 后台服务需要由桌面客户端启动。");
  const { options, paths } = isolateProcess();
  const token = prepareDesktopRuntime(paths);
  let activePort = readDesktopRuntimePort(paths);
  process.chdir(paths.dataDir);

  let hub: KuloHub | undefined, activePeer: DevicePeerConfig | undefined, sandboxOrigin: string | undefined;
  let roles: import("@kulo/env").DeviceRoleTransitions | undefined;
  let owner: import("@kulo/env").LocalInstanceOwner | undefined;
  let stopping = false, finishing: Promise<void> | undefined, exitCode = 0;
  let startupDone!: () => void;
  const startup = new Promise<void>((r) => { startupDone = r; });
  const resources: RuntimeResources = {};
  const close = createRuntimeShutdown(resources);

  const safeText = (raw: string): string => {
    let text = (hub ? hub.connectionManager.redact(raw) : raw).replaceAll(token, "[已隐藏]");
    for (const s of [activePeer?.envToken, activePeer?.clientToken, activePeer?.standby?.syncToken]) {
      if (s) text = text.replaceAll(s, "[已隐藏]");
    }
    return text;
  };
  const safeMessage = (e: unknown) => safeText(e instanceof Error ? e.message : "未知后台服务错误。");
  const report = (e: unknown) => {
    const message = safeMessage(e);
    if (process.connected) process.send?.({ type: "error", message }, () => {});
    else console.error(message);
  };
  const stop = (code: number): Promise<void> => {
    if (code !== 0) exitCode = code;
    return finishing ??= (async () => {
      stopping = true;
      await startup;
      await roles?.settled();
      try { await close(); } catch (e) { report(e); exitCode = 1; }
      owner?.close();
      process.exit(exitCode);
    })();
  };
  const fatal = (e: unknown) => { report(e); void stop(1); };

  process.on("message", (msg: unknown) => {
    const type = msg && typeof msg === "object" ? (msg as { type?: unknown }).type : undefined;
    if (type === "shutdown") void stop(0);
    else if (type === "system-resume" && !stopping) resources.server?.probeConnection?.();
  });
  for (const ev of ["disconnect", "SIGINT", "SIGTERM"] as const) process.once(ev, () => { void stop(0); });
  process.once("uncaughtException", fatal);
  process.once("unhandledRejection", fatal);

  const closeActive = async () => {
    const { server, hub: activeHub } = resources;
    resources.server = undefined; resources.hub = undefined; hub = undefined;
    await closeAll([() => server?.close(), () => activeHub?.close()], "Kulo 后台服务切换模式时未能关闭旧服务。");
  };
  const bindServer = <T extends Closable & { port: number }>(server: T): T => {
    resources.server = server; activePort = server.port;
    saveDesktopRuntimePort(paths, activePort);
    return server;
  };

  try {
    const [
      { claimKuloRuntime, DeviceRoleTransitions, PublicIngressManager, readPeerConfig, startDevicePeer },
      { createStandbyHostBridge, getClusterProtectedPaths, recoverInterruptedClusterTransition, resolveClusterPaths, runPreStartFence },
    ] = await Promise.all([import("@kulo/env"), import("@kulo/hub/cluster-lifecycle")]);
    if (stopping) return;
    owner = claimKuloRuntime(paths.stateDir);
    const onLog = (msg: string) => console.log(safeText(msg));
    const publicIngress = new PublicIngressManager({ stateDir: paths.stateDir, onLog });
    resources.publicIngress = publicIngress;
    const clusterPaths = resolveClusterPaths(paths.dataDir, { hubStateDir: paths.stateDir, peerConfigPath: paths.peerConfigPath });
    const clusterProtected = getClusterProtectedPaths(clusterPaths);
    const chromiumDir = path.join(paths.dataDir, "chromium");
    await recoverInterruptedClusterTransition(clusterPaths);

    const startPeer = async (peerConfig: DevicePeerConfig) => {
      if (!peerConfig.publicAccess?.enabled || peerConfig.publicAccess.allowRelay === false) await publicIngress.stop();
      await closeActive();
      activePeer = peerConfig; sandboxOrigin = undefined;
      return bindServer(await startDevicePeer(peerConfig, {
        runtimeOwner: owner, publicIngress, port: activePort, configPath: paths.peerConfigPath, authToken: token,
        webDistDir: options.webDir, protectedPaths: [paths.stateDir, chromiumDir, ...clusterProtected],
        roleTransitions: roles, standbyHost: createStandbyHostBridge({ paths: clusterPaths }), onLog,
      }));
    };

    const startHub = async (): Promise<string> => {
      await closeActive();
      activePeer = undefined;
      const { KuloHub, startKuloHubServer } = await import("@kulo/hub");
      const protectedExtras = [path.dirname(paths.peerConfigPath), chromiumDir, ...clusterProtected];
      hub = await KuloHub.open({
        config: {
          stateDir: paths.stateDir, identityDir: paths.identityDir, localEnvRoot: paths.workspaceDir,
          authToken: token, host: "127.0.0.1", port: activePort, envTokens: {}, workerEnvIds: [], enableLocalEnv: true,
          extraProtectedPaths: protectedExtras,
          ...(options.appRoot ? { customization: {
            dataDir: paths.dataDir, appRoot: options.appRoot, nodePath: process.execPath,
            shellVersion: options.shellVersion, sourceRoot: options.sourceRoot, trustedRoot: options.trustedRoot ?? options.appRoot,
          } } : {}),
        },
      });
      resources.hub = hub;
      try {
        hub.envManager.protectPaths(protectedExtras);
        const server: KuloHubServer = bindServer(await startKuloHubServer(hub, {
          runtimeOwner: owner, publicIngress, port: activePort, webDistDir: options.webDir,
          peerConfigPath: paths.peerConfigPath, peerRootDir: paths.workspaceDir, roleTransitions: roles, clusterPaths,
        }));
        sandboxOrigin = server.mcpAppSandboxOrigin;
        return server.url;
      } catch (e) {
        const message = safeMessage(e);
        await closeActive();
        throw e instanceof Error && message === e.message ? e : new Error(message, { cause: e });
      }
    };

    roles = new DeviceRoleTransitions({ configPath: paths.peerConfigPath, rootDir: paths.workspaceDir, startHub, startPeer, onRecoveryFailure: fatal });
    const initialPeer = readPeerConfig(paths.peerConfigPath);
    const readyUrl = initialPeer
      ? (await startPeer(initialPeer)).url
      : await (async () => {
          const fence = await runPreStartFence(clusterPaths, { defaultRootDir: paths.workspaceDir });
          return fence.action === "start_peer" ? (await startPeer(fence.peerConfig)).url : await startHub();
        })();
    if (stopping) return;
    await new Promise<void>((resolve, reject) => {
      process.send!({ type: "ready", url: readyUrl, token, ...(sandboxOrigin ? { mcpAppSandboxOrigin: sandboxOrigin } : {}) }, (e) => (e ? reject(e) : resolve()));
    });
  } catch (e) { report(e); startupDone(); await stop(1); }
  finally { startupDone(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const task = process.argv.includes("--prepare-state-storage") ? runDesktopPrepareStateStorage() : runDesktopRuntime();
  void task.catch((e: unknown) => {
    const message = e instanceof Error ? e.message : "Kulo 后台服务启动失败。";
    if (process.connected) process.send?.({ type: "error", message }, () => process.exit(1));
    else { console.error(message); process.exit(1); }
  });
}
