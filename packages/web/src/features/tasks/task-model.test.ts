import { describe, expect, it } from "vitest";
import type { TicketCardView } from "@kulo/protocol";
import { makeTicket, makeTopic } from "../../../test/helpers/fixtures";
import {
  buildTopicTitleMap, expandClearAllTicketIds, groupVisibleTaskCards, isTaskUnfinished, reconcileTaskRows,
  taskDurationLabel, taskHasExpired, taskIsRecovering, taskNeedsAttention, taskRunningMs, taskStatusLabel,
  taskSummary, taskTimeLabel, visibleTaskCards,
} from "./task-model";
import { composerDraftKey, resolveTaskChatReturn, restoreComposerDraft, restoredChatScroll } from "./task-model";

const HOUR = 3_600_000;
const tk = (id: string, changes: Partial<TicketCardView> = {}) =>
  makeTicket({ id, title: id, role: "developer", roleLabel: "开发智能体", workspaceDir: "/project", createdAt: 1, updatedAt: 1, ...changes });

describe("task model & lifecycle", () => {
  it("computes status labels, attention, recovery, ordering, expiration, and duration", () => {
    const native = tk("native", { status: "ready", externalAgentKind: "codex" });
    expect(taskStatusLabel(native)).toBe("已完成");
    expect(taskStatusLabel({ ...native, pendingWorkspaceApply: true })).toBe("待合入");
    expect(taskStatusLabel({ ...native, cleanupPending: true })).toBe("清理待确认");

    const rec = tk("rec", { status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 600_001 } });
    expect(taskIsRecovering(rec)).toBe(true);
    expect(taskNeedsAttention(rec)).toBe(false);
    expect(taskStatusLabel(rec)).toBe("恢复中");
    const exh = { ...rec, id: "exh", recovery: { ...rec.recovery!, state: "exhausted" as const } };
    expect(taskNeedsAttention(exh)).toBe(true);
    expect(taskStatusLabel(exh)).toBe("需处理");
    expect(visibleTaskCards([rec, exh], 1, 3).map((t) => t.id)).toEqual(["exh", "rec"]);

    const ready = tk("ready", { status: "ready", completedAt: HOUR, updatedAt: 20 * HOUR });
    expect(taskHasExpired(ready, 4 * HOUR, 3)).toBe(true);
    expect(taskHasExpired(ready, 40 * HOUR, null)).toBe(false);
    expect(taskHasExpired({ ...ready, pendingWorkspaceApply: true }, 40 * HOUR, 3)).toBe(false);
    expect(visibleTaskCards([ready], 4 * HOUR, 3, new Set(["ready"]))).toHaveLength(1);
    expect(visibleTaskCards([tk("closed", { status: "closed" })], 1, null, new Set(["closed"]))).toEqual([]);
    expect(taskHasExpired(tk("legacy", { status: "ready", latestReport: { state: "ready", summary: "ok", at: HOUR } }), 4 * HOUR, 3)).toBe(true);

    const active = tk("a", { accumulatedRunningMs: 120_000, startedRunningAt: 600_000 });
    expect(taskRunningMs(active, 780_000)).toBe(300_000);
    expect(taskTimeLabel(active, 780_000)).toBe("已运行 5 分钟");
    expect(taskDurationLabel({ ...active, status: "waiting", waiting: { reason: "env", since: 720_000 } }, 780_000)).toBe("1 分钟");
    expect(taskTimeLabel({ ...active, status: "queued", queuedAt: 720_000 }, 780_000)).toBe("已排队 1 分钟");
    expect(taskTimeLabel(tk("u", { status: "ready" }), 780_000)).toBe("用时未记录");
    expect(taskSummary(tk("s", { userSummary: "派单说明" }))).toBe("派单说明");
    expect(taskSummary(tk("s2"))).toBe("s2");

    for (const s of ["queued", "running", "pausing", "waiting", "blocked"] as const) {
      expect(isTaskUnfinished(tk(s, { status: s }))).toBe(true);
    }
    for (const s of ["ready", "failed", "stopped", "closed"] as const) {
      expect(isTaskUnfinished(tk(s, { status: s }))).toBe(false);
    }
  });

  it("reconciles outgoing rows, deduplicates same-scope recovery chains, and groups topics", () => {
    const cards = ["a", "b", "c", "d"].map((id) => tk(id));
    expect(
      reconcileTaskRows(
        cards.map((t) => ({ ticket: t, present: true, enter: false })),
        [cards[0]!, cards[3]!],
        new Set(),
      ).map((r) => [r.ticket.id, r.present]),
    ).toEqual([["a", true], ["b", false], ["c", false], ["d", true]]);
    const old = tk("old", { status: "ready" });
    expect(
      reconcileTaskRows(
        [{ ticket: old, present: false, enter: false }],
        [tk("new"), { ...old, status: "running" }],
        new Set(["new"]),
      ).map((r) => [r.ticket.id, r.present, r.enter]),
    ).toEqual([["new", true, true], ["old", true, false]]);

    const recovery = {
      state: "recovering" as const,
      attempts: 1,
      startedAt: 1,
      deadlineAt: 600_001,
      rootTicketId: "A",
    };
    const a = tk("A", { status: "failed", originTopicId: "t1", projectId: "p1", createdAt: 1, recovery });
    const b = tk("B", { status: "failed", originTopicId: "t1", projectId: "p1", createdAt: 2, supersedes: ["A"], recovery });
    const c = tk("C", { status: "running", originTopicId: "t1", projectId: "p1", createdAt: 3, supersedes: ["B"], recovery });
    expect(visibleTaskCards([a, b, c], 10, 3).map((t) => t.id)).toEqual(["C"]);
    expect(visibleTaskCards([a, b, c], 10, 3, new Set(["A"])).map((t) => t.id)).toEqual(["C", "A"]);
    expect(visibleTaskCards([a, b, { ...c, status: "stopped" }], 10, 3).map((t) => t.id)).toEqual(["B", "C"]);
    expect(
      visibleTaskCards([a, tk("X", { originTopicId: "t2", projectId: "p1", supersedes: ["A"] })], 10, 3)
        .map((t) => t.id),
    ).toContain("A");

    const all = [
      tk("OLD", { status: "closed", originTopicId: "t1" }),
      a,
      b,
      { ...c, projectId: undefined, supersedes: ["B", "OLD", "OTHER"] },
      tk("OTHER", { status: "failed", originTopicId: "t2" }),
    ];
    const sameScopeAll = [
      tk("OLD", { status: "closed", originTopicId: "t1" }),
      { ...a, projectId: undefined },
      { ...b, projectId: undefined },
      all[3]!,
      all[4]!,
    ];
    const vis = visibleTaskCards(sameScopeAll, 10, 3);
    expect(expandClearAllTicketIds(sameScopeAll, vis)).toEqual(["OTHER", "C", "B", "A"]);

    const grouped = groupVisibleTaskCards(
      visibleTaskCards([
        tk("r1", { originTopicId: undefined, status: "failed" }),
        tk("o1", { originTopicId: "t2", createdAt: 3 }),
        tk("r2", { originTopicId: "root", createdAt: 2 }),
      ], 10, null),
      "root",
    );
    expect(grouped.current.map((t) => t.id)).toEqual(["r1", "r2"]);
    expect(grouped.other.map((t) => t.id)).toEqual(["o1"]);

    const titles = buildTopicTitleMap([
      makeTopic({ id: "root", master: true, title: "默认" }),
      makeTopic({ id: "t1", title: "财报" }),
      makeTopic({ id: "del", title: "删", deletedAt: 5 }),
    ], "Kulo · 主会话");
    expect(titles?.get("root")).toBe("Kulo · 主会话");
    expect(titles?.get("t1")).toBe("财报");
    expect(titles?.get("del")).toBeUndefined();
  });

  it("isolates composer drafts and resolves explicit Back scroll restoration", () => {
    const chat = composerDraftKey("c1");
    const task = composerDraftKey("c1", "t1");
    expect(composerDraftKey("c2", "t1")).toBe(task);
    const drafts = { [chat]: "原草稿", [task]: "补充" };
    const restored = restoreComposerDraft(drafts, task, "未接收");
    expect(restored[task]).toBe("未接收\n补充");
    expect(drafts[task]).toBe("补充");

    const opened = resolveTaskChatReturn({ topicId: "orig", top: 400, requested: false }, "orig", true, false);
    expect(opened.restore).toBeNull();
    const back = resolveTaskChatReturn({ ...opened.captured!, requested: true }, "orig", false, false);
    expect(back.restore?.top).toBe(400);
    expect(back.captured).toBeNull();

    for (const [topicId, proj, settings] of [["other", false, false], ["orig", false, true], ["orig", false, false]] as const) {
      expect(resolveTaskChatReturn({ topicId: "orig", top: 400, requested: false }, topicId, proj, settings)).toEqual({ captured: null, restore: null });
    }
    expect(restoredChatScroll(400, 2400, 800)).toEqual({ scrollTop: 400, nearBottom: false, showToBottom: true });
    expect(restoredChatScroll(1200, 900, 800)).toEqual({ scrollTop: 100, nearBottom: true, showToBottom: false });
    expect(restoredChatScroll(1200, 300, 800).scrollTop).toBe(0);
  });
});
