import type {
  ApnsPushRuntime, ApnsRuntimeOptions, NativeDispatchSummary, PushAlertInput,
} from "./apns-runtime.js";
import type { PushChannelAlert, PushChannelsRuntime } from "./push-channels-runtime.js";
import type { PushPrivacyTracker } from "./push-privacy.js";

const eventTtlMs = 5 * 60_000;
type PushListener = Parameters<NonNullable<ApnsRuntimeOptions["subscribe"]>>[0];

export interface PushConfigUpdate {
  updatedAt: number;
  pushRelayEnabled: boolean;
  directReady: boolean;
}

export interface PushCoordinatorOptions {
  apnsRuntime: ApnsPushRuntime;
  channelsRuntime: PushChannelsRuntime;
  privacyTracker: PushPrivacyTracker;
  subscribe(listener: PushListener): () => void;
  isHandoverBarrierActive(): boolean;
  broadcastPushConfigUpdated(update: PushConfigUpdate): void;
  now?: () => number;
  fallbackSoftTimeoutMs?: number;
}

function suppressed(reason: NativeDispatchSummary["reason"]): NativeDispatchSummary {
  return { status: "suppressed", reason, attemptedCount: 0, deliveredCount: 0, unknownCount: 0, failedCount: 0 };
}

function reportDispatchError(): void {
  // A rejected storage or transport operation may contain credentials or the original alert.
  console.warn("Push dispatch could not complete.");
}

export class PushCoordinator {
  readonly #options: PushCoordinatorOptions;
  readonly #now: () => number;
  readonly #unsubscribe: () => void;
  readonly #recent = new Map<string, number>();
  readonly #pendingByCollapse = new Map<string, PushAlertInput>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: PushCoordinatorOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    const { apnsRuntime, privacyTracker } = options;
    const publish = (alert: PushAlertInput) => {
      void this.dispatchAlert(alert).catch(reportDispatchError);
    };
    this.#unsubscribe = options.subscribe({
      onNotification: event => apnsRuntime.handleNotification(event, publish),
      onTicketDelta: delta => {
        for (const ticket of delta.upsert) privacyTracker.observeTicket(ticket);
        // Capture transitions once in the native runtime, which also owns Live Activities.
        apnsRuntime.handleTicketDelta(delta, publish);
        for (const { id } of delta.upsert) {
          if (!privacyTracker.isTicketPrivate(id) && apnsRuntime.hasPrivateTicketProvenance(id)) privacyTracker.markTicketPrivate(id);
        }
      },
      onTopics: topics => {
        const namedTopics = topics.filter(topic => topic.id !== "root");
        privacyTracker.observeTopics(namedTopics);
        apnsRuntime.handleTopics(topics, publish);
        for (const { id } of namedTopics) {
          if (!privacyTracker.isTopicPrivate(id) && apnsRuntime.isTopicPrivate(id)) privacyTracker.markTopicPrivate(id);
        }
      },
      onTopicView: (id, messages, live) => {
        if (id !== "root") privacyTracker.observeTopicView(id, messages, live);
        const privateTurn = apnsRuntime.handleTopicView(id, messages, live);
        if (privateTurn && id !== "root" && !privacyTracker.isTopicPrivate(id)) privacyTracker.markTopicPrivate(id);
      },
    });
  }

  notifyPushConfigUpdated(): void {
    if (this.#closed) return;
    const { store } = this.#options.apnsRuntime;
    this.#options.broadcastPushConfigUpdated({
      updatedAt: this.#now(), pushRelayEnabled: store.relayStore.enabled, directReady: !!store.getCredentials(),
    });
  }

  #reserve(alert: PushAlertInput, now: number): boolean {
    // Entries are inserted in expiry order. Reserve both aliases even when one is a duplicate.
    for (const [key, until] of this.#recent) {
      if (until > now) break;
      this.#recent.delete(key);
    }
    const keys = alert.dedupeKey ? [alert.eventId, alert.dedupeKey] : [alert.eventId];
    const duplicate = keys.some(key => this.#recent.has(key));
    for (const key of keys) if (!this.#recent.has(key)) this.#recent.set(key, now + eventTtlMs);
    return !duplicate;
  }

  #active(alert: PushAlertInput): boolean {
    return !this.#closed && !this.#options.isHandoverBarrierActive() && this.#now() - alert.createdAt <= eventTtlMs;
  }

  #capturePrivacy(alert: PushAlertInput): PushChannelAlert {
    const { privacyTracker } = this.#options;
    const dst = alert.destination;
    const destinationPrivate = dst.kind === "task" ? privacyTracker.isTicketPrivate(dst.ticketId) : privacyTracker.isTopicPrivate(dst.topicId);
    const privateContent = alert.explicitPrivateContext || privacyTracker.mentionsHealth(alert.title, alert.subtitle, alert.summary);
    const privateContext = !!(alert.privateContext || privateContent || destinationPrivate);
    if (dst.kind === "task" && privateContent && !destinationPrivate) privacyTracker.markTicketPrivate(dst.ticketId);
    return { ...alert, privateContext };
  }

  async dispatchAlert(alert: PushAlertInput): Promise<NativeDispatchSummary> {
    if (this.#closed || this.#options.isHandoverBarrierActive()) return suppressed("handover");
    const now = this.#now();
    if (now - alert.createdAt > eventTtlMs) return suppressed("expired");
    if (!this.#reserve(alert, now)) return suppressed("duplicate");
    const { apnsRuntime, channelsRuntime } = this.#options;
    const foreground = apnsRuntime.isAnyMobileForeground();
    if (foreground && !alert.breakthrough) return suppressed("foreground");

    const channelAlert = this.#capturePrivacy(alert);
    const sendChannels = (mode: "always_offline" | "fallback_when_no_apns") =>
      channelsRuntime.dispatchAlert(channelAlert, { triggerModes: [mode] }).catch(reportDispatchError);
    const parallel = !foreground && !alert.test ? sendChannels("always_offline") : undefined;
    let fallback: ReturnType<typeof sendChannels> | undefined;
    let nativeSettled = false;
    let fallbackVetoed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#pendingByCollapse.set(alert.collapseId, alert);

    const clearTimer = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      this.#timers.delete(timer);
      timer = undefined;
    };
    const sendFallback = (checkRead: boolean) => {
      if (fallback || fallbackVetoed || alert.test || !this.#active(alert) ||
          this.#pendingByCollapse.get(alert.collapseId) !== alert || apnsRuntime.isAnyMobileForeground()) return;
      if (checkRead && !apnsRuntime.hasUnreadEligibleDevice(alert)) return;
      // Reserve before another event-loop turn. The channel runtime also reserves each (event, channel).
      fallback = sendChannels("fallback_when_no_apns");
    };
    const progress = (result: NativeDispatchSummary) => {
      if (result.deliveredCount || result.unknownCount || result.status === "suppressed") {
        fallbackVetoed = true;
        clearTimer();
      }
    };
    // The two transports start independently, including during channel store initialization.
    // Known receipts veto the deadline even when another device is still retrying.
    if (!alert.test) void channelsRuntime.ready.then(() => {
      if (nativeSettled || fallbackVetoed || !this.#active(alert)) return;
      const applicable = channelsRuntime.store.listViews().some(channel => channel.enabled &&
        channel.triggerMode === "fallback_when_no_apns" && (channel.categories === null || channel.categories.includes(alert.category)));
      if (!applicable) return;
      const due = now + (this.#options.fallbackSoftTimeoutMs ?? 12_000);
      timer = setTimeout(() => {
        clearTimer();
        sendFallback(true);
      }, Math.max(0, due - this.#now()));
      timer.unref?.();
      this.#timers.add(timer);
    }).catch(reportDispatchError);

    let summary: NativeDispatchSummary;
    try {
      summary = await apnsRuntime.dispatchAlert(alert, progress);
      if (summary.status === "no_ready_device") sendFallback(false);
      else if (summary.status === "all_failed") sendFallback(true);
    } finally {
      nativeSettled = true;
      clearTimer();
      if (this.#pendingByCollapse.get(alert.collapseId) === alert) this.#pendingByCollapse.delete(alert.collapseId);
    }
    await Promise.all([parallel, fallback]);
    return summary;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#recent.clear();
    this.#pendingByCollapse.clear();
  }
}
