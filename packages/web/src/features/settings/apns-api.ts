import {
  ApnsPushConfigViewSchema,
  type ApnsPushConfigV2UpdateRequest,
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
