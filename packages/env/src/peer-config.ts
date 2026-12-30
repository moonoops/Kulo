import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  isClusterStandbyPeerConfig, isClusterTopology, isPeerConnectionEndpoint, isValidSpkiSha256,
  validateNodePublicAccessConfig, type DevicePeerConfig,
} from "@kulo/protocol";
import { HEX64_RE, ID_RE, isRec, isTok } from "./cluster-security.js";
import { collectDeviceSystemInfo } from "./device-info.js";
import { writeFileExclusive } from "./host-layout.js";
import { LocalInstanceOwner } from "./local-instance.js";
import { pinnedFetch } from "./pinned-tls.js";
import { ensurePrivateDir, hasForbiddenPosixPermissions, readPrivateJson, writePrivateJsonAtomic } from "./platform-fs.js";

type Scope = readonly ["kulo-local-peer-v1", string, string] | readonly ["kulo-local-peer-v2", string, string, string];
interface PairOpts { hubUrl: string; inviteToken: string; hubId?: string; spkiSHA256?: string; configPath?: string; rootDir?: string }

const FS_ERRS = {
  dirErrorMessage: "配置目录不能是符号链接。", symlinkErrorMessage: "配置不能是符号链接。",
  fileErrorMessage: "配置须为普通文件。", modeErrorMessage: "配置权限须为 0600。",
};
export const sha256Json = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const sha = sha256Json, readPriv = (f: string) => readPrivateJson(f, FS_ERRS), coded = (m: string, code: string) => Object.assign(new Error(m), { code });
const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }), rm = (p: string) => fs.rmSync(p, { force: true });

export const getPeerConfigPath = (): string => path.resolve(process.env.KULO_PEER_CONFIG?.trim() || path.join(os.homedir(), ".kulo", "connection.json"));
export const peerScopeHubId = (c: DevicePeerConfig): string | undefined => c.hubId ?? c.cluster?.hubId;
export const localPeerScopes = (c: DevicePeerConfig): [Scope, ...Scope[]] => {
  const v1: Scope = ["kulo-local-peer-v1", c.deviceId, c.hubUrl], hubId = peerScopeHubId(c);
  return hubId === undefined ? [v1] : [["kulo-local-peer-v2", hubId, c.deviceId, path.resolve(c.rootDir)], v1];
};
export const localPeerProof = (c: DevicePeerConfig, ch: string, scope = localPeerScopes(c)[0]): string =>
  createHmac("sha256", c.clientToken).update(JSON.stringify([...scope, ch])).digest("hex");
export const localPeerProxyToken = (c: DevicePeerConfig, scope = localPeerScopes(c)[0]): string => localPeerProof(c, "local-proxy-auth", scope);

export function normalizePeerHubUrl(v: string): string {
  const u = new URL(v);
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash || u.pathname !== "/") {
    throw new Error("主脑地址必须是完整的 HTTP/HTTPS 地址。");
  }
  return u.origin;
}
export const deviceHostUnreachable = (message = "暂时无法连接主机，请检查网络后重试。") => coded(message, "device_host_unreachable");
export const invalidDeviceInvitation = () => coded("配对凭证已失效，请在目标主机重新复制邀请。", "device_invitation_invalid");
const tlsError = (message: string) => coded(message, "device_tls_error");
const pinMismatch = () => tlsError("主机公钥指纹与邀请不符，已停止连接。请核对主机后重新生成接入命令。");
const invalidHostResponse = () => deviceHostUnreachable("主机返回的数据无效，请核对主机地址和 Kulo 版本。");

// Native fetch wraps connection errors in a TypeError. Pinned TLS reports them directly.
// Only expose local messages, never remote response text or raw errors containing credentials.
function peerRequestError(error: unknown) {
  if (!isRec(error)) return deviceHostUnreachable();
  const cause = isRec(error.cause) ? error.cause : error;
  const code = cause.code ?? error.code;
  if (error.name === "TimeoutError" || cause.name === "TimeoutError" ||
      code === "ETIMEDOUT" || code === "kulo_tls_timeout" || (typeof code === "string" && /^UND_ERR_\w+_TIMEOUT$/.test(code))) {
    return deviceHostUnreachable("连接主机超时，请确认主机在线并检查网络。");
  }
  switch (code) {
    case "DEPTH_ZERO_SELF_SIGNED_CERT": case "SELF_SIGNED_CERT_IN_CHAIN":
      return tlsError("主机使用自签名证书，接入命令缺少公钥指纹。请在主机上重新生成接入命令。");
    case "kulo_spki_mismatch": return pinMismatch();
    case "kulo_cert_expired": case "CERT_HAS_EXPIRED": case "CERT_NOT_YET_VALID":
      return tlsError("主机证书已过期或尚未生效，请检查两台设备的时间和主机证书。");
    case "kulo_spki_invalid": case "kulo_cert_missing": case "kulo_cert_eku": case "ERR_TLS_CERT_ALTNAME_INVALID":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE": case "UNABLE_TO_GET_ISSUER_CERT": case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "CERT_UNTRUSTED": case "CERT_REVOKED":
      return tlsError("主机证书验证失败，请核对主机地址和证书。");
    case "ECONNREFUSED": return deviceHostUnreachable("主机拒绝连接，请确认主机已开启设备互联并核对端口。");
    case "ENETUNREACH": case "EHOSTUNREACH": return deviceHostUnreachable("主机网络不可达，请检查网络连接和主机地址。");
    case "ENOTFOUND": case "EAI_AGAIN": return deviceHostUnreachable("无法解析主机地址，请检查主机名和网络连接。");
  }
  if (typeof code === "string" && /^(?:ERR_SSL_|ERR_TLS_|kulo_tls_)/.test(code)) {
    return tlsError("无法与主机建立安全连接，请核对 HTTPS 地址和端口。");
  }
  return deviceHostUnreachable();
}

function peerHttpError(status: number) {
  if (status === 404) return deviceHostUnreachable("找不到主机的设备接口（HTTP 404），请核对主机地址和 Kulo 版本。");
  if (status === 429) return deviceHostUnreachable("请求过于频繁（HTTP 429），请稍后重试。");
  if (status >= 500) return deviceHostUnreachable(`主机服务暂时不可用（HTTP ${status}），请稍后重试。`);
  return deviceHostUnreachable(`主机未接受请求（HTTP ${status}），请检查主机的设备互联设置。`);
}

export function fetchPeerHub(url: URL | string, init: RequestInit, spki?: string, nodeId?: string): Promise<Response> {
  return spki !== undefined && new URL(url).protocol === "https:"
    ? pinnedFetch(url, init, { expectedSpkiSHA256: spki, nodeId, signal: init.signal ?? undefined }) : fetch(url, init);
}

export async function authenticatedPeerHub(c: DevicePeerConfig, ms: number, spki = c.hubSpkiSHA256) {
  const res = await fetchPeerHub(new URL("/api/devices", c.hubUrl), {
    redirect: "error", headers: { authorization: `Bearer ${c.clientToken}` }, signal: AbortSignal.timeout(ms),
  }, spki, c.cluster?.primaryNodeId).catch((e: unknown) => { throw peerRequestError(e); });
  if (res.status === 401 || res.status === 403) throw invalidDeviceInvitation();
  if (!res.ok) throw peerHttpError(res.status);
  const d: unknown = await res.json().catch((e: unknown) => { throw e instanceof SyntaxError ? invalidHostResponse() : peerRequestError(e); }), exp = peerScopeHubId(c);
  if (!isRec(d) || d.role !== "joined" || d.currentDeviceId !== c.deviceId || typeof d.hubId !== "string" ||
      (exp !== undefined && d.hubId !== exp) || !Array.isArray(d.hubUrls) || !d.hubUrls.every((u) => typeof u === "string")) {
    throw invalidDeviceInvitation();
  }
  return { hubId: d.hubId, hubUrls: d.hubUrls as string[] };
}

export function validatePeerConfig(v: unknown): DevicePeerConfig {
  if (!isRec(v) || v.version !== 1 || typeof v.deviceId !== "string" || !ID_RE.test(v.deviceId) ||
      typeof v.name !== "string" || !v.name.trim() || typeof v.hubUrl !== "string" ||
      typeof v.rootDir !== "string" || !v.rootDir.trim() || !isTok(v.clientToken) || !isTok(v.envToken) || v.clientToken === v.envToken ||
      (v.localPort !== undefined && (!Number.isInteger(v.localPort) || Number(v.localPort) < 0 || Number(v.localPort) > 65535)) ||
      (v.cluster !== undefined && !isClusterTopology(v.cluster)) || (v.standby !== undefined && !isClusterStandbyPeerConfig(v.standby)) ||
      (v.hubId !== undefined && (typeof v.hubId !== "string" || !ID_RE.test(v.hubId) || (v.cluster && (v.cluster as { hubId: string }).hubId !== v.hubId))) ||
      (v.hubSpkiSHA256 !== undefined && !isValidSpkiSha256(v.hubSpkiSHA256)) ||
      (v.hubEndpoints !== undefined && (!Array.isArray(v.hubEndpoints) || v.hubEndpoints.length > 64 || !v.hubEndpoints.every(isPeerConnectionEndpoint)))) {
    throw new Error("设备连接配置无效。");
  }
  const pub = v.publicAccess === undefined ? undefined : validateNodePublicAccessConfig(v.publicAccess);
  if (pub && !pub.ok) throw new Error(pub.error);
  const raw = v.rootDir, rootDir = raw === "~" ? os.homedir() : /^~[/\\]/.test(raw) ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
  const out: DevicePeerConfig = {
    version: 1, deviceId: v.deviceId, name: v.name, hubUrl: normalizePeerHubUrl(v.hubUrl),
    envToken: v.envToken, clientToken: v.clientToken, rootDir,
  };
  for (const k of ["hubId", "hubSpkiSHA256", "hubEndpoints", "localPort", "cluster", "standby"] as const) if (v[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = v[k];
  if (pub?.ok) out.publicAccess = pub.config;
  return out;
}

const valid = validatePeerConfig;
function writePriv(data: unknown, file: string, createOnly = false) {
  if (!createOnly) return writePrivateJsonAtomic(file, data, { fsync: false, ...FS_ERRS });
  ensurePrivateDir(path.dirname(file), { errorMessage: FS_ERRS.dirErrorMessage });
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error(FS_ERRS.symlinkErrorMessage);
  writeFileExclusive(file, `${JSON.stringify(data, null, 2)}\n`, ".connection-");
}

const rtFields = ({ hubUrl, hubId, hubSpkiSHA256, hubEndpoints, cluster, standby }: Partial<DevicePeerConfig>) =>
  ({ hubUrl, hubId, hubSpkiSHA256, hubEndpoints, cluster, standby });
const hasCreds = (r: { deviceId?: unknown; clientToken?: unknown; envToken?: unknown }, c: DevicePeerConfig) =>
  r.deviceId === c.deviceId && r.clientToken === c.clientToken && r.envToken === c.envToken;
const samePair = (a: DevicePeerConfig, b: DevicePeerConfig) => {
  const ah = peerScopeHubId(a), bh = peerScopeHubId(b);
  return hasCreds(a, b) && a.rootDir === b.rootDir && (ah === undefined || bh === undefined || ah === bh);
};
function mergeRt(base: DevicePeerConfig, f: Partial<DevicePeerConfig>) {
  const merged = valid(Object.assign({}, base, rtFields(f))), hubId = peerScopeHubId(base);
  if (hubId !== undefined && peerScopeHubId(merged) !== hubId) throw new Error("主脑标识已改变。");
  return merged;
}
function stagedRt(base: DevicePeerConfig, rec: Record<string, unknown>) {
  if (rec.pendingRuntime === undefined) return base;
  if (!isRec(rec.pendingRuntime)) throw new Error("暂存配置无效。");
  return mergeRt(base, rec.pendingRuntime);
}
function withLock(file: string, fn: () => void) {
  const h = createHash("sha256").update(path.basename(file)).digest("hex").slice(0, 24);
  const owner = LocalInstanceOwner.acquire({ directory: path.dirname(file), name: `profile-${h}` }, "另一进程正在更新设备连接，请重试。");
  try { fn(); } finally { owner.close(); }
}
const pendDir = (f: string) => `${f}.pending`;
function stagedFiles(file: string) {
  const dir = pendDir(file), st = lstat(dir);
  if (!st) return [];
  if (!st.isDirectory() || hasForbiddenPosixPermissions(st)) throw new Error("暂存目录无效。");
  return fs.readdirSync(dir).filter((n) => HEX64_RE.test(n)).map((n) => path.join(dir, n));
}
function* iterStaged(file: string, init: DevicePeerConfig, launch: string, strict: boolean) {
  for (const staged of stagedFiles(file)) {
    const data = readPriv(staged);
    if (!isRec(data) || typeof data.before !== "string" || !hasCreds(data, init) || (strict && data.fingerprint !== path.basename(staged))) continue;
    const base = valid(data);
    if (strict && !samePair(base, init)) continue;
    const config = stagedRt(base, data), original = sha(base), effective = sha(config);
    if (original === launch || effective === launch || data.launchRevision === launch) yield { staged, data, config, original, effective };
  }
}

export function readPeerConfig(file = getPeerConfigPath()): DevicePeerConfig | null {
  const d = readPriv(file);
  if (d === undefined) return null;
  const cfg = valid(d);
  return path.dirname(file).endsWith(".pending") && isRec(d) && d.fingerprint === path.basename(file) ? stagedRt(cfg, d) : cfg;
}
export const savePeerConfig = (cfg: DevicePeerConfig, file = getPeerConfigPath()): void => writePriv(valid(cfg), file);
export const saveNewRegisteredPeerConfig = (cfg: DevicePeerConfig, file: string): void =>
  withLock(file, () => { if (!readPeerConfig(file) && !stagedFiles(file).length) writePriv(valid(cfg), file, true); });

export function updatePeerConfig(fn: (c: DevicePeerConfig) => DevicePeerConfig | null, file = getPeerConfigPath(), stagedFor?: DevicePeerConfig): DevicePeerConfig | null {
  let out: DevicePeerConfig | null = null;
  const init = stagedFor && valid(stagedFor);
  const apply = (cur: DevicePeerConfig, merge: boolean, save: (n: DevicePeerConfig) => void) => {
    const next = fn(merge ? structuredClone(cur) : cur);
    out = next ? (merge ? mergeRt(cur, next) : valid(next)) : cur;
    if (next) save(out);
  };
  withLock(file, () => {
    const cur = readPeerConfig(file);
    if (cur && (!init || samePair(cur, init))) return apply(cur, Boolean(init), (n) => writePriv(n, file));
    if (!init) return;
    const launch = sha(init);
    for (const m of iterStaged(file, init, launch, true)) {
      return apply(m.config, true, (n) => writePriv({ ...m.data, ...(launch !== m.original && { launchRevision: launch }), pendingRuntime: rtFields(n) }, m.staged));
    }
  });
  return out;
}

export function removePeerConfig(file = getPeerConfigPath()): void {
  const st = lstat(file);
  if (!st) return;
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(FS_ERRS.fileErrorMessage);
  fs.unlinkSync(file);
}

function attemptKeyFor(file: string) {
  writePriv(randomBytes(32).toString("hex"), file, true);
  const val = readPriv(file);
  if (typeof val !== "string" || !HEX64_RE.test(val)) throw new Error("重试凭据无效。");
  const dir = path.dirname(file), cutoff = Date.now() - 172_800_000;
  for (const n of fs.readdirSync(dir)) {
    if (!/^[0-9a-f]{64}\.attempt$/.test(n) || n === path.basename(file)) continue;
    const p = path.join(dir, n), st = lstat(p);
    if (st?.isFile() && st.mtimeMs < cutoff) rm(p);
  }
  return val;
}

async function pairDevice(o: PairOpts, save: (c: DevicePeerConfig) => void) {
  const { inviteToken, spkiSHA256, hubId, rootDir } = o, hubUrl = normalizePeerHubUrl(o.hubUrl);
  if (!inviteToken?.trim()) throw new Error("缺少设备配对凭证。");
  const attFile = path.join(pendDir(o.configPath ?? getPeerConfigPath()), `${pairingFingerprint(o)}.attempt`);
  const attemptKey = attemptKeyFor(attFile), signal = AbortSignal.timeout(30_000);
  const body = JSON.stringify({ inviteToken, attemptKey, info: collectDeviceSystemInfo(), ...(hubId && { expectedHubId: hubId }), ...(rootDir && { rootDir }) });
  const send = async () => {
    const res = await fetchPeerHub(new URL("/api/devices/pair", hubUrl), {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body, signal,
    }, spkiSHA256);
    return { res, text: await res.text() };
  };
  const { res, text } = await send().catch((e: unknown) => {
    const failure = peerRequestError(e);
    if (signal.aborted || !(e instanceof TypeError) || failure.code === "device_tls_error") throw failure;
    return send().catch((retryError: unknown) => { throw peerRequestError(retryError); });
  });
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    if (res.ok) throw invalidHostResponse();
  }
  if (!res.ok) {
    if ((isRec(raw) && raw.code === "device_invitation_invalid") || res.status === 401 || res.status === 410) throw invalidDeviceInvitation();
    throw peerHttpError(res.status);
  }
  const cfg = valid(isRec(raw) ? { hubSpkiSHA256: spkiSHA256, ...raw, ...(rootDir && { rootDir }) } : raw);
  if (cfg.hubUrl !== hubUrl) throw new Error("主脑返回了不同的服务地址，已停止保存。");
  if (spkiSHA256 !== undefined && cfg.hubSpkiSHA256 !== spkiSHA256) throw pinMismatch();
  if (hubId && peerScopeHubId(cfg) && hubId !== peerScopeHubId(cfg)) throw invalidDeviceInvitation();
  save(cfg); rm(attFile);
  return cfg;
}

export const installDevicePeer = (o: PairOpts) => pairDevice(o, (c) => savePeerConfig(c, o.configPath));

export function pairingFingerprint(i: Pick<PairOpts, "hubUrl" | "inviteToken" | "spkiSHA256">): string {
  const id = [normalizePeerHubUrl(i.hubUrl), i.inviteToken];
  if (i.spkiSHA256 !== undefined) {
    if (!isValidSpkiSha256(i.spkiSHA256)) throw new Error("公钥指纹须为 64 位小写十六进制。");
    id.push(i.spkiSHA256);
  }
  return sha(id);
}

export const detachActivePeer = (expected: DevicePeerConfig, file: string): void =>
  withLock(file, () => {
    const cur = readPeerConfig(file);
    if (cur && sha(cur) !== sha(expected)) throw new Error("设备连接已改变。");
    removePeerConfig(file);
  });

export async function stageDevicePeer(o: PairOpts, actionId?: string, expectedCurrent?: DevicePeerConfig): Promise<DevicePeerConfig> {
  const fp = pairingFingerprint(o), profile = o.configPath ?? getPeerConfigPath(), hubUrl = normalizePeerHubUrl(o.hubUrl);
  for (const d of [path.dirname(profile), pendDir(profile)]) if (lstat(d)?.isDirectory() === false) throw new Error("暂存目录无效。");
  const before = sha(readPeerConfig(profile));
  if (expectedCurrent && before !== sha(expectedCurrent)) throw new Error("设备连接已改变。");
  const file = path.join(pendDir(profile), fp);
  let cached: DevicePeerConfig | undefined;
  withLock(profile, () => {
    const st = readPriv(file);
    if (!isRec(st) || st.fingerprint !== fp) return;
    const base = valid(st);
    if (base.hubUrl !== hubUrl || (o.spkiSHA256 !== undefined && base.hubSpkiSHA256 !== o.spkiSHA256)) return;
    const cfg = o.rootDir ? valid({ ...base, rootDir: o.rootDir }) : base;
    cached = stagedRt(cfg, st);
    writePriv({ ...st, ...cfg, before, launchRevision: st.pendingRuntime === undefined ? undefined : sha(cached), ...(actionId && { actionId }) }, file);
  });
  return cached ?? pairDevice(o, (cfg) => withLock(profile, () => {
    const st = readPriv(file), prior = isRec(st) && st.fingerprint === fp && sha(valid(st)) === sha(cfg) ? st : {};
    writePriv({ ...prior, ...cfg, fingerprint: fp, before, ...(actionId && { actionId }) }, file);
  }));
}

export function stagedPeerForAction(file: string, actionId: string, hubUrl: string): DevicePeerConfig | undefined {
  for (const staged of stagedFiles(file)) {
    const d = readPriv(staged);
    if (!isRec(d) || d.actionId !== actionId) continue;
    const cfg = valid(d);
    if (cfg.hubUrl === hubUrl) return stagedRt(cfg, d);
  }
}

export function activateStagedPeer(expected: DevicePeerConfig, file = getPeerConfigPath()): void {
  withLock(file, () => {
    const active = readPriv(file), curCfg = active === undefined ? null : valid(active);
    const cur = sha(curCfg), init = valid(expected), next = sha(init);
    for (const m of iterStaged(file, init, next, false)) {
      if (m.data.before !== cur && cur !== next && cur !== m.effective) continue;
      if (m.data.pendingRuntime === undefined) fs.renameSync(m.staged, file);
      else { writePriv({ ...m.config, activatedFrom: m.original, launchRevision: m.data.launchRevision }, file); rm(m.staged); }
      return;
    }
    if (cur === next || (isRec(active) && curCfg && samePair(curCfg, init) && (active.activatedFrom === next || active.launchRevision === next))) return;
    throw new Error("本机设备连接已被更新，请重新确认。");
  });
}
