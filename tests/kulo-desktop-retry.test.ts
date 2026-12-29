import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { readDesktopRootDelivery } from "../packages/hub/src/desktop-root-delivery.js";
import { createHubFixture, waitForTopicSettled, type ScriptedFn, type ScriptedReply } from "./helpers/hub-harness.js";

type MessageId = number;
type Step = ScriptedReply | ScriptedFn;
type RetryTarget = { sourceMessageId: MessageId; failureTaskId: number };
const OK = { status: "published", publicationCount: 1 };
const UNAVAILABLE = { status: "failed", publicationCount: 0, interruption: "gateway_unavailable" };
const failHttp = (status: number, detail = "secret-provider-detail"): ScriptedFn => async (_ctx, { options, model }) => {
  await options?.onResponse?.({ status, headers: { "x-test": "secret-header" } }, model);
  return fauxAssistantMessage([], { stopReason: "error", errorMessage: detail });
};

const setup = async (...orchestrator: Step[]) => {
  const { hub } = await createHubFixture({ orchestrator });
  let number = 0;
  const seen = new Set<MessageId>();
  const waitNote = async () => {
    const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.retryable && !seen.has(m.id)), 4000);
    const note = view.messages.find(m => m.meta?.retryable && !seen.has(m.id));
    if (!note || note.meta?.failureTaskId == null) throw new Error("Expected retryable failure note");
    seen.add(note.id);
    return { view, failureTaskId: Number(note.meta.failureTaskId) };
  };
  const fail = async (text: string): Promise<RetryTarget> => {
    await (await hub.sendUserMessage(text, { requestId: "prior-" + ++number })).wait(BG);
    const { view, failureTaskId } = await waitNote();
    const user = view.messages.find(m => m.role === "user" && m.text === text);
    if (!user) throw new Error(`Expected user message "${text}"`);
    return { sourceMessageId: user.id, failureTaskId };
  };
  const regular = async (text: string, reply: string) => {
    await (await hub.sendUserMessage(text)).wait(BG);
    await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "user" && m.text === text) && v.messages.some(m => m.text === reply));
  };
  const sendRetry = (requestId: string, retryOf: RetryTarget) => hub.deliverClientMessage({ type: "chat.retry", requestId, topicId: "root", expectedConversationId: Number(hub.rootConversation.id), retryOf });
  const retryOk = async (id: string, target: RetryTarget, reply: string) => { await sendRetry(id, target); await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === reply)); };
  const retryFail = async (id: string, target: RetryTarget) => { await sendRetry(id, target); return waitNote(); };
  const observe = async (signal = AbortSignal.timeout(10_000)) => {
    const report = vi.fn(), retryReport = vi.fn();
    await readDesktopRootDelivery(hub, signal, report, retryReport);
    return { report, retryReport };
  };
  return { hub, fail, regular, retryOk, retryFail, observe };
};

describe("readDesktopRootDelivery retry observation", () => {
  it("reports regular success then pre-observation retry success independently", async () => {
    const s = await setup(failHttp(503), "regular answer", "retry answer"), original = await s.fail("failed before observation");
    const { report, retryReport } = await s.observe();
    expect([report.mock.calls, retryReport.mock.calls]).toEqual([[], []]);
    await s.regular("fresh regular question", "regular answer");
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(OK));
    expect(retryReport).not.toHaveBeenCalled();
    await s.retryOk("retry-after-regular", original, "retry answer");
    await vi.waitFor(() => expect(retryReport).toHaveBeenCalledWith(OK));
    expect([report.mock.calls, retryReport.mock.calls]).toEqual([[[OK]], [[OK]]]);
  });

  it("reports retry then regular in opposite order without double-reporting or leaking secrets", async () => {
    const s = await setup(failHttp(503), "secret-retry-1", "secret-regular-1", "secret-regular-2");
    const original = await s.fail("secret-before");
    const signal = AbortSignal.timeout(10_000), { report, retryReport } = await s.observe(signal), reportOnly = vi.fn();
    await readDesktopRootDelivery(s.hub, signal, reportOnly);
    await s.retryOk("retry-observed", original, "secret-retry-1");
    await vi.waitFor(() => expect(retryReport).toHaveBeenCalledWith(OK));
    expect([report.mock.calls, reportOnly.mock.calls]).toEqual([[], []]);
    await s.regular("secret-input-1", "secret-regular-1");
    await vi.waitFor(() => { expect(report).toHaveBeenCalledWith(OK); expect(reportOnly).toHaveBeenCalledWith(OK); });
    await s.regular("secret-input-2", "secret-regular-2");
    const calls = [report.mock.calls, retryReport.mock.calls, reportOnly.mock.calls];
    expect(calls).toEqual([[[OK]], [[OK]], [[OK]]]);
    expect(JSON.stringify(calls)).not.toMatch(/secret/i);
  });

  it("maps a 503 retry failure to gateway_unavailable and stays one-shot", async () => {
    const s = await setup(failHttp(503), failHttp(503, "secret-retry"), "recovered answer"), original = await s.fail("secret-original");
    const { report, retryReport } = await s.observe();
    const { failureTaskId } = await s.retryFail("retry-503", original);
    await vi.waitFor(() => expect(retryReport).toHaveBeenCalledWith(UNAVAILABLE));
    await s.retryOk("retry-recovers", { sourceMessageId: original.sourceMessageId, failureTaskId }, "recovered answer");
    expect([report.mock.calls, retryReport.mock.calls]).toEqual([[], [[UNAVAILABLE]]]);
    expect(JSON.stringify(retryReport.mock.calls)).not.toMatch(/secret/i);
  });

  it("never counts a new failure after observation as an original retry even when retried", async () => {
    const s = await setup("first answer", failHttp(503), "post-retry answer");
    await s.regular("before observation", "first answer");
    const { report, retryReport } = await s.observe();
    const after = await s.fail("after observation");
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(UNAVAILABLE));
    await s.retryOk("retry-after", after, "post-retry answer");
    expect(retryReport).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("stops reporting after abort", async () => {
    const s = await setup(failHttp(503), "regular answer", "retry answer"), original = await s.fail("before abort");
    const canceled = new AbortController(), partial = new AbortController();
    const stale = await s.observe(canceled.signal), mid = await s.observe(partial.signal), active = await s.observe();
    canceled.abort();
    await s.regular("regular after abort", "regular answer");
    await vi.waitFor(() => { expect(active.report).toHaveBeenCalledWith(OK); expect(mid.report).toHaveBeenCalledWith(OK); });
    partial.abort();
    await s.retryOk("retry-after-abort", original, "retry answer");
    await vi.waitFor(() => expect(active.retryReport).toHaveBeenCalledWith(OK));
    expect([stale.report.mock.calls, stale.retryReport.mock.calls, mid.report.mock.calls, mid.retryReport.mock.calls]).toEqual([[], [], [[OK]], []]);
  });
});
