import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { num, str, type Properties } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import type { CreateProjectInput, ProjectView, TopicSummary } from "@kulo/protocol";
import { jsonToolResult, optBool, optStr, reqStr, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { ProjectError, type ProjectHistoryMatch, type ProjectPatch, type RemoveProjectResult } from "./projects.js";
import { isMainOrchestratorApi, settingsTopicId } from "./settings-doc.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

export interface ProjectController {
  listProjects(context: Context, includeDeleted?: boolean): Promise<ProjectView[]>;
  listProjectTopics(projectId: string | null | undefined, context: Context, includeDeleted?: boolean): Promise<TopicSummary[]>;
  createProject(input: CreateProjectInput, context: Context): Promise<ProjectView>;
  patchProject(id: string, patch: ProjectPatch, context: Context): Promise<ProjectView>;
  deleteProject(id: string, options: { stopTasks?: boolean }, context: Context): Promise<RemoveProjectResult>;
  restoreProject(id: string, context: Context): Promise<ProjectView>;
  moveProjectTopic(topicId: string, projectId: string | null, context: Context): Promise<TopicSummary>;
  renameProjectTopic(topicId: string, title: string, context: Context): Promise<TopicSummary>;
  restoreProjectTopic(topicId: string, context: Context): Promise<TopicSummary>;
  searchProjectHistory(projectId: string, query: string, context: Context): Promise<ProjectHistoryMatch[]>;
}

const DENIED = () => toolErrorResult("只有主脑可以管理项目和检索项目会话。");
async function activeTopic(api: ToolExecutionApi, ctx: Context) {
  const main = await isMainOrchestratorApi(api, ctx);
  if (!main.allowed) return { ok: false as const, topicId: undefined };
  const topicId = main.isSettings
    ? settingsTopicId(Number(api.conversationId)) : main.state?.conversationToTopic?.[String(api.conversationId)];
  const deleted = !main.isSettings && Boolean(topicId && main.state?.topics?.[topicId]?.deletedAt !== undefined);
  return { ok: !deleted, topicId: deleted ? undefined : topicId };
}
async function runProject(fn: () => Promise<unknown>, addTools?: string[]) {
  try { return jsonToolResult(await fn(), addTools?.length ? { control: { addTools } } : undefined); }
  catch (e) {
    if (!(e instanceof ProjectError)) throw e;
    return toolErrorResult({ error: e.message, code: e.code, details: e.details });
  }
}

export function createProjectToolsExtension(c: ProjectController) {
  function tool<P extends Properties>(
    name: string, replay: "safe" | "unsafe", description: string, props: P,
    exec: (args: any, ctx: Context, topicId?: string) => Promise<unknown>,
    opts?: { addTools?: readonly string[]; requireTopic?: boolean },
  ) {
    return defineTool({
      name, replay, deferred: true, description, parameters: toolObj(props),
      execute: async (args, api, ctx) => {
        const auth = await activeTopic(api, ctx);
        if (!auth.ok || (opts?.requireTopic && !auth.topicId)) return DENIED();
        const add = opts?.addTools ? await resolveDeferredAddTools(api, ctx, opts.addTools) : undefined;
        return runProject(() => exec(args, ctx, auth.topicId), add);
      },
    });
  }

  return defineExtension({
    name: "kulo-projects",
    tools: [
      tool(
        "kulo_projects", "safe",
        "List projects, bound devices, workspaces, and availability (`include_deleted=true` to find/restore deleted projects). 关键词：项目列表 查看项目 已归档项目 工作目录",
        { include_deleted: optBool() }, (a, ctx) => c.listProjects(ctx, a.include_deleted),
        { addTools: ["kulo_project_conversations", "kulo_project_history", "kulo_project_update", "kulo_project_create"] },
      ),
      tool(
        "kulo_project_conversations", "safe",
        "List conversations (`project_id`, `ordinary_only=true`, or omit both for all; pass `include_deleted=true` before restoring). 关键词：对话列表 话题列表 项目会话 查看已删会话",
        { project_id: optStr(), ordinary_only: optBool(), include_deleted: optBool() },
        (a, ctx) => {
          if (a.project_id && a.ordinary_only) {
            throw new ProjectError(400, "invalid_project", "project_id 与 ordinary_only 不能同时设置。");
          }
          return c.listProjectTopics(a.project_id ?? (a.ordinary_only ? null : undefined), ctx, a.include_deleted);
        },
      ),
      tool(
        "kulo_project_create", "safe",
        "Link or create a project directory on explicit user request (`device_id` and `workspace_dir` must be explicit; reuse `command_id` on retry). 关键词：新建项目 创建项目 关联目录 绑定工程",
        {
          command_id: reqStr(), name: reqStr(), device_id: reqStr(),
          workspace_dir: reqStr(), create_directory: optBool(),
        },
        (a, ctx) => c.createProject({
          commandId: a.command_id, name: a.name, deviceId: a.device_id,
          workspaceDir: a.workspace_dir, createDirectory: a.create_directory,
        }, ctx),
      ),
      tool(
        "kulo_project_update", "unsafe",
        "Update project name, notes, or explicitly requested device/workspace binding (settle unfinished tasks first). 关键词：修改项目 更新项目 备注 切换项目目录",
        {
          project_id: reqStr(), expected_revision: num(), name: optStr(),
          notes: optStr(), device_id: optStr(), workspace_dir: optStr(),
        },
        (a, ctx) => c.patchProject(a.project_id, {
          expectedRevision: a.expected_revision, name: a.name, notes: a.notes,
          deviceId: a.device_id, workspaceDir: a.workspace_dir,
        }, ctx),
      ),
      tool(
        "kulo_project_delete", "unsafe",
        "Soft-delete a project and its conversations while preserving disk files (`stop_tasks=true` after user agrees). 关键词：删除项目 移除项目 归档项目",
        { project_id: reqStr(), stop_tasks: optBool() },
        (a, ctx) => c.deleteProject(a.project_id, { stopTasks: a.stop_tasks }, ctx),
      ),
      tool(
        "kulo_project_restore", "unsafe",
        "Restore a soft-deleted project and conversations hidden with that deletion on explicit user request. 关键词：恢复项目 还原已删除项目",
        { project_id: reqStr() }, (a, ctx) => c.restoreProject(a.project_id, ctx),
      ),
      tool(
        "kulo_conversation_rename", "unsafe",
        "Rename the active conversation title on user request. 关键词：重命名对话 修改标题 话题改名 会话名称",
        { title: str({ minLength: 1, maxLength: 120 }) },
        async (a, ctx, topicId) => {
          const title = a.title.trim();
          if (!title) throw new ProjectError(400, "invalid_topic", "会话名称无效。");
          return c.renameProjectTopic(topicId!, title, ctx);
        }, { requireTopic: true },
      ),
      tool(
        "kulo_conversation_move", "unsafe",
        "Move a conversation (`topic_id`) to `project_id` or back to ungrouped topics when omitted (settle unfinished tasks first). 关键词：移动对话 归入项目 移出项目 整理话题",
        { topic_id: reqStr(), project_id: optStr() },
        (a, ctx) => c.moveProjectTopic(a.topic_id, a.project_id || null, ctx),
      ),
      tool(
        "kulo_conversation_restore", "unsafe",
        "Restore a soft-deleted conversation (`topic_id`) without restarting old tasks. 关键词：恢复对话 还原话题 找回已删会话",
        { topic_id: reqStr() }, (a, ctx) => c.restoreProjectTopic(a.topic_id, ctx),
      ),
      tool(
        "kulo_project_history", "safe",
        "Search user/assistant messages across other active conversations in `project_id` on demand. 关键词：项目历史检索 搜索项目聊天记录 跨话题查找",
        { project_id: reqStr(), query: reqStr() },
        (a, ctx) => c.searchProjectHistory(a.project_id, a.query, ctx),
      ),
    ],
  });
}
