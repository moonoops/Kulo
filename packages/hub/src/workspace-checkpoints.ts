import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { SerialQueue } from "./core/json-store.js";
import { invalidateWorkspaceGoals, syncContinuityHighwaterAfterCommit } from "./goal-convergence.js";
import { forgetMainBrainSession } from "./main-brain-state.js";
import { assertProjectBinding, KuloProjectsDoc, ProjectError, type KuloProjects } from "./projects.js";
import { hasPendingWorkspaceApply, isTicketUnfinished, KuloStateDoc } from "./state.js";

type Env = Pick<EnvManager, "getEnvDescriptor" | "getExecutionTrustMode" | "workspaceCheckpoint">;
type Services = {
  harness: Harness; envManager: Env; projects: Pick<KuloProjects, "ensureAuthorized">;
  config?: { stateDir: string };
};
type Result = P.WorkspaceCheckpointResult;
type Ticket = Readonly<P.TicketRecord>;
type Command = { action: "list" }
  | { action: "preview"; checkpointId: string; throughId?: string }
  | { action: "restore"; checkpointId: string; throughId?: string; expectedDigest: string; confirmSaved: true };
const queues = new WeakMap<Harness, Map<string, SerialQueue>>();
function serialize<T>(harness: Harness, projectId: string, op: () => Promise<T>) {
  let projects = queues.get(harness);
  if (!projects) queues.set(harness, projects = new Map());
  const queue = projects.get(projectId) ?? new SerialQueue();
  projects.set(projectId, queue);
  return queue.run(op).finally(() => { if (!queue.pending) projects.delete(projectId); });
}
function error(code: string, message: string, status = 409): never {
  throw new ProjectError(status, code, message);
}
function available(env: Env, id: string) {
  const descriptor = env.getEnvDescriptor(id);
  return descriptor?.online && descriptor.capabilities?.includes(P.WORKSPACE_CHECKPOINT_CAPABILITY);
}
function scope(project: P.ProjectRecord): P.CheckpointScope {
  return {
    projectId: project.id, directoryId: project.directoryId, grantRevision: project.grantRevision,
    workspaceDir: project.workspaceDir, workspaceEpoch: project.workspaceEpoch ?? 0,
  };
}
function memberScope(env: Env, t: Ticket) {
  if (!t.projectId || !t.directoryId || !t.grantRevision || t.readOnly || t.memberExecution?.previewOnly ||
      t.externalExecution || t.executionDomain === "android" || t.workspaceStaging?.mode === "staged" || !available(env, t.envId)) return;
  return {
    projectId: t.projectId, workspaceDir: t.workspaceDir, directoryId: t.directoryId,
    grantRevision: t.grantRevision, workspaceEpoch: t.workspaceEpoch ?? 0,
  };
}

// Also called for an already admitted input on restart. Never replace the
// original before tree with a capture taken partway through that generation.
export async function beginMemberCheckpoint(
  env: Env, t: Ticket, requestId: string, mode: P.ExecutionTrustMode | undefined,
) {
  if (mode !== "trusted" && !t.trustedWorkspaceWrite) return;
  const key = memberScope(env, t);
  if (!key) return;
  const result = await env.workspaceCheckpoint(t.envId, {
    ...key, action: "checkpoint_begin", requestId, parentRequestId: t.checkpointParentRequestId,
    conversationId: t.workerConversationId, ticketId: t.id, runEpoch: t.runEpoch,
  });
  if (result.code === "checkpoint_unsupported_non_git" || result.code === "checkpoint_unsupported_git") return;
  if (result.checkpoint?.requestId !== requestId || result.workspaceEpoch !== key.workspaceEpoch) {
    error("checkpoint_begin_failed", "无法确认本轮的工作区检查点。");
  }
  if (result.checkpoint.state === "open") return () => sealMemberCheckpoint(env, t, requestId);
}

export async function sealMemberCheckpoint(env: Env, t: Ticket, requestId: string) {
  const key = memberScope(env, t);
  if (!key) return;
  return env.workspaceCheckpoint(t.envId, { ...key, action: "checkpoint_seal", requestId });
}

const idPattern = /^[0-9a-f-]{36}$/;
const digestPattern = /^[a-f0-9]{64}$/;
export function parseCheckpointCommand(data: Record<string, unknown>): Command {
  const { action, checkpointId, throughId, expectedDigest, confirmSaved } = data;
  if (action === "list") return { action };
  if (typeof checkpointId !== "string" || !idPattern.test(checkpointId) ||
      (throughId !== undefined && (typeof throughId !== "string" || !idPattern.test(throughId)))) {
    error("invalid_checkpoint", "请选择有效的检查点。", 400);
  }
  if (action === "preview") return { action, checkpointId, throughId };
  if (action === "restore" && confirmSaved === true && typeof expectedDigest === "string" && digestPattern.test(expectedDigest)) {
    return { action, checkpointId, throughId, expectedDigest, confirmSaved };
  }
  error("checkpoint_confirmation_required", "请保存编辑器中的更改，核对最新差异后确认回退。", 400);
}

function fingerprint(project: P.ProjectRecord, cmd: Exclude<Command, { action: "list" }>, digest: string) {
  return createHash("sha256").update(JSON.stringify([
    "checkpoint_restore", project.deviceId, scope(project), cmd.checkpointId, cmd.throughId, digest,
  ])).digest("hex");
}
function verifyReply(p: P.ProjectRecord, res: Result) {
  const epoch = p.workspaceEpoch ?? 0, event = res.restored;
  const safePath = (name: string) => typeof name === "string" && name.length <= 8192 &&
    !name.includes("\0") && !name.split("/").some(segment => !segment || segment === "." || segment === "..");
  if ((res.changes !== undefined && (!Array.isArray(res.changes) || res.changes.some(c =>
      !c || !safePath(c.path) || !["create", "replace", "remove", "skip"].includes(c.action)))) ||
      (res.conflicts !== undefined && (!Array.isArray(res.conflicts) || !res.conflicts.every(safePath))) ||
      (res.checkpoints !== undefined && (!Array.isArray(res.checkpoints) || res.checkpoints.some(c =>
        !c || typeof c.checkpointId !== "string" || !idPattern.test(c.checkpointId) ||
        !["sealed", "undo", "open", "unavailable"].includes(c.state) || !["partial", "complete"].includes(c.coverage) ||
        !Number.isSafeInteger(c.excludedCount) || c.excludedCount < 0)))) {
    error("checkpoint_receipt_invalid", "设备返回的检查点内容无效。");
  }
  if (res.directoryId !== p.directoryId || res.grantRevision !== p.grantRevision ||
      (res.workspaceEpoch !== epoch && res.workspaceEpoch !== epoch + 1) ||
      (res.workspaceEpoch !== epoch && (!event || event.kind !== "workspace_restored" ||
        typeof event.checkpointId !== "string" || !idPattern.test(event.checkpointId) ||
        event.workspaceEpoch !== res.workspaceEpoch || event.previousVerificationInvalidated !== true ||
        !Number.isSafeInteger(event.changedFiles) || event.changedFiles < 0))) {
    error("checkpoint_receipt_invalid", "设备返回的检查点与工作目录不匹配。");
  }
  return res;
}
async function request(env: Env, p: P.ProjectRecord, req: P.WorkspaceCheckpointRequest) {
  if (!available(env, p.deviceId)) error("checkpoint_unsupported_env", "请连接支持工作区检查点的设备。");
  if (env.getExecutionTrustMode() !== "trusted") error("checkpoint_trust_required", "仅可信执行模式可访问工作区检查点。", 403);
  let result: Result;
  try {
    result = verifyReply(p, await env.workspaceCheckpoint(p.deviceId, req));
  } catch (e) {
    if (e instanceof ProjectError) throw e;
    const code = e instanceof Error && /^checkpoint_[a-z_]+$/.test(e.message) ? e.message : "checkpoint_unavailable";
    error(code, "无法确认工作区状态，请刷新检查点并重新核对。");
  }
  if (result.code === "checkpoint_unsupported_non_git") {
    error(result.code, "该目录不是 Git 工作区，请改用隔离副本（staged）。");
  }
  if (result.code === "checkpoint_unsupported_git") error(result.code, "设备上的 Git 不可用，请改用隔离副本（staged）。");
  return result;
}

function sameGrant(p: P.ProjectRecord, old: P.ProjectRecord) {
  return p.deviceId === old.deviceId && p.directoryId === old.directoryId && p.grantRevision === old.grantRevision
    && p.workspaceDir === old.workspaceDir && !p.requiresAuthorization;
}
async function assertIdle(tx: Tx, p: P.ProjectRecord) {
  const st = await tx.doc(KuloStateDoc);
  const active = Object.values(st.tickets).filter(t => t.envId === p.deviceId &&
    (t.projectId === p.id || t.directoryId === p.directoryId || t.workspaceDir === p.workspaceDir) &&
    (isTicketUnfinished(t) || t.cleanupPending || st.slots.holders.includes(t.id) || hasPendingWorkspaceApply(t)));
  if (active.length) throw new ProjectError(409, "checkpoint_busy", "请先停止该目录的任务，等待设备完成清理。", {
    activeTickets: active.map(t => t.id),
  });
}

// Only a matching durable intent can advance Hub state. If the reply was
// lost, list the Env's receipt instead of repeating a destructive operation.
async function acceptReceipt(d: Services, project: P.ProjectRecord, result: Result) {
  const changed = await d.harness.commit(async tx => {
    const doc = await tx.doc(KuloProjectsDoc), id = project.id;
    const p = doc.projects[id], intent = doc.checkpointRestores?.[id];
    if (!p || p.deletedAt != null || doc.bindings[id] || !sameGrant(p, project)) {
      error("checkpoint_scope_changed", "目录授权已变化，请重新核对目录。");
    }
    const previous = p.workspaceEpoch ?? 0;
    if (result.workspaceEpoch === previous) {
      if (intent?.workspaceEpoch === previous) delete doc.checkpointRestores![id];
      return false;
    }
    const event = result.restored;
    if (!event || !intent || intent.checkpointId !== event.checkpointId || intent.workspaceEpoch !== previous ||
        intent.directoryId !== p.directoryId || intent.grantRevision !== p.grantRevision || event.workspaceEpoch !== previous + 1) {
      error("checkpoint_receipt_invalid", "设备状态与已确认的回退不一致。");
    }
    p.workspaceEpoch = event.workspaceEpoch;
    p.workspaceRestored = {
      kind: "workspace_restored", checkpointId: event.checkpointId, workspaceEpoch: event.workspaceEpoch,
      changedFiles: event.changedFiles, previousVerificationInvalidated: true,
    };
    const state = await tx.doc(KuloStateDoc);
    for (const topic of Object.values(state.topics ?? {})) {
      if (topic.projectId === id || topic.collaboration?.directories?.some(ref => ref.projectId === id)) {
        await forgetMainBrainSession(tx, topic.conversationId);
      }
    }
    for (const t of Object.values(state.tickets)) {
      if (t.projectId !== id || !t.externalExecution) continue;
      delete t.externalExecution.sessionScope;
      delete t.externalExecution.sessionId;
    }
    await invalidateWorkspaceGoals(tx, id, event.workspaceEpoch);
    delete doc.checkpointRestores![id];
    return true;
  }, BG);
  if (changed) await syncContinuityHighwaterAfterCommit(d.harness, d.config?.stateDir);
}

async function list(d: Services, p: P.ProjectRecord) {
  const result = await request(d.envManager, p, { action: "checkpoint_list", ...scope(p) });
  if (!Array.isArray(result.checkpoints)) error("checkpoint_list_invalid", "无法读取设备上的检查点。");
  await acceptReceipt(d, p, result);
  return result;
}

export async function reconcileWorkspaceRestores(d: Services, deviceId: string) {
  const doc = await d.harness.snapshot(KuloProjectsDoc, BG);
  for (const id of Object.keys(doc?.checkpointRestores ?? {})) {
    if (doc?.projects[id]?.deviceId !== deviceId || doc.projects[id]?.deletedAt != null) continue;
    await serialize(d.harness, id, async () => {
      const p = await d.projects.ensureAuthorized(id, BG);
      if (p.deviceId === deviceId) await list(d, p);
    });
  }
}

export function workspaceCheckpoints(d: Services, projectId: string, command: Command): Promise<Result> {
  return serialize(d.harness, projectId, async () => {
    const p = await d.projects.ensureAuthorized(projectId, BG);
    if (command.action === "list") return list(d, p);
    const { checkpointId, throughId } = command;
    const key = scope(p);
    const preview = await request(d.envManager, p, { ...key, action: "checkpoint_preview", checkpointId, throughId });
    if (preview.code) return { ...preview, digest: undefined };
    if (!preview.digest || !digestPattern.test(preview.digest) || !Array.isArray(preview.changes) ||
        !Array.isArray(preview.conflicts) || preview.conflicts.length || key.workspaceEpoch !== preview.workspaceEpoch) {
      error("checkpoint_preview_invalid", "请重新获取检查点和差异。");
    }
    const digest = fingerprint(p, command, preview.digest);
    if (!preview.changes.some(change => change.action !== "skip")) return { ...preview, digest: undefined };
    if (command.action === "preview") return { ...preview, digest };
    if (command.confirmSaved !== true || command.expectedDigest !== digest) {
      error("checkpoint_preview_changed", "工作区或检查点已变化，请重新核对差异。");
    }
    await d.harness.commit(async tx => {
      const doc = await tx.doc(KuloProjectsDoc);
      const current = assertProjectBinding(doc, projectId);
      if (!sameGrant(current, p) || (current.workspaceEpoch ?? 0) !== key.workspaceEpoch ||
          doc.needsAuthorization[projectId] || doc.errors[projectId] || doc.checkpointRestores?.[projectId]) {
        error("checkpoint_scope_changed", "请刷新检查点后重试。");
      }
      await assertIdle(tx, p);
      doc.checkpointRestores ??= {};
      doc.checkpointRestores[projectId] = { ...key, checkpointId };
    }, BG);
    const result = await request(d.envManager, p, {
      ...key, action: "checkpoint_restore", checkpointId, throughId, expectedDigest: preview.digest,
    });
    if (!result.code && (result.workspaceEpoch !== key.workspaceEpoch + 1 || result.digest !== preview.digest ||
        result.restored?.checkpointId !== checkpointId || !result.undoId || !idPattern.test(result.undoId))) {
      error("checkpoint_receipt_invalid", "无法确认设备上的回退结果，请刷新检查点。");
    }
    await acceptReceipt(d, p, result);
    return { ...result, digest: undefined };
  });
}
