// The disposable VM gets one step, a closed source snapshot and literal
// changes. It never receives a permit, an owner identity or the answer key
// as input. Only the trusted parent here can read the judge's fingerprint.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, prepareDeliverySource } from "./delivery-copy.mjs";
import { runDeliveryProbe } from "./run-probe.mjs";
import { withTrialVolume } from "./volume.mjs";

export async function probeCopy(volume, root, caseId, signal, test, directories) {
  const work = mkdtempSync(join(volume, "run-"));
  const control = mkdtempSync(join(volume, "control-"));
  try {
    return await runDeliveryProbe({ root, work, control, caseId, signal, test, directories });
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(control, { recursive: true, force: true });
  }
}

// Only called by the trusted guest adapter, never registered as an agent tool.
export async function runDeliveryStep({ arm, caseId, allowed, changes, snapshot, stepId, tests }, signal) {
  const base = fileURLToPath(new URL("../../", import.meta.url)).slice(0, -1);
  return withTrialVolume(async volume => {
    signal.throwIfAborted();
    const { bindings, stage, directories } = prepareDeliverySource(base, allowed, changes, tests);
    const test = tests?.[caseId - 1];
    if (tests && !test) throw new Error("选题不在本次项目测试内。");
    if (digest(JSON.stringify(bindings)) !== snapshot) throw new Error("虚拟机副本与批准内容不符。");
    const root = join(volume, arm);
    const verify = stage(root, arm);
    verify();
    const observation = await probeCopy(volume, root, caseId, signal, test, directories);
    signal.throwIfAborted();
    verify();
    return { stepId, arm, caseId, snapshot, observation };
  });
}
