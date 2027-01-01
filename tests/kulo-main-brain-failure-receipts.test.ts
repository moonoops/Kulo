import { describe, expect, it, vi } from "vitest";
import { describeKuloError, type ExternalAgentRun } from "@kulo/protocol";
import { MainBrainFailureTracker } from "../packages/env/src/main-brain-failure.js";
import { isExternalAgentResponse } from "../packages/env/src/external-agent-validation.js";
import { createExternalRunStreamController, type ActiveTurn } from "../packages/hub/src/main-brain-acp-helpers.js";
import { generateMainBrainFallback } from "../packages/hub/src/main-brain-delta-sync.js";
import { failureEvidence, observeFailedRun, replayBlocked } from "../packages/hub/src/main-brain-recovery.js";
import { describeReplyFailure } from "../packages/web/src/kulo-error.js";
import { getLanguage, setLanguage } from "../packages/web/src/kulo-i18n.js";

const options = {
  clientKind: "antigravity" as const, userMessage: "Synthetic request",
  alternatives: { otherOnlineAntigravityDevices: [], otherExternalClients: [] },
};
const active = () => ({
  conversationId: 42, runId: "receipt-fixture", runEpoch: 3, inputEntryIds: [9], relayIds: new Set(),
} as ActiveTurn);
const run = (patch: Partial<ExternalAgentRun> = {}): ExternalAgentRun => ({
  id: "receipt-fixture", taskId: "main-brain-conv-42", runEpoch: 3, kind: "antigravity", state: "uncertain",
  text: "", events: [], permissions: [], nextSequence: 1, ...patch,
});

describe("main chat recovery receipts", () => {
  it.each(["zh-CN", "en"] as const)("does not infer retry permission from an unfamiliar %s receipt or its diagnostic", language => {
    const previous = getLanguage();
    setLanguage(language);
    try {
      const reason = "main_brain_future_timeout";
      expect.soft(replayBlocked(reason)).toBe(true);
      expect.soft(replayBlocked("main_brain_isolation")).toBe(true);
      for (const describeError of [describeKuloError, describeReplyFailure]) {
        const card = describeError({ reason, detail: "503 gateway timeout. Retry now." });
        expect.soft(card.retryable).toBe(false);
        expect.soft(card.hint).not.toMatch(/retry|重试/i);
      }
      for (const code of ["main_brain_launch_timeout", "main_brain_dispatch_rejected", "main_brain_offline", "main_brain_model"]) {
        expect(replayBlocked(code)).toBe(false);
        expect(describeReplyFailure({ reason: code }).retryable).toBe(true);
      }
    } finally { setLanguage(previous); }
  });
  it("I01: a deadline with no receipt must not turn into a disconnection or invite a replay", async () => {
    const reply = await generateMainBrainFallback({ ...options, error: new Error("Deadline expired") });
    expect.soft(reply.category).toBe("timeout");
    expect.soft(reply.message).toContain("超时");
    expect.soft(reply.message).not.toMatch(/连接中断|掉线/);
    for (const describeError of [describeKuloError, describeReplyFailure]) {
      const card = describeError({ reason: reply.reason, detail: reply.message });
      expect.soft(card.title).toContain("超时");
      expect.soft(card.retryable).toBe(false);
    }
  });

  it.each(["zh-CN", "en"] as const)("keeps the %s timeout detail distinct from its heading without losing an accepted task", async language => {
    const previous = getLanguage();
    setLanguage(language);
    try {
      const input = { ...options, language, error: new Error("Deadline expired") };
      const timeout = await generateMainBrainFallback(input);
      const card = describeReplyFailure({ reason: timeout.reason, detail: timeout.message });
      expect(card.hint).not.toContain(card.title);
      expect(card.hint).toContain(language === "en" ? "unconfirmed" : "未确认");
      const accepted = await generateMainBrainFallback({ ...input, evidence: { receipt: "dispatched", ticketId: "T-0009" } });
      const handoff = describeReplyFailure({ reason: accepted.reason, detail: accepted.message });
      expect(handoff.hint).toContain("T-0009");
      expect(handoff.hint).toContain(language === "en" ? "timed out" : "超时");
    } finally { setLanguage(previous); }
  });

  it.each([
    ["401 unauthenticated", "main_brain_auth", "auth"],
    ["429 resource_exhausted", "main_brain_quota", "quota"],
    ["offline", "main_brain_offline", "gateway_unavailable"],
    ["model not found", "main_brain_model", "model_not_found"],
    ["pi_credential_refresh_failed timed out", "main_brain_credential_refresh", "auth"],
  ])("A05: retains the specific %s failure and never runs a paid fallback", async (message, reason, kind) => {
    const complete = vi.fn();
    const fb = await generateMainBrainFallback({
      ...options, error: new Error(message), evidence: { receipt: "not_submitted" },
      ambientModel: { status: vi.fn().mockResolvedValue({ mode: "api", running: true }), completeDedicatedBackgroundJson: complete },
    });
    expect(fb.reason).toBe(reason);
    expect(fb.usedLocalModel).toBe(false);
    expect(complete).not.toHaveBeenCalled();
    expect(describeReplyFailure({ reason, detail: fb.message })).toMatchObject({ kind, retryable: true });
    expect(fb.message).not.toContain("连接中断");
  });

  it("keeps the terminal reason and the side-effect state independent of model output", async () => {
    const inspector = vi.fn();
    const fb = await generateMainBrainFallback({
      ...options, error: new Error("offline or unauthorized (private upstream text)"),
      evidence: observeFailedRun(active(), run({ uncertainReason: "timeout" }), true),
      ambientModel: { status: inspector, completeDedicatedBackgroundJson: vi.fn() },
    });
    expect(fb).toMatchObject({ category: "timeout", reason: "main_brain_timeout", usedLocalModel: false });
    expect(fb.message).not.toMatch(/private|离线|登录/);
    expect(inspector).not.toHaveBeenCalled();
    expect((await generateMainBrainFallback({ ...options, error: new Error("unexpected provider failure") })).message).not.toContain("连接中断");
  });

  it("only trusts no-execution receipts from the bound attempt, before any side effects", () => {
    const local = new MainBrainFailureTracker(true);
    local.invoking({ name: "kulo_skill", args: { action: "read" } });
    local.nativeTool();
    local.correction("kulo_dispatch");
    const correction = local.failure(true, "uncertain", "Deadline expired", "timeout");
    expect(correction).toEqual({ receipt: "dispatch_rejected", cause: "timeout" });
    local.invoking({ name: "kulo_dispatch", args: {} });
    local.correction("kulo_dispatch");
    expect(local.failure(true, "uncertain").receipt).toBe("unconfirmed");
    const federated = new MainBrainFailureTracker(false);
    federated.correction("kulo_dispatch");
    expect(federated.failure(true, "uncertain").receipt).toBe("unconfirmed");
    const noAck = new MainBrainFailureTracker(false);
    noAck.sendingPrompt();
    expect(noAck.failure(false, "failed", "prompt timed out")).toEqual({ receipt: "unconfirmed", cause: "timeout" });
    for (const patch of [{ id: "other" }, { runEpoch: 1 }, { taskId: "main-brain-conv-41" }]) {
      expect(observeFailedRun(active(), run({ ...patch, mainBrainFailure: correction }), true).receipt).toBe("unconfirmed");
    }
    expect(observeFailedRun(active(), run({ mainBrainFailure: { receipt: "not_submitted" } }), true).receipt).toBe("unconfirmed");
    const a = active();
    a.dispatchedInput = 8;
    expect(failureEvidence(a, true)).toEqual({ receipt: "unconfirmed" });
    const wire = (patch: Partial<ExternalAgentRun>) => isExternalAgentResponse({ type: "run", run: run(patch) });
    expect(wire({ mainBrainFailure: correction })).toBe(true);
    expect(wire({ mainBrainFailure: correction, state: "completed" })).toBe(false);
    expect(wire({ mainBrainFailure: { ...correction, privateText: "should never be accepted" } as typeof correction })).toBe(false);
  });

  it("reconciles terminal push-only errors and preserves earlier effects across incremental snapshots", () => {
    const a = active();
    const stream = createExternalRunStreamController({
      active: a, initialRun: run({ state: "running" }), client: { kind: "antigravity" }, chosenModelId: "test",
      turnId: "fixture", joinCarried: s => s, redact: s => s, isEnvOffline: () => false, publishOverlay: () => {},
    });
    const base = { envId: "local", runId: a.runId, taskId: "main-brain-conv-42", runEpoch: 3 };
    stream.applyDelta({ ...base, sequence: 1, event: { sequence: 1, at: 1, type: "tool", text: "operation" } });
    stream.applyDelta({ ...base, sequence: 2, state: "uncertain", error: "Deadline expired" });
    expect(stream.needReconcile).toBe(true);
    expect(observeFailedRun(a, run({ state: "failed", events: [] }), true).receipt).toBe("unconfirmed");
  });
});
