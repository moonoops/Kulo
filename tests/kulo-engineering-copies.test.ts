import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openCandidatePermits, type CandidatePermitScope } from "@kulo/recovery";
import { previewEngineeringTrial } from "../scripts/evolver/engineering-trial.mjs";
import { digest } from "../scripts/evolver/source-candidate.mjs";
import { prepareSourceCopies, runSourceTrial } from "../scripts/evolver/source-copy.mjs";
import { useTempDir } from "./helpers/temp-env.js";

const view = "packages/web/src/view.ts", service = "packages/hub/src/example.ts";
const config = "packages/hub/src/sample.ts";
const old = 'export const state: string = "before";';
const updated = 'export const state: string = "after";';
type Step = { arm: string; root: string };
function fixture(replacement = updated) {
  const volume = useTempDir("kulo-source-copies");
  const files = new Map([view, service, config].map(file => [file, Buffer.from(old)]));
  const allowed = [view, service, config];
  const changes = [view, service].map(path => ({ path, before: digest(old), text: replacement }));
  const control = { judgeHash: digest("judge"), isolationHash: digest("offline") };
  const prepare = () => {
    const draft = prepareSourceCopies({ files, allowed, changes });
    return { ...draft, bindings: { ...draft.bindings, ...control } };
  };
  const plan = {
    ...prepare().bindings, cases: [1], trialId: "engineering", ownerId: "owner", sessionId: "origin",
    roundId: "round", recoveryEpoch: "epoch", decisionId: "once", expiresAt: Date.now() + 60_000,
  };
  const { executor, authority } = openCandidatePermits(join(volume, "ledger"));
  const scope = previewEngineeringTrial(plan) as CandidatePermitScope;
  const approve = () => expect(authority.decide(scope, "approved").status).toBe("approved");
  return { volume, files, allowed, changes, control, prepare, scope, approve, authority,
    opts: { volume, prepare, plan, executor } };
}

describe("approved multi-file source copies", () => {
  it("does not stage without permission and verifies A and B independently, once", async () => {
    const f = fixture();
    const steps: string[] = [];
    const probe = ({ root, arm }: Step) => {
      steps.push(arm);
      for (const file of [view, service]) expect(fs.readFileSync(join(root, file), "utf8")).toBe(arm === "A" ? old : updated);
      expect(fs.readFileSync(join(root, config), "utf8")).toBe(old);
      expect(fs.existsSync(join(root, "ledger"))).toBe(false);
      return arm;
    };
    const run = () => runSourceTrial({ ...f.opts, probe });
    expect((await run()).status).toBe("denied");
    expect(fs.existsSync(join(f.volume, "A"))).toBe(false);
    f.approve();
    expect((await run()).status).toBe("completed");
    expect((await run()).status).toBe("denied");
    expect(steps).toEqual(["A", "B"]);
    expect(f.files.get(view)?.toString()).toBe(old);
  });

  it.each(["allowlist", "judge", "candidate", "base", "unknown file"])(
    "discards partial results if %s changes while yielding to foreground work", async kind => {
      const f = fixture();
      let waits = 0;
      const probe = vi.fn(({ arm }: Step) => arm);
      f.approve();
      const result = await runSourceTrial({ ...f.opts, probe, waitForCapacity: async () => {
        if (++waits !== 2) return;
        if (kind === "allowlist") f.allowed.pop();
        if (kind === "judge") f.control.judgeHash = digest("updated");
        if (kind === "candidate") f.changes[1]!.text += " ";
        if (kind === "base") f.files.set(config, Buffer.from("changed"));
        if (kind === "unknown file") fs.writeFileSync(join(f.volume, "A", "extra"), "extra");
      } });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(result.status).toBe("denied");
      expect(result.observations).toBeUndefined();
      expect(fs.existsSync(join(f.volume, "B"))).toBe(false);
    });

  it("keeps the parent and any existing directories untouched on a compiler rejection", async () => {
    const f = fixture('export const state: string = 1;');
    f.approve();
    const checked: string[] = [];
    let diagnostic: string | undefined;
    const result = await runSourceTrial({ ...f.opts, probe({ root, arm }: Step) {
      // Only typecheck literal synthetic data. Never import the candidate.
      const build = spawnSync(process.execPath, [resolve(import.meta.dirname, "../node_modules/typescript/bin/tsc"),
        "--noEmit", "--skipLibCheck", "--target", "ES2023", view, service], { cwd: root, encoding: "utf8", timeout: 15_000 });
      if (build.status !== 0) {
        diagnostic = build.stdout + build.stderr;
        throw new Error("typecheck failed");
      }
      checked.push(arm);
      return arm;
    } });
    expect(checked).toEqual(["A"]);
    expect(diagnostic).toContain("TS2322");
    expect(result.status).toBe("failed");
    expect(result.receipt?.outcome).toBe("failed");
    expect(result.observations).toBeUndefined();
    expect(fs.readFileSync(join(f.volume, "A", view), "utf8")).toBe(old);
    expect(() => f.prepare().stage(join(f.volume, "A"), "B")).toThrow();
    expect(fs.readFileSync(join(f.volume, "A", view), "utf8")).toBe(old);
  });

  it("removes an incomplete stage after a disk-full error without removing the parent", () => {
    const f = fixture(), root = join(f.volume, "B");
    const prepared = f.prepare(), write = fs.writeFileSync;
    const writes = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
      if (file === join(root, service)) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      write(file, data, opts);
    });
    try { expect(() => prepared.stage(root, "B")).toThrow("full"); }
    finally { writes.mockRestore(); }
    expect(fs.existsSync(root)).toBe(false);
    expect(f.files.get(view)?.toString()).toBe(old);
    expect(prepared.stage(root, "B")).not.toThrow();
  });
});
