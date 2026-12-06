import { createHash } from "node:crypto";
import type { Connection } from "@earendil-works/pi-env";
import type { WebSocket } from "ws";
import * as P from "@kulo/protocol";
import {
  abortBridgeStream, checkedBrowserResult, extractOversizedConnectorAck, failAllBridgeStreams,
  isMatchingExternalAgentResponse, isValidEnvRegisterMetadata, sendBridgeStreamPayload,
  teardownBridgeStream, type BridgeRelayControl, type RemoteWsPeer,
} from "./bridge-relay.js";
import { isValidExternalToolRequestMessage } from "./external-agent-validation.js";
import type { ExternalAgentToolHandler, MainBrainToolHandler } from "./external-agents.js";
import {
  codedErr, errMsg, isOpenWs, omitUndefined, sameToken, sendWsJson,
  type AbortableTaskMap, type BridgeConnectionLeases, type EnvMsg, type HubMsg,
  type PendingRpcChannel, type PendingRpcRegistry,
} from "./rpc-channel.js";
import { WsStreamMux } from "./ws-stream-mux.js";

const PROJECT_ERR_CODES = new Set(["project_directory_unavailable", "staged_workspace_conflict", "staged_workspace_oversized"]);
const INTENTIONAL_CLOSE_CODES = new Set([1000, 4000, 4001, 4002, 4003, 4009]);
const redactErr = (e: string) => P.redactSensitiveText(e).slice(0, 2000);
const isAndroidNative = (p: RemoteWsPeer) =>
  p.descriptor.executionKind === "native-device" && P.resolveMobileDeviceKind(p.descriptor.platform) === "android";

export type ProjectResultValue = NonNullable<EnvMsg<"env.project_result">["result"]>;
export type NotificationClassifier = (req: P.AndroidNotificationClassification, signal: AbortSignal) => Promise<P.AndroidNotificationClassificationResult>;

export interface ConnectorHandlers {
  onStatus?: (envId: string, status: P.ConnectorSourceStatus) => void;
  onEvents?: (envId: string, batch: P.ConnectorEventBatch) => Promise<P.ConnectorBatchAck> | P.ConnectorBatchAck;
}

export interface EnvClusterHandlers {
  getRegistrationPayload?: (envId: string) => Pick<
    HubMsg<"hub.registered">, "cluster" | "standby" | "relayConfig" | "hubId" | "hubEndpoints" | "hubSpkiSHA256"
  > | undefined;
  onSyncStatus?: (envId: string, status: P.ClusterSyncStatus) => void;
  onPeerRegistered?: (envId: string, descriptor: P.EnvNodeDescriptor) => void;
  onRelayStatus?: (envId: string, status: P.EnvRelayStatusReport) => void;
}

export interface BridgeRpcChannels {
  [key: string]: PendingRpcChannel<any, any>;
  android: PendingRpcChannel<P.AndroidResult, P.AndroidRequest>;
  androidControl: PendingRpcChannel<P.AndroidControlResult, P.AndroidCancel>;
  externalAgent: PendingRpcChannel<P.ExternalAgentResponse, P.ExternalAgentRequest>;
  project: PendingRpcChannel<ProjectResultValue>;
  browser: PendingRpcChannel<P.BrowserResult, { profileRef: string; jobId?: string }>;
  computer: PendingRpcChannel<P.ComputerUseResult, P.ComputerUseRequest>;
  hostAction: PendingRpcChannel<P.HostActionResult, P.HostActionRequest>;
  connector: PendingRpcChannel<P.ConnectorCallResult>;
}

export interface PreviewSub {
  envId: string; ws?: WebSocket; lease?: string; listener: (u: P.ComputerPreviewUpdate) => void; stop?: () => void;
}

export interface BridgeState {
  closed: boolean; remoteOn: boolean; hubId: string; localEnvId: string;
  readonly hubInstanceId: string; readonly resumeGraceMs: number;
  readonly options: { authToken?: string; envTokens?: Record<string, string> };
  trustMode: P.ExecutionTrustMode; trustRev: number; connConfig: P.ConnectorSourceConfig;
  readonly peers: Map<string, RemoteWsPeer>; readonly tokens: Map<string, string>;
  readonly names: Map<string, string>; readonly revoked: Set<string>;
  readonly pendingRev: Map<string, Set<string>>; readonly connStatus: Map<string, P.ConnectorSourceStatus>;
  readonly toolReqs: Map<WebSocket, Set<string>>; readonly previews: Map<string, PreviewSub>;
  readonly leases: BridgeConnectionLeases; readonly relay: BridgeRelayControl;
  readonly rpc: PendingRpcRegistry<BridgeRpcChannels>; readonly notifyTasks: AbortableTaskMap<{ bindingId: string }>;
  cluster?: EnvClusterHandlers; connectors?: ConnectorHandlers; extTool?: ExternalAgentToolHandler;
  mainTool?: MainBrainToolHandler; classifier?: NotificationClassifier;
  makeRelayConn: (envId: string) => Connection;
  revokeProjectDirectory: (envId: string, projectId: string) => Promise<{ cleanupPending: boolean }>;
  notifyChange: () => void;
}

export const displayDescriptor = (s: BridgeState, d: P.EnvNodeDescriptor): P.EnvNodeDescriptor => ({
  ...d, name: s.names.get(d.id) ?? d.name, ...(d.publicIps ? { publicIps: [...d.publicIps] } : {}),
});

export const isExclusiveCredential = (s: BridgeState, id: string, token: string | undefined): boolean =>
  typeof token === "string" && token.length > 0 && !sameToken(token, s.options.authToken) &&
  ![...Object.entries(s.options.envTokens ?? {}), ...s.tokens].some(([other, v]) => other !== id && sameToken(token, v));

export const cancelNotifications = (s: BridgeState, envId: string): void => {
  const ws = s.peers.get(envId)?.ws;
  if (ws) s.notifyTasks.abortAll(ws);
};

export function endComputerPreview(s: BridgeState, id: string, update?: P.ComputerPreviewUpdate): void {
  const p = s.previews.get(id);
  if (!p) return;
  s.previews.delete(id); p.stop?.();
  sendWsJson(p.ws, { type: "hub.computer_preview_unsubscribe", subscriptionId: id });
  if (update) p.listener(update);
}

export async function dispatchConnectorBatch(
  s: BridgeState, envId: string, batch: P.ConnectorEventBatch,
): Promise<P.ConnectorBatchAck> {
  const { batchId, driverId, streamId, sourceEpoch, cursorAfter } = batch;
  const base = { batchId, driverId, streamId, sourceEpoch, cursorAfter };
  if (!s.connectors?.onEvents) return { ...base, status: "rejected", code: "assistant_unavailable" };
  try { return await s.connectors.onEvents(envId, batch); } catch { return { ...base, status: "rejected", code: "ingest_failed" }; }
}

export function failEnvChannels(
  s: BridgeState, envId: string, kind: "reconnected" | "disconnected" | "credential" | "lease" | "disabled" | "removed",
): void {
  const suffix: Record<typeof kind, string> = {
    reconnected: "reconnected before confirming the operation", disconnected: "disconnected before confirming the operation",
    credential: "credential changed", lease: "connection lease changed", disabled: "Device interconnection disabled", removed: "removed",
  };
  const msg = (label: string) => (kind === "disabled" ? suffix.disabled : `${label} ${suffix[kind]}`);
  for (const [id, p] of s.previews) if (p.envId === envId) endComputerPreview(s, id, { state: "closed", message: "设备画面连接已断开" });
  const extMsg = kind === "disconnected"
    ? "External agent device disconnected; inspect the existing run after reconnecting"
    : kind === "removed" ? "External agent device removed before confirming the operation" : msg("External agent device");
  s.rpc.failEnv(envId, {
    ...(kind !== "credential" && kind !== "lease" ? { browser: msg("Browser device") } : {}),
    computer: msg("Computer-use device"),
    hostAction: kind === "reconnected" || kind === "disconnected" ? `Device ${kind} before confirming the host action` : msg("Device"),
    android: msg("Android device"), androidControl: msg("Android device"),
    ...(kind === "reconnected" || kind === "disconnected" ? { project: msg("Project device") } : {}),
    externalAgent: extMsg, connector: () => codedErr(extMsg, "env_disconnected"),
  });
}

export function teardownPeer(peer: RemoteWsPeer, reason: string, closeConn: boolean, closeWs?: [number, string]): void {
  if (peer.graceTimer) { clearTimeout(peer.graceTimer); peer.graceTimer = undefined; }
  peer.missedPings = 0; peer.connectionState = "offline"; peer.descriptor.online = false;
  if (closeConn) { peer.connection?.close(); for (const c of peer.connectionsByMode.values()) c.close(); peer.connectionsByMode.clear(); }
  failAllBridgeStreams(peer, reason);
  const ws = peer.ws; peer.ws = null;
  if (closeWs && ws) try { ws.close(closeWs[0], closeWs[1]); } catch { /* ignore */ }
}

function acknowledgeRegistration(
  s: BridgeState, ws: WebSocket, d: P.EnvNodeDescriptor, resume: boolean, closeStreams: number[], resumedStreams?: P.StreamResumeState[],
): void {
  const piEnv = d.executionKind === "pi-env", meta = piEnv ? s.cluster?.getRegistrationPayload?.(d.id) : undefined;
  const conn = piEnv && d.capabilities.includes(P.CONNECTORS_CAPABILITY);
  const relay = piEnv && d.capabilities.includes(P.PUBLIC_RELAY_CAPABILITY);
  const trusted = piEnv && P.hasTrustedHostExecutionCapability(d.capabilities);
  sendWsJson(ws, {
    type: "hub.registered", envId: d.id,
    hubId: meta?.hubId ?? (conn || relay || meta?.hubEndpoints || meta?.hubSpkiSHA256 ? s.hubId : undefined),
    connectorsSupported: conn || undefined, hubInstanceId: resume ? s.hubInstanceId : undefined,
    streamResumeSupported: resume || undefined, resumedStreams, closeStreams: resume && closeStreams.length ? closeStreams : undefined,
    cluster: meta?.cluster, standby: meta?.standby, hubSpkiSHA256: meta?.hubSpkiSHA256, hubEndpoints: meta?.hubEndpoints,
    relayConfig: relay ? meta?.relayConfig : undefined,
    executionTrustMode: trusted ? s.trustMode : undefined, executionTrustModeRevision: trusted ? s.trustRev : undefined,
  } satisfies HubMsg<"hub.registered">);
  if (conn) sendWsJson(ws, { type: "hub.connector_config", config: s.connConfig });
}

function handleRegister(
  s: BridgeState, ws: WebSocket, msg: EnvMsg<"env.register">, boundEnvId: string | null,
): { envId: string; lease?: string } | undefined {
  const reject = (code: number, reason: string) => { ws.close(code, reason); return undefined; };
  if (!s.remoteOn) return reject(4003, "Device interconnection disabled");
  const envId = typeof msg.envId === "string" ? msg.envId.trim() : "";
  if (!envId || envId === "local" || envId === s.localEnvId) return reject(4002, "Invalid or reserved envId");
  if (boundEnvId && boundEnvId !== envId) return reject(4002, "Env identity cannot change on a live connection");
  const expected = !s.revoked.has(envId) ? s.tokens.get(envId) ?? s.options.envTokens?.[envId] : undefined;
  if (!expected || !sameToken(msg.token, expected) || sameToken(msg.token, s.options.authToken)) return reject(4001, "Unauthorized Env identity");
  const credentialDigest = createHash("sha256").update(expected).digest("hex");
  const regLease = s.leases.registration(envId, msg.connectionLease);
  if (!regLease) return reject(4009, "Stale connection lease");
  if (!isValidEnvRegisterMetadata(msg)) return reject(4002, "Invalid device metadata");
  const executionKind = msg.executionKind ?? "pi-env";
  if (P.isWatchOsPlatform(msg.platform) || (executionKind === "native-device" &&
      (msg.capabilities.some((c) => c !== "android-device") || (P.resolveMobileDeviceKind(msg.platform) !== "android" && msg.capabilities.length > 0)))) {
    return reject(4002, "Unsupported native device capability");
  }

  const capabilities = executionKind === "native-device" || msg.capabilities.length ? msg.capabilities : ["fs", "bash"];
  const supportsResume = executionKind === "pi-env" && capabilities.includes(P.STREAM_RESUME_CAPABILITY);
  const reported = msg.activeStreams ?? [], now = Date.now();
  let peer = s.peers.get(envId);
  const prevSocket = peer?.ws;
  const hasCred = s.tokens.has(envId) || Object.hasOwn(s.options.envTokens ?? {}, envId);
  const overlap = peer?.connectionState === "online" && prevSocket && prevSocket !== ws && reported.length > 0 &&
    (prevSocket.readyState === prevSocket.CLOSING || (hasCred && isExclusiveCredential(s, envId, expected)));
  const envStreamMap = new Map(reported.map((st) => [st.streamId, st.rxSeq]));
  let closeStreams = [...new Set([...reported.map((st) => st.streamId), ...(peer?.pendingCloseStreamIds ?? [])])];
  let resumedStreams: P.StreamResumeState[] | undefined;

  if (peer?.descriptor.online && peer.credentialDigest === credentialDigest && peer.streamResumeSupported && supportsResume &&
      regLease === "active" && peer.connectionLease === msg.connectionLease && msg.hubInstanceId === s.hubInstanceId &&
      executionKind === (peer.descriptor.executionKind ?? "pi-env") && (peer.connectionState === "reconnecting" || overlap)) {
    const matches: P.StreamResumeState[] = [], closeSet = new Set(peer.pendingCloseStreamIds);
    for (const [id, rxSeq] of envStreamMap) {
      const e = peer.mux.streams.get(id);
      if (e?.meta.ready && e.buffer && !e.meta.tcpSocket.destroyed && !closeSet.has(id) &&
          rxSeq >= e.acknowledgedTxSeq && rxSeq <= e.buffer.txSeq) matches.push({ streamId: id, rxSeq: e.buffer.rxSeq });
      else closeSet.add(id);
    }
    if (peer.connectionState === "reconnecting" || matches.length > 0) { resumedStreams = matches; closeStreams = [...closeSet]; }
  }

  const descriptor: P.EnvNodeDescriptor = omitUndefined({
    id: envId, name: msg.name || envId, kind: "reverse-ws" as const, online: true,
    platform: msg.platform, arch: msg.arch, rootDir: msg.rootDir, executionKind, capabilities,
    connectedAt: peer && resumedStreams ? peer.descriptor.connectedAt : now, lastSeenAt: now,
    info: msg.info, listenPort: msg.listenPort, publicIps: msg.publicIps ? [...new Set(msg.publicIps)] : undefined,
    mobileSpkiSHA256: msg.mobileSpkiSHA256, standbyPublicKey: msg.standbyPublicKey,
    identityPublicKey: msg.identityPublicKey, clusterEpoch: msg.clusterEpoch,
  });
  const ack = () => acknowledgeRegistration(s, ws, descriptor, supportsResume, closeStreams, resumedStreams);
  const handoff = regLease === "staged" || Boolean(resumedStreams && prevSocket);
  if (!isOpenWs(ws) || (handoff && !s.leases.acknowledgeHandoff(envId, msg.connectionLease, ws, ack))) return;

  if (peer?.graceTimer) { clearTimeout(peer.graceTimer); peer.graceTimer = undefined; }
  if (peer && (!resumedStreams || prevSocket)) {
    cancelNotifications(s, envId); s.relay.disconnect(peer.ws, "Env connection was replaced before public probe completed");
    failEnvChannels(s, envId, "reconnected"); if (prevSocket) s.toolReqs.delete(prevSocket);
  }

  const patch = {
    ws, connectionState: "online" as const, missedPings: 0, streamResumeSupported: supportsResume,
    connectionLease: msg.connectionLease, credentialDigest, descriptor,
  };
  if (peer && resumedStreams) {
    Object.assign(peer, patch);
    const kept = new Set(resumedStreams.map((st) => st.streamId));
    for (const id of [...peer.mux.streams.keys()]) if (!kept.has(id)) teardownBridgeStream(peer, id, "Remote daemon exited during disconnect");
  } else {
    if (peer) {
      const queued = [...peer.pendingOpenStreams];
      peer.pendingOpenStreams.clear(); peer.pendingCloseStreamIds.clear();
      failAllBridgeStreams(peer, "Reconnected");
      for (const item of queued) peer.pendingOpenStreams.add(item);
      if (executionKind !== (peer.descriptor.executionKind ?? "pi-env")) { peer.connection?.close(); peer.connection = null; }
      for (const c of peer.connectionsByMode.values()) c.close();
      peer.connectionsByMode.clear(); Object.assign(peer, patch);
    } else {
      peer = {
        ...patch, connection: null, connectionsByMode: new Map(), mux: new WsStreamMux(),
        nextStreamId: 1, pendingCloseStreamIds: new Set(), pendingOpenStreams: new Set(),
      };
      s.peers.set(envId, peer);
    }
    if (executionKind === "pi-env" && !peer.connection) peer.connection = s.makeRelayConn(envId);
  }
  if (prevSocket && prevSocket !== ws) prevSocket.close(4000, "Replaced by newer connection");
  if (!handoff) ack();

  for (const { streamId } of resumedStreams ?? []) {
    const e = peer.mux.replay(streamId, envStreamMap.get(streamId) ?? 0, ws);
    if (e?.meta.pausedForDisconnect && !e.meta.tcpSocket.destroyed) { e.meta.pausedForDisconnect = false; e.meta.tcpSocket.resume(); }
  }
  for (const item of [...peer.pendingOpenStreams]) { peer.pendingOpenStreams.delete(item); item.open(); }
  s.cluster?.onPeerRegistered?.(envId, displayDescriptor(s, peer.descriptor));
  const pendingRev = s.pendingRev.get(envId);
  if (executionKind === "pi-env" && pendingRev?.size) {
    void Promise.all([...pendingRev].map((pid) => s.revokeProjectDirectory(envId, pid))).then(() => s.notifyChange())
      .catch((err: unknown) => console.error("[KuloEnv:revocation]", errMsg(err, "Project revocation failed")));
  }
  s.notifyChange();
  return { envId, lease: msg.connectionLease };
}

function handleNotificationClassify(
  s: BridgeState, envId: string, lease: string | undefined, peer: RemoteWsPeer, ws: WebSocket, req: P.AndroidNotificationClassification,
): void {
  if (!isAndroidNative(peer) || !P.isAndroidNotificationClassification(req) || req.deviceId !== envId) {
    ws.close(4002, "Invalid Android notification request"); return;
  }
  if (s.notifyTasks.has(req.requestId)) return;
  const isCurrent = () =>
    s.peers.get(req.deviceId)?.ws === ws && s.remoteOn && !s.revoked.has(req.deviceId) && s.leases.acceptsActive(req.deviceId, lease) &&
    Boolean(peer.descriptor.android?.enabled && !peer.descriptor.android.paused && peer.descriptor.android.grants.includes("notifications"));
  const { ruleText: _r, defaultRule: _d, notification: _n, ...identity } = req;
  const hash = [req.hubId, req.deviceId, String(req.ruleRevision), req.notificationId, req.notificationVersion].join("\0");
  const decisionId = "notification-" + createHash("sha256").update(hash).digest("hex");
  const errRes = (error: string): P.AndroidNotificationClassificationResult => ({ ...identity, decisionId, error });
  if (!isCurrent() || s.notifyTasks.countForWs(ws) >= 2) {
    sendWsJson(ws, { type: "hub.notification_decision", result: errRes(isCurrent() ? "notification_rate_limited" : "notification_permission_required") });
    return;
  }
  const ctrl = s.notifyTasks.start(req.requestId, ws, { bindingId: req.bindingId });
  const sendDec = (result: P.AndroidNotificationClassificationResult) => {
    if (isCurrent() && !ctrl.signal.aborted) sendWsJson(ws, { type: "hub.notification_decision", result });
  };
  void Promise.resolve().then(() => (s.classifier ? s.classifier(req, ctrl.signal) : errRes("notification_model_required")))
    .then(
      (res) => sendDec(P.isAndroidNotificationClassificationResult(res, req) && res.decisionId === decisionId ? res : errRes("notification_model_invalid_output")),
      () => sendDec(errRes("notification_model_unavailable")),
    ).finally(() => s.notifyTasks.release(req.requestId, ctrl));
}

function dispatchEnvMessage(
  s: BridgeState, envId: string, lease: string | undefined, peer: RemoteWsPeer, ws: WebSocket, msg: P.EnvToHubControlMessage, rawLen: number,
): void {
  const ch = s.rpc.channels;
  const isLive = () => s.peers.get(envId)?.ws === ws && !s.closed;
  const platformReply = <TReq, TRes extends { platform: string }>(
    chan: PendingRpcChannel<TRes, TReq>, id: string, result: unknown, error: string | undefined,
    guard: (r: unknown, req: TReq) => r is TRes, maxBytes: number, invalidError: string, mapError: (e: string) => Error,
  ) => chan.resolveReply(id, envId, ws, {
    error, mapError, invalidError,
    parse: (req) => (guard(result, req) && result.platform === peer.descriptor.platform && rawLen <= maxBytes + 4096 ? result : undefined),
  });

  switch (msg.type) {
    case "env.relay_status":
    case "env.public_probe_result": s.relay.receive(envId, ws, msg); return;
    case "env.sync_status":
      if (peer.descriptor.executionKind !== "pi-env" || !P.isClusterSyncStatus(msg.status)) { ws.close(4002, "Invalid cluster sync status"); return; }
      s.cluster?.onSyncStatus?.(envId, msg.status); return;
    case "env.android_status":
      if (!isAndroidNative(peer) || !P.isAndroidEnvStatus(msg.status)) { ws.close(4002, "Invalid Android capability status"); return; }
      peer.descriptor.android = JSON.parse(JSON.stringify(msg.status));
      if (!msg.status.enabled || msg.status.paused || !msg.status.grants.includes("notifications")) s.notifyTasks.abortAll(ws);
      peer.descriptor.capabilities = ["android-device", "android-native-v1", ...msg.status.capabilities.map((c) => `android:${c.action}`)];
      s.notifyChange(); return;
    case "env.notification_classify": handleNotificationClassify(s, envId, lease, peer, ws, msg.request); return;
    case "env.notification_cancel": s.notifyTasks.abort(msg.requestId, ws, (m) => m.bindingId === msg.bindingId); return;
    case "env.connector_call_result":
      if (!ch.connector.match(msg.requestId, envId, ws)) return;
      ch.connector.finish(msg.requestId, rawLen > P.CONNECTOR_MAX_BATCH_BYTES * 2
        ? { ok: false, code: "result_too_large", error: "连接器返回数据超出大小限制" }
        : msg.result && typeof msg.result === "object" && typeof msg.result.ok === "boolean"
          ? msg.result : { ok: false, code: "invalid_result", error: "连接器返回格式无效" });
      return;
    case "env.android_result":
      ch.android.resolveReply(msg.requestId, envId, ws, { parse: (req) => (P.isAndroidResult(msg.result, req) ? msg.result : undefined), invalidError: "Invalid Android operation response" }); return;
    case "env.android_control_result":
      ch.androidControl.resolveReply(msg.requestId, envId, ws, {
        parse: (req) => (P.isAndroidControlResult(msg.result) && msg.result.controlId === req.controlId && msg.result.ticketId === req.ticketId && msg.result.runEpoch === req.runEpoch ? msg.result : undefined),
        invalidError: "Invalid Android stop response",
      }); return;
    case "env.computer_preview": {
      const p = s.previews.get(msg.subscriptionId);
      if (!p || p.envId !== envId || p.ws !== ws || !s.leases.acceptsActive(envId, p.lease)) return;
      if (!P.isComputerPreviewUpdate(msg.update)) endComputerPreview(s, msg.subscriptionId, { state: "closed", message: "设备返回的画面无效" });
      else p.listener(msg.update);
      return;
    }
    case "env.external_agent_result":
      ch.externalAgent.resolveReply(msg.requestId, envId, ws, {
        error: msg.error, mapError: (e) => new Error(redactErr(e)),
        parse: (req) => (isMatchingExternalAgentResponse(msg.result, req, rawLen) ? msg.result : undefined), invalidError: "Invalid external agent response",
      }); return;
    case "env.external_agent_tool_request": {
      const handler = msg.scopeKind === "main" ? (s.mainTool ?? s.extTool) : s.extTool;
      if (!handler || !isValidExternalToolRequestMessage(msg, rawLen)) return;
      let pending = s.toolReqs.get(ws);
      if (!pending) s.toolReqs.set(ws, pending = new Set());
      if (pending.has(msg.requestId) || pending.size >= 32) return;
      pending.add(msg.requestId);
      const meta = msg.scopeKind === "main" ? { scopeKind: "main" as const, conversationId: msg.conversationId!, turnToken: msg.turnToken! } : {};
      const { requestId, runId, taskId, runEpoch, cwd, allowSubagents, name, args } = msg;
      const base = { type: "hub.external_agent_tool_result" as const, ...meta, requestId, runId, taskId, runEpoch };
      void handler({ ...meta, runId, taskId, runEpoch, cwd, allowSubagents, name, args, envId } as never).then(
        (result) => { if (isLive()) sendWsJson(ws, { ...base, result }); },
        (err: unknown) => { if (isLive()) sendWsJson(ws, { ...base, error: redactErr(errMsg(err, "Kulo task tool failed")) }); },
      ).finally(() => pending!.delete(requestId));
      return;
    }
    case "env.connector_status":
      if (peer.descriptor.executionKind !== "pi-env" || !P.isConnectorSourceStatus(msg.status)) return;
      {
        const norm: P.ConnectorSourceStatus = { ...msg.status, envId, envName: peer.descriptor.name, platform: peer.descriptor.platform };
        s.connStatus.set(`${envId}:${norm.driverId}`, norm); s.connectors?.onStatus?.(envId, norm);
      }
      return;
    case "env.connector_events":
      if (peer.descriptor.executionKind !== "pi-env") return;
      {
        const raw = msg.batch as Partial<P.ConnectorEventBatch> | undefined;
        if (!P.isConnectorEventBatch(raw)) {
          if (raw && typeof raw.batchId === "string" && typeof raw.streamId === "string" && typeof raw.sourceEpoch === "string") {
            sendWsJson(ws, { type: "hub.connector_ack", ack: { batchId: raw.batchId.slice(0, 160), driverId: "macos-notifications", streamId: raw.streamId.slice(0, 256), sourceEpoch: raw.sourceEpoch.slice(0, 160), status: "rejected", code: "invalid_batch" } });
          }
          return;
        }
        void dispatchConnectorBatch(s, envId, raw).then((ack) => { if (isLive()) sendWsJson(ws, { type: "hub.connector_ack", ack }); });
      }
      return;
    case "env.computer_result":
      platformReply(ch.computer, msg.requestId, msg.result, msg.error, P.isComputerUseResult, P.COMPUTER_USE_MAX_RESULT,
        "Invalid computer-use response", () => new Error("Computer-use device could not confirm the operation; observe the target before retrying"));
      return;
    case "env.host_action_result":
      platformReply(ch.hostAction, msg.requestId, msg.result, msg.error, P.isHostActionResult, P.HOST_ACTION_MAX_RESULT,
        "Invalid host action response", (e) => new Error(redactErr(e)));
      return;
    case "env.browser_result":
      ch.browser.resolveReply(msg.requestId, envId, undefined, {
        error: msg.error, mapError: () => new Error("Flow browser device could not complete the operation"),
        parse: (m) => checkedBrowserResult(msg.result, m.profileRef, m.jobId), invalidError: "Invalid browser response",
      }); return;
    case "env.project_result":
      ch.project.resolveReply(msg.requestId, envId, undefined, {
        error: msg.error,
        mapError: (e) => Object.assign(new Error(e.slice(0, 2000)), msg.errorCode && PROJECT_ERR_CODES.has(msg.errorCode) ? { code: msg.errorCode } : {}),
        parse: () => (msg.result && typeof msg.result === "object" ? msg.result : undefined), invalidError: "Env returned an invalid project response",
      }); return;
    case "env.stream_ready": {
      const e = peer.mux.streams.get(msg.streamId);
      if (e && !e.meta.ready) {
        clearTimeout(e.meta.readyTimer); e.meta.ready = true; e.meta.tcpSocket.write("OK\n");
        if (e.meta.pendingRemainder) { const rem = e.meta.pendingRemainder; e.meta.pendingRemainder = undefined; sendBridgeStreamPayload(peer, e.streamId, rem); }
      }
      return;
    }
    case "env.stream_ack": peer.mux.ackOutgoing(msg.streamId, msg.rxSeq, true); return;
    case "env.stream_closed":
      peer.pendingCloseStreamIds.delete(msg.streamId);
      teardownBridgeStream(peer, msg.streamId, msg.error ?? "Remote daemon failed to start", true); return;
  }
}

export function attachEnvWebSocket(ws: WebSocket, s: BridgeState): void {
  let boundEnvId: string | null = null, boundLease: string | undefined;
  const activePeer = (touchNow = true): RemoteWsPeer | undefined => {
    if (s.closed || !boundEnvId) return undefined;
    if (!s.leases.acceptsActive(boundEnvId, boundLease)) { ws.close(4009, "Stale connection lease"); return undefined; }
    const p = s.peers.get(boundEnvId);
    if (!p || p.ws !== ws) return undefined;
    if (touchNow) { p.missedPings = 0; p.descriptor.lastSeenAt = Date.now(); }
    return p;
  };
  ws.on("ping", () => activePeer()); ws.on("pong", () => activePeer());
  ws.on("message", (data, isBinary) => {
    if (s.closed) { ws.close(1001, "Hub shutting down"); return; }
    if (boundEnvId && !activePeer(isBinary)) return;
    if (isBinary) {
      const peer = boundEnvId ? s.peers.get(boundEnvId) : undefined;
      if (!peer || peer.ws !== ws) return;
      peer.mux.handleBinary(data, peer.streamResumeSupported, {
        canDeliver: (e) => e.meta.ready && !e.meta.tcpSocket.destroyed,
        deliver: (e, payload) => { e.meta.tcpSocket.write(payload); },
        sendAck: (streamId, rxSeq) => sendWsJson(peer.ws, { type: "hub.stream_ack", streamId, rxSeq }),
        onGap: (e) => abortBridgeStream(peer, e.streamId, "Stream sequence gap detected"),
      });
      return;
    }
    const rawText = data.toString("utf8"), bytes = Buffer.byteLength(rawText);
    if (boundEnvId && s.peers.get(boundEnvId)?.descriptor.executionKind === "native-device" && bytes > 1024 * 1024 + 4096) {
      ws.close(4002, "Android control frame too large"); return;
    }
    if (boundEnvId && bytes > P.CONNECTOR_MAX_BATCH_BYTES + 16_384 && rawText.includes('"env.connector_events"')) {
      const ack = extractOversizedConnectorAck(rawText);
      if (ack) sendWsJson(ws, { type: "hub.connector_ack", ack });
      return;
    }
    let msg: P.EnvToHubControlMessage;
    try { msg = JSON.parse(rawText) as P.EnvToHubControlMessage; } catch { ws.close(1003, "Invalid JSON control frame"); return; }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) { ws.close(4002, "Invalid control frame"); return; }
    if (msg.type === "env.register") {
      const bound = handleRegister(s, ws, msg, boundEnvId);
      if (bound) { boundEnvId = bound.envId; boundLease = bound.lease; }
      return;
    }
    if (!boundEnvId) { ws.close(4003, "Must register first"); return; }
    const peer = activePeer(true);
    if (peer) dispatchEnvMessage(s, boundEnvId, boundLease, peer, ws, msg, rawText.length);
  });
  ws.on("close", (code) => {
    s.relay.disconnect(ws, "Env disconnected before public probe completed");
    s.notifyTasks.abortAll(ws);
    if (!boundEnvId) return;
    const peer = s.peers.get(boundEnvId);
    if (!peer || peer.ws !== ws) return;
    const intentional = s.closed || !s.remoteOn || s.revoked.has(boundEnvId) || INTENTIONAL_CLOSE_CODES.has(code);
    const canGrace = !intentional && peer.streamResumeSupported && peer.descriptor.executionKind !== "native-device" && s.resumeGraceMs > 0;
    failEnvChannels(s, boundEnvId, "disconnected"); s.toolReqs.delete(ws);
    if (canGrace) {
      peer.ws = null; peer.missedPings = 0; peer.connectionState = "reconnecting";
      for (const e of peer.mux.streams.values()) if (!e.meta.tcpSocket.destroyed) { e.meta.tcpSocket.pause(); e.meta.pausedForDisconnect = true; }
      if (peer.graceTimer) clearTimeout(peer.graceTimer);
      const envId = boundEnvId;
      peer.graceTimer = setTimeout(() => {
        if (s.peers.get(envId) !== peer || peer.connectionState !== "reconnecting") return;
        teardownPeer(peer, "Env reconnect grace period expired", false); s.notifyChange();
      }, s.resumeGraceMs).unref();
    } else { teardownPeer(peer, "Env WebSocket disconnected", false); s.notifyChange(); }
  });
  ws.on("error", () => {});
}
