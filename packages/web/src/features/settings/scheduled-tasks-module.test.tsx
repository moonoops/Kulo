import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { KuloSettingsView, TicketCardView, TopicSummary } from "@kulo/protocol";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import { KuloSettingsBoard } from "../../kulo-settings";
import { ArchivedConversationsModule } from "./archived-conversations-module";
import { ScheduledTasksModule } from "./scheduled-tasks-module";
import { SETTINGS_MODULES } from "./settings-helpers";

const actions = { canQueue: true, stop: async () => {}, delete: async () => {} };
const executeAt = Date.parse("2026-11-17T09:00:00+08:00");
const task = (id: string, patch: Partial<TicketCardView> = {}) => makeTicket({
  id, title: id, status: "waiting", waiting: { reason: "time", since: 1, until: executeAt },
  schedule: { executeAt, nextRunAt: executeAt }, ...patch,
});
const archivedTopic = (id: string, patch: Partial<TopicSummary> = {}) => makeTopic({ id, title: id, archived: true, ...patch });

describe("scheduled tasks and archived conversations settings", () => {
  it("lists active/completed/stopped schedules, enforces queue/connection gating, and distinguishes loading vs empty", () => {
    const html = renderToStaticMarkup(
      <ScheduledTasksModule
        loaded
        connected
        actions={actions}
        tickets={[
          task("待执行的晨报", { schedule: { executeAt, nextRunAt: executeAt, repeatEverySeconds: 86400 } }),
          task("已停止的巡检", { status: "stopped", waiting: undefined, schedule: { executeAt, nextRunAt: null } }),
          task("已完成的提醒", { status: "ready", waiting: undefined, schedule: { executeAt, nextRunAt: null } }),
          task("普通任务", { schedule: undefined }),
          task("已删除的计划", { schedule: { executeAt, nextRunAt: null, deletedAt: 2 } }),
        ]}
      />,
    );
    expect(html).toContain("每天");
    expect(html).toContain("已停止的巡检");
    expect(html).not.toContain("普通任务");
    expect(html).not.toContain("已删除的计划");
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons.find((b) => b.includes("停止「待执行的晨报」"))).not.toContain('disabled=""');
    expect(buttons.find((b) => b.includes("停止「已停止的巡检」"))).toContain('disabled=""');
    expect(buttons.find((b) => b.includes("删除「已停止的巡检」"))).not.toContain('disabled=""');
    expect(SETTINGS_MODULES.filter((m) => m.id === "schedules").map((m) => m.title)).toEqual(["定时任务"]);

    const offlineQueued = renderToStaticMarkup(<ScheduledTasksModule loaded connected={false} actions={actions} tickets={[task("离线巡检")]} />);
    expect(offlineQueued).toContain("与中枢连接已断开");
    expect((offlineQueued.match(/<button\b[^>]*>/g) ?? []).every((b) => !b.includes('disabled=""'))).toBe(true);

    const noQueue = renderToStaticMarkup(<ScheduledTasksModule loaded connected actions={{ ...actions, canQueue: false }} tickets={[task("只读巡检")]} />);
    expect((noQueue.match(/<button\b[^>]*>/g) ?? []).every((b) => b.includes('disabled=""'))).toBe(true);

    expect(renderToStaticMarkup(<ScheduledTasksModule connected loaded={false} tickets={[]} />)).toContain("加载中");
    expect(renderToStaticMarkup(<ScheduledTasksModule connected loaded tickets={[]} />)).toContain("暂无定时任务");

    const boardHtml = renderToStaticMarkup(
      <KuloSettingsBoard module="schedules" settings={{} as KuloSettingsView} envs={[]} tickets={[task("设置页的巡检")]} ticketsLoaded connected={false} scheduledTaskActions={actions} onSettingsUpdated={() => {}} />,
    );
    expect(boardHtml).toContain("设置页的巡检");
  });

  it("lists archived topics with independent restore actions, offline gating, and board load errors", () => {
    const html = renderToStaticMarkup(
      <ArchivedConversationsModule
        loaded
        connected
        topics={[
          archivedTopic("普通归档话题"),
          archivedTopic("项目归档话题", { projectId: "p1" }),
          archivedTopic("主对话归档 · 2026", { archivedFromRoot: true }),
          archivedTopic("活跃话题", { archived: false }),
          archivedTopic("已删除话题", { deletedAt: 3 }),
          archivedTopic("root", { title: "主会话" }),
          archivedTopic("其他主会话", { master: true }),
        ]}
        projects={[{ id: "p1", name: "照明项目" }]}
      />,
    );
    for (const text of ["普通归档话题", "项目归档话题", "照明项目", "主对话归档", "kulo-settings-table-scroll"]) expect(html).toContain(text);
    for (const text of ["活跃话题", "已删除话题", "主会话", "其他主会话"]) expect(html).not.toContain(text);
    expect(html.match(/<button\b[^>]*>/g)).toHaveLength(3);

    const offline = renderToStaticMarkup(<ArchivedConversationsModule loaded connected={false} topics={[archivedTopic("离线归档")]} projects={[]} />);
    expect(offline.match(/<button\b[^>]*>/)?.[0]).toContain('disabled=""');
    expect(renderToStaticMarkup(<ArchivedConversationsModule connected loaded={false} topics={[]} projects={[]} />)).toContain("加载中");
    expect(renderToStaticMarkup(<ArchivedConversationsModule connected loaded topics={[]} projects={[]} />)).toContain("暂无已归档会话");

    const errorBoard = renderToStaticMarkup(
      <KuloSettingsBoard module="archives" settings={{} as KuloSettingsView} envs={[]} topics={[]} projects={[]} topicsLoaded={false} snapshotError="存储异常" onSnapshotRefresh={() => {}} onSettingsUpdated={() => {}} />,
    );
    expect(errorBoard).toContain("存储异常");
    expect(errorBoard).toContain("重试");
  });
});
