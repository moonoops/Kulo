import * as P from "@kulo/protocol";
import { z } from "zod";
import { apiRequest, getAuthTokenFromUrl, KuloApiError, rest } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";

const BASE = "/api/assistant/health", XP = "/training-sources/xunji", enc = encodeURIComponent;
const api = (p: string) => `${BASE}${p}`;
const xOpt = (signal?: AbortSignal) => ({ redirect: "error" as const, signal });
const asXunji = (req: Promise<unknown>) => req.then(P.XunjiSyncStatusSchema.parse);

export interface AppleHealthSummaryPreview {
  dailyMetrics: Pick<P.AppleHealthDailyMetricInput, "localDate" | "metric" | "sum" | "avg" | "latest">[];
  sleepNights: { localWakeDate: string; totalAsleepSec: number }[];
  workouts: { localDate: string; activityType: string; startMs: number }[];
}

export interface AppleHealthOwnerStatusView extends P.AppleHealthOwnerStatus {
  ext?: P.AppleHealthExtConfig; degraded?: boolean; degradedReason?: string; syncing?: boolean;
}

const covSchema = z.object({
  items: z.array(P.AppleHealthMetricCoverageItemSchema),
  updatedAt: z.number().optional(), sourceDeviceId: z.string().optional(),
});
export type AppleHealthCoverageResponse = z.infer<typeof covSchema>;

const errBody = z.object({ error: z.string().optional(), message: z.string().optional() });
const xunjiSyncSchema = z.object({
  ok: z.boolean(), skipped: z.boolean().optional(), reason: z.string().optional(),
  sessionCount: z.int().nonnegative().optional(), status: P.XunjiSyncStatusSchema,
});

export class AppleHealthProfileConflictError extends KuloApiError {
  constructor(status: number, message: string, readonly conflict?: P.AppleHealthProfileConflict) {
    super(status, message, conflict?.error);
    this.name = "AppleHealthProfileConflictError";
  }
}

export const isHealthOwnerError = (c: unknown): boolean =>
  c instanceof KuloApiError && (c.status === 401 || c.status === 403);
export const healthOwnerErrorMessage = (): string =>
  t("请使用受信任的桌面端或主机管理 Apple 健康。", "Open Apple Health settings on a trusted desktop or the Hub host.");
export const formatHealthTime = (ms: number, locale: string, dateStyle: "short" | "medium" = "medium"): string =>
  new Intl.DateTimeFormat(locale, { dateStyle, timeStyle: "short" }).format(ms);

async function opt<T>(path: string, opts: Parameters<typeof apiRequest>[1], parse: (d: unknown) => T): Promise<T | null> {
  try { return parse(await apiRequest<unknown>(api(path), opts)); }
  catch (c) { if (c instanceof KuloApiError && c.status === 404) return null; throw c; }
}

async function pWrite<T>(path: string, method: "PUT" | "POST", body: unknown, parse: (d: unknown) => T): Promise<T> {
  try { return parse(await apiRequest<unknown>(api(path), { method, body, redirect: "error" })); }
  catch (c) {
    if (c instanceof KuloApiError) {
      const d = errBody.safeParse(c.body).data, msg = d?.message ?? d?.error ?? c.message;
      if (c.status === 409) throw new AppleHealthProfileConflictError(409, msg, P.AppleHealthProfileConflictSchema.safeParse(c.body).data);
      if (msg !== c.message) throw new KuloApiError(c.status, msg, d?.error ?? c.code, undefined, undefined, undefined, c.body);
    }
    throw c;
  }
}

async function upload<T>(path: string, file: File, ct: string, parse: (d: unknown) => T): Promise<T> {
  const token = getAuthTokenFromUrl();
  const res = await fetch(api(path), {
    method: "POST", credentials: "same-origin", redirect: "error", body: file,
    headers: {
      Accept: "application/json", "content-type": ct, "x-health-import-filename": enc(file.name),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) {
    const e = await res.json().catch(() => null) as { error?: string; message?: string } | null;
    throw new KuloApiError(res.status, e?.message ?? e?.error ?? t(`上传失败 (HTTP ${res.status})`, `Upload failed (HTTP ${res.status})`), e?.error);
  }
  return parse(await res.json());
}

export const updateAppleHealthConfig = (b: P.AppleHealthOwnerConfigUpdate) => rest.put<P.AppleHealthOwnerConfig>(api("/config"), b);
export const fetchAppleHealthStatus = (signal?: AbortSignal) => rest.get<AppleHealthOwnerStatusView>(api("/status"), { signal });
export const fetchAppleHealthSummary = (date: string, signal?: AbortSignal) =>
  rest.get<AppleHealthSummaryPreview>(api(`/summary?${new URLSearchParams({ date, days: "1" })}`), { signal });
export const clearAppleHealthData = (expectedClearEpoch: number) =>
  rest.post<P.AppleHealthClearResponse>(api("/clear"), { confirm: true, expectedClearEpoch });
export const deleteAppleHealthSource = (id: string) => rest.del<{ ok: true }>(api(`/sources/${enc(id)}`));
export const fetchAppleHealthImportJob = (id: string, signal?: AbortSignal) =>
  rest.get<P.AppleHealthImportJobStatus>(api(`/import/${enc(id)}`), { signal });
export const uploadAppleHealthExport = (file: File) =>
  upload("/import", file, "application/octet-stream", P.AppleHealthImportJobStatusSchema.parse);

export const fetchAppleHealthExtConfig = (signal?: AbortSignal) => opt("/config/ext", { signal }, P.AppleHealthExtConfigSchema.parse);
export const updateAppleHealthExtConfig = (b: P.AppleHealthExtConfigUpdate) =>
  opt("/config/ext", { method: "PUT", body: P.AppleHealthExtConfigUpdateSchema.parse(b) }, P.AppleHealthExtConfigSchema.parse);
export const fetchAppleHealthCoverage = (signal?: AbortSignal) =>
  opt("/coverage", { signal }, (d) => covSchema.parse(Array.isArray(d) ? { items: d } : d));

export const fetchAppleHealthProfile = (signal?: AbortSignal) => opt("/profile", { signal }, P.AppleHealthProfileSchema.parse);
export const updateAppleHealthProfile = (b: P.AppleHealthProfilePatchRequest) =>
  pWrite("/profile", "PUT", P.AppleHealthProfilePatchRequestSchema.parse(b), P.AppleHealthProfileSchema.parse);
export const rollbackAppleHealthProfile = (b: P.AppleHealthProfileRollbackRequest) =>
  pWrite("/profile/rollback", "POST", P.AppleHealthProfileRollbackRequestSchema.parse(b), P.AppleHealthProfileSchema.parse);

export const fetchAppleHealthCheckins = (signal?: AbortSignal) =>
  opt("/checkins", { signal }, (d) => P.MainCheckinListResponseSchema.parse(d).checkins);
export const updateAppleHealthCheckin = async (id: string, b: P.MainCheckinUpdateInput) =>
  P.MainCheckinSchema.parse(await rest.patch<unknown>(api(`/checkins/${enc(id)}`), P.MainCheckinUpdateInputSchema.parse(b)));
export const deleteAppleHealthCheckin = (id: string) => rest.del<{ ok: true }>(api(`/checkins/${enc(id)}`));

export const fetchXunjiSyncStatus = (signal?: AbortSignal) => opt(`${XP}?v=2`, xOpt(signal), P.XunjiSyncStatusSchema.parse);
export const configureXunjiSource = (b: P.XunjiConfigInput, signal?: AbortSignal) =>
  asXunji(rest.put<unknown>(api(`${XP}?v=2`), P.XunjiConfigInputSchema.parse(b), xOpt(signal)));
export const disconnectXunjiSource = (signal?: AbortSignal) =>
  asXunji(rest.del<unknown>(api(`${XP}?v=2`), undefined, xOpt(signal)));
export const syncXunjiSource = (b?: { localDate?: string; force?: boolean }, signal?: AbortSignal) =>
  rest.post<unknown>(api(`${XP}/sync?v=2`), b, xOpt(signal)).then(xunjiSyncSchema.parse);

export type TrainingFileImportUpload = (file: File, options?: { format?: "csv" | "json" }) => Promise<P.TrainingFileImportResponse>;
export const uploadTrainingImportFile: TrainingFileImportUpload = (file, o) => {
  const fmt = o?.format ?? (file.name.toLowerCase().endsWith(".json") || file.type === "application/json" ? "json" : "csv");
  return upload(`/training/import?v=2&format=${fmt}`, file, fmt === "json" ? "application/json" : "text/csv", P.TrainingFileImportResponseSchema.parse);
};
