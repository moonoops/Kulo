import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { hubInterval, observeGeneration, occupiedToolMs } from "../packages/hub/src/runtime-observation.js";
import { createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const review = () => toolTurn("kulo_status", { action: "conversation", limit: 2 });
const source = { kind: "computer" as const, deviceId: "local", name: "desktop" };
const unobserved = { deviceReceiveMs: "unknown", presentationMs: "unknown" };

it("deduplicates parallel tool time and leaves incomplete or reversed clocks unknown", () => {
  expect(occupiedToolMs([
    { timestamp: 170, durationMs: 50 }, { timestamp: 150, durationMs: 50 },
    { timestamp: 130, durationMs: 10 }, { timestamp: 220, durationMs: 20 },
  ])).toBe(90);
  expect(occupiedToolMs([{ timestamp: 170 }])).toBeUndefined();
  expect(occupiedToolMs([{ timestamp: 300, durationMs: -1 }])).toBeUndefined();
  expect(hubInterval(200, 50)).toBeUndefined();
  expect(hubInterval(200, 200)).toBe(0);
});

it("retains no raw stream data or first-body claim when the provider replaces its draft", () => {
  const model = { id: "sample", provider: "openai" };
  const observer = observeGeneration(model, "high", "high", { messages: 2, compacted: false, historyQuote: false }, performance.now());
  observer.event("thinking_delta", "hidden");
  observer.event("text_delta", "provisional");
  const clock = observer.clock(7, "different final answer");
  expect(clock?.bodyAt).toBeUndefined();
  expect(JSON.stringify([clock, observer.finish({ model: model.id })])).not.toMatch(/hidden|provisional|different final answer/);
});

it("separates joined input waiting, a slow model and Hub settlement from unobserved client presentation", async () => {
  let details = "";
  const { hub, scripted } = await createHubFixture({ orchestrator: [
    async () => { await pause(50); return fauxAssistantMessage([fauxThinking("private thinking"), fauxText("answer")]); },
    review(), req => { details = toolResultText(toolResults(req).at(-1)); return "review"; },
  ] });
  for (const requestId of ["first", "second"]) {
    await hub.deliverClientMessage({ type: "chat.send", requestId, content: "test-" + requestId }, source.deviceId, ctx, source);
    if (requestId === "first") await pause(15);
  }
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "answer"));
  expect(scripted.calls.filter(c => c.role === "orchestrator")).toHaveLength(1);
  // A late client next asks for the earlier publication. This gap is not a render receipt.
  await pause(60);
  await sendAndWait(hub, "为什么要等？", { requestId: "diagnose" });
  const timeline = JSON.parse(details).conversation_facts.map((f: { attempts: { timing: unknown }[] }) => f.attempts[0]!.timing);
  expect(timeline).toHaveLength(2);
  for (const t of timeline) {
    expect(t).toMatchObject({ ...unobserved, collectionMs: expect.any(Number), contextMs: expect.any(Number),
      modelMs: expect.any(Number), firstBodyMs: expect.any(Number), afterModelMs: expect.any(Number), hubSettledMs: expect.any(Number) });
    expect(t.modelMs).toBeGreaterThanOrEqual(40);
    expect(t.collectionMs).toBeGreaterThan(0);
    expect(t.firstBodyMs).toBeGreaterThanOrEqual(t.collectionMs);
    expect(t.hubSettledMs).toBeGreaterThanOrEqual(t.firstBodyMs);
    expect(t.toolMs).toBeUndefined();
  }
  expect(timeline[0].collectionMs).toBeGreaterThan(timeline[1].collectionMs);
  expect(details).not.toMatch(/private thinking|test-first|test-second|diagnose|desktop|startedTick|taskId/);
});

it("identifies time inside a slow tool without counting a preliminary delta as a published answer", async () => {
  let details = "";
  const { hub } = await createHubFixture({ orchestrator: [
    fauxAssistantMessage([fauxText("preliminary"), fauxToolCall("kulo_status", { action: "environment" })], { stopReason: "toolUse" }),
    "final result", review(), req => { details = toolResultText(toolResults(req).at(-1)); return "review"; },
  ] });
  const status = hub.ambientModel.status.bind(hub.ambientModel);
  vi.spyOn(hub.ambientModel, "status").mockImplementation(async () => { await pause(70); return status(); });
  await sendAndWait(hub, "测量环境查询");
  await sendAndWait(hub, "在哪里等了？");
  const a = JSON.parse(details).conversation_facts[0].attempts[0];
  expect(a).toMatchObject({ status: "published", toolCount: 1, timing: { ...unobserved, toolMs: expect.any(Number) } });
  expect(a.timing.toolMs).toBeGreaterThanOrEqual(60);
  expect(a.timing.firstBodyMs).toBeGreaterThanOrEqual(a.timing.toolMs);
  expect(a.timing.hubSettledMs).toBeGreaterThanOrEqual(a.timing.firstBodyMs);
  expect(a.timing.collectionMs).toBeUndefined();
  expect(details).not.toMatch(/preliminary|final result|测量环境查询/);
});

it("never equates thinking, failed output or a tool preamble with a published body", async () => {
  let details = "";
  const { hub } = await createHubFixture({ orchestrator: [
    fauxAssistantMessage([fauxThinking("hidden"), fauxText("preliminary"), fauxToolCall("kulo_status", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "sensitive error" }),
    review(), req => { details = toolResultText(toolResults(req).at(-1)); return "review"; },
  ] });
  await sendAndWait(hub, "start");
  await waitForTopicSettled(hub, "root", v => !!v.live.runFailure);
  await sendAndWait(hub, "what happened?");
  const a = JSON.parse(details).conversation_facts[0].attempts[0];
  expect(a).toMatchObject({ status: "failed", toolCount: 1, timing: unobserved });
  expect(a.timing.firstBodyMs).toBeUndefined();
  expect(a.timing.hubSettledMs).toBeUndefined();
  expect(details).not.toMatch(/hidden|preliminary|sensitive error/);
});
