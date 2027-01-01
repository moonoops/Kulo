import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { collectDevicePublicIps, probePublicEndpoint, probeVoiceEdgeEndpoint, RELAY_META_HEADER, RelayMux, type EnvManager, type PublicIngressForwardMeta, type PublicIngressManager, type PublicProbeTransport, type RelayOpenMeta, type RelayUpstream } from "@kulo/env";
import * as P from "@kulo/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import { cloneJson } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import type { DeviceInterconnectionManager } from "./devices.js";
import { DeviceConnectionError, isPort } from "./device-helpers.js";
import { KeyedSerialQueue } from "./hub-delivery-coordinator.js";
import type { MobileConnector, MobileConnectorStatus } from "./mobile-connector.js";
import * as C from "./public-endpoint-candidates.js";

export { buildInvitationPayloadWithQrBudget } from "./mobile-pairing.js";

type Dev = P.InterconnectedDevice;
type View = P.DeviceInterconnectionView;
type ConnSt = MobileConnectorStatus;
export interface PublicEndpointOptions extends PublicProbeTransport {
  onPublicForward?: (socket: Socket, meta?: PublicIngressForwardMeta) => void;
  devices: Pick<DeviceInterconnectionManager, "enabled" | "hubId" | "localNodeId" | "clusterEpoch" |
    "primaryNodeId" | "preferredPrimaryNodeId" | "recordLocalMobileSpkiSHA256" | "publishMobileEndpointRevision" | "isActivePairedPrincipal">;
  env: Pick<EnvManager, "listEnvs" | "sendRelayConfig" | "requestPublicProbe">;
  connector: Pick<MobileConnector, "status" | "activeListenPort">;
  ingress: Pick<PublicIngressManager, "setLocalHubTarget" | "clearLocalHubTarget" | "releaseIdleListener"> & { readonly firewallStatus?: P.PublicFirewallStatus };
  getDeviceView: () => View;
  getClusterTopology?: () => P.ClusterTopology | undefined;
  getSshConnectionHost?: (connectionId: string) => string | undefined;
  getLocalSshHost?: (deviceId: string) => string | undefined;
  getLocalPublicIps?: () => string[]; now?: () => number;
  /** Auto-enable public IPv6 direct access on Hub when user has never saved localPublicAccess.
   * Defaults to true in production (and when getLocalPublicIps is injected in tests). */
  autoEnableIpv6?: boolean;
}
export interface PublicEndpointStatus extends P.PublicAccessRuntimeStatus { errorCode?: string }
export interface VoiceEdgeCandidate { nodeId: string; nodeName: string; origins: string[]; spkiSHA256: string; listenPort?: number }
export type MobileEndpointMetadata = P.MobileConnectionMetadata & Required<Pick<P.MobilePublicProfile, "cluster" | "clusterHubs" | "endpointRevision">> & { version: 2; hubId: string };
export interface RelayForwardMeta { ipFamily?: P.IpFamily; relayIpFamily?: P.IpFamily }
export interface RelayHubBridgeOptions {
  onRelayForward?: (socket: Socket, relayNodeId: string, meta?: RelayForwardMeta) => void;
  getRelayBackhaulIpFamily?: (req: IncomingMessage) => P.IpFamily | undefined;
  devices: Pick<DeviceInterconnectionManager, "enabled" | "authenticateEnv" | "isRevoked"> &
    Partial<Pick<DeviceInterconnectionManager, "authenticateRelayEnv">>;
  isRelayAllowed(deviceId: string): boolean;
  getLocalConnectorPort(): number | undefined;
}
type Transport = Pick<ConnSt, "spkiSHA256" | "candidates">;
interface PortSave { fallback: () => Promise<void>; restore(): Promise<void>; restoring?: Promise<void> }
interface NodeRt {
  directForwards?: P.RelayDirectForward[];
  id: string; key: string; rev: number; status: PublicEndpointStatus; origins: string[];
  listening: boolean; excluded: Set<string>; attempt: number; syncAttempt: number; nextProbe: number;
  fw?: P.PublicFirewallStatus; flight?: Promise<PublicEndpointStatus>; reverify?: boolean; portSave?: PortSave;
  autoIpv6?: boolean;
  voiceEdgeReady?: boolean;
  voiceEdgeSpkiSHA256?: string;
}
type ProofResult = { state: "ready" | "unreachable" | "unverified_local"; origin: string; error?: string };

const UNREACH = "unreachable" as const;
const UNVER = "unverified_local" as const;
const DIS = "disabled" as const;
const START = "starting" as const;
const PORT_IN_USE = "public_port_in_use";
const CONN_UNAVAIL = "connector_unavailable";
const RELAY_ERR: Record<string, string> = { [PORT_IN_USE]: "中继公网监听端口已被占用。", backhaul_unavailable: "中继无法连接主脑。" };
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isRelayEnv = (e?: P.EnvNodeDescriptor) => Boolean(e?.online && e.executionKind !== "native-device" && e.capabilities.includes(P.PUBLIC_RELAY_CAPABILITY));
const wantsRemoteListener = (d: Dev) =>
  d.kind !== "local" && (!d.deviceKind || d.deviceKind === "computer") &&
  Boolean(d.publicAccess?.enabled && (d.publicAccess.allowRelay !== false || d.publicAccess.allowVoiceEdge === true));
const isVoiceEdgeOnlyRemote = (d: Dev) =>
  d.kind !== "local" && d.publicAccess?.allowRelay === false && d.publicAccess.allowVoiceEdge === true;

function isProberIpv6UnroutableError(raw?: string): boolean {
  if (!raw) return false;
  return /Local\s*\(:::\d+\)/i.test(raw) || /\b(?:EHOSTUNREACH|ENETUNREACH|EAFNOSUPPORT|EADDRNOTAVAIL|ENETDOWN)\b/i.test(raw);
}

export function formatPublicProbeError(raw: string | undefined, opts: { isIpv6: boolean }): string {
  if (!raw || !raw.trim()) return opts.isIpv6 ? "外网无法访问此公网 IPv6 入口。" : "外网无法访问此公网入口。";
  if (/\b(?:EAFNOSUPPORT|EADDRNOTAVAIL|ENETDOWN)\b/i.test(raw)) {
    return opts.isIpv6 ? "当前验证节点不支持 IPv6 网络。" : "当前验证节点网络不可用。";
  }
  if (/\b(?:EHOSTUNREACH|ENETUNREACH|EHOSTDOWN)\b/i.test(raw)) {
    return opts.isIpv6
      ? "外网无法路由到此公网 IPv6 地址，可能是路由器防火墙拦截了 IPv6 入站连接或运营商未放行。"
      : "外网无法路由到此公网地址，请检查路由器端口转发或公网路由配置。";
  }
  if (/\bETIMEDOUT\b|AbortError/i.test(raw)) {
    return opts.isIpv6
      ? "外网 IPv6 连接超时，可能是路由器防火墙拦截了入站端口或运营商屏蔽了该端口。"
      : "外网连接超时，请检查路由器端口转发和防火墙规则。";
  }
  if (/\bECONNREFUSED\b/i.test(raw)) {
    return "公网连接被拒绝，目标端口未监听或映射端口配置不正确。";
  }
  if (/\b(?:ENOTFOUND|EAI_AGAIN)\b/i.test(raw)) {
    return "无法解析公网域名，请检查 DNS 解析配置。";
  }
  return raw;
}

function fmtUnreachable(raw: string, fw?: P.PublicFirewallStatus, port?: number) {
  if (fw?.state === "manual_required" && fw.backend && port) return `${raw}（节点无权限自动配置 ${fw.backend}，请手动放行 ${port}/tcp）`;
  return fw?.state === "error" ? `${raw}（自动配置本机防火墙失败${fw.error ? `：${fw.error}` : ""}）` : raw;
}

export class PublicEndpointsService {
  readonly #o: PublicEndpointOptions;
  readonly #key = randomBytes(32);
  readonly #n = new Map<string, NodeRt>();
  readonly #sv = new KeyedSerialQueue();
  readonly #d = new Map<string, P.HubRelayConfigDirective>();
  readonly #life = new AbortController();
  readonly #now: () => number;
  readonly #autoIpv6: boolean;
  #rev: number; #changed = false; #closed = false;
  #timer?: NodeJS.Timeout;
  #cf?: Promise<ConnSt>;
  #lb?: { key: string; promise: Promise<void> };
  #pl?: { req: { node: NodeRt; status?: ConnSt }; promise: Promise<void> };

  constructor(opts: PublicEndpointOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#rev = this.#now();
    this.#autoIpv6 = opts.autoEnableIpv6 ?? (!process.env.VITEST || Boolean(opts.getLocalPublicIps));
  }

  #status(s?: ConnSt) { return s ? Promise.resolve(s) : (this.#cf ??= this.#o.connector.status().finally(() => { this.#cf = undefined; })); }
  #id(id: string) { return id === "local" ? this.#o.devices.localNodeId : id; }
  #dev(id: string, v = this.#o.getDeviceView()) {
    const d = v.devices.find((x) => x.id === this.#id(id));
    if (!d) throw new DeviceConnectionError("找不到这个设备。", 404, "device_not_found");
    return d;
  }
  #ips(d: Dev, e?: P.EnvNodeDescriptor) {
    return C.publicIps(d.kind === "local" ? (this.#o.getLocalPublicIps ?? collectDevicePublicIps)() : e?.publicIps);
  }
  #ssh(d: Dev) {
    if (d.sshConnectionId) return C.publicHost(this.#o.getSshConnectionHost?.(d.sshConnectionId));
    if (d.sshConfigHost) return C.publicHost(this.#o.getLocalSshHost?.(d.id));
    return undefined;
  }

  isLocalAutoIpv6Eligible(view = this.#o.getDeviceView()): boolean {
    if (!this.#autoIpv6 || !this.#o.devices.enabled || this.#closed) return false;
    const d = view.devices.find((x) => x.kind === "local");
    if (!d || d.publicAccess !== undefined) return false;
    return this.#ips(d).some((ip) => ip.includes(":"));
  }

  #node(d: Dev, envs = this.#o.env.listEnvs()): NodeRt {
    const ips = this.#ips(d, envs.find((e) => e.id === d.id));
    const explicitCfg = d.publicAccess;
    const ipv6Ips = ips.filter((ip) => ip.includes(":"));
    const autoIpv6 = Boolean(
      this.#autoIpv6 && d.kind === "local" && explicitCfg === undefined &&
      this.#o.devices.enabled && !this.#closed && ipv6Ips.length > 0,
    );
    const cfg: P.NodePublicAccessConfig | undefined = explicitCfg ?? (autoIpv6 ? { enabled: true, port: P.DEFAULT_PUBLIC_ACCESS_PORT, allowRelay: false } : undefined);
    const on = Boolean(cfg?.enabled && this.#o.devices.enabled && !this.#closed && (d.kind === "local" || wantsRemoteListener(d)));
    const detected = autoIpv6 ? ipv6Ips : [...ips, this.#ssh(d)];
    const origins = C.configuredPublicOrigins(cfg, cfg && !cfg.customHost ? detected : []);
    const key = JSON.stringify([on, autoIpv6, cfg, origins]);
    let n = this.#n.get(d.id);
    if (n?.key !== key) {
      const rev = ++this.#rev;
      if (n && (cfg || n.origins.length || n.status.state !== DIS)) this.#changed = true;
      n = {
        id: d.id, key, rev, origins, listening: false, attempt: 0, syncAttempt: 0, nextProbe: 0, excluded: new Set(), autoIpv6,
        status: compact({ state: on ? START : DIS, configRevision: rev, effectiveOrigin: origins[0], ...(autoIpv6 ? { autoIpv6: true } : {}) }),
      };
      this.#n.set(d.id, n);
    }
    n.status.detectedPublicIps = ips;
    return n;
  }

  #reset(n: NodeRt, timer = false) { n.listening = false; n.attempt++; n.flight = undefined; if (timer) n.nextProbe = 0; }

  getNodeStatus(id: string, view?: View): PublicEndpointStatus {
    const d = this.#dev(id, view), n = this.#node(d);
    if (d.kind !== "local" && n.status.state !== DIS && d.status !== "online") {
      n.listening = false;
      return { ...cloneJson(n.status), state: UNREACH, errorCode: "peer_offline", error: "节点当前离线。" };
    }
    return cloneJson(n.status);
  }

  peekNodeStatus(id: string) { const n = this.#n.get(this.#id(id)); return n && cloneJson(n.status); }
  withNodeSave(id: string, save: () => Promise<void>) { return this.#sv.enqueue(id, save); }

  watchPortSave(id: string, restore: (resume: () => void) => Promise<void>): PortSave {
    const fb = this.#n.get(id)?.portSave?.fallback, n = this.#node(this.#dev(id));
    if (n.portSave) return n.portSave;
    const rev = () => restore(() => { if (fb) this.watchPortSave(id, fb); });
    const save: PortSave = { fallback: fb ?? rev, restore: () => (save.restoring ??= rev()) };
    if (!n.listening && n.status.state !== DIS) n.portSave = save;
    return save;
  }

  #portConflict(n: NodeRt) {
    const s = n.portSave; n.portSave = undefined;
    if (s) void s.restore().catch((e) => console.error("Public port configuration rollback failed", errMsg(e)));
  }

  discoverableRelays(v = this.#o.getDeviceView()): P.DiscoverableRelayCandidate[] {
    const envs = this.#o.env.listEnvs();
    return v.devices.flatMap((d) => {
      if (d.kind === "local" || !this.#o.devices.isActivePairedPrincipal(d.id) || (d.deviceKind && d.deviceKind !== "computer") ||
          !d.publicRelayCapable || d.publicAccess?.enabled || (d.status !== "online" && !d.sshConnectionId && !d.sshConfigHost)) return [];
      const ips = this.#ips(d, envs.find((e) => e.id === d.id)), sshHost = this.#ssh(d);
      return ips.length || sshHost ? [compact({ deviceId: d.id, name: d.name, detectedPublicIps: ips, sshHost, defaultPort: P.DEFAULT_PUBLIC_ACCESS_PORT })] : [];
    });
  }

  computeProbeProof(nonce: string, origin?: string) {
    if (typeof nonce !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(nonce)) return;
    return createHmac("sha256", this.#key).update([this.#o.devices.hubId, nonce, origin ?? ""].join("\0")).digest("hex");
  }

  #update(n: NodeRt, state: PublicEndpointStatus["state"], extra: Partial<PublicEndpointStatus> = {}) {
    const p = n.status;
    n.status = compact({
      state, configRevision: n.rev, detectedPublicIps: p.detectedPublicIps, effectiveOrigin: n.origins[0],
      firewall: state !== DIS ? n.fw : undefined, ...(n.autoIpv6 ? { autoIpv6: true } : {}), ...extra,
    });
    const s = n.status;
    if (p.state !== state || p.effectiveOrigin !== s.effectiveOrigin || p.errorCode !== s.errorCode || p.error !== s.error || p.verifiedAt !== s.verifiedAt || p.autoIpv6 !== s.autoIpv6) this.#changed = true;
  }

  verifyNodePublicAccess(id: string, { force = false }: { force?: boolean } = {}): Promise<PublicEndpointStatus> {
    const view = this.#o.getDeviceView(), d = this.#dev(id, view), n = this.#node(d);
    if (n.flight) return n.flight;
    if (n.status.state === DIS || (n.status.errorCode && !n.listening) || (!force && (n.status.state === "ready" || this.#now() < n.nextProbe))) {
      return Promise.resolve(n.status);
    }
    const attempt = ++n.attempt;
    const voiceEdgeOnly = isVoiceEdgeOnlyRemote(d);
    this.#update(n, "verifying");
    const flight = (async (): Promise<PublicEndpointStatus> => {
      const res: ProofResult[] = [];
      let failure = "没有可验证的公网地址。";
      try {
        const pin = voiceEdgeOnly ? (n.voiceEdgeSpkiSHA256 ?? "") : (await this.#status()).spkiSHA256;
        for (const o of n.origins) {
          if (n.attempt !== attempt || this.#n.get(d.id) !== n || this.#closed) break;
          res.push(await this.#probe(d, n, o, pin, view));
        }
      } catch (e) { failure = errMsg(e); }
      if (this.#closed) return { state: DIS };
      const curDev = this.#o.getDeviceView().devices.find((x) => x.id === d.id), cur = curDev && this.#node(curDev);
      if (!cur || cur !== n || n.attempt !== attempt) return cur?.status ?? { state: DIS };
      n.excluded = new Set(res.filter((r) => r.state === UNREACH).map((r) => r.origin));
      const best = res.find((r) => r.state === "ready") ?? res.find((r) => r.state === UNVER) ?? res[0];
      const state = best?.state ?? UNREACH;
      const err = state === UNREACH ? fmtUnreachable(best?.error ?? failure, n.fw, curDev.publicAccess?.port ?? (n.autoIpv6 ? P.DEFAULT_PUBLIC_ACCESS_PORT : undefined)) : (best?.error ?? failure);
      this.#update(n, state, { effectiveOrigin: best?.origin ?? n.origins[0], ...(state === "ready" ? { verifiedAt: this.#now() } : { error: err }) });
      if (state !== "ready") n.nextProbe = this.#now() + 10_000;
      return n.status;
    })().finally(() => {
      if (n.flight === flight) {
        n.flight = undefined;
        if (n.reverify) {
          n.reverify = false;
          if (!this.#closed && this.#n.get(d.id) === n && n.status.state === UNVER) this.#bgVerify(n, true);
        }
      }
    });
    return (n.flight = flight);
  }

  async #probe(d: Dev, n: NodeRt, origin: string, pin: string, view: View): Promise<ProofResult> {
    const mkReq = (): P.HubPublicProbeRequest => ({
      requestId: randomUUID(), configRevision: n.rev, origin, expectedSpkiSHA256: pin,
      hubId: this.#o.devices.hubId, probeNonce: randomBytes(24).toString("base64url"), timeoutMs: 5_000,
    });
    const ok = (q: P.HubPublicProbeRequest, r: P.EnvPublicProbeResult) => {
      const exp = this.computeProbeProof(q.probeNonce, origin)!;
      return r.ok && r.requestId === q.requestId && r.configRevision === q.configRevision && r.origin === origin &&
        typeof r.proofHmac === "string" && /^[a-f0-9]{64}$/u.test(r.proofHmac) && timingSafeEqual(Buffer.from(exp), Buffer.from(r.proofHmac));
    };
    const isIpv6Origin = new URL(origin).hostname.includes(":");
    let error = "未取得公网入口的主脑证明。";
    if (d.kind === "local") {
      const peers = this.#o.env.listEnvs().filter((e) => e.kind !== "local" && e.id !== d.id && isRelayEnv(e))
        .map((env) => ({
          env,
          hasIpv6: C.publicIps(env.publicIps).some((ip) => ip.includes(":")),
          ext: C.independentVantage(env, d, n.status.detectedPublicIps ?? [], (() => { const p = view.devices.find((x) => x.id === env.id); return p && this.#ssh(p); })()),
        }));
      if (isIpv6Origin) {
        const ipv6Peers = peers.filter((p) => p.ext && p.hasIpv6);
        if (!ipv6Peers.length) {
          return { origin, state: UNVER, error: "当前无支持 IPv6 的外网验证节点，公网 IPv6 入口已就绪，等待 IPv6 客户端直连验证。" };
        }
        let unroutable = false;
        for (const ipv6Peer of ipv6Peers) {
          const q = mkReq();
          try {
            const r = await this.#o.env.requestPublicProbe(ipv6Peer.env.id, q);
            if (ok(q, r)) return { state: "ready", origin };
            if (r.requestId === q.requestId && r.configRevision === q.configRevision && r.origin === origin) {
              if (isProberIpv6UnroutableError(r.error) && /Local\s*\(:::\d+\)|\b(?:EAFNOSUPPORT|EADDRNOTAVAIL)\b/i.test(r.error ?? "")) {
                unroutable = true;
                continue;
              }
              error = formatPublicProbeError(r.error, { isIpv6: true });
              return { origin, state: UNREACH, error };
            }
          } catch (e) { error = formatPublicProbeError(errMsg(e), { isIpv6: true }); }
        }
        return {
          origin,
          state: UNVER,
          error: unroutable
            ? "验证节点暂不具备 IPv6 出站路由，公网 IPv6 入口已就绪，等待 IPv6 客户端直连验证。"
            : error,
        };
      }
      const peer = peers.find((p) => p.ext) ?? peers[0];
      if (peer) {
        const q = mkReq();
        try {
          const r = await this.#o.env.requestPublicProbe(peer.env.id, q);
          if (ok(q, r)) {
            if (peer.ext || (r.addressFamily !== "ipv6" && !r.resolvedIp?.includes(":") && !C.isLocalNetworkClientAddress(r.resolvedIp, d.info?.ips, n.status.detectedPublicIps, origin))) {
              return { state: "ready", origin };
            }
            return { origin, state: UNVER, error: "仅通过同局域网节点连通，等待外网验证。" };
          }
          if (r.requestId === q.requestId && r.configRevision === q.configRevision && r.origin === origin) {
            error = formatPublicProbeError(r.error, { isIpv6: false });
            if (peer.ext) return { origin, state: UNREACH, error };
          }
        } catch (e) { error = formatPublicProbeError(errMsg(e), { isIpv6: false }); }
      }
      return { origin, state: UNVER, error: peer ? error : "等待外网验证。" };
    }
    if (isVoiceEdgeOnlyRemote(d)) {
      if (!n.voiceEdgeReady || !P.isValidSpkiSha256(pin)) {
        return { origin, state: UNREACH, error: "音视频边缘服务尚未就绪。" };
      }
      const r = await probeVoiceEdgeEndpoint({ origin, expectedSpkiSHA256: pin, timeoutMs: 5_000 }, this.#life.signal, this.#o);
      if (r.ok) return { origin, state: "ready" };
      if (isIpv6Origin && isProberIpv6UnroutableError(r.error)) {
        const localDev = view.devices.find((x) => x.kind === "local");
        const localHasIpv6 = Boolean(localDev && this.#ips(localDev).some((ip) => ip.includes(":")));
        if (!localHasIpv6 || /Local\s*\(:::\d+\)|\b(?:EAFNOSUPPORT|EADDRNOTAVAIL)\b/i.test(r.error ?? "")) {
          return { origin, state: UNVER, error: "当前主脑暂不具备 IPv6 路由，已保留该边缘节点的 IPv6 候选地址。" };
        }
      }
      return { origin, state: UNREACH, error: formatPublicProbeError(r.error, { isIpv6: isIpv6Origin }) };
    }
    const q = mkReq(), r = await probePublicEndpoint(q, this.#life.signal, this.#o);
    if (ok(q, r)) return { origin, state: "ready" };
    if (isIpv6Origin && isProberIpv6UnroutableError(r.error)) {
      const localDev = view.devices.find((x) => x.kind === "local");
      const localHasIpv6 = Boolean(localDev && this.#ips(localDev).some((ip) => ip.includes(":")));
      if (!localHasIpv6 || /Local\s*\(:::\d+\)|\b(?:EAFNOSUPPORT|EADDRNOTAVAIL)\b/i.test(r.error ?? "")) {
        return { origin, state: UNVER, error: "当前主脑暂不具备 IPv6 路由，已保留该中继节点的 IPv6 候选地址。" };
      }
    }
    return { origin, state: UNREACH, error: formatPublicProbeError(r.error ?? error, { isIpv6: isIpv6Origin }) };
  }

  noteExternalAuthenticatedTraffic(externalHost?: string, clientAddress?: string) {
    if (!externalHost || this.#closed) return;
    const n = this.#n.get(this.#o.devices.localNodeId);
    if (!this.#o.devices.enabled || !n || n.status.state === DIS || n.status.errorCode) return;
    const auth = externalHost.replace(/^https:\/\//u, "");
    if (/[\s/@\\?#]/u.test(auth) || auth.toLowerCase().split(":")[0] === "p2p.kulo.internal") return;
    let origin: string;
    try { origin = new URL(`https://${auth}`).origin; } catch (e) { if (e instanceof TypeError) return; throw e; }
    if (!n.origins.includes(origin) || (n.status.state === "ready" && n.status.effectiveOrigin === origin)) return;
    if (clientAddress) {
      const localDev = this.#o.getDeviceView().devices.find((x) => x.id === this.#o.devices.localNodeId);
      const localPubIps = n.status.detectedPublicIps ?? (localDev ? this.#ips(localDev) : []);
      if (C.isLocalNetworkClientAddress(clientAddress, localDev?.info?.ips, localPubIps, origin)) return;
    }
    n.attempt++; n.excluded.delete(origin);
    this.#update(n, "ready", { effectiveOrigin: origin, verifiedAt: this.#now() });
  }

  routeForOrigin(origin: string): Extract<P.ConnectionRoute, "public" | "relay"> | undefined {
    for (const n of this.#n.values()) if (n.status.state !== DIS && n.origins.includes(origin)) return n.id === this.#o.devices.localNodeId ? "public" : "relay";
  }

  relayForwardForSocket(address: string, port: number): { relayNodeId: string; ipFamily?: P.IpFamily; relayIpFamily?: P.IpFamily } | undefined {
    let match: { relayNodeId: string; ipFamily?: P.IpFamily; relayIpFamily?: P.IpFamily } | undefined;
    for (const [id, dir] of this.#d) {
      const n = this.#n.get(id);
      const fwd = n?.directForwards?.find((f) => f.address === address && f.port === port);
      if (!dir.enabled || dir.leaseExpiresAt <= this.#now() || !n?.listening || n.rev !== dir.configRevision || !fwd) continue;
      if (!isRelayEnv(this.#o.env.listEnvs().find((e) => e.id === id))) continue;
      if (match) return; // conflicting reports cannot establish a hop
      const relayIpFamily = fwd.backhaulIpFamily ?? P.ipFamilyOf(address);
      match = {
        relayNodeId: id,
        ...(fwd.clientIpFamily ? { ipFamily: fwd.clientIpFamily } : {}),
        ...(relayIpFamily ? { relayIpFamily } : {}),
      };
    }
    return match;
  }

  relayForSocket(address: string, port: number): string | undefined {
    return this.relayForwardForSocket(address, port)?.relayNodeId;
  }

  listVoiceEdgeCandidates(view = this.#o.getDeviceView()): VoiceEdgeCandidate[] {
    if (!this.#o.devices.enabled || this.#closed) return [];
    const now = this.#now();
    const out: VoiceEdgeCandidate[] = [];
    for (const d of view.devices) {
      if (d.kind === "local" || d.status !== "online" || (d.deviceKind && d.deviceKind !== "computer")) continue;
      if (!d.publicAccess?.enabled || d.publicAccess.allowVoiceEdge !== true || !d.voiceEdgeCapable) continue;
      const n = this.#n.get(d.id), dir = this.#d.get(d.id);
      if (!n || !dir?.enabled || dir.allowVoiceEdge !== true || dir.leaseExpiresAt <= now) continue;
      if (!n.listening || !n.voiceEdgeReady || !P.isValidSpkiSha256(n.voiceEdgeSpkiSHA256) || !n.origins.length) continue;
      const origins = n.origins.filter((o) => !n.excluded.has(o));
      if (!origins.length) continue;
      out.push({
        nodeId: d.id,
        nodeName: d.name,
        origins,
        spkiSHA256: n.voiceEdgeSpkiSHA256,
        listenPort: d.publicAccess.externalPort ?? d.publicAccess.port,
      });
    }
    return out;
  }

  buildMobileMetadata(status: Transport): MobileEndpointMetadata;
  buildMobileMetadata(): Promise<MobileEndpointMetadata>;
  buildMobileMetadata(status?: Transport): MobileEndpointMetadata | Promise<MobileEndpointMetadata> {
    if (!status) return this.#status().then((s) => this.buildMobileMetadata(s));
    const { devices, env } = this.#o;
    devices.recordLocalMobileSpkiSHA256(status.spkiSHA256, status.candidates);
    const view = this.#o.getDeviceView(), envs = env.listEnvs();
    const cands = status.candidates.filter(C.isDirectMobileEndpoint), sbPub = new Map<string, string[]>(), pubStates: unknown[] = [];
    for (const d of view.devices) {
      if (!d.publicAccess && !(d.kind === "local" && this.#autoIpv6)) continue;
      const n = this.#node(d, envs), { state, effectiveOrigin, verifiedAt, error, errorCode } = n.status;
      pubStates.push([d.id, n.key, state, effectiveOrigin, verifiedAt, error, errorCode]);
      if (d.clusterRole === "standby") sbPub.set(d.id, d.publicAccess?.enabled ? n.origins : []);
      if (state === UNREACH || state === DIS) continue;
      if (d.kind !== "local") {
        // Voice-Edge-only remote nodes MUST NOT advertise general L4 relay routes to mobile clients.
        if (d.publicAccess?.allowRelay === false) continue;
        if (!n.listening || d.status !== "online" || (this.#d.get(d.id)?.leaseExpiresAt ?? 0) <= this.#now()) continue;
      }
      for (const origin of n.origins) if (!n.excluded.has(origin)) cands.push(d.kind === "local" ? { route: "public", origin } : { route: "relay", origin, relayNodeId: d.id, relayNodeName: d.name });
    }
    const ordered = C.orderedCandidates(cands), topo = this.#o.getClusterTopology?.();
    const cluster = { epoch: devices.clusterEpoch, primaryNodeId: devices.primaryNodeId, preferredPrimaryNodeId: devices.preferredPrimaryNodeId };
    const clusterHubs = [
      { nodeId: cluster.primaryNodeId, name: view.hubName, role: "primary" as const, priority: 0, spkiSHA256: status.spkiSHA256, candidates: ordered },
      ...C.standbyMobileHubs(topo, sbPub),
    ];
    const dig = createHash("sha256").update(JSON.stringify([cluster, clusterHubs, topo?.hubs.map((h) => [h.nodeId, h.name, h.role, h.priority, h.online]), pubStates])).digest("hex");
    const endpointRevision = devices.publishMobileEndpointRevision(dig, this.#now(), this.#changed);
    this.#changed = false;
    return { version: 2, hubId: devices.hubId, hubName: view.hubName, spkiSHA256: status.spkiSHA256, cluster, clusterHubs, candidates: ordered, endpointRevision };
  }

  #bgVerify(n: NodeRt, force = false) {
    void this.verifyNodePublicAccess(n.id, { force }).catch((e) => { if (this.#n.get(n.id) === n && !this.#closed) this.#update(n, UNREACH, { error: errMsg(e) }); });
  }
  #clearLocal() { this.#pl = undefined; this.#lb = undefined; this.#o.ingress.clearLocalHubTarget(); }

  async syncLocalPublicIngress(status?: ConnSt) {
    const d = this.#dev("local"), n = this.#node(d);
    if (n.status.state === DIS) { this.#clearLocal(); return this.#o.ingress.releaseIdleListener(); }
    const p = this.#pl;
    if (p?.req.node === n && (!status || !p.req.status || (status.boundPort === p.req.status.boundPort && status.spkiSHA256 === p.req.status.spkiSHA256))) {
      if (status) p.req.status = status;
      return p.promise;
    }
    const req = { node: n, status };
    const promise = this.#installLocal(d, req).finally(() => { if (this.#pl?.req === req) this.#pl = undefined; });
    return (this.#pl = { req, promise }).promise;
  }

  async #installLocal(d: Dev, req: { node: NodeRt; status?: ConnSt }) {
    const { node } = req, sa = ++node.syncAttempt, { connector, ingress } = this.#o;
    const cur = () => !this.#closed && this.#n.get(d.id) === node && sa === node.syncAttempt;
    let bind: { key: string; promise: Promise<void> } | undefined;
    try {
      const s = (req.status ??= await this.#status(req.status));
      if (!cur()) return;
      const port = s.boundPort ?? connector.activeListenPort;
      if (!port || !P.isValidSpkiSha256(s.spkiSHA256)) throw new DeviceConnectionError("手机连接器尚未提供监听端口或身份指纹。", 503, CONN_UNAVAIL);
      const listenPort = d.publicAccess?.port ?? P.DEFAULT_PUBLIC_ACCESS_PORT, key = JSON.stringify([listenPort, port, s.spkiSHA256]);
      if (key !== this.#lb?.key) {
        if (node.listening) { this.#reset(node, true); this.#update(node, START); }
        this.#lb = { key, promise: ingress.setLocalHubTarget({ port, expectedSpkiSHA256: s.spkiSHA256, listenPort, onForward: this.#o.onPublicForward }) };
      }
      await (bind = this.#lb).promise;
      if (!cur() || this.#lb !== bind || node.listening) return;
      if (ingress.firewallStatus) node.status.firewall = node.fw = ingress.firewallStatus;
      node.listening = true; node.portSave = undefined;
      if (node.status.errorCode) this.#update(node, START);
      this.#bgVerify(node);
    } catch (e) {
      if (!cur() || (bind && this.#lb && this.#lb !== bind)) return;
      if (bind === this.#lb) this.#lb = undefined;
      this.#reset(node);
      const code = (e as NodeJS.ErrnoException)?.code, inUse = code === "EADDRINUSE" || code === PORT_IN_USE;
      const errorCode = inUse ? PORT_IN_USE : (code ?? "local_ingress_error"), detail = inUse ? "公网监听端口已被占用。" : errMsg(e);
      this.#update(node, UNREACH, { errorCode, error: detail });
      if (inUse) this.#portConflict(node);
      if (node.autoIpv6) return; // Fail softly for auto-default IPv6 without crashing Hub startup.
      throw new DeviceConnectionError(detail, inUse ? 409 : 503, errorCode);
    }
  }

  disableRelayNode(id: string) {
    const n = this.#n.get(id);
    if (n && n.status.state !== DIS) { n.attempt++; this.#n.delete(id); }
    const prev = this.#d.get(id);
    if (!prev) return;
    const off = prev.enabled ? { ...prev, enabled: false, configRevision: ++this.#rev, leaseExpiresAt: this.#now() } : prev;
    this.#d.set(id, off);
    if (this.#o.env.sendRelayConfig(id, off)) this.#d.delete(id);
    if (![...this.#d.values()].some((d) => d.enabled)) { clearInterval(this.#timer); this.#timer = undefined; }
  }

  async syncRelayNode(id: string, status?: ConnSt) {
    const d = this.#dev(id);
    if (d.kind === "local") return;
    const n = this.#node(d), sa = ++n.syncAttempt;
    const relayOn = Boolean(d.publicAccess?.enabled && d.publicAccess.allowRelay !== false && d.publicRelayCapable);
    const edgeOn = Boolean(d.publicAccess?.enabled && d.publicAccess.allowVoiceEdge === true && d.voiceEdgeCapable);
    if (n.status.state === DIS || (!relayOn && !edgeOn)) return this.disableRelayNode(id);
    if (d.status !== "online") { n.listening = false; n.voiceEdgeReady = false; return; }
    let expectedSpkiSHA256 = "0".repeat(64);
    let directTargets: P.RelayDirectTarget[] = [];
    if (relayOn) {
      let s: ConnSt;
      try { s = await this.#status(status); } catch (e) {
        if (this.#n.get(id) === n && sa === n.syncAttempt) this.#update(n, UNREACH, { error: errMsg(e), errorCode: CONN_UNAVAIL });
        throw e;
      }
      if (this.#closed || this.#n.get(id) !== n || sa !== n.syncAttempt) return;
      expectedSpkiSHA256 = s.spkiSHA256;
      directTargets = C.directRelayTargets(s.candidates);
    }
    const prev = this.#d.get(id);
    if (prev?.enabled && n.rev === prev.configRevision && (
      expectedSpkiSHA256 !== prev.expectedSpkiSHA256 ||
      JSON.stringify(directTargets) !== JSON.stringify(prev.directTargets) ||
      (prev.allowRelay !== false) !== relayOn ||
      (prev.allowVoiceEdge === true) !== edgeOn
    )) {
      n.rev = ++this.#rev; this.#reset(n, true); this.#update(n, START);
    }
    const dir: P.HubRelayConfigDirective = {
      enabled: true, configRevision: n.rev, listenPort: d.publicAccess!.port, hubId: this.#o.devices.hubId,
      expectedSpkiSHA256, directTargets, leaseExpiresAt: this.#now() + 300_000,
      wsRelayPath: "/ws/relay", maxConnections: 64, maxPerIpConnections: 16,
      allowRelay: relayOn, allowVoiceEdge: edgeOn,
    };
    this.#d.set(id, dir);
    if (!this.#o.env.sendRelayConfig(id, dir)) { n.listening = false; n.voiceEdgeReady = false; }
    this.#timer ??= setInterval(() => { void this.syncAllRelays().catch((e) => console.error("Public relay renewal failed", errMsg(e))); }, 120_000).unref();
  }

  onPeerRegistered(id: string) {
    const local = this.#n.get(this.#o.devices.localNodeId);
    if (local && isRelayEnv(this.#o.env.listEnvs().find((e) => e.id === id))) {
      if (local.status.state === UNVER) this.#bgVerify(local, true);
      else if (local.status.state === "verifying" && local.flight) local.reverify = true;
    }
    const remote = this.#n.get(id);
    if (id !== this.#o.devices.localNodeId && remote && remote.status.state !== DIS) {
      remote.listening = false; remote.voiceEdgeReady = false; remote.voiceEdgeSpkiSHA256 = undefined;
      remote.directForwards = undefined; remote.nextProbe = 0;
      if (remote.status.state !== START) this.#update(remote, START);
    }
    return this.syncRelayNode(id);
  }

  async syncAllRelays(status?: ConnSt) {
    if (this.#closed) return;
    const peers = this.#o.getDeviceView().devices.filter((d) => wantsRemoteListener(d) && this.#o.devices.enabled);
    for (const id of this.#d.keys()) if (!peers.some((d) => d.id === id)) this.disableRelayNode(id);
    await Promise.all(peers.map((d) => this.syncRelayNode(d.id, status)));
  }

  onRelayStatus(id: string, rep: P.EnvRelayStatusReport) {
    const n = this.#n.get(id), dir = this.#d.get(id);
    if (this.#closed || !n || !dir?.enabled || rep.configRevision !== n.rev || rep.configRevision !== dir.configRevision || dir.leaseExpiresAt <= this.#now()) return;
    if (rep.state === "listening" && (rep.listenPort === undefined || rep.listenPort === dir.listenPort)) {
      n.directForwards = rep.directForwards;
      n.voiceEdgeReady = rep.voiceEdgeReady === true;
      n.voiceEdgeSpkiSHA256 = rep.voiceEdgeSpkiSHA256;
      if (rep.firewall) n.status.firewall = n.fw = rep.firewall;
      if (!n.listening) {
        n.listening = true; n.portSave = undefined;
        if (dir.allowRelay === false && dir.allowVoiceEdge === true) {
          this.#update(n, n.voiceEdgeReady && P.isValidSpkiSha256(n.voiceEdgeSpkiSHA256) ? "ready" : START,
            n.voiceEdgeReady ? { verifiedAt: this.#now() } : {});
        } else {
          if (n.status.errorCode) { n.nextProbe = 0; this.#update(n, START); }
          this.#bgVerify(n);
        }
      } else if (dir.allowRelay === false && dir.allowVoiceEdge === true && n.status.state === START && n.voiceEdgeReady && P.isValidSpkiSha256(n.voiceEdgeSpkiSHA256)) {
        this.#update(n, "ready", { verifiedAt: this.#now() });
      }
      return n.directForwards;
    }
    n.voiceEdgeReady = false;
    n.voiceEdgeSpkiSHA256 = undefined;
    this.#reset(n);
    const errorCode = rep.errorCode ?? (rep.state === "stopped" ? "relay_stopped" : "relay_error");
    const error = RELAY_ERR[errorCode] ?? rep.error ?? (rep.state === "stopped" ? "中继监听已停止。" : "中继未在配置的端口监听。");
    this.#update(n, UNREACH, { errorCode, error });
    if (errorCode === PORT_IN_USE) this.#portConflict(n);
    else if (errorCode === "backhaul_unavailable" && rep.listenPort === dir.listenPort) n.portSave = undefined;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true; this.#life.abort(); clearInterval(this.#timer);
    this.#d.clear(); this.#clearLocal();
  }
}

interface RelaySession { epoch: string | number; ws: WebSocket; mux: RelayMux; streams: number; relayIpFamily?: P.IpFamily }
const rejectWs = (s: Duplex, status: "401 Unauthorized" | "403 Forbidden") => s.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => s.destroy());
const nonLoopbackFamily = (raw: string | undefined): P.IpFamily | undefined => {
  const norm = raw ? P.normalizeIp(raw) : undefined;
  return norm && norm !== "127.0.0.1" && norm !== "::1" ? P.ipFamilyOf(norm) : undefined;
};

export class RelayHubBridge {
  readonly #wss = new WebSocketServer({
    noServer: true, clientTracking: false, maxPayload: 128 * 1024, perMessageDeflate: false,
    handleProtocols: (ps) => ps.has(P.KULO_RELAY_SUBPROTOCOL) && P.KULO_RELAY_SUBPROTOCOL,
  });
  readonly #s = new Map<string, RelaySession>();
  #gen = 0; #streams = 0; #closed = false;

  constructor(private readonly o: RelayHubBridgeOptions) {
    this.#wss.on("headers", (headers) => { headers.push(`${RELAY_META_HEADER}: 1`); });
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const { devices } = this.o;
    if (this.#closed || !devices.enabled) return rejectWs(socket, "403 Forbidden");
    const tok = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const id = tok && (devices.authenticateRelayEnv ? devices.authenticateRelayEnv(tok) : devices.authenticateEnv(tok));
    if (!id) return rejectWs(socket, "401 Unauthorized");
    const claimed = req.headers["x-kulo-device-id"], protos = req.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim());
    if ((claimed !== undefined && claimed !== id) || !this.#allowed(id) || !protos?.includes(P.KULO_RELAY_SUBPROTOCOL)) return rejectWs(socket, "403 Forbidden");
    const relayIpFamily = this.o.getRelayBackhaulIpFamily?.(req) ?? nonLoopbackFamily(req.socket?.remoteAddress);
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      this.disconnectDevice(id);
      const h = req.headers["x-kulo-relay-epoch"], epoch = typeof h === "string" && h ? h : ++this.#gen;
      const s: RelaySession = { epoch, ws, streams: 0, relayIpFamily, mux: new RelayMux(ws, (meta) => this.#connect(id, s, meta)) };
      this.#s.set(id, s);
      const drop = () => { s.mux.close(); const c = this.#s.get(id); if (c?.epoch === epoch && c.ws === ws) this.#s.delete(id); };
      ws.on("error", drop).once("close", drop);
    });
  }

  #allowed(id: string) { return this.o.devices.enabled && !this.o.devices.isRevoked(id) && this.o.isRelayAllowed(id); }

  #connect(id: string, s: RelaySession, meta?: RelayOpenMeta): RelayUpstream {
    if (!this.#allowed(id)) return { reason: 1 };
    if (s.streams >= 64 || this.#streams >= 128) return { reason: 3 };
    try {
      const port = this.o.getLocalConnectorPort();
      if (!isPort(port)) return { reason: 2 };
      const socket = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
      const forwardMeta: RelayForwardMeta | undefined = meta?.clientIpFamily || s.relayIpFamily
        ? { ...(meta?.clientIpFamily ? { ipFamily: meta.clientIpFamily } : {}), ...(s.relayIpFamily ? { relayIpFamily: s.relayIpFamily } : {}) }
        : undefined;
      socket.once("connect", () => this.o.onRelayForward?.(socket, id, forwardMeta));
      s.streams++; this.#streams++;
      return { socket, release: () => { s.streams--; this.#streams--; } };
    } catch { return { reason: 2 }; }
  }

  hasConnectedRelays() { return [...this.#s.keys()].some((id) => this.isRelayConnected(id)); }
  isRelayConnected(id: string) { const s = this.#s.get(id); return !!s && s.ws.readyState === s.ws.OPEN; }
  disconnectDevice(id: string) { const s = this.#s.get(id); if (!s) return; this.#s.delete(id); s.mux.close(); s.ws.terminate(); }
  close() { if (this.#closed) return; this.#closed = true; for (const id of this.#s.keys()) this.disconnectDevice(id); this.#wss.close(); }
}
