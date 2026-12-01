import { randomUUID } from "node:crypto";
import {
  APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_DAILY_METRIC_KEYS, ApnsAlertPayloadSchema, notificationCollapseId,
  type ApnsAlertPayload, type ApnsContentPreviewMode, type ApnsEnvironment, type ApnsPushCategory,
  type ApnsPushDestination, type ApnsTestPushRequest, type ApnsTestPushResponse, type ChatDisplayItem,
  type ClientPresenceState, type LiveStreamState, type MainSessionNotificationEvent, type TicketBoardDelta,
  type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import { ApnsSender, fitApnsPayload, type ApnsPayload, type ApnsSendRequest, type ApnsSendResult } from "./apns-sender.js";
import { ApnsStore, type StoredApnsDevice } from "./apns-store.js";
import { DeviceConnectionError } from "./device-helpers.js";
import type { MobilePresenceRegistry } from "./mobile-presence.js";

type StoreOptions = ConstructorParameters<typeof ApnsStore>[0];
type Credentials = NonNullable<ReturnType<ApnsStore["getCredentials"]>>;
type Sender = Pick<ApnsSender, "send" | "rotate" | "close">;
type Delta = Pick<TicketBoardDelta, "upsert" | "removed">;

interface ApnsEventListener {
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
    readonly mobilePresence?: Pick<MobilePresenceRegistry,
      "isOnline" | "isActivelyForeground" | "isWatchConfirmedDetached" | "topicReadAt" | "sharesCompanionGroup">;
  };
  connectionManager: StoreOptions["connectionManager"] & { redact(text: string): string };
  subscribe(listener: ApnsEventListener): () => void;
  getCurrentTicketBoard(): { tickets: TicketCardView[] };
  listTopics(): Promise<TopicSummary[]>;
  getSettings(): { blocks: { presentation: { value: { agentName: string } } } };
  isHandoverBarrierActive(): boolean;
  sharesBadgeOwner?(sourceDeviceId: string, targetDeviceId: string): boolean;
  onPersist?: () => void;
  now?: () => number;
  sender?: Sender;
}

type MobileSocket = { readonly readyState: number };
type SocketState = { deviceId: string; presence: ClientPresenceState; lastActivityAt: number; seq?: number; activeTopicId?: string };
type Binding = {
  token: string; generation: number; environment: ApnsEnvironment;
  kind: "device" | "start" | "activity"; ticketId?: string;
};
type Attempt = ApnsSendResult & { environment?: ApnsEnvironment };
type Queued = { collapseId: string; run(): Promise<Attempt>; settle(result: Attempt): void };
type Queue = { active: Set<string>; pending: Queued[] };
type Alert = {
  id: string; category: ApnsPushCategory; destination: ApnsPushDestination; collapseId: string; createdAt: number;
  title?: string; subtitle?: string; summary?: string; dedupeKey?: string; breakthrough?: boolean; urgent?: boolean;
  privateContext?: boolean; test?: boolean;
};
type Localized = readonly [en: string, zh: string];

const eventTtl = 5 * 60_000;
const suppressed = { ok: false, reason: "DispatchSuppressed" };
const genericNotice: Localized = ["You have a new notification.", "你有一条新通知。"];
const notices: Record<ApnsPushCategory, Localized> = {
  reply_completed: ["Your reply is ready.", "你收到了新回复。"],
  attention_required: ["Open Kulo to review a request.", "请打开 Kulo 确认请求。"],
  run_failed: ["Open Kulo to review the failed run.", "请打开 Kulo 查看运行失败的详情。"],
  assistant_alert: ["Your assistant has an update.", "你的助手有一条新提醒。"],
  ticket_attention: ["A task needs your attention.", "有一项任务需要你确认。"],
  ticket_failed: ["A task failed. Open Kulo for details.", "任务执行失败，请打开 Kulo 查看。"],
  proactive_topic: ["Your assistant started a topic.", "你的助手发起了新话题。"],
};
const statusText: Record<TicketCardView["status"], Localized> = {
  queued: ["Queued", "排队中"], running: ["In progress", "进行中"], pausing: ["Pausing", "暂停中"],
  waiting: ["Waiting", "等待中"], blocked: ["Needs attention", "待确认"], ready: ["Complete", "已完成"],
  failed: ["Failed", "失败"], stopped: ["Stopped", "已停止"], closed: ["Closed", "已关闭"],
};
const healthNames = [...APPLE_HEALTH_DAILY_METRIC_KEYS, ...APPLE_HEALTH_BODY_METRICS].filter(name => name !== "steps");
const healthReference = /apple[ _-]?health|health[ _-]?kit|kulo_apple_health|HK(?:Quantity|Category|Workout)|\b(?:health|bpm|hrv|spo2|kcal|vo2|workouts?|sleep|blood pressure|heart rate|body fat)\b|健康|步数|心率|血氧|血压|睡眠|体脂|体重|呼吸频率|千卡|卡路里|(?:\d[\d,.]*\s*(?:步|次[／/]分|公斤|千克))/i;
const stepMeasurement = /\bstep[ _-]?count|\d[\d,.\s]*k?\s*(?:daily |walking )?steps\b|\bsteps\s*[:=]?\s*\d|["']metric["']\s*:\s*["']steps["']/i;
const vitalMeasurement = /\b(?:body weight|(?:my|your) weight|weigh(?:ed|ing)? in|pulse|body mass|oxygen saturation|blood oxygen|respiratory rate|breathing rate|breaths per minute|beats per minute|resting heart|heart[ -]?rate variability|slept|calories|active energy|basal energy|exercise minutes|stand(?:ing)? minutes|flights climbed|walk(?:ed|ing) distance)\b|SpO₂|VO₂|运动时长|锻炼分钟|站立分钟|静息脉搏|脉搏|呼吸率|耗氧量|步行距离|爬楼|基础代谢|活动能量/i;
const measurementUnit = /\d[\d,.]*\s*(?:kg|kilograms?|lbs?|pounds?|mmHg|beats?\s*\/\s*min|breaths?\s*\/\s*min|ml\s*\/\s*kg\s*\/\s*min)\b/i;

function mentionsHealth(...values: (string | undefined)[]): boolean {
  return values.some(value => value && (healthReference.test(value) || stepMeasurement.test(value) ||
    vitalMeasurement.test(value) || measurementUnit.test(value) || healthNames.some(key => value.includes(key))));
}

function localized(device: StoredApnsDevice, text: Localized): string { return text[device.locale === "en" ? 0 : 1]; }
function needsAttention(card: TicketCardView | undefined): boolean {
  return card?.status === "blocked" || (card?.status === "waiting" && card.waiting?.reason === "user");
}
function failed(card: TicketCardView | undefined): boolean { return card?.status === "failed" && card.recovery?.state !== "recovering"; }
function terminal(card: TicketCardView): boolean { return failed(card) || ["ready", "stopped", "closed"].includes(card.status); }
function ticketSummary(card: TicketCardView): string | undefined {
  return card.latestReport?.question || card.waiting?.detail || card.latestReport?.summary || card.userSummary;
}
function deviceBinding(device: StoredApnsDevice): Binding {
  return { kind: "device", token: device.apnsToken, generation: device.tokenGeneration, environment: device.environment };
}
function matchesBinding(device: StoredApnsDevice | undefined, binding: Binding): boolean {
  if (!device) return false;
  if (binding.kind === "activity") {
    const activity = device.liveActivities[binding.ticketId!];
    return activity?.pushToken === binding.token && activity.tokenGeneration === binding.generation;
  }
  const token = binding.kind === "start" ? device.pushToStartToken : device.apnsToken;
  return token === binding.token && device.tokenGeneration === binding.generation;
}

export class ApnsPushRuntime {
  readonly store: ApnsStore;
  #ready: Promise<void>;
  readonly #ports: ApnsRuntimeOptions;
  readonly #now: () => number;
  readonly #sender: Sender;
  readonly #unsubscribe: () => void;
  readonly #sockets = new Map<MobileSocket, SocketState>();
  readonly #queues = new Map<string, Queue>();
  readonly #tickets = new Map<string, TicketCardView>();
  readonly #topics = new Map<string, TopicSummary>();
  readonly #privateTopics = new Set<string>();
  readonly #privateTickets = new Set<string>();
  readonly #recent = new Map<string, number>();
  readonly #hintTimes = new Map<string, number>();
  readonly #pendingClears = new Set<string>();
  readonly #badActivityTokens = new Map<string, { generation: number; count: number }>();
  #loading = true;
  #closed = false;
  #baseline = 0;
  #pendingTopics?: TopicSummary[];

  constructor(ports: ApnsRuntimeOptions) {
    this.#ports = ports;
    this.#now = ports.now ?? Date.now;
    this.#sender = ports.sender ?? new ApnsSender();
    this.store = new ApnsStore({ stateDir: ports.stateDir, devices: ports.devices, connectionManager: ports.connectionManager,
      now: this.#now, onPersist: ports.onPersist, onCredentialsChanged: generation => this.#sender.rotate(generation) });
    this.#ready = this.#load(this.store.ready);
    this.#unsubscribe = ports.subscribe({
      onNotification: event => this.#onNotification(event),
      onTicketDelta: delta => this.#onTickets(delta),
      onTopics: topics => {
        if (this.#loading) this.#pendingTopics = topics;
        else this.#onTopics(topics, false);
      },
      // Hub publishes tool activity before its derived notification. Retain provenance even
      // when the resulting human-readable summary contains only an unlabeled measurement.
      onTopicView: (id, messages, live) => {
        if (this.#privateTopics.has(id)) return;
        if (mentionsHealth(messages.findLast(message => message.role === "user")?.text) ||
            live.activeTools.some(call => /kulo_apple_health/i.test(call.name)) ||
            messages.some(message => message.toolCalls?.some(call => /kulo_apple_health/i.test(call.name) || /kulo_apple_health/i.test(call.argsSummary)))) {
          this.#privateTopics.add(id);
        }
      },
    });
  }

  get ready(): Promise<void> { return this.#ready; }

  #load(loaded: Promise<void>): Promise<void> {
    const ready = this.#seed(loaded);
    // Hub can start serving before the first push route observes this promise.
    void ready.catch(() => { if (!this.#closed) console.warn("APNs state could not be loaded."); });
    return ready;
  }

  async #seed(loaded: Promise<void>): Promise<void> {
    const baseline = ++this.#baseline;
    this.#loading = true;
    this.#pendingTopics = undefined;
    const loadBaseline = async () => {
      this.#tickets.clear();
      for (const ticket of this.#ports.getCurrentTicketBoard().tickets) this.#rememberTicket(ticket);
      return this.#ports.listTopics();
    };
    const [topics] = await Promise.all([loadBaseline(), loaded]);
    if (this.#closed || baseline !== this.#baseline) return;
    this.#topics.clear();
    this.#onTopics(topics, true);
    this.#loading = false;
    for (const id of this.#pendingClears) this.#clearBadge(id);
    this.#pendingClears.clear();
    if (this.#pendingTopics) this.#onTopics(this.#pendingTopics, false);
    this.#pendingTopics = undefined;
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

  onDeviceRemoved(id: string): void {
    this.store.removeDevice(id);
    this.#discardQueue(id);
    for (const [ws, socket] of this.#sockets) if (socket.deviceId === id) this.#sockets.delete(ws);
    this.#hintTimes.delete(id);
    this.#pendingClears.delete(id);
    for (const key of this.#badActivityTokens.keys()) if (key.startsWith(id + "\0")) this.#badActivityTokens.delete(key);
    for (const key of this.#recent.keys()) if (key.startsWith(id + "\0")) this.#recent.delete(key);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
    for (const id of this.#queues.keys()) this.#discardQueue(id);
    this.#sockets.clear();
    this.#sender.close();
  }

  #canDispatch(): boolean {
    return !this.#closed && !this.#loading && this.#ports.devices.enabled && !this.#ports.isHandoverBarrierActive();
  }

  #rememberTicket(card: TicketCardView): void {
    this.#tickets.set(card.id, card);
    if (mentionsHealth(card.title, card.userSummary, card.latestReport?.summary, card.latestReport?.question, card.waiting?.detail)) {
      this.#privateTickets.add(card.id);
    }
  }

  #topicIsPrivate(id: string): boolean { return this.#privateTopics.has(id); }
  #ticketIsPrivate(id: string): boolean {
    return this.#privateTickets.has(id) || this.#topicIsPrivate(this.#tickets.get(id)?.originTopicId ?? "root");
  }

  #onNotification(event: MainSessionNotificationEvent): void {
    const topic = this.#topics.get(event.topicId);
    this.#broadcastAlert({
      id: event.id, category: event.kind, destination: { kind: "topic", hubId: this.#ports.hubId, topicId: event.topicId },
      collapseId: notificationCollapseId("hub", event.dedupeKey || event.id), createdAt: event.createdAt, summary: event.summary,
      subtitle: event.topicTitle || (event.topicId === "root" ? undefined : topic?.title),
      dedupeKey: event.dedupeKey,
      urgent: event.kind === "attention_required" || event.urgency === "critical" || event.urgency === "high",
      breakthrough: event.breakthroughForeground,
    });
  }

  #onTopics(topics: TopicSummary[], baseline: boolean): void {
    for (const topic of topics) {
      const known = this.#topics.has(topic.id);
      this.#topics.set(topic.id, topic);
      if (mentionsHealth(topic.title, topic.lastMessagePreview)) this.#privateTopics.add(topic.id);
      if (baseline || known || topic.origin !== "proactive" || topic.deletedAt !== undefined) continue;
      const id = "proactive." + topic.id;
      this.#broadcastAlert({
        id, category: "proactive_topic", collapseId: notificationCollapseId("hub", id), createdAt: topic.createdAt,
        destination: { kind: "topic", hubId: this.#ports.hubId, topicId: topic.id }, subtitle: topic.title,
        summary: topic.lastMessagePreview, dedupeKey: topic.situationId ? "situation:" + topic.situationId : undefined,
      });
    }
  }

  #onTickets(delta: Delta): void {
    for (const card of delta.upsert) {
      const previous = this.#tickets.get(card.id);
      this.#rememberTicket(card);
      const attention = needsAttention(card);
      const attentionTransition = attention && !needsAttention(previous);
      const failureTransition = failed(card) && !failed(previous);
      if (attentionTransition || failureTransition) {
        const id = (attentionTransition ? "blocked." : "failed.") + card.id + "." + card.updatedAt;
        this.#broadcastAlert({
          id, category: attentionTransition ? "ticket_attention" : "ticket_failed",
          destination: { kind: "task", hubId: this.#ports.hubId, ticketId: card.id },
          collapseId: attentionTransition ? notificationCollapseId("blocked", card.id) : notificationCollapseId("hub", id),
          createdAt: card.updatedAt, title: card.title, summary: ticketSummary(card), urgent: attentionTransition, privateContext: this.#ticketIsPrivate(card.id),
        });
      }
      if (!previous || card.status !== previous.status || attention !== needsAttention(previous) ||
          failed(card) !== failed(previous) || ticketSummary(previous) !== ticketSummary(card)) {
        this.#onLiveActivity(card.id, attentionTransition);
      }
    }
    for (const id of delta.removed) {
      const previous = this.#tickets.get(id);
      const privateContext = this.#ticketIsPrivate(id) || mentionsHealth(previous?.title, previous && ticketSummary(previous));
      this.#tickets.delete(id);
      this.#privateTickets.delete(id);
      this.#onLiveActivity(id, false, privateContext);
    }
  }

  #broadcastAlert(alert: Alert): void {
    if (!this.#canDispatch() || !this.store.getCredentials()) return;
    for (const device of this.store.listDevices()) void this.#alert(device, alert);
  }

  #companionHandlesAlert(device: StoredApnsDevice, breakthrough = false): boolean {
    const phoneId = device.platform === "watchos" ? device.companionDeviceId : undefined;
    if (!phoneId || this.#ports.devices.mobileIdentity?.(phoneId)?.platform !== "ios") return false;
    if (!breakthrough && this.isDeviceActivelyForeground(phoneId)) return true;
    return this.store.getStatus(phoneId).apnsReady &&
      !this.#ports.devices.mobilePresence?.isWatchConfirmedDetached(device.deviceId, phoneId, this.#now());
  }

  #alert(device: StoredApnsDevice, alert: Alert): Promise<Attempt> {
    const eligible = () => {
      const current = this.store.getDevice(device.deviceId);
      if (!current) return false;
      if (alert.test) return true;
      if (current.mutedCategories?.includes(alert.category) ||
          (!alert.breakthrough && this.isDeviceActivelyForeground(current.deviceId)) ||
          this.#companionHandlesAlert(current, alert.breakthrough)) return false;
      const { destination } = alert;
      const readAt = destination.kind === "topic" ? this.#ports.devices.mobilePresence?.topicReadAt(current.deviceId, destination.topicId) : undefined;
      return readAt === undefined || readAt < alert.createdAt;
    };
    if (!eligible()) return Promise.resolve(suppressed);
    return this.#queueSend(device, deviceBinding(device), alert.collapseId, alert.createdAt, {
      permitted: eligible,
      build: (current, credentials) => {
        const recentKeys = [alert.id, ...(alert.dedupeKey ? [alert.dedupeKey] : [])].map(key => current.deviceId + "\0" + key);
        if (recentKeys.some(key => this.#now() - (this.#recent.get(key) ?? -Infinity) <= eventTtl)) return;
        const { destination } = alert;
        const privateContext = alert.privateContext || (destination.kind === "topic"
          ? this.#topicIsPrivate(destination.topicId) : this.#ticketIsPrivate(destination.ticketId));
        const agent = this.#ports.getSettings().blocks.presentation.value.agentName;
        const preview = privateContext || mentionsHealth(alert.title, alert.subtitle, alert.summary, agent) ? "none" : credentials.contentPreview;
        const text = this.#safeText.bind(this);
        const badge = Math.min(99, this.store.getDeviceState(current.deviceId).pendingBadgeCount + 1);
        const payload: ApnsAlertPayload = { aps: {
          alert: {
            title: text(preview === "none" ? "Kulo" : alert.title || agent || "Kulo"),
            ...(preview !== "none" && alert.subtitle ? { subtitle: text(alert.subtitle) } : {}),
            body: text(preview === "full" && alert.summary ? alert.summary : localized(current,
              preview === "none" ? genericNotice : alert.test ? ["Test notification received.", "已收到测试推送。"] : notices[alert.category])),
          },
          category: alert.category === "ticket_attention" ? "KULO_TICKET_ATTENTION"
            : alert.category === "proactive_topic" ? "KULO_PROACTIVE_PUSH" : "KULO_HUB_NOTIFICATION",
          sound: "default", badge, "mutable-content": 0,
          "thread-id": destination.kind === "task" ? "task:" + destination.ticketId : "topic:" + destination.topicId,
          "interruption-level": alert.urgent || alert.breakthrough ? "time-sensitive" : "active",
        }, kulo: {
          v: 1, hubId: this.#ports.hubId, kind: alert.category, notificationId: alert.id,
          collapseId: alert.collapseId, destination, createdAt: alert.createdAt,
        } };
        const fitted = ApnsAlertPayloadSchema.parse(fitApnsPayload(payload));
        this.store.updateDeviceState(current.deviceId, { pendingBadgeCount: badge });
        for (const key of recentKeys) {
          this.#recent.delete(key);
          this.#recent.set(key, this.#now());
        }
        while (this.#recent.size > 500) this.#recent.delete(this.#recent.keys().next().value!);
        return fitted;
      },
      expiration: alert.test ? 0 : undefined,
    });
  }

  #safeText(text: string): string { return this.#ports.connectionManager.redact(text); }

  #onLiveActivity(id: string, attentionTransition: boolean, privateAtPublication = this.#ticketIsPrivate(id)): void {
    if (!this.#canDispatch() || !this.store.getCredentials()) return;
    const card = this.#tickets.get(id);
    const createdAt = card?.updatedAt ?? this.#now();
    const collapseId = notificationCollapseId("hub", "activity." + id);
    for (const device of this.store.listDevices()) {
      if (this.isDeviceActivelyForeground(device.deviceId) || this.#companionHandlesAlert(device)) continue;
      const activity = device.liveActivities[id];
      if (!activity && !(attentionTransition && device.supportsLiveActivities !== false && device.pushToStartToken &&
          !device.mutedCategories?.includes("ticket_attention"))) continue;
      const binding: Binding = activity ? { kind: "activity", ticketId: id, token: activity.pushToken,
        generation: activity.tokenGeneration, environment: activity.environment }
        : { ...deviceBinding(device), kind: "start", token: device.pushToStartToken! };
      const event = !activity ? "start" : card && !terminal(card) ? "update" : "end";
      void this.#queueSend(device, binding, collapseId, createdAt, {
        permitted: () => {
          const current = this.store.getDevice(device.deviceId);
          if (!current || this.isDeviceActivelyForeground(device.deviceId) || this.#companionHandlesAlert(current)) return false;
          if (event !== "start") return true;
          return needsAttention(this.#tickets.get(id)) && current.supportsLiveActivities !== false &&
            !current.liveActivities[id] && !current.mutedCategories?.includes("ticket_attention");
        },
        build: (current, credentials) => this.#activityPayload(event, id, card, current, privateAtPublication ? "none" : credentials.contentPreview),
        end: event === "end",
      });
    }
  }

  #activityPayload(event: "start" | "update" | "end", id: string, card: TicketCardView | undefined,
    device: StoredApnsDevice, preview: ApnsContentPreviewMode): ApnsPayload {
    const summary = card && ticketSummary(card);
    const privateText = this.#ticketIsPrivate(id) || mentionsHealth(card?.title, summary);
    const mode = privateText ? "none" : preview;
    const attention = needsAttention(card);
    const notice = localized(device, mode === "none" ? genericNotice : attention ? notices.ticket_attention : ["A task has an update.", "任务有新进展。"]);
    const state = {
      status: this.#safeText(localized(device, statusText[card?.status ?? "closed"])),
      summary: this.#safeText(mode === "full" && summary ? summary : notice), needsAttention: attention,
    };
    const timestamp = Math.floor(this.#now() / 1000);
    const common = { timestamp, "content-state": state };
    if (event === "end") return { aps: { ...common, event, "dismissal-date": timestamp + 300 } };
    if (event === "update") return { aps: { ...common, event, "stale-date": timestamp + 720 } };
    const title = this.#safeText(mode === "none" ? "Kulo" : card?.title ?? "Kulo");
    return { aps: { ...common, event, "stale-date": timestamp + 720, "attributes-type": "KuloTaskActivityAttributes",
      attributes: { ticketId: id, hubId: this.#ports.hubId, title },
      alert: { title, body: this.#safeText(notice), sound: "default" },
    } };
  }

  #hintOtherDevices(sourceId: string): void {
    const sharesOwner = this.#ports.sharesBadgeOwner;
    if (!sharesOwner || !this.#canDispatch() || !this.store.getCredentials()) return;
    const now = this.#now();
    for (const device of this.store.listDevices()) {
      const permitted = () => this.#ports.devices.isMobilePrincipal(sourceId) && sharesOwner(sourceId, device.deviceId) &&
        !this.isDeviceActivelyForeground(device.deviceId);
      if (device.deviceId === sourceId || !permitted() ||
          !this.store.getDeviceState(device.deviceId).pendingBadgeCount || now - (this.#hintTimes.get(device.deviceId) ?? -Infinity) < 60_000) continue;
      this.#hintTimes.set(device.deviceId, now);
      void this.#queueSend(device, deviceBinding(device), notificationCollapseId("hub", "badge-sync"), now, {
        permitted,
        build: () => ({ aps: { "content-available": 1 }, kulo: { v: 1, hubId: this.#ports.hubId, kind: "sync_hint", badge: 0, createdAt: now } }),
      });
    }
  }

  onTopicsRead(sourceDeviceId: string, advancedTopicIds: readonly string[]): void {
    if (this.#closed || !advancedTopicIds.length) return;
    if (this.#loading) {
      void this.ready.then(() => this.onTopicsRead(sourceDeviceId, advancedTopicIds), () => { /* Load failures are reported by #load. */ });
      return;
    }
    if (!this.#canDispatch() || !this.store.getCredentials()) return;
    const now = this.#now();
    for (const device of this.store.listDevices()) void this.#sendReadHints(sourceDeviceId, device, advancedTopicIds, now);
  }

  async #sendReadHints(sourceId: string, device: StoredApnsDevice, topicIds: readonly string[], now: number): Promise<void> {
    const permitted = () => this.#ports.devices.mobilePresence?.sharesCompanionGroup(sourceId, device.deviceId) === true;
    const binding = deviceBinding(device);
    // A full cursor snapshot can exceed the pending queue. Leave capacity for user-visible alerts.
    for (const clearedTopicId of topicIds) {
      if (!permitted()) return;
      const result = await this.#queueSend(device, binding, notificationCollapseId("hub", "topic-read." + clearedTopicId), now, {
        permitted,
        build: () => ({ aps: { "content-available": 1 }, kulo: {
          v: 1, hubId: this.#ports.hubId, kind: "sync_hint", clearedTopicId, createdAt: now,
        } }),
      });
      if (result.reason === "DeviceNotReady" || result.reason === "DispatchSuppressed") return;
    }
  }

  async sendTestPush(input: ApnsTestPushRequest): Promise<ApnsTestPushResponse> {
    await this.ready;
    if (!this.store.getCredentials()) throw new DeviceConnectionError("APNs is not configured.", 409, "apns_not_configured");
    const devices = this.store.listDevices().filter(device => !input.deviceId || device.deviceId === input.deviceId);
    const id = "test." + randomUUID();
    const alert: Alert = { id, category: "assistant_alert", collapseId: notificationCollapseId("hub", id), createdAt: this.#now(),
      destination: { kind: "topic", hubId: this.#ports.hubId, topicId: "root" }, title: input.title, summary: input.body, test: true };
    const results = await Promise.all(devices.map(async device => {
      const result = await this.#alert(device, alert);
      return { deviceId: device.deviceId, deviceName: this.#ports.devices.chatMessageSource?.(device.deviceId)?.name ?? device.deviceId,
        environment: result.environment ?? device.environment, ok: result.ok, status: result.status, apnsId: result.apnsId, reason: result.reason };
    }));
    return { results };
  }

  #queueSend(device: StoredApnsDevice, binding: Binding, collapseId: string, createdAt: number, job: {
    permitted(): boolean;
    build(current: StoredApnsDevice, credentials: Credentials): ApnsPayload | undefined;
    end?: boolean;
    expiration?: number;
  }): Promise<Attempt> {
    const id = device.deviceId;
    const credentials = this.store.getCredentials();
    if (!credentials || !this.#canDispatch() || !this.store.matchesBundle(device) ||
        (credentials.keyScope !== "both" && credentials.keyScope !== binding.environment)) {
      return Promise.resolve({ ok: false, reason: "DeviceNotReady" });
    }
    const current = () => {
      const currentDevice = this.store.getDevice(id);
      return this.#canDispatch() && this.store.credentialGeneration === credentials.generation &&
        this.#ports.devices.isMobilePrincipal(id) && !!currentDevice && this.store.matchesBundle(currentDevice) && matchesBinding(currentDevice, binding);
    };
    const shouldSend = () => current() && !!this.store.getCredentials() && job.permitted() && this.#now() - createdAt <= eventTtl;
    return this.#enqueue(id, collapseId, async () => {
      if (!shouldSend()) return suppressed;
      const payload = job.build(this.store.getDevice(id)!, credentials);
      if (!payload) return suppressed;
      const request: ApnsSendRequest = { token: binding.token, bundleId: device.bundleId, environment: binding.environment, payload: fitApnsPayload(payload),
        collapseId, createdAt, expiration: job.expiration, shouldSend };
      let result = await this.#sender.send(credentials, request);
      let environment = binding.environment;
      if (result.status === 400 && result.reason === "BadDeviceToken" && credentials.keyScope === "both") {
        if (!shouldSend()) return suppressed;
        environment = binding.environment === "sandbox" ? "production" : "sandbox";
        result = await this.#sender.send(credentials, { ...request, environment });
      }
      if (current() && result.reason !== "DispatchSuppressed") this.#record(id, binding, result, job.end === true, environment);
      return { ...result, environment };
    });
  }

  #record(id: string, binding: Binding, result: ApnsSendResult, end: boolean, environment: ApnsEnvironment): void {
    const reason = result.reason;
    const bad = result.status === 400 && reason === "BadDeviceToken";
    const key = id + "\0" + binding.kind + "\0" + (binding.ticketId ?? "");
    let errors = 0;
    if (binding.kind === "device") {
      errors = bad ? this.store.getDeviceState(id).consecutiveBadTokenErrors + 1 : 0;
    } else {
      const previous = this.#badActivityTokens.get(key);
      errors = bad ? 1 + (previous?.generation === binding.generation ? previous.count : 0) : 0;
      if (errors === 1) {
        this.#badActivityTokens.set(key, { generation: binding.generation, count: errors });
        if (this.#badActivityTokens.size > 512) this.#badActivityTokens.delete(this.#badActivityTokens.keys().next().value!);
      } else this.#badActivityTokens.delete(key);
    }
    if (result.ok && environment !== binding.environment) {
      if (binding.kind === "activity") {
        if (!end) this.store.updateLiveActivityEnvironmentIfMatches(id, binding.ticketId!, binding.token, binding.generation, environment);
      } else this.store.updateDeviceEnvironmentIfMatches(id, binding.kind, binding.token, binding.generation, environment);
    }
    this.store.updateDeviceState(id, {
      ...(binding.kind === "device" ? { consecutiveBadTokenErrors: errors } : {}),
      ...(result.ok ? { lastSuccessAt: this.#now(), lastErrorAt: undefined, lastErrorCode: undefined }
        : { lastErrorAt: this.#now(), lastErrorCode: reason ?? "ApnsDeliveryFailed" }),
    });
    if (result.status === 403 && (reason === "InvalidProviderToken" || reason === "MissingProviderToken")) this.store.setLastConfigError(reason);
    if (result.ok && this.store.getCredentials()) this.store.setLastConfigError();
    const unregistered = result.status === 410 && reason === "Unregistered";
    if (unregistered && result.timestamp !== undefined) {
      const device = this.store.getDevice(id);
      const registration = binding.kind === "activity" ? device?.liveActivities[binding.ticketId!] : device;
      if (!registration || result.timestamp < registration.updatedAt) return;
    }
    if (unregistered || errors >= 2 || (binding.kind === "activity" && end && result.ok)) {
      if (binding.kind === "activity") this.store.removeLiveActivityIfMatches(id, binding.ticketId!, binding.token, binding.generation);
      else if (binding.kind === "start") this.store.removePushToStartIfMatches(id, binding.token, binding.generation);
      else this.store.removeIfMatches(id, binding.token, binding.generation);
    }
  }

  #enqueue(id: string, collapseId: string, run: Queued["run"]): Promise<Attempt> {
    const queue = this.#queues.get(id) ?? { active: new Set<string>(), pending: [] };
    this.#queues.set(id, queue);
    return new Promise(resolve => {
      const item = { collapseId, run, settle: resolve };
      const index = queue.pending.findIndex(entry => entry.collapseId === collapseId);
      if (index >= 0) {
        queue.pending[index]!.settle({ ok: false, reason: "Superseded" });
        queue.pending[index] = item;
      } else {
        if (queue.pending.length >= 64) queue.pending.shift()!.settle({ ok: false, reason: "QueueFull" });
        queue.pending.push(item);
      }
      this.#pump(id, queue);
    });
  }

  #pump(id: string, queue: Queue): void {
    while (queue.active.size < 2) {
      const next = queue.pending.findIndex(job => !queue.active.has(job.collapseId));
      if (next < 0) break;
      const job = queue.pending.splice(next, 1)[0]!;
      queue.active.add(job.collapseId);
      void job.run().then(job.settle, () => {
        // Neither store exceptions nor Zod input details may include raw notification content in logs.
        console.warn("APNs dispatch failed while preparing or recording a delivery.");
        job.settle({ ok: false, reason: "ApnsDispatchFailed" });
      }).finally(() => {
        queue.active.delete(job.collapseId);
        this.#pump(id, queue);
      });
    }
    if (!queue.active.size && !queue.pending.length && this.#queues.get(id) === queue) this.#queues.delete(id);
  }

  #discardQueue(id: string): void {
    const queue = this.#queues.get(id);
    if (!queue) return;
    for (const job of queue.pending.splice(0)) job.settle(suppressed);
    this.#queues.delete(id);
  }
}

export function createApnsRuntime(ports: ApnsRuntimeOptions): ApnsPushRuntime { return new ApnsPushRuntime(ports); }
