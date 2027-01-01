import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { localDaemon } from "@earendil-works/pi-env";
import * as P from "@kulo/protocol";
import { artifactPreviewEnabled, ArtifactPreviewService } from "./agent-artifact-preview.js";
import { ComputerUseService, computerUseConfiguration } from "./computer-use.js";
import { MacOsNotificationSensor } from "./connectors/macos-notifications.js";
import { SparkMailConnector } from "./connectors/spark-mail.js";
import { EXTERNAL_AGENT_NODE_CAPABILITIES, ExternalAgentService, type ExternalAgentToolHandler, type MainBrainToolHandler } from "./external-agents.js";
import { HostActionService } from "./host-actions.js";
import {
  canonicalExecutionPath as canon, createWorkerSandbox, managedWriteProtectionAvailable, nativeProtectedPaths, protectAgentWrites,
  requireManagedWriteProtection, workerIsolationCapabilities, type WorkerNetworkPolicy, type WorkerSandbox,
} from "./isolation.js";
import { isWithinCanonicalDir } from "./platform-fs.js";
import { ProjectDirectoryRegistry } from "./project-directories.js";
import { errMsg, omitUndefined, PROJECT_ERR_CODES, tryCall, type EnvMsg, type HubMsg } from "./rpc-channel.js";
import { maintainShadowCheckpoints, runShadowCheckpoint } from "./shadow-checkpoints.js";
import { StagedWorkspaceService } from "./staged-workspace-service.js";
import { buildCoreStateProtectedPaths, buildTrustedHostEnv, createTrustedWorkerSession, primeLoginShellPath } from "./trusted-execution.js";
import { cleanupRecordedExecutions, hasOrphanedExecution } from "./worker-supervisor.js";

export interface AgentStreamScope { workspaceDir?: string; scratchDir?: string; projectId?: string; executionKey?: string; controlDir?: string; }
export interface LocalEnvServices {
  projects: ProjectDirectoryRegistry; stagedWorkspaces: StagedWorkspaceService;
  artifactPreview: ArtifactPreviewService;
  computer: ComputerUseService; hostActions: HostActionService; externalAgents: ExternalAgentService;
  notificationSensor: MacOsNotificationSensor | null; sparkConnector: SparkMailConnector;
}
type SpawnDeps = {
  rootDir: string; projects: ProjectDirectoryRegistry; staged: StagedWorkspaceService;
  cleaning: ReadonlyMap<number, Promise<boolean>>; scopes: ReadonlyMap<number, AgentStreamScope>;
  trustMode: P.ExecutionTrustMode; sandboxProt: () => readonly string[]; coreProt: () => readonly string[];
  blockedEnv?: () => Iterable<string>;
};

export function buildNodeCapabilities(o: {
  macosCap: string; extra?: readonly string[]; computerCapabilities: readonly string[];
}): string[] {
  return [...new Set([
    "fs", "bash", P.CONNECTORS_CAPABILITY, P.DEVICE_CONNECTORS_CAPABILITY,
    ...(process.platform !== "win32" ? [P.DEVICE_SSH_CONFIG_CAPABILITY] : []),
    ...(process.platform === "darwin" ? [o.macosCap, P.SPARK_VERIFIED_BINDING_CAPABILITY] : []),
    ...(managedWriteProtectionAvailable() ? [P.MANAGED_FILE_WRITE_PROTECTION] : []),
    P.TRUSTED_HOST_EXECUTION_CAPABILITY, P.WORKSPACE_CHECKPOINT_CAPABILITY, ...EXTERNAL_AGENT_NODE_CAPABILITIES, "host-actions",
    ...workerIsolationCapabilities(), ...(o.extra ?? []),
    ...o.computerCapabilities,
    ...(artifactPreviewEnabled(o.computerCapabilities) ? [P.ARTIFACT_PREVIEW_CAPABILITY] : []),
  ])];
}

const scheduled = new WeakSet<ProjectDirectoryRegistry>();
function scheduleRetention(ref: WeakRef<ProjectDirectoryRegistry>) {
  setTimeout(async () => {
    const projects = ref.deref();
    if (!projects) return;
    try { await maintainShadowCheckpoints(projects); }
    catch (error) { console.error("[KuloCheckpoints] retention failed", error); }
    scheduleRetention(ref);
  }, 3600_000).unref();
}

export async function recoverLocalEnvServices(svc: LocalEnvServices): Promise<void> {
  void primeLoginShellPath();
  await cleanupRecordedExecutions(path.join(svc.projects.privateDirectory, "executions"));
  await svc.externalAgents.recover?.();
  if (!scheduled.has(svc.projects)) {
    scheduled.add(svc.projects);
    scheduleRetention(new WeakRef(svc.projects));
  }
  try { await maintainShadowCheckpoints(svc.projects); }
  catch (error) { console.error("[KuloCheckpoints] startup retention failed", error); }
}

export function createLocalEnvServices(o: {
  envId: string; envName: string; rootDir: string; projectGrantFile?: string;
  getProtectedPaths: () => string[]; getCoreProtectedPaths: () => string[]; managedInstallation?: boolean | undefined;
  getHostActionProtectedPaths?: (priv: string) => string[]; getExecutionTrustMode: () => P.ExecutionTrustMode;
  getBlockedEnvNames?: () => Iterable<string>; computerUseService?: ComputerUseService;
  computerConfig?: ReturnType<typeof computerUseConfiguration>; externalAgentService?: ExternalAgentService;
  toolHandler?: ExternalAgentToolHandler; mainBrainToolHandler?: MainBrainToolHandler; notificationsDbPath?: string;
  onNotificationStatus: (st: P.ConnectorSourceStatus) => void;
  onNotificationBatch: (b: P.ConnectorEventBatch, s: MacOsNotificationSensor) => void;
  onServiceRoots?: (computerRoot: string) => void;
}): LocalEnvServices {
  const { envId, envName, rootDir, getProtectedPaths, getExecutionTrustMode, getBlockedEnvNames } = o;
  const getCoreProtectedPaths = () => {
    if (o.managedInstallation) requireManagedWriteProtection();
    return o.getCoreProtectedPaths();
  };
  const projects = new ProjectDirectoryRegistry({
    deviceId: envId, filePath: o.projectGrantFile ?? path.join(rootDir, ".kulo-env", "project-grants.json"),
    scratchRoot: path.join(rootDir, "scratch"), getProtectedPaths, getCoreProtectedPaths, getExecutionTrustMode,
  });
  const priv = projects.privateDirectory;
  const stagedWorkspaces = new StagedWorkspaceService({ projectRegistry: projects });
  const computer = o.computerUseService ?? new ComputerUseService({
    rootDir: path.join(priv, "computer-use"), getExecutionTrustMode,
    allowedUploadDirs: [projects.scratchRoot], ...(o.computerConfig ?? computerUseConfiguration()),
  });
  o.onServiceRoots?.(computer.rootDir);
  const hostActions = new HostActionService(omitUndefined({
    controlRoot: path.join(priv, "executions"),
    getProtectedPaths: () => o.getHostActionProtectedPaths?.(priv) ?? [...getProtectedPaths(), priv],
    getCoreProtectedPaths: () => [...new Set([...getCoreProtectedPaths(), priv])],
    getExecutionTrustMode, getBlockedEnvNames,
  }));
  const externalAgents = o.externalAgentService ?? new ExternalAgentService(omitUndefined({
    envId, rootDir, projectRegistry: projects, getExecutionTrustMode, getBlockedEnvNames,
    toolHandler: o.toolHandler, mainBrainToolHandler: o.mainBrainToolHandler,
  }));
  let notificationSensor: MacOsNotificationSensor | null = null;
  if (process.platform === "darwin") {
    const sensor = new MacOsNotificationSensor(omitUndefined({
      envId, envName, privateDir: priv, databasePath: o.notificationsDbPath,
      onStatus: o.onNotificationStatus, onBatch: (b: P.ConnectorEventBatch) => o.onNotificationBatch(b, sensor),
    }));
    notificationSensor = sensor;
  }
  return {
    projects, stagedWorkspaces, computer, hostActions, externalAgents, notificationSensor,
    sparkConnector: new SparkMailConnector(), artifactPreview: new ArtifactPreviewService(() => computer.capabilities()),
  };
}

export async function executeLocalProjectAction(
  svc: Pick<LocalEnvServices, "projects" | "stagedWorkspaces">,
  req: Exclude<P.ProjectEnvRequest, { action: "revoke" | "cleanup" }>,
  devId?: string,
): Promise<NonNullable<EnvMsg<"env.project_result">["result"]>> {
  switch (req.action) {
    case "checkpoint_begin": case "checkpoint_seal": case "checkpoint_list":
    case "checkpoint_preview": case "checkpoint_restore": return runShadowCheckpoint(svc.projects, req);
    case "list": return devId ? { ...svc.projects.list(req.path), deviceId: devId } : svc.projects.list(req.path);
    case "authorize": return svc.projects.authorize(req);
    case "staged_prepare": return svc.stagedWorkspaces.prepare(req);
    case "staged_diff": return svc.stagedWorkspaces.diff(req.taskId, req.filePath);
    case "staged_apply": return svc.stagedWorkspaces.apply(req);
    case "staged_discard": return svc.stagedWorkspaces.discard(req.taskId, req.projectId);
  }
}

export async function runAgentProjectRequest(
  requestId: string, req: P.ProjectEnvRequest,
  svc: Pick<LocalEnvServices, "projects" | "stagedWorkspaces" | "externalAgents">,
  scopes: Iterable<[number, AgentStreamScope]>, stopStream: (id: number) => Promise<boolean>,
): Promise<EnvMsg<"env.project_result">> {
  try {
    if (!req || typeof req !== "object") throw new Error("Invalid project control request");
    const result = req.action === "revoke" || req.action === "cleanup"
      ? await cleanupAgentProjectScopes(req, svc, scopes, stopStream)
      : await executeLocalProjectAction(svc, req);
    if (result === undefined) throw new Error("Unknown project control action");
    return { type: "env.project_result", requestId, result };
  } catch (err) {
    const c = (err as { code?: unknown })?.code;
    const errorCode = typeof c === "string" && PROJECT_ERR_CODES.has(c)
      ? (c as "project_directory_unavailable" | "staged_workspace_conflict" | "staged_workspace_oversized") : undefined;
    return omitUndefined({ type: "env.project_result" as const, requestId, error: errMsg(err, "Project control request failed"), errorCode });
  }
}

export function ownRuntimeProtectedPaths(): string[] {
  const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const list = [
    pkg, path.join(pkg, "node_modules"), path.resolve(pkg, "../../node_modules"),
    path.resolve(pkg, "../cli"), path.resolve(pkg, "../protocol"),
  ];
  try {
    list.push(path.resolve(path.dirname(createRequire(import.meta.url).resolve("@kulo/protocol")), ".."));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw e;
  }
  for (let cur = pkg; cur !== path.dirname(cur); cur = path.dirname(cur)) if (path.basename(cur) === "node_modules") list.push(cur);
  return [...new Set(list.filter((e) => fs.existsSync(e)))];
}

export const buildAgentCoreProtectedPaths = (rootDir: string, privDir: string, extra?: readonly string[]): string[] =>
  buildCoreStateProtectedPaths({
    stateDir: path.join(rootDir, ".kulo-state"), extraProtectedPaths: extra,
    controlDirs: [privDir, path.resolve(process.env.KULO_PEER_CONFIG?.trim() || path.join(os.homedir(), ".kulo", "connection.json"))],
  });

export const buildAgentSandboxProtectedPaths = (
  rootDir: string, privDir: string, launch: readonly string[], extra?: readonly string[],
): string[] => [
  path.join(rootDir, ".kulo-state"), path.join(rootDir, ".env"), privDir,
  ...launch, ...ownRuntimeProtectedPaths(), ...(extra ?? []),
];

async function cleanupAgentProjectScopes(
  req: Extract<P.ProjectEnvRequest, { action: "revoke" | "cleanup" }>,
  svc: Pick<LocalEnvServices, "projects" | "stagedWorkspaces" | "externalAgents">,
  scopes: Iterable<[number, AgentStreamScope]>, stopStream: (id: number) => Promise<boolean>,
) {
  const isRev = req.action === "revoke";
  if (isRev) {
    svc.projects.revoke(req.projectId);
    svc.stagedWorkspaces.discardProject(req.projectId);
  }
  const all = [...scopes];
  const ws = isRev ? undefined : canon(req.workspaceDir);
  const scratch = !isRev && req.scratchDir ? canon(req.scratchDir) : undefined;
  const sel = all.filter(([, s]) =>
    isRev
      ? s.projectId === req.projectId
      : s.workspaceDir === ws && (scratch === undefined || s.scratchDir === scratch) &&
        (req.executionKey === undefined || s.executionKey === req.executionKey),
  );
  // Live streams own their directories until stopStream finishes, even if it returns pending.
  // The receipt sweep can only reclaim executions outside that set.
  const excludeDirectories = new Set(all.flatMap(([, s]) => s.controlDir ? [s.controlDir] : []));
  const ext = isRev ? await svc.externalAgents.stopProject(req.projectId) : false;
  const pending = await Promise.all(sel.map(([id]) => stopStream(id)));
  const rec = await cleanupRecordedExecutions(
    canon(path.join(svc.projects.privateDirectory, "executions")),
    isRev ? { projectId: req.projectId, excludeDirectories } : omitUndefined({ workspaceDir: ws, scratchDir: scratch, executionKey: req.executionKey, excludeDirectories }),
  );
  return { cleanupPending: ext || pending.some(Boolean) || rec };
}

export function assertReadOnlyWorkspaceExists(rootDir: string, workspaceDir: string): void {
  const tableDir = path.join(canon(rootDir), "table");
  const ws = canon(workspaceDir);
  if (ws !== tableDir && isWithinCanonicalDir(ws, tableDir)) return;
  if (!tryCall(() => fs.statSync(workspaceDir).isDirectory(), () => false)) throw new Error("Read-only workspace directory does not exist on target Env");
}

export function prepareLocalWorkerSandbox(o: {
  rootDir: string; workspaceDir: string; scratchDir?: string; projectId?: string; grantRevision?: number;
  stagedTaskId?: string; readOnly?: boolean; executionKey?: string; effectiveMode: P.ExecutionTrustMode;
  network?: WorkerNetworkPolicy; projectDirectories: ProjectDirectoryRegistry; stagedWorkspaces: StagedWorkspaceService;
  protectedPaths: readonly string[]; blockedEnvNames?: Iterable<string>; outsideRootMessage: string; beforeCreate?: (ws: string) => void;
}): WorkerSandbox {
  const { rootDir, workspaceDir, scratchDir, projectId, grantRevision, stagedTaskId, readOnly, executionKey, effectiveMode, network, projectDirectories: pd, stagedWorkspaces: sw, protectedPaths } = o;
  const controlRoot = path.join(pd.privateDirectory, "executions");
  const ws = canon(workspaceDir);
  if (hasOrphanedExecution(controlRoot, ws)) throw new Error("Previous Worker execution cleanup is pending");
  let workspaceRoot = canon(rootDir);
  if (projectId) {
    workspaceRoot = stagedTaskId
      ? sw.validateStagedCwd(stagedTaskId, projectId, workspaceDir, grantRevision).stagedDir
      : pd.validate(projectId, workspaceDir, grantRevision).workspaceDir;
    if (scratchDir) pd.validateScratch(scratchDir);
  } else {
    pd.assertUnregistered(workspaceDir);
    if (scratchDir) pd.assertUnregistered(scratchDir);
    for (const c of [workspaceDir, ...(scratchDir ? [scratchDir] : [])]) {
      if (!isWithinCanonicalDir(canon(c), workspaceRoot)) throw new Error(o.outsideRootMessage);
    }
  }
  if (readOnly && !stagedTaskId) assertReadOnlyWorkspaceExists(rootDir, workspaceDir);
  o.beforeCreate?.(ws);
  if (effectiveMode === "trusted") {
    return createTrustedWorkerSession({
      workspaceDir, scratchDir, projectId, executionKey, controlRoot,
      coreProtectedPaths: protectedPaths, blockedEnvNames: o.blockedEnvNames,
    });
  }
  return createWorkerSandbox({
    workspaceDir, workspaceRoot, managedScratchRoot: pd.scratchRoot, scratchDir, projectId,
    grantRevision, stagedTaskId, executionKey, readOnly, controlRoot, protectedPaths, network,
  });
}

export function prepareAgentDaemonSpawn(msg: HubMsg<"hub.open_stream">, d: SpawnDeps) {
  const mode: P.ExecutionTrustMode = msg.readOnly || msg.stagedTaskId || msg.network?.offline
    ? "sandboxed"
    : (msg.executionMode ?? d.trustMode);
  let workerSandbox: WorkerSandbox | undefined;
  let command: readonly string[];
  if (msg.workspaceDir) {
    const { workspaceDir, scratchDir, projectId, grantRevision, stagedTaskId, readOnly, executionKey, network } = msg;
    workerSandbox = prepareLocalWorkerSandbox({
      rootDir: d.rootDir, workspaceDir, scratchDir, projectId, grantRevision, stagedTaskId, readOnly,
      executionKey, effectiveMode: mode, network, projectDirectories: d.projects, stagedWorkspaces: d.staged,
      protectedPaths: nativeProtectedPaths([...(mode === "trusted" ? d.coreProt() : d.sandboxProt()), ...(msg.protectedPaths ?? [])]),
      blockedEnvNames: d.blockedEnv?.(), outsideRootMessage: "Worker execution path is outside this Env's registered root",
      beforeCreate: (ws) => {
        for (const id of d.cleaning.keys()) {
          if (d.scopes.get(id)?.workspaceDir === ws) throw new Error("Previous Worker execution cleanup is pending");
        }
      },
    });
    command = workerSandbox.command;
  } else {
    if (msg.readOnly || msg.network?.offline || msg.projectId || msg.stagedTaskId) {
      throw new Error("Sandboxed or constrained execution stream requires workspaceDir");
    }
    command = protectAgentWrites([localDaemon()], d.coreProt());
  }
  const tmpDir = workerSandbox ? path.join(workerSandbox.temporaryDir, "tmp") : os.tmpdir();
  const win32 = process.platform === "win32";
  const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
  const env: NodeJS.ProcessEnv = mode === "trusted"
    ? buildTrustedHostEnv({ sourceEnv: process.env, nonInteractiveSudo: true, blockedEnvNames: d.blockedEnv?.() })
    : {
        PATH: win32
          ? `${path.dirname(process.execPath)};${sysRoot}\\System32;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
          : "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: workerSandbox ? path.join(workerSandbox.temporaryDir, "home") : os.homedir(),
        TMPDIR: tmpDir, LANG: "en_US.UTF-8",
        ...(win32 ? {
          SystemRoot: sysRoot, WINDIR: process.env.WINDIR ?? "C:\\Windows", TEMP: tmpDir, TMP: tmpDir,
          ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
        } : {}),
      };
  return { command, cwd: workerSandbox?.workspaceDir ?? d.rootDir, env, workerSandbox };
}
