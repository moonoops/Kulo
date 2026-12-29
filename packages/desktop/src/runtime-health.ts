import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { readReleaseIdentity, RELEASE_IDENTITY_FILE, runtimeDelivery, verifyReleaseIdentity, type RecoveryLaunch } from "@kulo/recovery";

/** Derive identity in the child from the actual executable module and served web root. */
export async function desktopRuntimeIdentity(root: string | undefined, entry: string, web: string) {
  if (!root || !existsSync(join(root, RELEASE_IDENTITY_FILE))) return;
  const release = readReleaseIdentity(root);
  if (realpathSync(join(root, release.runtimeEntry)) !== realpathSync(entry) ||
      realpathSync(join(root, release.webDir)) !== realpathSync(web)) throw new Error("后台入口或界面目录与版本清单不一致。");
  await verifyReleaseIdentity(root, release);
  return { id: release.id, inventoryHash: release.inventoryHash, artifact: release.artifactHash.slice(0, 16) };
}

export function bindDesktopRuntime(launch: RecoveryLaunch | undefined, pid: number | undefined, proof: unknown) {
  // Older signed releases do not report a child identity. Leave their business result unverified.
  if (!launch || !pid || proof === undefined) return;
  const observed = proof as { id?: unknown; inventoryHash?: unknown; artifact?: unknown } | null;
  if (observed?.id !== launch.releaseId || observed.inventoryHash !== launch.manifest.inventoryHash ||
      (observed.artifact !== undefined && observed.artifact !== launch.manifest.artifactHash.slice(0, 16))) {
    throw new Error("后台运行的制品与启动时核对的版本不一致。");
  }
  return { attemptId: launch.attemptId, runtimePid: pid, inventoryHash: launch.manifest.inventoryHash };
}

type Delivery = ReturnType<typeof runtimeDelivery>;
type Followup = { reset: true } | { reset: false; delivery?: Delivery; retryDelivery?: Delivery };

// Local to a single child. Ordinary replies and targeted retries may arrive in
// either order. Neither may replace the other or survive a change of Hub.
export function createReleaseFollowup(releaseId: string) {
  const evidence: { delivery?: Delivery; retryDelivery?: Delivery } = {};
  let active = true;
  return (message: unknown): Followup | undefined => {
    if (!active || !releaseId || !message || typeof message !== "object") return;
    const { requestId, type, result } = message as Record<string, unknown>;
    if (requestId !== releaseId) return;
    if (type === "release-delivery-reset") {
      active = false;
      return { reset: true };
    }
    const key = type === "release-delivery" ? "delivery" : type === "release-retry-delivery" ? "retryDelivery" : undefined;
    if (!key || evidence[key]) return;
    const outcome = runtimeDelivery(releaseId, requestId, result);
    if (outcome.status === "unverified") return;
    evidence[key] = Object.freeze(outcome);
    return { reset: false, ...evidence };
  };
}
