import * as P from "@kulo/protocol";
import { own } from "./capability-helpers.js";
import { projectScope } from "./chat-project-scope.js";
import { KuloHttpError } from "./core/errors.js";
import { isRecord } from "./core/validation.js";
import type { KuloProjectsState } from "./projects.js";
import type { KuloDurableState } from "./state.js";

export function invalid(message = "请检查填写的内容。"): never {
  throw new KuloHttpError(400, "invalid_collaboration", message);
}

export function agentRefreshFailed(cause: unknown): never {
  throw new KuloHttpError(409, "agent_saved_refresh_failed",
    "Agent 已保存，但运行状态刷新失败。请重新打开设置核对，必要时重启中枢，无需再次授权。", {
      details: { saved: true }, cause,
    });
}

export function checkRevision(expected: unknown, current: number | undefined) {
  if (expected !== (current ?? 0) && !(current === undefined && expected === undefined)) {
    throw new KuloHttpError(409, "collaboration_changed", "内容已更改，请刷新后重试。");
  }
}

export function workspaceText(raw: unknown, max: number, redact: (s: string) => string, name = false) {
  if (typeof raw !== "string" || raw.length > max || raw.includes("\0")) invalid(`内容不能超过 ${max} 个字符。`);
  if (name && (!raw.trim() || /[\u0000-\u001f\u007f]/.test(raw))) invalid("请输入有效名称。");
  if (redact(raw) !== raw) invalid("请移除内容中的敏感凭据。");
  return name ? raw.trim() : raw;
}

export function workspaceAvatar(raw: unknown, previous?: string): string | undefined {
  if (raw === undefined) return previous;
  if (raw === null) return undefined;
  if (typeof raw !== "string" || !(P.KULO_AVATAR_PRESET_RE.test(raw) || P.KULO_AVATAR_UPLOAD_RE.test(raw))) {
    invalid("请选择内置头像或上传图片。");
  }
  return raw;
}

export function workspaceTopic(st: KuloDurableState, id: unknown) {
  const t = typeof id === "string" && own(st.topics, id);
  if (!t || t.deletedAt != null) throw new KuloHttpError(404, "topic_not_found", "会话不存在或已删除。");
  if (t.id === "root" || t.master || t.collaboration?.kind === "direct") invalid("请在 Agent 设置中编辑该会话。");
  if (t.archived) throw new KuloHttpError(409, "topic_archived", "请先还原话题。");
  return t;
}

export function workspaceMembers(raw: unknown, st: KuloDurableState, parent?: P.TopicSummary, previous?: P.TopicCollaboration) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32 || new Set(raw).size !== raw.length) {
    invalid("请选择 1 到 32 位不同的成员。");
  }
  const allowed = parent && (parent.collaboration?.members ?? ["kulo"]);
  return raw.map((id: unknown) => {
    if (typeof id !== "string" || (id !== "kulo" && !own(st.workspaceAgents, id))) invalid("成员不存在。");
    if (allowed && !allowed.includes(id)) invalid("事项成员必须是话题成员。");
    if (id === "orchestrator" && !previous?.members.includes(id)) invalid("内置计划管理服务不能作为新成员加入话题或事项。");
    return id;
  });
}

export function workspaceDirectories(raw: unknown, projects: Readonly<KuloProjectsState>): P.CollaborationDirectory[] {
  if (!Array.isArray(raw) || raw.length > 32) invalid("最多关联 32 个目录。");
  const seen = new Set<string>();
  return raw.map((ref: unknown) => {
    if (!isRecord(ref) || Object.keys(ref).some(k => k !== "projectId" && k !== "grantRevision")) invalid("目录授权无效。");
    const { projectId, grantRevision } = ref;
    if (typeof projectId !== "string" || !projectId || typeof grantRevision !== "number" || !Number.isSafeInteger(grantRevision)) {
      invalid("请先授权所选目录。");
    }
    if (seen.has(projectId)) invalid("该目录已关联。");
    seen.add(projectId);
    projectScope({ projectId }, projects);
    if (own(projects.projects, projectId)?.grantRevision !== grantRevision) {
      throw new KuloHttpError(409, "project_binding_changed", "目录授权已变更，请重新选择目录。");
    }
    return { projectId, grantRevision };
  });
}

export function childItems(st: KuloDurableState, parentId: string) {
  return Object.values(st.topics ?? {}).filter(t => t.deletedAt == null && t.collaboration?.parentId === parentId);
}
