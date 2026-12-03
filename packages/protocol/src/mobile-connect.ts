import type { CloudP2pPolicy, CompactMobileP2pPairing, MobileP2pPairing } from "./cloud-p2p.js";
import type { DeviceSystemInfo, MobileDevicePlatform } from "./devices.js";
import type { ConnectionRoute, PeerConnectionEndpoint } from "./public-address.js";

export type MobileConnectionCandidate = PeerConnectionEndpoint;

export interface MobileConnectionMetadata {
  /** When supplied, it must match the Hub that owns the device record. */
  hubId?: string;
  hubName: string;
  supportsPresence?: boolean;
  capabilities?: string[];
  spkiSHA256: string;
  candidates: MobileConnectionCandidate[];
  cloudP2PPolicy?: CloudP2pPolicy;
}

/** Optional for existing owner-created, platform-neutral invitations. */
export interface MobileInvitationOptions {
  readonly targetPlatform?: MobileDevicePlatform;
  readonly deviceNameHint?: string;
  readonly companionDeviceId?: string;
}

export interface MobileInvitationData extends MobileInvitationOptions {
  kind: "kulo.mobile.invite";
  version: 1 | 2;
  hubId: string;
  hubName: string;
  invitationId: string;
  invitationToken: string;
  deviceId: string;
  expiresAt: number;
  spkiSHA256: string;
  candidates: MobileConnectionCandidate[];
  p2pPairing?: MobileP2pPairing | CompactMobileP2pPairing;
}

/** The QR value contains a short-lived private invitation. Do not put it in device lists or logs. */
export interface MobileInvitation extends MobileInvitationOptions {
  id: string;
  deviceId: string;
  expiresAt: number;
  qrValue: string;
  /** An authenticated companion can hand off all endpoints even when the QR size budget is exceeded. */
  invitation?: MobileInvitationData;
}

export interface MobilePairingRequest {
  invitationId: string;
  invitationToken: string;
  /** Private random UUIDs, persisted on the phone before making its first pairing request. */
  attemptId: string;
  installationId: string;
  deviceName: string;
  /** If echoed by the client, must match the server-issued invitation. */
  companionDeviceId?: string;
  info: DeviceSystemInfo;
}

export interface MobileClusterHubInfo {
  nodeId: string;
  name: string;
  role: "primary" | "standby";
  priority: number;
  spkiSHA256: string;
  candidates: MobileConnectionCandidate[];
}

export interface MobilePublicProfile extends MobileInvitationOptions {
  version: 1 | 2;
  hubId: string;
  hubName: string;
  spkiSHA256: string;
  deviceId: string;
  name: string;
  candidates: MobileConnectionCandidate[];
  pairedAt: number;
  endpointRevision?: number;
  cluster?: { epoch: number; primaryNodeId: string; preferredPrimaryNodeId: string };
  clusterHubs?: MobileClusterHubInfo[];
  cloudP2PPolicy?: CloudP2pPolicy;
}

/** Pairing response and phone-private storage only. Never return this through public metadata APIs. */
export interface MobilePairingProfile extends MobilePublicProfile {
  clientToken: string;
  envToken: string;
}

export interface MobileWatchLinkState {
  watchDeviceId: string;
  reachable: boolean;
  paired?: boolean;
  appInstalled?: boolean;
  updatedAt?: number;
}

export interface MobilePresenceReport {
  presence?: "foreground" | "background";
  visibleTopicId?: string | null;
  transportRoute?: ConnectionRoute;
  detachedDirect?: boolean;
  companionLink?: { phoneReachable: boolean };
  watchLinkState?: MobileWatchLinkState;
  topicReadAt?: Record<string, number>;
}

export interface MobilePresenceResponse {
  ok: true;
  topicReadAt: Record<string, number>;
}
