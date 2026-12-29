import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RecoveryInspection } from "@kulo/protocol";
import { RecoveryManager } from "./manager.js";
import { inspectRuntime } from "./runtime-inspection.js";

function fresh({ current, session }: RecoveryInspection, id: string, root: string, since: number) {
  if (!current || current.managed || current.id !== id || current.root !== root ||
      !session || session.releaseId !== id || session.startedAt < since ||
      !session.readyAt || session.readyAt < session.startedAt) return;
  return session;
}

/** The requested installation started. This does not prove it can answer a message. */
export async function inspectMacStartup(
  dataDir: string,
  target: string,
  expectedReleaseId: string,
  since: number,
): Promise<"running" | "unverified"> {
  if (!Number.isSafeInteger(since) || since <= 0 || !expectedReleaseId) return "unverified";
  try {
    const expectedRoot = join(await realpath(target), "Contents/Resources/app");
    const manager = new RecoveryManager(dataDir);
    const inspection = await manager.inspect();
    const before = fresh(inspection, expectedReleaseId, expectedRoot, since);
    if (!before) return "unverified";
    const runtime = await inspectRuntime(dataDir, inspection);
    if (runtime.phase !== "running" || !("releaseId" in runtime) || runtime.recovered ||
        runtime.releaseId !== expectedReleaseId || runtime.inventoryHash !== inspection.current?.manifest.inventoryHash ||
        join(await realpath(target), "Contents/Resources/app") !== expectedRoot) return "unverified";

    // Identity verification is asynchronous. Do not reuse a different attempt's evidence.
    const latest = await manager.inspect();
    const after = fresh(latest, expectedReleaseId, expectedRoot, since);
    if (!after || after.attemptId !== before.attemptId || after.pid !== before.pid ||
        after.readyAt !== before.readyAt || after.startedAt !== before.startedAt ||
        latest.current?.manifest.inventoryHash !== runtime.inventoryHash ||
        after.childPids.length !== before.childPids.length || !after.childPids.every(pid => before.childPids.includes(pid))) {
      return "unverified";
    }
    return "running";
  } catch {
    return "unverified";
  }
}
