import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { localDaemon } from "@earendil-works/pi-env";
import * as P from "@kulo/protocol";
import { FlowBrowserService } from "./browser.js";
import { ComputerUseService, computerUseConfiguration } from "./computer-use.js";
import { MacOsNotificationSensor } from "./connectors/macos-notifications.js";
import { SparkMailConnector } from "./connectors/spark-mail.js";
import {
  EXTERNAL_AGENT_NODE_CAPABILITIES, ExternalAgentService,
  type ExternalAgentToolHandler, type MainBrainToolHandler,
} from "./external-agents.js";
import { HostActionService } from "./host-actions.js";
import {
  canonicalExecutionPath, createWorkerSandbox, nativeProtectedPaths, workerIsolationCapabilities,
  type WorkerNetworkPolicy, type WorkerSandbox,
} from "./isolation.js";
import { isWithinCanonicalDir } from "./platform-fs.js";
import { ProjectDirectoryRegistry } from "./project-directories.js";
import { errMsg, omitUndefined, type EnvMsg, type HubMsg } from "./rpc-channel.js";
import { StagedWorkspaceService } from "./staged-workspace-service.js";
import { buildCoreStateProtectedPaths, buildTrustedHostEnv, createTrustedWorkerSession } from "./trusted-execution.js";
import { cleanupRecordedExecutions, hasOrphanedExecution } from "./worker-supervisor.js";

const PROJECT_ERROR_CODES = new Set(["project_directory_unavailable", "staged_workspace_conflict", "staged_workspace_oversized"]);

export interface AgentStreamScope { workspaceDir?: string; scratchDir?: string; projectId?: string; executionKey?: string; controlDir?: string; }
export interface LocalEnvServices {
  projects: ProjectDirectoryRegistry; stagedWorkspaces: StagedWorkspaceService; browser: FlowBrowserService;
  computer: ComputerUseService; hostActions: HostActionService; externalAgents: ExternalAgentService;
  notificationSensor: MacOsNotificationSensor | null; sparkConnector: SparkMailConnector;
}
export interface PreparedAgentDaemonSpawn { command: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; workerSandbox?: WorkerSandbox; }
export interface AgentStreamSpawnDeps {
  rootDir: string; projectDirectories: ProjectDirectoryRegistry; stagedWorkspaces: StagedWorkspaceService;
  cleaningStreams: ReadonlyMap<number, Promise<boolean>>; streamScopes: ReadonlyMap<number, AgentStreamScope>;
  executionTrustMode: P.ExecutionTrustMode; sandboxProtectedPaths: () => readonly string[];
  coreProtectedPaths: () => readonly string[]; blockedEnvNames?: () => Iterable<string>;
}

export function buildNodeCapabilities(opts: {
  macosCap: string; extra?: readonly string[]; browserAvailable: boolean; computerCapabilities: readonly string[];
}): string[] {
  return [...new Set([
    "fs", "bash", ...(process.platform === "darwin" ? [opts.macosCap, P.CONNECTORS_CAPABILITY] : []),
    P.TRUSTED_HOST_EXECUTION_CAPABILITY, ...EXTERNAL_AGENT_NODE_CAPABILITIES, "host-actions",
    ...workerIsolationCapabilities(), ...(opts.extra ?? []),
    ...(opts.browserAvailable ? ["flow-browser"] : []), ...opts.computerCapabilities,
  ])];
}

export function createLocalEnvServices(opts: {
  envId: string; envName: string; rootDir: string; projectGrantFile?: string;
  getProtectedPaths: () => string[]; getCoreProtectedPaths: () => string[];
  getHostActionProtectedPaths?: (privateDir: string) => string[]; getExecutionTrustMode: () => P.ExecutionTrustMode;
  getBlockedEnvNames?: () => Iterable<string>; browserService?: FlowBrowserService; computerUseService?: ComputerUseService;
  computerConfig?: ReturnType<typeof computerUseConfiguration>; externalAgentService?: ExternalAgentService;
  toolHandler?: ExternalAgentToolHandler; mainBrainToolHandler?: MainBrainToolHandler; notificationsDbPath?: string;
  onNotificationStatus: (status: P.ConnectorSourceStatus) => void;
  onNotificationBatch: (batch: P.ConnectorEventBatch, sensor: MacOsNotificationSensor) => void;
  onServiceRoots?: (browserRoot: string, computerRoot: string) => void;
}): LocalEnvServices {
  const { envId, envName, rootDir, getProtectedPaths, getCoreProtectedPaths, getExecutionTrustMode, getBlockedEnvNames } = opts;
  const projects = new ProjectDirectoryRegistry({
    deviceId: envId, filePath: opts.projectGrantFile ?? path.join(rootDir, ".kulo-env", "project-grants.json"),
    scratchRoot: path.join(rootDir, "scratch"), getProtectedPaths, getCoreProtectedPaths, getExecutionTrustMode,
  });
  const privDir = projects.privateDirectory, stagedWorkspaces = new StagedWorkspaceService({ projectRegistry: projects });
  const browser = opts.browserService ?? new FlowBrowserService({ rootDir: path.join(privDir, "browser") });
  const computer = opts.computerUseService ?? new ComputerUseService({
    rootDir: path.join(privDir, "computer-use"), getExecutionTrustMode, ...(opts.computerConfig ?? computerUseConfiguration()),
  });
  opts.onServiceRoots?.(browser.rootDir, computer.rootDir);
  const hostActions = new HostActionService(omitUndefined({
    controlRoot: path.join(privDir, "executions"),
    getProtectedPaths: () => opts.getHostActionProtectedPaths?.(privDir) ?? [...getProtectedPaths(), privDir],
    getCoreProtectedPaths: () => [...new Set([...getCoreProtectedPaths(), privDir])],
    getExecutionTrustMode, getBlockedEnvNames,
  }));
  const externalAgents = opts.externalAgentService ?? new ExternalAgentService(omitUndefined({
    envId, rootDir, projectRegistry: projects, getExecutionTrustMode, getBlockedEnvNames,
    toolHandler: opts.toolHandler, mainBrainToolHandler: opts.mainBrainToolHandler,
  }));
  let notificationSensor: MacOsNotificationSensor | null = null;
  if (process.platform === "darwin") {
    const sensor = new MacOsNotificationSensor(omitUndefined({
      envId, envName, privateDir: privDir, databasePath: opts.notificationsDbPath,
      onStatus: opts.onNotificationStatus, onBatch: (b: P.ConnectorEventBatch) => opts.onNotificationBatch(b, sensor),
    }));
    notificationSensor = sensor;
  }
  return {
    projects, stagedWorkspaces, browser, computer, hostActions, externalAgents,
    notificationSensor, sparkConnector: new SparkMailConnector(),
  };
}

export function executeLocalProjectAction(
  services: Pick<LocalEnvServices, "projects" | "stagedWorkspaces">,
  request: Exclude<P.ProjectEnvRequest, { action: "revoke" | "cleanup" }>,
  deviceIdOverride?: string,
): NonNullable<EnvMsg<"env.project_result">["result"]> {
  switch (request.action) {
    case "list": { const l = services.projects.list(request.path); return deviceIdOverride ? { ...l, deviceId: deviceIdOverride } : l; }
    case "authorize": return services.projects.authorize(request);
    case "staged_prepare": return services.stagedWorkspaces.prepare(request);
    case "staged_diff": return services.stagedWorkspaces.diff(request.taskId, request.filePath);
    case "staged_apply": return services.stagedWorkspaces.apply(request);
    case "staged_discard": return services.stagedWorkspaces.discard(request.taskId, request.projectId);
  }
}

export async function runAgentProjectRequest(
  requestId: string, request: P.ProjectEnvRequest,
  services: Pick<LocalEnvServices, "projects" | "stagedWorkspaces" | "externalAgents">,
  streamScopes: Iterable<[number, AgentStreamScope]>, stopStream: (id: number) => Promise<boolean>,
): Promise<EnvMsg<"env.project_result">> {
  try {
    if (!request || typeof request !== "object") throw new Error("Invalid project control request");
    const result = request.action === "revoke" || request.action === "cleanup"
      ? await cleanupAgentProjectScopes(request, {
          projectDirectories: services.projects, stagedWorkspaces: services.stagedWorkspaces,
          streamScopes, stopExternalProject: (id) => services.externalAgents.stopProject(id), stopStream,
        })
      : executeLocalProjectAction(services, request);
    if (result === undefined) throw new Error("Unknown project control action");
    return { type: "env.project_result", requestId, result };
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    const errorCode = typeof code === "string" && PROJECT_ERROR_CODES.has(code)
      ? (code as "project_directory_unavailable" | "staged_workspace_conflict" | "staged_workspace_oversized") : undefined;
    return omitUndefined({ type: "env.project_result" as const, requestId, error: errMsg(error, "Project control request failed"), errorCode });
  }
}

export function ownRuntimeProtectedPaths(): string[] {
  const envPkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const paths = [
    envPkg, path.join(envPkg, "node_modules"), path.resolve(envPkg, "../../node_modules"),
    path.resolve(envPkg, "../cli"), path.resolve(envPkg, "../protocol"),
  ];
  try { paths.push(path.resolve(path.dirname(createRequire(import.meta.url).resolve("@kulo/protocol")), "..")); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw err; }
  for (let cur = envPkg; cur !== path.dirname(cur); cur = path.dirname(cur)) {
    if (path.basename(cur) === "node_modules") paths.push(cur);
  }
  return [...new Set(paths.filter((e) => fs.existsSync(e)))];
}

export const buildAgentCoreProtectedPaths = (opts: { rootDir: string; privateDirectory: string; extraProtectedPaths?: readonly string[] }): string[] =>
  buildCoreStateProtectedPaths({
    stateDir: path.join(opts.rootDir, ".kulo-state"), extraProtectedPaths: opts.extraProtectedPaths,
    controlDirs: [opts.privateDirectory, path.resolve(process.env.KULO_PEER_CONFIG?.trim() || path.join(os.homedir(), ".kulo", "connection.json"))],
  });

export const buildAgentSandboxProtectedPaths = (opts: {
  rootDir: string; privateDirectory: string; launchProtectedPaths: readonly string[]; extraProtectedPaths?: readonly string[];
}): string[] => [
  path.join(opts.rootDir, ".kulo-state"), path.join(opts.rootDir, ".env"), opts.privateDirectory,
  ...opts.launchProtectedPaths, ...ownRuntimeProtectedPaths(), ...(opts.extraProtectedPaths ?? []),
];

export async function cleanupAgentProjectScopes(
  request: Extract<P.ProjectEnvRequest, { action: "revoke" | "cleanup" }>,
  deps: {
    projectDirectories: ProjectDirectoryRegistry; stagedWorkspaces: StagedWorkspaceService;
    streamScopes: Iterable<[number, AgentStreamScope]>;
    stopExternalProject: (projectId: string) => Promise<boolean>; stopStream: (streamId: number) => Promise<boolean>;
  },
): Promise<{ cleanupPending: boolean }> {
  const isRevoke = request.action === "revoke";
  if (isRevoke) { deps.projectDirectories.revoke(request.projectId); deps.stagedWorkspaces.discardProject(request.projectId); }
  const allScopes = [...deps.streamScopes];
  const canonicalWs = isRevoke ? undefined : canonicalExecutionPath(request.workspaceDir);
  const canonicalScratch = !isRevoke && request.scratchDir ? canonicalExecutionPath(request.scratchDir) : undefined;
  const selected = allScopes.filter(([, s]) =>
    isRevoke ? s.projectId === request.projectId : s.workspaceDir === canonicalWs &&
      (canonicalScratch === undefined || s.scratchDir === canonicalScratch) &&
      (request.executionKey === undefined || s.executionKey === request.executionKey),
  );
  const selectedIds = new Set(selected.map(([id]) => id)), excludeDirectories = new Set<string>();
  for (const [id, s] of allScopes) if (!selectedIds.has(id) && s.controlDir) excludeDirectories.add(s.controlDir);
  const externalPending = isRevoke ? await deps.stopExternalProject(request.projectId) : false;
  const pending = await Promise.all(selected.map(([id]) => deps.stopStream(id)));
  const recordedPending = await cleanupRecordedExecutions(
    path.join(deps.projectDirectories.privateDirectory, "executions"),
    isRevoke ? { projectId: request.projectId } : omitUndefined({
      workspaceDir: canonicalWs, scratchDir: canonicalScratch, executionKey: request.executionKey, excludeDirectories,
    }),
  );
  return { cleanupPending: externalPending || pending.some(Boolean) || recordedPending };
}

export function assertReadOnlyWorkspaceExists(rootDir: string, workspaceDir: string): void {
  const tableDir = path.join(canonicalExecutionPath(rootDir), "table"), canonicalWs = canonicalExecutionPath(workspaceDir);
  if (canonicalWs !== tableDir && isWithinCanonicalDir(canonicalWs, tableDir)) return;
  let isDir = false;
  try { isDir = fs.statSync(workspaceDir).isDirectory(); } catch { isDir = false; }
  if (!isDir) throw new Error("Read-only workspace directory does not exist on target Env");
}

export function prepareLocalWorkerSandbox(opts: {
  rootDir: string; workspaceDir: string; scratchDir?: string; projectId?: string; grantRevision?: number;
  stagedTaskId?: string; readOnly?: boolean; executionKey?: string; effectiveMode: P.ExecutionTrustMode;
  network?: WorkerNetworkPolicy; projectDirectories: ProjectDirectoryRegistry; stagedWorkspaces: StagedWorkspaceService;
  protectedPaths: readonly string[]; blockedEnvNames?: Iterable<string>; outsideRootMessage: string; beforeCreate?: (canonicalWs: string) => void;
}): WorkerSandbox {
  const {
    rootDir, workspaceDir, scratchDir, projectId, grantRevision, stagedTaskId, readOnly,
    executionKey, effectiveMode, network, projectDirectories: pd, stagedWorkspaces: sw, protectedPaths,
  } = opts;
  const controlRoot = path.join(pd.privateDirectory, "executions"), canonicalWs = canonicalExecutionPath(workspaceDir);
  if (hasOrphanedExecution(controlRoot, canonicalWs)) throw new Error("Previous Worker execution cleanup is pending");
  let workspaceRoot = canonicalExecutionPath(rootDir);
  if (projectId) {
    workspaceRoot = stagedTaskId ? sw.validateStagedCwd(stagedTaskId, projectId, workspaceDir, grantRevision).stagedDir
      : pd.validate(projectId, workspaceDir, grantRevision).workspaceDir;
    if (scratchDir) pd.validateScratch(scratchDir);
  } else {
    pd.assertUnregistered(workspaceDir); if (scratchDir) pd.assertUnregistered(scratchDir);
    for (const c of [workspaceDir, ...(scratchDir ? [scratchDir] : [])]) {
      if (!isWithinCanonicalDir(canonicalExecutionPath(c), workspaceRoot)) throw new Error(opts.outsideRootMessage);
    }
  }
  if (readOnly && !stagedTaskId) assertReadOnlyWorkspaceExists(rootDir, workspaceDir);
  opts.beforeCreate?.(canonicalWs);
  if (effectiveMode === "trusted") {
    return createTrustedWorkerSession({
      workspaceDir, scratchDir, projectId, executionKey, controlRoot,
      coreProtectedPaths: protectedPaths, blockedEnvNames: opts.blockedEnvNames,
    });
  }
  return createWorkerSandbox({
    workspaceDir, workspaceRoot, managedScratchRoot: pd.scratchRoot, scratchDir, projectId,
    grantRevision, stagedTaskId, executionKey, readOnly, controlRoot, protectedPaths, network,
  });
}

export function prepareAgentDaemonSpawn(msg: HubMsg<"hub.open_stream">, deps: AgentStreamSpawnDeps): PreparedAgentDaemonSpawn {
  const requireOs = Boolean(msg.readOnly || msg.stagedTaskId || msg.network?.offline);
  const effectiveMode: P.ExecutionTrustMode = requireOs ? "sandboxed" : (msg.executionMode ?? deps.executionTrustMode);
  let workerSandbox: WorkerSandbox | undefined, command: readonly string[];
  if (msg.workspaceDir) {
    const { workspaceDir, scratchDir, projectId, grantRevision, stagedTaskId, readOnly, executionKey, network } = msg;
    workerSandbox = prepareLocalWorkerSandbox({
      rootDir: deps.rootDir, workspaceDir, scratchDir, projectId, grantRevision, stagedTaskId, readOnly, executionKey, effectiveMode, network,
      projectDirectories: deps.projectDirectories, stagedWorkspaces: deps.stagedWorkspaces,
      protectedPaths: nativeProtectedPaths([
        ...(effectiveMode === "trusted" ? deps.coreProtectedPaths() : deps.sandboxProtectedPaths()),
        ...(msg.protectedPaths ?? []),
      ]),
      blockedEnvNames: deps.blockedEnvNames?.(),
      outsideRootMessage: "Worker execution path is outside this Env's registered root",
      beforeCreate: (canonicalWs) => {
        for (const id of deps.cleaningStreams.keys()) {
          if (deps.streamScopes.get(id)?.workspaceDir === canonicalWs) {
            throw new Error("Previous Worker execution cleanup is pending");
          }
        }
      },
    });
    command = workerSandbox.command;
  } else {
    if (msg.readOnly || msg.network?.offline || msg.projectId || msg.stagedTaskId) {
      throw new Error("Sandboxed or constrained execution stream requires workspaceDir");
    }
    command = [localDaemon()];
  }
  const tmpDir = workerSandbox ? path.join(workerSandbox.temporaryDir, "tmp") : os.tmpdir();
  const win32 = process.platform === "win32", sysRoot = process.env.SystemRoot ?? "C:\\Windows";
  const env: NodeJS.ProcessEnv = effectiveMode === "trusted"
    ? buildTrustedHostEnv({ sourceEnv: process.env, nonInteractiveSudo: true, blockedEnvNames: deps.blockedEnvNames?.() })
    : {
        PATH: win32 ? `${path.dirname(process.execPath)};${sysRoot}\\System32;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
          : "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: workerSandbox ? path.join(workerSandbox.temporaryDir, "home") : os.homedir(), TMPDIR: tmpDir, LANG: "en_US.UTF-8",
        ...(win32 ? { SystemRoot: sysRoot, WINDIR: process.env.WINDIR ?? "C:\\Windows", TEMP: tmpDir, TMP: tmpDir, ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe" } : {}),
      };
  return { command, cwd: workerSandbox?.workspaceDir ?? deps.rootDir, env, workerSandbox };
}
