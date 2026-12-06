import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  ApnsPushCategorySchema, PushChannelCreateRequestSchema, PushChannelTestResponseSchema, resolvePushChannelContentPreview,
  type ApnsContentPreviewMode, type ApnsPushCategory, type ApnsPushDestination, type PushChannelConfig,
  type PushChannelCreateRequest, type PushChannelTestResponse, type PushChannelTriggerMode,
} from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { buildBarkRequest, interpretBarkResponse, type PushChannelOutboundRequest } from "./push-channel-adapters/bark.js";
import { buildNtfyRequest } from "./push-channel-adapters/ntfy.js";
import { buildWebhookBody, buildWebhookRequest, type WebhookAdapterPayload } from "./push-channel-adapters/webhook.js";
import { PushChannelStoreError, type PushChannelsStore, type ResolvedPushChannel } from "./push-channels-store.js";
import { RecentDedupeCache, raceAbort } from "./push-vault-store.js";

export type { PushChannelOutboundRequest } from "./push-channel-adapters/bark.js";
export type PushChannelOutboundResult =
  | { ok: true; status: number; bodyText: string }
  | { ok: false; code: "invalid_target" | "outbound_blocked" | "transport_error" | "timeout" | "http_error"; status?: number; detail?: string };
export type PushChannelOutboundRequester = (req: PushChannelOutboundRequest, signal?: AbortSignal) => Promise<PushChannelOutboundResult>;
export interface PushChannelPrivacyPort {
  isTopicPrivate(id: string): boolean; isTicketPrivate(id: string): boolean; mentionsHealth(...values: (string | undefined)[]): boolean;
}
export interface PushChannelsRuntimeOptions {
  store: PushChannelsStore; requester: PushChannelOutboundRequester; privacy: PushChannelPrivacyPort;
  getGlobalContentPreview: () => ApnsContentPreviewMode; getHubName: () => string; redact: (text: string) => string;
  isHandoverBarrierActive: () => boolean; now?: () => number; timeoutMs?: number; maxResponseBytes?: number; retryDelayMs?: number;
}
export interface PushChannelAlert {
  eventId: string; category: ApnsPushCategory; createdAt: number; destination?: ApnsPushDestination;
  title?: string; subtitle?: string; summary?: string; dedupeKey?: string;
  urgent?: boolean; breakthrough?: boolean; privateContext?: boolean; locale?: "zh" | "en";
}
export type PushChannelDeliveryOutcome = { channelId: string } & PushChannelTestResponse;

type Delivery = (signal: AbortSignal) => Promise<PushChannelTestResponse>;
interface QueuedDelivery { keys: string[]; run: Delivery; finish(r: PushChannelTestResponse): void; reject(e: unknown): void }
interface ChannelQueue { active: Map<AbortController, QueuedDelivery>; waiting: QueuedDelivery[] }
type Projection = WebhookAdapterPayload & { urgent: boolean };

const TTL_MS = 5 * 60_000;
const INTERRUPTED = { ok: false, code: "transport_error" } as const;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

const isRetryable = (r: PushChannelTestResponse) =>
  !r.ok && (r.code === "transport_error" || r.code === "timeout" || (r.code === "http_error" && r.status !== undefined && RETRY_STATUSES.has(r.status)));
const isSubscribed = ({ meta }: ResolvedPushChannel, cat: ApnsPushCategory, modes: readonly PushChannelTriggerMode[]) =>
  meta.enabled && modes.includes(meta.triggerMode) && (meta.categories === null || meta.categories.includes(cat));
const deliveryTarget = (c: PushChannelConfig) =>
  c.type === "bark" ? [c.type, c.serverOrigin, c.deviceKey, c.barkEncryptKey]
    : c.type === "ntfy" ? [c.type, c.serverOrigin, c.topic, c.auth]
      : [c.type, c.url, c.signingSecret, c.authHeader];
const prepareRequest = (c: PushChannelConfig, p: Projection, now: number): PushChannelOutboundRequest =>
  c.type === "bark" ? buildBarkRequest(c, p)
    : c.type === "ntfy" ? buildNtfyRequest(c, p)
      : buildWebhookRequest(c, { category: p.category, deliveryId: randomUUID(), rawBody: buildWebhookBody(p), timestampSeconds: Math.floor(now / 1_000) });

export class PushChannelsRuntime {
  readonly store: PushChannelsStore;
  readonly #opts: PushChannelsRuntimeOptions;
  readonly #now: () => number;
  readonly #recent = new RecentDedupeCache(TTL_MS, 2_000, false);
  readonly #queues = new Map<string, ChannelQueue>();
  readonly #previews = new Set<AbortController>();
  #closed = false;

  constructor(options: PushChannelsRuntimeOptions) {
    this.store = options.store; this.#opts = options; this.#now = options.now ?? Date.now;
  }
  get ready(): Promise<void> { return this.store.ready; }
  reloadFromDisk(): Promise<void> { return this.store.reloadFromDisk(); }

  close(): void {
    this.#closed = true;
    for (const id of this.#queues.keys()) this.#cancelQueue(id);
    for (const c of this.#previews) c.abort();
    this.#recent.clear();
  }

  onChannelDeleted(channelId: string): void {
    this.#cancelQueue(channelId);
    this.#recent.deleteByPrefix(channelId + "\0");
  }

  #cancelQueue(id: string): void {
    const q = this.#queues.get(id);
    if (!q) return;
    this.#queues.delete(id);
    for (const job of q.waiting.splice(0)) job.finish(INTERRUPTED);
    for (const c of q.active.keys()) c.abort();
  }

  #canDispatch(alert: PushChannelAlert): boolean {
    return !this.#closed && !this.#opts.isHandoverBarrierActive() && this.#now() - alert.createdAt <= TTL_MS;
  }

  #project(config: PushChannelConfig, alert: PushChannelAlert): Projection {
    const { privacy, redact } = this.#opts, { destination: dst } = alert;
    const sensitive = alert.privateContext || (dst?.kind === "topic" && privacy.isTopicPrivate(dst.topicId)) ||
      (dst?.kind === "task" && privacy.isTicketPrivate(dst.ticketId)) || privacy.mentionsHealth(alert.title, alert.subtitle, alert.summary);
    const contentPreview = sensitive ? "none" : resolvePushChannelContentPreview(config, this.#opts.getGlobalContentPreview());
    const genericBody = alert.locale === "en" ? "You have a new notification." : "你有一条新通知。";
    const payload: Projection = { category: alert.category, timestamp: alert.createdAt, urgent: Boolean(alert.urgent), contentPreview, genericBody, title: "Kulo", body: genericBody };
    if (contentPreview === "none") return payload;
    payload.title = redact(alert.title || "Kulo");
    payload.body = redact(contentPreview === "full" && alert.summary ? alert.summary : genericBody);
    if (contentPreview === "full" && alert.subtitle) payload.subtitle = redact(alert.subtitle);
    if (config.type === "webhook") {
      const hubName = this.#opts.getHubName();
      if (hubName && !privacy.mentionsHealth(hubName)) payload.hubName = redact(hubName);
      if (dst) payload.destination = { ...dst };
    }
    return payload;
  }

  async #attempt(config: PushChannelConfig, req: PushChannelOutboundRequest, parent: AbortSignal): Promise<PushChannelTestResponse> {
    if (parent.aborted) return INTERRUPTED;
    const timeoutMs = this.#opts.timeoutMs ?? 8_000, maxResponseBytes = this.#opts.maxResponseBytes ?? 64 * 1024;
    const timeout = new AbortController(), signal = AbortSignal.any([parent, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const failure = () => ({ ok: false, code: timeout.signal.aborted ? "timeout" : "transport_error" } as const);
    let result: PushChannelOutboundResult;
    try { result = await raceAbort(() => this.#opts.requester({ ...req, timeoutMs, maxResponseBytes }, signal), signal, failure); }
    catch { return failure(); }
    finally { clearTimeout(timer); }
    if (!result.ok) return compact({ ok: false as const, code: result.code, status: result.status });
    if (result.status < 200 || result.status >= 300) return { ok: false, code: "http_error", status: result.status };
    return config.type === "bark" ? interpretBarkResponse(result) : { ok: true, status: result.status };
  }

  #record(id: string, res: PushChannelTestResponse): PushChannelTestResponse {
    this.store.updateChannelState(id, res.ok
      ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined }
      : { lastErrorAt: this.#now(), lastErrorCode: res.code });
    return res;
  }

  #enqueue(channel: ResolvedPushChannel, keys: string[], run: Delivery): Promise<PushChannelTestResponse> {
    if (this.#closed) return Promise.resolve(INTERRUPTED);
    const id = channel.meta.id;
    if (!channel.config) return Promise.resolve(this.#record(id, { ok: false, code: channel.unavailableCode ?? "invalid_target" }));
    const q: ChannelQueue = this.#queues.get(id) ?? { active: new Map(), waiting: [] };
    this.#queues.set(id, q);
    return new Promise((resolve, reject) => {
      const finish = (res: PushChannelTestResponse) => {
        try { if (this.#queues.get(id) === q) this.#record(id, res); resolve(res); } catch (err) { reject(err); }
      };
      if (q.waiting.length >= 32) {
        if (!keys.length) { finish(INTERRUPTED); return; }
        q.waiting.shift()!.finish(INTERRUPTED);
      }
      q.waiting.push({ keys, run, finish, reject });
      this.#drain(id, q);
    });
  }

  #drain(id: string, q: ChannelQueue): void {
    if (this.#queues.get(id) !== q) return;
    while (q.active.size < 2 && q.waiting.length) {
      const job = q.waiting.shift()!, controller = new AbortController();
      q.active.set(controller, job);
      void job.run(controller.signal).then(job.finish, job.reject).finally(() => { q.active.delete(controller); this.#drain(id, q); });
    }
    if (!q.active.size) this.#queues.delete(id);
  }

  #reserve(id: string, keys: string[]): boolean {
    const q = this.#queues.get(id);
    if (q && [...q.active.values(), ...q.waiting].some((j) => j.keys.some((k) => keys.includes(k)))) return false;
    const now = this.#now();
    if (this.#recent.hasAny(keys, now, true)) return false;
    this.#recent.record(keys, now);
    return true;
  }

  async #deliver(id: string, alert: PushChannelAlert, modes: readonly PushChannelTriggerMode[], signal: AbortSignal): Promise<PushChannelTestResponse> {
    const ch = this.store.getResolvedChannel(id);
    if (!ch || signal.aborted || !this.#canDispatch(alert) || !isSubscribed(ch, alert.category, modes)) return INTERRUPTED;
    if (!ch.config) return { ok: false, code: ch.unavailableCode ?? "invalid_target" };
    const projection = this.#project(ch.config, alert), req = prepareRequest(ch.config, projection, this.#now());
    const first = await this.#attempt(ch.config, req, signal);
    if (!isRetryable(first) || signal.aborted || !this.#canDispatch(alert)) return first;
    const retryMs = this.#opts.retryDelayMs ?? 1_000;
    if (retryMs > 0) {
      try { await delay(retryMs, undefined, { signal }); }
      catch (err) { if (signal.aborted) return first; throw err; }
    }
    if (signal.aborted || !this.#canDispatch(alert)) return first;
    const latest = this.store.getResolvedChannel(id);
    if (!latest?.config || !isSubscribed(latest, alert.category, modes) ||
        !isDeepStrictEqual(deliveryTarget(latest.config), deliveryTarget(ch.config)) ||
        !isDeepStrictEqual(this.#project(latest.config, alert), projection)) return first;
    return this.#attempt(latest.config, req, signal);
  }

  async dispatchAlert(alert: PushChannelAlert, options: { triggerModes: readonly PushChannelTriggerMode[] }): Promise<PushChannelDeliveryOutcome[]> {
    if (!this.#canDispatch(alert) || !ApnsPushCategorySchema.safeParse(alert.category).success) return [];
    await this.ready;
    if (!this.#canDispatch(alert)) return [];
    const deliveries: Promise<PushChannelDeliveryOutcome>[] = [];
    for (const ch of this.store.listResolvedEnabledChannels()) {
      if (!isSubscribed(ch, alert.category, options.triggerModes)) continue;
      const id = ch.meta.id, keys = [`${id}\0${alert.eventId}`];
      if (alert.dedupeKey && alert.dedupeKey !== alert.eventId) keys.push(`${id}\0${alert.dedupeKey}`);
      if (!this.#reserve(id, keys)) continue;
      deliveries.push(this.#enqueue(ch, keys, (s) => this.#deliver(id, alert, options.triggerModes, s)).then((r) => ({ channelId: id, ...r })));
    }
    return Promise.all(deliveries);
  }

  #test(config: PushChannelConfig, signal: AbortSignal): Promise<PushChannelTestResponse> {
    const now = this.#now();
    const payload = this.#project(config, { eventId: randomUUID(), category: "assistant_alert", createdAt: now, title: "Kulo 测试通知", summary: "这是一条推送通道测试消息。" });
    return this.#attempt(config, prepareRequest(config, payload, now), signal);
  }

  async sendTest(channelId: string): Promise<PushChannelTestResponse> {
    await this.ready;
    const ch = this.store.getResolvedChannel(channelId);
    if (!ch) throw new PushChannelStoreError(404, "push_channel_not_found", "推送通道不存在。");
    const res = await this.#enqueue(ch, [], async (signal) => {
      const latest = this.store.getResolvedChannel(channelId);
      return latest?.config ? this.#test(latest.config, signal) : { ok: false, code: latest?.unavailableCode ?? "invalid_target" };
    });
    return PushChannelTestResponseSchema.parse(res);
  }

  async sendTestPreview(input: PushChannelCreateRequest): Promise<PushChannelTestResponse> {
    const parsed = PushChannelCreateRequestSchema.safeParse(input);
    if (!parsed.success) throw new PushChannelStoreError(400, "invalid_push_channel", "推送通道参数无效。");
    if (this.#closed) return PushChannelTestResponseSchema.parse(INTERRUPTED);
    const config = parsed.data.type === "webhook" ? { ...parsed.data, signingSecret: randomBytes(32).toString("base64url") } : parsed.data;
    const controller = new AbortController();
    this.#previews.add(controller);
    try { return PushChannelTestResponseSchema.parse(await this.#test(config, controller.signal)); }
    finally { this.#previews.delete(controller); }
  }
}
