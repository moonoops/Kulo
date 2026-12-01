import type { IncomingMessage } from "node:http";
import type { ClientHttpError, ClientTicketBoardResponse, ConnectionRoute, MobilePresenceResponse } from "@kulo/protocol";
import type { ApnsPushRuntime } from "../apns-runtime.js";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import { clientCommandError, handleClientCommandRoute } from "./client-commands.js";
import type { ClientEventStream } from "./client-event-stream.js";
import type { PublishClientSnapshot } from "./client-snapshot.js";
import type { HubHttpRouteContext } from "./context.js";

interface WatchClientDeps {
  devices: DeviceInterconnectionManager;
  clientEvents: Pick<ClientEventStream, "open" | "publishReadCursors">;
  apnsRuntime: Pick<ApnsPushRuntime, "onTopicsRead" | "onDeviceForeground">;
  publishClientSnapshot: PublishClientSnapshot;
  transportRoute(req: IncomingMessage): ConnectionRoute | undefined;
}

const methods = new Map([
  ["/api/client/commands", "POST"], ["/api/client/events", "GET"],
  ["/api/tickets", "GET"], ["/api/mobile/presence", "POST"],
]);

export async function handleWatchClientRoutes(ctx: HubHttpRouteContext, deps: WatchClientDeps): Promise<boolean> {
  const { pathname, req, res, authority, parsedUrl, sendJson } = ctx;
  const method = methods.get(pathname);
  if (!method) return false;
  const { devices, clientEvents, apnsRuntime } = deps;
  try {
    const id = authority.principalId;
    if (!id) throw new DeviceConnectionError("Unauthorized", 401, "unauthorized");
    if (!authority.isMobilePrincipal || authority.authSource !== "bearer" || parsedUrl.searchParams.has("token") ||
        !(authority.isTrustedMobilePeer || authority.isDirectLoopback)) {
      throw new DeviceConnectionError("请使用已配对移动设备的客户端凭据。", 403, "mobile_client_required");
    }
    if (req.method !== method) {
      res.setHeader("Allow", method);
      throw new DeviceConnectionError("不支持此请求方法。", 405, "method_not_allowed");
    }
    const presence = devices.mobilePresence;
    const route = deps.transportRoute(req);
    if (pathname === "/api/client/commands") {
      return await handleClientCommandRoute(ctx, {
        devices, publishClientSnapshot: deps.publishClientSnapshot,
        onPresence(principal, message) {
          const accepted = presence.setPresence(principal, message.state, message.activeTopicId, message.seq, route);
          if (accepted && message.state === "foreground") apnsRuntime.onDeviceForeground(principal);
        },
      }, id);
    }
    if (pathname === "/api/client/events") {
      await clientEvents.open(req, res, parsedUrl, id, () => {
        const initial = parsedUrl.searchParams.get("presence") === "foreground" ? "foreground" : "background";
        const connection = presence.openConnection(id, initial, parsedUrl.searchParams.get("topic") ?? undefined, route);
        return () => connection.close();
      });
    } else if (pathname === "/api/tickets") {
      sendJson(res, 200, ctx.hub.getCurrentTicketBoard() satisfies ClientTicketBoardResponse);
    } else {
      const body = await ctx.readJsonObject(req);
      const { topicReadAt, advancedTopicIds, readCursorDeviceIds } = presence.report(id, body, route);
      if (body.presence === "foreground") apnsRuntime.onDeviceForeground(id);
      if (advancedTopicIds.length) {
        for (const peerId of readCursorDeviceIds) clientEvents.publishReadCursors(peerId, presence.readCursors(peerId));
        apnsRuntime.onTopicsRead(id, advancedTopicIds);
      }
      sendJson(res, 200, { ok: true, topicReadAt } satisfies MobilePresenceResponse);
    }
  } catch (error) {
    const { status, message, code, retryable } = clientCommandError(error, msg => ctx.hub.connectionManager.redact(msg));
    sendJson(res, status, { error: message, code: code ?? "invalid_request", message, retryable } satisfies ClientHttpError);
  }
  return true;
}
