import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AssistantEntry, defineEntry, type JsonObject } from "@earendil-works/pi-durable";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createMainBrainMemoryBridge } from "../packages/hub/src/main-brain-memory-bridge.js";
import { validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { createMainBrainMcpDispatcher } from "../packages/hub/src/main-brain-wiring.js";
import * as routing from "../packages/hub/src/env-routing-policy.js";
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { EvolverDoc } from "../packages/hub/src/evolver.js";
import { waitFor } from "./helpers/temp-env.js";
import { collectContextTools, extractSystemText } from "./helpers/hub-harness.js";
import { createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn, textTurn, waitForTopicSettled } from "./helpers/hub-harness.js";

async function externalReview() {
  const { hub } = await createHubFixture();
  const cid = hub.rootConversation.id, memory = hub.memoryRuntime.builtinMemory, history = memory.history;
  const other = await hub.createTopic("unrelated");
  const { before, wrong } = await hub.harness.commit(async tx => {
    const append = (text: string, id = cid, excludeFromMemory = false) => tx.appendEntry(KuloUserEntry, id, {
      data: { kuloContentVersion: 1, text, attachments: [], projectScope: null, createdAt: 100, excludeFromMemory },
      model: [{ role: "user", content: text, timestamp: 100 }],
    });
    await append("A historical input with no submission link");
    await tx.appendEntry(defineEntry<JsonObject>(AssistantEntry.kind), cid, {
      data: {}, model: [{ ...textTurn("An adjacent response with no link"), timestamp: 101 }],
    });
    await append("Not authorized", cid, true);
    const wrong = +(await append("Another topic", other.conversationId as typeof cid)).id;
    const before = +(await append("First input of this request")).id;
    await append("Second input");
    return { before, wrong };
  }, BG);
  const assertScope = vi.fn(async () => {});
  const dispatch = createMainBrainMcpDispatcher({
    ...createMainBrainMemoryBridge({ harness: hub.harness, builtinMemory: memory, history: hub.history, authorizedHistory: history }),
    authorizeToolCall: () => ({ conversationId: +cid, topicId: "root", envId: "local", scopedTools: ["kulo_tasks"],
      inputEntryIds: [before + 1, before], markPrivateHealth: () => {}, assertScope }),
    dispatchTicketForModel: async () => { throw new Error("unexpected"); },
    stopTicket: async () => { throw new Error("unexpected"); },
    listTickets: async () => ({ tickets: [] }), redact: s => s, conversationHistory: history,
  });
  const call = (extra: Record<string, unknown> = {}) => dispatch({
    runId: "run", taskId: "chat", runEpoch: 1, cwd: "/tmp", conversationId: +cid, turnToken: "turn",
    scopeKind: "main", name: "kulo_tasks", envId: "local", allowSubagents: false, args: { action: "conversation", ...extra },
  });
  const disable = async () => { await history.setEnabled(false, (await history.options()).revision); };
  return { history, cid: +cid, wrong, call, disable, assertScope };
}

describe("Conversation publication evidence", () => {
  it("uses the authorized ACP boundary and leaves an adjacent legacy response unassigned", async () => {
    const { history, cid, wrong, call, disable } = await externalReview();
    const result = await call({ limit: 2 });
    expect(result).toMatchObject({ conversation_facts: [{ status: "unknown", attempts: [] }] });
    expect(JSON.stringify(result)).not.toMatch(/historical|adjacent|authorized input|Second input|Another topic|Not authorized|grant|entryId/);
    await expect(history.conversationFacts(cid, wrong)).rejects.toMatchObject({ status: 403 });
    for (const extra of [{ limit: 0 }, { limit: 21 }, { limit: 1.1 }, { scope: "global" }, { task_id: "x" }, { before: wrong }]) {
      expect(validateMainBrainToolArguments("kulo_tasks", { action: "conversation", ...extra })).toBe(false);
      await expect(call(extra)).rejects.toMatchObject({ code: "invalid_main_brain_tool_arguments" });
    }
    await disable();
    const limited = await call();
    expect(limited).toMatchObject({ current: "running", factCoverage: { window: "current_only" } });
    expect(limited).not.toHaveProperty("conversation_facts");
  });

  it("revalidates both the ACP run and its history grant after reading the window", async () => {
    const { assertScope, call, disable } = await externalReview();
    assertScope.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("turn closed"));
    await expect(call()).rejects.toThrow("turn closed");
    assertScope.mockResolvedValueOnce(undefined).mockImplementationOnce(disable);
    await expect(call()).rejects.toMatchObject({ status: 403 });
  });

  it.each([false, true])("rechecks a targeted continuation without quoting restricted answers (intervening inspection %s)", async inspect => {
    const { hub } = await createHubFixture({ orchestrator: [
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "interrupted" }),
      ...(inspect ? [toolTurn("kulo_status", { action: "environment" })] : []),
      "Second answer", "Recovered answer", "Confirmation",
    ] });
    await sendAndWait(hub, "Please check the first question", { requestId: "first" });
    const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.retryable === true));
    const meta = view.messages.find(m => m.meta?.retryable)!.meta!;
    const cid = +hub.rootConversation.id;
    await sendAndWait(hub, "Please check the second question", { requestId: "second" });
    await hub.rootConversation.waitForIdle(BG);
    await hub.deliverClientMessage({ type: "chat.retry", requestId: "continue", topicId: "root", expectedConversationId: cid,
      retryOf: { sourceMessageId: Number(meta.sourceMessageId), failureTaskId: Number(meta.failureTaskId) } });
    await hub.rootConversation.waitForIdle(BG);
    await sendAndWait(hub, "Review", { requestId: "review" });
    await hub.rootConversation.waitForIdle(BG);
    const history = hub.memoryRuntime.builtinMemory.history;
    await history.drain();
    const latest = await waitForTopicSettled(hub);
    const before = latest.messages.find(m => m.role === "user" && m.text === "Review")!.id;
    const window = await history.recent(cid, before);
    expect(window.conversation_facts).toMatchObject([
      { attempts: [{ status: "failed" }, { status: "published", publications: [{ readable: !inspect }] }] },
      { attempts: [{ status: "published" }] },
    ]);
    expect(window.matches.map(m => m.excerpt)).toEqual([
      "Please check the first question", "Please check the second question",
      ...(inspect ? [] : ["Second answer", "Recovered answer"]),
    ]);
    const ref = window.matches.at(-1)!.ref;
    expect((await history.read(cid, { ref })).text).toBe(inspect ? "Please check the second question" : "Recovered answer");
    await history.setEnabled(false, (await history.options()).revision);
    await expect(history.read(cid, { ref })).rejects.toMatchObject({ status: 403 });
  });

  it("F1 separates an acknowledged memory write, publication and filtered quotation", async () => {
    const answer = "感谢你的分享。".repeat(41) + "谢谢你";
    const question = "希望我们可以像朋友一样交流。";
    let receipt = "", page = "";
    const { hub } = await createHubFixture({ orchestrator: [
      toolTurn("kulo_memory_retain", { content: question, scope: "global" }),
      ctx => { receipt = toolResultText(toolResults(ctx).at(-1)); return answer; },
      toolTurn("kulo_history_read", { recent: 8 }),
      ctx => { page = toolResultText(toolResults(ctx).at(-1)); return "核对完毕。"; },
    ] });
    await sendAndWait(hub, question, { requestId: "f1-private" });
    const view = await waitForTopicSettled(hub);
    expect(receipt).toContain("saved");
    expect(view.messages.some(m => m.text === answer)).toBe(true);
    await hub.memoryRuntime.builtinMemory.history.drain();
    await sendAndWait(hub, "请核对这次对话的发表记录。", { requestId: "f1-review" });
    const result = JSON.parse(page);
    expect(result.matches.map((m: { excerpt: string }) => m.excerpt)).toEqual([question]);
    expect(page).not.toContain(answer);
    expect(result.conversation_facts).toMatchObject([{ status: "published", attempts: [
      { publications: [{ kind: "text", readable: false }] },
    ] }]);
  });

  it("F1–F6 keeps five submissions, two publications and three interruptions apart even on a cold index", async () => {
    const toolRound = (n: number) => fauxAssistantMessage(Array.from({ length: n }, (_, i) =>
      fauxToolCall("kulo_status", { limit: i + 1 })), { stopReason: "toolUse" });
    const fail = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: unavailable" });
    const tryIt = "请试用这里的几个工具。";
    let report = "", recent = "";
    const models = [{ id: "test-model" }, { id: "reviewer" }];
    const { hub, scripted } = await createHubFixture({ config: { model: { subscriptionModels: { openai: models } } },
      scripted: { models }, orchestrator: [
      toolTurn("kulo_memory_retain", { content: "希望像朋友一样交流", scope: "global" }), "我听到了。",
      toolRound(2), fail(),
      toolTurn("kulo_history_read", { recent: 1 }), toolRound(31), "临时环境通过了。",
      toolRound(2), fail(),
      toolRound(3), fail(),
      toolTurn("kulo_status", { action: "conversation", limit: 5 }),
      ctx => {
        report = toolResultText(toolResults(ctx).at(-1));
        return toolTurn("kulo_history_read", { recent: 8 });
      },
      ctx => { recent = toolResultText(toolResults(ctx).at(-1)); return "核对完毕。"; },
    ] });
    const messages = ["希望像朋友一样交流", tryIt, "昨天的问题解决了吗？", tryIt, "刚才又中断了。"];
    for (const [i, text] of messages.entries()) {
      await sendAndWait(hub, text, { requestId: "submission-" + i });
      const view = await waitForTopicSettled(hub, "root", v => !!v.live.runFailure || v.messages.at(-1)?.role === "assistant");
      expect(!!view.live.runFailure, "F" + (i + 1)).toBe([1, 3, 4].includes(i));
    }
    const history = hub.memoryRuntime.builtinMemory.history;
    vi.spyOn(history.index, "recent").mockReturnValueOnce({ hits: [], last: undefined });
    await sendAndWait(hub, "请查这几次回答的记录。", { requestId: "recheck" });
    const records = JSON.parse(report);
    expect(records.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(records.conversation_facts).toHaveLength(5);
    expect(records.conversation_facts.map((r: { status: string }) => r.status)).toEqual(
      ["published", "failed", "published", "failed", "failed"]);
    expect(records.conversation_facts.map((r: { attempts: { toolCount: number }[] }) => r.attempts[0]?.toolCount)).toEqual([1, 2, 32, 2, 3]);
    expect(report).not.toMatch(/submission-|试用|通过了|403|unavailable|entryId/);
    expect(JSON.parse(recent)).toMatchObject({ matches: [], coverage: { pending: true }, conversation_facts: records.conversation_facts });

    // Continue the same incident across the product boundary. No fixture
    // copies the transcript or injects a proposal into another conversation.
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    await hub.ambientModel.configure({ mode: "off" });
    const reviewer = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    const { topicId } = await hub.collaboration.saveAgent({ ...reviewer, enabled: true, assistant: {
      defaultProvider: "openai", defaultModel: "reviewer", thinkingLevel: "off",
    } });
    const reviewId = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![topicId]!.conversationId;
    const summary = "建议把已发表但不可检索的情况加入对照。";
    const privateNote = "不带出本次的分析草稿。";
    let sample = "";
    scripted!.setHandlers({ respond(ctx) {
      const result = toolResults(ctx, "kulo_evolve").at(-1);
      if (result) { sample = toolResultText(result); return summary + privateNote; }
      if (!collectContextTools(ctx).has("kulo_evolve") && !toolResults(ctx, "tool_search").length)
        return toolTurn("tool_search", { query: "kulo_evolve" });
      return toolTurn("kulo_evolve", { action: "observe", days: 30 });
    } });
    const task = sendAndWait(hub, "复盘最近一个月的失联。", { topicId, requestId: randomUUID() });
    const card = await waitFor(async () => (await hub.uiCards.snapshot(reviewId))
      .find(c => c.status === "ready" && c.title?.includes("复盘主对话")));
    expect(sample).toBe("");
    await hub.submitUiAction({ cardId: card.cardId, actionId: card.actions.find(a => a.label === "确认")!.id,
      revision: card.revision, commandId: randomUUID(), values: {} }, { approverPrincipalId: "owner" });
    await task;
    expect(sample).not.toMatch(/希望像朋友|submission-|试用|通过了|403|unavailable|entryId/);
    const read = JSON.parse(sample);
    expect(read.coverage).toMatchObject({ complete: false, days: 30, sampledInputs: 6,
      outcomes: { published: 3, failed: 3 }, publishedWithoutReadableText: expect.any(Number) });
    expect(read.coverage.publishedWithoutReadableText).toBeGreaterThanOrEqual(1);
    expect(read.observations.slice(0, 5).map((o: { status: string }) => o.status)).toEqual(
      records.conversation_facts.map((r: { status: string }) => r.status));
    expect(read.observations[0].attempts[0].publications).toEqual([{ kind: "text", readable: false }]);
    const proposal = await waitFor(async () => (await hub.getTopicView(topicId)).messages.find(m => m.text.includes(summary)));
    const share = hub.collaboration.discussions;
    const preview = await share.preview("owner", { topicId, messageId: proposal.id, excerpt: summary, newTitle: "讨论交付" });
    const calls = scripted!.calls.length;
    const group = await share.publish("owner", preview.id);
    expect(scripted!.calls.length).toBe(calls);
    const opinions: string[] = [];
    scripted!.setHandlers({ respond(ctx) {
      opinions.push(JSON.stringify(ctx.messages));
      return extractSystemText(ctx).includes("Your fixed role is Evolver") ? "建议先做对照。" : "缺用户端回执，我建议先不改。";
    } });
    await hub.deliverClientMessage({ type: "chat.send", content: "@Kulo @Evolver 各自说说", topicId: group.topicId,
      requestId: randomUUID(), workspaceMentions: [
        { id: "kulo", name: "Kulo", start: 0, end: 5 }, { id: "evolver", name: "Evolver", start: 6, end: 14 },
      ] });
    const replies = await waitFor(async () => {
      const rows = (await hub.getTopicView(group.topicId)).messages.filter(m => m.role === "assistant");
      return rows.length === 2 ? rows : undefined;
    });
    expect(opinions).toHaveLength(2);
    for (const context of opinions) {
      expect(context).toContain(summary);
      expect(context).not.toContain(privateNote);
      expect(context).not.toMatch(/latest_authorized_inputs|希望像朋友|复盘最近一个月的失联/);
    }
    const objection = replies.find(m => m.author?.id === "kulo")!;
    expect(objection.text).toContain("先不改");
    const chosen = await share.preview("owner", { topicId: group.topicId, messageId: objection.id, excerpt: objection.text, shareId: group.id });
    const back = await share.publish("owner", chosen.id);
    expect(back.topicId).toBe(topicId);
    const returned = await waitFor(async () => (await hub.getTopicView(topicId)).messages.find(m => m.id === back.messageId));
    expect(returned.replyTo?.messageId).toBe(proposal.id);
    expect(returned.text).toContain(objection.text);
    expect(scripted!.calls).toHaveLength(calls + 2);
    expect((await hub.harness.snapshot(EvolverDoc, BG))?.runs ?? {}).toEqual({});
    expect((await hub.harness.snapshot(KuloStateDoc, BG))?.tickets ?? {}).toEqual({});
  }, 20_000);

  it("F7 separates a rejected command, successful sandbox calculation and actual publication", async ({ onTestFinished }) => {
    let commandError = false, error = "", sandbox = "", result = "";
    const verify = routing.verifyChatReadTargetEnv;
    const { hub } = await createHubFixture({ enableLocalEnv: true, orchestrator: [
      () => {
        const spy = vi.spyOn(routing, "verifyChatReadTargetEnv").mockImplementationOnce(input => verify({ ...input, explicitTarget: "other" }));
        onTestFinished(() => spy.mockRestore());
        return toolTurn("bash", { command: "echo 45" });
      },
      ctx => {
        commandError = !!toolResults(ctx, "bash").at(-1)?.isError;
        error = toolResultText(toolResults(ctx, "bash").at(-1));
        return toolTurn("tool_search", { query: "kulo_batch_read", limit: 1 });
      },
      toolTurn("kulo_batch_read", { sources: [], code: "return (12 * 60 + 55) - (12 * 60 + 10)" }),
      ctx => { sandbox = toolResultText(toolResults(ctx, "kulo_batch_read").at(-1)); return "相差 45 分钟。"; },
      toolTurn("kulo_status", { action: "conversation" }),
      ctx => { result = toolResultText(toolResults(ctx).at(-1)); return "核对完毕。"; },
    ] });
    await sendAndWait(hub, "12:10 到 12:55 相差多久？", { requestId: "time" });
    expect(commandError).toBe(true);
    expect(error).toContain("command_device_mismatch");
    expect(error).toContain("kulo_batch_read");
    expect(error).not.toMatch(/读取文件|kulo_dispatch/);
    expect(JSON.parse(sandbox)).toMatchObject({ ok: true, value: 45 });
    await sendAndWait(hub, "刚才用了什么？", { requestId: "time-review" });
    expect(JSON.parse(result).conversation_facts).toMatchObject([{ status: "published", attempts: [
      { toolCount: 3, toolErrors: 1, publications: [{ kind: "text", readable: true }],
        tools: expect.arrayContaining([expect.objectContaining({ kind: "command", failed: 1,
          blockedBy: "command_device_mismatch", guidance: "source_free_compute" }),
          expect.objectContaining({ kind: "sandbox", sourceFree: true, ok: 1 })]) },
    ] }]);
    expect(result).not.toMatch(/echo|command":|dispatch/);
  });

  it("accounts for a sandbox failure and recovery using only the host result, never the returned value", async () => {
    const reports: unknown[] = [];
    let review = "";
    const { hub } = await createHubFixture({ orchestrator: [
      toolTurn("tool_search", { query: "kulo_batch_read", limit: 1 }),
      toolTurn("kulo_batch_read", { sources: [], code: 'throw Error("private-stack")' }),
      ctx => {
        const failure = toolResults(ctx, "kulo_batch_read").at(-1)!;
        reports.push([failure.isError, JSON.parse(toolResultText(failure))]);
        return toolTurn("kulo_batch_read", { sources: [], code: 'return {ok:false,code:"BATCH_ACCESS_DENIED"}' });
      },
      ctx => {
        const success = toolResults(ctx, "kulo_batch_read").at(-1)!;
        reports.push([success.isError, JSON.parse(toolResultText(success))]);
        return "第二次成功返回了这个对象。";
      },
      toolTurn("kulo_status", { action: "conversation" }),
      ctx => { review = toolResultText(toolResults(ctx).at(-1)); return "已核对。"; },
    ] });
    await sendAndWait(hub, "检查这段计算。", { requestId: "compute" });
    await sendAndWait(hub, "刚才计算顺利吗？", { requestId: "review" });
    expect.soft(reports).toMatchObject([
      [true, { ok: false, code: "BATCH_EXECUTION_FAILED" }],
      [false, { ok: true, value: { ok: false, code: "BATCH_ACCESS_DENIED" } }],
    ]);
    expect(JSON.parse(review).conversation_facts[0].attempts[0]).toMatchObject({
      toolCount: 3, toolErrors: 1,
      tools: expect.arrayContaining([
        { kind: "sandbox", sourceFree: true, ok: 0, failed: 1, failedWith: "BATCH_EXECUTION_FAILED" },
        { kind: "sandbox", sourceFree: true, ok: 1, failed: 0 },
      ]),
    });
    expect(review).not.toMatch(/private-stack|BATCH_ACCESS_DENIED|throw Error/);
  });

  it("keeps repeated file denials on the selected device with operation-specific guidance and a private review", async () => {
    const path = "private-filename.txt", content = "private-content";
    const verify = routing.verifyChatReadTargetEnv;
    const spy = vi.spyOn(routing, "verifyChatReadTargetEnv")
      .mockImplementationOnce(i => verify({ ...i, explicitTarget: "other" }))
      .mockImplementationOnce(i => verify({ ...i, explicitTarget: "other" }));
    let writeFeedback = "", readFeedback = "", review = "";
    try {
      const { hub, localEnvRoot } = await createHubFixture({ enableLocalEnv: true, orchestrator: [
        toolTurn("write", { path, content }),
        ctx => {
          writeFeedback = toolResultText(toolResults(ctx).at(-1));
          return toolTurn("read", { path });
        },
        ctx => { readFeedback = toolResultText(toolResults(ctx).at(-1)); return "两次操作均被拒绝。"; },
        toolTurn("kulo_status", { action: "conversation" }),
        ctx => { review = toolResultText(toolResults(ctx).at(-1)); return "已核对。"; },
      ] });
      await sendAndWait(hub, "写入再读取 private-note", { requestId: "denied-ops" });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(existsSync(join(localEnvRoot, path))).toBe(false);
      expect(writeFeedback).toContain("未修改文件");
      expect(readFeedback).toContain("未读取文件");
      for (const feedback of [writeFeedback, readFeedback]) {
        expect(feedback).toContain("read_device_mismatch");
        expect(feedback).not.toMatch(/private-|kulo_dispatch|kulo_batch_read/);
      }
      await sendAndWait(hub, "刚才发生了什么？", { requestId: "review-ops" });
      expect(review).not.toMatch(/private-|dispatch|other/);
      const fact = JSON.parse(review).conversation_facts[0];
      expect(fact.status).toBe("published");
      expect(fact.attempts[0].tools).toEqual([{
        kind: "file", blockedBy: "read_device_mismatch", guidance: "verify_device_and_directory", failed: 2, ok: 0,
      }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("completes two identical but distinct requests when faults are removed", async () => {
    let result = "";
    const { hub } = await createHubFixture({ orchestrator: [
      toolTurn("kulo_status"), "第一次完成。",
      toolTurn("kulo_status"), "第二次完成。",
      toolTurn("kulo_status", { action: "conversation", limit: 2 }),
      ctx => { result = toolResultText(toolResults(ctx).at(-1)); return "已核对。"; },
    ] });
    for (const requestId of ["trial-one", "trial-two"]) {
      await sendAndWait(hub, "请试用这里的几个工具。", { requestId });
    }
    await sendAndWait(hub, "回看一下。", { requestId: "check-trials" });
    expect(JSON.parse(result).conversation_facts).toMatchObject([
      { status: "published", attempts: [{ publications: [{ readable: true }] }] },
      { status: "published", attempts: [{ publications: [{ readable: true }] }] },
    ]);
  });
});
