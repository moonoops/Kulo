import type { IncomingMessage } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import type { ApnsPushRuntime } from "../apns-runtime.js";
import type { ChatMessageSource } from "../chat-submissions.js";
import { compact, isRecord, readNonEmptyString } from "../core/validation.js";
import type { DeliveryAck } from "../delivery-receipts.js";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import type { KuloHub } from "../hub.js";
import { ProjectError } from "../projects.js";
import type { WriteTopicReads } from "../topic-reads.js";
import type { ClientEventStream, PublishClientSnapshot } from "./client-event-stream.js";
import { errMsg, isJsonSyntaxError, type HubHttpRouteContext } from "./context.js";

const WATCH_FRAME_LIMIT = 8 * 1024 * 1024;
const TOPIC_ACTIONS = new Set(["state.sync", "chat.send", "chat.abort", "chat.retry"]);
const HANDOVER_OK = new Set([
  "state.sync", "client.ping", "client.presence", "topic.select", "ticket.inspect",
  "settings.assistant.subscribe", "settings.assistant.context", "chat.abort",
]);
const TRANSIENT = new Set(["SQLITE_BUSY", "SQLITE_LOCKED", "EIO", "ENOSPC", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"]);
const WATCH_METHODS: Record<string, string> = {
  "/api/client/commands": "POST", "/api/client/events": "GET", "/api/tickets": "GET", "/api/mobile/presence": "POST",
};

type AckFrame = Extract<P.HubToClientMessage, { type: "hub.ack" }>;
type ErrorFrame = Extract<P.HubToClientMessage, { type: "hub.error" }>;
type SnapshotFrame = Extract<P.HubToClientMessage, { type: "hub.snapshot" }>;
type CommandRef = Pick<AckFrame, "action" | "requestId" | "commandId" | "topicId" | "ticketId">;
export type ClientCommandReceipt = DeliveryAck & { deduplicated?: boolean };
type CommandDevices = Pick<DeviceInterconnectionManager, "isLocalPrincipal" | "isActivePairedPrincipal" | "chatMessageSource"> &
  Partial<Pick<DeviceInterconnectionManager, "mobileIdentity">>;
type CommandHub = Pick<KuloHub, "isHandoverBarrierActive" | "deliverClientMessage"> & Partial<Pick<KuloHub, "hasSubmittedRequest">>;

function resolveCommandSource(devices: CommandDevices, principalId: string, known: boolean, origin: unknown): ChatMessageSource | undefined {
  if (origin === undefined) return known ? devices.chatMessageSource(principalId) : undefined;
  if (known && typeof origin === "string" && origin && origin === origin.trim() && origin.length <= 256 &&
      !/[\u0000-\u001f]/.test(origin) && !devices.isLocalPrincipal(principalId) &&
      devices.mobileIdentity?.(principalId)?.platform === "ios" && devices.isActivePairedPrincipal(origin)) {
    const watch = devices.mobileIdentity(origin);
    const source = devices.chatMessageSource(origin);
    if (watch?.platform === "watchos" && watch.companionDeviceId === principalId &&
        source?.kind === "watchos" && source.deviceId === origin) return source;
  }
  throw new DeviceConnectionError("手表与当前手机的配对已失效，请重新配对。", 403, "mobile_companion_mismatch");
}

export const isSharedClientCommand = (v: { type?: unknown }): v is P.ClientHttpCommand =>
  // Mobile HTTP only exposes a stop bound to one live chat execution.
  P.CLIENT_HTTP_COMMAND_TYPES.some((a) => a === v.type) && (v.type !== "ticket.stop" || "chatWork" in v && v.chatWork !== undefined);

export function clientCommandReference(msg: P.ClientToHubMessage, selectedTopic?: string): CommandRef {
  const topicId = ("topicId" in msg ? readNonEmptyString(msg.topicId) : undefined) ?? (TOPIC_ACTIONS.has(msg.type) ? selectedTopic : undefined);
  return compact({
    action: msg.type, topicId,
    requestId: "requestId" in msg ? readNonEmptyString(msg.requestId) : undefined,
    commandId: "commandId" in msg ? readNonEmptyString(msg.commandId) : undefined,
    ticketId: "ticketId" in msg ? readNonEmptyString(msg.ticketId) : undefined,
  });
}

export const clientCommandAck = (ref: CommandRef, receipt?: ClientCommandReceipt): AckFrame => compact({
  type: "hub.ack" as const, ...ref,
  topicId: receipt?.topicId || ref.topicId, ticketId: receipt?.ticketId || ref.ticketId,
  conversationId: receipt?.conversationId, submissionId: receipt?.submissionId,
  delivery: receipt?.delivery, deduplicated: receipt?.deduplicated ? true : undefined,
});

export function clientCommandError(error: unknown, redact: (m: string) => string, ref?: CommandRef): ErrorFrame & { status: number; retryable: boolean } {
  const rec = isRecord(error) ? error : undefined;
  const code = typeof rec?.code === "string" ? rec.code : undefined;
  const declared = typeof rec?.status === "number" ? rec.status : undefined;
  const sqlite = typeof rec?.errcode === "number" ? rec.errcode & 0xff : undefined;
  const sessionFailed = error instanceof Error && error.name === "SessionFailed";
  const transient = error instanceof Error && (
    sessionFailed || Boolean(code && TRANSIENT.has(code)) ||
    (code === "ERR_SQLITE_ERROR" && sqlite !== undefined && [5, 6, 10, 13].includes(sqlite))
  );
  const status = declared !== undefined && Number.isInteger(declared) && declared >= 400 && declared <= 599 ? declared : transient ? 503 : 400;
  return compact({
    type: "hub.error" as const, ...ref, code: code ?? (sessionFailed ? "session_failed" : undefined),
    message: sessionFailed ? "本地会话存储连接异常，请重启 Kulo 后重试。" : redact(errMsg(error)),
    status, retryable: status === 408 || status === 429 || status >= 500,
  });
}

export function assertClientCommandAvailable(hub: CommandHub, action: P.ClientToHubMessage["type"]): void {
  if (hub.isHandoverBarrierActive && !HANDOVER_OK.has(action)) throw new ProjectError(503, "cluster_handover_in_progress", "主机正在切换，请稍候。");
}

export async function dispatchClientCommand(
  hub: CommandHub, devices: CommandDevices,
  session: {
    principalId: string; sourceDeviceKnown: boolean; selectedTopic: string;
    selectTopic: (s: Extract<P.ClientHttpCommand, { type: "topic.select" }>) => Promise<void>;
    syncState: () => Promise<string | undefined>; onPresence: (m: P.ClientPresenceMessage) => void;
    noteTopicClient?: (topicId: string) => void;
  },
  msg: P.ClientHttpCommand,
): Promise<ClientCommandReceipt | undefined> {
  const { principalId, selectedTopic } = session;
  const isLocal = devices.isLocalPrincipal(principalId);
  if (!isLocal && !devices.isActivePairedPrincipal(principalId)) throw new DeviceConnectionError("设备互联已关闭或配对已失效。", 403);
  assertClientCommandAvailable(hub, msg.type);
  if (msg.type === "state.sync") return { topicId: (await session.syncState()) ?? selectedTopic };
  if (msg.type === "client.presence") return void session.onPresence(msg);
  if (msg.type === "topic.select") {
    const badVer = msg.selectionVersion !== undefined && (!Number.isSafeInteger(msg.selectionVersion) || msg.selectionVersion < 0);
    if (typeof msg.topicId !== "string" || !msg.topicId.trim() || badVer) throw new ProjectError(400, "invalid_topic_selection", "会话选择无效。");
    await session.selectTopic(msg);
    return { topicId: msg.topicId };
  }
  if (msg.type === "ticket.close") return hub.deliverClientMessage(msg, principalId);
  const source = resolveCommandSource(devices, principalId, session.sourceDeviceKnown, msg.originDeviceId);
  if (msg.type === "ticket.steer" || msg.type === "ticket.stop") return hub.deliverClientMessage(msg, principalId, BACKGROUND_CONTEXT, source);
  const topicId = msg.topicId || selectedTopic;
  if (msg.type === "chat.abort") return hub.deliverClientMessage({ ...msg, topicId }, principalId, BACKGROUND_CONTEXT, source);
  if (msg.targetDeviceId !== undefined && (typeof msg.targetDeviceId !== "string" || msg.targetDeviceId.length > 256 || /[\u0000-\u001f]/.test(msg.targetDeviceId))) {
    throw new ProjectError(400, "invalid_device_target", "设备目标无效。");
  }
  session.noteTopicClient?.(topicId);
  if (!isLocal && !source) throw new DeviceConnectionError("设备互联已关闭或配对已失效。", 403);
  const receipt = await hub.deliverClientMessage({ ...msg, topicId }, principalId, BACKGROUND_CONTEXT, source);
  return receipt.deduplicated ? { ...receipt, deduplicated: true } : receipt;
}

export async function handleWatchClientRoutes(
  ctx: HubHttpRouteContext,
  deps: {
    devices: DeviceInterconnectionManager;
    clientEvents: Pick<ClientEventStream, "open">;
    writeTopicReads: WriteTopicReads;
    apnsRuntime: Pick<ApnsPushRuntime, "onDeviceForeground">;
    publishClientSnapshot: PublishClientSnapshot;
    transportEvidence(req: IncomingMessage): P.DeviceTransport;
  },
): Promise<boolean> {
  const expected = WATCH_METHODS[ctx.pathname];
  if (!expected) return false;
  let inCmd = false;
  let ref: CommandRef | undefined;
  try {
    const { authority: a, parsedUrl, req, res } = ctx;
    const principal = a.principalId;
    if (!principal) throw new DeviceConnectionError("Unauthorized", 401, "unauthorized");
    if (!a.isMobilePrincipal || a.authSource !== "bearer" || parsedUrl.searchParams.has("token") || !(a.isTrustedMobilePeer || a.isDirectLoopback)) {
      throw new DeviceConnectionError("请使用已配对移动设备的客户端凭据。", 403, "mobile_client_required");
    }
    if (req.method !== expected) {
      res.setHeader("Allow", expected);
      throw new DeviceConnectionError("不支持此请求方法。", 405, "method_not_allowed");
    }
    const { devices, clientEvents, apnsRuntime, publishClientSnapshot } = deps;
    const route = deps.transportEvidence(req);
    if (ctx.pathname === "/api/client/commands") {
      inCmd = true;
      const body = await ctx.readJsonBody(req, WATCH_FRAME_LIMIT).catch((error) => {
        throw isJsonSyntaxError(error) ? new ProjectError(400, "malformed_json", "Malformed JSON message") : error;
      });
      if (!isRecord(body) || typeof body.type !== "string") throw new ProjectError(400, "invalid_message", "Invalid client command envelope");
      const topic = parsedUrl.searchParams.get("topic")?.trim() || "root";
      const command = body as unknown as P.ClientToHubMessage;
      ref = clientCommandReference(command, topic);
      if (!isSharedClientCommand(command)) throw new ProjectError(400, "unsupported_action", "当前中枢不支持此操作，请更新并重新启动中枢。");
      const snapshots: SnapshotFrame[] = [];
      const publish = async (topicId: string, version: number, fallbackToRoot = false) => {
        await publishClientSnapshot(topicId, principal, version, (frame) => snapshots.push(frame), { fallbackToRoot });
        return snapshots[0]?.activeTopicId;
      };
      const receipt = await dispatchClientCommand(ctx.hub, devices, {
        principalId: principal, sourceDeviceKnown: true, selectedTopic: topic,
        selectTopic: async (msg) => { await publish(msg.topicId, msg.selectionVersion ?? 1); },
        syncState: () => publish(topic, 0, true),
        onPresence: (msg) => {
          if (devices.mobilePresence.setPresence(principal, msg.state, msg.activeTopicId, msg.seq, route) && msg.state === "foreground") {
            apnsRuntime.onDeviceForeground(principal);
          }
        },
      }, command);
      const ack = clientCommandAck(ref, receipt);
      const snapshot = snapshots[0];
      const response: P.ClientHttpCommandSuccess = { ok: true, ack, events: [...snapshots, ack] };
      if (snapshot) {
        const bytes = Buffer.byteLength(JSON.stringify(response));
        if (bytes > WATCH_FRAME_LIMIT) response.events = [ack];
        else if (bytes + Buffer.byteLength(JSON.stringify(snapshot)) + ',"snapshot":'.length <= WATCH_FRAME_LIMIT) response.snapshot = snapshot;
      }
      ctx.sendJson(res, 200, response);
    } else if (ctx.pathname === "/api/client/events") {
      await clientEvents.open(req, res, parsedUrl, principal, () => {
        const init = parsedUrl.searchParams.get("presence") === "foreground" ? "foreground" : "background";
        const conn = devices.mobilePresence.openConnection(principal, init, parsedUrl.searchParams.get("topic") ?? undefined, route);
        return () => conn.close();
      });
    } else if (ctx.pathname === "/api/tickets") {
      ctx.sendJson(res, 200, ctx.hub.getCurrentTicketBoard() satisfies P.ClientTicketBoardResponse);
    } else {
      const body = await ctx.readJsonObject(req);
      const update = devices.mobilePresence.observePresence(principal, body, route);
      if (body.presence === "foreground") apnsRuntime.onDeviceForeground(principal);
      if (update) assertClientCommandAvailable(ctx.hub, "topic.read");
      const topicReadAt = await deps.writeTopicReads(principal, update);
      ctx.sendJson(res, 200, { ok: true, topicReadAt } satisfies P.MobilePresenceResponse);
    }
  } catch (error) {
    const frame = clientCommandError(error, (m) => ctx.hub.connectionManager.redact(m), inCmd ? ref : undefined);
    const body = inCmd
      ? { ...frame, error: frame.message, code: frame.code ?? "command_failed" }
      : { error: frame.message, code: frame.code ?? "invalid_request", message: frame.message, retryable: frame.retryable };
    ctx.sendJson(ctx.res, frame.status, body satisfies P.ClientHttpError);
  }
  return true;
}
