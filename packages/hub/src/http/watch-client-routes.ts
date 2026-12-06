import type { IncomingMessage } from "node:http";
import type * as P from "@kulo/protocol";
import type { ApnsPushRuntime } from "../apns-runtime.js";
import { DeviceConnectionError } from "../device-helpers.js";
import type { DeviceInterconnectionManager } from "../devices.js";
import { clientCommandError, handleClientCommandRoute } from "./client-commands.js";
import type { ClientEventStream, PublishClientSnapshot } from "./client-event-stream.js";
import type { HubHttpRouteContext } from "./context.js";

interface WatchClientDeps {
  devices: DeviceInterconnectionManager;
  clientEvents: Pick<ClientEventStream, "open" | "publishReadCursors">;
  apnsRuntime: Pick<ApnsPushRuntime, "onTopicsRead" | "onDeviceForeground">;
  publishClientSnapshot: PublishClientSnapshot;
  transportRoute(req: IncomingMessage): P.ConnectionRoute | undefined;
}
const METHODS = new Map([
  ["/api/client/commands", "POST"], ["/api/client/events", "GET"],
  ["/api/tickets", "GET"], ["/api/mobile/presence", "POST"],
]);

export async function handleWatchClientRoutes(ctx: HubHttpRouteContext, deps: WatchClientDeps): Promise<boolean> {
  const expected = METHODS.get(ctx.pathname);
  if (!expected) return false;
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
    const route = deps.transportRoute(req);
    if (ctx.pathname === "/api/client/commands") {
      await handleClientCommandRoute(ctx, {
        devices, publishClientSnapshot,
        onPresence(id, msg) {
          if (devices.mobilePresence.setPresence(id, msg.state, msg.activeTopicId, msg.seq, route) && msg.state === "foreground") {
            apnsRuntime.onDeviceForeground(id);
          }
        },
      }, principal);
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
      const { topicReadAt, advancedTopicIds, readCursorDeviceIds } = devices.mobilePresence.report(principal, body, route);
      if (body.presence === "foreground") apnsRuntime.onDeviceForeground(principal);
      if (advancedTopicIds.length) {
        for (const peerId of readCursorDeviceIds) clientEvents.publishReadCursors(peerId, devices.mobilePresence.readCursors(peerId));
        apnsRuntime.onTopicsRead(principal, advancedTopicIds);
      }
      ctx.sendJson(res, 200, { ok: true, topicReadAt } satisfies P.MobilePresenceResponse);
    }
  } catch (error) {
    const { status, message, code, retryable } = clientCommandError(error, (m) => ctx.hub.connectionManager.redact(m));
    ctx.sendJson(ctx.res, status, { error: message, code: code ?? "invalid_request", message, retryable } satisfies P.ClientHttpError);
  }
  return true;
}
