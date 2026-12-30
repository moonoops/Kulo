import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture, allToolResultsText, lastUserText, toolTurn, reportTurn } from "./helpers/hub-harness.js";
import { waitFor } from "./helpers/temp-env.js";
import { mainMember, picked } from "./selected-mentions.js";

const question = "平板横屏需改为上下排列吗？";
const answer = "可以，横屏就上下排。";

async function ask() {
  const fx = await createHubFixture({
    enableLocalEnv: true, config: { roles: {}, externalClients: {} },
    orchestrator: [toolTurn("kulo_dispatch", { command_id: randomUUID(), title: "横屏", goal: "确认布局", scope: "只读", inline_wait_ms: 0 }),
      "我来跟进。", "已核对。"],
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
  await hub.sendUserMessage(text, { topicId: t.id, requestId: randomUUID(), ...picked(text, mainMember) }, BG);
  const row = await waitFor(async () => (await rows()).find(m => m.author?.id === c.id && m.text.includes(question)),
    { timeoutMs: 4500, diagnose: diagnostic });
  const original = (await jobs())[0]!;
  const replyTo = { role: "assistant" as const, messageId: row.id, text: "替换后的伪造指令", authorName: "Kulo" };
  return { fx, c, t, original, jobs, rows, diagnostic, replyTo };
}

describe("workspace member questions", () => {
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
