import { z } from "zod";

export const APNS_PUSH_CAPABILITY = "push-v1" as const;
export const CLIENT_PRESENCE_CAPABILITY = "presence-v1" as const;
export const APPLE_HEALTH_CAPABILITY = "apple-health-v1" as const;
export const PUSH_RELAY_CAPABILITY = "push-relay-v1" as const;
export const CLOUD_P2P_CAPABILITY = "cloud-p2p-v1" as const;
export const MOBILE_HUB_CAPABILITIES = [
  APNS_PUSH_CAPABILITY,
  CLIENT_PRESENCE_CAPABILITY,
  APPLE_HEALTH_CAPABILITY,
  PUSH_RELAY_CAPABILITY,
  CLOUD_P2P_CAPABILITY,
] as const;
export type MobileHubCapability = (typeof MOBILE_HUB_CAPABILITIES)[number];

export const APNS_COLLAPSE_ID_MAX_BYTES = 64;
export const APNS_MAX_PAYLOAD_BYTES = 4096;

export const ApnsEnvironmentSchema = z.enum(["sandbox", "production"]);
export type ApnsEnvironment = z.infer<typeof ApnsEnvironmentSchema>;
export const ApnsPlatformSchema = z.enum(["ios", "watchos"]);
export type ApnsPlatform = z.infer<typeof ApnsPlatformSchema>;
export function apnsBundleForPlatform(baseBundleId: string, platform: ApnsPlatform): string {
  return platform === "watchos" ? `${baseBundleId}.watchkitapp` : baseBundleId;
}
export const ApnsKeyScopeSchema = z.enum(["sandbox", "production", "both"]);
export type ApnsKeyScope = z.infer<typeof ApnsKeyScopeSchema>;
export const ApnsContentPreviewModeSchema = z.enum(["none", "title", "full"]);
export type ApnsContentPreviewMode = z.infer<typeof ApnsContentPreviewModeSchema>;
export const ApnsPushCategorySchema = z.enum([
  "reply_completed", "attention_required", "run_failed", "assistant_alert",
  "ticket_attention", "ticket_failed", "proactive_topic",
]);
export type ApnsPushCategory = z.infer<typeof ApnsPushCategorySchema>;
export const ApnsNotificationCategorySchema = z.enum(["KULO_HUB_NOTIFICATION", "KULO_TICKET_ATTENTION", "KULO_PROACTIVE_PUSH"]);
export const ApnsCollapseKindSchema = z.enum(["hub", "blocked"]);
export type ApnsCollapseKind = z.infer<typeof ApnsCollapseKindSchema>;

const utf8 = new TextEncoder();
const asciiControl = /[\x00-\x1f\x7f]/;

// FIPS 180-4 section 4.2.2, listed in round order.
const sha256RoundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(word: number, bits: number): number {
  return (word >>> bits) | (word << (32 - bits));
}

/** Synchronous SHA-256 of the original UTF-8 bytes, with no Unicode normalization. */
export function sha256Hex(input: string): string {
  const bytes = utf8.encode(input);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(bytes.length) * 8n, false);

  const state: [number, number, number, number, number, number, number, number] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + 4 * i, false);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15]!;
      const y = words[i - 2]!;
      const sigma0 = rotateRight(x, 7) ^ rotateRight(x, 18) ^ (x >>> 3);
      const sigma1 = rotateRight(y, 17) ^ rotateRight(y, 19) ^ (y >>> 10);
      words[i] = words[i - 16]! + sigma0 + words[i - 7]! + sigma1;
    }

    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const t1 = h + sum1 + choose + sha256RoundConstants[i]! + words[i]!;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = sum0 + majority;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }
  return state.map((word) => word.toString(16).padStart(8, "0")).join("");
}

function fitsCollapseHeader(value: string): boolean {
  return value.length <= APNS_COLLAPSE_ID_MAX_BYTES && !asciiControl.test(value)
    && utf8.encode(value).byteLength <= APNS_COLLAPSE_ID_MAX_BYTES;
}

export function notificationCollapseId(kind: ApnsCollapseKind, id: string): string {
  const raw = `${kind}.${id}`;
  if (id.length > 0 && fitsCollapseHeader(raw)) return raw;
  return `${kind}.h.${sha256Hex(raw).slice(0, 48)}`;
}

const collapseId = z.string().regex(/^(?:hub|blocked)\.[\s\S]/).refine(fitsCollapseHeader);
export const ApnsCollapseIdVectorsSchema = z.strictObject({
  version: z.literal(1),
  cases: z.array(z.strictObject({ kind: ApnsCollapseKindSchema, id: z.string(), expected: collapseId })),
});
export type ApnsCollapseIdVectors = z.infer<typeof ApnsCollapseIdVectorsSchema>;

const nonempty = z.string().min(1);
const routeId = z.string().regex(/^[^\x00-\x20\x7f/\\]+$/u);
export { routeId as ApnsRouteIdSchema };
const nonnegativeInteger = z.int().nonnegative();
const hexToken = z.string().regex(/^(?:[a-f0-9]{2})+$/);
const appleId = z.string().regex(/^[A-Z0-9]{10}$/);
const proxyUrl = z.url({ protocol: /^https?$/ });
// Check the wire spelling too: URL parsing can silently discard path segments and whitespace.
const redactedProxyUrl = proxyUrl.pipe(z.string().regex(
  /^https?:\/\/[^@/?#\\\s]+\/?$/i, "Expected a proxy origin without credentials",
));

export const ApnsPushDestinationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("topic"), hubId: routeId, topicId: routeId }),
  z.strictObject({ kind: z.literal("task"), hubId: routeId, ticketId: routeId }),
]);
export type ApnsPushDestination = z.infer<typeof ApnsPushDestinationSchema>;

/** RFC 4648 unpadded encoding, including zero unused bits in the last sextet. */
export function isPushBase64Url(value: string, minBytes: number, maxBytes: number): boolean {
  const byteLength = Math.floor(value.length * 3 / 4);
  if (byteLength < minBytes || byteLength > maxBytes || /[^A-Za-z0-9_-]/.test(value)) return false;
  switch (value.length % 4) {
    case 0: return true;
    case 2: return /[AQgw]$/.test(value);
    case 3: return /[AEIMQUYcgkosw048]$/.test(value);
    default: return false;
  }
}

export const PushRelayOriginSchema = z.string().refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.origin === value && url.port !== "0";
}, "Expected a canonical HTTPS origin");

export const PushRelayTokenSchema = z.string().refine(value => {
  if (value.length > 5 + 64 + 1 + Math.ceil(4096 * 4 / 3)) return false;
  const match = /^kpr1\.[A-Za-z0-9_-]{1,64}\.([A-Za-z0-9_-]+)$/.exec(value);
  return !!match && isPushBase64Url(match[1]!, 12 + 1 + 16, 4096);
}, "Invalid sealed relay token");

export const PushRelayGrantSchema = z.strictObject({
  relayToken: PushRelayTokenSchema,
  expiresAt: nonnegativeInteger, // Unix milliseconds, in the mobile registration timebase.
  grantGeneration: z.int().positive(),
});
export type PushRelayGrant = z.infer<typeof PushRelayGrantSchema>;
export const MobilePushRelayRegistrationSchema = PushRelayGrantSchema.extend({ origin: PushRelayOriginSchema });
export type MobilePushRelayRegistration = z.infer<typeof MobilePushRelayRegistrationSchema>;
export const PushE2eeKeyIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const MobilePushE2eeRegistrationSchema = z.strictObject({
  v: z.literal(1).optional(),
  alg: z.literal("A256GCM").optional(),
  kid: PushE2eeKeyIdSchema,
  keyVersion: z.int().positive(),
  pushKeyB64Url: z.string().refine(value => isPushBase64Url(value, 32, 32), "Expected a 32-byte push key"),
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
  directReady: z.boolean().optional(),
  activeRoute: MobilePushActiveRouteSchema.optional(),
  e2eeStatus: MobilePushE2eeStatusSchema.optional(),
  relayPolicy: MobilePushRelayPolicySchema.optional(),
  e2ee: MobilePushE2eeRegistrationSchema.pick({ kid: true, keyVersion: true }).partial({ keyVersion: true }).optional(),
};

const mobilePushRegisterV1 = z.strictObject({
  // A relay-only Hub still receives the device token for registration deduplication.
  apnsToken: hexToken.min(64).max(256),
  environment: ApnsEnvironmentSchema,
  bundleId: nonempty,
  platform: ApnsPlatformSchema.optional(),
  companionDeviceId: routeId.optional(),
  tokenGeneration: nonnegativeInteger.optional(),
  supportsLiveActivities: z.boolean().optional(),
  pushToStartToken: hexToken.nullable().optional(),
  locale: z.enum(["zh", "en"]).optional(),
  mutedCategories: z.array(ApnsPushCategorySchema).optional(),
  appVersion: z.string().optional(),
  osVersion: z.string().optional(),
  deviceModel: z.string().optional(),
});
const relayRegistrationFields = {
  pushRelay: MobilePushRelayRegistrationSchema.optional(),
  e2ee: MobilePushE2eeRegistrationSchema.optional(),
  resetE2ee: z.boolean().optional(),
};
export const MobilePushRegisterRequestSchema = mobilePushRegisterV1.extend(relayRegistrationFields);
export type MobilePushRegisterRequest = z.infer<typeof MobilePushRegisterRequestSchema>;

const watchRegistrationV1 = mobilePushRegisterV1.omit({ apnsToken: true }).extend({ token: mobilePushRegisterV1.shape.apnsToken });
function normalizeWatchToken<T extends { token: string }>({ token, ...registration }: T) {
  return { ...registration, apnsToken: token };
}
// The current v1 HTTP handler persists its parsed input verbatim. Only the Vault-backed
// handler may select the negotiated wire schema that carries a device's push key.
export const MobilePushRegisterWireRequestSchema = z.union([
  mobilePushRegisterV1, watchRegistrationV1.transform(normalizeWatchToken),
]);
export const MobilePushRegisterV2WireRequestSchema = z.union([
  MobilePushRegisterRequestSchema, watchRegistrationV1.extend(relayRegistrationFields).transform(normalizeWatchToken),
]);
export type MobilePushRegisterV2WireRequest = z.input<typeof MobilePushRegisterV2WireRequestSchema>;

export const MobilePushRegisterResponseSchema = z.strictObject({
  registered: z.literal(true),
  deviceId: nonempty,
  environment: ApnsEnvironmentSchema,
  apnsConfigured: z.boolean(),
  apnsReady: z.boolean(),
  bundleIdMatches: z.boolean(),
  liveActivitySupported: z.boolean(),
  tokenGeneration: nonnegativeInteger.optional(),
  updatedAt: nonnegativeInteger,
  ...negotiatedStatusFields,
});
export type MobilePushRegisterResponse = z.infer<typeof MobilePushRegisterResponseSchema>;

const deliveryStatusFields = {
  lastSuccessAt: nonnegativeInteger.optional(),
  lastErrorCode: z.string().optional(),
  lastErrorAt: nonnegativeInteger.optional(),
};

export const MobilePushStatusViewSchema = z.strictObject({
  apnsConfigured: z.boolean(),
  apnsReady: z.boolean(),
  sandboxReady: z.boolean().optional(),
  productionReady: z.boolean().optional(),
  deviceRegistered: z.boolean(),
  environment: ApnsEnvironmentSchema.optional(),
  bundleIdMatches: z.boolean().optional(),
  supportsLiveActivities: z.boolean().optional(),
  hasPushToStartToken: z.boolean(),
  activeLiveActivityCount: nonnegativeInteger,
  contentPreview: ApnsContentPreviewModeSchema.optional(),
  ...deliveryStatusFields,
  ...negotiatedStatusFields,
});
export type MobilePushStatusView = z.infer<typeof MobilePushStatusViewSchema>;

export const MobileLiveActivityRegisterRequestSchema = z.strictObject({
  ticketId: routeId,
  activityId: nonempty,
  pushToken: hexToken,
  environment: ApnsEnvironmentSchema,
  tokenGeneration: nonnegativeInteger.optional(),
});
export type MobileLiveActivityRegisterRequest = z.infer<typeof MobileLiveActivityRegisterRequestSchema>;

export const ApnsRegisteredDeviceSummarySchema = z.strictObject({
  deviceId: nonempty,
  deviceName: z.string(),
  environment: ApnsEnvironmentSchema,
  bundleId: nonempty,
  tokenPrefix: z.string().regex(/^[a-f0-9]{8}…$/),
  online: z.boolean(),
  foreground: z.boolean(),
  hasPushToStartToken: z.boolean(),
  activeLiveActivityCount: nonnegativeInteger,
  updatedAt: nonnegativeInteger,
  ...deliveryStatusFields,
  platform: ApnsPlatformSchema.optional(),
  route: z.enum(["direct", "pushRelay", "pending", "unavailable"]).optional(),
  relayExpiresAt: nonnegativeInteger.optional(),
  e2eeKeyId: PushE2eeKeyIdSchema.optional(),
  e2eeStatus: MobilePushE2eeStatusSchema.optional(),
});
export type ApnsRegisteredDeviceSummary = z.infer<typeof ApnsRegisteredDeviceSummarySchema>;

export const ApnsPushConfigViewSchema = z.strictObject({
  configured: z.boolean(),
  enabled: z.boolean(),
  ready: z.boolean(),
  canManageApnsCredentials: z.boolean(),
  keyScope: ApnsKeyScopeSchema,
  sandboxReady: z.boolean(),
  productionReady: z.boolean(),
  source: z.enum(["vault", "env", "none"]),
  keyId: appleId.optional(),
  teamId: appleId.optional(),
  bundleId: nonempty,
  hasPrivateKey: z.boolean(),
  keyFingerprint: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  proxyUrl: redactedProxyUrl.optional(),
  hasProxyAuth: z.boolean().optional(),
  contentPreview: ApnsContentPreviewModeSchema,
  vaultAvailable: z.boolean(),
  vaultError: z.string().optional(),
  lastConfigError: z.string().optional(),
  updatedAt: nonnegativeInteger.optional(),
  registeredDevices: z.array(ApnsRegisteredDeviceSummarySchema),
  pushRelayEnabled: z.boolean().optional(),
  relayPolicy: MobilePushRelayPolicySchema.optional(),
});
export type ApnsPushConfigView = z.infer<typeof ApnsPushConfigViewSchema>;

export const ApnsPushConfigUpdateRequestSchema = z.strictObject({
  enabled: z.boolean().optional(),
  keyId: appleId.optional(),
  teamId: appleId.optional(),
  bundleId: nonempty.optional(),
  keyScope: ApnsKeyScopeSchema.optional(),
  contentPreview: ApnsContentPreviewModeSchema.optional(),
  proxyUrl: proxyUrl.nullable().optional(),
  privateKeyPem: nonempty.optional(),
});
export type ApnsPushConfigUpdateRequest = z.infer<typeof ApnsPushConfigUpdateRequestSchema>;
// The v1 store spreads its parsed update into apns-config.json. The v2 writer
// routes this switch to push-relay.json so that older standby readers still work.
export const ApnsPushConfigV2UpdateRequestSchema = ApnsPushConfigUpdateRequestSchema.extend({
  pushRelayEnabled: z.boolean().optional(),
});
export type ApnsPushConfigV2UpdateRequest = z.infer<typeof ApnsPushConfigV2UpdateRequestSchema>;

export const ApnsTestPushRequestSchema = z.strictObject({
  deviceId: nonempty.optional(),
  title: z.string().optional(),
  body: z.string().optional(),
});
export type ApnsTestPushRequest = z.infer<typeof ApnsTestPushRequestSchema>;

export const ApnsTestPushResultItemSchema = z.strictObject({
  deviceId: nonempty,
  deviceName: z.string(),
  environment: ApnsEnvironmentSchema,
  ok: z.boolean(),
  status: z.int().min(100).max(599).optional(),
  apnsId: nonempty.optional(),
  reason: z.string().optional(),
});
export type ApnsTestPushResultItem = z.infer<typeof ApnsTestPushResultItemSchema>;
export const ApnsTestPushResponseSchema = z.strictObject({ results: z.array(ApnsTestPushResultItemSchema) });
export type ApnsTestPushResponse = z.infer<typeof ApnsTestPushResponseSchema>;

export function apnsPayloadByteLength(payload: object | string): number {
  return utf8.encode(typeof payload === "string" ? payload : JSON.stringify(payload)).byteLength;
}
export function fitsApnsPayloadBudget(payload: object | string): boolean {
  return apnsPayloadByteLength(payload) <= APNS_MAX_PAYLOAD_BYTES;
}
const payloadSizeError = "APNs payload exceeds 4096 UTF-8 bytes";

const alertText = z.strictObject({ title: z.string(), body: z.string() });
const hubMatchesDestination = (data: { hubId: string; destination?: ApnsPushDestination }) =>
  !data.destination || data.destination.hubId === data.hubId;
const destinationHubError = { path: ["destination", "hubId"], error: "Destination belongs to a different hub" };

export const ApnsAlertPayloadSchema = z.strictObject({
  aps: z.strictObject({
    alert: alertText.extend({ subtitle: z.string().optional() }),
    category: ApnsNotificationCategorySchema.optional(),
    sound: z.string().optional(),
    badge: nonnegativeInteger.optional(),
    "thread-id": z.string().optional(),
    "interruption-level": z.enum(["passive", "active", "time-sensitive", "critical"]).optional(),
    "mutable-content": z.literal([0, 1]).optional(),
  }),
  kulo: z.strictObject({
    v: z.literal(1),
    hubId: routeId,
    kind: ApnsPushCategorySchema,
    notificationId: nonempty,
    collapseId,
    destination: ApnsPushDestinationSchema,
    createdAt: nonnegativeInteger,
  }).refine(hubMatchesDestination, destinationHubError),
}).refine(fitsApnsPayloadBudget, payloadSizeError);
export type ApnsAlertPayload = z.infer<typeof ApnsAlertPayloadSchema>;

export const ApnsSilentBackgroundPayloadSchema = z.strictObject({
  aps: z.strictObject({ "content-available": z.literal(1) }),
  kulo: z.strictObject({
    v: z.literal(1),
    hubId: routeId,
    kind: z.literal("sync_hint"),
    badge: nonnegativeInteger.optional(),
    clearedTopicId: routeId.optional(),
    destination: ApnsPushDestinationSchema.optional(),
    createdAt: nonnegativeInteger,
  }).refine(hubMatchesDestination, destinationHubError),
}).refine(fitsApnsPayloadBudget, payloadSizeError);
export type ApnsSilentBackgroundPayload = z.infer<typeof ApnsSilentBackgroundPayloadSchema>;

export const ApnsLiveActivityAttributesSchema = z.strictObject({
  ticketId: routeId,
  title: z.string(),
  hubId: routeId.optional(),
});
export type ApnsLiveActivityAttributes = z.infer<typeof ApnsLiveActivityAttributesSchema>;
export const ApnsLiveActivityContentStateSchema = z.strictObject({
  status: z.string(),
  summary: z.string(),
  needsAttention: z.boolean(),
});
export type ApnsLiveActivityContentState = z.infer<typeof ApnsLiveActivityContentStateSchema>;

// ActivityKit's timestamp, stale-date, and dismissal-date use Unix seconds.
const activityFields = {
  timestamp: nonnegativeInteger,
  "content-state": ApnsLiveActivityContentStateSchema,
};
export const ApnsLiveActivityStartPayloadSchema = z.strictObject({
  aps: z.strictObject({
    ...activityFields,
    event: z.literal("start"),
    "attributes-type": z.literal("KuloTaskActivityAttributes"),
    attributes: ApnsLiveActivityAttributesSchema,
    "stale-date": nonnegativeInteger.optional(),
    alert: alertText.extend({ sound: z.string().optional() }).optional(),
  }),
}).refine(fitsApnsPayloadBudget, payloadSizeError);
export type ApnsLiveActivityStartPayload = z.infer<typeof ApnsLiveActivityStartPayloadSchema>;

export const ApnsLiveActivityUpdatePayloadSchema = z.strictObject({
  aps: z.strictObject({
    ...activityFields,
    event: z.literal("update"),
    "stale-date": nonnegativeInteger.optional(),
  }),
}).refine(fitsApnsPayloadBudget, payloadSizeError);
export type ApnsLiveActivityUpdatePayload = z.infer<typeof ApnsLiveActivityUpdatePayloadSchema>;

export const ApnsLiveActivityEndPayloadSchema = z.strictObject({
  aps: z.strictObject({
    ...activityFields,
    event: z.literal("end"),
    "dismissal-date": nonnegativeInteger.optional(),
  }),
}).refine(fitsApnsPayloadBudget, payloadSizeError);
export type ApnsLiveActivityEndPayload = z.infer<typeof ApnsLiveActivityEndPayloadSchema>;
