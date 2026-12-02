import { z } from "zod";
import { ApnsContentPreviewModeSchema, ApnsPushCategorySchema, ApnsPushDestinationSchema, type ApnsContentPreviewMode } from "./apns.js";

export const PushChannelTypeSchema = z.enum(["bark", "ntfy", "webhook"]);
export type PushChannelType = z.infer<typeof PushChannelTypeSchema>;
export const PushChannelTriggerModeSchema = z.enum(["fallback_when_no_apns", "always_offline"]);
export type PushChannelTriggerMode = z.infer<typeof PushChannelTriggerModeSchema>;

const barkPublicOrigin = "https://api.day.app";
const bareBarkKey = /^[A-Za-z0-9]{22}$/;
const barkDeviceKey = z.string().regex(/^[A-Za-z0-9_-]+$/);
const ntfyTopic = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const utf8 = new TextEncoder();
const barkEncryptKey = z.string().refine(value => !/\p{Surrogate}/u.test(value) && utf8.encode(value).byteLength === 32,
  "Expected a 32-byte UTF-8 key");
const timestamp = z.int().nonnegative();
const httpAddress = /^https?:\/\/([^/?#]+)(\/[^?#]*)?/i;

function parseHttpUrl(value: string): URL | undefined {
  // Check the original authority: URL normalizes empty userinfo, backslashes and control characters.
  const authority = httpAddress.exec(value)?.[1];
  if (!authority || authority.includes("@") || /[\\\s\x00-\x1f\x7f]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.port === "0" ? undefined : url;
  } catch {
    return undefined;
  }
}

const endpointUrl = z.string().refine(value => parseHttpUrl(value) !== undefined, "Expected an HTTP(S) URL without userinfo");
const endpointOrigin = z.string().refine(value => parseHttpUrl(value)?.origin === value, "Expected a canonical HTTP(S) origin");
const barkTarget = z.strictObject({ type: z.literal("bark"), serverOrigin: endpointOrigin, deviceKey: barkDeviceKey });
const ntfyTarget = z.strictObject({ type: z.literal("ntfy"), serverOrigin: endpointOrigin, topic: ntfyTopic });
const webhookTarget = z.strictObject({ type: z.literal("webhook"), url: endpointUrl });
export const PushChannelTargetSchema = z.discriminatedUnion("type", [barkTarget, ntfyTarget, webhookTarget]);
export type PushChannelTarget = z.infer<typeof PushChannelTargetSchema>;

export type PushChannelTargetParseResult =
  | { ok: true; target: PushChannelTarget; defaultName: string; endpointSummary: string }
  | { ok: false; error: "invalid_input" | "empty_input" | "invalid_type" | "invalid_url" | "invalid_bark_key" | "invalid_ntfy_topic" };

function detectTargetType(url: URL, path: string, firstSegment: string): PushChannelType {
  const hostname = url.hostname.replace(/\.$/, "");
  if (hostname === "api.day.app") return "bark";
  if (hostname === "ntfy.sh") return "ntfy";
  const [hostLabel = ""] = hostname.split(".");
  if (/^(?:web)?hooks?$/i.test(hostLabel) || /^(?:\/(?:api|v\d+)){0,2}\/(?:web)?hooks?(?:\/|$)/i.test(path)) return "webhook";
  if (hostLabel === "ntfy") return "ntfy";
  if (hostLabel === "bark" || bareBarkKey.test(firstSegment)) return "bark";
  // A single arbitrary path can be both an ntfy topic and a signed webhook endpoint.
  return "webhook";
}

/** Pure clipboard parsing. DNS, port policy and connection-time validation belong to the sender. */
export function parsePushChannelTargetInput(raw: string, explicitType?: PushChannelType): PushChannelTargetParseResult {
  if (typeof raw !== "string") return { ok: false, error: "invalid_input" };
  if (explicitType !== undefined && !PushChannelTypeSchema.safeParse(explicitType).success) return { ok: false, error: "invalid_type" };
  const value = raw.trim();
  if (!value) return { ok: false, error: "empty_input" };
  const bareKey = bareBarkKey.test(value) && (explicitType === undefined || explicitType === "bark");
  const address = bareKey ? `${barkPublicOrigin}/${value}` : value;
  const url = parseHttpUrl(address);
  if (!url) return { ok: false, error: "invalid_url" };
  // URL.pathname resolves dot segments; a sample title or body must never change the first-segment device key.
  const path = httpAddress.exec(address)?.[2] ?? "/";
  const [firstSegment = "", ...rest] = path.slice(1).split("/");
  const type = explicitType ?? detectTargetType(url, path, firstSegment);
  const display = { defaultName: url.hostname, endpointSummary: url.origin };
  if (type === "webhook") return { ok: true, ...display, target: { type, url: value } };

  let segment: string;
  try {
    segment = decodeURIComponent(firstSegment);
  } catch {
    return { ok: false, error: type === "bark" ? "invalid_bark_key" : "invalid_ntfy_topic" };
  }
  if (type === "bark") {
    if (!barkDeviceKey.safeParse(segment).success) return { ok: false, error: "invalid_bark_key" };
    // Bark's sample links may append a title, body and options after the device key.
    return { ok: true, ...display, target: { type, serverOrigin: url.origin, deviceKey: segment } };
  }
  if (rest.length > 1 || rest.some(Boolean) || !ntfyTopic.safeParse(segment).success) {
    return { ok: false, error: "invalid_ntfy_topic" };
  }
  return { ok: true, ...display, target: { type, serverOrigin: url.origin, topic: segment } };
}

const channelName = z.string().trim().min(1).regex(/^[^\x00-\x1f\x7f]+$/u);
const categoryFilter = z.array(ApnsPushCategorySchema)
  .refine(categories => new Set(categories).size === categories.length, "Duplicate push category");
const policy = {
  name: channelName,
  enabled: z.boolean(),
  triggerMode: PushChannelTriggerModeSchema,
  // Null inherits the global preview and subscribes to all alert categories, respectively.
  contentPreview: ApnsContentPreviewModeSchema.nullable(),
  categories: categoryFilter.nullable(),
};
const createPolicy = {
  name: channelName.optional(),
  enabled: policy.enabled.default(true),
  triggerMode: policy.triggerMode.default("fallback_when_no_apns"),
  contentPreview: policy.contentPreview.default(null),
  categories: policy.categories.default(null),
};

export const NtfyPushChannelAuthSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bearer"), token: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/) }),
  z.strictObject({
    type: z.literal("basic"),
    username: z.string().regex(/^[^:\x00-\x1f\x7f]+$/u),
    password: z.string().regex(/^[^\x00-\x1f\x7f]+$/u),
  }),
]);
export type NtfyPushChannelAuth = z.infer<typeof NtfyPushChannelAuthSchema>;
const authHeader = z.string().regex(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/);
const signingSecret = z.string().min(1);

// Resolved delivery configurations hold Vault material and must never serve as read responses.
export const BarkPushChannelConfigSchema = barkTarget.extend({ ...policy, barkEncryptKey: barkEncryptKey.optional() });
export type BarkPushChannelConfig = z.infer<typeof BarkPushChannelConfigSchema>;
export const NtfyPushChannelConfigSchema = ntfyTarget.extend({ ...policy, auth: NtfyPushChannelAuthSchema.optional() });
export type NtfyPushChannelConfig = z.infer<typeof NtfyPushChannelConfigSchema>;
export const WebhookPushChannelConfigSchema = webhookTarget.extend({ ...policy, signingSecret, authHeader: authHeader.optional() });
export type WebhookPushChannelConfig = z.infer<typeof WebhookPushChannelConfigSchema>;
export const PushChannelConfigSchema = z.discriminatedUnion("type", [
  BarkPushChannelConfigSchema, NtfyPushChannelConfigSchema, WebhookPushChannelConfigSchema,
]);
export type PushChannelConfig = z.infer<typeof PushChannelConfigSchema>;

type ChannelPreviewSettings = Pick<PushChannelConfig, "contentPreview"> & (
  | Pick<NtfyPushChannelConfig, "type" | "serverOrigin">
  | { type: "bark" | "webhook" }
);

/** The global preview is a ceiling. Public ntfy topics default to at most a title. */
export function resolvePushChannelContentPreview(channel: ChannelPreviewSettings, global: ApnsContentPreviewMode): ApnsContentPreviewMode {
  if (global === "none" || channel.contentPreview === "none") return "none";
  if (global === "title" || channel.contentPreview === "title") return "title";
  if (channel.type === "ntfy" && channel.contentPreview === null
    && /^https?:\/\/ntfy\.sh\.?(?::\d+)?$/i.test(channel.serverOrigin)) return "title";
  return "full";
}

export const PushChannelCreateRequestSchema = z.discriminatedUnion("type", [
  BarkPushChannelConfigSchema.extend(createPolicy),
  NtfyPushChannelConfigSchema.extend(createPolicy),
  // The Hub generates the webhook signing secret.
  WebhookPushChannelConfigSchema.omit({ signingSecret: true }).extend(createPolicy),
]).transform(request => ({
  ...request,
  name: request.name ?? new URL(request.type === "webhook" ? request.url : request.serverOrigin).hostname,
}));
export type PushChannelCreateRequest = z.input<typeof PushChannelCreateRequestSchema>;
export type ParsedPushChannelCreateRequest = z.output<typeof PushChannelCreateRequestSchema>;

const policyPatch = z.strictObject(policy).partial();
export const PushChannelUpdateRequestSchema = z.union([
  // An enable/disable or filter edit carries neither endpoint credentials nor create defaults.
  policyPatch,
  z.discriminatedUnion("type", [
    z.strictObject({
      ...policyPatch.shape, type: barkTarget.shape.type, serverOrigin: endpointOrigin.optional(),
      deviceKey: barkDeviceKey.optional(), barkEncryptKey: barkEncryptKey.nullable().optional(),
    }),
    z.strictObject({
      ...policyPatch.shape, type: ntfyTarget.shape.type, serverOrigin: endpointOrigin.optional(),
      topic: ntfyTopic.optional(), auth: NtfyPushChannelAuthSchema.nullable().optional(),
    }),
    z.strictObject({
      ...policyPatch.shape, type: webhookTarget.shape.type, url: endpointUrl.optional(), authHeader: authHeader.nullable().optional(),
    }),
  ]),
]).refine(patch => Object.entries(patch).some(([key, value]) => key !== "type" && value !== undefined), "Expected a channel change");
export type PushChannelUpdateRequest = z.infer<typeof PushChannelUpdateRequestSchema>;

const failureCode = z.enum(["invalid_target", "outbound_blocked", "vault_unavailable", "transport_error", "timeout", "http_error", "provider_error"]);
const viewFields = {
  ...policy,
  id: z.string().min(1),
  endpointSummary: endpointOrigin,
  ready: z.boolean(),
  updatedAt: timestamp.optional(),
  lastSuccessAt: timestamp.optional(),
  lastErrorAt: timestamp.optional(),
  lastErrorCode: failureCode.optional(),
};
export const PushChannelViewSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...viewFields, type: barkTarget.shape.type, hasDeviceKey: z.boolean(), hasBarkEncryptKey: z.boolean() }),
  z.strictObject({ ...viewFields, type: ntfyTarget.shape.type, authType: z.enum(["none", "bearer", "basic"]) }),
  z.strictObject({ ...viewFields, type: webhookTarget.shape.type, hasSigningSecret: z.boolean(), hasAuthHeader: z.boolean() }),
]);
export type PushChannelView = z.infer<typeof PushChannelViewSchema>;

export const PushChannelTestResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), status: z.int().min(200).max(299) }),
  z.strictObject({ ok: z.literal(false), code: failureCode, status: z.int().min(100).max(599).optional() }),
]);
export type PushChannelTestResponse = z.infer<typeof PushChannelTestResponseSchema>;

const webhookEvent = {
  version: z.literal(1),
  event: ApnsPushCategorySchema,
  eventId: z.uuidv4(),
  timestamp, // Event creation time in Unix milliseconds; stable across retries.
};
const genericBody = z.enum(["You have a new notification.", "你有一条新通知。"]);
const previewFields = { title: z.string(), hubName: z.string().optional(), destination: ApnsPushDestinationSchema.optional() };
export const WebhookPushPayloadV1Schema = z.discriminatedUnion("contentPreview", [
  // Health-sensitive events use the same minimal wire shape as the global "none" setting.
  z.strictObject({ ...webhookEvent, contentPreview: z.literal("none"), title: z.literal("Kulo"), body: genericBody }),
  z.strictObject({ ...webhookEvent, contentPreview: z.literal("title"), ...previewFields, body: genericBody }),
  z.strictObject({ ...webhookEvent, contentPreview: z.literal("full"), ...previewFields, subtitle: z.string().optional(), body: z.string() }),
]);
export type WebhookPushPayloadV1 = z.infer<typeof WebhookPushPayloadV1Schema>;
