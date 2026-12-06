import { CloudP2pViewSchema as S, type CloudP2pConfigUpdateRequest, type CloudP2pView } from "@kulo/protocol";
import { rest } from "../../kulo-api-rest";

export const CLOUD_P2P_UPDATED_EVENT = "kulo:cloud-p2p-updated";
const P = "/api/mobile/cloud/p2p/config";
export const getCloudP2pConfig = async (signal?: AbortSignal): Promise<CloudP2pView> =>
  S.parse(await rest.get(P, { signal, redirect: "error" }));
export const saveCloudP2pConfig = async (body: CloudP2pConfigUpdateRequest): Promise<CloudP2pView> =>
  S.parse(await rest.put(P, body, { redirect: "error" }));
