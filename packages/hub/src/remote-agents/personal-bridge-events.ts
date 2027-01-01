import { createHmac, randomBytes, randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "../core/errors.js";
import { hubFetch, readBoundedResponseText } from "../core/http-client.js";
import { isRecord } from "../core/validation.js";
import { validateTargetUrl } from "../net-policy.js";
import { safeEqualHex, sha256Hex, signStandardWebhook, verifyHmacSha256Signature } from "./personal-bridge-protocol.js";
import { remoteUrlPolicy } from "./types.js";

const MIN_SUB_TTL_MS = 60_000;
const MAX_SUB_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_SUB_TTL_MS = 24 * 60 * 60_000;

export class McpJsonRpcError extends Error {
  readonly rpcCode: number;
  readonly data?: Record<string, unknown>;

  constructor(rpcCode: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "McpJsonRpcError";
    this.rpcCode = rpcCode;
    this.data = data;
  }
}

export const PERSONAL_BRIDGE_MCP_EVENTS_CATALOG = [
  {
    name: "message.received",
    description: "Fires immediately when the user sends a message or instruction from Kulo to this Personal Bot.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        message_id: { type: "string" },
        task_id: { type: "string" },
        run_id: { type: "string" },
        account_id: { type: "string" },
        agent_kind: { type: "string" },
        title: { type: "string" },
        text: { type: "string" },
        mcp_url: { type: "string" },
        sent_at: { type: "number" },
      },
      required: ["task_id", "account_id", "text", "sent_at"],
      additionalProperties: false,
    },
  },
  {
    name: "task.available",
    description: "Fires when a new asynchronous Kulo task is assigned to this Personal Bot.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        run_id: { type: "string" },
        account_id: { type: "string" },
        agent_kind: { type: "string" },
        title: { type: "string" },
        text: { type: "string" },
        mcp_url: { type: "string" },
        sent_at: { type: "number" },
      },
      required: ["task_id", "run_id", "account_id", "title", "sent_at"],
      additionalProperties: false,
    },
  },
  {
    name: "task.follow_up",
    description: "Fires when the user sends follow-up instructions for an active Kulo task.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        run_id: { type: "string" },
        account_id: { type: "string" },
        agent_kind: { type: "string" },
        title: { type: "string" },
        text: { type: "string" },
        mcp_url: { type: "string" },
        sent_at: { type: "number" },
      },
      required: ["task_id", "run_id", "account_id", "sent_at"],
      additionalProperties: false,
    },
  },
  {
    name: "task.cancelled",
    description: "Fires when a Kulo task assigned to this Personal Bot is cancelled.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        run_id: { type: "string" },
        account_id: { type: "string" },
        agent_kind: { type: "string" },
        title: { type: "string" },
        sent_at: { type: "number" },
      },
      required: ["task_id", "run_id", "account_id", "sent_at"],
      additionalProperties: false,
    },
  },
] as const;

export const PERSONAL_BRIDGE_MCP_SUPPORTED_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export function buildMcpCapabilities() {
  return {
    tools: {},
    events: {},
    extensions: { "io.modelcontextprotocol/events": {} },
  };
}

export function buildMcpDiscoverResult(version: string) {
  return {
    resultType: "complete",
    supportedVersions: [...PERSONAL_BRIDGE_MCP_SUPPORTED_VERSIONS],
    serverInfo: { name: "kulo-personal-bridge", version },
    capabilities: buildMcpCapabilities(),
  };
}

export function buildMcpInitializeResult(requestedVersion: string, version: string) {
  const protocolVersion = (PERSONAL_BRIDGE_MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requestedVersion)
    ? requestedVersion
    : "2025-03-26";
  return {
    protocolVersion,
    serverInfo: { name: "kulo-personal-bridge", version },
    capabilities: buildMcpCapabilities(),
  };
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_SEP3415_EVENT_BODY_BYTES = 256 * 1024;

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(",")}}`;
}

export function deriveDeterministicSubscriptionId(
  accountId: string,
  callbackUrl: string,
  eventName: string,
  args?: Record<string, unknown>,
): string {
  const key = `${accountId}\0${callbackUrl}\0${eventName}\0${canonicalizeJson(args ?? {})}`;
  return `sub_${sha256Hex(key).slice(0, 24)}`;
}

export function validateSep3415WebhookSecret(raw: string): string {
  const secret = raw.trim();
  if (!secret.startsWith("whsec_")) {
    throw new McpJsonRpcError(-32602, "delivery.secret must start with 'whsec_'.");
  }
  const b64 = secret.slice("whsec_".length);
  if (!b64 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
    throw new McpJsonRpcError(-32602, "delivery.secret must contain valid base64 after 'whsec_'.");
  }
  const decoded = Buffer.from(b64, "base64");
  if (decoded.byteLength < 24 || decoded.byteLength > 64) {
    throw new McpJsonRpcError(-32602, "delivery.secret must decode to 24-64 bytes.");
  }
  return secret;
}

export interface ParsedEventSubscribeInput {
  protocol: "sep3415" | "legacy";
  subscriptionId?: string;
  eventName: string;
  arguments: Record<string, unknown>;
  callbackUrl: string;
  signingSecret?: string;
  events: P.McpBridgeEventType[];
  expiresAt?: number;
  noExpiry?: boolean;
}

export interface ParsedEventUnsubscribeInput {
  protocol: "sep3415" | "id";
  subscriptionId?: string;
  callbackUrl?: string;
  eventName?: string;
  arguments: Record<string, unknown>;
}

const isBridgeEventType = (value: unknown): value is P.McpBridgeEventType =>
  typeof value === "string" && (P.MCP_BRIDGE_EVENT_TYPES as readonly string[]).includes(value);

function parseEmptyFilterArguments(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw) || Object.keys(raw).length > 0) {
    throw new McpJsonRpcError(-32602, "Invalid subscription arguments: this event accepts no filter properties.");
  }
  return {};
}

export function parseEventSubscribeInput(
  params: Record<string, unknown>,
  now: number,
  allowPrivateNetwork?: boolean,
): ParsedEventSubscribeInput {
  const delivery = isRecord(params.delivery) ? params.delivery : undefined;
  const isSep3415 = Boolean(delivery || typeof params.name === "string");

  if (isSep3415) {
    const mode = typeof delivery?.mode === "string" ? delivery.mode.trim().toLowerCase() : "webhook";
    if (mode !== "webhook") {
      throw new McpJsonRpcError(-32026, "Unsupported delivery mode; only 'webhook' is supported.", {
        feature: "deliveryMode",
        value: mode,
      });
    }
    const callbackUrl = typeof delivery?.url === "string" ? delivery.url.trim()
      : typeof params.callback_url === "string" ? params.callback_url.trim()
      : typeof params.callbackUrl === "string" ? params.callbackUrl.trim() : "";
    if (!callbackUrl) throw new McpJsonRpcError(-32602, "Missing required delivery.url.");
    try {
      validateTargetUrl(callbackUrl, remoteUrlPolicy(allowPrivateNetwork));
    } catch (err) {
      throw new McpJsonRpcError(-32602, err instanceof Error ? err.message : "Invalid callback URL.");
    }

    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    let events: P.McpBridgeEventType[];
    if (!rawName || rawName === "*") {
      events = [...P.MCP_BRIDGE_EVENT_TYPES];
    } else if (isBridgeEventType(rawName)) {
      events = [rawName];
    } else {
      throw new McpJsonRpcError(-32023, `Unknown event type: ${rawName}`, { kind: "event" });
    }
    const normalizedArgs = parseEmptyFilterArguments(params.arguments);

    let expiresAt: number | undefined;
    let noExpiry = false;
    if (params.ttlMs === null) {
      noExpiry = true;
    } else if (params.ttlMs === undefined) {
      expiresAt = now + DEFAULT_SUB_TTL_MS;
    } else if (typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs) && params.ttlMs > 0) {
      const ttlMs = Math.max(MIN_SUB_TTL_MS, Math.min(MAX_SUB_TTL_MS, Math.floor(params.ttlMs)));
      expiresAt = now + ttlMs;
    } else {
      throw new McpJsonRpcError(-32602, "Invalid ttlMs: expected positive number or null.");
    }

    const rawSecret = typeof delivery?.secret === "string" && delivery.secret.trim()
      ? delivery.secret.trim()
      : typeof params.secret === "string" && params.secret.trim()
        ? params.secret.trim()
        : typeof params.signing_secret === "string" && params.signing_secret.trim()
          ? params.signing_secret.trim()
          : "";
    if (!rawSecret) {
      throw new McpJsonRpcError(-32602, "Missing required delivery.secret (whsec_...).");
    }
    const signingSecret = validateSep3415WebhookSecret(rawSecret);

    const subscriptionId = typeof params.subscriptionId === "string" && params.subscriptionId.trim()
      ? params.subscriptionId.trim()
      : typeof params.subscription_id === "string" && params.subscription_id.trim()
        ? params.subscription_id.trim()
        : typeof params.id === "string" && params.id.trim()
          ? params.id.trim()
          : undefined;
    return {
      protocol: "sep3415",
      ...(subscriptionId ? { subscriptionId } : {}),
      eventName: rawName || "*",
      arguments: normalizedArgs,
      callbackUrl,
      signingSecret,
      events,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(noExpiry ? { noExpiry } : {}),
    };
  }

  const callbackUrl = typeof params.callback_url === "string" ? params.callback_url.trim()
    : typeof params.callbackUrl === "string" ? params.callbackUrl.trim() : "";
  if (!callbackUrl) throw new KuloHttpError(400, "invalid_subscription", "缺少 callback_url。");
  validateTargetUrl(callbackUrl, remoteUrlPolicy(allowPrivateNetwork));
  const rawEvents = Array.isArray(params.events) ? params.events : [...P.MCP_BRIDGE_EVENT_TYPES];
  const events = [...new Set(rawEvents.filter(isBridgeEventType))];
  if (!events.length) throw new KuloHttpError(400, "invalid_subscription", "未包含有效的订阅事件类型。");
  const signingSecret = typeof params.signing_secret === "string" && params.signing_secret.trim()
    ? params.signing_secret.trim()
    : undefined;
  return { protocol: "legacy", eventName: events.join(","), arguments: {}, callbackUrl, signingSecret, events };
}

export function parseEventUnsubscribeInput(params: Record<string, unknown>): ParsedEventUnsubscribeInput {
  const delivery = isRecord(params.delivery) ? params.delivery : undefined;
  const callbackUrl = typeof delivery?.url === "string" ? delivery.url.trim()
    : typeof params.callbackUrl === "string" ? params.callbackUrl.trim()
    : typeof params.callback_url === "string" ? params.callback_url.trim() : "";
  const eventName = typeof params.name === "string" ? params.name.trim() : "";
  const subscriptionId = typeof params.subscriptionId === "string" && params.subscriptionId.trim()
    ? params.subscriptionId.trim()
    : typeof params.subscription_id === "string" && params.subscription_id.trim()
      ? params.subscription_id.trim()
      : typeof params.id === "string" && params.id.trim()
        ? params.id.trim()
        : undefined;

  if (delivery || callbackUrl || eventName) {
    const normalizedArgs = isRecord(params.arguments) ? params.arguments : {};
    return {
      protocol: "sep3415",
      ...(subscriptionId ? { subscriptionId } : {}),
      ...(callbackUrl ? { callbackUrl } : {}),
      ...(eventName ? { eventName } : {}),
      arguments: normalizedArgs,
    };
  }
  return {
    protocol: "id",
    ...(subscriptionId ? { subscriptionId } : {}),
    arguments: {},
  };
}

export async function verifySep3415CallbackEndpoint(opts: {
  callbackUrl: string;
  subscriptionId: string;
  signingSecret?: string;
  now: number;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact: (text: string) => string;
}): Promise<void> {
  const challenge = randomBytes(24).toString("base64url");
  const body = JSON.stringify({ type: "verification", challenge });
  const tsSec = Math.floor(opts.now / 1000);
  const webhookId = `msg_verification_${randomUUID().replace(/-/g, "")}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "webhook-id": webhookId,
    "webhook-timestamp": String(tsSec),
    "x-mcp-subscription-id": opts.subscriptionId,
  };
  if (opts.signingSecret) {
    headers["webhook-signature"] = signStandardWebhook(opts.signingSecret, webhookId, tsSec, body);
  }

  let res: Response;
  try {
    res = await hubFetch(opts.callbackUrl, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      timeoutMs: 10_000,
      baseFetch: opts.baseFetch,
      policy: remoteUrlPolicy(opts.allowPrivateNetwork),
      redact: opts.redact,
    });
  } catch (err) {
    const msg = opts.redact(err instanceof Error ? err.message : String(err));
    const reason = /timeout|abort/i.test(msg) ? "timeout"
      : /tls|cert|ssl/i.test(msg) ? "tls_error" : "connection_refused";
    throw new McpJsonRpcError(-32015, `Callback verification failed: ${msg}`, { reason });
  }

  if (!res.ok) {
    const reason = res.status >= 400 && res.status < 500 ? "http_4xx" : "http_5xx";
    throw new McpJsonRpcError(-32015, `Callback verification returned HTTP ${res.status}.`, {
      reason,
      status: res.status,
    });
  }

  let parsed: unknown;
  try {
    const text = await readBoundedResponseText(res, 8_192);
    parsed = JSON.parse(text || "{}");
  } catch {
    throw new McpJsonRpcError(-32015, "Callback verification returned invalid JSON.", { reason: "challenge_failed" });
  }
  const echoed = isRecord(parsed) && typeof parsed.challenge === "string" ? parsed.challenge.trim() : "";
  if (!echoed || !safeEqualHex(echoed, challenge)) {
    throw new McpJsonRpcError(-32015, "Callback verification challenge mismatch.", { reason: "challenge_failed" });
  }
}

export interface BridgeEventDeliveryPayloadInput {
  eventId?: string;
  eventType: P.McpBridgeEventType;
  taskId: string;
  runId: string;
  accountId: string;
  agentKind: P.ExternalAgentKind;
  title: string;
  text?: string;
  messageId?: string;
  mcpUrl?: string;
  now: number;
}

function buildSep3415EventData(input: BridgeEventDeliveryPayloadInput, textOverride?: string): Record<string, unknown> {
  const text = textOverride ?? input.text;
  if (input.eventType === "task.cancelled") {
    return {
      task_id: input.taskId,
      run_id: input.runId,
      account_id: input.accountId,
      agent_kind: input.agentKind,
      title: input.title,
      sent_at: input.now,
    };
  }
  if (input.eventType === "message.received") {
    return {
      ...(input.messageId ? { message_id: input.messageId } : {}),
      task_id: input.taskId,
      run_id: input.runId,
      account_id: input.accountId,
      agent_kind: input.agentKind,
      title: input.title,
      text: text ?? "",
      ...(input.mcpUrl ? { mcp_url: input.mcpUrl } : {}),
      sent_at: input.now,
    };
  }
  return {
    task_id: input.taskId,
    run_id: input.runId,
    account_id: input.accountId,
    agent_kind: input.agentKind,
    title: input.title,
    ...(text !== undefined ? { text } : {}),
    ...(input.mcpUrl ? { mcp_url: input.mcpUrl } : {}),
    sent_at: input.now,
  };
}

export function buildEventDeliveryRequest(
  sub: Readonly<P.McpEventSubscriptionRecord>,
  input: BridgeEventDeliveryPayloadInput,
  secret?: string,
  previousSecret?: string,
): { eventId: string; headers: Record<string, string>; body: string } {
  const tsSec = Math.floor(input.now / 1000);
  const eventId = input.eventId ?? `evt_${randomUUID().replace(/-/g, "")}`;
  const isSep3415 = sub.protocol === "sep3415";

  let body: string;
  if (isSep3415) {
    const serialize = (textOverride?: string) => JSON.stringify({
      eventId,
      name: input.eventType,
      timestamp: new Date(input.now).toISOString(),
      data: buildSep3415EventData(input, textOverride),
      cursor: null,
    });
    body = serialize();
    if (Buffer.byteLength(body, "utf8") > MAX_SEP3415_EVENT_BODY_BYTES && typeof input.text === "string") {
      // Bound payload strictly under OpenAI's 256 KiB ceiling while preserving schema conformance.
      let maxChars = Math.min(input.text.length, 64_000);
      while (maxChars > 0) {
        body = serialize(`${input.text.slice(0, maxChars)}…`);
        if (Buffer.byteLength(body, "utf8") <= MAX_SEP3415_EVENT_BODY_BYTES) break;
        maxChars = Math.floor(maxChars / 2);
      }
      if (Buffer.byteLength(body, "utf8") > MAX_SEP3415_EVENT_BODY_BYTES) body = serialize("");
    }
  } else {
    body = JSON.stringify({
      event: input.eventType,
      eventId,
      ...(input.messageId ? { message_id: input.messageId } : {}),
      task_id: input.taskId,
      run_id: input.runId,
      account_id: input.accountId,
      agent_kind: input.agentKind,
      title: input.title,
      ...(input.text ? { text: input.text } : {}),
      ...(input.mcpUrl ? { mcp_url: input.mcpUrl } : {}),
      timestamp: input.now,
    });
  }

  const webhookId = isSep3415 ? eventId : `msg_${randomUUID().replace(/-/g, "")}`;
  const headers: Record<string, string> = isSep3415
    ? {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(tsSec),
        "x-mcp-subscription-id": sub.id,
      }
    : {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(tsSec),
        "x-mcp-subscription-id": sub.id,
        "x-kulo-bridge-event": input.eventType,
        "x-kulo-bridge-timestamp": String(tsSec),
      };
  if (secret) {
    const primarySig = signStandardWebhook(secret, webhookId, tsSec, body);
    const rotatedSig = isSep3415 && previousSecret && previousSecret !== secret
      ? signStandardWebhook(previousSecret, webhookId, tsSec, body)
      : undefined;
    headers["webhook-signature"] = rotatedSig ? `${primarySig} ${rotatedSig}` : primarySig;
    if (!isSep3415) {
      const legacySig = createHmac("sha256", secret).update(`${tsSec}.${body}`).digest("hex");
      headers["x-kulo-bridge-signature"] = `sha256=${legacySig}`;
    }
  }
  return { eventId, headers, body };
}

const VERIFY_CACHE_TTL_MS = 15 * 60_000;
const SECRET_ROTATION_WINDOW_MS = 5 * 60_000;
const DELIVERY_RETRY_DELAYS_MS = [250, 1_000] as const;

export class PersonalBridgeEventStateCache {
  readonly #verifiedCallbacks = new Map<string, number>();
  readonly #rotatedSecrets = new Map<string, { secret: string; expiresAt: number }>();

  isCallbackVerified(accountId: string, callbackUrl: string, signingSecret: string | undefined, now: number): boolean {
    const key = `${accountId}\0${callbackUrl}\0${sha256Hex(signingSecret ?? "")}`;
    return (this.#verifiedCallbacks.get(key) ?? 0) > now;
  }

  markCallbackVerified(accountId: string, callbackUrl: string, signingSecret: string | undefined, now: number): void {
    const key = `${accountId}\0${callbackUrl}\0${sha256Hex(signingSecret ?? "")}`;
    if (this.#verifiedCallbacks.size >= 256) this.#verifiedCallbacks.clear();
    this.#verifiedCallbacks.set(key, now + VERIFY_CACHE_TTL_MS);
  }

  recordRotatedSecret(subId: string, previousSecret: string, now: number): void {
    this.#rotatedSecrets.set(subId, { secret: previousSecret, expiresAt: now + SECRET_ROTATION_WINDOW_MS });
  }

  getRotatedSecret(subId: string, now: number): string | undefined {
    const entry = this.#rotatedSecrets.get(subId);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.#rotatedSecrets.delete(subId);
      return undefined;
    }
    return entry.secret;
  }

  deleteSubscription(subId: string): void {
    this.#rotatedSecrets.delete(subId);
  }
}

export function findMatchingSubscriptionIdsForUnsubscribe(
  subscriptions: Readonly<Record<string, P.McpEventSubscriptionRecord>>,
  accountId: string,
  parsed: ParsedEventUnsubscribeInput,
): string[] {
  const ids = new Set<string>();
  if (parsed.subscriptionId) ids.add(parsed.subscriptionId);
  if (parsed.protocol === "sep3415" && parsed.callbackUrl) {
    if (parsed.eventName) {
      ids.add(deriveDeterministicSubscriptionId(accountId, parsed.callbackUrl, parsed.eventName, parsed.arguments));
    }
    for (const sub of Object.values(subscriptions)) {
      if (sub.accountId !== accountId || sub.callbackUrl !== parsed.callbackUrl) continue;
      if (!parsed.eventName || parsed.eventName === "*" || sub.events.includes(parsed.eventName as P.McpBridgeEventType)) {
        ids.add(sub.id);
      }
    }
  }
  return [...ids];
}

export async function deliverWebhookWithRetry(opts: {
  sub: Readonly<P.McpEventSubscriptionRecord>;
  input: BridgeEventDeliveryPayloadInput;
  secret?: string;
  previousSecret?: string;
  now: () => number;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact: (text: string) => string;
}): Promise<{ ok: true } | { ok: false; gone: true } | { ok: false; gone: false; error: string }> {
  const eventId = opts.input.eventId ?? `evt_${randomUUID().replace(/-/g, "")}`;
  let lastMessage = "";
  for (let attempt = 0; attempt <= DELIVERY_RETRY_DELAYS_MS.length; attempt += 1) {
    const { headers, body } = buildEventDeliveryRequest(
      opts.sub,
      { ...opts.input, eventId, now: attempt === 0 ? opts.input.now : opts.now() },
      opts.secret,
      opts.previousSecret,
    );
    try {
      const res = await hubFetch(opts.sub.callbackUrl, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        timeoutMs: 10_000,
        baseFetch: opts.baseFetch,
        policy: remoteUrlPolicy(opts.allowPrivateNetwork),
        redact: opts.redact,
      });
      if (res.ok) return { ok: true };
      lastMessage = `Webhook delivery returned HTTP ${res.status}`;
      if (res.status === 410) return { ok: false, gone: true };
      if (res.status === 413 || (res.status >= 400 && res.status < 500 && res.status !== 429)) break;
    } catch (err) {
      lastMessage = opts.redact(err instanceof Error ? err.message : String(err)).slice(0, 300);
    }
    const delayMs = DELIVERY_RETRY_DELAYS_MS[attempt];
    if (delayMs !== undefined) await new Promise((r) => setTimeout(r, delayMs));
  }
  return { ok: false, gone: false, error: lastMessage.slice(0, 300) };
}

export class PersonalBridgeInboxWaiter {
  readonly #waiters = new Map<string, Set<() => void>>();

  notify(accountId: string): void {
    const set = this.#waiters.get(accountId);
    if (!set?.size) return;
    this.#waiters.delete(accountId);
    for (const wake of set) {
      try { wake(); } catch { /* ignore */ }
    }
  }

  wait(accountId: string, timeoutMs: number): Promise<boolean> {
    const safeMs = Math.max(1_000, Math.min(25_000, Math.floor(timeoutMs)));
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (woken: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.#waiters.get(accountId);
        set?.delete(onWake);
        if (set && set.size === 0) this.#waiters.delete(accountId);
        resolve(woken);
      };
      const onWake = () => done(true);
      let set = this.#waiters.get(accountId);
      if (!set) {
        set = new Set();
        this.#waiters.set(accountId, set);
      }
      set.add(onWake);
      const timer = setTimeout(() => done(false), safeMs);
      timer.unref?.();
    });
  }

  close(): void {
    for (const set of this.#waiters.values()) {
      for (const wake of set) {
        try { wake(); } catch { /* ignore */ }
      }
    }
    this.#waiters.clear();
  }
}

export type AccountWebhookAuth =
  | { kind: "standard_hmac"; signingSecret: string; secretValues: string[] }
  | { kind: "authorization"; headerValue: string; secretValues: string[] };

export function normalizeAccountWebhookSecret(raw: string): { stored: string; secretValues: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) return { stored: "", secretValues: [] };
  if (/[\r\n\0]/.test(trimmed)) {
    throw new KuloHttpError(400, "invalid_webhook_secret", "Webhook 密钥格式无效，不能包含换行符。");
  }
  const authMatch = /^authorization\s*:\s*(.*)$/i.exec(trimmed);
  if (authMatch) {
    const val = (authMatch[1] ?? "").trim();
    if (!val) {
      throw new KuloHttpError(400, "invalid_webhook_secret", "Webhook Authorization 标头缺少有效密钥。");
    }
    const bearerMatch = /^bearer(?:\s+(.*))?$/i.exec(val);
    if (bearerMatch) {
      const token = (bearerMatch[1] ?? "").trim();
      if (!token) {
        throw new KuloHttpError(400, "invalid_webhook_secret", "Webhook Bearer 标头缺少有效密钥。");
      }
      return { stored: `Bearer ${token}`, secretValues: [trimmed, `Bearer ${token}`, token] };
    }
    return { stored: `Authorization: ${val}`, secretValues: [trimmed, val] };
  }
  const bearerMatch = /^bearer(?:\s+(.*))?$/i.exec(trimmed);
  if (bearerMatch) {
    const token = (bearerMatch[1] ?? "").trim();
    if (!token) {
      throw new KuloHttpError(400, "invalid_webhook_secret", "Webhook Bearer 密钥不能为空。");
    }
    return { stored: `Bearer ${token}`, secretValues: [trimmed, `Bearer ${token}`, token] };
  }
  return { stored: trimmed, secretValues: [trimmed] };
}

export function resolveAccountWebhookAuth(
  secret: string | undefined,
  agentKind: P.ExternalAgentKind,
): AccountWebhookAuth | undefined {
  const trimmed = secret?.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
  if (trimmed.startsWith("whsec_")) {
    return { kind: "standard_hmac", signingSecret: trimmed, secretValues: [trimmed] };
  }
  const authMatch = /^authorization\s*:\s*(.+)$/i.exec(trimmed);
  if (authMatch) {
    const val = (authMatch[1] ?? "").trim();
    if (!val) return undefined;
    const bearerMatch = /^bearer\s+(.+)$/i.exec(val);
    if (bearerMatch) {
      const token = (bearerMatch[1] ?? "").trim();
      return token ? { kind: "authorization", headerValue: `Bearer ${token}`, secretValues: [trimmed, token] } : undefined;
    }
    return { kind: "authorization", headerValue: val, secretValues: [trimmed, val] };
  }
  const bearerMatch = /^bearer\s+(.+)$/i.exec(trimmed);
  if (bearerMatch) {
    const token = (bearerMatch[1] ?? "").trim();
    return token ? { kind: "authorization", headerValue: `Bearer ${token}`, secretValues: [trimmed, token] } : undefined;
  }
  if (agentKind === "grok-bot") {
    return { kind: "authorization", headerValue: `Bearer ${trimmed}`, secretValues: [trimmed] };
  }
  return { kind: "standard_hmac", signingSecret: trimmed, secretValues: [trimmed] };
}

export function buildAccountWebhookRequest(
  input: BridgeEventDeliveryPayloadInput,
  signingSecret?: string,
): { headers: Record<string, string>; body: string } {
  const tsSec = Math.floor(input.now / 1000);
  const webhookId = `msg_${randomUUID().replace(/-/g, "")}`;
  const body = JSON.stringify({
    event: input.eventType,
    ...(input.messageId ? { message_id: input.messageId } : {}),
    task_id: input.taskId,
    run_id: input.runId,
    account_id: input.accountId,
    agent_kind: input.agentKind,
    title: input.title,
    ...(input.text ? { text: input.text } : {}),
    ...(input.mcpUrl ? { mcp_url: input.mcpUrl } : {}),
    timestamp: input.now,
  });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "webhook-id": webhookId,
    "webhook-timestamp": String(tsSec),
    "x-kulo-bridge-event": input.eventType,
  };
  const auth = resolveAccountWebhookAuth(signingSecret, input.agentKind);
  if (auth?.kind === "authorization") {
    headers["authorization"] = auth.headerValue;
  } else if (auth?.kind === "standard_hmac") {
    headers["webhook-signature"] = signStandardWebhook(auth.signingSecret, webhookId, tsSec, body);
  }
  return { headers, body };
}

export async function deliverAccountWebhookWithRetry(opts: {
  url: string;
  signingSecret?: string;
  input: BridgeEventDeliveryPayloadInput;
  now: () => number;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact: (text: string) => string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  let lastMessage = "";
  for (let attempt = 0; attempt <= DELIVERY_RETRY_DELAYS_MS.length; attempt += 1) {
    const { headers, body } = buildAccountWebhookRequest(
      { ...opts.input, now: attempt === 0 ? opts.input.now : opts.now() },
      opts.signingSecret,
    );
    try {
      const res = await hubFetch(opts.url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        timeoutMs: 12_000,
        baseFetch: opts.baseFetch,
        policy: remoteUrlPolicy(opts.allowPrivateNetwork),
        redact: opts.redact,
      });
      if (res.ok) return { ok: true };
      lastMessage = `Webhook delivery returned HTTP ${res.status}`;
      if (res.status === 413 || (res.status >= 400 && res.status < 500 && res.status !== 429)) break;
    } catch (err) {
      lastMessage = opts.redact(err instanceof Error ? err.message : String(err)).slice(0, 300);
    }
    const delayMs = DELIVERY_RETRY_DELAYS_MS[attempt];
    if (delayMs !== undefined) await new Promise((r) => setTimeout(r, delayMs));
  }
  return { ok: false, error: lastMessage.slice(0, 300) };
}

export function parseAndVerifyProviderWebhook(opts: {
  provider: string;
  secret: string;
  rawBody: string;
  headers: Record<string, string | undefined>;
  redact: (text: string) => string;
  at: number;
}): {
  provider: string;
  externalTaskId?: string;
  taskId?: string;
  state: "running" | "waiting" | "completed" | "failed";
  summary?: string;
  deliverable?: string;
  at: number;
} {
  const sigHeader = opts.headers["x-kulo-webhook-signature"] ?? opts.headers["webhook-signature"]
    ?? opts.headers["x-signature-256"] ?? opts.headers["x-cursor-signature"];
  const bearerHeader = opts.headers.authorization?.toLowerCase().startsWith("bearer ")
    ? opts.headers.authorization.slice(7).trim()
    : opts.headers["x-webhook-secret"]?.trim();
  const verified = verifyHmacSha256Signature(opts.secret, opts.rawBody, sigHeader)
    || Boolean(bearerHeader && safeEqualHex(sha256Hex(bearerHeader), sha256Hex(opts.secret)));
  if (!verified) {
    throw new KuloHttpError(401, "bridge_webhook_unauthorized", "Webhook 签名校验失败。");
  }
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(opts.rawBody || "{}");
    if (!isRecord(parsed)) throw new Error("not_object");
    payload = parsed;
  } catch {
    throw new KuloHttpError(400, "invalid_webhook_payload", "Webhook 请求体必须是有效的 JSON 对象。");
  }
  const externalTaskId = typeof payload.task_id === "string" ? payload.task_id
    : typeof payload.agent_id === "string" ? payload.agent_id
    : typeof payload.id === "string" ? payload.id : undefined;
  const taskId = typeof payload.kulo_task_id === "string" ? payload.kulo_task_id
    : isRecord(payload.metadata) && typeof payload.metadata.kuloTaskId === "string" ? payload.metadata.kuloTaskId : undefined;
  const rawStatus = String(payload.status ?? payload.event ?? "completed").toLowerCase();
  const state: "running" | "waiting" | "completed" | "failed" =
    rawStatus.includes("fail") || rawStatus.includes("error") ? "failed"
    : rawStatus.includes("wait") || rawStatus.includes("input") ? "waiting"
    : rawStatus.includes("run") || rawStatus.includes("progress") ? "running" : "completed";
  const summary = typeof payload.summary === "string" ? opts.redact(payload.summary)
    : typeof payload.output === "string" ? opts.redact(payload.output)
    : typeof payload.result === "string" ? opts.redact(payload.result) : undefined;
  const deliverable = typeof payload.deliverable === "string" ? opts.redact(payload.deliverable)
    : typeof payload.output === "string" ? opts.redact(payload.output) : undefined;
  return {
    provider: opts.provider,
    ...(externalTaskId ? { externalTaskId } : {}),
    ...(taskId ? { taskId } : {}),
    state,
    ...(summary ? { summary } : {}),
    ...(deliverable ? { deliverable } : {}),
    at: opts.at,
  };
}
