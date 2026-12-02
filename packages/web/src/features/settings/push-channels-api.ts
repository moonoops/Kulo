import {
  PushChannelTestResponseSchema, PushChannelViewSchema,
  type PushChannelCreateRequest, type PushChannelUpdateRequest,
} from "@kulo/protocol";
import { z } from "zod";
import { apiRequest } from "../../kulo-api";

const channelsPath = "/api/push/channels";
const channelPath = (id: string) => `${channelsPath}/${encodeURIComponent(id)}`;
const listResponse = z.strictObject({
  canManagePushCredentials: z.boolean(),
  vaultAvailable: z.boolean(),
  channels: z.array(PushChannelViewSchema),
});
const channelResponse = z.strictObject({ channel: PushChannelViewSchema });
const signingSecret = z.string().min(1);
const createResponse = channelResponse.extend({ signingSecret: signingSecret.optional() });
const rotationResponse = channelResponse.extend({ signingSecret });
const deleteResponse = z.strictObject({ ok: z.literal(true) });

export async function listPushChannels(signal?: AbortSignal) {
  return listResponse.parse(await apiRequest(channelsPath, { signal, redirect: "error" }));
}

export async function createPushChannel(body: PushChannelCreateRequest) {
  return createResponse.parse(await apiRequest(channelsPath, { method: "POST", body, redirect: "error" }));
}

export async function updatePushChannel(id: string, body: PushChannelUpdateRequest) {
  return channelResponse.parse(await apiRequest(channelPath(id), { method: "PATCH", body, redirect: "error" }));
}

export async function deletePushChannel(id: string) {
  return deleteResponse.parse(await apiRequest(channelPath(id), { method: "DELETE", redirect: "error" }));
}

export async function testPushChannel(id: string) {
  return PushChannelTestResponseSchema.parse(await apiRequest(`${channelPath(id)}/test`, { method: "POST", redirect: "error" }));
}

export async function testPushChannelPreview(body: PushChannelCreateRequest) {
  return PushChannelTestResponseSchema.parse(await apiRequest(`${channelsPath}/test-preview`, { method: "POST", body, redirect: "error" }));
}

export async function rotateWebhookSecret(id: string) {
  return rotationResponse.parse(await apiRequest(`${channelPath(id)}/rotate-secret`, { method: "POST", redirect: "error" }));
}
