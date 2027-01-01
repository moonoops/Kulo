import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { isIP } from "node:net";
import os from "node:os";
import WebSocket from "ws";
import * as P from "@kulo/protocol";
import { buildNodeCapabilities } from "./agent-stream-spawn.js";
import type { ComputerUseService } from "./computer-use.js";
import { collectDeviceSystemInfo } from "./device-info.js";
import { collectDevicePublicIps } from "./device-network.js";
import { createPinnedWebSocket, pinnedFetch, verifyPinnedTarget } from "./pinned-tls.js";
import { ENV_ID_RE, HEX_32_RE, errMsg, omitUndefined, type EnvMsg, type HubMsg } from "./rpc-channel.js";

export const PUSH_V2_SYNC_CAPABILITY = "push-v2" as const;
export interface AgentTransportTarget { wsUrl: string; spkiSHA256?: string; }
export type AgentTransportSelector = (signal: AbortSignal) => Promise<AgentTransportTarget>;

const DETECTED_CAPS = new Set([
  "agent-browser", "agent-browser-v2", P.BROWSER_LIVE_CAPABILITY, "agent-desktop", P.ARTIFACT_PREVIEW_CAPABILITY,
  PUSH_V2_SYNC_CAPABILITY, P.MANAGED_FILE_WRITE_PROTECTION,
]);

export class AgentTransportDialer {
  #attempt?: { controller: AbortController; selecting: boolean };
  #draining?: Promise<void>;
  #target: AgentTransportTarget;
  constructor(target: AgentTransportTarget, private readonly select?: AgentTransportSelector) { this.#target = target; }

  get target(): Readonly<AgentTransportTarget> { return this.#target; }
  get drained(): Promise<void> | undefined { return this.#draining; }
  get selecting(): boolean { return this.#attempt?.selecting ?? false; }
  cancel(): void { const a = this.#attempt; this.#attempt = undefined; a?.controller.abort(); }

  retire(ws: WebSocket | null, switchingPrimary: boolean, cleanup?: Promise<void>): void {
    this.cancel();
    const prev = this.#draining;
    const closed = ws && ws.readyState !== WebSocket.CLOSED ? new Promise<void>((resolve) => {
      const timeout = setTimeout(() => ws.terminate(), 500).unref();
      ws.once("close", () => { clearTimeout(timeout); resolve(); });
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.close(switchingPrimary ? 1000 : 1012, switchingPrimary ? "Leaving Hub" : "Changing Env route");
    }) : undefined;
    if (!closed && !cleanup) return;
    const draining = Promise.allSettled([prev, closed, cleanup]).then((res) => { const f = res.find((r) => r.status === "rejected"); if (f) throw f.reason; });
    this.#draining = draining;
    const clear = () => { if (this.#draining === draining) this.#draining = undefined; };
    void draining.then(clear, clear);
  }

  async dial(explicit: AgentTransportTarget | undefined, timeoutMs: number, connected: (ws: WebSocket) => void, failed: (err: Error) => void): Promise<void> {
    this.cancel();
    const attempt = { controller: new AbortController(), selecting: false }, { signal } = attempt.controller;
    this.#attempt = attempt;
    if (explicit) this.#target = explicit;
    try {
      if (this.#draining) await this.#draining;
      if (signal.aborted) return;
      attempt.selecting = !explicit && this.select !== undefined;
      const target = explicit ?? (this.select ? await this.select(signal) : this.#target);
      if (signal.aborted) return;
      attempt.selecting = false; this.#target = target;
      connected(target.spkiSHA256 !== undefined && new URL(target.wsUrl).protocol === "wss:"
        ? createPinnedWebSocket(target.wsUrl, { expectedSpkiSHA256: target.spkiSHA256, timeoutMs })
        : new WebSocket(target.wsUrl, timeoutMs > 0 ? { handshakeTimeout: timeoutMs } : {}));
    } catch (err) {
      if (!signal.aborted) failed(err instanceof Error ? err : new Error("Could not connect to Hub", { cause: err }));
    } finally { if (this.#attempt === attempt) this.#attempt = undefined; }
  }
}

export class WsLivenessMonitor {
  #lastInboundAt = 0; #livenessTimer: NodeJS.Timeout | null = null; #probeTimer: NodeJS.Timeout | null = null;
  constructor(
    private readonly idleMs: number, private readonly timeoutMs: number,
    private readonly isCurrent: (ws: WebSocket) => boolean, private readonly isRegistered: () => boolean,
    private readonly log: (msg: string) => void,
  ) {}

  clearProbe(): void { if (this.#probeTimer) { clearTimeout(this.#probeTimer); this.#probeTimer = null; } }
  clear(): void { if (this.#livenessTimer) { clearInterval(this.#livenessTimer); this.#livenessTimer = null; } this.clearProbe(); }
  recordActivity(ws: WebSocket): void { if (this.isCurrent(ws)) { this.#lastInboundAt = Date.now(); if (this.isRegistered()) this.clearProbe(); } }

  armProbeTimeout(ws: WebSocket, reason: string): void {
    if (!this.isCurrent(ws) || this.timeoutMs <= 0 || this.#probeTimer) return;
    this.#probeTimer = setTimeout(() => {
      if (!this.isCurrent(ws)) return;
      this.#probeTimer = null;
      if (ws.readyState !== WebSocket.CLOSED) { this.log(`${reason}; reconnecting...`); ws.terminate(); }
    }, this.timeoutMs).unref();
  }

  sendProbe(ws: WebSocket, opts: { forcePing?: boolean; reason?: string } = {}): void {
    if (!this.isCurrent(ws) || ws.readyState !== WebSocket.OPEN) return;
    const probing = Boolean(this.#probeTimer);
    this.armProbeTimeout(ws, opts.reason ?? "Hub connection heartbeat timed out");
    if (probing && !opts.forcePing) return;
    const onFail = (m: string) => { if (this.isCurrent(ws)) { this.log(`Hub ping failed (${m}); reconnecting...`); ws.terminate(); } };
    try { ws.ping(undefined, undefined, (err) => { if (err) onFail(err.message); }); } catch (err) { onFail(errMsg(err, String(err))); }
  }

  startWatch(ws: WebSocket): void {
    this.clear(); this.#lastInboundAt = Date.now();
    if (this.idleMs <= 0) return;
    const every = Math.min(5_000, Math.max(25, Math.floor(this.idleMs / 2)));
    this.#livenessTimer = setInterval(() => {
      if (this.isCurrent(ws) && ws.readyState === WebSocket.OPEN) {
        const elapsed = Date.now() - this.#lastInboundAt;
        if (elapsed < 0 || elapsed >= this.idleMs) this.sendProbe(ws);
      }
    }, every).unref();
  }
}

interface PreviewEntry { ws: WebSocket; target: P.ComputerPreviewTarget; stop: () => void; pending?: P.ComputerPreviewUpdate; flushTimer?: NodeJS.Timeout; }

export class AgentPreviewRelay {
  readonly #previews = new Map<string, PreviewEntry>();
  #drop(id: string, p: PreviewEntry): void { this.#previews.delete(id); if (p.flushTimer) clearTimeout(p.flushTimer); p.stop(); }

  subscribe(
    ws: WebSocket, subscriptionId: string, target: P.ComputerPreviewTarget, computer: ComputerUseService,
    isLive: (w: WebSocket) => boolean, send: (w: WebSocket, msg: P.EnvToHubControlMessage) => void,
    quality?: P.ComputerPreviewQuality,
  ): void {
    if (!isLive(ws) || typeof subscriptionId !== "string" || !HEX_32_RE.test(subscriptionId) ||
        !P.isComputerPreviewTarget(target) || this.#previews.has(subscriptionId)) return;
    if (this.#previews.size >= 16) {
      send(ws, { type: "env.computer_preview", subscriptionId, update: { state: "unavailable", message: "预览数量已达上限" } }); return;
    }
    const p: PreviewEntry = { ws, target: { ...target }, stop: () => {} };
    this.#previews.set(subscriptionId, p);
    const active = () => this.#previews.get(subscriptionId) === p && isLive(ws);
    const flush = () => {
      p.flushTimer = undefined;
      if (!active() || !p.pending) { p.pending = undefined; return; }
      if (ws.bufferedAmount > P.COMPUTER_PREVIEW_MAX_DATA) { p.flushTimer = setTimeout(flush, 100).unref(); return; }
      const update = p.pending; p.pending = undefined;
      send(ws, { type: "env.computer_preview", subscriptionId, update });
    };
    try {
      p.stop = computer.subscribePreview(target, (u) => {
        if (!active() || !P.isComputerPreviewUpdate(u)) return;
        if (u.frame) { p.pending = u; if (!p.flushTimer) flush(); return; }
        if (u.state !== "live") { p.pending = undefined; if (p.flushTimer) { clearTimeout(p.flushTimer); p.flushTimer = undefined; } }
        send(ws, { type: "env.computer_preview", subscriptionId, update: u });
      }, quality ? { quality } : undefined);
    } catch {
      this.#drop(subscriptionId, p);
      send(ws, { type: "env.computer_preview", subscriptionId, update: { state: "unavailable", message: "无法订阅设备画面" } });
    }
  }

  setQuality(ws: WebSocket, id: string, quality: P.ComputerPreviewQuality, computer: ComputerUseService): void {
    const p = this.#previews.get(id);
    if (p?.ws === ws) computer.setPreviewQuality(p.target, quality);
  }

  unsubscribe(ws: WebSocket, id: string): void { const p = this.#previews.get(id); if (p?.ws === ws) this.#drop(id, p); }
  clearForWs(ws: WebSocket): void { for (const [id, p] of this.#previews) if (p.ws === ws) this.#drop(id, p); }
}

type HubRegMeta = Pick<HubMsg<"hub.registered">, "hubId" | "hubSpkiSHA256" | "hubEndpoints">;
export interface AgentHubRegistrationCallbacks {
  onHubRegistration?: (registration: HubRegMeta) => void; onHubEndpoints?: (endpoints: P.PeerConnectionEndpoint[]) => void;
  onRelayConfig?: (directive: P.HubRelayConfigDirective) => void; onClusterTopology?: (topology: P.ClusterTopology) => void;
  onStandbyAuth?: (standby: { enabled: boolean; syncToken: string }) => void;
}

export function notifyHubRegistration(msg: HubMsg<"hub.registered">, opts: AgentHubRegistrationCallbacks, current: () => boolean): void {
  if (!current()) return;
  const meta: HubRegMeta = omitUndefined({
    hubId: typeof msg.hubId === "string" && ENV_ID_RE.test(msg.hubId) ? msg.hubId : undefined,
    hubSpkiSHA256: P.isValidSpkiSha256(msg.hubSpkiSHA256) ? msg.hubSpkiSHA256 : undefined,
    hubEndpoints: Array.isArray(msg.hubEndpoints) && msg.hubEndpoints.length <= 64 && msg.hubEndpoints.every(P.isPeerConnectionEndpoint)
      ? msg.hubEndpoints : undefined,
  });
  opts.onHubRegistration?.(meta);
  if (meta.hubEndpoints && current()) opts.onHubEndpoints?.(meta.hubEndpoints);
  if (P.isClusterTopology(msg.cluster) && (!meta.hubId || msg.cluster.hubId === meta.hubId) && current()) opts.onClusterTopology?.(msg.cluster);
  if (msg.relayConfig && current()) opts.onRelayConfig?.(msg.relayConfig);
  if (msg.standby && current()) opts.onStandbyAuth?.(msg.standby);
}

export interface AgentRegistrationOptions {
  envId: string; name?: string; authToken?: string; capabilities?: string[];
  getListenPort?: () => number | undefined; mobileSpkiSHA256?: string; getMobileSpkiSHA256?: () => string | undefined;
  warmStandbyCapable?: boolean; getClusterEpoch?: () => number | undefined;
  getStandbyPublicKey?: () => string | undefined; getIdentityPublicKey?: () => string | undefined;
  updateMode?: P.DeviceUpdateMode; remoteUpdateCapable?: boolean;
  headlessReceipt?: P.HeadlessReleaseReceipt;
  macInventoryHash?: string;
}

export function buildPiEnvRegistration(
  opts: AgentRegistrationOptions,
  state: { rootDir: string; hubInstanceId?: string; activeStreams: P.StreamResumeState[]; computerCapabilities: readonly string[] },
): EnvMsg<"env.register"> {
  const capabilities = buildNodeCapabilities({
    macosCap: "macos-gui", computerCapabilities: state.computerCapabilities,
    extra: [
      P.STREAM_RESUME_CAPABILITY, P.CLUSTER_FAILOVER_CAPABILITY, P.PUBLIC_RELAY_CAPABILITY, P.PUBLIC_VOICE_EDGE_CAPABILITY,
      ...(opts.warmStandbyCapable ? [P.WARM_STANDBY_CAPABILITY, P.BUILTIN_MEMORY_SYNC_CAPABILITY, PUSH_V2_SYNC_CAPABILITY] : []),
      ...(opts.remoteUpdateCapable ? [P.REMOTE_UPDATE_CAPABILITY] : []),
      ...(opts.capabilities ?? []).filter((t) => !DETECTED_CAPS.has(t)),
    ],
  });
  return omitUndefined({
    type: "env.register" as const, envId: opts.envId, name: opts.name ?? `${opts.envId} (${os.hostname()})`,
    rootDir: state.rootDir, platform: process.platform, arch: process.arch, capabilities, token: opts.authToken,
    info: collectDeviceSystemInfo(), publicIps: collectDevicePublicIps(), hubInstanceId: state.hubInstanceId || undefined,
    activeStreams: state.activeStreams.length ? state.activeStreams : undefined, listenPort: opts.getListenPort?.(),
    mobileSpkiSHA256: opts.getMobileSpkiSHA256 ? opts.getMobileSpkiSHA256() : opts.mobileSpkiSHA256,
    clusterEpoch: opts.getClusterEpoch?.(), standbyPublicKey: opts.getStandbyPublicKey?.() || undefined,
    identityPublicKey: opts.getIdentityPublicKey?.() || undefined,
    kuloVersion: P.KULO_VERSION, updateMode: opts.updateMode,
    headlessReceipt: opts.updateMode === "headless-runtime" ? opts.headlessReceipt : undefined,
    macInventoryHash: opts.updateMode === "desktop" ? opts.macInventoryHash : undefined,
  });
}

export interface PublicProbeTransport {
  lookup?: (host: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>;
  fetchPinned?: typeof pinnedFetch;
  verifyPinned?: typeof verifyPinnedTarget;
}

export interface VoiceEdgeProbeRequest {
  origin: string;
  expectedSpkiSHA256: string;
  timeoutMs?: number;
}

export interface VoiceEdgeProbeResult {
  origin: string;
  ok: boolean;
  resolvedIp?: string;
  addressFamily?: P.IpFamily;
  rttMs?: number;
  error?: string;
}

export async function probeVoiceEdgeEndpoint(
  req: VoiceEdgeProbeRequest,
  connectionSignal?: AbortSignal,
  transport: PublicProbeTransport = {},
): Promise<VoiceEdgeProbeResult> {
  const started = performance.now();
  const result: VoiceEdgeProbeResult = { origin: req.origin, ok: false };
  const lifetime = new AbortController();
  const signal = connectionSignal ? AbortSignal.any([lifetime.signal, connectionSignal]) : lifetime.signal;
  const timeoutMs = req.timeoutMs ?? 5_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!P.isPeerConnectionEndpoint({ route: "public", origin: req.origin })) throw new Error("Invalid HTTPS voice edge probe origin");
    if (!P.isValidSpkiSha256(req.expectedSpkiSHA256)) throw new Error("Invalid voice edge probe SPKI pin");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error("Invalid voice edge probe timeout");
    signal.throwIfAborted();
    timer = setTimeout(() => lifetime.abort(new Error("Public endpoint probe timed out")), timeoutMs).unref();
    const aborted = once(signal, "abort").then(() => { throw signal.reason; }), race = <T>(p: Promise<T>) => Promise.race([p, aborted]);
    const target = new URL(req.origin);
    const port = Number(target.port || 443);
    const host = target.hostname.replace(/^\[|\]$/gu, "");
    const resolve = transport.lookup ?? ((h: string) => lookup(h, { all: true, verbatim: true }));
    const addresses = await race(resolve(host, { all: true, verbatim: true }));
    const peers = addresses.map(({ address, family }) => {
      const lit = P.validatePublicHost(address);
      if (isIP(address) !== family || !lit.ok || lit.kind === "domain") throw new Error("Public probe DNS must resolve exclusively to public IP addresses");
      return { address: lit.host, family: lit.kind === "ipv4" ? 4 : 6 } satisfies LookupAddress;
    }).sort((a, b) => (a.family === 6 ? 0 : 1) - (b.family === 6 ? 0 : 1));
    if (!peers.length) throw new Error("Public probe DNS returned no addresses");
    let lastErr: unknown;
    const verify = transport.verifyPinned ?? verifyPinnedTarget;
    for (const peer of peers) {
      signal.throwIfAborted();
      result.resolvedIp = peer.address;
      result.addressFamily = peer.family === 4 ? "ipv4" : "ipv6";
      try {
        await race(verify(
          { host, port },
          req.expectedSpkiSHA256,
          signal,
          {
            servername: P.VOICE_EDGE_TLS_SNI,
            timeoutMs,
            lookup: (_h, o, cb) => (o.all ? cb(null, [peer]) : cb(null, peer.address, peer.family)),
          },
        ));
        result.ok = true;
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (signal.aborted) break;
      }
    }
    if (lastErr !== undefined) throw lastErr;
  } catch (err) {
    result.error = err instanceof AggregateError && !err.message && err.errors[0] instanceof Error
      ? err.errors[0].message
      : errMsg(err, "Voice Edge endpoint probe failed");
  } finally { clearTimeout(timer); lifetime.abort(); }
  result.rttMs = Math.round(performance.now() - started);
  return result;
}

export async function probePublicEndpoint(
  req: P.HubPublicProbeRequest, connectionSignal?: AbortSignal, transport: PublicProbeTransport = {},
): Promise<P.EnvPublicProbeResult> {
  const started = performance.now();
  const result: P.EnvPublicProbeResult = { requestId: req.requestId, configRevision: req.configRevision, origin: req.origin, ok: false };
  const lifetime = new AbortController();
  const signal = connectionSignal ? AbortSignal.any([lifetime.signal, connectionSignal]) : lifetime.signal;
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!P.isPeerConnectionEndpoint({ route: "public", origin: req.origin })) throw new Error("Invalid HTTPS public probe origin");
    if (!P.isValidSpkiSha256(req.expectedSpkiSHA256)) throw new Error("Invalid public probe SPKI pin");
    if (typeof req.hubId !== "string" || !req.hubId.trim() || typeof req.probeNonce !== "string" || !req.probeNonce.trim()) {
      throw new Error("Missing public probe Hub identity or nonce");
    }
    if (!Number.isSafeInteger(req.timeoutMs) || req.timeoutMs <= 0 || req.timeoutMs > 2_147_483_647) throw new Error("Invalid public probe timeout");
    signal.throwIfAborted();
    timer = setTimeout(() => lifetime.abort(new Error("Public endpoint probe timed out")), req.timeoutMs).unref();
    const aborted = once(signal, "abort").then(() => { throw signal.reason; }), race = <T>(p: Promise<T>) => Promise.race([p, aborted]);
    const target = new URL("/api/mobile/info", req.origin);
    const resolve = transport.lookup ?? ((host: string) => lookup(host, { all: true, verbatim: true }));
    const addresses = await race(resolve(target.hostname.replace(/^\[|\]$/gu, ""), { all: true, verbatim: true }));
    const peers = addresses.map(({ address, family }) => {
      const lit = P.validatePublicHost(address);
      if (isIP(address) !== family || !lit.ok || lit.kind === "domain") throw new Error("Public probe DNS must resolve exclusively to public IP addresses");
      return { address: lit.host, family: lit.kind === "ipv4" ? 4 : 6 } satisfies LookupAddress;
    }).sort((a, b) => (a.family === 6 ? 0 : 1) - (b.family === 6 ? 0 : 1));
    if (!peers.length) throw new Error("Public probe DNS returned no addresses");
    let lastErr: unknown;
    for (const peer of peers) {
      signal.throwIfAborted();
      result.resolvedIp = peer.address; result.addressFamily = peer.family === 4 ? "ipv4" : "ipv6";
      try {
        const res = await race((transport.fetchPinned ?? pinnedFetch)(target, {
          method: "GET", redirect: "error", signal,
          headers: { "X-Kulo-Hub-Id": req.hubId, "X-Kulo-Mobile-Protocol": "2", "X-Kulo-Probe-Nonce": req.probeNonce },
        }, {
          expectedSpkiSHA256: req.expectedSpkiSHA256, nodeId: req.hubId, timeoutMs: req.timeoutMs, signal,
          lookup: (_h, o, cb) => (o.all ? cb(null, [peer]) : cb(null, peer.address, peer.family)),
        }));
        if (res.status !== 200) { await res.body?.cancel(); throw new Error(`Public probe returned HTTP ${res.status}`); }
        const body: unknown = await res.json();
        if (!body || typeof body !== "object" || ("ok" in body && body.ok === false) || !("hubId" in body) || body.hubId !== req.hubId) {
          throw new Error("Public endpoint did not return a proof for the requested Hub");
        }
        const proof = res.headers.get("x-kulo-probe-proof") ?? ("proofHmac" in body ? body.proofHmac : undefined);
        if (typeof proof !== "string" || !proof.trim()) throw new Error("Public endpoint did not return a challenge proof");
        result.proofHmac = proof; result.ok = true;
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (signal.aborted) break;
      }
    }
    if (lastErr !== undefined) throw lastErr;
  } catch (err) { result.error = errMsg(err, "Public endpoint probe failed"); }
  finally { clearTimeout(timer); lifetime.abort(); }
  result.rttMs = Math.round(performance.now() - started);
  return result;
}
