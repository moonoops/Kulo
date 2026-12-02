import {
  AppleHealthExtConfigSchema, AppleHealthExtConfigUpdateSchema, AppleHealthImportJobStatusSchema,
  AppleHealthMetricCoverageItemSchema, AppleHealthProfileConflictSchema, AppleHealthProfilePatchRequestSchema,
  AppleHealthProfileRollbackRequestSchema, AppleHealthProfileSchema, MainCheckinListResponseSchema,
  MainCheckinSchema, MainCheckinUpdateInputSchema, HealthTrainingLogCreateSchema, HealthTrainingLogUpdateSchema,
  HealthTrainingLogsQuerySchema, HealthTrainingLogsResponseSchema, HealthTrainingSessionSchema, HealthWorkoutFusionRequestSchema,
  TrainingFileImportResponseSchema, TrainingFusionMethodSchema, XunjiConfigInputSchema, XunjiSyncStatusSchema,
  type AppleHealthClearResponse,
  type AppleHealthDailyMetricInput,
  type AppleHealthExtConfig, type AppleHealthExtConfigUpdate,
  type AppleHealthImportJobStatus,
  type AppleHealthOwnerConfig,
  type AppleHealthOwnerConfigUpdate,
  type AppleHealthOwnerStatus,
  type AppleHealthProfile, type AppleHealthProfileConflict, type AppleHealthProfilePatchRequest,
  type AppleHealthProfileRollbackRequest, type HealthTrainingLogCreate, type HealthTrainingLogUpdate,
  type HealthTrainingLogsQuery, type HealthWorkoutFusionRequest, type MainCheckin, type MainCheckinUpdateInput,
  type TrainingFileImportResponse, type XunjiConfigInput, type XunjiSyncStatus,
} from "@kulo/protocol";
import { z } from "zod";
import { apiRequest, getAuthTokenFromUrl, KuloApiError } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";

const base = "/api/assistant/health";

export interface AppleHealthSummaryPreview {
  dailyMetrics: Pick<AppleHealthDailyMetricInput, "localDate" | "metric" | "sum" | "avg" | "latest">[];
  sleepNights: { localWakeDate: string; totalAsleepSec: number }[];
  workouts: { localDate: string; activityType: string; startMs: number }[];
}

export interface AppleHealthOwnerStatusView extends AppleHealthOwnerStatus {
  ext?: AppleHealthExtConfig;
  degraded?: boolean;
  degradedReason?: string;
  syncing?: boolean;
}

export const fetchAppleHealthConfig = (signal?: AbortSignal) =>
  apiRequest<AppleHealthOwnerConfig>(`${base}/config`, { signal });
export const updateAppleHealthConfig = (body: AppleHealthOwnerConfigUpdate) =>
  apiRequest<AppleHealthOwnerConfig>(`${base}/config`, { method: "PUT", body });
export const fetchAppleHealthStatus = (signal?: AbortSignal) =>
  apiRequest<AppleHealthOwnerStatusView>(`${base}/status`, { signal });
export const fetchAppleHealthSummary = (date: string, signal?: AbortSignal) =>
  apiRequest<AppleHealthSummaryPreview>(`${base}/summary?${new URLSearchParams({ date, days: "1" })}`, { signal });
export const clearAppleHealthData = (expectedClearEpoch: number) =>
  apiRequest<AppleHealthClearResponse>(`${base}/clear`, { method: "POST", body: { confirm: true, expectedClearEpoch } });
export const deleteAppleHealthSource = (sourceDeviceId: string) =>
  apiRequest<{ ok: true }>(`${base}/sources/${encodeURIComponent(sourceDeviceId)}`, { method: "DELETE" });
export const fetchAppleHealthImportJob = (jobId: string, signal?: AbortSignal) =>
  apiRequest<AppleHealthImportJobStatus>(`${base}/import/${encodeURIComponent(jobId)}`, { signal });

async function uploadHealthFile<T>(path: string, file: File, contentType: string, parse: (data: unknown) => T): Promise<T> {
  const token = getAuthTokenFromUrl();
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    headers: {
      Accept: "application/json",
      "content-type": contentType,
      "x-health-import-filename": encodeURIComponent(file.name),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: file,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { error?: string; message?: string } | null;
    throw new KuloApiError(response.status,
      error?.message ?? error?.error ?? t(`上传失败 (HTTP ${response.status})`, `Upload failed (HTTP ${response.status})`), error?.error);
  }
  return parse(await response.json());
}

export const uploadAppleHealthExport = (file: File): Promise<AppleHealthImportJobStatus> =>
  uploadHealthFile("/import", file, "application/octet-stream", AppleHealthImportJobStatusSchema.parse);

async function optionalRoute<T>(
  path: string, options: Parameters<typeof apiRequest>[1], parse: (data: unknown) => T,
): Promise<T | null> {
  try {
    return parse(await apiRequest<unknown>(`${base}${path}`, options));
  } catch (cause) {
    if (cause instanceof KuloApiError && cause.status === 404) return null;
    throw cause;
  }
}

export const fetchAppleHealthExtConfig = (signal?: AbortSignal): Promise<AppleHealthExtConfig | null> =>
  optionalRoute("/config/ext", { signal }, AppleHealthExtConfigSchema.parse);

export const updateAppleHealthExtConfig = async (body: AppleHealthExtConfigUpdate): Promise<AppleHealthExtConfig | null> =>
  optionalRoute("/config/ext", { method: "PUT", body: AppleHealthExtConfigUpdateSchema.parse(body) }, AppleHealthExtConfigSchema.parse);

const coverageResponseSchema = z.object({
  items: z.array(AppleHealthMetricCoverageItemSchema),
  updatedAt: z.number().optional(),
  sourceDeviceId: z.string().optional(),
});
export type AppleHealthCoverageResponse = z.infer<typeof coverageResponseSchema>;

export const fetchAppleHealthCoverage = (signal?: AbortSignal): Promise<AppleHealthCoverageResponse | null> =>
  optionalRoute("/coverage", { signal }, (data) => coverageResponseSchema.parse(Array.isArray(data) ? { items: data } : data));

export const fetchAppleHealthProfile = (signal?: AbortSignal): Promise<AppleHealthProfile | null> =>
  optionalRoute("/profile", { signal }, AppleHealthProfileSchema.parse);

export class AppleHealthProfileConflictError extends KuloApiError {
  constructor(status: number, message: string, readonly conflict?: AppleHealthProfileConflict) {
    super(status, message, conflict?.error);
    this.name = "AppleHealthProfileConflictError";
  }
}

const errorDetailsSchema = z.object({ error: z.string().optional(), message: z.string().optional() });

// Profile writes need the conflict snapshot that the general REST client discards.
async function healthJsonRequest<T>(
  path: string, method: "PUT" | "POST", body: unknown, parse: (data: unknown) => T,
): Promise<T> {
  const token = getAuthTokenFromUrl();
  const response = await fetch(`${base}${path}`, {
    method, credentials: "same-origin", redirect: "error",
    headers: {
      Accept: "application/json", "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (response.ok) return parse(await response.json());

  const data: unknown = await response.json().catch(() => null);
  const details = errorDetailsSchema.safeParse(data).data;
  const message = details?.message ?? details?.error ?? t(`请求失败 (HTTP ${response.status})`, `Request failed (HTTP ${response.status})`);
  if (response.status === 409) {
    const conflict = AppleHealthProfileConflictSchema.safeParse(data);
    throw new AppleHealthProfileConflictError(409, message, conflict.data);
  }
  throw new KuloApiError(response.status, message, details?.error);
}

export const updateAppleHealthProfile = async (body: AppleHealthProfilePatchRequest): Promise<AppleHealthProfile> =>
  healthJsonRequest("/profile", "PUT", AppleHealthProfilePatchRequestSchema.parse(body), AppleHealthProfileSchema.parse);

export const rollbackAppleHealthProfile = async (body: AppleHealthProfileRollbackRequest): Promise<AppleHealthProfile> =>
  healthJsonRequest("/profile/rollback", "POST", AppleHealthProfileRollbackRequestSchema.parse(body), AppleHealthProfileSchema.parse);

export const fetchAppleHealthCheckins = (signal?: AbortSignal): Promise<MainCheckin[] | null> =>
  optionalRoute("/checkins", { signal }, (data) => MainCheckinListResponseSchema.parse(data).checkins);

export async function updateAppleHealthCheckin(id: string, body: MainCheckinUpdateInput): Promise<MainCheckin> {
  const data = await apiRequest<unknown>(`${base}/checkins/${encodeURIComponent(id)}`, {
    method: "PATCH", body: MainCheckinUpdateInputSchema.parse(body),
  });
  return MainCheckinSchema.parse(data);
}

export const deleteAppleHealthCheckin = (id: string): Promise<{ ok: true }> =>
  apiRequest(`${base}/checkins/${encodeURIComponent(id)}`, { method: "DELETE" });

const xunjiPath = "/training-sources/xunji";
const sessionsPath = `${base}/training/sessions`;

export const fetchXunjiSyncStatus = (signal?: AbortSignal): Promise<XunjiSyncStatus | null> =>
  optionalRoute(`${xunjiPath}?v=2`, { signal, redirect: "error" }, XunjiSyncStatusSchema.parse);

export async function configureXunjiSource(input: XunjiConfigInput, signal?: AbortSignal): Promise<XunjiSyncStatus> {
  const data = await apiRequest<unknown>(`${base}${xunjiPath}?v=2`, {
    method: "PUT", body: XunjiConfigInputSchema.parse(input), redirect: "error", signal,
  });
  return XunjiSyncStatusSchema.parse(data);
}

export async function disconnectXunjiSource(signal?: AbortSignal): Promise<XunjiSyncStatus> {
  const data = await apiRequest<unknown>(`${base}${xunjiPath}?v=2`, { method: "DELETE", redirect: "error", signal });
  return XunjiSyncStatusSchema.parse(data);
}

const xunjiSyncResult = z.object({
  ok: z.boolean(), skipped: z.boolean().optional(), reason: z.string().optional(),
  sessionCount: z.int().nonnegative().optional(), status: XunjiSyncStatusSchema,
});

export async function syncXunjiSource(input?: { localDate?: string; force?: boolean }, signal?: AbortSignal) {
  const data = await apiRequest<unknown>(`${base}${xunjiPath}/sync?v=2`, {
    method: "POST", body: input, redirect: "error", signal,
  });
  return xunjiSyncResult.parse(data);
}

export async function fetchHealthTrainingSessions(query: HealthTrainingLogsQuery = {}, signal?: AbortSignal) {
  const params = new URLSearchParams({ v: "2" });
  for (const [key, value] of Object.entries(HealthTrainingLogsQuerySchema.parse(query))) {
    if (value !== undefined) params.set(key, String(value));
  }
  return HealthTrainingLogsResponseSchema.parse(await apiRequest<unknown>(`${sessionsPath}?${params}`, { signal, redirect: "error" }));
}

const trainingReceipt = z.object({
  ok: z.literal(true), action: z.string(), sessionId: z.string(), canonicalSessionId: z.string(),
  contentRevision: z.int().nonnegative(), updatedAt: z.int().nonnegative(),
});
const workoutFusion = z.object({
  sessionId: z.string(), canonicalSessionId: z.string(), fusedWorkoutHkUuid: z.string().nullable(),
  fusionMethod: TrainingFusionMethodSchema.nullable(), fusionConfidence: z.number().nullable(), linkedWorkoutUuids: z.array(z.string()),
});
const trainingUpdate = z.object({
  session: HealthTrainingSessionSchema, fusion: workoutFusion.nullable(), replayed: z.boolean(), receipt: trainingReceipt,
});

export async function createHealthTrainingSession(input: HealthTrainingLogCreate) {
  const data = await apiRequest<unknown>(`${sessionsPath}?v=2`, {
    method: "POST", body: HealthTrainingLogCreateSchema.parse(input), redirect: "error",
  });
  return trainingUpdate.extend({ created: z.boolean() }).parse(data);
}

export async function updateHealthTrainingSession(id: string, patch: HealthTrainingLogUpdate) {
  const data = await apiRequest<unknown>(`${sessionsPath}/${encodeURIComponent(id)}?v=2`, {
    method: "PATCH", body: HealthTrainingLogUpdateSchema.parse(patch), redirect: "error",
  });
  return trainingUpdate.parse(data);
}

export async function deleteHealthTrainingSession(id: string, idempotencyKey?: string) {
  const params = new URLSearchParams({ v: "2" });
  if (idempotencyKey !== undefined) params.set("idempotencyKey", idempotencyKey);
  const data = await apiRequest<unknown>(`${sessionsPath}/${encodeURIComponent(id)}?${params}`, { method: "DELETE", redirect: "error" });
  return z.object({ ok: z.literal(true), sessionId: z.string(), deleted: z.boolean(), replayed: z.boolean(), receipt: trainingReceipt }).parse(data);
}

export async function fuseHealthWorkout(input: HealthWorkoutFusionRequest) {
  const data = await apiRequest<unknown>(`${base}/training/fuse?v=2`, {
    method: "POST", body: HealthWorkoutFusionRequestSchema.parse(input), redirect: "error",
  });
  return workoutFusion.extend({
    ok: z.literal(true), action: HealthWorkoutFusionRequestSchema.shape.action, workoutHkUuid: z.string(), replayed: z.boolean(), receipt: trainingReceipt,
  }).parse(data);
}

export type TrainingFileImportUpload = (file: File, options?: { format?: "csv" | "json" }) => Promise<TrainingFileImportResponse>;

export const uploadTrainingImportFile: TrainingFileImportUpload = (file, options) => {
  const format = options?.format ?? (file.name.toLowerCase().endsWith(".json") || file.type === "application/json" ? "json" : "csv");
  return uploadHealthFile(`/training/import?v=2&format=${format}`, file,
    format === "json" ? "application/json" : "text/csv", TrainingFileImportResponseSchema.parse);
};
