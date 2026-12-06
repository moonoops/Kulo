import { createCipheriv, createDecipheriv, createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BarkPushChannelConfigSchema, WebhookPushPayloadV1Schema,
  type ApnsContentPreviewMode, type ApnsPushCategory, type ApnsPushDestination,
  type BarkPushChannelConfig, type NtfyPushChannelConfig, type PushChannelTestResponse,
  type WebhookPushChannelConfig,
} from "@kulo/protocol";
import { compact, isRecord } from "../core/validation.js";

export interface PushChannelOutboundRequest {
  url: string; method: "POST"; headers: Record<string, string>; body: string;
  timeoutMs?: number; maxResponseBytes?: number;
}
export interface BarkAdapterPayload {
  title: string; subtitle?: string; body: string;
  genericBody?: "You have a new notification." | "你有一条新通知。";
  urgent?: boolean; contentPreview?: ApnsContentPreviewMode;
}
export type NtfyAdapterPayload = BarkAdapterPayload;
export const WEBHOOK_SIGNATURE_VERSION = "v1";
export interface WebhookAdapterPayload {
  category: ApnsPushCategory; timestamp: number; contentPreview: ApnsContentPreviewMode;
  title: string; subtitle?: string; hubName?: string; destination?: ApnsPushDestination;
  body: string; genericBody: "You have a new notification." | "你有一条新通知。";
}

export function pushChannelPreviewText({ title, subtitle, body, genericBody, contentPreview = "full" }: BarkAdapterPayload) {
  if (contentPreview === "full") return compact({ title, subtitle: subtitle?.trim() ? subtitle : undefined, body });
  const generic = genericBody ?? body;
  return {
    title: contentPreview === "none" ? "Kulo" : title,
    body: generic === "You have a new notification." ? generic : "你有一条新通知。",
  };
}

const IV_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BARK_KEY_SCHEMA = BarkPushChannelConfigSchema.shape.barkEncryptKey.unwrap();

function barkKey(key: string): Buffer {
  if (!BARK_KEY_SCHEMA.safeParse(key).success) throw new Error("Bark requires a 32-byte UTF-8 encryption key.");
  return Buffer.from(key, "utf8");
}
function barkIv(iv: string): Buffer {
  if (iv.length !== 16 || /[^\x20-\x7e]/u.test(iv)) throw new Error("Bark requires a 16-byte printable ASCII IV.");
  return Buffer.from(iv, "ascii");
}

export function buildBarkRequest(
  config: BarkPushChannelConfig, payload: BarkAdapterPayload, options: { iv?: string } = {},
): PushChannelOutboundRequest {
  const message = {
    ...pushChannelPreviewText(payload), group: "Kulo", sound: "default",
    level: payload.urgent ? "timeSensitive" : "active",
  };
  let body: string;
  if (config.barkEncryptKey === undefined) {
    body = JSON.stringify({ device_key: config.deviceKey, ...message });
  } else {
    const iv = options.iv ?? Array.from({ length: 16 }, () => IV_ALPHABET[randomInt(IV_ALPHABET.length)]).join("");
    const cipher = createCipheriv("aes-256-cbc", barkKey(config.barkEncryptKey), barkIv(iv));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(message), "utf8"), cipher.final()]).toString("base64");
    body = JSON.stringify({ device_key: config.deviceKey, ciphertext, iv });
  }
  return { url: `${config.serverOrigin}/push`, method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body };
}

export function decryptBarkCiphertext(ciphertext: string, iv: string, encryptKey: string): Record<string, unknown> {
  const decipher = createDecipheriv("aes-256-cbc", barkKey(encryptKey), barkIv(iv));
  const bytes = Buffer.from(ciphertext, "base64");
  if (bytes.toString("base64") !== ciphertext) throw new Error("Invalid Bark ciphertext.");
  let message: unknown;
  try { message = JSON.parse(Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8")); }
  catch { throw new Error("Invalid Bark ciphertext."); }
  if (!isRecord(message)) throw new Error("Invalid Bark message.");
  return message;
}

export function interpretBarkResponse({ status, bodyText }: { ok: true; status: number; bodyText: string }): PushChannelTestResponse {
  if (status < 200 || status >= 300) return { ok: false, status, code: "http_error" };
  try {
    const body: unknown = JSON.parse(bodyText);
    if (isRecord(body) && typeof body.code === "number" && body.code !== 200) return { ok: false, status, code: "provider_error" };
  } catch { /* Non-JSON response uses HTTP status. */ }
  return { ok: true, status };
}

export function buildNtfyRequest(config: NtfyPushChannelConfig, payload: NtfyAdapterPayload): PushChannelOutboundRequest {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (config.auth?.type === "bearer") headers.authorization = `Bearer ${config.auth.token}`;
  else if (config.auth?.type === "basic") {
    headers.authorization = `Basic ${Buffer.from(`${config.auth.username}:${config.auth.password}`, "utf8").toString("base64")}`;
  }
  if (Object.values(headers).some((v) => /[^\x20-\x7e]/u.test(v))) throw new Error("ntfy header values must be printable ASCII.");
  const { title, subtitle, body } = pushChannelPreviewText(payload);
  return {
    url: config.serverOrigin, method: "POST", headers,
    body: JSON.stringify({
      topic: config.topic, title, message: subtitle ? `${subtitle}\n${body}` : body,
      priority: payload.urgent ? 4 : 3, tags: payload.contentPreview === "none" ? [] : [payload.urgent ? "warning" : "bell"],
    }),
  };
}

export function signWebhookPayload(signingSecret: string, deliveryId: string, timestampSeconds: number, rawBody: string): string {
  const hmac = createHmac("sha256", signingSecret);
  return `sha256=${hmac.update(`${WEBHOOK_SIGNATURE_VERSION}:${deliveryId}.${timestampSeconds}.`, "utf8").update(rawBody, "utf8").digest("hex")}`;
}

export function verifyWebhookSignature(args: {
  signingSecret: string; deliveryId: string; timestampSeconds: number; rawBody: string;
  signatureHeader: string; nowSeconds?: number; maxSkewSeconds?: number;
}): boolean {
  const { signingSecret, deliveryId, timestampSeconds, rawBody, signatureHeader, nowSeconds, maxSkewSeconds = 300 } = args;
  if (typeof signatureHeader !== "string" || !/^sha256=[0-9a-f]{64}$/u.test(signatureHeader)) return false;
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds < 0) return false;
  if (nowSeconds !== undefined && (!Number.isFinite(nowSeconds) || !Number.isFinite(maxSkewSeconds) ||
      maxSkewSeconds < 0 || Math.abs(nowSeconds - timestampSeconds) > maxSkewSeconds)) return false;
  const expected = signWebhookPayload(signingSecret, deliveryId, timestampSeconds, rawBody);
  return timingSafeEqual(Buffer.from(expected, "ascii"), Buffer.from(signatureHeader, "ascii"));
}

export function buildWebhookBody(payload: WebhookAdapterPayload): string {
  const { contentPreview, hubName, destination, subtitle } = payload;
  const notice = contentPreview === "none"
    ? { title: "Kulo", body: payload.genericBody }
    : compact({
        title: payload.title, body: contentPreview === "full" ? payload.body : payload.genericBody,
        hubName: hubName || undefined, destination, subtitle: contentPreview === "full" && subtitle ? subtitle : undefined,
      });
  return JSON.stringify(WebhookPushPayloadV1Schema.parse({
    version: 1, event: payload.category, eventId: randomUUID(), timestamp: payload.timestamp, contentPreview, ...notice,
  }));
}

export function buildWebhookRequest(
  config: WebhookPushChannelConfig,
  { category, deliveryId, rawBody, timestampSeconds }: { category: ApnsPushCategory; deliveryId: string; rawBody: string; timestampSeconds: number },
): PushChannelOutboundRequest {
  return {
    url: config.url, method: "POST", body: rawBody,
    headers: compact({
      "content-type": "application/json; charset=utf-8",
      "x-kulo-event": category,
      "x-kulo-delivery": deliveryId,
      "x-kulo-timestamp": String(timestampSeconds),
      "x-kulo-signature-256": signWebhookPayload(config.signingSecret, deliveryId, timestampSeconds, rawBody),
      authorization: config.authHeader,
    }),
  };
}
