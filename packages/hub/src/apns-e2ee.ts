import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  APNS_MAX_PAYLOAD_BYTES, MAX_RELAY_INNER_PLAINTEXT_BYTES, PUSH_E2EE_VERSION,
  PushE2eeAadInputSchema, PushE2eeEnvelopeSchema, PushE2eeInnerPayloadSchema, PushRelaySendRequestSchema,
  apnsPayloadByteLength, buildPushE2eeAad, isPushBase64Url,
  type PushE2eeAadInput, type PushE2eeEnvelope, type PushE2eeInnerPayload, type PushRelaySendRequest,
} from "@kulo/protocol";
import { compact, type SafeParseSchema } from "./core/validation.js";

export {
  APNS_MAX_PAYLOAD_BYTES, MAX_RELAY_ENC_CT_B64URL_CHARS, MAX_RELAY_ENC_CT_DECODED_BYTES,
  MAX_RELAY_INNER_PLAINTEXT_BYTES, PUSH_E2EE_VERSION, blindCollapseId, buildPushE2eeAad, randomBlindCollapseId,
  type ApnsCollapseKind, type PushE2eeAadInput, type PushE2eeEnvelope, type PushE2eeInnerPayload,
} from "@kulo/protocol";

const IV_BYTES = 12, TAG_BYTES = 16, ELLIPSIS_B = Buffer.byteLength("…");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type Bytes = string | Uint8Array;
type ErrCode = "InvalidPushKey" | "InvalidPushIv" | "InvalidPushAad" | "InvalidPushEnvelope"
  | "InvalidPushInnerPayload" | "InvalidRelayOuter" | "PushAuthenticationFailed" | "PayloadTooLarge";

export class PushE2eeError extends Error {
  constructor(readonly code: ErrCode) { super(code); this.name = "PushE2eeError"; }
}
function fail(c: ErrCode): never { throw new PushE2eeError(c); }
const parse = <T>(s: SafeParseSchema<T>, v: unknown, c: ErrCode): T => { const r = s.safeParse(v); return r.success ? r.data : fail(c); };
const fixed = (v: Bytes, n: number, c: ErrCode): Buffer =>
  typeof v === "string" && isPushBase64Url(v, n, n) ? Buffer.from(v, "base64url") : v instanceof Uint8Array && v.byteLength === n ? Buffer.from(v) : fail(c);

export const decodePushE2eeKey = (v: Bytes): Buffer => fixed(v, 32, "InvalidPushKey");

const toJson = (v: PushE2eeInnerPayload) => { try { return JSON.stringify(v); } catch { return fail("InvalidPushInnerPayload"); } };
function parseInner(json: string): PushE2eeInnerPayload {
  if (typeof json !== "string") fail("InvalidPushInnerPayload");
  if (Buffer.byteLength(json) > MAX_RELAY_INNER_PLAINTEXT_BYTES) fail("PayloadTooLarge");
  let v: unknown; try { v = JSON.parse(json); } catch { fail("InvalidPushInnerPayload"); }
  return parse(PushE2eeInnerPayloadSchema, v, "InvalidPushInnerPayload");
}

export function encryptPushInnerPayload(
  inner: PushE2eeInnerPayload | string, pushKey: Bytes, aad: PushE2eeAadInput, iv: Bytes = randomBytes(IV_BYTES),
): PushE2eeEnvelope {
  const f = parse(PushE2eeAadInputSchema, aad, "InvalidPushAad"), json = typeof inner === "string" ? inner : toJson(inner);
  parseInner(json);
  if (typeof inner === "string" && /[\uD800-\uDFFF]/u.test(json)) fail("InvalidPushInnerPayload");
  const nonce = fixed(iv, IV_BYTES, "InvalidPushIv");
  const c = createCipheriv("aes-256-gcm", decodePushE2eeKey(pushKey), nonce, { authTagLength: TAG_BYTES });
  c.setAAD(buildPushE2eeAad(f));
  const enc = Buffer.concat([c.update(json, "utf8"), c.final(), c.getAuthTag()]);
  return parse(PushE2eeEnvelopeSchema, {
    v: PUSH_E2EE_VERSION, alg: "A256GCM", kid: f.kid, kv: f.kv, iv: nonce.toString("base64url"), ct: enc.toString("base64url"),
  }, "InvalidPushEnvelope");
}

export function decryptPushInnerJson(envelope: PushE2eeEnvelope, pushKey: Bytes, aad: PushE2eeAadInput): string {
  const enc = parse(PushE2eeEnvelopeSchema, envelope, "InvalidPushEnvelope"), f = parse(PushE2eeAadInputSchema, aad, "InvalidPushAad");
  if (enc.kid !== f.kid || enc.kv !== f.kv) fail("InvalidPushAad");
  const d = createDecipheriv("aes-256-gcm", decodePushE2eeKey(pushKey), Buffer.from(enc.iv, "base64url"), { authTagLength: TAG_BYTES });
  d.setAAD(buildPushE2eeAad(f));
  const sealed = Buffer.from(enc.ct, "base64url");
  d.setAuthTag(sealed.subarray(-TAG_BYTES));
  let bytes: Buffer;
  try { bytes = Buffer.concat([d.update(sealed.subarray(0, -TAG_BYTES)), d.final()]); } catch { fail("PushAuthenticationFailed"); }
  try { return decoder.decode(bytes); } catch { fail("InvalidPushInnerPayload"); }
}

export const decryptPushInnerPayload = (e: PushE2eeEnvelope, k: Bytes, aad: PushE2eeAadInput) => parseInner(decryptPushInnerJson(e, k, aad));

type RelayAlert = Extract<PushRelaySendRequest, { pushType: "e2ee_alert" }>;
export interface RelayOuterOptions extends Partial<PushE2eeAadInput>, Partial<Pick<RelayAlert,
  "locale" | "category" | "badge" | "urgent" | "notificationId" | "collapseIdHash">> {
  pushType: PushRelaySendRequest["pushType"];
}
const outerIds = PushE2eeAadInputSchema.pick({ id: true, cid: true });
const alertFields = PushRelaySendRequestSchema.options[0].pick({ locale: true, category: true, badge: true, urgent: true });
const envHeader = PushE2eeEnvelopeSchema.omit({ ct: true });

export function buildRelayOuterApnsPayload(outer: RelayOuterOptions, envelope?: PushE2eeEnvelope) {
  if ((outer.id !== undefined && outer.notificationId !== undefined && outer.id !== outer.notificationId) ||
      (outer.cid !== undefined && outer.collapseIdHash !== undefined && outer.cid !== outer.collapseIdHash)) fail("InvalidRelayOuter");
  const route = parse(outerIds, { id: outer.id ?? outer.notificationId, cid: outer.cid ?? outer.collapseIdHash }, "InvalidRelayOuter");
  let enc: PushE2eeEnvelope | undefined;
  if (envelope !== undefined) {
    const { ct, ...h } = envelope, ph = parse(envHeader, h, "InvalidPushEnvelope");
    if (typeof ct !== "string" || !isPushBase64Url(ct, TAG_BYTES, Number.MAX_SAFE_INTEGER)) fail("InvalidPushEnvelope");
    enc = { v: PUSH_E2EE_VERSION, alg: ph.alg, kid: ph.kid, kv: ph.kv, iv: ph.iv, ct };
  }
  if (enc && ((outer.kid !== undefined && outer.kid !== enc.kid) || (outer.kv !== undefined && outer.kv !== enc.kv))) fail("InvalidPushAad");
  const kulo = compact({ v: 2 as const, ...route, enc });
  if (outer.pushType === "e2ee_background") return { aps: { "content-available": 1 as const }, kulo };
  if (outer.pushType !== "e2ee_alert") fail("InvalidRelayOuter");
  const { locale, category, badge, urgent } = parse(alertFields, {
    locale: outer.locale ?? "zh", category: outer.category ?? "KULO_HUB_NOTIFICATION", urgent: outer.urgent ?? false, badge: outer.badge,
  }, "InvalidRelayOuter");
  return {
    aps: compact({
      alert: { title: "Kulo", body: locale === "zh" ? "你有一条新通知。" : "You have a new notification." },
      category, badge, sound: "default", "interruption-level": urgent ? "time-sensitive" : "active", "mutable-content": enc ? 1 : 0,
    }),
    kulo,
  };
}

export const estimateRelayApnsBytes = (outer: RelayOuterOptions, env?: PushE2eeEnvelope) => apnsPayloadByteLength(buildRelayOuterApnsPayload(outer, env));

const sizingEnv = (o: RelayOuterOptions, n: number): PushE2eeEnvelope => ({
  v: PUSH_E2EE_VERSION, alg: "A256GCM", kid: o.kid ?? "A".repeat(128), kv: o.kv ?? Number.MAX_SAFE_INTEGER,
  iv: "A".repeat(16), ct: "A".repeat(Math.ceil((n + TAG_BYTES) * 4 / 3)),
});
const escBytes = (s: string) => Buffer.byteLength(JSON.stringify(s)) - 2;

export function fitEncryptedInnerPayload(inner: PushE2eeInnerPayload, outer?: RelayOuterOptions): PushE2eeInnerPayload {
  const sizing = outer && {
    ...outer,
    ...(outer.id === undefined && outer.notificationId === undefined ? { id: "00000000-0000-4000-8000-000000000000" } : {}),
    ...(outer.cid === undefined && outer.collapseIdHash === undefined ? { cid: "blocked.h." + "0".repeat(48) } : {}),
  };
  let budget = MAX_RELAY_INNER_PLAINTEXT_BYTES;
  if (sizing) {
    const empty = sizingEnv(sizing, 0);
    budget = Math.min(budget, Math.floor((APNS_MAX_PAYLOAD_BYTES - (estimateRelayApnsBytes(sizing, empty) - empty.ct.length)) * 3 / 4) - TAG_BYTES);
  }
  const fitted = { ...inner };
  let size = Buffer.byteLength(toJson(fitted));
  if (fitted.kind !== "sync_hint") {
    for (const f of ["b", "st", "t"] as const) {
      if (size <= budget) break;
      const text = fitted[f];
      if (typeof text !== "string") continue;
      const fb = escBytes(text), avail = budget - size + fb;
      if (f === "st" && avail < ELLIPSIS_B) delete fitted.st;
      else if (fb > ELLIPSIS_B) {
        let rem = avail - ELLIPSIS_B, end = 0;
        for (const cp of text) { rem -= escBytes(cp); if (rem < 0) break; end += cp.length; }
        fitted[f] = text.slice(0, end) + "…";
      }
      size = Buffer.byteLength(toJson(fitted));
    }
  }
  if (size > budget || (sizing && estimateRelayApnsBytes(sizing, sizingEnv(sizing, size)) > APNS_MAX_PAYLOAD_BYTES)) fail("PayloadTooLarge");
  parse(PushE2eeInnerPayloadSchema, fitted, "InvalidPushInnerPayload");
  return fitted;
}
