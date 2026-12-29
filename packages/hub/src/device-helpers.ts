import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import { isCredentialDeviceSshRecord, isLocalConfigDeviceSshRecord, type StoredDeviceSshRecord } from "./device-ssh.js";
import { isLoopbackHost, stripBrackets } from "./net-policy.js";

export class DeviceConnectionError extends KuloHttpError {
  constructor(message: string, status = 400, code = "device_connection_error") { super(status, code, message); this.name = "DeviceConnectionError"; }
}
export function devErr(message: string, status = 400, code?: string): never { throw new DeviceConnectionError(message, status, code); }

const CTRL = /[\x00-\x1f\x7f]/;
export const NODE_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;
export const BASE64URL_KEY_RE = /^[A-Za-z0-9_-]{32,256}$/;
export const secret = () => randomBytes(32).toString("base64url");
export const digest = (v: string) => createHash("sha256").update(v).digest("hex");
export function equalSecret(a: string, b: string) { const l = Buffer.from(a), r = Buffer.from(b); return l.length === r.length && timingSafeEqual(l, r); }
export const isPort = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65_535;
export const isSafePath = (v: unknown, ctrl = CTRL): v is string => typeof v === "string" && v.length <= 4096 && !ctrl.test(v);
export const addressPriority = (ip: string) =>
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) ? 0 : /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) ? 1 : ip.includes(":") ? 3 : 2;

export function normalizedHubUrl(raw: unknown, allowLoopback = false): string {
  if (typeof raw !== "string" || raw.length > 2048) devErr("请输入有效的主脑地址。");
  let u: URL;
  try { u = new URL(raw); } catch { devErr("请输入完整的主脑地址（http:// 或 https://）。"); }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash || u.pathname !== "/" || u.port === "0") {
    devErr("主脑地址必须是没有凭证和路径的 HTTP 或 HTTPS 地址。");
  }
  const h = stripBrackets(u.hostname);
  if (!allowLoopback && (isLoopbackHost(h) || h === "0.0.0.0" || h === "::" || /^::ffff:(?:127\.|7f)/.test(h))) devErr("请选择其他设备能够访问的主脑地址。");
  return u.origin;
}

export const isAllowedLegacyHubUrl = (raw: unknown): raw is string =>
  P.isValidClusterOrigin(raw) && (raw.startsWith("https:") || P.classifyIpAddress(new URL(raw).hostname) !== "public");

export function buildUrlsFromIps(ips: readonly string[], port: number): string[] {
  const urls: string[] = [];
  if (!isPort(port)) return urls;
  for (const ip of [...P.filterDeviceIps(ips)].sort((a, b) => addressPriority(a) - addressPriority(b))) {
    if (P.classifyIpAddress(ip) === "public") continue;
    try { const o = normalizedHubUrl(`http://${ip.includes(":") ? `[${ip}]` : ip}:${port}`); if (!urls.includes(o)) urls.push(o); } catch {}
  }
  return urls;
}

export function resolveDeviceHubUrls(ips: readonly string[], port: number | undefined, storedUrls: readonly string[] = []) {
  const stored = storedUrls.filter(isAllowedLegacyHubUrl);
  return port === undefined ? stored : [...new Set([...buildUrlsFromIps(ips, port), ...stored.filter((u) => u.startsWith("https:"))])];
}

export const peerConfig = (
  d: { id: string; name: string; envToken: string; clientToken: string; rootDir: string },
  hubUrl: string, hubId: string, cluster?: P.ClusterTopology, routes?: Pick<P.DevicePeerConfig, "hubSpkiSHA256" | "hubEndpoints">,
): P.DevicePeerConfig => compact({ version: 1 as const, deviceId: d.id, name: d.name, hubUrl, hubId, ...routes, envToken: d.envToken, clientToken: d.clientToken, rootDir: d.rootDir, cluster });

export function parseDeviceInfo(v: unknown): P.DeviceSystemInfo {
  if (!P.isDeviceSystemInfo(v)) devErr("设备信息无效。");
  return compact({ hostname: v.hostname, platform: v.platform, arch: v.arch, release: v.release, cpu: v.cpu,
    memoryBytes: v.memoryBytes, ips: P.filterDeviceIps(v.ips), model: v.model?.trim() || undefined,
    osVersion: v.osVersion?.trim() || undefined, formFactor: v.formFactor });
}

export const isDeviceName = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.trim().length <= 100 && !CTRL.test(v);
export const isLegacyEnvId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && v === v.trim() && v !== "local" && !CTRL.test(v);
export function deviceName(raw: unknown, fallback?: string): string {
  if ((raw === undefined || raw === "") && fallback !== undefined) return fallback;
  if (!isDeviceName(raw)) devErr("设备名称须为 1–100 个字符。");
  return raw.trim();
}

export function isValidStoredDeviceSshRecord(v: unknown): v is StoredDeviceSshRecord {
  if (!isRecord(v)) return false;
  const { deviceId, remotePort, remoteNodePath, remoteShell, name, rootDir, target, sshSourceDeviceId } = v;
  if (typeof deviceId !== "string" || !NODE_ID_RE.test(deviceId) || !isPort(remotePort) || !isSafePath(remoteNodePath) || !remoteNodePath) return false;
  if (remoteShell !== undefined && !["cmd", "powershell", "git-bash"].includes(remoteShell as string)) return false;
  if (sshSourceDeviceId !== undefined && (sshSourceDeviceId === deviceId || target !== undefined)) return false;
  if (isCredentialDeviceSshRecord(v)) return (name === undefined || isDeviceName(name)) && (rootDir === undefined || isSafePath(rootDir));
  if (isLocalConfigDeviceSshRecord(v)) {
    const rh = v.resolvedHost;
    return (rh === undefined || (typeof rh === "string" && rh.length > 0 && rh.length <= 253 && !CTRL.test(rh)))
      && (name === undefined || isDeviceName(name)) && (rootDir === undefined || isSafePath(rootDir));
  }
  return isRecord(target) && typeof target.host === "string" && target.host.length > 0;
}
