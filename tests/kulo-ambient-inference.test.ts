import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { MODEL_TIMEOUTS } from "@kulo/protocol";
import * as loopback from "../packages/hub/src/ambient-loopback.js";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import * as hostPath from "../packages/hub/src/host-path.js";
import * as transport from "../packages/hub/src/http-transport.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { createGate, registerCleanup, useTempDir } from "./helpers/temp-env.js";

const query = { systemPrompt: "private-system", userContent: "private-message", diagnosticPurpose: "group_routing" };
const selected = { mode: "kulo-provider", providerId: "api-test", modelId: "test", revision: 7 } as const;
const readRecords = (dir: string) => fs.readFileSync(path.join(dir, "background-inference.jsonl"), "utf8")
  .trim().split("\n").map(s => JSON.parse(s));

function testStream(mode: "off" | "kulo-provider" = selected.mode) {
  vi.useFakeTimers();
  const stateDir = useTempDir("kulo-test-ambient-");
  const models = createModels();
  const model: Model<Api> = {
    id: "test", name: "Test", provider: "api-test", api: "openai-completions", input: ["text", "image"],
    baseUrl: "http://127.0.0.1:11434/v1", contextWindow: 8192, maxTokens: 4096, reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = new AssistantMessageEventStream();
  const send = vi.spyOn(models, "streamSimple").mockImplementation((_model, _ctx, opts) => {
    void opts?.onPayload?.({}, model);
    return stream;
  });
  vi.spyOn(models, "getModel").mockReturnValue(model);
  vi.spyOn(models, "checkAuth").mockResolvedValue({ type: "api_key" });
  const onUsage = vi.fn();
  const service = new AmbientModelService({
    stateDir, models, redact: (t) => t, persistedConfig: async () => ({ ...selected, mode }),
    defaultModel: () => undefined, saveConfig: async () => {}, onUsage,
  });
  registerCleanup(() => service.close());
  const partial = fauxAssistantMessage("not-a-final-answer");
  const progress = () => stream.push({ type: "thinking_delta", contentIndex: 0, delta: "private-thinking", partial });
  const records = () => readRecords(stateDir);
  return { service, send, stream, model, partial, progress, onUsage, records };
}

describe("background inference timeouts and diagnostics", () => {
  afterEach(() => vi.useRealTimers());

  it("waits for actual thinking deltas and accepts slow, progressing answers", async () => {
    const { service, send, stream, onUsage, progress, records } = testStream();
    const done = service.completeDedicatedBackgroundJson({ ...query, diagnosticResult: () => "needs_selection" });
    await vi.advanceTimersByTimeAsync(170_000);
    expect(send.mock.calls[0]?.[2]?.signal?.aborted).toBe(false);
    for (let n = 0; n < 3; n++) {
      progress();
      await vi.advanceTimersByTimeAsync(110_000);
    }
    stream.end(fauxAssistantMessage("private-answer"));
    await expect(done).resolves.toBe("private-answer");
    expect(onUsage).toHaveBeenCalledOnce();
    const rows = records();
    expect(rows.map(r => r.result)).toEqual(["started", "needs_selection"]);
    expect(rows[1]).toMatchObject({ firstResponseMs: 170_000, durationMs: 500_000, dispatchedAt: rows[0].startedAt });
    expect(JSON.stringify(rows)).not.toContain("private-");
    expect(send.mock.calls[0]![2]).not.toHaveProperty("diagnosticPurpose");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("gives a buffered local model the full budget, timed out = %s", async stalled => {
    const received = createGate(), release = createGate();
    const { port } = await createMockHttpServer({
      "GET /v1/models": { data: [] },
      "POST /v1/chat/completions": async () => {
        received.resolve();
        await release.promise;
        return { choices: [{ message: { content: "private-local" } }] };
      },
    });
    const stateDir = useTempDir("kulo-test-ambient-local-");
    const service = new AmbientModelService({
      stateDir, models: createModels(), redact: t => t, defaultModel: () => undefined,
      persistedConfig: async () => ({ mode: "local-managed", engine: "omlx", modelId: "test", revision: 1, port }),
      saveConfig: async () => {},
    });
    registerCleanup(() => service.close());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const starting = service.start();
    const done = service.completeDedicatedBackgroundJson({ ...query, throwOnFailure: true });
    const checked = stalled ? expect(done).rejects.toMatchObject({ code: "total_timeout" })
      : expect(done).resolves.toBe("private-local");
    await received.promise;
    await starting;
    await vi.advanceTimersByTimeAsync(MODEL_TIMEOUTS.totalMs - (stalled ? 0 : 1_000));
    release.resolve();
    await checked;
    expect((await service.status()).running).toBe(true);
    const rows = readRecords(stateDir);
    expect(rows.map(r => r.result)).toEqual(["started", stalled ? "total_timeout" : "ok"]);
    expect(rows[1].firstResponseMs).toBe(stalled ? undefined : MODEL_TIMEOUTS.totalMs - 1_000);
    expect(JSON.stringify(rows)).not.toContain("private-");
  });

  it("bounds the entire cold start and distinguishes it from a dispatched inference timeout", async () => {
    vi.useFakeTimers();
    const stateDir = useTempDir("kulo-test-ambient-load-");
    const health = vi.spyOn(loopback, "loopbackHealthCheck").mockResolvedValue(false);
    const executable = vi.spyOn(hostPath, "findHostExecutable").mockReturnValue(path.join(stateDir, "fake-runtime"));
    registerCleanup(() => { health.mockRestore(); executable.mockRestore(); });
    const pull = createGate();
    const commandRunner = vi.fn(async () => {
      await pull.promise;
      return { ok: true, stdout: "", stderr: "" };
    });
    const service = new AmbientModelService({
      stateDir, models: createModels(), redact: t => t, defaultModel: () => undefined, commandRunner,
      persistedConfig: async () => ({ mode: "local-managed", engine: "ollama", modelId: "test", revision: 1 }),
      saveConfig: async () => {},
    });
    registerCleanup(() => service.close());
    const starting = service.start();
    const checked = expect(service.completeDedicatedBackgroundJson({ ...query, throwOnFailure: true }))
      .rejects.toMatchObject({ code: "cold_start_timeout" });
    await vi.advanceTimersByTimeAsync(MODEL_TIMEOUTS.coldStartMs);
    expect(commandRunner).toHaveBeenCalledOnce();
    pull.resolve();
    await starting;
    await checked;
    const rows = readRecords(stateDir);
    expect(rows.map(r => r.result)).toEqual(["started", "cold_start_timeout"]);
    expect(rows[1]).not.toHaveProperty("dispatchedAt");
  });

  it.each(["first_response_timeout", "idle_timeout", "total_timeout"])("cancels stalled providers with %s", async code => {
    const { service, send, stream, partial, progress, onUsage, records } = testStream();
    const done = expect(service.completeDedicatedBackgroundJson({ ...query, throwOnFailure: true })).rejects.toMatchObject({ code });
    await vi.advanceTimersByTimeAsync(1_000);
    stream.push({ type: "start", partial });
    if (code === "first_response_timeout") {
      stream.push({ type: "thinking_delta", delta: "", contentIndex: 0, partial });
      await vi.advanceTimersByTimeAsync(MODEL_TIMEOUTS.firstResponseMs - 1_000);
    } else if (code === "idle_timeout") {
      progress();
      await vi.advanceTimersByTimeAsync(90_000);
      stream.push({ type: "text_start", contentIndex: 0, partial });
      await vi.advanceTimersByTimeAsync(MODEL_TIMEOUTS.idleMs - 90_000);
    } else {
      for (let n = 0; n < 6; n++) {
        progress();
        await vi.advanceTimersByTimeAsync(100_000);
      }
    }
    expect(send.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    await done;
    stream.end(fauxAssistantMessage("late"));
    await vi.advanceTimersByTimeAsync(1);
    expect(onUsage).not.toHaveBeenCalled();
    expect((await service.status()).running).toBe(true);
    expect(records().map(r => r.result)).toEqual(["started", code]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves explicit cancellation on the directly bound path without a timeout or late usage", async () => {
    const { service, send, stream, onUsage, records } = testStream();
    const cancel = new AbortController();
    const done = service.completeBoundText(selected.providerId, selected.modelId, { ...query, signal: cancel.signal });
    await vi.advanceTimersByTimeAsync(10);
    cancel.abort();
    await expect(done).rejects.toBe(cancel.signal.reason);
    expect(send.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    stream.end(fauxAssistantMessage("too late"));
    expect(onUsage).not.toHaveBeenCalled();
    expect(records().at(-1).result).toBe("cancelled");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends preflight promptly on cancellation, even when the caller's hook is still waiting", async () => {
    const { service, send, records } = testStream();
    const cancel = new AbortController(), gate = createGate();
    const beforeSend = vi.fn(() => gate.promise);
    const done = service.completeBoundText(selected.providerId, selected.modelId, { ...query, beforeSend, signal: cancel.signal });
    await vi.advanceTimersByTimeAsync(1);
    expect(beforeSend).toHaveBeenCalledOnce();
    cancel.abort();
    await expect(done).rejects.toBe(cancel.signal.reason);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).not.toHaveBeenCalled();
    expect(records().map(r => r.result)).toEqual(["started", "cancelled"]);
    expect(records().at(-1)).not.toHaveProperty("dispatchedAt");
  });

  it("leaves a disabled background request undispatched, including the soft-failure path", async () => {
    const { service, send, records } = testStream("off");
    await expect(service.completeDedicatedBackgroundJson(query)).resolves.toBeUndefined();
    await expect(service.completeDedicatedBackgroundJson({ ...query, throwOnFailure: true }))
      .rejects.toMatchObject({ code: "assistant_model_disabled" });
    expect(send).not.toHaveBeenCalled();
    expect(records().map(r => r.result)).toEqual(["started", "disabled", "started", "disabled"]);
    expect(records().some(r => r.dispatchedAt !== undefined)).toBe(false);
  });

  it("records truncation and billable output without accepting a partial JSON response", async () => {
    const { service, stream, records, onUsage } = testStream();
    const done = service.completeDedicatedBackgroundJson({ ...query, maxTokens: 5000, throwOnFailure: true });
    await vi.advanceTimersByTimeAsync(1);
    const msg = fauxAssistantMessage('{"items":[]}');
    stream.end({ ...msg, stopReason: "length", usage: { ...msg.usage, totalTokens: 4111, output: 4096 } });
    await expect(done).rejects.toMatchObject({ code: "assistant_model_output_length" });
    expect(onUsage).toHaveBeenCalledOnce();
    expect(records().at(-1)).toMatchObject({ result: "output_length", requestedTokens: 5000, effectiveMaxTokens: 4096, totalTokens: 4111 });
  });

  it("distinguishes an empty answer from malformed output and an unavailable model", async () => {
    const { service, stream, records } = testStream();
    const done = service.completeDedicatedBackgroundJson({ ...query, throwOnFailure: true });
    await vi.advanceTimersByTimeAsync(1);
    stream.end(fauxAssistantMessage("  "));
    await expect(done).rejects.toMatchObject({ code: "assistant_model_invalid_response" });
    expect(records().map(r => r.result)).toEqual(["started", "empty"]);
    expect((await service.status()).running).toBe(true);
  });

  it.each(["connect_timeout", "rate_limited"])("distinguishes %s from generic SDK failures", async result => {
    const { service, stream, send, onUsage, records, model } = testStream();
    const error = Object.assign(new Error("private-connection"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    const fetch = vi.spyOn(transport, "modelFetch").mockRejectedValue(error);
    registerCleanup(() => fetch.mockRestore());
    const done = service.completeDedicatedBackgroundJson({ ...query, throwOnFailure: true });
    await vi.advanceTimersByTimeAsync(1);
    const options = send.mock.calls[0]![2]!;
    if (result === "connect_timeout") {
      await expect(options.fetch!(model.baseUrl)).rejects.toBe(error);
    } else {
      await options.onResponse?.({ status: 429, headers: {} }, model);
    }
    stream.end(fauxAssistantMessage("", { stopReason: "error", errorMessage: "private-provider" }));
    await expect(done).rejects.toMatchObject({ code: result === "connect_timeout" ? result : "assistant_model_request_failed" });
    expect(onUsage).not.toHaveBeenCalled();
    expect(records().map(r => r.result)).toEqual(["started", result]);
    expect(JSON.stringify(records())).not.toContain("private-");
    if (result === "connect_timeout") expect((await service.status()).running).toBe(true);
  });
});
