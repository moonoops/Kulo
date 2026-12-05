import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  CLIENT_HTTP_COMMAND_TYPES, type ClientHttpCommand, type ClientHttpCommandSuccess, type ClientHttpError,
  type ClientPresenceMessage, type ClientToHubMessage, type HubToClientMessage,
} from "@kulo/protocol";
import type { ChatMessageSource } from "../chat-submissions.js";
import type { DeliveryAck } from "../delivery-receipts.js";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import type { KuloHub } from "../hub.js";
import { ProjectError } from "../projects.js";
import type { PublishClientSnapshot } from "./client-snapshot.js";
import type { HubHttpRouteContext } from "./context.js";

const WATCH_FRAME_LIMIT = 8 * 1024 * 1024;
type TopicSelection = Extract<ClientHttpCommand, { type: "topic.select" }>;
type AckFrame = Extract<HubToClientMessage, { type: "hub.ack" }>;
type ErrorFrame = Extract<HubToClientMessage, { type: "hub.error" }>;
type SnapshotFrame = Extract<HubToClientMessage, { type: "hub.snapshot" }>;
type CommandReference = Pick<AckFrame, "action" | "requestId" | "commandId" | "topicId" | "ticketId">;
export type ClientCommandReceipt = DeliveryAck & { deduplicated?: boolean };
type CommandDevices = Pick<DeviceInterconnectionManager, "isLocalPrincipal" | "isActivePairedPrincipal" | "chatMessageSource"> &
  Partial<Pick<DeviceInterconnectionManager, "mobileIdentity">>;

function resolveCommandSource(
  devices: CommandDevices,
  principalId: string,
  originDeviceId: unknown,
): ChatMessageSource | undefined {
  if (typeof originDeviceId === "string" && !devices.isLocalPrincipal(principalId)) {
    const origin = originDeviceId.trim();
    if (origin && origin.length <= 256 && !/[\u0000-\u001f]/.test(origin)) {
      const identity = devices.mobileIdentity?.(origin);
      if (identity?.platform === "watchos" && identity.companionDeviceId === principalId && devices.isActivePairedPrincipal(origin)) {
        return devices.chatMessageSource(origin);
      }
    }
  }
  return devices.chatMessageSource(principalId);
}
type CommandHub = Pick<KuloHub, "isHandoverBarrierActive" | "hasSubmittedRequest" | "deliverClientMessage">;

export function isSharedClientCommand(value: { type?: unknown }): value is ClientHttpCommand {
  return CLIENT_HTTP_COMMAND_TYPES.some(action => action === value.type);
}

function trimmed(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function clientCommandReference(msg: ClientToHubMessage, selectedTopic?: string): CommandReference {
  const requestId = "requestId" in msg ? trimmed(msg.requestId) : undefined;
  const commandId = "commandId" in msg ? trimmed(msg.commandId) : undefined;
  const explicitTopic = "topicId" in msg ? trimmed(msg.topicId) : undefined;
  const topicId = explicitTopic ?? (msg.type === "state.sync" || msg.type === "chat.send" ||
    msg.type === "chat.abort" || msg.type === "chat.retry" ? selectedTopic : undefined);
  const ticketId = "ticketId" in msg ? trimmed(msg.ticketId) : undefined;
  return { action: msg.type, ...(requestId && { requestId }), ...(commandId && { commandId }),
    ...(topicId && { topicId }), ...(ticketId && { ticketId }) };
}

export function clientCommandAck(reference: CommandReference, receipt?: ClientCommandReceipt): AckFrame {
  return {
    type: "hub.ack", ...reference,
    ...(receipt?.topicId && { topicId: receipt.topicId }),
    ...(receipt?.ticketId && { ticketId: receipt.ticketId }),
    ...(receipt?.conversationId === undefined ? {} : { conversationId: receipt.conversationId }),
    ...(receipt?.submissionId === undefined ? {} : { submissionId: receipt.submissionId }),
    ...(receipt?.delivery && { delivery: receipt.delivery }),
    ...(receipt?.deduplicated && { deduplicated: true }),
  };
}

export function clientCommandError(error: unknown, redact: (message: string) => string, reference?: CommandReference): ErrorFrame & { status: number; retryable: boolean } {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
  const declared = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : undefined;
  const sqlite = error && typeof error === "object" && "errcode" in error && typeof error.errcode === "number" ? error.errcode & 0xff : undefined;
  const sessionFailed = error instanceof Error && error.name === "SessionFailed";
  const transient = error instanceof Error && (sessionFailed ||
    Boolean(code && ["SQLITE_BUSY", "SQLITE_LOCKED", "EIO", "ENOSPC", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"].includes(code)) ||
    code === "ERR_SQLITE_ERROR" && sqlite !== undefined && [5, 6, 10, 13].includes(sqlite));
  const status = declared !== undefined && Number.isInteger(declared) && declared >= 400 && declared <= 599
    ? declared : transient ? 503 : 400;
  return {
    type: "hub.error", ...reference, ...(code || sessionFailed ? { code: code ?? "session_failed" } : {}),
    message: sessionFailed ? "本地会话存储连接异常，请重启 Kulo 后重试。" : redact(error instanceof Error ? error.message : String(error)),
    status, retryable: status === 408 || status === 429 || status >= 500,
  };
}

interface ClientCommandSession {
  principalId: string;
  sourceDeviceKnown: boolean;
  selectedTopic: string;
  selectTopic: (selection: TopicSelection) => Promise<void>;
  syncState: () => Promise<string | undefined>;
  onPresence: (message: ClientPresenceMessage) => void;
  noteTopicClient?: (topicId: string) => void;
}

export function assertClientCommandAvailable(hub: CommandHub, action: ClientToHubMessage["type"]): void {
  if (hub.isHandoverBarrierActive && !["state.sync", "client.ping", "client.presence", "topic.select", "ticket.inspect",
    "settings.assistant.subscribe", "settings.assistant.context", "chat.abort"].includes(action)) {
    throw new ProjectError(503, "cluster_handover_in_progress", "主机正在切换，请稍候。");
  }
}

export async function dispatchClientCommand(hub: CommandHub, devices: CommandDevices, session: ClientCommandSession, msg: ClientHttpCommand): Promise<ClientCommandReceipt | undefined> {
  const { principalId, selectedTopic } = session;
  const isLocal = devices.isLocalPrincipal(principalId);
  if (!isLocal && !devices.isActivePairedPrincipal(principalId)) {
    throw new DeviceConnectionError("设备互联已关闭或配对已失效。", 403);
  }
  assertClientCommandAvailable(hub, msg.type);
  switch (msg.type) {
    case "state.sync":
      return { topicId: await session.syncState() ?? selectedTopic };
    case "topic.select":
      if (typeof msg.topicId !== "string" || !msg.topicId.trim() ||
          msg.selectionVersion !== undefined && (!Number.isSafeInteger(msg.selectionVersion) || msg.selectionVersion < 0)) {
        throw new ProjectError(400, "invalid_topic_selection", "会话选择无效。");
      }
      await session.selectTopic(msg);
      return { topicId: msg.topicId };
    case "client.presence":
      session.onPresence(msg);
      return;
    case "chat.abort": {
      const source = session.sourceDeviceKnown ? resolveCommandSource(devices, principalId, msg.originDeviceId) : undefined;
      return hub.deliverClientMessage({ ...msg, topicId: msg.topicId || selectedTopic }, principalId, BACKGROUND_CONTEXT, source);
    }
    case "chat.send": {
      if (msg.targetDeviceId !== undefined && (typeof msg.targetDeviceId !== "string" ||
          msg.targetDeviceId.length > 256 || /[\u0000-\u001f]/.test(msg.targetDeviceId))) {
        throw new ProjectError(400, "invalid_device_target", "设备目标无效。");
      }
      const topicId = msg.topicId || selectedTopic;
      session.noteTopicClient?.(topicId);
      const source = session.sourceDeviceKnown ? resolveCommandSource(devices, principalId, msg.originDeviceId) : undefined;
      if (!isLocal && !source) throw new DeviceConnectionError("设备互联已关闭或配对已失效。", 403);
      const requestId = trimmed(msg.requestId);
      const [submitted, receipt] = await Promise.all([
        requestId ? hub.hasSubmittedRequest(topicId, requestId) : false,
        hub.deliverClientMessage({ ...msg, topicId }, principalId, BACKGROUND_CONTEXT, source),
      ]);
      return { ...receipt, deduplicated: receipt.deduplicated || submitted };
    }
    case "ticket.steer":
    case "ticket.close":
      return hub.deliverClientMessage(msg, principalId);
  }
}

interface HttpCommandDeps {
  devices: CommandDevices;
  publishClientSnapshot: PublishClientSnapshot;
  onPresence: (principalId: string, message: ClientPresenceMessage) => void;
}

export async function handleClientCommandRoute(ctx: HubHttpRouteContext, deps: HttpCommandDeps, principalId: string): Promise<boolean> {
  if (ctx.pathname !== "/api/client/commands" || ctx.req.method !== "POST") return false;
  let reference: CommandReference | undefined;
  try {
    let body: unknown;
    try { body = await ctx.readJsonBody(ctx.req, WATCH_FRAME_LIMIT); }
    catch (error) {
      if (error instanceof SyntaxError) throw new ProjectError(400, "malformed_json", "Malformed JSON message");
      throw error;
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || !("type" in body) || typeof body.type !== "string") {
      throw new ProjectError(400, "invalid_message", "Invalid client command envelope");
    }
    const topic = ctx.parsedUrl.searchParams.get("topic")?.trim() || "root";
    const command = body as ClientToHubMessage;
    reference = clientCommandReference(command, topic);
    if (!isSharedClientCommand(command)) throw new ProjectError(400, "unsupported_action", "当前中枢不支持此操作，请更新并重新启动中枢。");
    const snapshots: SnapshotFrame[] = [];
    const publish = async (topicId: string, version: number, fallbackToRoot = false) => {
      await deps.publishClientSnapshot(topicId, principalId, version, frame => snapshots.push(frame), { fallbackToRoot });
      return snapshots[0]?.activeTopicId;
    };
    const receipt = await dispatchClientCommand(ctx.hub, deps.devices, {
      principalId, sourceDeviceKnown: true, selectedTopic: topic,
      selectTopic: async msg => { await publish(msg.topicId, msg.selectionVersion ?? 1); },
      syncState: () => publish(topic, 0, true),
      onPresence: msg => deps.onPresence(principalId, msg),
    }, command);
    const ack = clientCommandAck(reference, receipt);
    const snapshot = snapshots[0];
    const response: ClientHttpCommandSuccess = { ok: true, ack, events: [...snapshots, ack] };
    if (snapshot) {
      const bytes = Buffer.byteLength(JSON.stringify(response));
      // The Swift probe accepts an ack alone. A snapshot larger than one HTTP frame is available over SSE.
      if (bytes > WATCH_FRAME_LIMIT) response.events = [ack];
      else if (bytes + Buffer.byteLength(JSON.stringify(snapshot)) + ',"snapshot":'.length <= WATCH_FRAME_LIMIT) {
        response.snapshot = snapshot;
      }
    }
    ctx.sendJson(ctx.res, 200, response);
  } catch (error) {
    const frame = clientCommandError(error, text => ctx.hub.connectionManager.redact(text), reference);
    ctx.sendJson(ctx.res, frame.status, { ...frame, error: frame.message, code: frame.code ?? "command_failed" } satisfies ClientHttpError);
  }
  return true;
}
