import { PUSH_TTL as TTL, PushPermit, type AuthorizePushQuiet, type PushQuietLease } from "./push-quiet.js";
import { randomUUID } from "node:crypto";
import {
  PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS, notificationCollapseId, previewText,
  type ApnsEnvironment, type ApnsPushCategory, type ApnsPushDestination, type ApnsTestPushRequest,
  type ApnsTestPushResponse, type ChatDisplayItem, type ClientPresenceState, type LiveStreamState,
  type MainSessionNotificationEvent, type PushRelaySendRequest, type TicketBoardDelta, type TicketCardView,
  type TopicSummary,
} from "@kulo/protocol";
import { badgePosition, changeBadges, readBadges, reserveBadge } from "./apns-badges.js";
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
import { ticketPushSummary, type BindTicketPush, type PushAuthorization } from "./push-ticket-authorization.js";
import { RecentDedupeCache } from "./push-vault-store.js";

type StoreOpts = ConstructorParameters<typeof ApnsStore>[0];
export interface ApnsEventListener {
  onNotification(event: MainSessionNotificationEvent): void;
  onUrgentPush?(event: MainSessionNotificationEvent): void;
  onTicketDelta(delta: Pick<TicketBoardDelta, "upsert" | "removed">): void;
  onTopics(topics: TopicSummary[]): void;
  onTopicView(topicId: string, messages: ChatDisplayItem[], live: LiveStreamState): void;
}
export interface ApnsRuntimeOptions {
  stateDir: string; hubId: string; authorizeQuiet?: AuthorizePushQuiet;
  devices: StoreOpts["devices"] & {
    readonly enabled: boolean; listMobileDeviceIds?(): Iterable<string>;
    readonly mobilePresence?: Pick<MobilePresenceRegistry, "isOnline" | "isActivelyForeground" | "isWatchConfirmedDetached" | "topicReadAt" | "sharesReadScope" | "readCursors">;
  };
  connectionManager: StoreOpts["connectionManager"] & { redact(text: string): string };
  subscribe?(listener: ApnsEventListener): () => void;
  getCurrentTicketBoard(): { tickets: TicketCardView[] };
  listTopics(): Promise<TopicSummary[]>;
  getSettings(): { blocks: { presentation: { value: { agentName: string } } } };
  isHandoverBarrierActive(): boolean;
  sharesBadgeOwner?(sourceId: string, targetId: string): boolean;
  onPersist?: StoreOpts["onPersist"]; now?: () => number;
  relaySender?: Pick<ApnsRelaySender, "send" | "rotate" | "close">;
  relayStore?: ApnsRelayStore; privacy?: PushPrivacyPort;
}
export type ResolvedPushRoute = {
  kind: "pushRelay"; generation: number; expiresAt: number; relayOrigin: string; relayToken: string; e2ee?: DevicePushE2eeMaterial;
};
export type PushAlertInput = {
  eventId: string; category: ApnsPushCategory; destination: ApnsPushDestination; collapseId: string; createdAt: number;
  messageAt?: number; expiresAt?: number; quietLease?: PushQuietLease; nativeOnly?: boolean;
  replyTarget?: Exclude<PushE2eeInnerPayload, { kind: "sync_hint" }>["replyTarget"];
  title?: string; subtitle?: string; summary?: string; dedupeKey?: string; collapseRawId?: string;
  breakthrough?: boolean; urgent?: boolean; privateContext?: boolean; explicitPrivateContext?: boolean; test?: boolean;
  authorize?: PushAuthorization;
};
export type NativeDispatchStatus = "no_ready_device" | "delivered" | "all_failed" | "unknown" | "suppressed";
type Suppression = "quiet" | "foreground" | "read" | "muted" | "duplicate" | "expired" | "superseded" | "handover";
export interface NativeDispatchSummary {
  status: NativeDispatchStatus; reason?: Suppression | Exclude<NativeDispatchStatus, "suppressed">;
  attemptedCount: number; deliveredCount: number; unknownCount: number; failedCount: number;
}
export interface ApnsDispatchQueueOptions { maxConcurrentPerDevice?: number; maxPendingPerDevice?: number }
export interface ApnsDispatchFailure { ok: false; reason: "Superseded" | "QueueFull" | "DispatchSuppressed" | "ApnsDispatchFailed" }

type Sock = { readonly readyState: number };
type SockState = { deviceId: string; presence: ClientPresenceState; lastActivityAt: number; seq?: number; activeTopicId?: string };
type Attempt = ApnsRelaySendResult & { environment?: ApnsEnvironment };
type Publish = (alert: PushAlertInput) => void;
type BuiltRelay = {
  kind: "hub" | "blocked"; collapseRawId: string; inner: PushE2eeInnerPayload;
  outer: Omit<PushRelaySendRequest, "relayToken" | "collapseIdHash" | "notificationId" | "expiration" | "enc">;
};
type SendJob = { permit?: PushPermit; permitted(): boolean; build(d: StoredApnsDevice): BuiltRelay | undefined; expiration?: number; authorize?: PushAuthorization };
type Job<T> = { collapseId: string; run(): Promise<T> | T; settle(r: T | ApnsDispatchFailure): void };

const DAY = 86_400_000;
const SUPPRESSED: Attempt = { ok: false, reason: "DispatchSuppressed" };
const BAD_GRANT = new Set(["invalid_relay_token", "relay_token_expired", "relay_token_revoked", "sandbox_disabled"]);
const SUPPRESS_MAP: Record<string, Suppression> = {
  QuietHours: "quiet", Foreground: "foreground", AlreadyRead: "read", Muted: "muted", Duplicate: "duplicate",
  EventExpired: "expired", Superseded: "superseded", DispatchSuppressed: "superseded", Handover: "handover",
};
const GENERIC: readonly [string, string] = ["You have a new notification.", "你有一条新通知。"];
const HEALTH_PRIV: readonly [string, string] = ["New health & training update", "你有一条新的健康与训练更新"];
const NOTICES: Record<ApnsPushCategory, readonly [string, string]> = {
  reply_completed: ["Your reply is ready.", "你收到了新回复。"],
  attention_required: ["Open Kulo to review a request.", "请打开 Kulo 确认请求。"],
  run_failed: ["Open Kulo to review the failed run.", "请打开 Kulo 查看运行失败的详情。"],
  assistant_alert: ["Your assistant has an update.", "你的助手有一条新提醒。"],
  ticket_attention: ["A task needs your attention.", "有一项任务需要你确认。"],
  ticket_failed: ["A task failed. Open Kulo for details.", "任务执行失败，请打开 Kulo 查看。"],
  proactive_topic: ["Your assistant started a topic.", "你的助手发起了新话题。"],
};
const loc = (d: StoredApnsDevice, t: readonly [string, string]) => t[d.locale === "en" ? 0 : 1];
const needsAttn = (c?: TicketCardView) => c?.status === "blocked" || (c?.status === "waiting" && c.waiting?.reason === "user");
const isFailed = (c?: TicketCardView) => c?.status === "failed" && c.recovery?.state !== "recovering";
const canNotify = (c?: TicketCardView) => c?.resultDelivery === undefined || c.resultDelivery === "submitted";
const sameGrant = (a: ResolvedPushRoute | undefined, b: ResolvedPushRoute): a is ResolvedPushRoute =>
  Boolean(a && a.relayToken === b.relayToken && a.generation === b.generation && a.expiresAt === b.expiresAt);

export class ApnsDispatchQueue<TResult extends { ok: boolean; reason?: string } = { ok: boolean; reason?: string }> {
  readonly #devs = new Map<string, { active: Set<string>; pending: Job<TResult>[] }>();
  readonly #maxC: number;
  readonly #maxP: number;
  #closed = false;

  constructor({ maxConcurrentPerDevice = 2, maxPendingPerDevice = 64 }: ApnsDispatchQueueOptions = {}) {
    if (!Number.isSafeInteger(maxConcurrentPerDevice) || maxConcurrentPerDevice < 1 || !Number.isSafeInteger(maxPendingPerDevice) || maxPendingPerDevice < 0) {
      throw new RangeError("Invalid APNs dispatch queue limits.");
    }
    this.#maxC = maxConcurrentPerDevice; this.#maxP = maxPendingPerDevice;
  }
  get deviceCount() { return this.#devs.size; }
  activeCount(id: string) { return this.#devs.get(id)?.active.size ?? 0; }
  pendingCount(id: string) { return this.#devs.get(id)?.pending.length ?? 0; }

  enqueue(id: string, collapseId: string, run: Job<TResult>["run"]): Promise<TResult | ApnsDispatchFailure> {
    if (this.#closed) return Promise.resolve({ ok: false, reason: "DispatchSuppressed" });
    let q = this.#devs.get(id);
    if (!q) { q = { active: new Set(), pending: [] }; this.#devs.set(id, q); }
    if (!this.#maxP && (q.active.has(collapseId) || q.active.size >= this.#maxC)) return Promise.resolve({ ok: false, reason: "QueueFull" });
    return new Promise((settle) => {
      const job: Job<TResult> = { collapseId, run, settle }, i = q.pending.findIndex((e) => e.collapseId === collapseId);
      if (i >= 0) { q.pending[i]!.settle({ ok: false, reason: "Superseded" }); q.pending[i] = job; }
      else { if (q.pending.length >= this.#maxP) q.pending.shift()?.settle({ ok: false, reason: "QueueFull" }); q.pending.push(job); }
      this.#pump(id, q);
    });
  }

  #pump(id: string, q: { active: Set<string>; pending: Job<TResult>[] }) {
    while (q.active.size < this.#maxC) {
      const i = q.pending.findIndex((j) => !q.active.has(j.collapseId));
      if (i < 0) break;
      const job = q.pending.splice(i, 1)[0]!;
      q.active.add(job.collapseId);
      void this.#run(job).then((r) => { q.active.delete(job.collapseId); job.settle(r); this.#pump(id, q); });
    }
    if (!q.active.size && !q.pending.length && this.#devs.get(id) === q) this.#devs.delete(id);
  }

  async #run(job: Job<TResult>): Promise<TResult | ApnsDispatchFailure> {
    try { return await job.run(); }
    catch { console.warn("APNs dispatch failed while preparing or recording a delivery."); return { ok: false, reason: "ApnsDispatchFailed" }; }
  }

  discardDevice(id: string) {
    const q = this.#devs.get(id);
    if (!q) return;
    for (const j of q.pending.splice(0)) j.settle({ ok: false, reason: "DispatchSuppressed" });
    if (!q.active.size) this.#devs.delete(id);
  }
  discardAll() { for (const id of this.#devs.keys()) this.discardDevice(id); }
  close() { this.#closed = true; this.discardAll(); }
}

export class ApnsPushRuntime {
  readonly store: ApnsStore;
  #ready: Promise<void>;
  readonly #ports: ApnsRuntimeOptions;
  readonly #now: () => number;
  readonly #relay: NonNullable<ApnsRuntimeOptions["relaySender"]>;
  readonly #unsub?: () => void;
  readonly #socks = new Map<Sock, SockState>();
  readonly #q = new ApnsDispatchQueue<Attempt>();
  readonly #recips = new WeakMap<PushAlertInput, string[]>();
  readonly #workspaceReplies = new Set<string>();
  readonly #tickets = new Map<string, TicketCardView>();
  readonly #topics = new Map<string, TopicSummary>();
  readonly #privTopics = new Set<string>();
  readonly #privTickets = new Set<string>();
  readonly #recent = new RecentDedupeCache(TTL, 500, true);
  readonly #hints = new Map<string, number>();
  readonly #renewals = new Map<string, { at: number; delivery: Promise<Attempt> }>();
  readonly #timer: NodeJS.Timeout;
  readonly #clears = new Set<string>();
  #rootPriv = false; #loading = true; #closed = false; #base = 0;
  #pendingTopics?: { topics: TopicSummary[]; publish?: Publish };

  constructor(ports: ApnsRuntimeOptions) {
    this.#ports = ports; this.#now = ports.now ?? Date.now;
    this.#relay = ports.relaySender ?? new ApnsRelaySender({ now: this.#now });
    this.store = new ApnsStore({
      stateDir: ports.stateDir, devices: ports.devices, connectionManager: ports.connectionManager,
      relayStore: ports.relayStore, now: this.#now, onPersist: ports.onPersist,
      onCredentialsChanged: (gen) => { this.#relay.rotate(gen); },
    });
    this.#ready = this.#load(this.store.ready);
    this.#timer = setInterval(() => { void this.renewExpiringDevices(); }, DAY).unref();
    this.#unsub = ports.subscribe?.({
      onNotification: (e) => this.handleNotification(e), onTicketDelta: (d) => this.handleTicketDelta(d),
      onTopics: (t) => this.handleTopics(t), onTopicView: (id, m, l) => this.handleTopicView(id, m, l),
    });
  }

  get ready() { return this.#ready; }
  reloadFromDisk() { return (this.#ready = this.#load(this.store.reloadFromDisk())); }

  #load(loaded: Promise<void>) {
    const ready = (async () => {
      const b = ++this.#base; this.#loading = true; this.#pendingTopics = undefined;
      const [topics] = await Promise.all([(async () => {
        this.#tickets.clear();
        for (const t of this.#ports.getCurrentTicketBoard().tickets) this.#rememberTicket(t, true);
        return this.#ports.listTopics();
      })(), loaded]);
      if (this.#closed || b !== this.#base) return;
      this.#topics.clear(); this.#onTopics(topics, true); this.#loading = false;
      for (const id of this.#clears) this.#clearBadge(id);
      // A crash can separate the durable read commit from the APNs cache update.
      for (const d of this.store.listDevices()) {
        if (!this.store.getDeviceState(d.deviceId).badgeEntries?.length) continue;
        const reads = this.#ports.devices.mobilePresence?.readCursors(d.deviceId);
        if (reads) void this.#syncReadBadges(d, Object.keys(reads)).catch(() => console.warn("APNs badge reconciliation failed."));
      }
      this.#clears.clear(); this.#flushTopics();
      void this.renewExpiringDevices();
    })();
    void ready.catch(() => { if (!this.#closed) console.warn("APNs state could not be loaded."); });
    return ready;
  }

  #flushTopics() { const p = this.#pendingTopics; this.#pendingTopics = undefined; if (p) this.handleTopics(p.topics, p.publish); }

  onSocketOpen(ws: Sock, deviceId: string, initial: ClientPresenceState = "background") {
    if (!this.#closed && this.#ports.devices.isMobilePrincipal(deviceId)) {
      this.#socks.set(ws, { deviceId, presence: initial, lastActivityAt: this.#now() });
    }
  }
  onSocketActivity(ws: Sock) { const s = this.#socks.get(ws); if (s) s.lastActivityAt = this.#now(); }
  onSocketClose(ws: Sock) { this.#socks.delete(ws); }

  onClientPresence(ws: Sock, state: unknown, activeTopicId?: unknown, seq?: unknown) {
    if ((state !== "foreground" && state !== "background") ||
        (activeTopicId !== undefined && (typeof activeTopicId !== "string" || !/^[^\x00-\x20\x7f/\\]+$/u.test(activeTopicId))) ||
        (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0))) {
      throw new DeviceConnectionError("Invalid client presence.", 400, "invalid_presence");
    }
    const s = this.#socks.get(ws);
    if (!s || (seq !== undefined && s.seq !== undefined && seq <= s.seq)) return;
    if (seq !== undefined) s.seq = seq;
    s.presence = state; s.activeTopicId = activeTopicId; s.lastActivityAt = this.#now();
    if (state === "foreground") this.onDeviceForeground(s.deviceId);
  }

  onDeviceForeground(id: string) {
    if (this.#closed || !this.#ports.devices.isMobilePrincipal(id)) return;
    if (this.#loading) this.#clears.add(id); else this.#clearBadge(id);
  }

  #clearBadge(id: string) {
    const state = this.store.getDeviceState(id);
    if (!state.pendingBadgeCount) return;
    this.store.updateDeviceState(id, changeBadges(state, this.#now(), []));
    this.#syncBadge(id);
    this.#hintOthers(id);
  }

  #syncBadge(id: string) {
    const d = this.store.getDevice(id);
    const ok = () => this.store.getDeviceState(id).readPositions === true;
    if (d && ok()) void this.#bg(d, "badge-sync", this.#now(), { syncBadge: true }, ok);
  }

  #hasSock(id: string, fn: (s: SockState) => boolean) {
    for (const [ws, s] of this.#socks) if (s.deviceId === id && ws.readyState === 1 && fn(s)) return true;
    return false;
  }
  isDeviceOnline(id: string) { return this.#hasSock(id, () => true) || this.#ports.devices.mobilePresence?.isOnline(id) === true; }
  isDeviceActivelyForeground(id: string, now = this.#now()) {
    return this.#hasSock(id, (s) => s.presence === "foreground" && now - s.lastActivityAt < 15_000) ||
      this.#ports.devices.mobilePresence?.isActivelyForeground(id, now) === true;
  }

  // Older notification extensions strictly reject unknown inner fields. Re-negotiate on registration or status.
  setWorkspaceReplySupport(id: string, supports: boolean) {
    if (supports) this.#workspaceReplies.add(id);
    else this.#workspaceReplies.delete(id);
  }
  setReadPositionSupport(id: string, supports: boolean) {
    const state = this.store.getDeviceState(id);
    if (!!state.readPositions === supports) return;
    this.store.updateDeviceState(id, {
      readPositions: supports || undefined, badgeRevision: state.badgeRevision ?? Math.max(this.#now(), 1),
    });
  }

  onPushRegistrationRemoved(id: string) {
    this.#workspaceReplies.delete(id);
    this.#q.discardDevice(id); this.#hints.delete(id); this.#renewals.delete(id); this.#clears.delete(id);
    this.#recent.deleteByPrefix(id + "\0");
  }
  onDeviceRemoved(id: string): Promise<void> {
    this.onPushRegistrationRemoved(id);
    for (const [ws, s] of this.#socks) if (s.deviceId === id) this.#socks.delete(ws);
    return this.store.removeDevice(id, { allowDeferredVaultCleanup: true });
  }
  close() {
    if (this.#closed) return;
    this.#closed = true; clearInterval(this.#timer); this.#unsub?.();
    this.#q.close(); this.#socks.clear(); this.#relay.close();
  }

  #canDispatch() { return !this.#closed && !this.#loading && this.#ports.devices.enabled && !this.#ports.isHandoverBarrierActive(); }
  #mobileIds() {
    const devs = this.#ports.devices, ids = new Set(devs.listMobileDeviceIds?.());
    for (const { deviceId } of this.store.listDevices()) ids.add(deviceId);
    for (const { deviceId } of this.#socks.values()) ids.add(deviceId);
    return [...ids].filter((id) => devs.isMobilePrincipal(id));
  }
  isAnyMobileForeground(now = this.#now()) { return this.#ports.devices.enabled && this.#mobileIds().some((id) => this.isDeviceActivelyForeground(id, now)); }

  /** A smart exception is a single owner-wide claim. A read on any
   * paired device while it was being evaluated makes it obsolete. */
  isUnread(alert: PushAlertInput) {
    const dst = alert.destination;
    if (dst.kind !== "topic") return true;
    return this.#mobileIds().every(id =>
      (this.#ports.devices.mobilePresence?.topicReadAt(id, dst.topicId) ?? -Infinity) < (alert.messageAt ?? alert.createdAt));
  }

  hasUnreadEligibleDevice(alert: PushAlertInput): boolean {
    const pos = badgePosition(alert);
    const unread = (id: string) => alert.breakthrough || !pos ||
      (this.#ports.devices.mobilePresence?.topicReadAt(id, pos.topicId) ?? -Infinity) < pos.at;
    let ids = this.#recips.get(alert);
    if (!ids?.length) {
      const paired = this.store.listDevices().filter((d) => this.#ports.devices.isMobilePrincipal(d.deviceId));
      const routed = paired.filter((d) => this.#route(d));
      ids = paired.length ? (routed.length ? routed : paired).map((d) => d.deviceId) : this.#mobileIds();
    }
    return !ids.length || ids.some((id) => {
      const d = this.store.getDevice(id);
      return unread(id) && (!d || (!d.mutedCategories?.includes(alert.category) && !this.#companionHandles(d, alert.breakthrough)));
    });
  }

  #mentionsHealth = (...vals: (string | undefined)[]) => mentionsHealth(...vals) || this.#ports.privacy?.mentionsHealth(...vals) === true;

  #rememberTicket(c: TicketCardView, base = false) {
    const o = c.originTopicId ?? "root";
    const priv = !base && !this.#tickets.has(c.id) && (o === "root" ? this.#rootPriv : this.#privTopics.has(o));
    this.#tickets.set(c.id, c);
    if (priv || this.#mentionsHealth(c.title, c.userSummary, c.latestReport?.summary, c.latestReport?.question, c.waiting?.detail)) this.#privTickets.add(c.id);
  }

  isTopicPrivate(id: string) { return (id === "root" ? this.#rootPriv : this.#privTopics.has(id)) || this.#ports.privacy?.isTopicPrivate(id) === true; }
  hasPrivateTicketProvenance(id: string) { return this.#privTickets.has(id); }
  isTicketPrivate(id: string) { return this.#privTickets.has(id) || this.#ports.privacy?.isTicketPrivate(id) === true || this.isTopicPrivate(this.#tickets.get(id)?.originTopicId ?? "root"); }
  #dstPriv(d: ApnsPushDestination) { return d.kind === "topic" ? this.isTopicPrivate(d.topicId) : this.isTicketPrivate(d.ticketId); }

  #publish(alert: PushAlertInput, pub?: Publish) {
    alert.privateContext ||= alert.explicitPrivateContext || this.#dstPriv(alert.destination) ||
      this.#mentionsHealth(alert.title, alert.subtitle, alert.summary, this.#ports.getSettings().blocks.presentation.value.agentName);
    if (pub) pub(alert); else void this.dispatchAlert(alert);
  }
  #topicAlert(topicId: string, rawId: string, f: Omit<PushAlertInput, "destination" | "collapseId" | "collapseRawId">): PushAlertInput {
    const topic = this.#topics.get(topicId);
    const replyTarget = topic?.collaboration && topic.collaboration.kind !== "direct" ? {
      expectedConversationId: topic.conversationId, expectedAssistantRevision: topic.assistantRevision ?? 0,
      expectedWorkspaceRevision: topic.collaboration.revision,
    } : undefined;
    return { ...f, ...(replyTarget && { replyTarget }), destination: { kind: "topic", hubId: this.#ports.hubId, topicId }, collapseId: notificationCollapseId("hub", rawId), collapseRawId: rawId };
  }

  handleTopicView(id: string, msgs: ChatDisplayItem[], live: LiveStreamState) {
    if (id !== "root" && this.#privTopics.has(id)) return true;
    const priv = isPrivateTopicView(msgs, live, id === "root", this.#mentionsHealth);
    if (id === "root") this.#rootPriv = priv; else if (priv) this.#privTopics.add(id);
    return this.isTopicPrivate(id);
  }

  handleNotification(e: MainSessionNotificationEvent, pub?: Publish) {
    // A proactive wake completes a regular conversation turn but uses assistant alert preferences.
    const category = e.kind === "reply_completed" && e.dedupeKey?.startsWith("situation:") ? "assistant_alert" : e.kind;
    this.#publish(this.#topicAlert(e.topicId, e.dedupeKey || e.id, {
      eventId: e.id, category, createdAt: e.createdAt, messageAt: e.messageAt, summary: e.summary, dedupeKey: e.dedupeKey,
      subtitle: e.topicTitle || (e.topicId === "root" ? undefined : this.#topics.get(e.topicId)?.title),
      urgent: e.kind === "attention_required" || e.urgency === "critical" || e.urgency === "high",
      breakthrough: e.breakthroughForeground, privateContext: e.privateContext === true, explicitPrivateContext: e.privateContext === true,
    }), pub);
  }

  handleTopics(topics: TopicSummary[], pub?: Publish) { this.#onTopics(topics, false, pub); }
  #onTopics(topics: TopicSummary[], base: boolean, pub?: Publish) {
    const loading = this.#loading && !base;
    if (loading) this.#pendingTopics = { topics, publish: pub };
    for (const t of topics) {
      if (t.id !== "root" && this.#mentionsHealth(t.title, t.lastMessagePreview)) this.#privTopics.add(t.id);
      if (loading) continue;
      const known = this.#topics.has(t.id); this.#topics.set(t.id, t);
      if (base || known || t.origin !== "proactive" || t.deletedAt !== undefined || t.lastAssistantMessageAt === 0) continue;
      const id = "proactive." + t.id;
      this.#publish(this.#topicAlert(t.id, id, {
        eventId: id, category: "proactive_topic", createdAt: t.createdAt, messageAt: t.lastAssistantMessageAt, subtitle: t.title,
        summary: t.lastMessagePreview, dedupeKey: t.situationId ? "situation:" + t.situationId : undefined,
      }), pub);
    }
  }

  handleTicketDelta(delta: Pick<TicketBoardDelta, "upsert" | "removed">, pub?: Publish, bind?: BindTicketPush) {
    for (const c of delta.upsert) {
      const prev = this.#tickets.get(c.id); this.#rememberTicket(c);
      if (!canNotify(c) || (c.resultDelivery && !bind)) continue;
      const newlyCommitted = c.resultDelivery === "submitted" && prev?.resultDelivery !== "submitted";
      const attn = needsAttn(c) && (newlyCommitted || !needsAttn(prev) || !canNotify(prev));
      const fail = isFailed(c) && (newlyCommitted || !isFailed(prev) || !canNotify(prev));
      if (!attn && !fail) continue;
      const id = (attn ? "blocked." : "failed.") + c.id + "." + c.updatedAt;
      this.#publish({
        eventId: id, category: attn ? "ticket_attention" : "ticket_failed",
        destination: { kind: "task", hubId: this.#ports.hubId, ticketId: c.id },
        collapseId: notificationCollapseId(attn ? "blocked" : "hub", attn ? c.id : id), collapseRawId: attn ? c.id : id,
        createdAt: c.updatedAt, title: c.title, urgent: attn, privateContext: this.isTicketPrivate(c.id),
        summary: ticketPushSummary(c), authorize: bind?.(c),
      }, pub);
    }
    for (const id of delta.removed) { this.#tickets.delete(id); this.#privTickets.delete(id); }
  }

  #route(d?: StoredApnsDevice, at = this.#now()): ResolvedPushRoute | undefined {
    if (!d || !this.#ports.devices.enabled || !this.#ports.devices.isMobilePrincipal(d.deviceId)) return;
    const r = this.store.relayStore, g = d.pushRelay;
    if (!r.enabled || !g || g.origin !== r.relayOrigin || g.expiresAt <= at) return;
    const k = r.getDevicePushKey(d.deviceId);
    const e2ee = k?.kid === d.e2ee?.kid && k?.keyVersion === d.e2ee?.keyVersion ? k : undefined;
    return { kind: "pushRelay", generation: g.grantGeneration, expiresAt: g.expiresAt, relayOrigin: g.origin, relayToken: g.relayToken, e2ee };
  }

  getDeviceRouteLabel(id: string): "pushRelay" | "pending" | "unavailable" {
    if (this.#route(this.store.getDevice(id))) return "pushRelay";
    return this.#ports.devices.enabled && this.#ports.devices.isMobilePrincipal(id) && this.store.relayStore.enabled ? "pending" : "unavailable";
  }

  async dispatchAlert(alert: PushAlertInput, onProgress?: (r: NativeDispatchSummary) => void): Promise<NativeDispatchSummary> {
    const counts = { attemptedCount: 0, deliveredCount: 0, unknownCount: 0, failedCount: 0 };
    const privPub = alert.privateContext || alert.explicitPrivateContext || this.#dstPriv(alert.destination);
    while (this.#loading && !this.#closed && !this.#ports.isHandoverBarrierActive()) { try { await this.ready; } catch { break; } }
    if (this.#closed || this.#loading || this.#ports.isHandoverBarrierActive()) return { ...counts, status: "suppressed", reason: "handover" };
    if (this.#now() - alert.createdAt > TTL) return { ...counts, status: "suppressed", reason: "expired" };
    const devs = this.store.listDevices().filter((d) => this.#route(d));
    this.#recips.set(alert, devs.map((d) => d.deviceId));
    let reason: Suppression | undefined;
    await Promise.all(devs.map(async (d) => {
      const r = await this.#alert(d, privPub ? { ...alert, privateContext: true } : alert);
      const sup = SUPPRESS_MAP[r.reason ?? ""];
      if (r.ok) counts.deliveredCount++;
      else if (r.uncertain) counts.unknownCount++;
      else if (sup) {
        if (sup === "quiet") {
          reason = sup;
          onProgress?.({ ...counts, status: "suppressed", reason });
        } else reason ??= sup;
        return;
      }
      else if (r.reason === "DeviceNotReady" || r.reason === "CompanionMirrors") return;
      else counts.failedCount++;
      counts.attemptedCount++;
      const status = counts.deliveredCount ? "delivered" : counts.unknownCount ? "unknown" : undefined;
      if (status) onProgress?.({ ...counts, status, reason: status });
    }));
    const status: NativeDispatchStatus = counts.deliveredCount ? "delivered" : counts.unknownCount ? "unknown"
      : reason === "quiet" ? "suppressed" : counts.failedCount ? "all_failed" : reason ? "suppressed" : "no_ready_device";
    return { ...counts, status, reason: status === "suppressed" ? reason : status };
  }

  #companionHandles(d: StoredApnsDevice, breakthrough = false) {
    const phone = d.platform === "watchos" ? d.companionDeviceId : undefined;
    if (!phone || this.#ports.devices.mobileIdentity?.(phone)?.platform !== "ios") return false;
    if (!breakthrough && this.isDeviceActivelyForeground(phone)) return true;
    return Boolean(this.#route(this.store.getDevice(phone))) && !this.#ports.devices.mobilePresence?.isWatchConfirmedDetached(d.deviceId, phone, this.#now());
  }

  async #alert(d: StoredApnsDevice, alert: PushAlertInput): Promise<Attempt> {
    const { destination: dst } = alert;
    const position = badgePosition(alert);
    const sensitive = () => alert.privateContext || alert.explicitPrivateContext || this.#dstPriv(dst) ||
      this.#mentionsHealth(alert.title, alert.subtitle, alert.summary);
    const privPub = sensitive();
    const permit = new PushPermit({ ...alert, privateContext: privPub }, `apns:${d.deviceId}`, this.#now,
      this.#ports.authorizeQuiet, text => this.#ports.connectionManager.redact(text));
    const skipped = () => {
      const cur = this.store.getDevice(d.deviceId);
      if (!cur) return "DeviceNotReady";
      if (!permit.stillRegistered(cur.updatedAt)) return "QuietHours";
      if (alert.test) return;
      if (cur.mutedCategories?.includes(alert.category)) return "Muted";
      if (permit.singleUse && !this.isUnread(alert)) return "AlreadyRead";
      if (!alert.breakthrough && this.isDeviceActivelyForeground(cur.deviceId)) return "Foreground";
      if (this.#companionHandles(cur, alert.breakthrough)) return !alert.breakthrough && this.isDeviceActivelyForeground(cur.companionDeviceId!) ? "Foreground" : "CompanionMirrors";
      if (!alert.breakthrough && position && (this.#ports.devices.mobilePresence?.topicReadAt(cur.deviceId, position.topicId) ?? 0) >= position.at) return "AlreadyRead";
    };
    const skip = skipped();
    if (skip) return { ok: false, reason: skip };
    if (this.#ports.authorizeQuiet && !await permit.check()) return { ok: false, reason: "QuietHours" };
    const kind = alert.category === "ticket_attention" ? "blocked" : "hub";
    const collapseRawId = alert.collapseRawId || (alert.collapseId.startsWith(kind + ".") ? alert.collapseId.slice(kind.length + 1) : undefined) || alert.eventId;
    let reservation: number | undefined;
    return this.#dispatchDevice(d, alert.collapseId, alert.createdAt, {
      permit, permitted: () => !skipped() && (privPub || !sensitive()), expiration: alert.test ? 0 : undefined, authorize: alert.authorize,
      build: (cur) => {
        const now = this.#now(), keys = [alert.eventId, ...(alert.dedupeKey ? [alert.dedupeKey] : [])].map((k) => `${cur.deviceId}\0${k}`);
        if (this.#recent.hasAny(keys, now)) return;
        const agent = this.#ports.getSettings().blocks.presentation.value.agentName, globalP = this.store.getContentPreview();
        const preview = privPub || this.#dstPriv(dst) || this.#mentionsHealth(alert.title, alert.subtitle, alert.summary, agent) ? "none" : globalP;
        const redact = (s: string) => this.#ports.connectionManager.redact(previewText(this.#ports.connectionManager.redact(s)));
        const state = this.store.getDeviceState(cur.deviceId);
        const next = reserveBadge(cur.deviceId, state, now, position);
        if (!next) return;
        this.store.updateDeviceState(cur.deviceId, next);
        reservation = next.badgeRevision;
        const privNotice = alert.explicitPrivateContext && globalP !== "none" ? HEALTH_PRIV : GENERIC;
        this.#recent.record(keys, now);
        return {
          kind, collapseRawId,
          inner: compact({
            kind: alert.category, hubId: this.#ports.hubId,
            messageAt: state.readPositions ? position?.messageAt : undefined,
            badgeRevision: state.readPositions ? reservation : undefined,
            t: redact(preview === "none" ? "Kulo" : alert.title || agent || "Kulo"),
            st: preview !== "none" && alert.subtitle ? redact(alert.subtitle) : undefined,
            b: redact(preview === "full" && alert.summary ? alert.summary
              : loc(cur, preview === "none" ? privNotice : alert.test ? ["Test notification received.", "已收到测试推送。"] : NOTICES[alert.category])),
            dst, th: dst.kind === "task" ? "task:" + dst.ticketId : "topic:" + dst.topicId,
            replyTarget: dst.kind === "topic" && this.#workspaceReplies.has(cur.deviceId) ? alert.replyTarget : undefined,
          }),
          outer: {
            pushType: "e2ee_alert" as const, locale: cur.locale, badge: next.pendingBadgeCount, urgent: Boolean(alert.urgent || alert.breakthrough),
            category: alert.category === "ticket_attention" ? "KULO_TICKET_ATTENTION" : alert.category === "proactive_topic" ? "KULO_PROACTIVE_PUSH" : "KULO_HUB_NOTIFICATION",
          },
        };
      },
    }).then((res) => {
      if (!this.#closed && reservation && !res.ok && !res.uncertain && this.store.getDevice(d.deviceId)?.tokenGeneration === d.tokenGeneration) {
        const state = this.store.getDeviceState(d.deviceId);
        const entries = state.badgeEntries?.filter(e => e.revision !== reservation);
        if (entries && entries.length !== state.badgeEntries?.length) {
          this.store.updateDeviceState(d.deviceId, changeBadges(state, this.#now(), entries));
          // A concurrent alert or read may already have advertised a count including this reservation.
          if (state.badgeRevision !== reservation) this.#syncBadge(d.deviceId);
        }
      }
      if (permit.denied && !res.ok && !res.uncertain) return { ok: false, reason: "QuietHours" };
      if (!alert.test && res.ok) this.#maybeRenew(d);
      const sup = res.reason === "DispatchSuppressed" && !res.uncertain ? skipped() : undefined;
      return sup ? { ...res, reason: sup } : res;
    });
  }

  #hintOthers(srcId: string) {
    const shares = this.#ports.sharesBadgeOwner;
    if (!shares || !this.#canDispatch()) return;
    const now = this.#now();
    for (const d of this.store.listDevices()) {
      const ok = () => this.#ports.devices.isMobilePrincipal(srcId) && shares(srcId, d.deviceId) &&
        !this.store.getDeviceState(d.deviceId).readPositions && !this.isDeviceActivelyForeground(d.deviceId);
      if (d.deviceId === srcId || !this.#route(d) || !ok() || !this.store.getDeviceState(d.deviceId).pendingBadgeCount || now - (this.#hints.get(d.deviceId) ?? -Infinity) < 60_000) continue;
      this.#hints.set(d.deviceId, now);
      void this.#bg(d, "badge-sync", now, { legacyReset: true }, ok);
    }
  }

  async onTopicsRead(srcId: string, topicIds: readonly string[]): Promise<void> {
    if (this.#closed || !topicIds.length) return;
    if (this.#loading) return this.ready.then(() => this.onTopicsRead(srcId, topicIds), () => undefined);
    await Promise.all(this.store.listDevices().map(d => this.#syncReadBadges(d, topicIds, srcId)));
  }

  async #syncReadBadges(d: StoredApnsDevice, topicIds: readonly string[], srcId?: string) {
    const id = d.deviceId, presence = this.#ports.devices.mobilePresence;
    if (!presence) return;
    const local = srcId === undefined || srcId === id;
    const ok = () => local || presence.sharesReadScope(srcId, id);
    if (!ok()) return;
    const now = this.#now(), reads = new Map<string, number>();
    for (const topic of topicIds) {
      const at = presence.topicReadAt(id, topic);
      if (at && Number.isSafeInteger(at) && at > 0) reads.set(topic, at);
    }
    // Commit the entire batch before waiting on the relay, even while the route is disabled.
    const state = this.store.getDeviceState(id);
    const change = readBadges(id, state, now, reads);
    if (change) this.store.updateDeviceState(id, change.patch);
    if (!this.#canDispatch() || (local && !change) || (srcId === id && !state.readPositions)) return;
    for (const [clearedTopicId, initialReadAt] of reads) {
      if (!ok()) return;
      if (local && !change?.cleared.has(clearedTopicId)) continue;
      // An earlier item in this batch may have waited on the relay. Enqueue the
      // latest position so a late batch cannot replace a newer hint with an older one.
      const readAt = presence.topicReadAt(id, clearedTopicId);
      if (!readAt || readAt < initialReadAt) continue;
      // The queue serializes this collapse ID. A local advance while sending
      // may have no badge delta of its own, so it must not cancel the clear.
      const current = () => ok() && (presence.topicReadAt(id, clearedTopicId) ?? 0) >= readAt;
      const r = await this.#bg(d, "topic-read." + clearedTopicId, now, { clearedTopicId, readAt, syncBadge: !!change }, current);
      if (r.reason === "DeviceNotReady" || (r.reason === "DispatchSuppressed" && current())) return;
    }
  }

  #bg(d: StoredApnsDevice, key: string, now: number, f: { syncBadge?: boolean; legacyReset?: boolean; clearedTopicId?: string; readAt?: number }, permitted: () => boolean, renew = false) {
    const collapseRawId = f.clearedTopicId ? "topic-read\0" + f.clearedTopicId : renew ? "relay-renewal\0" : "badge-sync\0";
    return this.#dispatchDevice(d, notificationCollapseId("hub", key), now, {
      permitted,
      build: () => {
        const state = this.store.getDeviceState(d.deviceId);
        const sync = f.syncBadge || (state.readPositions && f.clearedTopicId);
        return {
          kind: "hub", collapseRawId, outer: { pushType: "e2ee_background" as const },
          inner: compact({
            kind: "sync_hint" as const, clearedTopicId: f.clearedTopicId, renewRelayToken: renew ? (true as const) : undefined,
            readAt: state.readPositions ? f.readAt : undefined, badge: sync ? state.pendingBadgeCount : f.legacyReset ? 0 : undefined,
            badgeRevision: sync && state.readPositions ? state.badgeRevision : undefined,
          }),
        };
      },
    });
  }

  async renewExpiringDevices() {
    if (this.#canDispatch() && this.store.relayStore.enabled) await Promise.all(this.store.listDevices().map((d) => this.#maybeRenew(d)));
  }

  #maybeRenew(d: StoredApnsDevice) {
    const now = this.#now(), g = d.pushRelay;
    if (!g || g.expiresAt - now > PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS * DAY) return;
    const prior = this.#renewals.get(d.deviceId);
    if (prior && now - prior.at < DAY) return prior.delivery;
    const ok = () => { const r = this.#route(this.store.getDevice(d.deviceId)); return Boolean(r?.e2ee && r.relayToken === g.relayToken); };
    if (!ok()) return;
    const delivery = this.#bg(d, "relay-renewal", now, {}, ok, true);
    this.#renewals.set(d.deviceId, { at: now, delivery });
    void delivery.then((res) => { if (res.reason === "DispatchSuppressed" && this.#renewals.get(d.deviceId)?.delivery === delivery) this.#renewals.delete(d.deviceId); });
    return delivery;
  }

  async sendTestPush(input: ApnsTestPushRequest): Promise<ApnsTestPushResponse> {
    await this.ready;
    const devs = this.store.listDevices().filter((d) => !input.deviceId || d.deviceId === input.deviceId);
    if (!devs.some((d) => this.#route(d))) throw new DeviceConnectionError("APNs is not configured.", 409, "apns_not_configured");
    const id = "test." + randomUUID();
    const alert = this.#topicAlert("root", id, { eventId: id, category: "assistant_alert", createdAt: this.#now(), title: input.title, summary: input.body, test: true });
    return {
      results: await Promise.all(devs.map(async (d) => {
        const r = await this.#alert(d, alert);
        return {
          deviceId: d.deviceId, deviceName: this.#ports.devices.chatMessageSource?.(d.deviceId)?.name ?? d.deviceId,
          environment: r.environment ?? d.environment, ok: r.ok, status: r.status, apnsId: r.apnsId, reason: r.reason,
        };
      })),
    };
  }

  #dispatchDevice(d: StoredApnsDevice, collapseId: string, createdAt: number, job: SendJob): Promise<Attempt> {
    const id = d.deviceId, init = this.#route(d), gen = this.store.credentialGeneration;
    if (!this.#canDispatch() || !init) return Promise.resolve({ ok: false, reason: "DeviceNotReady" });
    const current = () => {
      const cur = this.store.getDevice(id);
      return this.#canDispatch() && this.store.credentialGeneration === gen && this.#ports.devices.isMobilePrincipal(id) &&
        Boolean(cur && cur.apnsToken === d.apnsToken && cur.tokenGeneration === d.tokenGeneration);
    };
    const permitted = () => current() && job.permitted() && this.#now() - createdAt <= TTL;
    return this.#q.enqueue(id, collapseId, async () => {
      if (job.authorize && !await job.authorize()) return SUPPRESSED;
      if (job.permit && this.#ports.authorizeQuiet && !await job.permit.check()) return SUPPRESSED;
      if (!permitted()) return this.#now() - createdAt > TTL ? { ok: false, reason: "EventExpired" } : SUPPRESSED;
      const devNow = this.store.getDevice(id)!, route = this.#route(devNow);
      if (!sameGrant(route, init)) return SUPPRESSED;
      const built = job.build(devNow);
      if (!built) return { ok: false, reason: "Duplicate" };
      return this.#sendRelay(this.store.getDevice(id)!, route, built, createdAt, job, current, permitted);
    });
  }

  async #sendRelay(
    d: StoredApnsDevice, route: ResolvedPushRoute, built: BuiltRelay, createdAt: number,
    job: SendJob, current: () => boolean, permitted: () => boolean,
  ): Promise<Attempt> {
    const key = route.e2ee, id = randomUUID();
    const cid = key ? await blindCollapseId(built.kind, built.collapseRawId, key.pushKey) : randomBlindCollapseId(built.kind);
    // Relay/API time is whole Unix seconds. Truncating prevents a boundary
    // being rounded into the quiet window. Tests explicitly disallow storage.
    const { permit } = job;
    const expiration = job.expiration ?? (permit ? Math.floor(Math.min(permit.expiresAt, route.expiresAt) / 1000) : undefined);
    const request: PushRelaySendRequest = { ...built.outer, relayToken: route.relayToken, collapseIdHash: cid, notificationId: id, expiration } as PushRelaySendRequest;
    if (key) {
      const aad = { kid: key.kid, kv: key.keyVersion, id, cid };
      request.enc = encryptPushInnerPayload(fitEncryptedInnerPayload(built.inner, { ...request, ...aad }), key.pushKey, aad);
    }
    if (estimateRelayApnsBytes(request, request.enc) > APNS_MAX_PAYLOAD_BYTES) return { ok: false, reason: "PayloadTooLarge" };
    const bound = (at?: number) => { const t = this.#route(this.store.getDevice(d.deviceId), at); return current() && sameGrant(t, route) ? t : undefined; };
    const active = () => { const t = bound(); return Boolean(t && t.e2ee?.kid === key?.kid && t.e2ee?.keyVersion === key?.keyVersion && t.e2ee?.pushKeyB64Url === key?.pushKeyB64Url); };
    const shouldSend = () => permitted() && active() && (!permit || permit.valid())
      && (!expiration || (this.#now() < expiration * 1000 && (!permit || expiration * 1000 <= permit.expiresAt)));
    const verify = async (consume: boolean) => {
      if (job.authorize && !await job.authorize()) return false;
      if (!permitted() || !active()) return false;
      return (!permit || await permit.check(consume, id)) && shouldSend();
    };
    const authorize = job.authorize || permit ? () => verify(true) : undefined;
    if (!await verify(false)) return SUPPRESSED;
    const sentAt = this.#now();
    const res = await this.#relay.send({
      relayOrigin: route.relayOrigin, generation: this.store.credentialGeneration, request, createdAt, shouldSend, authorize,
      shouldRetry: () => !permit?.consumed,
    });
    const bad = !res.ok && !res.uncertain && res.status === 400 && res.reason === "BadDeviceToken";
    const badGrant = !res.ok && !res.uncertain && Boolean(res.reason) && BAD_GRANT.has(res.reason!) && (res.status === 401 || (res.status === 403 && res.reason === "sandbox_disabled"));
    const rejected = !res.ok && !res.uncertain && (res.status === 410 || badGrant || bad);
    if (!(rejected ? Boolean(bound(sentAt)) : active()) || res.reason === "DispatchSuppressed" || res.reason === "EventExpired") return res;
    try {
      const st = this.store.getDeviceState(d.deviceId);
      const errs = bad ? (st.badTokenRoute === "pushRelay" ? st.consecutiveBadTokenErrors + 1 : 1) : 0;
      const receiptState: Partial<ApnsDeviceState> = {
        consecutiveBadTokenErrors: errs, badTokenRoute: bad ? "pushRelay" : undefined,
        ...(res.ok ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined }
          : { lastErrorAt: this.#now(), lastErrorCode: res.reason ?? "RelayDeliveryFailed" }),
      };
      if (rejected && (!bad || errs >= 2)) {
        await this.store.clearDevicePushRelay(d.deviceId, route.relayToken, res.status === 410 ? (res.timestamp ?? d.updatedAt) : undefined, {
          expectedGrant: { grantGeneration: route.generation, expiresAt: route.expiresAt }, receiptState,
        });
      } else this.store.updateDeviceState(d.deviceId, receiptState);
    } catch { console.warn("APNs delivery state could not be updated."); }
    return res;
  }
}

export const createApnsRuntime = (ports: ApnsRuntimeOptions): ApnsPushRuntime => new ApnsPushRuntime(ports);
