import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CandidateHealthChallenge, CandidateHealthObservation } from "../packages/recovery/src/candidate-health.js";

const mockProbe = vi.hoisted(() => ({
  policy: "7".repeat(64),
  runMacHealthProbe: vi.fn<
    (opts: {
      root: string; challenge: CandidateHealthChallenge; signal: AbortSignal;
      beforeDispatch: () => boolean | Promise<boolean>;
    }) => Promise<CandidateHealthObservation | undefined>
  >(),
}));

vi.mock("../packages/recovery/src/mac-health-probe.js", () => ({
  MAC_HEALTH_POLICY: mockProbe.policy,
  runMacHealthProbe: mockProbe.runMacHealthProbe,
}));

import { isVerifiedCandidateHealth } from "../packages/recovery/src/candidate-health.js";
import { openCandidatePermits } from "../packages/recovery/src/candidate-permits.js";
import {
  previewHealthTrial, runApprovedHealthTrial, type HealthTrialOptions, type HealthTrialPlan,
} from "../packages/recovery/src/health-trial.js";
import { createReleaseManifest, readReleaseIdentity, writeReleaseManifest } from "../packages/recovery/src/manifest.js";

const tempDirs: string[] = [];

async function createRelease(parent: string, name: string, tag = "v1") {
  const root = join(parent, name);
  fs.mkdirSync(join(root, "dist"), { recursive: true });
  fs.mkdirSync(join(root, "web/dist"), { recursive: true });
  fs.writeFileSync(join(root, "web/dist/index.html"), `<main>${tag}</main>`);
  fs.writeFileSync(join(root, "dist/runtime.js"), `export const tag = ${JSON.stringify(tag)};\n`);
  writeReleaseManifest(root, await createReleaseManifest(root, { version: "1.0.0", kind: "custom" }));
  return { root, identity: readReleaseIdentity(root) };
}

const passingObservation = (task: CandidateHealthChallenge): CandidateHealthObservation => ({
  inputs: [{ id: 1, requestId: task.requestId, text: task.input }],
  attempt: { status: "published", toolCount: 1, toolErrors: 0, publicationIds: [2] },
  continuation: { callId: task.toolCallId, isError: false },
  output: { id: 2, text: task.reply },
  history: { text: task.input, deniedStatus: 403 },
  memory: { before: [task.memoryTerm], removed: 1, after: [] },
});

async function setup(tag = "v1", approve = true) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "kulo-health-trial-")));
  tempDirs.push(dir);
  const dataDir = join(dir, "data"), { root, identity } = await createRelease(dir, "release-a", tag);
  const { authority, executor } = openCandidatePermits(dataDir);
  const plan: HealthTrialPlan = {
    trialId: "trial-" + randomUUID(), decisionId: "decision-" + randomUUID(),
    ownerId: "private-owner-secret", sessionId: "private-session-secret",
    roundId: "round-" + randomUUID(), recoveryEpoch: "epoch-private-1",
    expiresAt: Date.now() + 60_000, root, identity,
  };
  const scope = previewHealthTrial(plan);
  if (approve) authority.decide(scope, "approved");
  const run = (extra?: Partial<HealthTrialOptions>) =>
    runApprovedHealthTrial({ plan, executor, current: () => plan, ...extra });
  return { dir, dataDir, root, identity, authority, executor, plan, scope, run };
}

beforeEach(() => {
  mockProbe.runMacHealthProbe.mockReset();
  mockProbe.runMacHealthProbe.mockImplementation(async ({ challenge, beforeDispatch }) =>
    (await beforeDispatch()) ? passingObservation(challenge) : undefined,
  );
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("trusted health trial controller", () => {
  it("runs one verified trial, enforces single-use, validates inputs and leaks no private fields", async () => {
    const { dataDir, authority, plan, scope, run } = await setup("v1", false);
    expect(Object.isFrozen(scope)).toBe(true);
    expect(scope.purpose).toBe("trial");
    expect(scope.policyVersion).toContain(mockProbe.policy);
    expect(JSON.stringify(scope)).not.toMatch(new RegExp(`${plan.trialId}|release-a`));

    for (const bad of [
      { trialId: "bad id!" }, { root: "relative/release" }, { root: "/" }, { expiresAt: 0 },
      { ownerId: " leading" }, { identity: { ...plan.identity, privateNote: "x" } as never },
    ]) expect(() => previewHealthTrial({ ...plan, ...bad })).toThrow();

    expect(await run()).toMatchObject({ status: "denied", receipt: { status: "missing", outcome: "not_started" } });
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(mockProbe.runMacHealthProbe).not.toHaveBeenCalled();

    let task: CandidateHealthChallenge | undefined;
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ root, challenge, beforeDispatch }) => {
      expect(root).toBe(plan.root);
      task = challenge;
      return (await beforeDispatch()) ? passingObservation(challenge) : undefined;
    });

    authority.decide(scope, "approved");
    const completed = await run({ plan: { ...plan, secretToken: "sk-live-private" } as HealthTrialPlan });
    expect(completed).toMatchObject({
      status: "completed", receipt: { status: "succeeded", outcome: "succeeded" },
      report: { status: "passed", trialId: plan.trialId, releaseId: plan.identity.id, inventoryHash: plan.identity.inventoryHash },
    });
    expect(isVerifiedCandidateHealth(completed.report, plan)).toBe(true);
    expect(mockProbe.runMacHealthProbe).toHaveBeenCalledTimes(1);

    const serialized = JSON.stringify(completed);
    for (const secret of [
      plan.ownerId, plan.sessionId, plan.decisionId, plan.roundId, plan.recoveryEpoch, plan.root,
      "sk-live-private", task!.input, task!.reply, task!.memoryTerm,
    ]) expect(serialized).not.toContain(secret);
    for (const file of fs.readdirSync(join(dataDir, "recovery"))) {
      const raw = fs.readFileSync(join(dataDir, "recovery", file));
      for (const secret of [plan.ownerId, plan.sessionId, plan.decisionId, plan.roundId, plan.root]) {
        expect(raw.includes(secret)).toBe(false);
      }
    }

    const replay = await run();
    expect(replay).toMatchObject({ status: "denied", receipt: { status: "succeeded", outcome: "succeeded" } });
    expect(replay.report).toBeUndefined();
    expect(mockProbe.runMacHealthProbe).toHaveBeenCalledTimes(1);
  });

  it("rejects forged executors and tampered subject, target, location, root, recipient, epoch or decision", async () => {
    const { dir, executor, plan, scope, run } = await setup("same");
    const copied = await createRelease(dir, "release-copy", "same");
    const changed = await createRelease(dir, "release-other", "different");
    expect(copied.identity.inventoryHash).toBe(plan.identity.inventoryHash);
    expect(previewHealthTrial({ ...plan, root: copied.root }).targetHash).not.toBe(scope.targetHash);

    const fakeClaim = vi.fn(() => { throw new Error("must not run"); });
    for (const forged of [{ ...executor }, { claim: fakeClaim, inspect: fakeClaim }] as unknown as typeof executor[]) {
      expect(await run({ executor: forged })).toEqual({ status: "denied" });
    }
    expect(fakeClaim).not.toHaveBeenCalled();

    for (const patch of [
      { identity: changed.identity }, { root: copied.root }, { trialId: "other-trial" },
      { ownerId: "other-owner" }, { sessionId: "other-session" }, { roundId: "other-round" },
      { recoveryEpoch: "epoch-2" }, { decisionId: "other-decision" }, { expiresAt: plan.expiresAt + 1 },
    ] satisfies Partial<HealthTrialPlan>[]) {
      const res = await run({ plan: { ...plan, ...patch } });
      expect(res.status).toBe("denied");
      expect(res.report).toBeUndefined();
    }
    expect(mockProbe.runMacHealthProbe).not.toHaveBeenCalled();
    expect(executor.inspect(scope).status).toBe("approved");
  });

  it("re-reads current() at entry, in the beforeDispatch window and before commit without leaking reports", async () => {
    const { dir } = await setup("v1", false);
    const sameCopy = await createRelease(dir, "copy-root", "v1");
    const other = await createRelease(dir, "other-release", "v2");

    // Pre-probe drift across all pinned fields and missing/throwing current().
    for (const drift of [
      () => undefined, () => { throw new Error("secret-err"); },
      (p: HealthTrialPlan) => ({ ...p, identity: other.identity }), (p: HealthTrialPlan) => ({ ...p, root: sameCopy.root }),
      (p: HealthTrialPlan) => ({ ...p, trialId: "other-trial" }), (p: HealthTrialPlan) => ({ ...p, ownerId: "other-owner" }),
      (p: HealthTrialPlan) => ({ ...p, sessionId: "other-session" }), (p: HealthTrialPlan) => ({ ...p, roundId: "other-round" }),
      (p: HealthTrialPlan) => ({ ...p, recoveryEpoch: "epoch-next" }), (p: HealthTrialPlan) => ({ ...p, decisionId: "other-dec" }),
      (p: HealthTrialPlan) => ({ ...p, expiresAt: p.expiresAt + 500 }),
    ]) {
      const fx = await setup();
      const res = await fx.run({ current: async () => drift(fx.plan) });
      expect(res).toMatchObject({ status: "denied", receipt: { status: "not_started", outcome: "not_started" } });
      expect(res.report).toBeUndefined();
      expect(JSON.stringify(res)).not.toContain("secret-err");
    }
    expect(mockProbe.runMacHealthProbe).not.toHaveBeenCalled();

    // Drift in the beforeDispatch window (after OS checks, before child dispatch) blocks dispatch.
    for (const patch of [
      { root: sameCopy.root }, { identity: other.identity }, { recoveryEpoch: "epoch-win" }, { decisionId: "dec-win" },
    ] satisfies Partial<HealthTrialPlan>[]) {
      const fx = await setup();
      let live: HealthTrialPlan | undefined = fx.plan;
      mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ beforeDispatch }) => {
        live = { ...fx.plan, ...patch };
        expect(await beforeDispatch()).toBe(false);
        return undefined;
      });
      const res = await fx.run({ current: async () => live });
      expect(res).toMatchObject({ status: "denied", receipt: { status: "not_started", outcome: "not_started" } });
      expect(res.report).toBeUndefined();
      expect((await fx.run()).status).toBe("denied");
    }

    // Late drift after dispatch drops a passing observation and marks outcome unknown.
    const late = await setup();
    let live: HealthTrialPlan | undefined = late.plan;
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge, beforeDispatch }) => {
      expect(await beforeDispatch()).toBe(true);
      live = { ...late.plan, recoveryEpoch: "epoch-rotated" };
      return passingObservation(challenge);
    });
    const lateRes = await late.run({ current: () => live });
    expect(lateRes).toMatchObject({ status: "denied", receipt: { status: "unknown", outcome: "unknown" } });
    expect(lateRes.report).toBeUndefined();
  });

  it("denies missing or bypassed beforeDispatch callbacks", async () => {
    // 1. Driver returns convincing passing observation without calling beforeDispatch().
    const skipped = await setup();
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge }) => passingObservation(challenge));
    const skippedRes = await skipped.run();
    expect(skippedRes).toMatchObject({ status: "denied", receipt: { status: "unknown", outcome: "unknown" } });
    expect(skippedRes.report).toBeUndefined();
    expect((await skipped.run()).status).toBe("denied");

    // 2. Driver ignores beforeDispatch() === false and still returns a passing observation.
    const bypassed = await setup();
    let active: HealthTrialPlan | undefined = bypassed.plan;
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge, beforeDispatch }) => {
      active = undefined;
      expect(await beforeDispatch()).toBe(false);
      return passingObservation(challenge);
    });
    const bypassedRes = await bypassed.run({ current: () => active });
    expect(bypassedRes).toMatchObject({ status: "denied", receipt: { status: "unknown", outcome: "unknown" } });
    expect(bypassedRes.report).toBeUndefined();
    expect(mockProbe.runMacHealthProbe).toHaveBeenCalledTimes(2);
  });

  it("blocks concurrent or repeated dispatch", async () => {
    const once = await setup();
    let gateResults: boolean[] = [];
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge, beforeDispatch }) => {
      const concurrent = await Promise.all([beforeDispatch(), beforeDispatch()]);
      gateResults = [...concurrent, await beforeDispatch()];
      return passingObservation(challenge);
    });
    const [first, second] = await Promise.all([
      once.run({ current: async () => { await Promise.resolve(); return once.plan; } }),
      once.run(),
    ]);
    expect([first.status, second.status].sort()).toEqual(["completed", "denied"]);
    expect(gateResults).toEqual([true, false, false]);
    expect(mockProbe.runMacHealthProbe).toHaveBeenCalledTimes(1);
  });

  it("handles pre-dispatch abort, revocation in the beforeDispatch window and late cancellation", async () => {
    // 1. Pre-aborted signal -> cancelled + not_started without probing.
    const early = await setup();
    const earlyRes = await early.run({ signal: AbortSignal.abort() });
    expect(earlyRes).toMatchObject({ status: "cancelled", receipt: { status: "not_started", outcome: "not_started" } });
    expect(earlyRes.report).toBeUndefined();
    expect(mockProbe.runMacHealthProbe).not.toHaveBeenCalled();

    // 2. Revocation inside async beforeDispatch window -> blocks dispatch, revoked + not_started.
    const winRevoke = await setup();
    let inWindow = false;
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ beforeDispatch }) => {
      inWindow = true;
      expect(await beforeDispatch()).toBe(false);
      return undefined;
    });
    const winRes = await winRevoke.run({
      current: async () => { if (inWindow) winRevoke.authority.revoke(winRevoke.scope); return winRevoke.plan; },
    });
    expect(winRes).toMatchObject({ status: "cancelled", receipt: { status: "revoked", outcome: "not_started" } });
    expect(winRes.report).toBeUndefined();

    // 3. Late external abort after dispatch drops a passing observation -> cancelled + unknown.
    const lateAbort = await setup();
    const controller = new AbortController();
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge, signal, beforeDispatch }) => {
      expect(await beforeDispatch()).toBe(true);
      controller.abort();
      expect(signal.aborted).toBe(true);
      return passingObservation(challenge);
    });
    const lateAbortRes = await lateAbort.run({ signal: controller.signal });
    expect(lateAbortRes).toMatchObject({ status: "cancelled", receipt: { status: "unknown", outcome: "unknown" } });
    expect(lateAbortRes.report).toBeUndefined();

    // 4. Late revocation during post-probe revalidation drops verified report -> revoked + unknown.
    const lateRevoke = await setup();
    let probed = false;
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge, beforeDispatch }) => {
      expect(await beforeDispatch()).toBe(true);
      probed = true;
      return passingObservation(challenge);
    });
    const lateRevokeRes = await lateRevoke.run({
      current: () => { if (probed) lateRevoke.authority.revoke(lateRevoke.scope); return lateRevoke.plan; },
    });
    expect(lateRevokeRes).toMatchObject({ status: "cancelled", receipt: { status: "revoked", outcome: "unknown" } });
    expect(lateRevokeRes.report).toBeUndefined();
  });

  it("preserves distinct unavailable, failed and unknown outcomes for child failure, business failure and tampering", async () => {
    // 1. Unavailable child before dispatch -> unavailable + not_started.
    const before = await setup();
    mockProbe.runMacHealthProbe.mockResolvedValueOnce(undefined);
    const resBefore = await before.run();
    expect(resBefore).toMatchObject({
      status: "unavailable", report: { status: "inconclusive", reason: "unavailable" },
      receipt: { status: "not_started", outcome: "not_started" },
    });
    expect(isVerifiedCandidateHealth(resBefore.report, before.plan)).toBe(false);

    // 2. Unavailable child or interruption after dispatch -> unavailable + unknown (not failed).
    for (const outcome of ["undefined", "throw", "timeout"] as const) {
      const fx = await setup();
      mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ beforeDispatch }) => {
        expect(await beforeDispatch()).toBe(true);
        if (outcome === "throw") throw new Error("child crashed with private-stack-token");
        return outcome === "timeout" ? { interruption: "total_timeout" } : undefined;
      });
      const res = await fx.run();
      expect(res).toMatchObject({
        status: "unavailable",
        report: { status: "inconclusive", reason: outcome === "timeout" ? "total_timeout" : "unavailable" },
        receipt: { status: "unknown", outcome: "unknown" },
      });
      expect(JSON.stringify(res)).not.toContain("private-stack-token");
    }

    // 3. Broken business outcome -> failed + failed.
    const broken = await setup();
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge, beforeDispatch }) => {
      expect(await beforeDispatch()).toBe(true);
      return { ...passingObservation(challenge), output: { id: 2, text: "wrong" }, history: { text: challenge.input, deniedStatus: 200 } };
    });
    const resBroken = await broken.run();
    expect(resBroken).toMatchObject({
      status: "failed",
      report: { status: "failed", reason: "business_check", checks: { receipt: true, publication: false, revocation: false } },
      receipt: { status: "failed", outcome: "failed" },
    });
    expect(isVerifiedCandidateHealth(resBroken.report, broken.plan)).toBe(false);

    // 4. On-disk artifact tampered during probe -> failed + failed (artifact_changed).
    const tamper = await setup();
    mockProbe.runMacHealthProbe.mockImplementationOnce(async ({ challenge, beforeDispatch }) => {
      expect(await beforeDispatch()).toBe(true);
      fs.appendFileSync(join(tamper.root, "dist/runtime.js"), "// tampered\n");
      return passingObservation(challenge);
    });
    const resTamper = await tamper.run();
    expect(resTamper).toMatchObject({
      status: "failed", report: { status: "failed", reason: "artifact_changed" }, receipt: { status: "failed", outcome: "failed" },
    });
    expect(isVerifiedCandidateHealth(resTamper.report, tamper.plan)).toBe(false);
  });
});
