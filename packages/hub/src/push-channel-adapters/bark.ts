import { createCipheriv, createDecipheriv, createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BarkPushChannelConfigSchema, WebhookPushPayloadV1Schema,
  type ApnsContentPreviewMode, type ApnsPushCategory, type ApnsPushDestination,
  type BarkPushChannelConfig, type NtfyPushChannelConfig, type PushChannelTestResponse, type WebhookPushChannelConfig,
} from "@kulo/protocol";
import { compact, isRecord } from "../core/validation.js";
import type { PushOutboundHttpRequest } from "../push-outbound-guard.js";

export type { PushOutboundHttpRequest as PushChannelOutboundRequest } from "../push-outbound-guard.js";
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

const JSON_CT = "application/json; charset=utf-8";
const IV_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BARK_KEY = BarkPushChannelConfigSchema.shape.barkEncryptKey.unwrap();

export function pushChannelPreviewText({ title, subtitle, body, genericBody, contentPreview = "full" }: BarkAdapterPayload) {
  if (contentPreview === "full") return compact({ title, subtitle: subtitle?.trim() ? subtitle : undefined, body });
  return { title: contentPreview === "none" ? "Kulo" : title, body: (genericBody ?? body) === "You have a new notification." ? "You have a new notification." : "你有一条新通知。" };
}

function barkKey(k: string) {
  if (!BARK_KEY.safeParse(k).success) throw new Error("Bark requires a 32-byte UTF-8 encryption key.");
  return Buffer.from(k, "utf8");
}
function barkIv(iv: string) {
  if (iv.length !== 16 || /[^\x20-\x7e]/u.test(iv)) throw new Error("Bark requires a 16-byte printable ASCII IV.");
  return Buffer.from(iv, "ascii");
}

export function buildBarkRequest(cfg: BarkPushChannelConfig, p: BarkAdapterPayload, opts: { iv?: string } = {}): PushOutboundHttpRequest {
  const msg = { ...pushChannelPreviewText(p), group: "Kulo", sound: "default", level: p.urgent ? "timeSensitive" : "active" };
  let body: string;
  if (cfg.barkEncryptKey === undefined) body = JSON.stringify({ device_key: cfg.deviceKey, ...msg });
  else {
    const iv = opts.iv ?? Array.from({ length: 16 }, () => IV_CHARS[randomInt(IV_CHARS.length)]).join("");
    const c = createCipheriv("aes-256-cbc", barkKey(cfg.barkEncryptKey), barkIv(iv));
    body = JSON.stringify({ device_key: cfg.deviceKey, ciphertext: Buffer.concat([c.update(JSON.stringify(msg), "utf8"), c.final()]).toString("base64"), iv });
  }
  return { url: `${cfg.serverOrigin}/push`, method: "POST", headers: { "content-type": JSON_CT }, body };
}

export function decryptBarkCiphertext(ct: string, iv: string, key: string): Record<string, unknown> {
  const d = createDecipheriv("aes-256-cbc", barkKey(key), barkIv(iv)), bytes = Buffer.from(ct, "base64");
  if (bytes.toString("base64") !== ct) throw new Error("Invalid Bark ciphertext.");
  let msg: unknown;
  try { msg = JSON.parse(Buffer.concat([d.update(bytes), d.final()]).toString("utf8")); } catch { throw new Error("Invalid Bark ciphertext."); }
  if (!isRecord(msg)) throw new Error("Invalid Bark message.");
  return msg;
}

export function interpretBarkResponse({ status, bodyText }: { ok: true; status: number; bodyText: string }): PushChannelTestResponse {
  if (status < 200 || status >= 300) return { ok: false, status, code: "http_error" };
  try {
    const b: unknown = JSON.parse(bodyText);
    if (isRecord(b) && typeof b.code === "number" && b.code !== 200) return { ok: false, status, code: "provider_error" };
  } catch { /* Non-JSON response uses HTTP status. */ }
  return { ok: true, status };
}

export function buildNtfyRequest(cfg: NtfyPushChannelConfig, p: NtfyAdapterPayload): PushOutboundHttpRequest {
  const headers: Record<string, string> = { "content-type": JSON_CT };
  if (cfg.auth?.type === "bearer") headers.authorization = `Bearer ${cfg.auth.token}`;
  else if (cfg.auth?.type === "basic") headers.authorization = `Basic ${Buffer.from(`${cfg.auth.username}:${cfg.auth.password}`, "utf8").toString("base64")}`;
  if (Object.values(headers).some((v) => /[^\x20-\x7e]/u.test(v))) throw new Error("ntfy header values must be printable ASCII.");
  const { title, subtitle, body } = pushChannelPreviewText(p);
  return {
    url: cfg.serverOrigin, method: "POST", headers,
    body: JSON.stringify({
      topic: cfg.topic, title, message: subtitle ? `${subtitle}\n${body}` : body,
      priority: p.urgent ? 4 : 3, tags: p.contentPreview === "none" ? [] : [p.urgent ? "warning" : "bell"],
    }),
  };
}

export const signWebhookPayload = (secret: string, deliveryId: string, ts: number, rawBody: string) =>
  `sha256=${createHmac("sha256", secret).update(`${WEBHOOK_SIGNATURE_VERSION}:${deliveryId}.${ts}.`, "utf8").update(rawBody, "utf8").digest("hex")}`;

export function verifyWebhookSignature(args: {
  signingSecret: string; deliveryId: string; timestampSeconds: number; rawBody: string;
  signatureHeader: string; nowSeconds?: number; maxSkewSeconds?: number;
}): boolean {
  const { signingSecret, deliveryId, timestampSeconds: ts, rawBody, signatureHeader: sig, nowSeconds, maxSkewSeconds: skew = 300 } = args;
  if (typeof sig !== "string" || !/^sha256=[0-9a-f]{64}$/u.test(sig) || !Number.isSafeInteger(ts) || ts < 0) return false;
  if (nowSeconds !== undefined && (!Number.isFinite(nowSeconds) || !Number.isFinite(skew) || skew < 0 || Math.abs(nowSeconds - ts) > skew)) return false;
  return timingSafeEqual(Buffer.from(signWebhookPayload(signingSecret, deliveryId, ts, rawBody), "ascii"), Buffer.from(sig, "ascii"));
}

export function buildWebhookBody(p: WebhookAdapterPayload): string {
  const cp = p.contentPreview;
  const notice = cp === "none" ? { title: "Kulo", body: p.genericBody } : compact({
    title: p.title, body: cp === "full" ? p.body : p.genericBody, hubName: p.hubName || undefined,
    destination: p.destination, subtitle: cp === "full" && p.subtitle ? p.subtitle : undefined,
  });
  return JSON.stringify(WebhookPushPayloadV1Schema.parse({ version: 1, event: p.category, eventId: randomUUID(), timestamp: p.timestamp, contentPreview: cp, ...notice }));
}

export const buildWebhookRequest = (
  cfg: WebhookPushChannelConfig,
  { category, deliveryId, rawBody, timestampSeconds }: { category: ApnsPushCategory; deliveryId: string; rawBody: string; timestampSeconds: number },
): PushOutboundHttpRequest => ({
  url: cfg.url, method: "POST", body: rawBody,
  headers: compact({
    "content-type": JSON_CT, "x-kulo-event": category, "x-kulo-delivery": deliveryId, "x-kulo-timestamp": String(timestampSeconds),
    "x-kulo-signature-256": signWebhookPayload(cfg.signingSecret, deliveryId, timestampSeconds, rawBody), authorization: cfg.authHeader,
  }),
});
