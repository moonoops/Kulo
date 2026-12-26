import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { CompactionEntry, MemoryStorage, UserEntry, type ConversationView } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { computeContextThresholds, DEFAULT_COMPACTION_CONFIG } from "../packages/hub/src/config.js";
import { calibrateWireRatio, estimateActiveContextFromContextView, estimateContextFromWatchView } from "../packages/hub/src/context-compaction.js";
import { fitGenerationRequest } from "../packages/hub/src/context-request-budget.js";
import { estimateBudgetTokens } from "../packages/hub/src/context-token-estimate.js";
import { fingerprint } from "../packages/hub/src/model-native-tools.js";
import { createHubFixture, createScriptedModels, sendAndWait, textTurn, toolTurn } from "./helpers/hub-harness.js";

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const route = (window: number) => {
  const { models, providerId, modelId } = createScriptedModels({ models: [{ id: "large", contextWindow: window, maxTokens: 64_000 }] });
  const model = models.getModel(providerId, modelId)!;
  return { model, budget: computeContextThresholds(DEFAULT_COMPACTION_CONFIG, model) };
};

it("budgets a first Chinese transcript before provider measurements and preserves ASCII costs", () => {
  const { model, budget } = route(512_000);
  const system: Message = { role: "system", content: "x".repeat(26_250), timestamp: 1 };
  const rows = Array.from({ length: 140 }, () => user("今天到馆，带好雨伞。".repeat(22) + " floor 3"));
  const first = fitGenerationRequest([system, ...rows], model, budget, 1);
  expect(first.input).toBeGreaterThanOrEqual(38_300);
  expect(first.input).toBeLessThan(41_000);
  expect(calibrateWireRatio(first.input, first.input - 100)).toBe(1);
  const english = [system, user("the visitor log ".repeat(60_000))];
  expect(fitGenerationRequest(english, model, budget, 1).input)
    .toBe(english.reduce((n, m) => n + estimateMessageTokens(m), 0));
});

it("prices a language switch only on the unmeasured suffix, including new tool output", () => {
  const { model, budget } = route(512_000);
  const first = [user("First draft".repeat(6_500))];
  const answer = { ...textTurn("ok"), provider: model.provider, model: model.id, api: model.api };
  answer.usage = { ...answer.usage, input: 16_000, cacheRead: 2_500, cacheWrite: 1_400, output: 100, totalTokens: 20_000 };
  const proof = fingerprint({ messages: first });
  const tool: Message = { role: "toolResult", content: [{ type: "text", text: "测量记录".repeat(2500) }],
    timestamp: 2, toolName: "read", toolCallId: "t1", isError: false };
  const mixed = [user("a".repeat(35_000) + "变更备注".repeat(2500)), tool];
  const all = [...first, answer, ...mixed];
  const fit = fitGenerationRequest(all, model, budget, 1, undefined, proof);
  expect(fit.input).toBeGreaterThanOrEqual(50_000);
  expect(fit.input).toBeLessThan(50_010);
  expect(fitGenerationRequest(all, model, budget, 1.25, undefined, proof).input)
    .toBe(20_000 + Math.ceil((fit.input - 20_000) * 1.25));
  const entries = all.map((m, i) => ({ id: i + 1, kind: "pi." + m.role, model: [m] }));
  const watch = { entries } as unknown as ConversationView;
  const active = { entries, contributions: entries.map(e => e.model), messages: all } as never;
  expect(estimateContextFromWatchView(watch)).toEqual({ source: "usage", tokens: fit.input });
  expect(estimateActiveContextFromContextView(active)).toEqual({ source: "usage", tokens: fit.input });
  // A downgraded route cannot use a larger model's old usage or calibration.
  const reset = { source: "estimate", tokens: estimateBudgetTokens(all) };
  expect(estimateContextFromWatchView(watch, 1, "other/small")).toEqual(reset);
  expect(estimateActiveContextFromContextView(active, 1, "other/small")).toEqual(reset);
  expect(fitGenerationRequest(all, { ...model, id: "small" }, budget, 1, undefined, proof).input).toBe(reset.tokens);
});

it("counts CJK system sections, tool arguments and multipart text without charging image data", () => {
  const { model, budget } = route(512_000);
  const text = "校对清单".repeat(1000);
  const system: Message = { role: "system", content: "work", sections: { docs: text, old: null }, timestamp: 1 };
  const tool = toolTurn("preview", { title: text });
  const media: Message = { role: "user", content: [{ type: "text", text }, { type: "image", mimeType: "image/png", data: "x".repeat(60_000) }], timestamp: 2 };
  const input = fitGenerationRequest([system, tool, media], model, budget, 1).input;
  expect(input).toBeGreaterThanOrEqual(13_370);
  expect(input).toBeLessThan(13_410);
  const toolSystem: Message = { ...system, toolsAdded: [{ name: "lookup", description: text, parameters: { type: "object" } }] };
  const delta = estimateBudgetTokens([toolSystem]) - estimateBudgetTokens([system]);
  expect(delta).toBeGreaterThanOrEqual(4_000);
  expect(delta).toBeLessThan(4_050);
});

it("rechecks the actual downgraded model and rejects oversized new material even with background compaction off", () => {
  const { model, budget } = route(512_000);
  const { model: small, budget: reduced } = route(128_000);
  const chinese = user("场地已定".repeat(33_000));
  expect(fitGenerationRequest([chinese], model, budget, 1).input).toBeGreaterThan(128_000);
  expect(() => fitGenerationRequest([chinese], small, reduced, 1)).toThrow("context_length_exceeded");
  expect(() => fitGenerationRequest([chinese], small, { ...reduced, enabled: false }, 1)).toThrow("context_length_exceeded");
});

it("blocks a dense first request before dispatch and serves a smaller retry after a real Durable cut", async () => {
  const sent: number[] = [];
  const { hub } = await createHubFixture({ hubInit: { storage: new MemoryStorage() }, scripted: {
    models: [{ id: "route", contextWindow: 128_000, maxTokens: 8192 }],
  }, respond(req) {
    if (JSON.stringify(req.messages[0]).includes("You are a context summarization assistant.")) return "用户修订了时间。";
    sent.push(req.messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)).join("").length);
    return "已核对";
  } });
  const cv = hub.rootConversation;
  await cv.commit(async tx => {
    for (let i = 0; i < 14; ++i) await tx.appendEntry(UserEntry, cv.id, { model: [user("现场清单".repeat(2500))] });
  }, ctx);
  const report = await sendAndWait(hub, "继续核对");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toBeLessThan(110_000);
  expect(report.status).toBe("done");
  expect((await cv.context(ctx)).head?.kind).toBe(CompactionEntry.kind);
});

it("preserves the transcript and never sends an over-window single turn with no legal cut", async () => {
  let calls = 0;
  const { hub } = await createHubFixture({ hubInit: { storage: new MemoryStorage() }, scripted: {
    models: [{ id: "small", contextWindow: 32_768, maxTokens: 8_192 }],
  }, respond: () => { calls++; return "unexpected"; } });
  const original = "本次补充".repeat(9_000);
  const result = await sendAndWait(hub, original);
  expect(result.status).toBe("unanswered");
  expect(calls).toBe(0);
  const after = await hub.rootConversation.context(ctx);
  expect(after.head).toBeUndefined();
  expect(JSON.stringify(after.messages).includes(original)).toBe(true);
});
