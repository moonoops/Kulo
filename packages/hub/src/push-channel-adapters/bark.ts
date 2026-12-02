import { createCipheriv, createDecipheriv, randomInt } from "node:crypto";
import {
  BarkPushChannelConfigSchema, type ApnsContentPreviewMode, type BarkPushChannelConfig,
  type PushChannelTestResponse,
} from "@kulo/protocol";

export interface PushChannelOutboundRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface BarkAdapterPayload {
  title: string;
  subtitle?: string;
  body: string;
  genericBody?: "You have a new notification." | "你有一条新通知。";
  urgent?: boolean;
  contentPreview?: ApnsContentPreviewMode;
}

export function pushChannelPreviewText({ title, subtitle, body, genericBody, contentPreview = "full" }: BarkAdapterPayload) {
  if (contentPreview === "full") return { title, ...(subtitle?.trim() ? { subtitle } : {}), body };
  const generic = genericBody ?? body;
  return {
    title: contentPreview === "none" ? "Kulo" : title,
    body: generic === "You have a new notification." ? generic : "你有一条新通知。",
  };
}

const ivAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const keySchema = BarkPushChannelConfigSchema.shape.barkEncryptKey.unwrap();

function barkKey(encryptKey: string): Buffer {
  if (!keySchema.safeParse(encryptKey).success) throw new Error("Bark requires a 32-byte UTF-8 encryption key.");
  return Buffer.from(encryptKey, "utf8");
}

function barkIv(iv: string): Buffer {
  if (iv.length !== 16 || /[^\x20-\x7e]/u.test(iv)) throw new Error("Bark requires a 16-byte printable ASCII IV.");
  return Buffer.from(iv, "ascii");
}

export function buildBarkRequest(
  config: BarkPushChannelConfig, payload: BarkAdapterPayload, options: { iv?: string } = {},
): PushChannelOutboundRequest {
  const message = {
    ...pushChannelPreviewText(payload),
    group: "Kulo", sound: "default", level: payload.urgent ? "timeSensitive" : "active",
  };
  let body: string;
  if (config.barkEncryptKey === undefined) {
    body = JSON.stringify({ device_key: config.deviceKey, ...message });
  } else {
    const iv = options.iv ?? Array.from({ length: 16 }, () => ivAlphabet[randomInt(ivAlphabet.length)]).join("");
    const cipher = createCipheriv("aes-256-cbc", barkKey(config.barkEncryptKey), barkIv(iv));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(message), "utf8"), cipher.final()]).toString("base64");
    body = JSON.stringify({ device_key: config.deviceKey, ciphertext, iv });
  }
  return {
    url: `${config.serverOrigin}/push`, method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" }, body,
  };
}

export function decryptBarkCiphertext(ciphertext: string, iv: string, encryptKey: string): Record<string, unknown> {
  const decipher = createDecipheriv("aes-256-cbc", barkKey(encryptKey), barkIv(iv));
  const bytes = Buffer.from(ciphertext, "base64");
  if (bytes.toString("base64") !== ciphertext) throw new Error("Invalid Bark ciphertext.");
  let message: unknown;
  try {
    const plaintext = Buffer.concat([decipher.update(bytes), decipher.final()]);
    message = JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new Error("Invalid Bark ciphertext.");
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid Bark message.");
  return message as Record<string, unknown>;
}

export function interpretBarkResponse({ status, bodyText }: { ok: true; status: number; bodyText: string }): PushChannelTestResponse {
  if (status < 200 || status >= 300) return { ok: false, status, code: "http_error" };
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    // A response without a Bark JSON code uses its HTTP status.
    return { ok: true, status };
  }
  if (body && typeof body === "object" && "code" in body && typeof body.code === "number" && body.code !== 200) {
    return { ok: false, status, code: "provider_error" };
  }
  return { ok: true, status };
}
