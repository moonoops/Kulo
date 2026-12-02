import { z } from "zod";
import {
  ApnsCollapseKindSchema, ApnsEnvironmentSchema, ApnsNotificationCategorySchema, ApnsPlatformSchema,
  ApnsPushCategorySchema, ApnsPushDestinationSchema, ApnsRouteIdSchema, PushE2eeKeyIdSchema,
  PushRelayGrantSchema, PushRelayTokenSchema, apnsBundleForPlatform, apnsPayloadByteLength,
  isPushBase64Url, type ApnsCollapseKind,
} from "./apns.js";

export { apnsPayloadByteLength, fitsApnsPayloadBudget } from "./apns.js";
// The design reserves this setting but does not assign a deployment hostname.
export const KULO_OFFICIAL_PUSH_RELAY_ORIGIN = "https://push-relay.invalid" as const;
export const PUSH_E2EE_VERSION = 1 as const;
export const MAX_RELAY_ENC_CT_DECODED_BYTES = 2700;
export const MAX_RELAY_ENC_CT_B64URL_CHARS = 3600;
export const MAX_RELAY_INNER_PLAINTEXT_BYTES = 2684; // The remaining 16 bytes hold the GCM tag.
export const PUSH_RELAY_TOKEN_VALIDITY_DAYS = 90;
export const PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS = 14;

const utf8 = new TextEncoder();
const uint = z.int().nonnegative();
const keyVersion = z.int().positive();
const base64Url = (min: number, max: number) => z.string()
  .refine(value => isPushBase64Url(value, min, max), "Invalid Base64URL encoding or decoded length");

export const PushRelayCollapseIdSchema = z.string().regex(/^(?:hub|blocked)\.h\.[0-9a-f]{48}$/);
export const PushE2eeAadInputSchema = z.strictObject({
  kid: PushE2eeKeyIdSchema, kv: keyVersion, id: z.uuidv4(), cid: PushRelayCollapseIdSchema,
});
export type PushE2eeAadInput = z.infer<typeof PushE2eeAadInputSchema>;
/** Preserve the exact wire spelling, including the case of the notification UUID. */
export function buildPushE2eeAad(input: PushE2eeAadInput): Uint8Array<ArrayBuffer> {
  const { kid, kv, id, cid } = PushE2eeAadInputSchema.parse(input);
  return utf8.encode(["kulo.push.e2ee.v1", kid, String(kv), id, cid].join("\0"));
}

function collapseIdFromBytes(kind: ApnsCollapseKind, bytes: Uint8Array): string {
  return kind + ".h." + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function blindCollapseId(kind: ApnsCollapseKind, rawId: string, pushKey: Uint8Array): Promise<string> {
  if (pushKey.byteLength !== 32) throw new RangeError("Expected a 32-byte push key");
  const ikm = await crypto.subtle.importKey("raw", Uint8Array.from(pushKey), "HKDF", false, ["deriveKey"]);
  const hmac = await crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: utf8.encode("kulo.push.id.v1"), info: utf8.encode("collapse"),
  }, ikm, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", hmac, utf8.encode(kind + "\0" + rawId));
  return collapseIdFromBytes(kind, new Uint8Array(digest, 0, 24));
}

/** A locked device has no push key from which to derive a stable collapse identifier. */
export function randomBlindCollapseId(kind: ApnsCollapseKind): string {
  return collapseIdFromBytes(kind, crypto.getRandomValues(new Uint8Array(24)));
}

export const PushE2eeInnerPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: ApnsPushCategorySchema, hubId: ApnsRouteIdSchema,
    t: z.string(), st: z.string().optional(), b: z.string(),
    dst: ApnsPushDestinationSchema.optional(), th: z.string().optional(),
  }).refine(data => !data.dst || data.dst.hubId === data.hubId, { path: ["dst", "hubId"], error: "Hub mismatch" }),
  z.strictObject({
    kind: z.literal("sync_hint"), badge: uint.optional(),
    clearedTopicId: ApnsRouteIdSchema.optional(), renewRelayToken: z.literal(true).optional(),
  }),
]).refine(data => apnsPayloadByteLength(data) <= MAX_RELAY_INNER_PLAINTEXT_BYTES, "Inner payload exceeds 2684 UTF-8 bytes");
export type PushE2eeInnerPayload = z.infer<typeof PushE2eeInnerPayloadSchema>;

export const PushE2eeEnvelopeSchema = z.strictObject({
  v: z.literal(PUSH_E2EE_VERSION).optional(),
  alg: z.literal("A256GCM"), kid: PushE2eeKeyIdSchema, kv: keyVersion,
  iv: base64Url(12, 12),
  ct: z.string().max(MAX_RELAY_ENC_CT_B64URL_CHARS).refine(
    value => isPushBase64Url(value, 16, MAX_RELAY_ENC_CT_DECODED_BYTES), "Invalid ciphertext and tag",
  ),
});
export type PushE2eeEnvelope = z.infer<typeof PushE2eeEnvelopeSchema>;

const sendFields = {
  relayToken: PushRelayTokenSchema,
  collapseIdHash: PushRelayCollapseIdSchema,
  expiration: uint.optional(), // Unix seconds, as in the APNs header.
  notificationId: z.uuidv4(),
  enc: PushE2eeEnvelopeSchema.optional(),
};
export const PushRelaySendRequestSchema = z.discriminatedUnion("pushType", [
  z.strictObject({
    ...sendFields, pushType: z.literal("e2ee_alert"), locale: z.enum(["zh", "en"]), urgent: z.boolean(),
    badge: uint.max(99).optional(), category: ApnsNotificationCategorySchema,
  }),
  z.strictObject({ ...sendFields, pushType: z.literal("e2ee_background") }),
]);
export type PushRelaySendRequest = z.infer<typeof PushRelaySendRequestSchema>;
export const PushRelaySendResponseSchema = z.strictObject({
  ok: z.boolean(), status: z.int().min(100).max(599),
  reason: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,127}$/).optional(),
  apnsId: z.guid().optional(), timestamp: uint.optional(), retryAfterMs: uint.optional(),
}).refine(data => data.ok === (data.status === 200), { path: ["ok"], error: "Inconsistent APNs status" });
export type PushRelaySendResponse = z.infer<typeof PushRelaySendResponseSchema>;

export const PushRelayConfigSchema = z.strictObject({ version: z.literal(1), enabled: z.boolean(), updatedAt: uint.optional() });
export type PushRelayConfig = z.infer<typeof PushRelayConfigSchema>;
export const DEFAULT_PUSH_RELAY_CONFIG = Object.freeze({ version: 1, enabled: false } as const satisfies PushRelayConfig);

const signedFields = {
  challenge: base64Url(16, 128), kind: z.literal("device"),
  env: ApnsEnvironmentSchema, platform: ApnsPlatformSchema,
  bundleId: z.enum(["io.kulo.app", "io.kulo.app.watchkitapp"]),
  apnsToken: z.string().regex(/^(?:[a-f0-9]{2}){32,128}$/),
};
function matchesPlatform(data: { bundleId: string; platform: "ios" | "watchos" }): boolean {
  return data.bundleId === apnsBundleForPlatform("io.kulo.app", data.platform);
}
const bundleMismatch = { path: ["bundleId"], error: "Bundle does not match platform" };
export const PushRelayClientDataSchema = z.strictObject(signedFields).refine(matchesPlatform, bundleMismatch);
export type PushRelayClientData = z.infer<typeof PushRelayClientDataSchema>;
/** The SHA-256 input for both attestKey and generateAssertion, after request validation. */
export function buildPushRelayClientData(data: PushRelayClientData): Uint8Array<ArrayBuffer> {
  const { challenge, kind, env, platform, bundleId, apnsToken } = data;
  return utf8.encode(["kulo.app-attest.v1", challenge, kind, env, platform, bundleId, apnsToken].join("\0"));
}

// DeviceCheck returns the SHA-256 key identifier in standard padded Base64.
const proofFields = { ...signedFields, keyId: z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/) };
export const PushRelayAttestRequestSchema = z.strictObject({ ...proofFields, attestationObject: base64Url(1, 65536) })
  .refine(matchesPlatform, bundleMismatch);
export const PushRelayAssertRequestSchema = z.strictObject({ ...proofFields, assertion: base64Url(1, 65536) })
  .refine(matchesPlatform, bundleMismatch);
export const PushRelayAttestResponseSchema = PushRelayGrantSchema;
export const PushRelayAssertResponseSchema = PushRelayGrantSchema;
export const PushRelayRevokeRequestSchema = z.strictObject({ relayToken: PushRelayTokenSchema });
export const PushRelayRevokeResponseSchema = z.strictObject({ ok: z.literal(true) });
export const PushRelayErrorResponseSchema = z.strictObject({
  ok: z.literal(false), code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), retryAfterMs: uint.optional(),
});
export type PushRelayAttestRequest = z.infer<typeof PushRelayAttestRequestSchema>;
export type PushRelayAssertRequest = z.infer<typeof PushRelayAssertRequestSchema>;
export type PushRelayAttestResponse = z.infer<typeof PushRelayAttestResponseSchema>;
export type PushRelayAssertResponse = z.infer<typeof PushRelayAssertResponseSchema>;
export type PushRelayRevokeRequest = z.infer<typeof PushRelayRevokeRequestSchema>;
export type PushRelayRevokeResponse = z.infer<typeof PushRelayRevokeResponseSchema>;
export type PushRelayErrorResponse = z.infer<typeof PushRelayErrorResponseSchema>;

// Over-budget vectors must remain loadable by a verifier before it applies the production schemas.
const fixtureAps = z.union([
  z.strictObject({ "content-available": z.literal(1) }),
  z.strictObject({
    alert: z.strictObject({ title: z.literal("Kulo"), body: z.enum(["你有一条新通知。", "You have a new notification."]) }),
    category: ApnsNotificationCategorySchema, "mutable-content": z.literal(1),
    badge: uint.max(99), sound: z.literal("default"), "interruption-level": z.enum(["active", "time-sensitive"]),
  }),
]);
export const PushE2eeVectorsSchema = z.strictObject({
  version: z.literal(1), pushKeyB64Url: base64Url(32, 32),
  collapseCases: z.array(z.strictObject({ kind: ApnsCollapseKindSchema, rawId: z.string(), expected: PushRelayCollapseIdSchema })).min(1),
  cases: z.array(z.strictObject({
    name: z.string().min(1), aad: PushE2eeAadInputSchema, aadHex: z.string().regex(/^(?:[0-9a-f]{2})+$/),
    innerJson: z.string(), tagHex: z.string().regex(/^[0-9a-f]{32}$/),
    apns: z.strictObject({ aps: fixtureAps, kulo: z.strictObject({
      v: z.literal(2), id: z.uuidv4(), cid: PushRelayCollapseIdSchema,
      enc: PushE2eeEnvelopeSchema.extend({ ct: base64Url(16, MAX_RELAY_ENC_CT_DECODED_BYTES + 1) }),
    }) }),
    innerBytes: uint, ctBytes: uint, ctChars: uint, apnsBytes: uint,
    fitsInner: z.boolean(), fitsEnvelope: z.boolean(), fitsApns: z.boolean(),
  })).min(1),
  aadTamperCases: z.array(z.strictObject({ caseName: z.string().min(1), aad: PushE2eeAadInputSchema })).min(1),
});
export type PushE2eeVectors = z.infer<typeof PushE2eeVectorsSchema>;
