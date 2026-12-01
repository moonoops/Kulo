import { isIP } from "node:net";
import {
  PUBLIC_RELAY_CAPABILITY,
  WARM_STANDBY_CAPABILITY,
  isValidSpkiSha256,
  resolveMobileDeviceKind,
  validateNodePublicAccessConfig,
  type ClusterHubEndpoint,
  type ClusterSyncStatus,
  type ClusterTopology,
  type DeviceSystemInfo,
  type EnvNodeDescriptor,
  type InterconnectedDevice,
  type MobileConnectionCandidate,
  type NodePublicAccessConfig,
} from "@kulo/protocol";
import {
  DeviceConnectionError,
  addressPriority,
  isAllowedLegacyHubUrl,
  normalizedHubUrl,
  parseDeviceInfo,
  resolveDeviceHubUrls,
} from "./device-helpers.js";
import { isCredentialDeviceSshRecord, type StoredDeviceSshRecord } from "./device-ssh.js";
import type { StoredMobileIdentity, StoredMobileInvitation } from "./mobile-pairing.js";
import type { MobilePresenceRegistry } from "./mobile-presence.js";
import { isDirectMobileEndpoint, orderedCandidates, standbyEndpoints } from "./public-endpoint-candidates.js";

export interface StoredMobileTransport {
  mobileSpkiSHA256?: string;
  mobileDirectEndpoints?: MobileConnectionCandidate[];
}

export interface StoredDevice extends StoredMobileTransport {
  id: string;
  name: string;
  kind: "reverse-ws" | "ssh";
  rootDir: string;
  envToken: string;
  clientToken: string;
  pairedAt?: number;
  info?: DeviceSystemInfo;
  lastSeenAt?: number;
  ssh?: StoredDeviceSshRecord;
  error?: string;
  mobile?: StoredMobileIdentity;
  readonly companionDeviceId?: string;
  pairingRecovery?: { proofHash: string; hubUrl: string; expiresAt: number };
  standby?: boolean;
  standbyPriority?: number;
  syncToken?: string;
  standbyPublicKey?: string;
  identityPublicKey?: string;
  publicAccess?: NodePublicAccessConfig;
  listenPort?: number;
  urls?: string[];
}

export interface DeviceState extends StoredMobileTransport {
  version: 1;
  hubId: string;
  enabled: boolean;
  localName?: string;
  localNodeId?: string;
  legacyLocalNodeId?: string;
  clusterEpoch?: number;
  primaryNodeId?: string;
  preferredPrimaryNodeId?: string;
  identityPublicKey?: string;
  localPublicAccess?: NodePublicAccessConfig;
  mobileEndpointSnapshot?: { revision: number; digest: string };
  legacyNames?: Record<string, string>;
  devices: StoredDevice[];
  revokedIds?: string[];
  mobileInvitations?: StoredMobileInvitation[];
}

export function validMobileTransport(record: StoredMobileTransport): boolean {
  return (record.mobileSpkiSHA256 === undefined || isValidSpkiSha256(record.mobileSpkiSHA256)) &&
    (record.mobileDirectEndpoints === undefined || (isValidSpkiSha256(record.mobileSpkiSHA256) &&
      Array.isArray(record.mobileDirectEndpoints) && record.mobileDirectEndpoints.every(isDirectMobileEndpoint)));
}

export function updatedMobileTransport(
  current: StoredMobileTransport, pin: string, candidates?: readonly MobileConnectionCandidate[],
): StoredMobileTransport | undefined {
  if (!isValidSpkiSha256(pin)) throw new DeviceConnectionError("主脑身份指纹须为小写 SHA-256。");
  const endpoints = candidates === undefined ? (current.mobileSpkiSHA256 === pin ? current.mobileDirectEndpoints : undefined)
    : orderedCandidates(candidates.filter(isDirectMobileEndpoint).map(({ route, origin }) => ({ route, origin })));
  if (current.mobileSpkiSHA256 === pin && JSON.stringify(current.mobileDirectEndpoints) === JSON.stringify(endpoints)) return;
  return { mobileSpkiSHA256: pin, mobileDirectEndpoints: endpoints };
}

export function readStoredPublicAccess(value: unknown): NodePublicAccessConfig {
  const result = validateNodePublicAccessConfig(value);
  if (!result.ok) throw new Error(`设备互联配置已损坏，请检查 devices.json。${result.error}`);
  return result.config;
}

export function localPublicAccessConfig(state: DeviceState): NodePublicAccessConfig | undefined {
  return state.localNodeId
    ? state.devices.find((device) => device.id === state.localNodeId && device.pairedAt)?.publicAccess
    : state.localPublicAccess;
}

export function buildLocalHubUrls(ips: readonly string[], port: number, origin: string): string[] {
  const urls: string[] = [];
  const add = (raw: string, isRequestOrigin = false) => {
    try {
      const url = normalizedHubUrl(raw);
      if (!isAllowedLegacyHubUrl(url)) return;
      const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
      if (isRequestOrigin && isIP(host) && !ips.includes(host)) return;
      if (!urls.includes(url)) urls.push(url);
    } catch (error) {
      if (!(error instanceof DeviceConnectionError)) throw error;
    }
  };
  add(origin, true);
  for (const ip of [...ips].sort((a, b) => addressPriority(a) - addressPriority(b))) {
    add(`http://${ip.includes(":") ? `[${ip}]` : ip}:${port}`);
  }
  return urls;
}

export function buildDeviceClusterTopology(
  cluster: Pick<ClusterTopology, "hubId" | "epoch" | "primaryNodeId" | "preferredPrimaryNodeId">,
  primary: Pick<ClusterHubEndpoint, "name" | "urls" | "identityPublicKey" | "standbyPublicKey" | "spkiSHA256">,
  standbys: readonly StoredDevice[],
  envs: readonly EnvNodeDescriptor[],
  syncStatuses: ReadonlyMap<string, ClusterSyncStatus>,
): ClusterTopology {
  const hubs: ClusterHubEndpoint[] = [
    {
      nodeId: cluster.primaryNodeId,
      name: primary.name,
      role: "primary",
      priority: 0,
      urls: primary.urls.slice(0, 64),
      ...(primary.spkiSHA256 ? { spkiSHA256: primary.spkiSHA256 } : {}),
      ...(primary.identityPublicKey ? { identityPublicKey: primary.identityPublicKey } : {}),
      ...(primary.standbyPublicKey ? { standbyPublicKey: primary.standbyPublicKey } : {}),
      online: true,
    },
  ];
  let priorityIndex = 1;
  for (const standby of standbys) {
    const env = envs.find((e) => e.id === standby.id);
    const ips = env?.info?.ips ?? standby.info?.ips ?? [];
    const listenPort = env?.listenPort ?? standby.listenPort;
    const urls = resolveDeviceHubUrls(ips, listenPort, standby.urls);
    const syncStatus = syncStatuses.get(standby.id);
    const endpoints = standbyEndpoints(standby.publicAccess, env?.publicIps ?? [], urls, standby.mobileDirectEndpoints);
    hubs.push({
      nodeId: standby.id,
      name: standby.name,
      role: "standby",
      priority: priorityIndex++,
      urls: urls.slice(0, 64),
      ...(standby.mobileSpkiSHA256 ? { spkiSHA256: standby.mobileSpkiSHA256, endpoints } : {}),
      ...(standby.standbyPublicKey ? { standbyPublicKey: standby.standbyPublicKey } : {}),
      ...(standby.identityPublicKey ? { identityPublicKey: standby.identityPublicKey } : {}),
      online: Boolean(env?.online),
      ...(syncStatus ? {
        syncState: syncStatus.state,
        ...(syncStatus.syncedAt !== undefined ? { lastSyncedAt: syncStatus.syncedAt } : {}),
        ...(syncStatus.syncedGeneration !== undefined ? { syncedGeneration: syncStatus.syncedGeneration } : {}),
        ...(syncStatus.error ? { syncError: syncStatus.error } : {}),
      } : {}),
    });
  }
  return {
    version: 1,
    ...cluster,
    updatedAt: Date.now(),
    hubs,
  };
}

function publicRelayCapable(env: EnvNodeDescriptor | undefined): boolean {
  return env?.executionKind !== "native-device" && env?.capabilities.includes(PUBLIC_RELAY_CAPABILITY) === true;
}

export function buildClusterDeviceViews(
  state: DeviceState,
  envs: readonly EnvNodeDescriptor[],
  local: Pick<InterconnectedDevice, "id" | "name" | "rootDir" | "info">,
  preferredPrimaryNodeId: string,
  syncStatuses: ReadonlyMap<string, ClusterSyncStatus>,
  mobilePresence?: Pick<MobilePresenceRegistry, "view">,
): InterconnectedDevice[] {
  const remoteEnvs = envs.filter((e) => e.kind !== "local");
  const records = state.devices.filter((d) => d.id !== state.localNodeId);
  const localPublicAccess = localPublicAccessConfig(state);
  return [
    {
      id: local.id,
      name: local.name,
      kind: "local",
      deviceKind: "computer",
      status: "online",
      rootDir: local.rootDir,
      info: local.info,
      clusterRole: "primary",
      isPreferredPrimary: local.id === preferredPrimaryNodeId,
      warmStandbyCapable: true,
      publicRelayCapable: publicRelayCapable(envs.find((e) => e.kind === "local")),
      ...(localPublicAccess ? { publicAccess: { ...localPublicAccess } } : {}),
    },
    ...records.map((d) => {
      const env = remoteEnvs.find((e) => e.id === d.id);
      const presence = d.mobile && d.pairedAt ? mobilePresence?.view(d.id) : undefined;
      const lastSeenAt = env?.lastSeenAt ?? d.lastSeenAt;
      const info = env?.info ?? d.info;
      const isStandby = Boolean(d.standby);
      const syncStatus = isStandby ? syncStatuses.get(d.id) : undefined;
      const warmStandbyCapable = Boolean(
        !d.mobile && d.kind !== "ssh" && (env?.capabilities.includes(WARM_STANDBY_CAPABILITY) || d.standbyPublicKey),
      );
      return {
        id: d.id,
        name: d.name,
        kind: d.kind,
        deviceKind: d.mobile ? resolveMobileDeviceKind(d.mobile.platform ?? d.info?.platform ?? env?.platform) : ("computer" as const),
        ...(d.companionDeviceId ? { companionDeviceId: d.companionDeviceId } : {}),
        ...(presence?.connectionMode ? { connectionMode: presence.connectionMode } : {}),
        status: env?.online || presence?.online ? "online" as const : !d.pairedAt ? "pending" as const : "offline" as const,
        rootDir: env?.rootDir ?? d.rootDir,
        info: info ? parseDeviceInfo(info) : undefined,
        lastSeenAt: presence?.lastSeenAt === undefined ? lastSeenAt : Math.max(lastSeenAt ?? 0, presence.lastSeenAt),
        ...(d.error ? { error: d.error } : {}),
        ...(d.ssh && isCredentialDeviceSshRecord(d.ssh) ? { sshConnectionId: d.ssh.connectionId } : {}),
        clusterRole: isStandby ? "standby" as const : "peer" as const,
        isPreferredPrimary: d.id === preferredPrimaryNodeId,
        warmStandbyCapable,
        publicRelayCapable: !d.mobile && publicRelayCapable(env),
        ...(d.publicAccess ? { publicAccess: { ...d.publicAccess } } : {}),
        ...(syncStatus ? { syncStatus } : isStandby ? { syncStatus: { state: "pending" as const } } : {}),
      };
    }),
    ...remoteEnvs.filter((e) => !records.some((d) => d.id === e.id) && e.id !== state.localNodeId).map((e) => ({
      id: e.id,
      name: state.legacyNames && Object.hasOwn(state.legacyNames, e.id) ? state.legacyNames[e.id]! : e.name,
      kind: e.kind,
      deviceKind: e.executionKind === "native-device" ? resolveMobileDeviceKind(e.platform) : ("computer" as const),
      status: e.online ? "online" as const : "offline" as const,
      rootDir: e.rootDir,
      info: e.info ? parseDeviceInfo(e.info) : undefined,
      lastSeenAt: e.lastSeenAt,
      clusterRole: "peer" as const,
      warmStandbyCapable: e.capabilities.includes(WARM_STANDBY_CAPABILITY),
      publicRelayCapable: publicRelayCapable(e),
    })),
  ];
}

export function observeDeviceHeartbeats(state: DeviceState, envs: readonly EnvNodeDescriptor[]): boolean {
  let changed = false;
  for (const device of state.devices) {
    if (device.id === state.localNodeId) continue;
    const env = envs.find((e) => e.id === device.id);
    if (!env) continue;
    if (env.info) {
      const info = parseDeviceInfo(env.info);
      if (JSON.stringify(device.info) !== JSON.stringify(info)) { device.info = info; changed = true; }
    }
    if (env.listenPort !== undefined && device.listenPort !== env.listenPort) {
      device.listenPort = env.listenPort;
      changed = true;
    }
    if (env.standbyPublicKey && device.standbyPublicKey !== env.standbyPublicKey && !device.standby) {
      device.standbyPublicKey = env.standbyPublicKey;
      changed = true;
    }
    if (env.identityPublicKey && device.identityPublicKey !== env.identityPublicKey && !device.standby) {
      device.identityPublicKey = env.identityPublicKey;
      changed = true;
    }
    if (env.online && device.pairedAt && !device.mobile && !state.revokedIds?.includes(device.id) && env.executionKind !== "native-device" &&
        isValidSpkiSha256(env.mobileSpkiSHA256) && device.mobileSpkiSHA256 !== env.mobileSpkiSHA256) {
      device.mobileSpkiSHA256 = env.mobileSpkiSHA256;
      delete device.mobileDirectEndpoints;
      changed = true;
    }
    if (device.listenPort || device.urls) {
      const nextUrls = resolveDeviceHubUrls(device.info?.ips ?? [], device.listenPort, device.urls);
      if (JSON.stringify(device.urls ?? []) !== JSON.stringify(nextUrls)) {
        device.urls = nextUrls;
        changed = true;
      }
    }
    if (device.rootDir !== env.rootDir) { device.rootDir = env.rootDir; changed = true; }
    if (env.online && device.error) { delete device.error; changed = true; }
    device.lastSeenAt = env.lastSeenAt;
  }
  return changed;
}
