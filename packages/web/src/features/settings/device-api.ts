import type { KeyboardEvent } from "react";
import { classifyIpAddress, isPeerConnectionEndpoint as isPeer, isValidLocalSshAlias, isValidSshSourceDeviceId } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { deviceDisplayKind } from "../../components/device-identity";
import { KuloApiError } from "../../kulo-api";
import { rest } from "../../kulo-api-rest";
import { getLanguage, translate as t } from "../../kulo-i18n";

type S = AbortSignal;
type Role = P.DeviceRoleTransition["targetRole"];
type Dev = P.DeviceInterconnectionView;
type Job = { job: P.DeviceSshOnboardingJob };
type SshSelection = { alias: string; sshSourceDeviceId?: string };
type SshFingerprint = { alias: string; hostname: string; port: number; fingerprint: string };
type SshHosts = Pick<P.DeviceSshConfigHostsResponse, "sshSupported" | "unsupportedReason" | "hosts"> & { sshSourceDeviceId?: string };
const B = "/api/devices";
const M = "/api/mobile";
const enc = encodeURIComponent;
const nr = { redirect: "error" as const };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const idUrl = (id: string, sub = "") => `${B}/${enc(id)}${sub}`;
const get = <T>(p: string, opt?: { redirect: "error" }) => (signal?: S) => rest.get<T>(p, { signal, ...opt });
const post = <B, T>(p: string) => (b: B, signal?: S) => rest.post<T>(p, b, { signal });
const delId = (base: string) => (id: string) => rest.del<void>(`${base}/${enc(id)}`);
const hasStatus = (e: unknown, ...codes: number[]) => e instanceof KuloApiError && codes.includes(e.status);
const unconfirmed = (s: number, zh: string, en: string) => new KuloApiError(s, t(zh, en), "role_transition_unconfirmed");
export const isPrimaryDevice = (d: Pick<P.InterconnectedDevice, "kind" | "clusterRole">) => d.kind === "local" || d.clusterRole === "primary";
export const errText = (err: unknown, fb: string) => (err instanceof Error ? err.message : fb);
export const isIgnorableCancel = (err: unknown) => hasStatus(err, 404, 410);
export const guardImeEnter = (e: KeyboardEvent) => {
  if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
};
export const validUntil = (ts: number) => {
  const time = new Date(ts).toLocaleTimeString(getLanguage(), { hour: "2-digit", minute: "2-digit" });
  return t(`${time} 前有效`, `Valid until ${time}`);
};

export async function waitForDeviceRole(id: string, role: Role, s?: S): Promise<void> {
  const end = Date.now() + 120_000;
  let found = false;
  while (Date.now() < end) {
    s?.throwIfAborted();
    const to = AbortSignal.timeout(4_000);
    let st: P.DeviceRoleTransition | undefined;
    try {
      const sig = s ? AbortSignal.any([s, to]) : to;
      st = await rest.get<P.DeviceRoleTransition>(`${B}/role-transition?id=${enc(id)}`, { ...nr, signal: sig });
    } catch (e) {
      s?.throwIfAborted();
      if (hasStatus(e, 401, 403)) throw e;
      if (hasStatus(e, 404) && (found || end - Date.now() < 115_000)) {
        throw unconfirmed(404, "未找到这次切换记录，可以重试。", "The switch receipt was not found. Try again.");
      }
    }
    if (st?.id === id && st.targetRole === role) {
      found = true;
      if (st.status === "ready") return;
      if (st.status === "failed") throw new KuloApiError(409, st.error ?? t("切换失败，请重试。", "Switch failed. Please retry."), st.code);
    }
    await sleep(400);
  }
  throw unconfirmed(504, "尚未确认切换结果，可以重试。", "The switch has not been confirmed. Try again.");
}
export const newDeviceTransitionId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
async function transition<T extends PromoteResponse>(path: string, role: Role, body: object, s?: S, id = newDeviceTransitionId()): Promise<T> {
  let ack = id;
  try {
    const res = await rest.post<T>(`${B}/${path}`, body, { transitionId: id, signal: s, ...nr });
    const ready = res?.status === "ready" && (path === "promote" || (res.id === id && res.targetRole === role));
    if (res?.delegated || ready) return res;
    if (res?.id) ack = res.id;
  } catch (e) {
    s?.throwIfAborted();
    if (!(e instanceof TypeError)) throw e;
  }
  await waitForDeviceRole(ack, role, s);
  return { id: ack, targetRole: role, status: "ready" } as T;
}
export interface MobileHostConnection {
  hubId: string; spkiSHA256: string; candidates: P.MobileConnectionCandidate[];
  discoverableRelays?: P.DiscoverableRelayCandidate[]; endpointRevision?: number; cloudP2PPolicy?: P.CloudP2pPolicy;
  cluster?: { epoch: number; primaryNodeId: string; preferredPrimaryNodeId: string };
  tailscale: { mode: "system" | "embedded" | "unavailable"; state: string; loginAvailable: boolean };
}
export interface PromoteResponse {
  id?: string; targetRole?: Role; status?: P.DeviceRoleTransition["status"];
  delegated?: boolean; targetNodeId?: string; newPrimaryUrl?: string;
}
export interface HandoverResponse { ok: boolean; targetNodeId: string; newPrimaryUrl: string; epoch: number; receipt?: P.DeviceRoleTransition }
export const mobileDeviceApi = {
  connection: get<MobileHostConnection>(`${M}/connection`),
  invite: () => rest.post<P.MobileInvitation>(`${M}/invitations`, {}),
  cancelInvite: delId(`${M}/invitations`),
  login: (signal?: S) => rest.post<{ authURL: string }>(`${M}/connection/login`, undefined, { signal }),
};
export const deviceApi = {
  get: get<Dev>(B, nr),
  clusterStatus: get<P.ClusterLocalStatusView>(`${B}/cluster-status`, nr),
  dismissConflictNotice: () => rest.del<{ ok: true }>(`${B}/cluster-conflict-notice`),
  setEnabled: (enabled: boolean, force = false) => rest.patch<Dev>(B, { enabled, force }),
  setStandby: (id: string, enabled: boolean) => rest.post<Dev>(idUrl(id, "/standby"), { enabled }),
  upgradeStandby: (id: string) => rest.post<Dev>(idUrl(id, "/standby-upgrade"), {}, nr),
  cancelStandbyUpgrade: (id: string, operationId: string) =>
    rest.post<Dev>(idUrl(id, "/standby-upgrade"), { cancel: true, operationId }, nr),
  setPublicAccess: (id: string, cfg: P.NodePublicAccessConfig) => rest.put<Dev>(idUrl(id, "/public-access"), cfg),
  verifyPublicAccess: (id: string) => rest.post<P.PublicAccessRuntimeStatus>(idUrl(id, "/public-access/verify"), {}),
  promote: (targetNodeId?: string, s?: S, id?: string) => transition<PromoteResponse>("promote", "hub", targetNodeId ? { targetNodeId } : {}, s, id),
  handover: async (targetNodeId?: string, force = false, s?: S): Promise<HandoverResponse> => {
    try {
      const body = { ...(targetNodeId && { targetNodeId }), force };
      const res = await rest.post<HandoverResponse>("/api/cluster/handover", body, { signal: s, ...nr });
      if (res?.receipt?.id) await waitForDeviceRole(res.receipt.id, "joined", s).catch(() => undefined);
      return res;
    } catch (e) {
      s?.throwIfAborted();
      if (!(e instanceof TypeError)) throw e;
      await sleep(1_000);
      return { ok: true, targetNodeId: targetNodeId ?? "", newPrimaryUrl: "", epoch: 0 };
    }
  },
  invite: (hubUrl: string, name?: string, signal?: S, opts?: { requirePinned: true }) =>
    rest.post<P.DeviceInvitation>(`${B}/invitations`, { hubUrl, name, ...opts }, { signal }),
  cancelInvite: delId(`${B}/invitations`),
  addSsh: post<P.DeviceSshAddRequest, P.InterconnectedDevice>(`${B}/ssh`),
  startSshJob: post<P.DeviceSshJobCreateRequest, Job & { deduplicated: boolean }>(`${B}/ssh/jobs`),
  listSshJobs: get<{ jobs: P.DeviceSshOnboardingJob[] }>(`${B}/ssh/jobs`),
  getSshJob: (id: string, signal?: S) => rest.get<Job>(`${B}/ssh/jobs/${enc(id)}`, { signal }),
  cancelSshJob: (id: string, signal?: S) => rest.post<Job>(`${B}/ssh/jobs/${enc(id)}/cancel`, {}, { signal }),
  listLocalSshHosts: async (signal?: S, sshSourceDeviceId?: string) => {
    const path = `${B}/ssh/local-hosts` + (sshSourceDeviceId ? `?sshSourceDeviceId=${enc(sshSourceDeviceId)}` : "");
    const result = await rest.get<SshHosts>(path, { signal });
    // An older Hub ignores the source parameter and returns its own aliases.
    if (result.sshSourceDeviceId !== sshSourceDeviceId) {
      throw new Error(t("请更新 Hub 后再使用其他设备的 SSH 配置。", "Update the Hub to use another device’s SSH config."));
    }
    return result;
  },
  scanLocalSshHost: post<SshSelection, SshFingerprint>(`${B}/ssh/local-hosts/scan`),
  trustLocalSshHost: post<SshSelection & { fingerprint: string }, SshFingerprint>(`${B}/ssh/local-hosts/trust`),
  rename: (id: string, name: string) => rest.patch<Dev>(idUrl(id), { name }),
  remove: (id: string, force = false) => rest.del<void>(idUrl(id, force ? "?force=true" : "")),
  checkUpdates: () => rest.post<{ hubVersion: string; latestRelease?: P.HubLatestReleaseInfo; unconfigured?: boolean; view: Dev }>(`${B}/check-updates`, {}),
  updateDevice: (id: string, force = false) => rest.post<{ ok: true; status: "accepted" | "up-to-date"; targetVersion?: string; view: Dev }>(idUrl(id, "/update"), { force }),
  join: (input: string, force = false, token?: string, s?: S, id?: string) =>
    transition("join", "joined", { input, force, ...(token && { token }) }, s, id).then(() => undefined),
  leave: (s?: S) => transition("leave", "hub", {}, s).then(() => undefined),
};
export function buildDeviceSshAddRequest(f: P.DeviceSshAddRequest & { name: string; rootDir: string }): P.DeviceSshAddRequest {
  const connectionId = f.connectionId?.trim() ?? "";
  const sshConfigHost = f.sshConfigHost?.trim() ?? "";
  if (!connectionId && !sshConfigHost) throw new Error(t("请选择 SSH 主机或已验证的 SSH 凭据。", "Select an SSH host or a verified SSH credential."));
  if (connectionId && (sshConfigHost || f.sshSourceDeviceId !== undefined)) throw new Error(t("请仅选择一种 SSH 连接来源。", "Select a single SSH source."));
  if (f.sshSourceDeviceId !== undefined && !isValidSshSourceDeviceId(f.sshSourceDeviceId)) throw new Error(t("无效的 SSH 来源设备。", "Invalid SSH source device."));
  if (connectionId && !/^connection-[a-f0-9-]{16,64}$/.test(connectionId)) throw new Error(t("请选择已验证的 SSH 凭据。", "Select a verified SSH credential."));
  if (sshConfigHost && !isValidLocalSshAlias(sshConfigHost)) throw new Error(t("无效的本机 SSH 主机名。", "Invalid local SSH host alias."));
  const name = f.name.trim();
  const rootDir = f.rootDir.trim();
  return { ...(connectionId ? { connectionId } : { sshConfigHost }), ...(f.sshSourceDeviceId && { sshSourceDeviceId: f.sshSourceDeviceId }),
    ...(name && { name }), ...(rootDir && { rootDir }) };
}
const ipv4 = (a: string) => {
  const p = /^\d{1,3}(\.\d{1,3}){3}$/.test(a) ? a.split(".").map(Number) : undefined;
  return p?.every((n) => n <= 255) ? p : undefined;
};
function parseCanonicalIpv6(h: string): number[] | undefined {
  if (!h.includes(":")) return undefined;
  const halves = h.split("::");
  if (halves.length > 2) return undefined;
  const [left, right] = halves;
  const l = left ? left.split(":") : [];
  const r = right !== undefined ? (right ? right.split(":") : []) : [];
  const popV4 = (parts: string[]) => {
    if (!parts.length || !parts[parts.length - 1]!.includes(".")) return true;
    const q = ipv4(parts.pop()!);
    if (!q) return false;
    parts.push(((q[0]! << 8) | q[1]!).toString(16), ((q[2]! << 8) | q[3]!).toString(16));
    return true;
  };
  if (!popV4(right !== undefined ? r : l)) return undefined;
  const fill = right !== undefined ? 8 - l.length - r.length : 0;
  if ((right !== undefined && fill < 1) || (right === undefined && l.length !== 8)) return undefined;
  const groups = [...l, ...Array<string>(fill).fill("0"), ...r];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => parseInt(g, 16));
}
function isLocalOrUnspecifiedHost(h: string): boolean {
  if (!h || /^(?:.+\.)?localhost$/.test(h)) return true;
  const v4 = ipv4(h);
  if (v4) return v4[0] === 0 || v4[0] === 127;
  if (h.includes(":")) {
    const g = parseCanonicalIpv6(h);
    if (!g) return true;
    const zeroPrefix = (n: number) => g.slice(0, n).every((x) => x === 0);
    if (zeroPrefix(8) || (zeroPrefix(7) && g[7] === 1)) return true;
    const embeddedV4 = (zeroPrefix(5) && g[5] === 0xffff) || zeroPrefix(6)
      || (zeroPrefix(4) && g[4] === 0xffff && g[5] === 0)
      || (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0));
    if (embeddedV4) {
      const firstOctet = g[6]! >> 8;
      if (firstOctet === 0 || firstOctet === 127) return true;
    }
  }
  return false;
}
export function isShareableHubUrl(value: string): boolean {
  try {
    const u = new URL(value);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && !u.search && !u.hash
      && u.port !== "0" && (u.pathname === "/" || !u.pathname) && !isLocalOrUnspecifiedHost(h);
  } catch { return false; }
}
function addrPriority(a: string): number {
  const p = ipv4(a);
  if (!p) return a.includes(":") ? (/^(fe[89ab]|::1$)/i.test(a) ? 4 : 3) : 5;
  const [x, y] = p;
  if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) return 0;
  if (x === 100 && y >= 64 && y <= 127) return 1;
  return x === 127 || !x || (x === 169 && y === 254) || (x === 198 && (y === 18 || y === 19)) ? 4 : 2;
}
export function deviceAddresses(addresses: readonly string[]) {
  const all = [...new Set(addresses)].sort((a, b) => addrPriority(a) - addrPriority(b));
  const restAddrs = all.filter((a) => !ipv4(a));
  return { all, preview: all.slice(0, 2), ipv4: all.filter(ipv4), ipv6: restAddrs.filter((a) => a.includes(":")), other: restAddrs.filter((a) => !a.includes(":")) };
}
export function shareableInvitationOrigin(raw: string): string | undefined {
  if (!isShareableHubUrl(raw)) return;
  const u = new URL(raw);
  if (u.hostname.endsWith(".") && isPeer({ route: "public", origin: u.origin })) u.hostname = u.hostname.replace(/\.+$/, "");
  return u.origin;
}
export function deviceInvitationAddresses(view: P.DeviceInterconnectionView) {
  const urls = new Set(view.hubUrls.map(shareableInvitationOrigin).filter((u): u is string => Boolean(u)));
  const labels = new Map<string, string>();
  for (const d of view.enabled ? view.devices : []) {
    const { publicAccess: pa, publicAccessStatus: st } = d;
    const primary = isPrimaryDevice(d);
    const pubActive = Boolean(pa?.enabled) || (primary && !pa && st?.autoIpv6 === true);
    if (!pubActive || !st?.effectiveOrigin || st.state === "disabled" || st.state === "unreachable") continue;
    if (deviceDisplayKind(d) !== "computer" || (!primary && (d.status !== "online" || pa?.allowRelay === false || d.publicRelayCapable === false))) continue;
    const url = shareableInvitationOrigin(st.effectiveOrigin);
    if (!url || !isPeer({ route: "public", origin: url }) || (!primary && labels.has(url))) continue;
    urls.add(url);
    labels.set(url, `${primary ? t("公网直连", "Public direct") : t("公网中继", "Public relay")} · ${d.name} · ${url}`);
  }
  const seenLan = new Set<string>();
  return Array.from(urls).flatMap((url) => {
    const host = new URL(url).hostname;
    if (classifyIpAddress(host) === "lan") {
      if (seenLan.has(host)) return [];
      seenLan.add(host);
      return { url, label: t(`局域网 · ${host}`, `Local network · ${host}`), requirePinned: true, lan: true };
    }
    return { url, label: labels.get(url) ?? url, requirePinned: labels.has(url), lan: false };
  });
}
