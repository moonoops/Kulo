import path from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import * as P from "@kulo/protocol";
import { prepareLocalWorkerSandbox } from "./agent-stream-spawn.js";
import {
  canonicalExecutionPath, createWorkerSandbox, managedWriteProtectionAvailable,
  type WorkerExecutionOptions, type WorkerNetworkPolicy, type WorkerSandbox,
} from "./isolation.js";
import type { ProjectDirectoryRegistry } from "./project-directories.js";
import { errMsg, omitUndefined } from "./rpc-channel.js";
import type { StagedWorkspaceService } from "./staged-workspace-service.js";
import { createTrustedWorkerSession, TrustedDaemonExecutionEnv, TrustedLocalExecutionEnv } from "./trusted-execution.js";
import { cleanupRecordedExecutions } from "./worker-supervisor.js";

export interface WorkerConnectionEntry {
  envId: string; cwd: string; scratchDir?: string; projectId?: string; executionMode: P.ExecutionTrustMode;
  executionKey?: string; isOrchestrator?: boolean; connection: Connection; sandbox?: WorkerSandbox; cleaning?: boolean; retired?: boolean;
}

export interface BridgeExecutionContext {
  closed: boolean; localEnvId: string; localDescriptor?: P.EnvNodeDescriptor; localConnection: Connection | null;
  localProjects: ProjectDirectoryRegistry | null; localStagedWorkspaces: StagedWorkspaceService | null;
  bridgePort: number; bridgeSecret: string; stdioRelayPath: string; workerEnvIds?: readonly string[];
  workerNetwork?: WorkerNetworkPolicy; deviceTokens: ReadonlyMap<string, string>; revokedProjects: ReadonlySet<string>;
  workerConnections: Map<string, WorkerConnectionEntry>; retiredWorkerConnections: Set<WorkerConnectionEntry>;
  cleanupTasks: Set<Promise<boolean>>; executionTrustMode: P.ExecutionTrustMode;
  isLocalEnv: (envId: string) => boolean; assertPiEnv: (envId: string) => void;
  getEnvDescriptor: (envId: string) => P.EnvNodeDescriptor | undefined; hasWsPeer: (envId: string) => boolean;
  getWsPeerDescriptor: (envId: string) => P.EnvNodeDescriptor | undefined;
  getWsPeerConnection: (envId: string, mode: P.ExecutionTrustMode) => Connection | null;
  getSshPeerConnection?: (envId: string) => Connection | null;
  getSandboxProtectedPaths: () => string[]; getCoreProtectedPaths: () => string[]; getBlockedEnvNames: () => Iterable<string>;
  abortRemoteStreams: (envId: string, cwd: string, scratchDir?: string, executionKey?: string) => boolean;
  requestRemoteCleanup: (envId: string, cwd: string, scratchDir?: string, executionKey?: string) => Promise<{ cleanupPending: boolean }>;
}

const shellFor = (p: string) => (p === "win32" ? "powershell.exe" : "/bin/bash");
export const isApprovedWorkerEnv = (ctx: BridgeExecutionContext, envId: string) =>
  Boolean(ctx.workerEnvIds?.includes(envId) || ctx.deviceTokens.has(envId));
const makeRelayConn = (ctx: BridgeExecutionContext, envId: string, scope: Record<string, unknown>) =>
  new Connection({
    command: [
      process.execPath, ctx.stdioRelayPath, String(ctx.bridgePort),
      envId, ctx.bridgeSecret, JSON.stringify(omitUndefined(scope)),
    ],
  });

function scopeForTarget<T extends { executionMode?: P.ExecutionTrustMode }>(
  req: T, mode: P.ExecutionTrustMode, caps: readonly string[], isLocal: boolean,
): T {
  if (isLocal || P.hasTrustedHostExecutionCapability(caps)) return { ...req, executionMode: req.executionMode ?? mode };
  const { executionMode: _s, ...legacy } = req;
  return legacy as T;
}
export const scopeHostActionForTarget: (
  req: P.HostActionRequest, mode: P.ExecutionTrustMode, caps: readonly string[], isLocal: boolean,
) => P.HostActionRequest = scopeForTarget;
export const scopeComputerUseForTarget: (
  req: P.ComputerUseRequest, mode: P.ExecutionTrustMode, caps: readonly string[], isLocal: boolean,
) => P.ComputerUseRequest = scopeForTarget;

export function pickBridgeDefaultWorkerEnvId(ctx: BridgeExecutionContext): string {
  if (ctx.closed) throw new Error("Env manager is closed");
  const mode = ctx.executionTrustMode;
  if (ctx.localDescriptor?.online && P.isWorkerEnvReady(ctx.localDescriptor, mode, { isLocal: true })) return ctx.localEnvId;
  for (const envId of [...(ctx.workerEnvIds ?? []), ...ctx.deviceTokens.keys()]) {
    const desc = ctx.getEnvDescriptor(envId);
    if (desc?.online && P.isWorkerEnvReady(desc, mode, { isLocal: false })) return envId;
  }
  throw new Error(mode === "trusted"
    ? "No ready Worker Env is available. Register an online local or trusted-host-v1 Env before starting a Worker."
    : "No isolated Worker Env is available. Register an approved sandboxed Env before starting a Worker.");
}

async function cleanupEntry(e: WorkerConnectionEntry, remove: () => void): Promise<boolean> {
  e.cleaning = true; e.connection.close();
  if (!e.sandbox) { remove(); return false; }
  const pending = await e.sandbox.cleanup();
  if (!pending) remove();
  return pending;
}

function scheduleCleanup(e: WorkerConnectionEntry, tasks: Set<Promise<boolean>>, remove: () => void): void {
  const task = cleanupEntry(e, remove);
  tasks.add(task);
  void task.finally(() => tasks.delete(task)).catch((err: unknown) => console.error("[KuloEnv:cleanup]", errMsg(err, "Worker cleanup failed")));
}

export function retireIdleWorkerConnections(
  active: Map<string, WorkerConnectionEntry>, retired: Set<WorkerConnectionEntry>, tasks: Set<Promise<boolean>>,
): void {
  for (const [k, e] of [...active]) {
    active.delete(k); retired.add(e);
    if (e.isOrchestrator) scheduleCleanup(e, tasks, () => retired.delete(e));
    else e.retired = true;
  }
}

export function invalidateAllWorkerConnections(
  active: Map<string, WorkerConnectionEntry>, tasks: Set<Promise<boolean>>,
  pred?: (e: WorkerConnectionEntry) => boolean, retired?: Set<WorkerConnectionEntry>,
): void {
  for (const [k, e] of [...active]) if (!pred || pred(e)) scheduleCleanup(e, tasks, () => { if (active.get(k) === e) active.delete(k); });
  for (const e of [...(retired ?? [])]) if (!pred || pred(e)) scheduleCleanup(e, tasks, () => retired!.delete(e));
}

export async function releaseBridgeWorkerEnv(
  ctx: BridgeExecutionContext, envId: string, cwd: string,
  options?: { scratchDir?: string; executionMode?: P.ExecutionTrustMode; executionKey?: string },
): Promise<{ cleanupPending: boolean }> {
  ctx.assertPiEnv(envId);
  const { workerConnections: active, retiredWorkerConnections: retired } = ctx;
  const isLocal = ctx.isLocalEnv(envId), workspaceDir = isLocal ? canonicalExecutionPath(cwd) : cwd;
  const scratchDir = isLocal && options?.scratchDir ? canonicalExecutionPath(options.scratchDir) : options?.scratchDir;
  const matches = (e: WorkerConnectionEntry) =>
    e.envId === envId && e.cwd === workspaceDir && (!options || !("scratchDir" in options) || e.scratchDir === scratchDir) &&
    (!options?.executionMode || e.executionMode === options.executionMode) && (!options?.executionKey || e.executionKey === options.executionKey);
  const activeM = [...active].filter(([, e]) => matches(e)), retiredM = [...retired].filter(matches);
  const matched = new Set<WorkerConnectionEntry>([...activeM.map(([, e]) => e), ...retiredM]);
  const results = await Promise.all([
    ...activeM.map(([k, e]) => cleanupEntry(e, () => { if (active.get(k) === e) active.delete(k); })),
    ...retiredM.map((e) => cleanupEntry(e, () => retired.delete(e))),
  ]);
  if (isLocal) {
    const excludeDirectories = new Set<string>();
    for (const e of [...active.values(), ...retired]) if (!matched.has(e) && e.sandbox?.controlDir) excludeDirectories.add(e.sandbox.controlDir);
    const recordedPending = ctx.localProjects
      ? await cleanupRecordedExecutions(path.join(ctx.localProjects.privateDirectory, "executions"), {
          workspaceDir, ...(options && "scratchDir" in options ? { scratchDir } : {}),
          ...(options?.executionKey ? { executionKey: options.executionKey } : {}), excludeDirectories,
        })
      : false;
    return { cleanupPending: results.some(Boolean) || recordedPending };
  }
  if (ctx.abortRemoteStreams(envId, cwd, options?.scratchDir, options?.executionKey)) return { cleanupPending: true };
  const remote = await ctx.requestRemoteCleanup(envId, cwd, options?.scratchDir, options?.executionKey);
  return { cleanupPending: results.some(Boolean) || remote.cleanupPending };
}

function cachedRemoteEnv(
  ctx: BridgeExecutionContext, key: string, envId: string, cwd: string, platform: string,
  build: () => WorkerConnectionEntry,
): ExecutionEnv {
  let e = ctx.workerConnections.get(key);
  if (e?.cleaning || e?.retired) e = undefined;
  if (!e) { e = build(); ctx.workerConnections.set(key, e); }
  const options = { connection: e.connection, id: envId, cwd, shellPath: shellFor(platform) };
  return e.executionMode === "trusted" ? new TrustedDaemonExecutionEnv(options, ctx.getBlockedEnvNames)
    : new RemoteExecutionEnv(options);
}

export function createBridgeWorkerExecutionEnv(
  ctx: BridgeExecutionContext, envId: string, cwd: string, options: WorkerExecutionOptions = {},
): ExecutionEnv {
  if (ctx.closed) throw new Error("Env manager is closed");
  ctx.assertPiEnv(envId);
  const isLocal = ctx.isLocalEnv(envId);
  if (isLocal) {
    cwd = canonicalExecutionPath(cwd);
    if (options.scratchDir) options = { ...options, scratchDir: canonicalExecutionPath(options.scratchDir) };
  }
  if (!isLocal && !isApprovedWorkerEnv(ctx, envId)) throw new Error(`Env '${envId}' has not been approved for Worker execution`);
  const desc = ctx.getEnvDescriptor(envId);
  if (!desc?.online) throw new Error(`Worker Env '${envId}' is offline`);
  if (!isLocal && !ctx.hasWsPeer(envId)) {
    throw new Error("SSH Worker execution requires a managed Env agent; direct SSH daemons are not supported for Workers");
  }
  const network: WorkerNetworkPolicy = omitUndefined({
    localConnectPorts: [...(ctx.workerNetwork?.localConnectPorts ?? []), ...(options.network?.localConnectPorts ?? [])],
    localListenPorts: [...(ctx.workerNetwork?.localListenPorts ?? []), ...(options.network?.localListenPorts ?? [])],
    offline: options.network?.offline ? true : undefined,
  });
  const requireStrictNetwork = Boolean(network.offline || network.localConnectPorts?.length);
  const requireOsIsolation = Boolean(options.readOnly || options.stagedTaskId || requireStrictNetwork);
  const effectiveMode = P.resolveEffectiveExecutionMode({
    hubTrustMode: options.executionMode ?? ctx.executionTrustMode, descriptor: desc, isLocal, requireOsIsolation, requireStrictNetwork,
  });
  if (!P.isWorkerEnvReady(desc, effectiveMode, { isLocal, requireStrictNetwork, requireOsIsolation })) {
    throw new Error(`Worker Env '${envId}' has no ready native isolation backend; update or configure the Env before execution`);
  }
  if (options.projectId && ctx.revokedProjects.has(JSON.stringify([envId, options.projectId]))) throw new Error("Execution in this directory has been revoked");
  const protectedPaths = effectiveMode === "sandboxed" ? ctx.getSandboxProtectedPaths()
    : isLocal ? ctx.localProjects!.coreProtectedPaths() : ctx.getCoreProtectedPaths();
  const prevExecs = [...ctx.workerConnections.values(), ...ctx.retiredWorkerConnections]
    .filter((e) => e.envId === envId && e.cwd === cwd && e.cleaning);
  const { scratchDir, projectId, grantRevision, stagedTaskId, readOnly, executionKey } = options;
  const key = JSON.stringify([
    envId, cwd, scratchDir, network, projectId, grantRevision, stagedTaskId,
    Boolean(readOnly), effectiveMode, executionKey ?? "", JSON.stringify(protectedPaths),
  ]);
  return cachedRemoteEnv(ctx, key, P.workerEnvironmentId(envId, cwd), cwd, desc.platform, () => {
    const base = { envId, cwd, scratchDir, projectId, executionMode: effectiveMode, executionKey };
    if (isLocal) {
      const sandbox = prepareLocalWorkerSandbox({
        rootDir: ctx.localDescriptor!.rootDir, workspaceDir: cwd, scratchDir, projectId, grantRevision, stagedTaskId, readOnly,
        executionKey, effectiveMode, network, projectDirectories: ctx.localProjects!, stagedWorkspaces: ctx.localStagedWorkspaces!,
        protectedPaths: [...protectedPaths, ctx.localProjects!.privateDirectory], blockedEnvNames: ctx.getBlockedEnvNames(),
        outsideRootMessage: "Worker execution path is outside the local Env's registered root",
      });
      return { ...base, sandbox, connection: new Connection({ command: async () => {
        if ((await Promise.all(prevExecs.map((p) => p.sandbox?.cleanup() ?? false))).some(Boolean)) throw new Error("Worker execution cleanup is pending");
        return sandbox.command;
      } }) };
    }
    const trusted = P.hasTrustedHostExecutionCapability(desc.capabilities);
    return { ...base, connection: makeRelayConn(ctx, envId, {
      workspaceDir: cwd, scratchDir, projectId, grantRevision, stagedTaskId: stagedTaskId || undefined, readOnly, protectedPaths, network,
      executionMode: trusted ? effectiveMode : undefined, executionKey: trusted && executionKey ? executionKey : undefined,
    }) };
  });
}

export function createBridgeExecutionEnv(
  ctx: BridgeExecutionContext, envId: string, cwd: string,
  options?: { sandboxed?: boolean; readOnly?: boolean; offline?: boolean; executionMode?: P.ExecutionTrustMode },
): ExecutionEnv {
  ctx.assertPiEnv(envId);
  const id = P.commandEnvironmentId(envId, ctx.localEnvId);
  const isLocal = ctx.isLocalEnv(envId), requireOsIsolation = Boolean(options?.readOnly || options?.offline);
  const network: WorkerNetworkPolicy = omitUndefined({ localConnectPorts: [], localListenPorts: [], offline: options?.offline ? true : undefined });
  if (isLocal || ctx.hasWsPeer(envId)) {
    const desc = isLocal ? ctx.localDescriptor : ctx.getWsPeerDescriptor(envId);
    if (isLocal && (!ctx.localConnection || !desc)) throw new Error("Local execution environment is not enabled on this Hub");
    if (!isLocal && !desc?.online) throw new Error(`Execution environment '${envId}' (${desc?.name ?? envId}) is currently offline`);
    const effectiveMode = P.resolveEffectiveExecutionMode({
      hubTrustMode: options?.executionMode ?? ctx.executionTrustMode, descriptor: desc!, isLocal, requireOsIsolation,
    });
    if (!(options?.sandboxed ?? effectiveMode === "sandboxed")) {
      if (isLocal) {
        if (!ctx.localProjects) throw new Error("Local project registry unavailable");
        const protectedPaths = ctx.localProjects.coreProtectedPaths();
        if (!managedWriteProtectionAvailable()) {
          return new TrustedLocalExecutionEnv({ cwd, connection: ctx.localConnection!, getBlockedEnvNames: ctx.getBlockedEnvNames, nonInteractiveSudo: true });
        }
        // The in-process local file API would act as the Hub itself. Run both
        // files and shell commands inside the same protected Pi Env instead.
        const target = canonicalExecutionPath(cwd), priv = ctx.localProjects.privateDirectory;
        const coreProtectedPaths = [...protectedPaths, priv], blockedEnvNames = [...ctx.getBlockedEnvNames()];
        const key = JSON.stringify(["trusted-main", target, coreProtectedPaths, blockedEnvNames]);
        return cachedRemoteEnv(ctx, key, id, target, process.platform, () => {
          const sandbox = createTrustedWorkerSession({ workspaceDir: target, controlRoot: path.join(priv, "executions"),
            coreProtectedPaths, blockedEnvNames });
          return { envId, cwd: target, executionMode: "trusted", isOrchestrator: true, sandbox,
            connection: new Connection({ command: async () => sandbox.command }) };
        });
      }
      const connection = ctx.getWsPeerConnection(envId, effectiveMode);
      if (!connection) throw new Error(`Execution environment '${envId}' has no Pi Env connection`);
      return new RemoteExecutionEnv({ connection, id, cwd });
    }
    const ready = P.isWorkerEnvReady(desc!, "sandboxed", { isLocal, requireStrictNetwork: Boolean(options?.offline), requireOsIsolation: true });
    if (isLocal ? !ready || !ctx.localProjects : !ready || !isApprovedWorkerEnv(ctx, envId)) {
      throw new Error(isLocal
        ? "Sandboxed execution requires native worker isolation on local Env; refusing unsandboxed fallback."
        : `Sandboxed execution requires native worker isolation on Env '${envId}'; refusing unsandboxed fallback.`);
    }
    const targetCwd = isLocal ? canonicalExecutionPath(cwd) : cwd, protectedPaths = ctx.getSandboxProtectedPaths();
    const key = JSON.stringify([
      isLocal ? "orchestrator-local" : "orchestrator-ws", ...(isLocal ? [] : [envId]), targetCwd,
      Boolean(options?.readOnly), Boolean(options?.offline), "sandboxed", JSON.stringify(protectedPaths),
    ]);
    return cachedRemoteEnv(
      ctx, key, id, targetCwd,
      isLocal ? process.platform : desc!.platform, () => {
      if (isLocal) {
        const root = canonicalExecutionPath(desc!.rootDir);
        const sandbox = createWorkerSandbox({
          workspaceDir: targetCwd, workspaceRoot: targetCwd.startsWith(root) ? root : targetCwd,
          managedScratchRoot: ctx.localProjects!.scratchRoot, controlRoot: path.join(ctx.localProjects!.privateDirectory, "executions"),
          protectedPaths: [...protectedPaths, ctx.localProjects!.privateDirectory], readOnly: Boolean(options?.readOnly), network,
        });
        return { envId: ctx.localEnvId, cwd: targetCwd, executionMode: "sandboxed", isOrchestrator: true, connection: new Connection({ command: async () => sandbox.command }), sandbox };
      }
      return {
        envId, cwd: targetCwd, executionMode: "sandboxed", isOrchestrator: true,
        connection: makeRelayConn(ctx, envId, {
          workspaceDir: targetCwd, readOnly: Boolean(options?.readOnly), protectedPaths, network,
          executionMode: P.hasTrustedHostExecutionCapability(desc!.capabilities) ? "sandboxed" : undefined,
        }),
      };
    });
  }
  const sshConn = ctx.getSshPeerConnection?.(envId);
  if (sshConn) {
    if (options?.sandboxed) throw new Error(`Sandboxed execution is not supported on SSH Env '${envId}'; refusing unsandboxed fallback.`);
    return new RemoteExecutionEnv({ connection: sshConn, id, cwd });
  }
  throw new Error(`Unknown execution environment '${envId}'`);
}
