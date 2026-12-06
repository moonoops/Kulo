import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { snapshotChatUploadScope } from "../chat-attachment-deliveries.js";
import { AppleHealthImportError } from "../connectors/apple-health-import.js";
import { AppleHealthProfileError } from "../connectors/apple-health-profile.js";
import { AppleHealthSchemaVersionError, AppleHealthStoreError, type AppleHealthQueryAction } from "../connectors/apple-health-store.js";
import { HealthCsvImportError, TRAINING_IMPORT_MAX_BYTES, type ParseTrainingImportFileInput } from "../connectors/health-csv-import.js";
import { HealthTrainingExtractError } from "../connectors/health-training-extract.js";
import { HealthTrainingStoreError } from "../connectors/health-training-store.js";
import { WorkoutFusionError } from "../connectors/health-workout-fusion.js";
import { XunjiConnectorError } from "../connectors/xunji-connector.js";
import { KuloHttpError } from "../core/errors.js";
import { readRawBody } from "../core/http-router.js";
import { compact } from "../core/validation.js";
import {
  assertAllowedKeys, assertHttpSameOrigin, createHubRouter, decodeUriParam,
  jsonResponse, parseSchema, qNum, qStr, runHubRouter,
  type HubHttpRouteContext, type SafeSchema,
} from "./context.js";

const ROOT = "/api/assistant/health";
const XUNJI_STATUS: Record<XunjiConnectorError["code"], number> = {
  xunji_invalid_url: 400, xunji_ssrf_blocked: 400, xunji_missing_credentials: 400,
  xunji_origin_mismatch: 409, xunji_aborted: 409, xunji_rate_limited: 429, xunji_daily_budget_exhausted: 429,
  xunji_read_only: 503, xunji_auth_failed: 502, xunji_redirect_blocked: 502,
  xunji_response_too_large: 502, xunji_timeout: 502, xunji_http_error: 502, xunji_parse_error: 502,
};
const READ_ACTIONS: Readonly<Record<string, AppleHealthQueryAction>> = {
  summary: "summary", trends: "trends", sleep: "sleep", "sleep-stages": "sleep_stages",
  workouts: "workouts", "workout-detail": "workout_detail", timeseries: "timeseries",
  "cardio-events": "cardio_events", "activity-summaries": "activity_summaries",
};
const CHECKIN_RE = /^Check-in (?:topic '.+' (?:cannot use conversation |invalid \()|conversation \d+ (?:no longer exists |missing \())/;
const IOS_PATH_RE = /^\/(?:sync-state|source\/activate|ingest|self)$/;
const SHARED_PATH_RE = /^\/(?:profile(?:\/rollback)?|checkins(?:\/[^/]+)?|training(?:\/(?:sessions(?:\/[^/]+)?|extract(?:\/[^/]+(?:\/confirm)?)?|import|fuse))?|training-sources\/xunji(?:\/sync)?)$/;
const BODY_ERRS = [AppleHealthStoreError, AppleHealthProfileError, HealthTrainingStoreError, WorkoutFusionError] as const;
const CODE_ERRS = [AppleHealthImportError, HealthTrainingExtractError, HealthCsvImportError] as const;

class HealthRequestError extends KuloHttpError {}
const badReq = (msg = "健康数据请求参数无效。") => new HealthRequestError(400, "invalid_health_request", msg);
function hErr(status: number, code: string, msg: string): never {
  throw new HealthRequestError(status, code, msg);
}
function invalid(msg?: string): never {
  throw badReq(msg);
}
const parseH = <T>(schema: SafeSchema<T>, input: unknown, msg?: string): T => parseSchema(schema, input, () => badReq(msg));
const decodePart = (raw: string) => decodeUriParam(raw, () => badReq());
const isV2 = (c: HubHttpRouteContext) => qStr(c, "v") === "2" || c.req.headers["x-kulo-health-protocol"] === "2";

function assertDesktopOwner(c: HubHttpRouteContext): void {
  if (["PUT", "POST", "PATCH", "DELETE"].includes(c.req.method ?? "")) {
    assertHttpSameOrigin(c, { code: "health_origin_required", message: "请在 Kulo 中管理 Apple 健康。" });
  }
  const a = c.authority;
  if (!a.hasOwnerHubControl || a.isSshPrincipal || a.isMobilePrincipal || a.authSource !== "bearer" || c.parsedUrl.searchParams.has("token")) {
    hErr(403, "health_owner_required", "请通过受信任的桌面端或主机管理 Apple 健康。");
  }
}

function requireIosConnector(c: HubHttpRouteContext): string {
  const a = c.authority;
  const id = a.principalId;
  if (!id || !a.isVerifiedMobileConnector || !a.isTrustedMobilePeer || !a.isMobilePrincipal || a.isSshPrincipal ||
      a.authSource !== "bearer" || !/^Bearer\s+\S+$/i.test(c.req.headers.authorization ?? "") ||
      c.parsedUrl.searchParams.has("token") || c.hub.healthSourceClientKind(id) !== "ios") {
    hErr(403, "health_ios_source_required", "需要已配对的 iPhone 或 iPad 安全连接。");
  }
  return id;
}

function assertStillAuthenticated(c: HubHttpRouteContext): void {
  const id = c.authority.principalId;
  if (!id || c.currentDevice(c.req, c.parsedUrl) !== id || (c.authority.isMobilePrincipal && c.hub.healthSourceClientKind(id) !== "ios")) {
    hErr(403, "health_pairing_revoked", "此设备的配对已失效。");
  }
}

type HealthCtx = HubHttpRouteContext & { sourceId?: string; principal?: { actor: "owner_web" | "owner_ios" } };
const p1 = (c: HealthCtx & { match?: RegExpExecArray }) => decodePart(c.match![1]!);
const ah = (c: HealthCtx) => c.hub.appleHealth;

function checkTrainingVer(c: HealthCtx, protocolVersion?: unknown): void {
  if (protocolVersion !== undefined && protocolVersion !== 2) invalid();
  if (c.principal?.actor === "owner_ios" && protocolVersion !== 2 && !isV2(c)) invalid("训练数据请求需要健康协议版本 2。");
}

async function readBody(c: HealthCtx, maxBytes = 16 * 1024, mode: "raw" | "strip" | "train" = "raw"): Promise<Record<string, unknown>> {
  const raw = await c.readJsonObject(c.req, maxBytes);
  assertStillAuthenticated(c);
  if (mode === "raw") return raw;
  const { protocolVersion, ...rest } = raw;
  if (mode === "train") checkTrainingVer(c, protocolVersion);
  else if (protocolVersion !== undefined && protocolVersion !== 2) invalid();
  return rest;
}
const trainData = async <T>(c: HealthCtx, schema: SafeSchema<T>, maxBytes = 16 * 1024): Promise<T> => parseH(schema, await readBody(c, maxBytes, "train"));
const readAuthed = async <T>(c: HealthCtx, schema: SafeSchema<T>, maxBytes = 16 * 1024, strip = false): Promise<T> =>
  parseH(schema, await readBody(c, maxBytes, strip ? "strip" : "raw"));

function assertClearEpoch(c: HealthCtx, startEpoch: number): void {
  if (ah(c).getClearState().clearEpoch !== startEpoch) throw new HealthTrainingStoreError(409, { error: "health_cleared", message: "Health data was cleared during the upload." });
}

async function authorizeExtractAssets(c: HealthCtx, assetIds: string[]): Promise<void> {
  const { uploads, harness } = c.hub;
  const principalId = c.authority.principalId;
  let canReadScope: ((scope: string) => boolean) | undefined;
  for (const id of assetIds) {
    const rec = uploads.getUpload(id)?.record;
    if (rec && !rec.internalOnly && principalId) {
      if (uploads.isUploadOwner(rec, principalId)) continue;
      if (rec.referenceScopes?.length) {
        canReadScope ??= await snapshotChatUploadScope(harness, BACKGROUND_CONTEXT);
        if (rec.referenceScopes.some(canReadScope)) continue;
      }
    }
    throw new HealthTrainingExtractError(403, "extract_asset_forbidden", "Training image is unavailable.");
  }
}

function sendOversizedImport({ req, res }: HubHttpRouteContext, error: HealthCsvImportError): void {
  const body = Buffer.from(JSON.stringify({ error: error.code, message: error.message }));
  res.writeHead(error.status, {
    "content-type": "application/json; charset=utf-8", "content-length": body.length, connection: "close",
    "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
  });
  if (req.complete) return void res.end(body);
  res.write(body);
  const finish = () => res.end();
  const deadline = setTimeout(finish, 1_000).unref();
  req.once("end", finish);
  res.once("close", () => {
    clearTimeout(deadline);
    req.off("end", finish);
  });
  req.resume();
}

function parseImportOptions(input: Record<string, unknown>) {
  const format = parseH(P.TrainingFileImportResponseSchema.shape.format.optional(), input.format);
  const source = parseH(P.TrainingSourceAppSchema.optional(), input.source);
  const defaultTimezone = parseH(P.HealthTrainingSessionInputSchema.shape.timezone.optional(), input.defaultTimezone);
  if (defaultTimezone !== undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: defaultTimezone });
    } catch (error) {
      if (error instanceof RangeError) invalid();
      throw error;
    }
  }
  return compact({ format, source, defaultTimezone });
}

async function readTrainingImport(c: HealthCtx): Promise<ParseTrainingImportFileInput> {
  const mediaType = c.req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!["text/csv", "application/json", "application/octet-stream", "text/plain"].includes(mediaType)) {
    throw new HealthCsvImportError(415, "unsupported_training_import_type", "Expected a CSV or JSON training file.");
  }
  const rawName = c.req.headers["x-health-import-filename"];
  if (rawName !== undefined && typeof rawName !== "string") invalid();
  const name = typeof rawName === "string" ? rawName : undefined;
  const bytes = await readRawBody(c.req, TRAINING_IMPORT_MAX_BYTES).catch((error) => {
    if (error instanceof KuloHttpError && error.status === 413) throw new HealthCsvImportError(413, "training_import_file_too_large", "Training import exceeds 10 MiB.");
    throw error;
  });
  assertStillAuthenticated(c);
  let wrapper: Record<string, unknown> | undefined;
  if (mediaType === "application/json" && name === undefined) {
    const text = new TextDecoder().decode(bytes).trimStart();
    if (text.startsWith("{")) {
      let value: Record<string, unknown>;
      try {
        value = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new HealthCsvImportError(400, "invalid_training_json", "Malformed training JSON.");
      }
      if (Object.hasOwn(value, "content")) wrapper = value;
    }
  }
  checkTrainingVer(c, wrapper?.protocolVersion);
  const queryOpts = parseImportOptions({ format: qStr(c, "format"), source: qStr(c, "source"), defaultTimezone: qStr(c, "timezone") });
  if (wrapper) {
    assertAllowedKeys(wrapper, ["content", "filename", "format", "source", "defaultTimezone", "protocolVersion"], badReq);
    if (typeof wrapper.content !== "string" || (wrapper.filename !== undefined && typeof wrapper.filename !== "string")) invalid();
    return { content: wrapper.content, filename: wrapper.filename, ...queryOpts, ...parseImportOptions(wrapper) };
  }
  return {
    content: bytes, filename: name === undefined ? undefined : decodePart(name),
    format: mediaType === "text/csv" ? "csv" : mediaType === "application/json" ? "json" : undefined, ...queryOpts,
  };
}

const router = createHubRouter<HealthCtx>([
  ["GET", "/sync-state", (c) => isV2(c) ? ah(c).getSyncStateV2(c.sourceId!) : ah(c).getSyncState(c.sourceId!)],
  ["POST", "/source/activate", async (c) => {
    const data = await readAuthed(c, P.AppleHealthActivateRequestSchema);
    if (data.deviceModel && /ipad|watch/i.test(data.deviceModel)) hErr(403, "health_iphone_source_required", "请通过已配对的 iPhone 启用健康同步。");
    return ah(c).activateSource(c.sourceId!, data, () => assertStillAuthenticated(c));
  }],
  ["DELETE", "/self", async (c) => {
    await ah(c).deleteSource(c.sourceId!);
    return { ok: true };
  }],
  ["POST", "/ingest", async (c) => {
    const store = ah(c);
    store.assertHealthy();
    if (!store.getConfig().enabled || store.getExtConfig().sourceState === "owner_paused") return jsonResponse(409, { error: "health_source_disabled" });
    if (Number(c.req.headers["content-length"]) > P.APPLE_HEALTH_MAX_BATCH_BYTES) hErr(413, "health_batch_too_large", "健康同步批次超过大小限制。");
    const { sourceDeviceId: _s, deviceId: _d, ...payload } = await readBody(c, P.APPLE_HEALTH_MAX_BATCH_BYTES);
    const check = () => assertStillAuthenticated(c);
    return payload.protocolVersion !== undefined || isV2(c)
      ? store.ingest(c.sourceId!, parseH(P.AppleHealthSyncBatchV2Schema, { protocolVersion: 2, ...payload }, "健康同步批次格式无效。"), check)
      : store.ingest(c.sourceId!, parseH(P.AppleHealthSyncBatchSchema, payload, "健康同步批次格式无效。"), check);
  }],
  ["GET", "/profile", (c) => {
    const revisionLimit = qNum(c, "revisionLimit");
    if (revisionLimit !== undefined && (!Number.isSafeInteger(revisionLimit) || revisionLimit < 0)) invalid();
    return ah(c).getProfile({
      includeRevisions: qStr(c, "includeRevisions") !== "false",
      includeRevisionSnapshots: qStr(c, "includeRevisionSnapshots") === "true",
      revisionLimit,
    });
  }],
  ["PUT", "/profile", async (c) => (await ah(c).updateProfile(await readAuthed(c, P.AppleHealthProfilePatchRequestSchema, 64 * 1024, true), c.principal!)).profile],
  ["POST", "/profile/rollback", async (c) => (await ah(c).rollbackProfile(await readAuthed(c, P.AppleHealthProfileRollbackRequestSchema, 16 * 1024, true), c.principal!)).profile],
  ["GET", "/checkins", async (c) => ({ checkins: await c.hub.mainCheckins.list({ domain: "health" }) })],
  [["PATCH", "DELETE"], /^\/checkins\/([^/]+)$/, async (c) => {
    const id = p1(c);
    const b = c.req.method === "PATCH" ? await readBody(c) : {};
    if (c.req.method !== "PATCH") assertStillAuthenticated(c);
    const data = parseH(P.MainCheckinUpdateInputSchema, b);
    if ((await c.hub.mainCheckins.get(id))?.domain !== "health") return jsonResponse(404, { error: "checkin_not_found" });
    assertStillAuthenticated(c);
    if (c.req.method === "DELETE") return (await c.hub.mainCheckins.delete(id)) ? { ok: true } : jsonResponse(404, { error: "checkin_not_found" });
    try {
      return (await c.hub.mainCheckins.update(id, data)) ?? jsonResponse(404, { error: "checkin_not_found" });
    } catch (error) {
      if (error instanceof Error && CHECKIN_RE.test(error.message)) hErr(409, "checkin_binding_invalid", error.message);
      throw error;
    }
  }],
  ["POST", "/training/extract", async (c) => {
    const epoch = ah(c).getClearState().clearEpoch;
    const data = await trainData(c, P.TrainingExtractRequestSchema, 18 * 1024 * 1024);
    if (data.assetIds?.length) {
      await authorizeExtractAssets(c, data.assetIds);
      assertStillAuthenticated(c);
    }
    assertClearEpoch(c, epoch);
    return jsonResponse(202, await ah(c).startTrainingExtract(data));
  }],
  ["GET", /^\/training\/extract\/([^/]+)$/, (c) => {
    checkTrainingVer(c);
    return ah(c).getTrainingExtractJob(p1(c)) ?? jsonResponse(404, { error: "extract_job_not_found" });
  }],
  ["POST", /^\/training\/extract\/([^/]+)\/confirm$/, async (c) => {
    const data = await trainData(c, P.TrainingExtractConfirmRequestSchema, 256 * 1024);
    const jobId = p1(c);
    return { ok: true, jobId, ...(await ah(c).confirmTrainingExtract(jobId, { ...c.principal!, ...data })) };
  }],
  ["POST", "/training/import", async (c) => {
    const epoch = ah(c).getClearState().clearEpoch;
    const input = await readTrainingImport(c);
    assertClearEpoch(c, epoch);
    return ah(c).importTrainingFile(input, c.principal!);
  }],
  ["GET", "/training/sessions", (c) => {
    checkTrainingVer(c);
    const fields: Record<string, unknown> = Object.fromEntries(c.parsedUrl.searchParams);
    delete fields.v;
    for (const k of ["days", "limit", "offset"]) if (typeof fields[k] === "string" && /^\d+$/.test(fields[k])) fields[k] = Number(fields[k]);
    for (const k of ["includeMirrorDedup", "includeSets"]) if (fields[k] === "true" || fields[k] === "false") fields[k] = fields[k] === "true";
    return ah(c).queryTrainingLogs(parseH(P.HealthTrainingLogsQuerySchema, fields));
  }],
  ["POST", "/training/sessions", async (c) => ah(c).createTrainingSession(await trainData(c, P.HealthTrainingLogCreateSchema, 256 * 1024), c.principal!)],
  ["PATCH", /^\/training\/sessions\/([^/]+)$/, async (c) => ah(c).updateTrainingSession(p1(c), await trainData(c, P.HealthTrainingLogUpdateSchema, 256 * 1024), c.principal!)],
  ["DELETE", /^\/training\/sessions\/([^/]+)$/, async (c) => {
    if (Object.keys(await readBody(c, 16 * 1024, "train")).length) invalid();
    const res = await ah(c).deleteTrainingSession(p1(c), { ...c.principal!, idempotencyKey: qStr(c, "idempotencyKey") });
    return !res.deleted && !res.replayed ? jsonResponse(404, { error: "training_session_not_found" }) : { ...res, ok: true };
  }],
  ["POST", "/training/fuse", async (c) => ah(c).fuseWorkout(await trainData(c, P.HealthWorkoutFusionRequestSchema), c.principal!)],
  ["GET", "/training-sources/xunji", (c) => {
    checkTrainingVer(c);
    return ah(c).getXunjiStatus();
  }],
  ["PUT", "/training-sources/xunji", async (c) => ah(c).configureXunji(await trainData(c, P.XunjiConfigInputSchema))],
  ["DELETE", "/training-sources/xunji", async (c) => {
    if (Object.keys(await readBody(c, 16 * 1024, "train")).length) invalid();
    return ah(c).disconnectXunji();
  }],
  ["POST", "/training-sources/xunji/sync", async (c) => {
    const b = await readBody(c, 16 * 1024, "train");
    const { date, localDate = date, force } = b;
    if (Object.keys(b).some((k) => !["date", "localDate", "force"].includes(k)) || (date !== undefined && date !== localDate) || (force !== undefined && typeof force !== "boolean")) invalid();
    return ah(c).syncXunji({ localDate: parseH(P.HealthTrainingLogUpdateSchema.shape.localDate, localDate), force: force as boolean | undefined, ...c.principal! });
  }],
  ["GET", "/config", (c) => ah(c).getConfig()],
  ["PUT", "/config", async (c) => ah(c).updateConfig(await readAuthed(c, P.AppleHealthOwnerConfigUpdateSchema))],
  ["GET", "/config/ext", (c) => ah(c).getExtConfig()],
  ["PUT", "/config/ext", async (c) => ah(c).updateExtConfig(await readAuthed(c, P.AppleHealthExtConfigUpdateSchema))],
  ["GET", "/status", (c) => ah(c).getStatus()],
  ["GET", "/coverage", (c) => ah(c).getMetricCoverage({ sourceDeviceId: qStr(c, "sourceDeviceId"), date: qStr(c, "date") })],
  ["GET", /^\/(baselines|digest)$/, (c) => {
    const kind = c.match![1]!;
    const date = qStr(c, "date") ?? (kind === "baselines" ? qStr(c, "asOfDate") : undefined);
    if (date !== undefined) parseH(P.AppleHealthBaselinesSchema.shape.asOfDate, date);
    if (kind === "digest") return ah(c).getDigest(date);
    const days = qNum(c, "days");
    if (days !== undefined && (!Number.isSafeInteger(days) || days < 1)) invalid();
    const metrics = qStr(c, "metrics")?.split(",").map((v) => parseH(P.AppleHealthBaselineMetricSchema, v.trim()));
    return ah(c).getBaselines({ asOfDate: date, metrics, days });
  }],
  ["POST", "/clear", async (c) => {
    const epoch = c.body.expectedClearEpoch;
    if (c.body.confirm !== true || (epoch !== undefined && (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0))) invalid();
    assertStillAuthenticated(c);
    return ah(c).clearAll(epoch as number | undefined);
  }, { keys: ["confirm", "expectedClearEpoch"], maxBytes: 4096, err: badReq }],
  ["POST", "/import", async (c) => {
    const mediaType = c.req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType === "application/octet-stream") {
      const rawName = c.req.headers["x-health-import-filename"];
      if (rawName !== undefined && typeof rawName !== "string") invalid();
      return jsonResponse(202, await ah(c).startUpload(c.req, typeof rawName === "string" ? decodePart(rawName) : undefined));
    }
    if (mediaType === "application/json") {
      if (!c.authority.isHubLocalDisplay) hErr(403, "health_local_display_required", "请在主脑设备上导入本地文件。");
      const b = await readBody(c);
      if (Object.keys(b).some((k) => k !== "filePath") || typeof b.filePath !== "string" || !b.filePath.trim()) invalid();
      return jsonResponse(202, await ah(c).startLocalImport(b.filePath));
    }
    hErr(415, "unsupported_health_import_type", "请上传 ZIP 或 XML 文件，或选择主脑上的本地文件。");
  }],
  ["GET", /^\/import\/([^/]+)$/, (c) => ah(c).getImportJob(p1(c)) ?? jsonResponse(404, { error: "health_import_not_found" })],
  ["DELETE", /^\/sources\/([^/]+)$/, async (c) => {
    await ah(c).deleteSource(p1(c));
    return { ok: true };
  }],
  ["GET", /^\/(summary|trends|sleep|sleep-stages|workouts|workout-detail|timeseries|cardio-events|activity-summaries)$/, (c) =>
    ah(c).query(READ_ACTIONS[c.match![1]!]!, {
      date: qStr(c, "date"), days: qNum(c, "days"), metric: qStr(c, "metric"),
      activityType: qStr(c, "type") ?? qStr(c, "activityType"),
      includeSegments: qStr(c, "includeSegments") === "true" || qStr(c, "include_segments") === "true",
      workoutId: qStr(c, "workoutId") ?? qStr(c, "id"), sourceDeviceId: qStr(c, "sourceDeviceId"),
      maxPoints: qNum(c, "maxPoints"), limit: qNum(c, "limit"),
    })],
], { allow405: true });

export async function handleHealthRoutes(ctx: HubHttpRouteContext): Promise<boolean> {
  const path = ctx.pathname.slice(ROOT.length);
  if (typeof ctx.res.setHeader === "function") ctx.res.setHeader("cache-control", "no-store");
  try {
    let sourceId: string | undefined;
    let principal: { actor: "owner_web" | "owner_ios" } | undefined;
    if (IOS_PATH_RE.test(path)) sourceId = requireIosConnector(ctx);
    else if (SHARED_PATH_RE.test(path)) {
      if (ctx.authority.isMobilePrincipal) {
        requireIosConnector(ctx);
        principal = { actor: "owner_ios" };
      } else {
        assertDesktopOwner(ctx);
        principal = { actor: "owner_web" };
      }
    } else assertDesktopOwner(ctx);
    const healthCtx: HealthCtx = {
      ...ctx, pathname: path, sourceId, principal,
      sendJson: (res, status, payload) => ctx.sendJson(res, status, status === 405 ? { error: "method_not_allowed" } : payload),
    };
    if (!await runHubRouter(router, healthCtx)) ctx.sendJson(ctx.res, 404, { error: "health_route_not_found" });
  } catch (error) {
    if (BODY_ERRS.some((C) => error instanceof C)) ctx.sendJson(ctx.res, (error as AppleHealthStoreError).status, (error as AppleHealthStoreError).body);
    else if (error instanceof AppleHealthSchemaVersionError) ctx.sendJson(ctx.res, 503, { error: "health_subsystem_degraded", message: error.message });
    else if ((path === "/baselines" || path === "/digest") && error instanceof RangeError &&
      ["Invalid local date", "Date outside four-digit year range", "Invalid time value"].includes(error.message)) {
      ctx.sendJson(ctx.res, 400, { error: "invalid_health_request", message: "健康查询日期超出范围。" });
    } else if (error instanceof HealthCsvImportError && error.code === "training_import_file_too_large") sendOversizedImport(ctx, error);
    else if (error instanceof HealthRequestError || CODE_ERRS.some((C) => error instanceof C)) {
      const e = error as HealthRequestError;
      ctx.sendJson(ctx.res, e.status, { error: e.code, message: e.message });
    } else if (error instanceof XunjiConnectorError) ctx.sendJson(ctx.res, XUNJI_STATUS[error.code], { error: error.code, message: error.message });
    else throw error;
  }
  return true;
}
