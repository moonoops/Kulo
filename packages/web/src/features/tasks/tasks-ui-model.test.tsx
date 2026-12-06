import { describe, expect, it } from "vitest";
import { ASSISTANT_FYI_TTL_MS, type AssistantItemView, type ExternalClientConnection, type SubagentCardView,
  type TicketCardView, type TicketRecord, } from "@kulo/protocol";
import { asyncNoop, makeProvider, makeProviderModel, makeTicket, makeTopic, noop} from "../../../test/helpers/fixtures";
import { expectContains, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import { KuloTaskProjection, TaskStatus, TaskSubagents } from "../../kulo-tasks";
import { partitionAssistantItems, visibleAssistantItems } from "./assistant-rail-section";
import { QuotaResumePopover, TaskFailureActions, TaskQuotaActions, buildSameEngineResumeOptions} from "./quota-resume-popover";
import { buildTopicTitleMap, composerDraftKey, expandClearAllTicketIds, groupVisibleTaskCards, isTaskUnfinished,
  isTicketQuotaPaused, isTicketRunHealthStuck, reconcileTaskRows, resolveTaskChatReturn, restoreComposerDraft,
  restoredChatScroll, taskDurationLabel, taskHasExpired, taskIsRecovering, taskNeedsAttention, taskRank, taskRunningMs,
  taskStatusLabel, taskSummary, taskTimeLabel, ticketWaitLabel, visibleTaskCards, } from "./task-model";
import { KuloTaskRail, TaskRailClearAllAction, archiveTicketsBatch, buildClearAllDescription } from "./task-rail";

describe("quota pause & run-health stuck UI", () => {
  const providers = [makeProvider({
      id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", supportsOAuth: false,
      models: [makeProviderModel({ id: "gpt-4o", name: "GPT-4o", vision: false, modalities: ["text"] }),
        makeProviderModel({ id: "gpt-4o-mini", name: "GPT-4o Mini", reasoning: false, vision: false, modalities: ["text"] }),
        makeProviderModel({ id: "dall-e-3", name: "DALL-E 3", reasoning: false, vision: false, modalities: ["text"] }),],
    }), makeProvider({
      id: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com/v1",
      models: [makeProviderModel({ id: "claude-opus-4", name: "Claude Opus 4" })], }), makeProvider({
      id: "local-ollama", name: "Ollama Local", builtin: false, authenticated: false,
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [makeProviderModel({ id: "qwen2.5-coder:32b", name: "Qwen 2.5 Coder 32B" })], }), makeProvider({
      id: "unconfigured", name: "Unconfigured", authenticated: false, baseUrl: "https://api.example.com/v1",
      models: [makeProviderModel({ id: "hidden-model", name: "Hidden" })], }),];
  const externalClients: Record<string, ExternalClientConnection> = { "codex:local": {
      id: "codex:local", kind: "codex", envId: "local", label: "Codex", updatedAt: 1,
      models: [{ id: "gpt-5-codex", name: "GPT-5 Codex" }, { id: "gpt-5-codex-mini", name: "GPT-5 Codex Mini" }], },
    "claude-code:local": { id: "claude-code:local", kind: "claude-code", envId: "local", label: "Claude Code",
      models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }], updatedAt: 1, },
  };
  const baseCard = makeTicket({ id: "T-0001", title: "实现额度暂停与恢复", role: "developer", roleLabel: "开发智能体", status: "waiting",
    waiting: { reason: "quota", since: 2, detail: "Monthly usage limit reached" },
    quotaPause: { kind: "provider_quota", provider: "openai", modelId: "gpt-4o", errorMessage: "Monthly usage limit reached", pausedAt: 2},
  });

  it("classifies quota pause as attention-required and filters same-engine/usage_cap/external options", () => {
    expect(ticketWaitLabel({ reason: "quota", since: 1 })).toBe("额度暂停");
    expect(taskStatusLabel(baseCard)).toBe("额度暂停");
    expect(isTicketQuotaPaused(baseCard)).toBe(true);
    expect(taskNeedsAttention(baseCard)).toBe(true);
    expect(taskRank(baseCard)).toBe(0);
    expect(ssr(<TaskStatus status="waiting" waiting={{ reason: "quota", since: 1 }} />)).toContain("额度暂停");

    const builtIn = buildSameEngineResumeOptions({
      ticket: baseCard, providers, externalClients, defaultProvider: "openai", defaultModel: "gpt-4o",
    });
    expect(builtIn.map((o) => `${o.provider}:${o.modelId}`))
      .toEqual(["openai:gpt-4o", "openai:gpt-4o-mini", "anthropic:claude-opus-4", "local-ollama:qwen2.5-coder:32b"]);
    expect(builtIn.find((o) => o.modelId === "gpt-4o")).toMatchObject({ exhausted: true, disabled: true });
    expect(builtIn.find((o) => o.modelId === "claude-opus-4")?.disabled).toBe(false);

    const capped = buildSameEngineResumeOptions({
      ticket: { ...baseCard, quotaPause: { ...baseCard.quotaPause!, kind: "usage_cap" } },
      providers, defaultProvider: "openai", defaultModel: "gpt-4o",
    });
    expect(capped.find((o) => o.modelId === "claude-opus-4")?.disabled).toBe(true);
    expect(capped.find((o) => o.modelId === "qwen2.5-coder:32b")?.disabled).toBe(false);

    const extOpts = buildSameEngineResumeOptions({ ticket: { ...baseCard, externalAgentKind: "codex",
        externalClientId: "codex:local", externalModelId: "gpt-5-codex",
        quotaPause: { kind: "external_quota", externalClientId: "codex:local", modelId: "gpt-5-codex", errorMessage: "Limit", pausedAt: 2},
      }, providers, externalClients,
    });
    expect(extOpts.map((o) => o.modelId)).toEqual(["gpt-5-codex", "gpt-5-codex-mini"]);
    expect(extOpts[0]).toMatchObject({ exhausted: true, disabled: true });
    expect(extOpts[1]?.disabled).toBe(false);
  });

  it("renders quota and run-health stuck controls on rail, detail, and standalone components", () => {
    const railQuota = ssr(<KuloTaskRail tickets={[baseCard]} providers={providers} externalClients={externalClients}
        defaultProvider="openai" defaultModel="gpt-4o" onProject={noop} onResumeOverride={asyncNoop} onStop={asyncNoop}
      />,);
    expectContains(railQuota, "额度暂停", 'data-attention="true"', "换模型继续", "重试", "停止");

    const stuckCard: TicketCardView = { ...baseCard, status: "running", waiting: undefined, quotaPause: undefined,
      runHealthStuck: { kind: "doom_loop", reason: "连续 5 轮重复", at: 3 }, };
    expect(isTicketRunHealthStuck(stuckCard)).toBe(true);
    expect(ssr(<KuloTaskRail tickets={[stuckCard]} providers={providers} onProject={noop} onResumeOverride={asyncNoop} />))
      .toContain("换更强模型继续");

    const stuckRec: TicketRecord = { id: "T-2", commandId: "c2", title: "停滞任务", goal: "g", scope: "s", role: "developer",
      status: "running", envId: "local", workspaceDir: "/p", workerConversationId: 5,
      runEpoch: 1, createdAt: 1, updatedAt: 3, runHealthStuck: { kind: "judge_stuck", reason: "模型陷入死循环", at: 3 }, };
    const detail = ssr(<KuloTaskProjection
        detail={{ ticket: stuckRec, transcript: [], live: { busy: false, activeTools: [], queuedCount: 0 } }}
        roleLabel="开发智能体" onAnswerBlocker={asyncNoop} onStop={noop} onRetry={asyncNoop} onResumeOverride={asyncNoop}
        providers={providers} onArchiveClose={asyncNoop} onDefer={noop} />,);
    expectContains(detail, "任务疑似停滞", "模型陷入死循环", "换更强模型继续");

    expect(ssr(<QuotaResumePopover ticket={baseCard} mode="quota" providers={providers} onResumeOverride={asyncNoop} />))
      .toContain("换模型继续");
    const actions = ssr(<TaskQuotaActions ticket={baseCard} providers={providers} onResumeOverride={asyncNoop} onStop={asyncNoop} />);
    expectContains(actions, "换模型继续", "重试", "停止");
  });
});

describe("task model & lifecycle", () => {
  const HOUR = 3_600_000;
  const tk = (id: string, changes: Partial<TicketCardView> = {}) =>
    makeTicket({ id, title: id, role: "developer", roleLabel: "开发智能体", workspaceDir: "/project", createdAt: 1, updatedAt: 1, ...changes});

  it("computes status labels, attention, recovery, ordering, expiration, and duration", () => {
    const native = tk("native", { status: "ready", externalAgentKind: "codex" });
    expect(taskStatusLabel(native)).toBe("已完成");
    expect(taskStatusLabel({ ...native, pendingWorkspaceApply: true })).toBe("待合入");
    expect(taskStatusLabel({ ...native, cleanupPending: true })).toBe("清理待确认");

    const rec = tk("rec", { status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 600_001 }});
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
    expect(taskHasExpired(tk("legacy", { status: "ready", latestReport: { state: "ready", summary: "ok", at: HOUR } }), 4 * HOUR, 3))
      .toBe(true);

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
      reconcileTaskRows(cards.map((t) => ({ ticket: t, present: true, enter: false })), [cards[0]!, cards[3]!], new Set())
        .map((r) => [r.ticket.id, r.present]),).toEqual([["a", true], ["b", false], ["c", false], ["d", true]]);
    const old = tk("old", { status: "ready" });
    expect(
      reconcileTaskRows([{ ticket: old, present: false, enter: false }], [tk("new"), { ...old, status: "running" }], new Set(["new"]))
        .map((r) => [r.ticket.id, r.present, r.enter]),).toEqual([["new", true, true], ["old", true, false]]);

    const recovery = { state: "recovering" as const, attempts: 1, startedAt: 1, deadlineAt: 600_001, rootTicketId: "A"};
    const a = tk("A", { status: "failed", originTopicId: "t1", projectId: "p1", createdAt: 1, recovery });
    const b = tk("B", { status: "failed", originTopicId: "t1", projectId: "p1", createdAt: 2, supersedes: ["A"], recovery });
    const c = tk("C", { status: "running", originTopicId: "t1", projectId: "p1", createdAt: 3, supersedes: ["B"], recovery });
    expect(visibleTaskCards([a, b, c], 10, 3).map((t) => t.id)).toEqual(["C"]);
    expect(visibleTaskCards([a, b, c], 10, 3, new Set(["A"])).map((t) => t.id)).toEqual(["C", "A"]);
    expect(visibleTaskCards([a, b, { ...c, status: "stopped" }], 10, 3).map((t) => t.id)).toEqual(["B", "C"]);
    expect(visibleTaskCards([a, tk("X", { originTopicId: "t2", projectId: "p1", supersedes: ["A"] })], 10, 3).map((t) => t.id))
      .toContain("A");

    const all = [tk("OLD", { status: "closed", originTopicId: "t1" }), a, b,
      { ...c, projectId: undefined, supersedes: ["B", "OLD", "OTHER"] },
      tk("OTHER", { status: "failed", originTopicId: "t2" }),];
    const sameScopeAll = [tk("OLD", { status: "closed", originTopicId: "t1" }), { ...a, projectId: undefined },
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
      expect(resolveTaskChatReturn({ topicId: "orig", top: 400, requested: false }, topicId, proj, settings))
        .toEqual({ captured: null, restore: null });
    }
    expect(restoredChatScroll(400, 2400, 800)).toEqual({ scrollTop: 400, nearBottom: false, showToBottom: true });
    expect(restoredChatScroll(1200, 900, 800)).toEqual({ scrollTop: 100, nearBottom: true, showToBottom: false });
    expect(restoredChatScroll(1200, 300, 800).scrollTop).toBe(0);
  });
});

describe("background task rail", () => {
  const card = makeTicket({
    id: "task-1", title: "主模型派发的任务标题", userSummary: "主模型给出的派单摘要",
    role: "developer", roleLabel: "开发智能体", status: "running",
    envId: "private-device-id", workspaceDir: "/project", originTopicId: "other-chat",
    createdAt: 1, updatedAt: 1, startedRunningAt: Date.now(), accumulatedRunningMs: 0,
    latestReport: { state: "progress", summary: "当前正在验证转写流程", at: 1 },
  });
  const findBtn = (html: string, label: string) => (html.match(/<button\b[^>]*>/g) ?? []).find((m) => m.includes(`aria-label="${label}"`));
  const makeAsst = (id: string, overrides: Partial<AssistantItemView> = {}): AssistantItemView => ({
    id, revision: 1, situationId: id, kind: "fyi", sourceApp: "com.electron.lark",
    sourceLabel: "飞书", envName: "MacBook", title: `提醒 ${id}`, summary: `摘要 ${id}`,
    createdAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000, ...overrides,
  });

  it("renders compact cards, done/pending-merge/recovering/failed tones, and omits unrecorded duration", () => {
    const html = ssr(<KuloTaskRail tickets={[card]} onProject={noop} />);
    expectContains(html, card.title, "运行中", "不到 1 分钟", 'data-tone="run"');
    for (const bad of [
      card.roleLabel, card.userSummary!, card.latestReport!.summary,
      "后台任务", "private-device-id", "other-chat", "kulo-task-enter",
    ]) expect(html).not.toContain(bad);

    const extDone = ssr(
      <KuloTaskRail
        completedTaskDisplayHours={null}
        tickets={[{ ...card, status: "ready", externalAgentKind: "claude-code", completedAt: 1 }]}
        onProject={noop}
      />,
    );
    expectContains(extDone, "已完成", 'data-tone="done"');

    const pending = ssr(
      <KuloTaskRail
        completedTaskDisplayHours={1}
        tickets={[{ ...card, id: "staged-1", status: "ready", pendingWorkspaceApply: true, completedAt: 1 }]}
        onProject={noop}
        onIgnore={asyncNoop}
      />,
    );
    expectContains(pending, "待合入", 'data-tone="ask"', 'data-attention="true"', `aria-label="丢弃并关闭任务：${card.title}"`);

    const unrecorded = ssr(
      <KuloTaskRail
        completedTaskDisplayHours={null}
        tickets={[{ ...card, id: "u", status: "ready", startedRunningAt: undefined, accumulatedRunningMs: undefined, completedAt: 1 }]}
        onProject={noop}
      />,
    );
    expect(unrecorded).not.toContain("kulo-task-time");

    const recovering = ssr(
      <KuloTaskRail
        tickets={[{ ...card, status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 600_001 }}]}
        onProject={noop}
        onRetry={asyncNoop}
        onIgnore={asyncNoop}
      />,
    );
    expectContains(recovering, "恢复中", 'data-state="recovering"', `aria-label="重试任务：${card.title}"`);
    expect(recovering).not.toContain("data-attention");
    for (const btn of recovering.match(/<button\b[\s\S]*?<\/button>/g) ?? []) expect(btn.match(/<button\b/g)).toHaveLength(1);
  });

  it("gates offline failure, archive, and clear-all actions on durable queue readiness and cleanupPending", () => {
    const failBtns = (connected: boolean, canQueueActions?: boolean, cleanupPending = false) =>
      ssr(
        <TaskFailureActions
          ticket={{ id: "f1", title: "验证消息交付", cleanupPending }}
          connected={connected}
          canQueueActions={canQueueActions}
          onRetry={asyncNoop}
          onIgnore={asyncNoop}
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
    const railOn = ssr(
      <KuloTaskRail completedTaskDisplayHours={null} tickets={[ready]} connected={false} canQueueActions onProject={noop} onArchive={asyncNoop} />,
    );
    const railOff = ssr(
      <KuloTaskRail completedTaskDisplayHours={null} tickets={[ready]} connected={false} canQueueActions={false} onProject={noop} onArchive={asyncNoop} />,
    );
    const railBusy = ssr(
      <KuloTaskRail
        completedTaskDisplayHours={null} tickets={[ready]} connected canQueueActions
        clearingAll clearAllError="部分任务删除失败，请重试。" onProject={noop} onArchive={asyncNoop}
      />,
    );
    expect(findBtn(railOn, `归档任务：${card.title}`)).not.toMatch(/\sdisabled(?:=|\s|>)/);
    expect(findBtn(railOff, `归档任务：${card.title}`)).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(findBtn(railBusy, `归档任务：${card.title}`)).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(railBusy).toContain('class="kulo-task-rail-error" role="alert">部分任务删除失败，请重试。</p>');

    const clearOn = ssr(<TaskRailClearAllAction completedTaskDisplayHours={null} tickets={[ready]} canQueueActions onArchiveAll={asyncNoop} />);
    const clearOff = ssr(<TaskRailClearAllAction completedTaskDisplayHours={null} tickets={[ready]} canQueueActions={false} onArchiveAll={asyncNoop} />);
    expect(clearOn).toContain("kulo-window-control");
    expect(findBtn(clearOn, "一键全删所有任务卡片")).not.toMatch(/\sdisabled(?:=|\s|>)/);
    expect(findBtn(clearOff, "一键全删所有任务卡片")).toMatch(/\sdisabled(?:=|\s|>)/);
    expect(ssr(<TaskRailClearAllAction tickets={[]} onArchiveAll={asyncNoop} />)).toBe("");
    expect(ssr(<TaskRailClearAllAction completedTaskDisplayHours={1} tickets={[ready]} onArchiveAll={asyncNoop} />)).toBe("");
  });

  it("formats clear-all descriptions (single & cross-topic) and batches archive with error propagation", async () => {
    const t = (zh: string) => zh;
    const summary = buildClearAllDescription([
      { ...card, id: "r1", status: "running" },
      { ...card, id: "m1", status: "ready", pendingWorkspaceApply: true },
      { ...card, id: "d1", status: "ready" },
    ], t);
    expectContains(summary, "全部 3 张任务卡片", "1 项进行中任务将被停止", "1 项未合入改动将被丢弃");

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
    const alert = makeAsst("asst-1", {
      kind: "alert", sourceApp: "com.apple.mail", sourceLabel: "邮件", envName: "MacBook Pro",
      title: "Q4 预算表待确认", primaryActionLabel: "展开讨论",
    });
    const combined = ssr(<KuloTaskRail tickets={[card]} assistantItems={[alert]} onAssistantItemAction={asyncNoop} onProject={noop} />);
    expectContains(combined, 'data-has-tasks="true"', "邮件 · MacBook Pro");
    expect(combined.indexOf("kulo-assistant-rail-section")).toBeLessThan(combined.indexOf('class="kulo-task-list"'));
    expect(combined.slice(combined.indexOf('class="kulo-task-list"'))).not.toContain('data-assistant-item-id="asst-1"');

    const baseAction = {
      actionId: "a1", kind: "lark_send_reply" as const, label: "确认发送", targetLabel: "群聊",
      previewText: "会议改期通知", driverId: "lark-cli" as const, operation: "send_reply",
      params: { chatId: "oc_1", text: "会议改期通知" },
    };
    const renderDecision = (pendingAction: AssistantItemView["pendingAction"]) =>
      ssr(
        <KuloTaskRail
          tickets={[]}
          assistantItems={[{ ...alert, kind: "decision", primaryActionLabel: undefined, pendingAction }]}
          onAssistantItemAction={asyncNoop}
          onProject={noop}
        />,
      );
    const draftHtml = renderDecision(baseAction);
    expectContains(draftHtml, "会议改期通知", "确认发送");
    const dispHtml = renderDecision({ ...baseAction, executionState: "dispatched", dispatchedAt: now });
    expect(dispHtml).toContain("执行中…");
    expect(dispHtml).not.toContain(">确认发送<");
    const unkHtml = renderDecision({ ...baseAction, executionState: "unknown", lastError: "连接超时" });
    expectContains(unkHtml, "连接超时", "已核对，收起");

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
    expect(partitionAssistantItems([...fourDecs, makeAsst("extra")], false).displayed.map((i) => i.id))
      .toEqual(["dec-1", "dec-2", "dec-3", "dec-4"]);

    const railHtml = ssr(<KuloTaskRail tickets={[]} assistantItems={items} onAssistantItemAction={asyncNoop} onProject={noop} />);
    expectContains(railHtml, "还有 4 条提醒", "全部知道了");
    const allExp = ssr(
      <KuloTaskRail
        tickets={[]}
        assistantItems={[makeAsst("exp", { updatedAt: now - ASSISTANT_FYI_TTL_MS - 60_000 })]}
        onAssistantItemAction={asyncNoop}
        onProject={noop}
      />,
    );
    expect(allExp).toContain("暂无后台任务");
  });

  it("hides superseded failures, groups cross-topic cards without leaking raw topic IDs, and renders subagent observability", () => {
    const recovery = { state: "recovering" as const, attempts: 1, startedAt: 1, deadlineAt: 600_001, rootTicketId: "fail-1" };
    const supHtml = ssr(
      <KuloTaskRail
        tickets={[
          { ...card, id: "fail-1", title: "首次尝试失败", status: "failed", originTopicId: "topic-a", recovery },
          { ...card, id: "rep-2", title: "替代方案执行中", status: "running", originTopicId: "topic-a", supersedes: ["fail-1"], recovery },
        ]}
        onProject={noop}
      />,
    );
    expect(supHtml).not.toContain("首次尝试失败");
    expect(supHtml).toContain("替代方案执行中");
    expect(supHtml).not.toContain("恢复中");

    const titles = new Map([["root", "Kulo · 主会话"], ["topic-a", "当前话题标题"], ["topic-b", "项目规划"]]);
    const single = ssr(
      <KuloTaskRail
        tickets={[{ ...card, id: "c1", title: "整理周报", originTopicId: "topic-a" }]}
        activeTopicId="topic-a"
        topicTitles={titles}
        onProject={noop}
      />,
    );
    expect(single).not.toContain("kulo-task-group-header");
    const mixed = ssr(
      <KuloTaskRail
        tickets={[
          { ...card, id: "c1", title: "整理周报", originTopicId: "topic-a" },
          { ...card, id: "o1", title: "核对账单", originTopicId: "topic-b" },
          { ...card, id: "o2", title: "未知来源", originTopicId: "secret-raw-topic-id" },
          { ...card, id: "r1", title: "主会话任务", originTopicId: undefined },
        ]}
        activeTopicId="topic-a"
        topicTitles={titles}
        onProject={noop}
      />,
    );
    expectContains(mixed, 'data-group="current"', 'data-group="other"', "项目规划", "Kulo · 主会话");
    expect(mixed).not.toContain("secret-raw-topic-id");
    expect(mixed).not.toContain("当前话题标题");

    expect(ssr(<TaskSubagents subagents={[]} />)).toBe("");
    const subs: SubagentCardView[] = [
      { id: "S1", name: "hub-scout", role: "scout", roleLabel: "侦察员", readOnly: true, runs: 2, state: "running", lastSummary: "核查状态路径", updatedAt: 2 },
      { id: "S2", name: "edge-checker", role: "checker", roleLabel: "检验员", readOnly: true, runs: 1, state: "ready", lastSummary: "脱敏链路完好", updatedAt: 2 },
      { id: "S3", name: "patch-coder", role: "coder", roleLabel: "开发者", readOnly: false, runs: 1, state: "failed", lastSummary: "[TIMEOUT]", updatedAt: 2 },
    ];
    const detailTicket: TicketRecord = {
      id: "T1", commandId: "c1", title: "排查状态机", goal: "g", scope: "s", role: "architect",
      status: "running", envId: "local", workspaceDir: "/p", workerConversationId: 10,
      runEpoch: 1, createdAt: 1, updatedAt: 2,
    };
    const subDetail = ssr(
      <KuloTaskProjection
        detail={{ ticket: detailTicket, transcript: [], live: { busy: true, activeTools: [], queuedCount: 0 }, subagents: subs }}
        roleLabel="架构师"
        onRetry={asyncNoop}
        onArchiveClose={asyncNoop}
        onStop={noop}
        onDefer={noop}
        onAnswerBlocker={asyncNoop}
      />,
    );
    expectContains(subDetail, "协作队友", "1 运行中", "侦察员 · 只读 · ×2", "开发者 · 可写");

    const railSub = ssr(
      <KuloTaskRail
        tickets={[
          { ...card, id: "a", subagentSummary: { running: 2, total: 3, revision: 1 } },
          { ...card, id: "b", status: "ready", subagentSummary: { running: 0, total: 3, revision: 2 } },
        ]}
        onProject={noop}
      />,
    );
    expect(railSub).toContain("2 队友运行中");
    expect(railSub).not.toContain("0 队友运行中");
  });
});
