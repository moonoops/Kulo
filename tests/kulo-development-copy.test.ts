import fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { openCandidatePermits, type CandidatePermitScope } from "@kulo/recovery";
import { previewDeliverySource } from "../scripts/evolver/delivery-controller.mjs";
import { recordTrial, serveCopy } from "../scripts/evolver/development-copy.mjs";
import { digest } from "../scripts/evolver/source-candidate.mjs";
import { useTempDir, writeTree } from "./helpers/temp-env.js";

// Use a tiny source inventory. Keep the real proposal, approval, persistence,
// independent readback and file replacement code.
vi.mock("../scripts/evolver/delivery-copy.mjs", async () => {
  const { digest, planSourceCandidate } = await import("../scripts/evolver/source-candidate.mjs");
  return { digest, prepareDeliverySource(base: string, allowed: string[], changes: { path: string; text: string }[],
    _tests: string[], root = base) {
    const files = new Map(allowed.map(name => [name, fs.readFileSync(join(root, name))]));
    const { bindings } = planSourceCandidate({ files, allowed, changes });
    return { bindings: { ...bindings, judgeHash: digest("tests"), isolationHash: digest("host") },
      edits: changes.map(e => ({ path: e.path, original: files.get(e.path)!.toString(), proposed: e.text })) };
  } };
});

const paths = ["packages/hub/src/conversation.ts", "packages/env/src/work.ts"];
function fixture() {
  const allowed = [...paths], base = useTempDir(), sourceCopy = useTempDir(), ledgerDir = useTempDir(), dataDir = useTempDir();
  const files = Object.fromEntries(paths.map((p, i) => [p, "old " + i]));
  for (const root of [base, sourceCopy]) writeTree(root, files);
  const ledger = openCandidatePermits(ledgerDir);
  const { executor, authority } = ledger;
  const authorizeCopy = vi.fn(async () => true);
  const lab = { base, sourceCopy, ledgerDir, dataDir, owner: "local", target: "guest", allowed, authorizeCopy };
  const session = digest("session");
  const ids = () => ({ trialId: randomUUID(), decisionId: randomUUID(), roundId: digest(randomUUID()),
    sessionId: session, ownerId: lab.owner, recoveryEpoch: randomUUID(), expiresAt: Date.now() + 60_000 });
  const identity = ids();
  const proposal = { format: "kulo-source-v1", edits: paths.map(path => ({
    path, before: digest(files[path]), find: "old", replace: "new",
  })) };
  const trial = { proposal, allowed, identity, target: lab.target, cases: [1] };
  const review = previewDeliverySource(base, trial);
  const scope = review.scope as CandidatePermitScope;
  authority.decide(scope, "approved");
  const claim = executor.claim(scope);
  if (!claim.granted) throw new Error("trial approval");
  claim.finish("succeeded");
  recordTrial(lab, trial, review, { status: "completed", assessment: { passed: 2, total: 2, failures: [] } });
  const file = (i: number) => join(sourceCopy, paths[i]!);
  const read = () => paths.map((_, i) => fs.readFileSync(file(i), "utf8"));
  const call = async (action: string, opts: { session?: string; proposal?: object } = {}) => {
    const replies: unknown[] = [], answers = ["authorize", "ready"];
    const channel = { signal: new AbortController().signal, read: async () => answers.shift(), send: (v: unknown) => replies.push(v) };
    await serveCopy(channel, lab, openCandidatePermits(ledgerDir), { action, session, trialId: identity.trialId,
      ...(action === "source_apply" && { proposal }), ...opts }, ids());
    return replies.at(-1);
  };
  return { lab, file, read, call, proposal, authorizeCopy, revoke: () => authority.revoke(scope) };
}

describe("writing tested files to a separate development copy", () => {
  it("excludes a different session, revision, controller tree, cancelled owner and revoked trial", async () => {
    const { lab, call, proposal, authorizeCopy, revoke, read } = fixture();
    expect(await call("source_apply", { session: digest("other") })).not.toBe("copied");
    expect(await call("source_apply", { proposal: { ...proposal, edits: proposal.edits.slice(1) } })).toBe("changed");
    const copy = lab.sourceCopy;
    lab.sourceCopy = lab.base;
    expect(await call("source_apply")).not.toBe("copied");
    lab.sourceCopy = copy;
    expect(authorizeCopy).not.toHaveBeenCalled();
    authorizeCopy.mockResolvedValueOnce(false);
    expect(await call("source_apply")).toBe("cancelled");
    authorizeCopy.mockImplementationOnce(async () => { revoke(); return true; });
    expect(await call("source_apply")).not.toBe("copied");
    expect(read()).toEqual(["old 0", "old 1"]);
  });

  it("rechecks the target after owner review and preserves an intervening edit to either package", async () => {
    const { call, file, authorizeCopy, read } = fixture();
    authorizeCopy.mockImplementationOnce(async () => { fs.writeFileSync(file(1), "independent edit"); return true; });
    expect(await call("source_apply")).toBe("changed");
    expect(read()).toEqual(["old 0", "independent edit"]);
    fs.writeFileSync(file(1), "old 1");
    expect(await call("source_apply")).toBe("copied");
    expect(read()).toEqual(["new 0", "new 1"]);
    fs.writeFileSync(file(0), "later edit");
    expect(await call("source_restore")).toBe("changed");
    expect(read()).toEqual(["later edit", "new 1"]);
    expect(authorizeCopy).toHaveBeenCalledTimes(2);
  });

  it("allows a new owner decision to finish an interrupted withdrawal without replaying prior writes", async () => {
    const { call, file, read, authorizeCopy } = fixture();
    expect(await call("source_apply")).toBe("copied");
    const rename = fs.renameSync;
    const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, dest) => {
      if (dest === file(1)) throw new Error("stop after the first file");
      rename(from, dest);
    });
    try { expect(await call("source_restore")).toBe("unknown"); } finally { fail.mockRestore(); }
    expect(read()).toEqual(["old 0", "new 1"]);
    const first = fs.statSync(file(0)).ino;
    expect(await call("source_restore")).toBe("restored");
    expect(fs.statSync(file(0)).ino).toBe(first);
    expect(read()).toEqual(["old 0", "old 1"]);
    expect(authorizeCopy).toHaveBeenCalledTimes(3);
  });

  it("can recover a partial write after interruption, without redispatching or reusing approval", async () => {
    const { call, file, lab, read, authorizeCopy } = fixture();
    const rename = fs.renameSync;
    const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, dest) => {
      if (dest === file(1)) throw new Error("interrupt");
      rename(from, dest);
    });
    try { expect(await call("source_apply")).toBe("unknown"); } finally { fail.mockRestore(); }
    expect(read()).toEqual(["new 0", "old 1"]);
    expect(await call("source_status")).toBe("unknown");
    expect(await call("source_apply")).not.toBe("copied");
    fs.writeFileSync(join(lab.base, paths[0]!), "later release");
    expect(await call("source_restore")).toBe("restored");
    expect(await call("source_status")).toBe("restored");
    expect(read()).toEqual(["old 0", "old 1"]);
    expect(authorizeCopy).toHaveBeenCalledTimes(2);
  });
});
