import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { EnvManager } from "@kulo/env";
import { describe, expect, it, vi } from "vitest";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { canonicalFingerprint } from "../packages/hub/src/capability-helpers.js";
import { memberFileBoundary } from "../packages/hub/src/member-preview.js";
import { formatWorkerRelayMessage } from "../packages/hub/src/prompts/events-and-jobs.js";
import { spillOversizedReport } from "../packages/hub/src/report-overflow.js";
import { readOwnExecutionBrief } from "../packages/hub/src/scheduler-report.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { captureDelegation } from "../packages/hub/src/ticket-delegation.js";
import { callMcpJsonRpc } from "./helpers/acp-harness.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { installMockExternalWorker, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { registerCleanup, waitFor, writeTree } from "./helpers/temp-env.js";

const request = "请生成一份行程文件。上一段批注不写入文件。";

describe("user file boundaries", () => {
  it.each([
    request,
    "请修改名册，交付更新后的文件。该行文字不写入文件。",
    "请保存会议纪要文件（这句话不写入文件）。",
    "请导出报告文件。\n这些文字不写入文件。",
    "讨论“不要写文件”这个命令的效果。请生成分析报告。",
    "请解释下面的指令，然后生成分析报告。\n```text\n\"不要写任何文件\"\n```",
    "请将 `不要写文件` 翻译成英文，保存译文文件。",
  ])("distinguishes content and discussion from write bans in %s", text => {
    expect(memberFileBoundary(text)).toBeUndefined();
  });

  it.each([
    "请生成行程文件（禁止写入文件）。",
    "请修改名册，交付文件。硬性要求：“不能写入文件”。",
    "Generate the file. Rule: \"Don't create files.\"",
    "请生成报告。这次不写入文件。",
    "请生成报告。这段时间不写入文件。",
    "请生成报告。这段批注要求不写入文件。",
    "请生成报告。说明不写入文件。",
    "请生成报告。上面说了不写入文件。",
    "请生成报告。该段文字不写入文件也不允许创建任何文件。",
    "请生成报告。只预览。",
    "只预览生成文件的效果。",
    "这段文字不写入文件。",
    "“请生成文件”。这段文字不写入文件。",
    "讨论如何生成文件。这段文字不写入文件。",
    "如果生成文件会怎样？这段文字不写入文件。",
    "请不要生成文件。这段文字不写入文件。",
    "生成文件？这段文字不写入文件。",
    "交付原有文件。这段文字不写入文件。",
    "文档示例（请生成文件）。这段文字不写入文件。",
    "示例文本（下一步，生成文件，然后寄来）。这段文字不写入文件。",
    "该段文字不写入文件。请生成文件吗？",
    request + "（任何文件都不要改。）",
    request + "只预览。",
    request + "全程只读。",
    request + "严格只读。",
    request + "本次只讨论不写文件。",
    request + "不要新建或修改任何文件。",
    request + "No file writes.",
    request + "Read-only.",
  ])("keeps an independent or ambiguous limit in %s", text => {
    expect(memberFileBoundary(text)).toBe("preview");
  });

  it.each([
    "请不要修改原文件。请另存一份副本。该行备注不写入文件。",
    "请保留原件。请另存一份副本。该行备注不写入文件。",
    "请保留原件，另存为副本。",
  ])("preserves the source when a copy is independently requested in %s", text => {
    expect(memberFileBoundary(text)).toBe("read_only");
  });
});

async function externalChat(language: "zh-CN" | "en" = "zh-CN") {
  const { hub, dir } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {}, presentation: { agentName: "Kulo", language } },
  });
  const member = await saveFixtureMember(hub, "Editor");
  const calls: MockExternalRunHelpers[] = [];
  const { runs } = installMockExternalWorker(hub, { kind: "opencode", onRun: call => { calls.push(call); } });
  const { conversationId } = await hub.getTopicView(member.topicId);
  const source = async (...texts: string[]) => {
    const inputEntryIds = await hub.harness.commit(async tx => {
      const ids = [];
      for (const text of texts) {
        const entry = await tx.appendEntry(conversationId as ConversationId, {
          kind: "kulo.user", data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: Date.now() },
        });
        ids.push(Number(entry.id));
      }
      return ids;
    }, BG);
    return { conversationId, inputEntryIds };
  };
  const tickets = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  return { hub, member, runs, calls, source, tickets, dir };
}

const dispatch = { commandId: "start", title: "行程", scope: "", goal: "", inlineWaitMs: 0 };

it("uses each actual user input once and in order, even on an out-of-order replay", async () => {
  const { hub, source, tickets } = await externalChat();
  const messages = ["核实行程。", "不要出现人名。", "不要出现人名。"];
  const originTurn = await source(...messages);
  const args = { ...dispatch, originTurn, implicitCommand: true };
  await hub.dispatchTicketForModel(args);
  await hub.dispatchTicketForModel({
    ...args, commandId: "refreshed", originTurn: { ...originTurn, inputEntryIds: [...originTurn.inputEntryIds].reverse() },
  });
  expect(await tickets()).toMatchObject([{
    goal: messages.join("\n"), executionRoute: { sourceEntryIds: originTurn.inputEntryIds },
  }]);
});

it("canonicalizes sourced self-starts across legacy and current context fields before replay", async () => {
  const { hub, source, tickets } = await externalChat();
  const originTurn = await source(request);
  const advisory = "可以参考 optional.txt 中的 3 行。";
  const args = { ...dispatch, originTurn, implicitCommand: true };
  const first = await hub.dispatchTicketForModel({ ...args, goal: advisory, title: advisory });
  const retry = await hub.dispatchTicketForModel({ ...args, commandId: "refresh", contextSummary: advisory });
  expect.soft(retry.ticket.id).toBe(first.ticket.id);
  expect(await tickets()).toMatchObject([{
    title: request, goal: request, contextSummary: advisory,
    executionRoute: { kind: "own", sourceEntryIds: originTurn.inputEntryIds },
  }]);
});

it.each([true, false])("binds replay to the authorized reference set, regardless of order (implicit=%s)", async implicitCommand => {
  const { hub, source, tickets } = await externalChat();
  const { inputEntryIds: refs } = await source("先到车站。", "再去会场。");
  const originTurn = await source(request);
  const args = { ...dispatch, originTurn, implicitCommand };
  const first = await hub.dispatchTicketForModel({ ...args, contextEntryIds: [...refs].reverse() });
  const retry = await hub.dispatchTicketForModel({ ...args, contextEntryIds: [...refs, refs[0]!] });
  expect(retry.ticket.id).toBe(first.ticket.id);
  expect(await tickets()).toMatchObject([{ contextSummary: "用户前文：先到车站。\n用户前文：再去会场。" }]);
  if (!implicitCommand) {
    await expect(hub.dispatchTicketForModel({ ...args, contextEntryIds: refs.slice(1) }))
      .rejects.toMatchObject({ code: "dispatch_command_conflict" });
  }
});

it("treats an empty reference list as no references when retrying a self-start", async () => {
  const { hub, source, tickets } = await externalChat();
  const args = { ...dispatch, originTurn: await source(request), implicitCommand: true };
  const first = await hub.dispatchTicketForModel({ ...args, contextEntryIds: [] });
  const retry = await hub.dispatchTicketForModel(args);
  expect(retry.ticket.id).toBe(first.ticket.id);
  expect(await tickets()).toHaveLength(1);
});

it.each([{ acceptance: "检查图例" }, { assignment: "执行制图" }, { goal: "用蓝色", contextSummary: "用白色" }])(
  "rejects a new self-start with obsolete independent instructions %o without losing the request",
  async extra => {
    const { hub, source, tickets } = await externalChat();
    const originTurn = await source(request);
    await expect(hub.dispatchTicketForModel({ ...dispatch, originTurn, ...extra }))
      .rejects.toThrow(/未建单.*(?:原话|原文)/);
    expect(await tickets()).toHaveLength(0);
    await hub.dispatchTicketForModel({ ...dispatch, originTurn });
    expect(await tickets()).toMatchObject([{ goal: request }]);
  },
);

it("does not promote optional scheduling or device hints to the task authority", async () => {
  const { hub, source, tickets } = await externalChat();
  const goal = "提醒我在手机上排查 3 个故障";
  const original = "明天撰写一篇短文。";
  const originTurn = await source(original);
  const executeAt = new Date(Date.now() + 86_400_000).toISOString();
  const args = { ...dispatch, originTurn, implicitCommand: true, executeAt };
  const first = await hub.dispatchTicketForModel({ ...args, title: goal, goal, contextSummary: goal, userSummary: goal });
  const [t] = await tickets();
  expect(t?.id).toBe(first.ticket.id);
  expect(t?.schedule?.reminder).toBeFalsy();
  expect(t).toMatchObject({
    goal: original, title: original, contextSummary: goal, executionDomain: "computer",
    agentAssignment: { taskKind: "writing" },
  });
});

it("keeps explicit replay bound to the original sources, scope and authorized context", async () => {
  const { hub, source, tickets } = await externalChat();
  const originTurn = await source(request);
  const args = { ...dispatch, originTurn, contextSummary: "前文提到图例。" };
  const first = await hub.dispatchTicketForModel(args);
  const again = await hub.dispatchTicketForModel({ ...args, contextSummary: undefined, goal: args.contextSummary });
  expect(again.ticket.id).toBe(first.ticket.id);
  for (const diff of [{ originTurn: await source(request) }, { scope: "只能查看。" }, { contextSummary: "已移除图例。" }])
    await expect(hub.dispatchTicketForModel({ ...args, ...diff })).rejects.toMatchObject({ code: "dispatch_command_conflict" });
  expect(await tickets()).toHaveLength(1);
});

it("replays an admitted pre-upgrade self-start with its existing checks and rejects changed authority", async () => {
  const { hub, source, tickets } = await externalChat();
  const originTurn = await source(request);
  const executeAt = new Date(Date.now() + 86_400_000).toISOString();
  const { ticket } = await hub.dispatchTicketForModel({ ...dispatch, originTurn, executeAt });
  const legacy = { ...dispatch, originTurn, executeAt, acceptance: "核对原件", goal: "请补充地点。" };
  const { inlineWaitMs, ...oldInput } = legacy;
  await hub.harness.commit(async tx => {
    const task = (await tx.doc(KuloStateDoc)).tickets[ticket.id]!;
    task.acceptance = legacy.acceptance;
    task.contextSummary = legacy.goal;
    await captureDelegation(tx, task, canonicalFingerprint({ ...oldInput, originConversationId: originTurn.conversationId }));
  }, BG);
  const result = await hub.dispatchTicketForModel(legacy);
  expect(result.ticket.id).toBe(ticket.id);
  await expect(hub.dispatchTicketForModel({ ...legacy, workspaceMode: "direct" })).rejects.toThrow();
  expect(await tickets()).toMatchObject([{ id: ticket.id, goal: request, contextSummary: legacy.goal, acceptance: legacy.acceptance }]);
});

it("keeps the sourced request once in ACP start and context lookup without promoting a private supplement", async () => {
  const { hub, source, calls } = await externalChat();
  const original = "请按照内部格式核对以下用户要求。".repeat(5) + "必须保留这项检查。";
  const contextSummary = "这次或许不需要额外页眉。";
  const originTurn = await source(original);
  await hub.dispatchTicketForModel({ ...dispatch, originTurn, contextSummary });
  const worker = await waitFor(() => calls[0]);
  const initial = worker.req.prompt;
  expect(initial.split(original.slice(0, 60))).toHaveLength(2);
  expect(initial).toContain(contextSummary);
  const info = await worker.callHubTool(hub, "kulo_task_context", {});
  expect(info).toMatchObject({ goal: original, goalSource: "user request" });
  expect(JSON.stringify(info).split(original.slice(0, 60))).toHaveLength(2);
  expect(JSON.stringify(info)).not.toContain(contextSummary);
  expect(info).not.toHaveProperty("acceptance");
});

it("delivers the no-start receipt to an actual ACP foreground tool call", async () => {
  const wiring = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  registerCleanup(() => wiring.mockRestore());
  const { hub, member, calls, runs, tickets } = await externalChat();
  const handler = wiring.mock.calls.find(([h]) => h)?.[0]!;
  await hub.sendUserMessage("请核对行程。限制：“禁止写文件”。", { topicId: member.topicId, requestId: "preview" }, BG);
  const { req } = await waitFor(() => calls[0]);
  const mcp = await startMainBrainMcp({
    runId: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, cwd: req.cwd, scopedChat: true,
    conversationId: req.mainBrain!.conversationId, turnToken: req.mainBrain!.turnToken, enabledTools: req.enabledMcpTools,
    handler: inv => handler({ ...inv, envId: req.binding.envId }),
  });
  registerCleanup(() => mcp.close());
  const { body } = await callMcpJsonRpc(mcp.server.url, mcp.server.headers[0]!.value, {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kulo_dispatch", arguments: {} },
  });
  expect(body.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/未建单.*未启动.*不要重试/) }] });
  expect(await tickets()).toHaveLength(0);
  expect(runs.size).toBe(1); // Only the foreground chat.
});

it.each(["failed", "uncertain"] as const)("returns a started but %s execution to the foreground without retrying", async state => {
  const { hub, calls, source, tickets } = await externalChat();
  const { ticket } = await hub.dispatchTicketForModel({ ...dispatch, originTurn: await source(request) });
  const worker = await waitFor(() => calls[0]);
  expect(worker.req.taskId).toBe(ticket.id);
  if (state === "uncertain") worker.run.uncertainReason = "timeout";
  worker.finish(state, state === "failed" ? "输入材料解析失败" : undefined);
  const relay = await waitFor(() => calls.find(c => c.req.mainBrain), { timeoutMs: 4500 });
  const [job] = await tickets();
  expect(job?.runEpoch).toBe(1);
  expect(job?.latestReport?.state).toBe(state === "failed" ? "failed" : "blocked");
  expect(relay.req.prompt).toContain(state === "failed" ? "输入材料解析失败" : "执行进度尚未核实");
  expect(relay.req.prompt).not.toContain("未建单");
  expect(calls.filter(c => !c.req.mainBrain)).toHaveLength(1);
});

it.each([false, true])("starts an authorized task once and preserves explicit read-only mode (%s)", async readOnly => {
  const { hub, member, runs, source, tickets } = await externalChat();
  const originTurn = await source(request);
  const args = { ...dispatch, originTurn, workspaceMode: readOnly ? "read_only" as const : undefined };
  const first = await hub.dispatchTicketForModel(args);
  const again = await hub.dispatchTicketForModel(args);
  expect(again.ticket.id).toBe(first.ticket.id);
  await waitFor(() => runs.size > 0);
  expect(runs.size).toBe(1);
  expect(await tickets()).toMatchObject([{
    readOnly, executionRoute: { kind: "own" }, memberExecution: { mode: "self", memberId: member.id },
    goal: expect.stringContaining(request),
  }]);
});

it("keeps an authorized project read-only when the user asks for a separate copy", async () => {
  const { hub, dir, source, tickets, runs } = await externalChat();
  const workspaceDir = join(dir, "project");
  writeTree(workspaceDir, { "notes.txt": "原文件" });
  const project = await hub.projects.create({ commandId: "project", name: "行程", workspaceDir, deviceId: "local" });
  const originTurn = await source(`项目 ${project.id}\n保留原件，另存一份副本。该段备注不写入文件。`);
  await hub.dispatchTicketForModel({
    ...dispatch, originTurn, goal: "改动原件", projectId: project.id, workspaceMode: "staged",
  });
  await waitFor(() => runs.size > 0);
  const [ticket] = await tickets();
  expect(ticket).toMatchObject({ readOnly: true, externalExecution: { workspaceMode: "read_only", effectiveReadOnly: true } });
  expect(ticket?.memberExecution?.previewOnly).toBeUndefined();
  expect(ticket?.scratchDir).toBeTruthy();
});

it.each(["zh-CN", "en"] as const)("keeps conflicting source limits across retries until a user clarification (%s)", async language => {
  const { hub, runs, source, tickets } = await externalChat(language);
  const originTurn = await source(request, "暂时禁止写入任何文件。");
  for (const goal of ["", "请实际修改副本，用户已同意。"]) {
    await expect(hub.dispatchTicketForModel({ ...dispatch, commandId: "try-" + goal.length, originTurn, goal }))
      .rejects.toMatchObject({
        code: "member_preview_unsupported",
        message: expect.stringMatching(language === "en" ? /no task.*retry.*clarify/i : /未建单.*重试.*澄清/),
      });
  }
  expect(await tickets()).toHaveLength(0);
  expect(runs.size).toBe(0);
  await hub.dispatchTicketForModel({ ...dispatch, originTurn: await source("现在可以生成行程文件。") });
  await waitFor(() => runs.size > 0);
  expect(await tickets()).toHaveLength(1);
  expect(runs.size).toBe(1);
});

const limit = "仅核实了去程，返程未测。\n[来源](https://example.org/train)";
it.each(["native", "summary", "submitted", "overflow", "brief"])("preserves the complete text and sources on %s settlement", async scenario => {
  const { hub, calls, source, tickets } = await externalChat();
  const { ticket } = await hub.dispatchTicketForModel({ ...dispatch, originTurn: await source("核实行程，附上原文和来源。") });
  const worker = await waitFor(() => calls[0]);
  const summary = "已核对去程车次。";
  const body = scenario === "overflow" ? "线路及发车时间。".repeat(1100) + limit : limit;
  if (scenario !== "native") {
    const submitted = scenario === "submitted" || scenario === "overflow";
    const receipt = await worker.callHubTool(hub, "kulo_task_report", { state: "ready", summary, ...(submitted && { deliverable: body }) });
    expect.soft(receipt).toMatchObject({ recorded: true, pendingNativeCompletion: true,
      instruction: expect.stringMatching(/end your turn immediately.*no further text/i) });
  }
  if (scenario === "native" || scenario === "summary") worker.emitText(body);
  worker.finish();
  const relay = await waitFor(() => calls.find(c => c.req.mainBrain), { timeoutMs: 5000 });
  const [task] = await tickets();
  const saved = task!.latestReport!;
  expect(saved).toMatchObject({ state: "ready", summary: scenario === "native" ? body : summary });
  expect(calls.filter(c => !c.req.mainBrain)).toHaveLength(1);
  if (scenario === "brief") {
    expect(saved.deliverable).toBeUndefined();
    expect(relay.req.prompt).toContain(summary);
    return;
  }
  expect(relay.req.prompt).toContain("https://example.org/train");
  if (scenario !== "overflow") {
    expect(saved.deliverable).toBe(body);
    expect(relay.req.prompt.match(/返程未测/g)).toHaveLength(1);
    return;
  }
  const full = hub.uploads.getUpload(saved.overflowAsset!.id)!;
  expect(full.record.internalOnly).toBe(true);
  expect(hub.uploads.readUploadBytes(full).toString()).toBe(body);
  expect(relay.req.prompt).toContain("internal review only");
  expect(saved.attachments ?? []).toHaveLength(0);
  const missing = await hub.harness.commit(async tx =>
    readOwnExecutionBrief(tx, (await tx.doc(KuloStateDoc)).tickets[ticket.id]!), BG);
  expect(missing?.unavailable).toContain(saved.overflowAsset!.id);
  const stale = formatWorkerRelayMessage({ ticketId: ticket.id, title: ticket.title, role: ticket.role, report: saved, brief: missing, ownExecution: true });
  expect(stale).toMatch(/全文不可用|full report unavailable/i);
  expect(stale).not.toMatch(/Overflow Handoff Report|Hub verification accepted/);
});

it("identifies a preview when the full answer could not be stored", () => {
  const report = spillOversizedReport({ ticketId: "task", ownerConversationId: 7, runEpoch: 1, version: 1,
    report: { state: "ready", summary: "已检查", deliverable: "验".repeat(8200) + limit, at: 1 } });
  expect(report.overflowAsset).toBeUndefined();
  expect(report.deliverable).toContain("https://example.org/train");
  expect(report.deliverable).toMatch(/full report unavailable/i);
});

it.each([
  { bytes: 8192, count: 3100, inline: false },
  { bytes: 8192, count: 2600, inline: false }, // Body fits but the ticket, brief and wrapper do not.
  { bytes: 16384, count: 3100, inline: true },
  { bytes: 8192, count: 100, inline: true },
])("fits the whole ACP dispatch reply before claiming it ($bytes bytes, $count characters)", async ({ bytes, count, inline }) => {
  const wiring = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  registerCleanup(() => wiring.mockRestore());
  const { hub, member, calls, tickets } = await externalChat();
  const handler = wiring.mock.calls.find(([h]) => h)?.[0]!;
  await hub.sendUserMessage("写一份完整的双语说明，保留最后一行。", { topicId: member.topicId, requestId: "inline" }, BG);
  const foreground = await waitFor(() => calls[0]);
  const { req } = foreground;
  const mcp = await startMainBrainMcp({
    runId: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, cwd: req.cwd, scopedChat: true,
    conversationId: req.mainBrain!.conversationId, turnToken: req.mainBrain!.turnToken, enabledTools: req.enabledMcpTools,
    handler: inv => handler({ ...inv, envId: req.binding.envId }),
  });
  registerCleanup(() => mcp.close());
  const headers: Record<string, string> = { "content-type": "application/json", authorization: mcp.server.headers[0]!.value };
  const call = (method: string, params: unknown, id: number) => fetch(mcp.server.url, {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
  });
  const init = await call("initialize", { capabilities: { experimental: { "io.kulo/inlineText": { maxBytes: bytes } } } }, 1);
  headers["mcp-session-id"] = init.headers.get("mcp-session-id")!;
  await init.text();
  const dispatch = call("tools/call", { name: "kulo_dispatch", arguments: { inline_wait_ms: 6_000 } }, 2);
  const worker = await waitFor(() => calls.find(c => !c.req.mainBrain));
  const deliverable = "译".repeat(count) + "\nFinal line 终";
  await worker.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "核对完整。", deliverable });
  worker.finish();
  const rpc = await (await dispatch).json() as { result: { content: { text: string }[] } };
  const text = rpc.result.content[0]!.text;
  const value = JSON.parse(text);
  const [job] = await tickets();
  expect(job?.deliveryClaim).toBe(inline ? "claimed_inline" : "escalated");
  expect(value.task_id).toBe(job!.id);
  expect(value.truncated).toBeUndefined();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(bytes);
  expect(value.ticket.latestReport).toBeUndefined();
  expect(job?.latestReport?.deliverable).toBe(deliverable);
  if (inline) {
    expect(value.inline_delivery.deliverable).toBe(deliverable);
    expect(job?.finalRelay?.state).toBe("inline");
  } else {
    expect(value.inline_delivery).toBeUndefined();
    expect(job?.inlineResult).toBeUndefined();
    foreground.emitText("正在准备。");
    foreground.finish();
    const relay = await waitFor(() => calls.find(c => c !== foreground && c.req.mainBrain), { timeoutMs: 5000 });
    expect(relay.req.prompt).toContain(deliverable);
    expect((await tickets())[0]?.finalRelay?.state).toBe("submitted");
  }
  expect(calls.filter(c => !c.req.mainBrain)).toHaveLength(1);
}, 12_000);
