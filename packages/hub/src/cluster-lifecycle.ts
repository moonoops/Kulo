import fs from "node:fs";
import { basename, join, resolve } from "node:path";
import * as P from "@kulo/protocol";
import * as E from "@kulo/env";
import { LocalConnectionVault, createStandbyVaultNamespace, systemKeyStore, type ConnectionSecretFields, type ConnectionVaultKeyStore } from "./connection-vault.js";
export { systemKeyStore };
import { assertPrivateVaultDir, writePrivateVaultFile } from "./connection-vault-errors.js";
import { compact } from "./core/validation.js";
import { clearEphemeralDatabases, copyDataKey, HUB_EPHEMERAL_FILES, isProtectedDatabase, registerDataKey } from "./core/protected-sqlite.js";
import { discardKeys, installPromotedDataKey, KEY_RECORD, openDataKeys } from "./data-key.js";
import { StandbyReplicator } from "./cluster-sync.js";
import * as S from "./cluster-sync-extras.js";
import * as T from "./cluster-tls-identity.js";
import { restrictedClusterDevice } from "./device-cluster-state.js";
import { MANAGED_IDENTITY_DIRECTORY_KEY } from "./identity-files.js";
import { HEALTH_FAILOVER_PAUSE_FILE } from "./connectors/apple-health-service.js";
import { AppleHealthStore } from "./connectors/apple-health-store.js";

const DEVS_FILE = "devices.json";
const KULO_DB = "kulo.sqlite";
const STALE_REPLICA = "备用副本已过期，请重新同步后再切换为主机。";
const PRESERVED_LOCAL = new Set([
  ".secure", "voice", "cache", "runtime-token",
  "device-id", "workspace", "extensions", ".kulo-hub.lock", ...E.KULO_RUNTIME_INSTANCE_FILES, ...E.HUB_STATE_LOCK_FILES,
]);

export interface ClusterPaths {
  dataDir: string; hubStateDir: string; peerConfigPath: string; nodeIdentityPath: string;
  clusterMembershipPath: string; clusterTransitionPath: string; standbyDir: string;
  standaloneBackupsDir: string; clusterConflictBackupsDir: string; conflictNoticePath: string;
}

export function resolveClusterPaths(dataDir: string, o: { hubStateDir?: string; peerConfigPath?: string } = {}): ClusterPaths {
  const root = resolve(dataDir), j = (n: string) => join(root, n);
  return {
    dataDir: root, hubStateDir: resolve(o.hubStateDir ?? j("hub")), peerConfigPath: resolve(o.peerConfigPath ?? j("peer.json")),
    nodeIdentityPath: j("node-identity.json"), clusterMembershipPath: j("cluster-membership.json"),
    clusterTransitionPath: j("cluster-transition.json"), standbyDir: j("standby"),
    standaloneBackupsDir: j("standalone-backups"), clusterConflictBackupsDir: j("cluster-conflict-backups"),
    conflictNoticePath: j("cluster-conflict-notice.json"),
  };
}

export const getClusterProtectedPaths = (p: ClusterPaths) => [
  join(p.dataDir, "tls-identities"), p.standbyDir, p.standaloneBackupsDir, p.clusterConflictBackupsDir,
  p.nodeIdentityPath, p.clusterMembershipPath, p.clusterTransitionPath, p.conflictNoticePath, p.peerConfigPath,
];

interface DevicesFileLite {
  version: 1; hubId: string; enabled: boolean; localName?: string; localNodeId?: string; legacyLocalNodeId?: string;
  clusterEpoch?: number; primaryNodeId?: string; preferredPrimaryNodeId?: string; identityPublicKey?: string;
  failoverFromNodeId?: string;
  mobileSpkiSHA256?: string; mobileDirectEndpoints?: P.MobileConnectionCandidate[];
  localPublicAccess?: P.NodePublicAccessConfig; revokedIds?: string[]; devices: T.StoredDeviceLite[]; [k: string]: unknown;
}
interface TransitionLog {
  version: 1; action: "promote"; hubId: string; nodeId: string; targetEpoch: number;
  reason: "failover" | "handover"; stage: "archiving" | "copying" | "vault" | "finalizing";
  startedAt: number; primaryIdentityPublicKey?: string;
}

function fail(msg: string): never { throw new Error(msg); }
const writeJson = S.writeSyncJson;
const readSafe = <V>(f: string) => S.readSafeJson<V>(f) ?? null;
const readDevs = (f: string) => { const p = readSafe<DevicesFileLite>(f); return p?.version === 1 && typeof p.hubId === "string" && Array.isArray(p.devices) ? p : null; };
const hasStandbyGrant = (s: DevicesFileLite | null, id: string) => !!s?.enabled && !s.revokedIds?.includes(id) &&
  s.devices.some(d => d.id === id && d.pairedAt && d.standby === true && !d.mobile && d.kind !== "ssh" && !d.sshStandbyUpgrade);
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

// A former standalone Hub may never have exported its key. Preserve its
// device-bound record for the same lifetime as the corresponding local DB,
// outside the archive and out of the replication tree.
const archivedBinding = (hub: string, dir: string) => join(hub, ".secure", `data-key-${basename(dir)}.json`);
function preserveBinding(hub: string, dir: string) {
  const source = join(hub, KEY_RECORD), st = S.lstat(source);
  if (!st) return;
  assertPrivateVaultDir(join(hub, ".secure"), true);
  if (!st.isFile() || st.nlink !== 1 || st.size >= 2048) fail("本机数据密钥信息异常，无法归档。");
  writePrivateVaultFile(archivedBinding(hub, dir), fs.readFileSync(source));
}

function pruneBackups(parent: string, prefix: string, hub: string, keep = 3) {
  if (!fs.existsSync(parent)) return;
  try {
    const dirs = fs.readdirSync(parent).filter((n) => n.startsWith(prefix))
      .map((n) => ({ n, abs: join(parent, n), m: S.lstat(join(parent, n))?.mtimeMs ?? 0 }))
      .sort((a, b) => b.m - a.m || b.n.localeCompare(a.n));
    for (const s of dirs.slice(keep)) {
      S.rmrf(s.abs);
      if (!S.lstat(s.abs) && S.lstat(join(hub, ".secure"))?.isDirectory()) S.rmf(archivedBinding(hub, s.abs));
    }
  } catch {}
}

function copyTree(srcDir: string, dstDir: string, skip?: Set<string>) {
  if (!fs.existsSync(srcDir)) return;
  S.mkdir700(dstDir);
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.name === ".secure" || skip?.has(e.name)) continue;
    const src = join(srcDir, e.name), dst = join(dstDir, e.name), st = fs.lstatSync(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyTree(src, dst);
    else if (st.isFile()) {
      fs.copyFileSync(src, dst);
      if (process.platform !== "win32") try { fs.chmodSync(dst, 0o600); } catch {}
    }
  }
}

function normalizeIdentityBackups(idDir: string) {
  const dir = join(idDir, ".backups");
  if (!fs.existsSync(dir)) return;
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith(".bak.json")) continue;
      const abs = join(dir, n), p = readSafe<Record<string, unknown>>(abs);
      if (p && typeof p.directoryIdentity === "string" && p.directoryIdentity !== MANAGED_IDENTITY_DIRECTORY_KEY) {
        p.directoryIdentity = MANAGED_IDENTITY_DIRECTORY_KEY; writeJson(abs, p);
      }
    }
  } catch {}
}

export function readConflictBackupNotice(paths: ClusterPaths): P.ClusterConflictBackupNotice | null {
  const p = readSafe<P.ClusterConflictBackupNotice>(paths.conflictNoticePath);
  return p && typeof p.id === "string" && typeof p.createdAt === "number" && typeof p.epoch === "number" ? p : null;
}
export const clearConflictBackupNotice = (paths: ClusterPaths) => S.rmf(paths.conflictNoticePath);

export interface ApplyReplicaPromotionOptions {
  nodeId: string; targetEpoch: number; expectedMinHealthClearEpoch?: number;
  reason: "failover" | "handover"; primaryIdentityPublicKey?: string; keyStore?: ConnectionVaultKeyStore;
}

async function resolveHealthPause(
  paths: ClusterPaths, hubId: string, foreign: boolean, sameHub: boolean,
  repHealth: S.AppleHealthClusterMeta | undefined, o: ApplyReplicaPromotionOptions,
) {
  const reqFloor = o.expectedMinHealthClearEpoch;
  if (reqFloor !== undefined && !S.isNonNegInt(reqFloor)) fail("健康数据清除底线无效。");
  const pauseFile = join(paths.hubStateDir, HEALTH_FAILOVER_PAUSE_FILE);
  const prior = readSafe<{ hubId?: string; unverified?: boolean }>(pauseFile);
  let unknown = prior?.hubId === hubId && prior.unverified === true;
  const store = !foreign && sameHub ? new AppleHealthStore(paths.hubStateDir) : undefined;
  let localMeta: S.AppleHealthClusterMeta | undefined;
  let release: (() => void) | undefined;
  try {
    if (store && fs.existsSync(join(paths.hubStateDir, KEY_RECORD)) && !isProtectedDatabase(join(paths.hubStateDir, "health.sqlite"))) {
      const local = await openDataKeys(paths.hubStateDir, o.keyStore);
      try { release = registerDataKey(paths.hubStateDir, local.data); } finally { discardKeys(local); }
    }
    localMeta = store?.getClusterMeta();
  } catch { unknown = true; } finally {
    try { await store?.close(); } finally { release?.(); }
  }
  let pause = false;
  try {
    const floor = S.advanceHealthClearFloor(
      paths.standbyDir, hubId, localMeta,
      reqFloor === undefined ? undefined : { clearTargetEpoch: reqFloor, clearedAt: 0 },
      unknown && o.reason === "failover" ? { clearTargetEpoch: 0, clearedAt: 0, unverified: true } : undefined,
    );
    unknown ||= floor?.unverified === true;
    if (!unknown) {
      try { S.assertRecordedHealthFloor(floor, repHealth); } catch { pause = true; }
      if (!pause && repHealth) S.advanceHealthClearFloor(paths.standbyDir, hubId, repHealth);
    }
  } catch { unknown = true; }
  pause ||= unknown;
  if (pause && o.reason === "handover") fail("备用副本健康数据清除状态落后于已知底线，无法切换为主机。");
  return { pause, unknown, pauseFile, prior };
}

export async function applyReplicaForPromotion(
  paths: ClusterPaths, o: ApplyReplicaPromotionOptions,
): Promise<{ hubId: string; epoch: number; archivedStandalonePath?: string }> {
  return prepareReplica(paths, o, "apply");
}

async function prepareReplica(paths: ClusterPaths, o: ApplyReplicaPromotionOptions, mode: "check" | "apply") {
  const { dataDir, hubStateDir, standbyDir } = paths;
  const { nodeId, targetEpoch, keyStore } = o;
  const repDir = join(standbyDir, "replica");
  const rep = S.readReplicaState(repDir);
  if (!rep) fail("本地备用同步数据尚未就绪，无法提升为主机。");
  if (!S.isNonNegInt(targetEpoch) || !S.isNonNegInt(rep.epoch) || targetEpoch <= rep.epoch) fail(STALE_REPLICA);
  if (!fs.existsSync(join(repDir, KULO_DB))) fail("备用副本缺少核心数据库，无法提升为主机。");
  const repDevs = readDevs(join(repDir, DEVS_FILE));
  if (!repDevs || repDevs.hubId !== rep.hubId) fail("备用副本缺少有效的集群设备配置。");
  if (!hasStandbyGrant(repDevs, nodeId)) fail(STALE_REPLICA);
  const sender = o.primaryIdentityPublicKey ?? repDevs.identityPublicKey ?? repDevs.devices.find((d) => d.id === rep.primaryNodeId)?.identityPublicKey;
  const nodeKeys = rep.dataKeyEnvelope && await S.ensureLocalClusterKeys({ dataDir, hubStateDir, standbyDir, keyStore });
  const release = nodeKeys && S.registerReplicaKey(repDir, rep, nodeId, nodeKeys, sender);
  try { return await promoteReplica(paths, o, rep, repDevs, mode, nodeKeys); }
  finally { release?.(); }
}

async function promoteReplica(
  paths: ClusterPaths, o: ApplyReplicaPromotionOptions, rep: S.StandbyReplicaState, repDevs: DevicesFileLite,
  mode: "check" | "apply", nodeKeys?: E.ClusterNodeKeyMaterial,
) {
  const { dataDir, hubStateDir, standbyDir, peerConfigPath, clusterMembershipPath, clusterTransitionPath, standaloneBackupsDir } = paths;
  const { nodeId, targetEpoch, reason, keyStore } = o;
  const repDir = join(standbyDir, "replica"), jRep = (...p: string[]) => join(repDir, ...p), jHub = (...p: string[]) => join(hubStateDir, ...p);
  const hubId = rep.hubId;
  S.verifyStagedHealthMeta(repDir, rep.healthMeta);
  for (const db of S.CLUSTER_SYNC_SQLITE_DBS) { const f = jRep(db); if (fs.existsSync(f)) S.verifySqliteQuickCheck(f, "数据库完整性校验失败："); }
  const memCheck = S.verifyReplicaBuiltinMemoryMeta(repDir, rep.builtinMemoryMeta);
  if (!memCheck.ok && reason === "handover") fail(`备用副本内置记忆状态未同步完成（${memCheck.reason}），请等待同步完成后重试。`);

  const savedMem = E.readClusterMembership(clusterMembershipPath);
  const existMem = savedMem?.hubId === hubId && savedMem.nodeId === nodeId ? savedMem : undefined;
  const hubDevs = readDevs(jHub(DEVS_FILE));
  const knownEpoch = Math.max(existMem?.epoch ?? 0, hubDevs?.hubId === hubId ? hubDevs.clusterEpoch ?? 0 : 0);
  // A higher target cannot legitimize an old replica. Only a matching interrupted transition may resume copying.
  const log = targetEpoch === knownEpoch ? readSafe<TransitionLog>(clusterTransitionPath) : null;
  const applied = targetEpoch === knownEpoch && hubDevs?.hubId === hubId &&
    hubDevs.primaryNodeId === nodeId && hubDevs.clusterEpoch === targetEpoch;
  const resuming = applied && log?.version === 1 && log.action === "promote" && log.stage === "finalizing" &&
    log.nodeId === nodeId && log.hubId === hubId && log.targetEpoch === targetEpoch && log.reason === reason;
  const completed = applied && existMem?.myRole === "primary" && existMem.epoch === targetEpoch &&
    fs.existsSync(jHub(KULO_DB)) && !fs.existsSync(peerConfigPath);
  if (targetEpoch < knownEpoch || (rep.epoch < knownEpoch && !completed && !resuming)) fail(STALE_REPLICA);
  const existHubs = new Map((existMem?.hubs ?? []).map((h) => [h.nodeId, h]));
  const repSelf = repDevs.devices.find((d) => d.id === nodeId && d.pairedAt);
  const peer = repSelf?.publicAccess ? null : E.readPeerConfig(peerConfigPath);
  const localAccess = repSelf?.publicAccess ?? (peer?.deviceId === nodeId && (peer.hubId ?? peer.cluster?.hubId) === hubId ? peer.publicAccess : undefined);
  const keys = nodeKeys ?? await S.ensureLocalClusterKeys({ dataDir, hubStateDir, standbyDir, keyStore });
  const stage = (s: TransitionLog["stage"]) => writeJson(clusterTransitionPath, compact({
    version: 1 as const, action: "promote" as const, hubId, nodeId, targetEpoch, reason, stage: s, startedAt: Date.now(), primaryIdentityPublicKey: o.primaryIdentityPublicKey,
  }));

  const foreign = Boolean((hubDevs && hubDevs.hubId !== hubId) || (!hubDevs && fs.existsSync(jHub(KULO_DB))));
  const hp = await resolveHealthPause(paths, hubId, foreign, hubDevs?.hubId === hubId, rep.healthMeta, o);
  if (mode === "check") return { hubId, epoch: rep.epoch };
  const preserveHealthPause = () => {
    if (hp.pause) writeJson(hp.pauseFile, compact({ reason: "failover_health_clear_floor_unverified", hubId, unverified: hp.unknown ? true : undefined }));
  };
  if (completed) {
    preserveHealthPause();
    return { hubId, epoch: targetEpoch };
  }

  stage("archiving");
  S.mkdir700(hubStateDir);
  let archivedStandalonePath: string | undefined;
  if (foreign) {
    clearEphemeralDatabases(hubStateDir);
    const dir = join(standaloneBackupsDir, `hub-${stamp()}`);
    S.mkdir700(dir);
    preserveBinding(hubStateDir, dir);
    for (const e of fs.readdirSync(hubStateDir)) {
      if (PRESERVED_LOCAL.has(e) || (e === HEALTH_FAILOVER_PAUSE_FILE && hp.prior?.hubId === hubId)) continue;
      fs.renameSync(jHub(e), join(dir, e));
    }
    archivedStandalonePath = dir; pruneBackups(standaloneBackupsDir, "hub-", hubStateDir);
  }

  stage("copying");
  const pubPin = repSelf?.mobileSpkiSHA256 ?? existHubs.get(nodeId)?.spkiSHA256;
  const restoredPin = T.syncTlsIdentityFromVaultToHub(dataDir, hubId, hubStateDir, pubPin)
    ?? (hubDevs?.hubId === hubId ? T.syncTlsIdentityToVault(hubStateDir, dataDir, hubId, pubPin) : undefined);
  if (pubPin && !restoredPin) fail("找不到备用主机已公布的 TLS 身份，无法升为主机。");
  preserveHealthPause();
  // Forced promotion has no acknowledgement of the former primary's last
  // revocation. Even a consistent local database pair can predate a forget.
  // Persist the fence before copying any resumable state. A coordinated
  // handover already flushed the primary behind its write barrier.
  if (reason === "failover") writeJson(jHub(S.FAILOVER_TRUST_GUARD_FILE), { reason, promotedAt: Date.now() });
  const memPause = jHub(S.BUILTIN_MEMORY_FAILOVER_PAUSE_FILE);
  if (reason === "failover" || !memCheck.ok) writeJson(memPause, { reason: memCheck.reason ?? "memory_consent_unverified", hubId });
  S.clearStalePromotionFiles(hubStateDir);
  S.rmf(jHub("health.sqlite-journal"));
  for (const d of ["identity", "skills", "connection-runtime"]) S.rmrf(jHub(d));
  copyTree(repDir, hubStateDir, new Set([
    "replica-state.json", "connection-vault.json", "vault-envelope.enc", ".connection-vault.lock",
    "health.sqlite-journal", HEALTH_FAILOVER_PAUSE_FILE, S.BUILTIN_MEMORY_FAILOVER_PAUSE_FILE, S.FAILOVER_TRUST_GUARD_FILE,
    DEVS_FILE, "uploads", "mobile-connect", "tls-identities",
    ...HUB_EPHEMERAL_FILES, ...S.CLUSTER_SYNC_SQLITE_WAL_SHM, ...(hp.pause ? ["health.sqlite"] : []),
  ]));
  if (!hp.pause) S.rmf(hp.pauseFile);
  if (reason === "handover" && memCheck.ok) S.rmf(memPause);
  normalizeIdentityBackups(jHub("identity"));
  S.enforceConnectionRuntimePermissions(hubStateDir);
  copyTree(jRep("uploads"), jHub("uploads"));

  stage("vault");
  const envPath = jRep("vault-envelope.enc");
  let entries: Array<{ ref: string; fields: ConnectionSecretFields }> | null = null;
  if (fs.existsSync(envPath)) {
    const envelope = readSafe<E.ClusterEncryptedEnvelope>(envPath);
    if (!envelope) fail("待解密的备用凭据信封损坏。");
    const senderPub = o.primaryIdentityPublicKey ?? repDevs.identityPublicKey ?? repDevs.devices.find((d) => d.id === rep.primaryNodeId)?.identityPublicKey;
    if (!senderPub) fail("缺少原主机签名公钥，无法验证待解密凭据信封。");
    const pt = E.verifyAndDecryptClusterEnvelope({
      envelope, expectedHubId: hubId, expectedMinEpoch: rep.epoch, expectedTargetNodeId: nodeId,
      expectedResourceId: "vault", expectedSenderIdentityPublicKey: senderPub, recipientX25519PrivateDerB64: keys.x25519PrivateDerB64,
    });
    try {
      const p = JSON.parse(pt.toString("utf8")) as S.ClusterSyncVaultPayload;
      if (p.version !== 1 || !Array.isArray(p.entries)) fail("凭据信封载荷格式无效。");
      entries = p.entries;
    } finally { pt.fill(0); }
  } else if (fs.existsSync(jRep("connection-vault.json"))) {
    entries = await new LocalConnectionVault({ stateDir: repDir, helperStateDir: hubStateDir, namespaceOverride: createStandbyVaultNamespace(dataDir), keyStore }).entries();
  }
  if (entries !== null) await new LocalConnectionVault({ stateDir: hubStateDir, keyStore }).replaceAllEntries(entries);
  const dataKey = copyDataKey(repDir);
  if (dataKey) {
    try { await installPromotedDataKey(hubStateDir, dataKey, keyStore); }
    finally { dataKey.fill(0); }
  }

  stage("finalizing");
  const { mobileSpkiSHA256: hostPin, mobileDirectEndpoints: hostEps, localPublicAccess: hostAcc, ...repFields } = repDevs;
  const hostId = repDevs.localNodeId ?? rep.primaryNodeId;
  // Only an emergency takeover arms a return. Carry the original destination
  // across cascading failures, but never undo an intentional host change.
  const returnTo = repDevs.failoverFromNodeId ?? rep.primaryNodeId;
  const nextDevs: DevicesFileLite = {
    ...repFields, enabled: true, localNodeId: nodeId, primaryNodeId: nodeId,
    failoverFromNodeId: reason === "failover" && returnTo !== nodeId ? returnTo : undefined,
    clusterEpoch: targetEpoch, identityPublicKey: keys.ed25519PublicKey, ...(localAccess && { localPublicAccess: localAccess }),
    devices: repDevs.devices.map((d) => {
      const pin = d.mobileSpkiSHA256 ?? (d.id === hostId ? hostPin : undefined) ?? existHubs.get(d.id)?.spkiSHA256;
      const rec: T.StoredDeviceLite = {
        ...d, ...(pin !== undefined && { mobileSpkiSHA256: pin }),
        ...(d.id === hostId && pin && pin === hostPin && !d.mobileDirectEndpoints && hostEps && { mobileDirectEndpoints: hostEps }),
      };
      if (d.id === nodeId) {
        return { ...rec, ...(restoredPin && { mobileSpkiSHA256: restoredPin }), ...(localAccess && { publicAccess: localAccess }), standby: true, standbyPublicKey: keys.x25519PublicKey, identityPublicKey: keys.ed25519PublicKey };
      }
      return d.id === hostId && (d.publicAccess ?? hostAcc) ? { ...rec, publicAccess: T.demotedPublicAccess((d.publicAccess ?? hostAcc)!) } : rec;
    }),
  };
  const selfRec = nextDevs.devices.find((d) => d.id === nodeId);
  if (selfRec?.name) nextDevs.localName = selfRec.name;
  writeJson(jHub(DEVS_FILE), nextDevs);

  let prio = 1;
  const hubs = nextDevs.devices.filter((d) => d.pairedAt && d.standby)
    .map((d) => T.buildClusterHubEndpoint(d, nodeId, existHubs.get(d.id), d.id === nodeId ? 0 : prio++));
  E.saveClusterMembership(clusterMembershipPath, compact({
    version: 1 as const, hubId, nodeId, myRole: "primary" as const, epoch: targetEpoch, primaryNodeId: nodeId,
    preferredPrimaryNodeId: nextDevs.preferredPrimaryNodeId ?? nodeId,
    selfTokens: selfRec?.syncToken ? { envToken: selfRec.envToken, clientToken: selfRec.clientToken, syncToken: selfRec.syncToken } : existMem?.selfTokens,
    hubs, updatedAt: Date.now(),
  }) as E.ClusterMembership);
  E.removePeerConfig(peerConfigPath); S.rmf(clusterTransitionPath);
  return compact({ hubId, epoch: targetEpoch, archivedStandalonePath });
}

export async function recoverInterruptedClusterTransition(paths: ClusterPaths, o: { keyStore?: ConnectionVaultKeyStore } = {}): Promise<{ recovered: boolean }> {
  const log = readSafe<TransitionLog>(paths.clusterTransitionPath);
  if (!log || log.version !== 1 || log.action !== "promote") return { recovered: false };
  const devs = readDevs(join(paths.hubStateDir, DEVS_FILE));
  if (!fs.existsSync(paths.peerConfigPath) && devs?.hubId === log.hubId && devs?.primaryNodeId === log.nodeId && (devs?.clusterEpoch ?? 0) >= log.targetEpoch) {
    S.rmf(paths.clusterTransitionPath); return { recovered: true };
  }
  await applyReplicaForPromotion(paths, { nodeId: log.nodeId, targetEpoch: log.targetEpoch, reason: log.reason, primaryIdentityPublicKey: log.primaryIdentityPublicKey, keyStore: o.keyStore });
  return { recovered: true };
}

export async function probeRemoteClusterNode(
  url: string, nodeId: string, secret: string, signal: AbortSignal, target: Pick<P.ClusterHubEndpoint, "nodeId" | "spkiSHA256">,
): Promise<P.ClusterNodeStatus | null> {
  const get = (pq: string) => S.fetchClusterNode(`${url}${pq}`, {
    method: "GET", headers: { [E.CLUSTER_AUTH_HEADER]: E.createClusterAuthHeader({ secret, nodeId, method: "GET", pathWithQuery: pq }).header }, signal,
  }, target.spkiSHA256, target.nodeId);
  let res = await get("/api/cluster/node/status");
  if (res.status === 404) { await res.body?.cancel(); res = await get("/_kulo/cluster/status"); }
  if (!res.ok) { await res.body?.cancel(); return null; }
  const b = (await res.json()) as Partial<P.ClusterNodeStatus> | null;
  if (!b || typeof b.hubId !== "string" || b.nodeId !== target.nodeId ||
      (b.role === "primary" && b.primaryNodeId !== undefined && b.primaryNodeId !== b.nodeId) ||
      (b.role !== "primary" && b.role !== "standby" && b.role !== "peer") || typeof b.epoch !== "number") return null;
  return b as P.ClusterNodeStatus;
}

type FenceTarget = Pick<P.ClusterHubEndpoint, "nodeId" | "urls" | "endpoints" | "spkiSHA256">;

async function findHigherPrimary(hubs: readonly FenceTarget[], hubId: string, myId: string, token: string, localAuth: P.AuthorityTuple, timeoutMs: number) {
  const targets = new Map<string, FenceTarget[]>();
  for (const h of hubs) {
    if (h.nodeId === myId) continue;
    for (const o of S.clusterNodeUrls(h)) {
      const list = targets.get(o) ?? [];
      if (!list.some((e) => e.nodeId === h.nodeId)) list.push(h);
      targets.set(o, list);
    }
  }
  if (!targets.size) return null;
  try {
    return await E.probeUrlsHappyEyeballs([...targets.keys()], (origin, signal) => {
      const list = targets.get(origin)!, pinned = origin.startsWith("https://") ? list.filter((h) => h.spkiSHA256 !== undefined) : [];
      return Promise.any((pinned.length ? pinned : list).map(async (hub) => {
        const s = await probeRemoteClusterNode(origin, myId, token, signal, hub);
        if (!s || s.hubId !== hubId || s.role !== "primary" || !s.active) fail("not_active_primary");
        if (!P.isAuthorityHigher({ epoch: s.epoch, isPreferredPrimary: s.isPreferredPrimary, nodeId: s.nodeId }, localAuth)) fail("not_higher_authority");
        return s;
      }));
    }, { timeoutMs, staggerMs: 120 });
  } catch { return null; }
}

export function archiveDivergedHubForConflict(paths: ClusterPaths, o: { remoteEpoch: number; remotePrimaryNodeId: string; remotePrimaryName?: string }) {
  if (!fs.existsSync(join(paths.hubStateDir, KULO_DB))) return;
  const dir = join(paths.clusterConflictBackupsDir, `conflict-${stamp()}`);
  S.mkdir700(dir);
  preserveBinding(paths.hubStateDir, dir);
  for (const n of S.CLUSTER_CONFLICT_CORE_FILES) {
    const src = join(paths.hubStateDir, n), st = S.lstat(src);
    if (st?.isFile() && !st.isSymbolicLink()) try { fs.copyFileSync(src, join(dir, n)); } catch {}
  }
  pruneBackups(paths.clusterConflictBackupsDir, "conflict-", paths.hubStateDir);
  writeJson(paths.conflictNoticePath, { id: basename(dir), createdAt: Date.now(), epoch: o.remoteEpoch });
  return dir;
}

export type PreStartFenceResult =
  | { action: "start_hub" }
  | { action: "start_peer"; peerConfig: P.DevicePeerConfig; activePrimaryUrl: string; conflictBackupPath?: string };

export async function runPreStartFence(paths: ClusterPaths, o: { defaultRootDir: string; probeTimeoutMs?: number } = { defaultRootDir: process.cwd() }): Promise<PreStartFenceResult> {
  const { dataDir, hubStateDir, standbyDir, nodeIdentityPath, peerConfigPath, clusterMembershipPath } = paths;
  const mem = E.readClusterMembership(clusterMembershipPath), locDevs = readDevs(join(hubStateDir, DEVS_FILE));
  const hubDevs = !mem || locDevs?.hubId === mem.hubId ? locDevs : null;
  if (!mem && !(hubDevs?.localNodeId && hubDevs.devices.some((d) => d.pairedAt && d.standby && d.id !== hubDevs.localNodeId))) return { action: "start_hub" };
  const hubId = mem?.hubId ?? hubDevs?.hubId, myId = mem?.nodeId ?? hubDevs?.localNodeId ?? E.readOrCreateNodeIdentity(nodeIdentityPath);
  const self = hubDevs?.devices.find((d) => d.id === myId && d.pairedAt);
  const tokens = mem?.selfTokens ?? (self?.syncToken ? { envToken: self.envToken, clientToken: self.clientToken, syncToken: self.syncToken } : undefined);
  if (!hubId || !myId || !tokens) return { action: "start_hub" };

  const localEpoch = Math.max(mem?.epoch ?? 1, hubDevs?.clusterEpoch ?? 1);
  const localPrimary = hubDevs?.primaryNodeId ?? mem?.primaryNodeId ?? myId;
  const prefPrimary = mem?.preferredPrimaryNodeId ?? hubDevs?.preferredPrimaryNodeId ?? myId;
  const memHubs = new Map((mem?.hubs ?? []).map((h) => [h.nodeId, h])), cands = new Map<string, FenceTarget>(memHubs);
  for (const d of hubDevs?.devices ?? []) if (d.id !== myId && d.pairedAt && d.standby) cands.set(d.id, { nodeId: d.id, ...T.storedNodeTransport(d, memHubs.get(d.id)) });
  const probed = await findHigherPrimary([...cands.values()], hubId, myId, tokens.clientToken, { epoch: localEpoch, isPreferredPrimary: localPrimary === prefPrimary, nodeId: localPrimary }, o.probeTimeoutMs ?? 3_000);
  if (!probed) return { action: "start_hub" };

  const { value: remote, url: activePrimaryUrl } = probed, activeId = remote.primaryNodeId ?? remote.nodeId;
  const rep = S.readReplicaState(join(standbyDir, "replica"));
  const conflictBackupPath = fs.existsSync(join(hubStateDir, KULO_DB)) &&
    (!rep || S.readSyncMeta(hubStateDir).generation > rep.generation || localEpoch === remote.epoch)
    ? archiveDivergedHubForConflict(paths, { remoteEpoch: remote.epoch, remotePrimaryNodeId: activeId }) : undefined;

  const cluster: P.ClusterTopology = {
    version: 1, hubId, epoch: remote.epoch, primaryNodeId: activeId,
    preferredPrimaryNodeId: remote.preferredPrimaryNodeId ?? prefPrimary, updatedAt: Date.now(),
    hubs: T.buildDemotedHubList(mem?.hubs ?? [], activeId, activePrimaryUrl, myId, hubDevs?.devices ?? []),
  };
  if (hubDevs?.hubId === hubId) T.syncTlsIdentityToVault(hubStateDir, dataDir, hubId);
  const peerConfig = T.buildDemotedPeerConfig({
    deviceId: myId, name: hubDevs?.localName ?? self?.name ?? "主脑", hubUrl: activePrimaryUrl,
    selfTokens: tokens, rootDir: self?.rootDir || o.defaultRootDir, cluster,
    publicAccess: self?.publicAccess ?? hubDevs?.localPublicAccess,
    standbyPublicKey: self?.standbyPublicKey ?? mem?.hubs.find((h) => h.nodeId === myId)?.standbyPublicKey ?? "",
    identityPublicKey: self?.identityPublicKey ?? hubDevs?.identityPublicKey,
  });
  E.savePeerConfig(peerConfig, peerConfigPath);
  E.saveClusterMembership(clusterMembershipPath, {
    version: 1, hubId, nodeId: myId, myRole: "standby", epoch: remote.epoch,
    primaryNodeId: activeId, preferredPrimaryNodeId: cluster.preferredPrimaryNodeId, selfTokens: tokens, hubs: cluster.hubs, updatedAt: Date.now(),
  });
  return compact({ action: "start_peer" as const, peerConfig, activePrimaryUrl, conflictBackupPath });
}

export interface ClusterFenceMonitorOptions {
  getHubId: () => string; getLocalNodeId: () => string; getLocalEpoch: () => number;
  getLocalPrimaryNodeId: () => string; getPreferredPrimaryNodeId: () => string;
  getSelfClientToken: () => string | undefined; getRemoteClusterHubs: () => P.ClusterHubEndpoint[];
  onHigherAuthorityDetected: (input: { activePrimaryUrl: string; status: P.ClusterNodeStatus }) => Promise<void> | void;
  onPrimaryCheck?: () => Promise<void>;
  intervalMs?: number;
}

export class ClusterFenceMonitor {
  readonly #o: ClusterFenceMonitorOptions;
  #t: ReturnType<typeof setInterval> | null = null;
  #busy = false; #hit = false; #closed = false; #paused = false; #gen = 0;

  constructor(opts: ClusterFenceMonitorOptions) { this.#o = opts; }
  start() { if (!this.#closed && !this.#t) { this.#paused = false; this.#t = setInterval(() => { void this.checkNow(); }, this.#o.intervalMs ?? 15_000); this.#t.unref?.(); } }
  pause() { this.#paused = true; this.#gen++; if (this.#t) { clearInterval(this.#t); this.#t = null; } }
  stop() { this.#closed = true; this.pause(); }

  async checkNow() {
    if (this.#closed || this.#paused || this.#busy || this.#hit) return;
    const o = this.#o, myId = o.getLocalNodeId(), tok = o.getSelfClientToken();
    if (!tok || myId === "local") return;
    this.#busy = true;
    const gen = this.#gen;
    try {
      const pId = o.getLocalPrimaryNodeId();
      const found = await findHigherPrimary(o.getRemoteClusterHubs(), o.getHubId(), myId, tok, { epoch: o.getLocalEpoch(), isPreferredPrimary: pId === o.getPreferredPrimaryNodeId(), nodeId: pId }, 2_500);
      if (gen !== this.#gen || this.#hit) return;
      if (found) { this.#hit = true; await o.onHigherAuthorityDetected({ activePrimaryUrl: found.url, status: found.value }); }
      else await o.onPrimaryCheck?.();
    } catch { this.#hit = false; } finally { this.#busy = false; }
  }
}

export interface CreateStandbyHostBridgeOptions { paths: ClusterPaths; keyStore?: ConnectionVaultKeyStore; pollIntervalMs?: number }

export function createStandbyHostBridge(o: CreateStandbyHostBridgeOptions): E.StandbyHostBridge {
  const { paths } = o, { dataDir, hubStateDir, standbyDir } = paths, repDir = join(standbyDir, "replica");
  let keys: E.ClusterNodeKeyMaterial | null = null, rep: StandbyReplicator | null = null;
  let cfg: Parameters<E.StandbyHostBridge["configureStandby"]>[0] | null = null;
  const ensureKeys = async () => (keys ??= await S.ensureLocalClusterKeys({ dataDir, hubStateDir, standbyDir, keyStore: o.keyStore }));
  const repDevs = () => readDevs(join(repDir, DEVS_FILE));
  const activeDev = (id: string, sb = false) => { const d = repDevs(); return d && !d.revokedIds?.includes(id) ? d.devices.find((x) => x.id === id && x.pairedAt && (!sb || x.standby)) : undefined; };
  const canPromote = () => {
    const s = S.readReplicaState(repDir);
    if (!s || !fs.existsSync(join(repDir, KULO_DB))) return false;
    if (!cfg) return true;
    const devices = repDevs();
    return s.hubId === cfg.hubId && s.primaryNodeId === cfg.primaryNodeId && s.epoch === cfg.epoch &&
      devices?.hubId === s.hubId && hasStandbyGrant(devices, cfg.nodeId);
  };

  return {
    ensureStandbyMobileIdentity: (hubId) => T.ensureStandbyTlsIdentity(dataDir, hubId, { hubStateDir }),
    getStandbyPublicKey: () => keys?.x25519PublicKey,
    getIdentityPublicKey: () => keys?.ed25519PublicKey,
    async ensureSyncKeys() { const k = await ensureKeys(); return { standbyPublicKey: k.x25519PublicKey, identityPublicKey: k.ed25519PublicKey }; },
    configureStandby(i) {
      const restart = !rep || !cfg || cfg.hubId !== i.hubId || cfg.nodeId !== i.nodeId || cfg.syncToken !== i.syncToken;
      cfg = { ...i };
      if (!restart) { void rep?.triggerSync(); return; }
      void rep?.stop();
      rep = new StandbyReplicator({
        dataDir, hubStateDir, standbyDir, hubId: i.hubId, nodeId: i.nodeId, syncToken: i.syncToken,
        getPrimaryUrl: () => cfg?.primaryUrl ?? i.primaryUrl, getPrimaryNodeId: () => cfg?.primaryNodeId ?? i.primaryNodeId,
        getPrimarySpkiSHA256: () => cfg?.primarySpkiSHA256, getPrimaryIdentityPublicKey: () => cfg?.primaryIdentityPublicKey,
        getClusterEpoch: () => cfg?.epoch ?? i.epoch, getNodeKeys: ensureKeys, keyStore: o.keyStore,
        onStatusChange: (s) => cfg?.onStatus(s), onRevoked: () => cfg?.onRevoked(), pollIntervalMs: o.pollIntervalMs,
      });
      rep.start();
    },
    notifySyncAvailable(_n: P.ClusterSyncAvailableNotification) { void rep?.triggerSync(); },
    async syncForHandover(i) {
      if (cfg) {
        const same = cfg.primaryNodeId === i.primaryNodeId;
        cfg = {
          ...cfg, primaryUrl: i.primaryUrl, primaryNodeId: i.primaryNodeId, epoch: i.epoch, syncToken: i.syncToken,
          primarySpkiSHA256: i.primarySpkiSHA256 ?? (same ? cfg.primarySpkiSHA256 : undefined),
          primaryIdentityPublicKey: i.primaryIdentityPublicKey ?? (same ? cfg.primaryIdentityPublicKey : undefined),
        };
      }
      if (!rep) fail("备用主机同步器未初始化。");
      const final = await rep.syncForHandover(i.targetGeneration);
      if (!cfg || final.hubId !== cfg.hubId || final.primaryNodeId !== i.primaryNodeId || final.epoch !== i.epoch || !canPromote()) fail(STALE_REPLICA);
      // Check local clear floors, key availability and database integrity
      // before the serving host makes its demotion durable.
      await prepareReplica(paths, {
        nodeId: cfg.nodeId, targetEpoch: i.epoch + 1, reason: "handover",
        primaryIdentityPublicKey: cfg.primaryIdentityPublicKey, keyStore: o.keyStore,
      }, "check");
    },
    getSyncStatus(): P.ClusterSyncStatus {
      if (rep) return rep.status;
      const s = S.readReplicaState(repDir);
      return s ? compact({ state: (s.pendingVaultEnvelope ? "error" : "synced") as P.ClusterSyncStatus["state"], syncedGeneration: s.generation, syncedAt: s.syncedAt, vaultPending: s.pendingVaultEnvelope ? true : undefined }) : { state: "pending", syncedGeneration: 0 };
    },
    canPromote,
    canManageStandby(id) {
      // A valid transport credential can probe status without being allowed to choose a new primary.
      const state = repDevs();
      if (!state?.enabled || (cfg && cfg.hubId !== state.hubId) || state.revokedIds?.includes(id)) return false;
      const d = state.devices.find(x => x.id === id && x.pairedAt);
      return !!d && d.kind === "reverse-ws" && !d.mobile && !restrictedClusterDevice(d);
    },
    resolveClusterClientSecret: (id) => activeDev(id)?.clientToken,
    resolveClusterSyncSecret: (id) => activeDev(id, true)?.syncToken,
    isRevokedDevice: (id) => Boolean(repDevs()?.revokedIds?.includes(id)),
    async preparePromotion(i) {
      if (!canPromote()) fail(STALE_REPLICA);
      if (rep) {
        await rep.stop(); rep = null;
        if (!canPromote()) fail(STALE_REPLICA);
      }
      await applyReplicaForPromotion(paths, { nodeId: cfg?.nodeId ?? E.readOrCreateNodeIdentity(paths.nodeIdentityPath), targetEpoch: i.targetEpoch, reason: i.reason, primaryIdentityPublicKey: cfg?.primaryIdentityPublicKey, keyStore: o.keyStore });
    },
    readConflictNotice: () => readConflictBackupNotice(paths),
    clearConflictNotice: () => clearConflictBackupNotice(paths),
    async wipeStandby() { if (rep) { await rep.wipeStandby(); rep = null; } else S.rmrf(standbyDir); },
    async close() { if (rep) { await rep.stop(); rep = null; } },
  };
}
