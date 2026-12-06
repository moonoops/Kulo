import net from "node:net";
import type { Connection } from "@earendil-works/pi-env";
import type { WebSocket } from "ws";
import * as P from "@kulo/protocol";
import { isExternalAgentResponse } from "./external-agents.js";
import {
  PendingRpcChannel, isConnectionLease, isOpenWs, omitUndefined, pickDefined, sendWsJson, type EnvMsg, type HubMsg,
} from "./rpc-channel.js";
import type { WsStreamMux } from "./ws-stream-mux.js";

type RelayMessage = EnvMsg<"env.relay_status" | "env.public_probe_result">;

export interface StreamMeta {
  tcpSocket: net.Socket; ready: boolean; readyTimer: NodeJS.Timeout;
  workspaceDir?: string; scratchDir?: string; projectId?: string; executionKey?: string;
  pausedForDisconnect?: boolean; pendingRemainder?: Buffer;
}

export interface RemoteWsPeer {
  descriptor: P.EnvNodeDescriptor; credentialDigest: string; ws: WebSocket | null;
  connection: Connection | null; connectionsByMode: Map<P.ExecutionTrustMode, Connection>;
  mux: WsStreamMux<StreamMeta>; nextStreamId: number; connectionLease?: string;
  connectionState: "online" | "reconnecting" | "offline"; streamResumeSupported: boolean;
  graceTimer?: NodeJS.Timeout; missedPings: number; pendingCloseStreamIds: Set<number>;
  pendingOpenStreams: Set<{ open: () => void; fail: (reason: string) => void }>;
}

const FW_STATES = new Set(["managed", "preexisting", "noop", "manual_required", "unsupported", "error"]);
const FW_BACKENDS = new Set(["ufw", "firewalld"]);
const RELAY_STATES = new Set(["stopped", "listening", "error"]);
const RELAY_ERRS = new Set(["public_port_in_use", "backhaul_unavailable", "relay_error"]);
const BROWSER_STATUSES = new Set(["ready", "needs_login", "running", "completed", "needs_review", "stopped"]);
const RELAY_KEYS = ["configRevision", "state", "activeConnections", "listenPort", "backhaulMode", "error", "errorCode"] as const;
const PROBE_KEYS = ["requestId", "configRevision", "origin", "ok", "resolvedIp", "addressFamily", "rttMs", "error", "proofHmac"] as const;

const isPublicIp = (v: unknown): v is string =>
  typeof v === "string" && !v.includes("%") && net.isIP(v) !== 0 && P.classifyIpAddress(v) === "public";
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPort = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535;
const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const opt = <T>(v: T | undefined, ok: (x: T) => boolean): boolean => v === undefined || ok(v);
const isKeyStr = (v: unknown): boolean => typeof v === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(v);

export const validRegistrationPublicIps = (value: unknown): value is string[] => Array.isArray(value) && value.every(isPublicIp);

export function checkedBrowserResult(raw: unknown, profileRef: string, jobId?: string): P.BrowserResult {
  if (!raw || typeof raw !== "object") throw new Error("Invalid Flow browser response");
  const v = raw as P.BrowserResult;
  const badData = v.data !== undefined && (!isStr(v.data, 1_398_104) || !/^[A-Za-z0-9+/]*={0,2}$/.test(v.data) || !isCount(v.offset));
  const badFile = v.file !== undefined && (
    !isStr(v.file.name, 255) || /[\\/\x00-\x1f]/.test(v.file.name) || v.file.mimeType !== "video/mp4" ||
    !isCount(v.file.size) || v.file.size < 12 || v.file.size > 250 * 1024 * 1024
  );
  if (v.profileRef !== profileRef || (jobId !== undefined && v.jobId !== jobId) || !BROWSER_STATUSES.has(v.status) ||
      !opt(v.message, (s) => isStr(s, 2000)) || !opt(v.remoteId, (s) => isStr(s, 200)) ||
      !opt(v.submitted, (b) => typeof b === "boolean") || badData || badFile) {
    throw new Error("Invalid Flow browser response");
  }
  if (v.remoteUrl !== undefined) {
    const u = new URL(v.remoteUrl);
    if (u.protocol !== "https:" || !["flow.google.com", "labs.google"].includes(u.hostname) || u.username || u.password) {
      throw new Error("Invalid Flow task URL");
    }
  }
  return omitUndefined({
    status: v.status, profileRef, jobId: jobId || undefined,
    remoteId: v.remoteId ? String(v.remoteId).slice(0, 200) : undefined, submitted: v.submitted,
    remoteUrl: v.remoteUrl || undefined, message: v.message || undefined,
    file: v.file ? { name: v.file.name, mimeType: v.file.mimeType, size: v.file.size } : undefined,
    data: v.data, offset: v.data !== undefined ? v.offset : undefined,
    models: Array.isArray(v.models) ? v.models.filter((m) => isStr(m, 200)).slice(0, 100) : undefined,
  });
}

export function isValidEnvRegisterMetadata(m: EnvMsg<"env.register">): boolean {
  return (
    isStr(m.name, 100) && isStr(m.rootDir, 4096) && typeof m.platform === "string" && typeof m.arch === "string" &&
    Array.isArray(m.capabilities) && m.capabilities.length <= 100 && m.capabilities.every((c) => isStr(c, 100)) &&
    opt(m.executionKind, (k) => k === "pi-env" || k === "native-device") && opt(m.connectionLease, isConnectionLease) &&
    opt(m.hubInstanceId, (s) => isStr(s, 128)) && opt(m.listenPort, isPort) &&
    opt(m.publicIps, validRegistrationPublicIps) && opt(m.mobileSpkiSHA256, P.isValidSpkiSha256) &&
    opt(m.clusterEpoch, (e) => Number.isSafeInteger(e) && e >= 1) &&
    opt(m.standbyPublicKey, isKeyStr) && opt(m.identityPublicKey, isKeyStr) && opt(m.info, P.isDeviceSystemInfo) &&
    opt(m.activeStreams, (arr) => Array.isArray(arr) && arr.length <= 256 &&
      arr.every((s) => s && typeof s === "object" && Number.isSafeInteger(s.streamId) && s.streamId >= 1 && isCount(s.rxSeq)))
  );
}

export function isMatchingExternalAgentResponse(
  result: unknown, req: P.ExternalAgentRequest, rawLen: number,
): result is P.ExternalAgentResponse {
  if (!isExternalAgentResponse(result) || rawLen >= 1_500_000) return false;
  if (result.type === "detection") {
    return (req.operation === "detect" && result.detection.kind === req.kind) ||
      (req.operation === "probe" && result.detection.kind === req.binding.kind);
  }
  if (result.type === "quota") return req.operation === "quota" && result.quota.kind === req.binding.kind;
  if (result.type === "diff" || result.type === "apply") return req.operation === result.type;
  if (result.type !== "run") return false;
  return req.operation === "run"
    ? result.run.id === req.requestId && result.run.taskId === req.taskId &&
      result.run.runEpoch === req.runEpoch && result.run.kind === req.binding.kind
    : "runId" in req && result.run.id === req.runId;
}

export function extractOversizedConnectorAck(rawText: string): P.ConnectorBatchAck | undefined {
  const grab = (k: string, max: number) => new RegExp(`"${k}"\\s*:\\s*"([^"]{1,${max}})"`).exec(rawText)?.[1];
  const [batchId, streamId, sourceEpoch] = [grab("batchId", 160), grab("streamId", 256), grab("sourceEpoch", 160)];
  if (!batchId || !streamId || !sourceEpoch) return undefined;
  return { batchId, driverId: "macos-notifications", streamId, sourceEpoch, status: "rejected", code: "batch_too_large" };
}

function readFirewallStatus(value: unknown): P.PublicFirewallStatus | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.state !== "string" || !FW_STATES.has(o.state) || !opt(o.backend, (b) => typeof b === "string" && FW_BACKENDS.has(b)) ||
      !opt(o.port, isPort) || !opt(o.error, (e) => isStr(e, 2000))) return null;
  return pickDefined(o, ["state", "backend", "port", "error"]) as unknown as P.PublicFirewallStatus;
}

function readRelayStatus(m: P.EnvRelayStatusReport): P.EnvRelayStatusReport | undefined {
  const firewall = readFirewallStatus(m.firewall);
  if (firewall === null || !isCount(m.configRevision) || !isCount(m.activeConnections) || !RELAY_STATES.has(m.state) ||
      !opt(m.listenPort, isPort) || !opt(m.backhaulMode, (b) => b === "direct-tcp" || b === "ws-relay") ||
      !opt(m.errorCode, (c) => RELAY_ERRS.has(c)) || !opt(m.error, (e) => isStr(e, 2000))) return undefined;
  return { ...pickDefined(m, RELAY_KEYS), ...(firewall !== undefined ? { firewall } : {}) } as P.EnvRelayStatusReport;
}

function readProbeResult(m: P.EnvPublicProbeResult): P.EnvPublicProbeResult | undefined {
  const { ok, resolvedIp, addressFamily, rttMs, error, proofHmac } = m;
  if (typeof ok !== "boolean" || !opt(error, (e) => isStr(e, 2000)) || !opt(addressFamily, (f) => f === "ipv4" || f === "ipv6") ||
      !opt(rttMs, (n) => Number.isFinite(n) && n >= 0) || !opt(proofHmac, (p) => isStr(p, 256))) return undefined;
  if (resolvedIp !== undefined) {
    const fam = typeof resolvedIp === "string" ? net.isIP(resolvedIp) : 0;
    if (!fam || (ok && !isPublicIp(resolvedIp)) || (addressFamily && addressFamily !== (fam === 4 ? "ipv4" : "ipv6"))) return undefined;
  }
  return pickDefined(m, PROBE_KEYS) as P.EnvPublicProbeResult;
}

export class BridgeRelayControl {
  readonly #probes = new PendingRpcChannel<P.EnvPublicProbeResult, { configRevision: number; origin: string }>();
  readonly #wsIds = new WeakMap<WebSocket, number>();
  #nextWsId = 1;
  constructor(
    private readonly currentSocket: (envId: string) => WebSocket | undefined,
    private readonly onRelayStatus: (envId: string, status: P.EnvRelayStatusReport) => void,
  ) {}

  #key(ws: WebSocket, requestId: string): string {
    let id = this.#wsIds.get(ws);
    if (!id) this.#wsIds.set(ws, id = this.#nextWsId++);
    return `${id}:${requestId}`;
  }

  sendConfig(envId: string, directive: P.HubRelayConfigDirective): boolean {
    const ws = this.currentSocket(envId);
    if (!ws) return false;
    try { ws.send(JSON.stringify({ ...directive, type: "hub.relay_config" })); return true; } catch { return false; }
  }

  async requestProbe(envId: string, req: P.HubPublicProbeRequest): Promise<P.EnvPublicProbeResult> {
    const ws = this.currentSocket(envId);
    if (!ws) throw new Error("Public probe requires an online relay-capable Env");
    const { requestId, configRevision, origin, timeoutMs } = req;
    if (!requestId || typeof requestId !== "string" || !isCount(configRevision) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fff_ffff) {
      throw new Error("Invalid public probe request or timeout");
    }
    const key = this.#key(ws, requestId);
    if (this.#probes.has(key)) throw new Error("Public probe request ID is already pending");
    return this.#probes.open({
      id: key, envId, ws, meta: { configRevision, origin }, timeoutMs, timeoutError: "Public probe timed out",
      wrapDispatchError: (err) => (err instanceof Error ? err : new Error("Could not send public probe")),
      dispatch: () => ws.send(JSON.stringify({ ...req, type: "hub.public_probe" }), (err) => { if (err) this.#probes.finish(key, undefined, err); }),
    });
  }

  receive(envId: string, ws: WebSocket, message: RelayMessage): void {
    if (this.currentSocket(envId) !== ws) return;
    if (message.type === "env.relay_status") {
      const status = readRelayStatus(message);
      if (!status) { ws.close(4002, "Invalid relay status"); return; }
      this.onRelayStatus(envId, status);
      return;
    }
    const key = this.#key(ws, message.requestId), entry = this.#probes.match(key, envId, ws);
    if (!entry || entry.meta.configRevision !== message.configRevision || entry.meta.origin !== message.origin) return;
    const res = readProbeResult(message);
    this.#probes.finish(key, res, res ? undefined : new Error("Invalid public probe result"));
  }

  disconnect(ws: WebSocket | null | undefined, reason: string): void { if (ws) this.#probes.failForWs(ws, reason); }
  close(reason: string): void { this.#probes.failAll(reason); }
}

function closeStreamSocket(meta: StreamMeta, reason: string, graceful = false): void {
  clearTimeout(meta.readyTimer);
  if (!meta.ready) meta.tcpSocket.end(`ERR:${reason}\n`);
  else if (graceful) meta.tcpSocket.end();
  else meta.tcpSocket.destroy();
}

export function sendBridgeStreamPayload(peer: RemoteWsPeer, streamId: number, chunk: Buffer): void {
  peer.mux.sendChunk(streamId, chunk, peer.streamResumeSupported, peer.ws, {
    onLimit: () => abortBridgeStream(peer, streamId, "Stream unacked buffer exceeded limit"),
    onDisconnected: () => {
      const e = peer.mux.streams.get(streamId);
      if (e && !e.meta.pausedForDisconnect && !e.meta.tcpSocket.destroyed) { e.meta.tcpSocket.pause(); e.meta.pausedForDisconnect = true; }
    },
  });
}

export function teardownBridgeStream(peer: RemoteWsPeer, streamId: number, reason: string, graceful = false): void {
  const e = peer.mux.remove(streamId);
  if (e) closeStreamSocket(e.meta, reason, graceful);
}

export function abortBridgeStream(peer: RemoteWsPeer, streamId: number, reason: string): void {
  if (!peer.mux.streams.has(streamId)) return;
  teardownBridgeStream(peer, streamId, reason);
  sendWsJson(peer.ws, { type: "hub.close_stream", streamId });
}

export function abortPeerStreamsIfOffline(
  peer: RemoteWsPeer | undefined, pred: (meta: StreamMeta) => boolean, reason: string,
): boolean {
  if (peer && peer.connectionState === "online" && isOpenWs(peer.ws)) return false;
  if (peer) for (const [id, e] of [...peer.mux.streams.entries()]) if (pred(e.meta)) {
    peer.pendingCloseStreamIds.add(id); abortBridgeStream(peer, id, reason);
  }
  return true;
}

export function failAllBridgeStreams(peer: RemoteWsPeer, reason: string): void {
  for (const item of [...peer.pendingOpenStreams]) item.fail(reason);
  peer.pendingOpenStreams.clear();
  peer.mux.clearAll((e) => closeStreamSocket(e.meta, reason));
}

export function attachBridgeRelaySocket(
  tcpSocket: net.Socket, bridgeSecret: string, getPeer: (envId: string) => RemoteWsPeer | undefined,
): void {
  let headerBuf = Buffer.alloc(0), attachedPeer: RemoteWsPeer | null = null, attachedStreamId = 0;
  let pending: { peer: RemoteWsPeer; timer: NodeJS.Timeout; item: { open: () => void; fail: (r: string) => void } } | null = null;
  const endErr = (msg: string) => tcpSocket.end(`ERR:${msg}\n`);
  const clearPending = () => { if (pending) { clearTimeout(pending.timer); pending.peer.pendingOpenStreams.delete(pending.item); pending = null; } };

  tcpSocket.on("data", (chunk: Buffer) => {
    if (attachedPeer) {
      if (!attachedPeer.mux.streams.has(attachedStreamId) || attachedPeer.descriptor.executionKind === "native-device") tcpSocket.destroy();
      else sendBridgeStreamPayload(attachedPeer, attachedStreamId, chunk);
      return;
    }
    if (pending) return;
    headerBuf = Buffer.concat([headerBuf, chunk]);
    const nl = headerBuf.indexOf(0x0a);
    if (nl === -1) { if (headerBuf.byteLength > 4096) tcpSocket.destroy(); return; }
    const line = headerBuf.subarray(0, nl).toString("utf8"), remainder = headerBuf.subarray(nl + 1);
    headerBuf = Buffer.alloc(0);

    let p: Partial<HubMsg<"hub.open_stream">> & { envId?: string; secret?: string };
    try { p = JSON.parse(line); } catch { endErr("Malformed handshake"); return; }
    if (p.secret !== bridgeSecret || !p.envId || !p.daemonToken) { endErr("Unauthorized relay handshake"); return; }
    const peer = getPeer(p.envId);
    if (!peer || (!isOpenWs(peer.ws) && !(peer.connectionState === "reconnecting" && peer.descriptor.online))) { endErr(`Env '${p.envId}' is offline`); return; }
    if (peer.descriptor.executionKind === "native-device") { endErr("Native device does not support Pi Env execution"); return; }

    const openNow = () => {
      if (tcpSocket.destroyed || !isOpenWs(peer.ws)) { endErr(`Env '${p.envId}' is offline`); return; }
      const streamId = peer.nextStreamId++;
      attachedPeer = peer; attachedStreamId = streamId;
      const readyTimer = setTimeout(() => { peer.mux.remove(streamId); endErr("Timed out waiting for remote pi-env daemon ready"); }, 15_000).unref();
      peer.mux.register(streamId, peer.streamResumeSupported, {
        tcpSocket, ready: false, readyTimer, workspaceDir: p.workspaceDir, scratchDir: p.scratchDir,
        projectId: p.projectId, executionKey: p.executionKey, ...(remainder.byteLength > 0 ? { pendingRemainder: remainder } : {}),
      });
      const trusted = P.hasTrustedHostExecutionCapability(peer.descriptor.capabilities);
      const executionMode = (p.executionMode === "trusted" || p.executionMode === "sandboxed") && trusted ? p.executionMode : undefined;
      sendWsJson(peer.ws, omitUndefined({
        type: "hub.open_stream", streamId, daemonToken: p.daemonToken!,
        projectId: p.projectId || undefined, grantRevision: p.projectId ? p.grantRevision : undefined,
        stagedTaskId: p.stagedTaskId || undefined, readOnly: p.readOnly,
        workspaceDir: p.workspaceDir || undefined, scratchDir: p.scratchDir || undefined,
        protectedPaths: p.protectedPaths, network: p.network, executionMode,
        executionKey: trusted && p.executionKey ? p.executionKey : undefined,
      }));
    };

    if (isOpenWs(peer.ws)) { openNow(); return; }
    const item = {
      open: () => { if (pending?.item === item) { clearPending(); openNow(); } },
      fail: (r: string) => { if (pending?.item === item) { clearPending(); endErr(r); } },
    };
    const timer = setTimeout(() => item.fail("Timed out waiting for remote pi-env daemon ready"), 15_000).unref();
    pending = { peer, timer, item }; peer.pendingOpenStreams.add(item);
  });

  const cleanup = () => {
    clearPending();
    if (!attachedPeer || !attachedStreamId) return;
    const e = attachedPeer.mux.remove(attachedStreamId);
    if (!e) return;
    clearTimeout(e.meta.readyTimer);
    if (isOpenWs(attachedPeer.ws)) sendWsJson(attachedPeer.ws, { type: "hub.close_stream", streamId: attachedStreamId });
    else if (attachedPeer.connectionState === "reconnecting") attachedPeer.pendingCloseStreamIds.add(attachedStreamId);
  };
  tcpSocket.on("close", cleanup); tcpSocket.on("error", cleanup);
}
