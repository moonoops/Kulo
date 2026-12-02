import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  WebhookPushPayloadV1Schema, type ApnsContentPreviewMode, type ApnsPushCategory,
  type ApnsPushDestination, type WebhookPushChannelConfig,
} from "@kulo/protocol";
import type { PushChannelOutboundRequest } from "./bark.js";

export const WEBHOOK_SIGNATURE_VERSION = "v1";

export interface WebhookAdapterPayload {
  category: ApnsPushCategory;
  timestamp: number;
  contentPreview: ApnsContentPreviewMode;
  title: string;
  subtitle?: string;
  hubName?: string;
  destination?: ApnsPushDestination;
  body: string;
  genericBody: "You have a new notification." | "你有一条新通知。";
}

export function signWebhookPayload(signingSecret: string, deliveryId: string, timestampSeconds: number, rawBody: string): string {
  const hmac = createHmac("sha256", signingSecret);
  hmac.update(`${WEBHOOK_SIGNATURE_VERSION}:${deliveryId}.${timestampSeconds}.`, "utf8");
  return `sha256=${hmac.update(rawBody, "utf8").digest("hex")}`;
}

export function verifyWebhookSignature({
  signingSecret, deliveryId, timestampSeconds, rawBody, signatureHeader, nowSeconds, maxSkewSeconds = 300,
}: {
  signingSecret: string;
  deliveryId: string;
  timestampSeconds: number;
  rawBody: string;
  signatureHeader: string;
  nowSeconds?: number;
  maxSkewSeconds?: number;
}): boolean {
  if (typeof signatureHeader !== "string" || !/^sha256=[0-9a-f]{64}$/u.test(signatureHeader)) return false;
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds < 0) return false;
  if (nowSeconds !== undefined && (!Number.isFinite(nowSeconds) || !Number.isFinite(maxSkewSeconds) ||
      maxSkewSeconds < 0 || Math.abs(nowSeconds - timestampSeconds) > maxSkewSeconds)) return false;
  const expected = signWebhookPayload(signingSecret, deliveryId, timestampSeconds, rawBody);
  return timingSafeEqual(Buffer.from(expected, "ascii"), Buffer.from(signatureHeader, "ascii"));
}

export function buildWebhookBody(payload: WebhookAdapterPayload): string {
  const { contentPreview, hubName, destination, subtitle } = payload;
  const notice = contentPreview === "none" ? { title: "Kulo", body: payload.genericBody } : {
    title: payload.title,
    body: contentPreview === "full" ? payload.body : payload.genericBody,
    ...(hubName ? { hubName } : {}),
    ...(destination ? { destination } : {}),
    ...(contentPreview === "full" && subtitle ? { subtitle } : {}),
  };
  return JSON.stringify(WebhookPushPayloadV1Schema.parse({
    version: 1, event: payload.category, eventId: randomUUID(), timestamp: payload.timestamp, contentPreview, ...notice,
  }));
}

export function buildWebhookRequest(config: WebhookPushChannelConfig, prepared: {
  category: ApnsPushCategory;
  deliveryId: string;
  rawBody: string;
  timestampSeconds: number;
}): PushChannelOutboundRequest {
  const { category, deliveryId, rawBody, timestampSeconds } = prepared;
  return {
    url: config.url, method: "POST", body: rawBody, headers: {
      "content-type": "application/json; charset=utf-8",
      "x-kulo-event": category,
      "x-kulo-delivery": deliveryId,
      "x-kulo-timestamp": String(timestampSeconds),
      "x-kulo-signature-256": signWebhookPayload(config.signingSecret, deliveryId, timestampSeconds, rawBody),
      ...(config.authHeader === undefined ? {} : { authorization: config.authHeader }),
    },
  };
}
