import {
  ApnsPushConfigViewSchema,
  ApnsTestPushResponseSchema,
  type ApnsPushConfigUpdateRequest,
  type ApnsTestPushRequest,
} from "@kulo/protocol";
import { apiRequest } from "../../kulo-api";

const configPath = "/api/mobile/push/config";

export async function getApnsPushConfig(signal?: AbortSignal) {
  return ApnsPushConfigViewSchema.parse(await apiRequest(configPath, { signal, redirect: "error" }));
}

export async function saveApnsPushConfig(body: ApnsPushConfigUpdateRequest) {
  return ApnsPushConfigViewSchema.parse(await apiRequest(configPath, { method: "PUT", body, redirect: "error" }));
}

export async function clearApnsPushConfig() {
  return ApnsPushConfigViewSchema.parse(await apiRequest(configPath, { method: "DELETE", redirect: "error" }));
}

export async function sendApnsTestPush(body: ApnsTestPushRequest = {}) {
  return ApnsTestPushResponseSchema.parse(await apiRequest("/api/mobile/push/test", { method: "POST", body, redirect: "error" }));
}
