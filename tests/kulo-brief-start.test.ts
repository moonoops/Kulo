import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import {
  buildExternalAgentPrompt, formatExternalAgentFollowUpPrompt, formatWorkerInitialPrompt,
} from "../packages/hub/src/prompts/external-agent.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  allToolResults, allUserText, createHubFixture, reportTurn, sendAndWait, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";

const config = { roles: {}, externalClients: {} };
const preference = "我平时用 16pt 字号。";
const request = "本次请用 18pt，保留两次“确认、确认”，不要页眉。";
const advice = "我推测可以分栏。";
const check = "请核对 3 张表，不少于 7 行。";

describe("handoff surfaces seen by the model", () => {
  it("lets Pi answer directly and advertises an empty self-run with only incremental context", async () => {
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config, orchestrator: ["可以用两栏。"] });
    await sendAndWait(hub, "排版上有什么选择？");
    const { ctx } = scripted!.calls.find(c => c.role === "orchestrator")!;
    const tool = ctx.messages.flatMap(m => m.role === "system" ? [...(m.toolsAdded ?? [])] : [])
      .find(t => t.name === "kulo_dispatch");
    expect(tool).toBeDefined();
    const shape = JSON.stringify(tool);
    expect.soft(shape).toMatch(/\{\}.*original request/i);
    expect.soft(shape).toMatch(/context_summary.*(?:additional|extra|new|missing)/i);
    expect.soft(shape).not.toMatch(/"(?:acceptance|assignment)":/);
    expect.soft(shape).toMatch(/context_entry_ids.*(?:visible|earlier).*ref/i);
    expect(shape).toMatch(/source_request_id/);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets).toEqual({});
  });

  it("distinguishes real search refs from numeric user entries at ACP enumeration and recovery", async () => {
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config, fallback: "好的。" });
    const topic = await hub.createTopic("排版记录");
    await sendAndWait(hub, preference, { topicId: topic.id });
    const history = hub.memoryRuntime.builtinMemory.history;
    const search = { query: "16pt", scope: "conversation", mode: "phrase" } as const;
    await waitFor(async () => !(await hub.getTopicView(topic.id)).live.busy);
    await history.drain();
    await waitFor(async () => (await history.search(topic.conversationId, search)).matches.length === 1);
    scripted!.setHandlers({ orchestrator: [
      toolTurn("tool_search", { query: "kulo_history_search kulo_history_read" }),
      toolTurn("kulo_history_search", search),
      ctx => {
        const lookup = JSON.parse(toolResultText(allToolResults(ctx, "kulo_history_search").at(-1)));
        return toolTurn("kulo_history_read", { ref: lookup.matches[0].ref });
      },
      "上次说过 16pt。",
    ] });
    await sendAndWait(hub, "上次说用几号？", { topicId: topic.id });
    const { ctx } = scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!;
    const result = JSON.parse(toolResultText(allToolResults(ctx, "kulo_history_search").at(-1)));
    expect(result.matches, JSON.stringify(result.coverage)).toHaveLength(1);
    const hit = result.matches[0];
    expect(hit).toMatchObject({ ref: expect.any(String), excerpt: preference, role: "user" });
    expect(hit).not.toHaveProperty("entryId");
    expect(toolResultText(allToolResults(ctx, "kulo_history_read").at(-1))).toContain(preference);
    const handler = vi.fn(async () => ({ ok: true }));
    const mcp = await startMainBrainMcp({
      runId: "test", taskId: "task", runEpoch: 1, cwd: ".", handler, enabledTools: ["kulo_dispatch", "kulo_tasks"], scopedChat: true,
      conversationId: 1, turnToken: "fixture",
    });
    let id = 0;
    async function rpc(method: string, params: unknown) {
      const response = await fetch(mcp.server.url, {
        method: "POST", headers: { Authorization: mcp.server.headers[0]!.value, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      return (await response.json() as { result: {
        tools: Array<{ name: string; description: string }>; content: Array<{ text: string }>; isError?: boolean;
      } }).result;
    }
    try {
      const tools = (await rpc("tools/list", {})).tools;
      const desc = (name: string) => tools.find(t => t.name === name)!.description;
      const call = (args: unknown) => rpc("tools/call", { name: "kulo_dispatch", arguments: args });
      expect.soft(desc("kulo_tasks")).toMatch(/staged/i);
      for (const text of [desc("kulo_dispatch"), mcp.callGuide()]) {
        expect.soft(text).toMatch(/\{\}.*original request/i);
        expect.soft(text).toMatch(/context_summary.*(?:extra|additional|new|missing)/i);
        expect.soft(text).toMatch(/(?:visible|earlier).*ref/i);
      }
      const invalid = await call({ context_entry_ids: [hit.ref] });
      expect(invalid.isError).toBe(true);
      expect.soft(invalid.content[0]!.text).toMatch(/(?:visible|earlier).*ref/i);
      expect(handler).not.toHaveBeenCalled();
      const menu = JSON.stringify(tools.find(t => t.name === "kulo_dispatch"));
      expect.soft(menu).toContain("context_summary");
      expect.soft(menu).not.toMatch(/"(?:acceptance|assignment)":/);
      expect((await call({ context_summary: advice })).isError).toBeFalsy();
      expect(handler).toHaveBeenCalledTimes(1);
    } finally { await mcp.close(); }
  });
});

describe("sourced startup input", () => {
  it("retains the attachment-only source without treating a legacy suggestion as the user request", async () => {
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config, fallback: "已记录。",
      orchestrator: [toolTurn("kulo_dispatch", { goal: advice }), "开始了。"],
      worker: [reportTurn("核实结束。")],
    });
    const file = hub.uploads.saveUpload({
      name: "样本.txt", mimeType: "text/plain", bytes: Buffer.from("一条记录。"), ownerId: "local",
    });
    const message = await sendAndWait(hub, "", { principalId: "local", attachments: [file] });
    const t = await waitFor(async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)[0]);
    expect(t).toMatchObject({
      goal: "按用户提供的材料处理本次任务。", contextSummary: advice, inputAttachmentIds: [file.id],
      executionRoute: { kind: "own", sourceEntryIds: [Number(message.entry)] },
    });
  });

  it("does not let obsolete Pi input bypass the self-only contract", async () => {
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config, fallback: "已记录。",
      orchestrator: [toolTurn("kulo_dispatch", { acceptance: "执行旧检查" }), "需要更新参数。"],
    });
    await sendAndWait(hub, request);
    expect((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets).toEqual({});
  });

  it.each([false, true])("only a requested original blocks reporting after a failed read (requested=%s)", async required => {
    const path = "/tmp/missing-source/before.txt";
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config, fallback: "已记录。",
      orchestrator: [toolTurn("kulo_dispatch", { context_summary: `可参考 ${path} 内的 3 个例子。` }), "开始了。"],
      worker: [toolTurn("read", { path }), reportTurn("核对结束。")],
    });
    await sendAndWait(hub, required ? `读取 ${path} 再提交建议。` : "核对这句表述。");
    const report = await waitFor(async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets)[0]?.latestReport);
    expect(report.state).toBe(required ? "blocked" : "ready");
    if (required) expect(report.question).toContain("未读到");
  });

  it("keeps the user's checks in the original request, with prior words and optional advice in Pi and ACP", async () => {
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config, fallback: "收到。" });
    const prior = await sendAndWait(hub, preference);
    await sendAndWait(hub, "明天的茶会延期。");
    let input = "", visibleId: number | undefined;
    scripted!.setHandlers({
      orchestrator: [ctx => {
        // Read exactly what the foreground model sees, without private Hub state.
        const id = /【回复消息：user #(\d+)】/.exec(allUserText(ctx))?.[1];
        visibleId = id ? Number(id) : undefined;
        return toolTurn("kulo_dispatch", {
          context_entry_ids: visibleId && [visibleId, visibleId], context_summary: advice,
        });
      }, "开始了。", "已处理。"],
      worker: ctx => { input = allUserText(ctx); return reportTurn("已核对。"); },
    });
    const original = request + check;
    const current = await sendAndWait(hub, original, {
      replyTo: { role: "user", messageId: Number(prior.entry), text: preference },
    });
    expect(visibleId).toBe(Number(prior.entry));
    const ticket = await waitFor(async () => {
      const [t] = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
      return t?.finalRelay?.state === "submitted" && t;
    }, { timeoutMs: 6000 });
    expect(ticket).toMatchObject({
      goal: original, title: original,
      executionRoute: { kind: "own", sourceEntryIds: [Number(current.entry)] },
      memberExecution: { memoryGrant: { history: [{ entryId: Number(prior.entry) }] } },
    });
    expect(ticket.acceptance).toBeUndefined();
    expect(ticket).not.toHaveProperty("frozenAcceptance");
    const acp = buildExternalAgentPrompt({ ticket, workspaceMode: "direct", materialized: [] }).userPrompt;
    for (const text of [input, acp, formatWorkerInitialPrompt(ticket)]) {
      expect.soft(text.split(request)).toHaveLength(2);
      expect.soft(text.split(preference)).toHaveLength(2);
      expect.soft(text.split(advice)).toHaveLength(2);
      expect(text).not.toContain("茶会");
      expect.soft(text).toMatch(/用户原话|user request/i);
      expect.soft(text).toMatch(/用户前文|earlier user/i);
      expect.soft(text).toMatch(/助理补充|assistant (?:notes|context|advice)/i);
      expect.soft(text).toMatch(/仅供参考|advisory/i);
    }
    for (const text of [input, acp]) expect(text).toContain(check);
    // Old clients could send an inseparable mix. Never strip its prefix or
    // infer a correction by matching fragments of user text.
    const mixed = original + "请对比另一版。";
    const legacy = buildExternalAgentPrompt({
      ticket: { ...ticket, contextSummary: mixed, scope: original, acceptance: "旧任务保留标准" }, workspaceMode: "direct", materialized: [],
    }).userPrompt;
    expect(legacy).toContain(mixed);
    expect(legacy).toContain("旧任务保留标准");
    expect.soft(legacy.split(request)).toHaveLength(3);
    const change = "更正为 13pt，只改字号。";
    const updated = { ...ticket, executionRoute: { ...ticket.executionRoute!, revision: 2 } };
    for (const text of [
      buildExternalAgentPrompt({ ticket: updated, workspaceMode: "direct", followUp: change, materialized: [] }).userPrompt,
      formatExternalAgentFollowUpPrompt({ ticket: updated, followUp: change }),
    ]) {
      expect(text).toContain(change);
      expect(text).toMatch(/latest confirmed user corrections/i);
    }
    // A scheduled signal has no chat source, even when the same identity runs it.
    const noSource = { ...ticket, executionRoute: { ...ticket.executionRoute!, sourceEntryIds: [] } };
    expect(buildExternalAgentPrompt({ ticket: noSource, workspaceMode: "direct", materialized: [] }).userPrompt)
      .not.toMatch(/source="user request/i);
  });

  it("keeps the current materials available without history, even with duplicate file names and a prior denied reference", async () => {
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config, fallback: "好。" });
    const past = await sendAndWait(hub, preference);
    const history = hub.memoryRuntime.builtinMemory.history;
    await history.setEnabled(false, (await history.options()).revision);
    const file = (text: string) => hub.uploads.saveUpload({
      name: "样本.txt", mimeType: "text/plain", bytes: Buffer.from(text), ownerId: "local",
    });
    const first = file("旧数值 31"), second = file("新数值 45");
    let input = "";
    scripted!.setHandlers({
      orchestrator: [
        toolTurn("kulo_dispatch", { context_entry_ids: [Number(past.entry)] }),
        toolTurn("kulo_dispatch", { attachment_ids: [second.id] }), "开始了。", "已完成。",
      ],
      worker: ctx => { input = allUserText(ctx); return reportTurn("已核实。"); },
    });
    await sendAndWait(hub, "只核对第二份。", { principalId: "local", attachments: [first, second] });
    await waitFor(() => !!input);
    const tickets = Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.inputAttachmentIds).toEqual([second.id]);
    expect(input).toContain("新数值 45");
    expect(input).not.toContain("旧数值 31");
    expect(input).not.toContain(preference);
    const calls = scripted!.calls.filter(c => c.role === "orchestrator");
    const failures = calls.flatMap(c => allToolResults(c.ctx, "kulo_dispatch"));
    expect(failures.map(toolResultText).join("")).toContain("此任务无权读取该上下文");
  });

  it("does not infer provenance from matching joined lines or reindent a multi-line supplement", async () => {
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config, fallback: "好。" });
    const first = "格式示例", second = "  子行";
    const prior = await sendAndWait(hub, first + "\n" + second.trim());
    const scope = "只核对草稿。\n不要改动目录。";
    let input = "";
    scripted!.setHandlers({
      orchestrator: [toolTurn("kulo_dispatch", {
        scope, context_entry_ids: [Number(prior.entry)], context_summary: first + "\n" + second,
      }), "开始了。", "已核对。"],
      worker: ctx => { input = allUserText(ctx); return reportTurn("检查结束。"); },
    });
    await sendAndWait(hub, "按刚才的层级看一下。");
    await waitFor(() => !!input);
    const parsed = JSON.parse(input);
    expect(parsed.scope).toBe(scope);
    expect(parsed.context).toContain("用户前文：" + first + "\n" + second.trim());
    expect(parsed.context).toContain("助理补充：" + first + "\n" + second);
  });

  it("treats identical user turns separately and keeps replay within each turn idempotent", async () => {
    const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, config, fallback: "已处理。" });
    const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
    const ids: number[] = [];
    for (let i = 0; i < 2; i++) {
      scripted!.setHandlers({
        orchestrator: [
          toolTurn("kulo_dispatch", {}, "first-" + i),
          toolTurn("kulo_dispatch", { inline_wait_ms: 0 }, "again-" + i),
          "开始了。", "完成。",
        ],
        worker: [reportTurn("已经核对。")],
      });
      const receipt = await sendAndWait(hub, request, { requestId: "request-" + i });
      ids.push(Number(receipt.entry));
      await waitFor(async () => (await jobs()).filter(t => t.finalRelay?.state === "submitted").length === i + 1);
    }
    const tasks = await jobs();
    expect(tasks.map(t => t.goal)).toEqual([request, request]);
    expect(tasks.map(t => t.executionRoute?.kind === "own" && t.executionRoute.sourceEntryIds)).toEqual(ids.map(id => [id]));
    expect(new Set(tasks.map(t => t.commandId)).size).toBe(2);
  });
});
