import { randomUUID } from "node:crypto";
import {
  APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS,
  APPLE_HEALTH_DAILY_METRIC_KEYS_V2, PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS, notificationCollapseId,
  type ApnsEnvironment, type ApnsPushCategory, type ApnsPushDestination, type ApnsTestPushRequest,
  type ApnsTestPushResponse, type ChatDisplayItem, type ClientPresenceState, type LiveStreamState,
  type MainSessionNotificationEvent, type PushRelaySendRequest, type TicketBoardDelta, type TicketCardView,
  type TopicSummary,
} from "@kulo/protocol";
import { ApnsDispatchQueue } from "./apns-dispatch-queue.js";
import {
  APNS_MAX_PAYLOAD_BYTES, blindCollapseId, randomBlindCollapseId, encryptPushInnerPayload, estimateRelayApnsBytes,
  fitEncryptedInnerPayload, type PushE2eeInnerPayload,
} from "./apns-e2ee.js";
import { ApnsRelaySender, type ApnsRelaySendResult } from "./apns-relay-sender.js";
import { isInvalidRelayGrantResponse } from "./apns-relay-policy.js";
import type { ApnsRelayStore, DevicePushE2eeMaterial } from "./apns-relay-store.js";
import { ApnsStore, type ApnsDeviceState, type StoredApnsDevice } from "./apns-store.js";
import { DeviceConnectionError } from "./device-helpers.js";
import type { MobilePresenceRegistry } from "./mobile-presence.js";
import type { PushPrivacyPort } from "./push-privacy.js";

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
  kind: "pushRelay"; generation: number; expiresAt: number; relayOrigin: string; relayToken: string;
  e2ee?: DevicePushE2eeMaterial;
};
export type PushAlertInput = {
  eventId: string; category: ApnsPushCategory; destination: ApnsPushDestination; collapseId: string; createdAt: number;
  title?: string; subtitle?: string; summary?: string; dedupeKey?: string; collapseRawId?: string;
  breakthrough?: boolean; urgent?: boolean; privateContext?: boolean; explicitPrivateContext?: boolean; test?: boolean;
};
export type NativeDispatchStatus = "no_ready_device" | "delivered" | "all_failed" | "unknown" | "suppressed";
type Suppression = "foreground" | "read" | "muted" | "duplicate" | "expired" | "superseded" | "handover";
export interface NativeDispatchSummary {
  status: NativeDispatchStatus;
  reason?: Suppression | Exclude<NativeDispatchStatus, "suppressed">;
  attemptedCount: number; deliveredCount: number; unknownCount: number; failedCount: number;
}
type Publish = (alert: PushAlertInput) => void;
type RelayJobPayload =
  | {
    kind: "alert";
    category: ApnsPushCategory;
    notificationCategory: "KULO_HUB_NOTIFICATION" | "KULO_TICKET_ATTENTION" | "KULO_PROACTIVE_PUSH";
    title: string;
    subtitle?: string;
    body: string;
    destination: ApnsPushDestination;
    threadId: string;
    badge: number;
    urgent: boolean;
    collapseRawId: string;
  }
  | {
    kind: "sync_hint";
    badge?: number;
    clearedTopicId?: string;
    renewRelayToken?: true;
    collapseRawId: string;
  };
type SendJob = {
  permitted(): boolean;
  build(current: StoredApnsDevice): RelayJobPayload | undefined;
  expiration?: number;
};
type Localized = readonly [en: string, zh: string];
function reportReceiptError(): void { console.warn("APNs delivery state could not be updated."); }

const eventTtl = 5 * 60_000;
const day = 86_400_000;
const suppressed: Attempt = { ok: false, reason: "DispatchSuppressed" };
const suppressionReasons = new Map<string, Suppression>([
  ["Foreground", "foreground"], ["AlreadyRead", "read"], ["Muted", "muted"], ["Duplicate", "duplicate"],
  ["EventExpired", "expired"], ["Superseded", "superseded"], ["DispatchSuppressed", "superseded"], ["Handover", "handover"],
]);
const genericNotice: Localized = ["You have a new notification.", "你有一条新通知。"];
const healthPrivateNotice: Localized = ["New health & training update", "你有一条新的健康与训练更新"];
const notices: Record<ApnsPushCategory, Localized> = {
  reply_completed: ["Your reply is ready.", "你收到了新回复。"],
  attention_required: ["Open Kulo to review a request.", "请打开 Kulo 确认请求。"],
  run_failed: ["Open Kulo to review the failed run.", "请打开 Kulo 查看运行失败的详情。"],
  assistant_alert: ["Your assistant has an update.", "你的助手有一条新提醒。"],
  ticket_attention: ["A task needs your attention.", "有一项任务需要你确认。"],
  ticket_failed: ["A task failed. Open Kulo for details.", "任务执行失败，请打开 Kulo 查看。"],
  proactive_topic: ["Your assistant started a topic.", "你的助手发起了新话题。"],
};
const healthNames = [...new Set([...APPLE_HEALTH_DAILY_METRIC_KEYS, ...APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  ...APPLE_HEALTH_BODY_METRICS, ...APPLE_HEALTH_BODY_METRICS_V2])].filter(name => name !== "steps");
const healthMetricKey = new RegExp(healthNames.map(name => name === "bmi" ? "\\bbmi\\b" : name).join("|"), "i");
const healthTool = /(?:kulo_apple_health|kulo_health_write)/i;
const healthReference = /apple[ _-]?health|health[ _-]?kit|kulo_apple_health|kulo_health_write|HK(?:Quantity|Category|Workout)|\b(?:health|bpm|hrv|spo2|kcal|vo2|workouts?|sleep|blood pressure|blood glucose|heart rate|body fat)\b|健康|步数|心率|血氧|血压|血糖|睡眠|体脂|体重|呼吸频率|千卡|卡路里|大卡|(?:\d[\d,.]*\s*(?:步|次[／/]分|公斤|千克|斤))/i;
const stepMeasurement = /\bstep[ _-]?count|\d[\d,.\s]*k?\s*(?:daily |walking )?steps\b|\bsteps\s*[:=]?\s*\d|["']metric["']\s*:\s*["']steps["']/i;
const vitalMeasurement = /\b(?:body weight|(?:my|your) weight|weigh(?:ed|ing)? in|pulse|body mass|oxygen saturation|blood oxygen|respiratory rate|breathing rate|breaths per minute|beats per minute|resting heart|heart[ -]?rate variability|slept|calories|active energy|basal energy|exercise minutes|stand(?:ing)? minutes|flights climbed|walk(?:ed|ing) distance)\b|SpO₂|VO₂|运动时长|锻炼分钟|站立分钟|静息脉搏|脉搏|呼吸率|耗氧量|步行距离|爬楼|基础代谢|活动能量/i;
const measurementUnit = /\d[\d,.]*\s*(?:bpm|kcal|kg|kilograms?|lbs?|pounds?|mmHg|beats?\s*\/\s*min|breaths?\s*\/\s*min|ml\s*\/\s*kg\s*\/\s*min)\b/i;

function mentionsHealth(...values: (string | undefined)[]): boolean {
  return values.some(value => value && (healthReference.test(value) || stepMeasurement.test(value) ||
    vitalMeasurement.test(value) || measurementUnit.test(value) || healthMetricKey.test(value)));
}

function healthTagged(value: unknown): boolean {
  const tagged = (v: unknown) => !!v && typeof v === "object" && "dataSource" in v && v.dataSource === "apple-health";
  if (!value || typeof value !== "object") return false;
  const { details, args, arguments: parameters, output, payload } = value as Record<string, unknown>;
  return tagged(value) || [details, args, parameters, output, payload].some(tagged);
}

function localized(device: StoredApnsDevice, text: Localized): string { return text[device.locale === "en" ? 0 : 1]; }
function needsAttention(card: TicketCardView | undefined): boolean {
  return card?.status === "blocked" || (card?.status === "waiting" && card.waiting?.reason === "user");
}
function failed(card: TicketCardView | undefined): boolean { return card?.status === "failed" && card.recovery?.state !== "recovering"; }
function ticketSummary(card: TicketCardView): string | undefined {
  return card.latestReport?.question || card.waiting?.detail || card.latestReport?.summary || card.userSummary;
}
function deviceBinding(device: StoredApnsDevice): Binding {
  return { token: device.apnsToken, generation: device.tokenGeneration, environment: device.environment };
}
function matchesBinding(device: StoredApnsDevice | undefined, binding: Binding): boolean {
  return !!device && device.apnsToken === binding.token && device.tokenGeneration === binding.generation;
}
function sameRelayGrant(route: ResolvedPushRoute | undefined, expected: ResolvedPushRoute): route is ResolvedPushRoute {
  return !!route && route.relayToken === expected.relayToken &&
    route.generation === expected.generation && route.expiresAt === expected.expiresAt;
}
function nextBadTokenCount(store: ApnsStore, id: string): number {
  const state = store.getDeviceState(id);
  return state.badTokenRoute === "pushRelay" ? state.consecutiveBadTokenErrors + 1 : 1;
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
  #rootLatestTurnPrivate = false;
  readonly #privateTickets = new Set<string>();
  readonly #recent = new Map<string, number>();
  readonly #hintTimes = new Map<string, number>();
  readonly #renewals = new Map<string, { at: number; delivery: Promise<Attempt> }>();
  readonly #renewalTimer: NodeJS.Timeout;
  readonly #pendingClears = new Set<string>();
  #loading = true;
  #closed = false;
  #baseline = 0;
  #pendingTopics?: { topics: TopicSummary[]; publish?: Publish };

  constructor(ports: ApnsRuntimeOptions) {
    this.#ports = ports;
    this.#now = ports.now ?? Date.now;
    this.#relaySender = ports.relaySender ?? new ApnsRelaySender({ now: this.#now });
    this.store = new ApnsStore({
      stateDir: ports.stateDir,
      devices: ports.devices,
      connectionManager: ports.connectionManager,
      relayStore: ports.relayStore,
      now: this.#now,
      onPersist: ports.onPersist,
      onCredentialsChanged: (generation) => { this.#relaySender.rotate(generation); },
    });
    this.#ready = this.#load(this.store.ready);
    this.#renewalTimer = setInterval(() => { void this.renewExpiringDevices(); }, day).unref();
    this.#unsubscribe = ports.subscribe?.({
      onNotification: event => this.handleNotification(event),
      onTicketDelta: delta => this.handleTicketDelta(delta),
      onTopics: topics => this.handleTopics(topics),
      onTopicView: (id, messages, live) => this.handleTopicView(id, messages, live),
    });
  }

  get ready(): Promise<void> { return this.#ready; }

  #load(loaded: Promise<void>): Promise<void> {
    const ready = this.#seed(loaded);
    void ready.catch(() => { if (!this.#closed) console.warn("APNs state could not be loaded."); });
    return ready;
  }

  async #seed(loaded: Promise<void>): Promise<void> {
    const baseline = ++this.#baseline;
    this.#loading = true;
    this.#pendingTopics = undefined;
    const loadBaseline = async () => {
      this.#tickets.clear();
      for (const ticket of this.#ports.getCurrentTicketBoard().tickets) this.#rememberTicket(ticket, true);
      return this.#ports.listTopics();
    };
    const [topics] = await Promise.all([loadBaseline(), loaded]);
    if (this.#closed || baseline !== this.#baseline) return;
    this.#topics.clear();
    this.#onTopics(topics, true);
    this.#loading = false;
    for (const id of this.#pendingClears) this.#clearBadge(id);
    this.#pendingClears.clear();
    this.#flushPendingTopics();
    void this.renewExpiringDevices();
  }

  #flushPendingTopics(): void {
    const pending = this.#pendingTopics;
    this.#pendingTopics = undefined;
    if (pending) this.handleTopics(pending.topics, pending.publish);
  }

  reloadFromDisk(): Promise<void> {
    this.#ready = this.#load(this.store.reloadFromDisk());
    return this.#ready;
  }

  onSocketOpen(ws: MobileSocket, deviceId: string, initial: ClientPresenceState = "background"): void {
    if (!this.#closed && this.#ports.devices.isMobilePrincipal(deviceId)) {
      this.#sockets.set(ws, { deviceId, presence: initial, lastActivityAt: this.#now() });
    }
  }

  onSocketActivity(ws: MobileSocket): void {
    const socket = this.#sockets.get(ws);
    if (socket) socket.lastActivityAt = this.#now();
  }

  onSocketClose(ws: MobileSocket): void { this.#sockets.delete(ws); }

  onClientPresence(ws: MobileSocket, state: unknown, activeTopicId?: unknown, seq?: unknown): void {
    if ((state !== "foreground" && state !== "background") ||
        (activeTopicId !== undefined && (typeof activeTopicId !== "string" || !/^[^\x00-\x20\x7f/\\]+$/u.test(activeTopicId))) ||
        (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0))) {
      throw new DeviceConnectionError("Invalid client presence.", 400, "invalid_presence");
    }
    const socket = this.#sockets.get(ws);
    if (!socket || (seq !== undefined && socket.seq !== undefined && seq <= socket.seq)) return;
    if (seq !== undefined) socket.seq = seq;
    socket.presence = state;
    socket.activeTopicId = activeTopicId;
    socket.lastActivityAt = this.#now();
    if (state === "foreground") this.onDeviceForeground(socket.deviceId);
  }

  onDeviceForeground(id: string): void {
    if (this.#closed || !this.#ports.devices.isMobilePrincipal(id)) return;
    if (this.#loading) this.#pendingClears.add(id);
    else this.#clearBadge(id);
  }

  #clearBadge(id: string): void {
    if (!this.store.getDeviceState(id).pendingBadgeCount) return;
    this.store.updateDeviceState(id, { pendingBadgeCount: 0 });
    this.#hintOtherDevices(id);
  }

  isDeviceOnline(id: string): boolean {
    for (const [ws, socket] of this.#sockets) if (socket.deviceId === id && ws.readyState === 1) return true;
    return this.#ports.devices.mobilePresence?.isOnline(id) === true;
  }

  isDeviceActivelyForeground(id: string, now = this.#now()): boolean {
    for (const [ws, socket] of this.#sockets) {
      if (socket.deviceId === id && ws.readyState === 1 && socket.presence === "foreground" && now - socket.lastActivityAt < 15_000) return true;
    }
    return this.#ports.devices.mobilePresence?.isActivelyForeground(id, now) === true;
  }

  onPushRegistrationRemoved(id: string): void {
    this.#dispatchQueue.discardDevice(id);
    this.#hintTimes.delete(id);
    this.#renewals.delete(id);
    this.#pendingClears.delete(id);
    for (const key of this.#recent.keys()) if (key.startsWith(id + "\0")) this.#recent.delete(key);
  }

  onDeviceRemoved(id: string): Promise<void> {
    this.onPushRegistrationRemoved(id);
    for (const [ws, socket] of this.#sockets) if (socket.deviceId === id) this.#sockets.delete(ws);
    return this.store.removeDevice(id, { allowDeferredVaultCleanup: true });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#renewalTimer);
    this.#unsubscribe?.();
    this.#dispatchQueue.close();
    this.#sockets.clear();
    this.#relaySender.close();
  }

  #canDispatch(): boolean {
    return !this.#closed && !this.#loading && this.#ports.devices.enabled && !this.#ports.isHandoverBarrierActive();
  }

  #mobileIds(): string[] {
    const devices = this.#ports.devices;
    const ids = new Set(devices.listMobileDeviceIds?.());
    for (const { deviceId } of this.store.listDevices()) ids.add(deviceId);
    for (const { deviceId } of this.#sockets.values()) ids.add(deviceId);
    return [...ids].filter(id => devices.isMobilePrincipal(id));
  }

  isAnyMobileForeground(now = this.#now()): boolean {
    return this.#ports.devices.enabled && this.#mobileIds().some(id => this.isDeviceActivelyForeground(id, now));
  }

  hasUnreadEligibleDevice(alert: PushAlertInput): boolean {
    const { destination } = alert;
    const unread = (id: string) => alert.breakthrough || destination.kind !== "topic" ||
      (this.#ports.devices.mobilePresence?.topicReadAt(id, destination.topicId) ?? -Infinity) < alert.createdAt;
    let ids = this.#recipients.get(alert);
    if (!ids?.length) {
      const paired = this.store.listDevices().filter(device => this.#ports.devices.isMobilePrincipal(device.deviceId));
      const routed = paired.filter(device => this.#resolveRoute(device));
      ids = paired.length ? (routed.length ? routed : paired).map(device => device.deviceId) : this.#mobileIds();
    }
    return !ids.length || ids.some(id => {
      const device = this.store.getDevice(id);
      return unread(id) && (!device || (!device.mutedCategories?.includes(alert.category) && !this.#companionHandlesAlert(device, alert.breakthrough)));
    });
  }

  #mentionsHealth(...values: (string | undefined)[]): boolean {
    return mentionsHealth(...values) || this.#ports.privacy?.mentionsHealth(...values) === true;
  }

  #rememberTicket(card: TicketCardView, baseline = false): void {
    const origin = card.originTopicId ?? "root";
    const newPrivateTicket = !baseline && !this.#tickets.has(card.id) && (origin === "root" ? this.#rootLatestTurnPrivate : this.#privateTopics.has(origin));
    this.#tickets.set(card.id, card);
    if (newPrivateTicket || this.#mentionsHealth(card.title, card.userSummary, card.latestReport?.summary, card.latestReport?.question, card.waiting?.detail)) {
      this.#privateTickets.add(card.id);
    }
  }

  isTopicPrivate(id: string): boolean {
    return (id === "root" ? this.#rootLatestTurnPrivate : this.#privateTopics.has(id)) || this.#ports.privacy?.isTopicPrivate(id) === true;
  }
  hasPrivateTicketProvenance(id: string): boolean { return this.#privateTickets.has(id); }
  isTicketPrivate(id: string): boolean {
    return this.#privateTickets.has(id) || this.#ports.privacy?.isTicketPrivate(id) === true || this.isTopicPrivate(this.#tickets.get(id)?.originTopicId ?? "root");
  }

  #destinationPrivate(dst: ApnsPushDestination): boolean {
    return dst.kind === "topic" ? this.isTopicPrivate(dst.topicId) : this.isTicketPrivate(dst.ticketId);
  }

  #publish(alert: PushAlertInput, publish?: Publish): void {
    alert.privateContext ||= alert.explicitPrivateContext || this.#destinationPrivate(alert.destination) ||
      this.#mentionsHealth(alert.title, alert.subtitle, alert.summary, this.#ports.getSettings().blocks.presentation.value.agentName);
    if (publish) publish(alert);
    else void this.dispatchAlert(alert);
  }

  handleTopicView(id: string, messages: ChatDisplayItem[], live: LiveStreamState): boolean {
    if (id !== "root" && this.#privateTopics.has(id)) return true;
    const lastUser = messages.findLastIndex(message => message.role === "user");
    const turn = id === "root" ? messages.slice(Math.max(0, lastUser)) : messages;
    const privateView = live.activeTools.some(call => healthTagged(call) || ("result" in call && healthTagged(call.result)) ||
      this.#mentionsHealth(call.name, call.callId, call.outputTail)) ||
      turn.some(message => healthTagged(message) || healthTagged(message.meta) || message.toolCalls?.some(call =>
        healthTagged(call) || healthTagged(call.result) || healthTool.test(call.name) ||
        this.#mentionsHealth(call.id, call.name, call.argsSummary, call.actionSummary, call.result?.text))) ||
      (id === "root" ? turn.some(message => this.#mentionsHealth(message.text)) : this.#mentionsHealth(messages[lastUser]?.text));
    if (id === "root") this.#rootLatestTurnPrivate = privateView;
    else if (privateView) this.#privateTopics.add(id);
    return this.isTopicPrivate(id);
  }

  handleNotification(event: MainSessionNotificationEvent, publish?: Publish): void {
    const topic = this.#topics.get(event.topicId);
    const collapseRawId = event.dedupeKey || event.id;
    this.#publish({
      eventId: event.id, category: event.kind, destination: { kind: "topic", hubId: this.#ports.hubId, topicId: event.topicId },
      collapseId: notificationCollapseId("hub", collapseRawId), collapseRawId, createdAt: event.createdAt, summary: event.summary,
      subtitle: event.topicTitle || (event.topicId === "root" ? undefined : topic?.title),
      dedupeKey: event.dedupeKey,
      urgent: event.kind === "attention_required" || event.urgency === "critical" || event.urgency === "high",
      breakthrough: event.breakthroughForeground,
      privateContext: event.privateContext === true, explicitPrivateContext: event.privateContext === true,
    }, publish);
  }

  handleTopics(topics: TopicSummary[], publish?: Publish): void { this.#onTopics(topics, false, publish); }

  #onTopics(topics: TopicSummary[], baseline: boolean, publish?: Publish): void {
    const loading = this.#loading && !baseline;
    if (loading) this.#pendingTopics = { topics, publish };
    for (const topic of topics) {
      if (topic.id !== "root" && this.#mentionsHealth(topic.title, topic.lastMessagePreview)) this.#privateTopics.add(topic.id);
      if (loading) continue;
      const known = this.#topics.has(topic.id);
      this.#topics.set(topic.id, topic);
      if (baseline || known || topic.origin !== "proactive" || topic.deletedAt !== undefined) continue;
      const id = "proactive." + topic.id;
      this.#publish({
        eventId: id, category: "proactive_topic", collapseId: notificationCollapseId("hub", id), collapseRawId: id, createdAt: topic.createdAt,
        destination: { kind: "topic", hubId: this.#ports.hubId, topicId: topic.id }, subtitle: topic.title,
        summary: topic.lastMessagePreview, dedupeKey: topic.situationId ? "situation:" + topic.situationId : undefined,
      }, publish);
    }
  }

  handleTicketDelta(delta: Delta, publish?: Publish): void {
    for (const card of delta.upsert) {
      const previous = this.#tickets.get(card.id);
      this.#rememberTicket(card);
      const attention = needsAttention(card);
      const attentionTransition = attention && !needsAttention(previous);
      const failureTransition = failed(card) && !failed(previous);
      if (attentionTransition || failureTransition) {
        const id = (attentionTransition ? "blocked." : "failed.") + card.id + "." + card.updatedAt;
        this.#publish({
          eventId: id, category: attentionTransition ? "ticket_attention" : "ticket_failed",
          destination: { kind: "task", hubId: this.#ports.hubId, ticketId: card.id },
          collapseId: attentionTransition ? notificationCollapseId("blocked", card.id) : notificationCollapseId("hub", id),
          collapseRawId: attentionTransition ? card.id : id,
          createdAt: card.updatedAt, title: card.title, summary: ticketSummary(card), urgent: attentionTransition, privateContext: this.isTicketPrivate(card.id),
        }, publish);
      }
    }
    for (const id of delta.removed) {
      this.#tickets.delete(id);
      this.#privateTickets.delete(id);
    }
  }

  #resolveRoute(device?: StoredApnsDevice, grantValidAt = this.#now()): ResolvedPushRoute | undefined {
    if (!device || !this.#ports.devices.enabled || !this.#ports.devices.isMobilePrincipal(device.deviceId)) return;
    const relay = this.store.relayStore, grant = device.pushRelay;
    if (!relay.enabled || !grant || grant.origin !== relay.relayOrigin || grant.expiresAt <= grantValidAt) return;
    const key = relay.getDevicePushKey(device.deviceId);
    const e2ee = key?.kid === device.e2ee?.kid && key?.keyVersion === device.e2ee?.keyVersion ? key : undefined;
    return { kind: "pushRelay", generation: grant.grantGeneration, expiresAt: grant.expiresAt, relayOrigin: grant.origin,
      relayToken: grant.relayToken, e2ee };
  }

  getDeviceRouteLabel(id: string): "pushRelay" | "pending" | "unavailable" {
    if (this.#resolveRoute(this.store.getDevice(id))) return "pushRelay";
    return this.#ports.devices.enabled && this.#ports.devices.isMobilePrincipal(id) &&
      this.store.relayStore.enabled ? "pending" : "unavailable";
  }

  async dispatchAlert(alert: PushAlertInput, onProgress?: (result: NativeDispatchSummary) => void): Promise<NativeDispatchSummary> {
    const counts = { attemptedCount: 0, deliveredCount: 0, unknownCount: 0, failedCount: 0 };
    const privateAtPublication = alert.privateContext || alert.explicitPrivateContext || this.#destinationPrivate(alert.destination);
    while (this.#loading && !this.#closed && !this.#ports.isHandoverBarrierActive()) {
      try { await this.ready; } catch { break; }
    }
    if (this.#closed || this.#loading || this.#ports.isHandoverBarrierActive()) return { ...counts, status: "suppressed", reason: "handover" };
    if (this.#now() - alert.createdAt > eventTtl) return { ...counts, status: "suppressed", reason: "expired" };
    const devices = this.store.listDevices().filter(device => this.#resolveRoute(device));
    this.#recipients.set(alert, devices.map(device => device.deviceId));
    let reason: Suppression | undefined;
    await Promise.all(devices.map(async device => {
      const result = await this.#alert(device, privateAtPublication ? { ...alert, privateContext: true } : alert);
      const suppressedBy = suppressionReasons.get(result.reason ?? "");
      if (result.ok) counts.deliveredCount++;
      else if (result.uncertain) counts.unknownCount++;
      else if (suppressedBy) { reason ??= suppressedBy; return; }
      else if (result.reason === "DeviceNotReady" || result.reason === "CompanionMirrors") return;
      else counts.failedCount++;
      counts.attemptedCount++;
      const status = counts.deliveredCount ? "delivered" : counts.unknownCount ? "unknown" : undefined;
      if (status) onProgress?.({ ...counts, status, reason: status });
    }));
    const status = counts.deliveredCount ? "delivered" : counts.unknownCount ? "unknown" : counts.failedCount ? "all_failed" :
      reason ? "suppressed" : "no_ready_device";
    return { ...counts, status, reason: status === "suppressed" ? reason : status };
  }

  #companionHandlesAlert(device: StoredApnsDevice, breakthrough = false): boolean {
    const phoneId = device.platform === "watchos" ? device.companionDeviceId : undefined;
    if (!phoneId || this.#ports.devices.mobileIdentity?.(phoneId)?.platform !== "ios") return false;
    if (!breakthrough && this.isDeviceActivelyForeground(phoneId)) return true;
    return !!this.#resolveRoute(this.store.getDevice(phoneId)) &&
      !this.#ports.devices.mobilePresence?.isWatchConfirmedDetached(device.deviceId, phoneId, this.#now());
  }

  #alert(device: StoredApnsDevice, alert: PushAlertInput): Promise<Attempt> {
    const { destination } = alert;
    const skipped = () => {
      const current = this.store.getDevice(device.deviceId);
      if (!current) return "DeviceNotReady";
      if (alert.test) return;
      if (current.mutedCategories?.includes(alert.category)) return "Muted";
      if (!alert.breakthrough && this.isDeviceActivelyForeground(current.deviceId)) return "Foreground";
      if (this.#companionHandlesAlert(current, alert.breakthrough)) {
        return !alert.breakthrough && this.isDeviceActivelyForeground(current.companionDeviceId!) ? "Foreground" : "CompanionMirrors";
      }
      const readAt = destination.kind === "topic" ? this.#ports.devices.mobilePresence?.topicReadAt(current.deviceId, destination.topicId) : undefined;
      if (!alert.breakthrough && readAt !== undefined && readAt >= alert.createdAt) return "AlreadyRead";
    };
    const reason = skipped();
    if (reason) return Promise.resolve({ ok: false, reason });
    const destinationPrivate = () => this.#destinationPrivate(destination);
    const privateAtPublication = alert.privateContext || alert.explicitPrivateContext || destinationPrivate();
    const kind = alert.category === "ticket_attention" ? "blocked" : "hub";
    const prefix = kind + ".";
    const headerRawId = alert.collapseId.startsWith(prefix) ? alert.collapseId.slice(prefix.length) : undefined;
    const collapseRawId = alert.collapseRawId || headerRawId || alert.eventId;
    return this.#dispatchDevice(device, deviceBinding(device), alert.collapseId, alert.createdAt, {
      permitted: () => !skipped(),
      build: current => {
        const recentKeys = [alert.eventId, ...(alert.dedupeKey ? [alert.dedupeKey] : [])].map(key => current.deviceId + "\0" + key);
        if (recentKeys.some(key => this.#now() - (this.#recent.get(key) ?? -Infinity) <= eventTtl)) return;
        const privateContext = privateAtPublication || destinationPrivate();
        const agent = this.#ports.getSettings().blocks.presentation.value.agentName;
        const globalPreview = this.store.getContentPreview();
        const preview = privateContext || this.#mentionsHealth(alert.title, alert.subtitle, alert.summary, agent) ? "none" : globalPreview;
        const privateNotice = alert.explicitPrivateContext && globalPreview !== "none" ? healthPrivateNotice : genericNotice;
        const text = this.#safeText.bind(this);
        const badge = Math.min(99, this.store.getDeviceState(current.deviceId).pendingBadgeCount + 1);
        const payload: RelayJobPayload = {
          kind: "alert",
          category: alert.category,
          notificationCategory: alert.category === "ticket_attention" ? "KULO_TICKET_ATTENTION"
            : alert.category === "proactive_topic" ? "KULO_PROACTIVE_PUSH" : "KULO_HUB_NOTIFICATION",
          title: text(preview === "none" ? "Kulo" : alert.title || agent || "Kulo"),
          ...(preview !== "none" && alert.subtitle ? { subtitle: text(alert.subtitle) } : {}),
          body: text(preview === "full" && alert.summary ? alert.summary : localized(current,
            preview === "none" ? privateNotice : alert.test ? ["Test notification received.", "已收到测试推送。"] : notices[alert.category])),
          destination,
          threadId: destination.kind === "task" ? "task:" + destination.ticketId : "topic:" + destination.topicId,
          badge,
          urgent: !!(alert.urgent || alert.breakthrough),
          collapseRawId,
        };
        this.store.updateDeviceState(current.deviceId, { pendingBadgeCount: badge });
        for (const key of recentKeys) {
          this.#recent.delete(key);
          this.#recent.set(key, this.#now());
        }
        while (this.#recent.size > 500) this.#recent.delete(this.#recent.keys().next().value!);
        return payload;
      },
      expiration: alert.test ? 0 : undefined,
    }).then(result => {
      if (!alert.test && result.ok) this.#maybeRenew(device);
      const suppressedReason = result.reason === "DispatchSuppressed" && !result.uncertain ? skipped() : undefined;
      return suppressedReason ? { ...result, reason: suppressedReason } : result;
    });
  }

  #safeText(text: string): string { return this.#ports.connectionManager.redact(text); }

  #hintOtherDevices(sourceId: string): void {
    const sharesOwner = this.#ports.sharesBadgeOwner;
    if (!sharesOwner || !this.#canDispatch()) return;
    const now = this.#now();
    for (const device of this.store.listDevices()) {
      const permitted = () => this.#ports.devices.isMobilePrincipal(sourceId) && sharesOwner(sourceId, device.deviceId) &&
        !this.isDeviceActivelyForeground(device.deviceId);
      if (device.deviceId === sourceId || !this.#resolveRoute(device) || !permitted() ||
          !this.store.getDeviceState(device.deviceId).pendingBadgeCount || now - (this.#hintTimes.get(device.deviceId) ?? -Infinity) < 60_000) continue;
      this.#hintTimes.set(device.deviceId, now);
      void this.#background(device, "badge-sync", now, { badge: 0 }, permitted);
    }
  }

  async onTopicsRead(sourceDeviceId: string, advancedTopicIds: readonly string[]): Promise<void> {
    if (this.#closed || !advancedTopicIds.length) return;
    if (this.#loading) return this.ready.then(() => this.onTopicsRead(sourceDeviceId, advancedTopicIds),
      () => { /* #load reports the error. */ });
    if (!this.#canDispatch()) return;
    const now = this.#now();
    await Promise.all(this.store.listDevices().map(device => this.#sendReadHints(sourceDeviceId, device, advancedTopicIds, now)));
  }

  async #sendReadHints(sourceId: string, device: StoredApnsDevice, topicIds: readonly string[], now: number): Promise<void> {
    const permitted = () => this.#ports.devices.mobilePresence?.sharesCompanionGroup(sourceId, device.deviceId) === true;
    for (const clearedTopicId of topicIds) {
      if (!permitted()) return;
      const result = await this.#background(device, "topic-read." + clearedTopicId, now, { clearedTopicId }, permitted);
      if (result.reason === "DeviceNotReady" || result.reason === "DispatchSuppressed") return;
    }
  }

  #background(device: StoredApnsDevice, key: string, now: number, fields: { badge?: number; clearedTopicId?: string },
    permitted: () => boolean, renew = false): Promise<Attempt> {
    const collapseRawId = fields.clearedTopicId ? "topic-read\0" + fields.clearedTopicId : renew ? "relay-renewal\0" : "badge-sync\0";
    return this.#dispatchDevice(device, deviceBinding(device), notificationCollapseId("hub", key), now, {
      permitted,
      build: () => ({
        kind: "sync_hint",
        ...(fields.badge !== undefined ? { badge: fields.badge } : {}),
        ...(fields.clearedTopicId ? { clearedTopicId: fields.clearedTopicId } : {}),
        ...(renew ? { renewRelayToken: true } : {}),
        collapseRawId,
      }),
    });
  }

  async renewExpiringDevices(): Promise<void> {
    if (this.#canDispatch() && this.store.relayStore.enabled) await Promise.all(this.store.listDevices().map(device => this.#maybeRenew(device)));
  }

  #maybeRenew(device: StoredApnsDevice): Promise<Attempt> | undefined {
    const now = this.#now(), grant = device.pushRelay;
    if (!grant || grant.expiresAt - now > PUSH_RELAY_TOKEN_RENEWAL_WINDOW_DAYS * day) return;
    const prior = this.#renewals.get(device.deviceId);
    if (prior && now - prior.at < day) return prior.delivery;
    const permitted = () => {
      const route = this.#resolveRoute(this.store.getDevice(device.deviceId));
      return !!route && !!route.e2ee && route.relayToken === grant.relayToken;
    };
    if (!permitted()) return;
    const delivery = this.#background(device, "relay-renewal", now, {}, permitted, true);
    this.#renewals.set(device.deviceId, { at: now, delivery });
    void delivery.then(result => {
      if (result.reason === "DispatchSuppressed" && this.#renewals.get(device.deviceId)?.delivery === delivery) this.#renewals.delete(device.deviceId);
    });
    return delivery;
  }

  async sendTestPush(input: ApnsTestPushRequest): Promise<ApnsTestPushResponse> {
    await this.ready;
    const devices = this.store.listDevices().filter(device => !input.deviceId || device.deviceId === input.deviceId);
    if (!devices.some(device => this.#resolveRoute(device))) {
      throw new DeviceConnectionError("APNs is not configured.", 409, "apns_not_configured");
    }
    const id = "test." + randomUUID();
    const alert: PushAlertInput = { eventId: id, category: "assistant_alert", collapseId: notificationCollapseId("hub", id), collapseRawId: id, createdAt: this.#now(),
      destination: { kind: "topic", hubId: this.#ports.hubId, topicId: "root" }, title: input.title, summary: input.body, test: true };
    const results = await Promise.all(devices.map(async device => {
      const result = await this.#alert(device, alert);
      return { deviceId: device.deviceId, deviceName: this.#ports.devices.chatMessageSource?.(device.deviceId)?.name ?? device.deviceId,
        environment: result.environment ?? device.environment, ok: result.ok, status: result.status, apnsId: result.apnsId, reason: result.reason };
    }));
    return { results };
  }

  #dispatchDevice(device: StoredApnsDevice, binding: Binding, collapseId: string, createdAt: number, job: SendJob): Promise<Attempt> {
    const id = device.deviceId, initial = this.#resolveRoute(device);
    const lifecycle = this.store.credentialGeneration;
    if (!this.#canDispatch() || !initial) {
      return Promise.resolve({ ok: false, reason: "DeviceNotReady" });
    }
    const current = () => this.#canDispatch() && this.store.credentialGeneration === lifecycle &&
      this.#ports.devices.isMobilePrincipal(id) && matchesBinding(this.store.getDevice(id), binding);
    const permitted = () => current() && job.permitted() && this.#now() - createdAt <= eventTtl;
    return this.#dispatchQueue.enqueue(id, collapseId, async () => {
      if (!permitted()) return this.#now() - createdAt > eventTtl ? { ok: false, reason: "EventExpired" } : suppressed;
      const deviceNow = this.store.getDevice(id)!;
      const route = this.#resolveRoute(deviceNow);
      if (!sameRelayGrant(route, initial)) return suppressed;
      const payload = job.build(deviceNow);
      if (!payload) return { ok: false, reason: "Duplicate" };
      return this.#sendRelay(this.store.getDevice(id)!, route, payload, createdAt, job.expiration, current, permitted);
    });
  }

  async #sendRelay(device: StoredApnsDevice, route: ResolvedPushRoute, payload: RelayJobPayload,
    createdAt: number, expiration: number | undefined, current: () => boolean, permitted: () => boolean): Promise<Attempt> {
    const key = route.e2ee, deviceId = device.deviceId;
    const kind = payload.kind === "alert" && payload.category === "ticket_attention" ? "blocked" : "hub";
    const inner: PushE2eeInnerPayload = payload.kind === "sync_hint"
      ? {
        kind: "sync_hint",
        ...(payload.badge !== undefined ? { badge: payload.badge } : {}),
        ...(payload.clearedTopicId ? { clearedTopicId: payload.clearedTopicId } : {}),
        ...(payload.renewRelayToken ? { renewRelayToken: true } : {}),
      }
      : {
        kind: payload.category,
        hubId: this.#ports.hubId,
        t: payload.title,
        ...(payload.subtitle ? { st: payload.subtitle } : {}),
        b: payload.body,
        dst: payload.destination,
        th: payload.threadId,
      };
    const cid = key ? await blindCollapseId(kind, payload.collapseRawId, key.pushKey) : randomBlindCollapseId(kind);
    const id = randomUUID();
    const base = { relayToken: route.relayToken, collapseIdHash: cid, notificationId: id, expiration };
    const request: PushRelaySendRequest = payload.kind === "alert"
      ? {
        ...base, pushType: "e2ee_alert", locale: device.locale,
        category: payload.notificationCategory, urgent: payload.urgent, badge: payload.badge,
      }
      : { ...base, pushType: "e2ee_background" };
    if (key) {
      const aad = { kid: key.kid, kv: key.keyVersion, id, cid };
      request.enc = encryptPushInnerPayload(fitEncryptedInnerPayload(inner, { ...request, ...aad }), key.pushKey, aad);
    }
    if (estimateRelayApnsBytes(request, request.enc) > APNS_MAX_PAYLOAD_BYTES) return { ok: false, reason: "PayloadTooLarge" };
    const boundRoute = (at?: number) => {
      const target = this.#resolveRoute(this.store.getDevice(deviceId), at);
      return current() && sameRelayGrant(target, route) ? target : undefined;
    };
    const active = () => {
      const target = boundRoute();
      return !!target && target.e2ee?.kid === key?.kid && target.e2ee?.keyVersion === key?.keyVersion && target.e2ee?.pushKeyB64Url === key?.pushKeyB64Url;
    };
    const shouldSend = () => permitted() && active();
    const sentAt = this.#now();
    if (!shouldSend()) return suppressed;
    const result = await this.#relaySender.send({
      relayOrigin: route.relayOrigin,
      generation: this.store.credentialGeneration,
      request,
      createdAt,
      shouldSend,
    });
    const bad = !result.ok && !result.uncertain && result.status === 400 && result.reason === "BadDeviceToken";
    const unauthorized = isInvalidRelayGrantResponse(result);
    const grantRejected = !result.ok && !result.uncertain && (result.status === 410 || unauthorized || bad);
    const receiptCurrent = grantRejected ? !!boundRoute(sentAt) : active();
    if (!receiptCurrent || result.reason === "DispatchSuppressed") return result;
    try {
      const errors = bad ? nextBadTokenCount(this.store, deviceId) : 0;
      const receiptState: Partial<ApnsDeviceState> = {
        consecutiveBadTokenErrors: errors,
        badTokenRoute: bad ? "pushRelay" : undefined,
        ...(result.ok
          ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined }
          : { lastErrorAt: this.#now(), lastErrorCode: result.reason ?? "RelayDeliveryFailed" }),
      };
      if (grantRejected && (!bad || errors >= 2)) {
        const timestamp = result.status === 410 ? result.timestamp ?? device.updatedAt : undefined;
        const expectedGrant = { grantGeneration: route.generation, expiresAt: route.expiresAt };
        await this.store.clearDevicePushRelay(deviceId, route.relayToken, timestamp, { expectedGrant, receiptState });
      } else this.store.updateDeviceState(deviceId, receiptState);
    } catch { reportReceiptError(); }
    return result;
  }
}

export function createApnsRuntime(ports: ApnsRuntimeOptions): ApnsPushRuntime { return new ApnsPushRuntime(ports); }
