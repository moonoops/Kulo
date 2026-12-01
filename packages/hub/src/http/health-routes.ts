import {
  APPLE_HEALTH_MAX_BATCH_BYTES,
  AppleHealthOwnerConfigUpdateSchema,
  AppleHealthSyncBatchSchema,
} from "@kulo/protocol";
import { AppleHealthImportError } from "../connectors/apple-health-import.js";
import { AppleHealthStoreError } from "../connectors/apple-health-store.js";
import { assertHttpSameOrigin, type HubHttpRouteContext } from "./context.js";

const ROOT = "/api/assistant/health";

class HealthRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function invalid(message = "健康数据请求参数无效。"): never {
  throw new HealthRequestError(400, "invalid_health_request", message);
}

function assertDesktopOrHostOwner(ctx: HubHttpRouteContext): void {
  const { authority, parsedUrl } = ctx;
  if (["PUT", "POST", "PATCH", "DELETE"].includes(ctx.req.method ?? "")) {
    assertHttpSameOrigin(ctx, { code: "health_origin_required", message: "请在 Kulo 中管理 Apple 健康。" });
  }
  if (!authority.hasOwnerHubControl || authority.isSshPrincipal || authority.isMobilePrincipal ||
    authority.authSource !== "bearer" || parsedUrl.searchParams.has("token")) {
    throw new HealthRequestError(403, "health_owner_required", "请通过受信任的桌面端或主机管理 Apple 健康。");
  }
}

function requireMobileConnector(ctx: HubHttpRouteContext): string {
  const { authority, parsedUrl, req } = ctx;
  const id = authority.principalId;
  // The server derives these flags from the loopback connector secret and the active pairing.
  if (!id || !authority.isVerifiedMobileConnector || !authority.isTrustedMobilePeer ||
    !authority.isMobilePrincipal || authority.isSshPrincipal || authority.authSource !== "bearer" ||
    !/^Bearer\s+\S+$/i.test(req.headers.authorization ?? "") || parsedUrl.searchParams.has("token") ||
    ctx.hub.healthSourceClientKind(id) !== "ios") {
    throw new HealthRequestError(403, "health_ios_source_required", "需要已配对的 iPhone 或 iPad 安全连接。");
  }
  return id;
}

function assertStillAuthenticated(ctx: HubHttpRouteContext): void {
  // A pairing can be revoked while the request body is arriving.
  if (ctx.currentDevice(ctx.req, ctx.parsedUrl) !== ctx.authority.principalId) {
    throw new HealthRequestError(403, "health_pairing_revoked", "此设备的配对已失效。");
  }
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return invalid();
  }
}

async function handleSource(ctx: HubHttpRouteContext, path: string): Promise<void> {
  const { hub, req, res, readJsonObject, sendJson } = ctx;
  const source = requireMobileConnector(ctx);
  if (path === "/sync-state" && req.method === "GET") {
    sendJson(res, 200, hub.appleHealth.getSyncState(source));
  } else if (path === "/self" && req.method === "DELETE") {
    await hub.appleHealth.deleteSource(source);
    sendJson(res, 200, { ok: true });
  } else if (path === "/ingest" && req.method === "POST") {
    if (!hub.appleHealth.getConfig().enabled) {
      sendJson(res, 409, { error: "health_source_disabled" });
      return;
    }
    const length = Number(req.headers["content-length"]);
    if (length > APPLE_HEALTH_MAX_BATCH_BYTES) {
      throw new HealthRequestError(413, "health_batch_too_large", "健康同步批次超过大小限制。");
    }
    const body = await readJsonObject(req, APPLE_HEALTH_MAX_BATCH_BYTES);
    assertStillAuthenticated(ctx);
    // The authenticated principal owns the batch even if a client includes an identity hint.
    const { sourceDeviceId: _sourceDeviceId, deviceId: _deviceId, ...payload } = body;
    const parsed = AppleHealthSyncBatchSchema.safeParse(payload);
    if (!parsed.success) invalid("健康同步批次格式无效。");
    sendJson(res, 200, await hub.appleHealth.ingest(source, parsed.data, () => assertStillAuthenticated(ctx)));
  } else {
    sendJson(res, 405, { error: "method_not_allowed" });
  }
}

async function handleOwner(ctx: HubHttpRouteContext, path: string): Promise<void> {
  const { hub, req, res, readJsonObject, parsedUrl, sendJson } = ctx;
  const health = hub.appleHealth;
  assertDesktopOrHostOwner(ctx);
  if (path === "/config" && req.method === "GET") {
    sendJson(res, 200, health.getConfig());
  } else if (path === "/config" && req.method === "PUT") {
    const parsed = AppleHealthOwnerConfigUpdateSchema.safeParse(await readJsonObject(req, 16 * 1024));
    if (!parsed.success) invalid();
    assertStillAuthenticated(ctx);
    sendJson(res, 200, await health.updateConfig(parsed.data));
  } else if (path === "/status" && req.method === "GET") {
    sendJson(res, 200, health.getStatus());
  } else if (path === "/clear" && req.method === "POST") {
    const body = await readJsonObject(req, 4096);
    const epoch = body.expectedClearEpoch;
    if (Object.keys(body).some((key) => key !== "confirm" && key !== "expectedClearEpoch") ||
      body.confirm !== true || (epoch !== undefined &&
      (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0))) invalid();
    assertStillAuthenticated(ctx);
    sendJson(res, 200, await health.clearAll(epoch));
  } else if (path === "/import" && req.method === "POST") {
    const mediaType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType === "application/octet-stream") {
      const name = req.headers["x-health-import-filename"];
      if (name !== undefined && typeof name !== "string") invalid();
      sendJson(res, 202, await health.startUpload(req, name ? decodePart(name) : undefined));
    } else if (mediaType === "application/json") {
      if (!ctx.authority.isHubLocalDisplay) {
        throw new HealthRequestError(403, "health_local_display_required", "请在主脑设备上导入本地文件。");
      }
      const body = await readJsonObject(req, 16 * 1024);
      if (Object.keys(body).some((key) => key !== "filePath") || typeof body.filePath !== "string" || !body.filePath.trim()) invalid();
      assertStillAuthenticated(ctx);
      sendJson(res, 202, await health.startLocalImport(body.filePath));
    } else {
      throw new HealthRequestError(415, "unsupported_health_import_type", "请上传 ZIP 或 XML 文件，或选择主脑上的本地文件。");
    }
  } else if (/^\/import\/[^/]+$/.test(path) && req.method === "GET") {
    const job = health.getImportJob(decodePart(path.slice("/import/".length)));
    sendJson(res, job ? 200 : 404, job ?? { error: "health_import_not_found" });
  } else if (/^\/sources\/[^/]+$/.test(path) && req.method === "DELETE") {
    await health.deleteSource(decodePart(path.slice("/sources/".length)));
    sendJson(res, 200, { ok: true });
  } else if (req.method === "GET" && (path === "/summary" || path === "/trends" || path === "/sleep" || path === "/workouts")) {
    const query = parsedUrl.searchParams;
    const action = path.slice(1) as "summary" | "trends" | "sleep" | "workouts";
    sendJson(res, 200, health.query(action, {
      date: query.get("date") ?? undefined,
      days: query.has("days") ? Number(query.get("days")) : undefined,
      metric: query.get("metric") ?? undefined,
      activityType: query.get("type") ?? undefined,
      limit: query.has("limit") ? Number(query.get("limit")) : undefined,
    }));
  } else {
    sendJson(res, 404, { error: "health_route_not_found" });
  }
}

export async function handleHealthRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  const path = ctx.pathname.slice(ROOT.length);
  ctx.res.setHeader("cache-control", "no-store");
  try {
    if (path === "/sync-state" || path === "/ingest" || path === "/self") await handleSource(ctx, path);
    else await handleOwner(ctx, path);
  } catch (error) {
    if (error instanceof AppleHealthStoreError) {
      ctx.sendJson(ctx.res, error.status, error.body);
    } else if (error instanceof AppleHealthImportError || error instanceof HealthRequestError) {
      ctx.sendJson(ctx.res, error.status, { error: error.code, message: error.message });
    } else {
      throw error;
    }
  }
  return true;
}
