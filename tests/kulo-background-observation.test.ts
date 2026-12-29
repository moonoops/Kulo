import { describe, expect, it } from "vitest";
import { memoryCheckpoint, recordFlushCheck, type InferenceReceipt } from "../packages/hub/src/background-observation.js";
import { BackgroundInferenceDiagnostics } from "../packages/hub/src/background-inference-diagnostics.js";
import type { BuiltinMemoryDocState } from "../packages/hub/src/summary-source-doc.js";
import type { ConversationMemoryCursor } from "../packages/hub/src/working-memory.js";
import { useTempDir } from "./helpers/temp-env.js";

function fixture() {
  const memory: BuiltinMemoryDocState = {
    enabled: true, clearTargetEpoch: 0, engineEpoch: 1, clearedAt: null, revision: 1,
    floorCursors: {}, pendingDeliveries: {}, pendingPurges: [],
    historyConsent: { revision: 1, grants: { 1: { through: 10, floor: 1, revision: 2 } } },
  };
  const scope = { cid: 1, memory, from: 1000, until: 2000, before: 30 };
  const cursor: ConversationMemoryCursor = { lastFlushedEntryId: 10 };
  const append = (at: number, inference: InferenceReceipt, inserted?: number) =>
    recordFlushCheck(cursor, scope, at, [{ entryId: 11 }, { entryId: 28 }], inference, inserted);
  return { scope, append, cursor, read: () => memoryCheckpoint(cursor, scope) };
}

describe("private per-conversation maintenance evidence", () => {
  it("keeps completion accounting separate from truncation and never infers output from the total", () => {
    const log = new BackgroundInferenceDiagnostics(useTempDir("kulo-diagnostic-accounting-"));
    const f = fixture();
    for (const outputTokens of [2149, undefined]) {
      const call = log.start({ diagnosticPurpose: "memory_flush", onDiagnostic: r => f.append(1200, r, 1) });
      call.budget(100, 2148);
      call.usage(2297, 2148, { stop: "stop", hasText: true, outputTokens });
      call.success("private summary");
    }
    const first = f.read()?.recent?.[0]?.inference, last = f.read()?.recent?.[1]?.inference;
    expect(first).toMatchObject({ result: "ok", stop: "stop", hasText: true, outputTokens: 2149, overBudget: true });
    expect(last).toMatchObject({ result: "ok", totalTokens: 2297, stop: "stop" });
    expect(last).not.toHaveProperty("overBudget");
    expect(JSON.stringify(f.cursor)).not.toContain("private summary");
  });

  it("binds each result to the caller even across simultaneous routing and repeated completions", () => {
    const log = new BackgroundInferenceDiagnostics(useTempDir("kulo-diagnostic-scope-"));
    const f = fixture();
    const flush = log.start({ diagnosticPurpose: "memory_flush", diagnosticRequestId: "coincidence",
      onDiagnostic: r => f.append(1200, r) });
    const route = log.start({ diagnosticPurpose: "group_routing", diagnosticRequestId: "coincidence" });
    flush.model("private-provider", "private-model", "xhigh");
    flush.budget(2048, 4096, 4096);
    flush.dispatched();
    route.budget(100, 2148, 2148);
    route.success('{"id":"member"}');
    flush.failure({ code: "assistant_model_output_length" });
    flush.success("late");
    expect(f.read()?.recent).toEqual([{ outcome: "not_committed", inference: {
      result: "output_length", effort: "xhigh", requestedTokens: 2048, budgetTokens: 4096, effectiveMaxTokens: 4096, dispatched: true,
    } }]);
    expect(JSON.stringify(f.cursor)).not.toMatch(/private-|coincidence|group_routing|member|2148|late/);
  });

  it("projects the final two receipts in order with no synthetic usage or writes", () => {
    const f = fixture();
    f.append(1200, { result: "empty" });
    f.append(1400, { result: "ok", totalTokens: 0 });
    f.append(1500, { result: "ok" }, 0);
    expect(f.cursor.flushChecks).toHaveLength(2);
    expect(f.read()).toEqual({ scope: "latest_checkpoint", recent: [
      { outcome: "not_committed", inference: { result: "ok", totalTokens: 0 } },
      { outcome: "committed", inserted: 0, inference: { result: "ok" } },
    ] });
    f.scope.until = 1400;
    expect(f.read()?.recent).toEqual([{ outcome: "not_committed", inference: { result: "ok", totalTokens: 0 } }]);
    f.scope.from = 1401;
    f.scope.until = 1450;
    expect(f.read()).toBeUndefined();
  });

  it("does not expose a cleared, excluded or later source through the counters", () => {
    const f = fixture(), { scope } = f;
    scope.memory.historyConsent!.disabled = true;
    f.append(1100, { result: "input_length" });
    expect(f.cursor.flushChecks).toBeUndefined();
    delete scope.memory.historyConsent!.disabled;
    f.append(1200, { result: "ok" }, 2);
    const grant = scope.memory.historyConsent!.grants[1]!;
    expect(f.read()?.recent).toHaveLength(1);
    for (const change of [{ cid: 2 }, { before: 28 }, { until: 1199 }, { from: 1201 }])
      expect(memoryCheckpoint(f.cursor, { ...scope, ...change })).toBeUndefined();
    for (const change of [{ engineEpoch: 2 }, { clearTargetEpoch: 1 }, { enabled: false }, { sourceRevocationRevision: 1 },
      { pendingRevokeAll: true }, { unverifiedReplica: "yes" }, { historyFloors: { 1: 11 } }])
      expect(memoryCheckpoint(f.cursor, { ...scope, memory: { ...scope.memory, ...change } })).toBeUndefined();
    grant.gaps = [[17, 18]];
    expect(f.read()).toBeUndefined();
    delete grant.gaps;
    grant.revision++;
    expect(f.read()).toBeUndefined();
  });

  it("projects again on read after a restore and never calls a reserved attempt a known failure", () => {
    const f = fixture();
    f.append(1400, { result: "output_length" });
    const r = f.cursor.flushChecks![0]!;
    Object.assign(r.inference, { result: "private", effort: "private", totalTokens: -5, hidden: "private", budgetTokens: "private" });
    Object.assign(r, { inserted: 81, userContent: "private" });
    f.cursor.consecutiveFlushFailures = 2;
    f.cursor.flushUnsettled = true;
    expect(f.read()).toEqual({ scope: "latest_checkpoint", reservedAttempts: 2,
      recent: [{ outcome: "not_committed", inference: { result: "unknown" } }] });
    Object.assign(r, { outcome: "private" });
    expect(f.read()).toEqual({ scope: "latest_checkpoint", reservedAttempts: 2 });
  });
});
