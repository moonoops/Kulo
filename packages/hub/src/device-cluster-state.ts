import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import * as P from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import * as H from "./device-helpers.js";
import { isCredentialDeviceSshRecord, isLocalConfigDeviceSshRecord, type LocalConfigDeviceSshRecord, type StoredDeviceSshRecord } from "./device-ssh.js";
import { isStoredMobileIdentity, isStoredMobileInvitation, type StoredMobileIdentity, type StoredMobileInvitation } from "./mobile-pairing.js";
import type { MobilePresenceRegistry } from "./mobile-presence.js";
import { isDirectMobileEndpoint, orderedCandidates, standbyEndpoints } from "./public-endpoint-candidates.js";

export interface StoredMobileTransport { mobileSpkiSHA256?: string; mobileDirectEndpoints?: P.MobileConnectionCandidate[] }
export interface StoredDevice extends StoredMobileTransport {
  id: string; name: string; kind: "reverse-ws" | "ssh"; rootDir: string; envToken: string; clientToken: string;
  pairedAt?: number; info?: P.DeviceSystemInfo; lastSeenAt?: number; ssh?: StoredDeviceSshRecord; error?: string;
  clusterManagementRole?: "owner-interactive" | "headless-restricted";
  upgradedFromSshConnectionId?: string; upgradedFromSshHost?: LocalConfigDeviceSshRecord;
  sshStandbyUpgrade?: { operationId: string; previous: StoredDevice };
  mobile?: StoredMobileIdentity; readonly companionDeviceId?: string;
  pairingRecovery?: { proofHash: string; hubUrl: string; expiresAt: number };
  standby?: boolean; standbyPriority?: number; syncToken?: string; standbyPublicKey?: string;
  identityPublicKey?: string; publicAccess?: P.NodePublicAccessConfig; listenPort?: number; urls?: string[];
  kuloVersion?: string; updateMode?: P.DeviceUpdateMode;
}
export interface DeviceState extends StoredMobileTransport {
  version: 1; hubId: string; enabled: boolean; localName?: string; localNodeId?: string; legacyLocalNodeId?: string;
  clusterEpoch?: number; primaryNodeId?: string; preferredPrimaryNodeId?: string; identityPublicKey?: string;
  failoverFromNodeId?: string;
  localPublicAccess?: P.NodePublicAccessConfig; mobileEndpointSnapshot?: { revision: number; digest: string };
  legacyNames?: Record<string, string>; devices: StoredDevice[]; revokedIds?: string[]; mobileInvitations?: StoredMobileInvitation[];
}

const isNodeId = (v: unknown) => typeof v === "string" && H.NODE_ID_RE.test(v) && v !== "local";
const isOptKey = (v: unknown) => v === undefined || (typeof v === "string" && H.BASE64URL_KEY_RE.test(v));
const isPosInt = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const relayCap = (e?: P.EnvNodeDescriptor) => e?.executionKind !== "native-device" && e?.capabilities.includes(P.PUBLIC_RELAY_CAPABILITY) === true;
const voiceEdgeCap = (e?: P.EnvNodeDescriptor) => e?.executionKind !== "native-device" && e?.capabilities.includes(P.PUBLIC_VOICE_EDGE_CAPABILITY) === true;
const devView = (d: P.InterconnectedDevice) => compact({ ...d } as Record<string, unknown>) as unknown as P.InterconnectedDevice;
const CORRUPT = "设备互联配置已损坏，请检查 devices.json。";

// The transport changes twice during promotion and demotion. Neither change grants owner rights.
export function restrictedClusterDevice(d: Partial<Pick<StoredDevice, "kind" | "ssh" | "upgradedFromSshConnectionId" | "upgradedFromSshHost" | "clusterManagementRole">>) {
  return d.kind === "ssh" || !!d.ssh || !!d.upgradedFromSshConnectionId || !!d.upgradedFromSshHost ||
    (d.clusterManagementRole !== undefined && d.clusterManagementRole !== "owner-interactive");
}
export const sshHostBinding = (d: StoredDevice) => isLocalConfigDeviceSshRecord(d.ssh) ? d.ssh : d.upgradedFromSshHost;
export const sshConnectionBinding = (d: StoredDevice) => isCredentialDeviceSshRecord(d.ssh) ? d.ssh.connectionId : d.upgradedFromSshConnectionId;

export function validMobileTransport(r: StoredMobileTransport) {
  const ep = r.mobileDirectEndpoints;
  return (r.mobileSpkiSHA256 === undefined || P.isValidSpkiSha256(r.mobileSpkiSHA256)) &&
    (ep === undefined || (P.isValidSpkiSha256(r.mobileSpkiSHA256) && Array.isArray(ep) && ep.every(isDirectMobileEndpoint)));
}

function validUpgrade(d: StoredDevice): boolean {
  const { upgradedFromSshConnectionId: cid, upgradedFromSshHost: host, sshStandbyUpgrade: upgrade } = d;
  if (d.clusterManagementRole !== undefined && d.clusterManagementRole !== "headless-restricted" && d.clusterManagementRole !== "owner-interactive") return false;
  if (cid === undefined && host === undefined) return upgrade === undefined;
  if (d.kind !== "reverse-ws" || d.mobile || d.ssh || (host !== undefined && cid !== undefined)) return false;
  if (cid !== undefined && !isCredentialDeviceSshRecord({ connectionId: cid })) return false;
  if (host !== undefined && (!isLocalConfigDeviceSshRecord(host) || !H.isValidStoredDeviceSshRecord(host) || host.deviceId !== d.id)) return false;
  if (upgrade === undefined) return true;
  const old = upgrade?.previous;
  return !!old && isNodeId(upgrade.operationId) && !!d.standby && !!d.syncToken &&
    old.kind === "ssh" && !old.mobile && !old.standby && old.id === d.id && old.pairedAt === d.pairedAt &&
    old.envToken !== d.envToken && old.clientToken === d.clientToken && old.sshStandbyUpgrade === undefined && isValidDevice(old) &&
    sshConnectionBinding(old) === cid && sshHostBinding(old)?.sshConfigHost === host?.sshConfigHost &&
    sshHostBinding(old)?.sshSourceDeviceId === host?.sshSourceDeviceId;
}

function isValidDevice(d: StoredDevice): boolean {
  const rec = d.pairingRecovery;
  return isNodeId(d.id) && isStr(d.envToken) && isStr(d.clientToken) && d.envToken !== d.clientToken &&
    validUpgrade(d) && (d.mobile === undefined || isStoredMobileIdentity(d.mobile)) &&
    (d.companionDeviceId === undefined || (d.mobile?.platform === "watchos" && typeof d.companionDeviceId === "string" && H.NODE_ID_RE.test(d.companionDeviceId) && d.companionDeviceId !== d.id)) &&
    (d.standby === undefined || typeof d.standby === "boolean") &&
    (d.syncToken === undefined || (isStr(d.syncToken) && !/\s/.test(d.syncToken))) &&
    isOptKey(d.standbyPublicKey) && isOptKey(d.identityPublicKey) && validMobileTransport(d) &&
    (d.listenPort === undefined || H.isPort(d.listenPort)) && (d.ssh === undefined || (H.isValidStoredDeviceSshRecord(d.ssh) && d.ssh.deviceId === d.id)) &&
    (d.kuloVersion === undefined || (typeof d.kuloVersion === "string" && d.kuloVersion.length <= 64 && P.parseReleaseSemver(d.kuloVersion) !== null)) &&
    (d.updateMode === undefined || P.isDeviceUpdateMode(d.updateMode)) &&
    (rec === undefined || (!!rec && /^[a-f0-9]{64}$/.test(rec.proofHash) && typeof rec.hubUrl === "string" && Number.isSafeInteger(rec.expiresAt)));
}

export function validateStoredDeviceState(s: DeviceState): boolean {
  const snap = s.mobileEndpointSnapshot;
  return s.version === 1 && typeof s.hubId === "string" && typeof s.enabled === "boolean" && Array.isArray(s.devices) &&
    (s.localName === undefined || H.isDeviceName(s.localName)) &&
    ![s.localNodeId, s.legacyLocalNodeId, s.primaryNodeId, s.preferredPrimaryNodeId, s.failoverFromNodeId].some((id) => id !== undefined && !isNodeId(id)) &&
    (s.clusterEpoch === undefined || isPosInt(s.clusterEpoch)) && isOptKey(s.identityPublicKey) && validMobileTransport(s) &&
    (snap === undefined || (!!snap && isPosInt(snap.revision) && P.isValidSpkiSha256(snap.digest))) &&
    (s.legacyNames === undefined || (isRecord(s.legacyNames) && !Object.entries(s.legacyNames).some(([id, n]) => !H.isLegacyEnvId(id) || !H.isDeviceName(n)))) &&
    (s.mobileInvitations === undefined || (Array.isArray(s.mobileInvitations) && !s.mobileInvitations.some((i) => !isStoredMobileInvitation(i) || (i.metadata.hubId !== undefined && i.metadata.hubId !== s.hubId)))) &&
    s.devices.every(isValidDevice);
}

export function updatedMobileTransport(cur: StoredMobileTransport, pin: string, cands?: readonly P.MobileConnectionCandidate[]) {
  if (!P.isValidSpkiSha256(pin)) H.devErr("主脑身份指纹须为小写 SHA-256。");
  const ep = cands === undefined ? (cur.mobileSpkiSHA256 === pin ? cur.mobileDirectEndpoints : undefined)
    : orderedCandidates(cands.filter(isDirectMobileEndpoint).map(({ route, origin }) => ({ route, origin })));
  if (cur.mobileSpkiSHA256 === pin && JSON.stringify(cur.mobileDirectEndpoints) === JSON.stringify(ep)) return;
  return { mobileSpkiSHA256: pin, mobileDirectEndpoints: ep };
}

export function readStoredPublicAccess(v: unknown): P.NodePublicAccessConfig {
  const r = P.validateNodePublicAccessConfig(v);
  if (!r.ok) throw new Error(`${CORRUPT}${r.error}`);
  return r.config;
}

// The wire format omits the Hub source. Persist its physical node ID once clustered
// so a promoted standby cannot resolve the same alias against its own ~/.ssh.
export function deviceStateForStorage(s: DeviceState): DeviceState {
  const local = s.localNodeId;
  if (!local) return s;
  return { ...s, devices: s.devices.map(d => {
    const host = sshHostBinding(d);
    if (!host || host.sshSourceDeviceId !== undefined) return d;
    const ssh = { ...host, sshSourceDeviceId: local };
    if (d.ssh) return { ...d, ssh };
    const op = d.sshStandbyUpgrade;
    return { ...d, upgradedFromSshHost: ssh, ...(op && { sshStandbyUpgrade: { ...op, previous: { ...op.previous, ssh } } }) };
  }) };
}

export function loadOrInitDeviceState(file: string, legacyEnabled: boolean): DeviceState {
  if (!fs.existsSync(file)) return { version: 1, hubId: randomUUID(), enabled: legacyEnabled, devices: [] };
  const s = JSON.parse(fs.readFileSync(file, "utf8")) as DeviceState;
  if (!validateStoredDeviceState(s)) throw new Error(CORRUPT);
  if (s.localPublicAccess !== undefined) s.localPublicAccess = readStoredPublicAccess(s.localPublicAccess);
  for (const d of s.devices) {
    if (!d.mobile) d.clusterManagementRole = restrictedClusterDevice(d) ? "headless-restricted" : "owner-interactive";
    for (const rec of [d, d.sshStandbyUpgrade?.previous]) {
      const host = rec && sshHostBinding(rec);
      if (s.localNodeId && host?.sshSourceDeviceId === s.localNodeId) delete host.sshSourceDeviceId;
    }
    if (d.publicAccess !== undefined) d.publicAccess = readStoredPublicAccess(d.publicAccess);
    if (d.mobile && !d.mobile.platform) d.mobile = { ...d.mobile, platform: P.resolveMobileDeviceKind(d.info?.platform) };
  }
  const now = Date.now();
  const state: DeviceState = {
    ...s, devices: s.devices.filter((d) => d.pairedAt),
    ...(s.mobileInvitations && { mobileInvitations: s.mobileInvitations.filter((i) => now < (i.binding?.recoveryExpiresAt ?? i.expiresAt)) }),
  };
  for (const d of state.devices) if (d.pairingRecovery && (!s.enabled || now >= d.pairingRecovery.expiresAt)) delete d.pairingRecovery;
  return state;
}

export const localPublicAccessConfig = (s: DeviceState) =>
  s.localNodeId ? s.devices.find((d) => d.id === s.localNodeId && d.pairedAt)?.publicAccess : s.localPublicAccess;

export function buildLocalHubUrls(ips: readonly string[], port: number, origin: string) {
  const urls: string[] = [];
  const add = (raw: string, req = false) => {
    try {
      const url = H.normalizedHubUrl(raw);
      if (!H.isAllowedLegacyHubUrl(url)) return;
      const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
      if (req && isIP(host) && !ips.includes(host)) return;
      if (!urls.includes(url)) urls.push(url);
    } catch (e) { if (!(e instanceof H.DeviceConnectionError)) throw e; }
  };
  add(origin, true);
  for (const ip of [...ips].sort((a, b) => H.addressPriority(a) - H.addressPriority(b))) add(`http://${ip.includes(":") ? `[${ip}]` : ip}:${port}`);
  return urls;
}

export function buildDeviceClusterTopology(
  cluster: Pick<P.ClusterTopology, "hubId" | "epoch" | "primaryNodeId" | "preferredPrimaryNodeId">,
  primary: Pick<P.ClusterHubEndpoint, "name" | "urls" | "identityPublicKey" | "standbyPublicKey" | "spkiSHA256">,
  standbys: readonly StoredDevice[], envs: readonly P.EnvNodeDescriptor[], syncs: ReadonlyMap<string, P.ClusterSyncStatus>,
): P.ClusterTopology {
  const envMap = new Map(envs.map((e) => [e.id, e]));
  const hubs: P.ClusterHubEndpoint[] = [compact({
    nodeId: cluster.primaryNodeId, name: primary.name, role: "primary" as const, priority: 0, urls: primary.urls.slice(0, 64),
    spkiSHA256: primary.spkiSHA256, identityPublicKey: primary.identityPublicKey, standbyPublicKey: primary.standbyPublicKey, online: true,
  })];
  standbys.forEach((s, i) => {
    const env = envMap.get(s.id), sync = syncs.get(s.id);
    const urls = H.resolveDeviceHubUrls(env?.info?.ips ?? s.info?.ips ?? [], s.sshStandbyUpgrade ? s.listenPort : env?.listenPort ?? s.listenPort, s.urls);
    const endpoints = s.mobileSpkiSHA256 ? standbyEndpoints(s.publicAccess, env?.publicIps ?? [], urls, s.mobileDirectEndpoints) : undefined;
    hubs.push(compact({
      nodeId: s.id, name: s.name, role: "standby" as const, priority: i + 1, urls: urls.slice(0, 64),
      spkiSHA256: s.mobileSpkiSHA256, endpoints, standbyPublicKey: s.standbyPublicKey, identityPublicKey: s.identityPublicKey,
      online: Boolean(env?.online), syncState: sync?.state, lastSyncedAt: sync?.syncedAt, syncedGeneration: sync?.syncedGeneration, syncError: sync?.error || undefined,
    }));
  });
  return { version: 1, ...cluster, updatedAt: Date.now(), hubs };
}

function currentTransport(source?: P.DeviceTransport & { online: boolean }): P.DeviceTransport {
  if (!source?.online || (!source.transportRoute && !source.ipFamily)) return {};
  const { transportRoute, relayNodeId, p2pPath, turnPolicyMode, ipFamily, relayIpFamily } = source;
  return {
    ...(transportRoute ? { transportRoute } : {}),
    relayNodeId: transportRoute === "relay" ? relayNodeId : undefined,
    p2pPath: transportRoute === "p2p" ? p2pPath : undefined,
    turnPolicyMode: transportRoute === "p2p" && p2pPath === "turn" ? turnPolicyMode : undefined,
    ...(ipFamily ? { ipFamily } : {}),
    ...(transportRoute === "relay" && relayIpFamily ? { relayIpFamily } : {}),
  };
}

function latestObservation(...values: (number | undefined)[]) {
  const latest = Math.max(0, ...values.filter((v): v is number => !!v && Number.isSafeInteger(v) && v <= 8.64e15));
  return latest || undefined;
}

export function buildClusterDeviceViews(
  state: DeviceState, envs: readonly P.EnvNodeDescriptor[],
  local: Pick<P.InterconnectedDevice, "id" | "name" | "rootDir" | "info" | "kuloVersion" | "updateMode" | "remoteUpdateCapable">,
  preferredId: string, syncs: ReadonlyMap<string, P.ClusterSyncStatus>, presenceReg?: Pick<MobilePresenceRegistry, "view">,
): P.InterconnectedDevice[] {
  const remote = envs.filter((e) => e.kind !== "local"), envMap = new Map(remote.map((e) => [e.id, e]));
  const recs = state.devices.filter((d) => d.id !== state.localNodeId), ids = new Set(recs.map((d) => d.id));
  const localPub = localPublicAccessConfig(state);
  return [
    devView({
      ...local, kind: "local", deviceKind: "computer", status: "online", clusterRole: "primary",
      isPreferredPrimary: local.id === preferredId, warmStandbyCapable: true,
      publicRelayCapable: relayCap(envs.find((e) => e.kind === "local")),
      voiceEdgeCapable: voiceEdgeCap(envs.find((e) => e.kind === "local")),
      publicAccess: localPub && { ...localPub },
    }),
    ...recs.map((d) => {
      const env = envMap.get(d.id), pres = d.mobile && d.pairedAt ? presenceReg?.view(d.id) : undefined;
      const info = env?.online ? env.info ?? d.info : d.info ?? env?.info, sb = Boolean(d.standby);
      const ssh = sshHostBinding(d);
      const source = pres?.online && (pres.transportRoute || pres.viaCompanion || pres.ipFamily) ? pres : env;
      return devView({
        id: d.id, name: d.name, kind: d.kind, companionDeviceId: d.companionDeviceId, connectionMode: pres?.connectionMode,
        ...currentTransport(source), viaCompanion: pres?.viaCompanion,
        deviceKind: d.mobile ? P.resolveMobileDeviceKind(d.mobile.platform ?? d.info?.platform ?? env?.platform) : "computer",
        status: env?.online || pres?.online ? "online" : !d.pairedAt ? "pending" : "offline",
        rootDir: env?.rootDir ?? d.rootDir, info: info && H.parseDeviceInfo(info),
        lastSeenAt: latestObservation(pres?.lastSeenAt, env?.lastSeenAt, d.lastSeenAt),
        error: d.error || undefined,
        sshConnectionId: sshConnectionBinding(d),
        ...(ssh && { sshConfigHost: ssh.sshConfigHost, sshSourceDeviceId: ssh.sshSourceDeviceId }),
        clusterRole: sb ? "standby" : "peer", isPreferredPrimary: d.id === preferredId,
        warmStandbyCapable: Boolean(!d.mobile && d.kind !== "ssh" && (env?.capabilities.includes(P.WARM_STANDBY_CAPABILITY) || d.standbyPublicKey)),
        publicRelayCapable: !d.mobile && relayCap(env), voiceEdgeCapable: !d.mobile && voiceEdgeCap(env), publicAccess: d.publicAccess && { ...d.publicAccess },
        syncStatus: sb ? (syncs.get(d.id) ?? { state: "pending" }) : undefined,
        ...(!d.mobile ? {
          kuloVersion: env?.online ? env.kuloVersion ?? d.kuloVersion : d.kuloVersion,
          updateMode: env?.online ? env.updateMode ?? d.updateMode : d.updateMode,
          remoteUpdateCapable: Boolean(
            (env?.online && env.capabilities.includes(P.REMOTE_UPDATE_CAPABILITY)) ||
            (d.kind === "ssh" && d.ssh && (isCredentialDeviceSshRecord(d.ssh) || isLocalConfigDeviceSshRecord(d.ssh))),
          ),
        } : {}),
      });
    }),
    ...remote.filter((e) => !ids.has(e.id) && e.id !== state.localNodeId).map((e) => devView({
      id: e.id, name: state.legacyNames && Object.hasOwn(state.legacyNames, e.id) ? state.legacyNames[e.id]! : e.name,
      kind: e.kind, status: e.online ? "online" : "offline", ...currentTransport(e),
      deviceKind: e.executionKind === "native-device" ? P.resolveMobileDeviceKind(e.platform) : "computer",
      rootDir: e.rootDir, info: e.info && H.parseDeviceInfo(e.info), lastSeenAt: e.lastSeenAt,
      clusterRole: "peer", warmStandbyCapable: e.capabilities.includes(P.WARM_STANDBY_CAPABILITY), publicRelayCapable: relayCap(e), voiceEdgeCapable: voiceEdgeCap(e),
      ...(e.executionKind !== "native-device" ? {
        kuloVersion: e.kuloVersion, updateMode: e.updateMode,
        remoteUpdateCapable: e.capabilities.includes(P.REMOTE_UPDATE_CAPABILITY),
      } : {}),
    })),
  ];
}

export function observeDeviceHeartbeats(state: DeviceState, envs: readonly P.EnvNodeDescriptor[]) {
  const envMap = new Map(envs.map((e) => [e.id, e]));
  let changed = false;
  const set = <K extends keyof StoredDevice>(d: StoredDevice, k: K, v: StoredDevice[K]) => { if (d[k] !== v) { d[k] = v; changed = true; } };
  for (const d of state.devices) {
    const env = d.id === state.localNodeId ? undefined : envMap.get(d.id);
    if (!env) continue;
    if (env.online && env.info) { const info = H.parseDeviceInfo(env.info); if (JSON.stringify(d.info) !== JSON.stringify(info)) { d.info = info; changed = true; } }
    if (env.online && !d.mobile && env.executionKind !== "native-device") {
      if (env.kuloVersion !== undefined) set(d, "kuloVersion", env.kuloVersion);
      if (env.updateMode !== undefined) set(d, "updateMode", env.updateMode);
    }
    if (env.listenPort !== undefined && !d.sshStandbyUpgrade) set(d, "listenPort", env.listenPort);
    if (!d.standby && env.standbyPublicKey) set(d, "standbyPublicKey", env.standbyPublicKey);
    if (!d.standby && env.identityPublicKey) set(d, "identityPublicKey", env.identityPublicKey);
    if (env.online && d.pairedAt && !d.mobile && !state.revokedIds?.includes(d.id) && env.executionKind !== "native-device" &&
        P.isValidSpkiSha256(env.mobileSpkiSHA256) && d.mobileSpkiSHA256 !== env.mobileSpkiSHA256) {
      d.mobileSpkiSHA256 = env.mobileSpkiSHA256; delete d.mobileDirectEndpoints; changed = true;
    }
    if (d.listenPort || d.urls) {
      const next = H.resolveDeviceHubUrls(d.info?.ips ?? [], d.listenPort, d.urls);
      if (JSON.stringify(d.urls ?? []) !== JSON.stringify(next)) { d.urls = next; changed = true; }
    }
    set(d, "rootDir", env.rootDir);
    if (env.online && d.error) { delete d.error; changed = true; }
  }
  return changed;
}
