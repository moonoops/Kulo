#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { KULO_VERSION, type DevicePeerConfig } from "@kulo/protocol";
import type { DevicePeerRuntime, DeviceRoleTransitions, LocalInstanceOwner } from "@kulo/env";
import type { ClusterPaths, KuloHub, KuloHubServer } from "@kulo/hub";
import { createCliDataUnlock } from "./data-unlock.js";

export const loadDotEnv = (file = path.resolve(process.cwd(), ".env")): void => {
  if (fs.existsSync(file)) process.loadEnvFile(file);
};
export const onSignal = (fn: () => void): (() => void) => {
  process.once("SIGINT", fn);
  process.once("SIGTERM", fn);
  return () => {
    process.removeListener("SIGINT", fn);
    process.removeListener("SIGTERM", fn);
  };
};
export function parseCliArgs(args: readonly string[], strKeys: readonly string[], boolKeys: readonly string[] = []) {
  const options = Object.fromEntries([
    ...strKeys.map((k) => [k, { type: "string" as const }]),
    ...boolKeys.map((k) => [k, { type: "boolean" as const }]),
  ]);
  const { values } = parseArgs({ args: [...args], strict: false, allowPositionals: true, options });
  return { str: (k: string) => (typeof values[k] === "string" ? values[k] : undefined), has: (k: string) => values[k] === true };
}
export function resolveWebDistDir(relPaths: readonly string[] = ["../../web/dist"]): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return relPaths.map((r) => path.resolve(here, r)).find((d) => fs.existsSync(path.join(d, "index.html")));
}

export interface RunHeadlessHostOptions {
  dataDir?: string; host?: string; port?: number;
  keyFile?: string;
  keyStore?: { getOrCreateKey(namespace: string, create?: boolean): Promise<Buffer> };
  webDistDir?: string; noLocalEnv?: boolean; onLog?: (message: string) => void;
}
export interface HeadlessHostHandle {
  readonly url: string; readonly port: number; readonly dataDir: string; readonly role: "hub" | "peer";
  close(): Promise<void>;
}
type ClusterMod = Pick<
  typeof import("@kulo/hub"),
  "resolveClusterPaths" | "getClusterProtectedPaths" | "recoverInterruptedClusterTransition" | "createStandbyHostBridge" | "runPreStartFence"
>;

/** Shared Hub/Peer lifecycle + cluster recovery controller for `kulo host` and CLI commands. */
export function createHostController(cfg: {
  envMod: typeof import("@kulo/env"); dataDir: string; stateDir: string; peerConfigPath: string;
  owner?: LocalInstanceOwner; token?: string; host?: string; port?: number; webDistDir?: string;
  noLocalEnv?: boolean; explicitStateDir?: string; allowRoleSwitch?: boolean;
  keyFile?: string; keyStore?: RunHeadlessHostOptions["keyStore"];
  hosted?: { identityDir: string; workspaceDir: string; extraProtected: string[] };
  loadCluster: () => Promise<ClusterMod>; loadHub: () => Promise<typeof import("@kulo/hub")>;
  onPort?: (p: number) => void; onLog?: (m: string) => void; closeError?: string;
  onRecoveryFailure: (err: Error, close: () => Promise<void>) => void;
}) {
  let hub: KuloHub | undefined, server: KuloHubServer | undefined, peer: DevicePeerRuntime | undefined;
  let owner = cfg.owner, token = cfg.token, port = cfg.port;
  let closing: Promise<void> | undefined, roles!: DeviceRoleTransitions, recovered = false;
  let restarting: Promise<void> | undefined, unlock: ReturnType<typeof createCliDataUnlock> | undefined;
  let clusterP: Promise<{ mod: ClusterMod; paths: ClusterPaths; protectedPaths: string[] }> | undefined;
  const log = cfg.onLog ?? ((m: string) => console.log(m));
  const install = cfg.envMod.detectRuntimeInstallMode(import.meta.url);
  const webDistDir = cfg.webDistDir ?? (install.mode === "headless-runtime" && install.appRoot
    ? path.join(install.appRoot, "web", "dist") : undefined);
  // Protect the installation across upgrades and role changes, including the
  // selector for the next launch. Keep workspace and private data separate.
  const managedProgramPaths = install.mode === "headless-runtime" && install.installRoot ? [install.installRoot] : [];
  // An existing process can reconnect after a new release has taken over the current link.
  const bootReceipt = install.mode === "headless-runtime" && install.appRoot
    ? cfg.envMod.readRunningHeadlessReceipt({
      appRoot: install.appRoot, nodePath: process.execPath, entryPath: fileURLToPath(import.meta.url), version: KULO_VERSION,
    }).catch((err: unknown) => {
      log(`未能核实本次启动的无头运行时，将不发送更新回执。${err instanceof Error ? err.message : ""}`);
      return undefined;
    }) : undefined;
  const publicIngress = new cfg.envMod.PublicIngressManager({ stateDir: cfg.stateDir, onLog: cfg.onLog });
  const claimOwner = () => (owner ??= cfg.envMod.claimKuloRuntime(cfg.stateDir));

  const ensureCluster = async () => {
    const ctx = await (clusterP ??= (async () => {
      const mod = await cfg.loadCluster();
      const paths = mod.resolveClusterPaths(cfg.dataDir, { hubStateDir: cfg.stateDir, peerConfigPath: cfg.peerConfigPath });
      const protectedPaths = [...mod.getClusterProtectedPaths(paths), ...(cfg.hosted?.extraProtected ?? [])];
      if (managedProgramPaths.length) {
        if (cfg.hosted) protectedPaths.push(cfg.stateDir);
        protectedPaths.push(path.join(cfg.dataDir, "updates"), path.join(cfg.dataDir, "runtime-port"));
      }
      return { mod, paths, protectedPaths };
    })());
    if (!recovered) { claimOwner(); await ctx.mod.recoverInterruptedClusterTransition(ctx.paths); recovered = true; }
    return ctx;
  };
  const closeActive = async (collect: boolean) => {
    const targets = [peer, server, hub]; peer = server = hub = undefined;
    const errors: unknown[] = [];
    for (const t of targets) {
      if (!t) continue;
      try { await t.close(); } catch (e) { errors.push(e); }
    }
    if (errors.length && !collect) throw errors[0];
    if (errors.length) throw new AggregateError(errors, cfg.closeError ?? "未能完整关闭 Kulo。");
  };
  const startHub = async (restore = false): Promise<{ hub: KuloHub; server: KuloHubServer }> => {
    if (closing || (restarting && !restore)) throw new Error("Kulo 正在关闭或恢复数据。");
    const { paths: clusterPaths, protectedPaths } = await ensureCluster();
    await closeActive(false);
    const { KuloHub, startKuloHubServer, readDataKeyFile } = await cfg.loadHub(), h = cfg.hosted;
    unlock ??= createCliDataUnlock(cfg.keyFile, readDataKeyFile);
    const nextHub = await KuloHub.open({
      dataProtection: { keyStore: cfg.keyStore, unlock },
      config: {
        ...(cfg.host ? { host: cfg.host } : {}), ...(port !== undefined ? { port } : {}),
        ...(cfg.explicitStateDir ? { stateDir: cfg.explicitStateDir } : {}), ...(token ? { authToken: token } : {}),
        ...(h ? { identityDir: h.identityDir, localEnvRoot: h.workspaceDir, envTokens: {}, workerEnvIds: [] } : {}),
        enableLocalEnv: !cfg.noLocalEnv, extraProtectedPaths: protectedPaths, managedProgramPaths,
      },
    });
    token = nextHub.config.authToken ?? token;
    let nextServer: KuloHubServer | undefined;
    try {
      if (h) nextHub.envManager.protectPaths(protectedPaths);
      let finish: (() => void) | undefined;
      const release = () => { if (finish) { finish(); finish = undefined; restarting = undefined; } };
      nextServer = await startKuloHubServer(nextHub, {
        runtimeOwner: owner, publicIngress, clusterPaths,
        clusterKeyStore: cfg.keyStore,
        localUpdateMode: install.mode,
        ...(install.appRoot ? { updateTrustDir: install.appRoot } : {}),
        ...(install.mode === "headless-runtime" && install.appRoot && install.installRoot ? {
          localHeadlessInstall: {
            appRoot: install.appRoot,
            installRoot: install.installRoot,
            runningReceipt: await bootReceipt,
            dataDir: cfg.dataDir,
            closeRuntime: close,
          },
        } : {}),
        dataRestart: {
          close: async () => {
            await roles?.settled();
            if (closing || restarting || hub !== nextHub) throw new Error("Kulo 运行状态已更改。");
            restarting = new Promise<void>(resolve => { finish = resolve; });
            await closeActive(false);
          },
          start: async () => {
            if (!finish || hub || peer) throw new Error("Kulo 服务已切换。");
            const result = await startHub(true);
            return result.server.url;
          },
          onFailure: () => {
            if (finish && !closing) cfg.onRecoveryFailure(new Error("Kulo 恢复后未能重新启动。"), close);
          },
          onSettled: release,
        },
        ...(port !== undefined ? { port } : {}), ...(cfg.allowRoleSwitch ? { roleTransitions: roles } : {}),
        ...(h ? { webDistDir, peerConfigPath: cfg.peerConfigPath, peerRootDir: h.workspaceDir } : {}),
      });
      cfg.onPort?.(nextServer.port);
      hub = nextHub; server = nextServer; port = nextServer.port;
      return { hub: nextHub, server: nextServer };
    } catch (err) {
      try { await nextServer?.close(); } finally { await nextHub.close(); }
      throw err;
    }
  };
  const startPeer = async (peerCfg: DevicePeerConfig) => {
    if (closing || restarting) throw new Error("Kulo 正在关闭或恢复数据。");
    if (!peerCfg.publicAccess?.enabled || peerCfg.publicAccess.allowRelay === false) await publicIngress.stop();
    const { mod, paths, protectedPaths } = await ensureCluster();
    await closeActive(false);
    peer = await cfg.envMod.startDevicePeer(peerCfg, {
      runtimeOwner: owner, publicIngress, port, authToken: token, webDistDir,
      ...(cfg.hosted ? { configPath: cfg.peerConfigPath } : {}),
      protectedPaths: [cfg.stateDir, ...protectedPaths, ...managedProgramPaths], standbyHost: mod.createStandbyHostBridge({ paths }),
      ...(cfg.allowRoleSwitch ? { roleTransitions: roles } : {}), onLog: log,
      updateMode: install.mode,
      headlessReceipt: await bootReceipt,
      ...(install.mode === "headless-runtime" && install.appRoot && install.installRoot ? {
        onRemoteUpdate: async (req, ctx) => {
          if (req.mode !== "official") {
            return { status: "failed", errorCode: "update_unsupported", error: "无头主机仅支持使用官方签名发布源升级。" };
          }
          const trust = await cfg.envMod.loadReleaseUpdateTrust(install.appRoot!).catch(() => null);
          if (!trust) {
            return { status: "failed", errorCode: "update_unconfigured", error: "此主机未配置在线更新信任信息。" };
          }
          void cfg.envMod.applyHeadlessRuntimeRemoteUpdate({
            appRoot: install.appRoot!,
            installRoot: install.installRoot!,
            dataDir: cfg.dataDir,
            ...(req.expectedVersion !== undefined ? { expectedVersion: req.expectedVersion } : {}),
            expectedArchiveSha256: req.expectedArchiveSha256,
            runningReceipt: await bootReceipt,
            signal: ctx.signal,
            onStatus: ctx.reportStatus,
            closeRuntime: close,
          }).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : "远程升级失败。";
            log(`远程升级失败：${msg}`);
            ctx.reportStatus({ state: "error", ...(req.expectedVersion ? { targetVersion: req.expectedVersion } : {}), error: msg.slice(0, 2000) });
          });
          return { status: "accepted", version: KULO_VERSION, ...(req.expectedVersion ? { targetVersion: req.expectedVersion } : {}) };
        },
      } : {}),
    });
    token = peer.authToken ?? token; port = peer.port; cfg.onPort?.(port);
    return peer;
  };
  const startWithFence = async (defaultRootDir: string, existingPeer?: DevicePeerConfig | null) => {
    const { mod, paths } = await ensureCluster();
    let peerCfg = existingPeer ?? null, primaryUrl: string | undefined;
    if (!peerCfg) {
      const fence = await mod.runPreStartFence(paths, { defaultRootDir });
      if (fence.action === "start_peer") { peerCfg = fence.peerConfig; primaryUrl = fence.activePrimaryUrl; }
    }
    return peerCfg
      ? { role: "peer" as const, peer: await startPeer(peerCfg), primaryUrl }
      : { role: "hub" as const, ...(await startHub()) };
  };
  const close = () => (closing ??= (async () => {
    try { await roles?.settled(); await restarting; await closeActive(true); }
    finally { try { await publicIngress.stop(); } finally { owner?.close(); } }
  })());
  roles = new cfg.envMod.DeviceRoleTransitions({
    ...(cfg.hosted ? { configPath: cfg.peerConfigPath, rootDir: cfg.hosted.workspaceDir } : {}),
    startHub: async () => (await startHub()).server.url, startPeer, onRecoveryFailure: (err) => cfg.onRecoveryFailure(err, close),
  });
  return {
    claimOwner, startPeer, startWithFence, close, hasActive: () => Boolean(peer || hub),
    get port() { return port; }, set port(v: number | undefined) { port = v; },
    get token() { return token; }, set token(v: string | undefined) { token = v; },
  };
}

/** Standalone headless host sharing Desktop GUI's data layout, tokens, and runtime lock. */
export async function startHeadlessHost(options: RunHeadlessHostOptions = {}): Promise<HeadlessHostHandle> {
  loadDotEnv();
  const [envMod, clusterMod] = await Promise.all([import("@kulo/env"), import("@kulo/hub/cluster-lifecycle")]);
  const log = options.onLog ?? ((msg: string) => console.log(msg));
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : envMod.resolveDefaultHostDataDir();
  const paths = envMod.resolveKuloHostLayout(dataDir);
  if (process.platform !== "win32") process.umask(0o077);
  const ctrl = createHostController({
    envMod, owner: envMod.claimKuloRuntime(paths.stateDir), token: envMod.ensureHostRuntimeToken(paths),
    dataDir: paths.dataDir, stateDir: paths.stateDir, explicitStateDir: paths.stateDir, peerConfigPath: paths.peerConfigPath,
    host: options.host ?? "127.0.0.1", port: options.port ?? envMod.readHostRuntimePort(paths),
    webDistDir: options.webDistDir ?? resolveWebDistDir(["../../web/dist", "../../../web/dist", "../web/dist"]),
    noLocalEnv: options.noLocalEnv, allowRoleSwitch: true, keyFile: options.keyFile, keyStore: options.keyStore,
    hosted: { identityDir: paths.identityDir, workspaceDir: paths.workspaceDir, extraProtected: [path.dirname(paths.peerConfigPath)] },
    loadCluster: async () => clusterMod, loadHub: () => import("@kulo/hub"),
    onPort: (p) => envMod.saveHostRuntimePort(paths, p), onLog: log, closeError: "未能完整关闭 Kulo 无头主机服务。",
    onRecoveryFailure: (err, close) => { log(`Kulo 无头主机恢复失败：${err.message}`); void close().finally(() => process.exit(1)); },
  });
  try {
    const started = await ctrl.startWithFence(paths.workspaceDir, envMod.readPeerConfig(paths.peerConfigPath));
    const url = started.role === "peer" ? started.peer.url : started.server.url;
    log(`Kulo Host v${KULO_VERSION} 已启动（模式：${started.role}，地址：${url}，数据目录：${paths.dataDir}）`);
    return { url, port: ctrl.port!, dataDir: paths.dataDir, role: started.role, close: ctrl.close };
  } catch (err) { await ctrl.close().catch(() => {}); throw err; }
}

export async function runHeadlessHostCli(args: readonly string[], fallbackWebDistDir?: string): Promise<HeadlessHostHandle> {
  const f = parseCliArgs(args, ["data-dir", "port", "host", "web-dir", "key-file", "standby-candidate"], ["no-local-env"]);
  const port = f.str("port") !== undefined ? Number.parseInt(f.str("port")!, 10) : undefined;
  const start = (override?: number) => startHeadlessHost({
    dataDir: f.str("data-dir"), host: f.str("host"), keyFile: f.str("key-file"),
    ...(override ? { port: override } : port !== undefined && Number.isInteger(port) ? { port } : {}),
    webDistDir: f.str("web-dir") ?? fallbackWebDistDir, noLocalEnv: f.has("no-local-env"),
  });
  const candidate = f.str("standby-candidate");
  const handle = candidate === undefined ? await start() : await (await import("./standby-candidate.js"))
    .startStandbyCandidate(candidate, f.str("data-dir"), fileURLToPath(import.meta.url), start);
  onSignal(() => { void handle.close().then(() => process.exit(0), () => process.exit(1)); });
  return handle;
}

if (import.meta.main) {
  runHeadlessHostCli(process.argv.slice(2)).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : "Kulo 无头主机启动失败。");
    process.exit(1);
  });
}
