import { z } from "zod";
import { ANDROID_ACTIONS, ANDROID_TOOL_CATALOG, type AndroidAction, type AndroidJsonSchema } from "./android.js";
import { isOneTimeCodeText } from "./assistant.js";
import { count } from "./zod-common.js";

export interface AndroidOperationPolicy {
  permissions: readonly string[]; mutating: boolean; screen: boolean; cleanup: boolean; localStatus: boolean;
}
export const ANDROID_MAX_RESULT = 1024 * 1024;
export const ANDROID_MAX_REQUEST = 128 * 1024;
// The first digest scopes retries to a single MCP session. The second lets a
// live run detect a reconnect reusing an unresolved request number. Neither
// the session token nor the client's raw request ID crosses the Env bridge.
export const androidMcpCallId = (scope: string, request: string) => scope + ":" + request;
export const androidMcpRequestDigest = (callId: string) => /^[a-f0-9]{64}:[a-f0-9]{64}$/.test(callId) ? callId.slice(65) : undefined;
const actionSet = new Set<string>(ANDROID_ACTIONS);
const toolByAction = new Map(ANDROID_TOOL_CATALOG.map((tool) => [tool.action, tool]));
const DATA_REF_ACTIONS = new Set(
  "sensor location infrared bluetooth wifi cellular network_probe nfc nfc_emulation device_shortcut".split(" "),
);
const isPlainObj = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function boundedJson(value: unknown, limit: number): boolean {
  const ancestors = new Set<object>();
  let size = 0;
  let nodes = 0;
  const walk = (item: unknown, depth: number): boolean => {
    if (++nodes > 20_000 || depth > 24 || size > limit) return false;
    if (item === null || typeof item === "boolean") return Boolean((size += 5));
    if (typeof item === "number") return Boolean((size += 24)) && Number.isFinite(item);
    if (typeof item === "string") return (size += item.length) <= limit;
    if (typeof item !== "object" || !item || ancestors.has(item)) return false;
    if (!Array.isArray(item) && !isPlainObj(item)) return false;
    ancestors.add(item);
    const ok = Array.isArray(item)
      ? item.length <= 4096 && item.every((e) => walk(e, depth + 1))
      : Object.entries(item).every(([k, e]) => ((size += k.length), walk(e, depth + 1)));
    ancestors.delete(item);
    return ok;
  };
  try {
    return walk(value, 0) && new TextEncoder().encode(JSON.stringify(value)).byteLength <= limit;
  } catch {
    return false;
  }
}

function matches(schema: AndroidJsonSchema, value: unknown, depth = 0): boolean {
  if (depth > 20) return false;
  if (!schema.type && !schema.anyOf) return boundedJson(value, ANDROID_MAX_REQUEST);
  if (schema.anyOf) return schema.anyOf.some((branch) => matches(branch, value, depth + 1));
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) return false;
  if (schema.type === "null") return value === null;
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "string") {
    return typeof value === "string" && value.length >= (schema.minLength ?? 0)
      && value.length <= (schema.maxLength ?? 32_000) && !value.includes("\0");
  }
  if (schema.type === "integer" || schema.type === "number") {
    return typeof value === "number" && Number.isFinite(value)
      && (schema.type !== "integer" || Number.isSafeInteger(value))
      && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  }
  if (schema.type === "array") {
    return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? 1000)
      && !!schema.items && value.every((e) => matches(schema.items!, e, depth + 1));
  }
  if (schema.type === "object" && isPlainObj(value)) {
    const props = schema.properties ?? {};
    return Object.keys(value).length <= (schema.maxProperties ?? 256)
      && (schema.required ?? []).every((k) => Object.hasOwn(value, k))
      && Object.keys(value).every((k) =>
        Object.hasOwn(props, k)
          ? matches(props[k]!, value[k], depth + 1)
          : typeof schema.additionalProperties === "object" && matches(schema.additionalProperties, value[k], depth + 1),
      );
  }
  return false;
}

export const isAndroidAction = (value: unknown): value is AndroidAction => typeof value === "string" && actionSet.has(value);
export const isAndroidArgs = (action: AndroidAction, value: unknown): value is Record<string, unknown> => {
  const tool = toolByAction.get(action);
  return !!tool && boundedJson(value, ANDROID_MAX_REQUEST) && matches(tool.parameters, value);
};

export function androidOperationPolicy(action: AndroidAction, args: Record<string, unknown>): AndroidOperationPolicy {
  const tool = toolByAction.get(action);
  if (!tool || !isAndroidArgs(action, args)) throw new Error("Invalid Android operation arguments");
  const selector = tool.permissionSelector ?? "operation";
  let op = typeof args[selector] === "string" ? String(args[selector]) : tool.defaultOperation ?? "";
  if (action === "process_memory" && op === "open") op = args.mode === "read_write" ? "open_read_write" : "open_read_only";
  const permissions = new Set(tool.operationPermissions?.[op] ?? tool.permissions);
  for (const [flag, extra] of Object.entries(tool.booleanPermissions ?? {})) {
    if (args[flag] === true) for (const p of extra) permissions.add(p);
  }
  if (action === "sensor" && args.operation !== "list") {
    if ([18, 19].includes(Number(args.sensorType))) permissions.add("sensorsActivity");
    if ([21, 31].includes(Number(args.sensorType))) permissions.add("sensorsBody");
  }
  if (DATA_REF_ACTIONS.has(action) && typeof args.dataRef === "string") permissions.add("deviceDataRead");
  if (action === "device_shortcut" && args.operation === "create") {
    const p = { infrared: "infrared", nfc_emulation: "nfcEmulation", device_data: "deviceDataRead" }[String(args.target)];
    if (p) permissions.add(p);
  }
  return {
    permissions: [...permissions], mutating: tool.mutating && !tool.readOnlyOperations?.includes(op),
    screen: tool.screen, cleanup: Boolean(tool.cleanup || tool.cleanupOperations?.includes(op)),
    localStatus: Boolean(tool.localStatus || tool.localStatusOperations?.includes(op)),
  };
}

// --- Android Tool Protocol Schemas & Validators ---

const idS = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
const hashS = z.string().regex(/^[a-f0-9]{64}$/);
const textS = (max: number, min = 0) => z.string().min(min).max(max).refine((s) => !s.includes("\0"));
const actionS = z.custom<AndroidAction>(isAndroidAction);
const v1 = z.literal(1);
const ctrlBase = { version: v1, controlId: idS, ticketId: idS, runEpoch: count };
const checkBounded = <T>(schema: z.ZodType<T>, limit: number) => (v: unknown): v is T =>
  boundedJson(v, limit) && schema.safeParse(v).success;

const AndroidRequestSchema = z.strictObject({
  version: v1, hubId: idS, deviceId: idS, ticketId: idS, conversationId: count, runEpoch: count,
  operationId: idS, action: actionS, args: z.custom<Record<string, unknown>>(isPlainObj), deadline: count.min(1),
  quietEventId: z.string().regex(/^quiet-urgent:[0-9a-f]{64}$/).optional(),
}).refine((v) => (v.quietEventId === undefined || v.action === "notify") && isAndroidArgs(v.action, v.args));
export type AndroidRequest = z.infer<typeof AndroidRequestSchema>;
const AndroidResultSchema = z.strictObject({
  version: v1, operationId: idS, ticketId: idS, runEpoch: count, action: actionS,
  status: z.enum(["running", "completed", "failed", "cancelled", "unknown"]),
  data: z.unknown().optional(), error: z.strictObject({ code: idS, message: textS(2000) }).optional(),
}).refine((v) => !((v.status === "running" || v.status === "completed") && v.error !== undefined) && (v.status !== "failed" || v.error !== undefined));
export type AndroidResult = z.infer<typeof AndroidResultSchema>;
const AndroidEnvStatusSchema = z.strictObject({
  version: v1, catalogVersion: z.literal(3), enabled: z.boolean(), paused: z.boolean(), revision: count,
  grants: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)).max(64).refine((g) => new Set(g).size === g.length),
  capabilities: z.array(z.strictObject({ action: actionS, available: z.boolean(), reason: textS(2000).optional() }))
    .max(ANDROID_ACTIONS.length).refine((cs) => new Set(cs.map((c) => c.action)).size === cs.length),
  active: z.strictObject({ ticketId: idS, runEpoch: count, operationId: idS, action: actionS, state: textS(64, 1) }).optional(),
  resources: z.array(z.strictObject({ ticketId: idS, kind: idS, id: idS, state: textS(64, 1) })).max(64).optional(),
});
export type AndroidEnvStatus = z.infer<typeof AndroidEnvStatusSchema>;
const AndroidCancelSchema = z.strictObject({ ...ctrlBase, reason: textS(2000) });
export type AndroidCancel = z.infer<typeof AndroidCancelSchema>;
const AndroidControlResultSchema = z.strictObject({
  ...ctrlBase, quiescent: z.boolean(), epochQuiescent: z.boolean().optional(),
  resourcesRetained: z.boolean().optional(), error: textS(2000).optional(),
}).refine((v) => v.resourcesRetained !== true || (v.epochQuiescent === true && v.quiescent === false));
export type AndroidControlResult = z.infer<typeof AndroidControlResultSchema>;

export const isAndroidRequest = checkBounded(AndroidRequestSchema, ANDROID_MAX_REQUEST);
export const isAndroidEnvStatus = checkBounded(AndroidEnvStatusSchema, ANDROID_MAX_RESULT);
export const isAndroidCancel = checkBounded(AndroidCancelSchema, ANDROID_MAX_REQUEST);
export const isAndroidControlResult = checkBounded(AndroidControlResultSchema, ANDROID_MAX_REQUEST);
export function isAndroidResult(v: unknown, req: AndroidRequest): v is AndroidResult {
  if (!boundedJson(v, ANDROID_MAX_RESULT)) return false;
  const parsed = AndroidResultSchema.safeParse(v);
  if (!parsed.success) return false;
  const r = parsed.data;
  return r.operationId === req.operationId && r.ticketId === req.ticketId && r.runEpoch === req.runEpoch && r.action === req.action;
}

/** Policy denial is a terminal non-delivery, never a lost transport receipt. */
export function suppressedAndroidNotification(request: AndroidRequest): AndroidResult {
  const { operationId, ticketId, runEpoch, action } = request;
  return { version: 1, operationId, ticketId, runEpoch, action, status: "cancelled",
    data: { sent: false, skippedReason: "quiet_hours" } };
}

// --- Android Notification Classification ---

const notifIdentityShape = {
  version: v1, requestId: idS, bindingId: idS, hubId: idS, deviceId: idS,
  ruleRevision: count, notificationId: hashS, notificationVersion: hashS,
};
const NOTIF_IDENTITY_KEYS = Object.keys(notifIdentityShape) as Array<keyof typeof notifIdentityShape>;
const AndroidNotificationDecisionSchema = z.strictObject({
  action: z.enum(["retain", "clear", "collect", "notify"]),
  title: textS(160).optional(), text: textS(1000).optional(), groupKey: textS(160).optional(),
  important: z.boolean().optional(), advertisement: z.boolean().optional(),
  repeatMinutes: count.max(1440).optional(), clearAfterHours: count.max(720).optional(),
}).refine((v) => (v.important !== true || v.action === "retain") && (v.advertisement !== true || v.action === "clear"));
export type AndroidNotificationDecision = z.infer<typeof AndroidNotificationDecisionSchema>;
const AndroidNotificationClassificationSchema = z.strictObject({
  ...notifIdentityShape,
  ruleText: textS(24_000).refine((s) => s.trim().length > 0), defaultRule: z.boolean(),
  notification: z.strictObject({
    packageName: textS(255).regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/),
    appName: textS(255), title: textS(1000), text: textS(4000), subtext: textS(1000),
    postedAtMs: count, channelId: textS(255), category: textS(80),
    ongoing: z.boolean(), clearable: z.boolean(), groupSummary: z.boolean(),
  }),
});
export type AndroidNotificationClassification = z.infer<typeof AndroidNotificationClassificationSchema>;
const AndroidNotificationClassificationResultSchema = z.strictObject({
  ...notifIdentityShape, decisionId: idS,
  decision: AndroidNotificationDecisionSchema.optional(), error: idS.optional(),
}).refine((v) => (v.decision === undefined) !== (v.error === undefined));
export type AndroidNotificationClassificationResult = z.infer<typeof AndroidNotificationClassificationResultSchema>;

export const isAndroidNotificationDecision = (v: unknown): v is AndroidNotificationDecision =>
  isPlainObj(v) && AndroidNotificationDecisionSchema.safeParse(v).success;
export const isAndroidNotificationClassification = checkBounded(AndroidNotificationClassificationSchema, ANDROID_MAX_REQUEST);
export const isProtectedAndroidNotification = (item: AndroidNotificationClassification["notification"]): boolean =>
  item.ongoing || !item.clearable || item.groupSummary
  || ["call", "alarm", "service", "sys", "navigation", "transport", "emergency"].includes(item.category)
  || /^(?:android|com\.android\.(?:systemui|phone|server\.telecom|permissioncontroller|settings)|com\.google\.android\.permissioncontroller|com\.miui\.securitycenter|io\.kulo\.app(?:\.dev)?)$/.test(item.packageName)
  || isOneTimeCodeText(`${item.title}\n${item.text}\n${item.subtext}`);
export function isAndroidNotificationClassificationResult(
  v: unknown,
  req?: AndroidNotificationClassification,
): v is AndroidNotificationClassificationResult {
  if (!isPlainObj(v) || (v.decision !== undefined && !isPlainObj(v.decision))) return false;
  if (!AndroidNotificationClassificationResultSchema.safeParse(v).success) return false;
  return !req || NOTIF_IDENTITY_KEYS.every((k) => v[k] === req[k]);
}
