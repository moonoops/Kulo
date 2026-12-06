import type { IncomingMessage, Server } from "node:http";
import type { PushChannelCreateRequest, PushChannelUpdateRequest } from "@kulo/protocol";
import { ApnsPushRuntime, type ApnsRuntimeOptions, type NativeDispatchSummary, type PushAlertInput } from "./apns-runtime.js";
import { ApnsRelayStore, type ApnsRelayStoreOptions } from "./apns-store.js";
import { CloudP2pCoordinator, type CloudP2pCoordinatorOptions } from "./cloud-p2p-coordinator.js";
import { DeviceConnectionError } from "./device-helpers.js";
import { assertDesktopOrHostOwner, handleApnsRoutes } from "./http/apns-routes.js";
import { handleCloudP2pRoutes } from "./http/cloud-p2p-routes.js";
import { handlePushChannelRoutes, type PushChannelRouteContext } from "./http/push-channels-routes.js";
import { PushChannelsRuntime, type PushChannelAlert } from "./push-channels-runtime.js";
import { PushChannelStoreError, PushChannelsStore, type PushChannelsStoreOptions } from "./push-channels-store.js";
import { createPushOutboundRequester, validatePushOutboundTarget, type PushOutboundGuardOptions } from "./push-outbound-guard.js";
import { PushPrivacyTracker } from "./push-privacy.js";
import { RecentDedupeCache } from "./push-vault-store.js";

const EVENT_TTL_MS = 5 * 60_000;
type PushListener = Parameters<NonNullable<ApnsRuntimeOptions["subscribe"]>>[0];
type Listener = number | Pick<Server, "address"> | (() => number | undefined) | undefined;
type TargetEdit = Extract<PushChannelUpdateRequest, { type: string }>;

export interface PushConfigUpdate { updatedAt: number; pushRelayEnabled: boolean; directReady: boolean }
export interface PushCoordinatorOptions {
  apnsRuntime: ApnsPushRuntime; channelsRuntime: PushChannelsRuntime; privacyTracker: PushPrivacyTracker;
  subscribe(listener: PushListener): () => void;
  isHandoverBarrierActive(): boolean;
  broadcastPushConfigUpdated(update: PushConfigUpdate): void;
  now?: () => number; fallbackSoftTimeoutMs?: number;
}
interface PushWiringOptions extends Pick<ApnsRuntimeOptions,
  "stateDir" | "hubId" | "devices" | "getCurrentTicketBoard" | "listTopics" | "getSettings" | "isHandoverBarrierActive"> {
  connectionManager: ApnsRuntimeOptions["connectionManager"] & ApnsRelayStoreOptions["connectionManager"];
  subscribe: PushCoordinatorOptions["subscribe"];
  broadcastPushConfigUpdated: PushCoordinatorOptions["broadcastPushConfigUpdated"];
  broadcastCloudP2pUpdated?: CloudP2pCoordinatorOptions["broadcastCloudP2pUpdated"];
  mobileConnector?: CloudP2pCoordinatorOptions["mobileConnector"];
  ensureMobileConnector?: CloudP2pCoordinatorOptions["ensureMobileConnector"];
  getClusterEpoch?: CloudP2pCoordinatorOptions["getClusterEpoch"];
  requireMobileConnector(req: IncomingMessage): void;
  getInternalListeners(): readonly Listener[];
  getHubName(): string;
  onPersist(info?: { vaultChanged?: boolean }): void;
}

const suppressed = (reason: NativeDispatchSummary["reason"]): NativeDispatchSummary =>
  ({ status: "suppressed", reason, attemptedCount: 0, deliveredCount: 0, unknownCount: 0, failedCount: 0 });
const reportDispatchError = () => { console.warn("Push dispatch could not complete."); };

export class PushCoordinator {
  readonly #opts: PushCoordinatorOptions;
  readonly #now: () => number;
  readonly #unsubscribe: () => void;
  readonly #recent = new RecentDedupeCache(EVENT_TTL_MS);
  readonly #pendingByCollapse = new Map<string, PushAlertInput>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: PushCoordinatorOptions) {
    this.#opts = options; this.#now = options.now ?? Date.now;
    const { apnsRuntime, privacyTracker } = options;
    const publish = (alert: PushAlertInput) => { void this.dispatchAlert(alert).catch(reportDispatchError); };
    this.#unsubscribe = options.subscribe({
      onNotification: (event) => apnsRuntime.handleNotification(event, publish),
      onTicketDelta: (delta) => {
        for (const t of delta.upsert) privacyTracker.observeTicket(t);
        apnsRuntime.handleTicketDelta(delta, publish);
        for (const { id } of delta.upsert) {
          if (!privacyTracker.isTicketPrivate(id) && apnsRuntime.hasPrivateTicketProvenance(id)) privacyTracker.markTicketPrivate(id);
        }
      },
      onTopics: (topics) => {
        const named = topics.filter((t) => t.id !== "root");
        privacyTracker.observeTopics(named);
        apnsRuntime.handleTopics(topics, publish);
        for (const { id } of named) {
          if (!privacyTracker.isTopicPrivate(id) && apnsRuntime.isTopicPrivate(id)) privacyTracker.markTopicPrivate(id);
        }
      },
      onTopicView: (id, messages, live) => {
        if (id !== "root") privacyTracker.observeTopicView(id, messages, live);
        if (apnsRuntime.handleTopicView(id, messages, live) && id !== "root" && !privacyTracker.isTopicPrivate(id)) {
          privacyTracker.markTopicPrivate(id);
        }
      },
    });
  }

  notifyPushConfigUpdated(): void {
    if (this.#closed) return;
    this.#opts.broadcastPushConfigUpdated({
      updatedAt: this.#now(), pushRelayEnabled: this.#opts.apnsRuntime.store.relayStore.enabled, directReady: false,
    });
  }

  #active(alert: PushAlertInput): boolean {
    return !this.#closed && !this.#opts.isHandoverBarrierActive() && this.#now() - alert.createdAt <= EVENT_TTL_MS;
  }

  #capturePrivacy(alert: PushAlertInput): PushChannelAlert {
    const { privacyTracker } = this.#opts, dst = alert.destination;
    const dstPriv = dst.kind === "task" ? privacyTracker.isTicketPrivate(dst.ticketId) : privacyTracker.isTopicPrivate(dst.topicId);
    const contentPriv = alert.explicitPrivateContext || privacyTracker.mentionsHealth(alert.title, alert.subtitle, alert.summary);
    if (dst.kind === "task" && contentPriv && !dstPriv) privacyTracker.markTicketPrivate(dst.ticketId);
    return { ...alert, privateContext: Boolean(alert.privateContext || contentPriv || dstPriv) };
  }

  async dispatchAlert(alert: PushAlertInput): Promise<NativeDispatchSummary> {
    if (this.#closed || this.#opts.isHandoverBarrierActive()) return suppressed("handover");
    const now = this.#now();
    if (now - alert.createdAt > EVENT_TTL_MS) return suppressed("expired");
    this.#recent.pruneExpired(now);
    const keys = alert.dedupeKey ? [alert.eventId, alert.dedupeKey] : [alert.eventId];
    const duplicate = this.#recent.hasAny(keys, now);
    this.#recent.record(keys, now, true);
    if (duplicate) return suppressed("duplicate");

    const { apnsRuntime, channelsRuntime } = this.#opts;
    const foreground = apnsRuntime.isAnyMobileForeground();
    if (foreground && !alert.breakthrough) return suppressed("foreground");

    const channelAlert = this.#capturePrivacy(alert);
    const sendCh = (mode: "always_offline" | "fallback_when_no_apns") =>
      channelsRuntime.dispatchAlert(channelAlert, { triggerModes: [mode] }).catch(reportDispatchError);
    const parallel = !foreground && !alert.test ? sendCh("always_offline") : undefined;
    let fallback: ReturnType<typeof sendCh> | undefined, nativeSettled = false, vetoed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#pendingByCollapse.set(alert.collapseId, alert);

    const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); this.#timers.delete(timer); timer = undefined; } };
    const sendFallback = (checkRead: boolean) => {
      if (fallback || vetoed || alert.test || !this.#active(alert) ||
          this.#pendingByCollapse.get(alert.collapseId) !== alert || apnsRuntime.isAnyMobileForeground()) return;
      if (checkRead && !apnsRuntime.hasUnreadEligibleDevice(alert)) return;
      fallback = sendCh("fallback_when_no_apns");
    };
    const progress = (r: NativeDispatchSummary) => {
      if (r.deliveredCount || r.unknownCount || r.status === "suppressed") { vetoed = true; clearTimer(); }
    };
    if (!alert.test) void channelsRuntime.ready.then(() => {
      if (nativeSettled || vetoed || !this.#active(alert)) return;
      const hasFallback = channelsRuntime.store.listViews().some((c) => c.enabled &&
        c.triggerMode === "fallback_when_no_apns" && (c.categories === null || c.categories.includes(alert.category)));
      if (!hasFallback) return;
      timer = setTimeout(() => { clearTimer(); sendFallback(true); }, Math.max(0, now + (this.#opts.fallbackSoftTimeoutMs ?? 12_000) - this.#now()));
      timer.unref?.(); this.#timers.add(timer);
    }).catch(reportDispatchError);

    let summary: NativeDispatchSummary;
    try {
      summary = await apnsRuntime.dispatchAlert(alert, progress);
      if (summary.status === "no_ready_device") sendFallback(false);
      else if (summary.status === "all_failed") sendFallback(true);
    } finally {
      nativeSettled = true; clearTimer();
      if (this.#pendingByCollapse.get(alert.collapseId) === alert) this.#pendingByCollapse.delete(alert.collapseId);
    }
    await Promise.all([parallel, fallback]);
    return summary;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true; this.#unsubscribe();
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear(); this.#recent.clear(); this.#pendingByCollapse.clear();
  }
}

function listenerPorts(listeners: readonly Listener[]): Set<number> {
  const ports = new Set<number>();
  for (const entry of listeners) {
    let listener: number | Pick<Server, "address"> | undefined;
    if (typeof entry === "function") {
      try { listener = entry(); }
      catch (err) {
        if (err instanceof DeviceConnectionError && err.code === "connector_listener_state_invalid") continue;
        throw err;
      }
    } else listener = entry;
    if (typeof listener === "number") ports.add(listener);
    else { const addr = listener?.address(); if (addr && typeof addr === "object") ports.add(addr.port); }
  }
  return ports;
}

function changedOutboundUrl(edit: TargetEdit, savedOrigin?: string): string | undefined {
  if (edit.type === "webhook") return edit.url;
  const origin = edit.serverOrigin ?? savedOrigin;
  if (edit.type === "bark") return origin && (edit.serverOrigin || edit.deviceKey) ? new URL("/push", origin).href : undefined;
  return edit.serverOrigin || edit.topic ? origin : undefined;
}

class GuardedPushChannelsStore extends PushChannelsStore {
  constructor(options: PushChannelsStoreOptions, private readonly guard: PushOutboundGuardOptions) { super(options); }
  async #check(url: string | undefined): Promise<void> {
    if (url === undefined) return;
    const target = await validatePushOutboundTarget(url, this.guard);
    if (!target.ok) {
      throw new PushChannelStoreError(400, target.code === "outbound_blocked" ? target.code : "invalid_target", "推送目标无法通过出站地址校验。");
    }
  }
  override async createChannel(input: PushChannelCreateRequest) { await this.#check(changedOutboundUrl(input)); return super.createChannel(input); }
  override async updateChannel(id: string, patch: PushChannelUpdateRequest) {
    if ("type" in patch) {
      await this.ready;
      const cur = this.getView(id);
      if (cur?.type === patch.type) await this.#check(changedOutboundUrl(patch, cur.endpointSummary));
    }
    return super.updateChannel(id, patch);
  }
}

export function createPushWiring(options: PushWiringOptions) {
  const { stateDir, connectionManager, onPersist, isHandoverBarrierActive, subscribe, broadcastPushConfigUpdated } = options;
  const shared = { stateDir, connectionManager, onPersist };
  const privacyTracker = new PushPrivacyTracker({ stateDir, onPersist: () => onPersist({ vaultChanged: false }) });
  const apnsRuntime = new ApnsPushRuntime({
    ...shared, relayStore: new ApnsRelayStore(shared), privacy: privacyTracker, hubId: options.hubId,
    devices: options.devices, getCurrentTicketBoard: options.getCurrentTicketBoard,
    listTopics: options.listTopics, getSettings: options.getSettings, isHandoverBarrierActive,
  });
  const outboundGuard = { getForbiddenSelfPorts: () => listenerPorts(options.getInternalListeners()) };
  const channelsRuntime = new PushChannelsRuntime({
    store: new GuardedPushChannelsStore(shared, outboundGuard), requester: createPushOutboundRequester(outboundGuard),
    privacy: privacyTracker, getGlobalContentPreview: () => apnsRuntime.store.getContentPreview(),
    getHubName: options.getHubName, redact: (t) => connectionManager.redact(t), isHandoverBarrierActive,
  });
  const coordinator = new PushCoordinator({ apnsRuntime, channelsRuntime, privacyTracker, subscribe, isHandoverBarrierActive, broadcastPushConfigUpdated });
  const cloudP2p = new CloudP2pCoordinator({
    ...shared, hubId: options.hubId, mobileConnector: options.mobileConnector, ensureMobileConnector: options.ensureMobileConnector,
    getClusterEpoch: options.getClusterEpoch, isHandoverBarrierActive, broadcastCloudP2pUpdated: options.broadcastCloudP2pUpdated,
  });
  const mobileTestRequests = new Map<string, number>();
  const apnsDeps = { runtime: apnsRuntime, requireMobileConnector: options.requireMobileConnector, mobileTestRequests, onConfigUpdated: () => coordinator.notifyPushConfigUpdated() };
  const cloudP2pDeps = { coordinator: cloudP2p, requireMobileConnector: options.requireMobileConnector };
  const channelDeps = { runtime: channelsRuntime, assertOwnerAccess: assertDesktopOrHostOwner, canManagePushCredentials: (ctx: PushChannelRouteContext) => ctx.authority.hasSecureOwnerTransport };

  return {
    apnsRuntime, channelsRuntime, coordinator, privacyTracker, cloudP2p,
    async handlePushRoutes(ctx: PushChannelRouteContext): Promise<boolean> {
      return await handleApnsRoutes(ctx, apnsDeps) || await handleCloudP2pRoutes(ctx, cloudP2pDeps) || handlePushChannelRoutes(ctx, channelDeps);
    },
    async reloadFromDisk(): Promise<void> {
      privacyTracker.reloadFromDisk();
      await Promise.all([apnsRuntime.reloadFromDisk(), channelsRuntime.reloadFromDisk(), cloudP2p.reloadFromDisk()]);
    },
    async onDeviceRemoved(id: string): Promise<void> {
      mobileTestRequests.delete(id);
      await Promise.all([apnsRuntime.onDeviceRemoved(id), cloudP2p.onDeviceRemoved(id)]);
    },
    close(): void {
      coordinator.close(); cloudP2p.close(); apnsRuntime.close(); channelsRuntime.close(); mobileTestRequests.clear();
    },
  };
}
