import { createHash } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { workspaceTopic } from "./workspace-topic.js";
import { isSystemSpecialist, workspaceSpeakerEnabled } from "./workspace-system-agents.js";

export class MainBrainScopeError extends Error {}
export type MainBrainTopicMeta = Partial<Pick<P.TopicSummary, "id" | "collaboration" | "projectId" | "targetDeviceId" | "archived" | "deletedAt" | "conversationId">>;
interface ScopeReader {
  getTopicMeta?: (topicId: string, conversationId: number) => Promise<MainBrainTopicMeta | undefined>;
  listProjects?: () => Promise<P.ProjectView[]>;
}
const changed = "话题或目录的访问权限已变更，请重新打开话题后再试。";

// Only a validated group lane can use a topic with a different public conversation.
// A missing projection must never fall through to the owner's default model.
export function mainBrainTopic(state: Readonly<KuloDurableState> | undefined, tid: string, cid: number) {
  const lane = state?.workspaceLanes?.[cid];
  const topic = lane ? workspaceTopic(state, cid) : state?.topics?.[tid];
  if ((lane && (!topic?.assistant || topic.id !== tid)) || (topic && topic.conversationId !== cid)) {
    throw new MainBrainScopeError(changed);
  }
  return topic;
}

export interface SpecialistTurnScope {
  conversationId: number; topicId: string; workspaceAuthor?: P.WorkspaceAuthor;
  assistantRevision?: number; assistant?: P.TopicAssistant;
}

// Recheck before publishing streamed output and again inside the durable write.
// A disable/re-enable cycle must not restore authority to a previous Pi run.
export async function assertSpecialistTurn(reader: Pick<Harness, "snapshot"> | Pick<Tx, "doc">, turn: SpecialistTurnScope) {
  const id = turn.workspaceAuthor?.id;
  if (!isSystemSpecialist(id)) return;
  const state = "snapshot" in reader ? await reader.snapshot(KuloStateDoc, BG) : await reader.doc(KuloStateDoc);
  const topic = mainBrainTopic(state, turn.topicId, turn.conversationId), cid = String(turn.conversationId);
  const speaker = topic?.collaboration?.kind === "direct" ? topic.collaboration.members[0] : state?.workspaceReplies?.[cid]?.author.id;
  const selected = state?.workspaceAgents?.[id]?.assistant?.mainBrain;
  const target = turn.assistant?.mainBrain;
  if (!topic || topic.deletedAt != null || topic.archived || topic.conversationId !== turn.conversationId ||
      state?.conversationToTopic?.[cid] !== topic.id || (topic.assistantRevision ?? 0) !== turn.assistantRevision ||
      !topic.collaboration || topic.collaboration.enabled === false || speaker !== id || !workspaceSpeakerEnabled(state, topic) ||
      !selected?.clientId || selected.provider !== "acp:pi" || target?.provider !== selected.provider ||
      target.clientId !== selected.clientId || target.modelId !== selected.modelId) throw new MainBrainScopeError(changed);
}

export function assertPinnedChatClient(
  settings: { model: Pick<P.ModelGatewayConfig, "mainBrain">; externalClients?: Readonly<Record<string, P.ExternalClientConnection>> },
  chosen: P.MainBrainConfig, previous: P.ExternalClientConnection,
) {
  if (!chosen.clientId) return;
  const selection = settings.model.mainBrain;
  const current = settings.externalClients?.[chosen.clientId];
  if (!selection || selection.clientId !== chosen.clientId || selection.modelId !== chosen.modelId
    || !current || !P.verifiedChatModel(current, selection) || current.kind !== previous.kind
    || current.envId !== previous.envId || current.version !== previous.version || current.verifiedAt !== previous.verifiedAt
    || current.accountRef !== previous.accountRef || current.executable !== previous.executable || current.agentRef !== previous.agentRef) {
    throw new MainBrainScopeError("所选 AI 连接已变化，请重新确认后发送。");
  }
}

export function hasValidProjectGrant(project: P.ProjectRecord): boolean {
  return Boolean(project.dataPolicy === undefined && project.id && project.deletedAt == null && project.deviceId && project.directoryId
    && Number.isSafeInteger(project.grantRevision) && project.grantRevision > 0
    && typeof project.workspaceDir === "string" && !project.workspaceDir.includes("\0")
    && (project.platform === "win32" ? path.win32 : path.posix).isAbsolute(project.workspaceDir)
    && !project.workspaceDir.split(/[\\/]/).includes(".."));
}

export function projectScopeKey(project: P.ProjectRecord): string {
  return createHash("sha256").update(JSON.stringify([
    project.id, project.deviceId, project.directoryId, project.workspaceDir, project.grantRevision,
  ])).digest("hex");
}

export function resolveMainBrainScope(meta: MainBrainTopicMeta | undefined, cid: number, projects: P.ProjectView[]) {
  if (!meta || meta.archived || meta.deletedAt != null || (meta.conversationId !== undefined && meta.conversationId !== cid)) {
    throw new MainBrainScopeError(changed);
  }
  const topicMeta = { projectId: meta.projectId ?? undefined, targetDeviceId: meta.targetDeviceId };
  const project = topicMeta.projectId ? projects.find((p) => p.id === topicMeta.projectId) : undefined;
  if (topicMeta.projectId !== undefined) {
    if (project?.dataPolicy !== undefined) throw new MainBrainScopeError("当前无法保证资料只留在这台设备，已暂停。");
    if (!project || project.error || project.requiresAuthorization || !hasValidProjectGrant(project)
      || !P.matchesTopicDirectory(meta, project.id, project.grantRevision)) throw new MainBrainScopeError(changed);
    if (project.availability === "offline") throw new MainBrainScopeError("目录所在设备离线，请等它上线后再试。");
    if (project.availability !== "ready") throw new MainBrainScopeError(changed);
    if (topicMeta.targetDeviceId && topicMeta.targetDeviceId !== project.deviceId) {
      throw new MainBrainScopeError("指定设备与目录所在设备不一致，请先确认执行设备。");
    }
  }
  const projectScope = project ? projectScopeKey(project) : undefined;
  if (meta.collaboration && meta.id !== "root") {
    const linked = (meta.collaboration.directories ?? []).map(ref => {
      const p = projects.find(item => item.id === ref.projectId);
      if (!p || p.grantRevision !== ref.grantRevision || p.requiresAuthorization || p.error || !hasValidProjectGrant(p)) throw new MainBrainScopeError(changed);
      return p;
    });
    if (project && !linked.includes(project)) linked.unshift(project);
    const grant = createHash("sha256").update(JSON.stringify([
      meta.collaboration.kind, meta.collaboration.members, meta.collaboration.enabled !== false,
      linked.map(p => projectScopeKey(p) + (p.workspaceEpoch ? `:${p.workspaceEpoch}` : "")).sort(),
    ])).digest("hex");
    return { topicMeta, project, projectScope, projects: linked, grant };
  }
  return { topicMeta, project, projectScope, grant: projectScope, projects: project ? [project] : projects.filter((p) => p.dataPolicy === undefined) };
}

export async function readMainBrainScope(d: ScopeReader, tid: string, cid: number) {
  try {
    const meta = d.getTopicMeta ? await d.getTopicMeta(tid, cid) : {};
    const projects = await d.listProjects?.() ?? [];
    return resolveMainBrainScope(meta, cid, projects);
  } catch (err) {
    if (err instanceof MainBrainScopeError) throw err;
    throw new MainBrainScopeError("暂时无法核实话题和目录权限，请稍后重试。");
  }
}

type Scope = ReturnType<typeof resolveMainBrainScope>;

export function mainBrainWorkspace(scope: Scope, federated: boolean, env: P.EnvNodeDescriptor | undefined, localId: string) {
  const p = scope.project;
  const generation = p && env?.capabilities.includes(P.WORKSPACE_CHECKPOINT_CAPABILITY) ? { workspaceEpoch: p.workspaceEpoch ?? 0 } : {};
  if (p) {
    if (!env?.online || (env.id !== p.deviceId && (federated || env.id !== localId))) {
      throw new MainBrainScopeError("目录所在设备上的 AI 暂不可用，请检查设备连接和 AI 设置。");
    }
    if (federated) {
      if (!env.capabilities.includes(P.EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY)) {
        throw new MainBrainScopeError("这台设备还不能核对目录权限，请先更新 Kulo。");
      }
      return { cwd: p.workspaceDir, projectId: p.id, directoryId: p.directoryId, grantRevision: p.grantRevision, ...generation };
    }
  }
  return { cwd: federated && env?.rootDir && path.isAbsolute(env.rootDir) ? env.rootDir : "/", ...generation };
}

export async function assertMainBrainScopeCurrent(
  d: ScopeReader, tid: string, cid: number, expected: Scope,
  federated: boolean, env: () => P.EnvNodeDescriptor | undefined, localId: string,
) {
  if (!d.getTopicMeta) return;
  const current = await readMainBrainScope(d, tid, cid);
  if ((current.project?.workspaceEpoch ?? 0) !== (expected.project?.workspaceEpoch ?? 0)) {
    throw new MainBrainScopeError("工作目录中的文件已恢复，请重新发送。");
  }
  if (current.grant !== expected.grant || current.projectScope !== expected.projectScope || current.topicMeta.targetDeviceId !== expected.topicMeta.targetDeviceId) {
    throw new MainBrainScopeError(changed);
  }
  mainBrainWorkspace(current, federated, env(), localId);
}
