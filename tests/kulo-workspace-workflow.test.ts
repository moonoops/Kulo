import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { explicitMemberProject } from "../packages/hub/src/workspace-executor.js";
import { allToolResultsText, allUserText, createHubFixture, extractSystemText, reportTurn, toolTurn, type HubFixture, type ScriptedHandler } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";
import { picked } from "./selected-mentions.js";

const models = [{ id: "test-model" }, { id: "coder-api" }, { id: "designer-api" }];
const assign = (id: string, key: string) => toolTurn("kulo_dispatch", {
  command_id: key, title: "设置", goal: "在授权范围内完成指定部分", scope: "设置页", member_id: id, inline_wait_ms: 0,
});
const jobs = async (fx: HubFixture) => Object.values((await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
const traces = (fx: HubFixture) => fx.scripted!.calls.map(c => [c.role, c.modelId, allToolResultsText(c.ctx).slice(-150)]);
const until = (fx: HubFixture, done: () => Promise<boolean>) => waitFor(done, { timeoutMs: 7000, diagnose: async () => ({
  calls: traces(fx), tasks: (await jobs(fx)).map(t => [t.status, t.memberExecution?.name, t.latestReport?.summary, t.finalRelay?.state]),
}) });
const messages = async (fx: HubFixture, tid = "root") => (await fx.hub.getTopicView(tid, BG)).messages;
async function scenario(orchestrator: ScriptedHandler, worker: ScriptedHandler) {
  const fx = await createHubFixture({
    config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } },
    scripted: { models }, enableLocalEnv: true, worker, orchestrator,
  });
  const save = (name: string) => fx.hub.collaboration.saveAgent({
    name, memory: "private-note-" + name, instructions: "duty-" + name,
    assistant: { defaultProvider: "openai", defaultModel: name.toLowerCase() + "-api", thinkingLevel: "off" },
  });
  const coder = await save("Coder"), designer = await save("Designer");
  return { fx, coder, designer };
}

describe("delegated work shared by one user message", () => {
  it("returns both verified parallel results to Kulo in one review, once", async () => {
    const gate = createGate();
    let left = "", right = "";
    const { fx, coder, designer } = await scenario([
      () => assign(left, "left"), () => assign(right, "right"), "我来汇总。", "结果汇总完成",
    ], async (_, call) => {
      if (call.model.id === "designer-api") await gate.promise;
      return reportTurn(call.model.id === "designer-api" ? "layout-receipt" : "code-receipt");
    });
    left = coder.id; right = designer.id;
    const send = () => fx.hub.sendUserMessage("你安排 Coder 检查代码，Designer 检查布局，最后一起交付。", { topicId: "root", requestId: "joint" }, BG);
    await send();
    await until(fx, async () => (await jobs(fx)).length === 2 && (await jobs(fx)).some(t => t.status === "ready"));
    expect((await messages(fx)).some(m => m.text.includes("结果汇总完成"))).toBe(false);
    gate.resolve();
    await until(fx, async () => (await messages(fx)).some(m => m.text.includes("结果汇总完成")));
    await send();
    await until(fx, async () => (await jobs(fx)).every(t => t.finalRelay?.state === "submitted" && !t.finalRelayPending));
    const reviews = fx.scripted!.calls.filter(c => c.role === "orchestrator" && allUserText(c.ctx).includes("[KULO_WORKER_RELAY]"));
    expect(reviews).toHaveLength(1);
    for (const receipt of ["layout-receipt", "code-receipt"]) expect(allUserText(reviews[0]!.ctx)).toContain(receipt);
    expect((await messages(fx)).filter(m => m.text.includes("结果汇总完成"))).toHaveLength(1);
    expect((await jobs(fx)).map(t => t.runEpoch)).toEqual([1, 1]);
  });

  it("rejects premature execution then passes the approved design alone on relay", async () => {
    const gate = createGate();
    let first = "", second = "";
    const { fx, coder, designer } = await scenario([
      () => assign(first, "design"), () => assign(second, "too-soon"), "等定稿。", () => assign(second, "code"), "在实现。", "实现完成",
    ], async (_, call) => {
      if (call.model.id === "designer-api") {
        await gate.promise;
        return reportTurn("设计完成", { deliverable: "layout-final-42" });
      }
      return reportTurn("code-receipt");
    });
    first = designer.id; second = coder.id;
    await fx.hub.sendUserMessage("你安排 Designer 定布局，Coder 按定稿实现，最后给我一份结果。", { topicId: "root", requestId: "ordered" }, BG);
    await until(fx, async () => (await messages(fx)).some(m => m.text.includes("等定稿")));
    expect(await jobs(fx)).toHaveLength(1);
    expect(JSON.stringify(traces(fx))).toContain("上一步");
    gate.resolve();
    await until(fx, async () => (await messages(fx)).some(m => m.text.includes("实现完成")));
    const tasks = await jobs(fx);
    expect(tasks.map(t => t.commandId)).toEqual(["design", expect.stringMatching(/^relay-advance:/)]);
    expect(JSON.stringify(traces(fx))).toMatch(/验收回合禁止模型自行新建派单|rework_same_ticket/);
    expect(tasks[1]!.memberExecution?.sourceEntryId).toBe(tasks[0]!.memberExecution?.sourceEntryId);
    const ctx = fx.scripted!.calls.find(c => c.modelId === "coder-api" && c.role === "worker")!.ctx;
    expect(allUserText(ctx)).toContain("layout-final-42");
    expect(JSON.stringify(ctx)).not.toContain("private-note-Designer");
  });

  it("restores the original speaker after a different member has answered", async () => {
    const gate = createGate();
    let id = "";
    const { fx, coder, designer } = await scenario([() => assign(id, "group"), "正在核对。", "我建议保留布局", "核对结束"], async () => {
      await gate.promise; return reportTurn("group-evidence");
    });
    id = coder.id;
    const topic = await fx.hub.collaboration.saveTopic({ title: "工作", members: [coder.id, designer.id] });
    const send = (text: string, target: typeof coder, requestId: string) =>
      fx.hub.sendUserMessage(text, { topicId: topic.id, requestId, ...picked(text, target) }, BG);
    await (await send("@Coder 核对设置页", coder, "one")).wait(BG);
    try {
      await send("@Designer 说说布局", designer, "two");
      // A group delivery receipt can precede model completion. Release the
      // original worker only after the intervening public reply is visible.
      await until(fx, async () => (await messages(fx, topic.id)).some(m => m.author?.id === designer.id && m.text === "我建议保留布局"));
    } finally { gate.resolve(); }
    await until(fx, async () => (await messages(fx, topic.id)).some(m => m.text.includes("核对结束")));
    const msgs = (await messages(fx, topic.id)).filter(m => m.role === "assistant" && m.text.trim());
    expect(msgs.map(m => m.author?.id)).toEqual([coder.id, designer.id, coder.id]);
    const input = (await messages(fx, topic.id)).find(m => m.requestId === "one")!;
    expect(msgs.at(-1)?.workspaceSourceMessageId).toBe(input.id);
    const final = fx.scripted!.calls.filter(c => c.role === "orchestrator").at(-1)!;
    expect(final.modelId).toBe("coder-api");
    expect(extractSystemText(final.ctx)).toContain("duty-Coder");
    expect(await messages(fx)).toHaveLength(0);
  });

  it("binds only an exact user-supplied project identifier or directory in private chat", () => {
    const project = { id: "p-1", workspaceDir: "/tmp/a", deviceId: "local" };
    const match = (s: string) => explicitMemberProject(s, [project], () => true);
    expect(match("请比较 (/tmp/a) 的流程")).toBe("p-1");
    expect(match("用「p-1」")).toBe("p-1");
    for (const s of ["用 p-12", "用 /tmp/ab", "用 /tmp/a/../b", "访问 /other/tmp/a"]) expect(match(s)).toBeUndefined();
  });
});
