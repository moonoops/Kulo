import fs from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openCandidatePermits, type CandidatePermitScope } from "@kulo/recovery";

const temp: string[] = [];
const root = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "kulo-permits-")));
  temp.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const sample = (): CandidatePermitScope => ({
  decisionId: randomUUID(), ownerId: "private-owner-fixture", sessionId: "private-session-fixture", roundId: randomUUID(),
  purpose: "trial", contentHash: "a".repeat(64), sourceHash: "b".repeat(64), targetHash: "c".repeat(64),
  audienceHash: "d".repeat(64), expiresAt: Date.now() + 60_000, policyVersion: "review-v1", recoveryEpoch: "epoch-5",
});

describe("trusted candidate permits", () => {
  it("separates the owner decision surface from execution, binds all fields and keeps owner data out of the ledger", () => {
    const dir = root(), { authority, executor } = openCandidatePermits(dir), scope = sample();
    expect("decide" in executor).toBe(false);
    expect(executor.claim(scope)).toMatchObject({ granted: false, receipt: { status: "missing" } });
    expect(() => authority.decide(scope, "yes" as never)).toThrow();
    expect(() => authority.decide({ ...scope, contentHash: "not-a-hash" }, "approved")).toThrow();
    expect(authority.decide(scope, "approved").status).toBe("approved");
    for (const patch of [
      { purpose: "activation" as const }, { sessionId: "other" }, { ownerId: "other" }, { roundId: "other" },
      { contentHash: "f".repeat(64) }, { sourceHash: "e".repeat(64) }, { audienceHash: "1".repeat(64) },
      { targetHash: "2".repeat(64) }, { expiresAt: scope.expiresAt + 1 }, { policyVersion: "v2" }, { recoveryEpoch: "next" },
    ]) {
      expect(executor.claim({ ...scope, ...patch })).toMatchObject({ granted: false, receipt: { status: "stale" } });
    }
    const ticket = executor.claim(scope);
    expect(ticket.granted).toBe(true);
    if (!ticket.granted) return;
    expect(ticket.finish("succeeded").status).toBe("succeeded");
    expect(ticket.finish("failed").status).toBe("succeeded");
    expect(openCandidatePermits(dir).executor.claim(scope)).toMatchObject({ granted: false, receipt: { status: "succeeded" } });
    for (const name of fs.readdirSync(join(dir, "recovery"))) {
      const bytes = fs.readFileSync(join(dir, "recovery", name));
      for (const secret of [scope.ownerId, scope.sessionId, scope.decisionId, scope.contentHash, scope.roundId]) {
        expect(bytes.includes(secret)).toBe(false);
      }
    }
  });

  it("does not let a rejected round issue another card or a duplicate decision across restarts", () => {
    const dir = root(), scope = sample(), first = openCandidatePermits(dir);
    expect(first.authority.decide(scope, "rejected").status).toBe("rejected");
    const again = openCandidatePermits(dir), replacement = { ...scope, decisionId: randomUUID() };
    expect(again.authority.decide(scope, "approved").status).toBe("rejected");
    expect(again.authority.decide(replacement, "approved").status).toBe("rejected");
    expect(again.executor.claim(replacement).granted).toBe(false);
    const later = { ...replacement, roundId: randomUUID() };
    expect(again.authority.decide(later, "approved").status).toBe("approved");
    expect(again.authority.revoke(later).status).toBe("revoked");
    expect(again.executor.claim(later)).toMatchObject({ granted: false, receipt: { outcome: "not_started" } });
  });

  it("distinguishes not started, failed, stopped and unknown, and interrupts work on revocation and expiry", async () => {
    const dir = root(), owner = openCandidatePermits(dir), worker = openCandidatePermits(dir);
    for (const outcome of ["not_started", "failed", "unknown"] as const) {
      const scope = sample();
      owner.authority.decide(scope, "approved");
      const handle = worker.executor.claim(scope);
      expect(handle.granted).toBe(true);
      if (handle.granted) expect(handle.finish(outcome)).toMatchObject({ status: outcome, outcome });
      expect(worker.executor.claim(scope).granted).toBe(false);
    }
    const scope = sample();
    owner.authority.decide(scope, "approved");
    const handle = worker.executor.claim(scope);
    expect(handle.granted).toBe(true);
    if (!handle.granted) return;
    expect(owner.authority.revoke(scope)).toMatchObject({ status: "revoked", outcome: "unknown" });
    expect(handle.signal.aborted).toBe(true);
    expect(handle.finish("failed")).toMatchObject({ status: "revoked", outcome: "failed" });
    const expired = { ...sample(), expiresAt: Date.now() - 1 };
    expect(owner.authority.decide(expired, "approved").status).toBe("expired");
    expect(worker.executor.claim(expired).granted).toBe(false);
    const live = { ...sample(), expiresAt: Date.now() + 300 };
    owner.authority.decide(live, "approved");
    const started = worker.executor.claim(live);
    if (!started.granted) throw new Error("unused permit denied");
    await vi.waitFor(() => expect(started.signal.aborted).toBe(true));
    expect(worker.executor.inspect(live)).toMatchObject({ status: "expired", outcome: "unknown" });
    started.finish("unknown");
  });

  it("lets exactly one competing process execute and never takes over a vanished executor by running the action again", async () => {
    const dir = root(), owner = openCandidatePermits(dir), scope = sample();
    const bundle = join(dir, "ledger.mjs");
    await build({ entryPoints: ["packages/recovery/src/index.ts"], outfile: bundle, bundle: true, platform: "node", format: "esm" });
    const runner = join(dir, "runner.mjs");
    fs.writeFileSync(runner, [
      'import { openCandidatePermits } from ' + JSON.stringify(pathToFileURL(bundle).href) + ';',
      'import fs from "node:fs";',
      'const scope = JSON.parse(fs.readFileSync("sample.json", "utf8"));',
      'const {authority,executor} = openCandidatePermits(process.cwd());',
      'if (process.argv[2] === "stop") { authority.revoke(scope); process.exit(0); }',
      'authority.decide(scope, "approved");',
      'const claim = executor.claim(scope);',
      'if (claim.granted) fs.appendFileSync("effect", "once");',
    ].join("\n"));
    const set = (scope: CandidatePermitScope) => fs.writeFileSync(join(dir, "sample.json"), JSON.stringify(scope), { mode: 0o600 });
    set(scope);
    const home = join(dir, "home");
    fs.mkdirSync(home);
    const options = { cwd: dir, env: { HOME: home, PATH: "" }, timeout: 5_000 };
    await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, [runner], options)));
    expect(fs.readFileSync(join(dir, "effect"), "utf8")).toBe("once");
    expect(owner.executor.inspect(scope)).toMatchObject({ status: "unknown", outcome: "unknown" });
    expect(openCandidatePermits(dir).executor.claim(scope).granted).toBe(false);
    const other = sample();
    set(other);
    owner.authority.decide(other, "approved");
    const claim = owner.executor.claim(other);
    if (!claim.granted) throw new Error("unused permit denied");
    execFileSync(process.execPath, [runner, "stop"], options);
    await vi.waitFor(() => expect(claim.signal.aborted).toBe(true), { timeout: 2_000 });
    expect(claim.finish("unknown").status).toBe("revoked");
  });
});
