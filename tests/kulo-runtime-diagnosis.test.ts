import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { CONTEXT_AUTHORITY_CHANGED, formatReplyHandoff, KULO_VERSION } from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { selectHistoryAttempts } from "../packages/hub/src/authorized-history-facts.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { withRunawayGuardModels } from "../packages/hub/src/model-runaway.js";
import { createOpenAIModelEntry } from "../packages/hub/src/models.js";
import { providerFailureProbe } from "../packages/hub/src/runtime-provider-failure.js";
import {
  createHubFixture, sendAndWait, setExecutionTrustMode, toolResults, toolResultText, toolTurn, waitForTopicSettled,
  type ScriptedFn,
} from "./helpers/hub-harness.js";

const failure = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: CONTEXT_AUTHORITY_CHANGED });
const conversation = (limit: number) => toolTurn("kulo_status", { action: "conversation", limit });
const capture = (list: string[]): ScriptedFn => ctx => {
  list.push(toolResultText(toolResults(ctx).at(-1)));
  return "checked";
};
const computer = { deviceId: "desk-fixture", kind: "computer" as const, name: "Fixture" };
const phone = { deviceId: "phone-fixture", kind: "ios" as const, name: "Mobile" };

async function movePastRecentWindow(hub: Awaited<ReturnType<typeof createHubFixture>>["hub"]) {
  await hub.harness.commit(async tx => {
    for (let i = 0; i < 260; i++) {
      await tx.appendEntry(KuloUserEntry, hub.rootConversation.id, {
        data: { kuloContentVersion: 1, text: "unrelated history " + i, attachments: [], projectScope: null, createdAt: Date.now() },
      });
    }
  }, BACKGROUND_CONTEXT);
}

it("rechecks exactly the older quoted question or answer beyond the cold facts window", async () => {
  const records: string[] = [];
  const { hub } = await createHubFixture({ orchestrator: [
    toolTurn("kulo_status"), failure(), "Earlier answer", failure(),
    conversation(1), capture(records), conversation(1), capture(records),
  ] });
  await sendAndWait(hub, "Earlier failed question");
  const old = await waitForTopicSettled(hub, "root", v => !!v.live.runFailure);
  const question = old.messages.find(m => m.role === "user")!;
  await sendAndWait(hub, "Earlier answered question");
  const answer = (await hub.getTopicView("root")).messages.find(m => m.text === "Earlier answer")!;
  await movePastRecentWindow(hub);
  await sendAndWait(hub, "Newer failure");
  for (const m of [question, answer]) await sendAndWait(hub, "Was this resolved?", {
    source: phone, replyTo: { messageId: m.id, role: m.role as "user" | "assistant", text: m.text },
  });
  const [failed, published] = records.map(s => JSON.parse(s));
  expect(failed).toMatchObject({ factCoverage: { reference: "matched", truncated: true },
    conversation_facts: [{ referenced: true, status: "failed", attempts: [{ stage: "continuation", toolCount: 1 }] }] });
  expect(published).toMatchObject({ factCoverage: { reference: "matched", truncated: true },
    conversation_facts: [{ referenced: true, status: "published" }] });
  expect(records.join(" ")).not.toMatch(/Earlier|unrelated history|Newer failure/);
});

it("carries only a bounded structured signal through the real Responses adapter without changing error delivery", async () => {
  const model = createOpenAIModelEntry("fixture", "https://fixture.invalid/v1", "openai-responses", "api-fixture");
  const models = createModels();
  models.setProvider(createProvider({ id: model.provider, models: [model], api: openAIResponsesApi(),
    auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
  }));
  const guarded = withRunawayGuardModels(models);
  const run = (response: Response) => guarded.streamSimple(model, { messages: [
    { role: "user", content: "offline", timestamp: Date.now() },
  ] }, { fetch: async () => response, maxRetries: 0 }).result();
  const message = "invalid_encrypted_content private provider detail";
  const response = (code: string, status = 400, padding = 0) => Response.json({
    error: { code, message, info: "X".repeat(padding) },
  }, { status });
  const rejected = await run(response("invalid_encrypted_content"));
  expect(rejected.errorMessage).toContain(message);
  expect(rejected).toMatchObject({ kuloFailure: { signal: "reasoning_state_rejected" } });
  const unavailable = await run(response("other", 503));
  expect(unavailable).toMatchObject({ kuloFailure: { signal: "upstream_http_5xx" } });
  for (const status of [401, 403, 429]) {
    expect(await run(response("other", status))).toMatchObject({ kuloFailure: { signal: `upstream_http_${status}` } });
  }
  for (const opaque of [response("other"), response("invalid_encrypted_content", 400, 17 * 1024),
    new Response("not json", { status: 400, headers: { "content-type": "application/json" } })]) {
    const result = await run(opaque);
    expect(result.stopReason).toBe("error");
    expect(result).not.toHaveProperty("kuloFailure.signal");
  }
});

it("leaves malformed or hanging copies out of the way and binds a signal to just its transport attempt", async () => {
  const pending = new Response(new ReadableStream(), { status: 400, headers: { "content-type": "application/json" } });
  const error = Object.assign(new Error("opaque"), { cause: { code: "ECONNRESET" } });
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(pending).mockRejectedValueOnce(error)
    .mockResolvedValueOnce(new Response("ok"));
  const probe = providerFailureProbe(transport);
  vi.useFakeTimers();
  try {
    expect(await probe.fetch("offline")).toBe(pending);
    expect(probe.signal(failure())).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
    expect(pending.bodyUsed).toBe(false);
    await expect(probe.fetch("offline")).rejects.toBe(error);
    expect(probe.signal(failure())).toBe("connection_error");
    await probe.fetch("offline");
    expect(probe.signal(failure())).toBeUndefined();
  } finally {
    vi.useRealTimers();
    await pending.body?.cancel();
  }
});

it("rechecks an old failure after a restart and device switch and shows both earlier discussion links without guessing", async () => {
  const first = await createHubFixture({ orchestrator: [
    toolTurn("kulo_status"), failure(), "One", "Two", "Three", failure(),
  ] });
  await sendAndWait(first.hub, "Earlier case", { source: computer });
  const earlier = await waitForTopicSettled(first.hub, "root", v => !!v.live.runFailure);
  const source = earlier.messages.find(m => m.role === "user")!;
  for (const text of ["one", "two", "three", "another"]) await sendAndWait(first.hub, text, { source: computer });
  const later = await waitForTopicSettled(first.hub, "root", v => !!v.live.runFailure);
  const next = later.messages.find(m => m.role === "user" && m.text === "another")!;
  const { stateDir, localEnvRoot, identityDir } = first;
  await first.close();
  const records: string[] = [];
  const { hub } = await createHubFixture({ config: { stateDir, localEnvRoot, identityDir }, orchestrator: [
    conversation(1), capture(records), conversation(1), capture(records),
    conversation(10), capture(records), conversation(1), capture(records),
  ] });
  for (const m of [source, next]) await sendAndWait(hub, "Discuss this one", {
    source: phone, replyTo: { messageId: m.id, role: "user", text: m.text },
  });
  await sendAndWait(hub, "Which incident?", { source: phone });
  await sendAndWait(hub, "Narrow list", { source: phone });
  const [a, b, both, narrow] = records.map(r => JSON.parse(r));
  expect(a).toMatchObject({ factCoverage: { reference: "matched" }, conversation_facts: [
    { referenced: true, status: "failed", attempts: [{ stage: "continuation", toolCount: 1 }] },
  ] });
  expect(b.conversation_facts).toMatchObject([{ referenced: true, status: "failed", attempts: [{ stage: "model_start" }] }]);
  expect(both.conversation_facts.slice(-2)).toMatchObject([{ replyToFact: 1 }, { replyToFact: 5 }]);
  expect(both.factCoverage.reference).toBeUndefined();
  expect(both.conversation_facts.some((f: { referenced?: true }) => f.referenced)).toBe(false);
  expect(narrow.conversation_facts[0].replyToFact).toBeUndefined();
  expect(records.join(" ")).not.toMatch(/Earlier case|another|phone-fixture|desk-fixture|Discuss this one/);
});

it.each(["recent", "older"] as const)("does not bind a %s inaccessible reference to a newer failure or expose earlier reply links", async age => {
  const records: string[] = [];
  const { hub } = await createHubFixture({ orchestrator: [
    failure(), failure(), conversation(1), capture(records), conversation(10), capture(records),
  ] });
  const history = hub.memoryRuntime.builtinMemory.history;
  await history.setEnabled(false, (await history.options()).revision);
  await sendAndWait(hub, "outside-grant");
  const old = (await waitForTopicSettled(hub, "root", v => !!v.live.runFailure)).messages.find(m => m.role === "user")!;
  await history.setEnabled(true, (await history.options()).revision);
  if (age === "older") await movePastRecentWindow(hub);
  await sendAndWait(hub, "new case");
  await sendAndWait(hub, "check", { replyTo: { messageId: old.id, role: "user", text: old.text } });
  await sendAndWait(hub, "check again");
  expect(JSON.parse(records[0]!).factCoverage.reference).toBe("unverified");
  expect(records.join(" ")).not.toContain("outside-grant");
  for (const record of records) for (const fact of JSON.parse(record).conversation_facts) {
    expect(fact).not.toHaveProperty("replyToFact");
    expect(fact).not.toHaveProperty("referenced");
  }
});

it("keeps a changed local grant, rejected reasoning state, upstream 503 and missing evidence distinct for identical prose", async () => {
  const records: string[] = [];
  const { hub } = await createHubFixture({ orchestrator: [
    async () => { await setExecutionTrustMode(hub, "sandboxed"); return "must not publish"; },
    () => ({ ...failure(), diagnostics: [{ type: "provider_error", timestamp: Date.now(), error: {
      message: CONTEXT_AUTHORITY_CHANGED, code: "invalid_encrypted_content", stack: "private diagnostic" } }] }),
    async (_ctx, { options, model }) => {
      await options?.onResponse?.({ status: 503, headers: { "x-test": "private header" } }, model);
      return failure();
    },
    failure(), conversation(10), capture(records),
  ] });
  await setExecutionTrustMode(hub, "trusted");
  for (const subject of ["permissions", "state", "upstream", "opaque"]) {
    expect((await sendAndWait(hub, subject)).status).toBe("unanswered");
    await waitForTopicSettled(hub, "root", v => !!v.live.runFailure);
    const raw = (await hub.rootConversation.context(BACKGROUND_CONTEXT)).entries.findLast(e => e.model?.[0]?.role === "assistant");
    expect(raw?.model?.[0]).toMatchObject({ errorMessage: CONTEXT_AUTHORITY_CHANGED });
  }
  // A recovered transcript can contain a timestamped input with no durable
  // submission. It must not inherit the neighbouring request's cause.
  await hub.harness.commit(async tx => {
    await tx.appendEntry(KuloUserEntry, hub.rootConversation.id, {
      data: { kuloContentVersion: 1, text: CONTEXT_AUTHORITY_CHANGED, attachments: [], createdAt: Date.now() },
      model: [{ role: "user", content: CONTEXT_AUTHORITY_CHANGED, timestamp: Date.now() }],
    });
  }, BACKGROUND_CONTEXT);
  await sendAndWait(hub, "Compare all");
  const facts = JSON.parse(records[0]!).conversation_facts;
  expect(facts).toMatchObject([
    { status: "failed", attempts: [{ stage: "context", signal: "authority_changed" }] },
    { status: "failed", attempts: [{ signal: "reasoning_state_rejected" }] },
    { status: "failed", attempts: [{ signal: "upstream_http_5xx" }] },
    { status: "failed", attempts: [{ stage: "model_start" }] },
    { status: "unknown", sentAt: expect.any(String), attempts: [] },
  ]);
  expect(facts[3].attempts[0].signal).toBeUndefined();
  const notices = (await hub.getTopicView("root")).messages.filter(m => m.meta?.failureTaskId);
  expect(notices.map(m => m.meta?.failureSignal)).toEqual([
    "authority_changed", "reasoning_state_rejected", "upstream_http_5xx", undefined,
  ]);
  expect(JSON.stringify(notices.map(m => m.meta))).not.toMatch(/private diagnostic|private header|invalid_encrypted_content/);
  expect(records[0]).not.toContain(CONTEXT_AUTHORITY_CHANGED);
  expect(records[0]).not.toMatch(/private diagnostic|private header|must not publish|invalid_encrypted_content/);
});

it("keeps the original handoff verifiable through repair reports, recurrence and a clean retry", async () => {
  const records: string[] = [];
  const interrupted: ScriptedFn = async (_ctx, { options, model }) => {
    await options?.onResponse?.({ status: 503, headers: { "x-test": "private header" } }, model);
    return failure();
  };
  const { hub } = await createHubFixture({ orchestrator: [
    interrupted, "second answer", conversation(1), capture(records), conversation(1), capture(records),
    interrupted, conversation(1), capture(records), "first answer",
  ] });
  await sendAndWait(hub, "private first question", { requestId: "original" });
  const initial = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.retryable));
  const original = initial.messages.find(m => m.role === "user")!;
  const note = initial.messages.find(m => m.meta?.retryable)!;
  const copy = formatReplyHandoff(note, "zh-CN")!;
  expect(copy).toContain("上游 HTTP 5xx");
  expect(copy).toContain(KULO_VERSION);
  expect(copy).not.toMatch(/private|503|sourceMessageId|failureTaskId/);
  await sendAndWait(hub, "private second question");
  const report = async (text: string) => {
    await sendAndWait(hub, text, { replyTo: { messageId: original.id, role: "user", text: original.text } });
    await hub.rootConversation.waitForIdle(BACKGROUND_CONTEXT);
  };
  await report("代码已改");
  await report("本机通过，Hub 未升级");
  const retry = (requestId: string, failureTaskId: number) => hub.deliverClientMessage({
    type: "chat.retry", requestId, topicId: "root", expectedConversationId: +hub.rootConversation.id,
    retryOf: { sourceMessageId: original.id, failureTaskId },
  });
  await retry("recurrence", Number(note.meta!.failureTaskId));
  const recurrence = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.id !== note.id && m.meta?.retryable));
  await report("目标已升级但复发");
  const attempt = { path: "builtin", signal: "upstream_http_5xx", version: KULO_VERSION, status: "failed" };
  const check = (count: number) => [{ referenced: true, status: "failed", attempts: Array(count).fill(attempt) }];
  const results = records.map(s => JSON.parse(s).conversation_facts);
  expect(results).toMatchObject([check(1), check(1), check(2)]);
  expect(JSON.stringify(results)).not.toMatch(/private|代码已改|未升级|已升级/);
  const newest = recurrence.messages.find(m => m.meta?.retryable)!;
  await retry("verified", Number(newest.meta!.failureTaskId));
  const final = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "first answer"));
  expect(formatReplyHandoff(final.messages.find(m => m.id === note.id)!, "zh-CN")).toBe(copy);
  expect(final.messages.filter(m => m.text === "second answer")).toHaveLength(1);
  expect(final.messages.filter(m => m.text === "first answer").map(m => m.replyTo?.messageId)).toEqual([original.id]);
});

it("keeps the earliest failure and the three latest attempts after repeated retries", async () => {
  const records: string[] = [];
  const privateError = (detail: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage: detail });
  const { hub } = await createHubFixture({ orchestrator: [
    () => ({
      ...privateError("private initial error body"),
      diagnostics: [{
        type: "provider_error",
        timestamp: Date.now(),
        error: { message: "private provider message", code: "invalid_encrypted_content", stack: "private initial stack" },
      }],
    }),
    toolTurn("kulo_status", { action: "members" }),
    privateError("private omitted retry error"),
    async (_ctx, { options, model }) => {
      await options?.onResponse?.({ status: 503, headers: { "x-test": "private retry header" } }, model);
      return privateError("private retry error");
    },
    privateError("private fourth retry error"),
    "Recovered private reply",
    conversation(10),
    capture(records),
  ] });
  await sendAndWait(hub, "Private user prompt with secret token", { requestId: "question" });
  await waitForTopicSettled(hub, "root", v => !!v.live.runFailure);
  for (const [index, requestId] of ["retry-1", "retry-2", "retry-3"].entries()) {
    await hub.deliverClientMessage({ type: "chat.retry", requestId });
    await hub.rootConversation.waitForIdle(BACKGROUND_CONTEXT);
    await waitForTopicSettled(hub, "root", v => v.messages.filter(m => m.meta?.failureTaskId).length === index + 2, 3500);
  }
  await hub.deliverClientMessage({ type: "chat.retry", requestId: "retry-4" });
  await hub.rootConversation.waitForIdle(BACKGROUND_CONTEXT);
  await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "assistant" && m.text === "Recovered private reply"));
  await sendAndWait(hub, "Private follow-up status check");

  const parsed = JSON.parse(records[0]!);
  expect(parsed.factCoverage).toMatchObject({ truncated: true });
  expect(parsed.conversation_facts).toHaveLength(1);
  const [fact] = parsed.conversation_facts;
  expect(fact).toMatchObject({
    status: "published",
    attemptCount: 5,
    attempts: [
      { attempt: 1, status: "failed", signal: "reasoning_state_rejected" },
      { attempt: 3, status: "failed", signal: "upstream_http_5xx" },
      { attempt: 4, status: "failed", stage: "model_start" },
      { attempt: 5, status: "published" },
    ],
  });
  expect(fact.attempts).toHaveLength(4);
  expect(fact.attempts.map((a: { attempt?: number }) => a.attempt)).toEqual([1, 3, 4, 5]);
  expect(fact.attempts[2].signal).toBeUndefined();
  expect(fact.attempts.some((a: { stage?: string }) => a.stage === "continuation")).toBe(false);
  // Failures carry a settlement time, but need not have a generation start.
  const times = fact.attempts.map((a: { finishedAt?: string }) => Date.parse(a.finishedAt ?? ""));
  expect(times.every((t: number) => Number.isFinite(t))).toBe(true);
  for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThanOrEqual(times[i - 1]);
  expect(records[0]).not.toMatch(
    /Private user prompt|secret token|private initial|private provider|private omitted|private retry|private 503|private fourth|Recovered private reply|Private follow-up|invalid_encrypted_content/,
  );
});

it("does not treat parallel group member attempts as retries when truncating attempt history", () => {
  type AttemptInput = Parameters<typeof selectHistoryAttempts>[0][number];
  const mk = (overrides: Partial<AttemptInput> = {}): AttemptInput => ({
    path: "group", status: "published", ...overrides,
  });
  const parallelMembers = [
    mk({ authorId: "m1", status: "failed", signal: "reasoning_state_rejected" }),
    mk({ authorId: "m2" }),
    mk({ authorId: "m3" }),
    mk({ authorId: "m4" }),
    mk({ authorId: "m5" }),
  ];
  expect(selectHistoryAttempts(parallelMembers, true).map(({ index, attempt }) => [index, attempt.authorId])).toEqual([
    [1, "m2"], [2, "m3"], [3, "m4"], [4, "m5"],
  ]);
  const singleMemberRetries = [
    mk({ authorId: "m1", status: "failed", signal: "reasoning_state_rejected" }),
    mk({ authorId: "m1", status: "failed", signal: "upstream_http_5xx" }),
    mk({ authorId: "m1", status: "failed", signal: "upstream_http_5xx" }),
    mk({ authorId: "m1", status: "failed" }),
    mk({ authorId: "m1" }),
  ];
  expect(selectHistoryAttempts(singleMemberRetries, true).map(({ index }) => index)).toEqual([0, 2, 3, 4]);
  const nonEvictedFailure = [
    mk({ path: "builtin" }),
    mk({ path: "builtin", status: "failed", signal: "reasoning_state_rejected" }),
    mk({ path: "builtin", status: "failed" }),
    mk({ path: "builtin", status: "failed" }),
    mk({ path: "builtin" }),
  ];
  expect(selectHistoryAttempts(nonEvictedFailure, false).map(({ index }) => index)).toEqual([1, 2, 3, 4]);
});
