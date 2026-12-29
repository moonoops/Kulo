import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openCandidatePermits, previewOfflineTrial, runApprovedOfflineTrial,
  type CandidatePermitScope, type OfflineTrialSample,
} from "@kulo/recovery";

const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const a = { script: "return input.toUpperCase();", input: "alpha fixture" };
const b = { script: "return input.toLowerCase();", input: "BETA fixture", timeoutMs: 1200 };

function setup(items = [a, b]) {
  const root = fs.mkdtempSync("/private/tmp/kulo-controller-");
  temporary.push(root);
  const dataDir = join(root, "data"), trialId = randomUUID(), { executor, authority } = openCandidatePermits(dataDir);
  const plan = previewOfflineTrial({ trialId, items });
  const scope: CandidatePermitScope = {
    purpose: "trial", decisionId: randomUUID(), ownerId: "operator", sessionId: "session", roundId: randomUUID(),
    contentHash: plan.contentHash, sourceHash: plan.sourceHash, targetHash: plan.targetHash,
    audienceHash: "8".repeat(64), expiresAt: Date.now() + 60_000, policyVersion: "v1", recoveryEpoch: "r0",
  };
  const score = vi.fn((_index: number, _output: string | undefined, _sample: OfflineTrialSample) => {});
  return { root, dataDir, authority, plan, options: { executor, scope, trialId, items, score } };
}

describe.runIf(process.platform === "darwin")("trusted offline trial controller", () => {
  it("rejects unapproved and tampered plans without dispatching or storing their content", async () => {
    const { dataDir, authority, plan, options } = setup();
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(JSON.stringify(plan)).not.toContain("fixture");
    expect(() => previewOfflineTrial({ trialId: options.trialId, items: [] })).toThrow();
    expect(() => previewOfflineTrial({ trialId: options.trialId, items: Array(17).fill(a) })).toThrow();
    expect(() => previewOfflineTrial({ trialId: options.trialId, items: Array(5).fill({ ...a, timeoutMs: 30_000 }) })).toThrow();
    expect((await runApprovedOfflineTrial(options)).status).toBe("denied");
    expect(fs.existsSync(dataDir)).toBe(false);
    authority.decide(options.scope, "approved");
    for (const change of [
      { items: [b, a] }, { items: [a, { ...b, input: "other" }] }, { items: [a, { ...b, timeoutMs: 1300 }] },
      { items: [{ ...a, script: "return input" }, b] }, { trialId: randomUUID() }, { executor: { ...options.executor } },
      { scope: { ...options.scope, purpose: "activation" as const } },
    ]) expect((await runApprovedOfflineTrial({ ...options, ...change })).status).toBe("denied");
    expect(options.score).not.toHaveBeenCalled();
    expect(options.executor.inspect(options.scope).status).toBe("approved");
  });

  it("dispatches one bounded A/B run, retains negative samples and sends outputs exclusively to the trusted scorer", async () => {
    const { authority, options, plan } = setup([a, { ...a, script: "return null;" }, { ...a, script: "throw new Error(input);" },
      { ...a, script: "while (true) {}", timeoutMs: 150 }, b]);
    authority.decide(options.scope, "approved");
    const validate = vi.fn(async () => true);
    const result = await runApprovedOfflineTrial({ ...options, revalidate: validate });
    expect(result).toMatchObject({ status: "completed", completed: 5, receipt: { status: "succeeded" }, isolationHash: plan.isolationHash });
    expect(result.samples.map(r => r.status)).toEqual(["completed", "refused", "failed", "timed_out", "completed"]);
    expect(result.samples.every(r => r.elapsedMs >= 0 && r.isolationHash === plan.isolationHash)).toBe(true);
    expect(result.elapsedMs).toBeGreaterThan(100);
    expect(validate).toHaveBeenCalledTimes(10);
    expect(options.score.mock.calls.map(c => c[1])).toEqual(["ALPHA FIXTURE", undefined, undefined, undefined, "beta fixture"]);
    expect(JSON.stringify(result)).not.toMatch(/fixture|return |Error/i);
    expect((await runApprovedOfflineTrial(options)).status).toBe("denied");
    expect(options.score).toHaveBeenCalledTimes(5);
  }, 20_000);

  it("rechecks the audience after each response and stops before scoring a withdrawn result", async () => {
    const { authority, options } = setup();
    authority.decide(options.scope, "approved");
    const result = await runApprovedOfflineTrial({ ...options, revalidate: (scope, index, phase) => {
      if (phase === "after" && index === 0) authority.revoke(scope);
      return true;
    } });
    expect(result).toMatchObject({ status: "cancelled", completed: 0, receipt: { status: "revoked" } });
    expect(options.score).not.toHaveBeenCalled();
    const next = setup();
    next.authority.decide(next.options.scope, "approved");
    expect(await runApprovedOfflineTrial({ ...next.options, revalidate: () => false })).toMatchObject({
      status: "denied", completed: 0, receipt: { outcome: "not_started" },
    });
  });

  it("stops without resending a result if the trusted scorer lost its own receipt", async () => {
    const { authority, options } = setup();
    authority.decide(options.scope, "approved");
    options.score.mockImplementation(() => { throw new Error("lost receipt"); });
    expect(await runApprovedOfflineTrial(options)).toMatchObject({ status: "failed", receipt: { status: "unknown" } });
    expect(await runApprovedOfflineTrial(options)).toMatchObject({ status: "denied" });
    expect(options.score).toHaveBeenCalledOnce();
  });

  it("does not replay an interrupted run after the first real result was observed and the controller exited", async () => {
    const { authority, options, root, dataDir } = setup();
    authority.decide(options.scope, "approved");
    const entry = join(root, "recovery.mjs"), runner = join(root, "runner.mjs");
    await build({ entryPoints: ["packages/recovery/src/index.ts"], outfile: entry, bundle: true, format: "esm", platform: "node" });
    const { scope, trialId, items } = options;
    fs.writeFileSync(join(root, "fixture.json"), JSON.stringify({ scope, trialId, items }));
    fs.writeFileSync(runner, [
      'import fs from "node:fs";',
      'import { openCandidatePermits, runApprovedOfflineTrial } from ' + JSON.stringify(pathToFileURL(entry).href) + ';',
      'const { executor } = openCandidatePermits(' + JSON.stringify(dataDir) + ');',
      'await runApprovedOfflineTrial({ ...JSON.parse(fs.readFileSync("fixture.json")), executor,',
      '  score() { fs.appendFileSync("count","scored"); process.exit(0); } });',
    ].join("\n"));
    execFileSync(process.execPath, [runner], { cwd: root, env: { HOME: root, PATH: "" }, timeout: 10_000 });
    expect(fs.readFileSync(join(root, "count"), "utf8")).toBe("scored");
    expect(await runApprovedOfflineTrial(options)).toMatchObject({ status: "denied", receipt: { status: "unknown" } });
    expect(options.score).not.toHaveBeenCalled();
  }, 15_000);
});
