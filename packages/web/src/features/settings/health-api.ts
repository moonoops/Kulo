import {
  AppleHealthImportJobStatusSchema,
  type AppleHealthClearResponse,
  type AppleHealthDailyMetricInput,
  type AppleHealthImportJobStatus,
  type AppleHealthOwnerConfig,
  type AppleHealthOwnerConfigUpdate,
  type AppleHealthOwnerStatus,
} from "@kulo/protocol";
import { apiRequest, getAuthTokenFromUrl, KuloApiError } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";

const base = "/api/assistant/health";

export interface AppleHealthSummaryPreview {
  dailyMetrics: Pick<AppleHealthDailyMetricInput, "localDate" | "metric" | "sum" | "avg" | "latest">[];
  sleepNights: { localWakeDate: string; totalAsleepSec: number }[];
  workouts: { localDate: string; activityType: string; startMs: number }[];
}

export const fetchAppleHealthConfig = (signal?: AbortSignal) =>
  apiRequest<AppleHealthOwnerConfig>(`${base}/config`, { signal });
export const updateAppleHealthConfig = (body: AppleHealthOwnerConfigUpdate) =>
  apiRequest<AppleHealthOwnerConfig>(`${base}/config`, { method: "PUT", body });
export const fetchAppleHealthStatus = (signal?: AbortSignal) =>
  apiRequest<AppleHealthOwnerStatus>(`${base}/status`, { signal });
export const fetchAppleHealthSummary = (date: string, signal?: AbortSignal) =>
  apiRequest<AppleHealthSummaryPreview>(`${base}/summary?${new URLSearchParams({ date, days: "1" })}`, { signal });
export const clearAppleHealthData = (expectedClearEpoch: number) =>
  apiRequest<AppleHealthClearResponse>(`${base}/clear`, { method: "POST", body: { confirm: true, expectedClearEpoch } });
export const deleteAppleHealthSource = (sourceDeviceId: string) =>
  apiRequest<{ ok: true }>(`${base}/sources/${encodeURIComponent(sourceDeviceId)}`, { method: "DELETE" });
export const fetchAppleHealthImportJob = (jobId: string, signal?: AbortSignal) =>
  apiRequest<AppleHealthImportJobStatus>(`${base}/import/${encodeURIComponent(jobId)}`, { signal });

export async function uploadAppleHealthExport(file: File): Promise<AppleHealthImportJobStatus> {
  const token = getAuthTokenFromUrl();
  const response = await fetch(`${base}/import`, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    headers: {
      Accept: "application/json",
      "content-type": "application/octet-stream",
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
  return AppleHealthImportJobStatusSchema.parse(await response.json());
}
