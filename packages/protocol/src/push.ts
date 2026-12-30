import { z } from "zod";
import { count as uint, nonempty, sha256Bytes, timestampMs } from "./zod-common.js";

// --- Capabilities & Constants ---

export const APNS_PUSH_CAPABILITY = "push-v1" as const;
export const CLIENT_PRESENCE_CAPABILITY = "presence-v1" as const;
export const APPLE_HEALTH_CAPABILITY = "apple-health-v1" as const;
export const PUSH_RELAY_CAPABILITY = "push-relay-v1" as const;
export const CLOUD_P2P_CAPABILITY = "cloud-p2p-v1" as const;
export const TARGETED_RETRY_CAPABILITY = "targeted-retry-v1" as const;
export const MOBILE_HUB_CAPABILITIES = [APNS_PUSH_CAPABILITY, CLIENT_PRESENCE_CAPABILITY, APPLE_HEALTH_CAPABILITY, PUSH_RELAY_CAPABILITY, CLOUD_P2P_CAPABILITY, TARGETED_RETRY_CAPABILITY] as const;
export type MobileHubCapability = (typeof MOBILE_HUB_CAPABILITIES)[number];

export const APNS_COLLAPSE_ID_MAX_BYTES = 64, APNS_MAX_PAYLOAD_BYTES = 4096;
export const KULO_OFFICIAL_PUSH_RELAY_ORIGIN = "https://push-relay.kulo.dev" as const;
export const PUSH_E2EE_VERSION = 1 as const;
export const MAX_RELAY_ENC_CT_DECODED_BYTES = 2700, MAX_RELAY_ENC_CT_B64URL_CHARS = 3600, MAX_RELAY_INNER_PLAINTEXT_BYTES = 2684;
export const PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS = 14;

export const ApnsEnvironmentSchema = z.enum(["sandbox", "production"]);
export type ApnsEnvironment = z.infer<typeof ApnsEnvironmentSchema>;
export const ApnsPlatformSchema = z.enum(["ios", "watchos"]);
export type ApnsPlatform = z.infer<typeof ApnsPlatformSchema>;
export const apnsBundleForPlatform = (baseBundleId: string, platform: ApnsPlatform) => platform === "watchos" ? `${baseBundleId}.watchkitapp` : baseBundleId;
export const ApnsContentPreviewModeSchema = z.enum(["none", "title", "full"]);
export type ApnsContentPreviewMode = z.infer<typeof ApnsContentPreviewModeSchema>;
export const ApnsPushCategorySchema = z.enum(["reply_completed", "attention_required", "run_failed", "assistant_alert", "ticket_attention", "ticket_failed", "proactive_topic"]);
export type ApnsPushCategory = z.infer<typeof ApnsPushCategorySchema>;
export const ApnsNotificationCategorySchema = z.enum(["KULO_HUB_NOTIFICATION", "KULO_TICKET_ATTENTION", "KULO_PROACTIVE_PUSH"]);
export const ApnsCollapseKindSchema = z.enum(["hub", "blocked"]);
export type ApnsCollapseKind = z.infer<typeof ApnsCollapseKindSchema>;

const utf8 = new TextEncoder(), keyVersion = z.int().positive(), hexToken = z.string().regex(/^(?:[a-f0-9]{2})+$/);
const routeId = z.string().regex(/^[^\x00-\x20\x7f/\\]+$/u);
export { routeId as ApnsRouteIdSchema };
const bytesToHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const sha256Hex = (input: string): string => bytesToHex(sha256Bytes(input));

const fitsCollapseHeader = (v: string) => v.length <= APNS_COLLAPSE_ID_MAX_BYTES && !/[\x00-\x1f\x7f]/.test(v) && utf8.encode(v).byteLength <= APNS_COLLAPSE_ID_MAX_BYTES;
export function notificationCollapseId(kind: ApnsCollapseKind, id: string): string {
  const raw = `${kind}.${id}`;
  return id.length > 0 && fitsCollapseHeader(raw) ? raw : `${kind}.h.${sha256Hex(raw).slice(0, 48)}`;
}

const collapseId = z.string().regex(/^(?:hub|blocked)\.[\s\S]/).refine(fitsCollapseHeader);
export const ApnsCollapseIdVectorsSchema = z.strictObject({
  version: z.literal(1),
  cases: z.array(z.strictObject({ kind: ApnsCollapseKindSchema, id: z.string(), expected: collapseId })),
});
export const ApnsPushDestinationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("topic"), hubId: routeId, topicId: routeId }),
  z.strictObject({ kind: z.literal("task"), hubId: routeId, ticketId: routeId }),
]);
export type ApnsPushDestination = z.infer<typeof ApnsPushDestinationSchema>;

/** RFC 4648 unpadded encoding, including zero unused bits in the last sextet. */
export function isPushBase64Url(value: string, minBytes: number, maxBytes: number): boolean {
  const byteLength = Math.floor(value.length * 3 / 4);
  if (byteLength < minBytes || byteLength > maxBytes || /[^A-Za-z0-9_-]/.test(value)) return false;
  const rem = value.length % 4;
  return rem === 0 || (rem === 2 && /[AQgw]$/.test(value)) || (rem === 3 && /[AEIMQUYcgkosw048]$/.test(value));
}

const base64Url = (min: number, max: number) => z.string().refine((v) => isPushBase64Url(v, min, max), "Invalid Base64URL encoding or decoded length");
export const PushRelayOriginSchema = z.string().refine((v) => URL.canParse(v) && new URL(v).protocol === "https:" && new URL(v).origin === v && new URL(v).port !== "0", "Expected a canonical HTTPS origin");
export const PushRelayTokenSchema = z.string().refine((v) => {
  if (v.length > 5 + 64 + 1 + Math.ceil(4096 * 4 / 3)) return false;
  const m = /^kpr1\.[A-Za-z0-9_-]{1,64}\.([A-Za-z0-9_-]+)$/.exec(v);
  return !!m && isPushBase64Url(m[1]!, 29, 4096);
}, "Invalid sealed relay token");

export const PushRelayGrantSchema = z.strictObject({ relayToken: PushRelayTokenSchema, expiresAt: uint, grantGeneration: keyVersion });
export const MobilePushRelayRegistrationSchema = PushRelayGrantSchema.extend({ origin: PushRelayOriginSchema });
export type MobilePushRelayRegistration = z.infer<typeof MobilePushRelayRegistrationSchema>;
export const PushE2eeKeyIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const MobilePushE2eeRegistrationSchema = z.strictObject({
  v: z.literal(1).optional(), alg: z.literal("A256GCM").optional(), kid: PushE2eeKeyIdSchema, keyVersion,
  pushKeyB64Url: z.string().refine((v) => isPushBase64Url(v, 32, 32), "Expected a 32-byte push key"),
});
export type MobilePushE2eeRegistration = z.infer<typeof MobilePushE2eeRegistrationSchema>;
export const MobilePushRelayPolicySchema = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(false), origin: PushRelayOriginSchema.optional() }),
  z.strictObject({ enabled: z.literal(true), origin: PushRelayOriginSchema }),
]);
export type MobilePushRelayPolicy = z.infer<typeof MobilePushRelayPolicySchema>;
export const MobilePushActiveRouteSchema = z.enum(["direct", "pushRelay", "none"]);
export type MobilePushActiveRoute = z.infer<typeof MobilePushActiveRouteSchema>;
export const MobilePushE2eeStatusSchema = z.enum(["ready", "missing", "locked"]);
export type MobilePushE2eeStatus = z.infer<typeof MobilePushE2eeStatusSchema>;

const negotiatedStatusFields = {
  directReady: z.boolean().optional(), activeRoute: MobilePushActiveRouteSchema.optional(),
  e2eeStatus: MobilePushE2eeStatusSchema.optional(), relayPolicy: MobilePushRelayPolicySchema.optional(),
  e2ee: MobilePushE2eeRegistrationSchema.pick({ kid: true, keyVersion: true }).partial({ keyVersion: true }).optional(),
};
const mobilePushRegisterV1 = z.strictObject({
  apnsToken: hexToken.min(64).max(256), environment: ApnsEnvironmentSchema, bundleId: nonempty,
  platform: ApnsPlatformSchema.optional(), companionDeviceId: routeId.optional(), tokenGeneration: uint.optional(),
  supportsLiveActivities: z.boolean().optional(), pushToStartToken: hexToken.nullable().optional(),
  locale: z.enum(["zh", "en"]).optional(), mutedCategories: z.array(ApnsPushCategorySchema).optional(),
  appVersion: z.string().optional(), osVersion: z.string().optional(), deviceModel: z.string().optional(),
});
const relayRegistrationFields = { pushRelay: MobilePushRelayRegistrationSchema.optional(), e2ee: MobilePushE2eeRegistrationSchema.optional(), resetE2ee: z.boolean().optional() };
export const MobilePushRegisterRequestSchema = mobilePushRegisterV1.extend(relayRegistrationFields);
export type MobilePushRegisterRequest = z.infer<typeof MobilePushRegisterRequestSchema>;

const watchRegistrationV1 = mobilePushRegisterV1.omit({ apnsToken: true }).extend({ token: mobilePushRegisterV1.shape.apnsToken });
const normalizeWatchToken = <T extends { token: string }>({ token, ...reg }: T) => ({ ...reg, apnsToken: token });
export const MobilePushRegisterWireRequestSchema = z.union([mobilePushRegisterV1, watchRegistrationV1.transform(normalizeWatchToken)]);
export const MobilePushRegisterV2WireRequestSchema = z.union([MobilePushRegisterRequestSchema, watchRegistrationV1.extend(relayRegistrationFields).transform(normalizeWatchToken)]);

export const MobilePushRegisterResponseSchema = z.strictObject({
  registered: z.literal(true), deviceId: nonempty, environment: ApnsEnvironmentSchema,
  apnsConfigured: z.boolean(), apnsReady: z.boolean(), bundleIdMatches: z.boolean(),
  liveActivitySupported: z.boolean(), tokenGeneration: uint.optional(), updatedAt: uint, ...negotiatedStatusFields,
});
export type MobilePushRegisterResponse = z.infer<typeof MobilePushRegisterResponseSchema>;

const deliveryStatusFields = { lastSuccessAt: uint.optional(), lastErrorCode: z.string().optional(), lastErrorAt: uint.optional() };
export const MobilePushStatusViewSchema = z.strictObject({
  apnsConfigured: z.boolean(), apnsReady: z.boolean(), sandboxReady: z.boolean().optional(),
  productionReady: z.boolean().optional(), deviceRegistered: z.boolean(), environment: ApnsEnvironmentSchema.optional(),
  bundleIdMatches: z.boolean().optional(), supportsLiveActivities: z.boolean().optional(),
  hasPushToStartToken: z.boolean(), activeLiveActivityCount: uint,
  contentPreview: ApnsContentPreviewModeSchema.optional(), ...deliveryStatusFields, ...negotiatedStatusFields,
});
export type MobilePushStatusView = z.infer<typeof MobilePushStatusViewSchema>;
export const MobileLiveActivityRegisterRequestSchema = z.strictObject({
  ticketId: routeId, activityId: nonempty, pushToken: hexToken, environment: ApnsEnvironmentSchema, tokenGeneration: uint.optional(),
});
export type MobileLiveActivityRegisterRequest = z.infer<typeof MobileLiveActivityRegisterRequestSchema>;

export const ApnsRegisteredDeviceSummarySchema = z.strictObject({
  deviceId: nonempty, deviceName: z.string(), environment: ApnsEnvironmentSchema, bundleId: nonempty,
  tokenPrefix: z.string().regex(/^[a-f0-9]{8}…$/), online: z.boolean(), foreground: z.boolean(),
  hasPushToStartToken: z.boolean(), activeLiveActivityCount: uint, updatedAt: uint, ...deliveryStatusFields,
  platform: ApnsPlatformSchema.optional(), route: z.enum(["pushRelay", "pending", "unavailable"]).optional(),
  relayExpiresAt: uint.optional(), e2eeKeyId: PushE2eeKeyIdSchema.optional(), e2eeStatus: MobilePushE2eeStatusSchema.optional(),
});
export type ApnsRegisteredDeviceSummary = z.infer<typeof ApnsRegisteredDeviceSummarySchema>;
export const ApnsPushConfigViewSchema = z.strictObject({
  canManageApnsCredentials: z.boolean(), contentPreview: ApnsContentPreviewModeSchema, vaultAvailable: z.boolean(),
  vaultError: z.string().optional(), updatedAt: uint.optional(),
  registeredDevices: z.array(ApnsRegisteredDeviceSummarySchema), pushRelayEnabled: z.boolean(), relayPolicy: MobilePushRelayPolicySchema,
});
export type ApnsPushConfigView = z.infer<typeof ApnsPushConfigViewSchema>;
export const ApnsPushConfigUpdateRequestSchema = z.strictObject({ pushRelayEnabled: z.boolean().optional(), contentPreview: ApnsContentPreviewModeSchema.optional() });
export type ApnsPushConfigUpdateRequest = z.infer<typeof ApnsPushConfigUpdateRequestSchema>;
export const ApnsPushConfigV2UpdateRequestSchema = ApnsPushConfigUpdateRequestSchema;
export type ApnsPushConfigV2UpdateRequest = ApnsPushConfigUpdateRequest;
export const ApnsTestPushRequestSchema = z.strictObject({ deviceId: nonempty.optional(), title: z.string().optional(), body: z.string().optional() });
export type ApnsTestPushRequest = z.infer<typeof ApnsTestPushRequestSchema>;
export const ApnsTestPushResultItemSchema = z.strictObject({
  deviceId: nonempty, deviceName: z.string(), environment: ApnsEnvironmentSchema, ok: z.boolean(),
  status: z.int().min(100).max(599).optional(), apnsId: nonempty.optional(), reason: z.string().optional(),
});
export const ApnsTestPushResponseSchema = z.strictObject({ results: z.array(ApnsTestPushResultItemSchema) });
export type ApnsTestPushResponse = z.infer<typeof ApnsTestPushResponseSchema>;

export const apnsPayloadByteLength = (payload: object | string) => utf8.encode(typeof payload === "string" ? payload : JSON.stringify(payload)).byteLength;
export const fitsApnsPayloadBudget = (payload: object | string) => apnsPayloadByteLength(payload) <= APNS_MAX_PAYLOAD_BYTES;

const payloadSizeError = "APNs payload exceeds 4096 UTF-8 bytes";
const alertText = z.strictObject({ title: z.string(), body: z.string() });
const hubMatchesDest: [(d: { hubId: string; destination?: ApnsPushDestination }) => boolean, { path: string[]; error: string }] = [(d) => !d.destination || d.destination.hubId === d.hubId, { path: ["destination", "hubId"], error: "Destination belongs to a different hub" }];

export const ApnsAlertPayloadSchema = z.strictObject({
  aps: z.strictObject({
    alert: alertText.extend({ subtitle: z.string().optional() }), category: ApnsNotificationCategorySchema.optional(),
    sound: z.string().optional(), badge: uint.optional(), "thread-id": z.string().optional(),
    "interruption-level": z.enum(["passive", "active", "time-sensitive", "critical"]).optional(),
    "mutable-content": z.literal([0, 1]).optional(),
  }),
  kulo: z.strictObject({ v: z.literal(1), hubId: routeId, kind: ApnsPushCategorySchema, notificationId: nonempty, collapseId, destination: ApnsPushDestinationSchema, createdAt: uint }).refine(...hubMatchesDest),
}).refine(fitsApnsPayloadBudget, payloadSizeError);

export const ApnsSilentBackgroundPayloadSchema = z.strictObject({
  aps: z.strictObject({ "content-available": z.literal(1) }),
  kulo: z.strictObject({ v: z.literal(1), hubId: routeId, kind: z.literal("sync_hint"), badge: uint.optional(), clearedTopicId: routeId.optional(), destination: ApnsPushDestinationSchema.optional(), createdAt: uint }).refine(...hubMatchesDest),
}).refine(fitsApnsPayloadBudget, payloadSizeError);

export const ApnsLiveActivityAttributesSchema = z.strictObject({ ticketId: routeId, title: z.string(), hubId: routeId.optional() });
export const ApnsLiveActivityContentStateSchema = z.strictObject({ status: z.string(), summary: z.string(), needsAttention: z.boolean() });

const activityFields = { timestamp: uint, "content-state": ApnsLiveActivityContentStateSchema };
export const ApnsLiveActivityStartPayloadSchema = z.strictObject({
  aps: z.strictObject({ ...activityFields, event: z.literal("start"), "attributes-type": z.literal("KuloTaskActivityAttributes"), attributes: ApnsLiveActivityAttributesSchema, "stale-date": uint.optional(), alert: alertText.extend({ sound: z.string().optional() }).optional() }),
}).refine(fitsApnsPayloadBudget, payloadSizeError);
export const ApnsLiveActivityUpdatePayloadSchema = z.strictObject({ aps: z.strictObject({ ...activityFields, event: z.literal("update"), "stale-date": uint.optional() }) }).refine(fitsApnsPayloadBudget, payloadSizeError);
export const ApnsLiveActivityEndPayloadSchema = z.strictObject({ aps: z.strictObject({ ...activityFields, event: z.literal("end"), "dismissal-date": uint.optional() }) }).refine(fitsApnsPayloadBudget, payloadSizeError);

// --- E2EE Blind Push Relay ---

export const PushRelayCollapseIdSchema = z.string().regex(/^(?:hub|blocked)\.h\.[0-9a-f]{48}$/);
export const PushE2eeAadInputSchema = z.strictObject({ kid: PushE2eeKeyIdSchema, kv: keyVersion, id: z.uuidv4(), cid: PushRelayCollapseIdSchema });
export type PushE2eeAadInput = z.infer<typeof PushE2eeAadInputSchema>;
export function buildPushE2eeAad(input: PushE2eeAadInput): Uint8Array<ArrayBuffer> {
  const { kid, kv, id, cid } = PushE2eeAadInputSchema.parse(input);
  return utf8.encode(["kulo.push.e2ee.v1", kid, String(kv), id, cid].join("\0"));
}

const collapseIdFromBytes = (kind: ApnsCollapseKind, bytes: Uint8Array) => `${kind}.h.${bytesToHex(bytes)}`;
export async function blindCollapseId(kind: ApnsCollapseKind, rawId: string, pushKey: Uint8Array): Promise<string> {
  if (pushKey.byteLength !== 32) throw new RangeError("Expected a 32-byte push key");
  const ikm = await crypto.subtle.importKey("raw", Uint8Array.from(pushKey), "HKDF", false, ["deriveKey"]);
  const hmac = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: utf8.encode("kulo.push.id.v1"), info: utf8.encode("collapse") }, ikm, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  return collapseIdFromBytes(kind, new Uint8Array(await crypto.subtle.sign("HMAC", hmac, utf8.encode(`${kind}\0${rawId}`)), 0, 24));
}
export const randomBlindCollapseId = (kind: ApnsCollapseKind) => collapseIdFromBytes(kind, crypto.getRandomValues(new Uint8Array(24)));

const workspaceReplyTarget = z.strictObject({ expectedConversationId: uint.positive(), expectedAssistantRevision: uint, expectedWorkspaceRevision: uint });
export const PushE2eeInnerPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: ApnsPushCategorySchema, hubId: routeId, t: z.string(), st: z.string().optional(), b: z.string(),
    dst: ApnsPushDestinationSchema.optional(), th: z.string().optional(), replyTarget: workspaceReplyTarget.optional(),
    messageAt: uint.positive().optional(), badgeRevision: uint.positive().optional(),
  })
    .refine((d) => d.messageAt === undefined || (d.dst?.kind === "topic" &&
      (d.kind === "reply_completed" || d.kind === "proactive_topic" || d.kind === "assistant_alert")),
    { path: ["messageAt"], error: "A message position requires a conversation alert" })
    .refine((d) => !d.replyTarget || d.dst?.kind === "topic", { path: ["replyTarget"], error: "A reply target requires a topic" })
    .refine((d) => !d.dst || d.dst.hubId === d.hubId, { path: ["dst", "hubId"], error: "Hub mismatch" }),
  z.strictObject({
    kind: z.literal("sync_hint"), badge: uint.optional(), clearedTopicId: routeId.optional(), renewRelayToken: z.literal(true).optional(),
    readAt: uint.positive().optional(), badgeRevision: uint.positive().optional(),
  })
    .refine((d) => d.readAt === undefined || !!d.clearedTopicId, { path: ["readAt"], error: "A read position requires a topic" })
    .refine((d) => d.badgeRevision === undefined || d.badge !== undefined, { path: ["badgeRevision"], error: "A badge revision requires a badge" }),
]).refine((d) => apnsPayloadByteLength(d) <= MAX_RELAY_INNER_PLAINTEXT_BYTES, "Inner payload exceeds 2684 UTF-8 bytes");
export type PushE2eeInnerPayload = z.infer<typeof PushE2eeInnerPayloadSchema>;

export const PushE2eeEnvelopeSchema = z.strictObject({
  v: z.literal(PUSH_E2EE_VERSION).optional(), alg: z.literal("A256GCM"), kid: PushE2eeKeyIdSchema, kv: keyVersion, iv: base64Url(12, 12),
  ct: z.string().max(MAX_RELAY_ENC_CT_B64URL_CHARS).refine((v) => isPushBase64Url(v, 16, MAX_RELAY_ENC_CT_DECODED_BYTES), "Invalid ciphertext and tag"),
});
export type PushE2eeEnvelope = z.infer<typeof PushE2eeEnvelopeSchema>;

const sendFields = { relayToken: PushRelayTokenSchema, collapseIdHash: PushRelayCollapseIdSchema, expiration: uint.optional(), notificationId: z.uuidv4(), enc: PushE2eeEnvelopeSchema.optional() };
export const PushRelaySendRequestSchema = z.discriminatedUnion("pushType", [
  z.strictObject({ ...sendFields, pushType: z.literal("e2ee_alert"), locale: z.enum(["zh", "en"]), urgent: z.boolean(), badge: uint.max(99).optional(), category: ApnsNotificationCategorySchema }),
  z.strictObject({ ...sendFields, pushType: z.literal("e2ee_background") }),
]);
export type PushRelaySendRequest = z.infer<typeof PushRelaySendRequestSchema>;
export const PushRelaySendResponseSchema = z.strictObject({
  ok: z.boolean(), status: z.int().min(100).max(599), reason: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,127}$/).optional(),
  apnsId: z.guid().optional(), timestamp: uint.optional(), retryAfterMs: uint.optional(),
}).refine((d) => d.ok === (d.status === 200), { path: ["ok"], error: "Inconsistent APNs status" });
export const PushRelayConfigSchema = z.strictObject({ version: z.literal(1), enabled: z.boolean(), updatedAt: uint.optional() });
export type PushRelayConfig = z.infer<typeof PushRelayConfigSchema>;
export const DEFAULT_PUSH_RELAY_CONFIG = Object.freeze({ version: 1, enabled: true } as const satisfies PushRelayConfig);

const signedFields = {
  challenge: base64Url(16, 128), kind: z.literal("device"), env: ApnsEnvironmentSchema, platform: ApnsPlatformSchema,
  bundleId: z.enum(["io.kulo.app", "io.kulo.app.watchkitapp"]), apnsToken: z.string().regex(/^(?:[a-f0-9]{2}){32,128}$/),
};
const bundleCheck: [(d: { bundleId: string; platform: "ios" | "watchos" }) => boolean, { path: string[]; error: string }] = [(d) => d.bundleId === apnsBundleForPlatform("io.kulo.app", d.platform), { path: ["bundleId"], error: "Bundle does not match platform" }];
export const PushRelayClientDataSchema = z.strictObject(signedFields).refine(...bundleCheck);
export type PushRelayClientData = z.infer<typeof PushRelayClientDataSchema>;
export const buildPushRelayClientData = ({ challenge, kind, env, platform, bundleId, apnsToken }: PushRelayClientData): Uint8Array<ArrayBuffer> =>
  utf8.encode(["kulo.app-attest.v1", challenge, kind, env, platform, bundleId, apnsToken].join("\0"));

const proofFields = { ...signedFields, keyId: z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/) };
export const PushRelayAttestRequestSchema = z.strictObject({ ...proofFields, attestationObject: base64Url(1, 65536) }).refine(...bundleCheck);
export const PushRelayAssertRequestSchema = z.strictObject({ ...proofFields, assertion: base64Url(1, 65536) }).refine(...bundleCheck);
export const PushRelayAttestResponseSchema = PushRelayGrantSchema;
export const PushRelayAssertResponseSchema = PushRelayGrantSchema;
export const PushRelayRevokeRequestSchema = z.strictObject({ relayToken: PushRelayTokenSchema });
export const PushRelayRevokeResponseSchema = z.strictObject({ ok: z.literal(true) });
export const PushRelayErrorResponseSchema = z.strictObject({ ok: z.literal(false), code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), retryAfterMs: uint.optional() });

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
    name: nonempty, aad: PushE2eeAadInputSchema, aadHex: z.string().regex(/^(?:[0-9a-f]{2})+$/), innerJson: z.string(), tagHex: z.string().regex(/^[0-9a-f]{32}$/),
    apns: z.strictObject({ aps: fixtureAps, kulo: z.strictObject({ v: z.literal(2), id: z.uuidv4(), cid: PushRelayCollapseIdSchema, enc: PushE2eeEnvelopeSchema.extend({ ct: base64Url(16, MAX_RELAY_ENC_CT_DECODED_BYTES + 1) }) }) }),
    innerBytes: uint, ctBytes: uint, ctChars: uint, apnsBytes: uint, fitsInner: z.boolean(), fitsEnvelope: z.boolean(), fitsApns: z.boolean(),
  })).min(1),
  aadTamperCases: z.array(z.strictObject({ caseName: nonempty, aad: PushE2eeAadInputSchema })).min(1),
});
export type PushE2eeVectors = z.infer<typeof PushE2eeVectorsSchema>;

// --- External Push Channels (Bark / ntfy / Webhook / Telegram) ---

export const PushChannelTypeSchema = z.enum(["bark", "ntfy", "webhook", "telegram"]);
export type PushChannelType = z.infer<typeof PushChannelTypeSchema>;
export const PushChannelTriggerModeSchema = z.enum(["fallback_when_no_apns", "always_offline"]);
export type PushChannelTriggerMode = z.infer<typeof PushChannelTriggerModeSchema>;

const bareBarkKey = /^[A-Za-z0-9]{22}$/, barkDeviceKey = z.string().regex(/^[A-Za-z0-9_-]+$/), ntfyTopic = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const barkEncryptKey = z.string().refine((v) => !/\p{Surrogate}/u.test(v) && utf8.encode(v).byteLength === 32, "Expected a 32-byte UTF-8 key");
const httpAddress = /^https?:\/\/([^/?#]+)(\/[^?#]*)?/i;

function parseHttpUrl(value: string): URL | undefined {
  const authority = httpAddress.exec(value)?.[1];
  if (!authority || authority.includes("@") || /[\\\s\x00-\x1f\x7f]/u.test(value)) return undefined;
  try { const url = new URL(value); return url.port === "0" ? undefined : url; } catch { return undefined; }
}

const endpointUrl = z.string().refine((v) => parseHttpUrl(v) !== undefined, "Expected an HTTP(S) URL without userinfo");
const endpointOrigin = z.string().refine((v) => parseHttpUrl(v)?.origin === v, "Expected a canonical HTTP(S) origin");
const barkTarget = z.strictObject({ type: z.literal("bark"), serverOrigin: endpointOrigin, deviceKey: barkDeviceKey });
const ntfyTarget = z.strictObject({ type: z.literal("ntfy"), serverOrigin: endpointOrigin, topic: ntfyTopic });
const webhookTarget = z.strictObject({ type: z.literal("webhook"), url: endpointUrl });
export const PushChannelTargetSchema = z.discriminatedUnion("type", [barkTarget, ntfyTarget, webhookTarget]);
export type PushChannelTarget = z.infer<typeof PushChannelTargetSchema>;
export type PushChannelTargetParseResult =
  | { ok: true; target: PushChannelTarget; defaultName: string; endpointSummary: string }
  | { ok: false; error: "invalid_input" | "empty_input" | "invalid_type" | "invalid_url" | "invalid_bark_key" | "invalid_ntfy_topic" };

function detectTargetType(url: URL, path: string, firstSegment: string): PushChannelTarget["type"] {
  const host = url.hostname.replace(/\.$/, "");
  if (host === "api.day.app") return "bark";
  if (host === "ntfy.sh") return "ntfy";
  const [label = ""] = host.split(".");
  if (/^(?:web)?hooks?$/i.test(label) || /^(?:\/(?:api|v\d+)){0,2}\/(?:web)?hooks?(?:\/|$)/i.test(path)) return "webhook";
  return label === "ntfy" ? "ntfy" : label === "bark" || bareBarkKey.test(firstSegment) ? "bark" : "webhook";
}

export function parsePushChannelTargetInput(raw: string, explicitType?: PushChannelType): PushChannelTargetParseResult {
  if (typeof raw !== "string") return { ok: false, error: "invalid_input" };
  if (explicitType === "telegram" || (explicitType !== undefined && !PushChannelTypeSchema.safeParse(explicitType).success)) return { ok: false, error: "invalid_type" };
  const value = raw.trim();
  if (!value) return { ok: false, error: "empty_input" };
  const address = bareBarkKey.test(value) && (explicitType === undefined || explicitType === "bark") ? `https://api.day.app/${value}` : value;
  const url = parseHttpUrl(address);
  if (!url) return { ok: false, error: "invalid_url" };
  const path = httpAddress.exec(address)?.[2] ?? "/", [firstSegment = "", ...rest] = path.slice(1).split("/");
  const type = explicitType ?? detectTargetType(url, path, firstSegment), display = { defaultName: url.hostname, endpointSummary: url.origin };
  if (type === "webhook") return { ok: true, ...display, target: { type, url: value } };
  let seg: string;
  try { seg = decodeURIComponent(firstSegment); } catch { return { ok: false, error: type === "bark" ? "invalid_bark_key" : "invalid_ntfy_topic" }; }
  if (type === "bark") return barkDeviceKey.safeParse(seg).success ? { ok: true, ...display, target: { type, serverOrigin: url.origin, deviceKey: seg } } : { ok: false, error: "invalid_bark_key" };
  return rest.length <= 1 && !rest.some(Boolean) && ntfyTopic.safeParse(seg).success ? { ok: true, ...display, target: { type, serverOrigin: url.origin, topic: seg } } : { ok: false, error: "invalid_ntfy_topic" };
}

const channelName = z.string().trim().min(1).regex(/^[^\x00-\x1f\x7f]+$/u);
const categoryFilter = z.array(ApnsPushCategorySchema).refine((c) => new Set(c).size === c.length, "Duplicate push category");
const policy = { name: channelName, enabled: z.boolean(), triggerMode: PushChannelTriggerModeSchema, contentPreview: ApnsContentPreviewModeSchema.nullable(), categories: categoryFilter.nullable() };
const createPolicy = { name: channelName.optional(), enabled: policy.enabled.default(true), triggerMode: policy.triggerMode.default("fallback_when_no_apns"), contentPreview: policy.contentPreview.default(null), categories: policy.categories.default(null) };

export const NtfyPushChannelAuthSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bearer"), token: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/) }),
  z.strictObject({ type: z.literal("basic"), username: z.string().regex(/^[^:\x00-\x1f\x7f]+$/u), password: z.string().regex(/^[^\x00-\x1f\x7f]+$/u) }),
]);
export type NtfyPushChannelAuth = z.infer<typeof NtfyPushChannelAuthSchema>;
const authHeader = z.string().regex(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/);

export const BarkPushChannelConfigSchema = barkTarget.extend({ ...policy, barkEncryptKey: barkEncryptKey.optional() });
export type BarkPushChannelConfig = z.infer<typeof BarkPushChannelConfigSchema>;
export const NtfyPushChannelConfigSchema = ntfyTarget.extend({ ...policy, auth: NtfyPushChannelAuthSchema.optional() });
export type NtfyPushChannelConfig = z.infer<typeof NtfyPushChannelConfigSchema>;
export const WebhookPushChannelConfigSchema = webhookTarget.extend({ ...policy, signingSecret: nonempty, authHeader: authHeader.optional() });
export type WebhookPushChannelConfig = z.infer<typeof WebhookPushChannelConfigSchema>;
// Telegram is never created by parsing a URL. The Hub verifies a private chat
// before admitting a target to the existing push policy and delivery queue.
const tgRemark = z.string().trim().max(80).refine(v => !/[\x00-\x1f\x7f]|\d+(:|%3a)[\w-]{20,}|:\/\//i.test(v));
const tgTarget = {
  botToken: z.string().regex(/^[1-9]\d{0,15}:[A-Za-z0-9_-]{30,80}$/),
  chatId: z.string().regex(/^[1-9]\d{0,15}$/).refine(v => Number.isSafeInteger(Number(v))),
};
const tgBinding = { id: z.uuidv4(), updatedAt: timestampMs };
const tgPreferences = { remark: tgRemark, allAgentsAvailable: z.boolean() };
export const TelegramBeginSchema = z.strictObject({ ...tgTarget, replace: z.strictObject(tgBinding).optional() });
export const TelegramChallengeSchema = z.strictObject({ challengeId: z.uuidv4(), accountLabel: nonempty, expiresAt: timestampMs });
export const TelegramConfirmSchema = z.strictObject({
  challengeId: z.uuidv4(), code: z.string().regex(/^\d{6}$/), remark: tgRemark.default(""), allAgentsAvailable: z.boolean().default(false),
});
export const TelegramPolicySchema = z.strictObject({
  ...z.strictObject({ ...tgPreferences, enabled: policy.enabled, contentPreview: policy.contentPreview,
    triggerMode: policy.triggerMode, categories: policy.categories }).partial().shape,
  ...tgBinding,
});
export const TelegramBindingSchema = z.strictObject(tgBinding);
export const TelegramPushChannelConfigSchema = z.strictObject({
  type: z.literal("telegram"), ...policy, ...tgTarget, botName: z.string().regex(/^[a-zA-Z0-9_]{1,64}$/),
  deviceId: nonempty, boundAt: timestampMs, ...tgPreferences,
});
export type TelegramPushChannelConfig = z.infer<typeof TelegramPushChannelConfigSchema>;
export const PushChannelConfigSchema = z.discriminatedUnion("type", [BarkPushChannelConfigSchema, NtfyPushChannelConfigSchema, WebhookPushChannelConfigSchema, TelegramPushChannelConfigSchema]);
export type PushChannelConfig = z.infer<typeof PushChannelConfigSchema>;

type ChannelPreviewSettings = Pick<PushChannelConfig, "contentPreview"> & (Pick<NtfyPushChannelConfig, "type" | "serverOrigin"> | { type: "bark" | "webhook" | "telegram" });
export function resolvePushChannelContentPreview(channel: ChannelPreviewSettings, global: ApnsContentPreviewMode): ApnsContentPreviewMode {
  if (global === "none" || channel.contentPreview === "none") return "none";
  if (global === "title" || channel.contentPreview === "title") return "title";
  return channel.type === "ntfy" && channel.contentPreview === null && /^https?:\/\/ntfy\.sh\.?(?::\d+)?$/i.test(channel.serverOrigin) ? "title" : "full";
}

export const PushChannelCreateRequestSchema = z.discriminatedUnion("type", [
  BarkPushChannelConfigSchema.extend(createPolicy), NtfyPushChannelConfigSchema.extend(createPolicy), WebhookPushChannelConfigSchema.omit({ signingSecret: true }).extend(createPolicy),
]).transform((req) => ({ ...req, name: req.name ?? new URL(req.type === "webhook" ? req.url : req.serverOrigin).hostname }));
export type PushChannelCreateRequest = z.input<typeof PushChannelCreateRequestSchema>;

const policyPatch = z.strictObject(policy).partial();
export const PushChannelUpdateRequestSchema = z.union([
  policyPatch,
  z.discriminatedUnion("type", [
    z.strictObject({ ...policyPatch.shape, type: barkTarget.shape.type, serverOrigin: endpointOrigin.optional(), deviceKey: barkDeviceKey.optional(), barkEncryptKey: barkEncryptKey.nullable().optional() }),
    z.strictObject({ ...policyPatch.shape, type: ntfyTarget.shape.type, serverOrigin: endpointOrigin.optional(), topic: ntfyTopic.optional(), auth: NtfyPushChannelAuthSchema.nullable().optional() }),
    z.strictObject({ ...policyPatch.shape, type: webhookTarget.shape.type, url: endpointUrl.optional(), authHeader: authHeader.nullable().optional() }),
  ]),
]).refine((p) => Object.entries(p).some(([k, v]) => k !== "type" && v !== undefined), "Expected a channel change");
export type PushChannelUpdateRequest = z.infer<typeof PushChannelUpdateRequestSchema>;

const failureCode = z.enum(["invalid_target", "outbound_blocked", "vault_unavailable", "transport_error", "timeout", "http_error", "provider_error"]);
const viewFields = { ...policy, id: nonempty, endpointSummary: endpointOrigin, ready: z.boolean(), updatedAt: timestampMs.optional(), lastSuccessAt: timestampMs.optional(), lastErrorAt: timestampMs.optional(), lastErrorCode: failureCode.optional() };
export const TelegramChannelViewSchema = z.strictObject({
  ...viewFields, type: z.literal("telegram"), endpointSummary: z.literal("https://api.telegram.org"), updatedAt: timestampMs,
  deviceId: nonempty, boundAt: timestampMs, accountLabel: nonempty, accountFingerprint: z.string().regex(/^[0-9a-f]{64}$/), ...tgPreferences,
});
export type TelegramChannelView = z.infer<typeof TelegramChannelViewSchema>;
export const PushChannelViewSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...viewFields, type: barkTarget.shape.type, hasDeviceKey: z.boolean(), hasBarkEncryptKey: z.boolean() }),
  z.strictObject({ ...viewFields, type: ntfyTarget.shape.type, authType: z.enum(["none", "bearer", "basic"]) }),
  z.strictObject({ ...viewFields, type: webhookTarget.shape.type, hasSigningSecret: z.boolean(), hasAuthHeader: z.boolean() }),
  TelegramChannelViewSchema,
]);
export type PushChannelView = z.infer<typeof PushChannelViewSchema>;
export const PushChannelTestResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), status: z.int().min(200).max(299) }),
  z.strictObject({ ok: z.literal(false), code: failureCode, status: z.int().min(100).max(599).optional() }),
]);
export type PushChannelTestResponse = z.infer<typeof PushChannelTestResponseSchema>;

const webhookEvent = { version: z.literal(1), event: ApnsPushCategorySchema, eventId: z.uuidv4(), timestamp: timestampMs };
const genericBody = z.enum(["You have a new notification.", "你有一条新通知。"]);
const previewFields = { title: z.string(), hubName: z.string().optional(), destination: ApnsPushDestinationSchema.optional() };
export const WebhookPushPayloadV1Schema = z.discriminatedUnion("contentPreview", [
  z.strictObject({ ...webhookEvent, contentPreview: z.literal("none"), title: z.literal("Kulo"), body: genericBody }),
  z.strictObject({ ...webhookEvent, contentPreview: z.literal("title"), ...previewFields, body: genericBody }),
  z.strictObject({ ...webhookEvent, contentPreview: z.literal("full"), ...previewFields, subtitle: z.string().optional(), body: z.string() }),
]);
