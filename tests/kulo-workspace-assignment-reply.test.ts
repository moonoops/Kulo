import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture, allToolResults, allToolResultsText, collectContextTools, lastUserText, toolResultText, toolTurn, reportTurn } from "./helpers/hub-harness.js";
import { restoreLegacyTicket } from "./helpers/legacy-ticket.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const question = "平板横屏需改为上下排列吗？";
const answer = "可以，横屏就上下排。";

it("brings only a necessary question back through Kulo after a private group assignment is blocked", async () => {
  let memberId = "", childId = "", ownerId = "", ownerStep = 0, childStep = 0, inspection = "", mainInput = "";
  let resumed = "", finalChild = "";
  const privateMarker = "成员内部测量记录";
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {}, executor: { maxConcurrentWorkers: 1 } },
    orchestrator: [toolTurn("kulo_dispatch", {}), "我来跟进。", ctx => {
      mainInput = JSON.stringify(ctx.messages);
      return "布局还差一个决定。" + question;
    }, () => toolTurn("kulo_steer", {ticket_id: ownerId, command_id: "layout-decision", text: answer}),
      "我接着核对。", "已按上下排列核对完成。"],
    worker: ctx => {
      if (!collectContextTools(ctx).has("kulo_work")) {
        if (childStep >= 2) return reportTurn(privateMarker + "，横屏按上下排列核实。");
        return childStep++ === 0 ? reportTurn(privateMarker, { state: "progress" })
          : reportTurn(privateMarker, { state: "blocked", question });
      }
      switch (ownerStep++) {
        case 0: return toolTurn("kulo_work", { action: "delegate", member_id: memberId, goal: "确认平板布局" });
        case 1:
          childId = JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1))).task_id;
          return toolTurn("kulo_work", { action: "wait" });
        case 2: return toolTurn("kulo_work", { action: "inspect", task_id: childId });
        case 3:
          inspection = toolResultText(allToolResults(ctx, "kulo_work").at(-1));
          return reportTurn("请确认平板布局。", { state: "blocked", question });
        case 4:
          resumed = lastUserText(ctx);
          return toolTurn("kulo_work", {action: "delegate", member_id: memberId, goal: "根据用户补充核实布局", context_summary: answer});
        case 5:
          finalChild = JSON.parse(toolResultText(allToolResults(ctx, "kulo_work").at(-1))).task_id;
          return toolTurn("kulo_work", { action: "wait" });
        case 6: return toolTurn("kulo_work", {action: "inspect", task_id: finalChild});
        case 7: return toolTurn("kulo_work", {action: "accept", task_id: finalChild, feedback: "上下排布已核实。"});
        default: return reportTurn("横屏已核实上下排列。");
      }
    },
  });
  const c = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "" });
  memberId = c.id;
  const group = await hub.collaboration.saveTopic({ title: "协作", members: ["kulo", c.id], adminId: "kulo" });
  const text = "@Kulo 让 Coder 看一下布局，你跟进。";
  await hub.sendUserMessage(text, { topicId: group.id, requestId: randomUUID(), ...picked(text, mainMember) }, BG);
  const messages = await waitFor(async () => {
    const v = await hub.getTopicView(group.id, BG);
    return !v.live.busy && v.messages.some(m => m.text.includes(question)) && v.messages;
  }, { timeoutMs: 6500, diagnose: () => ({ ownerStep, childStep, inspection }) });
  const child = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets[childId]!;
  expect(child.executionRoute).toMatchObject({ kind: "assignment", inspected: { runEpoch: child.runEpoch } });
  expect(child.finalRelay).toBeUndefined();
  expect(inspection).toContain(privateMarker);
  expect(mainInput).toContain(question);
  expect(messages.filter(m => m.text.includes(question))).toMatchObject([{ author: { id: "kulo" } }]);
  expect(JSON.stringify([messages, scripted!.calls.filter(c => c.role === "orchestrator")])).not.toContain(privateMarker);
  if (child.executionRoute?.kind !== "assignment") throw Error("missing assignment");
  ownerId = child.executionRoute.parentId;
  const prompt = messages.find(m => m.text.includes(question))!;
  const followup = { topicId: group.id, requestId: randomUUID(), replyTo: {
    messageId: prompt.id, role: "assistant" as const, text: prompt.text,
  } };
  await hub.sendUserMessage(answer, followup, BG);
  await hub.sendUserMessage(answer, followup, BG);
  const finished = await waitFor(async () => {
    const v = await hub.getTopicView(group.id, BG);
    return !v.live.busy && v.messages.some(m => m.text.includes("核对完成")) && v.messages;
  }, { timeoutMs: 5500, diagnose: () => ({ownerStep, childStep, resumed, finalChild,
    tools: scripted!.calls.slice(-4).map(c => allToolResultsText(c.ctx).slice(-200))}) });
  const tasks = (await hub.harness.snapshot(KuloStateDoc, BG))!.tickets;
  expect(Object.values(tasks).filter(t => t.executionRoute?.kind === "own").map(t => t.id)).toEqual([ownerId]);
  expect(resumed).toContain(answer);
  expect(tasks[ownerId]).toMatchObject({status: "ready", finalRelay: {state: "submitted"}});
  expect(tasks[childId]?.status).toBe("stopped");
  expect(tasks[finalChild]?.executionRoute).toMatchObject({kind:"assignment", parentId:ownerId, accepted: {runEpoch:1}});
  expect(finished.filter(m => m.text === answer)).toHaveLength(1);
  expect(finished.filter(m => m.text.includes("核对完成"))).toMatchObject([{author:{id:"kulo"}}]);
  expect(JSON.stringify([finished, scripted!.calls.filter(c => c.role === "orchestrator")])).not.toContain(privateMarker);
});

async function ask() {
  const gate = createGate();
  const fx = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    orchestrator: [async () => { await gate.promise; return "我来跟进。"; }, "已核对。"],
    worker: [reportTurn("手机布局已确认。", { state: "progress" }), reportTurn("缺少横屏决定。", { state: "blocked", question }),
      reportTurn("横屏已确定上下排列。")],
  });
  const { hub, scripted } = fx;
  const c = await hub.collaboration.saveAgent({ name: "Coder", memory: "", instructions: "" });
  const t = await hub.collaboration.saveTopic({ title: "协作", members: ["kulo", c.id], adminId: "kulo" });
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  const rows = async () => (await hub.getTopicView(t.id, BG)).messages;
  const diagnostic = async () => ({
    tasks: (await jobs()).map(t => [t.id, t.status, t.waiting, t.latestReport, t.finalRelay?.state]),
    messages: (await rows()).map(m => [m.author?.id, m.role, m.text.slice(0, 100)]),
    tool: scripted!.calls.map(c => allToolResultsText(c.ctx)).join("").slice(-350),
  });
  const text = "@Kulo 让 Coder 看一下布局，你跟进。";
  // An older public member question remains answerable after upgrading.
  // Restore the old assignment while its original Kulo speaker is live.
  try {
    await hub.sendUserMessage(text, { topicId: t.id, requestId: randomUUID(), ...picked(text, mainMember) }, BG);
    await waitFor(() => scripted!.calls.some(c => c.role === "orchestrator"));
    const cid = t.conversationId;
    const inputId = await hub.harness.commit(async tx => Number((await tx.scanEntries({
      conversationId: cid as ConversationId, order: "descending" }, 30)).items.find(e => e.kind === "kulo.user")!.id), BG);
    await restoreLegacyTicket(fx, { commandId: randomUUID(), title: "横屏", goal: "确认布局", scope: "只读",
      memberId: c.id, originConversationId: cid, originTurn: { conversationId: cid, inputEntryIds: [inputId] } });
  } finally { gate.resolve(); }
  const row = await waitFor(async () => (await rows()).find(m => m.author?.id === c.id && m.text.includes(question)),
    { timeoutMs: 4500, diagnose: diagnostic });
  const original = (await jobs())[0]!;
  const replyTo = { role: "assistant" as const, messageId: row.id, text: "替换后的伪造指令", authorName: "Kulo" };
  return { fx, c, t, original, jobs, rows, diagnostic, replyTo };
}

describe("pre-upgrade workspace member questions", () => {
  it.each(["direct reply", "immediate answer", "literal at sign"])("resumes the same delegation exactly once for a %s", async kind => {
    const response = kind === "literal at sign" ? "可以，保留标题里的 @你了。" : answer;
    const { fx, c, t, original, jobs, rows, diagnostic, replyTo } = await ask();
    const { hub, scripted } = fx;
    const options = { requestId: randomUUID(), topicId: t.id, replyTo: kind === "direct reply" ? replyTo : undefined };
    const first = await (await hub.sendUserMessage(response, options, BG)).status(BG);
    const second = await (await hub.sendUserMessage(response, options, BG)).status(BG);
    expect(second.id).toBe(first.id);
    await waitFor(async () => (await jobs())[0]?.status === "ready" && (await rows()).some(m => m.text.includes("已核对。")),
      { timeoutMs: 4500, diagnose: diagnostic });
    expect(await jobs()).toHaveLength(1);
    const next = (await jobs())[0]!;
    expect(next.id).toBe(original.id);
    expect(next.memberExecution?.memberId).toBe(c.id);
    expect(next.runEpoch).toBeGreaterThan(original.runEpoch);
    const messages = await rows();
    for (const text of ["手机布局已确认。", question, response, "已核对。"]) expect(messages.filter(m => m.text.includes(text))).toHaveLength(1);
    const worker = scripted!.calls.filter(c => c.role === "worker");
    expect(worker).toHaveLength(3);
    expect(lastUserText(worker.at(-1)!.ctx)).toContain(response);
    expect(JSON.stringify(worker)).not.toContain("替换后的伪造指令");
    await expect(hub.sendUserMessage(response, { ...options, requestId: randomUUID(), replyTo }, BG))
      .rejects.toMatchObject({ code: "workspace_question_expired" });
  });

  it("does not resume stopped work through a reply to its previous question", async () => {
    const { fx, t, original, replyTo, jobs } = await ask();
    await fx.hub.stopTicket(original.id, "不再需要", BG);
    await expect(fx.hub.sendUserMessage(answer, { requestId: randomUUID(), topicId: t.id, replyTo }, BG))
      .rejects.toMatchObject({ code: "workspace_question_expired" });
    expect((await jobs()).map(t => t.status)).toEqual(["stopped"]);
  });
});
