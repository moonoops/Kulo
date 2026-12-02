import type { NtfyPushChannelConfig } from "@kulo/protocol";
import { pushChannelPreviewText, type BarkAdapterPayload, type PushChannelOutboundRequest } from "./bark.js";

export type NtfyAdapterPayload = BarkAdapterPayload;

export function buildNtfyRequest(config: NtfyPushChannelConfig, payload: NtfyAdapterPayload): PushChannelOutboundRequest {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (config.auth?.type === "bearer") {
    headers.authorization = `Bearer ${config.auth.token}`;
  } else if (config.auth?.type === "basic") {
    const credentials = Buffer.from(`${config.auth.username}:${config.auth.password}`, "utf8").toString("base64");
    headers.authorization = `Basic ${credentials}`;
  }
  if (Object.values(headers).some(value => /[^\x20-\x7e]/u.test(value))) {
    throw new Error("ntfy header values must be printable ASCII.");
  }
  const { title, subtitle, body } = pushChannelPreviewText(payload);
  const tags = payload.contentPreview === "none" ? [] : [payload.urgent ? "warning" : "bell"];
  return {
    url: config.serverOrigin, method: "POST", headers,
    body: JSON.stringify({
      topic: config.topic, title, message: subtitle ? `${subtitle}\n${body}` : body,
      priority: payload.urgent ? 4 : 3, tags,
    }),
  };
}
