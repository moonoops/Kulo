import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantDoc, createWatchRuleInDoc, setQuietHoursInDoc, situationIdFromKey } from "../packages/hub/src/assistant-state.js";
import { inspectActiveBackstageReviewWakeSchedule } from "../packages/hub/src/assistant-send-lease.js";
import { installedBudget } from "../packages/hub/src/background-completion.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { waitFor } from "./helpers/temp-env.js";
import { BackstageBudgetDoc, runBackstageReview, setBackstageLocalOnlyInTx } from "../packages/hub/src/backstage-review.js";
import { ProactiveDeliveryDoc } from "../packages/hub/src/proactive-delivery.js";
import { setSubconsciousRuntimeModeInTx } from "../packages/hub/src/subconscious-tending.js";
import { WorkHandoffDoc } from "../packages/hub/src/work-handoff.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";

afterEach(() => vi.restoreAllMocks());
const request = { outcome: "needs_review", question: "两份验收意见冲突，按原承诺还缺什么？" };
const silent = { outcome: "silent_decided", disposition: "record", whyEvidence: "已核对", whyDelivery: "不需要打扰" };
const owner = { outcome: "prepared", disposition: "wake_owner", whyEvidence: "尚未完成", whyDelivery: "请已有负责人继续" };
async function setup(...answers: object[]) {
  const calls: string[] = [];
  const { hub } = await createHubFixture({ quietHours: false, provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
    respond: req => { calls.push(JSON.stringify(req)); return textTurn(JSON.stringify(answers.shift() ?? silent)); } });
  vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
  await hub.harness.commit(async tx => {
    await setSubconsciousRuntimeModeInTx(tx, "active");
    (await tx.doc(AssistantDoc)).enabled = true;
  }, BG);
  const cid = Number(hub.rootConversation.id);
  const source = { candidateKey: "case-1", sourceApp: "kulo:demo", topicId: "root", conversationId: cid,
    title: "验收变更", summary: "自动回执说齐备，审核员仍说附件缺失。",
    events: [{ id: "e1", sourceApp: "kulo:demo", summary: "附件未到" }] };
  const review = () => runBackstageReview(hub._rt.superagent.backstageHost, source);
  const event = async (requested = false) => {
    const key = "case-2", now = Date.now();
    const { inserted } = await hub.assistantLedger.ingestBatch("local", {
      batchId: key, streamId: "s", sourceEpoch: "ep", driverId: "macos-other",
      events: [{ nativeEventId: key, eventVersion: "1", appId: "sample.calendar", appLabel: "消息", title: source.title, body: source.summary, occurredAt: now }],
    }, s => s, now);
    const matchedRules = requested ? [await hub.harness.commit(async tx => createWatchRuleInDoc(await tx.doc(AssistantDoc), {
      label: "收到验收变更后请核对清单", mode: "continuous", apps: ["sample.calendar"], keywords: ["验收变更"], targetTopicId: "root",
      plan: { revision: 1, assistantRevision: (await tx.doc(KuloStateDoc)).topics?.root?.assistantRevision ?? 0 },
    }, now), BG)] : [];
    return hub._rt.superagent.executeCoordinatorWake({
      situationId: situationIdFromKey(key), situationKey: key, title: source.title, summary: source.summary,
      matchedRules, requested, isCritical: false, priorUpdatedAt: 0, receiptKeys: ["receipt-case-2"],
      digest: { id: 1, createdAt: now, appId: "sample.calendar", appLabel: "消息", category: "work", disposition: "notify_brain",
        urgency: "normal", digest: source.summary, eventIds: inserted.map(e => e.id), situationKey: key },
      events: inserted,
    });
  };
  return { hub, calls, cid, source, review, event };
}

describe("independent review, action and publication", () => {
  it("accepts one independent verdict with a concrete question, preserving sources and the original receipt", async () => {
    const { review, calls } = await setup(request, silent);
    expect(await review()).toMatchObject({ disposition: "record", reviewOutcome: "silent_decided", llmCalls: 2, usedMainReview: true });
    expect(calls[1]).toContain(request.question);
    expect(calls[1]).toContain("附件未到");
    expect((await review()).llmCalls).toBe(0);
  });
  it("stops a recursive request, without consuming the next decision", async () => {
    const { review, calls } = await setup(request, request, silent);
    expect(await review()).toMatchObject({ llmCalls: 2, retryable: true, outcomeReason: "review_exhausted" });
    expect(calls).toHaveLength(2);
    expect(await review()).toMatchObject({ llmCalls: 1, disposition: "record" });
  });
  it("submits a single authorized owner turn after review and only publishes its reply", async () => {
    const { hub, event } = await setup(request, { ...owner, draftText: "未公开的交接说明" }, { checked: true });
    expect(await event(true)).toMatchObject({ status: "woken" });
    const records = async () => Object.values((await hub.harness.snapshot(ProactiveDeliveryDoc, BG))!.records);
    await waitFor(async () => (await records())[0]?.deliveryStatus === "published");
    expect(await records()).toEqual([expect.objectContaining({ submissionId: expect.any(Number) })]);
    const messages = (await hub.getTopicView("root")).messages;
    expect(messages.filter(m => m.role === "assistant").map(m => m.text)).toEqual(['{"checked":true}']);
    expect(JSON.stringify(messages)).not.toContain("未公开的交接说明");
  });
  it("holds the review across a quiet window, then resumes the accepted decision without another review", async () => {
    const { hub, event, calls } = await setup(owner, { resumed: true });
    const hour = new Date().getUTCHours(), time = (n: number) => String((hour + n) % 24).padStart(2, "0") + ":00";
    const setQuiet = (enabled: boolean) => hub.harness.commit(async tx => {
      setQuietHoursInDoc(await tx.doc(AssistantDoc), { enabled, start: time(23), end: time(2), timezone: "UTC", mode: "strict" });
    }, BG);
    await setQuiet(true);
    expect(await event(true)).toMatchObject({ status: "skipped" });
    const doc = await hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    const budget = await hub.harness.snapshot(BackstageBudgetDoc, BG);
    const task = Object.values(budget!.reviewTasks!)[0]!;
    expect(task).toMatchObject({ lastDisposition: "wake_owner", outcomeReason: "owner_quiet_deferred" });
    expect(inspectActiveBackstageReviewWakeSchedule(doc, budget, Date.now())).toEqual({ hasDue: false, nextWakeAt: task.resumeAt });
    expect(inspectActiveBackstageReviewWakeSchedule(doc, budget, task.resumeAt!).hasDue).toBe(true);
    await hub.assistantProactiveWake.reconcilePendingDeliveries();
    expect(calls).toHaveLength(1);
    await setQuiet(false);
    await hub.harness.commit(async tx => {
      (await tx.doc(BackstageBudgetDoc)).reviewTasks![task.candidateKey]!.resumeAt = Date.now() - 1;
    }, BG);
    await hub.assistantProactiveWake.reconcilePendingDeliveries();
    await waitFor(async () => (await hub.getTopicView("root")).messages.some(m => m.text === '{"resumed":true}'));
    expect(calls).toHaveLength(2);
  });
  it("discards a verdict if authorization changes while the reviewer is responding", async () => {
    const { hub, review } = await setup(request, silent);
    const complete = hub.ambientModel.completeBoundText.bind(hub.ambientModel);
    vi.spyOn(hub.ambientModel, "completeBoundText").mockImplementation(async (...args) => {
      const result = await complete(...args);
      if (args[2].diagnosticPurpose === "main_review") await hub.harness.commit(tx => setBackstageLocalOnlyInTx(tx, true), BG);
      return result;
    });
    expect(await review()).toMatchObject({ discardedStaleResult: true, reviewOutcome: "cancelled", llmCalls: 2 });
  });
  it("reserves room for reasoning above the high preset without changing the selected effort", () => {
    const budget = vi.fn();
    const run = (thinkingLevel: "off" | "high" | "xhigh") => installedBudget({
      provider: "acp:pi", clientId: "test", modelId: "test/model", thinkingLevel,
    }, { systemPrompt: "review", userContent: "source", purpose: "backstage_review", maxTokens: 900,
      trace: { budget } as Parameters<typeof installedBudget>[1]["trace"] });
    expect(run("off")).toBe(900);
    const high = run("high");
    expect(high).toBeGreaterThan(2948);
    expect(run("xhigh")).toBeGreaterThan(high);
  });
  it("a direct decision stays one call, local-only cannot wake a paid model", async () => {
    const { review, calls, hub, source } = await setup(silent, request);
    expect(await review()).toMatchObject({ llmCalls: 1, disposition: "record" });
    await hub.harness.commit(tx => setBackstageLocalOnlyInTx(tx, true), BG);
    source.candidateKey = "local-only";
    expect((await review()).llmCalls).toBe(0);
    expect(calls).toHaveLength(1);
  });
  it("does not send the quiet pass to the cloud under a local-only grant", async () => {
    const { hub, calls } = await setup();
    await hub.assistantLedger.recordDigest({
      createdAt: Date.now(), appId: "sample.calendar", appLabel: "日历", category: "work",
      disposition: "archive", urgency: "normal", digest: "材料待验收", eventIds: ["e"], situationKey: "sample",
    }, s => s);
    await hub.harness.commit(tx => setBackstageLocalOnlyInTx(tx, true), BG);
    const res = await hub._rt.superagent.runQuietSubconsciousPass({ topicId: "root", minQuietGapMs: 0 });
    expect(res?.status).toBe("failed");
    expect(calls).toHaveLength(0);
  });
  it("requires a consistent owner decision, even if the model provides a publishable draft", async () => {
    const { review } = await setup({ ...silent, disposition: "wake_owner", draftText: "不要公布" });
    expect(await review()).toMatchObject({ disposition: "record", outcomeReason: "conflicting_owner_verdict", retryable: true });
  });
  it("keeps health details out of the action question passed to the owner", async () => {
    const { review } = await setup({ ...owner, whyDelivery: "请检查 Apple Health 资料" });
    expect(await review()).toMatchObject({ reviewOutcome: "failed", disposition: "record", outcomeReason: "private_health_excluded" });
  });
  it.each([undefined, "内部安排不可发表"])("retains an unaccepted owner request, including private brief %s", async draftText => {
    const { hub, event, cid } = await setup({ ...owner, draftText });
    const count = async () => (await hub.rootConversation.entries({ order: "ascending" }, 80, undefined, BG)).items.length;
    const initial = await count();
    await event();
    const doc = await hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    expect(Object.values(doc!.records)).toContainEqual(expect.objectContaining({
      disposition: "wake_owner", reviewOutcome: "pending", outcomeReason: "owner_not_admitted",
    }));
    expect(doc!.attachNext[String(cid)] ?? []).toHaveLength(0);
    expect(await count()).toBe(initial);
    const tasks = (await hub.harness.snapshot(BackstageBudgetDoc, BG))?.reviewTasks;
    expect(Object.values(tasks!)).toContainEqual(expect.objectContaining({ lastDisposition: "wake_owner", retryable: true }));
  });
  it("does not silently digest Kulo's unaccepted work or enqueue its private brief", async () => {
    const { hub, cid, calls } = await setup({ ...owner, draftText: "内部动作" });
    const wake = () => hub._rt.superagent.handleKuloBackstageWake({ key: "manual-test", generation: 1, ownerId: "kulo",
      fromAgentId: "kulo", summary: "尚需调查", at: Date.now(), priority: true, targetKey: "topic:root", targetKind: "topic" });
    expect(await wake()).toBe(false);
    expect(await wake()).toBe(false);
    expect(calls).toHaveLength(1);
    const doc = await hub.harness.snapshot(ProactiveDeliveryDoc, BG);
    expect(doc?.attachNext?.[String(cid)] ?? []).toHaveLength(0);
    expect((await hub.harness.snapshot(WorkHandoffDoc, BG))?.maintenanceLog ?? []).toHaveLength(0);
  });
});
