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
    deliveryModes: ["webhook"],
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
    },
  },
  {
    name: "task.available",
    description: "Fires when a new asynchronous Kulo task is assigned to this Personal Bot.",
    deliveryModes: ["webhook"],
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
    },
  },
  {
    name: "task.follow_up",
    description: "Fires when the user sends follow-up instructions for an active Kulo task.",
    deliveryModes: ["webhook"],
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
    },
  },
  {
    name: "task.cancelled",
    description: "Fires when a Kulo task assigned to this Personal Bot is cancelled.",
    deliveryModes: ["webhook"],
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

export interface ParsedEventSubscribeInput {
  protocol: "sep3415" | "legacy";
  subscriptionId?: string;
  callbackUrl: string;
  signingSecret?: string;
  events: P.McpBridgeEventType[];
  expiresAt?: number;
}

const isBridgeEventType = (value: unknown): value is P.McpBridgeEventType =>
  typeof value === "string" && (P.MCP_BRIDGE_EVENT_TYPES as readonly string[]).includes(value);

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
      throw new KuloHttpError(400, "invalid_subscription", "仅支持 webhook 投递模式。");
    }
    const callbackUrl = typeof delivery?.url === "string" ? delivery.url.trim()
      : typeof params.callback_url === "string" ? params.callback_url.trim()
      : typeof params.callbackUrl === "string" ? params.callbackUrl.trim() : "";
    if (!callbackUrl) throw new KuloHttpError(400, "invalid_subscription", "缺少 delivery.url。");
    validateTargetUrl(callbackUrl, remoteUrlPolicy(allowPrivateNetwork));

    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    let events: P.McpBridgeEventType[];
    if (!rawName || rawName === "*") {
      events = [...P.MCP_BRIDGE_EVENT_TYPES];
    } else if (isBridgeEventType(rawName)) {
      events = [rawName];
    } else {
      throw new KuloHttpError(400, "invalid_subscription", `不支持的事件类型：${rawName}`);
    }

    const rawTtl = typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs)
      ? Math.floor(params.ttlMs)
      : DEFAULT_SUB_TTL_MS;
    const ttlMs = Math.max(MIN_SUB_TTL_MS, Math.min(MAX_SUB_TTL_MS, rawTtl));
    const signingSecret = typeof delivery?.secret === "string" && delivery.secret.trim()
      ? delivery.secret.trim()
      : typeof params.secret === "string" && params.secret.trim()
        ? params.secret.trim()
        : typeof params.signing_secret === "string" && params.signing_secret.trim()
          ? params.signing_secret.trim()
          : undefined;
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
      callbackUrl,
      signingSecret,
      events,
      expiresAt: now + ttlMs,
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
  return { protocol: "legacy", callbackUrl, signingSecret, events };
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
  const webhookId = `msg_${randomUUID().replace(/-/g, "")}`;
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
    const reason = /timeout|abort/i.test(msg) ? "timeout" : "network_error";
    throw new McpJsonRpcError(-32015, `Callback verification failed: ${msg}`, { reason });
  }

  if (!res.ok) {
    throw new McpJsonRpcError(-32015, `Callback verification returned HTTP ${res.status}.`, {
      reason: "http_error",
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

export function buildEventDeliveryRequest(
  sub: Readonly<P.McpEventSubscriptionRecord>,
  input: BridgeEventDeliveryPayloadInput,
  secret?: string,
): { headers: Record<string, string>; body: string } {
  const tsSec = Math.floor(input.now / 1000);
  const webhookId = `msg_${randomUUID().replace(/-/g, "")}`;
  const eventId = `evt_${randomUUID().replace(/-/g, "")}`;
  const isSep3415 = sub.protocol === "sep3415";

  const body = isSep3415
    ? JSON.stringify({
        eventId,
        name: input.eventType,
        timestamp: new Date(input.now).toISOString(),
        data: {
          ...(input.messageId ? { message_id: input.messageId } : {}),
          task_id: input.taskId,
          run_id: input.runId,
          account_id: input.accountId,
          agent_kind: input.agentKind,
          title: input.title,
          ...(input.text ? { text: input.text } : {}),
          ...(input.mcpUrl ? { mcp_url: input.mcpUrl } : {}),
          sent_at: input.now,
        },
      })
    : JSON.stringify({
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

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "webhook-id": webhookId,
    "webhook-timestamp": String(tsSec),
    "x-mcp-subscription-id": sub.id,
    "x-kulo-bridge-event": input.eventType,
    "x-kulo-bridge-timestamp": String(tsSec),
  };
  if (secret) {
    headers["webhook-signature"] = signStandardWebhook(secret, webhookId, tsSec, body);
    if (!isSep3415) {
      const legacySig = createHmac("sha256", secret).update(`${tsSec}.${body}`).digest("hex");
      headers["x-kulo-bridge-signature"] = `sha256=${legacySig}`;
    }
  }
  return { headers, body };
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
  if (signingSecret) {
    headers["webhook-signature"] = signStandardWebhook(signingSecret, webhookId, tsSec, body);
  }
  return { headers, body };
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
