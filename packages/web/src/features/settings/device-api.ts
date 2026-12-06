import type { KeyboardEvent } from "react";
import type * as P from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { rest } from "../../kulo-api-rest";
import { getLanguage, translate as t } from "../../kulo-i18n";

type S = AbortSignal;
type Role = P.DeviceRoleTransition["targetRole"];
type Dev = P.DeviceInterconnectionView;
type Job = { job: P.DeviceSshOnboardingJob };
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
  cancelSshJob: (id: string) => rest.post<Job>(`${B}/ssh/jobs/${enc(id)}/cancel`, {}),
  rename: (id: string, name: string) => rest.patch<Dev>(idUrl(id), { name }),
  remove: (id: string, force = false) => rest.del<void>(idUrl(id, force ? "?force=true" : "")),
  join: (input: string, force = false, token?: string, s?: S, id?: string) =>
    transition("join", "joined", { input, force, ...(token && { token }) }, s, id).then(() => undefined),
  leave: (s?: S) => transition("leave", "hub", {}, s).then(() => undefined),
};
export function buildDeviceSshAddRequest(f: { connectionId: string; name: string; rootDir: string }): P.DeviceSshAddRequest {
  const connectionId = f.connectionId.trim();
  if (!/^connection-[a-f0-9-]{16,64}$/.test(connectionId)) throw new Error(t("请选择已验证的 SSH 凭据。", "Select a verified SSH credential."));
  const name = f.name.trim();
  const rootDir = f.rootDir.trim();
  return { connectionId, ...(name && { name }), ...(rootDir && { rootDir }) };
}
export function isShareableHubUrl(value: string): boolean {
  try {
    const u = new URL(value);
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    const local = /^(?:(?:.+\.)?localhost$|0\.0\.0\.0$|::1?$|127\.|::ffff:(?:127\.|7f))/.test(h);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && !u.search && !u.hash
      && u.port !== "0" && (u.pathname === "/" || !u.pathname) && !local;
  } catch { return false; }
}
