import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ClusterMembershipSelfTokens } from "@kulo/env";
import type * as P from "@kulo/protocol";
import { writeFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { buildUrlsFromIps, isAllowedLegacyHubUrl, NODE_ID_RE } from "./device-helpers.js";
import { MobileConnector, type MobileConnectorOptions } from "./mobile-connector.js";
import { clusterEndpointCandidates, publicHost, standbyEndpoints } from "./public-endpoint-candidates.js";

type HubEp = P.ClusterHubEndpoint;
type PubCfg = P.NodePublicAccessConfig;
const ID_FILE = "fixture-identity.json";
const MOBILE_DIR = "mobile-connect";
const pending = new Map<string, Promise<string>>();
const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
function fail(m: string): never { throw new Error(m); }

export interface StandbyTlsIdentityOptions { hubStateDir?: string; connectorOptions?: Pick<MobileConnectorOptions, "binaryPath"> }
export interface StoredDeviceLite {
  id: string; name: string; envToken: string; clientToken: string; rootDir: string; pairedAt?: number;
  standby?: boolean; standbyPriority?: number; syncToken?: string; standbyPublicKey?: string; identityPublicKey?: string;
  mobileSpkiSHA256?: string; mobileDirectEndpoints?: P.MobileConnectionCandidate[]; publicAccess?: PubCfg;
  listenPort?: number; urls?: string[]; info?: { ips?: string[] };
}

export function resolveClusterTlsIdentityParentDir(dataDir: string, hubId: string) {
  if (typeof hubId !== "string" || !NODE_ID_RE.test(hubId)) fail("集群 TLS 身份的主脑标识无效。");
  const root = resolve(dataDir, "tls-identities"), parent = resolve(root, hubId);
  if (dirname(parent) !== root) fail("集群 TLS 身份目录超出本机身份仓。");
  return parent;
}
const parentDir = resolveClusterTlsIdentityParentDir;
export const resolveClusterTlsIdentityFile = (dataDir: string, hubId: string) => join(parentDir(dataDir, hubId), MOBILE_DIR, ID_FILE);

function checkDirs(dirs: string[], create = false) {
  for (const dir of dirs) {
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstat(dir);
    if (!st) return;
    if (!st.isDirectory()) fail("集群 TLS 身份目录必须是本机普通目录。");
    if (process.platform !== "win32" && (st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  }
}

function vaultFile(parent: string, create = false) {
  const root = dirname(parent), dir = join(parent, MOBILE_DIR);
  checkDirs([root, parent], create);
  if (fs.existsSync(parent) && !fs.readdirSync(root).includes(basename(parent))) fail("集群 TLS 身份目录的大小写与主脑标识不符。");
  checkDirs([dir], create);
  return join(dir, ID_FILE);
}

function hubFile(hubStateDir: string, create = false) {
  const st = lstat(hubStateDir);
  if (st && !st.isDirectory()) fail("主机状态目录必须是普通目录。");
  const dir = join(hubStateDir, MOBILE_DIR);
  checkDirs([dir], create);
  return join(dir, ID_FILE);
}

function readRegular(file: string, priv = false) {
  const st = lstat(file);
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1) fail("集群 TLS 身份资料必须是普通文件。");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const op = fs.fstatSync(fd);
    if (!op.isFile() || op.ino !== st.ino || op.dev !== st.dev || op.nlink !== 1) fail("读取集群 TLS 身份资料时文件已变更。");
    if (priv && process.platform !== "win32" && (op.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function readIdentity(file: string) {
  const bytes = readRegular(file, true);
  if (!bytes) return;
  try {
    const { certificate, privateKey } = JSON.parse(bytes.toString("utf8"));
    if (typeof certificate !== "string" || typeof privateKey !== "string") throw 0;
    const leaf = new X509Certificate(certificate);
    if (!leaf.checkPrivateKey(createPrivateKey(privateKey))) throw 0;
    return { bytes, pin: createHash("sha256").update(leaf.publicKey.export({ type: "spki", format: "der" })).digest("hex") };
  } catch { bytes.fill(0); fail("本机 TLS 身份的证书或私钥无效。"); }
}

export function readTlsIdentitySpki(file: string) { const id = readIdentity(file); id?.bytes.fill(0); return id?.pin; }

function copyIdentity(srcFile: string, dstFn: () => string, pubPin?: string) {
  const src = readIdentity(srcFile);
  if (!src) return;
  try {
    if (pubPin && src.pin !== pubPin) fail("备用主机的本机 TLS 身份与已公布的指纹不符。");
    const file = dstFn(), st = lstat(file);
    if (st && (!st.isFile() || st.nlink !== 1)) fail("集群 TLS 身份目标必须是普通文件。");
    writeFileAtomic(file, src.bytes, { mode: 0o600 });
    return src.pin;
  } finally { src.bytes.fill(0); }
}

function hubOwnsIdentity(hubStateDir: string, hubId: string) {
  if (!lstat(hubFile(hubStateDir))) return false;
  const raw = readRegular(join(hubStateDir, "devices.json"));
  if (!raw) return false;
  try { return JSON.parse(raw.toString("utf8"))?.hubId === hubId; }
  catch { fail("无法核对本机 TLS 身份所属的主脑。"); } finally { raw.fill(0); }
}

export const syncTlsIdentityToVault = (hubStateDir: string, dataDir: string, hubId: string, pubPin?: string) =>
  copyIdentity(hubFile(hubStateDir), () => vaultFile(parentDir(dataDir, hubId), true), pubPin);
export const syncTlsIdentityFromVaultToHub = (dataDir: string, hubId: string, hubStateDir: string, pubPin?: string) =>
  copyIdentity(vaultFile(parentDir(dataDir, hubId)), () => hubFile(hubStateDir, true), pubPin);

export async function ensureStandbyTlsIdentity(dataDir: string, hubId: string, opts: StandbyTlsIdentityOptions = {}): Promise<string> {
  const parent = parentDir(dataDir, hubId), file = vaultFile(parent);
  if (pending.has(file)) return pending.get(file)!;
  const cached = readTlsIdentitySpki(file);
  if (cached) return cached;
  const hubDir = opts.hubStateDir ?? join(dataDir, "hub");
  if (hubOwnsIdentity(hubDir, hubId)) { const inh = syncTlsIdentityToVault(hubDir, dataDir, hubId); if (inh) return inh; }
  vaultFile(parent, true);
  const conn = new MobileConnector({
    stateDir: parent, hubId, upstream: async () => "http://127.0.0.1:1",
    options: { ...opts.connectorOptions, listen: "127.0.0.1:0", systemTailscaleOrigins: [], enableTailscale: false },
  });
  const gen = (async () => {
    try {
      const { spkiSHA256 } = await conn.ensure(), saved = readTlsIdentitySpki(file);
      if (!saved || saved !== spkiSHA256) fail("本机写入的 TLS 身份与连接器公布的指纹不符。");
      return saved;
    } finally { await conn.stop(); }
  })();
  pending.set(file, gen);
  try { return await gen; } finally { pending.delete(file); }
}

export function storedNodeTransport(d: StoredDeviceLite, m?: HubEp): Pick<HubEp, "urls" | "endpoints" | "spkiSHA256"> {
  const node = m?.nodeId === d.id ? m : undefined;
  const legacy = [...new Set([...(node?.urls ?? []), ...(d.urls ?? []), ...(d.listenPort ? buildUrlsFromIps(d.info?.ips ?? [], d.listenPort) : [])].filter(isAllowedLegacyHubUrl))];
  const spkiSHA256 = d.mobileSpkiSHA256 ?? node?.spkiSHA256;
  const saved = node?.spkiSHA256 && node.spkiSHA256 !== spkiSHA256 ? [] : (node?.endpoints ?? []);
  const cur = spkiSHA256 ? standbyEndpoints(d.publicAccess, [], legacy.filter((o) => !saved.some((e) => e.origin === o)), d.mobileDirectEndpoints) : [];
  const prev = saved.filter((e) => !(d.publicAccess && e.route === "public")).map((e) => (e.origin.startsWith("http:") ? { ...e, tlsPinned: false } : e));
  const endpoints = clusterEndpointCandidates([...cur, ...prev]);
  const urls = legacy.filter((o) => !d.publicAccess || !o.startsWith("https:") || endpoints.some((e) => e.origin === o) || !publicHost(new URL(o).hostname)).slice(0, 64);
  return compact({ urls, spkiSHA256, endpoints: endpoints.length ? endpoints : undefined });
}

export const demotedPublicAccess = (c: PubCfg): PubCfg => ({ ...c, allowRelay: c.allowRelay === true });

export function buildClusterHubEndpoint(d: StoredDeviceLite, primaryId: string, prev: HubEp | undefined, fallbackPrio: number): HubEp {
  const pri = d.id === primaryId;
  return compact({
    nodeId: d.id, name: d.name, role: (pri ? "primary" : "standby") as HubEp["role"],
    priority: pri ? 0 : (d.standbyPriority ?? fallbackPrio), ...storedNodeTransport(d, prev), online: pri || (prev?.online ?? false),
    standbyPublicKey: d.standbyPublicKey ?? prev?.standbyPublicKey, identityPublicKey: d.identityPublicKey ?? prev?.identityPublicKey,
  });
}

export function buildDemotedPeerConfig(i: {
  deviceId: string; name: string; hubUrl: string; selfTokens: ClusterMembershipSelfTokens; rootDir: string;
  cluster: P.ClusterTopology; publicAccess?: PubCfg; standbyPublicKey?: string; identityPublicKey?: string;
}): P.DevicePeerConfig {
  const pri = i.cluster.hubs.find((h) => h.nodeId === i.cluster.primaryNodeId);
  return compact({
    version: 1 as const, deviceId: i.deviceId, name: i.name, hubUrl: i.hubUrl, hubId: i.cluster.hubId,
    hubSpkiSHA256: pri?.spkiSHA256, hubEndpoints: pri?.endpoints, publicAccess: i.publicAccess && demotedPublicAccess(i.publicAccess),
    envToken: i.selfTokens.envToken, clientToken: i.selfTokens.clientToken, rootDir: i.rootDir, cluster: i.cluster,
    standby: i.standbyPublicKey ? compact({ enabled: true as const, syncToken: i.selfTokens.syncToken, publicKey: i.standbyPublicKey, identityPublicKey: i.identityPublicKey }) : undefined,
  });
}

export function buildDemotedHubList(existing: readonly HubEp[], activeId: string, activeUrl: string, myId: string, devices: readonly StoredDeviceLite[]): HubEp[] {
  const byId = new Map(existing.map((h) => [h.nodeId, { ...h, urls: h.urls.filter(isAllowedLegacyHubUrl) }]));
  for (const d of devices) if (d.pairedAt && d.standby) byId.set(d.id, buildClusterHubEndpoint(d, activeId, byId.get(d.id), 1));
  const act = byId.get(activeId);
  if (act) Object.assign(act, { role: "primary", priority: 0, online: true, urls: [activeUrl, ...act.urls.filter((u) => u !== activeUrl)].slice(0, 64) });
  else byId.set(activeId, { nodeId: activeId, name: "主机", role: "primary", priority: 0, urls: [activeUrl], online: true });
  const self = byId.get(myId);
  if (self) { self.role = "standby"; self.priority = Math.max(1, self.priority); }
  return [...byId.values()];
}
