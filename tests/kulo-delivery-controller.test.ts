import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openCandidatePermits } from "@kulo/recovery";
import { previewDeliverySource, runDeliverySource } from "../scripts/evolver/delivery-controller.mjs";
import { digest } from "../scripts/evolver/source-candidate.mjs";
import { useTempDir, writeFile } from "./helpers/temp-env.js";

// The portable tests need neither a Mac build nor a running guest. Use the
// real source planner and ledger, with a two-file inventory in memory.
vi.mock("../scripts/evolver/delivery-copy.mjs", async () => {
  const { digest, planSourceCandidate } = await import("../scripts/evolver/source-candidate.mjs");
  return { digest, prepareDeliverySource(_base: string, allowed: string[], changes: object[]) {
    const files = new Map(["a", "b", "packages/hub/src/job.ts"].map(path => [path, Buffer.from("old")]));
    const { bindings } = planSourceCandidate({ files, allowed, changes });
    return { bindings: { ...bindings, judgeHash: digest("judge"), isolationHash: digest("worker") }, edits: changes };
  } };
});

function fixture() {
  const base = useTempDir("kulo-delivery-controller");
  const { authority, executor } = openCandidatePermits(base);
  const request = {
    identity: { trialId: "trial", decisionId: randomUUID(), ownerId: "qa", roundId: "round", sessionId: "lab",
      recoveryEpoch: "qa", expiresAt: Date.now() + 60_000 },
    allowed: ["a", "b"], changes: [{ path: "a", before: digest("old"), text: "new" }],
    cases: [2, 6], target: "guest",
  };
  const { scope, steps } = previewDeliverySource(base, request);
  const run = { base, executor, current: () => request };
  return { request, run, steps, scope, authority };
}

describe("separate controller for disposable delivery trials", () => {
  it("checks an exported proposal against the controller's files and asks for a fresh trial after an edit", async () => {
    const { request, run, authority } = fixture();
    const path = "packages/hub/src/job.ts";
    writeFile(join(run.base, path), "old");
    const edit = { path, before: digest("old"), find: "old", replace: "new" };
    const proposal = { format: "kulo-source-v1", edits: [edit] };
    const { changes, ...plan } = request;
    const input = { ...plan, allowed: [path], proposal };
    expect(() => previewDeliverySource(run.base, { ...input, changes })).toThrow();
    expect(() => previewDeliverySource(run.base, { ...input, allowed: ["a"] })).toThrow();
    const preview = previewDeliverySource(run.base, input);
    expect(preview.edits).toEqual([{ path, before: edit.before, text: "new" }]);
    const dispatch = vi.fn(async (_target: string, step: Record<string, unknown>) => step);
    const options = { ...run, dispatch, current: () => input };
    expect((await runDeliverySource(options)).status).toBe("denied");
    authority.decide(preview.scope, "approved");
    edit.replace = "different";
    expect((await runDeliverySource(options)).status).toBe("denied");
    expect(dispatch).not.toHaveBeenCalled();
    edit.replace = "new";
    expect((await runDeliverySource(options)).status).toBe("failed");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]![1].changes).toEqual(preview.edits);
    writeFile(join(run.base, path), "edited elsewhere");
    expect(() => previewDeliverySource(run.base, input)).toThrow();
  });

  it("requires the exact target and sends no owner, ledger or answers to the VM", async () => {
    const { request, run, steps, scope, authority } = fixture();
    expect(steps.map(s => s.arm)).toEqual(["A", "B", "B", "A"]);
    const dispatch = vi.fn(async (_target: string, step: Record<string, unknown>) => ({ ...step, observation: { caseId: 2 } }));
    const opts = { ...run, dispatch };
    expect((await runDeliverySource(opts)).status).toBe("denied");
    authority.decide(scope, "approved");
    request.target = "other";
    expect((await runDeliverySource(opts)).status).toBe("denied");
    expect(dispatch).not.toHaveBeenCalled();
    request.target = "guest";
    let waits = 0;
    const result = await runDeliverySource({ ...opts, waitForCapacity: () => { if (++waits === 2) request.allowed.pop(); } });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(Object.keys(dispatch.mock.calls[0]![1]).sort()).toEqual(["allowed", "arm", "caseId", "changes", "snapshot", "stepId"]);
    expect(result.status).toBe("denied");
    expect(result.assessment).toBeUndefined();
  });

  it.each(["disconnected", "stale", "failed", "bad evidence"])("does not retry or score after %s", async kind => {
    const { run, scope, authority } = fixture();
    authority.decide(scope, "approved");
    const dispatch = vi.fn(async (_target: string, step: Record<string, unknown>) => {
      if (kind === "disconnected") throw new Error("guest unavailable");
      if (kind === "stale") return { ...step, stepId: "stale" };
      return kind === "failed" ? step : { ...step, observation: { caseId: step.caseId } };
    });
    const opts = { ...run, dispatch };
    const result = await runDeliverySource(opts);
    const known = kind === "failed" || kind === "bad evidence";
    expect(result.status).toBe(known ? "failed" : "interrupted");
    expect(result.receipt?.outcome).toBe(known ? "failed" : "unknown");
    expect(result.assessment).toBeUndefined();
    expect((await runDeliverySource(opts)).status).toBe("denied");
    expect(dispatch).toHaveBeenCalledTimes(kind === "bad evidence" ? 4 : 1);
  });
});
