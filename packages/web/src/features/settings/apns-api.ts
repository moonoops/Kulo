import {
  ApnsPushConfigViewSchema,
  ApnsTestPushResponseSchema,
  type ApnsPushConfigV2UpdateRequest,
  type ApnsTestPushRequest,
} from "@kulo/protocol";
import { apiRequest } from "../../kulo-api";

export const PUSH_CONFIG_UPDATED_EVENT = "kulo:push-config-updated";
const configPath = "/api/mobile/push/config";

export async function getApnsPushConfig(signal?: AbortSignal) {
  return ApnsPushConfigViewSchema.parse(await apiRequest(configPath, { signal, redirect: "error" }));
}

export async function saveApnsPushConfig(body: ApnsPushConfigV2UpdateRequest) {
  return ApnsPushConfigViewSchema.parse(await apiRequest(configPath, { method: "PUT", body, redirect: "error" }));
}

export async function clearApnsPushConfig() {
  return ApnsPushConfigViewSchema.parse(await apiRequest(configPath, { method: "DELETE", redirect: "error" }));
}

export async function removeApnsPushDevice(deviceId: string) {
  return ApnsPushConfigViewSchema.parse(await apiRequest(`/api/mobile/push/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE", redirect: "error",
  }));
}

export async function sendApnsTestPush(body: ApnsTestPushRequest = {}) {
  return ApnsTestPushResponseSchema.parse(await apiRequest("/api/mobile/push/test", { method: "POST", body, redirect: "error" }));
}
