import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId } from "@earendil-works/pi-durable";
import type { UiCardSnapshot } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import * as routing from "../packages/hub/src/env-routing-policy.js";
import * as access from "../packages/hub/src/authorized-history-access.js";
import * as historyFacts from "../packages/hub/src/authorized-history-facts.js";
import { EvolverDoc } from "../packages/hub/src/evolver-state.js";
import { fitReview, reviewBytes } from "../packages/hub/src/evolver-observation.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { parseEvolverToolInput } from "../packages/hub/src/tools-evolver.js";
import { KuloWorkingMemoryDoc } from "../packages/hub/src/working-memory.js";
import { collectContextTools, createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { createGate, waitFor } from "./helpers/temp-env.js";

const request = { action: "observe", days: 7 };
afterEach(() => vi.restoreAllMocks());
async function fixture(foreground: ReturnType<typeof toolTurn>[] = [], enableLocalEnv = false) {
  const models = [{ id: "test-model" }, { id: "reviewer" }];
  const observed: string[] = [], later: string[] = [];
  let review = false, check = false, turn = 0;
  const { hub, scripted } = await createHubFixture({
    enableLocalEnv, config: { model: { subscriptionModels: { openai: models } } },
    scripted: { models, respond(ctx) {
      if (check) { later.push(JSON.stringify(ctx.messages)); return "new answer"; }
      if (!review) {
        if (foreground[turn]) return foreground[turn++]!;
        if (++turn === 1) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "private error detail" });
        return "private answer";
      }
      const t = toolResults(ctx, "kulo_evolve").at(-1);
      if (t) { observed.push(toolResultText(t)); return "review finished"; }
      if (!collectContextTools(ctx).has("kulo_evolve") && !toolResults(ctx, "tool_search").length) {
        return toolTurn("tool_search", { query: "kulo_evolve" });
      }
      return toolTurn("kulo_evolve", request);
    } },
  });
  vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  const e = (await hub.collaboration.listAgents()).find(a => a.id === "evolver")!;
  const agent = await hub.collaboration.saveAgent({ ...e, enabled: true, assistant: {
    defaultProvider: "openai", defaultModel: "reviewer", thinkingLevel: "off",
  } });
  const topicId = agent.topicId, cid = (await hub.harness.snapshot(KuloStateDoc, BG))!.topics![topicId]!.conversationId;
  const history = hub.memoryRuntime.builtinMemory.history;
  const source = (conversationId = cid) => hub.harness.commit(async tx => +(await tx.appendEntry(KuloUserEntry,
    conversationId as ConversationId, { data: { text: "review", attachments: [], kuloContentVersion: 1 } })).id, BG);
  const service = hub._rt.specialists.evolver;
  const start = () => {
    review = true;
    return sendAndWait(hub, "回顾主对话最近一周的中断", { topicId, requestId: randomUUID() });
  };
  const pending = () => waitFor(async () => (await hub.uiCards.snapshot(cid))
    .find(c => c.status === "ready" && c.title?.includes("复盘主对话")), { timeoutMs: 4000 });
  const answer = (card: UiCardSnapshot, label = "确认") => hub.submitUiAction({
    cardId: card.cardId, actionId: card.actions.find(a => a.label === label)!.id,
    commandId: randomUUID(), revision: card.revision, values: {},
  });
  return { hub, scripted: scripted!, agent, source, service, history, cid, observed, later, start, pending, answer, async next() {
    check = true;
    await sendAndWait(hub, "再聊件别的事", { topicId, requestId: randomUUID() });
  } };
}

describe("one-time Evolver observation of Kulo publications", () => {
  const unreadable = { kind: "text" as const, readable: false };
  const readable = { kind: "text" as const, readable: true };
  const attachment = { kind: "attachment" as const, readable: true };
  const input = (status: "pending" | "running" | "published" | "stopped" | "failed" | "partial" | "unknown",
    ...attempts: (typeof unreadable | typeof attachment)[][]) =>
    ({ sampleDay: "2026-12-04", status, attempts: attempts.map(publications => ({ publications })) });
  const summarize = (observations: ReturnType<typeof input>[]) =>
    fitReview({ observations, coverage: { truncated: false, complete: false } }).coverage;

  it("has no rates, inferred outcomes or date range for an empty sample", () => {
    expect(summarize([])).toEqual({ sampledInputs: 0, outcomes: {}, publishedWithoutReadableText: 0,
      complete: false, truncated: false });
  });

  it("counts each input once and does not turn an unreadable partial or stopped attempt into a publication", () => {
    const rows = [input("published", [readable]), input("stopped", [unreadable]), input("pending"),
      input("failed", [unreadable]), input("partial", [unreadable]), input("unknown", [unreadable])];
    expect(summarize(rows)).toEqual({ sampledInputs: 6, publishedWithoutReadableText: 0, complete: false, truncated: false,
      outcomes: { published: 1, stopped: 1, pending: 1, failed: 1, partial: 1, unknown: 1 },
      earliestSampleDay: "2026-12-04", latestSampleDay: "2026-12-04" });
  });

  it("checks all attempts and counts neither an attachment nor absent evidence as a missing text", () => {
    const rows = [input("published"), input("published", [attachment]), input("published", [attachment, unreadable]),
      input("published", [unreadable], [readable]), input("published", [unreadable, unreadable], [unreadable, attachment])];
    expect(summarize(rows)).toMatchObject({ sampledInputs: 5, outcomes: { published: 5 }, publishedWithoutReadableText: 2 });
  });

  it("keeps complete recent observations and discloses omitted samples under the byte limit", () => {
    const observations = Array.from({ length: 16 }, (_, position) => ({
      position, evidence: "耗".repeat(2000), status: position < 13 ? "failed" as const : "published" as const,
      attempts: [], sampleDay: position < 13 ? "2026-11-30" : "2026-12-04",
    }));
    const result = fitReview({ coverage: { truncated: false, complete: false }, observations });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(reviewBytes);
    expect(result.coverage).toMatchObject({ truncated: true, complete: false, omittedForSize: 13,
      sampledInputs: 3, earliestSampleDay: "2026-12-04", latestSampleDay: "2026-12-04" });
    expect(result.coverage.outcomes).toEqual({ published: 3 });
    expect(result.observations.map(o => o.position)).toEqual([13, 14, 15]);
  });

  it("does not accept an invented scope, authorization or experiment on the observation call", () => {
    expect(parseEvolverToolInput(request)).toMatchObject(request);
    for (const extra of [{ approved: true }, { app_id: "a" }, { id: "legacy" }, { digest_ids: ["x"] },
      { max_calls: 5 }, { days: 0 }, { topicId: "root" }, { days: 366 }]) {
      expect(() => parseEvolverToolInput({ ...request, ...extra })).toThrow();
    }
  });

  it("requires an explicit boolean scope and never adds it to another action", () => {
    const withText = { ...request, include_delivery_replies: true };
    expect(parseEvolverToolInput(withText)).toEqual({ ...request, includeDeliveryReplies: true });
    expect(parseEvolverToolInput({ ...request, include_delivery_replies: false })).toEqual(request);
    for (const bad of ["true", 1, null, [], {}]) {
      expect(() => parseEvolverToolInput({ ...request, include_delivery_replies: bad })).toThrow();
    }
    for (const action of ["feedback", "experiment", "review", "schedule", "status", "rollback", "diagnose"]) {
      expect(() => parseEvolverToolInput({ action, include_delivery_replies: true })).toThrow();
    }
  });

  it.each([false, true])("requires fresh consent for the per-attempt build label (replies: %s)", async replies => {
    const f = await fixture();
    const previous = replies ? "delivery-replies-v3" : "deliveries-v3";
    const current = replies ? "delivery-replies-v4" : "deliveries-v4";
    const sign = access.signature;
    // Open a card with the old scope, then change versions while it awaits confirmation.
    const old = vi.spyOn(access, "signature").mockImplementation(fields =>
      sign(Array.isArray(fields) && fields[0] === current ? [previous, ...fields.slice(1)] : fields));
    let oldGrant = "";
    await expect(f.history.observeForEvolver(f.cid, await f.source(), 7, async d => {
      oldGrant = d.grant;
      old.mockRestore();
      return true;
    }, replies)).rejects.toMatchObject({ status: 403 });
    expect(oldGrant).toBeTruthy();
    await expect(f.history.validateReferences(f.cid, new Set(), BG, new Set([oldGrant]))).rejects.toMatchObject({ status: 403 });
  });

  it("binds the permitted disclosure to its own scope through final delivery", async () => {
    const f = await fixture();
    const authorize = async (replies: boolean) => {
      const result = await f.history.observeForEvolver(f.cid, await f.source(), 7, async () => true, replies);
      if (!("grant" in result) || !result.grant) throw new Error("missing observation grant");
      return result.grant;
    };
    const facts = await authorize(false), quotes = await authorize(true);
    expect(facts).not.toBe(quotes);
    const valid = (key: string) => f.history.validateReferences(f.cid, new Set(), BG, new Set([key]));
    await valid(facts);
    await valid(quotes);
    await expect(valid("observe:delivery-replies:" + facts.slice("observe:".length))).rejects.toMatchObject({ status: 403 });
    await f.history.setEnabled(false, (await f.history.options()).revision);
    await expect(valid(quotes)).rejects.toMatchObject({ status: 403 });
  });

  it("never upgrades an ordinary approval to include reply texts in the same user turn", async () => {
    const f = await fixture();
    const first = await f.source();
    const job = f.service.propose(f.cid, first, parseEvolverToolInput(request));
    await f.answer(await f.pending());
    const plain = await job;
    expect(JSON.stringify(plain)).not.toContain("deliveryReplies");
    const wider = parseEvolverToolInput({ ...request, include_delivery_replies: true });
    await expect(f.service.propose(f.cid, first, wider)).rejects.toMatchObject({ status: 409 });
    const next = f.service.propose(f.cid, await f.source(), wider);
    const card = await f.pending();
    expect(JSON.stringify(card)).toContain("原话");
    await f.answer(card, "拒绝");
    await expect(next).resolves.toMatchObject({ result: { status: "not_authorized" } });
  });

  it("keeps both ends of a delivery reference in the authorized time and byte window", async () => {
    const f = await fixture(), sentAt = new Date(Date.now() - 10_000).toISOString();
    const row = { sentAt, status: "published", attempts: [] };
    const file = { internal: false, path: "builtin", publication: "recorded" };
    const delivered = { ...row, deliveries: [file] };
    const older = { ...delivered, sentAt: new Date(Date.now() - 8 * 86_400_000).toISOString() };
    const large = { ...row, attempts: [{ publications: [], tools: { other: "x".repeat(reviewBytes) } }] };
    const reply = (i: number) => ({ ...row, replyToFact: i, replyToDelivery: 1 });
    // Removing row 1 by date and row 2 by size makes row 3 the first returned input.
    const rows = [older, large, delivered, reply(1), reply(3), reply(3), reply(3), reply(3), reply(3)];
    const emoji = "🦜".repeat(300);
    const comments = ["old delivery", "over limit by count", "why?", "correction", emoji, "x".repeat(301)];
    vi.spyOn(historyFacts, "publicationWindow").mockImplementation(async (_tx, _access, _src, _before, _limit, _refs, texts) => {
      comments.forEach((text, i) => texts?.set(4 + i, text));
      return { conversation_facts: rows, factCoverage: { truncated: false } } as unknown as Awaited<ReturnType<typeof historyFacts.publicationWindow>>;
    });
    const { result } = await f.history.observeForEvolver(f.cid, await f.source(), 7, async () => true, true);
    const json = JSON.stringify(result);
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(reviewBytes);
    expect(result).toMatchObject({ coverage: { sampledInputs: 7, deliveryReplies: { included: 3, truncated: true } } });
    expect(JSON.parse(json).observations.flatMap((o: { deliveryReply?: unknown }) => o.deliveryReply ?? []))
      .toEqual(["why?", "correction", emoji].map(text => ({ observation: 1, delivery: 1, text })));
    expect(json).not.toContain("old delivery");
    expect(json).not.toContain("over limit by count");
    expect(json).not.toContain("x".repeat(300));
  });

  it("takes a real private chat approval before reading successes and failures, without requiring a sorter", async () => {
    const f = await fixture();
    await sendAndWait(f.hub, "first private question", { requestId: randomUUID() });
    await sendAndWait(f.hub, "another private question", { requestId: randomUUID() });
    const job = f.start();
    const card = await f.pending();
    expect(f.observed).toHaveLength(0);
    expect(JSON.stringify(card)).toContain("reviewer");
    expect(JSON.stringify(card)).toContain("程序短标识");
    expect(JSON.stringify(card)).not.toMatch(/private|first private question|another private question|private error detail/);
    await f.answer(card);
    await job;
    expect(f.observed).toHaveLength(1);
    const text = f.observed[0]!;
    expect(JSON.parse(text)).toMatchObject({ coverage: { days: 7, complete: false, material: "review_only" },
      observations: [{ status: "failed" }, { status: "published" }] });
    expect(JSON.parse(text).observations[0].attempts[0]).not.toHaveProperty("artifact");
    expect(text).not.toMatch(/private|first private question|another private question|authorId|conversationId|clientId|test-model|entryId/);
    expect(Object.keys((await f.hub.harness.snapshot(EvolverDoc, BG))?.runs ?? {})).toEqual([]);
    await f.next();
    expect(f.later.join("")).not.toContain("observations");
  });

  it("shows the failed and recovered sandbox calls after approval without the script, stack or result", async () => {
    const f = await fixture([
      toolTurn("tool_search", { query: "kulo_batch_read" }),
      toolTurn("kulo_batch_read", { code: 'throw Error("private trace")', sources: [] }),
      toolTurn("kulo_batch_read", { code: 'return {code:"BATCH_TIMEOUT", privateData:12345}', sources: [] }),
    ]);
    await sendAndWait(f.hub, "private question");
    const job = f.start();
    const card = await f.pending();
    expect(f.observed).toHaveLength(0);
    await f.answer(card);
    await job;
    const text = f.observed[0]!;
    expect(JSON.parse(text).observations).toMatchObject([{ status: "published", attempts: [{
      toolCount: 3, toolErrors: 1, tools: expect.arrayContaining([
        { kind: "sandbox", sourceFree: true, ok: 0, failed: 1, failedWith: "BATCH_EXECUTION_FAILED" },
        { kind: "sandbox", sourceFree: true, ok: 1, failed: 0 },
      ]),
    }] }]);
    expect(text).not.toMatch(/private|throw Error|BATCH_TIMEOUT|12345/);
    expect((await f.hub.harness.snapshot(EvolverDoc, BG))?.runs ?? {}).toEqual({});
  });

  it("F7 shows a rejected command and an alternative with no task, without inferring an unresolved chat failure", async () => {
    const f = await fixture([], true);
    const verify = routing.verifyChatReadTargetEnv;
    f.scripted.setHandlers({ orchestrator: [
      () => {
        vi.spyOn(routing, "verifyChatReadTargetEnv").mockImplementationOnce(input => verify({ ...input, explicitTarget: "other" }));
        return toolTurn("bash", { command: "echo 45" });
      },
      toolTurn("tool_search", { query: "kulo_batch_read" }),
      toolTurn("kulo_batch_read", { sources: [], code: "return 15 + 30" }),
      "计算成功",
    ] });
    await sendAndWait(f.hub, "请计算相差的分钟数", { requestId: randomUUID() });
    const pending = f.service.propose(f.cid, await f.source(), parseEvolverToolInput(request));
    await f.answer(await f.pending());
    const response = await pending;
    if (!("result" in response)) throw new Error("missing observation");
    const { result } = response;
    expect(result).toMatchObject({ coverage: { sampledInputs: 1, outcomes: { published: 1 } },
      observations: [{ status: "published", attempts: [{ toolErrors: 1, toolCount: 3,
        tools: expect.arrayContaining([expect.objectContaining({
          kind: "command", failed: 1, blockedBy: "command_device_mismatch", guidance: "source_free_compute",
        }), expect.objectContaining({ kind: "sandbox", sourceFree: true, ok: 1 })]) }] }] });
    expect(JSON.stringify(result)).not.toMatch(/echo 45|计算成功|请计算|15 \+ 30|"kind":"dispatch"/);
    expect((await f.hub.harness.snapshot(KuloStateDoc, BG))?.tickets).toEqual({});
  });

  it("leaves no permission after rejection or cancellation, even if another device confirms late", async () => {
    const f = await fixture();
    const first = await f.source();
    const observe = (source = first, signal?: AbortSignal) => f.service.propose(f.cid, source, parseEvolverToolInput(request), signal);
    const job = observe();
    const card = await f.pending();
    await f.answer(card, "拒绝");
    await expect(job).resolves.toEqual({ result: expect.objectContaining({ status: "not_authorized" }) });
    await expect(observe()).rejects.toMatchObject({ status: 409 });
    const stop = new AbortController();
    const second = observe(await f.source(), stop.signal);
    const late = await f.pending();
    stop.abort();
    await expect(second).resolves.toMatchObject({ result: { status: "not_authorized" } });
    await expect(f.answer(late)).rejects.toThrow();
    expect(f.observed).toEqual([]);
  });

  it("binds one requester, one actual recipient, the root source and the live history policy", async () => {
    const f = await fixture(), input = parseEvolverToolInput(request);
    const root = +f.hub.rootConversation.id, first = await f.source();
    await expect(f.service.propose(root, first, input)).rejects.toMatchObject({ status: 403 });
    await expect(f.service.propose(f.cid, await f.source(root), input)).rejects.toMatchObject({ status: 403 });
    const job = f.service.propose(f.cid, first, input);
    const card = await f.pending();
    await f.hub.collaboration.saveAgent({ ...f.agent, assistant: { ...f.agent.assistant!, defaultModel: "test-model" } });
    await f.answer(card);
    await expect(job).rejects.toMatchObject({ status: 403 });
    const next = f.service.propose(f.cid, await f.source(), input);
    const approved = await f.pending();
    await f.answer(approved);
    const out = await next;
    if (!("grant" in out) || !out.grant) throw new Error("expected single-use review");
    const validate = () => f.history.validateReferences(f.cid, new Set(), BG, new Set([out.grant!]));
    await validate();
    await f.history.setEnabled(false, (await f.history.options()).revision);
    await expect(validate()).rejects.toMatchObject({ status: 403 });
    await expect(f.service.propose(f.cid, await f.source(), input)).rejects.toMatchObject({ status: 403 });
  });

  it("never includes messages sent after the request and keeps partial coverage explicit", async () => {
    const f = await fixture();
    await sendAndWait(f.hub, "old", { requestId: randomUUID() });
    const pending = f.service.propose(f.cid, await f.source(), parseEvolverToolInput(request));
    const card = await f.pending();
    await sendAndWait(f.hub, "late", { requestId: randomUUID() });
    await f.answer(card);
    await expect(pending).resolves.toMatchObject({ result: { coverage: { complete: false }, observations: [{ status: "failed" }] } });
  });

  it("does not count a hidden failure or extrapolate authorized controls to an entire month", async () => {
    const f = await fixture();
    const off = await f.history.setEnabled(false, (await f.history.options()).revision);
    expect((await sendAndWait(f.hub, "excluded failure", { requestId: randomUUID() })).status).toBe("unanswered");
    await f.history.setEnabled(true, off.revision);
    await sendAndWait(f.hub, "ordinary control", { requestId: randomUUID() });
    const job = f.service.propose(f.cid, await f.source(), { action: "observe", days: 30 });
    await f.answer(await f.pending());
    const result = await job;
    expect(result).toMatchObject({ result: {
      coverage: { days: 30, complete: false, sampledInputs: 1, outcomes: { published: 1 },
        earliestSampleDay: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), latestSampleDay: expect.any(String) },
      observations: [{ status: "published" }],
    } });
    expect(JSON.stringify(result)).not.toMatch(/excluded failure|ordinary control|sampleDay|"failed":1|private error/);
  });

  it("separates waiting and a user stop from failures, and never attributes group routing to a root chat", async () => {
    const f = await fixture();
    const { hub } = f;
    const observe = async () => {
      const job = f.service.propose(f.cid, await f.source(), parseEvolverToolInput(request));
      const card = await f.pending();
      expect(JSON.stringify(card)).toContain("不含群聊");
      await f.answer(card);
      const response = await job;
      if (!("result" in response)) throw new Error("missing observation");
      return response.result;
    };
    const agent = await hub.collaboration.saveAgent({ name: "Guest", avatar: "game", instructions: "help", memory: "" });
    const group = await hub.collaboration.saveTopic({ title: "other-context", members: ["kulo", agent.id] });
    const route = vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(JSON.stringify({ id: "kulo" }));
    f.scripted.setHandlers({ respond: () => "ordinary answer" });
    await hub.deliverClientMessage({ type: "chat.send", topicId: group.id, content: "group control", requestId: randomUUID() });
    await waitFor(async () => (await hub.getTopicView(group.id, BG)).messages.some(m => m.role === "assistant"));
    expect(route.mock.calls.filter(([p]) => p.diagnosticPurpose === "group_routing")).toHaveLength(1);
    await sendAndWait(hub, "normal question", { requestId: randomUUID() });
    const started = createGate(), release = createGate();
    f.scripted.setHandlers({ respond: async () => { started.resolve(); await release.promise; return "late answer"; } });
    const busy = sendAndWait(hub, "second question", { requestId: randomUUID() });
    try {
      await started.promise;
      const waiting = await observe();
      expect(waiting).toMatchObject({ coverage: { sampledInputs: 2, outcomes: { published: 1, running: 1 }, complete: false },
        observations: [{ status: "published" }, { status: "running" }] });
      expect(JSON.stringify(waiting)).not.toMatch(/other-context|group control|Guest|ordinary answer|failed":1|late answer/);
      await hub.abortForegroundTurn("root", BG);
    } finally { release.resolve(); await busy; }
    const stopped = await observe();
    expect(stopped).toMatchObject({ coverage: { sampledInputs: 2, outcomes: { published: 1, stopped: 1 } },
      observations: [{ status: "published" }, { status: "stopped" }] });
    expect((await hub.harness.snapshot(EvolverDoc, BG))?.runs ?? {}).toEqual({});
  });

  it("separates a paused memory job from the answer to a current message and does not expose its cursor or input", async () => {
    const f = await fixture();
    const root = f.hub.rootConversation.id;
    await f.hub.harness.commit(async tx => {
      (await tx.doc(KuloWorkingMemoryDoc)).cursors[String(root)] = {
        lastFlushedEntryId: 337340, flushPaused: "output_length", consecutiveFlushFailures: 1, flushAttemptKey: "private-job",
      };
    }, BG);
    const source = await f.source();
    const pending = f.service.propose(f.cid, source, parseEvolverToolInput(request));
    const card = await f.pending();
    expect(JSON.stringify(card)).toContain("记忆整理");
    await f.answer(card);
    const response = await pending;
    expect(response).toMatchObject({ result: {
      observations: [], memoryMaintenance: { scope: "latest_checkpoint", paused: "output_length", failures: 1 },
    } });
    expect(JSON.stringify(response)).not.toMatch(/private-job|337340|lastFlushedEntryId/);
  });
});
