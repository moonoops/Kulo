import type { IncomingMessage } from "node:http";
import { TLSSocket } from "node:tls";
import {
  ApnsPushConfigUpdateRequestSchema, ApnsPushConfigViewSchema, ApnsTestPushRequestSchema,
  ApnsTestPushResponseSchema, MobileLiveActivityRegisterRequestSchema, MobilePushRegisterWireRequestSchema,
  MobilePushRegisterResponseSchema, MobilePushStatusViewSchema,
} from "@kulo/protocol";
import type { ApnsPushRuntime } from "../apns-runtime.js";
import { ApnsStoreError } from "../apns-store.js";
import { DeviceConnectionError } from "../device-helpers.js";
import { isDirectLocalHttpRequest } from "./authority.js";
import type { HubHttpRouteContext } from "./context.js";

type ApnsRouteContext = Pick<HubHttpRouteContext, "req" | "res" | "authority" | "pathname" | "parsedUrl" | "readJsonObject" | "sendJson">;

interface ApnsRouteDeps {
  runtime: Pick<ApnsPushRuntime, "store" | "ready" | "reloadFromDisk" | "isDeviceOnline" | "isDeviceActivelyForeground" | "sendTestPush">;
  requireMobileConnector(req: IncomingMessage): void;
  mobileTestRequests: Map<string, number>;
}

const PREFIX = "/api/mobile/push/";
const METHODS = new Map<string, readonly string[]>([
  ["config", ["GET", "PUT", "DELETE"]],
  ["register", ["POST", "DELETE"]],
  ["status", ["GET"]],
  ["test", ["POST"]],
  ["live-activity", ["POST"]],
]);

function assertDesktopOrHostOwner({ authority, parsedUrl }: ApnsRouteContext): void {
  if (!authority.hasOwnerHubControl || authority.isSshPrincipal || authority.isMobilePrincipal
    || authority.authSource !== "bearer" || parsedUrl.searchParams.has("token")) {
    throw new DeviceConnectionError("请使用受信任的桌面端或主机管理推送。", 403, "device_owner_control_required");
  }
}

function isVerifiedTlsRequest(req: IncomingMessage): boolean {
  return req.socket instanceof TLSSocket && req.socket.encrypted === true;
}

function assertTrustedMobile(ctx: ApnsRouteContext, deps: ApnsRouteDeps): void {
  deps.requireMobileConnector(ctx.req);
  const auth = ctx.authority;
  if (!auth.isVerifiedMobileConnector || !auth.isTrustedMobilePeer || auth.authSource !== "bearer"
    || auth.isSshPrincipal || ctx.parsedUrl.searchParams.has("token")) {
    throw new DeviceConnectionError("请通过已配对移动设备的安全连接访问。", 403, "mobile_tls_required");
  }
}

function parseRequest<T>(
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
  body: unknown,
): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new DeviceConnectionError("推送请求参数无效。", 400, "invalid_apns_request");
  return parsed.data;
}

function ticketFromPath(raw: string): string {
  try {
    const id = decodeURIComponent(raw);
    if (/^[^\x00-\x20\x7f/\\]+$/u.test(id)) return id;
  } catch { /* Invalid percent encoding. */ }
  throw new DeviceConnectionError("任务编号无效。", 400, "invalid_apns_request");
}

function reserveMobileTest(requests: Map<string, number>, deviceId: string): void {
  const now = Date.now();
  if ((requests.get(deviceId) ?? 0) > now) {
    throw new DeviceConnectionError("请在十秒后再发送测试推送。", 429, "push_test_rate_limited");
  }
  const expiry = now + 10_000;
  requests.set(deviceId, expiry);
  setTimeout(() => {
    if (requests.get(deviceId) === expiry) requests.delete(deviceId);
  }, 10_000).unref();
}

export async function handleApnsRoutes(ctx: ApnsRouteContext, deps: ApnsRouteDeps): Promise<boolean> {
  const { pathname, req, res, authority, parsedUrl, readJsonObject, sendJson } = ctx;
  if (!pathname.startsWith(PREFIX)) return false;
  const route = pathname.slice(PREFIX.length);
  const activity = /^live-activity\/([^/]+)$/.exec(route);
  const methods = activity ? ["DELETE"] : METHODS.get(route);
  if (!methods) return false;
  res.setHeader("cache-control", "no-store");
  const deviceId = authority.principalId;
  if (!deviceId) throw new DeviceConnectionError("请使用有效的认证凭据。", 401, "unauthorized");
  if (!methods.includes(req.method ?? "")) {
    res.setHeader("allow", methods.join(", "));
    sendJson(res, 405, { code: "method_not_allowed", error: "不支持此请求方法。" });
    return true;
  }

  const ownerRoute = route === "config" || (route === "test" && !authority.isMobilePrincipal);
  if (ownerRoute) assertDesktopOrHostOwner(ctx);
  else assertTrustedMobile(ctx, deps);
  const canManage = ownerRoute && (isDirectLocalHttpRequest(req) || isVerifiedTlsRequest(req));
  if (route === "config" && req.method !== "GET" && !canManage) {
    throw new DeviceConnectionError("请在主机上或通过加密连接管理推送密钥。", 403, "apns_secure_transport_required");
  }

  const limit = route === "config" && req.method === "PUT" ? 32 * 1024 : 16 * 1024;
  if (Number(req.headers["content-length"]) > limit) {
    throw new DeviceConnectionError("推送请求超过大小限制。", 413, "apns_request_too_large");
  }
  const body = await readJsonObject(req, limit);
  const { runtime } = deps;
  const store = runtime.store;
  try {
    await runtime.ready;
    if (route === "config") {
      if (req.method === "PUT") {
        if (typeof body.proxyUrl === "string" && /^socks[^:]*:/i.test(body.proxyUrl)) {
          throw new DeviceConnectionError("推送代理须使用 HTTP 或 HTTPS。", 400, "apns_proxy_scheme_unsupported");
        }
        await store.saveConfig(parseRequest(ApnsPushConfigUpdateRequestSchema, body));
      } else if (req.method === "DELETE") {
        await store.clearConfig(parsedUrl.searchParams.get("clearDevices") === "true");
      } else if (req.method === "GET" && !store.getConfigView(canManage).vaultAvailable) {
        await runtime.reloadFromDisk();
      }
      const view = store.getConfigView(canManage, (id) => ({
        online: runtime.isDeviceOnline(id), foreground: runtime.isDeviceActivelyForeground(id),
      }));
      sendJson(res, 200, ApnsPushConfigViewSchema.parse(view));
    } else if (route === "test") {
      const input = parseRequest(ApnsTestPushRequestSchema, body);
      if (!ownerRoute) {
        input.deviceId = deviceId;
        reserveMobileTest(deps.mobileTestRequests, deviceId);
      }
      sendJson(res, 200, ApnsTestPushResponseSchema.parse(await runtime.sendTestPush(input)));
    } else if (route === "register" && req.method === "POST") {
      const registered = store.registerDevice(deviceId, parseRequest(MobilePushRegisterWireRequestSchema, body));
      sendJson(res, 200, MobilePushRegisterResponseSchema.parse(registered));
    } else if (route === "status") {
      sendJson(res, 200, MobilePushStatusViewSchema.parse(store.getStatus(deviceId)));
    } else {
      if (route === "register") store.removeDevice(deviceId);
      else if (activity) store.removeLiveActivity(deviceId, ticketFromPath(activity[1]!));
      else store.registerLiveActivity(deviceId, parseRequest(MobileLiveActivityRegisterRequestSchema, body));
      sendJson(res, 200, { ok: true });
    }
  } catch (error) {
    if (!(error instanceof ApnsStoreError)) throw error;
    sendJson(res, error.status, { code: error.code, error: error.message });
  }
  return true;
}
