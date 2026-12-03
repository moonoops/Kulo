import type { IncomingMessage } from "node:http";
import {
  CloudP2pConfigUpdateRequestSchema,
  CloudP2pViewSchema,
  MobileCloudP2pGrantRequestSchema,
  MobileCloudP2pGrantResponseSchema,
  MobileCloudP2pVoucherResponseSchema,
} from "@kulo/protocol";
import type { CloudP2pCoordinator } from "../cloud-p2p-coordinator.js";
import { CloudP2pStoreError } from "../cloud-p2p-store.js";
import { DeviceConnectionError } from "../device-helpers.js";
import { assertDesktopOrHostOwner } from "./apns-routes.js";
import type { HubHttpRouteContext } from "./context.js";

export type CloudP2pRouteContext = Pick<
  HubHttpRouteContext,
  "req" | "res" | "authority" | "pathname" | "parsedUrl" | "readJsonObject" | "sendJson"
>;

export interface CloudP2pRouteDeps {
  coordinator: Pick<
    CloudP2pCoordinator,
    "store" | "ready" | "reloadFromDisk" | "getView" | "setEnabled" | "issueVoucher" | "saveMobileGrant"
  >;
  requireMobileConnector(req: IncomingMessage): void;
}

const PREFIX = "/api/mobile/cloud/p2p/";
const METHODS = new Map<string, readonly string[]>([
  ["config", ["GET", "PUT"]],
  ["voucher", ["POST"]],
  ["grant", ["POST"]],
]);

function assertTrustedMobile(ctx: CloudP2pRouteContext, deps: CloudP2pRouteDeps): void {
  deps.requireMobileConnector(ctx.req);
  const auth = ctx.authority;
  if (!auth.isVerifiedMobileConnector || !auth.isTrustedMobilePeer || auth.authSource !== "bearer"
    || auth.isSshPrincipal || ctx.parsedUrl.searchParams.has("token")) {
    throw new DeviceConnectionError("请通过已配对移动设备的安全连接访问。", 403, "mobile_tls_required");
  }
}

export async function handleCloudP2pRoutes(ctx: CloudP2pRouteContext, deps: CloudP2pRouteDeps): Promise<boolean> {
  const { pathname, req, res, authority, readJsonObject, sendJson } = ctx;
  if (!pathname.startsWith(PREFIX)) return false;
  const route = pathname.slice(PREFIX.length);
  const methods = METHODS.get(route);
  if (!methods) return false;
  res.setHeader("cache-control", "no-store");
  const deviceId = authority.principalId;
  if (!deviceId) throw new DeviceConnectionError("请使用有效的认证凭据。", 401, "unauthorized");
  if (!methods.includes(req.method ?? "")) {
    res.setHeader("allow", methods.join(", "));
    sendJson(res, 405, { code: "method_not_allowed", error: "不支持此请求方法。" });
    return true;
  }

  const ownerRoute = route === "config";
  if (ownerRoute) assertDesktopOrHostOwner(ctx);
  else assertTrustedMobile(ctx, deps);
  const canManage = ownerRoute && authority.hasSecureOwnerTransport;
  if (ownerRoute && req.method !== "GET" && !canManage) {
    throw new DeviceConnectionError("请在主机上或通过加密连接管理官方服务配置。", 403, "apns_secure_transport_required");
  }

  const limit = 16 * 1024;
  if (Number(req.headers["content-length"]) > limit) {
    throw new DeviceConnectionError("请求超过大小限制。", 413, "cloud_p2p_request_too_large");
  }
  const body = req.method === "GET" ? {} : await readJsonObject(req, limit);
  const { coordinator } = deps;
  try {
    await coordinator.ready;
    if (route === "config") {
      if (req.method === "GET") {
        if (!coordinator.store.vaultAvailable) await coordinator.reloadFromDisk();
        sendJson(res, 200, CloudP2pViewSchema.parse(coordinator.getView(canManage)));
      } else {
        const parsed = CloudP2pConfigUpdateRequestSchema.safeParse(body);
        if (!parsed.success) throw new DeviceConnectionError("P2P 远程直连配置无效。", 400, "invalid_cloud_p2p_request");
        sendJson(res, 200, CloudP2pViewSchema.parse(await coordinator.setEnabled(parsed.data.enabled)));
      }
      return true;
    }
    if (route === "voucher") {
      sendJson(res, 200, MobileCloudP2pVoucherResponseSchema.parse(await coordinator.issueVoucher(deviceId)));
      return true;
    }
    const parsed = MobileCloudP2pGrantRequestSchema.safeParse(body);
    if (!parsed.success) throw new DeviceConnectionError("P2P 凭证参数无效。", 400, "invalid_cloud_p2p_request");
    sendJson(res, 200, MobileCloudP2pGrantResponseSchema.parse(await coordinator.saveMobileGrant(deviceId, parsed.data)));
    return true;
  } catch (error) {
    if (!(error instanceof CloudP2pStoreError)) throw error;
    sendJson(res, error.status, { code: error.code, error: error.message });
    return true;
  }
}
