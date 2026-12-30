import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { collectDeviceSystemInfo, type EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { writeJsonFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { isCredentialDeviceSshRecord, isLocalConfigDeviceSshRecord, type DeviceSshRecord, type StoredDeviceSshRecord } from "./device-ssh.js";
import * as H from "./device-helpers.js";
import * as CS from "./device-cluster-state.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import { MobilePresenceRegistry } from "./mobile-presence.js";
import * as MP from "./mobile-pairing.js";

export { DeviceConnectionError, normalizedHubUrl, parseDeviceInfo } from "./device-helpers.js";
export type { DeviceState, StoredDevice } from "./device-cluster-state.js";

const NATIVE = "native-device";
const OBSERVATION_INTERVAL_MS = 60_000;
const TOO_MANY = "待接入设备过多，请先取消未使用的接入。";
const INV_BAD = "device_invitation_invalid";
interface ClusterBootstrap {
  nodeId: string; standbyPublicKey: string; identityPublicKey: string; listenPort?: number;
}
interface StandbyHostBootstrap extends ClusterBootstrap { listenPort: number; origin: string }
interface SshStandbyCandidate {
  standbyPublicKey: string; identityPublicKey: string; listenPort: number; envToken: string;
}
const liveMobile = (i: MP.StoredMobileInvitation, now: number) => now < (i.binding?.recoveryExpiresAt ?? i.expiresAt);
function mobileInput<T>(fn: () => T): T {
  try { return fn(); } catch (e) { if (e instanceof MP.MobilePairingValidationError) H.devErr(e.message, e.status, e.code); throw e; }
}

export class DeviceInterconnectionManager {
  readonly #file: string;
  readonly #e: EnvManager;
  readonly #invites = new Map<string, { deviceId: string; tokenHash: string; hubUrl: string; expiresAt: number }>();
  readonly #syncs = new Map<string, P.ClusterSyncStatus>();
  #onWrite?: () => void;
  #s: CS.DeviceState;
  readonly #pendingObservations = new Set<string>();
  #pendingMetadata = false;
  #observationTimer?: NodeJS.Timeout;
  #observationsStopped = false;
  readonly mobilePresence = new MobilePresenceRegistry(
    (id) => this.mobileIdentity(id), () => this.#s.devices.map((d) => d.id), () => Date.now(),
    (id) => this.isPersonalClient(id) ? this.hubId : undefined,
    (id, closing) => this.#observeMobile(id, closing),
  );
  isPersonalClient(id: string) { return !this.isSshPrincipal(id) && (this.isLocalPrincipal(id) || this.isActivePairedPrincipal(id)); }

  constructor(stateDir: string, env: EnvManager, legacyEnabled = false) {
    this.#file = path.join(stateDir, "devices.json");
    this.#e = env;
    this.#s = CS.loadOrInitDeviceState(this.#file, legacyEnabled);
    this.#save();
    if (this.#s.localNodeId) env.setLocalEnvId(this.#s.localNodeId);
    for (const [id, name] of Object.entries(this.#s.legacyNames ?? {})) env.setDeviceDisplayName(id, name);
    for (const d of this.#s.devices) if (d.pairedAt) this.#regEnv(d);
    env.setDeviceDisplayName(this.localNodeId, this.#s.localName ?? this.getSelfDeviceRecord()?.name);
    for (const id of this.#s.revokedIds ?? []) if (id !== this.#s.localNodeId) env.removeDevice(id);
    env.setRemoteConnectionsEnabled(this.enabled);
  }

  setOnWrite(hook: (() => void) | undefined) { this.#onWrite = hook; }
  get enabled() { return this.#s.enabled; }
  get hubId() { return this.#s.hubId; }
  get localNodeId() { return this.#s.localNodeId ?? "local"; }
  get legacyLocalNodeId() { return this.#s.legacyLocalNodeId; }
  get clusterEpoch() { return this.#s.clusterEpoch ?? 1; }
  get primaryNodeId() { return this.#s.primaryNodeId ?? this.localNodeId; }
  get preferredPrimaryNodeId() { return this.#s.preferredPrimaryNodeId ?? this.primaryNodeId; }
  get failoverFromNodeId() { return this.#s.failoverFromNodeId; }
  get identityPublicKey() { return this.#s.identityPublicKey; }
  get localMobileSpkiSHA256() { return this.#s.localNodeId ? this.getSelfDeviceRecord()?.mobileSpkiSHA256 : this.#s.mobileSpkiSHA256; }
  get savedMobileConnectorTransport(): { spkiSHA256: string; candidates: P.MobileConnectionCandidate[] } | undefined {
    const pin = this.localMobileSpkiSHA256;
    return pin ? { spkiSHA256: pin, candidates: ((this.getSelfDeviceRecord() ?? this.#s).mobileDirectEndpoints ?? []).map((c) => ({ ...c })) } : undefined;
  }
  get sshRecords(): StoredDeviceSshRecord[] { return this.#s.devices.flatMap((d) => (d.ssh ? [d.ssh] : [])); }
  getSshRecord(id: string): StoredDeviceSshRecord | undefined { return this.#active(id)?.ssh; }
  getDeviceRecord(id: string): { id: string; kind: "reverse-ws" | "ssh"; mobile: boolean; pairedAt?: number; kuloVersion?: string; updateMode?: P.DeviceUpdateMode; hasSsh: boolean } | undefined {
    const d = this.#active(id);
    if (!d) return undefined;
    return {
      id: d.id,
      kind: d.kind,
      mobile: Boolean(d.mobile),
      pairedAt: d.pairedAt,
      kuloVersion: d.kuloVersion,
      updateMode: d.updateMode,
      hasSsh: Boolean(d.ssh && (isCredentialDeviceSshRecord(d.ssh) || isLocalConfigDeviceSshRecord(d.ssh))),
    };
  }
  #find(id: string) { return this.#s.devices.find((d) => d.id === id); }
  #patch(id: string, fn: (d: CS.StoredDevice) => CS.StoredDevice) { this.#commit({ ...this.#s, devices: this.#s.devices.map((d) => (d.id === id ? fn(d) : d)) }); }
  isLocalPrincipal(id: string) { return id === "local" || id === this.localNodeId; }
  isRevoked(id: string) { return Boolean(this.#s.revokedIds?.includes(id)); }
  #remote = (d: CS.StoredDevice) => Boolean(d.pairedAt && !this.isLocalPrincipal(d.id) && !this.isRevoked(d.id));
  #active(id: string) { return !id || this.isLocalPrincipal(id) || this.isRevoked(id) ? undefined : this.#s.devices.find((d) => d.id === id && Boolean(d.pairedAt)); }
  isActivePairedPrincipal(id: string) { return Boolean(this.enabled && this.#active(id)); }
  #approvalSession = randomUUID();
  androidApprovalGeneration(id: string) {
    const device = this.enabled ? this.#active(id) : undefined;
    if (!device?.mobile || device.mobile.platform !== "android" || device.kind === "ssh") return;
    return [this.#approvalSession, this.clusterEpoch, device.mobile.invitationId, device.pairedAt].join(".");
  }
  isMobilePrincipal(id: string) { return Boolean(this.#active(id)?.mobile); }
  // This predicate is used by access checks, including when a headless standby is now the primary.
  isSshPrincipal(id: string) {
    const d = this.isLocalPrincipal(id) ? this.getSelfDeviceRecord() : this.#active(id);
    return !!d && CS.restrictedClusterDevice(d);
  }
  #isStandby = (d: CS.StoredDevice) => Boolean(d.standby && this.#remote(d));
  hasRemoteStandbys() { return this.#s.devices.some(this.#isStandby); }
  listRemoteStandbys() { return this.#s.devices.filter(this.#isStandby).sort((a, b) => (a.standbyPriority ?? 999) - (b.standbyPriority ?? 999)); }
  getStandbyRecord(id: string) { const d = this.#active(id); return d?.standby ? d : undefined; }
  getSelfDeviceRecord() { return this.#s.localNodeId ? this.#s.devices.find((d) => d.id === this.#s.localNodeId && d.pairedAt) : undefined; }
  resolveClientSecret(id: string) { return this.enabled ? this.#active(id)?.clientToken : undefined; }
  resolveSyncSecret(id: string) { return this.enabled ? this.getStandbyRecord(id)?.syncToken : undefined; }
  updateStandbySyncStatus(id: string, s: P.ClusterSyncStatus) { this.#syncs.set(id, { ...s }); }
  getStandbySyncStatus(id: string) { const s = this.#syncs.get(id); return s && { ...s }; }

  findSshDevicesByConnectionId(cid: string) {
    return this.#s.devices.filter((d) => !this.isRevoked(d.id) && CS.sshConnectionBinding(d) === cid).map(({ id, name }) => ({ id, name }));
  }
  findSshDevicesByLocalHost(alias: string, sshSourceDeviceId?: string) {
    const source = sshSourceDeviceId !== undefined && this.isLocalPrincipal(sshSourceDeviceId) ? undefined : sshSourceDeviceId;
    return this.#s.devices.filter((d) => {
      const host = CS.sshHostBinding(d);
      return !this.isRevoked(d.id) && host && host.sshConfigHost === alias && host.sshSourceDeviceId === source;
    }).map(({ id, name }) => ({ id, name }));
  }
  findSshResolvedHost(deviceId: string) {
    const d = this.#find(deviceId);
    return d && CS.sshHostBinding(d)?.resolvedHost;
  }
  hasMobileClients() {
    const now = Date.now();
    return this.#s.devices.some((d) => Boolean(d.pairedAt && d.mobile) && !this.isRevoked(d.id)) || Boolean(this.#s.mobileInvitations?.some((i) => liveMobile(i, now)));
  }
  // The HTTPS connector serves direct headless peers too, regardless of their management rights.
  hasPairedComputers() { return this.#s.devices.some((d) => this.#remote(d) && !d.mobile && d.kind === "reverse-ws"); }
  listMobileDeviceIds() { return this.enabled ? this.#s.devices.filter((d) => this.#remote(d) && d.mobile).map((d) => d.id) : []; }
  hasPendingComputerInvitations() { return this.enabled && [...this.#invites.values()].some((i) => i.expiresAt > Date.now()); }
  isLocalPublicAccessEnabled() { return CS.localPublicAccessConfig(this.#s)?.enabled === true; }
  hasPublicOrRelayAccessConfigured() {
    return this.isLocalPublicAccessEnabled() || this.#s.devices.some((d) =>
      this.#remote(d) && !d.mobile && d.publicAccess?.enabled && d.publicAccess.allowRelay !== false && this.#e.getEnvDescriptor(d.id)?.executionKind !== NATIVE);
  }

  getNodePublicAccess(id: string): P.NodePublicAccessConfig | undefined {
    const d = this.isLocalPrincipal(id) ? undefined : this.#active(id);
    const cfg = this.isLocalPrincipal(id)
      ? CS.localPublicAccessConfig(this.#s)
      : !d?.publicAccess || d.mobile || this.#e.getEnvDescriptor(id)?.executionKind === NATIVE ? undefined : d.publicAccess;
    return cfg && { ...cfg };
  }

  requirePublicAccessTarget(id: string) {
    if (this.isLocalPrincipal(id)) return { id: this.localNodeId, online: true };
    const t = this.#active(id), env = this.#e.getEnvDescriptor(id);
    if (!t) H.devErr("找不到已配对的设备。", 404);
    if (t.mobile || env?.executionKind === NATIVE) H.devErr("手机设备不支持公网入口。");
    return { id: t.id, online: env?.online === true, listenPort: env?.listenPort ?? t.listenPort };
  }

  setLocalPublicAccess(cfg: P.NodePublicAccessConfig | undefined, preserve = false) { this.setDevicePublicAccess(this.localNodeId, cfg, preserve); }

  setDevicePublicAccess(id: string, cfg: P.NodePublicAccessConfig | undefined, preserve = false) {
    const target = this.requirePublicAccessTarget(id).id;
    let next: P.NodePublicAccessConfig | undefined;
    if (cfg !== undefined) {
      const r = P.validateNodePublicAccessConfig(cfg);
      if (!r.ok) H.devErr(r.error);
      next = r.config;
      if (target === this.localNodeId && !preserve) next.allowRelay ??= false;
    }
    if (target === "local") {
      const s = { ...this.#s }; if (next) s.localPublicAccess = next; else delete s.localPublicAccess;
      return this.#commit(s);
    }
    if (target === this.localNodeId && !this.getSelfDeviceRecord()) H.devErr("找不到本机集群记录。", 409);
    this.#commit({
      ...this.#s, ...(target === this.localNodeId && this.#s.localPublicAccess && { localPublicAccess: next }),
      devices: this.#s.devices.map((d) => {
        if (d.id !== target) return d;
        const u = { ...d }; if (next) u.publicAccess = next; else delete u.publicAccess;
        return u;
      }),
    });
  }

  recordLocalMobileSpkiSHA256(pin: string, candidates?: readonly P.MobileConnectionCandidate[]) {
    const self = this.getSelfDeviceRecord(), fields = CS.updatedMobileTransport(self ?? this.#s, pin, candidates);
    if (!fields) return;
    if (self) this.#patch(self.id, (d) => ({ ...d, ...fields })); else this.#commit({ ...this.#s, ...fields });
  }

  observeRegisteredEnv(env: P.EnvNodeDescriptor) {
    const d = this.#active(env.id);
    if (!this.enabled || !d || d.mobile || !env.online || env.executionKind === NATIVE || !P.isValidSpkiSha256(env.mobileSpkiSHA256)) return;
    const fields = CS.updatedMobileTransport(d, env.mobileSpkiSHA256);
    if (fields) this.#patch(d.id, (x) => ({ ...x, ...fields }));
  }

  publishMobileEndpointRevision(digestHex: string, now: number, changed: boolean) {
    const prev = this.#s.mobileEndpointSnapshot;
    if (!changed && prev?.digest === digestHex) return prev.revision;
    const revision = Math.max((prev?.revision ?? 0) + 1, now);
    this.#commit({ ...this.#s, mobileEndpointSnapshot: { revision, digest: digestHex } });
    return revision;
  }

  mobileIdentity(id: string): { platform: P.MobileDevicePlatform; companionDeviceId?: string } | undefined {
    const d = this.enabled ? this.#active(id) : undefined;
    if (d?.mobile) return compact({ platform: d.mobile.platform ?? P.resolveMobileDeviceKind(d.info?.platform), companionDeviceId: d.companionDeviceId });
  }

  #auth(token: string | undefined, key: "clientToken" | "envToken") {
    if (!this.enabled || !token || token.length > 8192) return;
    return this.#s.devices.find((d) => this.#remote(d) && (key === "clientToken" || d.mobile?.platform !== "watchos") && H.equalSecret(token, d[key]))?.id;
  }
  authenticateClient(token: string | undefined) { return this.#auth(token, "clientToken"); }
  authenticateEnv(token: string | undefined) { return this.#auth(token, "envToken"); }
  authenticateRelayEnv(token: string | undefined) {
    if (!this.enabled || !token || token.length > 8192) return;
    // Only the relay can reconnect with the previous credential while the new host takes ownership.
    return this.authenticateEnv(token) ?? this.#s.devices.find((d) => this.#remote(d) &&
      d.sshStandbyUpgrade && H.equalSecret(token, d.sshStandbyUpgrade.previous.envToken))?.id;
  }

  chatMessageSource(id: string): ChatMessageSource | undefined {
    if (this.isLocalPrincipal(id)) {
      const lid = this.localNodeId;
      return { deviceId: lid, name: this.#s.localName ?? this.#e.getEnvDescriptor(lid)?.name ?? "主脑", kind: "computer" };
    }
    const d = this.enabled ? this.#s.devices.find((e) => e.id === id && e.pairedAt) : undefined;
    if (d) return { deviceId: id, name: d.name, kind: d.mobile?.platform ?? (d.mobile ? P.resolveMobileDeviceKind(d.info?.platform) : "computer") };
  }

  #localHubName(envs: readonly P.EnvNodeDescriptor[], host: string) {
    const local = envs.find((e) => e.kind === "local");
    return this.#s.localName ?? (local?.name && local.name !== `Local (${host})` ? local.name : host);
  }

  #prepareClusterBootstrap(i: ClusterBootstrap) {
    if (!H.NODE_ID_RE.test(i.nodeId) || i.nodeId === "local") H.devErr("节点标识无效。");
    if (!H.BASE64URL_KEY_RE.test(i.standbyPublicKey) || !H.BASE64URL_KEY_RE.test(i.identityPublicKey)) H.devErr("集群节点密钥格式无效。");
    const s = { ...this.#s, devices: this.#s.devices.map((d) => (d.id === i.nodeId ? { ...d } : d)) };
    const newlyBootstrapped = !s.localNodeId, info = collectDeviceSystemInfo(), envs = this.#e.listEnvs();
    const displayName = this.#localHubName(envs, info.hostname);
    Object.assign(s, {
      localNodeId: i.nodeId, legacyLocalNodeId: s.legacyLocalNodeId ?? i.nodeId, primaryNodeId: i.nodeId,
      preferredPrimaryNodeId: s.preferredPrimaryNodeId ?? i.nodeId, clusterEpoch: s.clusterEpoch ?? 1,
      identityPublicKey: i.identityPublicKey, localName: displayName,
    });
    let self = s.devices.find((d) => d.id === i.nodeId);
    const shared = {
      name: displayName, pairedAt: self?.pairedAt ?? Date.now(), info: H.parseDeviceInfo(info), standby: true,
      syncToken: self?.syncToken ?? H.secret(), standbyPublicKey: i.standbyPublicKey,
      identityPublicKey: i.identityPublicKey, ...(i.listenPort && { listenPort: i.listenPort }),
    };
    if (!self) s.devices.push((self = {
      id: i.nodeId, kind: "reverse-ws", clusterManagementRole: "owner-interactive",
      rootDir: envs.find(e => e.kind === "local")?.rootDir ?? "", envToken: H.secret(), clientToken: H.secret(), standbyPriority: 0, ...shared,
    }));
    else Object.assign(self, shared);
    if (newlyBootstrapped) {
      if (s.localPublicAccess) self.publicAccess = s.localPublicAccess;
      if (s.mobileSpkiSHA256) self.mobileSpkiSHA256 = s.mobileSpkiSHA256;
      if (s.mobileDirectEndpoints) self.mobileDirectEndpoints = s.mobileDirectEndpoints;
      delete s.localPublicAccess;
    }
    delete s.mobileSpkiSHA256; delete s.mobileDirectEndpoints;
    return { s, selfRecord: self, newlyBootstrapped };
  }

  #commitClusterBootstrap(s: CS.DeviceState) {
    this.#commit(s);
    this.#e.setLocalEnvId(s.localNodeId!);
    this.#e.setDeviceDisplayName(s.localNodeId!, s.localName);
  }

  ensureClusterBootstrap(i: ClusterBootstrap) {
    const { s, selfRecord, newlyBootstrapped } = this.#prepareClusterBootstrap(i);
    this.#commitClusterBootstrap(s);
    return { legacyLocalNodeId: s.legacyLocalNodeId!, selfRecord, newlyBootstrapped };
  }

  // Called synchronously inside the Env handoff barrier. Only the caller may
  // retire the old socket, install the new credential and publish the topology.
  upgradeSshStandby(deviceId: string, operationId: string, candidate: SshStandbyCandidate, boot: StandbyHostBootstrap) {
    const old = this.#active(deviceId);
    if (!this.enabled || !old || old.kind !== "ssh" || old.standby || old.mobile ||
        !(isCredentialDeviceSshRecord(old.ssh) || isLocalConfigDeviceSshRecord(old.ssh))) {
      H.devErr("SSH 设备已断开或绑定已变更，请重新检查设备。", 409, "standby_ssh_binding_changed");
    }
    if (boot.nodeId === deviceId || (this.#s.localNodeId && boot.nodeId !== this.#s.localNodeId) ||
        (!this.#s.localNodeId && this.#find(boot.nodeId)) ||
        typeof operationId !== "string" || !H.NODE_ID_RE.test(operationId) || operationId === "local" || !H.isPort(candidate.listenPort) ||
        ![candidate.standbyPublicKey, candidate.identityPublicKey, candidate.envToken].every((v) => typeof v === "string" && H.BASE64URL_KEY_RE.test(v)) ||
        this.#s.devices.some(d => [d.envToken, d.clientToken, d.syncToken, d.sshStandbyUpgrade?.previous.envToken].includes(candidate.envToken))) {
      H.devErr("备用主机交接信息无效。", 400, "standby_invalid_candidate");
    }
    const { s } = this.#prepareClusterBootstrap(boot);
    const { ssh, pairingRecovery: _recovery, error: _error, ...preserved } = old;
    const syncToken = H.secret();
    const device: CS.StoredDevice = {
      ...preserved, kind: "reverse-ws", clusterManagementRole: "headless-restricted", standby: true, syncToken,
      standbyPriority: this.#nextPriority(deviceId), standbyPublicKey: candidate.standbyPublicKey,
      identityPublicKey: candidate.identityPublicKey, listenPort: candidate.listenPort, envToken: candidate.envToken,
      urls: H.resolveDeviceHubUrls(old.info?.ips ?? [], candidate.listenPort, old.urls),
      ...(isCredentialDeviceSshRecord(ssh) ? { upgradedFromSshConnectionId: ssh.connectionId } : { upgradedFromSshHost: ssh }),
      sshStandbyUpgrade: { operationId, previous: old },
    };
    s.devices = s.devices.map(d => d.id === deviceId ? device : d);
    this.#commitClusterBootstrap(s);
    this.#syncs.set(deviceId, { state: "pending" });
    return { device, legacyLocalNodeId: s.legacyLocalNodeId!, syncToken };
  }

  getSshStandbyOperation(id: string) { return this.#active(id)?.sshStandbyUpgrade?.operationId; }
  listSshStandbyOperations() {
    return this.#s.devices.flatMap(d => d.sshStandbyUpgrade && this.#remote(d)
      ? [{ deviceId: d.id, operationId: d.sshStandbyUpgrade.operationId }] : []);
  }
  getSshStandbyRollback(id: string, operationId: string) {
    const op = this.#active(id)?.sshStandbyUpgrade;
    return op && op.operationId === operationId ? structuredClone(op.previous) : undefined;
  }
  finalizeSshStandby(id: string, operationId: string) {
    const op = this.#active(id)?.sshStandbyUpgrade;
    if (!op || op.operationId !== operationId) return false;
    this.#patch(id, ({ sshStandbyUpgrade: _op, ...d }) => d);
    return true;
  }
  rollbackSshStandby(id: string, operationId: string) {
    const prev = this.getSshStandbyRollback(id, operationId);
    if (!prev) return false;
    // Do not undo concurrent renames or public relay settings.
    this.#patch(id, (d) => ({ ...prev, name: d.name, publicAccess: d.publicAccess, lastSeenAt: d.lastSeenAt }));
    this.#syncs.delete(id);
    this.#e.setDeviceCredential(id, prev.envToken);
    return true;
  }

  #nextPriority(id: string) {
    const prios = this.#s.devices.filter((x) => x.id !== id && x.id !== this.#s.localNodeId && x.standby).map((x) => x.standbyPriority ?? 1);
    return prios.length ? Math.max(...prios) + 1 : 1;
  }

  setDeviceStandby(
    deviceId: string, enabled: boolean,
    boot: StandbyHostBootstrap,
  ): { device: CS.StoredDevice; topology: P.ClusterTopology; legacyLocalNodeId?: string; syncToken?: string } {
    if (!this.enabled) H.devErr("请先开启设备互联。", 409);
    if (this.isLocalPrincipal(deviceId)) H.devErr("当前主设备已是主机，无需设为备用主机。", 400);
    const d = this.#active(deviceId);
    if (!d) H.devErr("找不到已配对的设备。", 404);
    if (d.mobile) H.devErr("手机设备不能设为备用主机。", 400);
    if (d.kind === "ssh") H.devErr("请先在 SSH 设备菜单中选择「升级为备用主机」。", 409, "standby_upgrade_required");
    if (d.sshStandbyUpgrade) H.devErr("备用主机正在交接，请稍后重试。", 409, "standby_upgrade_busy");
    let legacyLocalNodeId: string | undefined;
    if (enabled) {
      const env = this.#e.getEnvDescriptor(deviceId);
      if (!env?.online) H.devErr("请先让该设备保持在线，再设为备用主机。", 409, "device_offline");
      if (!env.capabilities.includes(P.WARM_STANDBY_CAPABILITY)) H.devErr("该设备运行的是轻量客户端或旧版 Kulo，不支持设为备用主机。", 409, "standby_unsupported");
      const pubKey = env.standbyPublicKey ?? d.standbyPublicKey;
      if (!pubKey || !H.BASE64URL_KEY_RE.test(pubKey)) H.devErr("该设备尚未准备好同步密钥，请重启该设备的 Kulo 后重试。", 409, "standby_key_missing");
      legacyLocalNodeId = this.ensureClusterBootstrap(boot).legacyLocalNodeId;
      Object.assign(d, compact({
        standby: true, standbyPriority: d.standbyPriority && d.standbyPriority > 0 ? d.standbyPriority : this.#nextPriority(deviceId),
        syncToken: d.syncToken ?? H.secret(), standbyPublicKey: pubKey, identityPublicKey: env.identityPublicKey,
        listenPort: env.listenPort, info: env.info && H.parseDeviceInfo(env.info),
      }));
      if (d.listenPort || d.urls) d.urls = H.resolveDeviceHubUrls(d.info?.ips ?? [], d.listenPort, d.urls);
      this.#syncs.set(deviceId, { state: "pending" });
    } else {
      if (deviceId === this.#s.failoverFromNodeId) delete this.#s.failoverFromNodeId;
      d.standby = false; delete d.standbyPriority; delete d.syncToken; delete d.standbyPublicKey; this.#syncs.delete(deviceId);
    }
    this.#save();
    const topology = this.buildClusterTopology(boot.listenPort, boot.origin);
    this.#e.broadcastClusterTopology(topology);
    if (!enabled) this.#e.sendStandbyWipe(deviceId, "standby_revoked_by_user");
    return compact({ device: d, topology, legacyLocalNodeId, syncToken: d.syncToken });
  }

  localHubUrls(port: number, origin: string) { return CS.buildLocalHubUrls(collectDeviceSystemInfo().ips, port, origin); }

  buildClusterTopology(port: number, origin: string): P.ClusterTopology {
    const envs = this.#e.listEnvs();
    this.#observe(envs);
    return CS.buildDeviceClusterTopology(
      { hubId: this.#s.hubId, epoch: this.clusterEpoch, primaryNodeId: this.primaryNodeId, preferredPrimaryNodeId: this.preferredPrimaryNodeId },
      { name: this.#localHubName(envs, collectDeviceSystemInfo().hostname), urls: this.localHubUrls(port, origin), identityPublicKey: this.#s.identityPublicKey, standbyPublicKey: this.getSelfDeviceRecord()?.standbyPublicKey, spkiSHA256: this.localMobileSpkiSHA256 },
      this.listRemoteStandbys(), envs, this.#syncs,
    );
  }

  getFailbackOffer(): P.ClusterFailbackOffer | undefined {
    const pref = this.preferredPrimaryNodeId;
    if (!this.#s.localNodeId || pref === this.primaryNodeId) return;
    const rec = this.getStandbyRecord(pref), sync = rec && this.#e.getEnvDescriptor(pref)?.online ? this.#syncs.get(pref) : undefined;
    // Only offer manual return on planned switches and older peers. "Later"
    // would be misleading while the recovered host is scheduled to take over.
    if (this.failoverFromNodeId && (pref !== this.failoverFromNodeId || sync?.canPromote !== undefined)) return;
    if (rec && sync?.state === "synced") return { preferredPrimaryNodeId: pref, preferredPrimaryName: rec.name, syncedAt: sync.syncedAt, ready: true };
  }

  setEnabled(enabled: boolean) {
    if (enabled !== this.enabled) this.#approvalSession = randomUUID();
    if (!enabled && this.enabled) {
      this.#cancelObservationTimer();
      this.#sampleEnvs(this.#e.listEnvs());
    }
    const s = this.#s;
    s.enabled = enabled;
    if (!enabled) {
      this.mobilePresence.reset(); this.#invites.clear();
      s.devices = s.devices.filter((d) => d.pairedAt);
      for (const d of s.devices) delete d.pairingRecovery;
      if (s.mobileInvitations) s.mobileInvitations = s.mobileInvitations.filter((i) => i.binding);
    }
    this.#save(); this.#e.setRemoteConnectionsEnabled(enabled);
  }

  view(port: number, origin: string, curId = this.localNodeId): P.DeviceInterconnectionView {
    this.#expireAllInvites();
    const envs = this.#e.listEnvs(), info = collectDeviceSystemInfo();
    this.#observe(envs);
    const hubName = this.#localHubName(envs, info.hostname), isHub = this.isLocalPrincipal(curId);
    const localEnv = envs.find((e) => e.kind === "local");
    return compact({
      enabled: this.enabled, role: (isHub ? "hub" : "joined") as P.DeviceInterconnectionView["role"],
      hubId: this.#s.hubId, hubName, currentDeviceId: isHub ? this.localNodeId : curId,
      primaryNodeId: this.primaryNodeId, preferredPrimaryNodeId: this.preferredPrimaryNodeId, clusterEpoch: this.clusterEpoch,
      sshSupported: process.platform !== "win32", hubUrls: this.localHubUrls(port, origin), failbackOffer: this.getFailbackOffer(),
      devices: CS.buildClusterDeviceViews(this.#s, envs, {
        id: this.localNodeId, name: hubName, rootDir: localEnv?.rootDir ?? "", info,
        kuloVersion: localEnv?.kuloVersion ?? P.KULO_VERSION, updateMode: localEnv?.updateMode,
        remoteUpdateCapable: localEnv?.updateMode === "desktop" || localEnv?.updateMode === "headless-runtime",
      }, this.preferredPrimaryNodeId, this.#syncs, this.mobilePresence),
    });
  }

  createInvitation(i: { name?: unknown; rootDir?: unknown; hubUrl: unknown; kind?: "ssh"; allowLoopback?: boolean }): { invitation: P.DeviceInvitation; inviteToken: string } {
    if (!this.enabled) H.devErr("请先开启设备互联。", 409);
    this.#expireAllInvites();
    if (this.#pendingInvites() >= 20) H.devErr(TOO_MANY, 429);
    const hubUrl = H.normalizedHubUrl(i.hubUrl, i.allowLoopback), id = randomUUID(), deviceId = `device-${randomBytes(8).toString("hex")}`;
    const token = H.secret(), expiresAt = Date.now() + 10 * 60_000, rootDir = i.rootDir === undefined || i.rootDir === "" ? "~/Kulo" : i.rootDir;
    if (!H.isSafePath(rootDir, /[\x00-\x1f]/)) H.devErr("工作目录无效。");
    this.#s.devices.push({
      id: deviceId, name: H.deviceName(i.name, "新设备"), kind: i.kind ?? "reverse-ws", rootDir, envToken: H.secret(), clientToken: H.secret(),
      clusterManagementRole: i.kind === "ssh" ? "headless-restricted" : "owner-interactive",
    });
    this.#invites.set(id, { deviceId, tokenHash: H.digest(token), hubUrl, expiresAt });
    this.#save();
    return { invitation: { id, deviceId, expiresAt, ...P.formatDeviceInstallerInstructions({ hubUrl, inviteToken: token }) }, inviteToken: token };
  }

  pair(
    i: { inviteToken?: unknown; expectedHubId?: unknown; attemptKey?: unknown; info?: unknown; rootDir?: unknown },
    cluster?: P.ClusterTopology, getRoutes?: () => Pick<P.DevicePeerConfig, "hubSpkiSHA256" | "hubEndpoints">,
  ): P.DevicePeerConfig {
    if (!this.enabled) H.devErr("设备互联已关闭。", 403);
    this.#expireInvites();
    if (typeof i.inviteToken !== "string" || i.inviteToken.length > 200 || (i.expectedHubId !== undefined && i.expectedHubId !== this.hubId)) {
      H.devErr("该邀请无效，请在目标主机重新复制。", 401, INV_BAD);
    }
    const ak = i.attemptKey;
    if (ak !== undefined && (typeof ak !== "string" || !/^[a-f0-9]{64}$/.test(ak))) H.devErr("设备配对请求无效。");
    const proofHash = ak ? H.digest(JSON.stringify([i.inviteToken, ak])) : undefined, tokHash = H.digest(i.inviteToken);
    const entry = [...this.#invites.entries()].find(([, inv]) => H.equalSecret(tokHash, inv.tokenHash));
    if (!entry) {
      const rec = proofHash ? this.#s.devices.find((d) => d.pairedAt && d.pairingRecovery && Date.now() < d.pairingRecovery.expiresAt && H.equalSecret(proofHash, d.pairingRecovery.proofHash)) : undefined;
      if (rec?.pairingRecovery && !this.isRevoked(rec.id)) return H.peerConfig(rec, rec.pairingRecovery.hubUrl, this.hubId, cluster, getRoutes?.());
      H.devErr("配对凭证无效、已使用或已过期，请重新添加设备。", 401, INV_BAD);
    }
    const [id, inv] = entry, info = H.parseDeviceInfo(i.info);
    if (i.rootDir !== undefined && (!H.isSafePath(i.rootDir, /[\x00-\x1f]/) || !i.rootDir.trim())) H.devErr("设备工作目录无效。");
    const pending = this.#find(inv.deviceId)!, pairedAt = Date.now();
    const device: CS.StoredDevice = compact({
      ...pending, info, pairedAt, name: pending.name === "新设备" ? H.deviceName(info.hostname, pending.id) : pending.name,
      rootDir: typeof i.rootDir === "string" ? i.rootDir : pending.rootDir,
      pairingRecovery: proofHash ? { proofHash, hubUrl: inv.hubUrl, expiresAt: pairedAt + MP.MOBILE_PAIRING_RECOVERY_TTL_MS } : undefined,
    });
    const config = H.peerConfig(device, inv.hubUrl, this.hubId, cluster, getRoutes?.());
    this.#patch(pending.id, () => device);
    this.#invites.delete(id); this.#regEnv(device);
    return config;
  }

  createMobileInvitation(input: {
    name?: unknown; candidates: unknown; spkiSHA256: unknown; hubName: unknown; hubId?: unknown; version?: 1 | 2;
    targetPlatform?: unknown; deviceNameHint?: unknown; companionDeviceId?: unknown; p2pPairing?: unknown;
  }, source?: "hub-snapshot"): P.MobileInvitation {
    this.#requireMobile();
    const { stored, invitation } = mobileInput(() => MP.createMobileInvitationRecord(
      this.hubId, input, source, (id) => this.mobileIdentity(id)?.platform === "ios",
      () => { this.#expireAllInvites(); if (this.#pendingInvites() >= 20) H.devErr(TOO_MANY, 429, "mobile_invitation_limit"); },
    ));
    this.#commit({ ...this.#s, mobileInvitations: [...(this.#s.mobileInvitations ?? []), stored] });
    return invitation;
  }

  pairMobile(input: unknown, expectedSpkiSHA256?: string, currentMetadata?: MP.MobileProfileMetadata): P.MobilePairingProfile {
    this.#requireMobile();
    const invites = this.#s.mobileInvitations ?? [];
    const { metadata, existing, created, completedInvite } = mobileInput(() => MP.resolveMobilePairing({
      hubId: this.hubId, input, expectedSpkiSHA256, currentMetadata, invites, devices: this.#s.devices,
      isRevoked: (id) => this.isRevoked(id), isIosCompanion: (id) => this.mobileIdentity(id)?.platform === "ios",
    }));
    const device = existing ?? created!;
    if (created && completedInvite) {
      this.#commit({ ...this.#s, devices: [...this.#s.devices, created], mobileInvitations: invites.map((e) => (e.id === completedInvite.id ? completedInvite : e)) });
    }
    this.#regEnv(device);
    return { ...MP.buildMobileProfile(this.hubId, device, metadata), clientToken: device.clientToken, envToken: device.envToken };
  }

  cancelMobileInvitation(id: string) {
    const inv = this.#s.mobileInvitations;
    if (inv?.some((i) => i.id === id && !i.binding)) this.#commit({ ...this.#s, mobileInvitations: inv.filter((i) => i.id !== id || i.binding) });
  }

  mobileProfile(id: string, meta: MP.MobileProfileMetadata, source?: "hub-snapshot"): P.MobilePublicProfile {
    this.#requireMobile();
    const m = mobileInput(() => MP.parseMobileMetadata(meta, source));
    if (m.hubId !== undefined && m.hubId !== this.hubId) H.devErr("手机连接信息不属于当前主脑。", 400, "mobile_identity_mismatch");
    const d = this.#active(id);
    if (!d?.mobile) H.devErr("找不到已配对的手机设备。", 404, "mobile_device_not_found");
    return MP.buildMobileProfile(this.hubId, d, m);
  }

  cancelInvitation(id: string) {
    const inv = this.#invites.get(id);
    if (!inv) return;
    this.#invites.delete(id);
    this.#s.devices = this.#s.devices.filter((d) => d.id !== inv.deviceId || d.pairedAt);
    this.#save();
  }

  rename(id: string, name: unknown) {
    if (this.isLocalPrincipal(id)) {
      const next = H.deviceName(name), self = this.getSelfDeviceRecord();
      this.#s.localName = next; if (self) self.name = next;
      this.#save(); return this.#e.setDeviceDisplayName(this.localNodeId, next);
    }
    const d = this.#find(id);
    if (d) d.name = H.deviceName(name);
    else {
      if (!H.isLegacyEnvId(id)) H.devErr("设备标识无效。");
      if (!this.#e.listEnvs().some((e) => e.id === id && e.kind !== "local")) H.devErr("找不到设备。", 404);
      this.#s.legacyNames = { ...this.#s.legacyNames, [id]: H.deviceName(name) };
    }
    this.#save();
    if (d?.mobile?.platform !== "watchos") this.#e.setDeviceDisplayName(id, d ? d.name : this.#s.legacyNames![id]);
  }

  remove(id: string) {
    const s = this.#s, e = this.#e;
    if (this.isLocalPrincipal(id)) H.devErr("不能移除主脑设备。");
    if (!H.NODE_ID_RE.test(id)) {
      const legacy = H.isLegacyEnvId(id) && ((s.legacyNames && Object.hasOwn(s.legacyNames, id)) || e.listEnvs().some((x) => x.id === id && x.kind !== "local"));
      if (!legacy) H.devErr("设备标识无效。");
    }
    const wasStandby = Boolean(this.#find(id)?.standby);
    const devices = s.devices.filter((d) => d.id !== id).map((d) => (d.companionDeviceId === id ? (({ companionDeviceId: _, ...w }) => w)(d) : d));
    const mobileInvitations = s.mobileInvitations?.filter((i) => i.deviceId !== id && (i.binding || i.companionDeviceId !== id));
    const legacyNames = s.legacyNames && { ...s.legacyNames };
    if (legacyNames) delete legacyNames[id];
    this.#commit({ ...s, devices, failoverFromNodeId: s.failoverFromNodeId === id ? undefined : s.failoverFromNodeId,
      revokedIds: [...new Set([...(s.revokedIds ?? []), id])], mobileInvitations, legacyNames });
    this.#syncs.delete(id);
    for (const [k, inv] of this.#invites) if (inv.deviceId === id) this.#invites.delete(k);
    this.mobilePresence.remove(id);
    if (wasStandby) e.sendStandbyWipe(id, "device_removed");
    e.removeDevice(id);
  }

  recordSsh(record: DeviceSshRecord) {
    if (!H.isValidStoredDeviceSshRecord(record)) H.devErr("SSH 设备连接记录无效。");
    const device = this.#find(record.deviceId);
    if (!device) H.devErr("SSH 设备配对记录不存在。", 404);
    if (device.mobile || device.standby || device.upgradedFromSshConnectionId || device.upgradedFromSshHost) {
      H.devErr("设备角色已变更，无法绑定 SSH。", 409, "standby_ssh_binding_changed");
    }
    this.#patch(record.deviceId, d => ({ ...d, kind: "ssh", ssh: record, clusterManagementRole: "headless-restricted" }));
  }
  setError(id: string, msg: string) { const d = this.#find(id); if (d) { d.error = msg; this.#save(); } }
  #observe(envs: P.EnvNodeDescriptor[]) { if (CS.observeDeviceHeartbeats(this.#s, envs)) this.#save(); }

  // Only Hub-observed activity advances history. Disconnects, polls and lease expiry do not.
  #advanceSeen(d: CS.StoredDevice, at: number | undefined) {
    const now = Date.now();
    if (!at || !Number.isSafeInteger(at) || at <= 0 || at > now) return false;
    if (d.lastSeenAt && Number.isSafeInteger(d.lastSeenAt) && d.lastSeenAt <= now && at <= d.lastSeenAt) return false;
    d.lastSeenAt = at;
    this.#pendingObservations.add(d.id);
    return true;
  }

  #sampleEnvs(envs: readonly P.EnvNodeDescriptor[]) {
    let immediate = false, online = false;
    for (const env of envs) {
      const d = this.#active(env.id);
      if (!d) continue;
      online ||= env.online;
      const first = d.lastSeenAt === undefined;
      if (this.#advanceSeen(d, env.lastSeenAt) && first) immediate = true;
      if (!env.online && this.#pendingObservations.has(d.id)) immediate = true;
    }
    return { immediate, online };
  }

  observeEnvChanges(envs: readonly P.EnvNodeDescriptor[]) {
    if (!this.enabled || this.#observationsStopped) return;
    const { immediate, online } = this.#sampleEnvs(envs);
    const metadata = CS.observeDeviceHeartbeats(this.#s, envs);
    if (metadata || immediate) this.#writeObservations(metadata);
    if (online || this.#pendingObservations.size || this.#pendingMetadata) this.#scheduleObservation();
  }

  #observeMobile(id: string, closing = false) {
    if (!this.enabled || this.#observationsStopped) return;
    const d = this.#active(id);
    if (!d?.mobile) return;
    const presence = this.mobilePresence.view(id);
    const first = d.lastSeenAt === undefined;
    const advanced = this.#advanceSeen(d, presence?.lastSeenAt);
    // Watches have no Env registration. Persist just the validated hardware/OS fields,
    // never the route or the companion's own identity and network addresses.
    const info = presence?.deviceInfo;
    let metadata = false;
    if (d.mobile.platform === "watchos" && d.info && info) {
      const model = info.model?.trim(), release = info.release?.trim();
      if (model && d.info.model !== model) { d.info.model = model; metadata = true; }
      if (release && d.info.release !== release) { d.info.release = release; metadata = true; }
    }
    if (metadata || (first && advanced) || (closing && this.#pendingObservations.has(id))) this.#writeObservations(metadata);
    if (this.#pendingObservations.size || this.#pendingMetadata) this.#scheduleObservation();
  }

  // Env ping/pong updates its descriptor without a change event. Sample only while
  // connected or when a mobile timestamp needs a checkpoint, even with Settings closed.
  #scheduleObservation() {
    if (this.#observationTimer) return;
    this.#observationTimer = setTimeout(() => {
      this.#observationTimer = undefined;
      const { online } = this.#sampleEnvs(this.#e.listEnvs());
      this.#writeObservations();
      if (online || this.#pendingObservations.size || this.#pendingMetadata) this.#scheduleObservation();
    }, OBSERVATION_INTERVAL_MS);
    this.#observationTimer.unref();
  }

  #cancelObservationTimer() {
    clearTimeout(this.#observationTimer);
    this.#observationTimer = undefined;
  }

  flushObservations() {
    if (this.#observationsStopped) return;
    this.#observationsStopped = true;
    this.#cancelObservationTimer();
    if (this.enabled) this.#sampleEnvs(this.#e.listEnvs());
    this.#writeObservations();
  }

  #writeObservations(metadata = false) {
    this.#pendingMetadata ||= metadata;
    if (!this.#pendingObservations.size && !this.#pendingMetadata) return;
    // Timestamp-only changes share the next normal standby snapshot. A heartbeat
    // must not force an entire cluster backup or interrupt a live transport on I/O error.
    try { this.#save(this.#s, this.#pendingMetadata); }
    catch (e) { console.error("设备在线记录保存失败", (e as NodeJS.ErrnoException)?.code ?? "unknown"); }
  }

  #regEnv(d: CS.StoredDevice) {
    if (d.mobile?.platform === "watchos") return;
    if (d.id !== this.#s.localNodeId) this.#e.setDeviceCredential(d.id, d.envToken);
    this.#e.setDeviceDisplayName(d.id, d.name);
  }
  #pendingInvites() { return this.#invites.size + (this.#s.mobileInvitations?.filter((i) => !i.binding).length ?? 0); }
  #expireInvites() { for (const [id, inv] of this.#invites) if (Date.now() >= inv.expiresAt) this.cancelInvitation(id); }
  #expireAllInvites() {
    this.#expireInvites();
    const inv = this.#s.mobileInvitations;
    if (!inv) return;
    const now = Date.now(), keep = inv.filter((i) => liveMobile(i, now));
    if (keep.length !== inv.length) this.#commit({ ...this.#s, mobileInvitations: keep });
  }
  #requireMobile() { if (!this.enabled) H.devErr("设备互联已关闭。", 403, "mobile_interconnection_disabled"); }
  #commit(s: CS.DeviceState) { this.#save(s); this.#s = s; }
  #save(s = this.#s, notifyStandbys = true) {
    writeJsonFileAtomic(this.#file, CS.deviceStateForStorage(s), { mode: 0o600, pretty: true });
    this.#pendingObservations.clear();
    this.#pendingMetadata = false;
    if (notifyStandbys) this.#onWrite?.();
  }
}
