import { ApnsPushConfigViewSchema as S, type ApnsPushConfigV2UpdateRequest } from "@kulo/protocol";
import { rest } from "../../kulo-api-rest";

export const PUSH_CONFIG_UPDATED_EVENT = "kulo:push-config-updated";
const P = "/api/mobile/push/config";
export const getApnsPushConfig = async (signal?: AbortSignal) =>
  S.parse(await rest.get(P, { signal, redirect: "error" }));
export const saveApnsPushConfig = async (body: ApnsPushConfigV2UpdateRequest) =>
  S.parse(await rest.put(P, body, { redirect: "error" }));
