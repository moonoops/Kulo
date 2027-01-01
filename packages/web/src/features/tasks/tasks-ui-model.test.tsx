import { describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { asyncNoop, eq, is, len, makeProvider, makeProviderModel, makeTicket, mo, noop } from "../../../test/helpers/fixtures";
import { btn, has, ssr } from "../../../test/helpers/ssr-harness";
import { KuloTaskProjection, KuloTaskReview, TaskStatus, TaskSubagents } from "../../kulo-tasks";
import { buildAssistantConfirmationReview, visibleAssistantItems } from "./assistant-rail-section";
import { QuotaResumePopover, TaskFailureActions, TaskQuotaActions, buildSameEngineResumeOptions } from "./quota-resume-popover";
import * as tm from "./task-model";
import { HandoffStage, StagedReview } from "./staged-review";
import { ConversationTaskMessage, TaskDispatchCard } from "./task-rail";
import { AssistantChatMessages } from "./assistant-chat-messages";
import { conversationTickets } from "./use-conversation-updates";

const recOf = (
  id: string, title: string, role: string, workerConversationId: number, extra: Partial<P.TicketRecord> = {},
): P.TicketRecord => ({
  id, commandId: id.toLowerCase(), title, goal: "g", scope: "s", role, status: "running",
  envId: "local", workspaceDir: "/p", workerConversationId, runEpoch: 1, createdAt: 1, updatedAt: 2, ...extra,
});
const projOf = (
  ticket: P.TicketRecord, roleLabel: string,
  extra: Partial<Parameters<typeof KuloTaskProjection>[0]> = {}, subagents?: P.SubagentCardView[], busy = false,
) =>
  ssr(
    <KuloTaskProjection
      detail={{ ticket, transcript: [], live: { busy, activeTools: [], queuedCount: 0 }, subagents }}
      roleLabel={roleLabel} onAnswerBlocker={asyncNoop} onStop={noop} onRetry={asyncNoop}
      onResumeOverride={asyncNoop} onArchiveClose={asyncNoop} onDefer={noop} {...extra} />,
  );

describe("delegation progress and plain-text previews", () => {
  it("keeps identifiers in Markdown and hides link destinations", () => {
    expect(P.previewText("## **进展**\n- [x] 已改 [项目](https://example.org/path_(x)) 的 _名称_ 和 \x60tool_run_id\x60"))
      .toBe("进展 已改 项目 的 名称 和 tool_run_id");
    expect(P.previewText("| 文件 | 状态 |\n| --- | --- |\n| a_b_c | **待应用** |")).toBe("文件 · 状态 a_b_c · 待应用");
  });
  it("distinguishes reports from approval and blocks steering during reconciliation", () => {
    const handoff: P.TicketHandoffView = { stage: "verifying", actions: ["inspect"], runEpoch: 1,
      reworkCount: 0, confirmedModelId: "Astra", owner: "Neon", evidence: "reported" };
    const ticket = { ...recOf("t", "t", "worker", 1, { handoff }), roleLabel: "执行" };
    expect(tm.taskComposerState(ticket)).toMatchObject({ isSendDisabled: true, placeholder: "正在核实上次执行" });
    handoff.stage = "running";
    handoff.actions.push("steer");
    expect(tm.taskComposerState(ticket).placeholder).toContain("追加要求");
    expect(tm.handoffLabel(handoff)).toContain("Astra");
    handoff.stage = "reviewing";
    const review = ssr(<HandoffStage ticket={ticket} deviceName="本机" />);
    expect(review).toContain("Neon 正在验收");
    expect(review).toContain("执行者已报告，待复核");
    handoff.stage = "staged";
    handoff.actions = ["diff", "apply"];
    expect(tm.taskComposerState(ticket).isSendDisabled).toBe(true);
    handoff.actions.push("steer");
    expect(tm.taskComposerState(ticket).isSendDisabled).toBeFalsy();
    expect(tm.taskComposerState(ticket).placeholder).toContain("追加要求");
    const changes = ssr(<StagedReview ticket={ticket} device="本机" blocked={false} />);
    expect(changes).toContain("查看差异");
    expect(changes).not.toContain("应用到原目录");
    handoff.stagedDraft = true;
    expect(ssr(<HandoffStage ticket={ticket} />)).toContain("已拒绝，草稿已保留");
    expect(ssr(<StagedReview ticket={ticket} device="本机" blocked={false} />)).toContain("查看差异");
  });
  it("shows the exact device and directory and requires confirmation before writing staged changes", async () => {
    const dom = createDomHarness();
    await dom.setup();
    try {
      const ticket = recOf("T-8", "核对", "worker", 1, { projectId: "private-id", workspaceDir: "/reports/2026" });
      const requests = dom.mockHttp({
        "POST /api/tickets/T-8/staged-diff": {
          digest: "reviewed", hasChanges: true, added: [], modified: ["budget.txt"], deleted: [], conflictFiles: [],
        },
        "POST /api/tickets/T-8/staged-apply": { cleanedUp: true },
      });
      await dom.mount(<StagedReview ticket={ticket} device="工作站" blocked={false} />);
      await dom.click("查看差异");
      await dom.click("应用到原目录");
      const dialog = dom.q('[role="alertdialog"]');
      expect(dialog.textContent).toContain("工作站 · /reports/2026");
      expect(dialog.textContent).not.toMatch(/项目|private-id/);
      expect(requests).toHaveLength(1);
      await dom.click("确认应用", "button", dialog);
      expect(requests[1]?.body).toEqual({ expectedRunEpoch: ticket.runEpoch, expectedDigest: "reviewed", confirm: true });
      expect(document.body.textContent).toContain("已应用到原目录");
    } finally {
      await dom.cleanup();
      dom.teardown();
    }
  });
  it("only offers follow-ups that a worker can receive", () => {
    const handoff: P.TicketHandoffView = { stage: "running", actions: ["inspect", "stop"], runEpoch: 1,
      reworkCount: 0, evidence: "unverified" };
    const ticket = { ...recOf("t", "t", "worker", 1, { handoff, status: "running" }), roleLabel: "执行" };
    expect(tm.taskComposerState(ticket).isSendDisabled).toBe(true);
    handoff.stage = "needs_input";
    expect(tm.handoffLabel(handoff)).toBe("待核查");
    const paused = recOf("t", "t", "worker", 1, { handoff, status: "waiting", waiting: { reason: "user", since: 1, detail: "先核查已有结果" } });
    const summary = projOf(paused, "执行");
    expect(summary).toContain("先核查已有结果");
    expect(summary).not.toContain("回答待确认问题");
    handoff.actions.push("answer");
    expect(projOf(paused, "执行")).toContain("回答待确认问题");
    expect(tm.handoffLabel(handoff)).toBe("需要补充信息");
    expect(tm.taskComposerState(ticket).isSendDisabled).toBeFalsy();
    handoff.stage = "failed";
    handoff.actions = ["inspect"];
    const failure = ssr(<TaskFailureActions ticket={ticket} onRetry={asyncNoop} onIgnore={asyncNoop} />);
    expect(failure).toContain("忽略");
    expect(failure).not.toContain("重试任务");
    handoff.stage = "stopped";
    expect(tm.taskComposerState(ticket).isSendDisabled).toBeFalsy();
  });
});

describe("quota pause & run-health stuck UI", () => {
  const mp = (
    id: string, models: [string, string, Partial<P.ProviderModelItem>?][], o: Partial<P.ProviderCatalogItem> = {},
  ) =>
    makeProvider({
      id, name: id, baseUrl: `https://api.${id}.test/v1`,
      models: models.map(([mid, name, m]) => makeProviderModel({ id: mid, name, ...m })), ...o,
    });
  const txtMod: Partial<P.ProviderModelItem> = { vision: false, modalities: ["text"] };
  const providers = [
    mp("openai", [
      ["gpt-4o", "GPT-4o", txtMod], ["gpt-4o-mini", "GPT-4o Mini", { reasoning: false, ...txtMod }],
      ["dall-e-3", "DALL-E 3", { reasoning: false, ...txtMod }],
    ], { supportsOAuth: false }),
    mp("anthropic", [["claude-opus-4", "Claude Opus 4"]]),
    mp("local-ollama", [["qwen2.5-coder:32b", "Qwen 2.5 Coder 32B"]], {
      builtin: false, authenticated: false, baseUrl: "http://127.0.0.1:11434/v1",
    }),
    mp("unconfigured", [["hidden-model", "Hidden"]], { authenticated: false }),
  ];
  const externalClients: Record<string, P.ExternalClientConnection> = {
    "codex:local": {
      id: "codex:local", kind: "codex", envId: "local", label: "Codex", updatedAt: 1,
      models: [{ id: "gpt-5-codex", name: "GPT-5 Codex" }, { id: "gpt-5-codex-mini", name: "GPT-5 Codex Mini" }],
    },
    "claude-code:local": {
      id: "claude-code:local", kind: "claude-code", envId: "local", label: "Claude Code",
      models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }], updatedAt: 1,
    },
  };
  const baseCard = makeTicket({
    id: "T-0001", title: "实现额度暂停与恢复", role: "developer", roleLabel: "开发智能体", status: "waiting",
    waiting: { reason: "quota", since: 2, detail: "Monthly usage limit reached" },
    quotaPause: {
      kind: "provider_quota", provider: "openai", modelId: "gpt-4o",
      errorMessage: "Monthly usage limit reached", pausedAt: 2,
    },
  });

  it("classifies quota pause and filters same-engine/external options", () => {
    eq([tm.ticketWaitLabel({ reason: "quota", since: 1 }), tm.taskStatusLabel(baseCard), tm.isTicketQuotaPaused(baseCard),
      tm.taskNeedsAttention(baseCard), tm.taskRank(baseCard)], ["额度暂停", "额度暂停", true, true, 0]);
    for (const protoKey of ["toString", "constructor", "valueOf", "__proto__"]) {
      is(tm.ticketWaitLabel({ reason: protoKey as never, since: 0 }), "等待中");
      is(tm.ticketStatusLabel(protoKey as never), protoKey);
      is(tm.restoreComposerDraft({}, protoKey, "draft")[protoKey], "draft");
    }
    has(ssr(<TaskStatus status="waiting" waiting={{ reason: "quota", since: 1 }} />), ["额度暂停"]);

    const opts = buildSameEngineResumeOptions({
      ticket: baseCard, providers, externalClients, defaultProvider: "openai", defaultModel: "gpt-4o",
    });
    eq(opts.map((o) => `${o.provider}:${o.modelId}`),
      ["openai:gpt-4o", "openai:gpt-4o-mini", "anthropic:claude-opus-4", "local-ollama:qwen2.5-coder:32b"]);
    mo(opts.find((o) => o.modelId === "gpt-4o")!, { exhausted: true, disabled: true });
    is(opts.find((o) => o.modelId === "claude-opus-4")?.disabled, false);

    const extOpts = buildSameEngineResumeOptions({
      ticket: {
        ...baseCard, externalAgentKind: "codex", externalClientId: "codex:local", externalModelId: "gpt-5-codex",
        quotaPause: { kind: "external_quota", externalClientId: "codex:local", modelId: "gpt-5-codex", errorMessage: "Limit", pausedAt: 2 },
      },
      providers, externalClients,
    });
    eq(extOpts.map((o) => o.modelId), ["gpt-5-codex", "gpt-5-codex-mini"]);
    mo(extOpts[0]!, { exhausted: true, disabled: true });
    is(extOpts[1]?.disabled, false);
  });

  it("never borrows another client's catalog when resuming a task", () => {
    const local = externalClients["codex:local"]!;
    const remote = { ...local, id: "codex:remote", envId: "remote", models: [{ id: "v1", name: "Neon" }, { id: "v2", name: "Neon" }] };
    const scope = { externalClients: { ...externalClients, [remote.id]: remote }, envs: [{ id: "remote", name: "Studio" }] };
    const ticket = { externalAgentKind: "codex" as const, externalClientId: remote.id };
    const opts = buildSameEngineResumeOptions({ ticket, ...scope });
    eq(opts.map((o) => [o.label, o.pLbl, o.provider, o.modelId]), [
      ["Neon · v1", "Codex · Studio", remote.id, "v1"], ["Neon · v2", "Codex · Studio", remote.id, "v2"],
    ]);
    eq(buildSameEngineResumeOptions({ ticket, externalClients }), []);
    eq(buildSameEngineResumeOptions({ ticket: { ...ticket, externalClientId: "claude-code:local" }, ...scope }), []);
    const legacy = { externalAgentKind: "codex" as const };
    eq(buildSameEngineResumeOptions({ ticket: legacy, ...scope }), []);
    eq(buildSameEngineResumeOptions({ ticket: { ...legacy, envId: "remote" }, ...scope }), opts);
    eq(buildSameEngineResumeOptions({ ticket: { ...legacy, envId: "gone" }, ...scope }), []);
  });

  it("distinguishes provider names without duplicating configured model IDs", () => {
    const a = mp("a", [["gpt-4o", "Test"]], { name: "API", configuredModels: [makeProviderModel({ id: "gpt-4o", name: "Test" })] });
    const b = mp("b", [["gpt-4o", "Test"]], { name: "API" });
    const opts = buildSameEngineResumeOptions({ ticket: baseCard, providers: [a, b] });
    eq(opts.map((o) => [o.label, o.pLbl]), [["Test", "API · a"], ["Test", "API · b"]]);
  });

  it("keeps same-model retry and stop for explicitly named models, including before task inspection completes", () => {
    const pinned: P.TicketCardView = { ...baseCard, externalAgentKind: "codex", externalClientId: "codex:local", requestedModelId: "astra" };
    const noSwitch = ["换模型继续", "换更强模型继续", "astra"];
    eq(buildSameEngineResumeOptions({ ticket: pinned, providers, externalClients }), []);
    eq(ssr(<QuotaResumePopover ticket={pinned} mode="quota" externalClients={externalClients} onResumeOverride={asyncNoop} />), "");
    for (const card of [pinned, { ...pinned, status: "running" as const, waiting: undefined, quotaPause: undefined,
      runHealthStuck: { kind: "doom_loop" as const, reason: "重复执行", at: 2 } }]) {
      has(ssr(<ConversationTaskMessage ticket={card} now={Date.now()} externalClients={externalClients} onProject={noop} onResumeOverride={asyncNoop} onStop={asyncNoop} />),
        ["重试", "停止"], noSwitch);
      const pending = recOf(card.id, card.title, card.role, 5, card);
      has(projOf(pending, "开发智能体", { externalClients }), ["重试", "停止"], noSwitch);
      const exec = { binding: { kind: "codex" as const, envId: "local" }, requestedModelId: "astra", modelId: "astra" };
      has(projOf({ ...pending, externalExecution: exec }, "开发智能体", { externalClients }), ["重试", "停止"], noSwitch);
    }
    const unconfirmed = { ...pinned, requestedModelId: undefined, modelOverride: "gpt-5-codex" };
    expect(buildSameEngineResumeOptions({ ticket: unconfirmed, externalClients }).some((o) => o.current)).toBe(false);
    expect(buildSameEngineResumeOptions({ ticket: { ...unconfirmed, externalModelId: "gpt-5-codex" }, externalClients })[0]?.current).toBe(true);
  });

  it.each(["quota", "stuck"] as const)("avoids restarting an unreachable worker from chat and detail (%s)", mode => {
    const handoff: P.TicketHandoffView = { stage: mode === "quota" ? "needs_input" : "running",
      actions: ["inspect", "stop"], runEpoch: 1, reworkCount: 0, evidence: "unverified" };
    const card: P.TicketCardView = { ...baseCard, handoff, ...(mode === "stuck" ? {
      status: "running", waiting: undefined, quotaPause: undefined,
      runHealthStuck: { kind: "doom_loop", reason: "重复执行", at: 2 },
    } as const : {}) };
    const rail = () => ssr(<ConversationTaskMessage ticket={card} now={Date.now()} providers={providers} onProject={noop} onResumeOverride={asyncNoop} onStop={asyncNoop} />);
    const detail = () => projOf(recOf(card.id, card.title, card.role, 5, card), "开发智能体", { providers });
    const recovery = mode === "quota" ? "换模型继续" : "换更强模型继续";
    for (const result of [rail(), detail()]) has(result, ["停止"], [recovery, "重试"]);
    has(detail(), ["无法恢复原会话"]);
    handoff.actions.push(mode === "quota" ? "answer" : "steer");
    for (const result of [rail(), detail()]) has(result, [recovery], ["无法恢复原会话"]);
  });

  it("renders quota and run-health stuck controls in the conversation, detail, standalone", () => {
    has(ssr(<ConversationTaskMessage ticket={baseCard} now={Date.now()} providers={providers} externalClients={externalClients}
      defaultProvider="openai" defaultModel="gpt-4o" onProject={noop} onResumeOverride={asyncNoop} onStop={asyncNoop} />),
      ["额度暂停", 'data-attention="true"', "换模型继续", "重试", "停止"]);

    const stuckCard: P.TicketCardView = {
      ...baseCard, status: "running", waiting: undefined, quotaPause: undefined,
      runHealthStuck: { kind: "doom_loop", reason: "连续 5 轮重复", at: 3 },
    };
    is(tm.isTicketRunHealthStuck(stuckCard), true);
    has(ssr(<ConversationTaskMessage ticket={stuckCard} now={Date.now()} providers={providers} onProject={noop} onResumeOverride={asyncNoop} />),
      ["换更强模型继续"]);

    const stuckRec = recOf("T-2", "停滞任务", "developer", 5, {
      updatedAt: 3, runHealthStuck: { kind: "judge_stuck", reason: "模型陷入死循环", at: 3 },
    });
    has(projOf(stuckRec, "开发智能体", { providers }), ["任务疑似停滞", "模型陷入死循环", "换更强模型继续"]);
    has(ssr(<QuotaResumePopover ticket={baseCard} mode="quota" providers={providers} onResumeOverride={asyncNoop} />),
      ["换模型继续"]);
    has(ssr(<TaskQuotaActions ticket={baseCard} providers={providers} onResumeOverride={asyncNoop} onStop={asyncNoop} />),
      ["换模型继续", "重试", "停止"]);
  });
});

describe("task model & lifecycle", () => {
  const HOUR = 3_600_000;
  const tk = (id: string, o: Partial<P.TicketCardView> = {}) =>
    makeTicket({ id, title: id, role: "developer", roleLabel: "开发智能体", workspaceDir: "/project", createdAt: 1, updatedAt: 1, ...o });

  it("shows a withheld result without replacing stopped or pending merge status", () => {
    const held = tk("held", { status: "ready", resultDelivery: "withheld" });
    has(ssr(<TaskStatus {...held} />), ["结果未回传"]);
    eq([tm.taskStatusLabel(held), tm.taskRailTone(held), tm.taskStatusLabel({ ...held, status: "stopped" }),
      tm.taskStatusLabel({ ...held, resultDelivery: "submitted" }), tm.taskStatusLabel({ ...held, pendingWorkspaceApply: true })],
    ["结果未回传", "ask", "已停止", "已完成", "待合入"]);
  });

  it("shows a returned worker report without claiming an artifact was delivered", () => {
    const card = tk("report", {
      status: "ready",
      handoff: { stage: "delivered", evidence: "reviewed", runEpoch: 1, reworkCount: 0, actions: ["inspect"] },
      latestReport: { state: "ready", summary: "缺少核验依据", at: Date.now() },
    });
    const rail = ssr(<ConversationTaskMessage ticket={card} now={Date.now()} onProject={noop} />);
    const detail = projOf(recOf(card.id, card.title, card.role, 5, card), "开发智能体");
    has(rail, ["已回报"], ["已交付"]);
    has(detail, ["已回报", "执行结果", "缺少核验依据"], ["交付结果", "已交付"]);
  });

  it("keeps safe labels on review cards without pushing raw result-review cards into chat", () => {
    const held = tk("held", {
      status: "ready", title: "private title", userSummary: "private summary", originTopicId: "other",
      resultDelivery: "withheld", resultReview: { state: "unread", key: "result-key" },
      latestReport: { state: "ready", summary: "private report", at: 1 },
    });
    const reviewed = { ...held, id: "reviewed", resultDelivery: "submitted" as const, resultReview: { state: "read" as const, key: "result-key" } };
    const rail = ssr(<ConversationTaskMessage ticket={held} now={Date.now()} onProject={noop} onArchive={noop} />);
    has(rail, ["有一项结果待查看"], ["private", "result-key", "归档任务", "暂无后台任务"]);
    const dispatch = { ticketId: held.id, title: held.title, userSummary: held.userSummary, actionLabel: "任务" };
    has(ssr(<TaskDispatchCard dispatch={dispatch} liveTicket={held} onProject={noop} />), ["有一项结果待查看"], ["private", "result-key"]);
    eq(tm.isConversationUpdate(held), false);
    eq(tm.isConversationUpdate(reviewed), false);
    eq(tm.isConversationUpdate({ ...held, cleanupPending: true }), true);
    eq(tm.taskNeedsAttention(held), false);
    eq(tm.visibleTaskCards([held], 99_000_000, 1), []);
    eq(tm.visibleTaskCards([{ ...held, latestReport: undefined, resultReview: { state: "read", key: "result-key" } }], 99_000_000, 1), []);
  });

  it("shows only the authorized result or safe fallback, without a composer or previous task operations", () => {
    const show = (view: Parameters<typeof KuloTaskReview>[0]["view"]) => ssr(<KuloTaskReview view={view} onClose={noop} onRetry={noop} />);
    const ticket = recOf("held", "private title", "role", 1, {
      status: "ready", latestReport: { state: "ready", summary: "Result", deliverable: "**Approved**", at: 1 },
    });
    has(show({ state: "read", ticket }), ["交付结果", "<strong>Approved</strong>"], ["private title", "执行过程记录", "关闭任务", "textarea"]);
    has(show({ state: "read", ticket: { ...ticket, status: "failed", latestReport: { state: "failed", summary: "Failure report", at: 1 } } }), ["Failure report"], ["重试任务"]);
    has(show({ state: "stopped" }), ["该任务已停止"], ["重试加载", "查看结果"]);
    has(show({ state: "unavailable" }), ["访问权限已变更"], ["重试加载", "查看结果"]);
    has(show({ state: "offline" }), ["连接中枢"], ["重试加载"]);
    has(show({ state: "changed" }), ["查看结果"], ["Approved"]);
    has(show({ state: "error" }), ["重试加载"], ["Approved"]);
  });

  it("computes labels, attention, recovery, ordering, expiration, duration", () => {
    const nat = tk("native", { status: "ready", externalAgentKind: "codex" });
    eq([tm.taskStatusLabel(nat), tm.taskStatusLabel({ ...nat, pendingWorkspaceApply: true }), tm.taskStatusLabel({ ...nat, cleanupPending: true })],
      ["已完成", "待合入", "清理待确认"]);
    const waitPerm = tk("wp", { status: "running", pendingExternalPermission: { count: 1, title: "Run lark-cli" } });
    const waitPermUser = tk("wpu", { status: "running", pendingExternalPermission: { count: 1, awaitingUser: true, title: "Run lark-cli" } });
    eq([
      tm.taskStatusLabel(waitPerm), tm.taskRailTone(waitPerm), tm.taskNeedsAttention(waitPerm),
      tm.taskStatusLabel(waitPermUser), tm.taskRailTone(waitPermUser), tm.taskNeedsAttention(waitPermUser),
    ], ["等待授权", "wait", false, "等待确认", "ask", true]);
    has(ssr(<TaskStatus {...waitPerm} />), ["等待授权"]);
    has(ssr(<TaskStatus {...waitPermUser} />), ["等待确认"]);
    const rec = tk("rec", { status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: 600_001 } });
    const exh = { ...rec, id: "exh", recovery: { ...rec.recovery!, state: "exhausted" as const } };
    eq([tm.taskIsRecovering(rec), tm.taskNeedsAttention(rec), tm.taskStatusLabel(rec), tm.taskNeedsAttention(exh), tm.taskStatusLabel(exh)],
      [true, false, "恢复中", true, "需处理"]);
    eq(tm.visibleTaskCards([rec, exh], 1, 3).map((t) => t.id), ["exh", "rec"]);

    const ready = tk("ready", { status: "ready", completedAt: HOUR, updatedAt: 20 * HOUR });
    const legacy = tk("legacy", { status: "ready", latestReport: { state: "ready", summary: "ok", at: HOUR } });
    const stopped = tk("stopped", { status: "stopped", stoppedAt: HOUR, updatedAt: 20 * HOUR });
    const legacyStopped = tk("leg-stop", { status: "stopped", updatedAt: HOUR });
    eq([tm.taskHasExpired(ready, 4 * HOUR, 3), tm.taskHasExpired(ready, 40 * HOUR, null),
      tm.taskHasExpired({ ...ready, pendingWorkspaceApply: true }, 40 * HOUR, 3), tm.taskHasExpired(legacy, 4 * HOUR, 3),
      tm.taskHasExpired(stopped, 4 * HOUR, 3), tm.taskHasExpired(stopped, 40 * HOUR, null),
      tm.taskHasExpired({ ...stopped, cleanupPending: true }, 40 * HOUR, 3), tm.taskHasExpired(legacyStopped, 4 * HOUR, 3),
      tm.taskHasExpired(tk("fail", { status: "failed", updatedAt: HOUR }), 40 * HOUR, 3)],
      [true, false, false, true, true, false, false, true, false]);
    len(tm.visibleTaskCards([ready, stopped], 4 * HOUR, 3, new Set(["ready"])), 1);
    len(tm.visibleTaskCards([ready, stopped], 4 * HOUR, 3, new Set(["ready", "stopped"])), 2);
    eq(tm.visibleTaskCards([tk("closed", { status: "closed" })], 1, null, new Set(["closed"])), []);

    const act = tk("a", { accumulatedRunningMs: 120_000, startedRunningAt: 600_000 });
    eq([tm.taskRunningMs(act, 780_000), tm.taskTimeLabel(act, 780_000), tm.taskCardDurationLabel(act, 780_000),
      tm.taskDurationLabel({ ...act, status: "waiting", waiting: { reason: "env", since: 720_000 } }, 780_000),
      tm.taskCardDurationLabel({ ...act, status: "waiting", waiting: { reason: "env", since: 720_000 } }, 780_000),
      tm.taskTimeLabel({ ...act, status: "queued", queuedAt: 720_000 }, 780_000),
      tm.taskCardDurationLabel({ ...act, status: "queued", queuedAt: 720_000 }, 780_000),
      tm.taskTimeLabel(tk("u", { status: "ready" }), 780_000),
      tm.taskSummary(tk("s", { userSummary: "派单说明" })), tm.taskSummary(tk("s2"))],
      [300_000, "已运行 5 分钟", "耗时 5 分钟", "1 分钟", "等待 1 分钟", "已排队 1 分钟", "排队 1 分钟", "用时未记录", "派单说明", "s2"]);

    const sameDayRef = new Date(2026, 11, 7, 10, 0, 0).getTime();
    const sameDayDone = new Date(2026, 11, 7, 9, 42, 15).getTime();
    const prevDayStop = new Date(2026, 10, 30, 14, 50, 10).getTime();
    eq([
      tm.formatTaskEndedAt(tk("d1", { status: "ready", completedAt: sameDayDone }), sameDayRef)?.label,
      tm.formatTaskEndedAt(tk("s1", { status: "stopped", stoppedAt: prevDayStop }), sameDayRef)?.label,
      tm.formatTaskEndedAt(tk("f1", { status: "failed", latestReport: { state: "failed", summary: "err", at: sameDayDone } }), sameDayRef)?.label,
      tm.formatTaskEndedAt(tk("r1", { status: "running" }), sameDayRef),
    ], ["完成 09:42", "结束 11-30 14:50", "结束 09:42", undefined]);

    for (const [s, want] of [
      ["queued", true], ["running", true], ["pausing", true], ["waiting", true], ["blocked", true],
      ["ready", false], ["failed", false], ["stopped", false], ["closed", false],
    ] as const) {
      is(tm.isTaskUnfinished(tk(s, { status: s })), want);
    }
  });

  it("keeps recovery chains in their own project and preserves drafts and scroll", () => {
    const rec = { state: "recovering" as const, attempts: 1, startedAt: 1, deadlineAt: 600_001, rootTicketId: "A" };
    const a = tk("A", { status: "failed", originTopicId: "t1", projectId: "p1", createdAt: 1, recovery: rec });
    const b = tk("B", { status: "failed", originTopicId: "t1", projectId: "p1", createdAt: 2, supersedes: ["A"], recovery: rec });
    const c = tk("C", { status: "running", originTopicId: "t1", projectId: "p1", createdAt: 3, supersedes: ["B"], recovery: rec });
    eq(tm.visibleTaskCards([a, b, c], 10, 3).map((t) => t.id), ["C"]);
    eq(tm.visibleTaskCards([a, b, c], 10, 3, new Set(["A"])).map((t) => t.id), ["C", "A"]);
    eq(tm.visibleTaskCards([a, b, { ...c, status: "stopped" }], 10, 3).map((t) => t.id), ["B", "C"]);
    const cross = tk("X", { originTopicId: "t2", projectId: "p1", supersedes: ["A"] });
    expect(tm.visibleTaskCards([a, cross], 10, 3).map((t) => t.id)).toContain("A");

    const all = [
      tk("OLD", { status: "closed", originTopicId: "t1" }), { ...a, projectId: undefined },
      { ...b, projectId: undefined }, { ...c, projectId: undefined, supersedes: ["B", "OLD", "OTHER"] },
      tk("OTHER", { status: "failed", originTopicId: "t2" }),
    ];
    eq(conversationTickets(all, "t1", 10, null).map(t => t.id), []);
    eq(conversationTickets(all, "t2", 10, null).map(t => t.id), ["OTHER"]);
    eq(conversationTickets([tk("fallback", { status: "failed" })], "root", 10).map(t => t.id), ["fallback"]);

    const [chat, task] = [tm.composerDraftKey("c1"), tm.composerDraftKey("c1", "t1")];
    const drafts = { [chat]: "原草稿", [task]: "补充" };
    is(tm.composerDraftKey("c2", "t1"), task);
    eq([tm.restoreComposerDraft(drafts, task, "未接收")[task], drafts[task]], ["未接收\n补充", "补充"]);

    const opened = tm.resolveTaskChatReturn({ topicId: "orig", top: 400, requested: false }, "orig", true, false);
    is(opened.restore, null);
    const back = tm.resolveTaskChatReturn({ ...opened.captured!, requested: true }, "orig", false, false);
    eq([back.restore?.top, back.captured], [400, null]);
    for (const [tid, proj, cfg] of [["other", false, false], ["orig", false, true], ["orig", false, false]] as const) {
      eq(tm.resolveTaskChatReturn({ topicId: "orig", top: 400, requested: false }, tid, proj, cfg), { captured: null, restore: null });
    }
    eq(tm.restoredChatScroll(400, 2400, 800), { scrollTop: 400, nearBottom: false, showToBottom: true });
    eq(tm.restoredChatScroll(1200, 900, 800), { scrollTop: 100, nearBottom: true, showToBottom: false });
    is(tm.restoredChatScroll(1200, 300, 800).scrollTop, 0);
  });
});

describe("conversation updates", () => {
  const card = makeTicket({
    id: "task-1", title: "主模型派发的任务标题", userSummary: "主模型给出的派单摘要", role: "developer", roleLabel: "开发智能体",
    status: "running", envId: "private-device-id", workspaceDir: "/project", originTopicId: "other-chat", createdAt: 1, updatedAt: 1,
    startedRunningAt: Date.now(), accumulatedRunningMs: 0, latestReport: { state: "progress", summary: "当前正在验证转写流程", at: 1 },
  });
  const cp = (id: string, o: Partial<P.TicketCardView> = {}) => ({ ...card, id, ...o });
  const mkAsst = (id: string, o: Partial<P.AssistantItemView> = {}): P.AssistantItemView => ({
    id, revision: 1, situationId: id, kind: "fyi", sourceApp: "com.electron.lark", sourceLabel: "飞书", envName: "MacBook",
    title: `提醒 ${id}`, summary: `摘要 ${id}`, createdAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000, ...o,
  });
  const update = (ticket: P.TicketCardView, actions: Partial<Parameters<typeof ConversationTaskMessage>[0]> = {}) =>
    ssr(<ConversationTaskMessage ticket={ticket} now={Date.now()} onProject={noop} {...actions} />);
  const reminders = (items: P.AssistantItemView[]) =>
    ssr(<AssistantChatMessages assistantItems={items} agentName="Kulo" connected onAssistantItemAction={asyncNoop} />);

  it("keeps a declined draft accessible without asking again and warns before discarding it", () => {
    const draft = cp("draft", { status: "ready", stagedDraft: true, completedAt: 1 });
    expect(tm.taskNeedsAttention(draft)).toBe(false);
    expect(tm.taskStatusLabel({ ...draft, resultDelivery: "withheld" })).toBe("结果未回传");
    expect(tm.taskNeedsAttention({ ...draft, cleanupPending: true })).toBe(true);
    expect(tm.taskHasExpired(draft, 40 * 3_600_000, 1)).toBe(false);
    has(update(draft, { onIgnore: asyncNoop }),
      ["已拒绝，草稿已保留", 'data-tone="draft"', "kulo-task-ended-at", `aria-label="丢弃并关闭任务：${card.title}"`],
      ["待合入", 'data-attention="true"', 'data-tone="ask"']);
  });

  it("only returns actionable or undelivered updates for their own conversation", () => {
    const now = Date.now();
    const rows = [
      card, cp("soon", { status: "waiting", waiting: { reason: "time", since: 1 } }),
      cp("user", { status: "waiting", waiting: { reason: "user", since: 1, detail: "还需要哪个城市？" } }),
      cp("failure", { status: "failed" }),
      cp("r", { status: "failed", recovery: { state: "recovering", attempts: 1, startedAt: 1, deadlineAt: now + 1000 } }),
      cp("draft", { status: "ready", pendingWorkspaceApply: true, completedAt: 1 }),
      cp("done", { status: "ready", completedAt: now }),
      ...(["submitted", "inline", "pending", "withheld"] as const).map(resultDelivery => cp(resultDelivery, { status: "ready", resultDelivery })),
      cp("held", { status: "ready", resultReview: { state: "unread", key: "safe" }, resultDelivery: "withheld" }),
      cp("archived-read", { status: "ready", resultReview: { state: "read", key: "archived" }, resultDelivery: "submitted" }),
      cp("elsewhere", { status: "blocked", originTopicId: "elsewhere" }),
    ];
    expect(conversationTickets(rows, "other-chat", now).map(r => r.id).sort()).toEqual(["done", "draft", "failure", "user"]);
    expect(conversationTickets(rows, "root", now).map(r => r.id)).toEqual([]);
    expect(conversationTickets(rows, "elsewhere", now).map(r => r.id)).toEqual(["elsewhere"]);
    expect(conversationTickets(rows, "unknown", now)).toEqual([]);
    has(update(rows[2]!), ["还需要哪个城市？", "待确认"], ["private-device-id", "other-chat"]);
    has(update(rows[5]!, { onIgnore: asyncNoop }), ["待合入", 'data-tone="ask"', "丢弃并关闭任务"]);
    has(update(rows[6]!), ["已完成", "kulo-task-ended-at", "dateTime="], ["队友运行中"]);
    has(projOf(recOf("T-DONE", "已完成任务", "scout", 10, { status: "ready", completedAt: Date.now(), accumulatedRunningMs: 12_000 }), "侦察员"),
      ["用时 不到 1 分钟", "完成 "]);

    const failure = update(rows[3]!, {onRetry: asyncNoop, onIgnore: asyncNoop});
    has(failure, ["重试任务", "忽略任务"]);
    for (const b of failure.match(/<button\b[\s\S]*?<\/button>/g) ?? []) len(b.match(/<button\b/g) ?? [], 1);
    const failBtns = (connected: boolean, canQueueActions?: boolean, cleanupPending = false) =>
      ssr(<TaskFailureActions ticket={{ id: "f1", title: "验证消息交付", cleanupPending }} connected={connected}
        canQueueActions={canQueueActions} onRetry={asyncNoop} onIgnore={asyncNoop} />).match(/<button\b[^>]*>/g) ?? [];
    for (const [c, q, want] of [[false, undefined, true], [true, undefined, false], [false, true, false], [true, false, true]] as const) {
      is(failBtns(c, q).every((b) => b.includes("disabled")), want);
    }
    const [retryBtn, ignoreBtn] = failBtns(false, true, true);
    eq([retryBtn!.includes("disabled"), ignoreBtn!.includes("disabled")], [true, false]);

    const ready = cp(card.id, { status: "ready", completedAt: 1 });
    for (const enabled of [true, false]) {
      const html = update(ready, { connected: false, canQueueActions: enabled, onArchive: asyncNoop });
      expect(btn(html, `归档任务：${card.title}`).includes("disabled")).toBe(!enabled);
    }
  });

  it("renders assistant actions without exposing unrelated tickets or a bulk delete action", () => {
    const now = Date.now();
    const alert = mkAsst("asst-1", {
      kind: "alert", sourceApp: "com.apple.mail", sourceLabel: "邮件",
      envName: "MacBook Pro", title: "Q4 预算表待确认", primaryActionLabel: "展开讨论",
    });
    has(reminders([alert]), ["邮件 · MacBook Pro"], ["仅完成规则检查", "全部知道了", "一键全删"]);
    has(reminders([{ ...alert, rulesOnly: true }]), ["仅完成规则检查"]);

    const baseAction = {
      actionId: "a1", kind: "lark_send_reply" as const, label: "确认发送", targetLabel: "群聊",
      previewText: "会议改期通知", driverId: "lark-cli" as const, operation: "send_reply", params: { chatId: "oc_1", text: "会议改期通知" },
    };
    const rDec = (pendingAction: P.AssistantItemView["pendingAction"]) =>
      reminders([{ ...alert, kind: "decision", primaryActionLabel: undefined, pendingAction }]);
    has(rDec(baseAction), ["会议改期通知", "查看全文"], [">确认发送<"]);
    has(rDec({ ...baseAction, executionState: "dispatched", dispatchedAt: now }), ["执行中…"], [">确认发送<", ">查看全文<"]);
    has(rDec({ ...baseAction, executionState: "unknown", lastError: "连接超时" }), ["连接超时", "查看全文"], [">确认发送<", ">已核对，收起<"]);

    const haAction: P.AssistantPendingAction = {
      actionId: "ha-1", kind: "ha_call_service", label: "确认执行", targetLabel: "客厅灯",
      previewText: "light.turn_off → 客厅灯", fullBody: "light.turn_off → 客厅灯",
      binding: { driverId: "home-assistant", recipient: "客厅灯", matter: { accountKey: "home-assistant", matterKey: "ha:light.living" } },
      driverId: "home-assistant", operation: "light.turn_off", params: { domain: "light", service: "turn_off", entityId: "light.living" },
    };
    expect(buildAssistantConfirmationReview(mkAsst("ha-dec", { kind: "decision", pendingAction: haAction }))).toBeUndefined();
    has(rDec(haAction), ["确认执行"], ["查看全文"]);

    const rawLarkItem = mkAsst("dec-lark-raw", {
      kind: "decision", sourceApp: "lark:default", sourceLabel: "飞书", envName: undefined,
      title: "飞书话题回复待确认",
      pendingAction: {
        actionId: "lark-raw-1", kind: "lark_send_reply", label: "确认发送",
        targetLabel: "oc_raw_group_id_99", previewText: "收到，下午同步。", fullBody: "收到，下午同步。",
        binding: {
          driverId: "lark-cli", profile: "default", accountId: "cli_a1b2c3:ou_99887766",
          chatId: "oc_raw_group_id_99", threadId: "omt_thread_secret", replyToMessageId: "om_msg_secret",
        },
        driverId: "lark-cli", envId: "local", operation: "im.messages.reply",
        params: { profile: "default", chatId: "oc_raw_group_id_99", threadId: "omt_thread_secret", replyToMessageId: "om_msg_secret", text: "收到，下午同步。" },
      },
    });
    const larkReview = buildAssistantConfirmationReview(rawLarkItem);
    expect(JSON.stringify(larkReview)).not.toMatch(/cli_a1b2c3|ou_99887766|oc_raw_group_id_99|omt_thread_secret|om_msg_secret/);
    expect(larkReview?.rows).toEqual([
      { label: "设备", value: "本机" },
      { label: "账号", value: "默认个人账号" },
      { label: "目标会话", value: expect.stringMatching(/^当前飞书会话 \(#[A-Z0-9]{4}\)$/) },
      { label: "回复目标", value: expect.stringMatching(/^话题内指定消息 \(#[A-Z0-9]{4}\)$/) },
    ]);
    // MF-01: Two distinct unnamed chats/anchors must never collapse to identical labels, and trusted chatName/sender/preview must render clearly.
    const otherRawLark = mkAsst("dec-lark-raw-2", {
      ...rawLarkItem,
      pendingAction: {
        ...rawLarkItem.pendingAction!,
        targetLabel: "oc_raw_group_id_88",
        binding: { ...rawLarkItem.pendingAction!.binding!, chatId: "oc_raw_group_id_88", replyToMessageId: "om_msg_other" },
      },
    });
    const otherLarkReview = buildAssistantConfirmationReview(otherRawLark);
    expect(otherLarkReview?.rows[2]?.value).not.toBe(larkReview?.rows[2]?.value);
    expect(otherLarkReview?.rows[3]?.value).not.toBe(larkReview?.rows[3]?.value);
    const namedLarkItem = mkAsst("dec-lark-named", {
      ...rawLarkItem,
      pendingAction: {
        ...rawLarkItem.pendingAction!,
        targetLabel: "合同评审群",
        binding: {
          ...rawLarkItem.pendingAction!.binding!,
          chatName: "合同评审群",
          replyTargetSender: "张总",
          replyTargetPreview: "明天发最终报价",
        },
      },
    });
    const namedReview = buildAssistantConfirmationReview(namedLarkItem);
    expect(namedReview?.rows).toEqual([
      { label: "设备", value: "本机" },
      { label: "账号", value: "默认个人账号" },
      { label: "目标会话", value: "合同评审群" },
      { label: "回复目标", value: "话题内回复 · 张总：「明天发最终报价」" },
    ]);

    const longBody = `尊敬的合作伙伴：\n${"这是完整的 5000 字报价条款与核对明细。".repeat(240)}\n此致敬礼`;
    expect(longBody.length).toBeGreaterThan(5_000);
    const fullDraftItem = mkAsst("dec-full", {
      kind: "decision", sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Spark Mail", envName: "Studio Mac",
      title: "Q4 报价草稿待确认",
      pendingAction: {
        actionId: "spark-draft-full", kind: "spark_create_draft", label: "确认存为草稿",
        targetLabel: "partner@example.com · Q4 报价方案", previewText: longBody.slice(0, 400),
        fullBody: longBody, payloadHash: "h".repeat(64), actionRevision: 3,
        binding: {
          driverId: "spark-mail", envId: "studio-mac", accountId: "founder@kulo.dev",
          threadId: "thr_q4_01", recipient: "partner@example.com", subject: "Q4 报价方案",
        },
        driverId: "spark-mail", envId: "studio-mac", operation: "create_draft",
        params: { replyToThreadId: "thr_q4_01", to: "partner@example.com", subject: "Q4 报价方案", body: longBody },
      },
    });
    const review = buildAssistantConfirmationReview(fullDraftItem);
    expect(review?.fullBody).toBe(longBody);
    expect(review?.rows).toEqual([
      { label: "设备", value: "Studio Mac" },
      { label: "账号", value: "founder@kulo.dev" },
      { label: "收件人", value: "partner@example.com" },
      { label: "主题", value: "Q4 报价方案" },
      { label: "回复目标", value: "原邮件线索" },
    ]);

    const items: P.AssistantItemView[] = [
      ...[1, 2, 3, 4].map((n) => mkAsst(`fyi-${n}`, { updatedAt: now - n * 10_000 })),
      mkAsst("fyi-expired", { updatedAt: now - P.ASSISTANT_FYI_TTL_MS - 60_000 }),
      mkAsst("alert-1", { kind: "alert", updatedAt: now - 50_000 }),
      mkAsst("ha-alert", { kind: "alert", sourceApp: "home-assistant", sourceLabel: "智能家居", updatedAt: now - 60_000 }),
      mkAsst("dec-1", { kind: "decision", updatedAt: now - 70_000, pendingAction: baseAction }),
    ];
    const active = visibleAssistantItems(items, now);
    eq(active.map((i) => i.id), ["dec-1", "ha-alert", "alert-1", "fyi-1", "fyi-2", "fyi-3", "fyi-4"]);
    is(visibleAssistantItems(items, now, new Set(["fyi-expired"])).some((i) => i.id === "fyi-expired"), true);
    is(visibleAssistantItems(items, now, new Set(), new Map([["fyi-1", 1]])).some((i) => i.id === "fyi-1"), false);
    has(reminders(items), ["提醒 fyi-4", "提醒 dec-1"], ["提醒 fyi-expired", "全部知道了", "暂无后台任务"]);
    const recovery = { state: "recovering" as const, attempts: 1, startedAt: 1, deadlineAt: 600_001, rootTicketId: "fail-1" };
    expect(conversationTickets([
      cp("fail-1", { status: "failed", recovery }), cp("rep-2", { supersedes: ["fail-1"], recovery }),
    ], "other-chat", now)).toEqual([]);

    is(ssr(<TaskSubagents subagents={[]} />), "");
    const subs: P.SubagentCardView[] = [
      { id: "S1", name: "hub-scout", role: "scout", roleLabel: "侦察员", readOnly: true, runs: 2, state: "running", lastSummary: "核查状态路径", updatedAt: 2 },
      { id: "S2", name: "edge-checker", role: "checker", roleLabel: "检验员", readOnly: true, runs: 1, state: "ready", lastSummary: "脱敏链路完好", updatedAt: 2 },
      { id: "S3", name: "patch-coder", role: "coder", roleLabel: "开发者", readOnly: false, runs: 1, state: "failed", lastSummary: "[TIMEOUT]", updatedAt: 2 },
    ];
    has(projOf(recOf("T1", "排查状态机", "architect", 10), "架构师", {}, subs, true),
      ["协作队友", "1 运行中", "侦察员 · 只读 · ×2", "开发者 · 可写"]);
    has(update(cp("a", { status: "blocked", subagentSummary: { running: 2, total: 3, revision: 1 } })), ["待确认"], ["队友运行中"]);
  });

  it("opens full-text confirmation modal independently without breaking title promote_to_topic click", async () => {
    const dom = createDomHarness();
    await dom.setup();
    try {
      vi.stubGlobal("Image", window.Image);
      const longBody = `尊敬的合作伙伴：\n${"这是完整的 5000 字报价条款与核对明细。".repeat(240)}\n【末尾全文锚点：FULL-5000-TAIL】`;
      const item: P.AssistantItemView = {
        id: "dec-dom-1", revision: 2, situationId: "sit-dom-1", kind: "decision",
        sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Spark Mail", envName: "Studio Mac",
        title: "Q4 报价草稿待确认", summary: "确认后存至草稿箱", createdAt: 1, updatedAt: 2,
        pendingAction: {
          actionId: "spark-dom-1", kind: "spark_create_draft", label: "确认存为草稿",
          targetLabel: "partner@example.com · Q4 报价方案", previewText: longBody.slice(0, 400),
          fullBody: longBody, payloadHash: "a".repeat(64), actionRevision: 2,
          binding: {
            driverId: "spark-mail", envId: "studio-mac", accountId: "founder@kulo.dev",
            threadId: "thr_q4_01", recipient: "partner@example.com", subject: "Q4 报价方案",
          },
          driverId: "spark-mail", envId: "studio-mac", operation: "create_draft",
          params: { replyToThreadId: "thr_q4_01", to: "partner@example.com", subject: "Q4 报价方案", body: longBody },
        },
      };
      const onAction = vi.fn(async () => {});
      await dom.mount(
        <AssistantChatMessages assistantItems={[item]} connected agentName="Kulo" onAssistantItemAction={onAction} />,
      );
      expect(document.body.textContent).not.toContain("【末尾全文锚点：FULL-5000-TAIL】");
      expect(document.body.textContent).not.toContain("确认存为草稿");
      await dom.click("查看全文");
      expect(onAction).not.toHaveBeenCalled();
      const dialog = dom.q('[role="dialog"]');
      expect(dialog.textContent).toContain("【末尾全文锚点：FULL-5000-TAIL】");
      expect(dialog.textContent).toContain("founder@kulo.dev");
      expect(dialog.textContent).toContain("partner@example.com");
      expect(dialog.textContent).toContain("Q4 报价方案");
      expect(dialog.textContent).toContain("原邮件线索");
      expect(dialog.textContent).not.toContain("thr_q4_01");
      await dom.click("确认存为草稿", "button", dialog);
      expect(onAction).toHaveBeenCalledExactlyOnceWith(item, "confirm_action");
      onAction.mockClear();
      await dom.press(dom.q('[data-assistant-open="true"]'));
      expect(onAction).toHaveBeenCalledExactlyOnceWith(item, "promote_to_topic");
    } finally {
      await dom.cleanup();
      dom.teardown();
      vi.unstubAllGlobals();
    }
  });
});
