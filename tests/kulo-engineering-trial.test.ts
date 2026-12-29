import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openCandidatePermits, type CandidatePermitScope } from "@kulo/recovery";
import { previewEngineeringTrial, runEngineeringTrial } from "../scripts/evolver/engineering-trial.mjs";
import { createDeferred } from "./helpers/temp-env.js";

type Plan = {
  trialId: string; decisionId: string; ownerId: string; sessionId: string; roundId: string; recoveryEpoch: string;
  expiresAt: number; sourceHash: string; parentHash: string; candidateHash: string; judgeHash: string; isolationHash: string; cases: number[];
};
type Step = { arm: "A" | "B"; caseId: number; signal: AbortSignal };
const H = (ch: string) => ch.repeat(64), dirs: string[] = [];
const makePlan = (over: Partial<Plan> = {}): Plan => ({
  trialId: "eng-trial-1", decisionId: "dec-1", ownerId: "owner-1", sessionId: "sess-1", roundId: "round-1", recoveryEpoch: "epoch-1",
  expiresAt: Date.now() + 60_000, sourceHash: H("1"), parentHash: H("a"), candidateHash: H("b"), judgeHash: H("c"), isolationHash: H("d"), cases: [1, 2, 3, 4, 5, 6], ...over,
});
const clone = (p: Plan, over: Partial<Plan> = {}): Plan => ({ ...p, cases: [...p.cases], ...over });
const openLedger = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "kulo-eng-"))); dirs.push(dir); return openCandidatePermits(dir); };
const approved = (over: Partial<Plan> = {}) => {
  const l = openLedger(), plan = makePlan(over), scope = previewEngineeringTrial(plan) as CandidatePermitScope;
  expect(l.authority.decide(scope, "approved").status).toBe("approved");
  return { ...l, plan, scope };
};
const summary = (r: { status: string; receipt?: { status?: string; outcome?: string }; observations?: readonly unknown[] }) => [r.status, r.receipt?.status, r.receipt?.outcome, r.observations];

afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("engineering-trial", () => {
  it("denies missing or rejected permit, authority handoff, and invalid or model fields", async () => {
    const { authority, executor } = openLedger();
    const plan = makePlan({ cases: [1] }), scope = previewEngineeringTrial(plan) as CandidatePermitScope;
    expect([Object.isFrozen(scope), scope.purpose]).toEqual([true, "trial"]);
    expect(() => previewEngineeringTrial({ ...plan, modelHint: "x" } as never)).toThrow();
    let calls = 0;
    expect(summary(await runEngineeringTrial({ plan, executor, current: () => plan, execute: () => ++calls }))).toEqual(["denied", "missing", "not_started", undefined]);
    authority.decide(scope, "rejected");
    expect(summary(await runEngineeringTrial({ plan, executor, current: () => plan, execute: () => ++calls }))).toEqual(["denied", "rejected", "not_started", undefined]);
    expect(summary(await runEngineeringTrial({ plan, executor: authority as never, current: () => plan, execute: () => ++calls }))).toEqual(["denied", undefined, undefined, undefined]);
    expect(calls).toBe(0);
  });

  it("alternates by position for the controller's selected cases, binding both scope and order", async () => {
    const { plan, executor } = approved({ cases: [8, 4, 13] });
    const seen: string[] = [];
    const run = (selected: Plan) => runEngineeringTrial({
      plan: selected, executor, current: () => selected,
      execute: ({ arm, caseId }: Step) => seen.push(caseId + arm),
    });
    expect((await run(clone(plan, { cases: [4, 8, 13] }))).status).toBe("denied");
    expect((await run(clone(plan, { cases: [8, 4] }))).status).toBe("denied");
    expect(seen).toEqual([]);
    expect((await run(plan)).status).toBe("completed");
    expect(seen).toEqual(["8A", "8B", "4B", "4A", "13A", "13B"]);
  });

  it("does not start the next step when the owner narrows the selection during a wait", async () => {
    const { plan, executor } = approved({ cases: [4, 6] });
    const live = clone(plan);
    let calls = 0;
    const result = await runEngineeringTrial({
      plan, executor, current: () => live,
      waitForCapacity() { if (calls === 2) live.cases.pop(); },
      execute: () => ++calls,
    });
    expect([calls, result.status, result.observations]).toEqual([2, "denied", undefined]);
  });

  it("rejects empty, sparse, duplicate or invalid case numbers", () => {
    for (const cases of [[], new Array<number>(2), [1, 1], [1.5], [0], [-1], [Number.MAX_SAFE_INTEGER + 1]])
      expect(() => previewEngineeringTrial(makePlan({ cases }))).toThrow(/用例编号/);
  });

  it("executes alternating arms in order, resists mutation, and enforces single use", async () => {
    const { executor, plan, scope } = approved();
    expect(scope.contentHash).not.toBe(previewEngineeringTrial(clone(plan, { cases: [1] })).contentHash);
    const live = clone(plan), seen: string[] = [];
    const res = await runEngineeringTrial({
      plan, executor, current: () => live,
      execute: ({ arm, caseId }: Step) => { if (!seen.length) plan.cases.push(99); seen.push(`${caseId}${arm}`); return `${caseId}${arm}`; },
    });
    expect(seen).toEqual(["1A", "1B", "2B", "2A", "3A", "3B", "4B", "4A", "5A", "5B", "6B", "6A"]);
    expect(res).toMatchObject({ status: "completed", receipt: { status: "succeeded", outcome: "succeeded" } });
    expect([res.observations?.length, Object.isFrozen(res.observations), res.observations?.[2]]).toEqual([12, true, { caseId: 2, arm: "B", observation: "2B" }]);
    let replayCalls = 0;
    const replay = await runEngineeringTrial({ plan: live, executor, current: () => live, execute: () => ++replayCalls });
    expect([replayCalls, ...summary(replay)]).toEqual([0, "denied", "succeeded", "succeeded", undefined]);
  });

  it("fails closed on scope drift, revocation, expiration, abort, and failed compiler", async () => {
    const p0 = approved({ cases: [1] });
    let preCalls = 0;
    const pre = await runEngineeringTrial({ plan: p0.plan, executor: p0.executor, current: () => clone(p0.plan, { isolationHash: H("e") }), execute: () => ++preCalls });
    expect([preCalls, ...summary(pre)]).toEqual([0, "denied", "not_started", "not_started", undefined]);
    const d = approved({ cases: [1] });
    let live = clone(d.plan), driftCalls = 0;
    const drifted = await runEngineeringTrial({ plan: d.plan, executor: d.executor, current: () => live,
      execute: ({ arm }: Step) => { driftCalls++; live = clone(d.plan, { candidateHash: H("f") }); return arm; } });
    expect([driftCalls, ...summary(drifted)]).toEqual([1, "denied", "unknown", "unknown", undefined]);
    const r = approved({ cases: [1] });
    let revCalls = 0;
    const revoked = await runEngineeringTrial({ plan: r.plan, executor: r.executor, current: () => r.plan,
      execute: () => { revCalls++; r.authority.revoke(r.scope); return "ok"; } });
    expect([revCalls, ...summary(revoked)]).toEqual([1, "cancelled", "revoked", "unknown", undefined]);
    const a = approved({ cases: [1] }), ac = new AbortController();
    let cleaned = false;
    const aborted = await runEngineeringTrial({ plan: a.plan, executor: a.executor, current: () => a.plan,
      signal: ac.signal, execute: ({ signal }: Step) => new Promise<void>(resolve => {
        signal.addEventListener("abort", () => setImmediate(() => { cleaned = true; resolve(); }), { once: true });
        ac.abort();
      }) });
    expect(cleaned).toBe(true);
    expect(summary(aborted)).toEqual(["cancelled", "unknown", "unknown", undefined]);
    const e = approved({ cases: [1], expiresAt: Date.now() + 80 });
    expect(summary(await runEngineeringTrial({ plan: e.plan, executor: e.executor, current: () => e.plan, execute: ({ signal }: Step) => new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })) }))).toEqual(["cancelled", "expired", "unknown", undefined]);
    const f = approved({ cases: [1] });
    let failCalls = 0;
    const failed = await runEngineeringTrial({ plan: f.plan, executor: f.executor, current: () => f.plan,
      execute: ({ arm }: Step) => { failCalls++; if (arm === "B") throw new Error("编译失败"); return arm; } });
    expect([failCalls, ...summary(failed)]).toEqual([2, "failed", "failed", "failed", undefined]);
  });
});

describe("engineering trial capacity and withdrawal", () => {
  it("defers arms via waitForCapacity and denies before B on live candidateHash drift", async () => {
    const d = approved({ cases: [1] });
    let live = clone(d.plan), waits = 0;
    const arms: Array<"A" | "B"> = [];
    const enteredA = createDeferred(), releaseA = createDeferred(), enteredB = createDeferred(), releaseB = createDeferred();
    const result = runEngineeringTrial({
      plan: d.plan, executor: d.executor, current: () => live,
      waitForCapacity: () => {
        waits += 1;
        if (waits === 1) { enteredA.resolve(); return releaseA.promise; }
        if (waits === 2) { enteredB.resolve(); return releaseB.promise; }
        return Promise.resolve();
      },
      execute: ({ arm }: Step) => { arms.push(arm); return arm; },
    });
    try {
      await Promise.race([enteredA.promise, result]);
      expect([waits, arms]).toEqual([1, []]);
      releaseA.resolve();
      await Promise.race([enteredB.promise, result]);
      expect([waits, arms]).toEqual([2, ["A"]]);
      live = clone(d.plan, { candidateHash: H("f") });
      releaseB.resolve();
      const outcome = await result;
      expect([waits, arms, ...summary(outcome)]).toEqual([2, ["A"], "denied", "unknown", "unknown", undefined]);
    } finally {
      releaseA.resolve(); releaseB.resolve();
    }
  });

  it("releases promptly on hard abort when blocked wait before A never settles", async () => {
    const t = approved({ cases: [1] }), ac = new AbortController(), entered = createDeferred();
    let waits = 0, calls = 0, waitSignal: AbortSignal | undefined;
    const result = runEngineeringTrial({
      plan: t.plan, executor: t.executor, current: () => t.plan, signal: ac.signal,
      waitForCapacity: (signal: AbortSignal) => {
        waits += 1; waitSignal = signal; entered.resolve();
        return new Promise<void>(() => {});
      },
      execute: () => { calls += 1; return "ok"; },
    });
    await Promise.race([entered.promise, result]);
    expect([waits, calls, waitSignal?.aborted]).toEqual([1, 0, false]);
    ac.abort();
    const outcome = await result;
    expect([waits, calls, waitSignal?.aborted, ...summary(outcome)]).toEqual([1, 0, true, "cancelled", "not_started", "not_started", undefined]);
  });

  it("releases promptly when the user revokes while waiting for B", async () => {
    const r = approved({ cases: [1] }), enteredB = createDeferred();
    let waits = 0, waitSignal: AbortSignal | undefined;
    const arms: Array<"A" | "B"> = [];
    const result = runEngineeringTrial({
      plan: r.plan, executor: r.executor, current: () => r.plan,
      waitForCapacity: (signal: AbortSignal) => {
        waits += 1;
        if (waits === 1) return Promise.resolve();
        waitSignal = signal; enteredB.resolve();
        return new Promise<void>(() => {});
      },
      execute: ({ arm }: Step) => { arms.push(arm); return arm; },
    });
    await Promise.race([enteredB.promise, result]);
    expect([waits, arms, waitSignal?.aborted]).toEqual([2, ["A"], false]);
    r.authority.revoke(r.scope);
    const outcome = await result;
    expect([waits, arms, waitSignal?.aborted, ...summary(outcome)]).toEqual([2, ["A"], true, "cancelled", "revoked", "unknown", undefined]);
  });

  it("denies a synthetic impostor executor without invoking claim, inspect, wait, or execute", async () => {
    const plan = makePlan({ cases: [1] });
    let claimCalls = 0, inspectCalls = 0, waitCalls = 0, stepCalls = 0;
    const impostor = {
      claim: () => { claimCalls += 1; return { granted: true, signal: new AbortController().signal, finish: () => ({ status: "succeeded" }) }; },
      inspect: () => { inspectCalls += 1; return { status: "running" }; },
    } as never;
    const outcome = await runEngineeringTrial({
      plan, executor: impostor, current: () => plan,
      waitForCapacity: async () => { waitCalls += 1; },
      execute: () => { stepCalls += 1; return "ok"; },
    });
    expect([claimCalls, inspectCalls, waitCalls, stepCalls, ...summary(outcome)]).toEqual([0, 0, 0, 0, "denied", undefined, undefined, undefined]);
  });
});
