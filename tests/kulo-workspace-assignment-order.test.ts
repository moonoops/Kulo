import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { allToolResultsText, createHubFixture, lastUserText, reportTurn, toolTurn } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const text = "@Designer 定布局，@Coder 按定稿实现。";

describe("ordered group handoff", () => {
  it.each([
    ["收到，我去做。", false],
    ["还没定稿，请先给出尺寸。", false],
    ["横屏排成两列，纵屏只放一列。", true],
  ] as const)("checks a direct handoff without a ticket from the current speaker: %s", async (reply, ready) => {
    const { hub, scripted } = await createHubFixture({ orchestrator: [reply, "按刚才的布局处理。"] });
    const designer = await hub.collaboration.saveAgent({ name: "Designer", memory: "", instructions: "" });
    const coder = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "" });
    const topic = await hub.collaboration.saveTopic({ title: "共同讨论", members: [designer.id, coder.id] });
    await hub.sendUserMessage(text, { topicId: topic.id, requestId: randomUUID(), ...picked(text, designer, coder) }, BG);
    const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
    await waitFor(async () => (await rows()).some(m => m.author?.id === coder.id || m.text.includes("尚未回复")));
    expect((await rows()).some(m => m.author?.id === coder.id)).toBe(ready);
    expect((await rows()).some(m => m.author?.id === designer.id && m.text === reply)).toBe(true);
    const calls = scripted!.calls.filter(c => c.role === "orchestrator");
    expect(calls).toHaveLength(ready ? 2 : 1);
    if (ready) expect(JSON.stringify(calls[1]!.ctx)).toContain(reply);
  });

  it("waits for the assigned member's actual work after an initial acknowledgement and forwards one public result", async () => {
    const release = createGate(), draft = "定稿：横屏两列，纵屏一列。", contexts: string[] = [];
    const { hub, scripted } = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: ctx => {
        contexts.push(JSON.stringify(ctx));
        if (contexts.length === 1) return toolTurn("kulo_dispatch", {
          command_id: randomUUID(), title: "确定布局", goal: "给出定稿", scope: "只读", inline_wait_ms: 0,
        });
        if (contexts.length === 2) return "我去做。";
        if (lastUserText(ctx).includes("[KULO_WORKER_RELAY]")) return contexts.length === 3 ? draft : "已按定稿实现。";
        if (contexts.length === 4 && contexts[3]!.includes(draft)) return toolTurn("kulo_dispatch", {
          command_id: randomUUID(), title: "实现", goal: draft, scope: "只读", inline_wait_ms: 0,
        });
        return "正在实现。";
      },
      worker: [async () => { await release.promise; return reportTurn("设计已交付", { deliverable: draft }); },
        reportTurn("实现已完成", { deliverable: "实现文件" })],
    });
    const designer = await hub.collaboration.saveAgent({ name: "Designer", memory: "仅私聊可见的周五安排", instructions: "" });
    const coder = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "" });
    const topic = await hub.collaboration.saveTopic({ title: "共同讨论", members: [designer.id, coder.id] });
    const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
    const state = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const diagnose = async () => ({
      tasks: Object.values((await state()).tickets).map(t => [t.memberExecution?.sourceEntryId, t.status, t.finalRelay?.state]),
      turns: (await rows()).map(m => [m.id, m.author?.name, m.text.slice(0, 100)]),
      tools: scripted!.calls.map(c => allToolResultsText(c.ctx)).join("").slice(-220),
    });
    const options = { topicId: topic.id, requestId: randomUUID(), ...picked(text, designer, coder) };
    try {
      await hub.sendUserMessage(text, options, BG);
      await waitFor(async () => (await rows()).some(m => m.text.includes("我去做")), { timeoutMs: 3500, diagnose });
      await hub.sendUserMessage(text, options, BG);
      await new Promise(resolve => setTimeout(resolve, 80));
      expect((await state()).workspaceReplies?.[topic.conversationId]).toMatchObject({
        cursor: 0, author: { id: designer.id }, remaining: [coder.id],
      });
      expect(contexts).toHaveLength(2);
    } finally {
      release.resolve();
    }
    await waitFor(async () => (await rows()).some(m => m.author?.id === coder.id && m.text === "已按定稿实现。"),
      { timeoutMs: 5000, diagnose });
    const turns = await rows();
    expect(turns.filter(m => m.role === "user")).toHaveLength(1);
    expect(turns.filter(m => m.role === "assistant").map(m => m.author?.id)).toEqual([designer.id, designer.id, coder.id, coder.id]);
    expect(contexts.at(-1)).toContain(draft);
    expect(contexts.at(-1)).not.toContain("仅私聊可见的周五安排");
    expect(Object.values((await state()).tickets).map(t => t.memberExecution)).toMatchObject([
      { sourceEntryId: turns[0]!.id, memberId: designer.id, authorId: designer.id, mode: "self" },
      { sourceEntryId: turns[0]!.id, memberId: coder.id, authorId: coder.id, mode: "self" },
    ]);
  });

  it("does not call the dependent member when the original work is stopped", async () => {
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config: { roles: {}, externalClients: {} },
      orchestrator: [toolTurn("kulo_dispatch", {
        command_id: randomUUID(), title: "确认布局", goal: "给出定稿", scope: "只读", inline_wait_ms: 0,
      }), "我去做。", "不可提前执行。"],
      worker: async (_ctx, call) => {
        const signal = call.options?.signal;
        if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    });
    const designer = await hub.collaboration.saveAgent({ name: "Designer", memory: "", instructions: "" });
    const coder = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "" });
    const topic = await hub.collaboration.saveTopic({ title: "共同讨论", members: [designer.id, coder.id] });
    const state = async () => (await hub.harness.snapshot(KuloStateDoc, BG))!;
    const rows = async () => (await hub.getTopicView(topic.id, BG)).messages;
    await hub.sendUserMessage(text, { topicId: topic.id, requestId: randomUUID(), ...picked(text, designer, coder) }, BG);
    const work = await waitFor(async () => (await rows()).some(m => m.text === "我去做。") &&
      Object.values((await state()).tickets).find(t => t.status === "running"));
    await hub.stopTicket(work.id, "不再需要", BG);
    await waitFor(async () => !(await state()).workspaceReplies?.[topic.conversationId]?.remaining.length);
    expect((await rows()).filter(m => m.author?.id === coder.id)).toHaveLength(0);
    expect((await state()).tickets[work.id]?.status).toBe("stopped");
  });
});
