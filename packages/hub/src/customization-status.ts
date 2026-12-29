import type { RecoveryInspection } from "@kulo/protocol";
import { inspectDesktopRuntime, verifyInstalledRelease, type RecoveryManager } from "@kulo/recovery";

export type CustomizationApplicationState =
  | "inactive" | "failed" | "pending" | "starting"
  | "active" | "unverified" | "not_running" | "reverted";

export interface CustomizationTargetStatus {
  applicationState: CustomizationApplicationState;
  withdrawalPending?: boolean;
  artifact?: string;
}

type ReleaseRecord = RecoveryInspection["releases"][number];
/** Read-only status for a previously approved customization release target. */
export async function inspectCustomizationTarget(
  dataDir: string,
  recovery: Pick<RecoveryManager, "inspect">,
  state: RecoveryInspection,
  target: { releaseId?: string; inventoryHash?: string },
): Promise<CustomizationTargetStatus> {
  const { releaseId, inventoryHash: expectedHash } = target;
  if (!releaseId) return { applicationState: "inactive" };
  const record = state.releases.find(r => r.id === releaseId);
  if (!record || (expectedHash && record.manifest.inventoryHash !== expectedHash)) return { applicationState: "unverified" };
  const artifact = expectedHash && record.manifest.artifactHash.slice(0, 16);
  const reply = (applicationState: CustomizationApplicationState): CustomizationTargetStatus => ({
    applicationState, ...(artifact ? { artifact } : {}),
    ...(state.current?.id === releaseId && record.withdrawnAt !== undefined && state.pending && state.pending.id !== releaseId
      ? { withdrawalPending: true } : {}),
  });

  const isCurrent = state.current?.id === releaseId;
  const isPending = state.pending?.id === releaseId;
  const isReverted = (s: RecoveryInspection) =>
    s.transaction?.target === releaseId && s.transaction.phase === "reverted";

  // Keep reverted visible unless the target has since been rescheduled or reactivated.
  if ((record.withdrawnAt !== undefined || isReverted(state)) && !isPending && !isCurrent) return reply("reverted");
  if (record.status === "failed" || (isCurrent && state.current?.status === "failed")) {
    return reply("failed");
  }

  const session = state.session;
  if (session?.releaseId === releaseId && !session.readyAt) {
    const observed = await inspectDesktopRuntime(dataDir, state, process.pid);
    if (observed.phase === "starting") return reply("starting");
  }
  if (isPending && !isCurrent) return reply("pending");
  const current = state.current;
  if (!current || current.id !== releaseId) return reply("inactive");

  // Only a matching launch and the full approved inventory can confirm activation.
  const matchesRecord = (r: ReleaseRecord | null | undefined): boolean =>
    r?.id === releaseId && r.status !== "failed" && r.root === record.root &&
    r.manifest.inventoryHash === expectedHash;
  if (!expectedHash || !matchesRecord(current)) return reply("unverified");

  const observed = await inspectDesktopRuntime(dataDir, state, process.pid);
  if (observed.phase === "not_running") return reply("not_running");
  if (
    observed.phase !== "running" || !session || session.releaseId !== releaseId ||
    !session.readyAt || observed.releaseId !== releaseId || observed.inventoryHash !== expectedHash
  ) {
    return reply("unverified");
  }

  // Verify the full installed tree, then re-read recovery state so stale launches cannot look active.
  try {
    await verifyInstalledRelease(record.root, record.manifest);
    const latest = await recovery.inspect();
    const latestSession = latest.session;
    const stillActive =
      !isReverted(latest) && matchesRecord(latest.current) &&
      latestSession?.releaseId === releaseId && latestSession.attemptId === session.attemptId &&
      latestSession.pid === session.pid && latestSession.childPids.includes(process.pid) && Boolean(latestSession.readyAt);
    return reply(stillActive ? "active" : "unverified");
  } catch {
    return reply("unverified");
  }
}
