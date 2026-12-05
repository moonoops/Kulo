import {
  APPLE_HEALTH_MAX_BATCH_BYTES, AppleHealthActivateRequestSchema, AppleHealthBaselineMetricSchema,
  AppleHealthBaselinesSchema, AppleHealthExtConfigUpdateSchema, AppleHealthOwnerConfigUpdateSchema,
  AppleHealthProfilePatchRequestSchema, AppleHealthProfileRollbackRequestSchema,
  AppleHealthSyncBatchSchema, AppleHealthSyncBatchV2Schema, MainCheckinUpdateInputSchema,
} from "@kulo/protocol";
import { AppleHealthImportError } from "../connectors/apple-health-import.js";
import { AppleHealthProfileError } from "../connectors/apple-health-profile.js";
import { AppleHealthSchemaVersionError, AppleHealthStoreError, type AppleHealthQueryAction } from "../connectors/apple-health-store.js";
import { assertHttpSameOrigin, type HubHttpRouteContext } from "./context.js";
import { handleHealthTrainingRoutes } from "./health-training-routes.js";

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
  const id = ctx.authority.principalId;
  if (!id || ctx.currentDevice(ctx.req, ctx.parsedUrl) !== id ||
      (ctx.authority.isMobilePrincipal && ctx.hub.healthSourceClientKind(id) !== "ios")) {
    throw new HealthRequestError(403, "health_pairing_revoked", "此设备的配对已失效。");
  }
}

function isV2HeaderOrQuery(ctx: HubHttpRouteContext): boolean {
  return ctx.parsedUrl.searchParams.get("v") === "2" || ctx.req.headers["x-kulo-health-protocol"] === "2";
}

function resolveOwnerOrIosPrincipal(ctx: HubHttpRouteContext) {
  // Paired desktop peers also reach the Hub through the verified TLS connector,
  // so select the mobile check strictly by principal identity rather than transport.
  if (ctx.authority.isMobilePrincipal) {
    requireMobileConnector(ctx);
    return { actor: "owner_ios" as const };
  }
  assertDesktopOrHostOwner(ctx);
  return { actor: "owner_web" as const };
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
    sendJson(res, 200, isV2HeaderOrQuery(ctx) ? hub.appleHealth.getSyncStateV2(source) : hub.appleHealth.getSyncState(source));
  } else if (path === "/source/activate" && req.method === "POST") {
    const body = await readJsonObject(req, 16 * 1024);
    assertStillAuthenticated(ctx);
    const parsed = AppleHealthActivateRequestSchema.safeParse(body);
    if (!parsed.success) invalid();
    if (parsed.data.deviceModel && /ipad|watch/i.test(parsed.data.deviceModel)) {
      throw new HealthRequestError(403, "health_iphone_source_required", "请通过已配对的 iPhone 启用健康同步。");
    }
    sendJson(res, 200, await hub.appleHealth.activateSource(source, parsed.data, () => assertStillAuthenticated(ctx)));
  } else if (path === "/self" && req.method === "DELETE") {
    await hub.appleHealth.deleteSource(source);
    sendJson(res, 200, { ok: true });
  } else if (path === "/ingest" && req.method === "POST") {
    hub.appleHealth.assertHealthy();
    if (!hub.appleHealth.getConfig().enabled || hub.appleHealth.getExtConfig().sourceState === "owner_paused") {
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
    const checkPairing = () => assertStillAuthenticated(ctx);
    if (payload.protocolVersion !== undefined || isV2HeaderOrQuery(ctx)) {
      const parsed = AppleHealthSyncBatchV2Schema.safeParse({ protocolVersion: 2, ...payload });
      if (!parsed.success) invalid("健康同步批次格式无效。");
      sendJson(res, 200, await hub.appleHealth.ingest(source, parsed.data, checkPairing));
    } else {
      const parsed = AppleHealthSyncBatchSchema.safeParse(payload);
      if (!parsed.success) invalid("健康同步批次格式无效。");
      sendJson(res, 200, await hub.appleHealth.ingest(source, parsed.data, checkPairing));
    }
  } else {
    sendJson(res, 405, { error: "method_not_allowed" });
  }
}

async function handleProfile(ctx: HubHttpRouteContext, path: string): Promise<void> {
  const principal = resolveOwnerOrIosPrincipal(ctx);
  const { hub: { appleHealth }, req, res, sendJson } = ctx;
  const query = ctx.parsedUrl.searchParams;
  if (path === "/profile" && req.method === "GET") {
    const revisionLimit = query.has("revisionLimit") ? Number(query.get("revisionLimit")) : undefined;
    if (revisionLimit !== undefined && (!Number.isSafeInteger(revisionLimit) || revisionLimit < 0)) invalid();
    sendJson(res, 200, appleHealth.getProfile({
      includeRevisions: query.get("includeRevisions") !== "false",
      includeRevisionSnapshots: query.get("includeRevisionSnapshots") === "true", revisionLimit,
    }));
    return;
  }
  const rollback = path === "/profile/rollback";
  if (req.method !== (rollback ? "POST" : "PUT")) {
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  const { protocolVersion, ...body } = await ctx.readJsonObject(req, (rollback ? 16 : 64) * 1024);
  assertStillAuthenticated(ctx);
  if (protocolVersion !== undefined && protocolVersion !== 2) invalid();
  if (rollback) {
    const parsed = AppleHealthProfileRollbackRequestSchema.safeParse(body);
    if (!parsed.success) invalid();
    sendJson(res, 200, (await appleHealth.rollbackProfile(parsed.data, principal)).profile);
  } else {
    const parsed = AppleHealthProfilePatchRequestSchema.safeParse(body);
    if (!parsed.success) invalid();
    sendJson(res, 200, (await appleHealth.updateProfile(parsed.data, principal)).profile);
  }
}

async function handleCheckins(ctx: HubHttpRouteContext, path: string): Promise<void> {
  resolveOwnerOrIosPrincipal(ctx);
  const { hub: { mainCheckins }, req, res, sendJson } = ctx;
  if (path === "/checkins" && req.method === "GET") {
    sendJson(res, 200, { checkins: await mainCheckins.list({ domain: "health" }) });
    return;
  }
  if (path === "/checkins" || (req.method !== "PATCH" && req.method !== "DELETE")) {
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  const id = decodePart(path.slice("/checkins/".length));
  const body = req.method === "PATCH" ? await ctx.readJsonObject(req, 16 * 1024) : undefined;
  assertStillAuthenticated(ctx);
  const parsed = MainCheckinUpdateInputSchema.safeParse(body ?? {});
  if (!parsed.success) invalid();
  const missing = () => sendJson(res, 404, { error: "checkin_not_found" });
  if ((await mainCheckins.get(id))?.domain !== "health") return missing();
  assertStillAuthenticated(ctx);
  if (req.method === "DELETE") {
    if (!await mainCheckins.delete(id)) return missing();
    sendJson(res, 200, { ok: true });
  } else {
    try {
      const record = await mainCheckins.update(id, parsed.data);
      if (!record) return missing();
      sendJson(res, 200, record);
    } catch (error) {
      if (error instanceof Error && /^Check-in (?:topic '.+' cannot use conversation |conversation \d+ no longer exists )/.test(error.message)) {
        throw new HealthRequestError(409, "checkin_binding_invalid", error.message);
      }
      throw error;
    }
  }
}

const readRoutes = new Map<string, AppleHealthQueryAction>([
  ["/summary", "summary"], ["/trends", "trends"], ["/sleep", "sleep"], ["/sleep-stages", "sleep_stages"],
  ["/workouts", "workouts"], ["/workout-detail", "workout_detail"], ["/timeseries", "timeseries"],
  ["/cardio-events", "cardio_events"], ["/activity-summaries", "activity_summaries"],
]);

async function handleOwner(ctx: HubHttpRouteContext, path: string): Promise<void> {
  const { hub, req, res, readJsonObject, parsedUrl, sendJson } = ctx;
  const health = hub.appleHealth;
  assertDesktopOrHostOwner(ctx);
  const query = parsedUrl.searchParams;
  const action = readRoutes.get(path);
  if (path === "/config" && req.method === "GET") {
    sendJson(res, 200, health.getConfig());
  } else if (path === "/config" && req.method === "PUT") {
    const parsed = AppleHealthOwnerConfigUpdateSchema.safeParse(await readJsonObject(req, 16 * 1024));
    if (!parsed.success) invalid();
    assertStillAuthenticated(ctx);
    sendJson(res, 200, await health.updateConfig(parsed.data));
  } else if (path === "/config/ext" && req.method === "GET") {
    sendJson(res, 200, health.getExtConfig());
  } else if (path === "/config/ext" && req.method === "PUT") {
    const parsed = AppleHealthExtConfigUpdateSchema.safeParse(await readJsonObject(req, 16 * 1024));
    if (!parsed.success) invalid();
    assertStillAuthenticated(ctx);
    sendJson(res, 200, await health.updateExtConfig(parsed.data));
  } else if (path === "/status" && req.method === "GET") {
    sendJson(res, 200, health.getStatus());
  } else if (path === "/coverage" && req.method === "GET") {
    sendJson(res, 200, health.getMetricCoverage({
      sourceDeviceId: query.get("sourceDeviceId") ?? undefined, date: query.get("date") ?? undefined,
    }));
  } else if ((path === "/baselines" || path === "/digest") && req.method === "GET") {
    const date = query.get("date") ?? (path === "/baselines" ? query.get("asOfDate") : null) ?? undefined;
    if (date !== undefined && !AppleHealthBaselinesSchema.shape.asOfDate.safeParse(date).success) invalid();
    if (path === "/digest") {
      sendJson(res, 200, health.getDigest(date));
    } else {
      const days = query.has("days") ? Number(query.get("days")) : undefined;
      if (days !== undefined && (!Number.isSafeInteger(days) || days < 1)) invalid();
      const metrics = query.get("metrics")?.split(",").map((value) => {
        const metric = AppleHealthBaselineMetricSchema.safeParse(value.trim());
        return metric.success ? metric.data : invalid();
      });
      sendJson(res, 200, health.getBaselines({ asOfDate: date, metrics, days }));
    }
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
  } else if (req.method === "GET" && action) {
    sendJson(res, 200, health.query(action, {
      date: query.get("date") ?? undefined,
      days: query.has("days") ? Number(query.get("days")) : undefined,
      metric: query.get("metric") ?? undefined,
      activityType: query.get("type") ?? query.get("activityType") ?? undefined,
      includeSegments: query.get("includeSegments") === "true" || query.get("include_segments") === "true",
      workoutId: query.get("workoutId") ?? query.get("id") ?? undefined,
      sourceDeviceId: query.get("sourceDeviceId") ?? undefined,
      maxPoints: query.has("maxPoints") ? Number(query.get("maxPoints")) : undefined,
      limit: query.has("limit") ? Number(query.get("limit")) : undefined,
    }));
  } else {
    sendJson(res, 404, { error: "health_route_not_found" });
  }
}

const trainingRouteHelpers = { resolveOwnerOrIosPrincipal, assertStillAuthenticated, isV2HeaderOrQuery, decodePart, invalid };

export async function handleHealthRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  const path = ctx.pathname.slice(ROOT.length);
  ctx.res.setHeader("cache-control", "no-store");
  try {
    if (path === "/sync-state" || path === "/source/activate" || path === "/ingest" || path === "/self") await handleSource(ctx, path);
    else if (path === "/profile" || path === "/profile/rollback") await handleProfile(ctx, path);
    else if (path === "/checkins" || /^\/checkins\/[^/]+$/.test(path)) await handleCheckins(ctx, path);
    else if (!await handleHealthTrainingRoutes(ctx, path, trainingRouteHelpers)) await handleOwner(ctx, path);
  } catch (error) {
    if (error instanceof AppleHealthStoreError || error instanceof AppleHealthProfileError) {
      ctx.sendJson(ctx.res, error.status, error.body);
    } else if (error instanceof AppleHealthSchemaVersionError) {
      ctx.sendJson(ctx.res, 503, { error: "health_subsystem_degraded", message: error.message });
    } else if ((path === "/baselines" || path === "/digest") && error instanceof RangeError &&
        ["Invalid local date", "Date outside four-digit year range", "Invalid time value"].includes(error.message)) {
      ctx.sendJson(ctx.res, 400, { error: "invalid_health_request", message: "健康查询日期超出范围。" });
    } else if (error instanceof AppleHealthImportError || error instanceof HealthRequestError) {
      ctx.sendJson(ctx.res, error.status, { error: error.code, message: error.message });
    } else {
      throw error;
    }
  }
  return true;
}
