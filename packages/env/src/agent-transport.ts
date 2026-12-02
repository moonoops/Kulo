import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { isIP } from "node:net";
import os from "node:os";
import WebSocket from "ws";
import {
  BUILTIN_MEMORY_SYNC_CAPABILITY, CLUSTER_FAILOVER_CAPABILITY, CONNECTORS_CAPABILITY,
  PUBLIC_RELAY_CAPABILITY, STREAM_RESUME_CAPABILITY, TRUSTED_HOST_EXECUTION_CAPABILITY,
  WARM_STANDBY_CAPABILITY, isClusterTopology, isPeerConnectionEndpoint, isValidSpkiSha256, validatePublicHost,
  type EnvPublicProbeResult, type EnvToHubControlMessage, type HubPublicProbeRequest,
  type ClusterTopology, type HubRelayConfigDirective, type HubToEnvControlMessage, type PeerConnectionEndpoint, type StreamResumeState,
} from "@kulo/protocol";
import { collectDeviceSystemInfo } from "./device-info.js";
import { collectDevicePublicIps } from "./device-network.js";
import { EXTERNAL_AGENT_NODE_CAPABILITIES } from "./external-agents.js";
import { workerIsolationCapabilities } from "./isolation.js";
import { createPinnedWebSocket, pinnedFetch } from "./pinned-tls.js";

export const PUSH_V2_SYNC_CAPABILITY = "push-v2" as const;

export interface AgentTransportTarget {
  wsUrl: string;
  spkiSHA256?: string;
}

export type AgentTransportSelector = (signal: AbortSignal) => Promise<AgentTransportTarget>;

/** A new dial owns selection only after the previous socket and any prior-Hub cleanup have drained. */
export class AgentTransportDialer {
  #attempt?: { controller: AbortController; selecting: boolean };
  #draining?: Promise<void>;
  #target: AgentTransportTarget;

  constructor(target: AgentTransportTarget, private readonly select?: AgentTransportSelector) {
    this.#target = target;
  }

  get target(): Readonly<AgentTransportTarget> { return this.#target; }
  get drained(): Promise<void> | undefined { return this.#draining; }
  get selecting(): boolean { return this.#attempt?.selecting ?? false; }

  cancel(): void {
    const attempt = this.#attempt;
    this.#attempt = undefined;
    attempt?.controller.abort();
  }

  retire(ws: WebSocket | null, switchingPrimary: boolean, cleanup?: Promise<void>): void {
    this.cancel();
    const previous = this.#draining;
    const closed = ws && ws.readyState !== WebSocket.CLOSED ? new Promise<void>((resolve) => {
      // A broken old path may never finish its close handshake. Leave time for stream resume.
      const timeout = setTimeout(() => ws.terminate(), 500).unref();
      ws.once("close", () => { clearTimeout(timeout); resolve(); });
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) {
        // The Hub treats 1000 as a revocation of all streams. 1012 enters its resume window.
        if (switchingPrimary) ws.close(1000, "Leaving Hub");
        else ws.close(1012, "Changing Env route");
      }
    }) : undefined;
    if (!closed && !cleanup) return;
    const draining = Promise.allSettled([previous, closed, cleanup]).then((results) => {
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    });
    this.#draining = draining;
    const clear = () => { if (this.#draining === draining) this.#draining = undefined; };
    void draining.then(clear, clear);
  }

  async dial(
    explicit: AgentTransportTarget | undefined, timeoutMs: number,
    connected: (ws: WebSocket) => void, failed: (error: Error) => void,
  ): Promise<void> {
    this.cancel();
    const attempt = { controller: new AbortController(), selecting: false };
    const { signal } = attempt.controller;
    this.#attempt = attempt;
    if (explicit) this.#target = explicit;
    try {
      if (this.#draining) await this.#draining;
      if (signal.aborted) return;
      attempt.selecting = !explicit && this.select !== undefined;
      const target = explicit ?? (this.select ? await this.select(signal) : this.#target);
      if (signal.aborted) return;
      attempt.selecting = false;
      this.#target = target;
      const ws = target.spkiSHA256 !== undefined && new URL(target.wsUrl).protocol === "wss:"
        ? createPinnedWebSocket(target.wsUrl, { expectedSpkiSHA256: target.spkiSHA256, timeoutMs })
        : new WebSocket(target.wsUrl, timeoutMs > 0 ? { handshakeTimeout: timeoutMs } : {});
      connected(ws);
    } catch (error) {
      if (!signal.aborted) failed(error instanceof Error ? error : new Error("Could not connect to Hub", { cause: error }));
    } finally {
      if (this.#attempt === attempt) this.#attempt = undefined;
    }
  }
}

type HubRegistered = Extract<HubToEnvControlMessage, { type: "hub.registered" }>;
type HubRegistrationMetadata = Pick<HubRegistered, "hubId" | "hubSpkiSHA256" | "hubEndpoints">;

export interface AgentHubRegistrationCallbacks {
  onHubRegistration?: (registration: HubRegistrationMetadata) => void;
  onHubEndpoints?: (endpoints: PeerConnectionEndpoint[]) => void;
  onRelayConfig?: (directive: HubRelayConfigDirective) => void;
  onClusterTopology?: (topology: ClusterTopology) => void;
  onStandbyAuth?: (standby: { enabled: boolean; syncToken: string }) => void;
}

export function notifyHubRegistration(
  message: HubRegistered, options: AgentHubRegistrationCallbacks, current: () => boolean,
): void {
  if (!current()) return;
  const { hubId, hubSpkiSHA256, hubEndpoints, cluster } = message;
  const metadata: HubRegistrationMetadata = {};
  if (typeof hubId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(hubId)) metadata.hubId = hubId;
  if (isValidSpkiSha256(hubSpkiSHA256)) metadata.hubSpkiSHA256 = hubSpkiSHA256;
  if (Array.isArray(hubEndpoints) && hubEndpoints.length <= 64 && hubEndpoints.every(isPeerConnectionEndpoint)) metadata.hubEndpoints = hubEndpoints;
  options.onHubRegistration?.(metadata);
  if (metadata.hubEndpoints && current()) options.onHubEndpoints?.(metadata.hubEndpoints);
  if (isClusterTopology(cluster) && (!metadata.hubId || cluster.hubId === metadata.hubId) && current()) options.onClusterTopology?.(cluster);
  if (message.relayConfig && current()) options.onRelayConfig?.(message.relayConfig);
  if (message.standby && current()) options.onStandbyAuth?.(message.standby);
}

export interface AgentRegistrationOptions {
  /** Unique environment ID, e.g. `macbook`, `mac-mini`, `workstation`. */
  envId: string;
  /** Human-readable label shown in UI. */
  name?: string;
  /** Node-specific credential; never use the Hub management token. */
  authToken?: string;
  /** Optional extra capability tags, e.g. `["macos-gui"]`. */
  capabilities?: string[];
  /** Local HTTP listen port for cluster topology advertisement. */
  getListenPort?: () => number | undefined;
  mobileSpkiSHA256?: string;
  /** Reads the current listener identity for each registration, including when it has been disabled. */
  getMobileSpkiSHA256?: () => string | undefined;
  /** True only for full Desktop / CLI runtimes capable of promoting to Active Hub. */
  warmStandbyCapable?: boolean;
  /** Current cluster epoch known by this peer. */
  getClusterEpoch?: () => number | undefined;
  /** Base64url X25519 public key for Standby encrypted replication. */
  getStandbyPublicKey?: () => string | undefined;
  /** Base64url Ed25519 public key for cluster node identity verification. */
  getIdentityPublicKey?: () => string | undefined;
}

export function buildPiEnvRegistration(options: AgentRegistrationOptions, state: {
  rootDir: string;
  hubInstanceId?: string;
  activeStreams: StreamResumeState[];
  browserAvailable: boolean;
  computerCapabilities: readonly string[];
}): Extract<EnvToHubControlMessage, { type: "env.register" }> {
  const detectedCapabilities = ["flow-browser", "agent-browser", "agent-browser-v2", "agent-desktop", PUSH_V2_SYNC_CAPABILITY];
  const capabilities = [...new Set([
    "fs", "bash",
    ...(process.platform === "darwin" ? ["macos-gui", CONNECTORS_CAPABILITY] : []),
    STREAM_RESUME_CAPABILITY, CLUSTER_FAILOVER_CAPABILITY, TRUSTED_HOST_EXECUTION_CAPABILITY,
    PUBLIC_RELAY_CAPABILITY,
    ...(options.warmStandbyCapable ? [WARM_STANDBY_CAPABILITY, BUILTIN_MEMORY_SYNC_CAPABILITY, PUSH_V2_SYNC_CAPABILITY] : []),
    ...EXTERNAL_AGENT_NODE_CAPABILITIES,
    "host-actions",
    ...workerIsolationCapabilities(),
    ...(options.capabilities ?? []).filter((tag) => !detectedCapabilities.includes(tag)),
    ...(state.browserAvailable ? ["flow-browser"] : []),
    ...state.computerCapabilities,
  ])];
  const listenPort = options.getListenPort?.();
  const clusterEpoch = options.getClusterEpoch?.();
  const standbyPublicKey = options.getStandbyPublicKey?.();
  const identityPublicKey = options.getIdentityPublicKey?.();
  const mobileSpkiSHA256 = options.getMobileSpkiSHA256 ? options.getMobileSpkiSHA256() : options.mobileSpkiSHA256;
  return {
    type: "env.register",
    envId: options.envId,
    name: options.name ?? `${options.envId} (${os.hostname()})`,
    rootDir: state.rootDir,
    platform: process.platform,
    arch: process.arch,
    capabilities,
    token: options.authToken,
    info: collectDeviceSystemInfo(),
    publicIps: collectDevicePublicIps(),
    ...(state.hubInstanceId ? { hubInstanceId: state.hubInstanceId } : {}),
    ...(state.activeStreams.length ? { activeStreams: state.activeStreams } : {}),
    ...(listenPort !== undefined ? { listenPort } : {}),
    ...(mobileSpkiSHA256 !== undefined ? { mobileSpkiSHA256 } : {}),
    ...(clusterEpoch !== undefined ? { clusterEpoch } : {}),
    ...(standbyPublicKey ? { standbyPublicKey } : {}),
    ...(identityPublicKey ? { identityPublicKey } : {}),
  };
}

function publicProbeAddress({ address, family }: LookupAddress): LookupAddress {
  // The shared validator classifies each literal and canonicalizes IPv4-mapped IPv6 to the actual IPv4 route.
  const literal = validatePublicHost(address);
  if (isIP(address) !== family || !literal.ok || literal.kind === "domain") {
    throw new Error("Public probe DNS must resolve exclusively to public IP addresses");
  }
  return { address: literal.host, family: literal.kind === "ipv4" ? 4 : 6 };
}

export interface PublicProbeTransport {
  lookup?: (host: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>;
  fetchPinned?: typeof pinnedFetch;
}

async function fetchProbeProof(request: HubPublicProbeRequest, target: URL, peer: LookupAddress, signal: AbortSignal, fetchPinned: typeof pinnedFetch): Promise<string> {
  const response = await fetchPinned(target, {
    method: "GET", redirect: "error", signal,
    headers: {
      "X-Kulo-Hub-Id": request.hubId,
      "X-Kulo-Mobile-Protocol": "2",
      "X-Kulo-Probe-Nonce": request.probeNonce,
    },
  }, {
    expectedSpkiSHA256: request.expectedSpkiSHA256, nodeId: request.hubId, timeoutMs: request.timeoutMs, signal,
    // The request URL still supplies the HTTP Host and TLS servername. Only the dialed IP is fixed.
    lookup: (_hostname, options, callback) => {
      if (options.all) callback(null, [peer]);
      else callback(null, peer.address, peer.family);
    },
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`Public probe returned HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || ("ok" in body && body.ok === false) || !("hubId" in body) || body.hubId !== request.hubId) {
    throw new Error("Public endpoint did not return a proof for the requested Hub");
  }
  const proof = response.headers.get("x-kulo-probe-proof") ?? ("proofHmac" in body ? body.proofHmac : undefined);
  if (typeof proof !== "string" || !proof.trim()) throw new Error("Public endpoint did not return a challenge proof");
  return proof;
}

export async function probePublicEndpoint(request: HubPublicProbeRequest, connectionSignal?: AbortSignal, transport: PublicProbeTransport = {}): Promise<EnvPublicProbeResult> {
  const started = performance.now();
  const result: EnvPublicProbeResult = {
    requestId: request.requestId, configRevision: request.configRevision, origin: request.origin, ok: false,
  };
  const lifetime = new AbortController();
  const signal = connectionSignal ? AbortSignal.any([lifetime.signal, connectionSignal]) : lifetime.signal;
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!isPeerConnectionEndpoint({ route: "public", origin: request.origin })) throw new Error("Invalid HTTPS public probe origin");
    if (!isValidSpkiSha256(request.expectedSpkiSHA256)) throw new Error("Invalid public probe SPKI pin");
    if (typeof request.hubId !== "string" || !request.hubId.trim() ||
        typeof request.probeNonce !== "string" || !request.probeNonce.trim()) {
      throw new Error("Missing public probe Hub identity or nonce");
    }
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > 2_147_483_647) {
      throw new Error("Invalid public probe timeout");
    }
    signal.throwIfAborted();
    timer = setTimeout(() => lifetime.abort(new Error("Public endpoint probe timed out")), request.timeoutMs).unref();
    const aborted = once(signal, "abort").then(() => { throw signal.reason; });
    const target = new URL("/api/mobile/info", request.origin);
    const hostname = target.hostname.replace(/^\[|\]$/gu, "");
    // getaddrinfo cannot be canceled. A late DNS answer must never start a dial after the deadline.
    const resolve = transport.lookup ?? ((host: string) => lookup(host, { all: true, verbatim: true }));
    const addresses = await Promise.race([resolve(hostname, { all: true, verbatim: true }), aborted]);
    const [peer] = addresses.map(publicProbeAddress);
    if (!peer) throw new Error("Public probe DNS returned no addresses");
    signal.throwIfAborted();
    result.resolvedIp = peer.address;
    result.addressFamily = peer.family === 4 ? "ipv4" : "ipv6";
    result.proofHmac = await Promise.race([fetchProbeProof(request, target, peer, signal, transport.fetchPinned ?? pinnedFetch), aborted]);
    result.ok = true;
  } catch (error) {
    result.error = error instanceof Error ? error.message : "Public endpoint probe failed";
  } finally {
    clearTimeout(timer);
    lifetime.abort();
  }
  result.rttMs = Math.round(performance.now() - started);
  return result;
}
