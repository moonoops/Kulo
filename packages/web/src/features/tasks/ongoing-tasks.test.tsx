import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OngoingTask } from "@kulo/protocol";
import { KuloApiError, rest } from "../../kulo-api-rest";
import { makeTopic } from "../../../test/helpers/fixtures";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { applyPlanAction, displayTime, independentPlanCount, localDateTime, planAction, planTrigger, readOngoingTasks, taskActionDescription } from "./ongoing-tasks";

const next = Date.UTC(2030, 0, 2, 1);
let HomeCollections: typeof import("./home-collections").HomeCollections;
let OngoingTaskRow: typeof import("./ongoing-tasks-panel").OngoingTaskRow;
const row: OngoingTask = {
  id: "checkin:news", sourceId: "news", version: "v1", source: "checkin", status: "running", title: "工作日新闻简报",
  enabled: true, archived: false, independent: true, topicId: "topic", nextRunAt: next, trigger: "工作日 09:00",
  timezone: "Asia/Shanghai", owner: "个人助理", authorization: ["允许的来源"], delivery: "任务详情", lastOutcome: "成功", lastResult: "已送达简报",
  actions: ["pause", "stop", "skip", "reschedule", "archive", "cancel"], rescheduleTime: true,
};
const html = (task: OngoingTask, expanded = true) => renderToStaticMarkup(
  <OngoingTaskRow row={task} expanded={expanded} busy={false} onToggle={() => {}} onChoose={() => {}} />,
);

const dom = createDomHarness();
beforeAll(async () => {
  await dom.setup();
  ({ HomeCollections } = await import("./home-collections"));
  ({ OngoingTaskRow } = await import("./ongoing-tasks-panel"));
});
afterEach(async () => { vi.restoreAllMocks(); await dom.cleanup(); });
afterAll(() => dom.teardown());

describe("independent plans dialog", () => {
  const props = () => ({
    module: "appearance" as const, settings: null, envs: [], onSettingsUpdated: vi.fn(),
    independentCount: 0, onViewTasks: vi.fn(), onDeleteTopic: vi.fn(), onOpenTopic: vi.fn(), onClose: vi.fn(),
  });

  it("shows the quiet-hour warning and keeps an edited schedule after a quiet conflict", async () => {
    const warning = "当前预约落在智能免打扰时段，届时可能静默。";
    const conflict = "提醒时间处于绝不打扰时段，本次设置未生效。";
    const read = vi.spyOn(rest, "get").mockResolvedValue({ tasks: [{ ...row, quietWarning: warning }] });
    const write = vi.spyOn(rest, "post").mockRejectedValueOnce(new KuloApiError(409, conflict, "schedule_quiet_conflict"))
      .mockResolvedValueOnce({ tasks: [{ ...row, version: "v2", trigger: "工作日 10:00" }] });
    await dom.mount(<HomeCollections {...props()} connected collection="schedules" />);
    expect(document.body.textContent).toContain(warning);
    await dom.press(dom.q('li button[aria-expanded="false"]'));
    await dom.click("改整个计划");
    const label = "计划时间 · Asia/Shanghai";
    await dom.fill(label, "07:00");
    await dom.click("保存");
    expect(document.body.textContent).toContain(conflict);
    expect(dom.field(label).value).toBe("07:00");
    expect(read).toHaveBeenCalledOnce();
    await dom.fill(label, "10:00");
    await dom.click("保存");
    expect(write).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("工作日 10:00");
    expect(document.body.textContent).not.toContain(conflict);
  });

  it("loads plans only when requested and connected, independently of the chat sidebar", async () => {
    const read = vi.spyOn(rest, "get").mockResolvedValue({ tasks: [row] });
    const p = props();
    await dom.mount(<HomeCollections {...p} connected />);
    expect(read).not.toHaveBeenCalled();
    await dom.mount(<HomeCollections {...p} collection="schedules" connected={false} />);
    expect(dom.document!.body.textContent).toContain("与中枢连接已断开");
    expect(read).not.toHaveBeenCalled();
    await dom.mount(<HomeCollections {...p} collection="schedules" connected />);
    const dialog = dom.named("计划", '[role="dialog"]');
    expect(read).toHaveBeenCalledWith("/api/ongoing-tasks", expect.anything());
    expect(dialog.textContent).toContain(row.title);
    expect(dialog.textContent).not.toContain("提醒事项");
    await dom.click("已归档", "button", dialog);
    expect(dialog.textContent).toContain("暂无归档计划");
    await dom.click("返回计划", "button", dialog);
    expect(dialog.textContent).toContain(row.title);
    await dom.click("关闭", "button", dialog);
    expect(p.onClose).toHaveBeenCalledOnce();
  });

  it("opens details separately from the switch and only links to an accessible original chat", async () => {
    const p = props();
    const original = makeTopic({ id: "topic" });
    vi.spyOn(rest, "get").mockResolvedValue({ tasks: [row] });
    const write = vi.spyOn(rest, "post");
    const render = (topics: typeof original[]) => dom.mount(<HomeCollections {...p} connected collection="schedules" topicsLoaded topics={topics} />);
    await render([]);
    await dom.press(dom.q('li button[aria-expanded="false"]'));
    expect(document.body.textContent).toContain("已送达简报");
    expect(document.body.textContent).not.toContain("回到原会话");
    for (const patch of [{ deletedAt: 1 }, { archived: true }, { archivedFromRoot: true }, { projectId: "missing" }]) {
      await render([{ ...original, ...patch }]);
      expect(document.body.textContent).not.toContain("回到原会话");
    }
    await render([original]);
    await dom.click("回到原会话");
    expect(p.onClose).toHaveBeenCalledOnce();
    expect(p.onOpenTopic).toHaveBeenCalledExactlyOnceWith("topic");
    expect(write).not.toHaveBeenCalled();
  });

  it("asks before pausing and applies only the confirmed version, keeping the current run visible", async () => {
    const p = props();
    vi.spyOn(rest, "get").mockResolvedValue({ tasks: [row] });
    const write = vi.spyOn(rest, "post").mockResolvedValue({ tasks: [{ ...row, version: "v2", enabled: false, actions: ["stop"] }] });
    await dom.mount(<HomeCollections {...p} connected collection="schedules" />);
    await dom.toggleSwitch("暂停计划 · 工作日新闻简报");
    expect(write).not.toHaveBeenCalled();
    expect(dom.q('[role="alertdialog"]').textContent).toContain("单独停止");
    await dom.click("暂停计划");
    expect(write).toHaveBeenCalledExactlyOnceWith("/api/ongoing-tasks/action", { id: row.id, version: row.version, action: "pause" });
    expect(document.body.textContent).toContain("执行中，后续已暂停");
    expect(dom.q("input[role=switch]").hasAttribute("disabled")).toBe(true);
  });

  it("shows a retry after a read error, then offers the legacy schedules only for unsupported endpoints", async () => {
    const read = vi.spyOn(rest, "get").mockRejectedValueOnce(new KuloApiError(403, "无法读取计划"))
      .mockRejectedValueOnce(new KuloApiError(405, "old"));
    await dom.mount(<HomeCollections {...props()} connected collection="schedules" ticketsLoaded />);
    expect(document.body.textContent).toContain("无法读取计划");
    expect(document.body.textContent).not.toContain("暂无定时任务");
    await dom.click("刷新");
    expect(read).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("暂无定时任务");
  });
});

describe("ongoing plans", () => {
  it("uses readable exact intervals and keeps the detailed trigger intact", () => {
    const task = { ...row, source: "ticket" as const, trigger: "每 7200 秒" };
    expect(html(task, false)).toContain("每 2 小时");
    expect(html(task)).toContain("每 7200 秒");
    expect(planTrigger({ ...task, trigger: "每 90 秒" })).toBe("每 90 秒");
    expect(planTrigger({ ...task, trigger: "每 300 秒" })).toBe("每 5 分钟");
    expect(planTrigger({ ...row, trigger: "每 120 分钟" })).toBe("每 2 小时");
    expect(planTrigger({ ...task, source: "watch" })).toBe("每 7200 秒");
  });

  it("does not call a failed one-off run successful, or repeat the status in a summary", () => {
    const finished = { ...row, status: "completed" as const, trigger: "单次", enabled: false, actions: [] };
    const failed = html({ ...finished, lastOutcome: "执行失败" }, false);
    expect(failed).toContain("执行失败");
    expect(failed).not.toMatch(/已完成|恢复计划|下次 /);
    expect(html({ ...finished, lastOutcome: "已完成" }, false).match(/已完成/g)).toHaveLength(1);
  });

  it("shows private results and scope only in details, with the allowed actions for this source", () => {
    const collapsed = html(row, false);
    expect(collapsed).toContain("工作日新闻简报");
    expect(collapsed).toContain("成功");
    expect(collapsed).not.toContain("已送达简报");
    expect(collapsed).not.toContain("允许的来源");
    const detail = html(row);
    for (const s of ["已送达简报", "Asia/Shanghai", "个人助理", "允许的来源", "任务详情", "暂停计划", "停止本次", "跳过下次", "只改下一次", "改整个计划", "取消计划"]) {
      expect(detail).toContain(s);
    }
    const watch = html({ ...row, source: "watch", actions: [], lastOutcome: "尚未分析", trigger: "新消息", nextRunAt: undefined });
    expect(watch).toContain("新消息");
    expect(watch).toContain("尚未分析");
    expect(watch).toContain("disabled");
    expect(watch).not.toContain("取消计划");
    expect(watch).not.toContain("只改下一次");
    expect(watch).not.toContain("改整个计划");
  });

  it("separates local single-run overrides from plan-zone time changes and rejects forged actions", () => {
    const at = next + 3600_000;
    const input = { id: "checkin:news", version: "v1", action: "reschedule" };
    expect(planAction(row, "reschedule", localDateTime(at), next)).toEqual({ ...input, at });
    expect(planAction(row, "changeTime", "10:00", next)).toEqual({ ...input, time: "10:00" });
    expect(planAction({ ...row, rescheduleTime: false }, "changeTime", "10:00")).toBeUndefined();
    expect(planAction(row, "changeTime", "24:61")).toBeUndefined();
    expect(planAction(row, "reschedule", "2030-02-31T11:00", next)).toBeUndefined();
    expect(planAction(row, "reschedule", localDateTime(next), next)).toBeUndefined();
    expect(planAction(row, "reschedule", "invalid")).toBeUndefined();
    expect(planAction(row, "resume")).toBeUndefined();
    expect(planAction({ ...row, actions: [] }, "pause")).toBeUndefined();
    expect(planAction(row, "skip")).toEqual({ ...input, action: "skip" });
    expect(displayTime(next, "Asia/Shanghai")).toContain("09:00");
    expect(displayTime(next, "Invalid/Zone")).toContain("UTC");
  });

  it("distinguishes pause, stop, pending resume, cancellation and archiving a conversation", () => {
    const resumeAt = next + 86400000;
    expect(taskActionDescription({ ...row, resumeAt }, "resume")).toContain(displayTime(resumeAt, row.timezone));
    expect(taskActionDescription(row, "pause")).toContain("单独停止");
    expect(taskActionDescription(row, "stop")).toContain("保留下次安排");
    for (const part of ["本次执行", "后续安排", "保留历史"]) expect(taskActionDescription(row, "cancel")).toContain(part);
    expect(independentPlanCount([row, { ...row, archived: true }, { ...row, enabled: false }, { ...row, independent: false }, { ...row, topicId: "other" }], "topic")).toBe(2);
    expect(independentPlanCount("legacy", "topic")).toBe(0);
  });

  it("only falls back for unsupported endpoints and never retries a conflicting write", async () => {
    const read = vi.spyOn(rest, "get");
    const write = vi.spyOn(rest, "post");
    try {
      read.mockResolvedValueOnce({ tasks: [row] }).mockRejectedValueOnce(new KuloApiError(404, "old"))
        .mockRejectedValueOnce(new KuloApiError(403, "denied")).mockResolvedValueOnce({});
      expect(await readOngoingTasks()).toEqual([row]);
      expect(await readOngoingTasks()).toBe("legacy");
      await expect(readOngoingTasks()).rejects.toMatchObject({ status: 403 });
      await expect(readOngoingTasks()).rejects.toThrow("列表格式");
      const input = planAction(row, "pause")!;
      write.mockRejectedValueOnce(new KuloApiError(409, "stale"));
      await expect(applyPlanAction(input)).rejects.toMatchObject({ status: 409 });
      expect(write).toHaveBeenCalledExactlyOnceWith("/api/ongoing-tasks/action", { action: "pause", id: "checkin:news", version: "v1" });
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });
});
