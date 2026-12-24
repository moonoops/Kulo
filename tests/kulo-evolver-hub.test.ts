import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { UiCardSnapshot } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { SORTER_BASELINE } from "../packages/hub/src/assistant-state.js";
import { EvolverDoc } from "../packages/hub/src/evolver.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { UiCardsDoc } from "../packages/hub/src/ui-cards.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import {
  collectContextTools, configureFauxBackground, createHubFixture, extractSystemText, lastUserText,
  sendAndWait, toolResults, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";

describe("Evolver built-in Hub conversation", () => {
  it("uses the real tool, three direct model bindings and original conversation cards, including rollback after disabling", async () => {
    const app = "example.calendar";
    const guidance = "日程调整引起时间变动时提醒用户。";
    const models = [{ id: "test-model" }, { id: "sorter" }, { id: "proposer" }];
    const calls: string[] = [];
    const results: string[] = [];
    let command: Record<string, unknown> | undefined;
    const { hub, scripted } = await createHubFixture({
      prefix: "kulo-evolver-ui", config: { model: { subscriptionModels: { openai: models } } },
      scripted: {
        models,
        respond: (ctx, call) => {
          const system = extractSystemText(ctx);
          if (system.includes("Kulo event sorter")) {
            calls.push(call.model.id);
            expect(collectContextTools(ctx).size).toBe(0);
            const notify = system.includes(guidance) && lastUserText(ctx).includes("changed");
            return JSON.stringify({ title: "会议", digest: "会议日程", category: "schedule", situationKey: "calendar",
              urgency: "normal", disposition: notify ? "notify_brain" : "archive", matchedRuleIds: [] });
          }
          if (system.includes("Improve only the short semantic guidance")) {
            calls.push(call.model.id);
            expect(collectContextTools(ctx).size).toBe(0);
            return JSON.stringify({ instructions: guidance });
          }
          if (system.includes("评议一次提醒分拣对照")) {
            calls.push(call.model.id);
            expect(collectContextTools(ctx).size).toBe(0);
            return JSON.stringify({ advice: "小样本中有所改善。" });
          }
          if (call.role === "ambient") return "ok";
          const tool = toolResults(ctx, "kulo_evolve").at(-1);
          if (tool) {
            results.push(toolResultText(tool));
            return "请核对原会话中的操作。";
          }
          if (!command) return "ok";
          if (!collectContextTools(ctx).has("kulo_evolve") && !toolResults(ctx, "tool_search").length) {
            return toolTurn("tool_search", { query: "kulo_evolve" });
          }
          return toolTurn("kulo_evolve", command);
        },
      },
    });
    await configureFauxBackground(hub, "openai", "sorter");
    await hub.configureAssistantNotifications({ enabled: true });
    const member = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    const selected = await hub.collaboration.saveAgent({ ...member, assistant: {
      defaultProvider: "openai", defaultModel: "proposer", thinkingLevel: "off",
    } });
    const topic = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![selected.topicId]!;
    const rows = async () => hub.uiCards.snapshot(topic.conversationId);
    const pick = async (button: string) => {
      const cards = await rows();
      const card = cards.find(c => c.status === "ready" && c.actions.some(a => a.label === button));
      expect(card, JSON.stringify({ cards: cards.map(c => [c.title, c.status, c.actions.map(a => a.label), c.resultSummary]), results })).toBeDefined();
      return card!;
    };
    const click = async (c: UiCardSnapshot, label: string) => {
      const actionId = c.actions.find(a => a.label === label)!.id;
      return hub.submitUiAction({ cardId: c.cardId, actionId, revision: c.revision, commandId: randomUUID(), values: {} });
    };
    const send = async (text: string, input: Record<string, unknown>) => {
      command = input;
      const count = results.length;
      const state = await sendAndWait(hub, text, { topicId: selected.topicId, requestId: randomUUID() });
      command = undefined;
      expect(state.status).toBe("done");
      expect(results.length, JSON.stringify(results)).toBeGreaterThan(count);
      expect(results.at(-1)).toContain("authorization");
    };
    const record = async (body: string) => {
      const { inserted } = await hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
        events: [makeConnectorEvent({ appId: app, appLabel: "日程", threadHint: body, body })],
      }), s => s);
      hub.assistantSorter.enqueue(inserted);
      await hub.assistantSorter.flushAll();
      return (await hub.assistantLedger.sorterHistory({ eventIds: [inserted[0]!.id] }))[0]!;
    };
    const marker = "training changed", removedEvents: string[] = [];
    let feedbackCard = "";
    for (const [body, wanted] of [["ordinary control", false], ["validation changed", true], [marker, true]] as const) {
      const row = await record(body);
      expect(row.decision.modelVersion).toBe("openai/sorter");
      await send(wanted ? "这条应该提醒" : "这条应该静默", {
        action: "feedback", digest_ids: [row.digest.id], expected_rule_ids: [], expected_notify: wanted,
      });
      const authorization = await pick("授权");
      expect(authorization.originConversationId).toBe(topic.conversationId);
      expect(JSON.stringify(authorization.spec)).toContain(body);
      if (body === marker) {
        removedEvents.push(...row.digest.eventIds);
        feedbackCard = authorization.cardId;
      }
      const receipt = await click(authorization, "授权");
      expect(receipt.card?.resultSummary).toBe("已授权");
    }
    const feedback = await hub.harness.snapshot(EvolverDoc, BG);
    expect(Object.keys(feedback!.labels)).toHaveLength(3);
    expect((await rows()).filter(c => c.status === "submitted" && !c.actions.length)).toHaveLength(3);
    const service = hub._rt.specialists.evolver;
    expect(calls).toEqual(["sorter", "sorter", "sorter"]);
    await send("对照当前策略和候选，最多八次", { action: "experiment", app_id: app, max_calls: 8 });
    const request = await pick("授权");
    expect(JSON.stringify(results)).not.toContain(marker);
    expect(JSON.stringify(scripted!.calls.filter(c => c.modelId !== "sorter"))).not.toContain(marker);
    expect(JSON.stringify(await hub.uiCards.snapshot(hub.rootConversation.id))).not.toContain(marker);
    expect(JSON.stringify(request.spec)).toContain("openai/proposer");
    expect(JSON.stringify(request.spec)).toContain("openai/sorter");
    expect((await click(request, "授权")).card?.resultSummary).toBe("已授权");
    await service.drain();
    expect(calls.slice(3)).toEqual(["proposer", ...Array(6).fill("sorter"), "test-model"]);
    const proposal = await pick("采纳");
    expect(proposal.actions.map(a => a.label)).toEqual(["采纳", "拒绝", "暂缓"]);
    expect(JSON.stringify(proposal.spec)).toContain("小样本中有所改善");
    expect((await click(proposal, "采纳")).card?.resultSummary).toBe("已采纳");
    const active = await service.getSorterPolicy(app);
    expect(active.instructions).toBe(guidance);
    expect((await record("after approval")).decision.policyVersion).toBe(active.version);
    const rollback = await pick("回退");
    await send("每周五下午三点复盘，最多十次调用", { action: "schedule", app_id: app, days: 7,
      schedule_kind: "weekly", hour: 15, minute: 0, days_of_week: [5], timezone: "Asia/Shanghai", max_calls: 10 });
    const scheduleCard = await pick("授权");
    const schedule = async () => (await hub.ongoingTasks.list()).tasks.find(t => t.title === "分拣复盘");
    expect(await schedule()).toBeUndefined();
    expect((await click(scheduleCard, "授权")).card?.resultSummary).toBe("已授权");
    expect(await schedule()).toMatchObject({ enabled: true });
    await hub.collaboration.saveAgent({ ...selected, enabled: false });
    expect(await schedule()).toMatchObject({ enabled: false });
    expect(await service.getSorterPolicy(app)).toEqual(active);
    await expect(sendAndWait(hub, "再做一次", { topicId: selected.topicId })).rejects.toThrow();
    const used = calls.length;
    expect((await click(rollback, "回退")).card?.resultSummary).toBe("已回退");
    expect(calls).toHaveLength(used);
    expect(await service.getSorterPolicy(app)).toEqual(SORTER_BASELINE);
    expect((await record("after rollback")).decision.policyVersion).toBe(SORTER_BASELINE.version);
    const conv = await hub.harness.conversation(topic.conversationId as ConversationId, BG);
    expect(JSON.stringify((await conv!.entries({}, 200, undefined, BG)).items)).not.toContain(marker);
    expect(JSON.stringify(await hub.harness.snapshot(UiCardsDoc, BG))).toContain(marker);
    await hub.assistantLedger.deleteEvents(removedEvents);
    expect((await hub.uiCards.get(feedbackCard))?.title).toBe("相关案例已删除");
    expect(JSON.stringify(await hub.harness.snapshot(UiCardsDoc, BG))).not.toContain(marker);
    expect(JSON.stringify(await hub.harness.snapshot(EvolverDoc, BG))).not.toContain(marker);
    expect(JSON.stringify((await conv!.entries({}, 200, undefined, BG)).items)).not.toContain(marker);
  });
});
