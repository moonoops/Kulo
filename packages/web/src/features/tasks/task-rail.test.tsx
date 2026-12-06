import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ASSISTANT_FYI_TTL_MS, type AssistantItemView, type SubagentCardView, type TicketCardView, type TicketRecord } from "@kulo/protocol";
import { makeTicket } from "../../../test/helpers/fixtures";
import { KuloTaskProjection, TaskSubagents } from "../../kulo-tasks";
import { partitionAssistantItems, visibleAssistantItems } from "./assistant-rail-section";
import { TaskFailureActions } from "./quota-resume-popover";
import { archiveTicketsBatch, buildClearAllDescription, KuloTaskRail, TaskRailClearAllAction } from "./task-rail";

const card = makeTicket({
  id: "task-1",
  title: "主模型派发的任务标题",
  userSummary: "主模型给出的派单摘要",
  role: "developer",
  roleLabel: "开发智能体",
  status: "running",
  envId: "private-device-id",
  workspaceDir: "/project",
  originTopicId: "other-chat",
  createdAt: 1,
  updatedAt: 1,
  startedRunningAt: Date.now(),
  accumulatedRunningMs: 0,
  latestReport: { state: "progress", summary: "当前正在验证转写流程", at: 1 },
});

const findBtn = (html: string, label: string) =>
  (html.match(/<button\b[^>]*>/g) ?? []).find((m) => m.includes(`aria-label="${label}"`));

const makeAsst = (id: string, overrides: Partial<AssistantItemView> = {}): AssistantItemView => ({
  id,
  revision: 1,
  situationId: id,
  kind: "fyi",
  sourceApp: "com.electron.lark",
  sourceLabel: "飞书",
  envName: "MacBook",
  title: `提醒 ${id}`,
  summary: `摘要 ${id}`,
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 60_000,
  ...overrides,
});

describe("background task rail", () => {
  it("renders compact cards, done/pending-merge/recovering/failed tones, and omits unrecorded duration", () => {
    const html = renderToStaticMarkup(<KuloTaskRail tickets={[card]} onProject={() => {}} />);
    expect(html).toContain(card.title);
    expect(html).toContain("运行中");
    expect(html).toContain("不到 1 分钟");
    expect(html).toContain('data-tone="run"');
    for (const bad of [card.roleLabel, card.userSummary!, card.latestReport!.summary, "后台任务", "private-device-id", "other-chat", "kulo-task-enter"]) {
      expect(html).not.toContain(bad);
    }

    const extDone = renderToStaticMarkup(
      <KuloTaskRail
        completedTaskDisplayHours={null}
        tickets={[{ ...card, status: "ready", externalAgentKind: "claude-code", completedAt: 1 }]}
        onProject={() => {}}
      />,
    );
    expect(extDone).toContain("已完成");
    expect(extDone).toContain('data-tone="done"');

    const pending = renderToStaticMarkup(
      <KuloTaskRail
        completedTaskDisplayHours={1}
        tickets={[{ ...card, id: "staged-1", status: "ready", pendingWorkspaceApply: true, completedAt: 1 }]}
        onProject={() => {}}
        onIgnore={async () => {}}
      />,
    );
    expect(pending).toContain("待合入");
    expect(pending).toContain('data-tone="ask"');
    expect(pending).toContain('data-attention="true"');
    expect(pending).toContain(`aria-label="丢弃并关闭任务：${card.title}"`);

    const unrecorded = renderToStaticMarkup(
      <KuloTaskRail
        completedTaskDisplayHours={null}
        tickets={[{
          ...card,
          id: "u",
          status: "ready",
          startedRunningAt: undefined,
          accumulatedRunningMs: undefined,
          completedAt: 1,
        }]}
        onProject={() => {}}
      />,
    );
    expect(unrecorded).not.toContain("kulo-task-time");

    const recovering = renderToStaticMarkup(
      <KuloTaskRail
        tickets={[{
          ...card,
          status: "failed",
          recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 600_001 },
        }]}
        onProject={() => {}}
        onRetry={async () => {}}
        onIgnore={async () => {}}
      />,
    );
    expect(recovering).toContain("恢复中");
    expect(recovering).not.toContain("data-attention");
    expect(recovering).toContain('data-state="recovering"');
    expect(recovering).toContain(`aria-label="重试任务：${card.title}"`);
    for (const btn of recovering.match(/<button\b[\s\S]*?<\/button>/g) ?? []) expect(btn.match(/<button\b/g)).toHaveLength(1);
  });

  it("gates offline failure, archive, and clear-all actions on durable queue readiness and cleanupPending", () => {
    const failBtns = (connected: boolean, canQueueActions?: boolean, cleanupPending = false) =>
      renderToStaticMarkup(
        <TaskFailureActions
          ticket={{ id: "f1", title: "验证消息交付", cleanupPending }}
          connected={connected}
          canQueueActions={canQueueActions}
          onRetry={async () => {}}
          onIgnore={async () => {}}
        />,
      ).match(/<button\b[^>]*>/g) ?? [];
    expect(failBtns(false).every((b) => /\sdisabled(?:=|\s|>)/.test(b))).toBe(true);
    expect(failBtns(true).every((b) => !/\sdisabled(?:=|\s|>)/.test(b))).toBe(true);
    expect(failBtns(false, true).every((b) => !/\sdisabled(?:=|\s|>)/.test(b))).toBe(true);
    expect(failBtns(true, false).every((b) => /\sdisabled(?:=|\s|>)/.test(b))).toBe(true);
    const [retryBtn, ignoreBtn] = failBtns(false, true, true);
    expect(retryBtn).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(ignoreBtn).not.toMatch(/\sdisabled(?:=|\s|>)/);

    const ready = { ...card, status: "ready" as const, completedAt: 1 };
    const railOn = renderToStaticMarkup(
      <KuloTaskRail
        completedTaskDisplayHours={null}
        tickets={[ready]}
        connected={false}
        canQueueActions
        onProject={() => {}}
        onArchive={async () => {}}
      />,
    );
    const railOff = renderToStaticMarkup(
      <KuloTaskRail
        completedTaskDisplayHours={null}
        tickets={[ready]}
        connected={false}
        canQueueActions={false}
        onProject={() => {}}
        onArchive={async () => {}}
      />,
    );
    const railBusy = renderToStaticMarkup(
      <KuloTaskRail
        completedTaskDisplayHours={null}
        tickets={[ready]}
        connected
        canQueueActions
        clearingAll
        clearAllError="部分任务删除失败，请重试。"
        onProject={() => {}}
        onArchive={async () => {}}
      />,
    );
    expect(findBtn(railOn, `归档任务：${card.title}`)).not.toMatch(/\sdisabled(?:=|\s|>)/);
    expect(findBtn(railOff, `归档任务：${card.title}`)).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(findBtn(railBusy, `归档任务：${card.title}`)).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(railBusy).toContain('class="kulo-task-rail-error" role="alert">部分任务删除失败，请重试。</p>');

    const clearOn = renderToStaticMarkup(
      <TaskRailClearAllAction
        completedTaskDisplayHours={null}
        tickets={[ready]}
        canQueueActions
        onArchiveAll={async () => {}}
      />,
    );
    const clearOff = renderToStaticMarkup(
      <TaskRailClearAllAction
        completedTaskDisplayHours={null}
        tickets={[ready]}
        canQueueActions={false}
        onArchiveAll={async () => {}}
      />,
    );
    expect(clearOn).toContain("kulo-window-control");
    expect(findBtn(clearOn, "一键全删所有任务卡片")).not.toMatch(/\sdisabled(?:=|\s|>)/);
    expect(findBtn(clearOff, "一键全删所有任务卡片")).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(renderToStaticMarkup(<TaskRailClearAllAction tickets={[]} onArchiveAll={async () => {}} />)).toBe("");
    expect(renderToStaticMarkup(
      <TaskRailClearAllAction completedTaskDisplayHours={1} tickets={[ready]} onArchiveAll={async () => {}} />,
    )).toBe("");
  });

  it("formats clear-all descriptions (single & cross-topic) and batches archive with error propagation", async () => {
    const t = (zh: string) => zh;
    const summary = buildClearAllDescription([
      { ...card, id: "r1", status: "running" },
      { ...card, id: "m1", status: "ready", pendingWorkspaceApply: true },
      { ...card, id: "d1", status: "ready" },
    ], t);
    expect(summary).toContain("全部 3 张任务卡片");
    expect(summary).toContain("1 项进行中任务将被停止");
    expect(summary).toContain("1 项未合入改动将被丢弃");

    expect(buildClearAllDescription([
      { ...card, id: "a", originTopicId: "topic-a", status: "ready" },
      { ...card, id: "b", originTopicId: "topic-a", status: "ready" },
    ], t, "topic-a")).toBe("将删除右侧全部 2 张任务卡片。");
    expect(buildClearAllDescription([
      { ...card, id: "a", originTopicId: "topic-a", status: "running" },
      { ...card, id: "b", originTopicId: "topic-b", status: "ready" },
      { ...card, id: "c", originTopicId: undefined, status: "ready" },
    ], t, "topic-a")).toContain("含当前话题 1 张、其他话题 2 张");

    const seen: string[] = [];
    await archiveTicketsBatch(["a", "b", "a"], async (id) => {
      seen.push(id);
    }, "fallback");
    expect(seen).toEqual(["a", "b"]);
    await expect(archiveTicketsBatch(["ok", "bad"], async (id) => {
      if (id === "bad") throw new Error("network down");
    }, "fallback")).rejects.toThrow("network down");
  });

  it("pins assistant items above tasks, handles L2 draft/dispatched/unknown states, and folds overflow past 3", () => {
    const now = Date.now();
    const alert = makeAsst("asst-1", { kind: "alert", sourceApp: "com.apple.mail", sourceLabel: "邮件", envName: "MacBook Pro", title: "Q4 预算表待确认", primaryActionLabel: "展开讨论" });
    const combined = renderToStaticMarkup(<KuloTaskRail tickets={[card]} assistantItems={[alert]} onAssistantItemAction={async () => {}} onProject={() => {}} />);
    expect(combined).toContain('data-has-tasks="true"');
    expect(combined).toContain("邮件 · MacBook Pro");
    expect(combined.indexOf("kulo-assistant-rail-section")).toBeLessThan(combined.indexOf('class="kulo-task-list"'));
    expect(combined.slice(combined.indexOf('class="kulo-task-list"'))).not.toContain('data-assistant-item-id="asst-1"');

    const baseAction = {
      actionId: "a1",
      kind: "lark_send_reply" as const,
      label: "确认发送",
      targetLabel: "群聊",
      previewText: "会议改期通知",
      driverId: "lark-cli" as const,
      operation: "send_reply",
      params: { chatId: "oc_1", text: "会议改期通知" },
    };
    const renderDecision = (pendingAction: AssistantItemView["pendingAction"]) => renderToStaticMarkup(
      <KuloTaskRail
        tickets={[]}
        assistantItems={[{ ...alert, kind: "decision", primaryActionLabel: undefined, pendingAction }]}
        onAssistantItemAction={async () => {}}
        onProject={() => {}}
      />,
    );
    const draftHtml = renderDecision(baseAction);
    expect(draftHtml).toContain("会议改期通知");
    expect(draftHtml).toContain("确认发送");
    const dispHtml = renderDecision({ ...baseAction, executionState: "dispatched", dispatchedAt: now });
    expect(dispHtml).toContain("执行中…");
    expect(dispHtml).not.toContain(">确认发送<");
    const unkHtml = renderDecision({ ...baseAction, executionState: "unknown", lastError: "连接超时" });
    expect(unkHtml).toContain("连接超时");
    expect(unkHtml).toContain("已核对，收起");

    const items: AssistantItemView[] = [
      makeAsst("fyi-1", { updatedAt: now - 10_000 }),
      makeAsst("fyi-2", { updatedAt: now - 20_000 }),
      makeAsst("fyi-3", { updatedAt: now - 30_000 }),
      makeAsst("fyi-4", { updatedAt: now - 40_000 }),
      makeAsst("fyi-expired", { updatedAt: now - ASSISTANT_FYI_TTL_MS - 60_000 }),
      makeAsst("alert-1", { kind: "alert", updatedAt: now - 50_000 }),
      makeAsst("ha-alert", { kind: "alert", sourceApp: "home-assistant", sourceLabel: "智能家居", updatedAt: now - 60_000 }),
      makeAsst("dec-1", { kind: "decision", updatedAt: now - 70_000, pendingAction: baseAction }),
    ];
    const active = visibleAssistantItems(items, now);
    expect(active.map((i) => i.id)).toEqual(["dec-1", "ha-alert", "alert-1", "fyi-1", "fyi-2", "fyi-3", "fyi-4"]);
    expect(visibleAssistantItems(items, now, new Set(["fyi-expired"])).some((i) => i.id === "fyi-expired")).toBe(true);
    expect(visibleAssistantItems(items, now, new Set(), new Map([["fyi-1", 1]])).some((i) => i.id === "fyi-1")).toBe(false);
    const collapsed = partitionAssistantItems(active, false, new Set(["fyi-2"]));
    expect(collapsed.displayed.map((i) => i.id)).toEqual(["dec-1", "ha-alert", "alert-1"]);
    expect(collapsed.hiddenCount).toBe(4);
    expect(collapsed.dismissibleItems.map((i) => i.id)).toEqual(["ha-alert", "alert-1", "fyi-1", "fyi-3", "fyi-4"]);
    const fourDecs = [1, 2, 3, 4].map((n) => makeAsst(`dec-${n}`, { kind: "decision", updatedAt: now - n * 1_000 }));
    expect(partitionAssistantItems([...fourDecs, makeAsst("extra")], false).displayed.map((i) => i.id)).toEqual(["dec-1", "dec-2", "dec-3", "dec-4"]);

    const railHtml = renderToStaticMarkup(<KuloTaskRail tickets={[]} assistantItems={items} onAssistantItemAction={async () => {}} onProject={() => {}} />);
    expect(railHtml).toContain("还有 4 条提醒");
    expect(railHtml).toContain("全部知道了");
    const allExp = renderToStaticMarkup(<KuloTaskRail tickets={[]} assistantItems={[makeAsst("exp", { updatedAt: now - ASSISTANT_FYI_TTL_MS - 60_000 })]} onAssistantItemAction={async () => {}} onProject={() => {}} />);
    expect(allExp).toContain("暂无后台任务");
  });

  it("hides superseded failures, groups cross-topic cards without leaking raw topic IDs, and renders subagent observability", () => {
    const recovery = { state: "recovering" as const, attempts: 1, startedAt: 1, deadlineAt: 600_001, rootTicketId: "fail-1" };
    const supHtml = renderToStaticMarkup(<KuloTaskRail tickets={[
      { ...card, id: "fail-1", title: "首次尝试失败", status: "failed", originTopicId: "topic-a", recovery },
      { ...card, id: "rep-2", title: "替代方案执行中", status: "running", originTopicId: "topic-a", supersedes: ["fail-1"], recovery },
    ]} onProject={() => {}} />);
    expect(supHtml).not.toContain("首次尝试失败");
    expect(supHtml).toContain("替代方案执行中");
    expect(supHtml).not.toContain("恢复中");

    const titles = new Map([["root", "Kulo · 主会话"], ["topic-a", "当前话题标题"], ["topic-b", "项目规划"]]);
    const single = renderToStaticMarkup(<KuloTaskRail tickets={[{ ...card, id: "c1", title: "整理周报", originTopicId: "topic-a" }]} activeTopicId="topic-a" topicTitles={titles} onProject={() => {}} />);
    expect(single).not.toContain("kulo-task-group-header");
    const mixed = renderToStaticMarkup(<KuloTaskRail tickets={[
      { ...card, id: "c1", title: "整理周报", originTopicId: "topic-a" },
      { ...card, id: "o1", title: "核对账单", originTopicId: "topic-b" },
      { ...card, id: "o2", title: "未知来源", originTopicId: "secret-raw-topic-id" },
      { ...card, id: "r1", title: "主会话任务", originTopicId: undefined },
    ]} activeTopicId="topic-a" topicTitles={titles} onProject={() => {}} />);
    expect(mixed).toContain('data-group="current"');
    expect(mixed).toContain('data-group="other"');
    expect(mixed).toContain("项目规划");
    expect(mixed).toContain("Kulo · 主会话");
    expect(mixed).not.toContain("secret-raw-topic-id");
    expect(mixed).not.toContain("当前话题标题");

    expect(renderToStaticMarkup(<TaskSubagents subagents={[]} />)).toBe("");
    const subs: SubagentCardView[] = [
      { id: "S1", name: "hub-scout", role: "scout", roleLabel: "侦察员", readOnly: true, runs: 2, state: "running", lastSummary: "核查状态路径", updatedAt: 2 },
      { id: "S2", name: "edge-checker", role: "checker", roleLabel: "检验员", readOnly: true, runs: 1, state: "ready", lastSummary: "脱敏链路完好", updatedAt: 2 },
      { id: "S3", name: "patch-coder", role: "coder", roleLabel: "开发者", readOnly: false, runs: 1, state: "failed", lastSummary: "[TIMEOUT]", updatedAt: 2 },
    ];
    const detailTicket: TicketRecord = {
      id: "T1",
      commandId: "c1",
      title: "排查状态机",
      goal: "g",
      scope: "s",
      role: "architect",
      status: "running",
      envId: "local",
      workspaceDir: "/p",
      workerConversationId: 10,
      runEpoch: 1,
      createdAt: 1,
      updatedAt: 2,
    };
    const subDetail = renderToStaticMarkup(
      <KuloTaskProjection
        detail={{
          ticket: detailTicket,
          transcript: [],
          live: { busy: true, activeTools: [], queuedCount: 0 },
          subagents: subs,
        }}
        roleLabel="架构师"
        onRetry={async () => {}}
        onArchiveClose={async () => {}}
        onStop={() => {}}
        onDefer={() => {}}
        onAnswerBlocker={async () => {}}
      />,
    );
    expect(subDetail).toContain("协作队友");
    expect(subDetail).toContain("1 运行中");
    expect(subDetail).toContain("侦察员 · 只读 · ×2");
    expect(subDetail).toContain("开发者 · 可写");

    const railSub = renderToStaticMarkup(<KuloTaskRail tickets={[
      { ...card, id: "a", subagentSummary: { running: 2, total: 3, revision: 1 } },
      { ...card, id: "b", status: "ready", subagentSummary: { running: 0, total: 3, revision: 2 } },
    ]} onProject={() => {}} />);
    expect(railSub).toContain("2 队友运行中");
    expect(railSub).not.toContain("0 队友运行中");
  });
});
