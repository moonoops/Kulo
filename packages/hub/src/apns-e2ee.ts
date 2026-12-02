import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  APNS_MAX_PAYLOAD_BYTES, MAX_RELAY_INNER_PLAINTEXT_BYTES, PUSH_E2EE_VERSION,
  PushE2eeAadInputSchema, PushE2eeEnvelopeSchema, PushE2eeInnerPayloadSchema, PushRelaySendRequestSchema,
  apnsPayloadByteLength, buildPushE2eeAad, isPushBase64Url,
  type PushE2eeAadInput, type PushE2eeEnvelope, type PushE2eeInnerPayload, type PushRelaySendRequest,
} from "@kulo/protocol";

export {
  APNS_MAX_PAYLOAD_BYTES, MAX_RELAY_ENC_CT_B64URL_CHARS, MAX_RELAY_ENC_CT_DECODED_BYTES,
  MAX_RELAY_INNER_PLAINTEXT_BYTES, PUSH_E2EE_VERSION, blindCollapseId, buildPushE2eeAad, randomBlindCollapseId,
  type ApnsCollapseKind, type PushE2eeAadInput, type PushE2eeEnvelope, type PushE2eeInnerPayload,
} from "@kulo/protocol";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type Bytes = string | Uint8Array;
type ErrorCode = "InvalidPushKey" | "InvalidPushIv" | "InvalidPushAad" | "InvalidPushEnvelope"
  | "InvalidPushInnerPayload" | "InvalidRelayOuter" | "PushAuthenticationFailed" | "PayloadTooLarge";

export class PushE2eeError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
    this.name = "PushE2eeError";
  }
}

function fixedBytes(value: Bytes, size: number, error: ErrorCode): Buffer {
  if (typeof value === "string" && isPushBase64Url(value, size, size)) return Buffer.from(value, "base64url");
  if (value instanceof Uint8Array && value.byteLength === size) return Buffer.from(value);
  throw new PushE2eeError(error);
}

export function decodePushE2eeKey(value: Bytes): Buffer {
  return fixedBytes(value, 32, "InvalidPushKey");
}

function checkedAad(aad: PushE2eeAadInput): PushE2eeAadInput {
  const result = PushE2eeAadInputSchema.safeParse(aad);
  if (!result.success) throw new PushE2eeError("InvalidPushAad");
  return result.data;
}

function checkedEnvelope(envelope: PushE2eeEnvelope): PushE2eeEnvelope {
  const result = PushE2eeEnvelopeSchema.safeParse(envelope);
  if (!result.success) throw new PushE2eeError("InvalidPushEnvelope");
  return result.data;
}

function serializeInner(inner: PushE2eeInnerPayload): string {
  try { return JSON.stringify(inner); }
  catch { throw new PushE2eeError("InvalidPushInnerPayload"); }
}

function validateInner(value: unknown): asserts value is PushE2eeInnerPayload {
  if (!PushE2eeInnerPayloadSchema.safeParse(value).success) throw new PushE2eeError("InvalidPushInnerPayload");
}

function parseInnerJson(json: string): PushE2eeInnerPayload {
  if (typeof json !== "string") throw new PushE2eeError("InvalidPushInnerPayload");
  if (Buffer.byteLength(json) > MAX_RELAY_INNER_PLAINTEXT_BYTES) throw new PushE2eeError("PayloadTooLarge");
  let value: unknown;
  try { value = JSON.parse(json); }
  catch { throw new PushE2eeError("InvalidPushInnerPayload"); }
  validateInner(value);
  return value;
}

export function encryptPushInnerPayload(
  inner: PushE2eeInnerPayload | string, pushKey: Bytes, aad: PushE2eeAadInput, iv: Bytes = randomBytes(IV_BYTES),
): PushE2eeEnvelope {
  const fields = checkedAad(aad);
  const json = typeof inner === "string" ? inner : serializeInner(inner);
  // Validate the bytes that will actually be encrypted. Schema output would reorder the original keys.
  parseInnerJson(json);
  if (typeof inner === "string" && /[\uD800-\uDFFF]/u.test(json)) throw new PushE2eeError("InvalidPushInnerPayload");
  const nonce = fixedBytes(iv, IV_BYTES, "InvalidPushIv");
  const cipher = createCipheriv("aes-256-gcm", decodePushE2eeKey(pushKey), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(buildPushE2eeAad(fields));
  const encrypted = Buffer.concat([cipher.update(json, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return checkedEnvelope({
    v: PUSH_E2EE_VERSION, alg: "A256GCM", kid: fields.kid, kv: fields.kv,
    iv: nonce.toString("base64url"), ct: encrypted.toString("base64url"),
  });
}

export function decryptPushInnerJson(envelope: PushE2eeEnvelope, pushKey: Bytes, aad: PushE2eeAadInput): string {
  const enc = checkedEnvelope(envelope);
  const fields = checkedAad(aad);
  if (enc.kid !== fields.kid || enc.kv !== fields.kv) throw new PushE2eeError("InvalidPushAad");
  const decipher = createDecipheriv("aes-256-gcm", decodePushE2eeKey(pushKey), Buffer.from(enc.iv, "base64url"), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(buildPushE2eeAad(fields));
  const sealed = Buffer.from(enc.ct, "base64url");
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  let bytes: Buffer;
  try { bytes = Buffer.concat([decipher.update(sealed.subarray(0, -TAG_BYTES)), decipher.final()]); }
  catch { throw new PushE2eeError("PushAuthenticationFailed"); }
  try { return decoder.decode(bytes); }
  catch { throw new PushE2eeError("InvalidPushInnerPayload"); }
}

export function decryptPushInnerPayload(envelope: PushE2eeEnvelope, pushKey: Bytes, aad: PushE2eeAadInput): PushE2eeInnerPayload {
  return parseInnerJson(decryptPushInnerJson(envelope, pushKey, aad));
}

type RelayAlert = Extract<PushRelaySendRequest, { pushType: "e2ee_alert" }>;
export interface RelayOuterOptions extends Partial<PushE2eeAadInput>, Partial<Pick<RelayAlert,
  "locale" | "category" | "badge" | "urgent" | "notificationId" | "collapseIdHash">> {
  pushType: PushRelaySendRequest["pushType"];
}

const outerIds = PushE2eeAadInputSchema.pick({ id: true, cid: true });
const alertFields = PushRelaySendRequestSchema.options[0].pick({ locale: true, category: true, badge: true, urgent: true });
const envelopeHeader = PushE2eeEnvelopeSchema.omit({ ct: true });

// The projection also measures oversize wire fixtures. Decryption enforces the production ciphertext limit.
function envelopeForTemplate(envelope: PushE2eeEnvelope): PushE2eeEnvelope {
  const { ct, ...header } = envelope;
  const parsed = envelopeHeader.safeParse(header);
  if (!parsed.success || typeof ct !== "string" || !isPushBase64Url(ct, TAG_BYTES, Number.MAX_SAFE_INTEGER)) {
    throw new PushE2eeError("InvalidPushEnvelope");
  }
  const { alg, kid, kv, iv } = parsed.data;
  return { v: PUSH_E2EE_VERSION, alg, kid, kv, iv, ct };
}

export function buildRelayOuterApnsPayload(outer: RelayOuterOptions, envelope?: PushE2eeEnvelope) {
  if ((outer.id !== undefined && outer.notificationId !== undefined && outer.id !== outer.notificationId)
    || (outer.cid !== undefined && outer.collapseIdHash !== undefined && outer.cid !== outer.collapseIdHash)) {
    throw new PushE2eeError("InvalidRelayOuter");
  }
  const route = outerIds.safeParse({ id: outer.id ?? outer.notificationId, cid: outer.cid ?? outer.collapseIdHash });
  if (!route.success) throw new PushE2eeError("InvalidRelayOuter");
  const enc = envelope === undefined ? undefined : envelopeForTemplate(envelope);
  if (enc && ((outer.kid !== undefined && outer.kid !== enc.kid) || (outer.kv !== undefined && outer.kv !== enc.kv))) {
    throw new PushE2eeError("InvalidPushAad");
  }
  const kulo = { v: 2 as const, ...route.data, ...(enc && { enc }) };
  if (outer.pushType === "e2ee_background") return { aps: { "content-available": 1 as const }, kulo };
  if (outer.pushType !== "e2ee_alert") throw new PushE2eeError("InvalidRelayOuter");
  const alert = alertFields.safeParse({
    locale: outer.locale ?? "zh", category: outer.category ?? "KULO_HUB_NOTIFICATION",
    urgent: outer.urgent ?? false, badge: outer.badge,
  });
  if (!alert.success) throw new PushE2eeError("InvalidRelayOuter");
  const { locale, category, badge, urgent } = alert.data;
  return {
    aps: {
      alert: { title: "Kulo", body: locale === "zh" ? "你有一条新通知。" : "You have a new notification." },
      category, ...(badge === undefined ? {} : { badge }), sound: "default",
      "interruption-level": urgent ? "time-sensitive" : "active", "mutable-content": enc ? 1 : 0,
    },
    kulo,
  };
}

export function estimateRelayApnsBytes(outer: RelayOuterOptions, envelope?: PushE2eeEnvelope): number {
  return apnsPayloadByteLength(buildRelayOuterApnsPayload(outer, envelope));
}

function sizingEnvelope(outer: RelayOuterOptions, plaintextBytes: number): PushE2eeEnvelope {
  // Base64URL symbols are one unescaped JSON byte each. Missing key metadata uses the largest legal size.
  return {
    v: PUSH_E2EE_VERSION, alg: "A256GCM", kid: outer.kid ?? "A".repeat(128), kv: outer.kv ?? Number.MAX_SAFE_INTEGER,
    iv: "A".repeat(16), ct: "A".repeat(Math.ceil((plaintextBytes + TAG_BYTES) * 4 / 3)),
  };
}

function innerBudget(outer: RelayOuterOptions): number {
  const empty = sizingEnvelope(outer, 0);
  const fixedBytes = estimateRelayApnsBytes(outer, empty) - empty.ct.length;
  const encryptedBytes = Math.floor((APNS_MAX_PAYLOAD_BYTES - fixedBytes) * 3 / 4);
  return Math.min(MAX_RELAY_INNER_PLAINTEXT_BYTES, encryptedBytes - TAG_BYTES);
}

function escapedBytes(text: string): number { return Buffer.byteLength(JSON.stringify(text)) - 2; }

function shortened(text: string, available: number): string {
  let remaining = available - Buffer.byteLength("…");
  let end = 0;
  for (const point of text) {
    remaining -= escapedBytes(point);
    if (remaining < 0) break;
    end += point.length;
  }
  return text.slice(0, end) + "…";
}

export function fitEncryptedInnerPayload(inner: PushE2eeInnerPayload, outer?: RelayOuterOptions): PushE2eeInnerPayload {
  const sizing = outer && { ...outer };
  // IDs can be assigned after fitting. Reserve their longest legal wire widths until then.
  if (sizing && sizing.id === undefined && sizing.notificationId === undefined) sizing.id = "00000000-0000-4000-8000-000000000000";
  if (sizing && sizing.cid === undefined && sizing.collapseIdHash === undefined) sizing.cid = "blocked.h." + "0".repeat(48);
  const budget = sizing ? innerBudget(sizing) : MAX_RELAY_INNER_PLAINTEXT_BYTES;
  const fitted = { ...inner };
  let size = Buffer.byteLength(serializeInner(fitted));
  if (fitted.kind !== "sync_hint") {
    for (const field of ["b", "st", "t"] as const) {
      if (size <= budget) break;
      const text = fitted[field];
      if (typeof text !== "string") continue;
      const fieldBytes = escapedBytes(text);
      const available = budget - size + fieldBytes;
      if (field === "st" && available < Buffer.byteLength("…")) delete fitted.st;
      else if (fieldBytes > Buffer.byteLength("…")) fitted[field] = shortened(text, available);
      size = Buffer.byteLength(serializeInner(fitted));
    }
  }
  if (size > budget || (sizing && estimateRelayApnsBytes(sizing, sizingEnvelope(sizing, size)) > APNS_MAX_PAYLOAD_BYTES)) {
    throw new PushE2eeError("PayloadTooLarge");
  }
  validateInner(fitted);
  return fitted;
}
