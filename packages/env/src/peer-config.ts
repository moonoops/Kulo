import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  isClusterStandbyPeerConfig,
  isClusterTopology,
  isPeerConnectionEndpoint,
  isValidSpkiSha256,
  validateNodePublicAccessConfig,
  type DevicePeerConfig,
} from "@kulo/protocol";
import { collectDeviceSystemInfo } from "./device-info.js";
import { LocalInstanceOwner } from "./local-instance.js";
import { pinnedFetch } from "./pinned-tls.js";

export function getPeerConfigPath(): string {
  return path.resolve(process.env.KULO_PEER_CONFIG?.trim() || path.join(os.homedir(), ".kulo", "connection.json"));
}

export function peerScopeHubId(config: DevicePeerConfig): string | undefined {
  return config.hubId ?? config.cluster?.hubId;
}

type LocalPeerScope = readonly ["kulo-local-peer-v1", string, string] | readonly ["kulo-local-peer-v2", string, string, string];

export function localPeerScopes(config: DevicePeerConfig): [LocalPeerScope, ...LocalPeerScope[]] {
  const legacy: LocalPeerScope = ["kulo-local-peer-v1", config.deviceId, config.hubUrl];
  const hubId = peerScopeHubId(config);
  return hubId === undefined ? [legacy] : [["kulo-local-peer-v2", hubId, config.deviceId, path.resolve(config.rootDir)], legacy];
}

export function localPeerProof(config: DevicePeerConfig, challenge: string, scope = localPeerScopes(config)[0]): string {
  return createHmac("sha256", config.clientToken).update(JSON.stringify([...scope, challenge])).digest("hex");
}

export function localPeerProxyToken(config: DevicePeerConfig, scope = localPeerScopes(config)[0]): string {
  return localPeerProof(config, "local-proxy-auth", scope);
}

export function normalizePeerHubUrl(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") {
    throw new Error("主脑地址必须是完整的 HTTP 或 HTTPS 服务地址。");
  }
  return url.origin;
}

export function deviceHostUnreachable(): Error {
  return Object.assign(new Error("暂时无法连接主机，请检查主机和网络后重试。"), { code: "device_host_unreachable" });
}

export function invalidDeviceInvitation(): Error {
  return Object.assign(new Error("配对凭证已失效或与目标主机不符，请在目标主机重新复制邀请。"), { code: "device_invitation_invalid" });
}

export function fetchPeerHub(url: URL | string, init: RequestInit, spkiSHA256?: string, nodeId?: string): Promise<Response> {
  if (spkiSHA256 !== undefined && new URL(url).protocol === "https:") {
    return pinnedFetch(url, init, { expectedSpkiSHA256: spkiSHA256, nodeId, signal: init.signal ?? undefined });
  }
  return fetch(url, init);
}

export async function authenticatedPeerHub(
  config: DevicePeerConfig,
  timeoutMs: number,
  spkiSHA256 = config.hubSpkiSHA256,
): Promise<{ hubId: string; hubUrls: string[] }> {
  const response = await fetchPeerHub(new URL("/api/devices", config.hubUrl), {
    redirect: "error", headers: { authorization: `Bearer ${config.clientToken}` }, signal: AbortSignal.timeout(timeoutMs),
  }, spkiSHA256, config.cluster?.primaryNodeId).catch(() => { throw deviceHostUnreachable(); });
  if (response.status === 401 || response.status === 403) throw invalidDeviceInvitation();
  if (!response.ok) throw deviceHostUnreachable();
  const data: unknown = await response.json().catch(() => { throw deviceHostUnreachable(); });
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalidDeviceInvitation();
  const view = data as Record<string, unknown>;
  const expectedHubId = peerScopeHubId(config);
  if (view.role !== "joined" || view.currentDeviceId !== config.deviceId || typeof view.hubId !== "string" ||
      (expectedHubId !== undefined && view.hubId !== expectedHubId) ||
      !Array.isArray(view.hubUrls) || !view.hubUrls.every((url: unknown) => typeof url === "string")) throw invalidDeviceInvitation();
  return { hubId: view.hubId, hubUrls: view.hubUrls };
}

export function validatePeerConfig(value: unknown): DevicePeerConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("设备连接配置无效。");
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || typeof data.deviceId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(data.deviceId) ||
      typeof data.name !== "string" || !data.name.trim() || typeof data.hubUrl !== "string" ||
      typeof data.rootDir !== "string" || !data.rootDir.trim() ||
      typeof data.clientToken !== "string" || !data.clientToken || /\s/.test(data.clientToken) ||
      typeof data.envToken !== "string" || !data.envToken || /\s/.test(data.envToken) || data.clientToken === data.envToken ||
      (data.localPort !== undefined && (!Number.isInteger(data.localPort) || Number(data.localPort) < 0 || Number(data.localPort) > 65535))) {
    throw new Error("设备连接配置无效。");
  }
  if (data.cluster !== undefined && !isClusterTopology(data.cluster)) {
    throw new Error("设备集群拓扑配置无效。");
  }
  if (data.standby !== undefined && !isClusterStandbyPeerConfig(data.standby)) {
    throw new Error("设备备用主机配置无效。");
  }
  if (data.hubId !== undefined && (typeof data.hubId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(data.hubId) ||
      (data.cluster !== undefined && data.cluster.hubId !== data.hubId))) throw new Error("设备主脑标识无效。");
  if (data.hubSpkiSHA256 !== undefined && !isValidSpkiSha256(data.hubSpkiSHA256)) throw new Error("主脑公钥指纹无效。");
  if (data.hubEndpoints !== undefined && (!Array.isArray(data.hubEndpoints) || data.hubEndpoints.length > 64 ||
      !data.hubEndpoints.every(isPeerConnectionEndpoint))) throw new Error("设备主脑候选地址无效。");
  const publicAccess = data.publicAccess === undefined ? undefined : validateNodePublicAccessConfig(data.publicAccess);
  if (publicAccess && !publicAccess.ok) throw new Error(publicAccess.error);
  const rootDir = data.rootDir === "~" ? os.homedir() : data.rootDir.startsWith("~/") || data.rootDir.startsWith("~\\")
    ? path.join(os.homedir(), data.rootDir.slice(2)) : path.resolve(data.rootDir);
  return {
    version: 1,
    deviceId: data.deviceId,
    name: data.name,
    hubUrl: normalizePeerHubUrl(data.hubUrl),
    envToken: data.envToken,
    clientToken: data.clientToken,
    rootDir,
    ...(data.hubId !== undefined ? { hubId: data.hubId } : {}),
    ...(data.hubSpkiSHA256 !== undefined ? { hubSpkiSHA256: data.hubSpkiSHA256 } : {}),
    ...(data.hubEndpoints !== undefined ? { hubEndpoints: data.hubEndpoints } : {}),
    ...(publicAccess ? { publicAccess: publicAccess.config } : {}),
    ...(data.localPort !== undefined ? { localPort: data.localPort as number } : {}),
    ...(data.cluster !== undefined ? { cluster: data.cluster } : {}),
    ...(data.standby !== undefined ? { standby: data.standby } : {}),
  };
}

function readPrivateConfig(file: string): unknown {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("设备连接配置必须是普通文件。");
  if (process.platform !== "win32" && (stat.mode & 0o077)) throw new Error("设备连接配置权限必须为 0600。");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function readPeerConfig(file = getPeerConfigPath()): DevicePeerConfig | null {
  const data = readPrivateConfig(file);
  if (data === undefined) return null;
  const config = validatePeerConfig(data);
  return path.dirname(file).endsWith(".pending") && isProfileRecord(data) && data.fingerprint === path.basename(file)
    ? stagedRuntimeConfig(config, data) : config;
}

function writePrivateConfig(data: unknown, file: string, createOnly = false): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error("设备配置目录不能是符号链接。");
  if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error("设备连接配置不能是符号链接。");
  const temporary = path.join(directory, `.connection-${randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (createOnly) {
      try { fs.linkSync(temporary, file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    } else fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function savePeerConfig(config: DevicePeerConfig, file = getPeerConfigPath()): void {
  writePrivateConfig(validatePeerConfig(config), file);
}

export function saveNewRegisteredPeerConfig(config: DevicePeerConfig, file: string): void {
  withProfileLock(file, () => {
    if (!readPeerConfig(file) && !stagedFiles(file).length) writePrivateConfig(validatePeerConfig(config), file, true);
  });
}

function isProfileRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runtimeFields(config: Partial<DevicePeerConfig>) {
  const { hubUrl, hubId, hubSpkiSHA256, hubEndpoints, cluster, standby } = config;
  return { hubUrl, hubId, hubSpkiSHA256, hubEndpoints, cluster, standby };
}

function mergePeerRuntime(base: DevicePeerConfig, fields: Partial<DevicePeerConfig>): DevicePeerConfig {
  const merged = validatePeerConfig({ ...base, ...runtimeFields(fields) });
  const hubId = peerScopeHubId(base);
  if (hubId !== undefined && peerScopeHubId(merged) !== hubId) throw new Error("设备连接的主脑标识已改变。");
  return merged;
}

function stagedRuntimeConfig(base: DevicePeerConfig, record: Record<string, unknown>): DevicePeerConfig {
  if (record.pendingRuntime === undefined) return base;
  if (!isProfileRecord(record.pendingRuntime)) throw new Error("设备配对暂存配置无效。");
  return mergePeerRuntime(base, record.pendingRuntime);
}

function hasPairingCredentials(record: { deviceId?: unknown; clientToken?: unknown; envToken?: unknown }, config: DevicePeerConfig): boolean {
  return record.deviceId === config.deviceId && record.clientToken === config.clientToken && record.envToken === config.envToken;
}

function samePeerPairing(a: DevicePeerConfig, b: DevicePeerConfig): boolean {
  const aHub = peerScopeHubId(a);
  const bHub = peerScopeHubId(b);
  return hasPairingCredentials(a, b) && a.rootDir === b.rootDir && (aHub === undefined || bHub === undefined || aHub === bHub);
}

/** A launching peer may persist its runtime fields while the installer still owns the final profile change. */
export function updatePeerConfig(
  updater: (current: DevicePeerConfig) => DevicePeerConfig | null,
  file = getPeerConfigPath(),
  stagedFor?: DevicePeerConfig,
): DevicePeerConfig | null {
  let updated: DevicePeerConfig | null = null;
  const initial = stagedFor && validatePeerConfig(stagedFor);
  withProfileLock(file, () => {
    const current = readPeerConfig(file);
    if (current && (!initial || samePeerPairing(current, initial))) {
      const next = updater(initial ? structuredClone(current) : current);
      updated = current;
      if (next) {
        updated = initial ? mergePeerRuntime(current, next) : validatePeerConfig(next);
        writePrivateConfig(updated, file);
      }
      return;
    }
    if (!initial) return;
    const launch = configRevision(initial);
    for (const staged of stagedFiles(file)) {
      const data = readPrivateConfig(staged);
      if (!isProfileRecord(data) || data.fingerprint !== path.basename(staged) || typeof data.before !== "string" || !hasPairingCredentials(data, initial)) continue;
      const base = validatePeerConfig(data);
      if (!samePeerPairing(base, initial)) continue;
      const config = stagedRuntimeConfig(base, data);
      const original = configRevision(base);
      if (original !== launch && configRevision(config) !== launch && data.launchRevision !== launch) continue;
      const next = updater(structuredClone(config));
      updated = next ? mergePeerRuntime(config, next) : config;
      if (next) writePrivateConfig({ ...data, ...(launch !== original ? { launchRevision: launch } : {}),
        pendingRuntime: runtimeFields(updated) }, staged);
      return;
    }
  });
  return updated;
}

export function removePeerConfig(file = getPeerConfigPath()): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("设备连接配置必须是普通文件。");
  fs.unlinkSync(file);
}

interface PairDeviceOptions {
  hubUrl: string;
  inviteToken: string;
  hubId?: string;
  spkiSHA256?: string;
  configPath?: string;
  rootDir?: string;
}

function pairingAttempt(file: string): string {
  // Two launches using the same invitation must send the same private proof, including after a crash.
  writePrivateConfig(randomBytes(32).toString("hex"), file, true);
  const value = readPrivateConfig(file);
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("设备配对重试凭据无效。");
  const directory = path.dirname(file);
  // The Hub's recovery window is one day. Clear abandoned attempts after it and the initial invitation have both expired.
  const staleBefore = Date.now() - 2 * 24 * 60 * 60_000;
  for (const name of fs.readdirSync(directory)) {
    if (!/^[0-9a-f]{64}\.attempt$/.test(name) || name === path.basename(file)) continue;
    const previous = path.join(directory, name);
    const stat = fs.lstatSync(previous, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.mtimeMs < staleBefore) fs.rmSync(previous, { force: true });
  }
  return value;
}

async function pairDevicePeer(options: PairDeviceOptions, save: (config: DevicePeerConfig) => void): Promise<DevicePeerConfig> {
  const hubUrl = normalizePeerHubUrl(options.hubUrl);
  if (!options.inviteToken?.trim()) throw new Error("缺少设备配对凭证。");
  const attemptFile = path.join(`${options.configPath ?? getPeerConfigPath()}.pending`, `${pairingFingerprint(options)}.attempt`);
  const attemptKey = pairingAttempt(attemptFile);
  const body = JSON.stringify({ inviteToken: options.inviteToken, attemptKey, info: collectDeviceSystemInfo(),
    ...(options.hubId ? { expectedHubId: options.hubId } : {}),
    ...(options.rootDir ? { rootDir: options.rootDir } : {}) });
  const signal = AbortSignal.timeout(30_000);
  const request = async () => {
    const response = await fetchPeerHub(new URL("/api/devices/pair", hubUrl), {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body, signal,
    }, options.spkiSHA256);
    return { response, text: await response.text() };
  };
  const { response, text } = await request().catch((error: unknown) => {
    if (signal.aborted || !(error instanceof TypeError)) throw error;
    return request();
  }).catch(() => { throw deviceHostUnreachable(); });
  if (!response.ok) {
    let detail: unknown;
    let code: unknown;
    try { ({ error: detail, code } = JSON.parse(text)); } catch { /* Older peers may return a non-JSON error response. */ }
    if (code === "device_invitation_invalid" || response.status === 401 || response.status === 410) throw invalidDeviceInvitation();
    if (response.status === 404 || response.status === 429 || response.status >= 500) throw deviceHostUnreachable();
    throw new Error(typeof detail === "string" && detail ? detail.replaceAll(attemptKey, "[已隐藏]").replaceAll(options.inviteToken, "[已隐藏]") : `设备配对失败（${response.status}）。`);
  }
  const payload: unknown = JSON.parse(text);
  const config = validatePeerConfig(payload && typeof payload === "object" ? {
    hubSpkiSHA256: options.spkiSHA256,
    ...payload,
    ...(options.rootDir ? { rootDir: options.rootDir } : {}),
  } : payload);
  if (config.hubUrl !== hubUrl) throw new Error("主脑在配对时返回了不同的服务地址，已停止保存凭证。");
  if (options.spkiSHA256 !== undefined && config.hubSpkiSHA256 !== options.spkiSHA256) throw invalidDeviceInvitation();
  const returnedHubId = peerScopeHubId(config);
  if (options.hubId && returnedHubId && options.hubId !== returnedHubId) throw invalidDeviceInvitation();
  save(config);
  fs.rmSync(attemptFile, { force: true });
  return config;
}

export async function installDevicePeer(options: PairDeviceOptions): Promise<DevicePeerConfig> {
  return pairDevicePeer(options, (config) => savePeerConfig(config, options.configPath));
}

export function pairingFingerprint(input: Pick<PairDeviceOptions, "hubUrl" | "inviteToken" | "spkiSHA256">): string {
  const identity = [normalizePeerHubUrl(input.hubUrl), input.inviteToken];
  if (input.spkiSHA256 !== undefined) {
    if (!isValidSpkiSha256(input.spkiSHA256)) throw new Error("主脑公钥指纹必须为 64 位小写十六进制数。");
    // A staged profile created without this pin cannot satisfy a pinned invitation.
    identity.push(input.spkiSHA256);
  }
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function configRevision(config: DevicePeerConfig | null): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

function withProfileLock(file: string, change: () => void): void {
  const name = "profile-" + createHash("sha256").update(path.basename(file)).digest("hex").slice(0, 24);
  const owner = LocalInstanceOwner.acquire({ directory: path.dirname(file), name }, "另一进程正在更新本机的设备连接，请重试。");
  try { change(); } finally { owner.close(); }
}

export function detachActivePeer(expected: DevicePeerConfig, file: string): void {
  withProfileLock(file, () => {
    const current = readPeerConfig(file);
    if (current && configRevision(current) !== configRevision(expected)) throw new Error("本机保存的设备连接已改变。");
    removePeerConfig(file);
  });
}

export async function stageDevicePeer(options: PairDeviceOptions, actionId?: string, expectedCurrent?: DevicePeerConfig): Promise<DevicePeerConfig> {
  const fingerprint = pairingFingerprint(options);
  // Other processes may be pairing a different invitation against the same local profile.
  const profile = options.configPath ?? getPeerConfigPath();
  const directories = [path.dirname(profile), `${profile}.pending`];
  for (const directory of directories) {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("设备配对暂存目录无效。");
  }
  const before = configRevision(readPeerConfig(profile));
  if (expectedCurrent && before !== configRevision(expectedCurrent)) throw new Error("本机保存的设备连接已改变。");
  const file = path.join(`${profile}.pending`, fingerprint);
  let cached: DevicePeerConfig | undefined;
  withProfileLock(profile, () => {
    const staged = readPrivateConfig(file);
    if (!isProfileRecord(staged) || staged.fingerprint !== fingerprint) return;
    const base = validatePeerConfig(staged);
    if (base.hubUrl !== normalizePeerHubUrl(options.hubUrl) ||
        (options.spkiSHA256 !== undefined && base.hubSpkiSHA256 !== options.spkiSHA256)) return;
    const config = options.rootDir ? validatePeerConfig({ ...base, rootDir: options.rootDir }) : base;
    cached = stagedRuntimeConfig(config, staged);
    writePrivateConfig({ ...staged, ...config, before, launchRevision: staged.pendingRuntime === undefined ? undefined : configRevision(cached),
      ...(actionId ? { actionId } : {}) }, file);
  });
  if (cached) return cached;
  return pairDevicePeer(options, (config) => withProfileLock(profile, () => {
    const staged = readPrivateConfig(file);
    const prior = isProfileRecord(staged) && staged.fingerprint === fingerprint && configRevision(validatePeerConfig(staged)) === configRevision(config) ? staged : {};
    writePrivateConfig({ ...prior, ...config, fingerprint, before, ...(actionId ? { actionId } : {}) }, file);
  }));
}

function stagedFiles(file: string): string[] {
  const directory = `${file}.pending`;
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077))) throw new Error("设备配对暂存目录无效。");
  return fs.readdirSync(directory).filter((name) => /^[0-9a-f]{64}$/.test(name)).map((name) => path.join(directory, name));
}

export function stagedPeerForAction(file: string, actionId: string, hubUrl: string): DevicePeerConfig | undefined {
  for (const staged of stagedFiles(file)) {
    const data = readPrivateConfig(staged);
    if (!isProfileRecord(data) || data.actionId !== actionId) continue;
    const config = validatePeerConfig(data);
    if (config.hubUrl === hubUrl) return stagedRuntimeConfig(config, data);
  }
}

export function activateStagedPeer(expected: DevicePeerConfig, file = getPeerConfigPath()): void {
  withProfileLock(file, () => {
    const active = readPrivateConfig(file);
    const currentConfig = active === undefined ? null : validatePeerConfig(active);
    const current = configRevision(currentConfig);
    const initial = validatePeerConfig(expected);
    const next = configRevision(initial);
    for (const staged of stagedFiles(file)) {
      const data = readPrivateConfig(staged);
      if (!isProfileRecord(data) || typeof data.before !== "string" || !hasPairingCredentials(data, initial)) continue;
      const base = validatePeerConfig(data);
      const original = configRevision(base);
      const config = stagedRuntimeConfig(base, data);
      const effective = configRevision(config);
      if (original !== next && effective !== next && data.launchRevision !== next) continue;
      if (data.before !== current && current !== next && current !== effective) continue;
      if (data.pendingRuntime === undefined) fs.renameSync(staged, file);
      else {
        // The private atomic write may finish before cleanup if the installer exits at this point.
        writePrivateConfig({ ...config, activatedFrom: original, launchRevision: data.launchRevision }, file);
        fs.rmSync(staged, { force: true });
      }
      return;
    }
    if (current === next || (isProfileRecord(active) && currentConfig && samePeerPairing(currentConfig, initial) &&
        (active.activatedFrom === next || active.launchRevision === next))) return;
    throw new Error("本机设备连接已被更新，请重新确认此次接入。");
  });
}
