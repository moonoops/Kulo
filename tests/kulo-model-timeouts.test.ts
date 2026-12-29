import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { fauxAssistantMessage, type Models } from "@earendil-works/pi-ai";
import { withRunawayGuardModels } from "../packages/hub/src/model-runaway.js";
import { createModelDeadline } from "@kulo/protocol";

describe("model inference budgets", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("allows a slow first response, then renews only the inactivity timer", () => {
    const d = createModelDeadline(undefined, "stream");
    vi.advanceTimersByTime(179_999);
    expect(d.signal.aborted).toBe(false);
    d.progress();
    vi.advanceTimersByTime(119_999);
    d.progress();
    vi.advanceTimersByTime(119_999);
    expect(d.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(d.reason).toBe("idle_timeout");
    d.progress();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("distinguishes silent startup, an opaque transport and a stream that never finishes", () => {
    const silent = createModelDeadline(undefined, "stream");
    const buffered = createModelDeadline();
    const busy = createModelDeadline(undefined, "stream");
    for (let i = 0; i < 10; i++) {
      expect(busy.signal.aborted || buffered.signal.aborted).toBe(false);
      busy.progress();
      vi.advanceTimersByTime(60_000);
      if (i === 2) expect(silent.reason).toBe("first_response_timeout");
    }
    expect(buffered.reason).toBe("total_timeout");
    expect(busy.reason).toBe("total_timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps caller cancellation separate from a timeout and releases all timers", () => {
    const parent = new AbortController();
    const d = createModelDeadline(parent.signal, "stream");
    const done = createModelDeadline(parent.signal);
    done.dispose();
    parent.abort(new Error("cancelled"));
    expect(d.signal.reason).toBe(parent.signal.reason);
    expect(d.reason).toBeUndefined();
    expect(done.signal.aborted).toBe(false);
    expect(createModelDeadline(parent.signal).signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a silent Durable stream even when the provider ignores abort", async () => {
    const input = new AssistantMessageEventStream();
    const open = vi.fn(() => input);
    const models = withRunawayGuardModels({ streamSimple: open } as unknown as Models);
    const controller = new AbortController();
    const out = models.streamSimple({ api: "fake", provider: "test", id: "test" } as never, { messages: [] }, { signal: controller.signal });
    const partial = fauxAssistantMessage("");
    input.push({ type: "start", partial });
    await vi.advanceTimersByTimeAsync(170_000);
    input.push({ type: "text_delta", delta: "", contentIndex: 0, partial });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(controller.signal.aborted).toBe(false);
    await expect(out.result()).resolves.toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("first_response_timeout"),
      kuloFailure: { stage: "model_start", timeout: "first_response_timeout" } });
    input.end(fauxAssistantMessage("too late"));
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts reasoning and tool deltas, and protects completeSimple summaries with the same idle budget", async () => {
    const input = new AssistantMessageEventStream();
    const models = withRunawayGuardModels({ streamSimple: () => input } as unknown as Models);
    const done = models.completeSimple({ api: "fake", provider: "test", id: "test" } as never, { messages: [] });
    const partial = fauxAssistantMessage("");
    await vi.advanceTimersByTimeAsync(160_000);
    input.push({ type: "thinking_delta", delta: "thinking", contentIndex: 0, partial });
    await vi.advanceTimersByTimeAsync(110_000);
    input.push({ type: "toolcall_delta", delta: "{", contentIndex: 1, partial });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("idle_timeout"),
      kuloFailure: { stage: "model_stream", timeout: "idle_timeout" } });
    input.end(partial);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
