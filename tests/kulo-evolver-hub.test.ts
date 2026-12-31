import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { UiCardSnapshot } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { SORTER_BASELINE } from "../packages/hub/src/assistant-state.js";
import { EvolverDoc } from "../packages/hub/src/evolver.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { UiCardsDoc } from "../packages/hub/src/ui-cards.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { createDeferred, createGate, useTempDir } from "./helpers/temp-env.js";
import {
  collectContextTools, configureFauxBackground, createHubFixture, extractSystemText, lastUserText,
  sendAndWait, toolResults, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";

const owner = vi.hoisted(() => vi.fn(async (_review: { diff: string; scope: { operation: string; sourceDigest: string } }) => true));
vi.mock("../packages/hub/src/customization-owner.js", () => ({ desktopReviewOwner: () => owner }));

describe("Evolver built-in Hub conversation", () => {
  it.each(["cancel", "rebind-before", "rebind-during", "schedule"])("reports the actual host decision for a Web draft (%s)", async mode => {
    const { hub } = await createHubFixture({
      config: { customization: { dataDir: useTempDir(), appRoot: useTempDir(), sourceRoot: useTempDir(), nodePath: process.execPath } },
      scripted: { models: [{ id: "test-model" }], respond: (ctx, call) => {
        if (call.role === "ambient" || !lastUserText(ctx).includes("看界面差异") || toolResults(ctx, "kulo_customization").length) return "ok";
        expect(collectContextTools(ctx)).toContain("kulo_customization");
        return toolTurn("kulo_customization", { action: "validate", request: JSON.stringify({ session_id: "web" }) });
      } },
    });
    const requested = createDeferred<void>(), release = createGate();
    const effects: string[] = [];
    const executeReview = vi.fn(async (_id, _caller, scope, beforeExecute) => {
      if (scope.operation === "apply") {
        if (mode === "cancel") throw new Error("已取消本机确认。本次未执行，已保留副本。");
        if (mode === "rebind-during") { requested.resolve(); await release.promise; }
      }
      await beforeExecute();
      effects.push(scope.operation);
      return { status: scope.operation === "apply" ? "pending" : "validated" };
    });
    const scope = { operation: "validate", sourceDigest: "source", baseReleaseId: "r1", baseHash: "old" };
    vi.spyOn(hub, "customizationService").mockResolvedValue({
      review: async () => ({
        id: "web", summary: "调整颜色", revision: 2, changedFiles: ["packages/web/src/kulo.css"], diff: "-old\n+blue",
        scope: executeReview.mock.calls.length ? { ...scope, operation: "apply", artifact: { hash: "built", checks: ["test"] } } : scope,
      }),
      executeReview, close: vi.fn(async () => {}),
    } as never);
    const member = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
    const agent = await hub.collaboration.saveAgent({ ...member, enabled: true, assistant: {
      defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off",
    } });
    const topic = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![agent.topicId]!;
    const ready = async () => (await hub.uiCards.snapshot(topic.conversationId)).find(c => c.status === "ready")!;
    const click = (c: UiCardSnapshot, label: string) => hub.submitUiAction({
      cardId: c.cardId, actionId: c.actions.find(a => a.label === label)!.id,
      revision: c.revision, commandId: randomUUID(), values: {},
    });
    await sendAndWait(hub, "看界面差异", { topicId: topic.id, requestId: randomUUID() });
    const draft = await ready();
    expect(JSON.stringify(draft)).toContain("+blue");
    expect(executeReview).not.toHaveBeenCalled();
    expect((await click(draft, "仅验证")).card?.resultSummary).toContain("尚未安排生效");
    const apply = await ready();
    expect(apply.cardId).not.toBe(draft.cardId);
    expect(JSON.stringify(apply)).toContain("built");
    const rebind = async () => {
      const disabled = await hub.collaboration.saveAgent({ ...agent, enabled: false });
      await hub.collaboration.saveAgent({ ...disabled, enabled: true });
    };
    if (mode === "rebind-before") {
      await rebind();
      await expect(click(apply, "安排生效")).rejects.toMatchObject({ code: "customization_review_changed" });
      expect(executeReview).toHaveBeenCalledTimes(1);
    } else {
      const response = click(apply, "安排生效");
      if (mode === "rebind-during") {
        await requested.promise;
        try { await rebind(); } finally { release.resolve(); }
      }
      const summary = (await response).card?.resultSummary;
      expect(summary).toContain(mode === "schedule" ? "当前版本未切换" : "本次未执行");
      expect((await hub.uiCards.get(apply.cardId))?.resultSummary).toEqual(summary);
      expect((await hub.actionConfirmations.getByCardId(apply.cardId))?.effect)
        .toBe(mode === "schedule" ? "confirmed" : "failed_pre_dispatch");
    }
    expect(effects).toEqual(mode === "schedule" ? ["validate", "apply"] : ["validate"]);
  });

  it.each(["automatic", "specified", "stop"] as const)("uses the real tool and original conversation cards for %s trials", async mode => {
    owner.mockReset();
    const desktop = mode !== "automatic";
    const app = "example.calendar";
    const guidance = "日程调整引起时间变动时提醒用户。";
    const models = [{ id: "test-model" }, { id: "sorter" }, { id: "proposer" }];
    const calls: string[] = [];
    const results: string[] = [];
    const foreground = createDeferred<void>(), release = createGate();
    let command: Record<string, unknown> | undefined;
    const { hub, scripted } = await createHubFixture({
      prefix: "kulo-evolver-ui", config: {
        ...(desktop ? { customization: { trustedRoot: useTempDir(), dataDir: useTempDir(), appRoot: useTempDir(), nodePath: process.execPath } } : {}),
        model: { subscriptionModels: { openai: models } },
      },
      scripted: {
        models,
        respond: (ctx, call) => {
          const system = extractSystemText(ctx);
          if (system.includes("Kulo event sorter")) {
            calls.push(call.model.id);
            expect(collectContextTools(ctx).size).toBe(0);
            if (lastUserText(ctx).includes("missing decision")) return "invalid";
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
          if (lastUserText(ctx).includes("先陪我聊两句")) {
            foreground.resolve();
            return release.promise.then(() => "我在。");
          }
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
    const selected = await hub.collaboration.saveAgent({ ...member, enabled: true, assistant: {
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
    const cancelOnce = async (c: UiCardSnapshot, label: string) => {
      const input = { cardId: c.cardId, actionId: c.actions.find(a => a.label === label)!.id,
        revision: c.revision, commandId: randomUUID(), values: {} };
      const n = owner.mock.calls.length;
      owner.mockResolvedValueOnce(false);
      for (let i = 0; i < 2; i++) await expect(hub.submitUiAction(input)).rejects.toMatchObject({ code: "decision_owner_cancelled" });
      expect(owner).toHaveBeenCalledTimes(n + 1);
      expect((await hub.uiCards.get(c.cardId))?.status).toBe("ready");
    };
    const send = async (text: string, input: Record<string, unknown>, phase = "authorization") => {
      command = input;
      const count = results.length;
      const state = await sendAndWait(hub, text, { topicId: selected.topicId, requestId: randomUUID() });
      command = undefined;
      expect(state.status).toBe("done");
      expect(results.length, JSON.stringify(results)).toBeGreaterThan(count);
      expect(results.at(-1)).toContain(phase);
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
    if (mode === "specified") {
      await send("就按刚讨论的这句试一次，最多七次调用", {
        action: "experiment", app_id: app, max_calls: 7, candidate_instructions: guidance,
      });
    } else await send("对照当前策略和候选，最多八次", { action: "experiment", app_id: app, max_calls: 8 });
    const request = await pick("授权");
    expect(JSON.stringify(results)).not.toContain(marker);
    expect(JSON.stringify(scripted!.calls.filter(c => c.modelId !== "sorter"))).not.toContain(marker);
    expect(JSON.stringify(await hub.uiCards.snapshot(hub.rootConversation.id))).not.toContain(marker);
    if (mode === "specified") {
      expect(JSON.stringify(request.spec)).not.toContain("openai/proposer");
      expect(JSON.stringify(request.spec)).toContain(guidance);
      expect(JSON.stringify(request.spec)).toContain(SORTER_BASELINE.instructions);
    } else expect(JSON.stringify(request.spec)).toContain("openai/proposer");
    expect(JSON.stringify(request.spec)).toContain("openai/sorter");
    expect(owner).not.toHaveBeenCalled();
    if (mode === "specified") {
      await cancelOnce(request, "授权");
      expect(calls.slice(3)).toEqual([]);
      await send("上次试验启动了吗？", { action: "status" }, "已取消本机确认");
      expect(owner.mock.calls[0]![0].diff).toContain(guidance);
      expect(owner.mock.calls[0]![0].diff).toContain("7 次");
    }
    let stop: UiCardSnapshot | undefined;
    const chat = sendAndWait(hub, "先陪我聊两句", { topicId: "root", requestId: randomUUID() });
    try {
      await Promise.race([foreground.promise, chat.then(() => { throw new Error("expected an active root conversation"); })]);
      expect((await click(request, "授权")).card?.resultSummary).toBe("已授权");
      await Promise.race([service.drain(), delay(100)]);
      expect(calls.slice(3)).toEqual([]);
      if (mode !== "automatic") {
        const runs = (await hub.harness.snapshot(EvolverDoc, BG))!.runs;
        const live = Object.values(runs).find(r => r.phase === "running")!;
        await send("先给我看下怎么停止这次试验", { action: "review", id: live.id }, "running");
        stop = await pick("停止本次试验");
        expect(stop.actions).toHaveLength(1);
        expect(stop.originConversationId).toBe(topic.conversationId);
        if (mode === "stop") {
          expect((await click(stop, "停止本次试验")).card?.resultSummary).toContain("已停止");
          expect((await hub.harness.snapshot(EvolverDoc, BG))!.runs[live.id]?.phase).toBe("interrupted");
        }
      }
    } finally {
      release.resolve();
      await chat;
    }
    await service.drain();
    if (mode === "stop") {
      expect(calls.slice(3)).toEqual([]);
      expect(await service.getSorterPolicy(app)).toEqual(SORTER_BASELINE);
      expect((await rows()).some(c => c.status === "ready")).toBe(false);
      expect(owner.mock.calls.map(([r]) => r.scope.operation)).toEqual(["experiment"]);
      return;
    }
    if (stop) expect((await hub.uiCards.get(stop.cardId))?.status).toBe("cancelled");
    expect(calls.slice(3)).toEqual([...(mode === "automatic" ? ["proposer"] : []), ...Array(6).fill("sorter"), "test-model"]);
    expect(await service.getSorterPolicy(app)).toEqual(SORTER_BASELINE);
    const proposal = await pick("采纳");
    const plan = Object.values((await hub.harness.snapshot(EvolverDoc, BG))!.runs).find(r => r.phase === "proposed")!;
    await send("给我一份能带去讨论的对照结果", { action: "status", id: plan.id }, "proposed");
    const report = JSON.parse(results.at(-1)!).runs[0];
    expect(report.comparison).toMatchObject({
      baseline: { correct: 1, total: 3 }, candidate: { correct: 3, total: 3 },
      validation: 2, validationBaseline: 1, validationCandidate: 2,
      improved: 2, regressed: 0, unlabelledChanges: 0,
    });
    expect(report.armUsage).toMatchObject({ baseline: expect.any(String), candidate: expect.any(String) });
    expect(JSON.stringify(report)).not.toMatch(/dig-|training changed|validation changed|ordinary control|openai\/sorter/);
    expect(JSON.stringify(report)).not.toContain(guidance);
    expect(proposal.actions.map(a => a.label)).toEqual(["采纳", "拒绝", "暂缓"]);
    expect(JSON.stringify(proposal.spec)).toContain("小样本中有所改善");
    expect(JSON.stringify(proposal.spec)).toContain(guidance);
    expect(JSON.stringify(proposal.spec)).toContain(SORTER_BASELINE.instructions);
    if (desktop) {
      await cancelOnce(proposal, "采纳");
      expect(await service.getSorterPolicy(app)).toEqual(SORTER_BASELINE);
      expect(owner.mock.calls.at(-1)![0].diff).toContain("小样本中有所改善");
    }
    expect((await click(proposal, "采纳")).card?.resultSummary).toBe("已采纳");
    const active = await service.getSorterPolicy(app);
    expect(active.instructions).toBe(guidance);
    const activeId = Object.values((await hub.harness.snapshot(EvolverDoc, BG))!.active)[0]!;
    const status = async () => {
      await send("这个方案实际用过吗", { action: "status", id: activeId }, "adopted");
      return JSON.parse(results.at(-1)!).runs[0];
    };
    expect(await status()).toMatchObject({ current: true, lastDispatch: null });
    if (mode === "specified") {
      const failed = await record("missing decision");
      expect((await status()).lastDispatch).toEqual({
        at: failed.recognizedAt, policyUsed: false, modelMatches: true, outcome: "unresolved",
      });
    }
    const actual = await record("after approval");
    expect(actual.decision.policyVersion).toBe(active.version);
    const observed = await status();
    expect(observed.lastDispatch).toEqual({
      at: actual.recognizedAt, policyUsed: true, modelMatches: true, outcome: actual.outcome,
    });
    expect(JSON.stringify(observed)).not.toMatch(/after approval|openai\/sorter|会议日程/);
    await send("汇总最近几次", { action: "status" }, "adopted");
    expect(results.at(-1)).not.toMatch(/lastDispatch|"comparison"/);
    const rollback = await pick("回退");
    await send("每周五下午三点复盘，最多十次调用", { action: "schedule", app_id: app, days: 7,
      schedule_kind: "weekly", hour: 15, minute: 0, days_of_week: [5], timezone: "Asia/Shanghai", max_calls: 10 });
    const scheduleCard = await pick("授权");
    const schedule = async () => (await hub.ongoingTasks.list()).tasks.find(t => t.title === "分拣复盘");
    expect(await schedule()).toBeUndefined();
    if (desktop) {
      await cancelOnce(scheduleCard, "授权");
      expect(await schedule()).toBeUndefined();
      expect(owner.mock.calls.at(-1)![0].diff).toContain("10 次");
    }
    expect((await click(scheduleCard, "授权")).card?.resultSummary).toBe("已授权");
    expect(await schedule()).toMatchObject({ enabled: true });
    await hub.collaboration.saveAgent({ ...selected, enabled: false });
    expect(await schedule()).toMatchObject({ enabled: false });
    expect(await service.getSorterPolicy(app)).toEqual(active);
    await expect(sendAndWait(hub, "再做一次", { topicId: selected.topicId })).rejects.toThrow();
    const used = calls.length;
    if (desktop) {
      await cancelOnce(rollback, "回退");
      expect(await service.getSorterPolicy(app)).toEqual(active);
    }
    expect((await click(rollback, "回退")).card?.resultSummary).toBe("已回退");
    if (desktop) {
      const all = owner.mock.calls.map(([r]) => r);
      expect(all.map(r => r.scope.operation)).toEqual(["experiment", "adopt", "schedule", "rollback"].flatMap(op => [op, op]));
      expect(new Set(all.map(r => r.scope.sourceDigest)).size).toBe(4);
      expect(all.at(-1)!.diff).toContain(guidance);
      expect(all.every(r => r.diff.includes(app) && !r.diff.includes(marker))).toBe(true);
    } else expect(owner).not.toHaveBeenCalled();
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
    if (mode === "specified") {
      expect(JSON.stringify(await hub.harness.snapshot(EvolverDoc, BG))).not.toContain(guidance);
      expect(JSON.stringify(await hub.harness.snapshot(UiCardsDoc, BG))).not.toContain(guidance);
    }
    expect(JSON.stringify((await conv!.entries({}, 200, undefined, BG)).items)).not.toContain(marker);
  });
});
