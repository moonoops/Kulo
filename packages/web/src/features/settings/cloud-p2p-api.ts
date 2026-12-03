import {
  CloudP2pViewSchema,
  type CloudP2pConfigUpdateRequest,
  type CloudP2pView,
} from "@kulo/protocol";
import { apiRequest } from "../../kulo-api";

export const CLOUD_P2P_UPDATED_EVENT = "kulo:cloud-p2p-updated";
const configPath = "/api/mobile/cloud/p2p/config";

export async function getCloudP2pConfig(signal?: AbortSignal): Promise<CloudP2pView> {
  return CloudP2pViewSchema.parse(await apiRequest(configPath, { signal, redirect: "error" }));
}

export async function saveCloudP2pConfig(body: CloudP2pConfigUpdateRequest): Promise<CloudP2pView> {
  return CloudP2pViewSchema.parse(await apiRequest(configPath, { method: "PUT", body, redirect: "error" }));
}
