import type { Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { hasValidProjectGrant, projectScopeKey } from "./main-brain-scope.js";
import { assertProjectBinding, KuloProjectsDoc, ProjectError, type KuloProjectsState } from "./projects.js";

// Grant identity survives a project rename. A move, rebind or revoke invalidates prepared input.
type ProjectTarget = Pick<P.TopicSummary, "projectId" | "targetDeviceId" | "collaboration">;
export function projectScope(t: ProjectTarget, projects?: Readonly<KuloProjectsState>, target?: string): string | null {
  const id = t.projectId;
  if (id == null) return null;
  const p = assertProjectBinding(projects, id);
  if (!P.matchesTopicDirectory(t, id, p.grantRevision)) {
    throw new ProjectError(409, "project_binding_changed", "原目录已移除或授权已变更，请在话题设置中核对关联目录。");
  }
  if (p.id !== id || p.requiresAuthorization || !hasValidProjectGrant(p) || projects?.needsAuthorization[id] || projects?.errors[id]
    || projects?.cleanup[`${p.deviceId}:${p.id}`]) {
    throw new ProjectError(409, "project_directory_unavailable", "关联目录不可用，请检查权限或重新关联。");
  }
  if ((t.targetDeviceId && t.targetDeviceId !== p.deviceId) || (target && target !== p.deviceId)) {
    throw new ProjectError(409, "project_topic_device_locked", "指定设备与目录所在设备不一致，请先确认执行设备。");
  }
  return projectScopeKey(p);
}

export async function chatProjectScope(tx: Tx, t: ProjectTarget, target?: string, expected?: string | null) {
  const key = t.projectId == null ? null : projectScope(t, await tx.doc(KuloProjectsDoc), target);
  if (expected !== undefined && expected !== key) throw new ProjectError(409, "project_binding_changed", "目录位置或授权已变更，请确认后重新发送。");
  return key;
}
