import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OngoingTask } from "@kulo/protocol";
import { KuloApiError, rest } from "../../kulo-api-rest";
import { OngoingTaskRow } from "./ongoing-tasks-panel";
import { KuloTaskRail } from "./task-rail";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { applyPlanAction, displayTime, independentPlanCount, localDateTime, planAction, readOngoingTasks, taskActionDescription } from "./ongoing-tasks";

const next = Date.UTC(2030, 0, 2, 1);
const row: OngoingTask = {
  id: "checkin:news", sourceId: "news", version: "v1", source: "checkin", status: "running", title: "工作日新闻简报",
  enabled: true, archived: false, independent: true, topicId: "topic", nextRunAt: next, trigger: "工作日 09:00",
  timezone: "Asia/Shanghai", owner: "个人助理", authorization: ["允许的来源"], delivery: "任务详情", lastOutcome: "成功", lastResult: "已送达简报",
  actions: ["pause", "stop", "skip", "reschedule", "archive", "cancel"], rescheduleTime: true,
};
const html = (task: OngoingTask, expanded = true) => renderToStaticMarkup(
  <OngoingTaskRow row={task} expanded={expanded} busy={false} onToggle={() => {}} onChoose={() => {}} />,
);

describe("ongoing plans in the task rail", () => {
  const dom = createDomHarness();
  beforeAll(() => dom.setup());
  afterEach(async () => { vi.restoreAllMocks(); await dom.cleanup(); });
  afterAll(() => dom.teardown());

  it("loads ongoing plans only when requested and keeps the reminders pane mounted", async () => {
    const read = vi.spyOn(rest, "get").mockResolvedValue({ tasks: [row] });
    const rail = (tab: "alerts" | "ongoing", connected = true) => dom.mount(
      <KuloTaskRail tickets={[]} onProject={() => {}} ongoing={{}} tab={tab} connected={connected} />,
    );
    await rail("alerts");
    const alerts = dom.q('[role="tabpanel"]');
    expect(alerts.textContent).toContain("暂无后台任务");
    expect(read).not.toHaveBeenCalled();
    await rail("ongoing", false);
    expect(dom.document!.body.textContent).toContain("与中枢连接已断开");
    expect(read).not.toHaveBeenCalled();
    await rail("ongoing");
    expect(dom.q('[role="tab"][aria-selected="true"]').textContent).toBe("持续任务");
    expect(read).toHaveBeenCalledWith("/api/ongoing-tasks", expect.anything());
    expect(dom.document!.body.textContent).toContain(row.title);
    await rail("alerts");
    expect(dom.q('[role="tabpanel"]')).toBe(alerts);
    expect(dom.q('[role="tab"][aria-selected="true"]').textContent).toBe("提醒事项");
    expect(alerts.textContent).not.toContain(row.title);
  });
});

describe("ongoing plans", () => {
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
