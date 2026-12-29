import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RecoveryInspection } from "@kulo/protocol";
import { runtimeDelivery } from "./candidate-health.js";
import { alive, asObj, readJson, verifyReleaseIdentity } from "./manifest.js";

function compareReplacement(swap: NonNullable<RecoveryInspection["lastDesktopReplacement"]>, running: string) {
  const target = running === swap.target, previous = running === swap.previous;
  const runtime = target && previous ? "matches_both" : target ? "matches_target" : previous ? "matches_previous" : "other";
  return { at: swap.at, runtime };
}

/** Read-only diagnosis. The selected version and even a ready window are not proof of a running release. */
export async function inspectRuntime(dataDir: string, { session, current, pending, lastDesktopReplacement }: RecoveryInspection, expectedRuntimePid?: number) {
  const base = {
    ...(pending && pending.id !== current?.id ? { pendingRestart: pending.id } : {}),
    delivery: { status: "unverified" }, originalScenario: "unverified",
  };
  const unknown = { ...base, phase: "unverified" } as const;
  const inactive = { ...base, phase: "not_running" } as const;
  const file = join(dataDir, "desktop-status.json");
  if (session && !alive(session.pid)) return inactive;
  if (session && !session.readyAt) return { ...base, phase: "starting" } as const;
  if (!existsSync(file)) return session ? unknown : inactive;
  try {
    const first = asObj(readJson(file, 16384));
    if (!session) return typeof first.pid === "number" && first.pid > 0 && !alive(first.pid) ? inactive : unknown;
    if (!current || current.id !== session.releaseId) return unknown;
    const matches = (v: typeof first) => v.mode === "installed" && v.pid === session.pid &&
      v.attemptId === session.attemptId && v.compositionId === current.id &&
      v.inventoryHash === current.manifest.inventoryHash && v.runtimePid === first.runtimePid;
    const child = first.runtimePid;
    if (expectedRuntimePid !== undefined && child !== expectedRuntimePid) return unknown;
    if (typeof child !== "number" || child === session.pid || !session.childPids.includes(child) || !matches(first)) return unknown;
    if (!alive(child)) return inactive;
    await verifyReleaseIdentity(current.root, current.manifest);
    // A data restore or a restart can invalidate either receipt during the
    // asynchronous file check. Only use the latest evidence for this child.
    const v = asObj(readJson(file, 16384));
    if (!matches(v)) return unknown;
    if (!alive(session.pid) || !alive(child)) return inactive;
    // This is the outcome of an explicit continuation of a pre-check failure.
    // It says nothing about answer quality, the cause, or other failed tasks.
    const retry = runtimeDelivery(current.id, session.releaseId, v.recovered === true ? undefined : v.retryDelivery);
    return {
      ...base, phase: "running" as const, releaseId: current.id, inventoryHash: current.manifest.inventoryHash,
      ...(lastDesktopReplacement && { lastReplacement: compareReplacement(lastDesktopReplacement, current.manifest.inventoryHash) }),
      ...(v.recovered === true ? { recovered: true } : {}),
      delivery: runtimeDelivery(current.id, session.releaseId, v.delivery),
      ...(retry.status !== "unverified" && {
        retryDelivery: retry,
        originalScenario: retry.status === "published" ? "retry_published" :
          retry.status === "interrupted" ? "retry_interrupted" : "retry_needs_review",
      }),
    };
  } catch {
    // Missing or inconsistent auxiliary evidence must not hide the existing recovery catalog.
    return unknown;
  }
}
