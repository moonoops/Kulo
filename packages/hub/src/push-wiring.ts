import type { IncomingMessage, Server } from "node:http";
import type { Harness } from "@earendil-works/pi-durable";
import type { PushChannelCreateRequest, PushChannelUpdateRequest } from "@kulo/protocol";
import { ApnsPushRuntime, type ApnsRuntimeOptions, type NativeDispatchSummary, type PushAlertInput } from "./apns-runtime.js";
import { ApnsRelayStore, type ApnsRelayStoreOptions } from "./apns-store.js";
import { CloudP2pCoordinator, type CloudP2pCoordinatorOptions } from "./cloud-p2p-coordinator.js";
import { DeviceConnectionError } from "./device-helpers.js";
import { assertDesktopOrHostOwner, handleApnsRoutes } from "./http/push-routes.js";
import { handleCloudP2pRoutes } from "./http/push-routes.js";
import { handlePushChannelRoutes, type PushChannelRouteContext } from "./http/push-routes.js";
import { PushChannelsRuntime, type PushChannelAlert } from "./push-channels-runtime.js";
import { PushChannelStoreError, PushChannelsStore, type PushChannelsStoreOptions } from "./push-channels-runtime.js";
import { createPushOutboundRequester, validatePushOutboundTarget, type PushOutboundGuardOptions } from "./push-outbound-guard.js";
import { PushPrivacyTracker } from "./push-privacy.js";
import { bindTicketPushAuthorization, type BindTicketPush } from "./push-ticket-authorization.js";
import { RecentDedupeCache } from "./push-vault-store.js";

const TTL = 5 * 60_000;
type Listener = number | Pick<Server, "address"> | (() => number | undefined) | undefined;
type TargetEdit = Extract<PushChannelUpdateRequest, { type: string }>;

export interface PushConfigUpdate { updatedAt: number; pushRelayEnabled: boolean; directReady: boolean }
export interface PushCoordinatorOptions {
  apnsRuntime: ApnsPushRuntime; channelsRuntime: PushChannelsRuntime; privacyTracker: PushPrivacyTracker;
  bindTicketPush?: BindTicketPush;
  subscribe: NonNullable<ApnsRuntimeOptions["subscribe"]>; isHandoverBarrierActive(): boolean;
  broadcastPushConfigUpdated(update: PushConfigUpdate): void; now?: () => number; fallbackSoftTimeoutMs?: number;
}
interface PushWiringOptions extends Pick<ApnsRuntimeOptions,
  "stateDir" | "hubId" | "devices" | "getCurrentTicketBoard" | "listTopics" | "getSettings" | "isHandoverBarrierActive"> {
  harness: Pick<Harness, "commit">;
  connectionManager: ApnsRuntimeOptions["connectionManager"] & ApnsRelayStoreOptions["connectionManager"];
  subscribe: PushCoordinatorOptions["subscribe"]; broadcastPushConfigUpdated: PushCoordinatorOptions["broadcastPushConfigUpdated"];
  broadcastCloudP2pUpdated?: CloudP2pCoordinatorOptions["broadcastCloudP2pUpdated"];
  mobileConnector?: CloudP2pCoordinatorOptions["mobileConnector"]; ensureMobileConnector?: CloudP2pCoordinatorOptions["ensureMobileConnector"];
  getClusterEpoch?: CloudP2pCoordinatorOptions["getClusterEpoch"]; requireMobileConnector(req: IncomingMessage): void;
  getInternalListeners(): readonly Listener[]; getHubName(): string; onPersist(info?: { vaultChanged?: boolean }): void;
}

const suppressed = (reason: NativeDispatchSummary["reason"]): NativeDispatchSummary =>
  ({ status: "suppressed", reason, attemptedCount: 0, deliveredCount: 0, unknownCount: 0, failedCount: 0 });
const logErr = () => { console.warn("Push dispatch could not complete."); };

export class PushCoordinator {
  readonly #opts: PushCoordinatorOptions;
  readonly #now: () => number;
  readonly #unsub: () => void;
  readonly #recent = new RecentDedupeCache(TTL);
  readonly #pending = new Map<string, PushAlertInput>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: PushCoordinatorOptions) {
    this.#opts = options; this.#now = options.now ?? Date.now;
    const { apnsRuntime: apns, privacyTracker: priv } = options;
    const pub = (a: PushAlertInput) => { void this.dispatchAlert(a).catch(logErr); };
    this.#unsub = options.subscribe({
      onNotification: (e) => apns.handleNotification(e, pub),
      onTicketDelta: (d) => {
        for (const t of d.upsert) priv.observeTicket(t);
        apns.handleTicketDelta(d, pub, options.bindTicketPush);
        for (const { id } of d.upsert) if (!priv.isTicketPrivate(id) && apns.hasPrivateTicketProvenance(id)) priv.markTicketPrivate(id);
      },
      onTopics: (topics) => {
        const named = topics.filter((t) => t.id !== "root");
        priv.observeTopics(named); apns.handleTopics(topics, pub);
        for (const { id } of named) if (!priv.isTopicPrivate(id) && apns.isTopicPrivate(id)) priv.markTopicPrivate(id);
      },
      onTopicView: (id, msgs, live) => {
        if (id !== "root") priv.observeTopicView(id, msgs, live);
        if (apns.handleTopicView(id, msgs, live) && id !== "root" && !priv.isTopicPrivate(id)) priv.markTopicPrivate(id);
      },
    });
  }

  notifyPushConfigUpdated() {
    if (!this.#closed) this.#opts.broadcastPushConfigUpdated({ updatedAt: this.#now(), pushRelayEnabled: this.#opts.apnsRuntime.store.relayStore.enabled, directReady: false });
  }

  #active(a: PushAlertInput) { return !this.#closed && !this.#opts.isHandoverBarrierActive() && this.#now() - a.createdAt <= TTL; }

  #capturePrivacy(a: PushAlertInput): PushChannelAlert {
    const p = this.#opts.privacyTracker, dst = a.destination;
    const dstPriv = dst.kind === "task" ? p.isTicketPrivate(dst.ticketId) : p.isTopicPrivate(dst.topicId);
    const contentPriv = a.explicitPrivateContext || p.mentionsHealth(a.title, a.subtitle, a.summary);
    if (dst.kind === "task" && contentPriv && !dstPriv) p.markTicketPrivate(dst.ticketId);
    return { ...a, privateContext: Boolean(a.privateContext || contentPriv || dstPriv) };
  }

  async dispatchAlert(a: PushAlertInput): Promise<NativeDispatchSummary> {
    if (a.authorize && !await a.authorize()) return suppressed("superseded");
    if (this.#closed || this.#opts.isHandoverBarrierActive()) return suppressed("handover");
    const now = this.#now();
    if (now - a.createdAt > TTL) return suppressed("expired");
    this.#recent.pruneExpired(now);
    const keys = a.dedupeKey ? [a.eventId, a.dedupeKey] : [a.eventId], dup = this.#recent.hasAny(keys, now);
    this.#recent.record(keys, now, true);
    if (dup) return suppressed("duplicate");
    const { apnsRuntime: apns, channelsRuntime: ch } = this.#opts, fg = apns.isAnyMobileForeground();
    if (fg && !a.breakthrough) return suppressed("foreground");
    const chAlert = this.#capturePrivacy(a);
    const sendCh = (m: "always_offline" | "fallback_when_no_apns") => ch.dispatchAlert(chAlert, { triggerModes: [m] }).catch(logErr);
    const parallel = !fg && !a.test ? sendCh("always_offline") : undefined;
    let fallback: ReturnType<typeof sendCh> | undefined, settled = false, vetoed = false, timer: ReturnType<typeof setTimeout> | undefined;
    this.#pending.set(a.collapseId, a);
    const clearT = () => { if (timer !== undefined) { clearTimeout(timer); this.#timers.delete(timer); timer = undefined; } };
    const sendFb = (checkRead: boolean) => {
      if (fallback || vetoed || a.test || !this.#active(a) || this.#pending.get(a.collapseId) !== a || apns.isAnyMobileForeground()) return;
      if (checkRead && !apns.hasUnreadEligibleDevice(a)) return;
      fallback = sendCh("fallback_when_no_apns");
    };
    if (!a.test) void ch.ready.then(() => {
      if (settled || vetoed || !this.#active(a) || !ch.store.listViews().some((c) => c.enabled && c.triggerMode === "fallback_when_no_apns" && (c.categories === null || c.categories.includes(a.category)))) return;
      timer = setTimeout(() => { clearT(); sendFb(true); }, Math.max(0, now + (this.#opts.fallbackSoftTimeoutMs ?? 12_000) - this.#now()));
      timer.unref?.(); this.#timers.add(timer);
    }).catch(logErr);
    let summary: NativeDispatchSummary;
    try {
      summary = await apns.dispatchAlert(a, (r) => { if (r.deliveredCount || r.unknownCount || r.status === "suppressed") { vetoed = true; clearT(); } });
      if (summary.status === "no_ready_device") sendFb(false); else if (summary.status === "all_failed") sendFb(true);
    } finally { settled = true; clearT(); if (this.#pending.get(a.collapseId) === a) this.#pending.delete(a.collapseId); }
    await Promise.all([parallel, fallback]);
    return summary;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true; this.#unsub();
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear(); this.#recent.clear(); this.#pending.clear();
  }
}

function listenerPorts(listeners: readonly Listener[]) {
  const ports = new Set<number>();
  for (const entry of listeners) {
    let l: number | Pick<Server, "address"> | undefined;
    if (typeof entry === "function") {
      try { l = entry(); } catch (e) { if (e instanceof DeviceConnectionError && e.code === "connector_listener_state_invalid") continue; throw e; }
    } else l = entry;
    if (typeof l === "number") ports.add(l); else { const a = l?.address(); if (a && typeof a === "object") ports.add(a.port); }
  }
  return ports;
}

const changedUrl = (e: TargetEdit, saved?: string) => e.type === "webhook" ? e.url
  : e.type === "bark" ? ((e.serverOrigin ?? saved) && (e.serverOrigin || e.deviceKey) ? new URL("/push", e.serverOrigin ?? saved).href : undefined)
    : (e.serverOrigin || e.topic ? (e.serverOrigin ?? saved) : undefined);

class GuardedPushChannelsStore extends PushChannelsStore {
  constructor(opts: PushChannelsStoreOptions, private readonly guard: PushOutboundGuardOptions) { super(opts); }
  async #check(url?: string) {
    if (url === undefined) return;
    const t = await validatePushOutboundTarget(url, this.guard);
    if (!t.ok) throw new PushChannelStoreError(400, t.code === "outbound_blocked" ? t.code : "invalid_target", "推送目标无法通过出站地址校验。");
  }
  override async createChannel(input: PushChannelCreateRequest) { await this.#check(changedUrl(input)); return super.createChannel(input); }
  override async updateChannel(id: string, patch: PushChannelUpdateRequest) {
    if ("type" in patch) { await this.ready; const cur = this.getView(id); if (cur?.type === patch.type) await this.#check(changedUrl(patch, cur.endpointSummary)); }
    return super.updateChannel(id, patch);
  }
}

export function createPushWiring(o: PushWiringOptions) {
  const shared = { stateDir: o.stateDir, connectionManager: o.connectionManager, onPersist: o.onPersist };
  const privacyTracker = new PushPrivacyTracker({ stateDir: o.stateDir, onPersist: () => o.onPersist({ vaultChanged: false }) });
  const apnsRuntime = new ApnsPushRuntime({
    ...shared, relayStore: new ApnsRelayStore(shared), privacy: privacyTracker, hubId: o.hubId, devices: o.devices,
    getCurrentTicketBoard: o.getCurrentTicketBoard, listTopics: o.listTopics, getSettings: o.getSettings, isHandoverBarrierActive: o.isHandoverBarrierActive,
  });
  const guard = { getForbiddenSelfPorts: () => listenerPorts(o.getInternalListeners()) };
  const channelsRuntime = new PushChannelsRuntime({
    store: new GuardedPushChannelsStore(shared, guard), requester: createPushOutboundRequester(guard), privacy: privacyTracker,
    getGlobalContentPreview: () => apnsRuntime.store.getContentPreview(), getHubName: o.getHubName,
    redact: (t) => o.connectionManager.redact(t), isHandoverBarrierActive: o.isHandoverBarrierActive,
  });
  const coordinator = new PushCoordinator({
    apnsRuntime, channelsRuntime, privacyTracker, subscribe: o.subscribe,
    bindTicketPush: bindTicketPushAuthorization(o.harness, (s) => o.connectionManager.redact(s)),
    isHandoverBarrierActive: o.isHandoverBarrierActive, broadcastPushConfigUpdated: o.broadcastPushConfigUpdated,
  });
  const cloudP2p = new CloudP2pCoordinator({
    ...shared, hubId: o.hubId, mobileConnector: o.mobileConnector, ensureMobileConnector: o.ensureMobileConnector,
    getClusterEpoch: o.getClusterEpoch, isHandoverBarrierActive: o.isHandoverBarrierActive,
    broadcastCloudP2pUpdated: o.broadcastCloudP2pUpdated,
  });
  const mobileTestRequests = new Map<string, number>();
  const apnsDeps = {
    runtime: apnsRuntime, requireMobileConnector: o.requireMobileConnector,
    mobileTestRequests, onConfigUpdated: () => coordinator.notifyPushConfigUpdated(),
  };
  const p2pDeps = { coordinator: cloudP2p, requireMobileConnector: o.requireMobileConnector };
  const chDeps = {
    runtime: channelsRuntime, assertOwnerAccess: assertDesktopOrHostOwner,
    canManagePushCredentials: (ctx: PushChannelRouteContext) => ctx.authority.hasSecureOwnerTransport,
  };
  return {
    apnsRuntime, channelsRuntime, coordinator, privacyTracker, cloudP2p,
    async handlePushRoutes(ctx: PushChannelRouteContext) {
      return await handleApnsRoutes(ctx, apnsDeps) || await handleCloudP2pRoutes(ctx, p2pDeps) || handlePushChannelRoutes(ctx, chDeps);
    },
    async reloadFromDisk() {
      privacyTracker.reloadFromDisk();
      await Promise.all([apnsRuntime.reloadFromDisk(), channelsRuntime.reloadFromDisk(), cloudP2p.reloadFromDisk()]);
    },
    async onDeviceRemoved(id: string) {
      mobileTestRequests.delete(id);
      await Promise.all([apnsRuntime.onDeviceRemoved(id), cloudP2p.onDeviceRemoved(id)]);
    },
    close() {
      coordinator.close(); cloudP2p.close(); apnsRuntime.close(); channelsRuntime.close(); mobileTestRequests.clear();
    },
  };
}
