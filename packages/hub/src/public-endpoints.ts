import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  collectDevicePublicIps, probePublicEndpoint, type EnvManager, type PublicIngressManager, type PublicProbeTransport,
} from "@kulo/env";
import {
  DEFAULT_PUBLIC_ACCESS_PORT, PUBLIC_RELAY_CAPABILITY, isValidSpkiSha256,
  type ClusterTopology, type ConnectionRoute, type DeviceInterconnectionView, type DiscoverableRelayCandidate, type EnvNodeDescriptor,
  type EnvPublicProbeResult, type EnvRelayStatusReport, type HubPublicProbeRequest, type HubRelayConfigDirective,
  type InterconnectedDevice, type MobileConnectionMetadata, type MobilePublicProfile,
  type PublicAccessRuntimeStatus, type PublicFirewallStatus,
} from "@kulo/protocol";
import type { DeviceInterconnectionManager } from "./devices.js";
import { DeviceConnectionError } from "./device-helpers.js";
import { KeyedSerialQueue } from "./hub-delivery-coordinator.js";
import type { MobileConnector, MobileConnectorStatus } from "./mobile-connector.js";
import {
  configuredPublicOrigins, directRelayTargets, independentVantage, isDirectMobileEndpoint,
  orderedCandidates, publicHost, publicIps, standbyMobileHubs,
} from "./public-endpoint-candidates.js";
export { buildInvitationPayloadWithQrBudget } from "./mobile-pairing.js";

export interface PublicEndpointOptions extends PublicProbeTransport {
  devices: Pick<DeviceInterconnectionManager, "enabled" | "hubId" | "localNodeId" | "clusterEpoch" |
    "primaryNodeId" | "preferredPrimaryNodeId" | "recordLocalMobileSpkiSHA256" | "publishMobileEndpointRevision" | "isActivePairedPrincipal">;
  env: Pick<EnvManager, "listEnvs" | "sendRelayConfig" | "requestPublicProbe">;
  connector: Pick<MobileConnector, "status" | "activeListenPort">;
  ingress: Pick<PublicIngressManager, "setLocalHubTarget" | "clearLocalHubTarget" | "releaseIdleListener"> & {
    readonly firewallStatus?: PublicFirewallStatus;
  };
  getDeviceView: () => DeviceInterconnectionView;
  getClusterTopology?: () => ClusterTopology | undefined;
  getSshConnectionHost?: (connectionId: string) => string | undefined;
  getLocalPublicIps?: () => string[];
  now?: () => number;
}

export interface PublicEndpointStatus extends PublicAccessRuntimeStatus { errorCode?: string }
export type MobileEndpointMetadata = MobileConnectionMetadata & Required<Pick<MobilePublicProfile, "cluster" | "clusterHubs" | "endpointRevision">> & { version: 2; hubId: string };
type MobileConnectorTransport = Pick<MobileConnectorStatus, "spkiSHA256" | "candidates">;

interface NodeRuntime {
  id: string;
  configKey: string;
  revision: number;
  status: PublicEndpointStatus;
  origins: string[];
  listening: boolean;
  excluded: Set<string>;
  attempt: number;
  syncAttempt: number;
  nextProbe: number;
  firewall?: PublicFirewallStatus;
  flight?: Promise<PublicEndpointStatus>;
  portSave?: PublicPortSave;
}
interface PublicPortSave { fallback: () => Promise<void>; restore(): Promise<void>; restoring?: Promise<void> }
type ProbeState = "ready" | "unreachable" | "unverified_local";
type ProofResult = { state: ProbeState; origin: string; error?: string };
interface LocalBinding { key: string; promise: Promise<void> }
interface LocalSync { node: NodeRuntime; status?: MobileConnectorStatus }
const RENEW_MS = 120_000, LEASE_MS = 300_000, BACKOFF_MS = 10_000;

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function formatUnreachableError(rawError: string, firewall?: PublicFirewallStatus, port?: number): string {
  if (firewall?.state === "manual_required" && firewall.backend && port) {
    return `${rawError}（节点无权限自动配置 ${firewall.backend}，请手动放行 ${port}/tcp）`;
  }
  if (firewall?.state === "error") {
    return `${rawError}（自动配置本机防火墙失败${firewall.error ? `：${firewall.error}` : ""}）`;
  }
  return rawError;
}

export class PublicEndpointsService {
  readonly #key = randomBytes(32);
  readonly #nodes = new Map<string, NodeRuntime>();
  readonly #saves = new KeyedSerialQueue();
  readonly #directives = new Map<string, HubRelayConfigDirective>();
  readonly #lifetime = new AbortController();
  readonly #now: () => number;
  #revision: number;
  #metadataChanged = false;
  #timer?: NodeJS.Timeout;
  #connectorFlight?: Promise<MobileConnectorStatus>;
  #localBinding?: LocalBinding;
  #pendingLocal?: { request: LocalSync; promise: Promise<void> };
  #closed = false;

  constructor(private readonly options: PublicEndpointOptions) {
    this.#now = options.now ?? Date.now;
    this.#revision = this.#now();
  }

  #status(status?: MobileConnectorStatus): Promise<MobileConnectorStatus> {
    if (status) return Promise.resolve(status);
    this.#connectorFlight ??= this.options.connector.status().finally(() => { this.#connectorFlight = undefined; });
    return this.#connectorFlight;
  }

  #device(id: string, view = this.options.getDeviceView()): InterconnectedDevice {
    const device = view.devices.find(d => d.id === (id === "local" ? this.options.devices.localNodeId : id));
    if (!device) throw new DeviceConnectionError("找不到这个设备。", 404, "device_not_found");
    return device;
  }

  #ips(device: InterconnectedDevice, env?: EnvNodeDescriptor): string[] {
    return publicIps(device.kind === "local" ? (this.options.getLocalPublicIps ?? collectDevicePublicIps)() : env?.publicIps);
  }

  #ssh(device: InterconnectedDevice): string | undefined {
    return device.sshConnectionId ? publicHost(this.options.getSshConnectionHost?.(device.sshConnectionId)) : undefined;
  }

  #node(device: InterconnectedDevice, envs = this.options.env.listEnvs()): NodeRuntime {
    const ips = this.#ips(device, envs.find(e => e.id === device.id));
    const config = device.publicAccess;
    const enabled = !!config?.enabled && this.options.devices.enabled && !this.#closed &&
      (device.kind === "local" || (config.allowRelay !== false && (!device.deviceKind || device.deviceKind === "computer")));
    const origins = configuredPublicOrigins(config, config && !config.customHost ? [...ips, this.#ssh(device)] : []);
    const configKey = JSON.stringify([enabled, config, origins]);
    let node = this.#nodes.get(device.id);
    if (node?.configKey !== configKey) {
      const revision = ++this.#revision;
      if (node && (config || node.origins.length || node.status.state !== "disabled")) this.#metadataChanged = true;
      node = { id: device.id, configKey, revision, origins, listening: false, attempt: 0, syncAttempt: 0, nextProbe: 0, excluded: new Set(),
        status: { state: enabled ? "starting" : "disabled", configRevision: revision, effectiveOrigin: origins[0] } };
      this.#nodes.set(device.id, node);
    }
    node.status.detectedPublicIps = ips;
    return node;
  }

  getNodeStatus(id: string, view?: DeviceInterconnectionView): PublicEndpointStatus {
    const device = this.#device(id, view), node = this.#node(device);
    if (device.kind !== "local" && node.status.state !== "disabled" && device.status !== "online") {
      node.listening = false;
      return { ...structuredClone(node.status), state: "unreachable", errorCode: "peer_offline", error: "节点当前离线。" };
    }
    return structuredClone(node.status);
  }

  peekNodeStatus(id: string): PublicEndpointStatus | undefined {
    const node = this.#nodes.get(id === "local" ? this.options.devices.localNodeId : id);
    return node && structuredClone(node.status);
  }

  withNodeSave(id: string, save: () => Promise<void>): Promise<void> {
    return this.#saves.enqueue(id, save);
  }

  // A relay can report its first bind after the HTTP response deadline.
  watchPortSave(id: string, restore: (resumePrevious: () => void) => Promise<void>): PublicPortSave {
    const fallback = this.#nodes.get(id)?.portSave?.fallback;
    const node = this.#node(this.#device(id));
    if (node.portSave) return node.portSave;
    // Restore the preceding request first. If its bind was still pending, retain the last settled configuration.
    const revert = () => restore(() => { if (fallback) this.watchPortSave(id, fallback); });
    const save: PublicPortSave = { fallback: fallback ?? revert, restore: () => save.restoring ??= revert() };
    if (!node.listening && node.status.state !== "disabled") node.portSave = save;
    return save;
  }

  #portConflict(node: NodeRuntime): void {
    const save = node.portSave;
    node.portSave = undefined;
    if (save) void save.restore().catch(error => console.error("Public port configuration rollback failed", message(error)));
  }

  discoverableRelays(view = this.options.getDeviceView()): DiscoverableRelayCandidate[] {
    const envs = this.options.env.listEnvs();
    return view.devices.flatMap(device => {
      if (device.kind === "local" || !this.options.devices.isActivePairedPrincipal(device.id) ||
          device.deviceKind && device.deviceKind !== "computer" || !device.publicRelayCapable ||
          device.publicAccess?.enabled || (device.status !== "online" && !device.sshConnectionId)) return [];
      const ips = this.#ips(device, envs.find(e => e.id === device.id)), sshHost = this.#ssh(device);
      return ips.length || sshHost ? [{ deviceId: device.id, name: device.name, detectedPublicIps: ips,
        ...(sshHost && { sshHost }), defaultPort: DEFAULT_PUBLIC_ACCESS_PORT }] : [];
    });
  }

  computeProbeProof(nonce: string, origin?: string): string | undefined {
    if (typeof nonce !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(nonce)) return;
    return createHmac("sha256", this.#key).update([this.options.devices.hubId, nonce, origin ?? ""].join("\0")).digest("hex");
  }

  #update(node: NodeRuntime, state: PublicEndpointStatus["state"], extra: Partial<PublicEndpointStatus> = {}): void {
    const previous = node.status;
    node.status = { state, configRevision: node.revision, detectedPublicIps: node.status.detectedPublicIps,
      effectiveOrigin: node.origins[0], ...(state !== "disabled" && node.firewall ? { firewall: node.firewall } : {}), ...extra };
    if (previous.state !== state || previous.effectiveOrigin !== node.status.effectiveOrigin ||
        previous.errorCode !== node.status.errorCode || previous.error !== node.status.error ||
        previous.verifiedAt !== node.status.verifiedAt) this.#metadataChanged = true;
  }

  verifyNodePublicAccess(id: string, { force = false }: { force?: boolean } = {}): Promise<PublicEndpointStatus> {
    const view = this.options.getDeviceView(), device = this.#device(id, view), node = this.#node(device);
    if (node.flight) return node.flight;
    if (node.status.state === "disabled" || node.status.errorCode && !node.listening ||
        !force && (node.status.state === "ready" || this.#now() < node.nextProbe)) return Promise.resolve(node.status);
    const attempt = ++node.attempt;
    this.#update(node, "verifying");
    const check = async (): Promise<PublicEndpointStatus> => {
      const results: ProofResult[] = [];
      let failure = "没有可验证的公网地址。";
      try {
        const connector = await this.#status();
        for (const origin of node.origins) {
          if (node.attempt !== attempt || this.#nodes.get(device.id) !== node || this.#closed) break;
          results.push(await this.#probeOrigin(device, node, origin, connector.spkiSHA256, view));
        }
      } catch (error) { failure = message(error); }
      if (this.#closed) return { state: "disabled" };
      const currentDevice = this.options.getDeviceView().devices.find(d => d.id === device.id);
      const current = currentDevice && this.#node(currentDevice);
      if (!current || current !== node || node.attempt !== attempt) return current?.status ?? { state: "disabled" };
      node.excluded = new Set(results.filter(r => r.state === "unreachable").map(r => r.origin));
      const best = results.find(r => r.state === "ready") ?? results.find(r => r.state === "unverified_local") ?? results[0];
      const state = best?.state ?? "unreachable";
      const errorText = state === "unreachable"
        ? formatUnreachableError(best?.error ?? failure, node.firewall, currentDevice.publicAccess?.port)
        : best?.error ?? failure;
      this.#update(node, state, { effectiveOrigin: best?.origin ?? node.origins[0],
        ...(state === "ready" ? { verifiedAt: this.#now() } : { error: errorText }) });
      if (state !== "ready") node.nextProbe = this.#now() + BACKOFF_MS;
      return node.status;
    };
    const flight = check().finally(() => { if (node.flight === flight) node.flight = undefined; });
    node.flight = flight;
    return flight;
  }

  async #probeOrigin(device: InterconnectedDevice, node: NodeRuntime, origin: string, pin: string, view: DeviceInterconnectionView): Promise<ProofResult> {
    const request = (): HubPublicProbeRequest => ({ requestId: randomUUID(), configRevision: node.revision, origin,
      expectedSpkiSHA256: pin, hubId: this.options.devices.hubId, probeNonce: randomBytes(24).toString("base64url"), timeoutMs: 5_000 });
    const verifies = (q: HubPublicProbeRequest, r: EnvPublicProbeResult) => {
      const expected = this.computeProbeProof(q.probeNonce, origin)!;
      return r.ok && r.requestId === q.requestId && r.configRevision === q.configRevision && r.origin === origin &&
        typeof r.proofHmac === "string" && /^[a-f0-9]{64}$/u.test(r.proofHmac) && timingSafeEqual(Buffer.from(expected), Buffer.from(r.proofHmac));
    };
    let error = "未取得公网入口的主脑证明。";
    if (device.kind === "local") {
      const peers = this.options.env.listEnvs().filter(e => e.online && e.kind !== "local" && e.id !== device.id &&
        e.executionKind !== "native-device" && e.capabilities.includes(PUBLIC_RELAY_CAPABILITY)).map(env => {
        const peer = view.devices.find(d => d.id === env.id);
        return { env, external: independentVantage(env, device, node.status.detectedPublicIps ?? [], peer && this.#ssh(peer)) };
      });
      const peer = peers.find(p => p.external) ?? peers[0];
      if (peer) {
        const q = request();
        try {
          const r = await this.options.env.requestPublicProbe(peer.env.id, q);
          if (verifies(q, r)) return { state: "ready", origin };
          if (r.requestId === q.requestId && r.configRevision === q.configRevision && r.origin === origin) {
            error = r.error ?? error;
            if (peer.external) return { origin, state: "unreachable", error };
          }
        } catch (cause) { error = message(cause); } // A disappearing vantage is not evidence against the endpoint.
      }
      return { origin, state: "unverified_local", error: peer ? error : "等待外网验证。" };
    }
    const q = request();
    const r = await probePublicEndpoint(q, this.#lifetime.signal, this.options);
    if (verifies(q, r)) return { origin, state: "ready" };
    return { origin, state: "unreachable", error: r.error ?? error };
  }

  noteExternalAuthenticatedTraffic(externalHost?: string): void {
    if (!externalHost || this.#closed) return;
    const node = this.#nodes.get(this.options.devices.localNodeId);
    if (!this.options.devices.enabled || !node || node.status.state === "disabled" || node.status.errorCode) return;
    let origin: string;
    const authority = externalHost.replace(/^https:\/\//u, "");
    if (/[\s/@\\?#]/u.test(authority) || authority.toLowerCase().split(":")[0] === "p2p.kulo.internal") return;
    try { origin = new URL(`https://${authority}`).origin; }
    catch (error) { if (error instanceof TypeError) return; throw error; }
    if (!node.origins.includes(origin) || node.status.state === "ready" && node.status.effectiveOrigin === origin) return;
    node.attempt++;
    node.excluded.delete(origin);
    this.#update(node, "ready", { effectiveOrigin: origin, verifiedAt: this.#now() });
  }

  /** Match the public host preserved by the TLS connector, including relay ingress. */
  routeForOrigin(origin: string): Extract<ConnectionRoute, "public" | "relay"> | undefined {
    for (const node of this.#nodes.values()) {
      if (node.status.state !== "disabled" && node.origins.includes(origin)) {
        return node.id === this.options.devices.localNodeId ? "public" : "relay";
      }
    }
  }

  buildMobileMetadata(status: MobileConnectorTransport): MobileEndpointMetadata;
  buildMobileMetadata(): Promise<MobileEndpointMetadata>;
  buildMobileMetadata(status?: MobileConnectorTransport): MobileEndpointMetadata | Promise<MobileEndpointMetadata> {
    if (!status) return this.#status().then(s => this.buildMobileMetadata(s));
    const { devices } = this.options;
    devices.recordLocalMobileSpkiSHA256(status.spkiSHA256, status.candidates);
    const view = this.options.getDeviceView(), envs = this.options.env.listEnvs();
    const candidates = status.candidates.filter(isDirectMobileEndpoint);
    const standbyPublicOrigins = new Map<string, string[]>();
    const publicStates = [];
    for (const device of view.devices) {
      if (!device.publicAccess) continue;
      const node = this.#node(device, envs);
      const { state, effectiveOrigin, verifiedAt, error, errorCode } = node.status;
      publicStates.push([device.id, node.configKey, state, effectiveOrigin, verifiedAt, error, errorCode]);
      if (device.clusterRole === "standby") standbyPublicOrigins.set(device.id, device.publicAccess.enabled ? node.origins : []);
      if (node.status.state === "unreachable" || node.status.state === "disabled") continue;
      if (device.kind !== "local" && (!node.listening || device.status !== "online" ||
          (this.#directives.get(device.id)?.leaseExpiresAt ?? 0) <= this.#now())) continue;
      for (const origin of node.origins) if (!node.excluded.has(origin)) candidates.push(device.kind === "local" ? { route: "public", origin } :
        { route: "relay", origin, relayNodeId: device.id, relayNodeName: device.name });
    }
    const ordered = orderedCandidates(candidates);
    const cluster = { epoch: devices.clusterEpoch, primaryNodeId: devices.primaryNodeId, preferredPrimaryNodeId: devices.preferredPrimaryNodeId };
    const topology = this.options.getClusterTopology?.();
    const clusterHubs = [{ nodeId: cluster.primaryNodeId, name: view.hubName, role: "primary" as const, priority: 0,
      spkiSHA256: status.spkiSHA256, candidates: ordered }, ...standbyMobileHubs(topology, standbyPublicOrigins)];
    // Topology timestamps and replica sync progress change independently of endpoint membership.
    const members = topology?.hubs.map(h => [h.nodeId, h.name, h.role, h.priority, h.online]);
    const digest = createHash("sha256").update(JSON.stringify([cluster, clusterHubs, members, publicStates])).digest("hex");
    const endpointRevision = devices.publishMobileEndpointRevision(digest, this.#now(), this.#metadataChanged);
    this.#metadataChanged = false;
    return { version: 2, hubId: devices.hubId, hubName: view.hubName, spkiSHA256: status.spkiSHA256,
      cluster, clusterHubs, candidates: ordered, endpointRevision };
  }

  #backgroundVerify(node: NodeRuntime, force = false): void {
    void this.verifyNodePublicAccess(node.id, { force }).catch(error => {
      if (this.#nodes.get(node.id) === node && !this.#closed) this.#update(node, "unreachable", { error: message(error) });
    });
  }

  #clearLocal(): void {
    this.#pendingLocal = undefined;
    this.#localBinding = undefined;
    this.options.ingress.clearLocalHubTarget();
  }

  async syncLocalPublicIngress(status?: MobileConnectorStatus): Promise<void> {
    const device = this.#device("local"), node = this.#node(device);
    if (node.status.state === "disabled") {
      this.#clearLocal();
      return this.options.ingress.releaseIdleListener();
    }
    const pending = this.#pendingLocal;
    if (pending?.request.node === node && (!status || !pending.request.status ||
        (status.boundPort === pending.request.status.boundPort && status.spkiSHA256 === pending.request.status.spkiSHA256))) {
      if (status) pending.request.status = status;
      return pending.promise;
    }
    const request = { node, status };
    const promise = this.#installLocal(device, request).finally(() => {
      if (this.#pendingLocal?.request === request) this.#pendingLocal = undefined;
    });
    this.#pendingLocal = { request, promise };
    return promise;
  }

  async #installLocal(device: InterconnectedDevice, request: LocalSync): Promise<void> {
    const { node } = request;
    const syncAttempt = ++node.syncAttempt;
    const current = () => !this.#closed && this.#nodes.get(device.id) === node && syncAttempt === node.syncAttempt;
    let binding: LocalBinding | undefined;
    try {
      const observed = await this.#status(request.status);
      const s = request.status ??= observed;
      if (!current()) return;
      const port = s.boundPort ?? this.options.connector.activeListenPort;
      if (!port || !isValidSpkiSha256(s.spkiSHA256)) throw new DeviceConnectionError("手机连接器尚未提供监听端口或身份指纹。", 503, "connector_unavailable");
      const listenPort = device.publicAccess!.port, key = JSON.stringify([listenPort, port, s.spkiSHA256]);
      if (key !== this.#localBinding?.key) {
        if (node.listening) {
          node.listening = false; node.attempt++; node.flight = undefined; node.nextProbe = 0;
          this.#update(node, "starting");
        }
        this.#localBinding = { key, promise: this.options.ingress.setLocalHubTarget({ port, expectedSpkiSHA256: s.spkiSHA256, listenPort }) };
      }
      binding = this.#localBinding;
      await binding.promise;
      if (!current() || this.#localBinding !== binding || node.listening) return;
      node.firewall = this.options.ingress.firewallStatus;
      if (node.firewall) node.status.firewall = node.firewall;
      node.listening = true;
      node.portSave = undefined;
      if (node.status.errorCode) this.#update(node, "starting");
      this.#backgroundVerify(node);
    } catch (error) {
      if (!current()) return;
      if (binding && this.#localBinding && this.#localBinding !== binding) return;
      if (binding === this.#localBinding) this.#localBinding = undefined;
      node.listening = false;
      node.attempt++;
      node.flight = undefined;
      const code = (error as NodeJS.ErrnoException)?.code;
      const inUse = code === "EADDRINUSE" || code === "public_port_in_use";
      const errorCode = inUse ? "public_port_in_use" : code ?? "local_ingress_error";
      const detail = inUse ? "公网监听端口已被占用。" : message(error);
      this.#update(node, "unreachable", { errorCode, error: detail });
      if (inUse) this.#portConflict(node);
      throw new DeviceConnectionError(detail, inUse ? 409 : 503, errorCode);
    }
  }

  disableRelayNode(id: string): void {
    const node = this.#nodes.get(id);
    if (node && node.status.state !== "disabled") { node.attempt++; this.#nodes.delete(id); }
    const previous = this.#directives.get(id);
    if (!previous) return;
    const off = previous.enabled ? { ...previous, enabled: false, configRevision: ++this.#revision, leaseExpiresAt: this.#now() } : previous;
    this.#directives.set(id, off);
    if (this.options.env.sendRelayConfig(id, off)) this.#directives.delete(id);
    if (![...this.#directives.values()].some(d => d.enabled)) { clearInterval(this.#timer); this.#timer = undefined; }
  }

  async syncRelayNode(id: string, status?: MobileConnectorStatus): Promise<void> {
    const device = this.#device(id);
    if (device.kind === "local") return;
    const node = this.#node(device);
    const syncAttempt = ++node.syncAttempt;
    if (node.status.state === "disabled" || !device.publicRelayCapable) { this.disableRelayNode(id); return; }
    if (device.status !== "online") { node.listening = false; return; }
    let s: MobileConnectorStatus;
    try { s = await this.#status(status); }
    catch (error) {
      if (this.#nodes.get(id) === node && syncAttempt === node.syncAttempt) this.#update(node, "unreachable", { error: message(error), errorCode: "connector_unavailable" });
      throw error;
    }
    if (this.#closed || this.#nodes.get(id) !== node || syncAttempt !== node.syncAttempt) return;
    const previous = this.#directives.get(id), directTargets = directRelayTargets(s.candidates);
    if (previous?.enabled && node.revision === previous.configRevision &&
        (s.spkiSHA256 !== previous.expectedSpkiSHA256 || JSON.stringify(directTargets) !== JSON.stringify(previous.directTargets))) {
      node.revision = ++this.#revision;
      node.listening = false; node.attempt++; node.flight = undefined; node.nextProbe = 0;
      this.#update(node, "starting");
    }
    const directive: HubRelayConfigDirective = { enabled: true, configRevision: node.revision, listenPort: device.publicAccess!.port,
      hubId: this.options.devices.hubId, expectedSpkiSHA256: s.spkiSHA256, directTargets,
      leaseExpiresAt: this.#now() + LEASE_MS, wsRelayPath: "/ws/relay", maxConnections: 64, maxPerIpConnections: 16 };
    this.#directives.set(id, directive);
    if (!this.options.env.sendRelayConfig(id, directive)) node.listening = false;
    this.#timer ??= setInterval(() => { void this.syncAllRelays().catch(error => console.error("Public relay renewal failed", message(error))); }, RENEW_MS).unref();
  }

  onPeerRegistered(id: string): Promise<void> {
    const local = this.#nodes.get(this.options.devices.localNodeId);
    const env = this.options.env.listEnvs().find(e => e.id === id);
    if (local?.status.state === "unverified_local" && env?.online && env.executionKind !== "native-device" &&
        env.capabilities.includes(PUBLIC_RELAY_CAPABILITY)) this.#backgroundVerify(local, true);
    const remote = this.#nodes.get(id);
    if (id !== this.options.devices.localNodeId && remote && remote.status.state !== "disabled") {
      remote.listening = false;
      remote.nextProbe = 0;
      if (remote.status.state !== "starting") this.#update(remote, "starting");
    }
    return this.syncRelayNode(id);
  }

  async syncAllRelays(status?: MobileConnectorStatus): Promise<void> {
    if (this.#closed) return;
    const peers = this.options.getDeviceView().devices.filter(d => d.kind !== "local" && d.publicAccess?.enabled &&
      d.publicAccess.allowRelay !== false && this.options.devices.enabled);
    for (const id of this.#directives.keys()) if (!peers.some(device => device.id === id)) this.disableRelayNode(id);
    await Promise.all(peers.map(device => this.syncRelayNode(device.id, status)));
  }

  onRelayStatus(id: string, report: EnvRelayStatusReport): void {
    const node = this.#nodes.get(id), directive = this.#directives.get(id);
    if (this.#closed || !node || !directive?.enabled || report.configRevision !== node.revision ||
        report.configRevision !== directive.configRevision || directive.leaseExpiresAt <= this.#now()) return;
    if (report.state === "listening" && (report.listenPort === undefined || report.listenPort === directive.listenPort)) {
      if (report.firewall) {
        node.firewall = report.firewall;
        node.status.firewall = report.firewall;
      }
      if (!node.listening) {
        node.listening = true;
        node.portSave = undefined;
        if (node.status.errorCode) { node.nextProbe = 0; this.#update(node, "starting"); }
        this.#backgroundVerify(node);
      }
    } else {
      node.listening = false;
      node.attempt++;
      node.flight = undefined;
      const errorCode = report.errorCode ?? (report.state === "stopped" ? "relay_stopped" : "relay_error");
      const error = errorCode === "public_port_in_use" ? "中继公网监听端口已被占用。" :
        errorCode === "backhaul_unavailable" ? "中继无法连接主脑。" :
        report.error ?? (report.state === "stopped" ? "中继监听已停止。" : "中继未在配置的端口监听。");
      this.#update(node, "unreachable", { errorCode, error });
      if (errorCode === "public_port_in_use") this.#portConflict(node);
      else if (errorCode === "backhaul_unavailable" && report.listenPort === directive.listenPort) node.portSave = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifetime.abort();
    clearInterval(this.#timer);
    // A promoted peer may be taking over its existing listener. Its last lease expires independently.
    this.#directives.clear();
    this.#clearLocal();
  }
}
