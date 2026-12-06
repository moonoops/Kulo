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
import type { PushOutboundHttpResult, PushOutboundRequester } from "./push-outbound-guard.js";
import type { PushPrivacyPort } from "./push-privacy.js";
import { RecentDedupeCache, raceAbort } from "./push-vault-store.js";

export type { PushChannelOutboundRequest } from "./push-channel-adapters/bark.js";
export type { PushOutboundHttpResult as PushChannelOutboundResult, PushOutboundRequester as PushChannelOutboundRequester } from "./push-outbound-guard.js";
export type { PushPrivacyPort as PushChannelPrivacyPort } from "./push-privacy.js";
export interface PushChannelsRuntimeOptions {
  store: PushChannelsStore; requester: PushOutboundRequester; privacy: PushPrivacyPort;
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
type QueuedJob = { keys: string[]; run: Delivery; finish(r: PushChannelTestResponse): void; reject(e: unknown): void };
type Queue = { active: Map<AbortController, QueuedJob>; waiting: QueuedJob[] };
type Projection = WebhookAdapterPayload & { urgent: boolean };

const TTL = 5 * 60_000;
const INTERRUPTED = { ok: false, code: "transport_error" } as const;
const RETRY_ST = new Set([429, 502, 503, 504]);
const isRetryable = (r: PushChannelTestResponse) =>
  !r.ok && (r.code === "transport_error" || r.code === "timeout" || (r.code === "http_error" && r.status !== undefined && RETRY_ST.has(r.status)));
const subscribed = ({ meta }: ResolvedPushChannel, cat: ApnsPushCategory, modes: readonly PushChannelTriggerMode[]) =>
  meta.enabled && modes.includes(meta.triggerMode) && (meta.categories === null || meta.categories.includes(cat));
const targetKey = (c: PushChannelConfig) =>
  c.type === "bark" ? [c.type, c.serverOrigin, c.deviceKey, c.barkEncryptKey]
    : c.type === "ntfy" ? [c.type, c.serverOrigin, c.topic, c.auth] : [c.type, c.url, c.signingSecret, c.authHeader];
const makeReq = (c: PushChannelConfig, p: Projection, now: number): PushChannelOutboundRequest =>
  c.type === "bark" ? buildBarkRequest(c, p) : c.type === "ntfy" ? buildNtfyRequest(c, p)
    : buildWebhookRequest(c, { category: p.category, deliveryId: randomUUID(), rawBody: buildWebhookBody(p), timestampSeconds: Math.floor(now / 1_000) });

export class PushChannelsRuntime {
  readonly store: PushChannelsStore;
  readonly #opts: PushChannelsRuntimeOptions;
  readonly #now: () => number;
  readonly #recent = new RecentDedupeCache(TTL, 2_000, false);
  readonly #queues = new Map<string, Queue>();
  readonly #previews = new Set<AbortController>();
  #closed = false;

  constructor(options: PushChannelsRuntimeOptions) { this.store = options.store; this.#opts = options; this.#now = options.now ?? Date.now; }
  get ready() { return this.store.ready; }
  reloadFromDisk() { return this.store.reloadFromDisk(); }

  close() {
    this.#closed = true;
    for (const id of this.#queues.keys()) this.#cancel(id);
    for (const c of this.#previews) c.abort();
    this.#recent.clear();
  }
  onChannelDeleted(id: string) { this.#cancel(id); this.#recent.deleteByPrefix(id + "\0"); }

  #cancel(id: string) {
    const q = this.#queues.get(id);
    if (!q) return;
    this.#queues.delete(id);
    for (const j of q.waiting.splice(0)) j.finish(INTERRUPTED);
    for (const c of q.active.keys()) c.abort();
  }

  #canDispatch(a: PushChannelAlert) { return !this.#closed && !this.#opts.isHandoverBarrierActive() && this.#now() - a.createdAt <= TTL; }

  #project(cfg: PushChannelConfig, a: PushChannelAlert): Projection {
    const { privacy, redact } = this.#opts, dst = a.destination;
    const priv = a.privateContext || (dst?.kind === "topic" && privacy.isTopicPrivate(dst.topicId)) ||
      (dst?.kind === "task" && privacy.isTicketPrivate(dst.ticketId)) || privacy.mentionsHealth(a.title, a.subtitle, a.summary);
    const cp = priv ? "none" : resolvePushChannelContentPreview(cfg, this.#opts.getGlobalContentPreview());
    const genericBody = a.locale === "en" ? "You have a new notification." : "你有一条新通知。";
    const out: Projection = { category: a.category, timestamp: a.createdAt, urgent: Boolean(a.urgent), contentPreview: cp, genericBody, title: "Kulo", body: genericBody };
    if (cp === "none") return out;
    out.title = redact(a.title || "Kulo");
    out.body = redact(cp === "full" && a.summary ? a.summary : genericBody);
    if (cp === "full" && a.subtitle) out.subtitle = redact(a.subtitle);
    if (cfg.type === "webhook") {
      const hub = this.#opts.getHubName();
      if (hub && !privacy.mentionsHealth(hub)) out.hubName = redact(hub);
      if (dst) out.destination = { ...dst };
    }
    return out;
  }

  async #attempt(cfg: PushChannelConfig, req: PushChannelOutboundRequest, parent: AbortSignal): Promise<PushChannelTestResponse> {
    if (parent.aborted) return INTERRUPTED;
    const timeoutMs = this.#opts.timeoutMs ?? 8_000, maxResponseBytes = this.#opts.maxResponseBytes ?? 65_536;
    const to = new AbortController(), sig = AbortSignal.any([parent, to.signal]);
    const timer = setTimeout(() => to.abort(), timeoutMs);
    const fail = () => ({ ok: false, code: to.signal.aborted ? "timeout" : "transport_error" } as const);
    let res: PushOutboundHttpResult;
    try { res = await raceAbort(() => this.#opts.requester({ ...req, timeoutMs, maxResponseBytes }, sig), sig, fail); }
    catch { return fail(); }
    finally { clearTimeout(timer); }
    if (!res.ok) return compact({ ok: false as const, code: res.code, status: res.status });
    if (res.status < 200 || res.status >= 300) return { ok: false, code: "http_error", status: res.status };
    return cfg.type === "bark" ? interpretBarkResponse(res) : { ok: true, status: res.status };
  }

  #record(id: string, res: PushChannelTestResponse) {
    this.store.updateChannelState(id, res.ok ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined } : { lastErrorAt: this.#now(), lastErrorCode: res.code });
    return res;
  }

  #enqueue(ch: ResolvedPushChannel, keys: string[], run: Delivery): Promise<PushChannelTestResponse> {
    if (this.#closed) return Promise.resolve(INTERRUPTED);
    const id = ch.meta.id;
    if (!ch.config) return Promise.resolve(this.#record(id, { ok: false, code: ch.unavailableCode ?? "invalid_target" }));
    const q: Queue = this.#queues.get(id) ?? { active: new Map(), waiting: [] };
    this.#queues.set(id, q);
    return new Promise((resolve, reject) => {
      const finish = (r: PushChannelTestResponse) => { try { if (this.#queues.get(id) === q) this.#record(id, r); resolve(r); } catch (e) { reject(e); } };
      if (q.waiting.length >= 32) { if (!keys.length) return finish(INTERRUPTED); q.waiting.shift()!.finish(INTERRUPTED); }
      q.waiting.push({ keys, run, finish, reject });
      this.#drain(id, q);
    });
  }

  #drain(id: string, q: Queue) {
    if (this.#queues.get(id) !== q) return;
    while (q.active.size < 2 && q.waiting.length) {
      const job = q.waiting.shift()!, c = new AbortController();
      q.active.set(c, job);
      void job.run(c.signal).then(job.finish, job.reject).finally(() => { q.active.delete(c); this.#drain(id, q); });
    }
    if (!q.active.size) this.#queues.delete(id);
  }

  #reserve(id: string, keys: string[]) {
    const q = this.#queues.get(id);
    if (q && [...q.active.values(), ...q.waiting].some((j) => j.keys.some((k) => keys.includes(k)))) return false;
    const now = this.#now();
    if (this.#recent.hasAny(keys, now, true)) return false;
    this.#recent.record(keys, now);
    return true;
  }

  async #deliver(id: string, a: PushChannelAlert, modes: readonly PushChannelTriggerMode[], sig: AbortSignal): Promise<PushChannelTestResponse> {
    const ch = this.store.getResolvedChannel(id);
    if (!ch || sig.aborted || !this.#canDispatch(a) || !subscribed(ch, a.category, modes)) return INTERRUPTED;
    if (!ch.config) return { ok: false, code: ch.unavailableCode ?? "invalid_target" };
    const proj = this.#project(ch.config, a), req = makeReq(ch.config, proj, this.#now());
    const first = await this.#attempt(ch.config, req, sig);
    if (!isRetryable(first) || sig.aborted || !this.#canDispatch(a)) return first;
    const ms = this.#opts.retryDelayMs ?? 1_000;
    if (ms > 0) { try { await delay(ms, undefined, { signal: sig }); } catch (e) { if (sig.aborted) return first; throw e; } }
    if (sig.aborted || !this.#canDispatch(a)) return first;
    const cur = this.store.getResolvedChannel(id);
    if (!cur?.config || !subscribed(cur, a.category, modes) || !isDeepStrictEqual(targetKey(cur.config), targetKey(ch.config)) ||
        !isDeepStrictEqual(this.#project(cur.config, a), proj)) return first;
    return this.#attempt(cur.config, req, sig);
  }

  async dispatchAlert(a: PushChannelAlert, opts: { triggerModes: readonly PushChannelTriggerMode[] }): Promise<PushChannelDeliveryOutcome[]> {
    if (!this.#canDispatch(a) || !ApnsPushCategorySchema.safeParse(a.category).success) return [];
    await this.ready;
    if (!this.#canDispatch(a)) return [];
    const jobs: Promise<PushChannelDeliveryOutcome>[] = [];
    for (const ch of this.store.listResolvedEnabledChannels()) {
      if (!subscribed(ch, a.category, opts.triggerModes)) continue;
      const id = ch.meta.id, keys = a.dedupeKey && a.dedupeKey !== a.eventId ? [`${id}\0${a.eventId}`, `${id}\0${a.dedupeKey}`] : [`${id}\0${a.eventId}`];
      if (!this.#reserve(id, keys)) continue;
      jobs.push(this.#enqueue(ch, keys, (s) => this.#deliver(id, a, opts.triggerModes, s)).then((r) => ({ channelId: id, ...r })));
    }
    return Promise.all(jobs);
  }

  #test(cfg: PushChannelConfig, sig: AbortSignal) {
    const now = this.#now();
    return this.#attempt(cfg, makeReq(cfg, this.#project(cfg, { eventId: randomUUID(), category: "assistant_alert", createdAt: now, title: "Kulo 测试通知", summary: "这是一条推送通道测试消息。" }), now), sig);
  }

  async sendTest(id: string): Promise<PushChannelTestResponse> {
    await this.ready;
    const ch = this.store.getResolvedChannel(id);
    if (!ch) throw new PushChannelStoreError(404, "push_channel_not_found", "推送通道不存在。");
    return PushChannelTestResponseSchema.parse(await this.#enqueue(ch, [], async (sig) => {
      const cur = this.store.getResolvedChannel(id);
      return cur?.config ? this.#test(cur.config, sig) : { ok: false, code: cur?.unavailableCode ?? "invalid_target" };
    }));
  }

  async sendTestPreview(input: PushChannelCreateRequest): Promise<PushChannelTestResponse> {
    const p = PushChannelCreateRequestSchema.safeParse(input);
    if (!p.success) throw new PushChannelStoreError(400, "invalid_push_channel", "推送通道参数无效。");
    if (this.#closed) return PushChannelTestResponseSchema.parse(INTERRUPTED);
    const cfg = p.data.type === "webhook" ? { ...p.data, signingSecret: randomBytes(32).toString("base64url") } : p.data;
    const c = new AbortController(); this.#previews.add(c);
    try { return PushChannelTestResponseSchema.parse(await this.#test(cfg, c.signal)); }
    finally { this.#previews.delete(c); }
  }
}
