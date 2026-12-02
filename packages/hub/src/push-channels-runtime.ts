import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  ApnsPushCategorySchema, PushChannelCreateRequestSchema, PushChannelTestResponseSchema, resolvePushChannelContentPreview,
  type ApnsContentPreviewMode, type ApnsPushCategory, type ApnsPushDestination, type PushChannelConfig,
  type PushChannelCreateRequest, type PushChannelTestResponse, type PushChannelTriggerMode,
} from "@kulo/protocol";
import { buildBarkRequest, interpretBarkResponse, type PushChannelOutboundRequest } from "./push-channel-adapters/bark.js";
import { buildNtfyRequest } from "./push-channel-adapters/ntfy.js";
import { buildWebhookBody, buildWebhookRequest, type WebhookAdapterPayload } from "./push-channel-adapters/webhook.js";
import { PushChannelStoreError, type PushChannelsStore, type ResolvedPushChannel } from "./push-channels-store.js";

export type { PushChannelOutboundRequest } from "./push-channel-adapters/bark.js";
export type PushChannelOutboundResult =
  | { ok: true; status: number; bodyText: string }
  | { ok: false; code: "invalid_target" | "outbound_blocked" | "transport_error" | "timeout" | "http_error"; status?: number; detail?: string };
export type PushChannelOutboundRequester = (req: PushChannelOutboundRequest, signal?: AbortSignal) => Promise<PushChannelOutboundResult>;
export interface PushChannelPrivacyPort {
  isTopicPrivate(id: string): boolean;
  isTicketPrivate(id: string): boolean;
  mentionsHealth(...values: (string | undefined)[]): boolean;
}
export interface PushChannelsRuntimeOptions {
  store: PushChannelsStore;
  requester: PushChannelOutboundRequester;
  privacy: PushChannelPrivacyPort;
  getGlobalContentPreview: () => ApnsContentPreviewMode;
  getHubName: () => string;
  redact: (text: string) => string;
  isHandoverBarrierActive: () => boolean;
  now?: () => number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  retryDelayMs?: number;
}
export interface PushChannelAlert {
  eventId: string;
  category: ApnsPushCategory;
  createdAt: number;
  destination?: ApnsPushDestination;
  title?: string;
  subtitle?: string;
  summary?: string;
  dedupeKey?: string;
  urgent?: boolean;
  breakthrough?: boolean;
  privateContext?: boolean;
  locale?: "zh" | "en";
}
export type PushChannelDeliveryOutcome = { channelId: string } & PushChannelTestResponse;

type Delivery = (signal: AbortSignal) => Promise<PushChannelTestResponse>;
interface QueuedDelivery {
  keys: string[];
  run: Delivery;
  finish(result: PushChannelTestResponse): void;
  reject(error: unknown): void;
}
interface ChannelQueue { active: Map<AbortController, QueuedDelivery>; waiting: QueuedDelivery[] }
type Projection = WebhookAdapterPayload & { urgent: boolean };
const ttlMs = 5 * 60_000;
const interrupted = { ok: false, code: "transport_error" } as const;
const retryStatuses = new Set([429, 502, 503, 504]);

function retryable(result: PushChannelTestResponse): boolean {
  return !result.ok && (result.code === "transport_error" || result.code === "timeout"
    || (result.code === "http_error" && result.status !== undefined && retryStatuses.has(result.status)));
}
function subscribed({ meta }: ResolvedPushChannel, category: ApnsPushCategory, modes: readonly PushChannelTriggerMode[]): boolean {
  return meta.enabled && modes.includes(meta.triggerMode) && (meta.categories === null || meta.categories.includes(category));
}
function deliveryTarget(config: PushChannelConfig) {
  switch (config.type) {
    case "bark": return [config.type, config.serverOrigin, config.deviceKey, config.barkEncryptKey];
    case "ntfy": return [config.type, config.serverOrigin, config.topic, config.auth];
    case "webhook": return [config.type, config.url, config.signingSecret, config.authHeader];
  }
}
function prepare(config: PushChannelConfig, payload: Projection, now: number): PushChannelOutboundRequest {
  switch (config.type) {
    case "bark": return buildBarkRequest(config, payload);
    case "ntfy": return buildNtfyRequest(config, payload);
    case "webhook": return buildWebhookRequest(config, {
      category: payload.category, deliveryId: randomUUID(), rawBody: buildWebhookBody(payload), timestampSeconds: Math.floor(now / 1_000),
    });
  }
}

export class PushChannelsRuntime {
  readonly store: PushChannelsStore;
  readonly #options: PushChannelsRuntimeOptions;
  readonly #now: () => number;
  readonly #recent = new Map<string, number>();
  readonly #queues = new Map<string, ChannelQueue>();
  readonly #previews = new Set<AbortController>();
  #closed = false;

  constructor(options: PushChannelsRuntimeOptions) {
    this.store = options.store;
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }
  get ready(): Promise<void> { return this.store.ready; }
  reloadFromDisk(): Promise<void> { return this.store.reloadFromDisk(); }

  close(): void {
    this.#closed = true;
    for (const id of this.#queues.keys()) this.#cancelQueue(id);
    for (const controller of this.#previews) controller.abort();
    this.#recent.clear();
  }
  onChannelDeleted(channelId: string): void {
    this.#cancelQueue(channelId);
    const prefix = channelId + "\0";
    for (const key of this.#recent.keys()) if (key.startsWith(prefix)) this.#recent.delete(key);
  }
  #cancelQueue(id: string): void {
    const queue = this.#queues.get(id);
    if (!queue) return;
    this.#queues.delete(id);
    for (const job of queue.waiting.splice(0)) job.finish(interrupted);
    for (const controller of queue.active.keys()) controller.abort();
  }
  #canDispatch(alert: PushChannelAlert): boolean {
    return !this.#closed && !this.#options.isHandoverBarrierActive() && this.#now() - alert.createdAt <= ttlMs;
  }
  #project(config: PushChannelConfig, alert: PushChannelAlert): Projection {
    const { privacy, redact } = this.#options;
    const { destination } = alert;
    const sensitive = alert.privateContext || (destination?.kind === "topic" && privacy.isTopicPrivate(destination.topicId))
      || (destination?.kind === "task" && privacy.isTicketPrivate(destination.ticketId))
      || privacy.mentionsHealth(alert.title, alert.subtitle, alert.summary);
    const contentPreview = sensitive ? "none" : resolvePushChannelContentPreview(config, this.#options.getGlobalContentPreview());
    const genericBody = alert.locale === "en" ? "You have a new notification." : "你有一条新通知。";
    const payload: Projection = { category: alert.category, timestamp: alert.createdAt, urgent: !!alert.urgent,
      contentPreview, genericBody, title: "Kulo", body: genericBody };
    if (contentPreview === "none") return payload;
    payload.title = redact(alert.title || "Kulo");
    payload.body = redact(contentPreview === "full" && alert.summary ? alert.summary : genericBody);
    if (contentPreview === "full" && alert.subtitle) payload.subtitle = redact(alert.subtitle);
    if (config.type === "webhook") {
      const hubName = this.#options.getHubName();
      if (hubName && !privacy.mentionsHealth(hubName)) payload.hubName = redact(hubName);
      if (destination) payload.destination = { ...destination };
    }
    return payload;
  }
  async #attempt(config: PushChannelConfig, request: PushChannelOutboundRequest, parent: AbortSignal): Promise<PushChannelTestResponse> {
    if (parent.aborted) return interrupted;
    const timeoutMs = this.#options.timeoutMs ?? 8_000;
    const maxResponseBytes = this.#options.maxResponseBytes ?? 64 * 1024;
    const timeout = new AbortController();
    const signal = AbortSignal.any([parent, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const failure = () => ({ ok: false, code: timeout.signal.aborted ? "timeout" : "transport_error" } as const);
    let onAbort: () => void;
    const cancellation = new Promise<PushChannelOutboundResult>(resolve => {
      onAbort = () => resolve(failure());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    let result: PushChannelOutboundResult;
    try {
      result = await Promise.race([cancellation, this.#options.requester({ ...request, timeoutMs, maxResponseBytes }, signal)]);
    } catch {
      // Requester exceptions can contain transport credentials; only expose the typed failure.
      return failure();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort!);
    }
    if (!result.ok) return { ok: false, code: result.code, ...(result.status === undefined ? {} : { status: result.status }) };
    if (result.status < 200 || result.status >= 300) return { ok: false, code: "http_error", status: result.status };
    return config.type === "bark" ? interpretBarkResponse(result) : { ok: true, status: result.status };
  }

  #record(id: string, result: PushChannelTestResponse): PushChannelTestResponse {
    this.store.updateChannelState(id, result.ok
      ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined }
      : { lastErrorAt: this.#now(), lastErrorCode: result.code });
    return result;
  }
  async #enqueue(channel: ResolvedPushChannel, keys: string[], run: Delivery): Promise<PushChannelTestResponse> {
    if (this.#closed) return interrupted;
    const id = channel.meta.id;
    if (!channel.config) return this.#record(id, { ok: false, code: channel.unavailableCode ?? "invalid_target" });
    const queue: ChannelQueue = this.#queues.get(id) ?? { active: new Map(), waiting: [] };
    this.#queues.set(id, queue);
    return new Promise((resolve, reject) => {
      const finish = (result: PushChannelTestResponse) => {
        try {
          if (this.#queues.get(id) === queue) this.#record(id, result);
          resolve(result);
        } catch (error) { reject(error); }
      };
      if (queue.waiting.length >= 32) {
        // A manual test must not evict an offline notification from a full channel.
        if (!keys.length) { finish(interrupted); return; }
        queue.waiting.shift()!.finish(interrupted);
      }
      queue.waiting.push({ keys, run, finish, reject });
      this.#drain(id, queue);
    });
  }
  #drain(id: string, queue: ChannelQueue): void {
    if (this.#queues.get(id) !== queue) return;
    while (queue.active.size < 2 && queue.waiting.length) {
      const job = queue.waiting.shift()!;
      const controller = new AbortController();
      queue.active.set(controller, job);
      void job.run(controller.signal).then(job.finish, job.reject).finally(() => {
        queue.active.delete(controller);
        this.#drain(id, queue);
      });
    }
    if (!queue.active.size) this.#queues.delete(id);
  }
  #reserve(id: string, keys: string[]): boolean {
    const queue = this.#queues.get(id);
    // In-flight work stays idempotent even if other channels churn through the entire LRU.
    if (queue && [...queue.active.values(), ...queue.waiting].some(job => job.keys.some(key => keys.includes(key)))) return false;
    const now = this.#now();
    for (const key of keys) {
      const expiry = this.#recent.get(key);
      if (expiry !== undefined && expiry > now) {
        this.#recent.delete(key);
        this.#recent.set(key, expiry);
        return false;
      }
    }
    for (const key of keys) {
      this.#recent.delete(key);
      this.#recent.set(key, now + ttlMs);
    }
    while (this.#recent.size > 2_000) this.#recent.delete(this.#recent.keys().next().value!);
    return true;
  }
  async #deliver(id: string, alert: PushChannelAlert, modes: readonly PushChannelTriggerMode[], signal: AbortSignal): Promise<PushChannelTestResponse> {
    const channel = this.store.getResolvedChannel(id);
    if (!channel || signal.aborted || !this.#canDispatch(alert) || !subscribed(channel, alert.category, modes)) return interrupted;
    const { config } = channel;
    if (!config) return { ok: false, code: channel.unavailableCode ?? "invalid_target" };
    const projection = this.#project(config, alert);
    const request = prepare(config, projection, this.#now());
    const first = await this.#attempt(config, request, signal);
    if (!retryable(first) || signal.aborted || !this.#canDispatch(alert)) return first;
    const retryDelayMs = this.#options.retryDelayMs ?? 1_000;
    if (retryDelayMs > 0) {
      try { await delay(retryDelayMs, undefined, { signal }); }
      catch (error) { if (signal.aborted) return first; throw error; }
    }
    if (signal.aborted || !this.#canDispatch(alert)) return first;
    // A retry reuses the signed bytes. Drop it if that target, credential or disclosure is no longer authorized.
    const latest = this.store.getResolvedChannel(id);
    if (!latest?.config || !subscribed(latest, alert.category, modes)
      || !isDeepStrictEqual(deliveryTarget(latest.config), deliveryTarget(config))
      || !isDeepStrictEqual(this.#project(latest.config, alert), projection)) return first;
    return this.#attempt(latest.config, request, signal);
  }
  async dispatchAlert(alert: PushChannelAlert, options: { triggerModes: readonly PushChannelTriggerMode[] }): Promise<PushChannelDeliveryOutcome[]> {
    if (!this.#canDispatch(alert) || !ApnsPushCategorySchema.safeParse(alert.category).success) return [];
    await this.ready;
    if (!this.#canDispatch(alert)) return [];
    const deliveries: Promise<PushChannelDeliveryOutcome>[] = [];
    for (const channel of this.store.listResolvedEnabledChannels()) {
      if (!subscribed(channel, alert.category, options.triggerModes)) continue;
      const id = channel.meta.id;
      const keys = [id + "\0" + alert.eventId];
      if (alert.dedupeKey && alert.dedupeKey !== alert.eventId) keys.push(id + "\0" + alert.dedupeKey);
      if (!this.#reserve(id, keys)) continue;
      deliveries.push(this.#enqueue(channel, keys, signal => this.#deliver(id, alert, options.triggerModes, signal))
        .then(result => ({ channelId: id, ...result })));
    }
    return Promise.all(deliveries);
  }

  #test(config: PushChannelConfig, signal: AbortSignal): Promise<PushChannelTestResponse> {
    const now = this.#now();
    const payload = this.#project(config, { eventId: randomUUID(), category: "assistant_alert", createdAt: now,
      title: "Kulo 测试通知", summary: "这是一条推送通道测试消息。" });
    return this.#attempt(config, prepare(config, payload, now), signal);
  }
  async sendTest(channelId: string): Promise<PushChannelTestResponse> {
    await this.ready;
    const channel = this.store.getResolvedChannel(channelId);
    if (!channel) throw new PushChannelStoreError(404, "push_channel_not_found", "推送通道不存在。");
    const result = await this.#enqueue(channel, [], async signal => {
      const latest = this.store.getResolvedChannel(channelId);
      return latest?.config ? this.#test(latest.config, signal) : { ok: false, code: latest?.unavailableCode ?? "invalid_target" };
    });
    return PushChannelTestResponseSchema.parse(result);
  }
  async sendTestPreview(input: PushChannelCreateRequest): Promise<PushChannelTestResponse> {
    const parsed = PushChannelCreateRequestSchema.safeParse(input);
    if (!parsed.success) throw new PushChannelStoreError(400, "invalid_push_channel", "推送通道参数无效。");
    if (this.#closed) return PushChannelTestResponseSchema.parse(interrupted);
    const config = parsed.data.type === "webhook" ? { ...parsed.data, signingSecret: randomBytes(32).toString("base64url") } : parsed.data;
    const controller = new AbortController();
    this.#previews.add(controller);
    try { return PushChannelTestResponseSchema.parse(await this.#test(config, controller.signal)); }
    finally { this.#previews.delete(controller); }
  }
}
