import type http from "node:http";
import type { Duplex } from "node:stream";
import { URL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { observeDirectEnvSocket } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { createPushWiring, LiveTaskDelivery } from "../push-wiring.js";
import { issueApprovalRef } from "../push-ticket-authorization.js";
import { attachComputerPreviewSocket } from "../computer-preview-socket.js";
import { compact } from "../core/validation.js";
import { threadPrivacyRevision } from "../hub-display-projection.js";
import type { KuloHub } from "../hub.js";
import { ProjectError } from "../projects.js";
import { topicActivity } from "../topic-activity.js";
import { createTopicReadWriter, parseTopicRead } from "../topic-reads.js";
import { bearerToken, hasPersonalAccess, hasProxyForwardingHeaders, isDirectLocalHttpRequest, isSameOriginHttpRequest } from "./authority.js";
import {
  assertClientCommandAvailable, clientCommandAck, clientCommandError,
  clientCommandReference, dispatchClientCommand, isSharedClientCommand, type ClientCommandReceipt,
} from "./client-commands.js";
import { ClientEventStream, createClientSnapshotPublisher } from "./client-event-stream.js";
import type { createClusterServerRuntime, HubServerState } from "./cluster-server.js";
import { SSE_HEADERS, sseEventFrame, writeSseChunk, type HubHttpRouteContext } from "./context.js";
import { isOfficialTurnTextOnly, isOfficialTurnTransport } from "./turn-media-policy.js";

type MsgOf<T extends P.HubToClientMessage["type"]> = Extract<P.HubToClientMessage, { type: T }>;
interface ClientMeta {
  personal: boolean;
  liveAuthorized?: () => boolean;
  principal: string; manage?: boolean; deltas?: boolean; topic?: string; saId?: string; dispose?: () => void;
  telemetry?: { id: string; epoch: number; sessionId?: string; envId: string };
}
const DELIVER_ACTIONS = new Set(["ticket.retry", "ticket.stop", "schedule.stop", "schedule.delete", "assistant.item_action"]);
const VOICE_WS_RE = /^\/api\/voice\/calls\/([A-Za-z0-9_-]{1,240})\/socket$/;

function rejectUpgrade(socket: Duplex, statusLine: string, headers?: Record<string, string>): void {
  const extra = headers ? Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("") : "";
  socket.write(`HTTP/1.1 ${statusLine}\r\n${extra}\r\n`);
  socket.destroy();
}
const upgradeTo = (wss: WebSocketServer, req: http.IncomingMessage, socket: Duplex, head: Buffer) =>
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));

export async function createHubWsHub(
  hub: KuloHub, cluster: ReturnType<typeof createClusterServerRuntime>, state: HubServerState,
  getPush: () => Pick<ReturnType<typeof createPushWiring>, "apnsRuntime" | "liveTasks">,
) {
  const { devices, relayBridge, isMobileConnector, requestOrigin, transportEvidence, requestAuthority } = cluster;
  const clients = new Map<WebSocket, ClientMeta>();
  const lastActivities = new Map<string, string>();
  const voiceClients = new Map<WebSocket, { id: string; principal: string }>();
  const assistantSse = new Map<http.ServerResponse, NodeJS.Timeout>();
  let sseClosed = false;

  const clientWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true, threshold: 1024 } });
  const envWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const probeWss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  // 256 KiB of approved JPEG as base64 + JSON. Other messages retain the
  // lower limit in KuloVoiceCalls, including all legacy audio transports.
  const voiceWss = new WebSocketServer({ noServer: true, maxPayload: 352 * 1024 });
  const previewWss = new WebSocketServer({ noServer: true, maxPayload: P.COMPUTER_PREVIEW_INPUT_MAX_BYTES });
  const nonPreviewWss = [clientWss, envWss, voiceWss, probeWss] as const;

  const publishClientSnapshot = createClientSnapshotPublisher(
    hub, () => devices.hubId, cluster.buildClusterClientSummary,
    (id) => (devices.isPersonalClient(id) ? devices.mobilePresence.readCursors(id) : undefined),
  );
  const clientEvents = new ClientEventStream(publishClientSnapshot, hub, () => threadPrivacyRevision(hub));

  const sendMatching = (encoded: string, pred: (m: ClientMeta) => boolean) => {
    for (const [ws, m] of clients) if (ws.readyState === ws.OPEN && pred(m)) ws.send(encoded);
  };
  const liveTaskDelivery: LiveTaskDelivery = {
    principals: () => new Set([...clients.values()].filter(m => m.topic && m.liveAuthorized?.()).map(m => m.principal)),
    issue: (principal, id, epoch, privacy) => issueApprovalRef(hub, devices, principal, id, epoch, privacy),
    send: (principal, task) => sendMatching(JSON.stringify({ type: "hub.live_task", task } satisfies P.HubToClientMessage),
      m => m.principal === principal && Boolean(m.topic && m.liveAuthorized?.())),
  };
  const writeTopicReads = await createTopicReadWriter(hub.harness, devices, (source, topicReadAt, topics, mobileIds) => {
    const frame = { type: "hub.read_cursors", topicReadAt } satisfies P.HubToClientMessage;
    sendMatching(JSON.stringify(frame), m => m.personal && !!m.topic && devices.isPersonalClient(m.principal));
    for (const id of mobileIds) if (devices.isMobilePrincipal(id)) clientEvents.publishReadCursors(id, topicReadAt);
    void getPush().apnsRuntime.onTopicsRead(source, topics).catch(() => console.warn("Could not deliver topic read hints."));
  });
  const hasTopicWs = () => [...clients.values()].some((m) => Boolean(m.topic));
  const dropSse = (res: http.ServerResponse) => {
    clearInterval(assistantSse.get(res));
    assistantSse.delete(res);
  };
  const writeSse = (res: http.ServerResponse, frame: string) => {
    if (!writeSseChunk(res, frame)) {
      dropSse(res);
    }
  };
  const sendSse = (event: string, data: unknown) => {
    const frame = sseEventFrame(event, JSON.stringify(data));
    for (const res of assistantSse.keys()) writeSse(res, frame);
  };
  const bc = (msg: P.HubToClientMessage) => {
    if (!hasTopicWs() && !clientEvents.hasChannels) return;
    const encoded = JSON.stringify(msg);
    sendMatching(encoded, (m) => Boolean(m.topic));
    if (clientEvents.hasChannels) clientEvents.broadcast(msg, encoded);
  };

  const offerUrgent = (event: P.MainSessionNotificationEvent) => sendMatching(JSON.stringify({
    type: "hub.notification", event: { ...event, kind: "assistant_alert", privateContext: true },
  } satisfies P.HubToClientMessage), m => devices.isPersonalClient(m.principal) &&
    (!devices.isMobilePrincipal(m.principal) || devices.mobileIdentity(m.principal)?.platform === "android"));
  const unsubscribeHub = hub.subscribe({
    onVoice: (snapshot) => bc({ type: "hub.voice", snapshot }),
    onCapabilities: (snapshot) => bc({ type: "hub.capabilities", snapshot: { ...snapshot, inputs: [] } }),
    onBuiltinMemory: (s) => bc({ type: "hub.builtin_memory", state: s }),
    onProjects: (projects) => bc({ type: "hub.projects", projects }),
    onEnvs: (envs) => {
      devices.observeEnvChanges(envs);
      bc({ type: "hub.envs", envs });
    },
    onExpression: (expression) => bc({ type: "hub.expression", expression }),
    onSettings: (settings) => bc({ type: "hub.settings", settings }),
    onPersonalBotsUpdated: (accountId) => bc(compact({ type: "hub.personal_bots_updated" as const, accountId, updatedAt: Date.now() })),
    onSettingsAssistant: (snapshot) => sendMatching(JSON.stringify({ type: "hub.settings_assistant", snapshot }), (m) => Boolean(m.saId)),
    onTicketDelta: (delta, snapshot) => {
      if (!hasTopicWs() && !clientEvents.hasChannels) return;
      let inc: string | undefined;
      let full: string | undefined;
      const encode = (d: boolean) => d
        ? (inc ??= JSON.stringify({ type: "hub.ticket_delta", ...delta }))
        : (full ??= JSON.stringify({ type: "hub.tickets", ...snapshot() }));
      for (const [ws, m] of clients) {
        const id = m.telemetry?.id;
        if (id && (delta.removed.includes(id) || delta.upsert.some(t => t.id === id &&
          (t.resultReview || t.resultDelivery === "pending" || !t.externalAgentKind)))) delete m.telemetry;
        if (ws.readyState === ws.OPEN && m.topic) ws.send(encode(Boolean(m.deltas)));
      }
      clientEvents.broadcastTickets(encode);
    },
    onUiCard: (card) => {
      const encoded = JSON.stringify({ type: "hub.ui_card", card });
      if (card.topicId) sendMatching(encoded, (m) => m.topic === card.topicId);
      if (card.topicId?.startsWith("settings-")) sendMatching(encoded, (m) => Boolean(m.saId));
    },
    onTopicView: (topicId, messages, live, conversationId, viewOpts) => {
      const activity = topicActivity(messages, live);
      const sig = JSON.stringify([conversationId, activity]);
      if (lastActivities.get(topicId) !== sig) {
        lastActivities.set(topicId, sig);
        bc({ type: "hub.topic_activity", topicId, conversationId, activity });
      }
      const projection = { topicId, conversationId, ...viewOpts?.projection };
      const list: Array<MsgOf<"hub.messages"> | MsgOf<"hub.live">> = [
        ...(viewOpts?.messagesChanged === false ? [] : [{ type: "hub.messages" as const, ...projection, messages, historyBefore: viewOpts?.historyBefore }]),
        { type: "hub.live" as const, ...projection, live },
      ];
      const hasSse = clientEvents.hasTopicChannel(topicId);
      for (const frame of list) {
        let encoded: string | undefined;
        for (const [ws, m] of clients) if (ws.readyState === ws.OPEN && m.topic === topicId) ws.send((encoded ??= JSON.stringify(frame)));
        if (hasSse) clientEvents.broadcast(frame, (encoded ??= JSON.stringify(frame)));
      }
    },
    onQuietHours: quietHours => sendMatching(JSON.stringify({ type: "quiet_hours_changed", quietHours } satisfies P.HubToClientMessage),
      m => devices.isPersonalClient(m.principal)),
    onUrgentPush: offerUrgent, onUrgentLocal: offerUrgent,
    onNotification: (event) => {
      bc({ type: "hub.notification", event });
      if (event.kind === "assistant_alert" || event.urgency === "high" || event.urgency === "critical") sendSse("assistant_alert", { event });
    },
    onTopics: (topics) => {
      const ids = new Set(topics.map((t) => t.id));
      for (const id of lastActivities.keys()) if (!ids.has(id)) lastActivities.delete(id);
      bc({ type: "hub.topics", topics });
      const proactive = topics.filter((t) => t.origin === "proactive" && !t.deletedAt);
      if (proactive.length) sendSse("proactive_topics", { topics: proactive });
    },
    onAssistantItems: (assistantRevision, items) => {
      bc({ type: "hub.assistant_items", assistantRevision, items });
      sendSse("assistant_items", { assistantRevision, items });
    },
    onComputerSurfaces: (topicId, surfaces) => {
      clientEvents.publishComputerSurfaces(topicId, surfaces);
    },
    onTicketTelemetry: (t) => sendMatching(JSON.stringify(compact({
      type: "hub.ticket_telemetry", ticketId: t.ticketId, runEpoch: t.runEpoch,
      sessionId: t.sessionId || undefined, contextUsage: t.contextUsage, activeSessionMode: t.activeSessionMode,
    })), ({ telemetry: grant }) => grant?.id === t.ticketId && grant.epoch === t.runEpoch &&
      grant.envId === t.envId && (!grant.sessionId || grant.sessionId === t.sessionId)),
  });

  probeWss.on("connection", (ws) => {
    const timer = setTimeout(() => ws.close(1000, "Probe timeout"), 10_000);
    ws.once("message", (data, binary) => {
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (binary || bytes.byteLength > 1024) ws.close(1003, "Invalid probe");
      else ws.send(bytes.toString());
    }).once("close", () => clearTimeout(timer));
  });
  envWss.on("connection", (ws, req) => {
    const via = isMobileConnector(req);
    const transport = hasProxyForwardingHeaders(req, via) ? undefined
      : via ? transportEvidence(req) : observeDirectEnvSocket(req.socket);
    const confirmRelay = hub.envManager.handleEnvWebSocket(ws, transport);
    if (via && transport && !transport.transportRoute) cluster.transports.watchRelay(ws, req.headers, confirmRelay);
  });

  clientWss.on("connection", (ws, req) => {
    const parsedUrl = URL.parse(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (!parsedUrl) return ws.close(1008, "Bad Request");
    const wsAuth = requestAuthority(req, parsedUrl);
    const principal = wsAuth.principalId;
    if (!principal) return ws.close(1008, "Unauthorized");
    const initTopic = parsedUrl.searchParams.get("topic")?.trim() || "root";
    const initVer = Number(parsedUrl.searchParams.get("selectionVersion"));
    const personal = hasPersonalAccess(wsAuth) || (wsAuth.isMobilePrincipal && wsAuth.isDirectLoopback);
    const meta: ClientMeta = { principal, personal, manage: wsAuth.canManageDevices, deltas: parsedUrl.searchParams.get("ticketDeltas") === "1" };
    clients.set(ws, meta);
    let selection = { topicId: initTopic, version: Number.isSafeInteger(initVer) && initVer >= 0 ? initVer : 0 };
    let initialized = false;
    const sourceDeviceKnown = !devices.isLocalPrincipal(principal) || isDirectLocalHttpRequest(req);
    const initPresence = parsedUrl.searchParams.get("presence") === "foreground" ? "foreground" : "background";
    const mobileConn = wsAuth.isMobilePrincipal ? devices.mobilePresence.openConnection(principal, initPresence, initTopic, transportEvidence(req)) : undefined;
    const { apnsRuntime: apns, liveTasks } = getPush();
    if (wsAuth.isTrustedMobilePeer && wsAuth.authSource === "bearer" && !parsedUrl.searchParams.has("token") &&
      devices.mobileIdentity(principal)?.platform === "android") {
      meta.liveAuthorized = () => {
        if (state.closing || ws.readyState !== ws.OPEN || devices.mobileIdentity(principal)?.platform !== "android") return false;
        const current = requestAuthority(req, parsedUrl);
        return current.isTrustedMobilePeer && current.principalId === principal;
      };
    }
    if (wsAuth.isMobilePrincipal) {
      apns.onSocketOpen(ws, principal, initPresence);
      const bump = () => {
        mobileConn?.activity();
        apns.onSocketActivity(ws);
      };
      ws.on("ping", bump).on("pong", bump).on("message", bump).once("close", () => {
        mobileConn?.close();
        apns.onSocketClose(ws);
      });
    }
    const send = (msg: P.HubToClientMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    };
    const redact = (m: string) => hub.connectionManager.redact(m);
    const isCurrent = (sel: typeof selection) => sel === selection && ws.readyState === ws.OPEN && !state.closing;
    let snapPromise: Promise<string | undefined> | undefined;
    const sendSnapshot = () => (snapPromise ??= (async () => {
      while (ws.readyState === ws.OPEN && !state.closing) {
        const reqSel = selection;
        let published: string | undefined;
        await publishClientSnapshot(reqSel.topicId, principal, reqSel.version, (frame) => {
          published = frame.activeTopicId;
          if (reqSel.topicId !== published) selection = { ...reqSel, topicId: published };
          meta.topic = published;
          send(personal ? frame : { ...frame, topicReadAt: undefined });
          if (meta.liveAuthorized) liveTasks.refresh();
        }, { fallbackToRoot: true, isCurrent: () => isCurrent(reqSel) });
        if (published) return published;
      }
    })().finally(() => { snapPromise = undefined; }));

    const selectTopic = async (msg: Extract<P.ClientToHubMessage, { type: "topic.select" }>) => {
      if (msg.selectionVersion !== undefined && msg.selectionVersion < selection.version) return;
      const reqSel = { topicId: msg.topicId, version: msg.selectionVersion ?? selection.version + 1 };
      selection = reqSel;
      try {
        await hub.getTopicView(reqSel.topicId);
        if (!isCurrent(reqSel)) return;
        await hub.publishCurrentTopicView(reqSel.topicId, (v) => {
          if (!isCurrent(reqSel)) return;
          meta.topic = v.topicId;
          send({ type: "hub.topic_activity", topicId: v.topicId, conversationId: v.conversationId, activity: topicActivity(v.messages, v.live) });
          const { messages, historyBefore, live, ...projection } = v;
          send({ type: "hub.messages", ...projection, messages, historyBefore, selectionVersion: reqSel.version });
          send({ type: "hub.live", ...projection, live, selectionVersion: reqSel.version });
        });
      } catch (error) {
        if (!isCurrent(reqSel)) return;
        selection = { ...reqSel, topicId: meta.topic ?? "root" };
        throw error;
      }
    };
    const sa = hub.settingsAssistant;
    const noteTopicClient = (topicId: string) => {
      if (meta.saId) sa.noteTopicClient(topicId, meta.saId);
    };
    const bindSa = (cid: string) => {
      if (meta.saId && meta.saId !== cid) throw new Error("设置助手客户端标识不可更改。");
      meta.saId = cid;
    };
    const reqSa = (expected?: string) => {
      if (expected ? meta.saId !== expected : !meta.saId) throw new Error("请先连接设置助手。");
    };
    const deviceId = meta.principal || devices.localNodeId;
    const isLocalDisplay = wsAuth.isHubLocalDisplay;
    let inspection = 0;

    ws.on("message", async (raw) => {
      if (ws.readyState !== ws.OPEN || state.closing) return;
      let msg: P.ClientToHubMessage;
      try {
        msg = JSON.parse(raw.toString("utf8")) as P.ClientToHubMessage;
      } catch {
        return send({ type: "hub.error", code: "malformed_json", message: "Malformed JSON message" });
      }
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
        return send({ type: "hub.error", code: "invalid_message", message: "Invalid WebSocket message envelope" });
      }
      let ref = clientCommandReference(msg);
      const reqId = ref.requestId;
      const ack = (receipt?: ClientCommandReceipt) => {
        if (reqId || ref.commandId) send(clientCommandAck(ref, receipt));
      };
      try {
        if (msg.type !== "client.presence" && !initialized) await firstSnapshot;
        if (ws.readyState !== ws.OPEN || state.closing) return;
        if (!meta.topic && !["state.sync", "client.ping", "client.presence"].includes(msg.type)) {
          throw new ProjectError(503, "client_snapshot_unavailable", "中枢会话尚未就绪，请稍后重试。");
        }
        ref = clientCommandReference(msg, selection.topicId);
        if (isSharedClientCommand(msg)) {
          return ack(await dispatchClientCommand(hub, devices, {
            principalId: principal, sourceDeviceKnown, selectedTopic: selection.topicId, selectTopic, syncState: sendSnapshot, noteTopicClient,
            onPresence: (f) => {
              apns.onClientPresence(ws, f.state, f.activeTopicId, f.seq);
              mobileConn?.setPresence(f.state, f.activeTopicId, f.seq);
            },
          }, msg));
        }
        assertClientCommandAvailable(hub, msg.type);
        let receipt: ClientCommandReceipt | undefined;
        if (msg.type === "topic.read") {
          if (!personal || !devices.isPersonalClient(principal)) throw new ProjectError(403, "topic_access_denied", "设备没有会话访问权限。");
          await writeTopicReads(principal, parseTopicRead(msg.topicId, msg.readAt));
        } else if (msg.type === "settings.assistant.subscribe" || msg.type === "settings.assistant.context") {
          bindSa(msg.context.clientId);
          sa.updateContext(msg.context, { isLocalDisplay, principalId: principal });
          if (msg.type === "settings.assistant.subscribe") send(compact({ type: "hub.settings_assistant" as const, snapshot: await sa.getSnapshot(), requestId: reqId }));
        } else if (msg.type === "settings.assistant.send") {
          bindSa(msg.context.clientId);
          await sa.send(msg.content, msg.context, reqId, msg.attachments, deviceId, msg.expectedTopicId, { isLocalDisplay });
        } else if (msg.type === "settings.assistant.abort") await sa.abort(msg.expectedTopicId);
        else if (msg.type === "settings.assistant.new") {
          reqSa();
          await sa.newConversation(msg.expectedTopicId, reqId);
        } else if (msg.type === "settings.assistant.select" || msg.type === "settings.assistant.delete") {
          reqSa();
          await (msg.type === "settings.assistant.select" ? sa.selectConversation(msg.topicId, msg.expectedTopicId, reqId) : sa.deleteConversation(msg.topicId, msg.expectedTopicId, reqId));
        } else if (msg.type === "settings.assistant.action") {
          reqSa(msg.clientId);
          await sa.decide(msg.actionId, msg.decision, msg.clientId, msg.error, msg.expectedTopicId, principal);
        } else if (msg.type === "chat.retry") {
          const targetTopic = msg.topicId || selection.topicId;
          noteTopicClient(targetTopic);
          receipt = await hub.deliverClientMessage({ ...msg, topicId: targetTopic }, deviceId);
        } else if (msg.type === "ticket.inspect") {
          const request = ++inspection;
          delete meta.telemetry;
          if (msg.reviewKey !== undefined) {
            const auth = requestAuthority(req, parsedUrl);
            if (auth.principalId !== principal || !hasPersonalAccess(auth)) {
              throw new ProjectError(403, "ticket_review_denied", "请在有权限的设备上查看结果。");
            }
          }
          const detail = await hub.inspectTicketDetail(msg.ticketId, undefined, msg.reviewKey);
          const t = detail.ticket;
          // A status-only projection has no worker conversation grant. The
          // requested ID alone must never subscribe the socket to a session.
          if (request === inspection && t.externalExecution && t.workerConversationId && !detail.resultReview) {
            meta.telemetry = { id: t.id, epoch: t.runEpoch, envId: t.envId, sessionId: t.externalExecution.sessionId };
          }
          send({ type: "hub.ticket_detail", ...detail });
          receipt = { ticketId: msg.ticketId };
        } else if (DELIVER_ACTIONS.has(msg.type)) {
          if (msg.type === "ticket.stop" && !devices.isLocalPrincipal(principal) && !devices.isActivePairedPrincipal(principal)) {
            throw new ProjectError(403, "device_revoked", "设备互联已关闭或配对已失效。");
          }
          receipt = await hub.deliverClientMessage(msg as never, deviceId);
        }
        else if (msg.type !== "client.ping") throw Object.assign(new Error("当前中枢不支持此操作，请更新并重新启动中枢。"), { code: "unsupported_action" });
        ack(receipt);
      } catch (err) {
        send(clientCommandError(err, redact, ref));
      }
    }).once("close", () => {
      clients.delete(ws);
      if (meta.saId && ![...clients.values()].some((m) => m.saId === meta.saId)) sa.forgetContext(meta.saId);
    });

    const firstSnapshot = sendSnapshot()
      .catch((err: unknown) => send({
        ...clientCommandError(err, redact, { action: "state.sync" }),
        status: err instanceof Error && err.name === "SessionFailed" ? 503 : 500, retryable: true,
      }))
      .finally(() => { initialized = true; });
  });

  const closeMatching = async (pred: (principal: string) => boolean, code: number, reason: string) => {
    await Promise.all([...voiceClients.values()].filter((c) => pred(c.principal)).map((c) => hub.voiceCalls.end(c.id, c.principal)));
    for (const [ws, m] of clients) if (pred(m.principal)) ws.close(code, reason);
    for (const ws of probeWss.clients) ws.close(code, reason);
  };
  const clearPreviews = () => {
    for (const [ws, m] of clients) {
      if (!m.dispose) continue;
      m.dispose();
      clients.delete(ws);
      ws.terminate();
    }
  };

  return {
    clientEvents, publishClientSnapshot, writeTopicReads, broadcastToAllClients: bc, liveTaskDelivery,
    broadcastSshJobUpdate: (job: P.DeviceSshOnboardingJob) => sendMatching(JSON.stringify({ type: "hub.device_ssh_job", job }), (m) => Boolean(m.manage)),
    resolvePrincipalForClient: (clientId?: string) => (clientId && [...clients.values()].find((m) => m.saId === clientId)?.principal) || devices.localNodeId,
    async handleAssistantStreamRoute({ pathname, req, res }: HubHttpRouteContext) {
      if (pathname !== "/api/assistant/stream" || req.method !== "GET") return false;
      res.setHeader("cache-control", "no-store");
      const initial = await hub.getAssistantItemsSnapshot();
      if (res.writableEnded || res.destroyed) return true;
      if (sseClosed) {
        res.end();
        return true;
      }
      res.writeHead(200, SSE_HEADERS);
      assistantSse.set(res, setInterval(() => writeSse(res, ": keepalive\n\n"), 20_000).unref());
      res.once("close", () => dropSse(res));
      writeSse(res, sseEventFrame("assistant_items", JSON.stringify(initial)));
      return true;
    },
    handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
      const parsedUrl = URL.parse(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (!parsedUrl) return rejectUpgrade(socket, "400 Bad Request");
      const { pathname } = parsedUrl;
      if (pathname === "/ws/relay") return relayBridge.handleUpgrade(req, socket, head);
      if (pathname === "/ws/env") return upgradeTo(envWss, req, socket, head);
      if (pathname === "/ws/mobile-probe") {
        const token = bearerToken(req);
        const role = parsedUrl.searchParams.get("role");
        const id = role === "env" ? devices.authenticateEnv(token) : role === "client" ? devices.authenticateClient(token) : undefined;
        return !isMobileConnector(req) || !devices.enabled || !id ? rejectUpgrade(socket, "401 Unauthorized") : upgradeTo(probeWss, req, socket, head);
      }
      const voiceRoute = VOICE_WS_RE.exec(pathname);
      if (!voiceRoute && pathname !== "/ws/client" && pathname !== "/ws/computer-preview") return rejectUpgrade(socket, "404 Not Found");
      if (hasProxyForwardingHeaders(req, isMobileConnector(req))) return rejectUpgrade(socket, "403 Forbidden");
      const wsAuth = requestAuthority(req, parsedUrl);
      const principal = wsAuth.principalId;
      if (!principal || !isSameOriginHttpRequest(req, requestOrigin)) return rejectUpgrade(socket, "401 Unauthorized");
      if (pathname === "/ws/client") return upgradeTo(clientWss, req, socket, head);
      if (voiceRoute) {
        const transport = transportEvidence(req);
        if (isOfficialTurnTextOnly(transport)) {
          return rejectUpgrade(socket, "403 Forbidden", { "X-Kulo-Error-Code": "turn_text_only_mode" });
        }
        return voiceWss.handleUpgrade(req, socket, head, (ws) => {
          const id = voiceRoute[1]!;
          voiceClients.set(ws, { id, principal });
          ws.once("close", () => voiceClients.delete(ws));
          void hub.voiceCalls.attach(id, principal, ws).catch((e: unknown) => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "error", message: hub.connectionManager.redact(e instanceof Error ? e.message : "通话连接失败。") }));
            ws.close(1011, "Voice connection failed");
          });
        });
      }
      if (state.closing) return rejectUpgrade(socket, "401 Unauthorized");
      const previewTransport = transportEvidence(req);
      if (isOfficialTurnTransport(previewTransport)) {
        return rejectUpgrade(socket, "403 Forbidden", {
          "X-Kulo-Error-Code": isOfficialTurnTextOnly(previewTransport) ? "turn_text_only_mode" : "turn_media_restricted",
        });
      }
      const topicId = parsedUrl.searchParams.get("topicId") ?? "root";
      if (!topicId || topicId.length > 160 || /[\x00-\x20\x7f]/.test(topicId)) return rejectUpgrade(socket, "400 Bad Request");
      if ([...clients.values()].filter((m) => m.dispose && m.principal === principal).length >= 4) return rejectUpgrade(socket, "429 Too Many Requests");
      previewWss.handleUpgrade(req, socket, head, (ws) => {
        const port = state.port;
        const dispose = attachComputerPreviewSocket(ws, hub, topicId, {
          canSendInput: !wsAuth.isMobilePrincipal,
          isMobile: wsAuth.isMobilePrincipal,
          principalId: principal,
          isPrincipalActive: () => devices.isLocalPrincipal(principal) || (devices.enabled && devices.view(port, `http://localhost:${port}`).devices.some((d) => d.id === principal)),
        });
        clients.set(ws, { principal, dispose, personal: false });
        ws.once("close", () => {
          dispose();
          clients.delete(ws);
        });
      });
    },
    terminateAllForRebind() {
      for (const wss of nonPreviewWss) for (const c of wss.clients) c.terminate();
      clientEvents.disconnect();
      clearPreviews();
    },
    async revokeInterconnectionDisabled() {
      clientEvents.revoke((id) => !devices.isLocalPrincipal(id));
      await closeMatching((id) => !devices.isLocalPrincipal(id), 4003, "Device interconnection disabled");
    },
    revokeDevice: (id: string) => closeMatching((p) => p === id, 4001, "Device removed"),
    closeStreams() {
      unsubscribeHub();
      devices.flushObservations();
      sseClosed = true;
      for (const res of assistantSse.keys()) {
        dropSse(res);
        res.end();
      }
      clientEvents.close();
    },
    closeSockets() {
      for (const ws of clientWss.clients) {
        try {
          ws.close(1001, "Server closing");
        } catch {
          /* ignore */
        }
      }
      clearPreviews();
      for (const wss of [voiceWss, envWss, probeWss]) for (const ws of wss.clients) ws.terminate();
      for (const wss of [...nonPreviewWss, previewWss]) wss.close();
    },
  };
}
