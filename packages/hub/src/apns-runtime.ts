import { randomUUID } from "node:crypto";
import {
  PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS, notificationCollapseId,
  type ApnsEnvironment, type ApnsPushCategory, type ApnsPushDestination, type ApnsTestPushRequest,
  type ApnsTestPushResponse, type ChatDisplayItem, type ClientPresenceState, type LiveStreamState,
  type MainSessionNotificationEvent, type PushRelaySendRequest, type TicketBoardDelta, type TicketCardView,
  type TopicSummary,
} from "@kulo/protocol";
import {
  APNS_MAX_PAYLOAD_BYTES, blindCollapseId, encryptPushInnerPayload, estimateRelayApnsBytes,
  fitEncryptedInnerPayload, randomBlindCollapseId, type PushE2eeInnerPayload,
} from "./apns-e2ee.js";
import { ApnsRelaySender, type ApnsRelaySendResult } from "./apns-relay-sender.js";
import {
  ApnsStore, type ApnsDeviceState, type ApnsRelayStore, type DevicePushE2eeMaterial, type StoredApnsDevice,
} from "./apns-store.js";
import { compact } from "./core/validation.js";
import { DeviceConnectionError } from "./device-helpers.js";
import type { MobilePresenceRegistry } from "./mobile-presence.js";
import { isPrivateTopicView, mentionsHealth, type PushPrivacyPort } from "./push-privacy.js";
import { RecentDedupeCache } from "./push-vault-store.js";

type StoreOptions = ConstructorParameters<typeof ApnsStore>[0];
type Delta = Pick<TicketBoardDelta, "upsert" | "removed">;
export interface ApnsEventListener {
  onNotification(event: MainSessionNotificationEvent): void;
  onTicketDelta(delta: Delta): void;
  onTopics(topics: TopicSummary[]): void;
  onTopicView(topicId: string, messages: ChatDisplayItem[], live: LiveStreamState): void;
}
export interface ApnsRuntimeOptions {
  stateDir: string;
  hubId: string;
  devices: StoreOptions["devices"] & {
    readonly enabled: boolean;
    listMobileDeviceIds?(): Iterable<string>;
    readonly mobilePresence?: Pick<MobilePresenceRegistry,
      "isOnline" | "isActivelyForeground" | "isWatchConfirmedDetached" | "topicReadAt" | "sharesCompanionGroup">;
  };
  connectionManager: StoreOptions["connectionManager"] & { redact(text: string): string };
  subscribe?(listener: ApnsEventListener): () => void;
  getCurrentTicketBoard(): { tickets: TicketCardView[] };
  listTopics(): Promise<TopicSummary[]>;
  getSettings(): { blocks: { presentation: { value: { agentName: string } } } };
  isHandoverBarrierActive(): boolean;
  sharesBadgeOwner?(sourceDeviceId: string, targetDeviceId: string): boolean;
  onPersist?: StoreOptions["onPersist"];
  now?: () => number;
  relaySender?: Pick<ApnsRelaySender, "send" | "rotate" | "close">;
  relayStore?: ApnsRelayStore;
  privacy?: PushPrivacyPort;
}

type MobileSocket = { readonly readyState: number };
type SocketState = { deviceId: string; presence: ClientPresenceState; lastActivityAt: number; seq?: number; activeTopicId?: string };
type Binding = { token: string; generation: number; environment: ApnsEnvironment };
type Attempt = ApnsRelaySendResult & { environment?: ApnsEnvironment };
export type ResolvedPushRoute = {
  kind: "pushRelay"; generation: number; expiresAt: number; relayOrigin: string; relayToken: string; e2ee?: DevicePushE2eeMaterial;
};
export type PushAlertInput = {
  eventId: string; category: ApnsPushCategory; destination: ApnsPushDestination; collapseId: string; createdAt: number;
  title?: string; subtitle?: string; summary?: string; dedupeKey?: string; collapseRawId?: string;
  breakthrough?: boolean; urgent?: boolean; privateContext?: boolean; explicitPrivateContext?: boolean; test?: boolean;
};
export type NativeDispatchStatus = "no_ready_device" | "delivered" | "all_failed" | "unknown" | "suppressed";
type Suppression = "foreground" | "read" | "muted" | "duplicate" | "expired" | "superseded" | "handover";
export interface NativeDispatchSummary {
  status: NativeDispatchStatus; reason?: Suppression | Exclude<NativeDispatchStatus, "suppressed">;
  attemptedCount: number; deliveredCount: number; unknownCount: number; failedCount: number;
}
type Publish = (alert: PushAlertInput) => void;
type RelayJobPayload =
  | { kind: "alert"; category: ApnsPushCategory; notificationCategory: "KULO_HUB_NOTIFICATION" | "KULO_TICKET_ATTENTION" | "KULO_PROACTIVE_PUSH";
      title: string; subtitle?: string; body: string; destination: ApnsPushDestination; threadId: string; badge: number; urgent: boolean; collapseRawId: string }
  | { kind: "sync_hint"; badge?: number; clearedTopicId?: string; renewRelayToken?: true; collapseRawId: string };
type SendJob = { permitted(): boolean; build(current: StoredApnsDevice): RelayJobPayload | undefined; expiration?: number };
type Localized = readonly [en: string, zh: string];

const EVENT_TTL = 5 * 60_000;
const DAY_MS = 86_400_000;
const SUPPRESSED: Attempt = { ok: false, reason: "DispatchSuppressed" };
const INVALID_GRANT_REASONS = new Set(["invalid_relay_token", "relay_token_expired", "relay_token_revoked", "sandbox_disabled"]);
const SUPPRESSION_MAP = new Map<string, Suppression>([
  ["Foreground", "foreground"], ["AlreadyRead", "read"], ["Muted", "muted"], ["Duplicate", "duplicate"],
  ["EventExpired", "expired"], ["Superseded", "superseded"], ["DispatchSuppressed", "superseded"], ["Handover", "handover"],
]);
const GENERIC_NOTICE: Localized = ["You have a new notification.", "你有一条新通知。"];
const HEALTH_PRIVATE_NOTICE: Localized = ["New health & training update", "你有一条新的健康与训练更新"];
const CATEGORY_NOTICES: Record<ApnsPushCategory, Localized> = {
  reply_completed: ["Your reply is ready.", "你收到了新回复。"],
  attention_required: ["Open Kulo to review a request.", "请打开 Kulo 确认请求。"],
  run_failed: ["Open Kulo to review the failed run.", "请打开 Kulo 查看运行失败的详情。"],
  assistant_alert: ["Your assistant has an update.", "你的助手有一条新提醒。"],
  ticket_attention: ["A task needs your attention.", "有一项任务需要你确认。"],
  ticket_failed: ["A task failed. Open Kulo for details.", "任务执行失败，请打开 Kulo 查看。"],
  proactive_topic: ["Your assistant started a topic.", "你的助手发起了新话题。"],
};

const loc = (d: StoredApnsDevice, text: Localized) => text[d.locale === "en" ? 0 : 1];
const needsAttention = (c?: TicketCardView) => c?.status === "blocked" || (c?.status === "waiting" && c.waiting?.reason === "user");
const isFailedCard = (c?: TicketCardView) => c?.status === "failed" && c.recovery?.state !== "recovering";
const ticketSummary = (c: TicketCardView) => c.latestReport?.question || c.waiting?.detail || c.latestReport?.summary || c.userSummary;
const devBinding = (d: StoredApnsDevice): Binding => ({ token: d.apnsToken, generation: d.tokenGeneration, environment: d.environment });
const sameRelayGrant = (a: ResolvedPushRoute | undefined, b: ResolvedPushRoute): a is ResolvedPushRoute =>
  Boolean(a && a.relayToken === b.relayToken && a.generation === b.generation && a.expiresAt === b.expiresAt);
const isInvalidRelayGrant = (r: ApnsRelaySendResult) =>
  !r.ok && !r.uncertain && Boolean(r.reason) && INVALID_GRANT_REASONS.has(r.reason!) &&
  (r.status === 401 || (r.status === 403 && r.reason === "sandbox_disabled"));

export interface ApnsDispatchQueueOptions { maxConcurrentPerDevice?: number; maxPendingPerDevice?: number }
export interface ApnsDispatchFailure {
  ok: false; reason: "Superseded" | "QueueFull" | "DispatchSuppressed" | "ApnsDispatchFailed";
}
interface DispatchJob<T> { collapseId: string; run(): Promise<T> | T; settle(result: T | ApnsDispatchFailure): void }
interface DeviceQueue<T> { active: Set<string>; pending: DispatchJob<T>[] }

export class ApnsDispatchQueue<TResult extends { ok: boolean; reason?: string } = { ok: boolean; reason?: string }> {
  readonly #devices = new Map<string, DeviceQueue<TResult>>();
  readonly #maxConcurrent: number;
  readonly #maxPending: number;
  #closed = false;

  constructor({ maxConcurrentPerDevice = 2, maxPendingPerDevice = 64 }: ApnsDispatchQueueOptions = {}) {
    if (!Number.isSafeInteger(maxConcurrentPerDevice) || maxConcurrentPerDevice < 1 ||
        !Number.isSafeInteger(maxPendingPerDevice) || maxPendingPerDevice < 0) {
      throw new RangeError("Invalid APNs dispatch queue limits.");
    }
    this.#maxConcurrent = maxConcurrentPerDevice;
    this.#maxPending = maxPendingPerDevice;
  }

  get deviceCount(): number { return this.#devices.size; }
  activeCount(id: string): number { return this.#devices.get(id)?.active.size ?? 0; }
  pendingCount(id: string): number { return this.#devices.get(id)?.pending.length ?? 0; }

  enqueue(id: string, collapseId: string, run: DispatchJob<TResult>["run"]): Promise<TResult | ApnsDispatchFailure> {
    if (this.#closed) return Promise.resolve({ ok: false, reason: "DispatchSuppressed" });
    let q = this.#devices.get(id);
    if (!q) { q = { active: new Set(), pending: [] }; this.#devices.set(id, q); }
    if (!this.#maxPending && (q.active.has(collapseId) || q.active.size >= this.#maxConcurrent)) {
      return Promise.resolve({ ok: false, reason: "QueueFull" });
    }
    return new Promise((resolve) => {
      const job: DispatchJob<TResult> = { collapseId, run, settle: resolve };
      const idx = q.pending.findIndex((e) => e.collapseId === collapseId);
      if (idx >= 0) { q.pending[idx]!.settle({ ok: false, reason: "Superseded" }); q.pending[idx] = job; }
      else {
        if (q.pending.length >= this.#maxPending) q.pending.shift()?.settle({ ok: false, reason: "QueueFull" });
        q.pending.push(job);
      }
      this.#pump(id, q);
    });
  }

  #pump(id: string, q: DeviceQueue<TResult>): void {
    while (q.active.size < this.#maxConcurrent) {
      const idx = q.pending.findIndex((job) => !q.active.has(job.collapseId));
      if (idx < 0) break;
      const job = q.pending.splice(idx, 1)[0]!;
      q.active.add(job.collapseId);
      void this.#run(job).then((result) => { q.active.delete(job.collapseId); job.settle(result); this.#pump(id, q); });
    }
    if (!q.active.size && !q.pending.length && this.#devices.get(id) === q) this.#devices.delete(id);
  }

  async #run(job: DispatchJob<TResult>): Promise<TResult | ApnsDispatchFailure> {
    try { return await job.run(); }
    catch { console.warn("APNs dispatch failed while preparing or recording a delivery."); return { ok: false, reason: "ApnsDispatchFailed" }; }
  }

  discardDevice(id: string): void {
    const q = this.#devices.get(id);
    if (!q) return;
    for (const job of q.pending.splice(0)) job.settle({ ok: false, reason: "DispatchSuppressed" });
    if (!q.active.size) this.#devices.delete(id);
  }
  discardAll(): void { for (const id of this.#devices.keys()) this.discardDevice(id); }
  close(): void { this.#closed = true; this.discardAll(); }
}

export class ApnsPushRuntime {
  readonly store: ApnsStore;
  #ready: Promise<void>;
  readonly #ports: ApnsRuntimeOptions;
  readonly #now: () => number;
  readonly #relaySender: NonNullable<ApnsRuntimeOptions["relaySender"]>;
  readonly #unsubscribe?: () => void;
  readonly #sockets = new Map<MobileSocket, SocketState>();
  readonly #dispatchQueue = new ApnsDispatchQueue<Attempt>();
  readonly #recipients = new WeakMap<PushAlertInput, string[]>();
  readonly #tickets = new Map<string, TicketCardView>();
  readonly #topics = new Map<string, TopicSummary>();
  readonly #privateTopics = new Set<string>();
  readonly #privateTickets = new Set<string>();
  readonly #recent = new RecentDedupeCache(EVENT_TTL, 500, true);
  readonly #hintTimes = new Map<string, number>();
  readonly #renewals = new Map<string, { at: number; delivery: Promise<Attempt> }>();
  readonly #renewalTimer: NodeJS.Timeout;
  readonly #pendingClears = new Set<string>();
  #rootLatestTurnPrivate = false;
  #loading = true;
  #closed = false;
  #baseline = 0;
  #pendingTopics?: { topics: TopicSummary[]; publish?: Publish };

  constructor(ports: ApnsRuntimeOptions) {
    this.#ports = ports;
    this.#now = ports.now ?? Date.now;
    this.#relaySender = ports.relaySender ?? new ApnsRelaySender({ now: this.#now });
    this.store = new ApnsStore({
      stateDir: ports.stateDir, devices: ports.devices, connectionManager: ports.connectionManager,
      relayStore: ports.relayStore, now: this.#now, onPersist: ports.onPersist,
      onCredentialsChanged: (gen) => { this.#relaySender.rotate(gen); },
    });
    this.#ready = this.#load(this.store.ready);
    this.#renewalTimer = setInterval(() => { void this.renewExpiringDevices(); }, DAY_MS).unref();
    this.#unsubscribe = ports.subscribe?.({
      onNotification: (e) => this.handleNotification(e),
      onTicketDelta: (d) => this.handleTicketDelta(d),
      onTopics: (t) => this.handleTopics(t),
      onTopicView: (id, m, l) => this.handleTopicView(id, m, l),
    });
  }

  get ready(): Promise<void> { return this.#ready; }
  reloadFromDisk(): Promise<void> { return (this.#ready = this.#load(this.store.reloadFromDisk())); }

  #load(loaded: Promise<void>): Promise<void> {
    const ready = (async () => {
      const baseline = ++this.#baseline;
      this.#loading = true; this.#pendingTopics = undefined;
      const [topics] = await Promise.all([(async () => {
        this.#tickets.clear();
        for (const t of this.#ports.getCurrentTicketBoard().tickets) this.#rememberTicket(t, true);
        return this.#ports.listTopics();
      })(), loaded]);
      if (this.#closed || baseline !== this.#baseline) return;
      this.#topics.clear();
      this.#onTopics(topics, true);
      this.#loading = false;
      for (const id of this.#pendingClears) this.#clearBadge(id);
      this.#pendingClears.clear();
      this.#flushPendingTopics();
      void this.renewExpiringDevices();
    })();
    void ready.catch(() => { if (!this.#closed) console.warn("APNs state could not be loaded."); });
    return ready;
  }

  #flushPendingTopics(): void {
    const pending = this.#pendingTopics; this.#pendingTopics = undefined;
    if (pending) this.handleTopics(pending.topics, pending.publish);
  }

  onSocketOpen(ws: MobileSocket, deviceId: string, initial: ClientPresenceState = "background"): void {
    if (!this.#closed && this.#ports.devices.isMobilePrincipal(deviceId)) {
      this.#sockets.set(ws, { deviceId, presence: initial, lastActivityAt: this.#now() });
    }
  }
  onSocketActivity(ws: MobileSocket): void { const s = this.#sockets.get(ws); if (s) s.lastActivityAt = this.#now(); }
  onSocketClose(ws: MobileSocket): void { this.#sockets.delete(ws); }

  onClientPresence(ws: MobileSocket, state: unknown, activeTopicId?: unknown, seq?: unknown): void {
    if ((state !== "foreground" && state !== "background") ||
        (activeTopicId !== undefined && (typeof activeTopicId !== "string" || !/^[^\x00-\x20\x7f/\\]+$/u.test(activeTopicId))) ||
        (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0))) {
      throw new DeviceConnectionError("Invalid client presence.", 400, "invalid_presence");
    }
    const s = this.#sockets.get(ws);
    if (!s || (seq !== undefined && s.seq !== undefined && seq <= s.seq)) return;
    if (seq !== undefined) s.seq = seq;
    s.presence = state; s.activeTopicId = activeTopicId; s.lastActivityAt = this.#now();
    if (state === "foreground") this.onDeviceForeground(s.deviceId);
  }

  onDeviceForeground(id: string): void {
    if (this.#closed || !this.#ports.devices.isMobilePrincipal(id)) return;
    if (this.#loading) this.#pendingClears.add(id); else this.#clearBadge(id);
  }

  #clearBadge(id: string): void {
    if (!this.store.getDeviceState(id).pendingBadgeCount) return;
    this.store.updateDeviceState(id, { pendingBadgeCount: 0 });
    this.#hintOtherDevices(id);
  }

  isDeviceOnline(id: string): boolean {
    for (const [ws, s] of this.#sockets) if (s.deviceId === id && ws.readyState === 1) return true;
    return this.#ports.devices.mobilePresence?.isOnline(id) === true;
  }

  isDeviceActivelyForeground(id: string, now = this.#now()): boolean {
    for (const [ws, s] of this.#sockets) {
      if (s.deviceId === id && ws.readyState === 1 && s.presence === "foreground" && now - s.lastActivityAt < 15_000) return true;
    }
    return this.#ports.devices.mobilePresence?.isActivelyForeground(id, now) === true;
  }

  onPushRegistrationRemoved(id: string): void {
    this.#dispatchQueue.discardDevice(id);
    this.#hintTimes.delete(id); this.#renewals.delete(id); this.#pendingClears.delete(id);
    this.#recent.deleteByPrefix(id + "\0");
  }

  onDeviceRemoved(id: string): Promise<void> {
    this.onPushRegistrationRemoved(id);
    for (const [ws, s] of this.#sockets) if (s.deviceId === id) this.#sockets.delete(ws);
    return this.store.removeDevice(id, { allowDeferredVaultCleanup: true });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true; clearInterval(this.#renewalTimer); this.#unsubscribe?.();
    this.#dispatchQueue.close(); this.#sockets.clear(); this.#relaySender.close();
  }

  #canDispatch(): boolean {
    return !this.#closed && !this.#loading && this.#ports.devices.enabled && !this.#ports.isHandoverBarrierActive();
  }

  #mobileIds(): string[] {
    const devs = this.#ports.devices, ids = new Set(devs.listMobileDeviceIds?.());
    for (const { deviceId } of this.store.listDevices()) ids.add(deviceId);
    for (const { deviceId } of this.#sockets.values()) ids.add(deviceId);
    return [...ids].filter((id) => devs.isMobilePrincipal(id));
  }

  isAnyMobileForeground(now = this.#now()): boolean {
    return this.#ports.devices.enabled && this.#mobileIds().some((id) => this.isDeviceActivelyForeground(id, now));
  }

  hasUnreadEligibleDevice(alert: PushAlertInput): boolean {
    const { destination } = alert;
    const unread = (id: string) => alert.breakthrough || destination.kind !== "topic" ||
      (this.#ports.devices.mobilePresence?.topicReadAt(id, destination.topicId) ?? -Infinity) < alert.createdAt;
    let ids = this.#recipients.get(alert);
    if (!ids?.length) {
      const paired = this.store.listDevices().filter((d) => this.#ports.devices.isMobilePrincipal(d.deviceId));
      const routed = paired.filter((d) => this.#resolveRoute(d));
      ids = paired.length ? (routed.length ? routed : paired).map((d) => d.deviceId) : this.#mobileIds();
    }
    return !ids.length || ids.some((id) => {
      const d = this.store.getDevice(id);
      return unread(id) && (!d || (!d.mutedCategories?.includes(alert.category) && !this.#companionHandlesAlert(d, alert.breakthrough)));
    });
  }

  #mentionsHealth = (...values: (string | undefined)[]): boolean =>
    mentionsHealth(...values) || this.#ports.privacy?.mentionsHealth(...values) === true;

  #rememberTicket(card: TicketCardView, baseline = false): void {
    const origin = card.originTopicId ?? "root";
    const newPriv = !baseline && !this.#tickets.has(card.id) && (origin === "root" ? this.#rootLatestTurnPrivate : this.#privateTopics.has(origin));
    this.#tickets.set(card.id, card);
    if (newPriv || this.#mentionsHealth(card.title, card.userSummary, card.latestReport?.summary, card.latestReport?.question, card.waiting?.detail)) {
      this.#privateTickets.add(card.id);
    }
  }

  isTopicPrivate(id: string): boolean {
    return (id === "root" ? this.#rootLatestTurnPrivate : this.#privateTopics.has(id)) || this.#ports.privacy?.isTopicPrivate(id) === true;
  }
  hasPrivateTicketProvenance(id: string): boolean { return this.#privateTickets.has(id); }
  isTicketPrivate(id: string): boolean {
    return this.#privateTickets.has(id) || this.#ports.privacy?.isTicketPrivate(id) === true ||
      this.isTopicPrivate(this.#tickets.get(id)?.originTopicId ?? "root");
  }
  #dstPrivate(dst: ApnsPushDestination): boolean {
    return dst.kind === "topic" ? this.isTopicPrivate(dst.topicId) : this.isTicketPrivate(dst.ticketId);
  }

  #publish(alert: PushAlertInput, publish?: Publish): void {
    alert.privateContext ||= alert.explicitPrivateContext || this.#dstPrivate(alert.destination) ||
      this.#mentionsHealth(alert.title, alert.subtitle, alert.summary, this.#ports.getSettings().blocks.presentation.value.agentName);
    if (publish) publish(alert); else void this.dispatchAlert(alert);
  }

  #topicAlert(topicId: string, rawId: string, fields: Omit<PushAlertInput, "destination" | "collapseId" | "collapseRawId">): PushAlertInput {
    return {
      ...fields, destination: { kind: "topic", hubId: this.#ports.hubId, topicId },
      collapseId: notificationCollapseId("hub", rawId), collapseRawId: rawId,
    };
  }

  handleTopicView(id: string, messages: ChatDisplayItem[], live: LiveStreamState): boolean {
    if (id !== "root" && this.#privateTopics.has(id)) return true;
    const priv = isPrivateTopicView(messages, live, id === "root", this.#mentionsHealth);
    if (id === "root") this.#rootLatestTurnPrivate = priv; else if (priv) this.#privateTopics.add(id);
    return this.isTopicPrivate(id);
  }

  handleNotification(event: MainSessionNotificationEvent, publish?: Publish): void {
    const topic = this.#topics.get(event.topicId);
    this.#publish(this.#topicAlert(event.topicId, event.dedupeKey || event.id, {
      eventId: event.id, category: event.kind, createdAt: event.createdAt, summary: event.summary,
      subtitle: event.topicTitle || (event.topicId === "root" ? undefined : topic?.title), dedupeKey: event.dedupeKey,
      urgent: event.kind === "attention_required" || event.urgency === "critical" || event.urgency === "high",
      breakthrough: event.breakthroughForeground, privateContext: event.privateContext === true, explicitPrivateContext: event.privateContext === true,
    }), publish);
  }

  handleTopics(topics: TopicSummary[], publish?: Publish): void { this.#onTopics(topics, false, publish); }

  #onTopics(topics: TopicSummary[], baseline: boolean, publish?: Publish): void {
    const loading = this.#loading && !baseline;
    if (loading) this.#pendingTopics = { topics, publish };
    for (const t of topics) {
      if (t.id !== "root" && this.#mentionsHealth(t.title, t.lastMessagePreview)) this.#privateTopics.add(t.id);
      if (loading) continue;
      const known = this.#topics.has(t.id);
      this.#topics.set(t.id, t);
      if (baseline || known || t.origin !== "proactive" || t.deletedAt !== undefined) continue;
      const id = "proactive." + t.id;
      this.#publish(this.#topicAlert(t.id, id, {
        eventId: id, category: "proactive_topic", createdAt: t.createdAt,
        subtitle: t.title, summary: t.lastMessagePreview, dedupeKey: t.situationId ? "situation:" + t.situationId : undefined,
      }), publish);
    }
  }

  handleTicketDelta(delta: Delta, publish?: Publish): void {
    for (const card of delta.upsert) {
      const prev = this.#tickets.get(card.id);
      this.#rememberTicket(card);
      const attn = needsAttention(card) && !needsAttention(prev), fail = isFailedCard(card) && !isFailedCard(prev);
      if (attn || fail) {
        const id = (attn ? "blocked." : "failed.") + card.id + "." + card.updatedAt;
        this.#publish({
          eventId: id, category: attn ? "ticket_attention" : "ticket_failed",
          destination: { kind: "task", hubId: this.#ports.hubId, ticketId: card.id },
          collapseId: attn ? notificationCollapseId("blocked", card.id) : notificationCollapseId("hub", id),
          collapseRawId: attn ? card.id : id, createdAt: card.updatedAt, title: card.title,
          summary: ticketSummary(card), urgent: attn, privateContext: this.isTicketPrivate(card.id),
        }, publish);
      }
    }
    for (const id of delta.removed) { this.#tickets.delete(id); this.#privateTickets.delete(id); }
  }

  #resolveRoute(device?: StoredApnsDevice, validAt = this.#now()): ResolvedPushRoute | undefined {
    if (!device || !this.#ports.devices.enabled || !this.#ports.devices.isMobilePrincipal(device.deviceId)) return;
    const relay = this.store.relayStore, grant = device.pushRelay;
    if (!relay.enabled || !grant || grant.origin !== relay.relayOrigin || grant.expiresAt <= validAt) return;
    const key = relay.getDevicePushKey(device.deviceId);
    const e2ee = key?.kid === device.e2ee?.kid && key?.keyVersion === device.e2ee?.keyVersion ? key : undefined;
    return { kind: "pushRelay", generation: grant.grantGeneration, expiresAt: grant.expiresAt, relayOrigin: grant.origin, relayToken: grant.relayToken, e2ee };
  }

  getDeviceRouteLabel(id: string): "pushRelay" | "pending" | "unavailable" {
    if (this.#resolveRoute(this.store.getDevice(id))) return "pushRelay";
    return this.#ports.devices.enabled && this.#ports.devices.isMobilePrincipal(id) && this.store.relayStore.enabled ? "pending" : "unavailable";
  }

  async dispatchAlert(alert: PushAlertInput, onProgress?: (result: NativeDispatchSummary) => void): Promise<NativeDispatchSummary> {
    const counts = { attemptedCount: 0, deliveredCount: 0, unknownCount: 0, failedCount: 0 };
    const privPub = alert.privateContext || alert.explicitPrivateContext || this.#dstPrivate(alert.destination);
    while (this.#loading && !this.#closed && !this.#ports.isHandoverBarrierActive()) {
      try { await this.ready; } catch { break; }
    }
    if (this.#closed || this.#loading || this.#ports.isHandoverBarrierActive()) return { ...counts, status: "suppressed", reason: "handover" };
    if (this.#now() - alert.createdAt > EVENT_TTL) return { ...counts, status: "suppressed", reason: "expired" };
    const devices = this.store.listDevices().filter((d) => this.#resolveRoute(d));
    this.#recipients.set(alert, devices.map((d) => d.deviceId));
    let reason: Suppression | undefined;
    await Promise.all(devices.map(async (device) => {
      const res = await this.#alert(device, privPub ? { ...alert, privateContext: true } : alert);
      const sup = SUPPRESSION_MAP.get(res.reason ?? "");
      if (res.ok) counts.deliveredCount++;
      else if (res.uncertain) counts.unknownCount++;
      else if (sup) { reason ??= sup; return; }
      else if (res.reason === "DeviceNotReady" || res.reason === "CompanionMirrors") return;
      else counts.failedCount++;
      counts.attemptedCount++;
      const status = counts.deliveredCount ? "delivered" : counts.unknownCount ? "unknown" : undefined;
      if (status) onProgress?.({ ...counts, status, reason: status });
    }));
    const status: NativeDispatchStatus = counts.deliveredCount ? "delivered" : counts.unknownCount ? "unknown"
      : counts.failedCount ? "all_failed" : reason ? "suppressed" : "no_ready_device";
    return { ...counts, status, reason: status === "suppressed" ? reason : status };
  }

  #companionHandlesAlert(device: StoredApnsDevice, breakthrough = false): boolean {
    const phoneId = device.platform === "watchos" ? device.companionDeviceId : undefined;
    if (!phoneId || this.#ports.devices.mobileIdentity?.(phoneId)?.platform !== "ios") return false;
    if (!breakthrough && this.isDeviceActivelyForeground(phoneId)) return true;
    return Boolean(this.#resolveRoute(this.store.getDevice(phoneId))) &&
      !this.#ports.devices.mobilePresence?.isWatchConfirmedDetached(device.deviceId, phoneId, this.#now());
  }

  #alert(device: StoredApnsDevice, alert: PushAlertInput): Promise<Attempt> {
    const { destination } = alert;
    const skipped = () => {
      const cur = this.store.getDevice(device.deviceId);
      if (!cur) return "DeviceNotReady";
      if (alert.test) return;
      if (cur.mutedCategories?.includes(alert.category)) return "Muted";
      if (!alert.breakthrough && this.isDeviceActivelyForeground(cur.deviceId)) return "Foreground";
      if (this.#companionHandlesAlert(cur, alert.breakthrough)) {
        return !alert.breakthrough && this.isDeviceActivelyForeground(cur.companionDeviceId!) ? "Foreground" : "CompanionMirrors";
      }
      const readAt = destination.kind === "topic" ? this.#ports.devices.mobilePresence?.topicReadAt(cur.deviceId, destination.topicId) : undefined;
      if (!alert.breakthrough && readAt !== undefined && readAt >= alert.createdAt) return "AlreadyRead";
    };
    const skip = skipped();
    if (skip) return Promise.resolve({ ok: false, reason: skip });
    const privPub = alert.privateContext || alert.explicitPrivateContext || this.#dstPrivate(destination);
    const prefix = (alert.category === "ticket_attention" ? "blocked" : "hub") + ".";
    const collapseRawId = alert.collapseRawId || (alert.collapseId.startsWith(prefix) ? alert.collapseId.slice(prefix.length) : undefined) || alert.eventId;
    return this.#dispatchDevice(device, devBinding(device), alert.collapseId, alert.createdAt, {
      permitted: () => !skipped(),
      build: (cur) => {
        const now = this.#now();
        const keys = [alert.eventId, ...(alert.dedupeKey ? [alert.dedupeKey] : [])].map((k) => `${cur.deviceId}\0${k}`);
        if (this.#recent.hasAny(keys, now)) return;
        const agent = this.#ports.getSettings().blocks.presentation.value.agentName;
        const globalPreview = this.store.getContentPreview();
        const preview = privPub || this.#dstPrivate(destination) || this.#mentionsHealth(alert.title, alert.subtitle, alert.summary, agent) ? "none" : globalPreview;
        const privNotice = alert.explicitPrivateContext && globalPreview !== "none" ? HEALTH_PRIVATE_NOTICE : GENERIC_NOTICE;
        const redact = (s: string) => this.#ports.connectionManager.redact(s);
        const badge = Math.min(99, this.store.getDeviceState(cur.deviceId).pendingBadgeCount + 1);
        const payload: RelayJobPayload = {
          kind: "alert", category: alert.category,
          notificationCategory: alert.category === "ticket_attention" ? "KULO_TICKET_ATTENTION"
            : alert.category === "proactive_topic" ? "KULO_PROACTIVE_PUSH" : "KULO_HUB_NOTIFICATION",
          title: redact(preview === "none" ? "Kulo" : alert.title || agent || "Kulo"),
          ...(preview !== "none" && alert.subtitle ? { subtitle: redact(alert.subtitle) } : {}),
          body: redact(preview === "full" && alert.summary ? alert.summary : loc(cur,
            preview === "none" ? privNotice : alert.test ? ["Test notification received.", "已收到测试推送。"] : CATEGORY_NOTICES[alert.category])),
          destination, threadId: destination.kind === "task" ? "task:" + destination.ticketId : "topic:" + destination.topicId,
          badge, urgent: Boolean(alert.urgent || alert.breakthrough), collapseRawId,
        };
        this.store.updateDeviceState(cur.deviceId, { pendingBadgeCount: badge });
        this.#recent.record(keys, now);
        return payload;
      },
      expiration: alert.test ? 0 : undefined,
    }).then((res) => {
      if (!alert.test && res.ok) this.#maybeRenew(device);
      const sup = res.reason === "DispatchSuppressed" && !res.uncertain ? skipped() : undefined;
      return sup ? { ...res, reason: sup } : res;
    });
  }

  #hintOtherDevices(sourceId: string): void {
    const shares = this.#ports.sharesBadgeOwner;
    if (!shares || !this.#canDispatch()) return;
    const now = this.#now();
    for (const d of this.store.listDevices()) {
      const permitted = () => this.#ports.devices.isMobilePrincipal(sourceId) && shares(sourceId, d.deviceId) && !this.isDeviceActivelyForeground(d.deviceId);
      if (d.deviceId === sourceId || !this.#resolveRoute(d) || !permitted() ||
          !this.store.getDeviceState(d.deviceId).pendingBadgeCount || now - (this.#hintTimes.get(d.deviceId) ?? -Infinity) < 60_000) continue;
      this.#hintTimes.set(d.deviceId, now);
      void this.#background(d, "badge-sync", now, { badge: 0 }, permitted);
    }
  }

  async onTopicsRead(sourceDeviceId: string, advancedTopicIds: readonly string[]): Promise<void> {
    if (this.#closed || !advancedTopicIds.length) return;
    if (this.#loading) return this.ready.then(() => this.onTopicsRead(sourceDeviceId, advancedTopicIds), () => undefined);
    if (!this.#canDispatch()) return;
    const now = this.#now();
    await Promise.all(this.store.listDevices().map(async (d) => {
      const permitted = () => this.#ports.devices.mobilePresence?.sharesCompanionGroup(sourceDeviceId, d.deviceId) === true;
      for (const clearedTopicId of advancedTopicIds) {
        if (!permitted()) return;
        const r = await this.#background(d, "topic-read." + clearedTopicId, now, { clearedTopicId }, permitted);
        if (r.reason === "DeviceNotReady" || r.reason === "DispatchSuppressed") return;
      }
    }));
  }

  #background(d: StoredApnsDevice, key: string, now: number, fields: { badge?: number; clearedTopicId?: string },
    permitted: () => boolean, renew = false): Promise<Attempt> {
    const collapseRawId = fields.clearedTopicId ? "topic-read\0" + fields.clearedTopicId : renew ? "relay-renewal\0" : "badge-sync\0";
    return this.#dispatchDevice(d, devBinding(d), notificationCollapseId("hub", key), now, {
      permitted,
      build: () => compact({ kind: "sync_hint" as const, badge: fields.badge, clearedTopicId: fields.clearedTopicId, renewRelayToken: renew ? (true as const) : undefined, collapseRawId }),
    });
  }

  async renewExpiringDevices(): Promise<void> {
    if (this.#canDispatch() && this.store.relayStore.enabled) await Promise.all(this.store.listDevices().map((d) => this.#maybeRenew(d)));
  }

  #maybeRenew(d: StoredApnsDevice): Promise<Attempt> | undefined {
    const now = this.#now(), grant = d.pushRelay;
    if (!grant || grant.expiresAt - now > PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS * DAY_MS) return;
    const prior = this.#renewals.get(d.deviceId);
    if (prior && now - prior.at < DAY_MS) return prior.delivery;
    const permitted = () => { const r = this.#resolveRoute(this.store.getDevice(d.deviceId)); return Boolean(r?.e2ee && r.relayToken === grant.relayToken); };
    if (!permitted()) return;
    const delivery = this.#background(d, "relay-renewal", now, {}, permitted, true);
    this.#renewals.set(d.deviceId, { at: now, delivery });
    void delivery.then((res) => { if (res.reason === "DispatchSuppressed" && this.#renewals.get(d.deviceId)?.delivery === delivery) this.#renewals.delete(d.deviceId); });
    return delivery;
  }

  async sendTestPush(input: ApnsTestPushRequest): Promise<ApnsTestPushResponse> {
    await this.ready;
    const devices = this.store.listDevices().filter((d) => !input.deviceId || d.deviceId === input.deviceId);
    if (!devices.some((d) => this.#resolveRoute(d))) throw new DeviceConnectionError("APNs is not configured.", 409, "apns_not_configured");
    const id = "test." + randomUUID();
    const alert = this.#topicAlert("root", id, {
      eventId: id, category: "assistant_alert", createdAt: this.#now(), title: input.title, summary: input.body, test: true,
    });
    const results = await Promise.all(devices.map(async (d) => {
      const r = await this.#alert(d, alert);
      return {
        deviceId: d.deviceId, deviceName: this.#ports.devices.chatMessageSource?.(d.deviceId)?.name ?? d.deviceId,
        environment: r.environment ?? d.environment, ok: r.ok, status: r.status, apnsId: r.apnsId, reason: r.reason,
      };
    }));
    return { results };
  }

  #dispatchDevice(device: StoredApnsDevice, binding: Binding, collapseId: string, createdAt: number, job: SendJob): Promise<Attempt> {
    const id = device.deviceId, initial = this.#resolveRoute(device), gen = this.store.credentialGeneration;
    if (!this.#canDispatch() || !initial) return Promise.resolve({ ok: false, reason: "DeviceNotReady" });
    const current = () => {
      const cur = this.store.getDevice(id);
      return this.#canDispatch() && this.store.credentialGeneration === gen && this.#ports.devices.isMobilePrincipal(id) &&
        Boolean(cur && cur.apnsToken === binding.token && cur.tokenGeneration === binding.generation);
    };
    const permitted = () => current() && job.permitted() && this.#now() - createdAt <= EVENT_TTL;
    return this.#dispatchQueue.enqueue(id, collapseId, async () => {
      if (!permitted()) return this.#now() - createdAt > EVENT_TTL ? { ok: false, reason: "EventExpired" } : SUPPRESSED;
      const devNow = this.store.getDevice(id)!, route = this.#resolveRoute(devNow);
      if (!sameRelayGrant(route, initial)) return SUPPRESSED;
      const payload = job.build(devNow);
      if (!payload) return { ok: false, reason: "Duplicate" };
      return this.#sendRelay(this.store.getDevice(id)!, route, payload, createdAt, job.expiration, current, permitted);
    });
  }

  async #sendRelay(
    device: StoredApnsDevice, route: ResolvedPushRoute, payload: RelayJobPayload,
    createdAt: number, expiration: number | undefined, current: () => boolean, permitted: () => boolean,
  ): Promise<Attempt> {
    const key = route.e2ee, deviceId = device.deviceId;
    const kind = payload.kind === "alert" && payload.category === "ticket_attention" ? "blocked" : "hub";
    const inner: PushE2eeInnerPayload = payload.kind === "sync_hint"
      ? compact({ kind: "sync_hint" as const, badge: payload.badge, clearedTopicId: payload.clearedTopicId, renewRelayToken: payload.renewRelayToken })
      : compact({ kind: payload.category, hubId: this.#ports.hubId, t: payload.title, st: payload.subtitle, b: payload.body, dst: payload.destination, th: payload.threadId });
    const cid = key ? await blindCollapseId(kind, payload.collapseRawId, key.pushKey) : randomBlindCollapseId(kind);
    const id = randomUUID();
    const base = { relayToken: route.relayToken, collapseIdHash: cid, notificationId: id, expiration };
    const request: PushRelaySendRequest = payload.kind === "alert"
      ? { ...base, pushType: "e2ee_alert", locale: device.locale, category: payload.notificationCategory, urgent: payload.urgent, badge: payload.badge }
      : { ...base, pushType: "e2ee_background" };
    if (key) {
      const aad = { kid: key.kid, kv: key.keyVersion, id, cid };
      request.enc = encryptPushInnerPayload(fitEncryptedInnerPayload(inner, { ...request, ...aad }), key.pushKey, aad);
    }
    if (estimateRelayApnsBytes(request, request.enc) > APNS_MAX_PAYLOAD_BYTES) return { ok: false, reason: "PayloadTooLarge" };
    const boundRoute = (at?: number) => {
      const t = this.#resolveRoute(this.store.getDevice(deviceId), at);
      return current() && sameRelayGrant(t, route) ? t : undefined;
    };
    const active = () => {
      const t = boundRoute();
      return Boolean(t && t.e2ee?.kid === key?.kid && t.e2ee?.keyVersion === key?.keyVersion && t.e2ee?.pushKeyB64Url === key?.pushKeyB64Url);
    };
    const shouldSend = () => permitted() && active();
    const sentAt = this.#now();
    if (!shouldSend()) return SUPPRESSED;
    const result = await this.#relaySender.send({ relayOrigin: route.relayOrigin, generation: this.store.credentialGeneration, request, createdAt, shouldSend });
    const bad = !result.ok && !result.uncertain && result.status === 400 && result.reason === "BadDeviceToken";
    const grantRejected = !result.ok && !result.uncertain && (result.status === 410 || isInvalidRelayGrant(result) || bad);
    if (!(grantRejected ? Boolean(boundRoute(sentAt)) : active()) || result.reason === "DispatchSuppressed") return result;
    try {
      const st = this.store.getDeviceState(deviceId);
      const errors = bad ? (st.badTokenRoute === "pushRelay" ? st.consecutiveBadTokenErrors + 1 : 1) : 0;
      const receiptState: Partial<ApnsDeviceState> = {
        consecutiveBadTokenErrors: errors, badTokenRoute: bad ? "pushRelay" : undefined,
        ...(result.ok
          ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined }
          : { lastErrorAt: this.#now(), lastErrorCode: result.reason ?? "RelayDeliveryFailed" }),
      };
      if (grantRejected && (!bad || errors >= 2)) {
        const ts = result.status === 410 ? (result.timestamp ?? device.updatedAt) : undefined;
        await this.store.clearDevicePushRelay(deviceId, route.relayToken, ts, { expectedGrant: { grantGeneration: route.generation, expiresAt: route.expiresAt }, receiptState });
      } else this.store.updateDeviceState(deviceId, receiptState);
    } catch { console.warn("APNs delivery state could not be updated."); }
    return result;
  }
}

export const createApnsRuntime = (ports: ApnsRuntimeOptions): ApnsPushRuntime => new ApnsPushRuntime(ports);
