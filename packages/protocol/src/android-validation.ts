import { ANDROID_ACTIONS, ANDROID_TOOL_CATALOG, type AndroidAction, type AndroidJsonSchema } from "./android.js";
import { isOneTimeCodeText } from "./assistant.js";

// --- Android Tool Protocol Types ---

export interface AndroidRequest {
  version: 1; hubId: string; deviceId: string; ticketId: string; conversationId: number;
  runEpoch: number; operationId: string; action: AndroidAction; args: Record<string, unknown>; deadline: number;
}
export interface AndroidResult {
  version: 1; operationId: string; ticketId: string; runEpoch: number; action: AndroidAction;
  status: "running" | "completed" | "failed" | "cancelled" | "unknown"; data?: unknown; error?: { code: string; message: string };
}
export interface AndroidEnvStatus {
  version: 1; catalogVersion: 3; enabled: boolean; paused: boolean; revision: number; grants: string[];
  capabilities: Array<{ action: AndroidAction; available: boolean; reason?: string }>;
  active?: { ticketId: string; runEpoch: number; operationId: string; action: AndroidAction; state: string };
  resources?: Array<{ ticketId: string; kind: string; id: string; state: string }>;
}
export interface AndroidCancel { version: 1; controlId: string; ticketId: string; runEpoch: number; reason: string }
export interface AndroidControlResult {
  version: 1; controlId: string; ticketId: string; runEpoch: number;
  quiescent: boolean; epochQuiescent?: boolean; resourcesRetained?: boolean; error?: string;
}
export interface AndroidOperationPolicy { permissions: readonly string[]; mutating: boolean; screen: boolean; cleanup: boolean; localStatus: boolean }

export const ANDROID_MAX_RESULT = 1024 * 1024;
export const ANDROID_MAX_REQUEST = 128 * 1024;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const actionSet = new Set<string>(ANDROID_ACTIONS);
const toolByAction = new Map(ANDROID_TOOL_CATALOG.map((tool) => [tool.action, tool]));
const DATA_REF_ACTIONS = new Set(["sensor", "location", "infrared", "bluetooth", "wifi", "cellular", "network_probe", "nfc", "nfc_emulation", "device_shortcut"]);

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const only = (v: Record<string, unknown>, fields: readonly string[]) => Object.keys(v).every((k) => fields.includes(k));
const id = (v: unknown): v is string => typeof v === "string" && identifier.test(v);
const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown, limit: number): v is string => typeof v === "string" && v.length <= limit && !v.includes("\0");

function boundedJson(value: unknown, limit: number): boolean {
  const ancestors = new Set<object>();
  let size = 0, nodes = 0;
  const walk = (item: unknown, depth: number): boolean => {
    if (++nodes > 20_000 || depth > 24 || size > limit) return false;
    if (item === null || typeof item === "boolean") { size += 5; return true; }
    if (typeof item === "number") { size += 24; return Number.isFinite(item); }
    if (typeof item === "string") { size += item.length; return size <= limit; }
    if (typeof item !== "object" || !item || ancestors.has(item)) return false;
    if (!Array.isArray(item) && !object(item)) return false;
    ancestors.add(item);
    const ok = Array.isArray(item)
      ? item.length <= 4096 && item.every((e) => walk(e, depth + 1))
      : Object.entries(item).every(([k, e]) => { size += k.length; return walk(e, depth + 1); });
    ancestors.delete(item);
    return ok;
  };
  try { return walk(value, 0) && new TextEncoder().encode(JSON.stringify(value)).byteLength <= limit; } catch { return false; }
}

function matches(schema: AndroidJsonSchema, value: unknown, depth = 0): boolean {
  if (depth > 20) return false;
  if (!schema.type && !schema.anyOf) return boundedJson(value, ANDROID_MAX_REQUEST);
  if (schema.anyOf) return schema.anyOf.some((branch) => matches(branch, value, depth + 1));
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) return false;
  switch (schema.type) {
    case "null": return value === null;
    case "string": return typeof value === "string" && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? 32_000) && !value.includes("\0");
    case "boolean": return typeof value === "boolean";
    case "integer":
    case "number": return typeof value === "number" && Number.isFinite(value) && (schema.type !== "integer" || Number.isSafeInteger(value)) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "array": return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? 1000) && !!schema.items && value.every((e) => matches(schema.items!, e, depth + 1));
    case "object": {
      if (!object(value)) return false;
      const props = schema.properties ?? {};
      return Object.keys(value).length <= (schema.maxProperties ?? 256)
        && (schema.required ?? []).every((k) => Object.hasOwn(value, k))
        && Object.keys(value).every((k) => Object.hasOwn(props, k) ? matches(props[k]!, value[k], depth + 1) : typeof schema.additionalProperties === "object" && matches(schema.additionalProperties, value[k], depth + 1));
    }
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
  let op = typeof args[tool.permissionSelector ?? "operation"] === "string" ? String(args[tool.permissionSelector ?? "operation"]) : tool.defaultOperation ?? "";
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

export function isAndroidRequest(v: unknown): v is AndroidRequest {
  return object(v) && only(v, ["version", "hubId", "deviceId", "ticketId", "conversationId", "runEpoch", "operationId", "action", "args", "deadline"])
    && v.version === 1 && id(v.hubId) && id(v.deviceId) && id(v.ticketId) && integer(v.conversationId) && integer(v.runEpoch)
    && id(v.operationId) && integer(v.deadline) && v.deadline > 0 && isAndroidAction(v.action) && isAndroidArgs(v.action, v.args) && boundedJson(v, ANDROID_MAX_REQUEST);
}

const isAndroidError = (v: unknown): v is AndroidResult["error"] => object(v) && only(v, ["code", "message"]) && id(v.code) && text(v.message, 2000);

export function isAndroidResult(v: unknown, req: AndroidRequest): v is AndroidResult {
  if (!object(v) || !only(v, ["version", "operationId", "ticketId", "runEpoch", "action", "status", "data", "error"]) || !boundedJson(v, ANDROID_MAX_RESULT)) return false;
  if (v.version !== 1 || v.operationId !== req.operationId || v.ticketId !== req.ticketId || v.runEpoch !== req.runEpoch || v.action !== req.action
    || !["running", "completed", "failed", "cancelled", "unknown"].includes(String(v.status))) return false;
  if (v.error !== undefined && !isAndroidError(v.error)) return false;
  if ((v.status === "running" || v.status === "completed") && v.error !== undefined) return false;
  return v.status !== "failed" || v.error !== undefined;
}

export function isAndroidEnvStatus(v: unknown): v is AndroidEnvStatus {
  if (!object(v) || !only(v, ["version", "catalogVersion", "enabled", "paused", "revision", "grants", "capabilities", "active", "resources"]) || !boundedJson(v, ANDROID_MAX_RESULT)) return false;
  if (v.version !== 1 || v.catalogVersion !== 3 || typeof v.enabled !== "boolean" || typeof v.paused !== "boolean" || !integer(v.revision)
    || !Array.isArray(v.grants) || v.grants.length > 64 || !v.grants.every((g) => typeof g === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(g))
    || new Set(v.grants).size !== v.grants.length || !Array.isArray(v.capabilities) || v.capabilities.length > ANDROID_ACTIONS.length) return false;
  const actions = new Set<string>();
  for (const item of v.capabilities) {
    if (!object(item) || !only(item, ["action", "available", "reason"]) || !isAndroidAction(item.action) || typeof item.available !== "boolean"
      || (item.reason !== undefined && !text(item.reason, 2000)) || actions.has(item.action)) return false;
    actions.add(item.action);
  }
  if (v.resources !== undefined && (!Array.isArray(v.resources) || v.resources.length > 64 || v.resources.some((r) =>
    !object(r) || !only(r, ["ticketId", "kind", "id", "state"]) || !id(r.ticketId) || !id(r.id) || !id(r.kind) || !text(r.state, 64) || !r.state.length))) return false;
  const a = v.active;
  return a === undefined || (object(a) && only(a, ["ticketId", "runEpoch", "operationId", "action", "state"]) && id(a.ticketId) && integer(a.runEpoch) && id(a.operationId) && isAndroidAction(a.action) && text(a.state, 64) && a.state.length > 0);
}

export const isAndroidCancel = (v: unknown): v is AndroidCancel =>
  object(v) && only(v, ["version", "controlId", "ticketId", "runEpoch", "reason"]) && v.version === 1
  && id(v.controlId) && id(v.ticketId) && integer(v.runEpoch) && text(v.reason, 2000) && boundedJson(v, ANDROID_MAX_REQUEST);

export const isAndroidControlResult = (v: unknown): v is AndroidControlResult =>
  object(v) && only(v, ["version", "controlId", "ticketId", "runEpoch", "quiescent", "epochQuiescent", "resourcesRetained", "error"])
  && v.version === 1 && id(v.controlId) && id(v.ticketId) && integer(v.runEpoch) && typeof v.quiescent === "boolean"
  && (v.epochQuiescent === undefined || typeof v.epochQuiescent === "boolean")
  && (v.resourcesRetained === undefined || typeof v.resourcesRetained === "boolean")
  && (v.resourcesRetained !== true || (v.epochQuiescent === true && v.quiescent === false))
  && (v.error === undefined || text(v.error, 2000)) && boundedJson(v, ANDROID_MAX_REQUEST);

// --- Android Notification Classification ---

export interface AndroidNotificationDecision {
  action: "retain" | "clear" | "collect" | "notify"; title?: string; text?: string; groupKey?: string;
  important?: boolean; advertisement?: boolean; repeatMinutes?: number; clearAfterHours?: number;
}
export interface AndroidNotificationClassification {
  version: 1; requestId: string; bindingId: string; hubId: string; deviceId: string; ruleRevision: number;
  notificationId: string; notificationVersion: string; ruleText: string; defaultRule: boolean;
  notification: {
    packageName: string; appName: string; title: string; text: string; subtext: string;
    postedAtMs: number; channelId: string; category: string; ongoing: boolean; clearable: boolean; groupSummary: boolean;
  };
}
export interface AndroidNotificationClassificationResult {
  version: 1; requestId: string; bindingId: string; hubId: string; deviceId: string; ruleRevision: number;
  notificationId: string; notificationVersion: string; decisionId: string; decision?: AndroidNotificationDecision; error?: string;
}

const NOTIF_IDENTITY_KEYS = ["version", "requestId", "bindingId", "hubId", "deviceId", "ruleRevision", "notificationId", "notificationVersion"];
const hasNotifIdentity = (v: Record<string, unknown>) =>
  v.version === 1 && id(v.requestId) && id(v.bindingId) && id(v.hubId) && id(v.deviceId) && integer(v.ruleRevision) && hash(v.notificationId) && hash(v.notificationVersion);

export function isAndroidNotificationDecision(v: unknown): v is AndroidNotificationDecision {
  if (!object(v) || !only(v, ["action", "title", "text", "groupKey", "important", "advertisement", "repeatMinutes", "clearAfterHours"])
    || !["retain", "clear", "collect", "notify"].includes(String(v.action))) return false;
  for (const k of ["title", "text", "groupKey"]) if (v[k] !== undefined && !text(v[k], k === "text" ? 1000 : 160)) return false;
  for (const k of ["important", "advertisement"]) {
    if (v[k] !== undefined && (typeof v[k] !== "boolean" || (v[k] === true && v.action !== (k === "important" ? "retain" : "clear")))) return false;
  }
  return (v.repeatMinutes === undefined || (integer(v.repeatMinutes) && v.repeatMinutes <= 1440))
    && (v.clearAfterHours === undefined || (integer(v.clearAfterHours) && v.clearAfterHours <= 720));
}

export function isAndroidNotificationClassification(v: unknown): v is AndroidNotificationClassification {
  if (!object(v) || !only(v, [...NOTIF_IDENTITY_KEYS, "ruleText", "defaultRule", "notification"]) || !hasNotifIdentity(v)
    || !text(v.ruleText, 24_000) || !v.ruleText.trim() || typeof v.defaultRule !== "boolean" || !object(v.notification)) return false;
  const n = v.notification;
  if (!only(n, ["packageName", "appName", "title", "text", "subtext", "postedAtMs", "channelId", "category", "ongoing", "clearable", "groupSummary"])
    || !text(n.packageName, 255) || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(n.packageName)
    || !text(n.appName, 255) || !text(n.title, 1000) || !text(n.text, 4000) || !text(n.subtext, 1000)
    || !integer(n.postedAtMs) || !text(n.channelId, 255) || !text(n.category, 80)
    || typeof n.ongoing !== "boolean" || typeof n.clearable !== "boolean" || typeof n.groupSummary !== "boolean") return false;
  try { return new TextEncoder().encode(JSON.stringify(v)).length <= 128 * 1024; } catch { return false; }
}

export function isProtectedAndroidNotification(item: AndroidNotificationClassification["notification"]): boolean {
  return item.ongoing || !item.clearable || item.groupSummary
    || ["call", "alarm", "service", "sys", "navigation", "transport", "emergency"].includes(item.category)
    || /^(?:android|com\.android\.(?:systemui|phone|server\.telecom|permissioncontroller|settings)|com\.google\.android\.permissioncontroller|com\.miui\.securitycenter|io\.kulo\.app(?:\.dev)?)$/.test(item.packageName)
    || isOneTimeCodeText(`${item.title}\n${item.text}\n${item.subtext}`);
}

export function isAndroidNotificationClassificationResult(v: unknown, req?: AndroidNotificationClassification): v is AndroidNotificationClassificationResult {
  if (!object(v) || !only(v, [...NOTIF_IDENTITY_KEYS, "decisionId", "decision", "error"]) || !hasNotifIdentity(v) || !id(v.decisionId)
    || (v.decision === undefined) === (v.error === undefined)
    || (v.decision !== undefined && !isAndroidNotificationDecision(v.decision))
    || (v.error !== undefined && !id(v.error))) return false;
  return !req || NOTIF_IDENTITY_KEYS.every((k) => v[k] === (req as unknown as Record<string, unknown>)[k]);
}
