import { createHash, createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ClusterMembershipSelfTokens } from "@kulo/env";
import type { ClusterHubEndpoint, ClusterTopology, DevicePeerConfig, MobileConnectionCandidate, NodePublicAccessConfig } from "@kulo/protocol";
import { buildUrlsFromIps, isAllowedLegacyHubUrl, NODE_ID_RE } from "./device-helpers.js";
import { MobileConnector, type MobileConnectorOptions } from "./mobile-connector.js";
import { clusterEndpointCandidates, publicHost, standbyEndpoints } from "./public-endpoint-candidates.js";

const identityName = "fixture-identity.json";
const mobileDirectory = "mobile-connect";
const pendingIdentities = new Map<string, Promise<string>>();

export function resolveClusterTlsIdentityParentDir(dataDir: string, hubId: string): string {
  if (typeof hubId !== "string" || !NODE_ID_RE.test(hubId)) throw new Error("集群 TLS 身份的主脑标识无效。");
  const root = path.resolve(dataDir, "tls-identities");
  const parent = path.resolve(root, hubId);
  if (path.dirname(parent) !== root) throw new Error("集群 TLS 身份目录超出本机身份仓。");
  return parent;
}

export function resolveClusterTlsIdentityFile(dataDir: string, hubId: string): string {
  return path.join(resolveClusterTlsIdentityParentDir(dataDir, hubId), mobileDirectory, identityName);
}

function checkIdentityDirs(dirs: string[], create = false): void {
  for (const dir of dirs) {
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isDirectory()) throw new Error("集群 TLS 身份目录必须是本机普通目录。");
    if (process.platform !== "win32" && (entry.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  }
}

function vaultIdentityFile(parent: string, create = false): string {
  const root = path.dirname(parent);
  const directory = path.join(parent, mobileDirectory);
  checkIdentityDirs([root, parent], create);
  // A protocol ID is case-sensitive even on default macOS and Windows volumes.
  if (fs.existsSync(parent) && !fs.readdirSync(root).includes(path.basename(parent))) {
    throw new Error("集群 TLS 身份目录的大小写与主脑标识不符。");
  }
  checkIdentityDirs([directory], create);
  return path.join(directory, identityName);
}

function hubIdentityFile(hubStateDir: string, create = false): string {
  const root = fs.lstatSync(hubStateDir, { throwIfNoEntry: false });
  if (root && !root.isDirectory()) throw new Error("主机状态目录必须是普通目录。");
  const directory = path.join(hubStateDir, mobileDirectory);
  checkIdentityDirs([directory], create);
  return path.join(directory, identityName);
}

function readRegularFile(file: string, privateMode = false): Buffer | undefined {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1) throw new Error("集群 TLS 身份资料必须是普通文件。");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || opened.nlink !== 1) {
      throw new Error("读取集群 TLS 身份资料时文件已变更。");
    }
    if (privateMode && process.platform !== "win32" && (opened.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readIdentity(file: string): { bytes: Buffer; pin: string } | undefined {
  const bytes = readRegularFile(file, true);
  if (!bytes) return;
  try {
    // The connector stores a PEM pair. The advertised pin hashes the leaf SubjectPublicKeyInfo.
    const { certificate, privateKey } = JSON.parse(bytes.toString("utf8"));
    if (typeof certificate !== "string" || typeof privateKey !== "string") throw new Error();
    const leaf = new X509Certificate(certificate);
    if (!leaf.checkPrivateKey(createPrivateKey(privateKey))) throw new Error();
    const spki = leaf.publicKey.export({ type: "spki", format: "der" });
    return { bytes, pin: createHash("sha256").update(spki).digest("hex") };
  } catch {
    bytes.fill(0);
    throw new Error("本机 TLS 身份的证书或私钥无效。");
  }
}

export function readTlsIdentitySpki(identityFile: string): string | undefined {
  const identity = readIdentity(identityFile);
  identity?.bytes.fill(0);
  return identity?.pin;
}

function copyIdentity(sourceFile: string, destination: () => string, publishedPin?: string): string | undefined {
  const source = readIdentity(sourceFile);
  if (!source) return;
  try {
    if (publishedPin && source.pin !== publishedPin) throw new Error("备用主机的本机 TLS 身份与已公布的指纹不符。");
    const file = destination();
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("集群 TLS 身份目标必须是普通文件。");
    const temp = path.join(path.dirname(file), `.identity-${randomBytes(12).toString("hex")}.tmp`);
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      try {
        if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, source.bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return source.pin;
  } finally {
    source.bytes.fill(0);
  }
}

function localHubOwnsIdentity(hubStateDir: string, hubId: string): boolean {
  if (!fs.lstatSync(hubIdentityFile(hubStateDir), { throwIfNoEntry: false })) return false;
  const devices = readRegularFile(path.join(hubStateDir, "devices.json"));
  if (!devices) return false;
  try {
    return JSON.parse(devices.toString("utf8"))?.hubId === hubId;
  } catch {
    throw new Error("无法核对本机 TLS 身份所属的主脑。");
  } finally {
    devices.fill(0);
  }
}

export function syncTlsIdentityToVault(hubStateDir: string, dataDir: string, hubId: string, publishedPin?: string): string | undefined {
  const parent = resolveClusterTlsIdentityParentDir(dataDir, hubId);
  return copyIdentity(hubIdentityFile(hubStateDir), () => vaultIdentityFile(parent, true), publishedPin);
}

export function syncTlsIdentityFromVaultToHub(dataDir: string, hubId: string, hubStateDir: string, publishedPin?: string): string | undefined {
  const parent = resolveClusterTlsIdentityParentDir(dataDir, hubId);
  return copyIdentity(vaultIdentityFile(parent), () => hubIdentityFile(hubStateDir, true), publishedPin);
}

export interface StandbyTlsIdentityOptions {
  hubStateDir?: string;
  connectorOptions?: Pick<MobileConnectorOptions, "binaryPath">;
}

export async function ensureStandbyTlsIdentity(
  dataDir: string, hubId: string, options: StandbyTlsIdentityOptions = {},
): Promise<string> {
  const parent = resolveClusterTlsIdentityParentDir(dataDir, hubId);
  const file = vaultIdentityFile(parent);
  const pending = pendingIdentities.get(file);
  if (pending) return pending;
  const cached = readTlsIdentitySpki(file);
  if (cached) return cached;
  const hubStateDir = options.hubStateDir ?? path.join(dataDir, "hub");
  if (localHubOwnsIdentity(hubStateDir, hubId)) {
    const inherited = syncTlsIdentityToVault(hubStateDir, dataDir, hubId);
    if (inherited) return inherited;
  }
  vaultIdentityFile(parent, true);
  const connector = new MobileConnector({
    stateDir: parent, hubId,
    upstream: async () => "http://127.0.0.1:1",
    options: { ...options.connectorOptions, listen: "127.0.0.1:0", systemTailscaleOrigins: [], enableTailscale: false },
  });
  const generating = (async () => {
    try {
      const { spkiSHA256 } = await connector.ensure();
      const saved = readTlsIdentitySpki(file);
      if (!saved || saved !== spkiSHA256) throw new Error("本机写入的 TLS 身份与连接器公布的指纹不符。");
      return saved;
    } finally {
      await connector.stop();
    }
  })();
  pendingIdentities.set(file, generating);
  try { return await generating; }
  finally { pendingIdentities.delete(file); }
}

export interface StoredDeviceLite {
  id: string;
  name: string;
  envToken: string;
  clientToken: string;
  rootDir: string;
  pairedAt?: number;
  standby?: boolean;
  standbyPriority?: number;
  syncToken?: string;
  standbyPublicKey?: string;
  identityPublicKey?: string;
  mobileSpkiSHA256?: string;
  mobileDirectEndpoints?: MobileConnectionCandidate[];
  publicAccess?: NodePublicAccessConfig;
  listenPort?: number;
  urls?: string[];
  info?: { ips?: string[] };
}

export function storedNodeTransport(
  device: StoredDeviceLite, membership?: ClusterHubEndpoint,
): Pick<ClusterHubEndpoint, "urls" | "endpoints" | "spkiSHA256"> {
  const node = membership?.nodeId === device.id ? membership : undefined;
  const derived = device.listenPort ? buildUrlsFromIps(device.info?.ips ?? [], device.listenPort) : [];
  const legacy = [...new Set([...(node?.urls ?? []), ...(device.urls ?? []), ...derived].filter(isAllowedLegacyHubUrl))];
  const spkiSHA256 = device.mobileSpkiSHA256 ?? node?.spkiSHA256;
  const saved = node?.spkiSHA256 && node.spkiSHA256 !== spkiSHA256 ? [] : node?.endpoints ?? [];
  const unclassified = legacy.filter(origin => !saved.some(entry => entry.origin === origin));
  const current = spkiSHA256 ? standbyEndpoints(device.publicAccess, [], unclassified, device.mobileDirectEndpoints) : [];
  const previous = saved.filter(entry => !(device.publicAccess && entry.route === "public")).map(entry =>
    entry.origin.startsWith("http:") ? { ...entry, tlsPinned: false } : entry);
  const endpoints = clusterEndpointCandidates([...current, ...previous]);
  // A changed/disabled public mapping also retires copies of its origin in the legacy URL list.
  const urls = legacy.filter(origin => !device.publicAccess || !origin.startsWith("https:") ||
    endpoints.some(entry => entry.origin === origin) || !publicHost(new URL(origin).hostname)).slice(0, 64);
  return { urls, ...(spkiSHA256 !== undefined && { spkiSHA256 }), ...(endpoints.length && { endpoints }) };
}

export function buildDemotedPeerConfig(input: {
  deviceId: string;
  name: string;
  hubUrl: string;
  selfTokens: ClusterMembershipSelfTokens;
  rootDir: string;
  cluster: ClusterTopology;
  publicAccess?: NodePublicAccessConfig;
  standbyPublicKey?: string;
  identityPublicKey?: string;
}): DevicePeerConfig {
  const primary = input.cluster.hubs.find((hub) => hub.nodeId === input.cluster.primaryNodeId);
  return {
    version: 1,
    deviceId: input.deviceId,
    name: input.name,
    hubUrl: input.hubUrl,
    hubId: input.cluster.hubId,
    ...(primary?.spkiSHA256 ? { hubSpkiSHA256: primary.spkiSHA256 } : {}),
    ...(primary?.endpoints ? { hubEndpoints: primary.endpoints } : {}),
    ...(input.publicAccess ? { publicAccess: demotedPublicAccess(input.publicAccess) } : {}),
    envToken: input.selfTokens.envToken,
    clientToken: input.selfTokens.clientToken,
    rootDir: input.rootDir,
    cluster: input.cluster,
    ...(input.standbyPublicKey ? {
      standby: {
        enabled: true,
        syncToken: input.selfTokens.syncToken,
        publicKey: input.standbyPublicKey,
        ...(input.identityPublicKey ? { identityPublicKey: input.identityPublicKey } : {}),
      },
    } : {}),
  };
}

export function demotedPublicAccess(config: NodePublicAccessConfig): NodePublicAccessConfig {
  return { ...config, allowRelay: config.allowRelay === true };
}

export function buildDemotedHubList(
  existing: readonly ClusterHubEndpoint[],
  activePrimaryNodeId: string,
  activePrimaryUrl: string,
  myNodeId: string,
  devices: readonly StoredDeviceLite[],
): ClusterHubEndpoint[] {
  const byId = new Map<string, ClusterHubEndpoint>();
  for (const h of existing) {
    byId.set(h.nodeId, { ...h, urls: h.urls.filter(isAllowedLegacyHubUrl) });
  }
  for (const d of devices) {
    if (!d.pairedAt || !d.standby) continue;
    const prev = byId.get(d.id);
    byId.set(d.id, {
      nodeId: d.id,
      name: d.name,
      role: d.id === activePrimaryNodeId ? "primary" : "standby",
      priority: d.id === activePrimaryNodeId ? 0 : (d.standbyPriority ?? 1),
      ...storedNodeTransport(d, prev),
      online: d.id === activePrimaryNodeId ? true : (prev?.online ?? false),
      ...(d.standbyPublicKey ? { standbyPublicKey: d.standbyPublicKey } : prev?.standbyPublicKey ? { standbyPublicKey: prev.standbyPublicKey } : {}),
      ...(d.identityPublicKey ? { identityPublicKey: d.identityPublicKey } : prev?.identityPublicKey ? { identityPublicKey: prev.identityPublicKey } : {}),
    });
  }
  const active = byId.get(activePrimaryNodeId);
  if (active) {
    active.role = "primary";
    active.priority = 0;
    active.online = true;
    active.urls = [activePrimaryUrl, ...active.urls.filter(url => url !== activePrimaryUrl)].slice(0, 64);
  } else {
    byId.set(activePrimaryNodeId, {
      nodeId: activePrimaryNodeId,
      name: "主机",
      role: "primary",
      priority: 0,
      urls: [activePrimaryUrl],
      online: true,
    });
  }
  const self = byId.get(myNodeId);
  if (self) {
    self.role = "standby";
    self.priority = Math.max(1, self.priority);
  }
  return [...byId.values()];
}
