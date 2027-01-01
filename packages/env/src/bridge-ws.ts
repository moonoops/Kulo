import { createHash } from "node:crypto";
import net from "node:net";
import type { Connection } from "@earendil-works/pi-env";
import type { WebSocket } from "ws";
import * as P from "@kulo/protocol";
import { artifactPreviewError } from "./agent-artifact-preview.js";
import { canRouteArtifactPreview } from "./bridge-artifact-preview.js";
import { connectorConfigForDevice } from "./connectors/device-connectors.js";
import type { BridgeExecutionContext } from "./bridge-execution-env.js";
import { isValidExternalStreamDelta, isValidExternalToolRequestMessage } from "./external-agent-validation.js";
import { ModelCompletionTimeout, remoteModelTimeout } from "./model-completion-timeout.js";
import { isExternalAgentResponse, type ExternalAgentToolHandler, type MainBrainToolHandler } from "./external-agents.js";
import {
  after, clearTimer, closeWs, codedErr, errMsg, failRpcMap, isConnectionLease, isCount, isOpenWs, isPort, isRecord, isStr,
  mainScopeMeta, omitUndefined, opt, PendingRpcChannel, pickDefined, PROJECT_ERR_CODES, redactErr, sameToken,
  sendWsJson, tryCall, tryOk, WsStreamMux, type BridgeConnectionLeases, type EnvMsg, type HubMsg,
} from "./rpc-channel.js";

type RelayMsg = EnvMsg<"env.relay_status" | "env.public_probe_result">;
export type ProjectResultValue = NonNullable<EnvMsg<"env.project_result">["result"]>;
export interface ConnectorHandlers {
  onStatus?: (envId: string, st: P.ConnectorSourceStatus) => void;
  onEvents?: (envId: string, batch: P.ConnectorEventBatch) => Promise<P.ConnectorBatchAck> | P.ConnectorBatchAck;
}
export interface EnvClusterHandlers {
  getRegistrationPayload?: (envId: string) => Pick<HubMsg<"hub.registered">, "cluster" | "standby" | "relayConfig" | "hubId" | "hubEndpoints" | "hubSpkiSHA256"> | undefined;
  onSyncStatus?: (envId: string, st: P.ClusterSyncStatus) => void;
  onPeerRegistered?: (envId: string, desc: P.EnvNodeDescriptor) => void;
  onRelayStatus?: (envId: string, st: P.EnvRelayStatusReport) => void;
  onRemoteUpdateStatus?: (envId: string, st: P.RemoteDeviceUpdateStatusReport) => void;
}
export interface BridgeRpcChannels {
  [k: string]: PendingRpcChannel<any, any>;
  android: PendingRpcChannel<P.AndroidResult, P.AndroidRequest>;
  androidControl: PendingRpcChannel<P.AndroidControlResult, P.AndroidCancel>;
  externalAgent: PendingRpcChannel<P.ExternalAgentResponse, P.ExternalAgentRequest>;
  project: PendingRpcChannel<ProjectResultValue>;
  computer: PendingRpcChannel<P.ComputerUseResult, P.ComputerUseRequest>;
  artifactPreview: PendingRpcChannel<P.ArtifactPreviewResult, P.ArtifactPreviewRequest>;
  hostAction: PendingRpcChannel<P.HostActionResult, P.HostActionRequest>;
  connector: PendingRpcChannel<P.ConnectorCallResult>;
  remoteUpdate: PendingRpcChannel<P.RemoteDeviceUpdateResult, P.RemoteDeviceUpdateRequest>;
}
export interface PreviewSub { envId: string; target: P.ComputerPreviewTarget; quality?: P.ComputerPreviewQuality; ws?: WebSocket; lease?: string; listener: (u: P.ComputerPreviewUpdate) => void; stop?: () => void; }
export interface StreamMeta {
  sock: net.Socket; ready: boolean; timer: NodeJS.Timeout; workspaceDir?: string; scratchDir?: string;
  projectId?: string; executionKey?: string; paused?: boolean; rem?: Buffer;
}
export interface RemoteWsPeer {
  descriptor: P.EnvNodeDescriptor; credDigest: string; ws: WebSocket | null; conn: Connection | null;
  transport?: P.DeviceTransport;
  modeConns: Map<P.ExecutionTrustMode, Connection>; mux: WsStreamMux<StreamMeta>; nextId: number;
  lease?: string; state: "online" | "reconnecting" | "offline"; resumable: boolean;
  graceT?: NodeJS.Timeout; missed: number; closeIds: Set<number>;
  openQ: Set<{ open: () => void; fail: (r: string) => void }>;
}
export interface EnvVoiceEdgeHandlers {
  onReady?: (envId: string, msg: P.EnvVoiceEdgeReadyMessage) => void;
  onEvent?: (envId: string, msg: P.EnvVoiceEdgeEventMessage) => void;
  onClosed?: (envId: string, msg: P.EnvVoiceEdgeClosedMessage) => void;
  onEnvDisconnected?: (envId: string) => void;
}
export interface BridgeState extends BridgeExecutionContext {
  remoteOn: boolean; hubId: string; readonly hubInstanceId: string; readonly resumeGraceMs: number;
  readonly options: { authToken?: string; envTokens?: Record<string, string> };
  trustRev: number; cCfg: P.ConnectorSourceConfig; readonly peers: Map<string, RemoteWsPeer>;
  readonly deviceTokens: Map<string, string>; readonly names: Map<string, string>; readonly revoked: Set<string>;
  readonly revokedProjects: Set<string>; readonly pRev: Map<string, Set<string>>;
  readonly cStat: Map<string, P.ConnectorSourceStatus>; readonly tReqs: Map<WebSocket, Set<string>>;
  readonly previews: Map<string, PreviewSub>; readonly leases: BridgeConnectionLeases; readonly relay: BridgeRelayControl;
  readonly rpc: BridgeRpcChannels;
  cluster?: EnvClusterHandlers; connectors?: ConnectorHandlers; voiceEdge?: EnvVoiceEdgeHandlers; extTool?: ExternalAgentToolHandler;
  mainTool?: MainBrainToolHandler;
  protectedOrigins?: P.ComputerProtectedOriginsConfig;
  onExternalAgentStreamDelta?: (delta: P.ExternalAgentStreamDelta) => void;
  makeRelayConn: (id: string) => Connection; revokeProjectDirectory: (id: string, pid: string) => Promise<{ cleanupPending: boolean }>; notifyChange: () => void;
}

const CLOSE_OK = new Set([1000, 4000, 4001, 4002, 4003, 4009]);
const has = (list: string, v: unknown) => typeof v === "string" && list.split(" ").includes(v);
const isPublicIp = (v: unknown): v is string => typeof v === "string" && !v.includes("%") && net.isIP(v) !== 0 && P.classifyIpAddress(v) === "public";
const isKeyStr = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(v);
const isAndroid = (p: RemoteWsPeer) => p.descriptor.executionKind === "native-device" && P.resolveMobileDeviceKind(p.descriptor.platform) === "android";

export const validRegistrationPublicIps = (v: unknown): v is string[] => Array.isArray(v) && v.every(isPublicIp);
export function displayDescriptor(s: BridgeState, d: P.EnvNodeDescriptor): P.EnvNodeDescriptor {
  // The stream resume grace period preserves scheduling state, never a stale socket path.
  const peer = s.peers.get(d.id);
  const transport = d.online && peer && isOpenWs(peer.ws) ? peer.transport : undefined;
  const capabilities = d.capabilities.filter(c => c !== P.ARTIFACT_PREVIEW_CAPABILITY || canRouteArtifactPreview(s, d));
  return { ...d, ...transport, capabilities, name: s.names.get(d.id) ?? d.name, ...(d.publicIps ? { publicIps: [...d.publicIps] } : {}) };
}
export const isExclusiveCredential = (s: BridgeState, id: string, token: string | undefined) =>
  typeof token === "string" && token.length > 0 && !sameToken(token, s.options.authToken) &&
  ![...Object.entries(s.options.envTokens ?? {}), ...s.deviceTokens].some(([k, v]) => k !== id && sameToken(token, v));

function validRegMeta(m: EnvMsg<"env.register">) {
  return isStr(m.name, 100) && isStr(m.rootDir, 4096) && typeof m.platform === "string" && typeof m.arch === "string" &&
    Array.isArray(m.capabilities) && m.capabilities.length <= 100 && m.capabilities.every((c) => isStr(c, 100)) &&
    opt(m.executionKind, (k) => k === "pi-env" || k === "native-device") && opt(m.connectionLease, isConnectionLease) &&
    opt(m.hubInstanceId, (s) => isStr(s, 128)) && opt(m.listenPort, isPort) && opt(m.publicIps, validRegistrationPublicIps) &&
    opt(m.mobileSpkiSHA256, P.isValidSpkiSha256) && opt(m.clusterEpoch, (e) => Number.isSafeInteger(e) && e >= 1) &&
    opt(m.standbyPublicKey, isKeyStr) && opt(m.identityPublicKey, isKeyStr) && opt(m.info, P.isDeviceSystemInfo) &&
    opt(m.kuloVersion, (v) => isStr(v, 64) && P.parseReleaseSemver(v) !== null) && opt(m.updateMode, P.isDeviceUpdateMode) &&
    (m.headlessReceipt === undefined || (m.updateMode === "headless-runtime" && m.executionKind !== "native-device" &&
      !!m.kuloVersion && P.isHeadlessReleaseReceipt(m.headlessReceipt))) &&
    (m.macInventoryHash === undefined || (m.updateMode === "desktop" && m.platform === "darwin" &&
      m.executionKind !== "native-device" && !!m.kuloVersion && P.isReleaseInventoryHash(m.macInventoryHash))) &&
    opt(m.activeStreams, (arr) => Array.isArray(arr) && arr.length <= 256 && arr.every((s) => s && typeof s === "object" && Number.isSafeInteger(s.streamId) && s.streamId >= 1 && isCount(s.rxSeq)));
}

function matchExtResp(res: unknown, req: P.ExternalAgentRequest, rawLen: number): res is P.ExternalAgentResponse {
  if (!isExternalAgentResponse(res) || rawLen >= 1_500_000) return false;
  if (req.operation === "read_report_file") return res.type === "report_file" && res.offset === req.offset;
  if (res.type === "detection") {
    return (req.operation === "detect" && res.detection.kind === req.kind) ||
      ((req.operation === "probe" || req.operation === "prewarm") && res.detection.kind === req.binding.kind);
  }
  if (res.type === "quota") return req.operation === "quota" && res.quota.kind === req.binding.kind;
  if (res.type === "model_completion") return req.operation === "model_complete" && res.modelId === req.modelId;
  if (res.type === "diff" || res.type === "apply") return req.operation === res.type;
  if (res.type !== "run") return false;
  return req.operation === "run"
    ? res.run.id === req.requestId && res.run.taskId === req.taskId && res.run.runEpoch === req.runEpoch && res.run.kind === req.binding.kind
    : "runId" in req && res.run.id === req.runId;
}

export function sendExternalAgentRequest(
  channel: BridgeRpcChannels["externalAgent"], id: string, p: RemoteWsPeer & { ws: WebSocket },
  request: P.ExternalAgentRequest, signal?: AbortSignal,
) {
  const needCap = (cap: string, what: string) => {
    if (!p.descriptor.capabilities.includes(cap)) throw new Error(`The selected device must update its Kulo Env before ${what}`);
  };
  needCap("external-agents", "connecting external agents");
  if (request.operation === "read_report_file") needCap(P.EXTERNAL_AGENT_REPORT_FILE_CAPABILITY, "retrieving an offline report file");
  if (request.operation === "quota") needCap(P.EXTERNAL_AGENT_QUOTA_CAPABILITY, "checking external agent quotas");
  if (request.operation === "run" && (request.developerInstructions !== undefined || request.attachments !== undefined)) {
    needCap(P.EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY, "using structured external agent dispatch");
  }
  const completion = request.operation === "model_complete";
  if (completion) {
    needCap(P.EXTERNAL_AGENT_COMPLETION_CAPABILITY, "running tool-free inference");
    if (request.purpose === "backstage_review") needCap(P.BACKSTAGE_REVIEW_COMPLETION_CAPABILITY, "running isolated backstage review");
  }
  const detection = request.operation === "probe" || request.operation === "detect" || request.operation === "prewarm";
  return channel.send(p.ws, "hub.external_agent_request", { request }, {
    envId: id, meta: request, signal, limit: 32, limitError: "External agent control request limit reached",
    timeoutMs: completion ? P.MODEL_TIMEOUTS.totalMs + P.MODEL_TIMEOUTS.rpcGraceMs : detection ? 60_000 : 15_000,
    abortError: completion ? "Inference aborted" : "External agent control request aborted; inspect the existing run before retrying",
    timeoutError: completion ? () => new ModelCompletionTimeout("total_timeout") : "External agent control acknowledgement timed out; inspect the existing run before retrying",
    onCancel: completion ? e => tryCall(() => sendWsJson(e.ws, { type: "hub.model_completion_cancel", requestId: e.id })) : undefined,
  });
}

function oversizedConnAck(raw: string): P.ConnectorBatchAck | undefined {
  const g = (k: string, max: number) => new RegExp(`"${k}"\\s*:\\s*"([^"]{1,${max}})"`).exec(raw)?.[1];
  const [batchId, streamId, sourceEpoch, driverId] = [g("batchId", 160), g("streamId", 256), g("sourceEpoch", 160), g("driverId", 40)];
  const resolvedDriver = driverId === "android-notifications" ? "android-notifications" : "macos-notifications";
  return batchId && streamId && sourceEpoch ? { batchId, driverId: resolvedDriver, streamId, sourceEpoch, status: "rejected", code: "batch_too_large" } : undefined;
}

function readRelayStatus(m: P.EnvRelayStatusReport): P.EnvRelayStatusReport | undefined {
  let firewall: P.PublicFirewallStatus | undefined;
  if (m.firewall !== undefined) {
    if (!isRecord(m.firewall)) return undefined;
    if (
      !has("managed preexisting noop manual_required unsupported error", m.firewall.state) ||
      !opt(m.firewall.backend, (b) => b === "ufw" || b === "firewalld") ||
      !opt(m.firewall.port, isPort) || !opt(m.firewall.error, (e) => isStr(e, 2000))
    ) return undefined;
    firewall = pickDefined(m.firewall, ["state", "backend", "port", "error"]) as unknown as P.PublicFirewallStatus;
  }
  if (
    !isCount(m.configRevision) || !isCount(m.activeConnections) || !has("stopped listening error", m.state) ||
    !opt(m.listenPort, isPort) || !opt(m.backhaulMode, (b) => b === "direct-tcp" || b === "ws-relay") ||
    !opt(m.errorCode, (c) => has("public_port_in_use backhaul_unavailable relay_error", c)) || !opt(m.error, (e) => isStr(e, 2000)) ||
    !opt(m.voiceEdgeReady, (v) => typeof v === "boolean") ||
    !opt(m.voiceEdgeSpkiSHA256, P.isValidSpkiSha256)
  ) return undefined;
  const forwards = m.directForwards;
  if (forwards !== undefined && (
    !Array.isArray(forwards) || forwards.length > Math.min(P.RELAY_MAX_DIRECT_FORWARDS, m.activeConnections) ||
    (forwards.length > 0 && m.state !== "listening") ||
    !forwards.every((f) =>
      isRecord(f) && isPort(f.port) && isStr(f.address, 39) && P.normalizeIp(f.address) === f.address &&
      opt(f.clientIpFamily, P.isIpFamily) && opt(f.backhaulIpFamily, P.isIpFamily))
  )) return undefined;
  return {
    ...pickDefined(m, ["configRevision", "state", "activeConnections", "listenPort", "backhaulMode", "error", "errorCode", "voiceEdgeReady", "voiceEdgeSpkiSHA256"]),
    ...(firewall && { firewall }),
    ...(forwards && {
      directForwards: forwards.map(({ address, port, clientIpFamily, backhaulIpFamily }) => ({
        address, port,
        ...(clientIpFamily ? { clientIpFamily } : {}),
        ...(backhaulIpFamily ? { backhaulIpFamily } : {}),
      })),
    }),
  } as P.EnvRelayStatusReport;
}

function readProbeResult(m: P.EnvPublicProbeResult): P.EnvPublicProbeResult | undefined {
  const { ok, resolvedIp, addressFamily, rttMs, error, proofHmac } = m;
  if (
    typeof ok !== "boolean" || !opt(error, (e) => isStr(e, 2000)) || !opt(addressFamily, (f) => f === "ipv4" || f === "ipv6") ||
    !opt(rttMs, (n) => Number.isFinite(n) && n >= 0) || !opt(proofHmac, (p) => isStr(p, 256))
  ) return undefined;
  if (resolvedIp !== undefined) {
    const fam = typeof resolvedIp === "string" ? net.isIP(resolvedIp) : 0;
    if (!fam || (ok && !isPublicIp(resolvedIp)) || (addressFamily && addressFamily !== (fam === 4 ? "ipv4" : "ipv6"))) return undefined;
  }
  return pickDefined(m, ["requestId", "configRevision", "origin", "ok", "resolvedIp", "addressFamily", "rttMs", "error", "proofHmac"]) as P.EnvPublicProbeResult;
}

export class BridgeRelayControl {
  readonly #probes = new PendingRpcChannel<P.EnvPublicProbeResult, { configRevision: number; origin: string }>();
  readonly #wsIds = new WeakMap<WebSocket, number>();
  readonly #bindings = new WeakMap<WebSocket, { revision: number; expires: number; port: number; status?: P.EnvRelayStatusReport }>();
  #nextId = 1;
  constructor(private readonly currentSocket: (id: string) => WebSocket | undefined, private readonly onStatus: (id: string, st: P.EnvRelayStatusReport) => void) {}
  #key(ws: WebSocket, reqId: string) {
    let id = this.#wsIds.get(ws);
    if (!id) this.#wsIds.set(ws, (id = this.#nextId++));
    return `${id}:${reqId}`;
  }
  sendConfig(id: string, dir: P.HubRelayConfigDirective) {
    const ws = this.currentSocket(id);
    if (!ws || !tryOk(() => ws.send(JSON.stringify({ ...dir, type: "hub.relay_config" })))) return false;
    const old = this.#bindings.get(ws);
    if (!dir.enabled) this.#bindings.delete(ws);
    else if (old?.revision === dir.configRevision && old.port === dir.listenPort && old.expires > Date.now()) old.expires = dir.leaseExpiresAt;
    else this.#bindings.set(ws, { revision: dir.configRevision, expires: dir.leaseExpiresAt, port: dir.listenPort });
    return true;
  }
  status(id: string) {
    const ws = this.currentSocket(id);
    const binding = ws && this.#bindings.get(ws);
    return binding?.status && binding.expires > Date.now() ? structuredClone(binding.status) : undefined;
  }
  canRetire(ws: WebSocket) {
    const binding = this.#bindings.get(ws);
    if (!binding) return true;
    const st = binding.status;
    return binding.expires > Date.now() && st?.state === "listening" && st.activeConnections === 0 &&
      st.listenPort === binding.port && !!st.backhaulMode;
  }
  async requestProbe(envId: string, req: P.HubPublicProbeRequest): Promise<P.EnvPublicProbeResult> {
    const ws = this.currentSocket(envId);
    if (!ws) throw new Error("Public probe requires an online relay-capable Env");
    const { requestId, configRevision, origin, timeoutMs } = req;
    if (
      !requestId || typeof requestId !== "string" || !isCount(configRevision) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fff_ffff
    ) throw new Error("Invalid public probe request or timeout");
    const key = this.#key(ws, requestId);
    if (this.#probes.has(key)) throw new Error("Public probe request ID is already pending");
    return this.#probes.open({
      id: key, envId, ws, meta: { configRevision, origin }, timeoutMs, timeoutError: "Public probe timed out",
      wrapDispatchError: (e) => (e instanceof Error ? e : new Error("Could not send public probe")),
      dispatch: () => ws.send(JSON.stringify({ ...req, type: "hub.public_probe" }), (e) => e && this.#probes.finish(key, undefined, e)),
    });
  }
  receive(id: string, ws: WebSocket, msg: RelayMsg) {
    if (this.currentSocket(id) !== ws) return;
    if (msg.type === "env.relay_status") {
      const st = readRelayStatus(msg);
      if (!st) return void closeWs(ws, 4002, "Invalid relay status");
      const binding = this.#bindings.get(ws);
      if (binding?.revision === st.configRevision) binding.status = st;
      return this.onStatus(id, st);
    }
    const key = this.#key(ws, msg.requestId);
    const e = this.#probes.match(key, id, ws);
    if (!e || e.meta.configRevision !== msg.configRevision || e.meta.origin !== msg.origin) return;
    const res = readProbeResult(msg);
    this.#probes.finish(key, res, res ? undefined : new Error("Invalid public probe result"));
  }
  disconnect(ws: WebSocket | null | undefined, reason: string) { if (ws) this.#probes.fail(reason, ws); }
  close(reason: string) { this.#probes.fail(reason); }
}

function closeSock(m: StreamMeta, reason: string, graceful = false) {
  clearTimeout(m.timer);
  if (!m.ready) m.sock.end(`ERR:${reason}\n`);
  else if (graceful) m.sock.end();
  else m.sock.destroy();
}
function dropStream(peer: RemoteWsPeer, id: number, reason: string, graceful = false, notify = false) {
  const e = peer.mux.release(id, true);
  if (!e) return;
  closeSock(e.meta, reason, graceful);
  if (notify) sendWsJson(peer.ws, { type: "hub.close_stream", streamId: id });
}
function sendStreamPayload(peer: RemoteWsPeer, id: number, chunk: Buffer) {
  peer.mux.sendChunk(id, chunk, peer.resumable, peer.ws, {
    onLimit: () => dropStream(peer, id, "Stream unacked buffer exceeded limit", false, true),
    onDisconnected: () => {
      const e = peer.mux.streams.get(id);
      if (!e || e.meta.paused || e.meta.sock.destroyed) return;
      e.meta.sock.pause();
      e.meta.paused = true;
    },
  });
}
export function abortPeerStreamsIfOffline(peer: RemoteWsPeer | undefined, pred: (m: StreamMeta) => boolean, reason: string) {
  if (peer?.state === "online" && isOpenWs(peer.ws)) return false;
  if (peer) {
    for (const [id, e] of [...peer.mux.streams]) {
      if (!pred(e.meta)) continue;
      peer.closeIds.add(id);
      dropStream(peer, id, reason, false, true);
    }
  }
  return true;
}
function failAllStreams(peer: RemoteWsPeer, reason: string) {
  for (const item of [...peer.openQ]) item.fail(reason);
  peer.openQ.clear();
  peer.mux.clearAll((e) => closeSock(e.meta, reason));
}

export function attachBridgeRelaySocket(sock: net.Socket, secret: string, getPeer: (id: string) => RemoteWsPeer | undefined) {
  const st = { buf: Buffer.alloc(0), peer: null as RemoteWsPeer | null, sid: 0, pend: null as { peer: RemoteWsPeer; t: NodeJS.Timeout; item: { open: () => void; fail: (r: string) => void } } | null };
  const endErr = (m: string) => void sock.end(`ERR:${m}\n`);
  const clearPend = () => {
    if (!st.pend) return;
    clearTimeout(st.pend.t);
    st.pend.peer.openQ.delete(st.pend.item);
    st.pend = null;
  };
  sock.on("data", (chunk: Buffer) => {
    if (st.peer) {
      if (!st.peer.mux.streams.has(st.sid) || st.peer.descriptor.executionKind === "native-device") sock.destroy();
      else sendStreamPayload(st.peer, st.sid, chunk);
      return;
    }
    if (st.pend) return;
    st.buf = Buffer.concat([st.buf, chunk]);
    const nl = st.buf.indexOf(0x0a);
    if (nl === -1) return void (st.buf.byteLength > 4096 && sock.destroy());
    const line = st.buf.subarray(0, nl).toString("utf8");
    const rem = st.buf.subarray(nl + 1);
    st.buf = Buffer.alloc(0);
    const p = tryCall(() => JSON.parse(line) as Partial<HubMsg<"hub.open_stream">> & { envId?: string; secret?: string });
    if (!p) return endErr("Malformed handshake");
    if (p.secret !== secret || !p.envId || !p.daemonToken) return endErr("Unauthorized relay handshake");
    const peer = getPeer(p.envId);
    if (!peer || (!isOpenWs(peer.ws) && !(peer.state === "reconnecting" && peer.descriptor.online))) return endErr(`Env '${p.envId}' is offline`);
    if (peer.descriptor.executionKind === "native-device") return endErr("Native device does not support Pi Env execution");
    const openNow = () => {
      if (sock.destroyed || !isOpenWs(peer.ws)) return endErr(`Env '${p.envId}' is offline`);
      const sid = peer.nextId++;
      Object.assign(st, { peer, sid });
      const timer = after(15_000, () => {
        peer.mux.release(sid, true);
        endErr("Timed out waiting for remote pi-env daemon ready");
      });
      peer.mux.register(sid, peer.resumable, {
        sock, ready: false, timer, workspaceDir: p.workspaceDir, scratchDir: p.scratchDir,
        projectId: p.projectId, executionKey: p.executionKey, ...(rem.byteLength ? { rem } : {}),
      });
      const trusted = P.hasTrustedHostExecutionCapability(peer.descriptor.capabilities);
      const executionMode = (p.executionMode === "trusted" || p.executionMode === "sandboxed") && trusted ? p.executionMode : undefined;
      sendWsJson(peer.ws, omitUndefined({
        type: "hub.open_stream", streamId: sid, daemonToken: p.daemonToken!, projectId: p.projectId || undefined,
        grantRevision: p.projectId ? p.grantRevision : undefined, stagedTaskId: p.stagedTaskId || undefined, readOnly: p.readOnly,
        workspaceDir: p.workspaceDir || undefined, scratchDir: p.scratchDir || undefined, protectedPaths: p.protectedPaths,
        network: p.network, executionMode, executionKey: trusted && p.executionKey ? p.executionKey : undefined,
      }));
    };
    if (isOpenWs(peer.ws)) return openNow();
    const runPend = (fn: () => void) => {
      if (st.pend?.item !== item) return;
      clearPend();
      fn();
    };
    const item = { open: () => runPend(openNow), fail: (r: string) => runPend(() => endErr(r)) };
    st.pend = { peer, t: after(15_000, () => item.fail("Timed out waiting for remote pi-env daemon ready")), item };
    peer.openQ.add(item);
  });
  const cleanup = () => {
    clearPend();
    const e = st.peer && st.sid ? st.peer.mux.release(st.sid, true) : undefined;
    if (!e || !st.peer) return;
    clearTimeout(e.meta.timer);
    if (isOpenWs(st.peer.ws)) sendWsJson(st.peer.ws, { type: "hub.close_stream", streamId: st.sid });
    else if (st.peer.state === "reconnecting") st.peer.closeIds.add(st.sid);
  };
  sock.on("close", cleanup).on("error", cleanup);
}

export function endComputerPreview(s: BridgeState, id: string, update?: P.ComputerPreviewUpdate) {
  const p = s.previews.get(id);
  if (!p) return;
  s.previews.delete(id);
  p.stop?.();
  sendWsJson(p.ws, { type: "hub.computer_preview_unsubscribe", subscriptionId: id });
  if (update) p.listener(update);
}

export async function dispatchConnectorBatch(s: BridgeState, envId: string, batch: P.ConnectorEventBatch): Promise<P.ConnectorBatchAck> {
  const { batchId, driverId, streamId, sourceEpoch, cursorAfter } = batch;
  const base = { batchId, driverId, streamId, sourceEpoch, cursorAfter };
  const peer = s.peers.get(envId);
  if (driverId === "android-notifications") {
    const an = peer && isAndroid(peer) ? peer.descriptor.android : undefined;
    if (!an?.enabled || an.paused || !an.grants.includes("notifications") || streamId !== "android-notifications:" + envId) {
      return { ...base, status: "rejected", code: "source_disabled" };
    }
  } else {
    const cfg = connectorConfigForDevice(s.cCfg, envId, peer?.descriptor.capabilities);
    if (driverId !== "macos-notifications" || !cfg.enabled || streamId !== "macos-notifications:" + envId ||
        (cfg.sourceId && !sourceEpoch.startsWith(cfg.sourceId + ":"))) {
      return { ...base, status: "rejected", code: "source_disabled" };
    }
  }
  if (!s.connectors?.onEvents) return { ...base, status: "rejected", code: "assistant_unavailable" };
  return Promise.resolve().then(() => s.connectors!.onEvents!(envId, batch)).catch(() => ({ ...base, status: "rejected" as const, code: "ingest_failed" }));
}

export function failEnvChannels(s: BridgeState, id: string, kind: "reconnected" | "disconnected" | "credential" | "lease" | "disabled" | "removed") {
  const suf: Record<typeof kind, string> = {
    reconnected: "reconnected before confirming the operation", disconnected: "disconnected before confirming the operation",
    credential: "credential changed", lease: "connection lease changed", disabled: "Device interconnection disabled", removed: "removed",
  };
  const msg = (l: string) => (kind === "disabled" ? suf.disabled : `${l} ${suf[kind]}`);
  for (const [pid, p] of s.previews) if (p.envId === id) endComputerPreview(s, pid, { state: "closed", message: "设备画面连接已断开" });
  const extMsg = kind === "disconnected"
    ? "External agent device disconnected; inspect the existing run after reconnecting"
    : kind === "removed" ? "External agent device removed before confirming the operation" : msg("External agent device");
  failRpcMap(s.rpc, {
    computer: msg("Computer-use device"),
    artifactPreview: msg("Artifact preview device"),
    hostAction: kind === "reconnected" || kind === "disconnected" ? `Device ${kind} before confirming the host action` : msg("Device"),
    android: msg("Android device"), androidControl: msg("Android device"),
    ...(kind === "reconnected" || kind === "disconnected" ? { project: msg("Device") } : {}),
    externalAgent: extMsg, connector: () => codedErr(extMsg, "env_disconnected"),
    remoteUpdate: msg("Device"),
  }, id);
}

export function teardownPeer(peer: RemoteWsPeer, reason: string, closeConn: boolean, close?: [number, string]) {
  const ws = peer.ws;
  Object.assign(peer, { graceT: clearTimer(peer.graceT), missed: 0, state: "offline", ws: null });
  peer.descriptor.online = false;
  if (closeConn) {
    peer.conn?.close();
    for (const c of peer.modeConns.values()) c.close();
    peer.modeConns.clear();
  }
  failAllStreams(peer, reason);
  if (close) closeWs(ws, close[0], close[1]);
}

function sendRegAck(s: BridgeState, ws: WebSocket, d: P.EnvNodeDescriptor, resume: boolean, closeStreams: number[], resumedStreams?: P.StreamResumeState[]) {
  const pi = d.executionKind === "pi-env";
  const meta = pi ? s.cluster?.getRegistrationPayload?.(d.id) : undefined;
  const conn = pi && d.capabilities.includes(P.CONNECTORS_CAPABILITY);
  const relay = pi && d.capabilities.includes(P.PUBLIC_RELAY_CAPABILITY);
  const trusted = pi && P.hasTrustedHostExecutionCapability(d.capabilities);
  sendWsJson(ws, {
    type: "hub.registered", envId: d.id,
    hubId: meta?.hubId ?? (conn || relay || meta?.hubEndpoints || meta?.hubSpkiSHA256 ? s.hubId : undefined),
    connectorsSupported: conn || undefined, hubInstanceId: resume ? s.hubInstanceId : undefined,
    streamResumeSupported: resume || undefined, resumedStreams, closeStreams: resume && closeStreams.length ? closeStreams : undefined,
    cluster: meta?.cluster, standby: meta?.standby, hubSpkiSHA256: meta?.hubSpkiSHA256, hubEndpoints: meta?.hubEndpoints,
    relayConfig: relay ? meta?.relayConfig : undefined,
    executionTrustMode: trusted ? s.executionTrustMode : undefined, executionTrustModeRevision: trusted ? s.trustRev : undefined,
    protectedOrigins: pi ? s.protectedOrigins : undefined,
  } satisfies HubMsg<"hub.registered">);
  if (conn) sendWsJson(ws, { type: "hub.connector_config", config: connectorConfigForDevice(s.cCfg, d.id, d.capabilities) });
}

function handleRegister(s: BridgeState, ws: WebSocket, msg: EnvMsg<"env.register">, boundId: string | null, transport?: P.DeviceTransport) {
  if (!s.remoteOn) return closeWs(ws, 4003, "Device interconnection disabled");
  const envId = typeof msg.envId === "string" ? msg.envId.trim() : "";
  if (!envId || envId === "local" || envId === s.localEnvId) return closeWs(ws, 4002, "Invalid or reserved envId");
  if (boundId && boundId !== envId) return closeWs(ws, 4002, "Env identity cannot change on a live connection");
  const expected = !s.revoked.has(envId) ? s.deviceTokens.get(envId) ?? s.options.envTokens?.[envId] : undefined;
  if (!expected || !sameToken(msg.token, expected) || sameToken(msg.token, s.options.authToken)) return closeWs(ws, 4001, "Unauthorized Env identity");
  const credDigest = createHash("sha256").update(expected).digest("hex");
  const regLease = s.leases.registration(envId, msg.connectionLease);
  if (!regLease) return closeWs(ws, 4009, "Stale connection lease");
  if (!validRegMeta(msg)) return closeWs(ws, 4002, "Invalid device metadata");
  const kind = msg.executionKind ?? "pi-env";
  if (
    P.isWatchOsPlatform(msg.platform) ||
    (kind === "native-device" && (
      msg.capabilities.some((c) => c !== "android-device") ||
      (P.resolveMobileDeviceKind(msg.platform) !== "android" && msg.capabilities.length > 0)
    ))
  ) {
    return closeWs(ws, 4002, "Unsupported native device capability");
  }
  const capabilities = kind === "native-device"
    ? msg.capabilities.filter((c) => c !== P.REMOTE_UPDATE_CAPABILITY)
    : (msg.capabilities.length ? msg.capabilities : ["fs", "bash"]);
  const resumable = kind === "pi-env" && capabilities.includes(P.STREAM_RESUME_CAPABILITY);
  const reported = msg.activeStreams ?? [];
  const now = Date.now();
  let peer = s.peers.get(envId);
  const prevWs = peer?.ws;
  const hasCred = s.deviceTokens.has(envId) || Object.hasOwn(s.options.envTokens ?? {}, envId);
  const overlap = peer?.state === "online" && prevWs && prevWs !== ws && reported.length > 0 &&
    (prevWs.readyState === prevWs.CLOSING || (hasCred && isExclusiveCredential(s, envId, expected)));
  const envStreams = new Map(reported.map((st) => [st.streamId, st.rxSeq]));
  let closeStreams = [...new Set([...reported.map((st) => st.streamId), ...(peer?.closeIds ?? [])])];
  let resumed: P.StreamResumeState[] | undefined;
  if (peer?.descriptor.online && peer.credDigest === credDigest && peer.resumable && resumable && regLease === "active" &&
      peer.lease === msg.connectionLease && msg.hubInstanceId === s.hubInstanceId && kind === (peer.descriptor.executionKind ?? "pi-env") &&
      (peer.state === "reconnecting" || overlap)) {
    const matches: P.StreamResumeState[] = [];
    const closeSet = new Set(peer.closeIds);
    for (const [id, rx] of envStreams) {
      const e = peer.mux.streams.get(id);
      if (e?.meta.ready && e.buffer && !e.meta.sock.destroyed && !closeSet.has(id) && rx >= e.ackTx && rx <= e.buffer.txSeq) matches.push({ streamId: id, rxSeq: e.buffer.rxSeq });
      else closeSet.add(id);
    }
    if (peer.state === "reconnecting" || matches.length > 0) {
      resumed = matches;
      closeStreams = [...closeSet];
    }
  }
  const descriptor: P.EnvNodeDescriptor = omitUndefined({
    id: envId, name: msg.name || envId, kind: "reverse-ws" as const, online: true, platform: msg.platform, arch: msg.arch,
    rootDir: msg.rootDir, executionKind: kind, capabilities, connectedAt: peer && resumed ? peer.descriptor.connectedAt : now,
    lastSeenAt: now, info: msg.info, listenPort: msg.listenPort, publicIps: msg.publicIps ? [...new Set(msg.publicIps)] : undefined,
    mobileSpkiSHA256: msg.mobileSpkiSHA256, standbyPublicKey: msg.standbyPublicKey, identityPublicKey: msg.identityPublicKey, clusterEpoch: msg.clusterEpoch,
    ...(kind === "pi-env" ? { kuloVersion: msg.kuloVersion, updateMode: msg.updateMode, headlessReceipt: msg.headlessReceipt, macInventoryHash: msg.macInventoryHash } : {}),
  });
  const ack = () => sendRegAck(s, ws, descriptor, resumable, closeStreams, resumed);
  const handoff = regLease === "staged" || Boolean(resumed && prevWs);
  if (!isOpenWs(ws) || (handoff && !s.leases.acknowledgeHandoff(envId, msg.connectionLease, ws, ack))) return;
  if (peer) peer.graceT = clearTimer(peer.graceT);
  if (peer && (!resumed || prevWs)) {
    s.relay.disconnect(peer.ws, "Env connection was replaced before public probe completed");
    failEnvChannels(s, envId, "reconnected");
    if (prevWs) s.tReqs.delete(prevWs);
  }
  const patch = { ws, state: "online" as const, missed: 0, resumable, lease: msg.connectionLease, credDigest, descriptor, transport };
  if (peer && resumed) {
    Object.assign(peer, patch);
    const kept = new Set(resumed.map((st) => st.streamId));
    for (const id of [...peer.mux.streams.keys()]) if (!kept.has(id)) dropStream(peer, id, "Remote daemon exited during disconnect");
  } else {
    if (peer) {
      const queued = [...peer.openQ];
      peer.openQ.clear();
      peer.closeIds.clear();
      failAllStreams(peer, "Reconnected");
      for (const item of queued) peer.openQ.add(item);
      if (kind !== (peer.descriptor.executionKind ?? "pi-env")) {
        peer.conn?.close();
        peer.conn = null;
      }
      for (const c of peer.modeConns.values()) c.close();
      peer.modeConns.clear();
      Object.assign(peer, patch);
    } else {
      peer = { ...patch, conn: null, modeConns: new Map(), mux: new WsStreamMux(), nextId: 1, closeIds: new Set(), openQ: new Set() };
      s.peers.set(envId, peer);
    }
    if (kind === "pi-env" && !peer.conn) peer.conn = s.makeRelayConn(envId);
  }
  if (prevWs && prevWs !== ws) prevWs.close(4000, "Replaced by newer connection");
  if (!handoff) ack();
  for (const { streamId } of resumed ?? []) {
    const e = peer.mux.replay(streamId, envStreams.get(streamId) ?? 0, ws);
    if (!e?.meta.paused || e.meta.sock.destroyed) continue;
    e.meta.paused = false;
    e.meta.sock.resume();
  }
  for (const item of [...peer.openQ]) {
    peer.openQ.delete(item);
    item.open();
  }
  s.cluster?.onPeerRegistered?.(envId, displayDescriptor(s, peer.descriptor));
  const pRev = s.pRev.get(envId);
  if (kind === "pi-env" && pRev?.size) {
    void Promise.all([...pRev].map((pid) => s.revokeProjectDirectory(envId, pid))).then(() => s.notifyChange())
      .catch((e: unknown) => console.error("[KuloEnv:revocation]", errMsg(e, "Project revocation failed")));
  }
  s.notifyChange();
  return { envId, lease: msg.connectionLease };
}

function dispatchEnvMsg(
  s: BridgeState, envId: string, lease: string | undefined, peer: RemoteWsPeer,
  ws: WebSocket, msg: P.EnvToHubControlMessage, rawLen: number, rawBytes: number,
) {
  const ch = s.rpc;
  const isLive = () => s.peers.get(envId)?.ws === ws && !s.closed;
  const platReply = <Q, R extends { platform: string }>(
    c: PendingRpcChannel<R, Q>, id: string, res: unknown, err: string | undefined,
    g: (r: unknown, q: Q) => r is R, max: number, inv: string, mapErr: (e: string) => Error,
  ) => c.resolveReply(id, envId, ws, {
    error: err, mapError: mapErr, invalidError: inv,
    parse: (q) => (g(res, q) && res.platform === peer.descriptor.platform && rawLen <= max + 4096 ? res : undefined),
  });

  switch (msg.type) {
    case "env.relay_status":
    case "env.public_probe_result": return s.relay.receive(envId, ws, msg);
    case "env.voice_edge.ready":
      if (peer.descriptor.executionKind === "pi-env" && peer.descriptor.capabilities.includes(P.PUBLIC_VOICE_EDGE_CAPABILITY)) {
        s.voiceEdge?.onReady?.(envId, msg);
      }
      return;
    case "env.voice_edge.event":
      if (peer.descriptor.executionKind === "pi-env" && peer.descriptor.capabilities.includes(P.PUBLIC_VOICE_EDGE_CAPABILITY)) {
        s.voiceEdge?.onEvent?.(envId, msg);
      }
      return;
    case "env.voice_edge.closed":
      if (peer.descriptor.executionKind === "pi-env" && peer.descriptor.capabilities.includes(P.PUBLIC_VOICE_EDGE_CAPABILITY)) {
        s.voiceEdge?.onClosed?.(envId, msg);
      }
      return;
    case "env.sync_status":
      if (peer.descriptor.executionKind !== "pi-env" || !P.isClusterSyncStatus(msg.status)) return void closeWs(ws, 4002, "Invalid cluster sync status");
      return void s.cluster?.onSyncStatus?.(envId, msg.status);
    case "env.remote_update_result":
      return ch.remoteUpdate.resolveReply(msg.requestId, envId, ws, {
        parse: () => (P.isRemoteDeviceUpdateResult(msg.result) ? msg.result : undefined),
        invalidError: "Invalid remote update response",
      });
    case "env.remote_update_status":
      if (peer.descriptor.executionKind !== "pi-env" || !P.isRemoteDeviceUpdateStatusReport(msg.status)) return;
      if (msg.status.macHealth && (peer.descriptor.updateMode !== "desktop" || peer.descriptor.platform !== "darwin")) return;
      return void s.cluster?.onRemoteUpdateStatus?.(envId, msg.status);
    case "env.android_status":
      if (!isAndroid(peer) || !P.isAndroidEnvStatus(msg.status)) return void closeWs(ws, 4002, "Invalid Android capability status");
      peer.descriptor.android = JSON.parse(JSON.stringify(msg.status));
      peer.descriptor.capabilities = ["android-device", "android-native-v1", ...msg.status.capabilities.map((c) => `android:${c.action}`)];
      return s.notifyChange();
    case "env.connector_call_result":
      if (!ch.connector.match(msg.requestId, envId, ws)) return;
      return ch.connector.finish(msg.requestId, rawLen > P.CONNECTOR_MAX_BATCH_BYTES * 2
        ? { ok: false, code: "result_too_large", error: "连接器返回数据超出大小限制" }
        : msg.result && typeof msg.result === "object" && typeof msg.result.ok === "boolean" ? msg.result : { ok: false, code: "invalid_result", error: "连接器返回格式无效" });
    case "env.android_result":
      return ch.android.resolveReply(msg.requestId, envId, ws, {
        parse: (q) => (P.isAndroidResult(msg.result, q) ? msg.result : undefined),
        invalidError: "Invalid Android operation response",
      });
    case "env.android_control_result":
      return ch.androidControl.resolveReply(msg.requestId, envId, ws, {
        parse: (q) => (
          P.isAndroidControlResult(msg.result) && msg.result.controlId === q.controlId &&
          msg.result.ticketId === q.ticketId && msg.result.runEpoch === q.runEpoch
            ? msg.result : undefined
        ),
        invalidError: "Invalid Android stop response",
      });
    case "env.computer_preview": {
      const p = s.previews.get(msg.subscriptionId);
      if (!p || p.envId !== envId || p.ws !== ws || !s.leases.acceptsActive(envId, p.lease)) return;
      return P.isComputerPreviewUpdate(msg.update)
        ? p.listener(msg.update)
        : endComputerPreview(s, msg.subscriptionId, { state: "closed", message: "设备返回的画面无效" });
    }
    case "env.external_agent_result":
      return ch.externalAgent.resolveReply(msg.requestId, envId, ws, {
        error: msg.error,
        mapError: (e) => {
          if (ch.externalAgent.match(msg.requestId, envId, ws)?.meta.operation === "model_complete") {
            const timeout = remoteModelTimeout(msg.modelTimeout, msg.firstResponseMs);
            if (timeout) return timeout;
          }
          return new Error(redactErr(e));
        },
        parse: (q) => {
          const result = msg.result?.type === "model_completion" && msg.firstResponseMs !== undefined
            ? { ...msg.result, firstResponseMs: msg.firstResponseMs } : msg.result;
          return matchExtResp(result, q, rawLen) ? result : undefined;
        }, invalidError: "Invalid external agent response",
      });
    case "env.external_agent_stream_delta":
      if (rawLen > 130_000 || !isValidExternalStreamDelta(msg.delta) || msg.delta.envId !== envId) return;
      return void s.onExternalAgentStreamDelta?.(msg.delta);
    case "env.external_agent_tool_request": {
      const handler = msg.scopeKind === "main" ? (s.mainTool ?? s.extTool) : s.extTool;
      if (!handler || !isValidExternalToolRequestMessage(msg, rawLen)) return;
      let pend = s.tReqs.get(ws);
      if (!pend) s.tReqs.set(ws, (pend = new Set()));
      if (pend.has(msg.requestId) || pend.size >= 32) return;
      pend.add(msg.requestId);
      const meta = mainScopeMeta(msg);
      const { requestId, runId, taskId, runEpoch, cwd, allowSubagents, name, args } = msg;
      const base = { type: "hub.external_agent_tool_result" as const, ...meta, requestId, runId, taskId, runEpoch };
      void handler({ ...meta, runId, taskId, runEpoch, cwd, allowSubagents, name, args, envId,
        ...(msg.inlineTextBytes !== undefined && { inlineTextBytes: msg.inlineTextBytes }),
        ...(name === "kulo_android" && msg.callId && { callId: msg.callId }),
      } as never)
        .then((result) => isLive() && sendWsJson(ws, { ...base, result }), (e: unknown) => isLive() && sendWsJson(ws, { ...base, error: redactErr(errMsg(e, "Kulo task tool failed")) }))
        .finally(() => pend!.delete(requestId));
      return;
    }
    case "env.connector_status": {
      if (peer.descriptor.executionKind !== "pi-env" || !P.isConnectorSourceStatus(msg.status)) return;
      const norm: P.ConnectorSourceStatus = { ...msg.status, envId, envName: peer.descriptor.name, platform: peer.descriptor.platform };
      s.cStat.set(`${envId}:${norm.driverId}`, norm);
      return void s.connectors?.onStatus?.(envId, norm);
    }
    case "env.connector_events": {
      const allowAndroid = isAndroid(peer);
      if (peer.descriptor.executionKind !== "pi-env" && !allowAndroid) return;
      const raw = msg.batch as Partial<P.ConnectorEventBatch> | undefined;
      if (!P.isConnectorEventBatch(raw) || (allowAndroid && raw.driverId !== "android-notifications") || (!allowAndroid && raw.driverId === "android-notifications")) {
        if (raw && typeof raw.batchId === "string" && typeof raw.streamId === "string" && typeof raw.sourceEpoch === "string") {
          sendWsJson(ws, {
            type: "hub.connector_ack",
            ack: {
              batchId: raw.batchId.slice(0, 160),
              driverId: allowAndroid ? "android-notifications" : "macos-notifications",
              streamId: raw.streamId.slice(0, 256),
              sourceEpoch: raw.sourceEpoch.slice(0, 160),
              status: "rejected",
              code: "invalid_batch",
            },
          });
        }
        return;
      }
      return void dispatchConnectorBatch(s, envId, raw).then((ack) => isLive() && sendWsJson(ws, { type: "hub.connector_ack", ack }));
    }
    case "env.artifact_preview_result":
      return ch.artifactPreview.resolveReply(msg.requestId, envId, ws, {
        error: msg.error, mapError: err => new Error(artifactPreviewError(err)),
        invalidError: "artifact_preview_invalid_result",
        parse: request => msg.error === undefined && Object.keys(msg).length === 3 &&
          rawBytes <= P.ARTIFACT_PREVIEW_MAX_RESULT &&
          P.isArtifactPreviewResult(msg.result, request) ? msg.result : undefined,
      });
    case "env.computer_result":
      return platReply(
        ch.computer, msg.requestId, msg.result, msg.error, P.isComputerUseResult, P.COMPUTER_USE_MAX_RESULT,
        "Invalid computer-use response", () => new Error("Computer-use device could not confirm the operation; observe the target before retrying"),
      );
    case "env.host_action_result":
      return platReply(ch.hostAction, msg.requestId, msg.result, msg.error, P.isHostActionResult, P.HOST_ACTION_MAX_RESULT, "Invalid host action response", (e) => new Error(redactErr(e)));
    case "env.project_result":
      return ch.project.resolveReply(msg.requestId, envId, undefined, {
        error: msg.error, mapError: (e) => Object.assign(new Error(e.slice(0, 2000)), msg.errorCode && PROJECT_ERR_CODES.has(msg.errorCode) ? { code: msg.errorCode } : {}),
        parse: () => (msg.result && typeof msg.result === "object" ? msg.result : undefined), invalidError: "Env returned an invalid directory response",
      });
    case "env.stream_ready": {
      const e = peer.mux.streams.get(msg.streamId);
      if (!e || e.meta.ready) return;
      clearTimeout(e.meta.timer);
      e.meta.ready = true;
      e.meta.sock.write("OK\n");
      const rem = e.meta.rem;
      if (!rem) return;
      e.meta.rem = undefined;
      return sendStreamPayload(peer, e.streamId, rem);
    }
    case "env.stream_ack": return peer.mux.ackOutgoing(msg.streamId, msg.rxSeq, true);
    case "env.stream_closed":
      peer.closeIds.delete(msg.streamId);
      return dropStream(peer, msg.streamId, msg.error ?? "Remote daemon failed to start", true);
  }
}

export function attachEnvWebSocket(ws: WebSocket, s: BridgeState, observed?: P.DeviceTransport) {
  // Only the accepting server can supply route evidence, never an env.register frame.
  let transport: P.DeviceTransport | undefined = (observed?.transportRoute || observed?.ipFamily)
    ? pickDefined(observed, ["transportRoute", "relayNodeId", "p2pPath", "ipFamily", "relayIpFamily"])
    : undefined;
  const conn = { envId: null as string | null, lease: undefined as string | undefined };
  const activePeer = (touch = true): RemoteWsPeer | undefined => {
    if (s.closed || !conn.envId) return undefined;
    if (!s.leases.acceptsActive(conn.envId, conn.lease)) return closeWs(ws, 4009, "Stale connection lease");
    const p = s.peers.get(conn.envId);
    if (!p || p.ws !== ws) return undefined;
    if (touch) {
      p.missed = 0;
      p.descriptor.lastSeenAt = Date.now();
    }
    return p;
  };
  ws.on("ping", () => activePeer()).on("pong", () => activePeer()).on("error", () => {});
  ws.on("message", (data, isBin) => {
    if (s.closed) return void closeWs(ws, 1001, "Hub shutting down");
    if (conn.envId && !activePeer(isBin)) return;
    if (isBin) {
      const peer = conn.envId ? s.peers.get(conn.envId) : undefined;
      if (!peer || peer.ws !== ws) return;
      return peer.mux.handleBinary(data, peer.resumable, {
        canDeliver: (e) => e.meta.ready && !e.meta.sock.destroyed,
        deliver: (e, p) => { e.meta.sock.write(p); },
        sendAck: (streamId, rxSeq) => sendWsJson(peer.ws, { type: "hub.stream_ack", streamId, rxSeq }),
        onGap: (e) => dropStream(peer, e.streamId, "Stream sequence gap detected", false, true),
      });
    }
    const raw = data.toString("utf8");
    const bytes = Buffer.byteLength(raw);
    if (conn.envId && s.peers.get(conn.envId)?.descriptor.executionKind === "native-device" && bytes > 1024 * 1024 + 4096) return void closeWs(ws, 4002, "Android control frame too large");
    if (conn.envId && bytes > P.CONNECTOR_MAX_BATCH_BYTES + 16_384 && raw.includes('"env.connector_events"')) {
      const ack = oversizedConnAck(raw);
      return void (ack && sendWsJson(ws, { type: "hub.connector_ack", ack }));
    }
    const msg = tryCall(() => JSON.parse(raw) as P.EnvToHubControlMessage);
    if (msg === undefined) return void closeWs(ws, 1003, "Invalid JSON control frame");
    if (!isRecord(msg)) return void closeWs(ws, 4002, "Invalid control frame");
    if (msg.type === "env.register") {
      const bound = handleRegister(s, ws, msg as EnvMsg<"env.register">, conn.envId, transport);
      if (bound) Object.assign(conn, bound);
      return;
    }
    if (!conn.envId) return void closeWs(ws, 4003, "Must register first");
    const peer = activePeer(true);
    if (peer) dispatchEnvMsg(s, conn.envId, conn.lease, peer, ws, msg as P.EnvToHubControlMessage, raw.length, bytes);
  });
  ws.on("close", (code) => {
    s.relay.disconnect(ws, "Env disconnected before public probe completed");
    const envId = conn.envId;
    const peer = envId ? s.peers.get(envId) : undefined;
    if (!envId || !peer || peer.ws !== ws) return;
    s.voiceEdge?.onEnvDisconnected?.(envId);
    const intentional = s.closed || !s.remoteOn || s.revoked.has(envId) || CLOSE_OK.has(code);
    const canGrace = !intentional && peer.resumable && peer.descriptor.executionKind !== "native-device" && s.resumeGraceMs > 0;
    failEnvChannels(s, envId, "disconnected");
    s.tReqs.delete(ws);
    if (!canGrace) {
      teardownPeer(peer, "Env WebSocket disconnected", false);
      return s.notifyChange();
    }
    Object.assign(peer, { ws: null, missed: 0, state: "reconnecting", graceT: clearTimer(peer.graceT) });
    for (const e of peer.mux.streams.values()) {
      if (e.meta.sock.destroyed) continue;
      e.meta.sock.pause();
      e.meta.paused = true;
    }
    peer.graceT = after(s.resumeGraceMs, () => {
      if (s.peers.get(envId) !== peer || peer.state !== "reconnecting") return;
      teardownPeer(peer, "Env reconnect grace period expired", false);
      s.notifyChange();
    });
  });
  // A forwarding report can arrive on the relay's control channel before or
  // after registration. Bind it to this socket, never just to the device ID.
  return (relay: string | { relayNodeId: string; ipFamily?: P.IpFamily; relayIpFamily?: P.IpFamily }) => {
    if (transport?.transportRoute || s.closed || !isOpenWs(ws)) return;
    const next = typeof relay === "string"
      ? { transportRoute: "relay" as const, relayNodeId: relay }
      : pickDefined({ transportRoute: "relay" as const, ...relay }, ["transportRoute", "relayNodeId", "ipFamily", "relayIpFamily"]);
    transport = next;
    const peer = activePeer(false);
    if (peer) {
      peer.transport = transport;
      s.notifyChange();
    }
  };
}
