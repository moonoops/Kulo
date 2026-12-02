import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  HealthTrainingLogCreateSchema, HealthTrainingLogsQuerySchema, HealthTrainingLogUpdateSchema,
  HealthTrainingSessionInputSchema, HealthWorkoutFusionRequestSchema, TrainingExtractConfirmRequestSchema,
  TrainingExtractRequestSchema, TrainingFileImportResponseSchema, TrainingSourceAppSchema, XunjiConfigInputSchema,
} from "@kulo/protocol";
import { snapshotChatUploadScope } from "../chat-attachment-deliveries.js";
import { HealthCsvImportError, TRAINING_IMPORT_MAX_BYTES, type ParseTrainingImportFileInput } from "../connectors/health-csv-import.js";
import { HealthTrainingExtractError } from "../connectors/health-training-extract.js";
import { HealthTrainingStoreError } from "../connectors/health-training-store.js";
import { WorkoutFusionError } from "../connectors/health-workout-fusion.js";
import { XunjiConnectorError } from "../connectors/xunji-connector.js";
import type { HubHttpRouteContext } from "./context.js";

interface TrainingRouteHelpers {
  resolveOwnerOrIosPrincipal(ctx: HubHttpRouteContext): { actor: "owner_web" | "owner_ios" };
  assertStillAuthenticated(ctx: HubHttpRouteContext): void;
  isV2HeaderOrQuery(ctx: HubHttpRouteContext): boolean;
  decodePart(value: string): string;
  invalid(message?: string): never;
}

// An upstream credential rejection must not trigger a Hub sign-in prompt.
const xunjiErrorStatus = {
  xunji_invalid_url: 400, xunji_ssrf_blocked: 400, xunji_missing_credentials: 400,
  xunji_origin_mismatch: 409, xunji_aborted: 409,
  xunji_rate_limited: 429, xunji_daily_budget_exhausted: 429,
  xunji_read_only: 503, xunji_auth_failed: 502, xunji_redirect_blocked: 502,
  xunji_response_too_large: 502, xunji_timeout: 502, xunji_http_error: 502, xunji_parse_error: 502,
} satisfies Record<XunjiConnectorError["code"], number>;

function trainingQuery(params: URLSearchParams) {
  const fields: Record<string, unknown> = Object.fromEntries(params);
  delete fields.v;
  for (const key of ["days", "limit", "offset"]) {
    const value = fields[key];
    if (typeof value === "string" && /^\d+$/.test(value)) fields[key] = Number(value);
  }
  for (const key of ["includeMirrorDedup", "includeSets"]) {
    if (fields[key] === "true") fields[key] = true;
    if (fields[key] === "false") fields[key] = false;
  }
  return HealthTrainingLogsQuerySchema.safeParse(fields);
}

function syncOptions(body: Record<string, unknown>, helpers: TrainingRouteHelpers) {
  const { date, localDate = date, force } = body;
  if (Object.keys(body).some(key => !["date", "localDate", "force"].includes(key))
      || (date !== undefined && date !== localDate) || (force !== undefined && typeof force !== "boolean")) {
    return helpers.invalid();
  }
  const parsed = HealthTrainingLogUpdateSchema.shape.localDate.safeParse(localDate);
  if (!parsed.success) return helpers.invalid();
  return { localDate: parsed.data, force };
}

async function authorizeExtractAssets(ctx: HubHttpRouteContext, assetIds: string[]) {
  const { uploads, harness } = ctx.hub, principalId = ctx.authority.principalId;
  let canReadScope: ((scope: string) => boolean) | undefined;
  for (const id of assetIds) {
    const record = uploads.getUpload(id)?.record;
    if (record && !record.internalOnly && principalId) {
      if (uploads.isUploadOwner(record, principalId)) continue;
      if (record.referenceScopes?.length) {
        canReadScope ??= await snapshotChatUploadScope(harness, BACKGROUND_CONTEXT);
        if (record.referenceScopes.some(canReadScope)) continue;
      }
    }
    throw new HealthTrainingExtractError(403, "extract_asset_forbidden", "Training image is unavailable.");
  }
}

async function readImportBytes(req: HubHttpRouteContext["req"]): Promise<Buffer> {
  const tooLarge = (): never => {
    throw new HealthCsvImportError(413, "training_import_file_too_large", "Training import exceeds 10 MiB.");
  };
  if (Number(req.headers["content-length"]) > TRAINING_IMPORT_MAX_BYTES) return tooLarge();
  let size = 0;
  const chunks: Buffer[] = [];
  // Leave the socket open long enough to deliver the 413 for chunked uploads.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > TRAINING_IMPORT_MAX_BYTES) return tooLarge();
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

function sendOversizedImport({ req, res }: HubHttpRouteContext, error: HealthCsvImportError) {
  const body = Buffer.from(JSON.stringify({ error: error.code, message: error.message }));
  res.writeHead(error.status, { "content-type": "application/json; charset=utf-8", "content-length": body.length,
    "connection": "close", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  if (req.complete) { res.end(body); return; }
  // Flush the length-delimited response before closing. An immediate close can turn an active fetch into EPIPE.
  res.write(body);
  const finish = () => res.end();
  const deadline = setTimeout(finish, 1_000).unref();
  req.once("end", finish);
  res.once("close", () => { clearTimeout(deadline); req.off("end", finish); });
  req.resume();
}

function importOptions(input: Record<string, unknown>, helpers: TrainingRouteHelpers) {
  const format = TrainingFileImportResponseSchema.shape.format.optional().safeParse(input.format);
  const source = TrainingSourceAppSchema.optional().safeParse(input.source);
  const timezone = HealthTrainingSessionInputSchema.shape.timezone.optional().safeParse(input.defaultTimezone);
  if (!format.success || !source.success || !timezone.success) return helpers.invalid();
  if (timezone.data !== undefined) {
    try { new Intl.DateTimeFormat("en", { timeZone: timezone.data }); }
    catch (error) { if (error instanceof RangeError) return helpers.invalid(); throw error; }
  }
  return {
    ...(format.data !== undefined && { format: format.data }),
    ...(source.data !== undefined && { source: source.data }),
    ...(timezone.data !== undefined && { defaultTimezone: timezone.data }),
  };
}

function importWrapper(bytes: Buffer): Record<string, unknown> | undefined {
  const text = new TextDecoder().decode(bytes).trimStart();
  if (!text.startsWith("{")) return;
  let value: Record<string, unknown>;
  try { value = JSON.parse(text); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new HealthCsvImportError(400, "invalid_training_json", "Malformed training JSON.");
  }
  // An exported session or { sessions: [...] } is also valid raw JSON.
  return Object.hasOwn(value, "content") ? value : undefined;
}

async function readTrainingImport(ctx: HubHttpRouteContext, helpers: TrainingRouteHelpers,
  checkVersion: (protocolVersion?: unknown) => void): Promise<ParseTrainingImportFileInput> {
  const { req, parsedUrl: { searchParams } } = ctx;
  const mediaType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!["text/csv", "application/json", "application/octet-stream", "text/plain"].includes(mediaType)) {
    throw new HealthCsvImportError(415, "unsupported_training_import_type", "Expected a CSV or JSON training file.");
  }
  const name = req.headers["x-health-import-filename"];
  if (name !== undefined && typeof name !== "string") return helpers.invalid();
  const bytes = await readImportBytes(req);
  helpers.assertStillAuthenticated(ctx);
  const wrapper = mediaType === "application/json" && name === undefined ? importWrapper(bytes) : undefined;
  checkVersion(wrapper?.protocolVersion);
  const options = importOptions({ format: searchParams.get("format") ?? undefined, source: searchParams.get("source") ?? undefined,
    defaultTimezone: searchParams.get("timezone") ?? undefined }, helpers);
  if (wrapper) {
    if (Object.keys(wrapper).some(key => !["content", "filename", "format", "source", "defaultTimezone", "protocolVersion"].includes(key))
        || typeof wrapper.content !== "string" || (wrapper.filename !== undefined && typeof wrapper.filename !== "string")) {
      return helpers.invalid();
    }
    return { content: wrapper.content, filename: wrapper.filename, ...options, ...importOptions(wrapper, helpers) };
  }
  return { content: bytes, filename: name === undefined ? undefined : helpers.decodePart(name),
    format: mediaType === "text/csv" ? "csv" : mediaType === "application/json" ? "json" : undefined, ...options };
}

export async function handleHealthTrainingRoutes(ctx: HubHttpRouteContext, path: string, helpers: TrainingRouteHelpers): Promise<boolean> {
  const sessions = "/training/sessions", xunji = "/training-sources/xunji", extract = "/training/extract", fileImport = "/training/import";
  const member = /^\/training\/sessions\/([^/]+)$/.exec(path);
  const job = /^\/training\/extract\/([^/]+)(\/confirm)?$/.exec(path);
  if (!member && !job && ![sessions, "/training/fuse", xunji, xunji + "/sync", extract, fileImport].includes(path)) return false;
  const { req, res, sendJson, parsedUrl, hub: { appleHealth } } = ctx;
  const principal = helpers.resolveOwnerOrIosPrincipal(ctx);
  function checkVersion(protocolVersion?: unknown) {
    if (protocolVersion !== undefined && protocolVersion !== 2) helpers.invalid();
    if (principal.actor === "owner_ios" && protocolVersion !== 2 && !helpers.isV2HeaderOrQuery(ctx)) {
      helpers.invalid("训练数据请求需要健康协议版本 2。");
    }
  }
  async function readBody(maxBytes: number) {
    const { protocolVersion, ...body } = await ctx.readJsonObject(req, maxBytes);
    helpers.assertStillAuthenticated(ctx);
    checkVersion(protocolVersion);
    return body;
  }
  function assertUploadEpoch(startEpoch: number) {
    if (appleHealth.getClearState().clearEpoch !== startEpoch) {
      throw new HealthTrainingStoreError(409, { error: "health_cleared", message: "Health data was cleared during the upload." });
    }
  }
  try {
    if (path === extract && req.method === "POST") {
      const epoch = appleHealth.getClearState().clearEpoch;
      const parsed = TrainingExtractRequestSchema.safeParse(await readBody(18 * 1024 * 1024));
      if (!parsed.success) return helpers.invalid();
      if (parsed.data.assetIds?.length) {
        await authorizeExtractAssets(ctx, parsed.data.assetIds);
        helpers.assertStillAuthenticated(ctx);
      }
      assertUploadEpoch(epoch);
      sendJson(res, 202, await appleHealth.startTrainingExtract(parsed.data));
    } else if (job && !job[2] && req.method === "GET") {
      checkVersion();
      const status = appleHealth.getTrainingExtractJob(helpers.decodePart(job[1]!));
      sendJson(res, status ? 200 : 404, status ?? { error: "extract_job_not_found" });
    } else if (job?.[2] && req.method === "POST") {
      const parsed = TrainingExtractConfirmRequestSchema.safeParse(await readBody(256 * 1024));
      if (!parsed.success) return helpers.invalid();
      const jobId = helpers.decodePart(job[1]!);
      const result = await appleHealth.confirmTrainingExtract(jobId, { ...principal, ...parsed.data });
      sendJson(res, 200, { ok: true, jobId, ...result });
    } else if (path === fileImport && req.method === "POST") {
      const epoch = appleHealth.getClearState().clearEpoch;
      const input = await readTrainingImport(ctx, helpers, checkVersion);
      assertUploadEpoch(epoch);
      sendJson(res, 200, await appleHealth.importTrainingFile(input, principal));
    } else if (path === sessions && req.method === "GET") {
      checkVersion();
      const parsed = trainingQuery(parsedUrl.searchParams);
      if (!parsed.success) return helpers.invalid();
      sendJson(res, 200, appleHealth.queryTrainingLogs(parsed.data));
    } else if (path === sessions && req.method === "POST") {
      const parsed = HealthTrainingLogCreateSchema.safeParse(await readBody(256 * 1024));
      if (!parsed.success) return helpers.invalid();
      sendJson(res, 200, await appleHealth.createTrainingSession(parsed.data, principal));
    } else if (member && req.method === "PATCH") {
      const parsed = HealthTrainingLogUpdateSchema.safeParse(await readBody(256 * 1024));
      if (!parsed.success) return helpers.invalid();
      sendJson(res, 200, await appleHealth.updateTrainingSession(helpers.decodePart(member[1]!), parsed.data, principal));
    } else if (member && req.method === "DELETE") {
      if (Object.keys(await readBody(16 * 1024)).length) return helpers.invalid();
      const { deleted, replayed, receipt, sessionId } = await appleHealth.deleteTrainingSession(helpers.decodePart(member[1]!), {
        ...principal, idempotencyKey: parsedUrl.searchParams.get("idempotencyKey") ?? undefined,
      });
      if (!deleted && !replayed) sendJson(res, 404, { error: "training_session_not_found" });
      else sendJson(res, 200, { ok: true, sessionId, deleted, replayed, receipt });
    } else if (path === "/training/fuse" && req.method === "POST") {
      const parsed = HealthWorkoutFusionRequestSchema.safeParse(await readBody(16 * 1024));
      if (!parsed.success) return helpers.invalid();
      sendJson(res, 200, await appleHealth.fuseWorkout(parsed.data, principal));
    } else if (path === xunji && req.method === "GET") {
      checkVersion();
      sendJson(res, 200, appleHealth.getXunjiStatus());
    } else if (path === xunji && req.method === "PUT") {
      const parsed = XunjiConfigInputSchema.safeParse(await readBody(16 * 1024));
      if (!parsed.success) return helpers.invalid();
      sendJson(res, 200, await appleHealth.configureXunji(parsed.data));
    } else if (path === xunji && req.method === "DELETE") {
      if (Object.keys(await readBody(16 * 1024)).length) return helpers.invalid();
      sendJson(res, 200, await appleHealth.disconnectXunji());
    } else if (path === xunji + "/sync" && req.method === "POST") {
      const options = syncOptions(await readBody(16 * 1024), helpers);
      sendJson(res, 200, await appleHealth.syncXunji({ ...options, ...principal }));
    } else {
      sendJson(res, 405, { error: "method_not_allowed" });
    }
  } catch (error) {
    if (error instanceof HealthTrainingStoreError || error instanceof WorkoutFusionError) sendJson(res, error.status, error.body);
    else if (error instanceof HealthCsvImportError && error.code === "training_import_file_too_large") sendOversizedImport(ctx, error);
    else if (error instanceof HealthTrainingExtractError || error instanceof HealthCsvImportError) {
      sendJson(res, error.status, { error: error.code, message: error.message });
    } else if (error instanceof XunjiConnectorError) sendJson(res, xunjiErrorStatus[error.code], { error: error.code, message: error.message });
    else throw error;
  }
  return true;
}
