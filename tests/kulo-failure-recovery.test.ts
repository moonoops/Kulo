import { expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import * as D from "@earendil-works/pi-durable";
import * as stages from "../packages/hub/src/run-failure-stage.js";
import * as proof from "../packages/hub/src/conversation-recovery-proof.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { createHubFixture, createScriptedModels, sendAndWait, waitForTopicSettled } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";

const failure = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: private-provider-detail" });
it("never reports a slow first word or a queued follow-up as an interruption", async () => {
  const ready = createGate(), release = createGate();
  const { hub } = await createHubFixture({ orchestrator: [
    async () => { ready.resolve(); await release.promise; return "First"; }, "Next",
  ] });
  const conv = hub.rootConversation;
  try {
    await hub.sendUserMessage("Question", { requestId: "slow" });
    await ready.promise;
    await hub.sendUserMessage("Follow-up", { requestId: "queued", whenBusy: "followUp" });
    const view = await stages.watchWithFailureRecovery(hub.harness, conv, ctx);
    try {
      expect(view.value.docs["pi.live"]).toHaveProperty("run");
      expect(await stages.repairInterruptedRun(hub.harness, conv.id, ctx)).toBe(false);
      expect(view.value.entries.some(stages.RunFailureEntry.is)).toBe(false);
    } finally { await view.stop(); }
  } finally { release.resolve(); }
  await conv.waitForIdle(ctx);
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "Next"));
  expect(v.messages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
});

it.each([["model_start", "first_response_timeout"], ["model_stream", "idle_timeout"]])(
  "reports exactly one terminal %s notice and rejects late provider output", async (stage, timeout) => {
    const { models } = createScriptedModels();
    const streams: AssistantMessageEventStream[] = [];
    const open = vi.spyOn(models, "streamSimple").mockImplementation(() => {
      const stream = new AssistantMessageEventStream();
      streams.push(stream);
      const partial = fauxAssistantMessage("Uncommitted");
      stream.push({ type: "start", partial });
      if (stage === "model_stream") stream.push({ type: "text_delta", contentIndex: 0, delta: "Uncommitted", partial });
      return stream;
    });
    const original = { ...MODEL_TIMEOUTS }, baseDelayMs = D.DEFAULT_RETRY_POLICY.baseDelayMs;
    try {
      Object.assign(D.DEFAULT_RETRY_POLICY, { baseDelayMs: 30 });
      const { hub } = await createHubFixture({ models });
      Object.assign(MODEL_TIMEOUTS, { firstResponseMs: 150, idleMs: 100 });
      await hub.sendUserMessage("Check the request", { requestId: "timeout" });
      const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureTaskId), 5000);
      expect(v.messages.map(m => m.role)).toEqual(["user", "system_note"]);
      expect(v.messages[1]?.meta).toMatchObject({ sourceMessageId: v.messages[0]!.id, failureStage: stage, timeoutCategory: timeout });
      expect(v.live.runFailure).toMatchObject({ stage });
      expect(streams.length).toBeLessThanOrEqual(1 + D.DEFAULT_RETRY_POLICY.maxRetries);
      expect(JSON.stringify(v)).not.toContain("Uncommitted");
      streams.forEach(s => s.end(fauxAssistantMessage("Late answer")));
      await hub.rootConversation.waitForIdle(ctx);
      expect((await hub.getTopicView("root")).messages.map(m => m.role)).toEqual(["user", "system_note"]);
    } finally {
      Object.assign(MODEL_TIMEOUTS, original);
      Object.assign(D.DEFAULT_RETRY_POLICY, { baseDelayMs });
      open.mockRestore();
      streams.forEach(s => s.end());
    }
  }, 8000,
);

it("concurrent recovery checks produce only one notice and do not run the model again", async () => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [failure()] });
  const dropped = vi.spyOn(stages, "recordRunFailure").mockResolvedValueOnce(undefined);
  try {
    await sendAndWait(hub, "Question", { requestId: "competing" });
    await waitFor(() => dropped.mock.calls.length > 0, 3000);
  } finally { dropped.mockRestore(); }
  const checks = await Promise.all(Array.from({ length: 3 }, () => stages.repairInterruptedRun(hub.harness, hub.rootConversation.id, ctx)));
  expect(checks.filter(Boolean)).toHaveLength(1);
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureTaskId), 3000);
  expect(view.messages.map(m => m.role)).toEqual(["user", "system_note"]);
  expect(scripted!.calls).toHaveLength(1);
});

it("reconciles only the failed input when Durable keeps a follow-up queued", async () => {
  const ready = createGate(), release = createGate();
  const { hub, scripted } = await createHubFixture({ orchestrator: [
    async () => { ready.resolve(); await release.promise; return failure(); },
  ] });
  const conv = hub.rootConversation;
  const dropped = vi.spyOn(stages, "recordRunFailure").mockResolvedValueOnce(undefined);
  try {
    await hub.sendUserMessage("Question", { requestId: "failed" });
    await ready.promise;
    await hub.sendUserMessage("Follow up", { requestId: "later", whenBusy: "followUp" });
    release.resolve();
    await waitFor(() => dropped.mock.calls.length > 0, 3000);
  } finally { release.resolve(); dropped.mockRestore(); }
  const queued = () => hub.harness.commit(tx => tx.submissionByRequest(conv.id, "later"), ctx);
  expect((await queued())?.status).toBe("queued");
  expect(await stages.repairInterruptedRun(hub.harness, conv.id, ctx)).toBe(true);
  const v = await waitFor(async () => {
    const v = await hub.getTopicView("root");
    return v.messages.some(m => m.meta?.failureTaskId) && v;
  }, 3000);
  expect(v.messages.filter(m => m.role === "system_note")).toMatchObject([{ meta: { sourceMessageId: v.messages[0]!.id } }]);
  expect((await queued())?.status).toBe("queued");
  expect(scripted!.calls).toHaveLength(1);
});

it.each(["recordRunFailure", "recordEmptyAnswer"] as const)("repairs a missing %s once after reopening, without invoking a model or inventing a grant", async callback => {
  const first = await createHubFixture({ orchestrator: [
    callback === "recordRunFailure" ? failure() : fauxAssistantMessage([], { stopReason: "stop" }),
  ] });
  const dropped = vi.spyOn(stages, callback).mockResolvedValueOnce(undefined);
  try {
    await sendAndWait(first.hub, "Question", { requestId: "missing-note" });
    await waitFor(() => dropped.mock.calls.length > 0, 3000);
    expect((await first.hub.getTopicView("root")).messages.map(m => m.role)).toEqual(["user"]);
  } finally { dropped.mockRestore(); }
  const { stateDir, identityDir, localEnvRoot } = first;
  await first.close();
  const config = { stateDir, identityDir, localEnvRoot };
  for (let i = 0; i < 2; i++) {
    const reopened = await createHubFixture({ config });
    const v = await reopened.hub.getTopicView("root");
    const notes = v.messages.filter(m => m.role === "system_note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.meta).toMatchObject({ sourceMessageId: v.messages[0]!.id, path: "builtin" });
    expect(notes[0]!.meta?.retryable).toBeUndefined();
    expect(JSON.stringify([notes, v.live])).not.toContain("private-provider-detail");
    expect(reopened.scripted!.calls).toHaveLength(0);
    await reopened.close();
  }
});

it("reports pre-generation failure without starting inference", async () => {
  const { hub, scripted } = await createHubFixture();
  const conv = hub.rootConversation;
  await hub.harness.commit(async tx => {
    delete (await tx.doc(D.AgentDoc, conv.id)).model;
    await conv.admit(tx, { type: "input", requestId: "no-model", content: "Question", entry: {
      kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, requestId: "no-model", text: "Question", attachments: [] },
    } });
  }, ctx);
  const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureTaskId), 3000);
  expect(v.live.runFailure).toMatchObject({ reason: "no_model", stage: "model_start" });
  expect(v.messages.at(-1)).toMatchObject({ role: "system_note", meta: { failureStage: "model_start" } });
  expect(scripted!.calls).toHaveLength(0);
});

it.each(["proof", "notice"])("keeps an actionable interruption when the %s diagnostic itself throws", async diagnostic => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [failure()] });
  const broken = diagnostic === "proof" ? vi.spyOn(proof, "recoveryProof") : vi.spyOn(stages, "recordRunFailure");
  const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
  broken.mockRejectedValueOnce(new Error("private-diagnostic"));
  try {
    await sendAndWait(hub, "Question", { requestId: "self-diagnosis" });
    const v = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureTaskId), 3000);
    expect(v.messages.map(m => m.role)).toEqual(["user", "system_note"]);
    expect(v.messages.at(-1)?.meta?.retryable).toBeUndefined();
    expect(scripted!.calls).toHaveLength(1);
    expect(broken).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([v.messages, v.live, logged.mock.calls])).not.toMatch(/private-provider-detail|private-diagnostic/);
  } finally { broken.mockRestore(); logged.mockRestore(); }
});
