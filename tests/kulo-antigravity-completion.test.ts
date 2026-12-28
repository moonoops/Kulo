import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { completeAntigravity } from "../packages/env/src/antigravity-completion.js";
import { createFakeAcpPipe, type FakeAcpHarnessOptions } from "./helpers/acp-harness.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

const review = {
  operation: "model_complete", binding: { kind: "antigravity", envId: "local", verifiedAt: 10 },
  modelId: "gemini-4-neon", thinkingLevel: "high", systemPrompt: "Review summary", userContent: '{"count":10}', maxTokens: 400,
} satisfies ExternalAgentRequest;

function fixture(options: FakeAcpHarnessOptions = {}) {
  const acp = createFakeAcpPipe(options);
  const stateDir = useTempDir("kulo-agy-review");
  const controller = new AbortController();
  const cleanup = vi.fn(async () => true);
  const progress = vi.fn();
  const run = (request = review) => completeAntigravity(request, {
    stateDir, executable: process.execPath, signal: controller.signal, progress, redact: s => s.replace("sensitive", "filtered"),
    pipe: async spec => ({ ...await acp.pipeFactory(spec), cleanup }),
  });
  return { run, acp, controller, stateDir, cleanup, progress };
}

describe("Antigravity review completion", () => {
  it("sends only the one requested review to a fresh verified, isolated tool-free session", async () => {
    let agent = "";
    const { run, acp, stateDir, cleanup, progress } = fixture({ onTurn(turn) {
      const { cwd } = acp.latestPipe!.options;
      agent = fs.readFileSync(path.join(cwd, ".agents/agents/kulo-review/agent.md"), "utf8");
      turn.emitThought("private thought");
      turn.emitUpdate({ sessionUpdate: "token_usage", model: review.modelId, usage: { inputTokens: 8, outputTokens: 7, totalTokens: 15 } });
      turn.emitText("review: ");
      turn.emitText("sensitive");
      turn.finish();
    } });
    for (let i = 0; i < 2; i++) {
      expect(await run()).toEqual({ type: "model_completion", modelId: review.modelId, text: "review: filtered", tokens: 15 });
      expect(fs.readdirSync(stateDir)).toEqual([]);
    }
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(progress.mock.calls).toEqual([[], [], [], [], [], []]);
    expect(new Set(acp.pipes.map(p => p.options.cwd)).size).toBe(2);
    expect(agent).toContain("tools: []");
    expect(agent).not.toContain("search_web");
    expect(acp.latestPipe!.options.args).toEqual(["acp", "--process-per-session", "--agent", "kulo-review",
      "--include-default-customizations=false", "--gemini-dir", expect.stringContaining("agy-review-")]);
    expect(acp.sent[0]?.params?.clientCapabilities).toMatchObject({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(acp.sent.filter(m => m.method === "session/new").map(m => m.params?.mcpServers)).toEqual([[], []]);
    expect(acp.sent.some(m => m.method === "session/resume" || m.method === "session/load")).toBe(false);
    expect(acp.seenPrompts).toEqual([review.userContent, review.userContent]);
    expect(acp.seenSystemPromptAppends).toEqual([review.systemPrompt, review.systemPrompt]);
    expect(acp.seenConfigChanges.slice(0, 2)).toMatchObject([
      { configId: "model", value: review.modelId }, { configId: "thought_level", value: review.thinkingLevel },
    ]);
  });

  it("stops before prompt delivery on an unconfirmed model, stale effort, or foreign command", async () => {
    for (const options of [
      { handlers: { "session/set_config_option": () => ({}) } },
      { handlers: { "session/set_config_option": () => ({ configOptions: [
        { id: "model", currentValue: "unexpected" }, { id: "thought_level", currentValue: "high" },
      ] }) } },
      { availableCommands: [{ name: "foreign:secret" }] },
      { sessionNewError: { code: 42, message: "sensitive" } },
    ]) {
      const fx = fixture(options);
      await expect(fx.run()).rejects.toThrow(/^Antigravity review failed/);
      expect(fx.acp.seenPrompts).toEqual([]);
      expect(fx.cleanup).toHaveBeenCalledOnce();
      expect(fs.readdirSync(fx.stateDir)).toEqual([]);
    }
    const fx = fixture();
    await expect(fx.run({ ...review, thinkingLevel: "low" })).rejects.toThrow();
    expect(fx.acp.seenPrompts).toEqual([]);
  });

  it("rejects tool calls, model drift, partial responses and excess output", async () => {
    for (const event of ["tool", "drift", "usage-drift", "max_tokens", "overbudget", "empty"]) {
      const fx = fixture({ onTurn(t) {
        if (event === "tool") t.emitTool("search_web");
        if (event === "drift") t.emitUpdate({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "other" }] });
        if (event === "usage-drift") t.emitUpdate({ sessionUpdate: "token_usage", model: "other", usage: { totalTokens: 1 } });
        if (event === "overbudget") t.emitUpdate({ sessionUpdate: "token_usage", usage: { outputTokens: 500, totalTokens: 500 } });
        if (event !== "empty") t.emitText("Untrusted");
        t.finish(event === "max_tokens" ? event : undefined);
      } });
      await expect(fx.run()).rejects.toThrow();
      expect(fx.cleanup).toHaveBeenCalledOnce();
      expect(fs.readdirSync(fx.stateDir)).toEqual([]);
    }
  });

  it("denies permission requests and ignores content produced after the refusal", async () => {
    const fx = fixture({ autoFinish: false });
    const reply = fx.run();
    await waitFor(() => fx.acp.seenPrompts.length === 1);
    fx.acp.emit({ method: "session/request_permission", id: "untrusted", params: {
      sessionId: fx.acp.latestSessionId, toolCall: { title: "Read file" },
      options: [{ optionId: "yes", kind: "allow_once" }],
    } });
    fx.acp.emitText("Result after forbidden action");
    fx.acp.emitFinish();
    await expect(reply).rejects.toThrow();
    expect(fx.acp.sent.find(m => m.id === "untrusted")?.result).not.toMatchObject({ outcome: { optionId: "yes" } });
    expect(fx.cleanup).toHaveBeenCalledOnce();
  });

  it("aborts a stalled handshake before any user content is submitted", async () => {
    const fx = fixture({ handlers: { initialize: () => undefined } });
    const reply = fx.run();
    await waitFor(() => fx.acp.sent.length === 1);
    fx.controller.abort();
    await expect(reply).rejects.toMatchObject({ name: "AbortError" });
    expect(fx.acp.seenPrompts).toEqual([]);
    expect(fx.cleanup).toHaveBeenCalledOnce();
    expect(fs.readdirSync(fx.stateDir)).toEqual([]);
  });

  it("aborts the waiting review and tears down the temporary workspace", async () => {
    const fx = fixture({ autoFinish: false });
    const reply = fx.run();
    await waitFor(() => fx.acp.seenPrompts.length === 1);
    fx.controller.abort();
    await expect(reply).rejects.toMatchObject({ name: "AbortError" });
    expect(fx.acp.cancelCount).toBe(1);
    expect(fx.cleanup).toHaveBeenCalledOnce();
    expect(fs.readdirSync(fx.stateDir)).toEqual([]);
  });
});
