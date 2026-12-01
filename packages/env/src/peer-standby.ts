import {
  isValidSpkiSha256, type ClusterConflictBackupNotice, type ClusterSyncAvailableNotification, type ClusterSyncStatus,
} from "@kulo/protocol";

export interface StandbyHostBridge {
  getStandbyPublicKey(): string | undefined;
  getIdentityPublicKey(): string | undefined;
  ensureSyncKeys(): Promise<{ standbyPublicKey: string; identityPublicKey: string }>;
  ensureStandbyMobileIdentity?(hubId: string): Promise<string>;
  configureStandby(input: {
    hubId: string;
    nodeId: string;
    primaryUrl: string;
    primaryNodeId: string;
    primarySpkiSHA256?: string;
    primaryIdentityPublicKey?: string;
    epoch: number;
    syncToken: string;
    onStatus: (status: ClusterSyncStatus) => void;
    onRevoked: () => void;
  }): void;
  notifySyncAvailable(notice: ClusterSyncAvailableNotification): void;
  syncForHandover(input: {
    primaryUrl: string;
    primaryNodeId: string;
    primarySpkiSHA256?: string;
    primaryIdentityPublicKey?: string;
    epoch: number;
    targetGeneration: number;
    syncToken: string;
  }): Promise<void>;
  getSyncStatus(): ClusterSyncStatus;
  canPromote(): boolean;
  resolveClusterClientSecret(nodeId: string): string | undefined;
  resolveClusterSyncSecret(nodeId: string): string | undefined;
  isRevokedDevice(nodeId: string): boolean;
  preparePromotion(input: { targetEpoch: number; reason: "failover" | "handover" }): Promise<void>;
  readConflictNotice?(): ClusterConflictBackupNotice | null;
  clearConflictNotice?(): void;
  wipeStandby(reason: string): Promise<void>;
  close(): Promise<void>;
}

export function createStandbyTlsRegistration(
  host: StandbyHostBridge | undefined,
  getStandbyHubId: () => string | undefined,
  onReady: () => void,
  onLog?: (message: string) => void,
) {
  let identity: { hubId: string; pin: string } | undefined;
  let preparing: Promise<void> | undefined;
  const getMobileSpkiSHA256 = () => identity && identity.hubId === getStandbyHubId() ? identity.pin : undefined;

  function prepare(): Promise<void> {
    const hubId = getStandbyHubId();
    if (!hubId || !host?.ensureStandbyMobileIdentity || identity?.hubId === hubId) return Promise.resolve();
    return preparing ??= host.ensureStandbyMobileIdentity(hubId).then((pin) => {
      if (hubId !== getStandbyHubId()) return;
      if (!isValidSpkiSha256(pin)) throw new Error("Invalid standby TLS fingerprint");
      identity = { hubId, pin };
      onReady();
    }).catch((error: unknown) => {
      onLog?.(`Standby TLS identity unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { preparing = undefined; });
  }

  return { prepare, getMobileSpkiSHA256, get pending() { return preparing; } };
}
